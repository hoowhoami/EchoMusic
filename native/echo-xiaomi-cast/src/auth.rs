//! 小米账号认证：扫码登录、passToken 换 micoapi serviceToken、手动跟随 STS 重定向。
//!
//! 协议流程参考：
//! - XiaoaiCast-Pro（MIT）`xiaomi/MiAccount.kt`、`xiaomi/QRLogin.kt`（UA 与限速策略）
//! - songloft-plugin-miot（Apache-2.0）`src/mina/auth.ts`、`src/qrcode/qrcode.ts`
//!   （大整数 nonce 原始字符串提取、连续两次非零码才判二维码过期、`_userIdNeedEncrypt`）
//!
//! 安全约束：
//! - 登录换票请求及其 3xx 跳转仅允许 `https:` 的小米白名单域名（`xiaomi.com` / `mi.com` 及其子域）；
//! - 不把 passToken / serviceToken / ssecurity 写进日志或错误消息。

use std::collections::BTreeMap;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use md5::Md5;
use rand::RngCore;
use reqwest::header::{COOKIE, LOCATION, SET_COOKIE, USER_AGENT};
use reqwest::{Client, StatusCode, Url};
use serde_json::Value;
use sha1::{Digest, Sha1};

use crate::types::XiaomiCredentials;

pub const ACCOUNT_BASE: &str = "https://account.xiaomi.com";
pub const MINA_BASE: &str = "https://api2.mina.mi.com";
pub const MINA_SID: &str = "micoapi";
pub const QR_SID: &str = "mijia";
/// 米家 iOS App UA：passToken 换 micoapi serviceToken 与 MiNA 请求使用，降低风控拦截概率。
pub const UA_MIHOME: &str = "APP/com.xiaomi.mihome APPV/60209 iosPassportSDK/3.9.0 iOS/17.5.1";
pub const LOGIN_WINDOW_MS: f64 = 300_000.0;
pub const LOGIN_MAX_FAILURES: usize = 5;
const MAX_REDIRECTS: usize = 10;

pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

pub fn smarthome_ua(device_id: &str) -> String {
    format!("Android-7.1.1-1.0.0-ONEPLUS A3010-136-{device_id} APP/xiaomi.smarthome APPV/62830")
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    hex_lower(&buf)
}

pub fn random_alphanumeric(len: usize) -> String {
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut out = String::with_capacity(len);
    for _ in 0..len {
        let idx = (rand::random::<u32>() as usize) % CHARS.len();
        out.push(CHARS[idx] as char);
    }
    out
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

pub fn md5_hex_upper(input: &str) -> String {
    let digest = Md5::digest(input.as_bytes());
    hex_lower(&digest).to_ascii_uppercase()
}

pub fn client_sign(nonce: &str, ssecurity: &str) -> String {
    let input = format!("nonce={nonce}&{ssecurity}");
    let digest = Sha1::digest(input.as_bytes());
    STANDARD.encode(digest)
}

pub fn build_http_client() -> Result<Client, String> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(35))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))
}

#[derive(Clone, Debug)]
pub struct CookieEntry {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub host_only: bool,
}

#[derive(Clone, Debug, Default)]
pub struct CookieJar {
    pub entries: Vec<CookieEntry>,
}

impl CookieJar {
    /// 按名称去重：认证会话内同名 Cookie 只保留最新值，避免不同 Path/Domain 的旧值混进请求头。
    pub fn set(&mut self, name: &str, value: &str, domain: &str, path: &str, host_only: bool) {
        let domain = domain.trim_start_matches('.').to_ascii_lowercase();
        self.entries.retain(|e| e.name != name);
        self.entries.push(CookieEntry {
            name: name.to_string(),
            value: value.to_string(),
            domain,
            path: if path.is_empty() { "/" } else { path }.to_string(),
            host_only,
        });
    }

