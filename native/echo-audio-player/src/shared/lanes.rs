//! The main decoder owns transport and timestamps. Secondary pipelines never
//! own a device, dispatch track events, or participate in gapless adoption.
use super::normalization::NormalizationRamp;
use super::*;
use crate::decoder::{DecodeCommand, DecoderData};
use std::thread::JoinHandle;

pub(crate) const MAX_LANES: usize = 3;
// One atomic snapshot per device block. Three 21-bit fixed-point targets
// (0.0001 percentage point resolution) leave a bit for the stem slider.
const UNIT: u64 = 1_000_000;
const MASK: u64 = (1 << 21) - 1;
const STEM: u64 = 1 << 63;
const DEFAULTS: u64 = UNIT | (UNIT << 21) | (UNIT << 42);
static TARGETS: AtomicU64 = AtomicU64::new(DEFAULTS);
const HEADROOM: f32 = 0.501_187_2; // -6 dB, only on the multi-source bus.

pub fn set_lane_volume(slot: usize, volume: f64) -> napi::Result<()> {
    if slot >= MAX_LANES || !volume.is_finite() {
        return Err(napi::Error::from_reason("invalid audio lane or volume"));
    }
    let shift = slot * 21;
    let value = (volume.clamp(0., 150.) * 10_000.).round() as u64;
    let mut current = TARGETS.load(Ordering::Relaxed);
    loop {
        let next = (current & !(STEM | (MASK << shift))) | (value << shift);
        match TARGETS.compare_exchange_weak(current, next, Ordering::Release, Ordering::Relaxed) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
    Ok(())
}

fn target(mix: u64, slot: usize) -> u64 {
    (mix >> (slot * 21)) & MASK
}

pub fn lane_volume(slot: usize) -> Option<f64> {
    (slot < MAX_LANES).then(|| target(TARGETS.load(Ordering::Acquire), slot) as f64 / 10_000.)
}

/// Original is the clock even at either muted endpoint. Linear complementary
/// weights keep the common part of correlated stems at a constant level.
pub fn set_stem_balance(position: f64) -> napi::Result<()> {
    if !(-1.0..=1.0).contains(&position) {
        return Err(napi::Error::from_reason(
            "stem balance must be between -1 and 1",
        ));
    }
    let side = (position.abs() * UNIT as f64).round() as u64;
    let shift = if position < 0. { 21 } else { 42 };
    TARGETS.store(STEM | (UNIT - side) | (side << shift), Ordering::Release);
    Ok(())
}

pub(crate) fn reset_volumes() {
    TARGETS.store(DEFAULTS, Ordering::Release);
}

#[derive(Clone, Copy, Debug)]
pub struct LaneState {
    pub volume: f64,
    pub duration: f64,
    pub underruns: u64,
    pub buffered_frames: usize,
    pub ended: bool,
    pub failed: bool,
    pub paused: bool,
}

pub fn lane_state(slot: usize) -> Option<LaneState> {
    let main = crate::current_shared()?;
    let bus = main.lanes.get()?;
    let groups = bus.groups_snapshot()?;
    let lane = if slot == 0 {
        &main
    } else {
        groups.aux.get(slot - 1)?.shared.as_ref()
    };
    Some(LaneState {
        volume: lane_volume(slot)?,
        duration: f64::from_bits(lane.lane.duration.load(Ordering::Acquire)),
        underruns: lane.lane.underruns.load(Ordering::Relaxed),
        buffered_frames: lane.realtime_output.buffered_samples() / main.mix_format.channels,
        ended: main.is_drained_for_output() || lane.is_drained_for_output(),
        failed: lane.decode_failed.load(Ordering::Acquire),
        paused: main.paused.load(Ordering::Acquire),
    })
}

#[derive(Default)]
pub(super) struct LaneClock {
    secondary: AtomicBool,
    duration: AtomicU64,
    cursor: AtomicU64,
    late_samples: AtomicUsize,
    underruns: AtomicU64,
    started: AtomicBool,
    applied: AtomicU64,
    /// 已预读到设备转换器、尚未实际输出的引擎样本数；只用于分组包络/转正时钟。
    resampler_backlog: AtomicUsize,
    /// 重采样输出已按设备消费推进过静音时钟，欠载补偿区间不能再次计入待输出标记。
    deferred_output: AtomicBool,
    /// 已登记主轨边界的 B 身份；重采样预读与设备消费之间 seek 必须与主解码目标一致。
    transition_track_seq: AtomicU64,
}

pub(crate) struct Auxiliary {
    pub shared: Arc<SharedAudio>,
    pub decoder: Mutex<LaneDecoder>,
    pub filter: Option<JoinHandle<()>>,
}

pub(crate) struct LaneDecoder {
    pub url: crate::multitrack::LaneSource,
    pub thread: Option<JoinHandle<Option<DecoderData>>>,
    pub commands: Option<SyncSender<DecodeCommand>>,
}

impl Drop for Auxiliary {
    fn drop(&mut self) {
        self.shared.request_stop();
        let decoder = self.decoder.get_mut().unwrap_or_else(|e| e.into_inner());
        decoder.commands.take();
        if let Some(handle) = decoder.thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.filter.take() {
            let _ = handle.join();
        }
    }
}

/// 一组分轨通道快照：常驻主组 + 过渡期间下一首的分轨组。
pub(crate) struct LaneGroups {
    pub aux: Arc<Vec<Auxiliary>>,
    pub transition: Option<Arc<Vec<Auxiliary>>>,
}

pub(crate) struct MultiBus {
    /// 同曲动态接入使用 unity 总线；旧 loadLanes 保留 -6 dB 行为。
    attachment: Option<Attachment>,
    pub replacing: AtomicBool,
    pub rendering: AtomicBool,
    /// 已进入输出渲染的回调数量，用于切换分组时等待旧快照的读者退出。
    active_renders: AtomicUsize,
    groups: Mutex<Arc<LaneGroups>>,
}

struct Attachment {
    start: AtomicU64,
    engaged: AtomicBool,
    elapsed: AtomicUsize,
}

#[derive(Clone, Copy)]
struct AttachmentRamp {
    elapsed: usize,
    offset: usize,
    span: usize,
    original: bool,
}

impl MultiBus {
    pub(crate) fn new_attached(aux: Vec<Auxiliary>, start: u64) -> Self {
        let mut bus = Self::new(aux);
        bus.attachment = Some(Attachment {
            start: AtomicU64::new(start),
            engaged: AtomicBool::new(false),
            elapsed: AtomicUsize::new(0),
        });
        bus
    }

    pub(crate) fn is_attached(&self) -> bool {
        self.attachment.is_some()
    }

    /// 输入消费游标，不是减掉设备延迟后的 UI 时间；输出跨点另行登记。
    pub(crate) fn attachment_input_offset(&self, cursor: u64, frames: usize, speed: f32) -> usize {
        self.attachment.as_ref().map_or(0, |a| {
            if a.engaged.load(Ordering::Acquire) {
                return 0;
            }
            ((a.start.load(Ordering::Acquire).saturating_sub(cursor) as f64 / f64::from(speed))
                .ceil() as usize)
                .min(frames)
        })
    }

    pub(crate) fn attachment_engaged(&self) -> bool {
        self.attachment
            .as_ref()
            .is_some_and(|a| a.engaged.load(Ordering::Acquire))
    }

    pub(crate) fn new(aux: Vec<Auxiliary>) -> Self {
        Self {
            attachment: None,
            replacing: AtomicBool::new(false),
            rendering: AtomicBool::new(false),
            active_renders: AtomicUsize::new(0),
            groups: Mutex::new(Arc::new(LaneGroups {
                aux: Arc::new(aux),
                transition: None,
            })),
        }
    }

    /// 取得当前分组快照。可在实时输出回调中调用：锁只覆盖指针交换，短暂自旋后放弃。
    pub(crate) fn groups_snapshot(&self) -> Option<Arc<LaneGroups>> {
        for _ in 0..128 {
            match self.groups.try_lock() {
                Ok(guard) => return Some(Arc::clone(&guard)),
                Err(TryLockError::Poisoned(poisoned)) => {
                    return Some(Arc::clone(&poisoned.into_inner()))
                }
                Err(TryLockError::WouldBlock) => std::hint::spin_loop(),
            }
        }
        None
    }

    fn lock_groups(&self) -> std::sync::MutexGuard<'_, Arc<LaneGroups>> {
        self.groups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 等待正在进行的输出回调退出，确保被替换的旧分组不会在实时回调里析构。
    fn wait_for_readers(&self) {
        while self.active_renders.load(Ordering::SeqCst) > 0 {
            std::thread::yield_now();
        }
    }

    pub(crate) fn wait_for_readers_public(&self) {
        self.wait_for_readers();
    }

    /// 安装过渡期间下一首的分轨组；返回被替换的旧过渡组，由调用方在线程外释放。
    pub(crate) fn install_transition(&self, aux: Vec<Auxiliary>) -> Option<Arc<Vec<Auxiliary>>> {
        let previous = {
            let mut guard = self.lock_groups();
            let previous = guard.transition.clone();
            let primary = guard.aux.clone();
            *guard = Arc::new(LaneGroups {
                aux: primary,
                transition: Some(Arc::new(aux)),
            });
            previous
        };
        self.wait_for_readers();
        previous
    }

    /// 清理尚未转正的过渡分轨组。
    pub(crate) fn clear_transition(&self) -> Option<Arc<Vec<Auxiliary>>> {
        let previous = {
            let mut guard = self.lock_groups();
            let previous = guard.transition.clone()?;
            let primary = guard.aux.clone();
            *guard = Arc::new(LaneGroups {
                aux: primary,
                transition: None,
            });
            previous
        };
        self.wait_for_readers();
        Some(previous)
    }

    /// 过渡结束：下一首分轨转正为常驻主组（立即交换，不等待读者），
    /// 返回旧主组供调用方在等待读者退出后于线程外释放。
    pub(crate) fn promote_transition(&self) -> Option<Arc<Vec<Auxiliary>>> {
        let mut guard = self.lock_groups();
        let promoted = guard.transition.clone()?;
        let old_aux = guard.aux.clone();
        *guard = Arc::new(LaneGroups {
            aux: promoted,
            transition: None,
        });
        Some(old_aux)
    }

    // The output never waits for a control operation. Only the worker waits
    // for an already active callback before sampling the replacement cursor.
    pub fn begin_render(&self) -> Option<RenderGuard<'_>> {
        if self.rendering.swap(true, Ordering::SeqCst) {
            return None;
        }
        if self.replacing.load(Ordering::SeqCst) {
            self.rendering.store(false, Ordering::SeqCst);
            return None;
        }
        self.active_renders.fetch_add(1, Ordering::SeqCst);
        Some(RenderGuard(self))
    }

    pub fn wait_for_callback(&self) {
        while self.rendering.load(Ordering::SeqCst) {
            std::thread::yield_now();
        }
    }

    pub fn urls(&self) -> Vec<crate::multitrack::LaneSource> {
        let aux = self
            .groups_snapshot()
            .map(|groups| groups.aux.clone())
            .unwrap_or_default();
        aux.iter()
            .map(|a| {
                a.decoder
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .url
                    .clone()
            })
            .collect()
    }
}

