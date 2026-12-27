//! 小米扫码登录状态机：`mijia` SID 取二维码与长轮询地址，确认后换 `micoapi` serviceToken。

use std::collections::HashMap;

use reqwest::header::{COOKIE, LOCATION, USER_AGENT};
use reqwest::{Client, StatusCode, Url};
use serde_json::Value;
use tokio::time::{Duration, Instant};

use crate::auth::{
    exchange_pass_token, now_ms, random_hex, smarthome_ua, strip_mi_json, value_as_string,
    CookieJar, ACCOUNT_BASE, QR_SID,
};
use crate::types::{XiaomiQrPoll, XiaomiQrStart};
use crate::AppState;

const LONG_POLLING_URL: &str = "https://account.xiaomi.com/longPolling/loginUrl";
const MAX_POLL_COUNT: u32 = 20;

pub struct QrSession {
    pub device_id: String,
    pub user_agent: String,
    pub poll_url: String,
    pub jar: CookieJar,
    pub poll_count: u32,
    pub non_zero_streak: u32,
    pub created_at: Instant,
}

pub fn prune_qr_sessions(map: &mut HashMap<String, QrSession>) {
    map.retain(|_, session| session.created_at.elapsed() < Duration::from_secs(15 * 60));
}

/// 判断 URL 是否属于小米白名单域名（`xiaomi.com` / `mi.com` 及其子域）且使用 HTTPS。
/// 仅允许 `https`，拒绝明文 `http` 降级；严格按域名边界匹配，拒绝 `evilxiaomi.com`、
/// `xiaomi.com.evil.com` 以及包含用户名/密码的伪装 authority（如 `xiaomi.com@evil.com`）。
pub(crate) fn is_xiaomi_host(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    fn host_matches_domain(host: &str, domain: &str) -> bool {
        host == domain || host.ends_with(&format!(".{domain}"))
    }
    host_matches_domain(&host, "xiaomi.com") || host_matches_domain(&host, "mi.com")
}

fn is_redirect(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

pub struct QrHttpError {
    pub timeout: bool,
    pub message: String,
}

/// 提取 reqwest 底层错误链摘要，不带 ticket 查询参数，避免日志泄漏。
fn summarize_reqwest_error(err: &reqwest::Error) -> String {
    let mut parts = Vec::new();
    let mut source = std::error::Error::source(err);
    while let Some(cause) = source {
        parts.push(cause.to_string());
        source = std::error::Error::source(cause);
    }
    if parts.is_empty() {
        err.to_string().chars().take(120).collect()
    } else {
        parts.join("; ")
    }
}

/// 在 xiaomi.com 域内手动跟随跳转并逐跳同步 Cookie（防账号域重定向时拿到 HTML 空页）。
async fn get_follow_xiaomi(
    client: &Client,
    initial_url: &Url,
    user_agent: &str,
    jar: &mut CookieJar,
    timeout: Duration,
) -> Result<(u16, String), QrHttpError> {
    let mut url = initial_url.clone();
    for _ in 0..=5 {
        if !is_xiaomi_host(&url) {
            return Err(QrHttpError {
                timeout: false,
                message: "小米登录接口跳转到了非 HTTPS 或非小米域名，已拦截".to_string(),
            });
        }
        let resp = client
            .get(url.clone())
            .header(USER_AGENT, user_agent)
            .header(COOKIE, jar.header_for(&url))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| {
                let timeout = e.is_timeout();
                let message = if timeout {
                    "长轮询等待超时".to_string()
                } else {
                    format!("网络请求异常：{}", summarize_reqwest_error(&e))
                };
                QrHttpError { timeout, message }
            })?;
        let status = resp.status();
        jar.store_from_response(resp.headers(), &url);
        if is_redirect(status) {
            let loc = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| QrHttpError {
                    timeout: false,
                    message: format!("HTTP {status} 缺少 Location"),
                })?;
            let next = url.join(loc).map_err(|e| QrHttpError {
                timeout: false,
                message: format!("Location 解析失败: {e}"),
            })?;
            if !is_xiaomi_host(&next) {
                return Err(QrHttpError {
                    timeout: false,
                    message: "小米登录接口跳转到了非 HTTPS 或非小米域名，已拦截".to_string(),
                });
            }
            url = next;
            continue;
        }
        let text = resp.text().await.map_err(|e| QrHttpError {
            timeout: e.is_timeout(),
            message: if e.is_timeout() {
                "读取响应超时".to_string()
            } else {
                "读取响应中断".to_string()
            },
        })?;
        return Ok((status.as_u16(), text));
    }
    Err(QrHttpError {
        timeout: false,
        message: "小米登录接口重定向次数过多".to_string(),
    })
}

