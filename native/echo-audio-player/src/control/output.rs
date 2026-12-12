use super::*;
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;

pub struct SetAudioOutputTask {
    device_name: String,
    exclusive: bool,
}

impl Task for SetAudioOutputTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let device_name = self.device_name.clone();
        let exclusive = self.exclusive;
        echo_native_log::info(format!(
            "audio output switch requested: device='{}', exclusive={exclusive}",
            if device_name.trim().is_empty() {
                "auto"
            } else {
                device_name.as_str()
            }
        ));
        // 独占开关变化且采样率策略为自动时，切换过程可能按音源采样率重建会话。
        let result = super::output_reconfigure::switch_output(device_name, exclusive);
        match &result {
            Ok(()) => echo_native_log::info("audio output switch completed"),
            Err(err) => echo_native_log::warn(format!("audio output switch failed: {err}")),
        }
        result
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

#[napi]
pub fn set_audio_output(device_name: String, exclusive: bool) -> AsyncTask<SetAudioOutputTask> {
    AsyncTask::new(SetAudioOutputTask {
        device_name,
        exclusive,
    })
}

pub struct GetAudioDevicesTask;

impl Task for GetAudioDevicesTask {
    type Output = Vec<AudioDevice>;
    type JsValue = Vec<AudioDevice>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(device::list_output_devices())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_audio_devices() -> AsyncTask<GetAudioDevicesTask> {
    AsyncTask::new(GetAudioDevicesTask)
}

#[napi]
pub fn set_stall_timeout(seconds: f64) -> napi::Result<()> {
    if !seconds.is_finite() {
        return Err(napi::Error::from_reason(
            "stall timeout must be finite".to_string(),
        ));
    }
    call_core_command("set-stall-timeout", move |runtime| {
        let timeout = if seconds <= 0.0 {
            0.0
        } else {
            seconds.clamp(1.0, 60.0)
        };
        runtime.config.playback_stall_timeout_secs = timeout;
        if let Some(session) = runtime.session.as_ref() {
            session.shared.set_stall_timeout(timeout);
        }
        Ok(())
    })
}

#[napi]
pub fn set_pause_on_device_disconnect(enabled: bool) -> napi::Result<()> {
    call_core_command("set-pause-on-device-disconnect", move |runtime| {
        runtime.pause_on_device_disconnect = enabled;
        if let Some(session) = runtime.session.as_ref() {
            session.shared.set_pause_on_device_disconnect(enabled);
        }
        Ok(())
    })
}

#[napi]
pub fn set_network_timeout(seconds: f64) -> napi::Result<()> {
    if !seconds.is_finite() {
        return Err(napi::Error::from_reason(
            "network timeout must be finite".to_string(),
        ));
    }
    call_core_command("set-network-timeout", move |runtime| {
        runtime.config.network_timeout_secs = seconds.clamp(1.0, 300.0);
        Ok(())
    })
}

#[napi]
pub fn set_http_proxy(proxy: String) -> napi::Result<()> {
    let proxy = (!proxy.trim().is_empty()).then(|| proxy.trim().to_string());
    call_core_command("set-http-proxy", move |runtime| {
        runtime.config.http_proxies = vec![proxy];
        Ok(())
    })
}

#[napi]
pub fn set_http_proxies(proxies: Vec<String>) -> napi::Result<()> {
    let proxies = if proxies.is_empty() {
        vec![None]
    } else {
        proxies
            .into_iter()
            .map(|proxy| {
                let proxy = proxy.trim().to_string();
                (!proxy.is_empty()).then_some(proxy)
            })
            .collect()
    };
    call_core_command("set-http-proxies", move |runtime| {
        runtime.config.http_proxies = proxies;
        Ok(())
    })
}

/// 校验并归一化播放器 DoH 地址；规则与 `src/shared/network.ts` 的 normalizeDohUrl 对齐：
/// 只接受 HTTPS，拒绝 userinfo、fragment、控制字符、花括号模板与超长地址。
fn normalize_doh_url(value: &str) -> Result<Option<String>, String> {
    let raw = value.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.len() > 2048 {
        return Err("DoH 地址过长".to_string());
    }
    if raw.chars().any(|ch| matches!(ch as u32, 0..=0x1f | 0x7f)) {
        return Err("DoH 地址包含控制字符".to_string());
    }
    if raw.contains('{') || raw.contains('}') {
        return Err("DoH 地址不支持模板".to_string());
    }
    if raw.chars().any(char::is_whitespace) || raw.contains('\\') {
        return Err("DoH 地址包含非法字符".to_string());
    }
    if !raw.to_ascii_lowercase().starts_with("https://") {
        return Err("DoH 地址必须是 HTTPS 地址".to_string());
    }
    let rest = &raw["https://".len()..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() {
        return Err("DoH 地址缺少主机名".to_string());
    }
    if authority.contains('@') {
        return Err("DoH 地址不能包含用户信息".to_string());
    }
    if rest[authority_end..].contains('#') {
        return Err("DoH 地址不能包含片段".to_string());
    }
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        // IPv6 字面量：[::1] 或 [::1]:443
        let end = stripped
            .find(']')
            .ok_or_else(|| "DoH 地址主机名无效".to_string())?;
        let host = &stripped[..end];
        if host.is_empty() {
            return Err("DoH 地址缺少主机名".to_string());
        }
        let remainder = &stripped[end + 1..];
        if !remainder.is_empty() {
            let port = remainder
                .strip_prefix(':')
                .ok_or_else(|| "DoH 地址主机名无效".to_string())?;
            if !port.is_empty()
                && (!port.chars().all(|ch| ch.is_ascii_digit()) || port.parse::<u16>().is_err())
            {
                return Err("DoH 地址端口无效".to_string());
            }
        }
        host
    } else {
        // 未加方括号的 IPv6 字面量不是合法 URL 主机写法，直接拒绝。
        if authority.matches(':').count() > 1 {
            return Err("DoH 地址主机名无效".to_string());
        }
        let (host, port) = match authority.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        };
        if let Some(port) = port {
            if !port.is_empty()
                && (!port.chars().all(|ch| ch.is_ascii_digit()) || port.parse::<u16>().is_err())
            {
                return Err("DoH 地址端口无效".to_string());
            }
        }
        host
    };
    if host.is_empty() {
        return Err("DoH 地址缺少主机名".to_string());
    }
    Ok(Some(raw.to_string()))
}