pub(crate) struct RenderGuard<'a>(&'a MultiBus);
impl Drop for RenderGuard<'_> {
    fn drop(&mut self) {
        self.0.active_renders.fetch_sub(1, Ordering::SeqCst);
        self.0.rendering.store(false, Ordering::SeqCst);
    }
}

/// 拉取主轨输出后的结果。
pub(crate) struct PrimaryLanePull {
    /// 本块帧数（含静音补齐）。
    pub frames: usize,
    /// 若本块跨过过渡边界：边界后第一个帧在本块中的帧偏移（0..=frames）。
    pub boundary_frame: Option<usize>,
    /// 同曲分轨跟随原声本次已渲染的归一化渐变包络。
    normalization: Option<NormalizationRamp>,
}

impl SharedAudio {
    pub(crate) fn prepare_attached_lane_clock(&self) {
        // 只初始化 lanes 的输出权重；不触碰主 PCM、播放时钟或解码 generation。
        self.lane.started.store(true, Ordering::Release);
        self.lane.applied.store(u64::MAX, Ordering::Release);
    }

    pub(crate) fn lane_decode_failed(&self) -> bool {
        self.decode_failed.load(Ordering::Acquire)
    }

    pub(crate) fn lane_output_ended(&self) -> bool {
        self.eof.load(Ordering::Acquire)
    }

    pub(crate) fn buffered_output_samples(&self) -> usize {
        self.realtime_output.buffered_samples()
    }

    pub(crate) fn lane_input_frame(&self) -> u64 {
        self.lane.cursor.load(Ordering::Acquire)
    }

    /// 辅助输出只由准备线程或发布后的唯一设备回调消费，二者不会同时执行。
    pub(crate) fn discard_lane_before(&self, frame: u64) {
        let cursor = self.lane_input_frame();
        let samples = ((frame.saturating_sub(cursor) as f64 / f64::from(self.speed())).round()
            as usize)
            .saturating_mul(self.mix_format.channels);
        let discarded = self.realtime_output.discard(samples);
        self.lane
            .cursor
            .fetch_add(self.source_frames_for_output(discarded), Ordering::AcqRel);
        if discarded > 0 {
            self.wake_output_producer();
        }
    }

    pub(crate) fn pull_attached_aux(
        &self,
        output: &mut [f32],
        frame: u64,
        pull: &PrimaryLanePull,
        offset: usize,
    ) {
        self.discard_lane_before(frame);
        if self.lane_input_frame() < frame {
            // 解码尚未追上时只输出静音，不重放过期辅助 PCM。
            output.fill(0.);
            return;
        }
        self.pull_aux_lane_inner(output, pull.normalization, offset);
    }

    pub(crate) fn is_secondary(&self) -> bool {
        self.lane.secondary.load(Ordering::Acquire)
    }
    pub(crate) fn set_secondary(&self) {
        self.lane.secondary.store(true, Ordering::Release);
    }

    /// 当前常驻主组的分轨快照。
    pub(crate) fn auxiliaries(&self) -> Arc<Vec<Auxiliary>> {
        self.lanes
            .get()
            .and_then(|bus| bus.groups_snapshot())
            .map(|groups| groups.aux.clone())
            .unwrap_or_default()
    }

    /// 过渡期间下一首的分轨组快照。
    pub(crate) fn transition_auxiliaries(&self) -> Option<Arc<Vec<Auxiliary>>> {
        self.lanes
            .get()
            .and_then(|bus| bus.groups_snapshot())
            .and_then(|groups| groups.transition.clone())
    }

    /// 当前全部分轨组（主组 + 过渡组），供 DSP 与输出设备重配等遍历。
    pub(crate) fn all_lane_auxiliaries(&self) -> Vec<Arc<Vec<Auxiliary>>> {
        let mut groups_out = Vec::new();
        if let Some(groups) = self.lanes.get().and_then(|bus| bus.groups_snapshot()) {
            if !groups.aux.is_empty() {
                groups_out.push(groups.aux.clone());
            }
            if let Some(transition) = groups.transition.as_ref() {
                if !transition.is_empty() {
                    groups_out.push(transition.clone());
                }
            }
        }
        groups_out
    }

    pub(crate) fn set_lane_duration(&self, seconds: f64) {
        self.lane
            .duration
            .store(seconds.to_bits(), Ordering::Release);
        self.lane.applied.store(u64::MAX, Ordering::Release);
    }

    pub(crate) fn lane_position(&self) -> f64 {
        self.lane.cursor.load(Ordering::Acquire) as f64 / f64::from(self.mix_format.sample_rate)
    }

    pub(crate) fn set_lane_position(&self, position: f64) {
        self.lane.cursor.store(
            (position * f64::from(self.mix_format.sample_rate)).round() as u64,
            Ordering::Release,
        );
    }

    pub(super) fn reset_lane_clock(&self, position: f64) {
        self.set_lane_position(position);
        if let Some(a) = self.lanes.get().and_then(|bus| bus.attachment.as_ref()) {
            a.start.store(self.lane_input_frame(), Ordering::Release);
            a.engaged.store(true, Ordering::Release);
            a.elapsed
                .store(self.mix_format.sample_rate as usize, Ordering::Release);
        }
        self.lane.late_samples.store(0, Ordering::Release);
        self.lane.started.store(false, Ordering::Release);
        self.lane.resampler_backlog.store(0, Ordering::Release);
        self.lane.deferred_output.store(false, Ordering::Release);
    }

    pub(crate) fn set_lane_transition_track_seq(&self, seq: u64) {
        self.lane.transition_track_seq.store(seq, Ordering::Release);
    }

    pub(crate) fn lane_transition_targets_current_track(&self) -> bool {
        let seq = self.lane.transition_track_seq.load(Ordering::Acquire);
        seq != 0 && self.current_track_seq() == seq
    }

