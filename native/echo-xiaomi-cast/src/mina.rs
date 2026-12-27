//! MiNA（micoapi）云端接口：设备列表、ubus 调用与鉴权失效自动续期。

use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{CONTENT_TYPE, COOKIE, USER_AGENT};
use reqwest::Url;
use serde_json::{json, Value};
use tokio::sync::{Mutex, OwnedMutexGuard};

use crate::auth::{
    exchange_pass_token, random_alphanumeric, strip_mi_json, value_as_string, MINA_BASE, UA_MIHOME,
};
use crate::types::{XiaomiCredentials, XiaomiDeviceInfo, XiaomiPlayStatus};
use crate::AppState;

struct MinaFailure {
    message: String,
    retry_auth: bool,
}

impl MinaFailure {
    fn into_string(self) -> String {
        if self.retry_auth {
            format!("AUTH_EXPIRED: {}", self.message)
        } else {
            self.message
        }
    }
}

async fn do_mina_request(
    client: &reqwest::Client,
    credentials: &XiaomiCredentials,
    path: &str,
    form: Option<&[(String, String)]>,
) -> Result<Value, MinaFailure> {
    let mut url = Url::parse(&format!("{MINA_BASE}{path}")).map_err(|e| MinaFailure {
        message: format!("接口地址非法: {e}"),
        retry_auth: false,
    })?;
    let request_id = format!("app_ios_{}", random_alphanumeric(30));
    url.query_pairs_mut().append_pair("requestId", &request_id);

    let cookie = format!(
        "userId={}; serviceToken={}",
        credentials.user_id, credentials.service_token
    );
    let mut builder = match form {
        None => client.get(url.clone()),
        Some(fields) => {
            let mut pairs: Vec<(String, String)> = fields.to_vec();
            pairs.push(("requestId".to_string(), request_id));
            let body = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
                .finish();
            client
                .post(url.clone())
                .header(
                    CONTENT_TYPE,
                    "application/x-www-form-urlencoded; charset=utf-8",
                )
                .body(body)
        }
    };
    builder = builder
        .header(USER_AGENT, UA_MIHOME)
        .header(COOKIE, cookie)
        .timeout(Duration::from_secs(20));

    let resp = builder.send().await.map_err(|e| MinaFailure {
        message: format!("小米云请求网络异常: {e}"),
        retry_auth: false,
    })?;
    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(|e| MinaFailure {
        message: format!("读取小米云响应失败: {e}"),
        retry_auth: false,
    })?;
    // micoapi 偶尔对失效 serviceToken 或风控请求返回 200 + 登录页 HTML：按鉴权失败自动续期一次。
    if is_html_response(&text) {
        return Err(MinaFailure {
            message: "小米云返回登录页 HTML，准备自动续期 serviceToken".to_string(),
            retry_auth: true,
        });
    }
    let slice = strip_mi_json(&text).map_err(|message| MinaFailure {
        message,
        retry_auth: false,
    })?;
    let json: Value = serde_json::from_str(slice).map_err(|e| MinaFailure {
        message: format!("小米云响应 JSON 解析失败: {e}"),
        retry_auth: false,
    })?;
    let code = json
        .get("code")
        .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse::<i64>().ok()))
        .unwrap_or(-1);
    let message = value_as_string(json.get("message"));
    if status == 401 || code == 401 {
        return Err(MinaFailure {
            message: format!("小米云鉴权失败 (HTTP {status}, code={code})"),
            retry_auth: true,
        });
    }
    if code != 0 {
        let auth_hint = message.to_ascii_lowercase().contains("auth");
        let desc = if message.is_empty() {
            value_as_string(json.get("description"))
        } else {
            message
        };
        return Err(MinaFailure {
            message: format!("小米云接口返回错误 code={code}: {desc}"),
            retry_auth: auth_hint,
        });
    }
    Ok(json)
}

/// 自动续期前的会话快照：记录版本号与凭据标识，用于判断等待互斥锁期间是否已有并发续期、
/// 重新登录或登出发生。
#[derive(Clone, Debug)]
struct RefreshSnapshot {
    version: u64,
    user_id: String,
    service_token: String,
}