    pub fn store_set_cookie(&mut self, set_cookie: &str, request_url: &Url) {
        let mut parts = set_cookie.split(';');
        let Some(first) = parts.next() else {
            return;
        };
        let Some((raw_name, raw_value)) = first.split_once('=') else {
            return;
        };
        let name = raw_name.trim();
        if name.is_empty() {
            return;
        }
        let value = raw_value.trim().trim_matches('"').to_string();
        let default_domain = request_url.host_str().unwrap_or("").to_ascii_lowercase();
        let mut domain = default_domain.clone();
        let mut host_only = true;
        let mut path = "/".to_string();
        let mut max_age: Option<i64> = None;
        for attr in parts {
            let attr = attr.trim();
            if attr.eq_ignore_ascii_case("secure") || attr.eq_ignore_ascii_case("httponly") {
                continue;
            }
            let Some((k, v)) = attr.split_once('=') else {
                continue;
            };
            let key = k.trim().to_ascii_lowercase();
            if key == "domain" && !v.trim().is_empty() {
                domain = v.trim().trim_start_matches('.').to_ascii_lowercase();
                host_only = false;
            } else if key == "path" && !v.trim().is_empty() {
                path = v.trim().to_string();
            } else if key == "max-age" {
                max_age = v.trim().parse::<i64>().ok();
            }
        }

        // 小米 serviceLogin 会批量下发 `Max-Age=0` / `=EXPIRED` 的清理型 Cookie。
        // 必须识别为删除而非存进 jar，否则 serviceToken=EXPIRED 会污染后续所有请求。
        if value == "EXPIRED" || max_age.map(|age| age <= 0).unwrap_or(false) {
            self.entries.retain(|e| {
                !(e.name == name
                    && (e.domain == domain
                        || e.domain == default_domain
                        || default_domain.ends_with(&format!(".{}", e.domain))))
            });
            return;
        }

        self.set(&name, &value, &domain, &path, host_only);
    }

    pub fn store_from_response(&mut self, headers: &reqwest::header::HeaderMap, request_url: &Url) {
        for value in headers.get_all(SET_COOKIE).iter() {
            if let Ok(text) = value.to_str() {
                self.store_set_cookie(text, request_url);
            }
        }
    }

    pub fn value(&self, name: &str) -> Option<String> {
        self.entries
            .iter()
            .rev()
            .find(|e| e.name == name && !e.value.is_empty() && e.value != "EXPIRED")
            .map(|e| e.value.clone())
    }

    pub fn header_for(&self, url: &Url) -> String {
        let host = url.host_str().unwrap_or("").to_ascii_lowercase();
        let path = url.path();
        let mut pairs: BTreeMap<&str, &str> = BTreeMap::new();
        for e in &self.entries {
            let domain_ok = if e.host_only {
                host == e.domain
            } else {
                host == e.domain || host.ends_with(&format!(".{}", e.domain))
            };
            if domain_ok && path.starts_with(&e.path) {
                pairs.insert(&e.name, &e.value);
            }
        }
        pairs
            .into_iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; ")
    }
}

pub fn merge_cookie_headers(base: &str, overlay: &str) -> String {
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for part in base.split(';').chain(overlay.split(';')) {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if let Some((k, v)) = part.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map.into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

/// 小米接口响应常带 `&&&START&&&` 前缀；提取首个 `{` 到最后一个 `}` 的 JSON 文本。
pub fn strip_mi_json(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.starts_with('<') {
        return Err("小米返回了登录页 HTML，可能触发风控或凭据失效，请改用扫码登录".to_string());
    }
    let start = raw.find('{').ok_or_else(|| {
        let preview: String = trimmed.chars().take(120).collect();
        format!("小米接口返回非 JSON：{preview}")
    })?;
    let end = raw
        .rfind('}')
        .ok_or_else(|| "小米接口 JSON 不完整".to_string())?;
    if end < start {
        return Err("小米接口 JSON 不完整".to_string());
    }
    Ok(&raw[start..=end])
}

/// 从原始 JSON 文本提取字符串或整数型字段，避免大整数在浮点解析中丢失精度。
pub fn extract_json_field(raw: &str, field: &str) -> Option<String> {
    let needle = format!("\"{field}\"");
    let mut search_from = 0;
    while let Some(rel) = raw[search_from..].find(&needle) {
        let abs = search_from + rel;
        let mut rest = &raw[abs + needle.len()..];
        rest = rest.trim_start();
        if let Some(after_colon) = rest.strip_prefix(':') {
            let value_part = after_colon.trim_start();
            if let Some(quoted) = value_part.strip_prefix('"') {
                let mut out = String::new();
                let mut escaped = false;
                for ch in quoted.chars() {
                    if escaped {
                        out.push(ch);
                        escaped = false;
                    } else if ch == '\\' {
                        escaped = true;
                    } else if ch == '"' {
                        return Some(out);
                    } else {
                        out.push(ch);
                    }
                }
                return None;
            }
            let digits: String = value_part
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '-')
                .collect();
            if !digits.is_empty() {
                return Some(digits);
            }
        }
        search_from = abs + needle.len();
    }
    None
}

pub fn value_as_string(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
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

fn ensure_http_url(url: &Url) -> Result<(), String> {
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!("不支持的跳转协议: {}", url.scheme()));
    }
    Ok(())
}