    pub(crate) fn lane_output_backlog_samples(&self) -> usize {
        let catchup = if self.lane.deferred_output.load(Ordering::Acquire) {
            self.lane.late_samples.load(Ordering::Acquire)
        } else {
            0
        };
        // 欠载补偿的 PCM 已由设备以静音消费，不属于未来输出；保留尚在 SWR 中的静音积压。
        self.output_backlog_samples()
            .saturating_sub(catchup)
            .saturating_add(self.lane.resampler_backlog.load(Ordering::Acquire))
    }

    /// 设备已实际消费的转换后帧按有理数映射回引擎样本，不能在预读时推进包络。
    pub(crate) fn consume_resampled_lane_timeline(&self, samples: usize) {
        let mut backlog = self.lane.resampler_backlog.load(Ordering::Acquire);
        loop {
            match self.lane.resampler_backlog.compare_exchange_weak(
                backlog,
                backlog.saturating_sub(samples),
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(current) => backlog = current,
            }
        }
        self.advance_lane_envelope(samples);
    }

    pub(crate) fn pull_primary_lane_deferred(&self, output: &mut [f32]) -> PrimaryLanePull {
        self.pull_primary_lane_inner(output, true)
    }

    /// 拉取主轨输出并推进边界/增益标记。输出回调跨过过渡边界时同时激活过渡分轨组。
    pub(crate) fn pull_primary_lane(&self, output: &mut [f32]) -> PrimaryLanePull {
        self.pull_primary_lane_inner(output, false)
    }

    fn pull_primary_lane_inner(&self, output: &mut [f32], deferred: bool) -> PrimaryLanePull {
        if self.lanes.get().is_some_and(|bus| bus.is_attached()) && !self.lane_transition_active() {
            // 同曲接入沿用单流消费契约，不能凭空引入 lanes 欠载时钟或再做一次 preroll。
            // 使用本次已施加的前后值，而非再读一次控制端目标：主轨与任一分轨之间发生的
            // 变更属于下一块，保证同曲分轨与原声逐帧一致。
            let previous = self.applied_normalization();
            let frames = self.pop_into(output);
            let ramp = NormalizationRamp::new(
                previous,
                self.applied_normalization(),
                frames.min(self.output_pop_chunk_samples() / self.mix_format.channels),
            );
            if deferred {
                self.lane
                    .resampler_backlog
                    .fetch_add(frames * self.mix_format.channels, Ordering::AcqRel);
            }
            self.lane
                .cursor
                .store(self.played_sample_count(), Ordering::Release);
            return PrimaryLanePull {
                frames,
                boundary_frame: None,
                normalization: Some(ramp),
            };
        }
        self.lane.deferred_output.store(deferred, Ordering::Release);
        output.fill(0.);
        let channels = self.mix_format.channels;
        let ring = &self.realtime_output;
        if !self.lane.started.load(Ordering::Acquire) {
            if self.should_hold_for_buffering(
                ring.buffered_samples(),
                output.len().min(self.output_buffer_target_samples()),
            ) || ring.is_empty()
            {
                return PrimaryLanePull {
                    frames: 0,
                    boundary_frame: None,
                    normalization: None,
                };
            }
            self.lane.started.store(true, Ordering::Release);
        }
        // 与单路输出一致：先取得边界/增益标记守卫再消费样本。
        let Some(guards) = self.try_lock_output_markers() else {
            return PrimaryLanePull {
                frames: 0,
                boundary_frame: None,
                normalization: None,
            };
        };
        let late = self.lane.late_samples.load(Ordering::Relaxed);
        let skipped = if late == 0 { 0 } else { ring.discard(late) };
        let (read, credit) = if skipped == late {
            ring.pop_into(output)
        } else {
            (0, 0)
        };
        let mut boundary_frame = None;
        let mut crossed = false;
        if skipped + read > 0 {
            // 主轨时钟由本函数统一推进（含静音缺失帧），标记处理只负责跨界重置。
            let outcome =
                self.finish_output_markers(guards, output, skipped + read, credit, false, skipped);
            if let Some(offset) = outcome.boundary_sample_offset {
                crossed = true;
                boundary_frame = Some(offset / channels);
                if outcome.boundary_skipped_samples > 0 {
                    if let Some(group) = self.transition_auxiliaries() {
                        for lane in group.iter() {
                            lane.shared
                                .lane
                                .late_samples
                                .fetch_add(outcome.boundary_skipped_samples, Ordering::Relaxed);
                        }
                    }
                }
                // 过渡边界即混合流起始帧：从这一帧开始 B 组分轨参与输出。
                if !deferred && self.lane_transition_active() {
                    self.engage_lane_transition();
                    let snapshot = self.lane_transition_snapshot();
                    if snapshot.direct {
                        self.request_lane_transition_promote();
                    }
                }
            }
            // 按输出消费时间线推进包络断点与转正标记（解码线程会超前渲染）。
            if !deferred {
                self.advance_lane_envelope(skipped + read);
                self.advance_lane_transition_promote(skipped + read);
            }
            self.wake_output_producer();
        } else {
            drop(guards);
        }
        let mut missing = output.len() - read;
        if missing != 0 {
            if self.eof.load(Ordering::Acquire) && ring.is_empty() {
                missing = 0;
            } else {
                self.lane.underruns.fetch_add(1, Ordering::Relaxed);
            }
        }
        self.lane
            .late_samples
            .store((late - skipped).saturating_add(missing), Ordering::Relaxed);
        let advance = credit + self.source_frames_for_output(missing);
        if deferred {
            self.lane
                .resampler_backlog
                .fetch_add(read + missing, Ordering::AcqRel);
        }
        if crossed {
            // 跨边界时由标记处理按边界重置了播放时钟，这里只补静音缺失帧的推进。
            let missing_advance = self.source_frames_for_output(missing);
            if missing_advance > 0 {
                self.played_samples
                    .fetch_add(missing_advance, Ordering::AcqRel);
            }
        } else {
            self.played_samples.fetch_add(advance, Ordering::AcqRel);
        }
        // lane_position 必须与当前曲播放时钟一致，不能累计 A+B；replaceLane 使用它定位。
        self.lane
            .cursor
            .store(self.played_sample_count(), Ordering::Release);
        PrimaryLanePull {
            frames: (read + missing) / channels,
            boundary_frame,
            normalization: None,
        }
    }

    /// 拉取辅助分轨输出（不做主轨的播放时钟推进）。
    pub(crate) fn pull_aux_lane(&self, output: &mut [f32]) -> usize {
        self.pull_aux_lane_inner(output, None, 0)
    }

    fn pull_aux_lane_inner(
        &self,
        output: &mut [f32],
        normalization: Option<NormalizationRamp>,
        offset: usize,
    ) -> usize {
        output.fill(0.);
        let channels = self.mix_format.channels;
        let ring = &self.realtime_output;
        let late = self.lane.late_samples.load(Ordering::Relaxed);
        let skipped = if late == 0 { 0 } else { ring.discard(late) };
        let (read, _credit) = if skipped == late {
            ring.pop_into(output)
        } else {
            (0, 0)
        };
        if skipped + read > 0 {
            self.wake_output_producer();
        }
        if let Some(ramp) = normalization {
            self.normalize_stem(&mut output[..read], ramp, offset);
        } else {
            // 跨曲过渡期间两首歌曲各自保留独立的响度归一化增益。
            self.normalize_output(&mut output[..read], None, None);
        }
        let mut missing = output.len() - read;
        if missing != 0 {
            if self.eof.load(Ordering::Acquire) && ring.is_empty() {
                missing = 0;
            } else {
                self.lane.underruns.fetch_add(1, Ordering::Relaxed);
            }
        }
        self.lane
            .late_samples
            .store((late - skipped).saturating_add(missing), Ordering::Relaxed);
        // 持续维护辅助输入游标，下一首分轨转正后不能再次丢弃过渡期间已经消费的 PCM。
        self.lane.cursor.fetch_add(
            self.source_frames_for_output(read + missing),
            Ordering::AcqRel,
        );
        (read + missing) / channels
    }