fn valid_poll_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    if is_xiaomi_host(&url) {
        Some(url)
    } else {
        None
    }
}

/// 解析 `longPolling/loginUrl` 响应，提取二维码图片、扫码登录 URL、长轮询地址与提示文案。
/// 响应缺少 `loginUrl` 时返回空字符串，由主进程改用 `qrImageUrl` 回退；
/// 绝不能回退成长轮询 API 地址 `lp`，否则扫码无法登录。
fn parse_qr_start_response(d2: &Value) -> Result<(String, String, Url, String), String> {
    if d2.get("code").and_then(Value::as_i64).unwrap_or(0) != 0 {
        return Err(format!(
            "获取二维码失败：{}",
            value_as_string(d2.get("desc"))
        ));
    }
    let qr = value_as_string(d2.get("qr"));
    let login_url = value_as_string(d2.get("loginUrl"));
    let lp = value_as_string(d2.get("lp"));
    let poll_url =
        valid_poll_url(&lp).ok_or_else(|| "二维码响应缺少有效的长轮询地址 lp".to_string())?;
    let qr_tips = value_as_string(d2.get("qrTips"));
    Ok((qr, login_url, poll_url, qr_tips))
}

pub async fn start_qr_login(state: &AppState) -> Result<XiaomiQrStart, String> {
    let device_id = random_hex(16);
    let user_agent = smarthome_ua(&device_id);
    let mut jar = CookieJar::default();
    jar.set("deviceId", &device_id, "xiaomi.com", "/", false);
    jar.set("sdkVersion", "3.8.6", "xiaomi.com", "/", false);

    // Step 1: serviceLogin?sid=mijia 获取 _sign / qs / callback
    let url1 = Url::parse(&format!(
        "{ACCOUNT_BASE}/pass/serviceLogin?sid={QR_SID}&_json=true"
    ))
    .map_err(|e| e.to_string())?;
    let (_, body1) = get_follow_xiaomi(
        &state.http,
        &url1,
        &user_agent,
        &mut jar,
        Duration::from_secs(15),
    )
    .await
    .map_err(|e| e.message)?;
    let slice1 = strip_mi_json(&body1)?;
    let d1: Value = serde_json::from_str(slice1).map_err(|e| format!("解析登录参数失败: {e}"))?;
    let sign = value_as_string(d1.get("_sign"));
    let qs = value_as_string(d1.get("qs"));
    let callback = value_as_string(d1.get("callback"));
    if sign.is_empty() || qs.is_empty() || callback.is_empty() {
        return Err("获取扫码登录参数失败：响应缺少 _sign / qs / callback".to_string());
    }

    // Step 2: longPolling/loginUrl 获取二维码图片、扫码内容 URL 与长轮询地址
    let mut url2 = Url::parse(LONG_POLLING_URL).map_err(|e| e.to_string())?;
    url2.query_pairs_mut()
        .append_pair("_qrsize", "640")
        .append_pair("qs", &qs)
        .append_pair("sid", QR_SID)
        .append_pair("_sign", &sign)
        .append_pair("callback", &callback)
        .append_pair("_json", "true")
        .append_pair("_dc", &format!("{:.0}", now_ms()));
    let (_, body2) = get_follow_xiaomi(
        &state.http,
        &url2,
        &user_agent,
        &mut jar,
        Duration::from_secs(15),
    )
    .await
    .map_err(|e| e.message)?;
    let slice2 = strip_mi_json(&body2)?;
    let d2: Value = serde_json::from_str(slice2).map_err(|e| format!("解析二维码响应失败: {e}"))?;
    let (qr_image_url, login_url, poll_url, qr_tips) = parse_qr_start_response(&d2)?;

    let session_id = random_hex(16);
    let mut sessions = state.qr_sessions.lock().await;
    prune_qr_sessions(&mut sessions);
    sessions.insert(
        session_id.clone(),
        QrSession {
            device_id: device_id.clone(),
            user_agent,
            poll_url: poll_url.to_string(),
            jar,
            poll_count: 0,
            non_zero_streak: 0,
            created_at: Instant::now(),
        },
    );

    Ok(XiaomiQrStart {
        session_id,
        qr_image_url,
        login_url,
        qr_tips,
    })
}

