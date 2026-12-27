//! 单台音箱的高层控制：机型分派、自动降级、暂停核验与硬停兜底。

use serde_json::{json, Value};
use tokio::time::{sleep, Duration};

use crate::catalog::{needs_pre_stop_before_music, play_url_type, should_use_music_api};
use crate::mina::{
    acquire_device_lock, device_result_ok, get_play_status_unlocked, play_operation_unlocked,
    set_volume_unlocked, ubus_unlocked,
};
use crate::types::{XiaomiPauseResult, XiaomiPlayOptions, XiaomiPlayResult};
use crate::AppState;

/// 走 `player_play_music` 的默认 audio_id（与 miservice / MiAir / XiaoaiCast 一致）。
pub const DEFAULT_AUDIO_ID: &str = "448161862632079419";
const MUSIC_CP_ID: &str = "355454500";

fn brief_error(err: &str) -> String {
    err.chars().take(200).collect()
}

pub async fn play_by_music_unlocked(
    state: &AppState,
    device_id: &str,
    url: &str,
    audio_id: &str,
    light_up: bool,
) -> Result<bool, String> {
    let item = json!({
        "item_id": {
            "audio_id": audio_id,
            "cp": {
                "album_id": "-1",
                "episode_index": 0,
                "id": MUSIC_CP_ID,
                "name": "xiaowei",
            }
        },
        "stream": { "url": url }
    });
    let music = json!({
        "payload": {
            "audio_type": if light_up { "MUSIC" } else { "" },
            "audio_items": [item],
            "list_params": {
                "listId": "-1",
                "loadmore_offset": 0,
                "origin": "xiaowei",
                "type": "MUSIC",
            }
        },
        "play_behavior": "REPLACE_ALL",
    });
    let message = json!({
        "startaudioid": audio_id,
        "music": music.to_string(),
    });
    let ret = ubus_unlocked(
        state,
        device_id,
        "player_play_music",
        "mediaplayer",
        message,
    )
    .await?;
    Ok(device_result_ok(&ret))
}

pub async fn play_by_url_unlocked(
    state: &AppState,
    device_id: &str,
    url: &str,
    light_up: bool,
) -> Result<bool, String> {
    let message = json!({
        "url": url,
        "type": play_url_type(light_up),
        "media": "app_ios",
    });
    let ret = ubus_unlocked(state, device_id, "player_play_url", "mediaplayer", message).await?;
    Ok(device_result_ok(&ret))
}

async fn best_effort_pre_stop(state: &AppState, device_id: &str) {
    let _ = play_operation_unlocked(state, device_id, "pause").await;
    let _ = play_operation_unlocked(state, device_id, "stop").await;
}

/// 按型号白名单下发 URL 播放；music 接口失败后降级到 `player_play_url`。
pub async fn play_url(
    state: &AppState,
    device_id: &str,
    url: &str,
    options: &XiaomiPlayOptions,
) -> XiaomiPlayResult {
    if url.trim().is_empty() {
        return XiaomiPlayResult {
            ok: false,
            method: String::new(),
            error: Some("音频地址为空".to_string()),
        };
    }
    let _guard = acquire_device_lock(state, device_id).await;
    let force_url_api = options.force_url_api.unwrap_or(false);
    let light_up = options.light_up.unwrap_or(false);
    let hardware = options.hardware.as_deref().unwrap_or("");
    let already_failed = state.music_api_failed.lock().await.contains(device_id);
    let use_music = !already_failed && should_use_music_api(hardware, force_url_api);

    if use_music {
        if needs_pre_stop_before_music(hardware) {
            best_effort_pre_stop(state, device_id).await;
        }
        match play_by_music_unlocked(state, device_id, url, DEFAULT_AUDIO_ID, light_up).await {
            Ok(true) => {
                echo_native_log::info(format!(
                    "小米音箱下发 player_play_music 成功: device={device_id}"
                ));
                return XiaomiPlayResult {
                    ok: true,
                    method: "music".to_string(),
                    error: None,
                };
            }
            Ok(false) => {
                echo_native_log::warn(format!(
                    "小米音箱 player_play_music 设备拒绝，本次会话降级 player_play_url: device={device_id}"
                ));
            }
            Err(err) => {
                echo_native_log::warn(format!(
                    "小米音箱 player_play_music 失败，尝试降级: device={device_id}, error={}",
                    brief_error(&err)
                ));
            }
        }
        state
            .music_api_failed
            .lock()
            .await
            .insert(device_id.to_string());
    }

    // `player_play_url` 没有 REPLACE_ALL，先 pause → stop 清理旧媒体上下文（对齐 songloft #481）。
    best_effort_pre_stop(state, device_id).await;
    match play_by_url_unlocked(state, device_id, url, light_up).await {
        Ok(true) => {
            echo_native_log::info(format!(
                "小米音箱下发 player_play_url 成功: device={device_id}"
            ));
            XiaomiPlayResult {
                ok: true,
                method: "url".to_string(),
                error: None,
            }
        }
        Ok(false) => XiaomiPlayResult {
            ok: false,
            method: "url".to_string(),
            error: Some("音箱拒绝了播放请求（player_play_url 设备返回非 0）".to_string()),
        },
        Err(err) => XiaomiPlayResult {
            ok: false,
            method: "url".to_string(),
            error: Some(brief_error(&err)),
        },
    }
}