    pub(crate) fn lane_ramps(
        &self,
        frames: usize,
        boundary_frame: Option<usize>,
        attachment_boundary: Option<usize>,
        device_rate: u32,
    ) -> LaneRamps {
        let frames = frames.max(1);
        let bus = self.lanes.get();
        let attachment = bus.and_then(|b| b.attachment.as_ref()).map(|a| {
            let offset = if a.engaged.load(Ordering::Acquire) {
                0
            } else {
                attachment_boundary.unwrap_or(frames).min(frames)
            };
            if attachment_boundary.is_some() {
                a.engaged.store(true, Ordering::Release);
            }
            let elapsed = a.elapsed.fetch_add(frames - offset, Ordering::AcqRel);
            AttachmentRamp {
                elapsed,
                offset,
                span: (device_rate as usize * 30 / 1000).max(1),
                original: false,
            }
        });
        let headroom = if attachment.is_some() { 1. } else { HEADROOM };
        let next = TARGETS.load(Ordering::Acquire);
        let last = self.lane.applied.swap(next, Ordering::Relaxed);
        let last = if last == u64::MAX { next } else { last };
        let gain = |mix, slot| target(mix, slot) as f32 / UNIT as f32;
        let position = |mix| gain(mix, 2) - gain(mix, 1);
        // A jump across the midpoint must pass through the original. A direct
        // fade between isolated vocals and backing would dip at the centre.
        let cross = last & next & STEM != 0 && position(last) * position(next) < 0.;
        let ramp_base = |slot: usize| -> (f32, f32, Option<usize>) {
            let from = if cross {
                position(last)
            } else {
                gain(last, slot)
            };
            let to = if cross {
                position(next)
            } else {
                gain(next, slot)
            };
            (from, (to - from) / frames as f32, cross.then_some(slot))
        };
        let transition = self.lane_transition_snapshot();
        let active = transition.active;
        let engaged = active && transition.engaged;
        let direct = active && transition.direct;
        // 未跨过过渡边界前保持 A=1 / B=0：主轨 ring 里仍可能有混合流之前的缓冲。
        let a_target = if !engaged {
            1.0
        } else if direct {
            0.0
        } else {
            transition.a_target
        };
        let b_target = if !engaged {
            0.0
        } else if direct {
            1.0
        } else {
            transition.b_target
        };
        let a_applied = if transition.a_applied.is_finite() {
            transition.a_applied
        } else {
            1.0
        };
        let b_applied = if transition.b_applied.is_finite() {
            transition.b_applied
        } else {
            0.0
        };
        let env_offset = boundary_frame.unwrap_or(0).min(frames);
        let env_span = (frames - env_offset).max(1) as f32;
        // 直切过渡：边界前保持 A 组满音量、B 组静音，边界后瞬间切到 B 组；
        // 交叠过渡按包络目标在本块内线性趋近。
        let (a_pre, a_from, a_step, b_pre, b_from, b_step, offset) = if direct {
            let offset = if engaged { env_offset } else { frames };
            (1.0, a_target, 0.0, 0.0, b_target, 0.0, offset)
        } else {
            let a_step = (a_target - a_applied) / env_span;
            let b_step = (b_target - b_applied) / env_span;
            (
                a_applied, a_applied, a_step, b_applied, b_applied, b_step, env_offset,
            )
        };
        if active {
            self.store_lane_env_applied(a_target, b_target);
        }
        let primary = std::array::from_fn(|slot| {
            let (start, step, crossing) = ramp_base(slot);
            let (pre_env, env_from, env_step, offset) = if slot == 0 {
                (1.0, 1.0, 0.0, 0)
            } else {
                (a_pre, a_from, a_step, offset)
            };
            LaneRamp {
                start,
                step,
                crossing,
                pre_env,
                env_from,
                env_step,
                env_offset: offset,
                headroom,
                attachment: attachment.map(|mut ramp| {
                    ramp.original = slot == 0;
                    ramp
                }),
            }
        });
        let transition_ramps = engaged.then(|| {
            std::array::from_fn(|slot| {
                let (start, step, crossing) = ramp_base(slot);
                let (pre_env, env_from, env_step, offset) = if slot == 0 {
                    (1.0, 1.0, 0.0, 0)
                } else {
                    (b_pre, b_from, b_step, offset)
                };
                LaneRamp {
                    start,
                    step,
                    crossing,
                    pre_env,
                    env_from,
                    env_step,
                    env_offset: offset,
                    headroom,
                    attachment: attachment.map(|mut ramp| {
                        ramp.original = slot == 0;
                        ramp
                    }),
                }
            })
        });
        LaneRamps {
            primary,
            transition: transition_ramps,
            transition_engaged: engaged,
        }
    }

    pub(crate) fn mix_lanes(&self, output: &mut [f32], bus: &MultiBus) {
        let channels = self.mix_format.channels;
        let cursor = self.played_sample_count();
        let pull = self.pull_primary_lane(output);
        let frames = pull.frames;
        if frames == 0 {
            return;
        }
        let active = &mut output[..frames * channels];
        let attach_offset = bus.attachment_input_offset(cursor, frames, self.speed());
        let attach_boundary =
            (bus.is_attached() && !bus.attachment_engaged() && attach_offset < frames)
                .then_some(attach_offset);
        let ramps = self.lane_ramps(
            frames,
            pull.boundary_frame,
            attach_boundary,
            self.mix_format.sample_rate,
        );
        ramps.primary[0].scale(active, channels);
        let Some(groups) = bus.groups_snapshot() else {
            // 分组切换的纳秒级临界区：仅输出主轨，避免读取不一致的分轨列表。
            return;
        };
        let mut scratch = [0f32; 2048];
        let chunk = scratch.len() / channels * channels;
        // 主组（当前曲分轨）：过渡期间随 A 组包络衰减。
        for (index, aux) in groups.aux.iter().enumerate() {
            let Some(ramp) = ramps.primary.get(index + 1) else {
                break;
            };
            let mut offset = 0;
            for out in active.chunks_mut(chunk) {
                let input = &mut scratch[..out.len()];
                if bus.is_attached() {
                    input.fill(0.);
                    let prefix = attach_offset
                        .saturating_sub(offset)
                        .min(out.len() / channels);
                    if prefix < out.len() / channels {
                        let frame = cursor
                            + ((offset + prefix) as f64 * f64::from(self.speed())).round() as u64;
                        aux.shared.pull_attached_aux(
                            &mut input[prefix * channels..],
                            frame,
                            &pull,
                            offset + prefix,
                        );
                    }
                } else {
                    aux.shared.pull_aux_lane(input);
                }
                ramp.add(out, input, channels, offset);
                offset += out.len() / channels;
            }
        }
        // 过渡组（下一首分轨）：输出跨过过渡边界后从边界帧开始混入。
        if let Some(transition) = groups.transition.as_ref() {
            if ramps.transition_engaged {
                let start_frame = pull.boundary_frame.unwrap_or(0).min(frames);
                if let Some(transition_ramps) = ramps.transition.as_ref() {
                    for (index, aux) in transition.iter().enumerate() {
                        let Some(ramp) = transition_ramps.get(index + 1) else {
                            break;
                        };
                        let mut frame_offset = start_frame;
                        for out in active[start_frame * channels..].chunks_mut(chunk) {
                            let input = &mut scratch[..out.len()];
                            aux.shared.pull_aux_lane(input);
                            ramp.add(out, input, channels, frame_offset);
                            frame_offset += out.len() / channels;
                        }
                    }
                }
            } else {
                // 过渡尚未跨过边界：B 组继续缓冲，不消费。
                let _ = transition;
            }
        }
    }
}

/// 单块输出的各组权重：主组与过渡组共用平衡权重，但各带独立包络与 deck trim。
pub(crate) struct LaneRamps {
    pub primary: [LaneRamp; MAX_LANES],
    pub transition: Option<[LaneRamp; MAX_LANES]>,
    pub transition_engaged: bool,
}

/// 安装过渡期间下一首的分轨组，并启动分组包络（`direct` 表示无交叠的直切衔接）。
/// 必须在非实时线程调用；旧的过渡组若存在会在本线程释放。
pub(crate) fn install_lane_transition(shared: &SharedAudio, aux: Vec<Auxiliary>, direct: bool) {
    // 上一段过渡已由解码线程结束（例如连续两首过渡衔接）：先把上一首分轨组转正。
    if shared.lane_transition_active() {
        promote_lane_transition(shared);
    }
    let Some(bus) = shared.lanes.get() else {
        drop(aux);
        return;
    };
    if let Some(previous) = bus.install_transition(aux) {
        drop(previous);
    }
    if direct {
        shared.begin_lane_transition_direct();
    } else {
        shared.begin_lane_transition();
    }
}

