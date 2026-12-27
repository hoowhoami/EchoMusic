//! echo-xiaomi-cast —— EchoMusic 小米音箱云端投放原生模块。
//!
//! 原理对齐 XiaoaiCast-Pro（MIT）与 songloft-plugin-miot（Apache-2.0）：
//! - 扫码（mijia）或 passToken 登录换取 `micoapi` 的 serviceToken；
//! - 通过 MiNA `/admin/v2/device_list` 拉取账号下的小爱音箱；
//! - 通过 `/remote/ubus` 下发 `player_play_url` / `player_play_music` 让音箱自己去拉取音频 URL，
//!   不做本机 PCM 解码与重编码；播放控制、暂停核验、音量与状态回查同样走 ubus。
//!
//! 凭据仅保存在内存并由主进程用系统 safeStorage 加密后落盘，本模块不写明文凭据文件、不打印 token。

#![deny(unsafe_code)]

mod arp;
mod auth;
mod catalog;
mod control;
mod mina;
mod qr;
mod types;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;
use tokio::sync::Mutex as AsyncMutex;

use crate::types::{
    XiaomiCredentials, XiaomiDeviceInfo, XiaomiLoginResult, XiaomiPauseResult, XiaomiPlayOptions,
    XiaomiPlayResult, XiaomiPlayStatus, XiaomiQrPoll, XiaomiQrStart,
};

pub(crate) struct AppState {
    pub http: reqwest::Client,
    /// 会话凭据与版本号必须始终在同一把 `session` 锁内读写，
    /// 禁止直接访问这两个字段，统一走下方 `impl AppState` 中的会话 helper。
    pub session: Mutex<Option<XiaomiCredentials>>,
    pub credentials_version: AtomicU64,
    /// 自动续期 single-flight 互斥锁：同一时刻只允许一个请求执行 passToken 换票。
    pub refresh_lock: AsyncMutex<()>,
    /// 登录失败时间戳（ms），用于 5 次/5 分钟限速窗口，防小米风控。
    pub login_guard: Mutex<Vec<f64>>,
    pub qr_sessions: AsyncMutex<HashMap<String, qr::QrSession>>,
    pub music_api_failed: AsyncMutex<HashSet<String>>,
    pub ubus_locks: Mutex<HashMap<String, std::sync::Arc<AsyncMutex<()>>>>,
}

impl AppState {
    fn new() -> napi::Result<Self> {
        Ok(Self {
            http: auth::build_http_client().map_err(Error::from_reason)?,
            session: Mutex::new(None),
            credentials_version: AtomicU64::new(0),
            refresh_lock: AsyncMutex::new(()),
            login_guard: Mutex::new(Vec::new()),
            qr_sessions: AsyncMutex::new(HashMap::new()),
            music_api_failed: AsyncMutex::new(HashSet::new()),
            ubus_locks: Mutex::new(HashMap::new()),
        })
    }

    /// 在同一把 `session` 锁内读取当前凭据与版本号，用于续期前判定等只读场景。
    pub(crate) fn with_session<R>(
        &self,
        f: impl FnOnce(Option<&XiaomiCredentials>, u64) -> R,
    ) -> std::result::Result<R, String> {
        let slot = self
            .session
            .lock()
            .map_err(|_| "会话锁已损坏".to_string())?;
        let version = self.credentials_version.load(Ordering::SeqCst);
        Ok(f(slot.as_ref(), version))
    }

    /// 在同一把 `session` 锁内执行「复核 + 写回」；闭包返回 `true` 表示写回了新凭据，
    /// 此时在同一临界区内递增版本号，保证凭据变更与版本推进不可分割。
    pub(crate) fn update_session<R>(
        &self,
        f: impl FnOnce(&mut Option<XiaomiCredentials>, u64) -> (R, bool),
    ) -> std::result::Result<R, String> {
        let mut slot = self
            .session
            .lock()
            .map_err(|_| "会话锁已损坏".to_string())?;
        let version = self.credentials_version.load(Ordering::SeqCst);
        let (result, bumped) = f(&mut slot, version);
        if bumped {
            self.credentials_version.fetch_add(1, Ordering::SeqCst);
        }
        Ok(result)
    }

    /// 在同一把锁内同时获取凭据快照与对应版本号，用于请求发起与续期决策。
    pub(crate) fn session_snapshot(
        &self,
    ) -> std::result::Result<(Option<XiaomiCredentials>, u64), String> {
        self.with_session(|slot, version| (slot.cloned(), version))
    }

