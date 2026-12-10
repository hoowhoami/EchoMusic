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

#[napi]
pub fn set_doh_url(url: String) -> napi::Result<()> {
    // 空值表示跟随系统 DNS；非空时播放器的所有 HTTP/HTTPS 域名解析只走该 DoH
    let url = (!url.trim().is_empty()).then(|| url.trim().to_string());
    call_core_command("set-doh-url", move |runtime| {
        runtime.config.doh_url = url;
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