/// 登录换票相关 URL 白名单校验：仅允许 `https:` 且主机属于小米域名（xiaomi.com / mi.com 及其子域）。
/// 用于阻止携带 passToken / clientSign 的请求被重定向到非小米域名或明文 HTTP 地址。
pub(crate) fn is_allowed_auth_redirect_url(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    parsed.scheme() == "https" && crate::qr::is_xiaomi_host(&parsed)
}

/// 登录换票请求/跳转地址的强校验入口：不满足白名单时直接拒绝，调用方不得发出携带凭据的请求。
fn ensure_auth_redirect_url(url: &Url) -> Result<(), String> {
    if !is_allowed_auth_redirect_url(url.as_str()) {
        return Err("拒绝跳转到非小米安全域名或明文 HTTP 地址".to_string());
    }
    Ok(())
}

pub async fn send_get(
    client: &Client,
    url: &Url,
    user_agent: &str,
    cookie: &str,
    timeout: Duration,
) -> Result<reqwest::Response, String> {
    ensure_http_url(url)?;
    let mut req = client
        .get(url.clone())
        .header(USER_AGENT, user_agent)
        .timeout(timeout);
    if !cookie.is_empty() {
        req = req.header(COOKIE, cookie);
    }
    req.send().await.map_err(|e| format!("网络请求失败: {e}"))
}

/// 从单条 Set-Cookie 中读取指定名称的有效值（忽略 Max-Age<=0 或 EXPIRED 清理项）。
fn fresh_set_cookie_value(set_cookie: &str, target_name: &str) -> Option<String> {
    let mut parts = set_cookie.split(';');
    let first = parts.next()?.trim();
    let (raw_name, raw_value) = first.split_once('=')?;
    if raw_name.trim() != target_name {
        return None;
    }
    let value = raw_value.trim().trim_matches('"').to_string();
    if value.is_empty() || value == "EXPIRED" {
        return None;
    }
    for attr in parts {
        if let Some((k, v)) = attr.trim().split_once('=') {
            if k.trim().eq_ignore_ascii_case("max-age") {
                if let Ok(age) = v.trim().parse::<i64>() {
                    if age <= 0 {
                        return None;
                    }
                }
            }
        }
    }
    Some(value)
}

/// 访问 STS location 并手动跟随 3xx，逐跳收集 Set-Cookie 中的 serviceToken。
pub async fn security_token_service(
    client: &Client,
    jar: &mut CookieJar,
    location: &str,
    nonce: &str,
    ssecurity: &str,
    user_agent: &str,
    extra_cookie: &str,
) -> Result<String, String> {
    if location.is_empty() || nonce.is_empty() || ssecurity.is_empty() {
        return Err("鉴权响应缺少 location / nonce / ssecurity".to_string());
    }
    let sign = client_sign(nonce, ssecurity);
    let mut url = Url::parse(location).map_err(|e| format!("location 非法: {e}"))?;
    url.query_pairs_mut()
        .append_pair("_userIdNeedEncrypt", "true")
        .append_pair("clientSign", &sign);

    for _ in 0..MAX_REDIRECTS {
        // 每一跳（含首跳）都必须通过 https + 小米域名白名单校验，避免 Cookie / clientSign 外泄。
        ensure_auth_redirect_url(&url)?;
        // STS 域名可能落在 mi.com 下，对齐 miservice 显式带 userId / deviceId，
        // 同时不放宽 CookieJar 自身的域名作用域。
        let cookie = merge_cookie_headers(&jar.header_for(&url), extra_cookie);
        let resp = send_get(client, &url, user_agent, &cookie, Duration::from_secs(15)).await?;
        let status = resp.status();
        // 只认当前 STS 响应链中新下发的非作废 serviceToken，绝不在跳转第一跳误取
        // CookieJar 里此前残留的 serviceToken=EXPIRED 当作成功。
        let mut token_this_response: Option<String> = None;
        for header in resp.headers().get_all(SET_COOKIE).iter() {
            let Ok(text) = header.to_str() else {
                continue;
            };
            if let Some(token) = fresh_set_cookie_value(text, "serviceToken") {
                token_this_response = Some(token);
            }
        }
        jar.store_from_response(resp.headers(), &url);
        if let Some(token) = token_this_response {
            return Ok(token);
        }
        if is_redirect(status) {
            let location_header = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| format!("STS 重定向 {status} 缺少 Location"))?;
            let next = url
                .join(location_header)
                .map_err(|e| format!("STS Location 解析失败: {e}"))?;
            ensure_auth_redirect_url(&next)?;
            url = next;
            continue;
        }
        let _ = resp.bytes().await;
        return Err(format!(
            "获取 serviceToken 失败：HTTP {status} 未下发有效 serviceToken"
        ));
    }
    Err("获取 serviceToken 重定向次数过多".to_string())
}