    /// 仅读取当前凭据快照（导出、存在性检查等只读场景）。
    pub(crate) fn session_credentials(&self) -> std::result::Result<Option<XiaomiCredentials>, String> {
        self.with_session(|slot, _| slot.cloned())
    }

    /// 读取当前凭据版本号（与凭据写入同锁，保证版本号对应已提交的凭据状态）。
    pub(crate) fn session_version(&self) -> std::result::Result<u64, String> {
        self.with_session(|_, version| version)
    }

    /// 写入/替换会话凭据并在同一把锁内递增版本号。
    pub(crate) fn set_session(&self, credentials: XiaomiCredentials) -> std::result::Result<(), String> {
        self.update_session(move |slot, _| {
            *slot = Some(credentials);
            ((), true)
        })
    }

    /// 清空会话并在同一把锁内递增版本号。
    pub(crate) fn clear_session(&self) -> std::result::Result<(), String> {
        self.update_session(|slot, _| {
            *slot = None;
            ((), true)
        })
    }
}

fn state() -> &'static AppState {
    static STATE: OnceLock<AppState> = OnceLock::new();
    STATE.get_or_init(|| AppState::new().expect("初始化 echo-xiaomi-cast HTTP 客户端失败"))
}

fn lock_seconds(state: &AppState) -> u32 {
    state
        .login_guard
        .lock()
        .map(|times| auth::remaining_lock_seconds(&times, auth::now_ms()))
        .unwrap_or(0)
}

#[napi]
pub fn register_log_handler(
    callback: ThreadsafeFunction<echo_native_log::NativeLogEntry>,
) -> Result<()> {
    echo_native_log::set_log_handler(callback)
}

#[napi]
pub async fn start_qr_login() -> Result<XiaomiQrStart> {
    qr::start_qr_login(state()).await.map_err(|err| {
        echo_native_log::error(format!("小米二维码获取失败: {err}"));
        Error::from_reason(err)
    })
}

#[napi]
pub async fn poll_qr_login(session_id: String) -> XiaomiQrPoll {
    qr::poll_qr_login(state(), &session_id).await
}

#[napi]
pub async fn cancel_qr_login(session_id: String) {
    qr::cancel_qr_login(state(), &session_id).await;
}

#[napi]
pub async fn login_with_pass_token(user_id: String, pass_token: String) -> XiaomiLoginResult {
    let app = state();
    let remain = lock_seconds(app);
    if remain > 0 {
        return XiaomiLoginResult {
            ok: false,
            error: Some(format!("登录失败次数过多，请 {remain} 秒后重试")),
            credentials: None,
            lock_remaining_sec: remain,
        };
    }
    let uid = user_id.trim().to_string();
    let ptk = pass_token.trim().to_string();
    let device_id = auth::pass_token_device_id(&uid);
    match auth::exchange_pass_token(&app.http, &uid, &ptk, &device_id, "", Default::default()).await
    {
        Ok((credentials, _)) => {
            if let Err(err) = app.set_session(credentials.clone()) {
                echo_native_log::warn(format!("写入小米登录会话失败: {err}"));
            }
            if let Ok(mut times) = app.login_guard.lock() {
                times.clear();
            }
            echo_native_log::info("小米音箱 passToken 登录成功");
            XiaomiLoginResult {
                ok: true,
                error: None,
                credentials: Some(credentials),
                lock_remaining_sec: 0,
            }
        }
        Err(err) => {
            if let Ok(mut times) = app.login_guard.lock() {
                let now = auth::now_ms();
                times.retain(|t| *t > now - auth::LOGIN_WINDOW_MS);
                times.push(now);
            }
            let remain = lock_seconds(app);
            echo_native_log::warn(format!("小米 passToken 登录失败: {err}"));
            XiaomiLoginResult {
                ok: false,
                error: Some(err),
                credentials: None,
                lock_remaining_sec: remain,
            }
        }
    }
}

/// 主进程启动时恢复 safeStorage 解密后的 serviceToken 凭据。
#[napi]
pub fn set_session_credentials(credentials: XiaomiCredentials) -> Result<()> {
    if credentials.user_id.trim().is_empty() || credentials.service_token.trim().is_empty() {
        return Err(Error::from_reason("凭据缺少 userId 或 serviceToken"));
    }
    state().set_session(credentials).map_err(Error::from_reason)
}

/// 导出当前内存中的最新凭据（自动续期后供主进程重新加密保存）。
#[napi]
pub fn get_session_credentials() -> Option<XiaomiCredentials> {
    state().session_credentials().ok().flatten()
}

