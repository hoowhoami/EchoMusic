use crate::audio_graph::AudioFilterGraph;
use crate::dsp::provider::ProviderDescriptor;
use crate::dsp::DspSettings;
use crate::spectrum::SampleRing;
mod ao_state;
mod clock;
mod decoded_queue;
mod gapless;
mod lane_transition;
pub(crate) mod lanes;
mod normalization;
mod realtime_ring;
pub(crate) mod session;
pub(crate) mod startup_probe;
mod stats;
mod types;

use ao_state::{AoBufferState, AoBufferingMetrics, AoBufferingState};
use decoded_queue::{DecodedAudioQueue, DecodedQueueItem};
use gapless::{GaplessBoundary, GaplessPrepareState};
use lane_transition::LaneEnvPoint;
use realtime_ring::RealtimeAudioRing;
pub use session::PlaybackSession;
use startup_probe::OutputStartupProbe;
use std::collections::VecDeque;
pub use types::{
    AudioOutputStats, AudioSampleFormat, DecodedAudioChunk, DecodedAudioData, DecodedAudioFormat,
    FilterInput, MixFormat, PacketCacheSeekableRange, PacketCacheStats, PlaybackSignal,
    TrackSwitchInfo, MIX_CHANNELS,
};

use clock::stall_timeout_millis;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Condvar, Mutex, OnceLock, TryLockError};

const AO_RING_HEADROOM_SECS: f64 = 2.0;
const DSP_GRAPH_TRANSITION_MS: usize = 15;

struct DspGraphBoundary {
    remaining_samples: usize,
    fade_samples: usize,
    post_samples: usize,
    crossed: bool,
}

/// A deferred normalisation-gain change: applied by the output callback once
/// `remaining_samples` more samples have been rendered (used when a song transition's
/// overlap ends and the callback gain must settle on the incoming track's own value).
struct GainMarker {
    remaining_samples: usize,
    gain_db: f32,
}

/// 输出回调持有的边界/增益标记守卫；在消费主输出样本前取得，保证标记与消费顺序一致。
struct OutputMarkerGuards<'a> {
    dsp_boundary: std::sync::MutexGuard<'a, Option<DspGraphBoundary>>,
    boundary: std::sync::MutexGuard<'a, Option<GaplessBoundary>>,
    gain_marker: std::sync::MutexGuard<'a, Option<GainMarker>>,
    pending_track_switch: Option<std::sync::MutexGuard<'a, Option<TrackSwitchInfo>>>,
}

/// 标记推进结果。
#[derive(Default)]
struct OutputMarkerOutcome {
    /// 本次消费跨过轨道边界时，边界后第一个样本在本次消费区间内的样本偏移。
    boundary_sample_offset: Option<usize>,
    /// 边界已落在欠载追赶的丢弃区间时，B 分轨也须跳过同样的样本。
    boundary_skipped_samples: usize,
}

pub(crate) struct FilterGraphUpdate {
    pub filter_generation: u64,
    pub decode_generation: u64,
    pub settings: DspSettings,
    pub staged_graph: Option<(AudioFilterGraph, bool)>,
}

pub struct SharedAudio {
    pub(crate) lanes: OnceLock<lanes::MultiBus>,
    lane: lanes::LaneClock,
    output_queue_wait: Mutex<()>,
    realtime_output: RealtimeAudioRing,
    decoded_queue: Mutex<DecodedAudioQueue>,
    output_producer: OnceLock<std::thread::Thread>,
    decoded_queue_changed: Condvar,
    output_ring_capacity: usize,
    configured_output_buffer_samples: usize,
    output_device_buffer_samples: AtomicUsize,
    output_buffer_target_samples: AtomicUsize,
    max_output_request_samples: AtomicUsize,
    output_demand_since_producer_progress: AtomicUsize,
    decoded_queue_capacity_frames: usize,
    requested_output_buffer_secs: f64,
    ao_state: AoBufferingState,
    pub spectrum_ring: SampleRing,
    dsp_settings: Mutex<DspSettings>,
    staged_filter_graph: Mutex<Option<(u64, AudioFilterGraph, bool)>>,
    provider_descriptor: Mutex<Option<ProviderDescriptor>>,
    pub paused: AtomicBool,
    pub stop: AtomicBool,
    output_started: AtomicBool,
    output_underruns: AtomicU64,
    pending_playback_restart_bits: AtomicU64,
    pending_ao_state_sequence: AtomicU64,
    consumed_ao_state_sequence: AtomicU64,
    pending_ao_state_paused: AtomicBool,
    pending_ao_state_reason_is_underrun: AtomicBool,
    pending_ao_state_buffering_state_bits: AtomicU64,
    pending_ao_state_buffered_secs_bits: AtomicU64,
    pending_ao_state_target_secs_bits: AtomicU64,
    pending_track_switch: Mutex<Option<TrackSwitchInfo>>,
    pending_playback_end: AtomicBool,
    decode_stop: AtomicBool,
    decode_generation: AtomicU64,
    filter_generation: AtomicU64,
    decoded_eof: AtomicBool,
    eof: AtomicBool,
    decode_failed: AtomicBool,
    end_reported: AtomicBool,
    packet_cache_stats: Mutex<Option<PacketCacheStats>>,
    output_stats: Mutex<Option<AudioOutputStats>>,
    gapless_boundary: Mutex<Option<GaplessBoundary>>,
    dsp_graph_boundary: Mutex<Option<DspGraphBoundary>>,
    gain_marker: Mutex<Option<GainMarker>>,
    gapless_prepare: Mutex<GaplessPrepareState>,
    gapless_prepare_changed: Condvar,
    volume_bits: AtomicU32,
    normalization_gain_bits: AtomicU32,
    applied_normalization_gain_bits: AtomicU32,
    effect_limiter_active: AtomicBool,
    /// Gain actually applied at the end of the previous output callback buffer.
    /// Stored as f32 bits; NaN means "unset" (first buffer applies the target directly).
    /// Written only by the single active output callback, so no producer contention.
    applied_output_gain_bits: AtomicU32,
    pub mix_format: MixFormat,
    track_seq: AtomicU64,
    pub played_samples: AtomicU64,
    stall_timeout_ms: AtomicU64,
    output_delay_us: AtomicU64,
    live_output_delay_us: AtomicU64,
    filter_latency_us: AtomicU64,
    output_recovering: AtomicBool,
    pause_on_device_disconnect: AtomicBool,
    /// 输出线程启动阶段探针（诊断专用，见 shared/startup_probe.rs）。
    pub(crate) output_startup_probe: OutputStartupProbe,
    speed_bits: AtomicU32,
    source_sample_format: AtomicU32,
    preferred_output_sample_format: AtomicU32,
    spectrum_sample_rate: AtomicU32,
    // ── 三路混音会话下的歌曲过渡：输出端按分组包络混合当前曲与下一首的分轨 ──
    /// 过渡混音是否激活（A 组按 a 包络衰减，B 组按 b 包络渐入）。
    lane_transition_active: AtomicBool,
    /// A/B 组分轨包络目标（0..=1），由过渡混合器按渲染块发布。
    lane_env_a_target_bits: AtomicU32,
    lane_env_b_target_bits: AtomicU32,
    /// 输出回调已应用的分组包络（f32 bits；NaN 表示尚未应用，直接采用目标）。
    lane_env_a_applied_bits: AtomicU32,
    lane_env_b_applied_bits: AtomicU32,
    /// 输出是否已跨过过渡边界（开始消费 B 组分轨）。
    lane_transition_engaged: AtomicBool,
    /// 直切式过渡（无交叠/无缝衔接）：跨边界瞬间切换分组。
    lane_transition_direct: AtomicBool,
    /// 按输出时间线排队的 A/B 包络断点。
    lane_env_points: Mutex<VecDeque<LaneEnvPoint>>,
    /// 过渡混合音频结束位置（距当前消费点剩余样本数）；越过即转正 B 组。
    lane_transition_promote_marker: Mutex<Option<usize>>,
    /// 转正请求标志（输出回调置位并唤醒信号线程）。
    lane_transition_promote_ready: AtomicBool,
    interrupt: Mutex<Option<ffmpeg_audio::DecoderInterrupt>>,
    /// 歌曲过渡期间并发工作的副解码器；临时定位唤醒与底层输入取消分开处理。
    secondary_interrupt: Mutex<Option<ffmpeg_audio::DecoderInterrupt>>,
    control_signal_tx: OnceLock<SyncSender<()>>,
    telemetry_signal_tx: OnceLock<SyncSender<PlaybackSignal>>,
}