impl RefreshSnapshot {
    fn capture(version: u64, credentials: &XiaomiCredentials) -> Self {
        Self {
            version,
            user_id: credentials.user_id.clone(),
            service_token: credentials.service_token.clone(),
        }
    }

    /// 当前会话是否仍与快照指向同一份凭据（userId 与 serviceToken 均一致）。
    fn matches(&self, credentials: &XiaomiCredentials) -> bool {
        self.user_id == credentials.user_id && self.service_token == credentials.service_token
    }
}

/// 拿到续期互斥锁后的决策。
#[derive(Clone, Debug)]
enum RefreshGate {
    /// 会话已被登出，放弃续期。
    LoggedOut,
    /// 当前会话已切换到其他账号：绝不能拿新账号凭据重试旧请求。
    AccountSwitched,
    /// 同一账号的并发请求已完成续期（或同账号重新登录），直接复用当前最新凭据重试，不再重复换票。
    ReuseCurrent(XiaomiCredentials),
    /// 当前会话仍是发起失败请求时的凭据，需要执行一次 passToken 换票。
    PerformRefresh,
}

/// 仅基于会话与版本判断拿锁后是否需要真正换票，不依赖网络，便于单测精确覆盖。
fn decide_refresh_gate(
    current_session: Option<&XiaomiCredentials>,
    current_version: u64,
    snapshot: &RefreshSnapshot,
) -> RefreshGate {
    let Some(current) = current_session else {
        return RefreshGate::LoggedOut;
    };
    // 期间切换了账号：即使版本号恰好未变，也绝不能拿新账号凭据重试旧请求。
    if current.user_id != snapshot.user_id {
        return RefreshGate::AccountSwitched;
    }
    if current_version != snapshot.version || !snapshot.matches(current) {
        return RefreshGate::ReuseCurrent(current.clone());
    }
    RefreshGate::PerformRefresh
}

/// 将无需真正换票的门控结果转换为最终动作；返回 `None` 表示需要执行续期换票。
fn resolve_gate_without_refresh(gate: RefreshGate) -> Option<RefreshOutcome> {
    match gate {
        RefreshGate::LoggedOut => Some(RefreshOutcome::AuthExpired(
            "AUTH_EXPIRED: 登录状态已失效，请重新登录".to_string(),
        )),
        RefreshGate::AccountSwitched => Some(RefreshOutcome::AuthExpired(
            "AUTH_EXPIRED: 登录账号已切换，请重新操作".to_string(),
        )),
        RefreshGate::ReuseCurrent(current) => Some(RefreshOutcome::RetryWith(current)),
        RefreshGate::PerformRefresh => None,
    }
}

/// 续期成功后写回会话的结果。
#[derive(Clone, Debug)]
enum RefreshApplyOutcome {
    /// 已写回新凭据；调用方需用新凭据重试（版本号已由会话 helper 在同一锁内递增）。
    Written,
    /// 未写回：同一账号的会话已被并发续期替换，复用当前最新凭据重试。
    ReuseCurrent(XiaomiCredentials),
    /// 未写回：续期在途时账号已被切换，旧请求返回 AUTH_EXPIRED 且保留新账号会话。
    AccountSwitched,
    /// 未写回：会话已登出且无可复用凭据，调用方应返回 AUTH_EXPIRED。
    Discarded,
}

/// 续期成功后在会话锁内复核并写回：仅当 slot 仍为 `Some`、账号未切换、版本未被推进
/// 且会话仍是快照凭据时才允许写入，防止续期在途时用户登出或换号后旧账号被“幽灵重新写回”。
fn apply_refresh_writeback(
    slot: &mut Option<XiaomiCredentials>,
    current_version: u64,
    snapshot: &RefreshSnapshot,
    refreshed: &XiaomiCredentials,
) -> RefreshApplyOutcome {
    let Some(current) = slot.as_ref() else {
        return RefreshApplyOutcome::Discarded;
    };
    // 续期在途时用户切换了账号：既不写回旧账号 token，也不拿新账号凭据重试旧请求。
    if current.user_id != snapshot.user_id {
        return RefreshApplyOutcome::AccountSwitched;
    }
    // 同账号但版本已推进（并发续期/同账号重新登录）或凭据已更换：绝不覆盖当前会话，直接复用。
    if current_version != snapshot.version || !snapshot.matches(current) {
        return RefreshApplyOutcome::ReuseCurrent(current.clone());
    }
    *slot = Some(refreshed.clone());
    RefreshApplyOutcome::Written
}