/// 过渡混合音频已被输出消费完毕：把下一首分轨组转正为常驻主组并结束过渡状态。
/// 必须先结束包络状态再交换分组，保证任一时刻输出回调看到的都是自洽的组合。
/// 必须在非实时线程调用（释放旧分轨会停止并 join 解码/滤镜线程）。
pub(crate) fn promote_lane_transition(shared: &SharedAudio) {
    if !shared.lane_transition_active() {
        return;
    }
    let Some(bus) = shared.lanes.get() else {
        shared.end_lane_transition();
        return;
    };
    // 禁止新回调进入后再等待当前回调退出，包络结束与分组交换必须一起对读者可见。
    // 旧快照的最后一个所有者始终留在本线程，绝不在实时线程析构并 join。
    let replacing = bus.replacing.swap(true, Ordering::SeqCst);
    bus.wait_for_callback();
    shared.end_lane_transition();
    let old_aux = bus.promote_transition();
    bus.wait_for_readers_public();
    bus.replacing.store(replacing, Ordering::SeqCst);
    drop(old_aux);
}

/// 中止过渡：清理尚未转正的下一首分轨组并复位分组包络。必须在非实时线程调用。
pub(crate) fn clear_lane_transition(shared: &SharedAudio) {
    shared.end_lane_transition();
    let Some(bus) = shared.lanes.get() else {
        return;
    };
    if let Some(old_aux) = bus.clear_transition() {
        drop(old_aux);
    }
}

pub(crate) struct LaneRamp {
    start: f32,
    step: f32,
    crossing: Option<usize>,
    /// 包络过渡开始前的固定值（直切过渡中为边界前取值）。
    pre_env: f32,
    /// 分组包络起点（已含 deck trim）与逐帧增量。
    env_from: f32,
    env_step: f32,
    /// 包络开始过渡的帧偏移（过渡边界在本块内的位置）。
    env_offset: usize,
    headroom: f32,
    attachment: Option<AttachmentRamp>,
}

impl LaneRamp {
    fn envelope(&self, index: usize) -> f32 {
        if index < self.env_offset {
            self.pre_env
        } else {
            self.env_from + self.env_step * (index - self.env_offset + 1) as f32
        }
    }

    fn gain(&self, index: usize) -> f32 {
        let value = self.start + self.step * (index + 1) as f32;
        let base = match self.crossing {
            Some(0) => 1. - value.abs(),
            Some(1) => (-value).max(0.),
            Some(_) => value.max(0.),
            None => value,
        };
        let base = if let Some(ramp) = self.attachment {
            let alpha = if index < ramp.offset {
                0.
            } else {
                ((ramp.elapsed + index - ramp.offset + 1) as f32 / ramp.span as f32).min(1.)
            };
            base * alpha + if ramp.original { 1. - alpha } else { 0. }
        } else {
            base
        };
        self.headroom * base * self.envelope(index)
    }

    pub fn scale(&self, output: &mut [f32], channels: usize) {
        for (i, frame) in output.chunks_exact_mut(channels).enumerate() {
            let gain = self.gain(i);
            for sample in frame {
                *sample *= gain;
            }
        }
    }
    pub fn add(&self, output: &mut [f32], input: &[f32], channels: usize, offset: usize) {
        for (i, (out, src)) in output
            .chunks_exact_mut(channels)
            .zip(input.chunks_exact(channels))
            .enumerate()
        {
            let gain = self.gain(offset + i);
            for (dst, sample) in out.iter_mut().zip(src) {
                *dst += sample * gain;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::cpal_shared::{fill_output_reusing, OutputResampler};

    fn fixture(count: usize) -> Arc<SharedAudio> {
        reset_volumes();
        let make = || {
            let s = Arc::new(SharedAudio::new(
                MixFormat::stereo_f32(48000),
                0.5,
                8.,
                &DspSettings::default(),
            ));
            s.set_lane_duration(1.);
            s.set_volume(1.);
            s.paused.store(false, Ordering::Release);
            s
        };
        let main = make();
        let aux = (1..count)
            .map(|_| Auxiliary {
                shared: make(),
                filter: None,
                decoder: Mutex::new(LaneDecoder {
                    url: Default::default(),
                    thread: None,
                    commands: None,
                }),
            })
            .collect();
        assert!(main.lanes.set(MultiBus::new(aux)).is_ok());
        main
    }

    fn lane(main: &Arc<SharedAudio>, slot: usize) -> Arc<SharedAudio> {
        if slot == 0 {
            main.clone()
        } else {
            main.auxiliaries()[slot - 1].shared.clone()
        }
    }

    fn render(main: &SharedAudio, frames: usize) -> Vec<f32> {
        let mut out = vec![0.; frames * 2];
        fill_output_reusing(&mut out, 2, main, &mut Vec::new());
        out
    }

    fn single_fixture() -> Arc<SharedAudio> {
        let main = Arc::new(SharedAudio::new(
            MixFormat::stereo_f32(48000),
            0.5,
            8.,
            &DspSettings::default(),
        ));
        main.set_volume(1.);
        main.set_track_seq(71);
        main.paused.store(false, Ordering::Release);
        main
    }

    #[test]
    fn attached_stems_follow_the_original_gain_ramp_across_scratch_chunks() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        reset_volumes();
        let main = single_fixture();
        main.push_samples(&vec![0.1; 20000]);
        main.mark_eof();
        let stems = vec![aux_with_samples(-0.1, 10000), aux_with_samples(-0.1, 10000)];
        assert!(main.lanes.set(MultiBus::new_attached(stems, 0)).is_ok());
        main.prepare_attached_lane_clock();
        for (balance, gain) in [(-0.5, -6.), (0.5, 0.)] {
            set_stem_balance(balance).unwrap();
            render(&main, 1600);
            main.set_normalization_gain_db(gain);
            for lane in main.auxiliaries().iter() {
                lane.shared.set_normalization_gain_db(gain);
            }
            // 反相分轨必须在每一帧都与原声抵消，包括 1024 帧 scratch 缓冲翻转之后。
            let pcm = render(&main, 2400);
            assert!(pcm.iter().all(|sample| sample.abs() < 1e-6));
        }
        reset_volumes();
    }

    #[test]
    fn dynamic_attachment_preserves_single_pcm_clock_and_aligns_before_ramping() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        reset_volumes();
        let main = single_fixture();
        let sample = |i: usize| (1 + i % 29) as f32 * 0.001;
        let pcm: Vec<_> = (0..6000).flat_map(|i| [sample(i); 2]).collect();
        main.push_samples(&pcm);
        main.mark_eof();
        let generation = main.current_decode_generation();
        for next in [-1., 1.] {
            set_stem_balance(next).unwrap();
            let before = main.played_sample_count() as usize;
            assert_eq!(render(&main, 200), pcm[before * 2..(before + 200) * 2]);
        }
        let vocal = aux_with_samples(0., 0);
        vocal.shared.push_samples(
            &pcm.iter()
                .enumerate()
                .map(|(i, s)| if i % 2 == 0 { *s } else { 0. })
                .collect::<Vec<_>>(),
        );
        let backing = aux_with_samples(0., 6000);
        let buffered = main.buffered_output_samples();
        assert!(main
            .lanes
            .set(MultiBus::new_attached(vec![vocal, backing], 600))
            .is_ok());
        main.prepare_attached_lane_clock();
        set_stem_balance(-1.).unwrap();
        assert_eq!(main.buffered_output_samples(), buffered);
        assert_eq!(main.played_sample_count(), 400);
        let output = render(&main, 2200);
        for (i, frame) in output.chunks_exact(2).enumerate() {
            let alpha = if i < 200 {
                0.
            } else {
                ((i - 200 + 1) as f32 / 1440.).min(1.)
            };
            assert!(
                (frame[0] - sample(400 + i)).abs() < 1e-6,
                "unaligned frame {i}"
            );
            assert!((frame[1] - sample(400 + i) * (1. - alpha)).abs() < 1e-6);
        }
        assert_eq!(main.current_track_seq(), 71);
        assert_eq!(main.current_decode_generation(), generation);
        assert_eq!(main.played_sample_count(), 2600);
        reset_volumes();
    }

    #[test]
    fn dynamic_attachment_keeps_pending_main_pcm_and_swr_phase_at_device_boundary() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for rate in [44100, 96000] {
            reset_volumes();
            let main = single_fixture();
            let reference = single_fixture();
            for shared in [&main, &reference] {
                shared.push_samples(&vec![0.1; 32000]);
                shared.mark_eof();
            }
            let mut converter = OutputResampler::new(48000, rate, 2, 2).unwrap();
            let mut baseline = OutputResampler::new(48000, rate, 2, 2).unwrap();
            converter.reserve_for_session(128, &main).unwrap();
            baseline.reserve_for_session(128, &reference).unwrap();
            let mut output = [0.; 256];
            let mut expected = [0.; 256];
            for _ in 0..3 {
                converter.fill_output(&mut output, 2, &main);
                baseline.fill_output(&mut expected, 2, &reference);
                assert_eq!(output, expected);
            }
            let cursor = main.played_sample_count();
            let start = cursor + 400;
            let generation = main.current_decode_generation();
            let buffered = main.buffered_output_samples();
            let vocal = aux_with_samples(-0.1, 16000);
            let backing = aux_with_samples(0., 16000);
            assert!(main
                .lanes
                .set(MultiBus::new_attached(vec![vocal, backing], start))
                .is_ok());
            main.prepare_attached_lane_clock();
            set_stem_balance(-1.).unwrap();
            assert_eq!(main.buffered_output_samples(), buffered);
            assert_eq!(main.played_sample_count(), cursor);
            let boundary = (start * u64::from(rate)).div_ceil(48000) as usize;
            let mut first_change = None;
            for callback in 3..80 {
                converter.fill_output(&mut output, 2, &main);
                baseline.fill_output(&mut expected, 2, &reference);
                for i in 0..128 {
                    let at = callback * 128 + i;
                    if at < boundary {
                        assert!(
                            (output[i * 2] - expected[i * 2]).abs() < 1e-6,
                            "rate {rate}, early frame {at}"
                        );
                    }
                    if (output[i * 2] - expected[i * 2]).abs() > 0.001 && first_change.is_none() {
                        first_change = Some(at);
                    }
                }
            }
            assert!(
                first_change.is_some_and(|at| at >= boundary && at < boundary + 100),
                "rate {rate}: {first_change:?}, boundary {boundary}"
            );
            assert!((output[255] + 0.1).abs() < 1e-5);
            assert_eq!(main.current_track_seq(), 71);
            assert_eq!(main.current_decode_generation(), generation);
        }
        reset_volumes();
    }

