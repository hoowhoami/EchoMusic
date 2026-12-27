mod ech;

use napi::bindgen_prelude::{Buffer, Env, PromiseRaw};
use napi_derive::napi;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex,
    },
};
use tokio::sync::oneshot;

// 运行期可取消的 ECH 请求表：key 由主进程生成，取消即中止 TLS/HTTP future 并关闭连接。
// 登记发生在 napi 同步调用边界，保证 JS 紧接着调用 cancel_ech_post 时不会因异步任务尚未调度而丢取消。
struct PendingRequest {
    token: u64,
    cancel: oneshot::Sender<()>,
}

static CANCELLATIONS: LazyLock<Mutex<HashMap<u32, PendingRequest>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

#[napi(object)]
pub struct EchPostInput {
    pub id: u32,
    pub url: String,
    pub timeout_ms: u32,
    pub config_base64: String,
    pub body: Buffer,
    pub headers: Option<HashMap<String, String>>,
    pub proxy_urls: Option<Vec<String>>,
    pub resolve_ips: Option<Vec<String>>,
    pub direct_resolve_failed: Option<bool>,
}

#[napi(object)]
pub struct EchPostOutput {
    pub status: u32,
    pub body: Buffer,
    pub headers: HashMap<String, String>,
    pub error: Option<String>,
}

fn error_output(code: &str) -> EchPostOutput {
    EchPostOutput {
        status: 0,
        body: Buffer::from(Vec::new()),
        headers: HashMap::new(),
        error: Some(code.to_string()),
    }
}

/// 同步登记在途请求：若已有同 id 旧任务，先触发旧任务取消再替换，避免静默覆盖导致旧任务泄漏。
fn register_request(id: u32) -> std::result::Result<(u64, oneshot::Receiver<()>), ()> {
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    let mut table = CANCELLATIONS.lock().map_err(|_| ())?;
    if let Some(old) = table.insert(id, PendingRequest { token, cancel: tx }) {
        let _ = old.cancel.send(());
    }
    Ok((token, rx))
}

/// 仅当登记仍是本次任务时移除，避免同 id 新任务的取消通道被旧任务清理误删。
fn finish_request(id: u32, token: u64) {
    if let Ok(mut table) = CANCELLATIONS.lock() {
        if table.get(&id).is_some_and(|pending| pending.token == token) {
            table.remove(&id);
        }
    }
}

/// 校验 DNS HTTPS 记录中的 ECHConfigList 是否能被当前 rustls/HPKE 套件接受。
#[napi]
pub fn ech_config_supported(config: Buffer) -> bool {
    ech::config_supported(&config)
}

/// 执行强制 ECH 的 HTTPS POST；HTTP 状态大于 0 表示收到服务端响应，否则 error 为诊断码。
#[napi]
pub fn ech_post(env: &Env, input: EchPostInput) -> napi::Result<PromiseRaw<'_, EchPostOutput>> {
    // 在同步边界先校验长度，超限负载不再复制或进入异步任务。
    if input.body.len() > ech::LIMIT {
        return PromiseRaw::resolve(env, error_output("limit"));
    }
    let id = input.id;
    let (token, mut rx) = match register_request(id) {
        Ok(registered) => registered,
        Err(()) => return PromiseRaw::resolve(env, error_output("transport")),
    };
    let request = ech::PostInput {
        url: input.url,
        timeout_ms: input.timeout_ms,
        config_base64: input.config_base64,
        // JS Buffer 转 Rust 所有权只发生一次复制，随后直接移动进请求，避免再次 clone。
        body: input.body.into(),
        headers: input.headers.unwrap_or_default(),
        proxy_urls: input.proxy_urls.unwrap_or_default(),
        resolve_ips: input.resolve_ips.unwrap_or_default(),
        direct_resolve_failed: input.direct_resolve_failed.unwrap_or(false),
    };
    let promise = env.spawn_future(async move {
        // biased 确保取消通道已就绪时优先消费取消分支，即使 execute_post 首 poll 即同步完成。
        let output = tokio::select! {
            biased;
            _ = &mut rx => ech::PostOutput {
                status: 0,
                body: Vec::new(),
                headers: HashMap::new(),
                error: Some("cancelled".to_string()),
            },
            result = ech::execute_post(request) => result,
        };
        finish_request(id, token);
        Ok(EchPostOutput {
            status: u32::from(output.status),
            body: Buffer::from(output.body),
            headers: output.headers,
            error: output.error,
        })
    });
    match promise {
        Ok(promise) => Ok(promise),
        Err(err) => {
            // 任务未能启动时立即清理登记，避免留下永远无法完成的取消项。
            finish_request(id, token);
            Err(err)
        }
    }
}

/// 取消指定编号的在途 ECH 请求；返回是否找到并触发了在途任务。
#[napi]
pub fn cancel_ech_post(id: u32) -> bool {
    let pending = CANCELLATIONS
        .lock()
        .ok()
        .and_then(|mut table| table.remove(&id));
    if let Some(pending) = pending {
        let _ = pending.cancel.send(());
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_before_task_starts_reaches_registered_receiver() {
        let id = 0x7FFF_0001;
        let (_token, mut rx) = register_request(id).expect("登记应成功");
        // 模拟 JS 在 ech_post 返回 Promise 后、tokio 任务尚未被调度前立刻取消。
        assert!(cancel_ech_post(id));
        assert!(!cancel_ech_post(id));
        assert!(
            rx.try_recv().is_ok(),
            "预取消信号必须保留在通道中供任务启动后消费"
        );
    }

    #[test]
    fn duplicate_id_cancels_old_and_old_cleanup_keeps_new_registration() {
        let id = 0x7FFF_0002;
        let (old_token, mut old_rx) = register_request(id).expect("登记旧任务应成功");
        let (new_token, _new_rx) = register_request(id).expect("登记新任务应成功");
        assert!(old_rx.try_recv().is_ok(), "同 id 旧任务必须收到取消信号");

        // 旧任务随后清理时不得误删新任务的取消登记。
        finish_request(id, old_token);
        assert!(cancel_ech_post(id), "新任务的取消登记应仍然存在");
        assert!(!cancel_ech_post(id));
        finish_request(id, new_token);
    }
}
