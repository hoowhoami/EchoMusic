//! 应用级安全 DNS（DNS-over-HTTPS）解析器。
//!
//! 播放器的 HTTP 层不走 Chromium，因此需要在这里自行实现 RFC 8484 查询，
//! 保证音频流与 HLS 分片的域名解析同样只使用加密 DNS，不回退明文 DNS。

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

const DOH_TIMEOUT: Duration = Duration::from_secs(5);
const DOH_MAX_RESPONSE_BYTES: usize = 64 * 1024;
const CACHE_MIN_TTL: Duration = Duration::from_secs(30);
const CACHE_MAX_TTL: Duration = Duration::from_secs(3600);
const DNS_TYPE_A: u16 = 1;
const DNS_TYPE_AAAA: u16 = 28;
const DNS_CLASS_IN: u16 = 1;

#[derive(Clone)]
struct CacheEntry {
    addresses: Vec<SocketAddr>,
    expires_at: Instant,
}

struct DohEndpoint {
    url: reqwest::Url,
}

#[derive(Clone)]
pub(crate) struct DohResolver {
    client: reqwest::Client,
    endpoint: Arc<DohEndpoint>,
    cache: Arc<Mutex<HashMap<String, CacheEntry>>>,
}

struct DohAnswer {
    addresses: Vec<IpAddr>,
    ttl_seconds: u32,
}

fn encode_query(name: &str, query_type: u16) -> Result<Vec<u8>, String> {
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    if name.is_empty() || name.len() > 253 {
        return Err(format!("DNS 域名非法：{name}"));
    }
    let mut packet = Vec::with_capacity(12 + name.len() + 6);
    packet.extend_from_slice(&[0, 0, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]);
    for label in name.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err(format!("DNS 标签非法：{name}"));
        }
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&query_type.to_be_bytes());
    packet.extend_from_slice(&DNS_CLASS_IN.to_be_bytes());
    Ok(packet)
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