/// 暂停并回读确认；部分固件在推流模式下忽略 pause，自动升级为 stop。
/// 返回 `outcome = "stopped"` 时，上层恢复播放需从暂停位置重推 URL。
pub async fn pause(state: &AppState, device_id: &str) -> Result<XiaomiPauseResult, String> {
    let _guard = acquire_device_lock(state, device_id).await;
    let pause_ok = play_operation_unlocked(state, device_id, "pause")
        .await
        .map(|v| device_result_ok(&v))
        .unwrap_or(false);

    for attempt in 0..2 {
        sleep(Duration::from_millis(450)).await;
        if let Ok(st) = get_play_status_unlocked(state, device_id).await {
            if st.status != 1 && st.status != -1 {
                return Ok(XiaomiPauseResult {
                    ok: true,
                    outcome: "paused".to_string(),
                    position_sec: st.position_sec,
                });
            }
        }
        if attempt == 0 && !pause_ok {
            // pause 指令本身被拒，直接走 stop，不再空等第二轮。
            break;
        }
    }

    let stop_ok = play_operation_unlocked(state, device_id, "stop")
        .await
        .map(|v| device_result_ok(&v))
        .unwrap_or(false);
    sleep(Duration::from_millis(600)).await;
    if let Ok(st) = get_play_status_unlocked(state, device_id).await {
        if st.status == 1 {
            echo_native_log::warn(format!(
                "小米音箱 stop 后仍在播放，补发 pause + stop: device={device_id}"
            ));
            let _ = play_operation_unlocked(state, device_id, "pause").await;
            let _ = play_operation_unlocked(state, device_id, "stop").await;
        }
    }

    if pause_ok || stop_ok {
        Ok(XiaomiPauseResult {
            ok: true,
            outcome: "stopped".to_string(),
            position_sec: 0.0,
        })
    } else {
        Err("音箱暂停和停止指令均未生效".to_string())
    }
}

pub async fn resume(state: &AppState, device_id: &str) -> Result<(), String> {
    let _guard = acquire_device_lock(state, device_id).await;
    let ret = play_operation_unlocked(state, device_id, "play").await?;
    if device_result_ok(&ret) {
        Ok(())
    } else {
        Err("音箱恢复播放指令被拒绝".to_string())
    }
}

pub async fn stop(state: &AppState, device_id: &str) -> Result<(), String> {
    let _guard = acquire_device_lock(state, device_id).await;
    let pause_ok = play_operation_unlocked(state, device_id, "pause")
        .await
        .map(|v| device_result_ok(&v))
        .unwrap_or(false);
    let stop_ok = play_operation_unlocked(state, device_id, "stop")
        .await
        .map(|v| device_result_ok(&v))
        .unwrap_or(false);
    if pause_ok || stop_ok {
        Ok(())
    } else {
        Err("停止音箱失败".to_string())
    }
}

/// 曲末抢时间用的并发 pause + stop：只下发不等状态确认，避免音箱回头重播尾句。
pub async fn stop_fast(state: &AppState, device_id: &str) {
    let _guard = acquire_device_lock(state, device_id).await;
    let (paused, stopped) = tokio::join!(
        play_operation_unlocked(state, device_id, "pause"),
        play_operation_unlocked(state, device_id, "stop"),
    );
    if !device_opt_ok(&paused) && !device_opt_ok(&stopped) {
        echo_native_log::warn(format!("小米音箱快速停止下发失败: device={device_id}"));
    }
}

fn device_opt_ok(result: &Result<Value, String>) -> bool {
    result.as_ref().map(device_result_ok).unwrap_or(false)
}

pub async fn set_volume(state: &AppState, device_id: &str, volume: u32) -> Result<(), String> {
    let _guard = acquire_device_lock(state, device_id).await;
    let ret = set_volume_unlocked(state, device_id, volume.min(100)).await?;
    if device_result_ok(&ret) {
        Ok(())
    } else {
        Err("设置音箱音量被拒绝".to_string())
    }
}