/// 完成续期决策后的最终动作：带着可用凭据重试原请求，或直接向上返回 AUTH_EXPIRED。
#[derive(Debug)]
enum RefreshOutcome {
    RetryWith(XiaomiCredentials),
    AuthExpired(String),
}

/// serviceToken 失效后的自动续期流程：single-flight 互斥 + 登出/换号/版本变更防覆写。
async fn refresh_session_and_retry(
    state: &AppState,
    failed_credentials: &XiaomiCredentials,
    failed_version: u64,
    path: &str,
    form: Option<&[(String, String)]>,
) -> Result<Value, String> {
    // 快照中的版本号与凭据在发起失败请求时已由同一把 session 锁原子捕获，二者严格对应。
    let snapshot = RefreshSnapshot::capture(failed_version, failed_credentials);

    // 锁仅覆盖“判断是否换票 + 换票 + 写回”，重试原请求在锁外执行，避免阻塞其他并发请求。
    let outcome = {
        let _guard = state.refresh_lock.lock().await;

        // 在同一把 session 锁内读取当前凭据与版本号，再据此决策。
        let gate = state.with_session(|slot, current_version| {
            decide_refresh_gate(slot, current_version, &snapshot)
        })?;

        match resolve_gate_without_refresh(gate) {
            Some(outcome) => outcome,
            None => {
                // 走到这里门控结果必为 PerformRefresh：当前会话仍是发起请求时的同一账号与版本。
                let refreshed = exchange_pass_token(
                    &state.http,
                    &failed_credentials.user_id,
                    &failed_credentials.pass_token,
                    &failed_credentials.device_id,
                    &failed_credentials.c_user_id,
                    Default::default(),
                )
                .await;
                match refreshed {
                    Ok((new_creds, _)) => {
                        // 写回前在同一把 session 锁内二次复核；写回成功时同锁递增版本号。
                        let apply_outcome = state.update_session(|slot, current_version| {
                            let result = apply_refresh_writeback(
                                slot,
                                current_version,
                                &snapshot,
                                &new_creds,
                            );
                            let written = matches!(result, RefreshApplyOutcome::Written);
                            (result, written)
                        })?;
                        match apply_outcome {
                            RefreshApplyOutcome::Written => {
                                if let Ok(mut times) = state.login_guard.lock() {
                                    times.clear();
                                }
                                RefreshOutcome::RetryWith(new_creds)
                            }
                            RefreshApplyOutcome::ReuseCurrent(current) => {
                                RefreshOutcome::RetryWith(current)
                            }
                            RefreshApplyOutcome::AccountSwitched => RefreshOutcome::AuthExpired(
                                "AUTH_EXPIRED: 登录账号已切换，请重新操作".to_string(),
                            ),
                            RefreshApplyOutcome::Discarded => RefreshOutcome::AuthExpired(
                                "AUTH_EXPIRED: 登录状态已失效，请重新登录".to_string(),
                            ),
                        }
                    }
                    Err(err) => RefreshOutcome::AuthExpired(format!(
                        "AUTH_EXPIRED: 小米 serviceToken 失效且 passToken 续期失败（{}）",
                        err.chars().take(120).collect::<String>()
                    )),
                }
            }
        }
    };

    match outcome {
        RefreshOutcome::RetryWith(credentials) => {
            do_mina_request(&state.http, &credentials, path, form)
                .await
                .map_err(MinaFailure::into_string)
        }
        RefreshOutcome::AuthExpired(message) => Err(message),
    }
}