fn parse_response(buffer: &[u8]) -> Result<DohAnswer, String> {
    if buffer.len() < 12 {
        return Err("DNS 响应过短".to_string());
    }
    let flags = read_u16(buffer, 2)?;
    if flags & 0x8000 == 0 {
        return Err("DNS 响应缺少 QR 标志".to_string());
    }
    let rcode = flags & 0x000f;
    if rcode == 3 {
        // NXDOMAIN 由调用方转成空结果，不缓存成功地址
        return Ok(DohAnswer {
            addresses: Vec::new(),
            ttl_seconds: 15,
        });
    }
    if rcode != 0 {
        return Err(format!("DoH 查询失败（RCODE {rcode}）"));
    }
    let question_count = read_u16(buffer, 4)? as usize;
    let answer_count = read_u16(buffer, 6)? as usize;
    let mut offset = 12;
    for _ in 0..question_count {
        offset = skip_dns_name(buffer, offset)? + 4;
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
                addresses.push(IpAddr::V4(Ipv4Addr::new(data[0], data[1], data[2], data[3])));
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

impl DohResolver {
    pub(crate) fn new(url: &str, proxy_url: Option<&str>) -> Result<Self, String> {
        let endpoint_url = reqwest::Url::parse(url).map_err(|error| format!("DoH 地址无效：{error}"))?;
        if endpoint_url.scheme() != "https" || endpoint_url.host_str().is_none() {
            return Err("DoH 地址必须是 HTTPS 地址".to_string());
        }
        let mut builder = reqwest::Client::builder().timeout(DOH_TIMEOUT);
        if let Some(proxy_url) = proxy_url {
            builder = builder
                .proxy(reqwest::Proxy::all(proxy_url).map_err(|error| format!("代理地址无效：{error}"))?);
        } else {
            // DoH 服务器自身域名的 bootstrap 使用系统解析，避免递归依赖自定义解析器
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|error| format!("DoH 客户端创建失败：{error}"))?;
        Ok(Self {
            client,
            endpoint: Arc::new(DohEndpoint { url: endpoint_url }),
            cache: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    async fn query(&self, name: &str, query_type: u16) -> Result<DohAnswer, String> {
        let body = encode_query(name, query_type)?;
        let response = self
            .client
            .post(self.endpoint.url.clone())
            .header(reqwest::header::CONTENT_TYPE, "application/dns-message")
            .header(reqwest::header::ACCEPT, "application/dns-message")
            .body(body)
            .send()
            .await
            .map_err(|error| format!("DoH 请求失败：{error}"))?;
        if !response.status().is_success() {
            return Err(format!("DoH 服务器返回 HTTP {}", response.status().as_u16()));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("DoH 响应读取失败：{error}"))?;
        if bytes.len() > DOH_MAX_RESPONSE_BYTES {
            return Err("DoH 响应过大".to_string());
        }
        parse_response(&bytes)
    }

    async fn lookup(&self, hostname: &str) -> Result<Vec<SocketAddr>, String> {
        let name = hostname.trim_end_matches('.').to_ascii_lowercase();
        if let Ok(ip) = name.parse::<IpAddr>() {
            return Ok(vec![SocketAddr::new(ip, 0)]);
        }
        if name == "localhost" {
            return Ok(vec![
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
                SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 0),
            ]);
        }
        if let Some(entry) = self
            .cache
            .lock()
            .map_err(|_| "DoH 缓存不可用".to_string())?
            .get(&name)
        {
            if entry.expires_at > Instant::now() {
                return Ok(entry.addresses.clone());
            }
        }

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
            return Err(first_error.unwrap_or_else(|| format!("DoH 未解析到地址：{name}")));
        }
        let ttl = Duration::from_secs(u64::from(ttl_seconds))
            .clamp(CACHE_MIN_TTL, CACHE_MAX_TTL);
        if let Ok(mut cache) = self.cache.lock() {
            cache.insert(
                name,
                CacheEntry {
                    addresses: addresses.clone(),
                    expires_at: Instant::now() + ttl,
                },
            );
        }
        Ok(addresses)
    }
}

impl Resolve for DohResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let resolver = self.clone();
        let hostname = name.as_str().to_string();
        Box::pin(async move {
            let addresses = resolver
                .lookup(&hostname)
                .await
                .map_err(|error| -> Box<dyn std::error::Error + Send + Sync> {
                    Box::new(std::io::Error::other(error))
                })?;
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{encode_query, parse_response, DNS_TYPE_A};

    #[test]
    fn encodes_single_question_query() {
        let query = encode_query("example.com", DNS_TYPE_A).expect("query");
        assert_eq!(&query[..2], &[0, 0]);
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
    fn parses_a_and_aaaa_answers() {
        let mut buffer = Vec::new();
        buffer.extend_from_slice(&[0, 0, 0x81, 0x80, 0, 1, 0, 2, 0, 0, 0, 0]);
        buffer.extend_from_slice(&[7]);
        buffer.extend_from_slice(b"example");
        buffer.extend_from_slice(&[3]);
        buffer.extend_from_slice(b"com");
        buffer.push(0);
        buffer.extend_from_slice(&DNS_TYPE_A.to_be_bytes());
        buffer.extend_from_slice(&1u16.to_be_bytes());
        // 第一条 A 记录
        buffer.extend_from_slice(&[0xc0, 0x0c]);
        buffer.extend_from_slice(&DNS_TYPE_A.to_be_bytes());
        buffer.extend_from_slice(&1u16.to_be_bytes());
        buffer.extend_from_slice(&60u32.to_be_bytes());
        buffer.extend_from_slice(&4u16.to_be_bytes());
        buffer.extend_from_slice(&[93, 184, 216, 34]);
        // 第二条 AAAA 记录
        buffer.extend_from_slice(&[0xc0, 0x0c]);
        buffer.extend_from_slice(&28u16.to_be_bytes());
        buffer.extend_from_slice(&1u16.to_be_bytes());
        buffer.extend_from_slice(&120u32.to_be_bytes());
        buffer.extend_from_slice(&16u16.to_be_bytes());
        buffer.extend_from_slice(&[0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
        let answer = parse_response(&buffer).expect("parse");
        assert_eq!(answer.addresses.len(), 2);
        assert_eq!(answer.addresses[0].to_string(), "93.184.216.34");
        assert_eq!(answer.addresses[1].to_string(), "2001:db8::1");
        assert_eq!(answer.ttl_seconds, 60);
    }
}
