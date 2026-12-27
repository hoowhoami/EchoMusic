//! 无账号态的 ECH HTTPS POST 传输：不经过 API 拦截器、重定向或传输层自动重试。
//! TLS 由 rustls + aws-lc-rs 终结并强制启用 ECH，证书使用系统根证书库校验。
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::header::{HeaderName, HeaderValue};
use rustls::{
    client::{danger::ServerCertVerifier, EchConfig, EchMode},
    crypto::aws_lc_rs,
    ClientConfig, PeerIncompatible,
};
use rustls_platform_verifier::Verifier as PlatformVerifier;
use std::{
    collections::HashMap,
    error::Error,
    net::{IpAddr, SocketAddr},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};
use url::Url;

pub const LIMIT: usize = 1024 * 1024;

// 单个非最后候选在连接阶段允许消耗的上限，避免一个黑洞代理耗尽全部总预算。
const MAX_CANDIDATE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

// 平台根证书校验器与具体 ECH 配置、代理和超时无关，进程内只初始化并缓存校验器 Arc；
// 不缓存 Client/ClientConfig，避免把动态代理 URL 和连接超时固化进可复用客户端。
static PLATFORM_VERIFIER: OnceLock<Result<Arc<dyn ServerCertVerifier>, ()>> = OnceLock::new();

pub struct PostInput {
    pub url: String,
    pub timeout_ms: u32,
    pub config_base64: String,
    pub body: Vec<u8>,
    pub headers: HashMap<String, String>,
    /// 按顺序尝试的代理 URL；空字符串表示 DIRECT 直连。
    pub proxy_urls: Vec<String>,
    /// DIRECT 时使用的目标域名解析结果（来自 DoH），避免污染的系统 DNS 覆盖 SNI 路由。
    pub resolve_ips: Vec<String>,
    /// DIRECT 所需的 DoH 解析已明确失败；直连候选直接失败并交由后续代理候选。
    pub direct_resolve_failed: bool,
}

pub struct PostOutput {
    pub status: u16,
    pub body: Vec<u8>,
    pub headers: HashMap<String, String>,
    pub error: Option<String>,
}

// 内部失败分类决定是否允许切换下一个代理候选：
// 只有连接建立阶段失败（含连接超时与直连解析失败）才允许换路，
// 请求一旦可能已交付对端（响应读取中断、总超时）绝不换路重发。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FailureKind {
    Connect,
    Timeout,
    Transport,
    Read,
    Rejected,
    Limit,
    Invalid,
    // 单个代理 URL 无法解析或配置：跳过该候选继续尝试后续候选，全部候选无效时才对外报 invalid。
    ProxyInvalid,
    Config,
}

impl FailureKind {
    fn can_failover(self) -> bool {
        matches!(self, Self::Connect)
    }

    // 对外保持与参考实现一致的最小诊断码集合，不泄露内部细节。
    fn public_code(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Read => "read",
            Self::Limit => "limit",
            Self::Rejected => "rejected",
            Self::Invalid | Self::ProxyInvalid => "invalid",
            Self::Config => "config",
            Self::Connect | Self::Transport => "transport",
        }
    }
}

fn failure_output(kind: FailureKind) -> PostOutput {
    PostOutput {
        status: 0,
        body: Vec::new(),
        headers: HashMap::new(),
        error: Some(kind.public_code().to_string()),
    }
}

