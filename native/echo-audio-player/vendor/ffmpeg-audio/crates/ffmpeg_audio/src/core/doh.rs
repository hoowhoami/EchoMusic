//! 应用级安全 DNS（DNS-over-HTTPS）解析器。
//!
//! 播放器的 HTTP 层不走 Chromium，因此需要在这里自行实现 RFC 8484 查询，
//! 保证音频流与 HLS 分片的域名解析同样只使用加密 DNS，不回退明文 DNS。

use std::{
    collections::HashMap,
    future::Future,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    pin::Pin,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU16, AtomicU64, Ordering},
    },
    task::Poll,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

const DOH_TIMEOUT: Duration = Duration::from_secs(5);
// 多地址竞争时，当前地址超过该间隔仍没有结果，就让下一个地址提前加入
const DOH_ENDPOINT_STAGGER: Duration = Duration::from_secs(1);
const DOH_MAX_RESPONSE_BYTES: usize = 64 * 1024;
const DOH_URL_MAX_LENGTH: usize = 2048;
const CACHE_MIN_TTL: Duration = Duration::from_secs(30);
const CACHE_MAX_TTL: Duration = Duration::from_secs(3600);
const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(15);
const CACHE_MAX_ENTRIES: usize = 512;
const DNS_TYPE_A: u16 = 1;
const DNS_TYPE_AAAA: u16 = 28;
const DNS_CLASS_IN: u16 = 1;

#[derive(Clone)]
struct CacheEntry {
    addresses: Vec<SocketAddr>,
    expires_at: Instant,
    /// NXDOMAIN/NODATA 的占位缓存：命中后直接按解析失败处理，不再发起查询。
    negative: bool,
}

/// 多音源共享的解析缓存。每个音源各自持有 DoH 客户端（代理可能不同），但同一域名的
/// 解析结果与经由哪个代理拉流无关，因此可以在音源之间复用。
type DohCache = Arc<Mutex<HashMap<String, CacheEntry>>>;

static SHARED_CACHE: OnceLock<DohCache> = OnceLock::new();
/// 每次清空共享缓存时递增；清空前已在途的查询不得再把结果写回。
static CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);

fn shared_cache() -> DohCache {
    Arc::clone(SHARED_CACHE.get_or_init(|| Arc::new(Mutex::new(HashMap::new()))))
}

/// 清空进程级共享的 DoH 解析缓存。DoH 地址列表变化、系统唤醒或网络环境变化后调用。
pub fn clear_shared_cache() {
    CACHE_GENERATION.fetch_add(1, Ordering::AcqRel);
    if let Some(cache) = SHARED_CACHE.get() {
        if let Ok(mut cache) = cache.lock() {
            cache.clear();
        }
    }
}

#[derive(Clone)]
pub(crate) struct DohResolver {
    client: reqwest::Client,
    endpoints: Arc<Vec<reqwest::Url>>,
    cache: Arc<Mutex<HashMap<String, CacheEntry>>>,
}

#[derive(Debug)]
struct DohAnswer {
    addresses: Vec<IpAddr>,
    ttl_seconds: u32,
}

enum CacheLookup {
    Hit(Vec<SocketAddr>),
    Negative,
    Miss,
}

/// 生成递增且带时间噪声的事务 ID；避免所有查询都使用固定 ID 0。
fn next_query_id() -> u16 {
    static COUNTER: AtomicU16 = AtomicU16::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.subsec_nanos() as u16)
        .unwrap_or(0);
    counter ^ nanos ^ (std::process::id() as u16)
}

/// 将域名编码为 DNS wire format 的 QNAME（不含根标签后的类型/类字段）。
fn encode_query_name(name: &str) -> Result<Vec<u8>, String> {
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    if name.is_empty() || name.len() > 253 {
        return Err(format!("DNS 域名非法：{name}"));
    }
    let mut encoded = Vec::with_capacity(name.len() + 2);
    for label in name.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err(format!("DNS 标签非法：{name}"));
        }
        encoded.push(label.len() as u8);
        encoded.extend_from_slice(label.as_bytes());
    }
    encoded.push(0);
    Ok(encoded)
}

fn encode_query_with_id(name: &str, query_type: u16, id: u16) -> Result<Vec<u8>, String> {
    let encoded_name = encode_query_name(name)?;
    let mut packet = Vec::with_capacity(12 + encoded_name.len() + 4);
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&[0x01, 0x00]); // RD=1：递归查询
    packet.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT
    packet.extend_from_slice(&[0, 0, 0, 0, 0, 0]); // AN/NS/AR COUNT
    packet.extend_from_slice(&encoded_name);
    packet.extend_from_slice(&query_type.to_be_bytes());
    packet.extend_from_slice(&DNS_CLASS_IN.to_be_bytes());
    Ok(packet)
}

fn encode_query(name: &str, query_type: u16) -> Result<Vec<u8>, String> {
    encode_query_with_id(name, query_type, next_query_id())
}