#[napi]
pub fn credentials_version() -> f64 {
    state()
        .session_version()
        .map(|version| version as f64)
        .unwrap_or(0.0)
}

#[napi]
pub fn has_session_credentials() -> bool {
    state()
        .session_credentials()
        .map(|credentials| credentials.is_some())
        .unwrap_or(false)
}

#[napi]
pub async fn clear_session() {
    let app = state();
    if let Err(err) = app.clear_session() {
        echo_native_log::warn(format!("清空小米登录会话失败: {err}"));
    }
    app.music_api_failed.lock().await.clear();
    app.qr_sessions.lock().await.clear();
}

/// 本机 ARP 邻居表（IPv4 → MAC），用于局域网音箱 MAC 匹配判定。
#[napi]
pub fn get_lan_arp_entries() -> Vec<arp::ArpEntry> {
    arp::read_arp_entries()
}

#[napi]
pub async fn list_devices() -> Result<Vec<XiaomiDeviceInfo>> {
    mina::list_devices(state())
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn play_url(
    device_id: String,
    url: String,
    options: XiaomiPlayOptions,
) -> XiaomiPlayResult {
    control::play_url(state(), &device_id, &url, &options).await
}

#[napi]
pub async fn pause(device_id: String) -> Result<XiaomiPauseResult> {
    control::pause(state(), &device_id)
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn resume(device_id: String) -> Result<()> {
    control::resume(state(), &device_id)
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn stop(device_id: String) -> Result<()> {
    control::stop(state(), &device_id)
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn stop_fast(device_id: String) {
    control::stop_fast(state(), &device_id).await;
}

#[napi]
pub async fn set_volume(device_id: String, volume: u32) -> Result<()> {
    control::set_volume(state(), &device_id, volume)
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn get_play_status(device_id: String) -> Result<XiaomiPlayStatus> {
    mina::get_play_status(state(), &device_id)
        .await
        .map_err(Error::from_reason)
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn session_snapshot_reads_credentials_and_version_atomically() {
        let app = AppState::new().unwrap();
        let (credentials, version) = app.session_snapshot().unwrap();
        assert!(credentials.is_none());
        assert_eq!(version, 0);

        // 写入凭据必须同步推进版本号，快照中的二者严格对应。
        app.set_session(test_credentials("u1", "tok-1")).unwrap();
        let (credentials, version) = app.session_snapshot().unwrap();
        assert_eq!(version, 1);
        let credentials = credentials.expect("凭据应已写入");
        assert_eq!(credentials.user_id, "u1");
        assert_eq!(credentials.service_token, "tok-1");
        assert_eq!(app.session_version().unwrap(), 1);
        assert_eq!(
            app.session_credentials().unwrap().unwrap().service_token,
            "tok-1"
        );

        // 换号覆盖会话同样在同一把锁内推进版本号。
        app.set_session(test_credentials("u2", "tok-2")).unwrap();
        let (credentials, version) = app.session_snapshot().unwrap();
        assert_eq!(version, 2);
        assert_eq!(credentials.unwrap().user_id, "u2");

        // 清空会话同样在同一把锁内推进版本号。
        app.clear_session().unwrap();
        let (credentials, version) = app.session_snapshot().unwrap();
        assert!(credentials.is_none());
        assert_eq!(version, 3);
        assert_eq!(app.session_version().unwrap(), 3);
    }

    #[test]
    fn update_session_only_bumps_version_when_closure_reports_write() {
        let app = AppState::new().unwrap();
        app.set_session(test_credentials("u1", "tok-1")).unwrap();
        let before = app.session_version().unwrap();

        // 闭包未写回时版本号不得变化（如续期复核后决定复用当前凭据）。
        let seen = app
            .update_session(|slot, version| {
                assert_eq!(version, before);
                (slot.as_ref().map(|c| c.user_id.clone()), false)
            })
            .unwrap();
        assert_eq!(seen.as_deref(), Some("u1"));
        assert_eq!(app.session_version().unwrap(), before);

        // 闭包写回时版本号在同一临界区内递增。
        app.update_session(|slot, _| {
            *slot = Some(test_credentials("u1", "tok-2"));
            ((), true)
        })
        .unwrap();
        let (credentials, version) = app.session_snapshot().unwrap();
        assert_eq!(version, before + 1);
        assert_eq!(credentials.unwrap().service_token, "tok-2");
    }
}