// 只有认证过的 TLS 在 HTTP 之前明确拒绝 ECH 才允许重新查询 DNS 配置。
// 超时、普通断开或 HTTP 失败绝不据此重放请求。
fn rejected(mut err: &(dyn Error + 'static)) -> bool {
    loop {
        if matches!(
            err.downcast_ref::<rustls::Error>(),
            Some(rustls::Error::PeerIncompatible(
                PeerIncompatible::ServerRejectedEncryptedClientHello(_)
            ))
        ) {
            return true;
        }
        if let Some(inner) = err
            .downcast_ref::<std::io::Error>()
            .and_then(|e| e.get_ref())
        {
            err = inner;
        } else if let Some(inner) = err.source() {
            err = inner;
        } else {
            return false;
        }
    }
}

fn parse_config(list: Vec<u8>) -> Result<EchConfig, FailureKind> {
    EchConfig::new(list.into(), aws_lc_rs::hpke::ALL_SUPPORTED_SUITES)
        .map_err(|_| FailureKind::Config)
}

pub fn config_supported(list: &[u8]) -> bool {
    !list.is_empty() && list.len() <= u16::MAX as usize && parse_config(list.to_vec()).is_ok()
}

fn platform_verifier() -> Result<Arc<dyn ServerCertVerifier>, FailureKind> {
    PLATFORM_VERIFIER
        .get_or_init(|| {
            PlatformVerifier::new(aws_lc_rs::default_provider().into())
                .map(|verifier| Arc::new(verifier) as Arc<dyn ServerCertVerifier>)
                .map_err(|_| ())
        })
        .clone()
        .map_err(|_| FailureKind::Config)
}

fn build_tls(config_base64: &str) -> Result<ClientConfig, FailureKind> {
    let list = STANDARD
        .decode(config_base64)
        .map_err(|_| FailureKind::Config)?;
    let ech = parse_config(list)?;
    let verifier = platform_verifier()?;
    let mut tls = ClientConfig::builder_with_provider(aws_lc_rs::default_provider().into())
        .with_ech(EchMode::Enable(ech))
        .map_err(|_| FailureKind::Config)?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    // ECH 传输固定使用 HTTP/1.1，避免 h2 协商与 ECH 配置口径不一致。
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(tls)
}

// 按剩余候选数分配剩余总预算：非最后候选最多使用公平份额且不超过固定上限，
// 为后续候选保留切换空间；最后候选无需再为其它候选预留，直接使用剩余预算。
fn candidate_connect_timeout(remaining: Duration, candidates_left: usize) -> Duration {
    if candidates_left <= 1 {
        return remaining;
    }
    let slots = u32::try_from(candidates_left).unwrap_or(u32::MAX).max(1);
    (remaining / slots)
        .max(Duration::from_millis(1))
        .min(remaining)
        .min(MAX_CANDIDATE_CONNECT_TIMEOUT)
}

fn build_proxy(proxy_url: &str) -> Result<Option<reqwest::Proxy>, FailureKind> {
    if proxy_url.is_empty() {
        return Ok(None);
    }
    reqwest::Proxy::all(proxy_url)
        .map(Some)
        .map_err(|_| FailureKind::ProxyInvalid)
}

fn final_failure_kind(
    last_attempt_error: Option<FailureKind>,
    last_proxy_error: Option<FailureKind>,
) -> FailureKind {
    last_attempt_error
        .or(last_proxy_error)
        .unwrap_or(FailureKind::Connect)
}

fn validate_url(raw: &str) -> Result<Url, FailureKind> {
    let url = Url::parse(raw).map_err(|_| FailureKind::Invalid)?;
    if url.scheme() != "https"
        || url.domain().is_none()
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(FailureKind::Invalid);
    }
    Ok(url)
}

fn build_post(
    client: &reqwest::Client,
    url: Url,
    body: Vec<u8>,
    headers: &HashMap<String, String>,
) -> Result<reqwest::Request, FailureKind> {
    let mut request = client.post(url).body(body);
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if lower == "host" || lower == "content-length" {
            continue;
        }
        let header_name =
            HeaderName::from_bytes(name.as_bytes()).map_err(|_| FailureKind::Invalid)?;
        let header_value = HeaderValue::from_str(value).map_err(|_| FailureKind::Invalid)?;
        request = request.header(header_name, header_value);
    }
    request.build().map_err(|_| FailureKind::Invalid)
}