fn read_u16(buffer: &[u8], offset: usize) -> Result<u16, String> {
    let bytes = buffer
        .get(offset..offset + 2)
        .ok_or_else(|| "DNS 响应截断".to_string())?;
    Ok(u16::from_be_bytes([bytes[0], bytes[1]]))
}

fn read_u32(buffer: &[u8], offset: usize) -> Result<u32, String> {
    let bytes = buffer
        .get(offset..offset + 4)
        .ok_or_else(|| "DNS 响应截断".to_string())?;
    Ok(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn skip_dns_name(buffer: &[u8], offset: usize) -> Result<usize, String> {
    let mut cursor = offset;
    loop {
        let length = *buffer
            .get(cursor)
            .ok_or_else(|| "DNS 响应截断".to_string())?;
        if length == 0 {
            return Ok(cursor + 1);
        }
        if length & 0xc0 == 0xc0 {
            if cursor + 2 > buffer.len() {
                return Err("DNS 响应截断".to_string());
            }
            return Ok(cursor + 2);
        }
        cursor += 1 + length as usize;
    }
}

/// 读取完整域名并解压压缩指针，返回小写域名与问题段之后的位置。
fn read_dns_name(buffer: &[u8], offset: usize) -> Result<(String, usize), String> {
    let mut labels = Vec::new();
    let mut cursor = offset;
    let mut next_offset = None;
    let mut jumps = 0usize;
    loop {
        let length = *buffer
            .get(cursor)
            .ok_or_else(|| "DNS 响应截断".to_string())?;
        if length == 0 {
            if next_offset.is_none() {
                next_offset = Some(cursor + 1);
            }
            break;
        }
        if length & 0xc0 == 0xc0 {
            let second = *buffer
                .get(cursor + 1)
                .ok_or_else(|| "DNS 响应截断".to_string())?;
            let pointer = (((length & 0x3f) as usize) << 8) | second as usize;
            if next_offset.is_none() {
                next_offset = Some(cursor + 2);
            }
            jumps += 1;
            if jumps > 32 || pointer >= buffer.len() {
                return Err("DNS 响应指针非法".to_string());
            }
            cursor = pointer;
            continue;
        }
        if length & 0xc0 != 0 {
            return Err("DNS 响应标签非法".to_string());
        }
        let label_end = cursor + 1 + length as usize;
        if label_end > buffer.len() {
            return Err("DNS 响应截断".to_string());
        }
        // DNS 名称比较不区分大小写；这里统一转小写后拼接。
        labels.push(String::from_utf8_lossy(&buffer[cursor + 1..label_end]).to_ascii_lowercase());
        cursor = label_end;
    }
    Ok((labels.join("."), next_offset.unwrap_or(cursor + 1)))
}

/// 解析 DoH 响应；必须与查询事务 ID、问题 QNAME/QTYPE 完全匹配。
fn parse_response(
    buffer: &[u8],
    expected_id: u16,
    expected_name: &str,
    expected_type: u16,
) -> Result<DohAnswer, String> {
    if buffer.len() < 12 {
        return Err("DNS 响应过短".to_string());
    }
    let actual_id = read_u16(buffer, 0)?;
    if actual_id != expected_id {
        return Err(format!(
            "DoH 响应事务 ID 不匹配（期望 {expected_id}，实际 {actual_id}）"
        ));
    }
    let flags = read_u16(buffer, 2)?;
    if flags & 0x8000 == 0 {
        return Err("DNS 响应缺少 QR 标志".to_string());
    }
    if flags & 0x0200 != 0 {
        return Err("DNS 响应被截断（TC 标志）".to_string());
    }
    let question_count = read_u16(buffer, 4)? as usize;
    let answer_count = read_u16(buffer, 6)? as usize;
    if question_count == 0 {
        return Err("DNS 响应缺少问题段".to_string());
    }
    let mut offset = 12;
    let (first_name, first_next) = read_dns_name(buffer, offset)?;
    let first_type = read_u16(buffer, first_next)?;
    if first_next + 4 > buffer.len() {
        return Err("DNS 响应截断".to_string());
    }
    let expected_name = expected_name.trim_end_matches('.').to_ascii_lowercase();
    if first_name != expected_name {
        return Err(format!(
            "DoH 响应问题域名不匹配（期望 {expected_name}，实际 {first_name}）"
        ));
    }
    if first_type != expected_type {
        return Err(format!(
            "DoH 响应问题类型不匹配（期望 {expected_type}，实际 {first_type}）"
        ));
    }
    offset = first_next + 4;
    for _ in 1..question_count {
        let (_, next) = read_dns_name(buffer, offset)?;
        if next + 4 > buffer.len() {
            return Err("DNS 响应截断".to_string());
        }
        offset = next + 4;
    }

    let rcode = flags & 0x000f;
    if rcode == 3 {
        // NXDOMAIN 由调用方写入负缓存，不缓存成功地址。
        return Ok(DohAnswer {
            addresses: Vec::new(),
            ttl_seconds: NEGATIVE_CACHE_TTL.as_secs() as u32,
        });
    }
    if rcode != 0 {
        return Err(format!("DoH 查询失败（RCODE {rcode}）"));
    }

    let mut addresses = Vec::new();
    let mut ttl_seconds = CACHE_MAX_TTL.as_secs() as u32;
    for _ in 0..answer_count {
        offset = skip_dns_name(buffer, offset)?;
        let record_type = read_u16(buffer, offset)?;
        let record_class = read_u16(buffer, offset + 2)?;
        let ttl = read_u32(buffer, offset + 4)?;
        let data_length = read_u16(buffer, offset + 8)? as usize;
        let data_offset = offset + 10;
        let data = buffer
            .get(data_offset..data_offset + data_length)
            .ok_or_else(|| "DNS 响应截断".to_string())?;
        if record_class == DNS_CLASS_IN {
            if record_type == DNS_TYPE_A && data.len() == 4 {
                addresses.push(IpAddr::V4(Ipv4Addr::new(
                    data[0], data[1], data[2], data[3],
                )));
                ttl_seconds = ttl_seconds.min(ttl);
            } else if record_type == DNS_TYPE_AAAA && data.len() == 16 {
                let mut octets = [0u8; 16];
                octets.copy_from_slice(data);
                addresses.push(IpAddr::V6(Ipv6Addr::from(octets)));
                ttl_seconds = ttl_seconds.min(ttl);
            }
        }
        offset = data_offset + data_length;
    }
    Ok(DohAnswer {
        addresses,
        ttl_seconds,
    })
}

/// 与 `src/shared/network.ts` 的 normalizeDohUrl 保持一致：只接受 HTTPS，
/// 拒绝模板、用户信息、片段、控制字符与超长地址。
fn validate_doh_url(raw: &str) -> Result<reqwest::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("DoH 地址不能为空".to_string());
    }
    if trimmed.len() > DOH_URL_MAX_LENGTH {
        return Err("DoH 地址过长".to_string());
    }
    if trimmed
        .chars()
        .any(|ch| matches!(ch as u32, 0..=0x1f | 0x7f))
    {
        return Err("DoH 地址包含控制字符".to_string());
    }
    if trimmed.contains('{') || trimmed.contains('}') {
        return Err("DoH 地址不支持模板".to_string());
    }
    let url = reqwest::Url::parse(trimmed).map_err(|error| format!("DoH 地址无效：{error}"))?;
    if url.scheme() != "https" {
        return Err("DoH 地址必须是 HTTPS 地址".to_string());
    }
    if url.host_str().is_none() {
        return Err("DoH 地址缺少主机名".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("DoH 地址不能包含用户信息".to_string());
    }
    if url.fragment().is_some() {
        return Err("DoH 地址不能包含片段".to_string());
    }
    Ok(url)
}

fn read_cache(
    cache: &Mutex<HashMap<String, CacheEntry>>,
    name: &str,
) -> Result<CacheLookup, String> {
    let mut cache = cache.lock().map_err(|_| "DoH 缓存不可用".to_string())?;
    let cached = cache.get(name).cloned();
    match cached {
        Some(entry) if entry.expires_at > Instant::now() => {
            if entry.negative {
                Ok(CacheLookup::Negative)
            } else {
                Ok(CacheLookup::Hit(entry.addresses))
            }
        }
        Some(_) => {
            cache.remove(name);
            Ok(CacheLookup::Miss)
        }
        None => Ok(CacheLookup::Miss),
    }
}

/// 写入缓存并淘汰超出上限的最旧条目。`generation` 是查询开始时取得的共享缓存代次；
/// 查询期间缓存被清空则丢弃这份结果，避免过期地址在清空后又被写回。
fn write_cache(
    cache: &Mutex<HashMap<String, CacheEntry>>,
    name: String,
    entry: CacheEntry,
    generation: u64,
) {
    if generation != CACHE_GENERATION.load(Ordering::Acquire) {
        return;
    }
    if let Ok(mut cache) = cache.lock() {
        cache.insert(name, entry);
        // 简单上限保护：超过阈值时淘汰哈希表中的第一个条目，避免无限增长。
        while cache.len() > CACHE_MAX_ENTRIES {
            let Some(oldest) = cache.keys().next().cloned() else {
                break;
            };
            cache.remove(&oldest);
        }
    }
}

/// 私有/局域网域名后缀；必须与 `src/main/dohResolver.ts` 的 PRIVATE_HOSTNAME_SUFFIXES 保持一致。
const PRIVATE_HOSTNAME_SUFFIXES: [&str; 9] = [
    ".local",
    ".localdomain",
    ".lan",
    ".home.arpa",
    ".internal",
    ".home",
    ".corp",
    ".intranet",
    ".private",
];

/// 判断是否为私有/局域网名称：不含点的单标签名，或以私有后缀结尾。
fn is_private_hostname(name: &str) -> bool {
    if !name.contains('.') {
        return true;
    }
    PRIVATE_HOSTNAME_SUFFIXES
        .iter()
        .any(|suffix| name.ends_with(suffix))
}

/// 使用系统解析（getaddrinfo）解析私有名称；结果不进入共享缓存。
async fn resolve_with_system(name: &str) -> Result<Vec<SocketAddr>, String> {
    tokio::net::lookup_host((name, 0))
        .await
        .map(|addresses| addresses.collect())
        .map_err(|error| format!("系统解析失败：{name}：{error}"))
}

/// 记录地址顺序最靠前的错误，供多地址全部失败时报告。
fn note_earliest_error(slot: &mut Option<(usize, String)>, index: usize, error: String) {
    if slot.as_ref().is_none_or(|(current, _)| index < *current) {
        *slot = Some((index, error));
    }
}

/// 取出已记录的错误；没有任何地址留下错误时返回通用提示。
fn take_earliest_error(slot: Option<(usize, String)>) -> String {
    slot.map_or_else(|| "DoH 查询失败".to_string(), |(_, error)| error)
}

/// 多地址以竞争方式完成同一次查询：首个地址立即发起，它失败后下一个地址立即加入；
/// 它迟迟没有结果时，后续地址按 `stagger` 间隔提前加入。任一地址成功即返回，
/// 其余在途查询随 future 一起丢弃。所有地址共用同一个截止时间 `timeout`，
/// 因此总耗时不超过单次超时，不会随地址数量成倍增加。
///
/// `launch` 以地址序号和剩余时间构造一次查询，便于测试注入不依赖网络的实现。
async fn race_endpoints<F, Fut>(
    count: usize,
    timeout: Duration,
    stagger: Duration,
    mut launch: F,
) -> Result<DohAnswer, String>
where
    F: FnMut(usize, Duration) -> Fut,
    Fut: Future<Output = Result<DohAnswer, String>>,
{
    if count == 0 {
        return Err("DoH 未配置".to_string());
    }
    let deadline = Instant::now() + timeout;
    let mut attempts: Vec<Option<Pin<Box<Fut>>>> = (0..count).map(|_| None).collect();
    let mut next_index = 0;
    // 全部失败时返回地址顺序最靠前的错误，与逐个回退时的行为一致
    let mut first_error: Option<(usize, String)> = None;
    let mut stagger_delay: Option<Pin<Box<tokio::time::Sleep>>> = None;
    let mut deadline_delay: Option<Pin<Box<tokio::time::Sleep>>> = None;
    // 自上次加入地址以来是否有地址失败；有时下一个地址立即加入，不等待交错间隔
    let mut launch_now = false;
    std::future::poll_fn(move |cx| {
        loop {
            let mut in_flight = 0usize;
            for (index, attempt) in attempts.iter_mut().enumerate() {
                let outcome = attempt.as_mut().map(|attempt| attempt.as_mut().poll(cx));
                match outcome {
                    Some(Poll::Ready(Ok(answer))) => return Poll::Ready(Ok(answer)),
                    Some(Poll::Ready(Err(error))) => {
                        *attempt = None;
                        note_earliest_error(&mut first_error, index, error);
                        stagger_delay = None;
                        launch_now = true;
                    }
                    Some(Poll::Pending) => in_flight += 1,
                    None => {}
                }
            }
            // 交错定时器只负责「在途的地址迟迟没有结果」；刚创建时尚未轮询，需立即轮询一次开始计时
            let stagger_elapsed = if next_index < count && in_flight > 0 && !launch_now {
                let delay =
                    stagger_delay.get_or_insert_with(|| Box::pin(tokio::time::sleep(stagger)));
                delay.as_mut().poll(cx).is_ready()
            } else {
                false
            };
            if next_index < count && (in_flight == 0 || launch_now || stagger_elapsed) {
                stagger_delay = None;
                launch_now = false;
                let remaining = deadline.saturating_duration_since(Instant::now());
                // 截止时间已到时不再发起新查询，留给下方的截止判定收尾
                if !remaining.is_zero() {
                    attempts[next_index] = Some(Box::pin(launch(next_index, remaining)));
                    next_index += 1;
                    // 新加入的地址尚未轮询过，立即回到循环开头轮询一次以注册唤醒
                    continue;
                }
            }
            // 截止时间由调度器自己保证：仍在途或尚未发起的地址一律按超时计，不依赖单次查询自行超时
            let deadline_elapsed = deadline_delay
                .get_or_insert_with(|| Box::pin(tokio::time::sleep_until(deadline.into())))
                .as_mut()
                .poll(cx)
                .is_ready();
            if deadline_elapsed {
                for (index, attempt) in attempts.iter().enumerate() {
                    if attempt.is_some() || index >= next_index {
                        note_earliest_error(&mut first_error, index, "DoH 查询超时".to_string());
                    }
                }
                // 到点即结束，在途查询随 future 一起丢弃
                return Poll::Ready(Err(take_earliest_error(first_error.take())));
            }
            if next_index >= count && in_flight == 0 {
                return Poll::Ready(Err(take_earliest_error(first_error.take())));
            }
            return Poll::Pending;
        }
    })
    .await
}

impl DohResolver {
    pub(crate) fn new(urls: &[String], proxy_url: Option<&str>) -> Result<Self, String> {
        Self::with_cache(urls, proxy_url, shared_cache())
    }

    /// 使用调用方指定的缓存构造解析器；测试借助它在用例之间隔离缓存状态。
    fn with_cache(urls: &[String], proxy_url: Option<&str>, cache: DohCache) -> Result<Self, String> {
        if urls.is_empty() {
            return Err("DoH 地址不能为空".to_string());
        }
        let mut endpoints = Vec::with_capacity(urls.len());
        for url in urls {
            let parsed = validate_doh_url(url)?;
            if !endpoints.contains(&parsed) {
                endpoints.push(parsed);
            }
        }
        let mut builder = reqwest::Client::builder().timeout(DOH_TIMEOUT);
        if let Some(proxy_url) = proxy_url {
            builder = builder.proxy(
                reqwest::Proxy::all(proxy_url).map_err(|error| format!("代理地址无效：{error}"))?,
            );
        } else {
            // DoH 服务器自身域名的 bootstrap 使用系统解析，避免递归依赖自定义解析器
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|error| format!("DoH 客户端创建失败：{error}"))?;
        Ok(Self {
            client,
            endpoints: Arc::new(endpoints),
            cache,
        })
    }

    async fn query_endpoint(
        &self,
        endpoint: &reqwest::Url,
        name: &str,
        query_type: u16,
        body: &[u8],
        expected_id: u16,
        timeout: Duration,
    ) -> Result<DohAnswer, String> {
        let response = self
            .client
            .post(endpoint.clone())
            .timeout(timeout)
            .header(reqwest::header::CONTENT_TYPE, "application/dns-message")
            .header(reqwest::header::ACCEPT, "application/dns-message")
            .body(body.to_vec())
            .send()
            .await
            .map_err(|error| format!("DoH 请求失败：{error}"))?;
        if !response.status().is_success() {
            return Err(format!(
                "DoH 服务器返回 HTTP {}",
                response.status().as_u16()
            ));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("DoH 响应读取失败：{error}"))?;
        if bytes.len() > DOH_MAX_RESPONSE_BYTES {
            return Err("DoH 响应过大".to_string());
        }
        parse_response(&bytes, expected_id, name, query_type)
    }

    async fn query(&self, name: &str, query_type: u16) -> Result<DohAnswer, String> {
        let body = encode_query(name, query_type)?;
        let expected_id = read_u16(&body, 0)?;
        let resolver = self.clone();
        let endpoints = Arc::clone(&self.endpoints);
        let name = name.to_string();
        race_endpoints(
            endpoints.len(),
            DOH_TIMEOUT,
            DOH_ENDPOINT_STAGGER,
            move |index, timeout| {
                let resolver = resolver.clone();
                let endpoint = endpoints[index].clone();
                let name = name.clone();
                let body = body.clone();
                async move {
                    resolver
                        .query_endpoint(&endpoint, &name, query_type, &body, expected_id, timeout)
                        .await
                }
            },
        )
        .await
    }

    async fn lookup(&self, hostname: &str) -> Result<Vec<SocketAddr>, String> {
        let name = hostname.trim_end_matches('.').to_ascii_lowercase();
        if let Ok(ip) = name.parse::<IpAddr>() {
            return Ok(vec![SocketAddr::new(ip, 0)]);
        }
        // `.localhost` 及其子域按 RFC 6761 固定指向本机回环，与 Node 侧 dohResolver 的处理一致
        if name == "localhost" || name.ends_with(".localhost") {
            return Ok(vec![
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
                SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 0),
            ]);
        }
        // 私有/局域网名称（mDNS、路由器域名、内网搜索域）公共 DoH 无法解析，交给系统解析；
        // 公共域名仍然只走 DoH，不回退明文 DNS。
        if is_private_hostname(&name) {
            return resolve_with_system(&name).await;
        }
        match read_cache(&self.cache, &name)? {
            CacheLookup::Hit(addresses) => return Ok(addresses),
            CacheLookup::Negative => return Err(format!("DoH 未解析到地址：{name}")),
            CacheLookup::Miss => {}
        }

        let generation = CACHE_GENERATION.load(Ordering::Acquire);
        let (a, aaaa) = tokio::join!(
            self.query(&name, DNS_TYPE_A),
            self.query(&name, DNS_TYPE_AAAA)
        );
        let mut addresses = Vec::new();
        let mut ttl_seconds = CACHE_MAX_TTL.as_secs() as u32;
        let mut first_error = None;
        for result in [a, aaaa] {
            match result {
                Ok(answer) => {
                    for address in answer.addresses {
                        let socket = SocketAddr::new(address, 0);
                        if !addresses.contains(&socket) {
                            addresses.push(socket);
                        }
                    }
                    ttl_seconds = ttl_seconds.min(answer.ttl_seconds);
                }
                Err(error) => first_error = first_error.or(Some(error)),
            }
        }
        if addresses.is_empty() {
            if let Some(error) = first_error {
                return Err(error);
            }
            // A/AAAA 均成功但无地址（NXDOMAIN/NODATA）：写短 TTL 负缓存，避免每请求重复查询。
            write_cache(
                &self.cache,
                name.clone(),
                CacheEntry {
                    addresses: Vec::new(),
                    expires_at: Instant::now() + NEGATIVE_CACHE_TTL,
                    negative: true,
                },
                generation,
            );
            return Err(format!("DoH 未解析到地址：{name}"));
        }
        let ttl = Duration::from_secs(u64::from(ttl_seconds)).clamp(CACHE_MIN_TTL, CACHE_MAX_TTL);
        write_cache(
            &self.cache,
            name,
            CacheEntry {
                addresses: addresses.clone(),
                expires_at: Instant::now() + ttl,
                negative: false,
            },
            generation,
        );
        Ok(addresses)
    }
}