pub async fn mina_request(
    state: &AppState,
    path: &str,
    form: Option<Vec<(String, String)>>,
) -> Result<Value, String> {
    // 发起请求前在同一把 session 锁内原子捕获凭据与版本号，
    // 续期时据此判断账号是否已切换、并发续期是否已完成。
    let (session, version) = state.session_snapshot()?;
    let credentials = session.ok_or_else(|| "尚未登录小米账号".to_string())?;

    match do_mina_request(&state.http, &credentials, path, form.as_deref()).await {
        Ok(json) => Ok(json),
        Err(failure) if failure.retry_auth => {
            if credentials.pass_token.trim().is_empty() {
                return Err(failure.into_string());
            }
            // serviceToken 失效：用已保存的 passToken 自动续期一次后重试（single-flight）。
            refresh_session_and_retry(state, &credentials, version, path, form.as_deref()).await
        }
        Err(failure) => Err(failure.into_string()),
    }
}

pub fn device_result_ok(json: &Value) -> bool {
    let Some(data) = json.get("data") else {
        return true;
    };
    let parsed_owned;
    let data_obj = match data {
        Value::Object(_) => data,
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(v) => {
                parsed_owned = v;
                &parsed_owned
            }
            Err(_) => return true,
        },
        _ => return true,
    };
    if let Some(code_value) = data_obj.get("code") {
        let code = code_value
            .as_i64()
            .or_else(|| code_value.as_str()?.trim().parse::<i64>().ok());
        if let Some(c) = code {
            return c == 0;
        }
    }
    true
}

pub async fn acquire_device_lock(state: &AppState, device_id: &str) -> OwnedMutexGuard<()> {
    let lock = {
        let mut map = state
            .ubus_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.entry(device_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    lock.lock_owned().await
}

pub async fn ubus_unlocked(
    state: &AppState,
    device_id: &str,
    method: &str,
    path: &str,
    message: Value,
) -> Result<Value, String> {
    let body =
        serde_json::to_string(&message).map_err(|e| format!("ubus message 序列化失败: {e}"))?;
    mina_request(
        state,
        "/remote/ubus",
        Some(vec![
            ("deviceId".to_string(), device_id.to_string()),
            ("message".to_string(), body),
            ("method".to_string(), method.to_string()),
            ("path".to_string(), path.to_string()),
        ]),
    )
    .await
}

pub async fn list_devices(state: &AppState) -> Result<Vec<XiaomiDeviceInfo>, String> {
    let json = mina_request(state, "/admin/v2/device_list?master=0", None).await?;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(items) = json.get("data").and_then(Value::as_array) {
        for item in items {
            let device_id = value_as_string(item.get("deviceID"));
            if device_id.is_empty() || !seen.insert(device_id.clone()) {
                continue;
            }
            let model = value_as_string(item.get("model"));
            let mut name = value_as_string(item.get("name"));
            if name.trim().is_empty() {
                name = if model.is_empty() {
                    "小爱音箱".to_string()
                } else {
                    model.clone()
                };
            }
            let mac_raw = value_as_string(item.get("mac"));
            let mac = if mac_raw.trim().is_empty() {
                None
            } else {
                Some(mac_raw)
            };
            out.push(XiaomiDeviceInfo {
                device_id,
                miot_did: value_as_string(item.get("miotDID")),
                name,
                hardware: value_as_string(item.get("hardware")),
                model,
                mac,
            });
        }
    }
    Ok(out)
}

pub async fn play_operation_unlocked(
    state: &AppState,
    device_id: &str,
    action: &str,
) -> Result<Value, String> {
    ubus_unlocked(
        state,
        device_id,
        "player_play_operation",
        "mediaplayer",
        json!({ "action": action, "media": "app_ios" }),
    )
    .await
}

pub async fn set_volume_unlocked(
    state: &AppState,
    device_id: &str,
    volume: u32,
) -> Result<Value, String> {
    ubus_unlocked(
        state,
        device_id,
        "player_set_volume",
        "mediaplayer",
        json!({ "volume": volume.min(100), "media": "app_ios" }),
    )
    .await
}

fn opt_f64(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
        _ => None,
    }
}

pub fn parse_play_status_json(json: &Value) -> Option<XiaomiPlayStatus> {
    if !device_result_ok(json) {
        return None;
    }
    let data = json.get("data")?;
    let info_owned;
    let info = match data.get("info") {
        Some(Value::String(s)) if !s.trim().is_empty() => match serde_json::from_str::<Value>(s) {
            Ok(v) => {
                info_owned = v;
                &info_owned
            }
            Err(_) => return None,
        },
        Some(Value::Object(_)) => data.get("info")?,
        _ if data.is_object() => data,
        _ => return None,
    };
    let status = info
        .get("status")
        .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse::<i64>().ok()))
        .unwrap_or(-1) as i32;
    let volume = opt_f64(info.get("volume"));

    // songloft / xiaomusic 实测：play_song_detail.position 单位是毫秒且比顶层 position 更可靠。
    let detail = info.get("play_song_detail");
    let detail_pos_ms = opt_f64(detail.and_then(|d| d.get("position"))).filter(|p| *p >= 0.0);
    let (position_sec, position_reported) = if let Some(ms) = detail_pos_ms {
        (ms / 1000.0, true)
    } else {
        let sec = opt_f64(info.get("position")).filter(|p| *p >= 0.0);
        let fallback = opt_f64(info.get("play_time")).filter(|p| *p >= 0.0);
        match (sec, fallback) {
            (Some(s), _) if s > 0.0 => (s, true),
            (None, Some(t)) if t > 0.0 => (t, true),
            (Some(s), _) => (s, false),
            _ => (0.0, false),
        }
    };
    let duration_sec = opt_f64(detail.and_then(|d| d.get("duration")))
        .filter(|d| *d > 0.0)
        .map(|d| d / 1000.0)
        .unwrap_or(0.0);
    Some(XiaomiPlayStatus {
        status,
        volume,
        position_sec,
        duration_sec,
        position_reported,
    })
}