impl SharedAudio {
    #[cfg(test)]
    pub fn new(
        mix_format: MixFormat,
        buffer_secs: f64,
        stall_timeout_secs: f64,
        dsp_settings: &DspSettings,
    ) -> Self {
        Self::with_output_buffer(mix_format, buffer_secs, stall_timeout_secs, dsp_settings)
    }

    pub fn with_output_buffer(
        mix_format: MixFormat,
        buffer_secs: f64,
        stall_timeout_secs: f64,
        dsp_settings: &DspSettings,
    ) -> Self {
        let mix_sample_rate = mix_format.sample_rate.max(1);
        let mix_channels = mix_format.channels.max(1);
        let configured_output_buffer_frames =
            ((mix_sample_rate as f64 * buffer_secs) as usize).max(mix_sample_rate as usize / 20);
        let decoded_queue_capacity_frames = configured_output_buffer_frames;
        let configured_output_buffer_samples = configured_output_buffer_frames
            .saturating_mul(mix_channels)
            .max(mix_sample_rate as usize / 20);
        // The ring is preallocated for callback headroom, but producers only fill
        // to output_buffer_target_samples. Capacity therefore does not add latency.
        let output_ring_capacity_frames = configured_output_buffer_frames
            .max((mix_sample_rate as f64 * AO_RING_HEADROOM_SECS).round() as usize);
        let output_ring_capacity = output_ring_capacity_frames
            .saturating_mul(mix_channels)
            .max(configured_output_buffer_samples);
        Self {
            lanes: OnceLock::new(),
            lane: lanes::LaneClock::default(),
            output_queue_wait: Mutex::new(()),
            realtime_output: RealtimeAudioRing::new(output_ring_capacity),
            decoded_queue: Mutex::new(DecodedAudioQueue::default()),
            output_producer: OnceLock::new(),
            decoded_queue_changed: Condvar::new(),
            output_ring_capacity,
            configured_output_buffer_samples,
            output_device_buffer_samples: AtomicUsize::new(0),
            output_buffer_target_samples: AtomicUsize::new(configured_output_buffer_samples),
            max_output_request_samples: AtomicUsize::new(0),
            output_demand_since_producer_progress: AtomicUsize::new(0),
            decoded_queue_capacity_frames,
            requested_output_buffer_secs: buffer_secs.clamp(0.0, 10.0),
            ao_state: AoBufferingState::new(),
            spectrum_ring: SampleRing::new(mix_sample_rate as usize),
            dsp_settings: Mutex::new(dsp_settings.clone()),
            staged_filter_graph: Mutex::new(None),
            provider_descriptor: Mutex::new(None),
            paused: AtomicBool::new(true),
            stop: AtomicBool::new(false),
            output_started: AtomicBool::new(false),
            output_underruns: AtomicU64::new(0),
            pending_playback_restart_bits: AtomicU64::new(f64::NAN.to_bits()),
            pending_ao_state_sequence: AtomicU64::new(0),
            consumed_ao_state_sequence: AtomicU64::new(0),
            pending_ao_state_paused: AtomicBool::new(true),
            pending_ao_state_reason_is_underrun: AtomicBool::new(false),
            pending_ao_state_buffering_state_bits: AtomicU64::new(0.0f64.to_bits()),
            pending_ao_state_buffered_secs_bits: AtomicU64::new(0.0f64.to_bits()),
            pending_ao_state_target_secs_bits: AtomicU64::new(0.0f64.to_bits()),
            pending_track_switch: Mutex::new(None),
            pending_playback_end: AtomicBool::new(false),
            decode_stop: AtomicBool::new(false),
            decode_generation: AtomicU64::new(0),
            filter_generation: AtomicU64::new(0),
            decoded_eof: AtomicBool::new(false),
            eof: AtomicBool::new(false),
            decode_failed: AtomicBool::new(false),
            end_reported: AtomicBool::new(false),
            packet_cache_stats: Mutex::new(None),
            output_stats: Mutex::new(None),
            gapless_boundary: Mutex::new(None),
            dsp_graph_boundary: Mutex::new(None),
            gain_marker: Mutex::new(None),
            gapless_prepare: Mutex::new(GaplessPrepareState::default()),
            gapless_prepare_changed: Condvar::new(),
            volume_bits: AtomicU32::new(1.0f32.to_bits()),
            normalization_gain_bits: AtomicU32::new(
                dsp_settings.normalization_gain_linear().to_bits(),
            ),
            applied_normalization_gain_bits: AtomicU32::new(f32::NAN.to_bits()),
            effect_limiter_active: AtomicBool::new(
                dsp_settings.provider_path.is_some() || dsp_settings.spatial.is_some(),
            ),
            applied_output_gain_bits: AtomicU32::new(f32::NAN.to_bits()),
            mix_format,
            played_samples: AtomicU64::new(0),
            stall_timeout_ms: AtomicU64::new(stall_timeout_millis(stall_timeout_secs)),
            output_delay_us: AtomicU64::new(0),
            live_output_delay_us: AtomicU64::new(0),
            filter_latency_us: AtomicU64::new(0),
            output_recovering: AtomicBool::new(false),
            pause_on_device_disconnect: AtomicBool::new(false),
            output_startup_probe: OutputStartupProbe::default(),
            speed_bits: AtomicU32::new(dsp_settings.speed.to_bits()),
            source_sample_format: AtomicU32::new(AudioSampleFormat::Unknown as u32),
            preferred_output_sample_format: AtomicU32::new(AudioSampleFormat::Unknown as u32),
            spectrum_sample_rate: AtomicU32::new(mix_sample_rate),
            interrupt: Mutex::new(None),
            secondary_interrupt: Mutex::new(None),
            lane_transition_active: AtomicBool::new(false),
            lane_env_a_target_bits: AtomicU32::new(1.0f32.to_bits()),
            lane_env_b_target_bits: AtomicU32::new(0.0f32.to_bits()),
            lane_env_a_applied_bits: AtomicU32::new(f32::NAN.to_bits()),
            lane_env_b_applied_bits: AtomicU32::new(f32::NAN.to_bits()),
            lane_transition_engaged: AtomicBool::new(false),
            lane_transition_direct: AtomicBool::new(false),
            lane_env_points: Mutex::new(VecDeque::new()),
            lane_transition_promote_marker: Mutex::new(None),
            lane_transition_promote_ready: AtomicBool::new(false),
            control_signal_tx: OnceLock::new(),
            telemetry_signal_tx: OnceLock::new(),
            track_seq: AtomicU64::new(0),
        }
    }

    pub(crate) fn register_output_producer(&self) {
        let producer = self.output_producer.get_or_init(std::thread::current);
        assert_eq!(
            producer.id(),
            std::thread::current().id(),
            "one session must retain its single output producer"
        );
    }

    fn wake_output_producer(&self) {
        if let Some(producer) = self.output_producer.get() {
            producer.unpark();
        }
    }