/// 按顺序归一化多个 DoH 地址并去重；空列表表示跟随系统 DNS。
fn normalize_doh_urls(values: Vec<String>) -> Result<Vec<String>, String> {
    let mut urls = Vec::with_capacity(values.len());
    for value in values {
        if let Some(url) = normalize_doh_url(&value)? {
            if !urls.contains(&url) {
                urls.push(url);
            }
        }
    }
    Ok(urls)
}

#[napi]
pub fn set_doh_urls(urls: Vec<String>) -> napi::Result<()> {
    // 空列表表示跟随系统 DNS；非空时所有 HTTP/HTTPS 域名解析按顺序尝试这些 DoH 地址
    let urls = normalize_doh_urls(urls).map_err(napi::Error::from_reason)?;
    call_core_command("set-doh-urls", move |runtime| {
        // 主进程每次加载都会重新下发同一份列表；只有列表真正变化时才清空共享缓存，
        // 否则多个音源之间共享解析结果就失去意义。
        if runtime.config.doh_urls != urls {
            ffmpeg_audio::core::clear_doh_cache();
            runtime.config.doh_urls = urls;
        }
        Ok(())
    })
}

#[napi]
pub fn set_doh_url(url: String) -> napi::Result<()> {
    // 兼容旧接口：单地址等价于只包含一个地址的列表
    set_doh_urls(vec![url])
}

/// 清空原生播放器共享的 DoH 解析缓存；系统唤醒后由主进程调用，避免沿用睡眠前的解析结果。
#[napi]
pub fn clear_doh_cache() -> napi::Result<()> {
    call_core_command("clear-doh-cache", |_runtime| {
        ffmpeg_audio::core::clear_doh_cache();
        Ok(())
    })
}

#[napi]
pub fn set_user_agent(user_agent: String) -> napi::Result<()> {
    // 空值表示未配置，HTTP 层回退上游默认 User-Agent
    let user_agent = (!user_agent.trim().is_empty()).then(|| user_agent.trim().to_string());
    call_core_command("set-user-agent", move |runtime| {
        runtime.config.user_agent = user_agent;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::{normalize_doh_url, normalize_doh_urls};

    #[test]
    fn accepts_valid_https_doh_urls() {
        assert_eq!(
            normalize_doh_url(" https://dns.example/dns-query ").expect("valid"),
            Some("https://dns.example/dns-query".to_string())
        );
        assert_eq!(
            normalize_doh_url("https://dns.example:8443/dns-query?x=1").expect("valid"),
            Some("https://dns.example:8443/dns-query?x=1".to_string())
        );
        assert_eq!(normalize_doh_url("").expect("empty"), None);
        assert_eq!(normalize_doh_url("   ").expect("blank"), None);
    }

    #[test]
    fn normalizes_multiple_doh_urls_and_deduplicates() {
        assert_eq!(
            normalize_doh_urls(vec![
                "https://dns.example/dns-query".to_string(),
                "https://223.5.5.5/dns-query".to_string(),
                "https://dns.example/dns-query".to_string(),
            ])
            .expect("valid"),
            vec![
                "https://dns.example/dns-query".to_string(),
                "https://223.5.5.5/dns-query".to_string(),
            ]
        );
        assert!(normalize_doh_urls(Vec::new()).expect("empty").is_empty());
    }

    #[test]
    fn rejects_invalid_doh_urls() {
        let invalid = [
            "http://dns.example/dns-query",
            "https://user:pass@dns.example/dns-query",
            "https://dns.example/dns-query#fragment",
            "https://dns.example/dns-query{?dns}",
            "https://dns.example/dns-\u{1}query",
            "https://dns.example:not-a-port/dns-query",
            "https://::1/dns-query",
            "https:///dns-query",
        ];
        for url in invalid {
            assert!(normalize_doh_url(url).is_err(), "URL 应被拒绝：{url:?}");
        }
    }
}