impl Resolve for DohResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let resolver = self.clone();
        let hostname = name.as_str().to_string();
        Box::pin(async move {
            let addresses = resolver.lookup(&hostname).await.map_err(
                |error| -> Box<dyn std::error::Error + Send + Sync> {
                    Box::new(std::io::Error::other(error))
                },
            )?;
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{
        CACHE_GENERATION, CacheEntry, CacheLookup, DNS_TYPE_A, DohAnswer, DohResolver,
        NEGATIVE_CACHE_TTL, clear_shared_cache, encode_query, encode_query_name,
        encode_query_with_id, is_private_hostname, parse_response, race_endpoints, read_cache,
        validate_doh_url, write_cache,
    };
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    fn empty_answer() -> DohAnswer {
        DohAnswer {
            addresses: Vec::new(),
            ttl_seconds: 60,
        }
    }

    #[tokio::test]
    async fn racing_endpoints_brings_in_later_addresses_when_the_first_stalls() {
        let started = Instant::now();
        let answer = race_endpoints(
            3,
            Duration::from_millis(600),
            Duration::from_millis(50),
            |index, _timeout| async move {
                if index == 0 {
                    std::future::pending().await
                } else {
                    Ok(empty_answer())
                }
            },
        )
        .await
        .expect("后续地址应成功");
        assert_eq!(answer.ttl_seconds, 60);
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(500),
            "首地址无响应时应在交错间隔后成功，实际耗时 {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn racing_endpoints_launches_the_next_address_right_after_a_failure() {
        let started = Instant::now();
        race_endpoints(
            2,
            Duration::from_millis(600),
            Duration::from_millis(500),
            |index, _timeout| async move {
                if index == 0 {
                    Err("blocked first".to_string())
                } else {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    Ok(empty_answer())
                }
            },
        )
        .await
        .expect("首地址失败后下一个地址应成功");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(300),
            "首地址失败后下一个地址应立即加入，不应等待交错间隔，实际耗时 {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn racing_endpoints_shares_one_deadline_across_all_addresses() {
        let started = Instant::now();
        let error = race_endpoints(
            3,
            Duration::from_millis(300),
            Duration::from_millis(50),
            |_index, _timeout| std::future::pending::<Result<DohAnswer, String>>(),
        )
        .await
        .expect_err("全部地址无响应时应失败");
        assert!(error.contains("超时"), "{error}");
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(280),
            "应等待到共享截止时间，实际 {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_millis(800),
            "总耗时应接近单次超时 300ms，而不是逐个地址累加到 900ms，实际 {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn racing_endpoints_reports_the_earliest_address_error() {
        let error = race_endpoints(
            2,
            Duration::from_millis(200),
            Duration::from_millis(20),
            |index, _timeout| async move {
                if index == 0 {
                    std::future::pending().await
                } else {
                    Err("blocked second".to_string())
                }
            },
        )
        .await
        .expect_err("全部地址失败时应返回错误");
        assert!(
            error.contains("超时"),
            "应返回地址顺序最靠前的错误，实际 {error}"
        );
        assert!(!error.contains("blocked second"), "实际 {error}");
    }

    #[tokio::test]
    async fn racing_endpoints_without_any_endpoint_fails() {
        let error = race_endpoints(
            0,
            Duration::from_secs(1),
            Duration::from_secs(1),
            |index, _timeout| std::future::ready(Err(format!("unexpected launch {index}"))),
        )
        .await
        .expect_err("没有地址时应失败");
        assert!(error.contains("DoH 未配置"), "实际 {error}");
    }

    fn current_generation() -> u64 {
        CACHE_GENERATION.load(Ordering::Acquire)
    }

    fn negative_entry(ttl: Duration) -> CacheEntry {
        CacheEntry {
            addresses: Vec::new(),
            expires_at: Instant::now() + ttl,
            negative: true,
        }
    }

    fn build_response(id: u16, name: &str, qtype: u16, records: &[(u16, u32, Vec<u8>)]) -> Vec<u8> {
        let mut buffer = Vec::new();
        buffer.extend_from_slice(&id.to_be_bytes());
        buffer.extend_from_slice(&0x8180u16.to_be_bytes());
        buffer.extend_from_slice(&1u16.to_be_bytes());
        buffer.extend_from_slice(&(records.len() as u16).to_be_bytes());
        buffer.extend_from_slice(&[0, 0, 0, 0]);
        buffer.extend_from_slice(&encode_query_name(name).expect("name"));
        buffer.extend_from_slice(&qtype.to_be_bytes());
        buffer.extend_from_slice(&1u16.to_be_bytes());
        for (record_type, ttl, data) in records {
            buffer.extend_from_slice(&[0xc0, 0x0c]);
            buffer.extend_from_slice(&record_type.to_be_bytes());
            buffer.extend_from_slice(&1u16.to_be_bytes());
            buffer.extend_from_slice(&ttl.to_be_bytes());
            buffer.extend_from_slice(&(data.len() as u16).to_be_bytes());
            buffer.extend_from_slice(data);
        }
        buffer
    }

    #[test]
    fn encodes_single_question_query_with_id() {
        let query = encode_query_with_id("example.com", DNS_TYPE_A, 0x1234).expect("query");
        assert_eq!(&query[..2], &[0x12, 0x34]);
        assert_eq!(&query[2..4], &[0x01, 0x00]);
        assert_eq!(&query[4..6], &[0, 1]);
        assert_eq!(query[12], 7);
        assert_eq!(&query[13..20], b"example");
        assert_eq!(query[20], 3);
        assert_eq!(&query[21..24], b"com");
        assert_eq!(query[24], 0);
        assert_eq!(&query[25..27], &DNS_TYPE_A.to_be_bytes());
        assert_eq!(&query[27..29], &1u16.to_be_bytes());
    }

    #[test]
    fn generated_query_ids_are_not_fixed_zero() {
        let first = encode_query("example.com", DNS_TYPE_A).expect("query");
        let second = encode_query("example.com", DNS_TYPE_A).expect("query");
        assert_ne!(
            &first[..2],
            &second[..2],
            "连续查询必须使用不同事务 ID，不能固定为 0"
        );
    }

    #[test]
    fn parses_a_and_aaaa_answers() {
        let response = build_response(
            0x1234,
            "example.com",
            DNS_TYPE_A,
            &[
                (DNS_TYPE_A, 60, vec![93, 184, 216, 34]),
                (
                    28,
                    120,
                    vec![0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
                ),
            ],
        );
        let answer = parse_response(&response, 0x1234, "example.com", DNS_TYPE_A).expect("parse");
        assert_eq!(answer.addresses.len(), 2);
        assert_eq!(answer.addresses[0].to_string(), "93.184.216.34");
        assert_eq!(answer.addresses[1].to_string(), "2001:db8::1");
        assert_eq!(answer.ttl_seconds, 60);
    }

    #[test]
    fn parses_nxdomain_with_negative_ttl() {
        let mut response = build_response(3, "missing.example", DNS_TYPE_A, &[]);
        response[2] = 0x81;
        response[3] = 0x83;
        let answer = parse_response(&response, 3, "missing.example", DNS_TYPE_A).expect("parse");
        assert!(answer.addresses.is_empty());
        assert_eq!(answer.ttl_seconds, NEGATIVE_CACHE_TTL.as_secs() as u32);
    }

    #[test]
    fn rejects_response_id_mismatch() {
        let response = build_response(1, "example.com", DNS_TYPE_A, &[]);
        let error = parse_response(&response, 2, "example.com", DNS_TYPE_A).expect_err("must fail");
        assert!(error.contains("事务 ID 不匹配"), "{error}");
    }

    #[test]
    fn rejects_response_question_name_mismatch() {
        let response = build_response(1, "example.com", DNS_TYPE_A, &[]);
        let error =
            parse_response(&response, 1, "other.example", DNS_TYPE_A).expect_err("must fail");
        assert!(error.contains("问题域名不匹配"), "{error}");
    }

    #[test]
    fn rejects_response_question_type_mismatch() {
        let response = build_response(1, "example.com", DNS_TYPE_A, &[]);
        let error = parse_response(&response, 1, "example.com", 28).expect_err("must fail");
        assert!(error.contains("问题类型不匹配"), "{error}");
    }

    #[test]
    fn parses_cname_then_a_answer() {
        let cname = encode_query_name("cdn.example.net").expect("cname");
        let response = build_response(
            7,
            "www.example.com",
            DNS_TYPE_A,
            &[(5, 300, cname), (DNS_TYPE_A, 45, vec![203, 0, 113, 7])],
        );
        let answer = parse_response(&response, 7, "www.example.com", DNS_TYPE_A).expect("parse");
        assert_eq!(answer.addresses.len(), 1);
        assert_eq!(answer.addresses[0].to_string(), "203.0.113.7");
        assert_eq!(answer.ttl_seconds, 45);
    }

    #[test]
    fn rejects_truncated_and_tc_responses() {
        assert!(parse_response(&[0, 0], 0, "example.com", DNS_TYPE_A).is_err());

        let response = build_response(
            1,
            "example.com",
            DNS_TYPE_A,
            &[(DNS_TYPE_A, 60, vec![1, 2, 3, 4])],
        );
        assert!(
            parse_response(
                &response[..response.len() - 2],
                1,
                "example.com",
                DNS_TYPE_A
            )
            .is_err()
        );

        let mut tc_response = build_response(1, "example.com", DNS_TYPE_A, &[]);
        tc_response[2] = 0x83;
        tc_response[3] = 0x80;
        let error =
            parse_response(&tc_response, 1, "example.com", DNS_TYPE_A).expect_err("must fail");
        assert!(error.contains("TC 标志"), "{error}");
    }

    #[test]
    fn negative_cache_entry_is_returned_without_query() {
        let cache = Mutex::new(HashMap::new());
        write_cache(
            &cache,
            "missing.example".to_string(),
            negative_entry(NEGATIVE_CACHE_TTL),
            current_generation(),
        );
        match read_cache(&cache, "missing.example").expect("read cache") {
            CacheLookup::Negative => {}
            _ => panic!("负缓存应返回 Negative"),
        }
    }

    #[test]
    fn expired_negative_cache_entry_is_evicted() {
        let cache = Mutex::new(HashMap::new());
        write_cache(
            &cache,
            "missing.example".to_string(),
            negative_entry(Duration::ZERO),
            current_generation(),
        );
        assert!(matches!(
            read_cache(&cache, "missing.example").expect("read cache"),
            CacheLookup::Miss
        ));
    }

    #[test]
    fn resolvers_share_one_cache_and_clear_drops_in_flight_results() {
        let urls = vec!["https://dns.example/dns-query".to_string()];
        let first = DohResolver::new(&urls, None).expect("resolver");
        let second = DohResolver::new(&urls, None).expect("resolver");
        write_cache(
            &first.cache,
            "shared.example".to_string(),
            negative_entry(NEGATIVE_CACHE_TTL),
            current_generation(),
        );
        // 第二个解析器没有发起任何查询，却能读到第一个解析器写入的条目。
        assert!(matches!(
            read_cache(&second.cache, "shared.example").expect("read cache"),
            CacheLookup::Negative
        ));

        let stale_generation = current_generation();
        clear_shared_cache();
        assert!(matches!(
            read_cache(&second.cache, "shared.example").expect("read cache"),
            CacheLookup::Miss
        ));
        // 清空前已经开始的查询不得把结果写回。
        write_cache(
            &second.cache,
            "stale.example".to_string(),
            negative_entry(NEGATIVE_CACHE_TTL),
            stale_generation,
        );
        assert!(matches!(
            read_cache(&second.cache, "stale.example").expect("read cache"),
            CacheLookup::Miss
        ));
    }

    #[test]
    fn classifies_private_hostnames_for_system_resolution() {
        for name in [
            "nas",
            "printer.local",
            "router.lan",
            "host.home.arpa",
            "db.internal",
            "portal.corp",
            "box.intranet",
            "disk.private",
            "media.home",
            "gateway.localdomain",
        ] {
            assert!(is_private_hostname(name), "{name} 应按私有名称处理");
        }
        for name in ["example.com", "www.kugou.com", "localhost.localdomain.example.com"] {
            assert!(!is_private_hostname(name), "{name} 应继续只走 DoH");
        }
    }

    #[tokio::test]
    async fn localhost_and_its_subdomains_resolve_to_loopback_without_doh() {
        let resolver = DohResolver::new(&["https://dns.example/dns-query".to_string()], None)
            .expect("resolver");
        for name in ["localhost", "audio.localhost", "Player.LOCALHOST."] {
            let addresses = resolver.lookup(name).await.expect(name);
            assert_eq!(addresses.len(), 2, "{name} 应解析为 IPv4 与 IPv6 回环地址");
            assert!(
                addresses.iter().all(|address| address.ip().is_loopback()),
                "{name} 应解析为回环地址，实际 {addresses:?}"
            );
        }
    }

    #[test]
    fn accepts_valid_https_doh_url() {
        assert!(validate_doh_url("https://dns.example/dns-query").is_ok());
        assert!(DohResolver::new(&["https://dns.example/dns-query".to_string()], None).is_ok());
    }

    #[test]
    fn accepts_multiple_doh_urls_for_fallback() {
        let urls = vec![
            "https://dns.example/dns-query".to_string(),
            "https://223.5.5.5/dns-query".to_string(),
        ];
        assert!(DohResolver::new(&urls, None).is_ok());
        assert!(DohResolver::new(&[], None).is_err());
    }

    #[test]
    fn rejects_invalid_doh_urls() {
        let invalid = [
            "http://dns.example/dns-query",
            "https://user:pass@dns.example/dns-query",
            "https://dns.example/dns-query#fragment",
            "https://dns.example/dns-query{?dns}",
            "https://dns.example/dns-\u{1}query",
            "",
        ];
        for url in invalid {
            assert!(validate_doh_url(url).is_err(), "URL 应被拒绝：{url:?}");
            assert!(
                DohResolver::new(&[url.to_string()], None).is_err(),
                "DohResolver 应拒绝 URL：{url:?}"
            );
        }
    }
}