    pub fn request_stop(&self) {
        for group in self.all_lane_auxiliaries() {
            for aux in group.iter() {
                aux.shared.request_stop();
            }
        }
        self.stop.store(true, Ordering::Release);
        self.output_recovering.store(false, Ordering::Release);
        self.decode_stop.store(true, Ordering::Release);
        if let Ok(guard) = self.interrupt.lock() {
            if let Some(interrupt) = guard.as_ref() {
                interrupt.cancel();
            }
        }
        self.cancel_secondary();
        self.wake_control_signal();
        self.wake_output_producer();
        self.decoded_queue_changed.notify_all();
        self.gapless_prepare_changed.notify_all();
    }

    pub fn prepare_output_start(&self) {
        if self.stop.load(Ordering::Acquire) {
            return;
        }
        self.output_started.store(false, Ordering::Release);
        self.live_output_delay_us.store(0, Ordering::Release);
        // Device restarts may change the callback and hardware-buffer geometry.
        // Drop both the previous device floor and any adaptive underrun growth;
        // the new backend registers its actual buffer before it starts rendering.
        self.output_device_buffer_samples
            .store(0, Ordering::Release);
        self.reset_output_buffering_state();
        self.ao_state.begin_preroll();
        // A fresh output stream should apply the current target gain directly
        // rather than ramping from whatever the previous stream last applied.
        self.reset_applied_output_gain();
        self.wake_output_producer();
    }

    pub fn try_begin_output_recovery(&self) -> bool {
        !self.output_recovering.swap(true, Ordering::AcqRel)
    }

    pub fn finish_output_recovery(&self) {
        self.output_recovering.store(false, Ordering::Release);
    }

    pub fn set_pause_on_device_disconnect(&self, enabled: bool) {
        self.pause_on_device_disconnect
            .store(enabled, Ordering::Release);
    }

    pub fn should_pause_on_device_disconnect(&self) -> bool {
        self.pause_on_device_disconnect.load(Ordering::Acquire)
    }

    pub fn should_stop_output(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }

    pub fn mark_output_started(&self) {
        self.output_started.store(true, Ordering::Release);
    }

    pub fn output_has_started(&self) -> bool {
        self.output_started.load(Ordering::Acquire)
    }

    pub fn begin_output_preroll(&self) {
        self.ao_state.begin_preroll();
        self.wake_output_producer();
    }

    pub fn request_decode_stop(&self) {
        self.decode_stop.store(true, Ordering::Release);
        if let Ok(guard) = self.interrupt.lock() {
            if let Some(interrupt) = guard.as_ref() {
                interrupt.cancel();
            }
        }
        self.cancel_secondary();
        self.wake_output_producer();
        self.decoded_queue_changed.notify_all();
        self.gapless_prepare_changed.notify_all();
    }

    pub fn request_decode_interrupt(&self) {
        // 定位只唤醒包消费者，让解码线程接收命令，不永久取消底层 AVIO。
        if let Ok(guard) = self.interrupt.lock() {
            if let Some(interrupt) = guard.as_ref() {
                interrupt.request_seek();
            }
        }
        self.seek_secondary();
        self.wake_output_producer();
        self.decoded_queue_changed.notify_all();
        self.gapless_prepare_changed.notify_all();
    }

    pub fn should_stop_decoding(&self) -> bool {
        self.stop.load(Ordering::Acquire) || self.decode_stop.load(Ordering::Acquire)
    }

    pub fn current_decode_generation(&self) -> u64 {
        self.decode_generation.load(Ordering::Acquire)
    }

    pub fn current_track_seq(&self) -> u64 {
        self.track_seq.load(Ordering::Acquire)
    }

    pub fn set_track_seq(&self, seq: u64) {
        self.track_seq.store(seq, Ordering::Release);
    }

    pub fn set_source_sample_format(&self, format: AudioSampleFormat) {
        self.source_sample_format
            .store(format as u32, Ordering::Release);
    }

    pub fn source_sample_format(&self) -> AudioSampleFormat {
        AudioSampleFormat::from_u32(self.source_sample_format.load(Ordering::Acquire))
    }

    pub fn set_preferred_output_sample_format(&self, format: AudioSampleFormat) {
        self.preferred_output_sample_format
            .store(format as u32, Ordering::Release);
    }

    pub fn preferred_output_sample_format(&self) -> AudioSampleFormat {
        let preferred = AudioSampleFormat::from_u32(
            self.preferred_output_sample_format.load(Ordering::Acquire),
        );
        if preferred == AudioSampleFormat::Unknown {
            self.source_sample_format()
        } else {
            preferred
        }
    }

    pub fn set_spectrum_sample_rate(&self, sample_rate: u32) {
        self.spectrum_sample_rate
            .store(sample_rate.max(1), Ordering::Release);
    }

    pub fn spectrum_sample_rate(&self) -> u32 {
        self.spectrum_sample_rate.load(Ordering::Acquire).max(1)
    }

    pub fn dsp_settings(&self) -> DspSettings {
        self.dsp_settings
            .lock()
            .map(|settings| settings.clone())
            .unwrap_or_default()
    }

    pub fn provider_descriptor(&self) -> Option<ProviderDescriptor> {
        self.provider_descriptor
            .lock()
            .ok()
            .and_then(|descriptor| descriptor.clone())
    }

    pub fn set_provider_descriptor(&self, descriptor: Option<ProviderDescriptor>) {
        if let Ok(mut current) = self.provider_descriptor.lock() {
            *current = descriptor;
        }
    }

    pub fn update_dsp_settings(&self, settings: &DspSettings) {
        self.update_dsp_settings_inner(settings, true);
    }

    pub fn update_dsp_settings_preserving_normalization(&self, settings: &DspSettings) {
        self.update_dsp_settings_inner(settings, false);
    }

    fn update_dsp_settings_inner(&self, settings: &DspSettings, update_normalization: bool) {
        self.set_speed(settings.speed);
        if update_normalization {
            let normalization_gain = settings.normalization_gain_linear();
            self.normalization_gain_bits.store(
                if normalization_gain.is_finite() {
                    normalization_gain.clamp(0.0, 16.0)
                } else {
                    1.0
                }
                .to_bits(),
                Ordering::Release,
            );
        }
        self.effect_limiter_active.store(
            settings.provider_path.is_some() || settings.spatial.is_some(),
            Ordering::Release,
        );
        if let Ok(mut current) = self.dsp_settings.lock() {
            let provider_changed = current.provider_path != settings.provider_path
                || current.provider_mode != settings.provider_mode
                || current.provider_resource_json != settings.provider_resource_json
                || current.provider_preset_json != settings.provider_preset_json;
            let normalization_gain_db = current.normalization_gain_db;
            *current = settings.clone();
            if !update_normalization {
                current.normalization_gain_db = normalization_gain_db;
            }
            if provider_changed {
                self.set_provider_descriptor(None);
            }
        }
        self.decoded_queue_changed.notify_all();
    }