async fn send_once(
    tls: &ClientConfig,
    url: Url,
    body: &[u8],
    headers: &HashMap<String, String>,
    proxy_url: &str,
    resolve_addrs: &[SocketAddr],
    deadline: Instant,
    candidates_left: usize,
) -> Result<PostOutput, FailureKind> {
    let now = Instant::now();
    if deadline <= now {
        return Err(FailureKind::Timeout);
    }
    let remaining = deadline - now;
    let connect_timeout = candidate_connect_timeout(remaining, candidates_left);
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .tls_backend_preconfigured(tls.clone())
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(connect_timeout)
        .timeout(remaining);
    if let Some(proxy) = build_proxy(proxy_url)? {
        builder = builder.proxy(proxy);
    } else if !resolve_addrs.is_empty() {
        if let Some(host) = url.domain() {
            builder = builder.resolve_to_addrs(host, resolve_addrs);
        }
    }
    let client = builder.build().map_err(|_| FailureKind::Transport)?;
    let request = build_post(&client, url, body.to_vec(), headers)?;
    let response = client.execute(request).await.map_err(|e| {
        if e.is_connect() && rejected(&e) {
            FailureKind::Rejected
        } else if e.is_connect() {
            FailureKind::Connect
        } else if e.is_timeout() {
            FailureKind::Timeout
        } else {
            FailureKind::Transport
        }
    })?;

    let status = response.status().as_u16();
    let mut response_headers = HashMap::new();
    for (name, value) in response.headers().iter() {
        if let Ok(text) = value.to_str() {
            response_headers.insert(name.as_str().to_string(), text.to_string());
        }
    }
    let mut data = Vec::new();
    let mut stream = response;
    while let Some(chunk) = stream.chunk().await.map_err(|_| FailureKind::Read)? {
        if data.len() + chunk.len() > LIMIT {
            return Err(FailureKind::Limit);
        }
        data.extend_from_slice(&chunk);
    }
    Ok(PostOutput {
        status,
        body: data,
        headers: response_headers,
        error: None,
    })
}