fn describe_login_error(json: &Value, fallback: &str) -> String {
    let code = json
        .get("code")
        .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse::<i64>().ok()))
        .unwrap_or(-1);
    let desc = {
        let d = value_as_string(json.get("description"));
        if d.is_empty() {
            value_as_string(json.get("desc"))
        } else {
            d
        }
    };
    match code {
        70016 => "passToken 已过期或无效（70016），请重新扫码或在浏览器重新登录小米账号后复制"
            .to_string(),
        87001 => "小米要求人机验证（87001），已拒绝继续尝试，请改用扫码登录".to_string(),
        _ => {
            if desc.is_empty() {
                format!("{fallback} (code={code})")
            } else {
                format!("{fallback}：{desc} (code={code})")
            }
        }
    }
}

/// 校验会写入 Cookie / 请求头的账号字段：拒绝 ASCII 控制字符（如 `\r\n`）与分号 `;`，
/// 防止借助 `; userId=999` 或换行注入额外 Cookie / 请求头字段。
fn validate_cookie_field(name: &str, raw: &str) -> Result<(), String> {
    if raw.chars().any(|c| c.is_ascii_control() || c == ';') {
        return Err(format!("{name} 包含非法控制字符或分号"));
    }
    Ok(())
}

/// 用 userId + passToken 换取 `micoapi` 的 serviceToken。
pub async fn exchange_pass_token(
    client: &Client,
    user_id: &str,
    pass_token: &str,
    device_id: &str,
    c_user_id: &str,
    mut jar: CookieJar,
) -> Result<(XiaomiCredentials, CookieJar), String> {
    // 入口处先对 trim 之前的原始输入统一校验四个会进入 Cookie 头的参数：
    // 只要包含 ASCII 控制字符或分号 `;` 即直接拒绝，绝不发出网络请求（覆盖循环内每一跳）。
    validate_cookie_field("passToken", pass_token)?;
    validate_cookie_field("userId", user_id)?;
    validate_cookie_field("deviceId", device_id)?;
    validate_cookie_field("cUserId", c_user_id)?;
    let uid = user_id.trim();
    let ptk = pass_token.trim();
    if uid.is_empty() || ptk.is_empty() {
        return Err("请填写小米 userId 和 passToken".to_string());
    }
    for (name, value) in [
        ("sdkVersion", "3.9"),
        ("deviceId", device_id),
        ("userId", uid),
        ("passToken", ptk),
    ] {
        jar.set(name, value, "xiaomi.com", "/", false);
    }
    if !c_user_id.trim().is_empty() {
        jar.set("cUserId", c_user_id.trim(), "xiaomi.com", "/", false);
    }

    let explicit_cookie =
        format!("sdkVersion=3.9; deviceId={device_id}; userId={uid}; passToken={ptk}");
    let mut url = Url::parse(&format!(
        "{ACCOUNT_BASE}/pass/serviceLogin?sid={MINA_SID}&_json=true"
    ))
    .map_err(|e| e.to_string())?;

    for _ in 0..5 {
        // 初始请求与每一跳重定向都必须是 https 小米白名单域名，否则不发送含 passToken 的 Cookie。
        ensure_auth_redirect_url(&url)?;
        let cookie = merge_cookie_headers(&jar.header_for(&url), &explicit_cookie);
        let resp = send_get(client, &url, UA_MIHOME, &cookie, Duration::from_secs(15)).await?;
        let status = resp.status();
        jar.store_from_response(resp.headers(), &url);
        if is_redirect(status) {
            let location_header = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| format!("serviceLogin 重定向 {status} 缺少 Location"))?;
            let next = url
                .join(location_header)
                .map_err(|e| format!("serviceLogin Location 解析失败: {e}"))?;
            ensure_auth_redirect_url(&next)?;
            url = next;
            continue;
        }
        let text = resp
            .text()
            .await
            .map_err(|e| format!("读取小米登录响应失败: {e}"))?;
        let slice = strip_mi_json(&text)?;
        let json: Value =
            serde_json::from_str(slice).map_err(|e| format!("解析 serviceLogin JSON 失败: {e}"))?;
        let code = json.get("code").and_then(Value::as_i64).unwrap_or(-1);
        let location = value_as_string(json.get("location"));
        if code != 0 || location.is_empty() {
            return Err(describe_login_error(
                &json,
                "passToken 换取 serviceToken 失败",
            ));
        }
        // nonce 可能是 19 位大整数，优先按原始文本提取，serde_json 数字仅作兜底。
        let nonce = extract_json_field(slice, "nonce")
            .unwrap_or_else(|| value_as_string(json.get("nonce")));
        let ssecurity = value_as_string(json.get("ssecurity"));
        let resolved_uid = {
            let from_json = extract_json_field(slice, "userId")
                .unwrap_or_else(|| value_as_string(json.get("userId")));
            if from_json.is_empty() {
                uid.to_string()
            } else {
                from_json
            }
        };
        let token = security_token_service(
            client,
            &mut jar,
            &location,
            &nonce,
            &ssecurity,
            UA_MIHOME,
            &format!("userId={resolved_uid}; deviceId={device_id}"),
        )
        .await?;
        let ssecurity_final = if ssecurity.is_empty() {
            jar.value("ssecurity").unwrap_or_default()
        } else {
            ssecurity
        };
        let credentials = XiaomiCredentials {
            user_id: resolved_uid,
            service_token: token,
            ssecurity: ssecurity_final,
            pass_token: ptk.to_string(),
            c_user_id: jar
                .value("cUserId")
                .unwrap_or_else(|| c_user_id.to_string()),
            device_id: device_id.to_string(),
            obtained_at_ms: now_ms(),
        };
        return Ok((credentials, jar));
    }
    Err("passToken 登录重定向次数过多".to_string())
}