pub async fn cancel_qr_login(state: &AppState, session_id: &str) {
    let mut sessions = state.qr_sessions.lock().await;
    sessions.remove(session_id);
}

pub async fn poll_qr_login(state: &AppState, session_id: &str) -> XiaomiQrPoll {
    poll_qr_login_with_timeout(state, session_id, Duration::from_secs(32)).await
}

async fn poll_qr_login_with_timeout(
    state: &AppState,
    session_id: &str,
    long_poll_timeout: Duration,
) -> XiaomiQrPoll {
    // 取出快照后立即释放锁，长轮询期间不阻塞取消或新二维码生成。
    let snapshot = {
        let mut sessions = state.qr_sessions.lock().await;
        prune_qr_sessions(&mut sessions);
        match sessions.get_mut(session_id) {
            Some(session) => {
                session.poll_count += 1;
                if session.poll_count > MAX_POLL_COUNT {
                    sessions.remove(session_id);
                    return XiaomiQrPoll {
                        state: "expired".to_string(),
                        message: "二维码已过期，请刷新重试".to_string(),
                        credentials: None,
                    };
                }
                (
                    session.poll_url.clone(),
                    session.user_agent.clone(),
                    session.jar.clone(),
                    session.device_id.clone(),
                )
            }
            None => {
                return XiaomiQrPoll {
                    state: "failed".to_string(),
                    message: "二维码会话已取消或不存在".to_string(),
                    credentials: None,
                };
            }
        }
    };
    let (poll_url_raw, user_agent, jar, device_id) = snapshot;
    let Some(poll_url) = valid_poll_url(&poll_url_raw) else {
        return XiaomiQrPoll {
            state: "failed".to_string(),
            message: "长轮询地址不合法".to_string(),
            credentials: None,
        };
    };

    let mut jar = jar;
    let result = get_follow_xiaomi(
        &state.http,
        &poll_url,
        &user_agent,
        &mut jar,
        long_poll_timeout,
    )
    .await;

    // 长轮询超时属于正常等待状态（lp 服务端未扫码时可挂起超过 60 秒）。
    let (status, text) = match result {
        Ok(value) => value,
        Err(err) => {
            if err.timeout {
                return XiaomiQrPoll {
                    state: "waiting".to_string(),
                    message: "等待扫码".to_string(),
                    credentials: None,
                };
            }
            echo_native_log::warn(format!("小米扫码长轮询自动重连: {}", err.message));
            return XiaomiQrPoll {
                state: "waiting".to_string(),
                message: "连接波动，正在重连...".to_string(),
                credentials: None,
            };
        }
    };

    // 在途请求期间用户可能已关闭二维码面板：会话不存在则不得登录。
    {
        let mut sessions = state.qr_sessions.lock().await;
        if !sessions.contains_key(session_id) {
            return XiaomiQrPoll {
                state: "failed".to_string(),
                message: "二维码登录已取消".to_string(),
                credentials: None,
            };
        }
        if let Some(session) = sessions.get_mut(session_id) {
            session.jar = jar.clone();
        }
    }

    if status == 403 {
        state.qr_sessions.lock().await.remove(session_id);
        return XiaomiQrPoll {
            state: "expired".to_string(),
            message: "二维码已过期，请刷新重试".to_string(),
            credentials: None,
        };
    }
    if status >= 500 {
        return XiaomiQrPoll {
            state: "waiting".to_string(),
            message: "服务端繁忙，继续等待...".to_string(),
            credentials: None,
        };
    }
    if status >= 400 {
        state.qr_sessions.lock().await.remove(session_id);
        return XiaomiQrPoll {
            state: "failed".to_string(),
            message: format!("扫码轮询失败：HTTP {status}"),
            credentials: None,
        };
    }

    let Ok(slice) = strip_mi_json(&text) else {
        return XiaomiQrPoll {
            state: "waiting".to_string(),
            message: "等待扫码".to_string(),
            credentials: None,
        };
    };
    let Ok(json) = serde_json::from_str::<Value>(slice) else {
        return XiaomiQrPoll {
            state: "waiting".to_string(),
            message: "等待扫码".to_string(),
            credentials: None,
        };
    };

    let code = json.get("code").and_then(Value::as_i64).unwrap_or(0);
    if code != 0 {
        let streak = {
            let mut sessions = state.qr_sessions.lock().await;
            match sessions.get_mut(session_id) {
                Some(session) => {
                    session.non_zero_streak += 1;
                    session.non_zero_streak
                }
                None => {
                    return XiaomiQrPoll {
                        state: "failed".to_string(),
                        message: "二维码登录已取消".to_string(),
                        credentials: None,
                    }
                }
            }
        };
        // songloft 实测：小米 lp 偶发非零码，连续两次才判过期。
        if streak < 2 {
            return XiaomiQrPoll {
                state: "waiting".to_string(),
                message: "状态同步中，继续等待...".to_string(),
                credentials: None,
            };
        }
        state.qr_sessions.lock().await.remove(session_id);
        return XiaomiQrPoll {
            state: "expired".to_string(),
            message: format!("二维码已失效：{}", value_as_string(json.get("desc"))),
            credentials: None,
        };
    }

    {
        let mut sessions = state.qr_sessions.lock().await;
        if let Some(session) = sessions.get_mut(session_id) {
            session.non_zero_streak = 0;
        }
    }

    let pass_token = value_as_string(json.get("passToken"));
    let user_id = crate::auth::extract_json_field(slice, "userId")
        .unwrap_or_else(|| value_as_string(json.get("userId")));
    let c_user_id = value_as_string(json.get("cUserId"));
    if pass_token.is_empty() || user_id.is_empty() {
        return XiaomiQrPoll {
            state: "waiting".to_string(),
            message: "已扫码，请在手机上确认登录".to_string(),
            credentials: None,
        };
    }

    let exchanged = exchange_pass_token(
        &state.http,
        &user_id,
        &pass_token,
        &device_id,
        &c_user_id,
        jar,
    )
    .await;

    match exchanged {
        Ok((credentials, _)) => {
            // 二次确认会话仍有效，避免换取 token 期间被取消仍写入登录态。
            {
                let mut sessions = state.qr_sessions.lock().await;
                if sessions.remove(session_id).is_none() {
                    return XiaomiQrPoll {
                        state: "failed".to_string(),
                        message: "二维码登录已取消".to_string(),
                        credentials: None,
                    };
                }
            }
            // 写入凭据与推进版本号在同一把 session 锁内完成，避免并发续期读到错位状态。
            if let Err(err) = state.set_session(credentials.clone()) {
                echo_native_log::warn(format!("写入小米登录会话失败: {err}"));
            }
            if let Ok(mut times) = state.login_guard.lock() {
                times.clear();
            }
            echo_native_log::info("小米音箱扫码登录成功");
            XiaomiQrPoll {
                state: "confirmed".to_string(),
                message: "登录成功".to_string(),
                credentials: Some(credentials),
            }
        }
        Err(err) => {
            echo_native_log::warn(format!("小米扫码换取 serviceToken 失败: {err}"));
            state.qr_sessions.lock().await.remove(session_id);
            if let Ok(mut times) = state.login_guard.lock() {
                times.push(now_ms());
            }
            XiaomiQrPoll {
                state: "failed".to_string(),
                message: err,
                credentials: None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_login_url_returns_empty_string_and_keeps_qr_image() {
        // 缺少 loginUrl 时不能回退成长轮询地址 lp，否则扫码无法登录。
        let resp = json!({
            "code": 0,
            "qr": "https://account.xiaomi.com/qr/image?t=1",
            "lp": "https://account.xiaomi.com/longPolling/loginUrl?t=1",
            "qrTips": "使用小米账号扫码登录"
        });
        let (qr_image_url, login_url, poll_url, qr_tips) =
            parse_qr_start_response(&resp).unwrap();
        assert!(login_url.is_empty());
        assert_eq!(qr_image_url, "https://account.xiaomi.com/qr/image?t=1");
        assert_eq!(
            poll_url.as_str(),
            "https://account.xiaomi.com/longPolling/loginUrl?t=1"
        );
        assert_eq!(qr_tips, "使用小米账号扫码登录");
    }

    #[test]
    fn present_login_url_is_preserved() {
        let resp = json!({
            "code": 0,
            "qr": "https://account.xiaomi.com/qr/image?t=2",
            "loginUrl": "https://account.xiaomi.com/longPolling/loginUrl?t=2",
            "lp": "https://account.xiaomi.com/longPolling/loginUrl?t=3"
        });
        let (_, login_url, _, _) = parse_qr_start_response(&resp).unwrap();
        assert_eq!(
            login_url,
            "https://account.xiaomi.com/longPolling/loginUrl?t=2"
        );
    }

    #[test]
    fn invalid_lp_is_rejected() {
        let resp = json!({
            "code": 0,
            "qr": "https://account.xiaomi.com/qr/image?t=1",
            "lp": "https://evil.com/longPolling"
        });
        assert!(parse_qr_start_response(&resp).is_err());
    }

    #[test]
    fn xiaomi_host_strictly_matches_domain_boundary() {
        let ok = [
            "https://account.xiaomi.com/pass/serviceLogin",
            "https://sts.mi.com/sts",
            "https://api2.mina.mi.com/sts",
            "https://xiaomi.com/longPolling",
        ];
        for raw in ok {
            assert!(is_xiaomi_host(&Url::parse(raw).unwrap()), "应允许: {raw}");
        }
        let bad = [
            // 明文 http 降级一律拒绝。
            "http://account.xiaomi.com/pass/serviceLogin",
            "http://account.xiaomi.com/longPolling",
            "http://sts.mi.com/sts",
            "https://evil.com/redirect",
            "https://evilxiaomi.com/pass/serviceLogin",
            "https://xiaomi.com.evil.com/pass/serviceLogin",
            "https://evilmi.com/",
            "https://xiaomi.com@evil.com/",
            "https://account.xiaomi.com@evil.com/",
            "https://user:pass@account.xiaomi.com/",
            "ftp://account.xiaomi.com/longPolling",
            "javascript:alert(1)",
        ];
        for raw in bad {
            assert!(!is_xiaomi_host(&Url::parse(raw).unwrap()), "应拒绝: {raw}");
        }
    }

    #[test]
    fn http_lp_is_rejected_by_poll_url_validation() {
        // 长轮询地址 lp 为明文 http 时必须返回 None，防止 Cookie 经明文通道泄漏。
        let resp = json!({
            "code": 0,
            "qr": "https://account.xiaomi.com/qr/image?t=1",
            "lp": "http://account.xiaomi.com/longPolling/loginUrl?t=1"
        });
        let err = parse_qr_start_response(&resp).unwrap_err();
        assert!(err.contains("lp"), "应提示长轮询地址非法，实际: {err}");
    }

    #[test]
    fn valid_poll_url_requires_https_xiaomi_host() {
        // 合法：https 小米白名单域名。
        for raw in [
            "https://account.xiaomi.com/longPolling/loginUrl?t=1",
            "https://sts.mi.com/longPolling",
            "https://api2.mina.mi.com/longPolling",
        ] {
            assert!(valid_poll_url(raw).is_some(), "应允许: {raw}");
        }
        // 非法：http 降级、伪装子域、@ 伪装 authority、非 https 协议与不可解析地址。
        for raw in [
            "http://account.xiaomi.com/longPolling/loginUrl?t=1",
            "http://api2.mina.mi.com/longPolling",
            "https://evilxiaomi.com/longPolling",
            "https://xiaomi.com.evil.com/longPolling",
            "https://evilmi.com/longPolling",
            "https://xiaomi.com@evil.com/longPolling",
            "https://account.xiaomi.com@evil.com/longPolling",
            "https://user:pass@account.xiaomi.com/longPolling",
            "ftp://account.xiaomi.com/longPolling",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(valid_poll_url(raw).is_none(), "应拒绝: {raw}");
        }
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    /// 手动联调：`cargo test --offline --lib live_qr_long_poll_timeout_is_waiting -- --ignored`
    /// 验证真实小米长轮询超时后归类为 `waiting / 等待扫码`，且 Cookie 头不含 EXPIRED。
    #[tokio::test]
    #[ignore = "手动联网联调小米长轮询"]
    async fn live_qr_long_poll_timeout_is_waiting() {
        let state = crate::state();
        let started = start_qr_login(state).await.expect("start_qr_login failed");
        assert!(!started.login_url.is_empty());

        // 用 4 秒短超时验证超时归类（服务端真实挂起超过 60 秒）。
        let poll =
            poll_qr_login_with_timeout(state, &started.session_id, Duration::from_secs(4)).await;
        assert_eq!(
            poll.state, "waiting",
            "unexpected poll message: {}",
            poll.message
        );
        assert_eq!(poll.message, "等待扫码");

        let cookie = {
            let sessions = state.qr_sessions.lock().await;
            let session = sessions.get(&started.session_id).expect("session alive");
            let url = Url::parse(&session.poll_url).unwrap();
            session.jar.header_for(&url)
        };
        assert!(
            !cookie.contains("EXPIRED"),
            "stale EXPIRED cookie leaked: {cookie}"
        );
        cancel_qr_login(state, &started.session_id).await;
    }
}