pub async fn execute_post(input: PostInput) -> PostOutput {
    if input.timeout_ms == 0
        || input.timeout_ms > 30_000
        || input.config_base64.len() > 90_000
        || input.body.len() > LIMIT
    {
        return failure_output(FailureKind::Invalid);
    }
    let url = match validate_url(&input.url) {
        Ok(url) => url,
        Err(kind) => return failure_output(kind),
    };
    let tls = match build_tls(&input.config_base64) {
        Ok(tls) => tls,
        Err(kind) => return failure_output(kind),
    };
    let resolve_addrs: Vec<SocketAddr> = input
        .resolve_ips
        .iter()
        .filter_map(|ip| ip.parse::<IpAddr>().ok())
        .map(|ip| SocketAddr::new(ip, 443))
        .collect();

    let deadline = Instant::now() + Duration::from_millis(u64::from(input.timeout_ms));
    let candidates: Vec<&str> = if input.proxy_urls.is_empty() {
        vec![""]
    } else {
        input.proxy_urls.iter().map(String::as_str).collect()
    };
    let mut last_attempt_error: Option<FailureKind> = None;
    let mut last_proxy_error: Option<FailureKind> = None;
    for (index, &proxy_url) in candidates.iter().enumerate() {
        let now = Instant::now();
        if now >= deadline {
            last_attempt_error = Some(FailureKind::Timeout);
            break;
        }
        if proxy_url.is_empty() && input.direct_resolve_failed {
            last_attempt_error = Some(FailureKind::Connect);
            continue;
        }
        let candidates_left = candidates.len() - index;
        match send_once(
            &tls,
            url.clone(),
            &input.body,
            &input.headers,
            proxy_url,
            &resolve_addrs,
            deadline,
            candidates_left,
        )
        .await
        {
            Ok(output) => return output,
            // 非法代理 URL 只跳过该候选，不终止整个候选列表；
            // 单独记录，避免覆盖已经发生过的真实连接错误。
            Err(FailureKind::ProxyInvalid) => {
                last_proxy_error = Some(FailureKind::ProxyInvalid);
            }
            Err(kind) => {
                last_attempt_error = Some(kind);
                if !kind.can_failover() {
                    return failure_output(kind);
                }
            }
        }
    }
    failure_output(final_failure_kind(last_attempt_error, last_proxy_error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unusable_dns_candidates_cannot_win() {
        let unknown = [0u8, 5, 0xff, 0xff, 0, 1, 0];
        assert!(!config_supported(&[]));
        assert!(!config_supported(&unknown));
        assert!(!config_supported(&unknown[..1]));
    }

    #[tokio::test]
    async fn request_preserves_content_type_and_opaque_body() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = Url::parse("https://example.invalid/").unwrap();
        let body = vec![0, 255, 0, 128];
        for value in [
            None,
            Some("application/json"),
            Some("text/plain; charset=utf-8"),
            Some("application/octet-stream"),
        ] {
            let mut headers = HashMap::new();
            if let Some(value) = value {
                headers.insert("Content-Type".to_string(), value.to_string());
            }
            let request = build_post(&client, url.clone(), body.clone(), &headers).unwrap();
            assert_eq!(
                request
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .map(|v| v.to_str().unwrap()),
                value
            );
            assert_eq!(request.body().unwrap().as_bytes(), Some(body.as_slice()));
        }
        let mut invalid = HashMap::new();
        invalid.insert("X-Test".to_string(), "invalid\r\nX-Foo: value".to_string());
        assert!(build_post(&client, url, body, &invalid).is_err());
    }

    #[test]
    fn only_explicit_ech_rejection_permits_refresh() {
        let rejection = rustls::Error::PeerIncompatible(
            PeerIncompatible::ServerRejectedEncryptedClientHello(None),
        );
        assert!(rejected(&std::io::Error::other(rejection)));
        assert!(!rejected(&std::io::Error::from(
            std::io::ErrorKind::UnexpectedEof
        )));
        assert!(!rejected(&rustls::Error::General("rejected".into())));
    }

    #[test]
    fn connect_timeout_shares_budget_between_candidates() {
        let total = Duration::from_secs(20);
        // 多个候选时，首个候选的连接超时被公平份额与 5s 上限共同约束，不会耗尽全部预算。
        assert_eq!(candidate_connect_timeout(total, 3), Duration::from_secs(5));
        assert_eq!(
            candidate_connect_timeout(Duration::from_secs(3), 2),
            Duration::from_millis(1500)
        );
        // 最后候选无需为其它候选预留，可使用剩余全部预算。
        assert_eq!(candidate_connect_timeout(total, 1), total);
        assert_eq!(candidate_connect_timeout(total, 0), total);
        // 极小预算或极多候选时也不能返回零超时或超过剩余预算。
        let small = Duration::from_millis(5);
        let tiny = candidate_connect_timeout(small, 4);
        assert!(!tiny.is_zero());
        assert!(tiny <= small);
    }

    #[test]
    fn invalid_proxy_candidate_is_skipped_and_all_invalid_reports_invalid() {
        assert!(build_proxy("").unwrap().is_none());
        assert!(build_proxy("http://127.0.0.1:8080").unwrap().is_some());
        assert!(build_proxy("socks5h://127.0.0.1:1080").unwrap().is_some());
        assert!(matches!(
            build_proxy("http://[::1"),
            Err(FailureKind::ProxyInvalid)
        ));
        assert_eq!(FailureKind::ProxyInvalid.public_code(), "invalid");
        assert!(!FailureKind::ProxyInvalid.can_failover());

        // 全部候选都是非法代理时才返回 invalid。
        assert_eq!(
            final_failure_kind(None, Some(FailureKind::ProxyInvalid)),
            FailureKind::ProxyInvalid
        );
        // 已有真实连接/超时错误时，后续非法代理不会覆盖该错误。
        assert_eq!(
            final_failure_kind(Some(FailureKind::Connect), Some(FailureKind::ProxyInvalid)),
            FailureKind::Connect
        );
        assert_eq!(
            final_failure_kind(Some(FailureKind::Timeout), Some(FailureKind::ProxyInvalid)),
            FailureKind::Timeout
        );
        assert_eq!(final_failure_kind(None, None), FailureKind::Connect);
    }

    #[test]
    fn non_443_or_non_https_urls_are_rejected() {
        assert!(validate_url("https://example.com/path").is_ok());
        assert!(validate_url("https://example.com:443/path").is_ok());
        assert!(validate_url("https://example.com:8443/path").is_err());
        assert!(validate_url("http://example.com/path").is_err());
        assert!(validate_url("https://user:pass@example.com/").is_err());
        assert!(validate_url("https://127.0.0.1/").is_err());
        assert!(validate_url("https://example.com/#frag").is_err());
    }
}