    pub fn effect_limiter_active(&self) -> bool {
        self.effect_limiter_active.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub fn set_effect_limiter_active_for_test(&self, active: bool) {
        self.effect_limiter_active.store(active, Ordering::Release);
    }

    pub fn set_normalization_gain_db(&self, gain_db: f32) {
        self.store_normalization_gain_db(gain_db);
        self.decoded_queue_changed.notify_all();
    }

    /// Lock-free part of [`SharedAudio::set_normalization_gain_db`]; safe to call from the
    /// output callback when a track boundary carries the next track's loudness gain.
    fn store_normalization_gain_db(&self, gain_db: f32) {
        let gain_db = if gain_db.is_finite() {
            gain_db.clamp(-40.0, 24.0)
        } else {
            0.0
        };
        let gain = 10.0f32.powf(gain_db / 20.0).clamp(0.0, 16.0);
        self.normalization_gain_bits
            .store(gain.to_bits(), Ordering::Release);
        if let Ok(mut settings) = self.dsp_settings.try_lock() {
            settings.normalization_gain_db = gain_db;
        }
    }

    pub fn is_decode_generation_current(&self, generation: u64) -> bool {
        self.decode_generation.load(Ordering::Acquire) == generation
    }

    pub fn current_filter_generation(&self) -> u64 {
        self.filter_generation.load(Ordering::Acquire)
    }

    pub(crate) fn take_filter_graph_update(
        &self,
        previous_generation: u64,
    ) -> Option<FilterGraphUpdate> {
        // Generation changes are rare compared with decoded audio chunks. Keep the steady-state
        // filter loop lock-free and only serialize the snapshot after the atomic fast path sees
        // pending work.
        if self.current_filter_generation() == previous_generation {
            return None;
        }
        // DSP mutations publish their settings and staged graph while holding this lock. Taking
        // one snapshot here prevents the filter worker from pairing a new generation with the
        // settings that preceded it.
        let _queue = match self.output_queue_wait.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let filter_generation = self.current_filter_generation();
        if filter_generation == previous_generation {
            return None;
        }
        Some(FilterGraphUpdate {
            filter_generation,
            decode_generation: self.current_decode_generation(),
            settings: self.dsp_settings(),
            staged_graph: self.take_staged_filter_graph(filter_generation),
        })
    }

    pub fn is_filter_generation_current(&self, generation: u64) -> bool {
        self.filter_generation.load(Ordering::Acquire) == generation
    }

    pub fn bind_interrupt(&self, interrupt: ffmpeg_audio::DecoderInterrupt) {
        interrupt.reset();
        if let Ok(mut guard) = self.interrupt.lock() {
            *guard = Some(interrupt);
        }
    }

    /// 注册或清除并发副解码器；停止时取消输入，定位时仅唤醒消费者。
    pub fn bind_secondary_interrupt(&self, interrupt: Option<ffmpeg_audio::DecoderInterrupt>) {
        if let Some(interrupt) = interrupt.as_ref() {
            interrupt.reset();
        }
        if let Ok(mut guard) = self.secondary_interrupt.lock() {
            *guard = interrupt;
        }
    }

    // 主副绑定分别加锁，副解码器的取消不依赖主绑定锁是否可用。
    fn cancel_secondary(&self) {
        if let Ok(guard) = self.secondary_interrupt.lock() {
            if let Some(interrupt) = guard.as_ref() {
                interrupt.cancel();
            }
        }
    }

    fn seek_secondary(&self) {
        if let Ok(guard) = self.secondary_interrupt.lock() {
            if let Some(interrupt) = guard.as_ref() {
                interrupt.request_seek();
            }
        }
    }

    #[cfg(test)]
    pub fn push_samples(&self, samples: &[f32]) -> bool {
        self.push_samples_with_source_frames(samples, self.source_frames_for_output(samples.len()))
    }

    #[cfg(test)]
    pub fn push_samples_with_source_frames(&self, samples: &[f32], source_frames: u64) -> bool {
        self.push_output_samples_with_source_frames_checked(samples, source_frames, None)
    }

    pub fn push_output_samples_with_source_frames_for_decode_generation(
        &self,
        samples: &[f32],
        source_frames: u64,
        decode_generation: u64,
    ) -> bool {
        self.push_output_samples_with_source_frames_checked(
            samples,
            source_frames,
            Some(decode_generation),
        )
    }

    pub fn push_decoded_chunk_for_generation(
        &self,
        chunk: DecodedAudioChunk,
        generation: u64,
    ) -> bool {
        self.push_decoded_chunk_checked(chunk, generation)
    }

    fn push_output_samples_with_source_frames_checked(
        &self,
        samples: &[f32],
        source_frames: u64,
        decode_generation: Option<u64>,
    ) -> bool {
        self.push_queue_samples_with_source_frames_checked(
            samples,
            source_frames,
            decode_generation,
        )
    }

    fn push_decoded_chunk_checked(&self, chunk: DecodedAudioChunk, generation: u64) -> bool {
        self.push_chunk_checked(chunk, generation, None)
    }

    pub(crate) fn push_processed_chunk(
        &self,
        chunk: DecodedAudioChunk,
        generation: u64,
        speed: f32,
    ) -> bool {
        let source_frames = (chunk.frames as f64 * f64::from(speed)).round() as u64;
        self.push_chunk_checked(chunk, generation, Some(source_frames))
    }

    pub(crate) fn process_transition_deck(
        &self,
        request_id: u64,
        generation: u64,
        speed: f32,
        operation: crate::transition_filter::DeckFilterOperation,
    ) -> Result<Vec<f32>, String> {
        use std::sync::mpsc::{sync_channel, RecvTimeoutError};
        let (reply, receive) = sync_channel(1);
        {
            let mut queue = self
                .decoded_queue
                .lock()
                .map_err(|_| "decoded queue poisoned")?;
            if self.should_stop_decoding() || !self.is_decode_generation_current(generation) {
                return Err("transition DSP request cancelled".to_string());
            }
            queue.push_deck(crate::transition_filter::DeckFilterRequest {
                request_id,
                generation,
                speed,
                operation,
                reply,
            });
        }
        self.decoded_queue_changed.notify_all();
        loop {
            if self.should_stop_decoding() || !self.is_decode_generation_current(generation) {
                return Err("transition DSP request cancelled".to_string());
            }
            if self.decode_failed.load(Ordering::Acquire) {
                return Err("transition DSP worker failed".to_string());
            }
            match receive.recv_timeout(std::time::Duration::from_millis(20)) {
                Ok(result) => return result,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    return Err("transition DSP worker disconnected".to_string())
                }
            }
        }
    }

    /// Queue a fire-and-forget Preroll for the incoming deck so its DSP graph (including
    /// any provider library load) is built before the overlap begins. Nobody waits on the
    /// reply: the filter worker constructs and caches the graph keyed by `request_id`, and
    /// a later synchronous [`Self::process_transition_deck`] with the same id reuses it.
    /// A stale generation, a stopped worker, or a missing worker make this a benign no-op.
    pub(crate) fn warm_transition_deck(&self, request_id: u64, generation: u64, speed: f32) {
        use std::sync::mpsc::sync_channel;
        let (reply, receive) = sync_channel(1);
        drop(receive);
        {
            let Ok(mut queue) = self.decoded_queue.lock() else {
                return;
            };
            if self.should_stop_decoding() || !self.is_decode_generation_current(generation) {
                return;
            }
            queue.push_deck(crate::transition_filter::DeckFilterRequest {
                request_id,
                generation,
                speed,
                operation: crate::transition_filter::DeckFilterOperation::Preroll,
                reply,
            });
        }
        self.decoded_queue_changed.notify_all();
    }

    fn push_chunk_checked(
        &self,
        chunk: DecodedAudioChunk,
        generation: u64,
        processed_source_frames: Option<u64>,
    ) -> bool {
        if chunk.frames == 0 {
            return true;
        }
        if self.should_stop_decoding() || !self.is_decode_generation_current(generation) {
            return false;
        }
        let mut queue = match self.decoded_queue.lock() {
            Ok(queue) => queue,
            Err(_) => return false,
        };
        while queue.estimated_mix_frames >= self.decoded_queue_capacity_frames
            && !self.should_stop_decoding()
            && self.is_decode_generation_current(generation)
        {
            queue = match self.decoded_queue_changed.wait(queue) {
                Ok(queue) => queue,
                Err(_) => return false,
            };
        }
        if self.should_stop_decoding() || !self.is_decode_generation_current(generation) {
            return false;
        }
        if let Some(source_frames) = processed_source_frames {
            queue.push_processed(chunk, source_frames);
        } else {
            queue.push(chunk, self.mix_format.sample_rate);
        }
        drop(queue);
        self.decoded_queue_changed.notify_all();
        true
    }