pub async fn get_play_status_unlocked(
    state: &AppState,
    device_id: &str,
) -> Result<XiaomiPlayStatus, String> {
    let json = ubus_unlocked(
        state,
        device_id,
        "player_get_play_status",
        "mediaplayer",
        json!({ "media": "app_ios" }),
    )
    .await?;
    parse_play_status_json(&json).ok_or_else(|| "解析音箱播放状态失败".to_string())
}

pub async fn get_play_status(
    state: &AppState,
    device_id: &str,
) -> Result<XiaomiPlayStatus, String> {
    let _guard = acquire_device_lock(state, device_id).await;
    get_play_status_unlocked(state, device_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn play_status_prefers_detail_ms_and_handles_position_zero() {
        let raw = json!({
            "code": 0,
            "data": {
                "info": "{\"status\":1,\"volume\":36,\"position\":88,\"play_song_detail\":{\"position\":12500,\"duration\":185000}}"
            }
        });
        let st = parse_play_status_json(&raw).unwrap();
        assert_eq!(st.status, 1);
        assert_eq!(st.volume, Some(36.0));
        assert!((st.position_sec - 12.5).abs() < 1e-6);
        assert!(st.position_reported);
        assert!((st.duration_sec - 185.0).abs() < 1e-6);

        // 部分固件流式 URL 顶层 position 恒为 0，不应误判为可信位置。
        let zero_raw = json!({
            "code": 0,
            "data": { "info": "{\"status\":1,\"volume\":30,\"position\":0}" }
        });
        let zero_st = parse_play_status_json(&zero_raw).unwrap();
        assert_eq!(zero_st.position_sec, 0.0);
        assert!(!zero_st.position_reported);
    }

    #[test]
    fn device_result_checks_inner_ubus_code() {
        assert!(device_result_ok(
            &json!({ "code": 0, "data": { "code": 0 } })
        ));
        assert!(!device_result_ok(
            &json!({ "code": 0, "data": { "code": -2 } })
        ));
        assert!(!device_result_ok(
            &json!({ "code": 0, "data": "{\"code\":5}" })
        ));
        assert!(device_result_ok(&json!({ "code": 0, "data": {} })));
    }

    fn test_credentials(user_id: &str, service_token: &str) -> XiaomiCredentials {
        XiaomiCredentials {
            user_id: user_id.to_string(),
            service_token: service_token.to_string(),
            ssecurity: String::new(),
            pass_token: "PASS_TOKEN".to_string(),
            c_user_id: String::new(),
            device_id: "device".to_string(),
            obtained_at_ms: 0.0,
        }
    }

    #[test]
    fn refresh_gate_logs_out_when_session_cleared() {
        let old = test_credentials("u1", "tok-old");
        let snapshot = RefreshSnapshot::capture(7, &old);
        // 用户登出：session 清空且版本号已推进，拿锁后必须直接放弃续期。
        let gate = decide_refresh_gate(None, 8, &snapshot);
        match resolve_gate_without_refresh(gate) {
            Some(RefreshOutcome::AuthExpired(message)) => {
                assert_eq!(message, "AUTH_EXPIRED: 登录状态已失效，请重新登录");
            }
            other => panic!("登出后必须返回 AUTH_EXPIRED，实际: {other:?}"),
        }
    }

    #[test]
    fn refresh_gate_reuses_current_when_version_changed() {
        let old = test_credentials("u1", "tok-old");
        let refreshed = test_credentials("u1", "tok-new");
        let snapshot = RefreshSnapshot::capture(7, &old);
        // 同一账号版本已推进且会话已换成新凭据：说明并发请求已完成续期，不再重复换票。
        match decide_refresh_gate(Some(&refreshed), 8, &snapshot) {
            RefreshGate::ReuseCurrent(creds) => assert_eq!(creds.service_token, "tok-new"),
            other => panic!("应复用当前凭据，实际: {other:?}"),
        }
    }

    #[test]
    fn refresh_gate_reuses_current_when_service_token_changed() {
        let old = test_credentials("u1", "tok-old");
        let refreshed = test_credentials("u1", "tok-new");
        let snapshot = RefreshSnapshot::capture(7, &old);
        // 即使版本号未来得及推进，只要当前 serviceToken 与发起请求时不同也直接复用。
        match decide_refresh_gate(Some(&refreshed), 7, &snapshot) {
            RefreshGate::ReuseCurrent(creds) => assert_eq!(creds.service_token, "tok-new"),
            other => panic!("应复用当前凭据，实际: {other:?}"),
        }
    }

    #[test]
    fn refresh_gate_performs_refresh_when_session_unchanged() {
        let old = test_credentials("u1", "tok-old");
        let snapshot = RefreshSnapshot::capture(7, &old);
        let gate = decide_refresh_gate(Some(&old), 7, &snapshot);
        assert!(matches!(gate, RefreshGate::PerformRefresh));
    }

    #[test]
    fn refresh_gate_rejects_old_request_after_account_switch() {
        let old = test_credentials("u1", "tok-old");
        let switched = test_credentials("u2", "tok-other");
        let snapshot = RefreshSnapshot::capture(7, &old);
        // 换号后即使版本号已推进也不能复用新账号凭据，必须返回 AUTH_EXPIRED。
        for version in [7, 8] {
            let gate = decide_refresh_gate(Some(&switched), version, &snapshot);
            match resolve_gate_without_refresh(gate) {
                Some(RefreshOutcome::AuthExpired(message)) => {
                    assert_eq!(message, "AUTH_EXPIRED: 登录账号已切换，请重新操作");
                    assert!(message.starts_with("AUTH_EXPIRED:"));
                }
                other => panic!("换号后必须返回 AUTH_EXPIRED，实际: {other:?}"),
            }
        }
    }

    #[test]
    fn refresh_writeback_discards_after_logout_and_keeps_session_empty() {
        let old = test_credentials("u1", "tok-old");
        let snapshot = RefreshSnapshot::capture(7, &old);
        let refreshed = test_credentials("u1", "tok-new");
        let mut slot: Option<XiaomiCredentials> = None;
        // 续期在途时用户登出：版本推进且 session 已清空，写回必须被拒绝。
        let outcome = apply_refresh_writeback(&mut slot, 8, &snapshot, &refreshed);
        assert!(matches!(outcome, RefreshApplyOutcome::Discarded));
        assert!(slot.is_none(), "登出后续期不得把旧账号重新写回 session");
    }

    #[test]
    fn refresh_writeback_rejects_account_switch_and_keeps_new_session() {
        let old = test_credentials("u1", "tok-old");
        let snapshot = RefreshSnapshot::capture(7, &old);
        let refreshed = test_credentials("u1", "tok-new");
        let newer = test_credentials("u2", "tok-other");
        let mut slot = Some(newer.clone());
        // 续期在途时用户切换到了其他账号：绝不写回旧账号 token，也不能拿新账号重试旧请求。
        let outcome = apply_refresh_writeback(&mut slot, 8, &snapshot, &refreshed);
        assert!(matches!(outcome, RefreshApplyOutcome::AccountSwitched));
        let current = slot.expect("session 不应被清空");
        assert_eq!(current.user_id, "u2");
        assert_eq!(current.service_token, "tok-other");
    }

    #[test]
    fn refresh_writeback_reuses_concurrent_same_account_refresh() {
        let old = test_credentials("u1", "tok-old");
        let snapshot = RefreshSnapshot::capture(7, &old);
        let refreshed = test_credentials("u1", "tok-new");
        let concurrent = test_credentials("u1", "tok-concurrent");
        let mut slot = Some(concurrent.clone());
        // 同一账号已被并发续期（版本推进、token 更新）：不覆盖，直接复用当前最新凭据。
        let outcome = apply_refresh_writeback(&mut slot, 8, &snapshot, &refreshed);
        match outcome {
            RefreshApplyOutcome::ReuseCurrent(creds) => {
                assert_eq!(creds.user_id, "u1");
                assert_eq!(creds.service_token, "tok-concurrent");
            }
            other => panic!("应复用当前凭据，实际: {other:?}"),
        }
        let current = slot.expect("session 不应被清空");
        assert_eq!(current.service_token, "tok-concurrent");
    }

    #[test]
    fn refresh_writeback_does_not_overwrite_same_account_newer_token() {
        let old = test_credentials("u1", "tok-old");
        let snapshot = RefreshSnapshot::capture(7, &old);
        let refreshed = test_credentials("u1", "tok-new");
        let mut slot = Some(test_credentials("u1", "tok-concurrent"));
        // 版本号未变但 serviceToken 已不同：同样判定已被并发续期，不得覆盖。
        let outcome = apply_refresh_writeback(&mut slot, 7, &snapshot, &refreshed);
        assert!(matches!(outcome, RefreshApplyOutcome::ReuseCurrent(_)));
        assert_eq!(slot.unwrap().service_token, "tok-concurrent");
    }

    #[test]
    fn refresh_writeback_writes_when_session_unchanged() {
        let old = test_credentials("u1", "tok-old");
        let snapshot = RefreshSnapshot::capture(7, &old);
        let refreshed = test_credentials("u1", "tok-new");
        let mut slot = Some(old);
        let outcome = apply_refresh_writeback(&mut slot, 7, &snapshot, &refreshed);
        assert!(matches!(outcome, RefreshApplyOutcome::Written));
        let current = slot.expect("session 应保留");
        assert_eq!(current.service_token, "tok-new");
    }
}

fn is_html_response(text: &str) -> bool {
    let t = text.trim_start().to_ascii_lowercase();
    t.starts_with("<!doctype") || t.starts_with("<html")
}

#[test]
fn html_response_detector_matches_login_pages_only() {
    assert!(is_html_response("  <!doctype html><html></html>"));
    assert!(is_html_response("<HTML><body>login</body></HTML>"));
    assert!(!is_html_response("&&&START&&&{\"code\":0}"));
}