    #[test]
    fn dynamic_attachment_keeps_promoted_auxiliary_at_its_consumed_cursor() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        reset_volumes();
        let main = single_fixture();
        main.push_samples(&vec![0.; 4000]);
        assert!(main
            .lanes
            .set(MultiBus::new_attached(
                vec![aux_with_samples(0.1, 4000)],
                100
            ))
            .is_ok());
        main.prepare_attached_lane_clock();
        set_stem_balance(-1.).unwrap();
        render(&main, 2000);
        let incoming = aux_with_samples(0.2, 4000);
        let b = incoming.shared.clone();
        install_lane_transition(&main, vec![incoming], true);
        main.mark_track_boundary_continuous(TrackSwitchInfo::new("b".into(), None, 72, 2.));
        main.push_samples(&vec![0.; 8000]);
        main.mark_eof();
        render(&main, 400);
        assert!(main.lane_transition_engaged());
        let cursor = b.lane_input_frame();
        assert_eq!(cursor, 400);
        promote_lane_transition(&main);
        assert_eq!(
            main.lanes
                .get()
                .unwrap()
                .attachment_input_offset(0, 128, 1.),
            0
        );
        let output = render(&main, 128);
        assert!(output.iter().all(|s| (*s - 0.2).abs() < 1e-6));
        assert_eq!(b.lane_input_frame(), cursor + 128);
        reset_volumes();
    }

    #[test]
    fn dynamic_attachment_seek_restarts_at_new_common_input_point() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        reset_volumes();
        let main = single_fixture();
        assert!(main
            .lanes
            .set(MultiBus::new_attached(
                vec![aux_with_samples(0.2, 1000)],
                800
            ))
            .is_ok());
        main.reset_for_decode_resume(0.001, &DspSettings::default());
        let auxiliary = main.auxiliaries()[0].shared.clone();
        auxiliary.reset_for_decode_resume(0.001, &DspSettings::default());
        auxiliary.push_samples(&vec![0.2; 2000]);
        auxiliary.mark_eof();
        main.push_samples(&vec![0.1; 2000]);
        main.mark_eof();
        main.paused.store(false, Ordering::Release);
        set_stem_balance(-1.).unwrap();
        assert!((render(&main, 128)[255] - 0.2).abs() < 1e-6);
        reset_volumes();
    }

    #[test]
    fn stem_slider_crosses_original_and_keeps_muted_lanes_in_sync() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        // Isolate vocals on the left and backing on the right. The original
        // contains both. A changing signal detects replay after a mute.
        let sample = |frame: usize| (1 + frame % 29) as f32 * 0.01;
        for (slot, stereo) in [[1., 1.], [1., 0.], [0., 1.]].into_iter().enumerate() {
            let pcm: Vec<_> = (0..12000)
                .flat_map(|i| stereo.map(|x| x * sample(i)))
                .collect();
            let lane = lane(&main, slot);
            assert!(lane.push_samples(&pcm));
            lane.mark_eof();
        }
        assert!(set_stem_balance(f64::NAN).is_err());
        assert!(set_stem_balance(1.1).is_err());
        let mut previous = -1.;
        let mut cursor = 0;
        for next in [-1., -0.375, 0., 0.125, 1., -1., 1., 0.] {
            set_stem_balance(next).unwrap();
            let frames = 1280;
            let out = render(&main, frames);
            for (i, frame) in out.chunks(2).enumerate() {
                let p = (previous + (next - previous) * (i + 1) as f64 / frames as f64) as f32;
                let amplitude = HEADROOM * sample(cursor + i);
                assert!((frame[0] - amplitude * (1. - p.max(0.))).abs() < 1e-6);
                assert!((frame[1] - amplitude * (1. + p.min(0.))).abs() < 1e-6);
            }
            cursor += frames;
            assert_eq!(main.played_sample_count(), cursor as u64);
            previous = next;
        }
        assert_eq!(lane_volume(0), Some(100.));
        assert_eq!(lane_volume(1), Some(0.));
        assert_eq!(lane_volume(2), Some(0.));
        set_lane_volume(2, 133.3).unwrap();
        assert_eq!(lane_volume(2), Some(133.3));
        reset_volumes();
    }

    #[test]
    fn two_lanes_cancel_sample_for_sample_across_unequal_decoder_blocks() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(2);
        let aux = main.auxiliaries();
        let second = &aux[0].shared;
        let mut frame = 0;
        for len in [257, 509, 1024, 127].into_iter().cycle().take(1200) {
            let samples: Vec<_> = (frame..frame + len)
                .flat_map(|i| [(i % 173) as f32 / 200.; 2])
                .collect();
            for chunk in samples.chunks(226) {
                assert!(main.push_samples(chunk));
            }
            for chunk in samples.chunks(374) {
                assert!(second.push_samples(&chunk.iter().map(|v| -*v).collect::<Vec<_>>()));
            }
            assert!(render(&main, len).iter().all(|s| *s == 0.));
            frame += len;
        }
        assert_eq!(main.played_sample_count(), frame as u64);
        assert_eq!(second.lane.underruns.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn lane_gain_is_applied_after_preroll_and_before_final_limiter() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        for (i, sample) in [0.1, 0.2, 0.3].iter().enumerate() {
            let lane = lane(&main, i);
            assert!(lane.push_samples(&vec![*sample; 20000]));
            lane.mark_eof();
        }
        assert!((render(&main, 50)[0] - 0.6 * HEADROOM).abs() < 1e-6);
        main.paused.store(true, Ordering::Release);
        set_lane_volume(1, 0.).unwrap();
        assert_eq!(render(&main, 8), vec![0.; 16]);
        assert_eq!(main.played_sample_count(), 50);
        main.paused.store(false, Ordering::Release);
        let out = render(&main, 2048);
        for (i, frame) in out.chunks(2).enumerate() {
            let expected = (0.6 - 0.2 * (i + 1) as f32 / 2048.) * HEADROOM;
            assert!((frame[0] - expected).abs() < 1e-6);
            assert_eq!(frame[0], frame[1]);
        }
        set_lane_volume(2, 200.).unwrap();
        assert!((render(&main, 64)[127] - 0.55 * HEADROOM).abs() < 1e-6);
        assert!(set_lane_volume(3, 100.).is_err());
        assert!(set_lane_volume(0, f64::NAN).is_err());
        let main = fixture(3);
        main.set_effect_limiter_active_for_test(true);
        for i in 0..3 {
            set_lane_volume(i, 150.).unwrap();
            assert!(lane(&main, i).push_samples(&[0.43, 0.43, 1., -1.]));
        }
        let out = render(&main, 2);
        assert!(out[0] > 0.95 && out[0] < 0.43 * 4.5 * HEADROOM);
        assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 1.));
        reset_volumes();
    }

    #[test]
    fn missing_frames_are_skipped_and_secondary_eof_never_controls_transport() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        let aux = main.auxiliaries();
        let a = &aux[0].shared;
        let b = &aux[1].shared;
        main.push_samples(&[0.; 2]);
        a.push_samples(&[0.1; 2]);
        a.mark_eof();
        b.push_samples(&[0.2; 2]);
        let first = render(&main, 3);
        assert!((first[0] - 0.3 * HEADROOM).abs() < 1e-6);
        assert_eq!(main.played_sample_count(), 3);
        assert_eq!(main.lane.underruns.load(Ordering::Relaxed), 1);
        assert_eq!(b.lane.underruns.load(Ordering::Relaxed), 1);
        assert_eq!(a.lane.underruns.load(Ordering::Relaxed), 0);
        main.push_samples(&[0.9, 0.9, 0.9, 0.9, 0.1, 0.1]);
        main.mark_eof();
        b.push_samples(&[0.8, 0.8, 0.8, 0.8, 0.3, 0.3, 0.4, 0.4]);
        let last = render(&main, 4);
        assert!((last[0] - 0.4 * HEADROOM).abs() < 1e-6);
        assert_eq!(&last[2..], &[0.; 6]);
        assert_eq!(main.played_sample_count(), 4);
        assert!(main.is_drained_for_output());
        assert_eq!(b.realtime_output.buffered_samples(), 2);
    }

    fn aux_with_samples(value: f32, frames: usize) -> Auxiliary {
        let shared = Arc::new(SharedAudio::new(
            MixFormat::stereo_f32(48000),
            0.5,
            8.,
            &DspSettings::default(),
        ));
        shared.set_secondary();
        shared.set_lane_duration(1.);
        shared.set_volume(1.);
        shared.set_normalization_gain_db(0.0);
        shared.push_samples(&vec![value; frames * 2]);
        shared.mark_eof();
        Auxiliary {
            shared,
            filter: None,
            decoder: Mutex::new(LaneDecoder {
                url: Default::default(),
                thread: None,
                commands: None,
            }),
        }
    }

    #[test]
    fn transition_aux_envelope_follows_boundary_and_promotes_to_primary() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        // 只观察人声槽：原声/伴奏权重 0，人声权重 1。
        set_lane_volume(0, 0.0).unwrap();
        set_lane_volume(1, 100.0).unwrap();
        set_lane_volume(2, 0.0).unwrap();
        let total = 800usize;
        main.push_samples(&vec![0.0; total * 2]);
        main.mark_eof();
        let primary = main.auxiliaries();
        primary[0].shared.push_samples(&vec![0.1; total * 2]);
        primary[0].shared.mark_eof();
        primary[1].shared.push_samples(&vec![0.0; total * 2]);
        primary[1].shared.mark_eof();
        let b0 = aux_with_samples(0.2, total);
        let b1 = aux_with_samples(0.0, total);
        install_lane_transition(&main, vec![b0, b1], false);

        // 边界前：A 组分轨满包络。
        let before = render(&main, 400);
        for (i, frame) in before.chunks(2).enumerate() {
            if i > 8 {
                assert!((frame[0] - 0.1 * HEADROOM).abs() < 1e-5);
            }
        }
        // 在 400 帧处标记过渡边界（其后追加 400 帧作为混合流），并在同一位置把包络切到 B 组。
        let info = crate::shared::TrackSwitchInfo::new(
            "next".to_string(),
            None,
            2,
            total as f64 / 48000.0,
        );
        main.mark_track_boundary_continuous(info);
        main.schedule_lane_envelope_point(0.0, 1.0);
        main.push_samples(&vec![0.0; 400 * 2]);

        // 边界位于本块末尾：该块仍输出 A 组，随后跨过边界。
        let crossing = render(&main, 400);
        for frame in crossing.chunks(2) {
            assert!((frame[0] - 0.1 * HEADROOM).abs() < 1e-5);
        }
        assert!(main.lane_transition_engaged());

        // 边界后：A 组静音、B 组按满包络参与。
        let after = render(&main, 400);
        for (i, frame) in after.chunks(2).enumerate() {
            if i > 4 {
                assert!((frame[0] - 0.2 * HEADROOM).abs() < 1e-5);
            }
        }

        // 混合结束位置登记转正；后续仍有主轨音频（下一首干声）流动时越过该位置。
        main.mark_lane_transition_promote();
        main.push_samples(&vec![0.0; 400 * 2]);
        let _ = render(&main, 1);
        let mut got_promote = false;
        for _ in 0..6 {
            match main.take_pending_control_signal() {
                Some(crate::shared::PlaybackSignal::LaneTransitionPromote) => {
                    got_promote = true;
                    break;
                }
                Some(_) => continue,
                None => break,
            }
        }
        assert!(
            got_promote,
            "promote request should be published after the marker"
        );
        promote_lane_transition(&main);
        assert!(!main.lane_transition_active());
        assert!(main.transition_auxiliaries().is_none());

        // 转正后 B 组成为常驻主组，不再依赖包络，输出延续。
        let promoted_aux = main.auxiliaries();
        promoted_aux[0].shared.push_samples(&vec![0.2; 400 * 2]);
        let promoted = render(&main, 200);
        for (i, frame) in promoted.chunks(2).enumerate() {
            if i > 4 {
                assert!((frame[0] - 0.2 * HEADROOM).abs() < 1e-5);
            }
        }
        reset_volumes();
    }

    #[test]
    fn overlap_seek_retains_the_audible_group_before_signal_thread_promotion() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for crossed in [false, true] {
            let main = fixture(2);
            main.set_track_seq(1);
            let a = main.auxiliaries();
            let b = aux_with_samples(0.2, 1000);
            let b_shared = b.shared.clone();
            install_lane_transition(&main, vec![b], false);
            if crossed {
                let mut info = TrackSwitchInfo::new("b".into(), None, 2, 7.0);
                info.start_position_secs = 0.25;
                main.mark_track_boundary_continuous(info);
                main.push_samples(&[0.; 16]);
                main.mark_eof();
                render(&main, 8);
                assert!(main.lane_transition_engaged());
                assert_eq!(main.lane_position(), main.position_secs());
                assert_eq!(
                    f64::from_bits(main.lane.duration.load(Ordering::Acquire)),
                    7.0
                );
            }
            main.paused.store(true, Ordering::Release);
            main.reset_for_decode_resume(0.5, &DspSettings::default());
            assert!(!main.lane_transition_active());
            assert!(main.transition_auxiliaries().is_none());
            let kept = main.auxiliaries();
            assert!(Arc::ptr_eq(
                &kept[0].shared,
                if crossed { &b_shared } else { &a[0].shared }
            ));
            assert_eq!(main.lane_position(), 0.5);
            // 不只是保留地址：实际输出必须仍是当前曲的分轨，不能重新混入 A。
            if crossed {
                set_lane_volume(0, 0.).unwrap();
                main.push_samples(&[0.; 128]);
                main.mark_eof();
                main.paused.store(false, Ordering::Release);
                let out = render(&main, 64);
                assert!((out[127] - 0.2 * HEADROOM).abs() < 1e-6);
            }
        }
        reset_volumes();
    }

    #[test]
    fn seek_after_resampler_prefetch_keeps_the_same_b_group_as_the_main_decoder() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(2);
        main.set_track_seq(1);
        main.push_samples(&vec![0.; 2000]);
        main.auxiliaries()[0].shared.push_samples(&vec![0.1; 12000]);
        let b = aux_with_samples(0.2, 6000);
        let incoming = b.shared.clone();
        install_lane_transition(&main, vec![b], false);
        main.mark_track_boundary_continuous(TrackSwitchInfo::new("b".into(), None, 2, 7.));
        main.push_samples(&vec![0.; 12000]);
        main.mark_eof();
        let mut converter = OutputResampler::new(48000, 44100, 2, 2).unwrap();
        converter.reserve_for_session(128, &main).unwrap();
        converter.fill_output(&mut [0.; 256], 2, &main);
        assert_eq!(main.current_track_seq(), 2, "主轨预读已切换到 B");
        assert!(!main.lane_transition_engaged(), "设备尚在消费 A 的缓存");
        main.paused.store(true, Ordering::Release);
        main.reset_for_decode_resume(0.5, &DspSettings::default());
        assert!(Arc::ptr_eq(&main.auxiliaries()[0].shared, &incoming));
        assert!(!main.lane_transition_active());
        assert_eq!(main.lane_position(), 0.5);
        reset_volumes();
    }

    #[test]
    fn underrun_catchup_advances_discarded_boundaries_gains_envelopes_and_clock() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(2);
        main.set_track_seq(1);
        main.push_samples(&[0.; 2]);
        render(&main, 5);
        assert_eq!(main.lane.late_samples.load(Ordering::Relaxed), 8);
        let b = aux_with_samples(0.2, 10);
        let b_shared = b.shared.clone();
        install_lane_transition(&main, vec![b], false);
        main.push_samples(&[0.25; 4]);
        let mut info = TrackSwitchInfo::new("b".into(), None, 2, 7.0);
        info.start_position_secs = 2.0;
        info.normalization_gain_db = Some(6.0);
        main.mark_track_boundary_continuous(info);
        main.schedule_lane_envelope_point(0., 1.);
        main.push_samples(&[0.25; 4]);
        main.mark_gain_marker(-6.0);
        main.mark_lane_transition_promote();
        main.push_samples(&[0.25; 4]);
        main.mark_eof();
        let mut output = [0.; 4];
        let pull = main.pull_primary_lane(&mut output);
        assert_eq!(pull.boundary_frame, Some(0));
        assert_eq!(pull.frames, 2);
        let gain = 10.0f32.powf(-6.0 / 20.0);
        assert!(output
            .iter()
            .all(|sample| (*sample - 0.25 * gain).abs() < 1e-6));
        assert_eq!(main.current_track_seq(), 2);
        assert_eq!(main.played_sample_count(), 96004);
        assert_eq!(main.lane_position(), 96004.0 / 48000.0);
        assert_eq!(
            f64::from_bits(main.lane.duration.load(Ordering::Acquire)),
            7.0
        );
        assert!(main.lane_transition_engaged());
        assert_eq!(main.lane_transition_snapshot().b_target, 1.0);
        assert!(main.take_lane_transition_promote_request());
        // 丢弃区间内边界后的 2 帧也从 B 跳过，避免欠载恢复后重放 B 入点。
        assert_eq!(b_shared.lane.late_samples.load(Ordering::Relaxed), 4);
        b_shared.pull_aux_lane(&mut output);
        assert_eq!(b_shared.realtime_output.buffered_samples(), 12);
        reset_volumes();
    }

    #[test]
    fn resampled_catchup_does_not_count_already_played_silence_twice() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(2);
        main.set_track_seq(1);
        main.push_samples(&[0.; 2]);
        let mut output = [0.; 10];
        assert_eq!(main.pull_primary_lane_deferred(&mut output).frames, 5);
        main.consume_resampled_lane_timeline(10);
        assert_eq!(main.lane.late_samples.load(Ordering::Relaxed), 8);
        install_lane_transition(&main, vec![aux_with_samples(0.2, 10)], false);
        main.push_samples(&[0.; 4]);
        main.mark_track_boundary_continuous(TrackSwitchInfo::new("b".into(), None, 2, 7.));
        main.schedule_lane_envelope_point(0., 1.);
        main.push_samples(&[0.; 4]);
        main.mark_lane_transition_promote();
        main.push_samples(&[0.; 4]);
        main.mark_eof();
        let pull = main.pull_primary_lane_deferred(&mut output[..4]);
        assert_eq!(pull.boundary_frame, Some(0));
        main.engage_lane_transition();
        main.consume_resampled_lane_timeline(4);
        main.advance_lane_transition_promote(4);
        assert_eq!(main.lane_transition_snapshot().b_target, 1.);
        assert!(
            main.take_lane_transition_promote_request(),
            "欠载期间已输出的静音不能让转正再次等待被丢弃 PCM"
        );
        reset_volumes();
    }

    #[test]
    fn resampled_overlap_waits_for_device_boundary_and_promote_across_callbacks() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(2);
        set_lane_volume(0, 0.).unwrap();
        let a = main.auxiliaries();
        a[0].shared.push_samples(&vec![0.1; 12000]);
        a[0].shared.mark_eof();
        main.push_samples(&vec![0.; 2000]);
        install_lane_transition(&main, vec![aux_with_samples(0.2, 6000)], false);
        main.mark_track_boundary_continuous(TrackSwitchInfo::new("b".into(), None, 2, 7.));
        main.schedule_lane_envelope_point(0., 1.);
        main.push_samples(&vec![0.; 1200]);
        main.mark_lane_transition_promote();
        main.push_samples(&vec![0.; 8800]);
        main.mark_eof();
        let mut converter = OutputResampler::new(48000, 44100, 2, 2).unwrap();
        converter.reserve_for_session(128, &main).unwrap();
        let mut output = [0.; 256];
        for callback in 0..6 {
            converter.fill_output(&mut output, 2, &main);
            assert!(
                !main.lane_transition_engaged(),
                "pre-read engaged at callback {callback}"
            );
            assert_eq!(main.lane_transition_snapshot().b_target, 0.);
            assert!(!main.take_lane_transition_promote_request());
            if callback > 0 {
                assert!(output
                    .iter()
                    .all(|sample| (*sample - 0.1 * HEADROOM).abs() < 1e-5));
            }
        }
        let mut promoted_at = None;
        let mut first_b = None;
        for callback in 6..18 {
            converter.fill_output(&mut output, 2, &main);
            for (index, frame) in output.chunks_exact(2).enumerate() {
                let absolute = callback * 128 + index;
                if absolute < 918 {
                    assert!((frame[0] - 0.1 * HEADROOM).abs() < 1e-5);
                }
                if frame[0] > 0.15 * HEADROOM && first_b.is_none() {
                    first_b = Some(absolute);
                }
            }
            if main.take_lane_transition_promote_request() {
                promoted_at = Some((callback + 1) * 128);
                break;
            }
        }
        assert!(
            first_b.is_some_and(|at| (918..1100).contains(&at)),
            "B onset: {first_b:?}"
        );
        assert!(
            promoted_at.is_some_and(|at| (1470..1664).contains(&at)),
            "promotion: {promoted_at:?}"
        );
        promote_lane_transition(&main);
        converter.fill_output(&mut output, 2, &main);
        assert!(output
            .iter()
            .all(|sample| (*sample - 0.2 * HEADROOM).abs() < 1e-5));
        reset_volumes();
    }

    #[test]
    fn resampled_envelope_scheduled_after_prefetch_includes_pending_pcm() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(2);
        main.push_samples(&vec![0.; 12000]);
        main.auxiliaries()[0].shared.push_samples(&vec![0.1; 12000]);
        install_lane_transition(&main, vec![aux_with_samples(0.2, 6000)], false);
        main.mark_eof();
        let mut converter = OutputResampler::new(48000, 44100, 2, 2).unwrap();
        converter.reserve_for_session(128, &main).unwrap();
        let mut output = [0.; 256];
        converter.fill_output(&mut output, 2, &main);
        // 模拟滤镜刚好在 ring 为空、转换器仍有预读 PCM 时登记断点。
        main.realtime_output.clear();
        main.schedule_lane_envelope_point(0., 1.);
        main.mark_lane_transition_promote();
        for _ in 0..8 {
            converter.fill_output(&mut output, 2, &main);
            assert_eq!(main.lane_transition_snapshot().b_target, 0.);
            assert!(!main.take_lane_transition_promote_request());
        }
        reset_volumes();
    }

    #[test]
    fn resampled_lane_gain_is_live_even_with_pending_device_frames() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        main.push_samples(&vec![0.; 12000]);
        let aux = main.auxiliaries();
        aux[0].shared.push_samples(&vec![0.25; 12000]);
        aux[1].shared.push_samples(&vec![0.; 12000]);
        let mut resampler = OutputResampler::new(48000, 44100, 2, 2).unwrap();
        resampler.reserve_for_session(256, &main).unwrap();
        let mut out = [0.; 512];
        resampler.fill_output(&mut out, 2, &main);
        let cursor = main.played_sample_count();
        assert!(cursor > 512);
        assert!((out[511] - 0.25 * HEADROOM).abs() < 1e-4);
        set_lane_volume(1, 0.).unwrap();
        resampler.fill_output(&mut out, 2, &main);
        assert_eq!(main.played_sample_count(), cursor);
        assert!(out[0] > out[255] && out[255] > out[510]);
        assert!(out[511].abs() < 1e-6);
        reset_volumes();
    }
}