pub fn pass_token_device_id(user_id: &str) -> String {
    let md5 = md5_hex_upper(&format!("echo_xiaomi_cast_{}", user_id.trim()));
    md5.chars().take(16).collect()
}

pub fn remaining_lock_seconds(fail_times: &[f64], now: f64) -> u32 {
    let window_start = now - LOGIN_WINDOW_MS;
    let mut recent: Vec<f64> = fail_times
        .iter()
        .copied()
        .filter(|t| *t > window_start)
        .collect();
    recent.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    if recent.len() < LOGIN_MAX_FAILURES {
        return 0;
    }
    let unlock_at = recent[0] + LOGIN_WINDOW_MS;
    ((unlock_at - now) / 1000.0).max(0.0).ceil() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_prefix_and_big_nonce_preserve_exact_digits() {
        let raw = "&&&START&&&{\"code\":0,\"cUserId\":\"abc\",\"userId\":3123456789,\"nonce\":1610098522385872896,\"ssecurity\":\"sec+/=\",\"location\":\"https://sts.api.mina.mi.com/sts?a=1\"}";
        let slice = strip_mi_json(raw).unwrap();
        let parsed: Value = serde_json::from_str(slice).unwrap();
        assert_eq!(
            extract_json_field(slice, "nonce").unwrap(),
            "1610098522385872896"
        );
        assert_eq!(value_as_string(parsed.get("nonce")), "1610098522385872896");
        assert_eq!(extract_json_field(slice, "userId").unwrap(), "3123456789");
        assert!(strip_mi_json("<!doctype html><html></html>").is_err());
    }

    #[test]
    fn client_sign_matches_reference_sha1_base64() {
        // 对齐 miservice: base64(sha1("nonce=123456&ssecurity"))
        assert_eq!(
            client_sign("123456", "ssecurity"),
            STANDARD.encode(Sha1::digest(b"nonce=123456&ssecurity"))
        );
    }

    #[test]
    fn cookie_jar_handles_domain_scope_and_replaces_old_values() {
        let mut jar = CookieJar::default();
        let url = Url::parse("https://account.xiaomi.com/pass/serviceLogin").unwrap();
        jar.store_set_cookie("userId=100; Path=/; Domain=.xiaomi.com", &url);
        jar.store_set_cookie("localOnly=1; Path=/", &url);
        jar.store_set_cookie("userId=200; Path=/; Domain=.xiaomi.com", &url);
        let sts_url = Url::parse("https://sts.xiaomi.com/sts").unwrap();
        assert!(jar.header_for(&sts_url).contains("userId=200"));
        assert!(!jar.header_for(&sts_url).contains("localOnly"));
        let mi_host = Url::parse("https://sts.api.mina.mi.com/sts").unwrap();
        assert!(!jar.header_for(&mi_host).contains("userId"));
        assert!(jar.header_for(&url).contains("localOnly=1"));
        assert_eq!(jar.value("userId").as_deref(), Some("200"));
    }

    #[test]
    fn cookie_jar_drops_max_age_zero_expired_cookies_and_stale_service_token() {
        let mut jar = CookieJar::default();
        let url = Url::parse("https://account.xiaomi.com/pass/serviceLogin").unwrap();
        jar.set("serviceToken", "old-token", "xiaomi.com", "/", false);
        jar.store_set_cookie(
            "serviceToken=EXPIRED; Domain=.xiaomi.com; Max-Age=0; Path=/",
            &url,
        );
        jar.store_set_cookie("serviceToken=EXPIRED; Max-Age=0; Path=/", &url);
        jar.store_set_cookie(
            "userId=EXPIRED; Domain=.xiaomi.com; Max-Age=0; Path=/",
            &url,
        );
        assert!(jar.value("serviceToken").is_none());
        let header = jar.header_for(&url);
        assert!(
            !header.contains("EXPIRED"),
            "header should not contain EXPIRED: {header}"
        );
        assert!(
            !header.contains("serviceToken"),
            "deleted cookie must be removed: {header}"
        );

        // 新鲜有效 cookie 仍可正常写入并读取。
        jar.store_set_cookie(
            "serviceToken=REAL_TOKEN; Domain=.xiaomi.com; Max-Age=86400; Path=/",
            &url,
        );
        assert_eq!(jar.value("serviceToken").as_deref(), Some("REAL_TOKEN"));
        assert_eq!(
            fresh_set_cookie_value("serviceToken=REAL_TOKEN; Path=/", "serviceToken").as_deref(),
            Some("REAL_TOKEN")
        );
        assert_eq!(
            fresh_set_cookie_value("serviceToken=EXPIRED; Max-Age=0; Path=/", "serviceToken"),
            None
        );
    }

    #[test]
    fn merge_cookie_headers_deduplicates_by_name() {
        let merged = merge_cookie_headers("userId=1; deviceId=A", "passToken=P; userId=2");
        assert_eq!(merged, "deviceId=A; passToken=P; userId=2");
    }

    #[test]
    fn login_guard_locks_after_five_failures_in_window() {
        let now = 10_000_000.0;
        assert_eq!(remaining_lock_seconds(&[now - 1000.0; 4], now), 0);
        let five = [now - 2000.0, now - 1500.0, now - 1000.0, now - 500.0, now];
        let remain = remaining_lock_seconds(&five, now);
        assert!(remain >= 298 && remain <= 300);
        assert_eq!(remaining_lock_seconds(&[now - 301_000.0; 5], now), 0);
    }

    #[test]
    fn pass_token_device_id_is_stable_16_hex_chars() {
        let id = pass_token_device_id("12345");
        assert_eq!(id.len(), 16);
        assert_eq!(id, pass_token_device_id("12345"));
    }

    #[test]
    fn auth_redirect_url_only_allows_https_xiaomi_hosts() {
        // 允许：https 协议且为 xiaomi.com / mi.com 及其子域。
        for raw in [
            "https://account.xiaomi.com/pass/serviceLogin?sid=micoapi&_json=true",
            "https://sts.mi.com/sts?a=1",
            "https://api2.mina.mi.com/sts",
        ] {
            assert!(is_allowed_auth_redirect_url(raw), "应允许: {raw}");
        }

        // 拒绝：明文 http、非小米域名、域名后缀伪装、带 @ 的伪装 authority 与非法协议。
        for raw in [
            "http://account.xiaomi.com/pass/serviceLogin",
            "https://evil.com/redirect",
            "https://evilxiaomi.com/pass/serviceLogin",
            "https://xiaomi.com.evil.com/pass/serviceLogin",
            "https://xiaomi.com@evil.com/",
            "https://evil.com@account.xiaomi.com/",
            "https://user:pass@account.xiaomi.com/",
            "https://evilmi.com/",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(!is_allowed_auth_redirect_url(raw), "应拒绝: {raw}");
        }
    }

    #[test]
    fn auth_redirect_url_validation_rejects_relative_free_garbage() {
        // 非法 URL 解析失败时同样拒绝，避免调用方跳过校验。
        assert!(!is_allowed_auth_redirect_url(""));
        assert!(!is_allowed_auth_redirect_url("//account.xiaomi.com/sts"));
    }

    #[tokio::test]
    async fn exchange_pass_token_rejects_control_chars_in_pass_token() {
        let client = build_http_client().unwrap();
        // 含 \r\n 时必须在入口直接拒绝，绝不发出网络请求。
        let err = exchange_pass_token(
            &client,
            "12345",
            "TOKEN\r\nX-Injected: 1",
            "device",
            "",
            Default::default(),
        )
        .await
        .unwrap_err();
        assert_eq!(err, "passToken 包含非法控制字符或分号");

        // 仅含空白仍按原有空值提示拒绝。
        let err_empty = exchange_pass_token(
            &client,
            "12345",
            "   ",
            "device",
            "",
            Default::default(),
        )
        .await
        .unwrap_err();
        assert!(err_empty.contains("请填写小米 userId 和 passToken"));
    }

    #[tokio::test]
    async fn exchange_pass_token_rejects_cookie_injection_in_all_fields() {
        // 1ms 超时只是兜底：合法校验必须在发起任何网络请求前同步返回 Err。
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(1))
            .build()
            .unwrap();

        // passToken：分号注入、分号结尾、换行注入（含首尾换行，必须在 trim 之前拦下）。
        for bad in [
            "TOKEN; userId=999",
            "TOKEN;",
            "TOKEN\r\nX-Injected: 1",
            "\r\nTOKEN",
            "TOKEN\n",
        ] {
            let err = exchange_pass_token(&client, "12345", bad, "device", "", Default::default())
                .await
                .unwrap_err();
            assert_eq!(
                err, "passToken 包含非法控制字符或分号",
                "passToken 非法输入: {bad:?}"
            );
        }

        // userId：分号注入与控制字符。
        for bad in ["12345; userId=999", "12345;", "12345\r\nX: 1", "12345\n"] {
            let err = exchange_pass_token(&client, bad, "TOKEN", "device", "", Default::default())
                .await
                .unwrap_err();
            assert_eq!(
                err, "userId 包含非法控制字符或分号",
                "userId 非法输入: {bad:?}"
            );
        }

        // deviceId：换行注入与分号注入。
        for bad in ["dev\r\nX-Injected: 1", "dev; userId=999", "dev;"] {
            let err = exchange_pass_token(&client, "12345", "TOKEN", bad, "", Default::default())
                .await
                .unwrap_err();
            assert_eq!(
                err, "deviceId 包含非法控制字符或分号",
                "deviceId 非法输入: {bad:?}"
            );
        }

        // cUserId：分号注入与控制字符。
        for bad in ["cuser; userId=999", "cuser;", "cuser\r\nX: 1", "cuser\n"] {
            let err = exchange_pass_token(&client, "12345", "TOKEN", "device", bad, Default::default())
                .await
                .unwrap_err();
            assert_eq!(
                err, "cUserId 包含非法控制字符或分号",
                "cUserId 非法输入: {bad:?}"
            );
        }
    }
}
