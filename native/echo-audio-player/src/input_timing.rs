//! 每条输入的关联标识与首段 PCM 前的网络等待预算；日志不包含源地址或曲目标识。
use ffmpeg_audio::core::http_startup::HttpStartupBudget;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

static NEXT_INPUT: AtomicU64 = AtomicU64::new(1);
pub(crate) const STARTUP_BUDGET_EXHAUSTED: &str =
    "audio input startup network budget exhausted before first PCM";

pub(crate) struct InputTiming {
    id: u64,
    sequence: u64,
    started: Instant,
    first_pcm: AtomicBool,
    pub budget: Arc<HttpStartupBudget>,
}

impl InputTiming {
    pub fn new(sequence: Option<u64>, timeout: Duration) -> Self {
        let id = NEXT_INPUT.fetch_add(1, Ordering::Relaxed);
        let sequence = sequence.unwrap_or(0);
        let started = Instant::now();
        let budget = HttpStartupBudget::new(
            timeout,
            Some(Arc::new(move |stage, elapsed, waited| {
                echo_native_log::info(format!(
                    "playback input={id} sequence={sequence} stage={stage} elapsed_ms={elapsed} network_wait_ms={waited}"
                ));
            })),
        );
        let result = Self {
            id,
            sequence,
            started,
            first_pcm: AtomicBool::new(false),
            budget,
        };
        result.stage("input_open");
        result
    }

    pub fn stage(&self, stage: &'static str) {
        echo_native_log::info(format!(
            "playback input={} sequence={} stage={} elapsed_ms={}",
            self.id,
            self.sequence,
            stage,
            self.started.elapsed().as_millis()
        ));
    }

    /// FFmpeg 探测可能吞掉底层超时并返回成功或 EOF，不能据此认领一个死亡读者。
    pub(crate) fn check_startup_budget(&self) -> Result<(), String> {
        if self.budget.active() && self.budget.remaining().is_zero() {
            Err(STARTUP_BUDGET_EXHAUSTED.to_string())
        } else {
            Ok(())
        }
    }

    /// 首段有采样帧的 PCM 解码成功后结束启动预算，恢复稳态网络超时。
    pub fn first_pcm(&self) {
        if !self.first_pcm.swap(true, Ordering::AcqRel) {
            self.budget.complete();
            self.stage("first_pcm");
        }
    }
}

impl Drop for InputTiming {
    fn drop(&mut self) {
        if !self.first_pcm.load(Ordering::Acquire) {
            self.stage("input_retired_before_pcm");
        }
    }
}