    fn push_queue_samples_with_source_frames_checked(
        &self,
        samples: &[f32],
        source_frames: u64,
        decode_generation: Option<u64>,
    ) -> bool {
        if samples.is_empty() {
            return true;
        }
        let mut offset = 0usize;
        let mut source_frames_remaining = source_frames;
        while offset < samples.len() {
            // Serialize the decode-generation check with seek/source-reset clear. A pure
            // filter-generation change intentionally does not invalidate this already
            // processed chunk: finishing it is the lossless hand-off to the new graph.
            let mut queue = match self.output_queue_wait.lock() {
                Ok(queue) => queue,
                Err(poisoned) => poisoned.into_inner(),
            };
            if self.should_stop_decoding()
                || decode_generation.is_some_and(|value| !self.is_decode_generation_current(value))
            {
                return false;
            }
            let target_samples = self.output_buffer_target_samples();
            let (pushed_samples, pushed_source_frames) = self.realtime_output.push_limited(
                &samples[offset..],
                source_frames_remaining,
                target_samples,
            );
            if pushed_samples > 0 {
                drop(queue);
                self.output_demand_since_producer_progress
                    .store(0, Ordering::Release);
                offset = offset.saturating_add(pushed_samples);
                source_frames_remaining =
                    source_frames_remaining.saturating_sub(pushed_source_frames);
                self.publish_restart_buffering_progress(pushed_samples);
                self.wake_output_producer();
                continue;
            }
            #[cfg(test)]
            self.register_output_producer();
            while self.realtime_output.buffered_samples() >= self.output_buffer_target_samples()
                && !self.should_stop_decoding()
                && !decode_generation.is_some_and(|value| !self.is_decode_generation_current(value))
            {
                drop(queue);
                std::thread::park();
                queue = match self.output_queue_wait.lock() {
                    Ok(queue) => queue,
                    Err(poisoned) => poisoned.into_inner(),
                };
            }
            if self.should_stop_decoding()
                || decode_generation.is_some_and(|value| !self.is_decode_generation_current(value))
            {
                return false;
            }
            drop(queue);
        }
        true
    }

    fn publish_restart_buffering_progress(&self, pushed_samples: usize) {
        if !self.ao_state.is_buffering() {
            return;
        }
        let requested_samples = pushed_samples.max(1);
        let buffered_samples = self.realtime_output.buffered_samples().max(pushed_samples);
        let metrics = self.ao_buffering_metrics(buffered_samples, requested_samples);
        let reason = if self.ao_state.ao_underrun() {
            ao_state::AoBufferingReason::Underrun
        } else {
            ao_state::AoBufferingReason::Preroll
        };
        let state = self
            .ao_state
            .state(true, reason, buffered_samples, &metrics);
        self.emit_ao_state(state);
    }

    pub fn pop_decoded_for_filter(&self, generation: u64) -> FilterInput {
        let mut queue = match self.decoded_queue.lock() {
            Ok(queue) => queue,
            Err(_) => return FilterInput::Stopped,
        };
        while queue.is_empty()
            && !self.decoded_eof.load(Ordering::Acquire)
            && !self.should_stop_decoding()
            && self.is_filter_generation_current(generation)
        {
            queue = match self.decoded_queue_changed.wait(queue) {
                Ok(queue) => queue,
                Err(_) => return FilterInput::Stopped,
            };
        }
        if self.should_stop_decoding() || !self.is_filter_generation_current(generation) {
            return FilterInput::Stopped;
        }
        if queue.is_empty() && self.decoded_eof.load(Ordering::Acquire) {
            return FilterInput::Eof;
        }

        let item = queue.pop(self.mix_format.sample_rate);
        drop(queue);
        self.decoded_queue_changed.notify_all();
        match item {
            Some(DecodedQueueItem::Chunk(chunk)) => FilterInput::Frame(chunk),
            Some(DecodedQueueItem::Processed(chunk, frames)) => {
                FilterInput::Processed(chunk, frames)
            }
            Some(DecodedQueueItem::Deck(request)) => FilterInput::Deck(request),
            Some(DecodedQueueItem::Boundary) => FilterInput::Boundary,
            None => FilterInput::Stopped,
        }
    }

    pub fn wait_for_filter_generation_change(&self, generation: u64) {
        let queue = match self.decoded_queue.lock() {
            Ok(queue) => queue,
            Err(_) => return,
        };
        let _guard = self.decoded_queue_changed.wait_while(queue, |_| {
            !self.stop.load(Ordering::Acquire) && self.is_filter_generation_current(generation)
        });
    }

    #[cfg(test)]
    pub fn mark_playback_restart_ready(&self, position_secs: f64) {
        self.mark_playback_restart_ready_for_generation(
            position_secs,
            self.current_decode_generation(),
        );
    }

    pub fn mark_playback_restart_ready_for_generation(&self, position_secs: f64, generation: u64) {
        if !self.is_decode_generation_current(generation) {
            return;
        }
        let position_secs = position_secs.max(0.0);
        self.set_position_secs(position_secs);
        self.notify_playback_restart(position_secs);
    }

    pub fn pop_into(&self, output: &mut [f32]) -> usize {
        self.output_demand_since_producer_progress
            .fetch_add(output.len(), Ordering::AcqRel);
        self.observe_output_request(output.len());
        let chunk_samples = self.output_pop_chunk_samples();
        if output.len() > chunk_samples {
            output.fill(0.0);
            let mut consumed_frames = 0usize;
            for chunk in output.chunks_mut(chunk_samples) {
                let frames = self.pop_chunk_into(chunk);
                consumed_frames = consumed_frames.saturating_add(frames);
                if frames == 0 && !self.eof.load(Ordering::Acquire) {
                    break;
                }
            }
            return consumed_frames;
        }
        self.pop_chunk_into(output)
    }

    fn output_pop_chunk_samples(&self) -> usize {
        let channels = self.mix_format.channels.max(1);
        ((self.output_ring_capacity / channels).max(1) * channels).max(1)
    }

