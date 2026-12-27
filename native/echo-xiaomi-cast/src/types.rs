//! napi 与内部共享的数据结构（字段名在 JS 侧自动转为 camelCase）。

use napi_derive::napi;
use serde::{Deserialize, Serialize};

#[napi(object)]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XiaomiCredentials {
    pub user_id: String,
    pub service_token: String,
    pub ssecurity: String,
    pub pass_token: String,
    pub c_user_id: String,
    pub device_id: String,
    pub obtained_at_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct XiaomiQrStart {
    pub session_id: String,
    pub qr_image_url: String,
    pub login_url: String,
    pub qr_tips: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct XiaomiQrPoll {
    pub state: String,
    pub message: String,
    pub credentials: Option<XiaomiCredentials>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct XiaomiLoginResult {
    pub ok: bool,
    pub error: Option<String>,
    pub credentials: Option<XiaomiCredentials>,
    pub lock_remaining_sec: u32,
}

#[napi(object)]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XiaomiDeviceInfo {
    pub device_id: String,
    pub miot_did: String,
    pub name: String,
    pub hardware: String,
    pub model: String,
    /// 音箱物理 MAC（来自 MiNA device_list 的 mac 字段，用于本机局域网 ARP 匹配）。
    pub mac: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct XiaomiPlayOptions {
    pub hardware: Option<String>,
    pub light_up: Option<bool>,
    pub force_url_api: Option<bool>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct XiaomiPlayResult {
    pub ok: bool,
    pub method: String,
    pub error: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct XiaomiPauseResult {
    pub ok: bool,
    /// `paused`：软暂停已生效；`stopped`：设备忽略 pause，已升级为 stop（续播需重推 URL）。
    pub outcome: String,
    pub position_sec: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct XiaomiPlayStatus {
    /// 0=停止，1=播放中，2=暂停，-1=未知。
    pub status: i32,
    pub volume: Option<f64>,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub position_reported: bool,
}
