mod file;
mod http;
pub(crate) mod shared_input;
pub mod sniff;
mod url;

use std::io::{Read, Seek};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

pub trait ReadSeek: Read + Seek + Send {}

impl<T> ReadSeek for T where T: Read + Seek + Send {}

#[derive(Clone, Debug)]
pub struct StreamOptions {
    pub network_timeout: Duration,
    /// 首段 PCM 前的网络等待预算；首段 PCM 出现后停用，恢复稳态超时。
    pub startup_budget: Option<Arc<ffmpeg_audio::core::http_startup::HttpStartupBudget>>,
    /// 输入所属的曲目序号，仅用于启动耗时日志关联。
    pub trace_sequence: Option<u64>,
    pub http_proxies: Vec<Option<String>>,
    pub user_agent: Option<String>,
    /// DoH 地址列表，按顺序回退；空列表表示使用系统 DNS。
    pub doh_urls: Vec<String>,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            network_timeout: Duration::from_secs(60),
            startup_budget: None,
            trace_sequence: None,
            http_proxies: vec![None],
            user_agent: None,
            doh_urls: Vec::new(),
        }
    }
}

impl StreamOptions {
    /// 记录曲目序号以便把启动耗时日志关联到同一次加载。
    pub fn for_sequence(mut self, sequence: u64) -> Self {
        self.trace_sequence = Some(sequence);
        self
    }
}

pub fn open_stream(
    url: &str,
    interrupt: Arc<AtomicBool>,
    options: &StreamOptions,
) -> Result<Box<dyn ReadSeek>, String> {
    if is_network_url(url) {
        return http::open(url, interrupt, options);
    }
    file::open(url)
}

pub fn is_network_url(url: &str) -> bool {
    http::is_http_url(url)
}

/// 打开解码器输入流，并保留代理回退后实际选中的路由与 Icecast 直播标志，
/// 嵌套资源（HLS 分片）沿用同一代理，不会静默退回已失败的代理或直连。
pub fn open_decoder_input(
    url: &str,
    interrupt: Arc<AtomicBool>,
    options: &StreamOptions,
) -> Result<(Box<dyn ReadSeek>, StreamOptions, bool), String> {
    if is_network_url(url) {
        let (source, proxy, icecast_live) = http::open_with_route(url, interrupt, options)?;
        let mut selected = options.clone();
        selected.http_proxies = vec![proxy];
        Ok((source, selected, icecast_live))
    } else {
        Ok((file::open(url)?, options.clone(), false))
    }
}