    /// 尝试取得输出标记守卫；锁竞争或事件信箱被占用时返回 None（本次回调保持静音）。
    /// 必须在从主输出环消费样本之前调用，避免生产者新设置的标记把本次消费算进边界之前。
    fn try_lock_output_markers(&self) -> Option<OutputMarkerGuards<'_>> {
        let dsp_boundary = match self.dsp_graph_boundary.try_lock() {
            Ok(boundary) => boundary,
            Err(TryLockError::WouldBlock) => return None,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        let boundary = match self.gapless_boundary.try_lock() {
            Ok(boundary) => boundary,
            Err(TryLockError::WouldBlock) => return None,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        let gain_marker = match self.gain_marker.try_lock() {
            Ok(marker) => marker,
            Err(TryLockError::WouldBlock) => return None,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        // A gapless boundary carries heap-owned track metadata. Reserve its single pending
        // mailbox before consuming any boundary samples. If the signal thread is taking the
        // previous value, render silence and retry next callback without advancing the ring.
        let pending_track_switch = if boundary.is_some() {
            let pending = match self.pending_track_switch.try_lock() {
                Ok(pending) => pending,
                Err(TryLockError::WouldBlock) => return None,
                Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            };
            if pending.is_some() {
                return None;
            }
            Some(pending)
        } else {
            None
        };
        Some(OutputMarkerGuards {
            dsp_boundary,
            boundary,
            gain_marker,
            pending_track_switch,
        })
    }

    /// 在样本已从主输出环弹出后推进边界、增益与 DSP 标记，并应用淡变与响度归一化。
    /// 单路输出与三路 lanes 输出共用这套规则。
    fn finish_output_markers(
        &self,
        guards: OutputMarkerGuards<'_>,
        output: &mut [f32],
        consumed_samples: usize,
        consumed_source_frames: u64,
        advance_clock: bool,
        skipped_samples: usize,
    ) -> OutputMarkerOutcome {
        let OutputMarkerGuards {
            mut dsp_boundary,
            mut boundary,
            mut gain_marker,
            mut pending_track_switch,
        } = guards;
        if consumed_samples == 0 {
            return OutputMarkerOutcome::default();
        }
        // 欠载追赶丢弃的样本同样经过标记，但不需要临时 PCM 缓冲或实时分配。
        let audible_samples = consumed_samples.saturating_sub(skipped_samples);
        if let Some(active) = boundary.as_ref() {
            apply_track_boundary_fade(
                &mut output[..audible_samples],
                active.remaining_samples.saturating_sub(skipped_samples),
                active.fade_samples,
                self.mix_format.channels,
            );
        }
        if let Some(active) = dsp_boundary.as_ref() {
            let shifted = DspGraphBoundary {
                remaining_samples: active.remaining_samples.saturating_sub(skipped_samples),
                fade_samples: active.fade_samples,
                crossed: active.crossed || skipped_samples >= active.remaining_samples,
                post_samples: active.post_samples.saturating_add(if active.crossed {
                    skipped_samples
                } else {
                    skipped_samples.saturating_sub(active.remaining_samples)
                }),
            };
            apply_dsp_graph_boundary_fade(
                &mut output[..audible_samples],
                &shifted,
                self.mix_format.channels,
            );
        }
        self.wake_output_producer();
        let boundary_gain = boundary
            .as_ref()
            .and_then(|active| {
                active
                    .info
                    .normalization_gain_db
                    .map(|db| (active.remaining_samples, db))
            })
            .filter(|(offset, _)| *offset <= consumed_samples);
        let end_gain = gain_marker
            .as_ref()
            .map(|marker| (marker.remaining_samples, marker.gain_db))
            .filter(|(offset, _)| *offset <= consumed_samples);
        let audible_event = |event: Option<(usize, f32)>| {
            event.map(|(offset, db)| (offset.saturating_sub(skipped_samples), db))
        };
        self.normalize_output(
            &mut output[..audible_samples],
            audible_event(boundary_gain),
            audible_event(end_gain),
        );
        let mut boundary_signal = None;
        let post_boundary_samples = if let Some(active) = boundary.as_mut() {
            if consumed_samples >= active.remaining_samples {
                let post = consumed_samples - active.remaining_samples;
                boundary_signal = boundary.take().map(|boundary| boundary.info);
                post
            } else {
                active.remaining_samples -= consumed_samples;
                0
            }
        } else {
            consumed_samples
        };
        let boundary_sample_offset = boundary_signal
            .as_ref()
            .map(|_| consumed_samples - post_boundary_samples);
        drop(boundary);
        let mut end_telemetry = None;
        if let Some(marker) = gain_marker.as_mut() {
            if consumed_samples >= marker.remaining_samples {
                let gain_db = marker.gain_db;
                let offset = marker.remaining_samples;
                let (track_seq, output_position_secs) = if let Some(info) = boundary_signal.as_ref()
                {
                    let boundary_offset = consumed_samples - post_boundary_samples;
                    (
                        info.seq,
                        info.start_position_secs
                            + self.source_frames_for_output(offset.saturating_sub(boundary_offset))
                                as f64
                                / f64::from(self.mix_format.sample_rate.max(1)),
                    )
                } else {
                    (
                        self.current_track_seq(),
                        (self.played_sample_count() as f64
                            + consumed_source_frames as f64 * offset as f64
                                / consumed_samples as f64)
                            / f64::from(self.mix_format.sample_rate.max(1)),
                    )
                };
                *gain_marker = None;
                self.store_normalization_gain_db(gain_db);
                end_telemetry = Some(PlaybackSignal::NormalizationGainApplied {
                    track_seq,
                    gain_db,
                    stage: "overlap-end",
                    captured_at: std::time::Instant::now(),
                    generation: self.current_decode_generation(),
                    output_position_secs,
                });
            } else {
                marker.remaining_samples -= consumed_samples;
            }
        }
        drop(gain_marker);
        if let Some(active) = dsp_boundary.as_mut() {
            if active.crossed {
                active.post_samples = active.post_samples.saturating_add(consumed_samples);
            } else if consumed_samples >= active.remaining_samples {
                active.post_samples = consumed_samples.saturating_sub(active.remaining_samples);
                active.remaining_samples = 0;
                active.crossed = true;
            } else {
                active.remaining_samples -= consumed_samples;
            }
            if active.crossed && active.post_samples >= active.fade_samples {
                *dsp_boundary = None;
            }
        }
        drop(dsp_boundary);

        let mut track_switch_ready = false;
        if let Some(info) = boundary_signal {
            let post_boundary_frames = self.source_frames_for_output(post_boundary_samples);
            let start_offset_frames =
                if info.start_position_secs.is_finite() && info.start_position_secs > 0.0 {
                    (info.start_position_secs * f64::from(self.mix_format.sample_rate.max(1)))
                        .round() as u64
                } else {
                    0
                };
            self.played_samples.store(
                post_boundary_frames.saturating_add(start_offset_frames),
                Ordering::Release,
            );
            self.set_track_seq(info.seq);
            if self.lanes.get().is_some() {
                self.set_lane_duration(info.duration);
            }
            if let Some(gain_db) = info.normalization_gain_db {
                // Both markers may occur inside one callback. Keep chronological state.
                let final_gain = end_gain
                    .filter(|(offset, _)| boundary_gain.is_some_and(|(start, _)| *offset >= start))
                    .map_or(gain_db, |(_, db)| db);
                self.store_normalization_gain_db(final_gain);
            }
            if let Some(gain_db) = info.normalization_gain_db {
                self.notify_telemetry(PlaybackSignal::NormalizationGainApplied {
                    track_seq: info.seq,
                    gain_db,
                    stage: "track-boundary",
                    captured_at: std::time::Instant::now(),
                    generation: self.current_decode_generation(),
                    output_position_secs: info.start_position_secs,
                });
            }
            self.spectrum_ring.clear();
            self.reset_output_buffering_state();
            if let Some(pending) = pending_track_switch.as_mut() {
                **pending = Some(info);
                track_switch_ready = true;
            } else {
                debug_assert!(false, "crossed gapless boundary without a pending mailbox");
            }
        } else if advance_clock {
            self.played_samples
                .fetch_add(consumed_source_frames, Ordering::AcqRel);
        }
        drop(pending_track_switch);
        if let Some(signal) = end_telemetry {
            self.notify_telemetry(signal);
        }
        if track_switch_ready {
            self.wake_control_signal();
        }
        OutputMarkerOutcome {
            boundary_sample_offset: boundary_sample_offset
                .map(|offset| offset.saturating_sub(skipped_samples)),
            boundary_skipped_samples: boundary_sample_offset
                .map_or(0, |offset| skipped_samples.saturating_sub(offset)),
        }
    }

    fn pop_chunk_into(&self, output: &mut [f32]) -> usize {
        output.fill(0.0);
        let queued_samples = self.realtime_output.buffered_samples();
        if self.should_hold_for_buffering(queued_samples, output.len()) {
            return 0;
        }
        // Never wait in the audio callback for boundary updates. Keep both the output ring and
        // playback clock untouched and render one silent callback instead.
        let Some(guards) = self.try_lock_output_markers() else {
            return 0;
        };
        let (consumed_samples, consumed_source_frames) = self.realtime_output.pop_into(output);
        if consumed_samples > 0 {
            let underrun = consumed_samples < output.len()
                && !self.decoded_eof.load(Ordering::Acquire)
                && !self.eof.load(Ordering::Acquire);
            let consumed_frames = consumed_samples / self.mix_format.channels.max(1);
            self.finish_output_markers(
                guards,
                output,
                consumed_samples,
                consumed_source_frames,
                true,
                0,
            );
            // Handle a short read after a possible gapless-boundary reset so the
            // new track keeps its underrun hold instead of immediately clearing it.
            if underrun {
                self.enter_output_underrun(self.realtime_output.buffered_samples(), output.len());
            }
            consumed_frames
        } else {
            drop(guards);
            if !self.decoded_eof.load(Ordering::Acquire) && !self.eof.load(Ordering::Acquire) {
                self.enter_output_underrun(0, output.len());
            }
            0
        }
    }

    fn should_hold_for_buffering(&self, queued_samples: usize, requested_samples: usize) -> bool {
        if requested_samples == 0
            || self.decoded_eof.load(Ordering::Acquire)
            || self.eof.load(Ordering::Acquire)
        {
            self.ao_state.reset();
            return false;
        }

        let decision = self.ao_state.should_hold_for_buffering(
            self.ao_buffering_metrics(queued_samples, requested_samples),
        );
        self.emit_ao_state(decision.state);
        decision.hold
    }

    fn enter_output_underrun(&self, buffered_samples: usize, requested_samples: usize) {
        let observed_burst = self
            .output_demand_since_producer_progress
            .load(Ordering::Acquire);
        let observed_demand = observed_burst.saturating_add(requested_samples);
        self.raise_output_buffer_target(observed_demand);
        let metrics = self.ao_buffering_metrics(buffered_samples, requested_samples);
        let state = self
            .ao_state
            .enter_output_underrun(buffered_samples, &metrics);
        self.emit_ao_state(state);
        self.record_output_underrun();
    }

    fn emit_ao_state(&self, state: Option<AoBufferState>) {
        let Some(state) = state else {
            return;
        };
        self.notify_ao_state(
            state.paused,
            state.reason.as_str(),
            state.buffering_state,
            state.buffered_secs,
            state.target_secs,
        );
    }

    fn observe_output_request(&self, requested_samples: usize) {
        if requested_samples == 0 {
            return;
        }
        self.max_output_request_samples
            .fetch_max(requested_samples, Ordering::AcqRel);
        self.raise_output_buffer_target(requested_samples);
    }

    pub fn register_output_device_buffer(&self, device_frames: u32, device_sample_rate: u32) {
        if device_frames == 0 {
            return;
        }
        let engine_frames = ((u64::from(device_frames)
            * u64::from(self.mix_format.sample_rate.max(1)))
        .div_ceil(u64::from(device_sample_rate.max(1)))) as usize;
        let device_samples = engine_frames
            .saturating_mul(self.mix_format.channels.max(1))
            .min(self.output_ring_capacity);
        self.output_device_buffer_samples
            .store(device_samples, Ordering::Release);
        self.raise_output_buffer_target(device_samples);
        for group in self.all_lane_auxiliaries() {
            for lane in group.iter() {
                lane.shared
                    .register_output_device_buffer(device_frames, device_sample_rate);
            }
        }
    }

    pub(super) fn reset_adaptive_output_buffer_target(&self) {
        let device_samples = self.output_device_buffer_samples.load(Ordering::Acquire);
        let target = self
            .configured_output_buffer_samples
            .max(device_samples)
            .min(self.output_ring_capacity)
            .max(1);
        let current = self.output_buffer_target_samples.load(Ordering::Acquire);
        if current < target {
            self.output_buffer_target_samples
                .fetch_max(target, Ordering::AcqRel);
        } else if current > target {
            // Lower only the value this reset observed. If a realtime callback
            // concurrently raises the target, preserve that newer requirement.
            let _ = self.output_buffer_target_samples.compare_exchange(
                current,
                target,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
        }
        // The device may have registered a new floor after `target` was
        // calculated but before the CAS above. Re-read it and restore the floor
        // with a monotonic update so reset can never leave the target below the
        // latest device requirement.
        let latest_device_samples = self.output_device_buffer_samples.load(Ordering::Acquire);
        let latest_floor = self
            .configured_output_buffer_samples
            .max(latest_device_samples)
            .min(self.output_ring_capacity)
            .max(1);
        self.output_buffer_target_samples
            .fetch_max(latest_floor, Ordering::AcqRel);
        self.max_output_request_samples.store(0, Ordering::Release);
        self.output_demand_since_producer_progress
            .store(0, Ordering::Release);
        self.wake_output_producer();
    }

    fn raise_output_buffer_target(&self, required_samples: usize) {
        let target = self
            .configured_output_buffer_samples
            .max(required_samples.min(self.output_ring_capacity));
        let previous = self
            .output_buffer_target_samples
            .fetch_max(target, Ordering::AcqRel);
        if target > previous {
            self.wake_output_producer();
        }
    }

    fn output_buffer_target_samples(&self) -> usize {
        self.output_buffer_target_samples
            .load(Ordering::Acquire)
            .min(self.output_ring_capacity)
            .max(1)
    }

    pub(super) fn output_buffer_target_secs(&self) -> f64 {
        self.output_buffer_target_samples() as f64
            / self.mix_format.channels.max(1) as f64
            / self.mix_format.sample_rate.max(1) as f64
    }

    pub(super) fn output_ring_capacity_secs(&self) -> f64 {
        self.output_ring_capacity as f64
            / self.mix_format.channels.max(1) as f64
            / self.mix_format.sample_rate.max(1) as f64
    }

    pub(super) fn max_output_request_frames(&self) -> usize {
        self.max_output_request_samples.load(Ordering::Acquire) / self.mix_format.channels.max(1)
    }

    fn ao_buffering_metrics(
        &self,
        queued_samples: usize,
        requested_samples: usize,
    ) -> AoBufferingMetrics {
        let channels = self.mix_format.channels.max(1);
        AoBufferingMetrics {
            queued_samples,
            requested_samples,
            target_samples: self.output_buffer_target_samples(),
            channels,
            sample_rate: self.mix_format.sample_rate,
        }
    }

    pub fn mark_eof(&self) {
        self.eof.store(true, Ordering::Release);
        self.ao_state.reset();
        self.wake_output_producer();
    }

    pub fn mark_decoded_eof(&self) {
        self.decoded_eof.store(true, Ordering::Release);
        self.decoded_queue_changed.notify_all();
    }

    pub fn has_decoded_eof(&self) -> bool {
        self.decoded_eof.load(Ordering::Acquire) && !self.decode_failed.load(Ordering::Acquire)
    }

    pub fn mark_decode_failed(&self) {
        self.decode_failed.store(true, Ordering::Release);
    }

    #[cfg(test)]
    fn is_drained(&self) -> bool {
        if !self.eof.load(Ordering::Acquire) {
            return false;
        }
        self.realtime_output.is_empty()
    }

    pub fn is_drained_for_output(&self) -> bool {
        if !self.eof.load(Ordering::Acquire) {
            return false;
        }
        self.realtime_output.is_empty()
    }

    pub fn mark_end_reported(&self) -> bool {
        self.end_reported
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    pub fn reset_for_decode_resume(&self, position_secs: f64, dsp_settings: &DspSettings) -> u64 {
        self.reset_decode_pipeline(position_secs, dsp_settings)
    }

    fn reset_decode_pipeline(&self, position_secs: f64, dsp_settings: &DspSettings) -> u64 {
        if let Some(bus) = self.lanes.get() {
            bus.wait_for_callback();
        }
        // seek 必须跟随主解码目标：重采样可能已预读到 B、但设备尚未跨界，
        // 此时 current_track_seq 已是 B，不能只按设备包络 engaged 丢掉 B 分轨。
        // 调用方已暂停输出；分轨交换及旧线程的 join 始终在非实时线程执行。
        if self.lane_transition_engaged() || self.lane_transition_targets_current_track() {
            crate::shared::lanes::promote_lane_transition(self);
        } else {
            crate::shared::lanes::clear_lane_transition(self);
        }
        self.reset_lane_clock(position_secs);
        let _queue = self.output_queue_wait.lock();
        self.realtime_output.clear();
        if let Ok(mut queue) = self.decoded_queue.lock() {
            queue.clear();
        }
        let generation = self.decode_generation.fetch_add(1, Ordering::AcqRel) + 1;
        self.filter_generation.fetch_add(1, Ordering::AcqRel);
        self.decode_stop.store(false, Ordering::Release);
        self.decoded_eof.store(false, Ordering::Release);
        self.eof.store(false, Ordering::Release);
        self.decode_failed.store(false, Ordering::Release);
        self.end_reported.store(false, Ordering::Release);
        self.reset_output_buffering_state();
        self.ao_state.begin_preroll();
        // A decoder generation is a discontinuity (seek, loop or replacement source). Start the
        // next audible callback at zero instead of reusing the preceding generation's gain.
        self.store_applied_output_gain(0.0);
        if let Ok(mut boundary) = self.gapless_boundary.lock() {
            *boundary = None;
        }
        if let Ok(mut pending) = self.pending_track_switch.lock() {
            *pending = None;
        }
        if let Ok(mut boundary) = self.dsp_graph_boundary.lock() {
            *boundary = None;
        }
        if let Ok(mut marker) = self.gain_marker.lock() {
            *marker = None;
        }
        self.set_position_secs(position_secs);
        self.set_speed(dsp_settings.speed);
        self.spectrum_ring.clear();
        self.update_dsp_settings_preserving_normalization(dsp_settings);
        self.wake_output_producer();
        self.decoded_queue_changed.notify_all();
        self.gapless_prepare_changed.notify_all();
        generation
    }

    pub fn reset_filter_for_dsp_change(&self, dsp_settings: &DspSettings) {
        for group in self.all_lane_auxiliaries() {
            for lane in group.iter() {
                lane.shared.reset_filter_for_dsp_change(dsp_settings);
            }
        }
        let _queue = self.output_queue_wait.lock();
        // Keep both ready output and the chunk currently being published. They form a
        // lossless hand-off tail while the filter worker adopts the new speed/tempo graph.
        // If playback is paused with a full output ring, graph adoption intentionally waits
        // until playback resumes and makes room rather than dropping audio. Decode resets
        // (seek/source changes) still clear both queues separately.
        self.filter_generation.fetch_add(1, Ordering::AcqRel);
        self.eof.store(false, Ordering::Release);
        self.end_reported.store(false, Ordering::Release);
        self.set_speed(dsp_settings.speed);
        self.update_dsp_settings_preserving_normalization(dsp_settings);
        self.wake_output_producer();
        self.decoded_queue_changed.notify_all();
    }

    pub fn stage_audio_effect_graph(
        &self,
        dsp_settings: &DspSettings,
        graph: AudioFilterGraph,
        prefer_in_place_update: bool,
    ) {
        let _queue = self.output_queue_wait.lock();
        let generation = self
            .filter_generation
            .load(Ordering::Acquire)
            .wrapping_add(1);
        if let Ok(mut staged) = self.staged_filter_graph.lock() {
            *staged = Some((generation, graph, prefer_in_place_update));
        }
        // Keep already processed audio in the output ring. It forms a natural
        // hand-off tail while the filter thread adopts the prepared graph.
        self.filter_generation.store(generation, Ordering::Release);
        self.eof.store(false, Ordering::Release);
        self.end_reported.store(false, Ordering::Release);
        self.set_speed(dsp_settings.speed);
        self.update_dsp_settings_preserving_normalization(dsp_settings);
        self.wake_output_producer();
        self.decoded_queue_changed.notify_all();
    }

    pub fn take_staged_filter_graph(&self, generation: u64) -> Option<(AudioFilterGraph, bool)> {
        let mut staged = self.staged_filter_graph.lock().ok()?;
        if staged
            .as_ref()
            // A later non-structural update (for example playback speed) may advance the filter
            // generation before the worker consumes this graph. The validated candidate remains
            // applicable and will be refreshed with the snapshot's latest settings before use.
            .is_some_and(|(value, _, _)| *value <= generation)
        {
            return staged
                .take()
                .map(|(_, graph, prefer_in_place)| (graph, prefer_in_place));
        }
        None
    }

    /// 当前主轨尚未被输出回调消费的样本数（输出环 + 滤镜队列估算）。
    /// 边界、增益与过渡包络标记都用同一口径计算距离输出当前消费点的位置。
    pub(crate) fn output_backlog_samples(&self) -> usize {
        let output_samples = self.realtime_output.buffered_samples();
        let decoded_samples = self
            .decoded_queue
            .lock()
            .map(|queue| {
                (((queue.estimated_mix_frames * self.mix_format.channels.max(1)) as f64)
                    / self.speed().max(0.001) as f64)
                    .round() as usize
            })
            .unwrap_or_default();
        output_samples.saturating_add(decoded_samples)
    }

    /// Schedule a normalisation-gain change for the point in the stream that the producer is
    /// at right now (everything queued so far keeps the current gain).
    pub fn mark_gain_marker(&self, gain_db: f32) {
        let Ok(mut marker) = self.gain_marker.lock() else {
            return;
        };
        *marker = Some(GainMarker {
            remaining_samples: self.output_backlog_samples(),
            gain_db,
        });
    }

    /// Mark the exact producer boundary between the old graph tail and the first samples from a
    /// newly prepared graph. The callback applies a short zero-point envelope across that marker,
    /// avoiding a discontinuity without clearing ready audio or restarting the output device.
    pub fn mark_dsp_graph_boundary(&self) {
        let mut boundary = match self.dsp_graph_boundary.lock() {
            Ok(boundary) => boundary,
            Err(poisoned) => poisoned.into_inner(),
        };
        let remaining_samples = self.realtime_output.buffered_samples();
        let channels = self.mix_format.channels.max(1);
        let fade_frames =
            (self.mix_format.sample_rate as usize * DSP_GRAPH_TRANSITION_MS / 1_000).max(1);
        *boundary = Some(DspGraphBoundary {
            remaining_samples,
            fade_samples: fade_frames.saturating_mul(channels),
            post_samples: 0,
            crossed: remaining_samples == 0,
        });
    }
}

fn apply_track_boundary_fade(
    output: &mut [f32],
    remaining_samples: usize,
    fade_samples: usize,
    channels: usize,
) {
    let channels = channels.max(1);
    let fade_frames = fade_samples / channels;
    if fade_frames == 0 {
        return;
    }
    for (frame_index, frame) in output.chunks_exact_mut(channels).enumerate() {
        let sample_offset = frame_index.saturating_mul(channels);
        let gain = if sample_offset < remaining_samples {
            let distance_frames = remaining_samples
                .saturating_sub(sample_offset)
                .div_ceil(channels);
            if distance_frames > fade_frames {
                1.0
            } else {
                distance_frames as f32 / fade_frames as f32
            }
        } else {
            let post_frames = sample_offset
                .saturating_sub(remaining_samples)
                .div_ceil(channels);
            ((post_frames + 1) as f32 / fade_frames as f32).min(1.0)
        };
        for sample in frame {
            *sample *= gain;
        }
    }
}

fn apply_dsp_graph_boundary_fade(output: &mut [f32], boundary: &DspGraphBoundary, channels: usize) {
    let channels = channels.max(1);
    let fade_frames = (boundary.fade_samples / channels).max(1);
    let fade_span = fade_frames.saturating_sub(1).max(1);
    for (frame_index, frame) in output.chunks_exact_mut(channels).enumerate() {
        let sample_offset = frame_index.saturating_mul(channels);
        let gain = if !boundary.crossed && sample_offset < boundary.remaining_samples {
            let distance_frames = boundary
                .remaining_samples
                .saturating_sub(sample_offset)
                .div_ceil(channels);
            if distance_frames > fade_frames {
                1.0
            } else {
                distance_frames.saturating_sub(1) as f32 / fade_span as f32
            }
        } else {
            let local_post_samples = if boundary.crossed {
                sample_offset
            } else {
                sample_offset.saturating_sub(boundary.remaining_samples)
            };
            let post_frames = boundary.post_samples.saturating_add(local_post_samples) / channels;
            (post_frames as f32 / fade_span as f32).min(1.0)
        };
        for sample in frame {
            *sample *= gain;
        }
    }
}

#[cfg(test)]
mod tests;
