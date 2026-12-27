mod audio_graph;
mod config;
mod control;
mod decoder;
mod device;
mod dispatcher;
mod dsp;
mod embedded_metadata;
mod events;
mod exclusive;
mod filter;
mod input_timing;
mod multitrack;
pub use multitrack::{
    attach_lanes, cancel_lane_attachment, get_lane_state, lane_volume, load_lanes, replace_lane,
    set_lane_volume, set_stem_balance, AttachLanesTask, ReplaceLaneTask,
};

#[cfg(test)]
mod hls_tests;
mod output;
mod platform_qos;
mod shared;
#[cfg(test)]
mod source_change_tests;
mod spectrum;
#[cfg(test)]
mod startup_input_tests;
mod stream;
mod tempo;
mod transition;
mod transition_filter;
mod transition_runner;
#[cfg(test)]
mod transition_tests;

use control::{
    armed_transition_from_prepared, attach_restarted_decoder, handle_output_device_list_change,
    handle_playback_output_device_event, mark_seek_plan_failed, open_decoder_at_position,
    output_needs_restart, prepare_dsp_settings_for_mix_rate, prepare_transition_audio,
    request_output_recovery, restart_output_for_runtime,
    restart_output_for_runtime_with_release_wait, schedule_idle_output_release_for_runtime,
    PreparationCancellation, PreparedTransitionInputs, SeekPlan,
};
pub use control::{
    cancel_fade, clear_doh_cache, configure_spectrum, fade, get_audio_devices, get_audio_graph,
    get_spectrum_snapshot, get_spectrum_status, get_transition_diagnostics,
    get_transition_settings, inspect_dsp_provider, pause_with_fade, play_with_fade,
    set_audio_effect, set_audio_graph_parameter, set_audio_graph_plan, set_audio_output,
    set_doh_url, set_doh_urls, set_equalizer, set_http_proxies, set_http_proxy,
    set_network_timeout, set_normalization_gain, set_pause_on_device_disconnect, set_speed,
    set_stall_timeout, set_transition_settings, set_user_agent, GetAudioDevicesTask,
    GetSpectrumSnapshotTask, SetAudioEffectTask, SetAudioGraphParameterTask, SetAudioGraphPlanTask,
    SetAudioOutputTask, SetEqualizerTask, SetNormalizationGainTask, SetSpeedTask,
    TransitionSettingsOptions, TransitionSettingsSnapshot,
};
pub use control::{seek, SeekTask};

use crate::config::{GaplessAudioPolicy, PlayerConfig, PlayerConfigOptions, SpectrumConfig};
use crate::decoder::{
    audio_stream_ordinal_from_track_id, list_tracks_for_url, open_decoder,
    open_decoder_for_preparation, open_decoder_with_interrupt,
};
use crate::dispatcher::{
    call_core_command, call_core_command_blocking, clear_event_callback, dispatch_core_command,
    reset_event_ids, send_event, send_events, set_event_callback, start_core_dispatcher,
    start_event_dispatcher, stop_core_dispatcher, stop_event_dispatcher, EventCallback,
};
use crate::dsp::{prepare_spatial_effect, DspSettings, EQ_BAND_COUNT};
use crate::events::{
    AudioDevice, PlayerEvent, PlayerState, SpectrumFrame, SpectrumOptions, SpectrumStatus,
    TrackInfo,
};
use crate::shared::{MixFormat, PlaybackSession, PlaybackSignal, SharedAudio, TrackSwitchInfo};
use audio_graph::AudioGraphSnapshot;
use napi::bindgen_prelude::AsyncTask;
use napi::threadsafe_function::ThreadsafeFunction;
use napi::{Env, Task};
use napi_derive::napi;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender, TryRecvError, TrySendError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

const GAPLESS_PREDECODE_SECS: f64 = 0.5;
const TRANSPORT_FADE_OUT_MS: u64 = 24;
const CONTROL_SIGNAL_WAKE_CAPACITY: usize = 1;
/// 加载被新的 source 请求取代时的统一取消文案。
const SOURCE_OPEN_CANCELLED: &str = "source open cancelled";

static RUNTIME: Mutex<Option<PlayerRuntime>> = Mutex::new(None);
/// 串行化会真实 initialize/destroy 全局 runtime 的测试：并行执行时它们会互相
/// 拆台（一个测试 destroy 掉另一个刚 initialize 的 runtime），表现为随机失败。
#[cfg(test)]
pub(crate) static TEST_RUNTIME_LOCK: Mutex<()> = Mutex::new(());
/// Mirrors `RUNTIME.is_some()` for lock-free readiness checks on hot control
/// paths. All authoritative writes happen while holding the RUNTIME guard
/// (initialize sets true, shutdown sets false before take()), so ready==true
/// always implies RUNTIME is populated. Shutdown additionally flips it false
/// before acquiring the lock so in-flight fades fail fast.
static RUNTIME_READY: AtomicBool = AtomicBool::new(false);
/// Cache of the active session's SharedAudio for hot control paths (volume/fades).
/// Guarded by its own tiny mutex so a 16 ms fade tick never contends with load/seek
/// work that can hold RUNTIME for long stretches. Updated wherever runtime.session
/// changes: apply_prepared_source, stop_session, and the load-failure teardown.
static CURRENT_SHARED: Mutex<Option<Arc<SharedAudio>>> = Mutex::new(None);
/// User volume survives audio-session replacement. New sessions must not
/// fall back to SharedAudio's default volume while a track is being replaced.
static USER_VOLUME_BITS: AtomicU32 = AtomicU32::new(1.0f32.to_bits());
/// 全局唯一本机输出的补偿增益，独立于歌曲、双轨 deck 与音量淡入淡出。
/// 在控制线程把 dB 换算为线性增益，渲染端每块只需一次原子读取。
struct OutputGain(AtomicU32);

impl OutputGain {
    const fn unity() -> Self {
        Self(AtomicU32::new(1.0f32.to_bits()))
    }

    fn set_db(&self, db: f64) -> bool {
        if !(0.0..=6.0).contains(&db) {
            return false;
        }
        let gain = 10.0f32.powf(db as f32 / 20.0);
        self.0.store(gain.to_bits(), Ordering::Release);
        true
    }

    fn apply(&self, volume: f32) -> f32 {
        volume * f32::from_bits(self.0.load(Ordering::Acquire))
    }
}

static OUTPUT_GAIN: OutputGain = OutputGain::unity();
static NEXT_SEEK_REQUEST_SEQ: AtomicU64 = AtomicU64::new(0);
static LATEST_SEEK_REQUEST_SEQ: AtomicU64 = AtomicU64::new(0);
static NEXT_SOURCE_OPEN_REQUEST_SEQ: AtomicU64 = AtomicU64::new(0);
static LATEST_SOURCE_OPEN_REQUEST_SEQ: AtomicU64 = AtomicU64::new(0);
static FADE_GENERATION: AtomicU64 = AtomicU64::new(0);
type RuntimeCommand = Box<dyn FnOnce(&mut PlayerRuntime) + Send + 'static>;

pub(crate) fn runtime_guard() -> MutexGuard<'static, Option<PlayerRuntime>> {
    RUNTIME
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_current_shared(shared: Option<Arc<SharedAudio>>) {
    if let Ok(mut guard) = CURRENT_SHARED.lock() {
        *guard = shared;
    }
}

pub(crate) fn current_shared() -> Option<Arc<SharedAudio>> {
    CURRENT_SHARED.lock().ok().and_then(|guard| guard.clone())
}

pub(crate) fn user_volume() -> f32 {
    f32::from_bits(USER_VOLUME_BITS.load(Ordering::Acquire)).clamp(0.0, 1.5)
}

pub(crate) fn set_session_volume(volume: f64) -> napi::Result<()> {
    if !RUNTIME_READY.load(Ordering::Acquire) {
        return Err(napi::Error::from_reason(
            "player addon not initialized".to_string(),
        ));
    }
    if !volume.is_finite() {
        return Err(napi::Error::from_reason(
            "volume must be finite".to_string(),
        ));
    }
    let normalized = (volume / 100.0).clamp(0.0, 1.5) as f32;
    if let Some(shared) = current_shared() {
        shared.set_volume(normalized);
    }
    Ok(())
}

fn cancel_runtime_fade() {
    FADE_GENERATION.fetch_add(1, Ordering::AcqRel);
}

struct PlayerRuntime {
    config: PlayerConfig,
    session: Option<PlaybackSession>,
    state: PlayerState,
    core_state: PlaybackCoreState,
    current_url: Option<String>,
    current_audio_stream_ordinal: Option<usize>,
    current_seq: u64,
    embedded_metadata: Option<Arc<embedded_metadata::EmbeddedMetadata>>,
    latest_load_seq: u64,
    dsp_settings: DspSettings,
    spectrum_config: SpectrumConfig,
    spectrum_analyzer: spectrum::SpectrumAnalyzer,
    device_watcher: Option<device::DeviceWatcher>,
    loop_file: bool,
    audio_graph: AudioGraphSnapshot,
    audio_graph_revision: u64,
    spectrum_signal_logged: bool,
    spatial_request_seq: u64,
    idle_output_release_seq: u64,
    spatial_file_path: Option<String>,
    prepared_next: Option<PreparedNextSource>,
    /// Prepare request whose source is armed inside the decode worker as a transition.
    armed_transition_request: Option<u64>,
    gapless_prepare_interrupt: Option<(u64, Arc<PreparationCancellation>)>,
    source_open_interrupt: Option<(u64, Arc<AtomicBool>)>,
    lane_open_interrupts: Vec<Arc<AtomicBool>>,
    /// 同曲附加独立于 source 请求；持有不可复活的 token 与网络 I/O 中断。
    lane_attachment: Option<Arc<multitrack::LaneAttachmentRequest>>,
    seek_restart_interrupt: Option<Arc<AtomicBool>>,
    seek_request_seq: u64,
    seek_restore_paused: Option<bool>,
    pause_on_device_disconnect: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PlaybackCoreState {
    Idle,
    Loading,
    Buffering,
    Playing,
    Paused,
    Seeking,
    Draining,
    Error,
    DeviceLost,
    OutputReconfig,
}

impl PlaybackCoreState {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Loading => "loading",
            Self::Buffering => "buffering",
            Self::Playing => "playing",
            Self::Paused => "paused",
            Self::Seeking => "seeking",
            Self::Draining => "draining",
            Self::Error => "error",
            Self::DeviceLost => "device-lost",
            Self::OutputReconfig => "output-reconfig",
        }
    }

    const fn allows_idle_output_release(self) -> bool {
        matches!(self, Self::Paused | Self::Draining | Self::Error)
    }
}

struct PreparedSource {
    session: PlaybackSession,
    embedded_metadata: Arc<embedded_metadata::EmbeddedMetadata>,
    url: String,
    audio_stream_ordinal: Option<usize>,
    seq: u64,
    duration: f64,
    start_position: f64,
    capabilities: crate::events::MediaCapabilities,
}

struct PreparedNextSource {
    decoder: decoder::DecoderData,
    predecoded: Vec<shared::DecodedAudioChunk>,
    url: String,
    audio_stream_ordinal: Option<usize>,
    seq: u64,
    duration: f64,
    preferred_output_sample_format: shared::AudioSampleFormat,
    normalization_gain_db: f32,
    /// Transition decided at prepare time (None = plain gapless hand-off at EOF).
    transition: Option<transition::decide::TransitionPlan>,
    /// Loudness gain of the track that was playing when the plan was made.
    current_normalization_gain_db: f32,
    request_id: u64,
    /// 三路混音会话下过渡期间下一首的人声/伴奏分轨通道（已按下一首入点与响度准备）。
    lane_aux: Option<Vec<shared::lanes::Auxiliary>>,
}

fn retire_prepared_next_background(prepared: Option<PreparedNextSource>, reason: &'static str) {
    retire_value_background(prepared, format!("player-prepared-next-reaper-{reason}"));
}

fn retire_value_background<T: Send + 'static>(value: Option<T>, name: String) {
    let Some(value) = value else {
        return;
    };
    let pending = Arc::new(Mutex::new(Some(value)));
    let worker_pending = pending.clone();
    let spawned = thread::Builder::new().name(name).spawn(move || {
        let value = worker_pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        drop(value);
    });
    if spawned.is_err() {
        let value = pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        drop(value);
    }
}

pub(crate) enum GaplessDecodeResult {
    NotPrepared,
    Activated(Option<GaplessDecoderActivation>),
}

pub(crate) struct GaplessDecoderActivation {
    decoder: decoder::DecoderData,
    decoded_position_secs: f64,
    produced_frames: u64,
}

struct ContinuousLoadPlan {
    shared: Arc<SharedAudio>,
    request_seq: u64,
    was_playing: bool,
    config: PlayerConfig,
    dsp_settings: DspSettings,
    spatial_file_path: Option<String>,
}

enum LoadPlan {
    Initial {
        config: PlayerConfig,
        dsp_settings: DspSettings,
        spatial_file_path: Option<String>,
        pause_on_device_disconnect: bool,
    },
    Continuous(ContinuousLoadPlan),
}

impl PlayerRuntime {
    fn new(config: PlayerConfig) -> Self {
        let spectrum_config = SpectrumConfig::default();
        Self {
            config,
            session: None,
            state: PlayerState {
                playing: false,
                paused: true,
                duration: 0.0,
                time_pos: 0.0,
            },
            core_state: PlaybackCoreState::Idle,
            current_url: None,
            current_audio_stream_ordinal: None,
            current_seq: 0,
            embedded_metadata: None,
            latest_load_seq: 0,
            dsp_settings: DspSettings::default(),
            spectrum_analyzer: spectrum::SpectrumAnalyzer::new(spectrum_config.clone()),
            spectrum_config,
            device_watcher: None,
            loop_file: false,
            audio_graph: AudioGraphSnapshot::default(),
            audio_graph_revision: 0,
            spectrum_signal_logged: false,
            spatial_request_seq: 0,
            idle_output_release_seq: 0,
            spatial_file_path: None,
            prepared_next: None,
            armed_transition_request: None,
            gapless_prepare_interrupt: None,
            source_open_interrupt: None,
            lane_open_interrupts: Vec::new(),
            lane_attachment: None,
            seek_restart_interrupt: None,
            seek_request_seq: 0,
            seek_restore_paused: None,
            pause_on_device_disconnect: false,
        }
    }

    fn cancel_idle_output_release(&mut self) {
        self.idle_output_release_seq = self.idle_output_release_seq.wrapping_add(1);
    }

    fn next_idle_output_release_seq(&mut self) -> u64 {
        self.cancel_idle_output_release();
        self.idle_output_release_seq
    }

    fn stop_session(&mut self) {
        self.embedded_metadata = None;
        self.cancel_idle_output_release();
        self.cancel_pending_seek_restart();
        self.cancel_pending_gapless_prepare();
        self.cancel_pending_source_open();
        self.seek_restore_paused = None;
        retire_prepared_next_background(self.prepared_next.take(), "stop-session");
        self.armed_transition_request = None;
        if let Some(session) = self.session.take() {
            set_current_shared(None);
            session.stop_background();
        }
        self.state.playing = false;
        self.state.paused = true;
    }

    fn cancel_pending_seek_restart(&mut self) {
        if let Some(interrupt) = self.seek_restart_interrupt.take() {
            interrupt.store(true, Ordering::Release);
        }
    }

    fn cancel_pending_gapless_prepare(&mut self) {
        if let Some((_, interrupt)) = self.gapless_prepare_interrupt.take() {
            interrupt.cancel();
        }
        if let Some(session) = self.session.as_ref() {
            session.shared.clear_gapless_prepares();
        }
    }

    fn begin_source_open(&mut self, request_seq: u64, interrupt: Arc<AtomicBool>) {
        self.cancel_pending_source_open();
        self.source_open_interrupt = Some((request_seq, interrupt));
    }

    fn cancel_pending_lane_attachment(&mut self) {
        if let Some(request) = self.lane_attachment.take() {
            request.cancel();
        }
    }

    fn cancel_pending_source_open(&mut self) {
        self.cancel_pending_lane_attachment();
        for interrupt in self.lane_open_interrupts.drain(..) {
            interrupt.store(true, Ordering::Release);
        }
        if let Some((_, interrupt)) = self.source_open_interrupt.take() {
            interrupt.store(true, Ordering::Release);
        }
    }

    fn source_open_is_current(&self, request_seq: u64, interrupt: &Arc<AtomicBool>) -> bool {
        is_latest_source_open_request_seq(request_seq)
            && self.source_open_interrupt.as_ref().is_some_and(
                |(current_seq, current_interrupt)| {
                    *current_seq == request_seq && Arc::ptr_eq(current_interrupt, interrupt)
                },
            )
    }

    fn clear_source_open_if_current(
        &mut self,
        request_seq: u64,
        interrupt: &Arc<AtomicBool>,
    ) -> bool {
        if !self.source_open_is_current(request_seq, interrupt) {
            return false;
        }
        self.source_open_interrupt = None;
        self.lane_open_interrupts.clear();
        true
    }

    fn clear_pending_seek_restart(&mut self, interrupt: Option<&Arc<AtomicBool>>) {
        let Some(interrupt) = interrupt else {
            return;
        };
        if self
            .seek_restart_interrupt
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, interrupt))
        {
            self.seek_restart_interrupt = None;
        }
    }

    fn accept_seek_request_seq(&mut self, request_seq: u64) -> bool {
        if !is_latest_seek_request_seq(request_seq) {
            return false;
        }
        self.seek_request_seq = request_seq;
        true
    }

    fn is_seek_request_current(&self, request_seq: u64) -> bool {
        request_seq == 0 || self.seek_request_seq == request_seq
    }

    fn begin_seek_restore_paused(&mut self) -> bool {
        let was_paused = self.seek_restore_paused.unwrap_or(self.state.paused);
        self.seek_restore_paused = Some(was_paused);
        was_paused
    }

    fn update_seek_restore_paused(&mut self, paused: bool) {
        if self.seek_restore_paused.is_some() {
            self.seek_restore_paused = Some(paused);
        }
    }

    fn take_seek_restore_paused(&mut self, request_seq: u64, fallback: bool) -> bool {
        if self.is_seek_request_current(request_seq) {
            self.seek_restore_paused.take().unwrap_or(fallback)
        } else {
            fallback
        }
    }

    fn clear_seek_restore_paused_if_current(&mut self, request_seq: u64) {
        if self.is_seek_request_current(request_seq) {
            self.seek_restore_paused = None;
        }
    }
}

fn next_seek_request_seq() -> u64 {
    let seq = NEXT_SEEK_REQUEST_SEQ
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1)
        .max(1);
    LATEST_SEEK_REQUEST_SEQ.store(seq, Ordering::Release);
    seq
}

fn next_source_open_request_seq() -> u64 {
    let seq = NEXT_SOURCE_OPEN_REQUEST_SEQ
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1)
        .max(1);
    LATEST_SOURCE_OPEN_REQUEST_SEQ.store(seq, Ordering::Release);
    seq
}

fn invalidate_source_open_requests() {
    let _ = next_source_open_request_seq();
}

fn cancel_lane_attachment_for_transport() {
    if let Some(runtime) = runtime_guard().as_mut() {
        runtime.cancel_pending_lane_attachment();
    }
}

fn is_latest_source_open_request_seq(seq: u64) -> bool {
    LATEST_SOURCE_OPEN_REQUEST_SEQ.load(Ordering::Acquire) == seq
}

/// 请求序号是不可恢复的取消凭据，不能只依赖会被读者 seek 重置的 I/O 中断标记。
fn source_open_cancelled(request_seq: u64, interrupt: &AtomicBool) -> bool {
    !is_latest_source_open_request_seq(request_seq) || interrupt.load(Ordering::Acquire)
}

fn seek_source_open(
    decoder: &mut decoder::DecoderData,
    position: f64,
    request_seq: u64,
    interrupt: &AtomicBool,
) -> Result<(), String> {
    let cancelled = || source_open_cancelled(request_seq, interrupt);
    if cancelled() {
        return Err(SOURCE_OPEN_CANCELLED.to_string());
    }
    decoder
        .prepare_cancellable_seek(position, cancelled)
        .map_err(|error| {
            if cancelled() {
                SOURCE_OPEN_CANCELLED.to_string()
            } else {
                error
            }
        })?;
    // 与原加载定位一致，在实际 PCM 到达后确认播放位置。
    decoder.confirm_playback_restart_when_audio_ready(position);
    Ok(())
}

fn invalidate_seek_requests() {
    let _ = next_seek_request_seq();
}

fn is_latest_seek_request_seq(seq: u64) -> bool {
    seq == 0 || LATEST_SEEK_REQUEST_SEQ.load(Ordering::Acquire) == seq
}

#[cfg(test)]
pub(crate) fn load_file_task_for_test(url: String, seq: u64) -> LoadFileTask {
    invalidate_seek_requests();
    LoadFileTask {
        auxiliaries: Vec::new(),
        url,
        seq,
        start_position: 0.0,
        audio_stream_ordinal: None,
        open_request_seq: next_source_open_request_seq(),
        interrupt: Arc::new(AtomicBool::new(false)),
    }
}

#[cfg(test)]
pub(crate) fn prepare_next_source_task_for_test(
    url: String,
    seq: u64,
    request_id: u64,
    normalization_gain_db: f32,
) -> PrepareNextSourceTask {
    let interrupt = Arc::new(PreparationCancellation::default());
    let interrupt_for_command = interrupt.clone();
    let pending_prepare = call_core_command("register-next-source-preparation", move |runtime| {
        let pending = runtime
            .session
            .as_ref()
            .filter(|session| {
                session
                    .shared
                    .gapless_prepare_request_is_current(request_id)
            })
            .map(|session| (session.shared.clone(), request_id));
        if pending.is_some() {
            runtime.gapless_prepare_interrupt = Some((request_id, interrupt_for_command.clone()));
        }
        Ok(pending)
    })
    .ok()
    .flatten();
    PrepareNextSourceTask {
        url,
        seq,
        audio_stream_ordinal: None,
        pending_prepare,
        interrupt,
        normalization_gain_db,
        aux_urls: Vec::new(),
        aux_track_ids: None,
        aux_candidate_urls: None,
    }
}

#[cfg(test)]
pub(crate) fn stop_output_for_test() {
    let output = call_core_command("take-output-for-test", |runtime| {
        Ok(runtime
            .session
            .as_mut()
            .and_then(|session| session.output_thread.take()))
    })
    .ok()
    .flatten();
    if let Some(output) = output {
        output.shutdown();
    }
}

pub(crate) fn emit_event(event: PlayerEvent) {
    #[cfg(test)]
    if let Ok(sink) = transition_tests::TEST_EVENT_SINK.lock() {
        if let Some(sink) = sink.as_ref() {
            let _ = sink.send(event.clone());
        }
    }
    if emit_native_log_event(&event) {
        return;
    }
    if event.event == "error" {
        echo_native_log::error(format!(
            "player error: code={}, reason={}, message={}",
            event.error_code.as_deref().unwrap_or("-"),
            event.reason.as_deref().unwrap_or("-"),
            event.message.as_deref().unwrap_or("-")
        ));
        let core_state = match event.error_code.as_deref() {
            Some("output-device-unavailable") | Some("output-runtime") => {
                PlaybackCoreState::DeviceLost
            }
            _ => PlaybackCoreState::Error,
        };
        dispatch_core_command(
            "player-error",
            Box::new(move |runtime| {
                set_runtime_core_state(runtime, core_state, "player-error");
            }),
        );
    }
    send_event(event);
}

fn emit_events(events: Vec<PlayerEvent>) {
    let mut forwarded = Vec::with_capacity(events.len());
    for event in events {
        if !emit_native_log_event(&event) {
            forwarded.push(event);
        }
    }
    if !forwarded.is_empty() {
        send_events(forwarded);
    }
}

fn emit_native_log_event(event: &PlayerEvent) -> bool {
    if event.event != "log" {
        return false;
    }
    let message = event.message.as_deref().unwrap_or("-");
    match event.level.as_deref() {
        Some("error") => echo_native_log::error(message),
        Some("warn") => echo_native_log::warn(message),
        Some("debug") => echo_native_log::debug(message),
        _ => echo_native_log::info(message),
    }
    true
}

fn contextualize_runtime_event(runtime: &PlayerRuntime, mut event: PlayerEvent) -> PlayerEvent {
    // Periodic audio ticks advance SharedAudio, not runtime.state.time_pos.
    // State changes (pause/resume/output restart) must not send an old position
    // back into the desktop lyric and mini-player clocks.
    if let (Some(state), Some(session)) = (event.state.as_mut(), runtime.session.as_ref()) {
        if session.shared.current_track_seq() == runtime.current_seq {
            state.time_pos = session.shared.position_secs();
        }
    }
    let generation = runtime
        .session
        .as_ref()
        .map(|session| session.shared.current_decode_generation())
        .unwrap_or_default();
    event.with_playback_context(runtime.current_seq, generation)
}

fn contextualize_shared_event(shared: &SharedAudio, event: PlayerEvent) -> PlayerEvent {
    event.with_playback_context(
        shared.current_track_seq(),
        shared.current_decode_generation(),
    )
}

fn bind_seamless_source_context(runtime: &mut PlayerRuntime, shared: &SharedAudio, seq: u64) {
    runtime.current_seq = seq;
    shared.set_track_seq(seq);
}

fn emit_runtime_event(runtime: &PlayerRuntime, event: PlayerEvent) {
    emit_event(contextualize_runtime_event(runtime, event));
}

fn emit_runtime_events(runtime: &PlayerRuntime, events: Vec<PlayerEvent>) {
    emit_events(
        events
            .into_iter()
            .map(|event| contextualize_runtime_event(runtime, event))
            .collect(),
    );
}

fn set_runtime_core_state(
    runtime: &mut PlayerRuntime,
    state: PlaybackCoreState,
    reason: &'static str,
) {
    match state {
        PlaybackCoreState::Playing => runtime.update_seek_restore_paused(false),
        PlaybackCoreState::Idle
        | PlaybackCoreState::Paused
        | PlaybackCoreState::Draining
        | PlaybackCoreState::Error
        | PlaybackCoreState::DeviceLost => runtime.update_seek_restore_paused(true),
        PlaybackCoreState::Loading
        | PlaybackCoreState::Buffering
        | PlaybackCoreState::Seeking
        | PlaybackCoreState::OutputReconfig => {}
    }
    if runtime.core_state == state {
        return;
    }
    runtime.core_state = state;
    emit_runtime_event(
        runtime,
        PlayerEvent::core_state_change(state.as_str(), reason),
    );
}

pub(crate) fn on_core_loop_tick(runtime: &mut PlayerRuntime) {
    let Some(session) = runtime.session.as_ref() else {
        return;
    };
    if runtime.state.playing
        && !session.shared.paused.load(Ordering::Acquire)
        && matches!(runtime.core_state, PlaybackCoreState::Paused)
    {
        set_runtime_core_state(runtime, PlaybackCoreState::Playing, "core-loop-tick");
    }
}

pub(crate) fn emit_shared_event(shared: &SharedAudio, event: PlayerEvent) {
    if shared.is_secondary() {
        return;
    }
    emit_event(contextualize_shared_event(shared, event));
}

fn emit_shared_events(shared: &SharedAudio, events: Vec<PlayerEvent>) {
    if shared.is_secondary() {
        return;
    }
    emit_events(
        events
            .into_iter()
            .map(|event| contextualize_shared_event(shared, event))
            .collect(),
    );
}

fn with_runtime<T>(f: impl FnOnce(&mut PlayerRuntime) -> napi::Result<T>) -> napi::Result<T> {
    let mut guard = runtime_guard();
    let runtime = guard
        .as_mut()
        .ok_or_else(|| napi::Error::from_reason("player addon not initialized".to_string()))?;
    f(runtime)
}

fn mark_playback_idle_after_end(shared: Arc<SharedAudio>) {
    dispatch_core_command(
        "playback-end",
        Box::new(move |runtime| {
            let Some(session) = runtime.session.as_ref() else {
                return;
            };
            if !Arc::ptr_eq(&session.shared, &shared) {
                return;
            }
            runtime.state.playing = false;
            runtime.state.paused = true;
            set_runtime_core_state(runtime, PlaybackCoreState::Draining, "playback-end");
            emit_runtime_events(
                runtime,
                vec![
                    PlayerEvent::state_change(runtime.state.clone()),
                    PlayerEvent::playback_end("eof"),
                ],
            );
            schedule_idle_output_release_for_runtime(runtime);
        }),
    );
}

fn prepare_source(
    auxiliaries: Vec<multitrack::LaneSource>,
    url: String,
    audio_stream_ordinal: Option<usize>,
    seq: u64,
    start_position: f64,
    config: PlayerConfig,
    dsp_settings: DspSettings,
    spatial_file_path: Option<String>,
    pause_on_device_disconnect: bool,
    interrupt: Arc<AtomicBool>,
    open_request_seq: u64,
) -> Result<PreparedSource, String> {
    prepare_source_with_decoder(
        auxiliaries,
        url,
        audio_stream_ordinal,
        seq,
        start_position,
        config,
        dsp_settings,
        spatial_file_path,
        pause_on_device_disconnect,
        interrupt,
        open_request_seq,
        None,
        true,
    )
}

/// 打开并准备一个音源会话。
///
/// `decoder` 允许复用调用方已经打开的解码器（输出模式切换时先用它探测
/// 音源采样率）；`prewarm_output` 为 false 时只创建暂停态管线，把输出流
/// 留给提交阶段启动，避免与仍然占着设备的旧输出互斥。
#[allow(clippy::too_many_arguments)]
fn prepare_source_with_decoder(
    auxiliaries: Vec<multitrack::LaneSource>,
    url: String,
    audio_stream_ordinal: Option<usize>,
    seq: u64,
    start_position: f64,
    config: PlayerConfig,
    dsp_settings: DspSettings,
    spatial_file_path: Option<String>,
    pause_on_device_disconnect: bool,
    interrupt: Arc<AtomicBool>,
    open_request_seq: u64,
    decoder: Option<decoder::DecoderData>,
    prewarm_output: bool,
) -> Result<PreparedSource, String> {
    if source_open_cancelled(open_request_seq, &interrupt) {
        return Err(SOURCE_OPEN_CANCELLED.to_string());
    }
    let mut decoder = match decoder {
        Some(decoder) => decoder,
        None => open_decoder_with_interrupt(
            url.clone(),
            audio_stream_ordinal,
            None,
            interrupt.clone(),
            config.packet_cache_options_for_url(&url),
            &config.stream_options().for_sequence(seq),
        )?,
    };
    if source_open_cancelled(open_request_seq, &interrupt) {
        return Err(SOURCE_OPEN_CANCELLED.to_string());
    }
    if start_position > 0.0 {
        seek_source_open(&mut decoder, start_position, open_request_seq, &interrupt)?;
    }
    let embedded_metadata = decoder.embedded_metadata();
    let duration = decoder.duration_secs();
    let source_capabilities = decoder.capabilities();
    let source_sample_rate = decoder.source_sample_rate();
    let output_sample_rate =
        device::preferred_output_sample_rate(&config.audio_device, config.exclusive_output);
    let requested_mix_sample_rate =
        config.resolve_initial_mix_sample_rate(source_sample_rate, output_sample_rate);
    let (mix_format, dsp_settings, initial_filter_graph) = prepare_initial_filter_graph(
        &config,
        dsp_settings,
        spatial_file_path.as_deref(),
        decoder.source_channels(),
        source_sample_rate,
        requested_mix_sample_rate,
    )?;
    if source_open_cancelled(open_request_seq, &interrupt) {
        return Err(SOURCE_OPEN_CANCELLED.to_string());
    }
    let mix_sample_rate = mix_format.sample_rate;
    let process_sample_rate = initial_filter_graph.process_format().sample_rate;
    // 每次建立会话都记录采样率决策，避免"没打印策略日志"被误读成没有跟随音源。
    emit_event(PlayerEvent::log(
        "info",
        format!(
            "audio source sample rate resolved: source_sample_rate={source_sample_rate}, device_sample_rate={}, engine_mix_sample_rate={mix_sample_rate}, exclusive={}",
            output_sample_rate
                .map(|rate| rate.to_string())
                .unwrap_or_else(|| "unknown".to_string()),
            config.exclusive_output
        ),
    ));
    if process_sample_rate != mix_sample_rate {
        emit_event(PlayerEvent::log(
            "info",
            format!(
                "DSP provider using independent process rate: engine_sample_rate={mix_sample_rate}, process_sample_rate={process_sample_rate}"
            ),
        ));
    }
    if let Some(spatial) = dsp_settings.spatial.as_ref() {
        emit_event(PlayerEvent::log(
            "info",
            format!(
                "impulse response enabled: path='{}', mix_sample_rate={}, ir_channels={}, mode={}, duration_ms={:.2}, peak_response_db={:.2}",
                spatial.file_path,
                mix_sample_rate,
                spatial.channels(),
                spatial.mode(),
                spatial.duration_secs() * 1_000.0,
                spatial.peak_response_db(),
            ),
        ));
    }
    let shared = Arc::new(SharedAudio::with_output_buffer(
        mix_format,
        config.audio_buffer_secs,
        config.playback_stall_timeout_secs,
        &dsp_settings,
    ));
    shared.set_pause_on_device_disconnect(pause_on_device_disconnect);
    shared.begin_output_preroll();
    shared.set_source_sample_format(decoder.source_sample_format());
    shared.set_preferred_output_sample_format(
        config.resolve_output_sample_format(decoder.source_sample_format()),
    );
    shared.set_track_seq(seq);
    shared.set_volume(user_volume());
    shared.set_position_secs(start_position);
    shared.paused.store(true, Ordering::Release);
    if !auxiliaries.is_empty() && (decoder.is_live() || output::airplay_tap::is_enabled()) {
        return Err("multi-source playback requires local output and non-live inputs".into());
    }
    multitrack::prepare(
        &shared,
        auxiliaries,
        &config,
        start_position,
        duration,
        interrupt.clone(),
        open_request_seq,
    )?;
    if source_open_cancelled(open_request_seq, &interrupt) {
        return Err(SOURCE_OPEN_CANCELLED.to_string());
    }
    let decoder_interrupt = decoder.decoder_interrupt();
    shared.bind_interrupt(decoder_interrupt);

    let (control_signal_tx, control_signal_rx) = sync_channel::<()>(CONTROL_SIGNAL_WAKE_CAPACITY);
    let (telemetry_signal_tx, telemetry_signal_rx) = sync_channel::<PlaybackSignal>(32);
    shared
        .bind_signal_senders(control_signal_tx, telemetry_signal_tx)
        .map_err(str::to_string)?;
    let signal_shared = shared.clone();
    let signal_url = url.clone();
    let signal_seq = seq;
    let position_thread = thread::Builder::new()
        .name("player-signal".to_string())
        .spawn(move || {
            let tick = Duration::from_millis(250);
            let mut last_clock_samples = signal_shared.played_sample_count();
            let mut last_clock_track_seq = signal_shared.current_track_seq();
            let mut last_clock_at = Instant::now();
            let mut last_progress_samples = signal_shared.played_sample_count();
            let mut last_progress_at = Instant::now();
            let mut stall_reported = false;
            loop {
                let signal = if let Some(signal) = signal_shared.take_pending_control_signal() {
                    Some(signal)
                } else if let Ok(signal) = telemetry_signal_rx.try_recv() {
                    Some(signal)
                } else {
                    match control_signal_rx.recv_timeout(tick) {
                        Ok(()) => signal_shared.take_pending_control_signal(),
                        Err(RecvTimeoutError::Timeout) => match telemetry_signal_rx.try_recv() {
                            Ok(signal) => Some(signal),
                            Err(TryRecvError::Empty | TryRecvError::Disconnected) => None,
                        },
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                };
                if let Some(signal) = signal {
                    match signal {
                        PlaybackSignal::PlaybackRestart(position) => {
                            emit_shared_events(
                                &signal_shared,
                                vec![
                                    PlayerEvent::playback_restart(position, "seek"),
                                    PlayerEvent::seeked(position),
                                    PlayerEvent::time_update(position),
                                ],
                            );
                            last_clock_samples = signal_shared.played_sample_count();
                            last_clock_track_seq = signal_shared.current_track_seq();
                            last_clock_at = Instant::now();
                        }
                        PlaybackSignal::AoState {
                            paused,
                            reason,
                            buffering_state,
                            buffered_secs,
                            target_secs,
                        } => {
                            emit_shared_event(
                                &signal_shared,
                                PlayerEvent::ao_state_change(
                                    paused,
                                    reason,
                                    buffering_state,
                                    buffered_secs,
                                    target_secs,
                                ),
                            );
                            let ao_shared = signal_shared.clone();
                            dispatch_core_command(
                                "ao-state",
                                Box::new(move |runtime| {
                                    let Some(session) = runtime.session.as_ref() else {
                                        return;
                                    };
                                    if !Arc::ptr_eq(&session.shared, &ao_shared) {
                                        return;
                                    }
                                    if paused {
                                        set_runtime_core_state(
                                            runtime,
                                            PlaybackCoreState::Buffering,
                                            if reason == "underrun" {
                                                "ao-underrun"
                                            } else {
                                                "ao-preroll"
                                            },
                                        );
                                    } else if runtime.state.playing && !runtime.state.paused {
                                        set_runtime_core_state(
                                            runtime,
                                            PlaybackCoreState::Playing,
                                            "ao-resume",
                                        );
                                    }
                                }),
                            );
                        }
                        PlaybackSignal::PacketCacheStats(stats) => {
                            emit_shared_event(
                                &signal_shared,
                                PlayerEvent::packet_cache_stats(stats),
                            );
                        }
                        PlaybackSignal::OutputStats(stats) => {
                            emit_shared_event(&signal_shared, PlayerEvent::output_stats(stats));
                            let output_shared = signal_shared.clone();
                            dispatch_core_command(
                                "audio-output-stats",
                                Box::new(move |runtime| {
                                    let Some(session) = runtime.session.as_ref() else {
                                        return;
                                    };
                                    if Arc::ptr_eq(&session.shared, &output_shared) {
                                        update_runtime_audio_graph(runtime);
                                    }
                                }),
                            );
                        }
                        PlaybackSignal::OutputStatsChanged => {
                            if let Some(stats) = signal_shared.output_stats() {
                                emit_shared_event(&signal_shared, PlayerEvent::output_stats(stats));
                            }
                        }
                        PlaybackSignal::NormalizationGainApplied { track_seq, gain_db, stage, captured_at, generation, output_position_secs } => {
                            emit_shared_event(
                                &signal_shared,
                                PlayerEvent::log(
                                    "info",
                                    format!("transition loudness applied: track_seq={track_seq} generation={generation} stage={stage} gain_db={gain_db:.2} output_position_secs={output_position_secs:.6} delivery_delay_ms={:.3} gain_alignment=pcm-frame", captured_at.elapsed().as_secs_f64() * 1000.0),
                                ),
                            );
                        }
                        PlaybackSignal::TrackSwitch(info) => {
                            apply_track_switch(info, signal_shared.clone());
                        }
                        PlaybackSignal::LaneTransitionPromote => {
                            shared::lanes::promote_lane_transition(&signal_shared);
                        }
                        PlaybackSignal::PlaybackEnd => {
                            if !restart_loop_if_enabled(signal_shared.clone()) {
                                mark_playback_idle_after_end(signal_shared.clone());
                            }
                        }
                        PlaybackSignal::Stop => break,
                    }
                }
                signal_shared.refresh_output_stats();
                if signal_shared.stop.load(Ordering::Acquire) {
                    break;
                }
                let current_samples = signal_shared.played_sample_count();
                let current_track_seq = signal_shared.current_track_seq();
                let now = Instant::now();
                if current_track_seq != last_clock_track_seq || current_samples < last_clock_samples
                {
                    last_clock_samples = current_samples;
                    last_clock_track_seq = current_track_seq;
                    last_clock_at = now;
                } else if current_samples != last_clock_samples
                    && now.duration_since(last_clock_at) >= tick
                {
                    emit_shared_event(
                        &signal_shared,
                        PlayerEvent::time_update(signal_shared.position_secs()),
                    );
                    last_clock_samples = current_samples;
                    last_clock_at = now;
                }
                if current_samples != last_progress_samples
                    || !signal_shared.should_watch_for_stall()
                {
                    last_progress_samples = current_samples;
                    last_progress_at = Instant::now();
                    stall_reported = false;
                    continue;
                }
                let stall_timeout = signal_shared.stall_timeout();
                if stall_timeout.is_zero() {
                    last_progress_at = Instant::now();
                    continue;
                }
                if !stall_reported && last_progress_at.elapsed() >= stall_timeout {
                    stall_reported = true;
                    emit_shared_event(
                        &signal_shared,
                        PlayerEvent::stalled(signal_shared.position_secs()),
                    );
                }
            }
            let _ = (signal_url, signal_seq);
        })
        .map_err(|err| format!("failed to spawn signal thread: {err}"))?;

    let mut session = PlaybackSession {
        shared: shared.clone(),
        output_thread: None,
        filter_thread: None,
        decode_thread: None,
        decode_commands: None,
        position_thread: Some(position_thread),
    };
    let filter_thread =
        match filter::spawn_filter_thread_with_graph(shared.clone(), Some(initial_filter_graph)) {
            Ok(handle) => handle,
            Err(err) => {
                session.stop_background();
                return Err(err);
            }
        };
    session.filter_thread = Some(filter_thread);
    let decode_generation = shared.current_decode_generation();
    let (decode_thread, decode_commands) =
        match decoder::spawn_decode_worker(decoder, shared.clone(), decode_generation) {
            Ok(worker) => worker,
            Err(err) => {
                session.stop_background();
                return Err(err);
            }
        };
    session.decode_thread = Some(decode_thread);
    session.decode_commands = Some(decode_commands);

    // 加载阶段预热输出（AsyncTask 工作线程，不阻塞 UI），但必须走带看门狗和端点
    // 闸门的确认路径；绝不能在加载阶段留下一条未受看门狗管理的输出线程——那正是
    // 「load 先开流 + play 看到未启动又开一条」双开超时的根因。
    // 预热前先做 staleness 检查：快速连点切歌时旧 load 必须尽早退出，不能排在端点
    // 闸门后面把最新一首的首帧拖成 (N-1)×启动耗时，也不能长期占满 AsyncTask 池。
    if prewarm_output {
        if source_open_cancelled(open_request_seq, &interrupt) {
            session.stop_background();
            return Err(SOURCE_OPEN_CANCELLED.to_string());
        }
        match control::spawn_output_thread_confirmed(
            shared.clone(),
            &config,
            Some(interrupt.as_ref()),
        ) {
            Ok(output) => {
                // 预热成功与返回之间仍可能被新 load 取代：复查一次，命中就立刻收掉，
                // 不把这条流留给 apply 阶段的 stop_background 再拆。
                if source_open_cancelled(open_request_seq, &interrupt) {
                    output.shutdown();
                    session.stop_background();
                    return Err(SOURCE_OPEN_CANCELLED.to_string());
                }
                session.output_thread = Some(output);
            }
            Err(_) if source_open_cancelled(open_request_seq, &interrupt) => {
                // 预热等待期间被新 load 取代：尽快退出，不再让后续 play/apply 处理。
                session.stop_background();
                return Err(SOURCE_OPEN_CANCELLED.to_string());
            }
            Err(err) => {
                // 预热失败不阻断加载：会话仍可加载为暂停态，首次 play 会再尝试一次，
                // 届时的失败会按正常播放错误路径回报给前端。
                emit_event(PlayerEvent::log(
                    "warn",
                    format!("audio output prewarm failed: {err}"),
                ));
            }
        }
    }
    if source_open_cancelled(open_request_seq, &interrupt) {
        session.stop_background();
        return Err(SOURCE_OPEN_CANCELLED.to_string());
    }
    Ok(PreparedSource {
        session,
        embedded_metadata,
        url,
        audio_stream_ordinal,
        seq,
        duration,
        start_position: start_position.max(0.0),
        capabilities: source_capabilities,
    })
}

fn prepare_initial_filter_graph(
    config: &PlayerConfig,
    dsp_settings: DspSettings,
    spatial_file_path: Option<&str>,
    source_channels: usize,
    source_sample_rate: u32,
    requested_mix_sample_rate: u32,
) -> Result<(MixFormat, DspSettings, audio_graph::AudioFilterGraph), String> {
    let candidate_settings = prepare_dsp_settings_for_mix_rate(
        dsp_settings,
        spatial_file_path,
        requested_mix_sample_rate,
    )?;
    let channels =
        config.resolve_mix_channels(source_channels, candidate_settings.requires_stereo_graph());
    let mix_format = MixFormat::f32(requested_mix_sample_rate.max(1), channels);
    let (candidate_settings, graph) =
        audio_graph::prepare_filter_graph(mix_format, candidate_settings)?;
    let _ = source_sample_rate;
    Ok((mix_format, candidate_settings, graph))
}

fn apply_prepared_source(runtime: &mut PlayerRuntime, prepared: PreparedSource) {
    let PreparedSource {
        session,
        embedded_metadata,
        url,
        audio_stream_ordinal,
        seq,
        duration,
        start_position,
        capabilities,
    } = prepared;
    runtime.cancel_idle_output_release();
    runtime.cancel_pending_gapless_prepare();
    retire_prepared_next_background(runtime.prepared_next.take(), "apply-source");
    runtime.seek_restore_paused = None;
    set_current_shared(Some(session.shared.clone()));
    if let Some(previous) = runtime.session.replace(session) {
        previous.stop_background();
    }
    runtime.current_url = Some(url.clone());
    runtime.current_audio_stream_ordinal = audio_stream_ordinal;
    runtime.current_seq = seq;
    runtime.embedded_metadata = Some(embedded_metadata);
    runtime.latest_load_seq = runtime.latest_load_seq.max(seq);
    runtime.state.duration = duration;
    runtime.state.time_pos = start_position;
    // 加载结果一律是暂停态，播放由前端随后的 play() 驱动；输出流已在加载阶段
    // 预热并确认，play 只负责解除暂停。
    runtime.state.playing = false;
    runtime.state.paused = true;
    update_runtime_audio_graph(runtime);
    set_runtime_core_state(runtime, PlaybackCoreState::Paused, "source-applied");

    emit_runtime_events(
        runtime,
        vec![
            PlayerEvent::duration_change(duration),
            PlayerEvent::file_loaded_at(url, seq, start_position).with_capabilities(capabilities),
            PlayerEvent::state_change(runtime.state.clone()),
        ],
    );
    schedule_idle_output_release_for_runtime(runtime);
}

fn apply_track_switch(info: TrackSwitchInfo, shared: Arc<SharedAudio>) {
    dispatch_core_command(
        "track-switch",
        Box::new(move |runtime| {
            let Some(session) = runtime.session.as_ref() else {
                return;
            };
            if !Arc::ptr_eq(&session.shared, &shared) {
                return;
            }
            runtime.cancel_idle_output_release();
            runtime.current_url = Some(info.url.clone());
            runtime.current_audio_stream_ordinal = info.audio_stream_ordinal;
            runtime.current_seq = info.seq;
            runtime.embedded_metadata = info.embedded_metadata;
            runtime.latest_load_seq = runtime.latest_load_seq.max(info.seq);
            runtime.state.duration = info.duration;
            let start_position = if info.start_position_secs.is_finite() {
                info.start_position_secs.max(0.0)
            } else {
                0.0
            };
            runtime.state.time_pos = start_position;
            runtime.state.playing = true;
            runtime.state.paused = false;
            if let Some(gain_db) = info
                .track_normalization_gain_db
                .or(info.normalization_gain_db)
            {
                runtime.dsp_settings.normalization_gain_db = gain_db;
            }
            set_runtime_core_state(runtime, PlaybackCoreState::Playing, "gapless-track-switch");
            let mut file_loaded = PlayerEvent::file_loaded_at(info.url, info.seq, start_position)
                .with_transition(info.transition);
            if let Some(capabilities) = info.capabilities {
                file_loaded = file_loaded.with_capabilities(capabilities);
            }
            emit_runtime_events(
                runtime,
                vec![
                    PlayerEvent::duration_change(info.duration),
                    file_loaded,
                    PlayerEvent::state_change(runtime.state.clone()),
                    PlayerEvent::playback_restart(start_position, "gapless-track-switch"),
                    PlayerEvent::time_update(start_position),
                ],
            );
        }),
    );
}

fn replace_source_async(
    auxiliaries: Vec<multitrack::LaneSource>,
    url: String,
    audio_stream_ordinal: Option<usize>,
    seq: u64,
    start_position: f64,
    config: PlayerConfig,
    dsp_settings: DspSettings,
    spatial_file_path: Option<String>,
    pause_on_device_disconnect: bool,
    open_request_seq: u64,
    interrupt: Arc<AtomicBool>,
) -> napi::Result<()> {
    let failed_url = url.clone();
    let prepared = prepare_source(
        auxiliaries,
        url,
        audio_stream_ordinal,
        seq,
        start_position,
        config,
        dsp_settings,
        spatial_file_path,
        pause_on_device_disconnect,
        interrupt.clone(),
        open_request_seq,
    );
    let mut prepared = match prepared {
        Ok(prepared) => Some(prepared),
        Err(err) => {
            let stream = audio_stream_ordinal
                .map(|stream| stream.to_string())
                .unwrap_or_else(|| "-".to_string());
            if err == SOURCE_OPEN_CANCELLED {
                // 快速切歌时被取代的 load 属正常控制流，降为 debug，避免 warn 噪音。
                echo_native_log::debug(format!(
                    "audio source load cancelled: seq={seq}, stream={stream}"
                ));
            } else {
                echo_native_log::warn(format!(
                    "audio source load failed: seq={seq}, stream={stream}, error={err}"
                ));
            }
            let interrupt_for_command = interrupt.clone();
            let current = call_core_command("finish-source-open-error", move |runtime| {
                if !runtime.clear_source_open_if_current(open_request_seq, &interrupt_for_command) {
                    return Ok(false);
                }
                runtime.current_url = Some(failed_url);
                runtime.current_audio_stream_ordinal = audio_stream_ordinal;
                runtime.current_seq = seq;
                runtime.embedded_metadata = None;
                runtime.latest_load_seq = runtime.latest_load_seq.max(seq);
                runtime.state.duration = 0.0;
                runtime.state.time_pos = 0.0;
                runtime.state.playing = false;
                runtime.state.paused = true;
                set_runtime_core_state(runtime, PlaybackCoreState::Error, "load-error");
                emit_runtime_events(
                    runtime,
                    vec![
                        PlayerEvent::state_change(runtime.state.clone()),
                        PlayerEvent::duration_change(0.0),
                        PlayerEvent::time_update(0.0),
                    ],
                );
                Ok(true)
            })?;
            return if current {
                Err(napi::Error::from_reason(err))
            } else {
                Ok(())
            };
        }
    };
    call_core_command("apply-prepared-source", move |runtime| {
        if !runtime.clear_source_open_if_current(open_request_seq, &interrupt) {
            if let Some(prepared) = prepared.take() {
                prepared.session.stop_background();
            }
            return Ok(());
        }
        let prepared = prepared
            .take()
            .ok_or_else(|| napi::Error::from_reason("prepared source already applied"))?;
        apply_prepared_source(runtime, prepared);
        Ok(())
    })
}

fn update_runtime_audio_graph(runtime: &mut PlayerRuntime) {
    let previous = runtime.audio_graph.clone();
    let mut next = if let Some(session) = runtime.session.as_ref() {
        let output_stats = session.shared.output_stats();
        let provider_descriptor = session.shared.provider_descriptor();
        audio_graph::snapshot_filter_graph_with_device_output(
            session.shared.mix_format,
            &runtime.dsp_settings,
            output_stats.as_ref(),
            provider_descriptor.as_ref(),
        )
    } else {
        if runtime.dsp_settings.provider_path.is_some() {
            audio_graph::snapshot_filter_graph_with_device_output(
                MixFormat::stereo_f32(48_000),
                &runtime.dsp_settings,
                None,
                None,
            )
        } else {
            AudioGraphSnapshot::default()
        }
    };
    next.revision = previous.revision;
    if next != previous {
        runtime.audio_graph_revision = runtime.audio_graph_revision.wrapping_add(1);
        next.revision = runtime.audio_graph_revision as f64;
        runtime.audio_graph = next;
        emit_runtime_event(
            runtime,
            PlayerEvent::audio_graph_change(runtime.audio_graph.clone()),
        );
    }
}

pub(crate) fn activate_gapless_next_decoder(
    shared: Arc<SharedAudio>,
    generation: u64,
) -> GaplessDecodeResult {
    if !shared.is_decode_generation_current(generation) {
        return GaplessDecodeResult::NotPrepared;
    }
    let shared_for_command = shared.clone();
    let next = call_core_command("activate-gapless-next", move |runtime| {
        let Some(session) = runtime.session.as_ref() else {
            return Ok(None);
        };
        if !Arc::ptr_eq(&session.shared, &shared_for_command) {
            return Ok(None);
        }
        Ok(runtime.prepared_next.take())
    })
    .ok()
    .flatten();

    let Some(mut next) = next else {
        return GaplessDecodeResult::NotPrepared;
    };

    emit_shared_event(
        &shared,
        PlayerEvent::log(
            "info",
            format!(
                "gapless activating prepared next source: url='{}'",
                next.url
            ),
        ),
    );
    // 无过渡计划的接管同样必须重绑新读者，避免定位和停止仍发给已退役输入。
    shared.bind_interrupt(next.decoder.decoder_interrupt());
    shared.bind_secondary_interrupt(None);
    shared.set_source_sample_format(next.decoder.source_sample_format());
    shared.set_preferred_output_sample_format(next.preferred_output_sample_format);
    // Apply the target track's loudness before any predecoded samples cross the
    // boundary; waiting for the renderer restart event is too late.
    shared.set_normalization_gain_db(next.normalization_gain_db);
    let mut info =
        TrackSwitchInfo::new(next.url, next.audio_stream_ordinal, next.seq, next.duration);
    info.embedded_metadata = Some(next.decoder.embedded_metadata());
    info.capabilities = Some(next.decoder.capabilities());
    info.transition = Some(events::TrackTransitionInfo {
        mode: "gapless".to_string(),
        overlap_secs: 0.0,
    });
    if let Some(aux) = next.lane_aux.take() {
        shared::lanes::install_lane_transition(&shared, aux, true);
    }
    shared.mark_gapless_boundary(info);
    let mut decoded_position_secs = 0.0;
    let mut produced_frames = 0u64;
    for chunk in next.predecoded {
        produced_frames = produced_frames.saturating_add(chunk.frames as u64);
        decoded_position_secs = decoder::decoded_chunk_end_secs(&chunk, decoded_position_secs);
        if !shared.push_decoded_chunk_for_generation(chunk, generation) {
            return GaplessDecodeResult::Activated(None);
        }
    }
    GaplessDecodeResult::Activated(Some(GaplessDecoderActivation {
        decoder: next.decoder,
        decoded_position_secs,
        produced_frames,
    }))
}

fn restart_loop_if_enabled(shared: Arc<SharedAudio>) -> bool {
    let plan = call_core_command("loop-restart-plan", move |runtime| {
        if !runtime.loop_file {
            return Ok(None);
        }
        let Some(session) = runtime.session.as_mut() else {
            return Ok(None);
        };
        if !Arc::ptr_eq(&session.shared, &shared) {
            return Ok(None);
        }
        let Some(url) = runtime.current_url.clone() else {
            return Ok(None);
        };
        shared.paused.store(true, Ordering::Release);
        shared.request_decode_stop();
        retire_prepared_next_background(runtime.prepared_next.take(), "loop-restart");
        runtime.armed_transition_request = None;
        session.stop_decode_background("loop-restart");
        let generation = shared.reset_for_decode_resume(0.0, &runtime.dsp_settings);
        let eq_active = runtime
            .dsp_settings
            .equalizer
            .iter()
            .any(|gain| gain.abs() >= 0.01);
        let spatial = runtime.dsp_settings.spatial.as_ref();
        emit_runtime_event(runtime, PlayerEvent::log(
            "info",
            format!(
                "loop restart reusing audio filter chain: speed={:.2}x, normalization_gain_db={:.2} dB, eq_active={}, spatial_enabled={}, provider_enabled={}",
                runtime.dsp_settings.speed,
                runtime.dsp_settings.normalization_gain_db,
                eq_active,
                spatial.is_some(),
                runtime.dsp_settings.provider_path.is_some()
            ),
        ));
        runtime.state.time_pos = 0.0;
        Ok(Some(SeekPlan {
            shared,
            was_paused: false,
            track_seq: runtime.current_seq,
            url,
            audio_stream_ordinal: runtime.current_audio_stream_ordinal,
            generation,
            request_seq: 0,
            config: runtime.config.clone(),
            interrupt: None,
            decode_commands: None,
        }))
    })
    .ok()
    .flatten();

    let Some(plan) = plan else {
        return false;
    };

    let _ = thread::Builder::new()
        .name("player-loop-restart".to_string())
        .spawn(move || {
            let result = multitrack::seek_auxiliaries(&plan, 0.)
                .and_then(|_| open_decoder_at_position(&plan, 0.0))
                .and_then(|decoder| attach_restarted_decoder(&plan, decoder, 0.0, false));
            if let Err(err) = result {
                let _ = mark_seek_plan_failed(&plan);
                emit_event(
                    PlayerEvent::error(
                        events::PlayerErrorCode::Decode,
                        format!("failed to restart loop playback: {err}"),
                    )
                    .with_playback_context(plan.shared.current_track_seq(), plan.generation),
                );
            }
        });
    true
}

#[napi]
pub fn initialize(config: Option<PlayerConfigOptions>) -> napi::Result<()> {
    shutdown_runtime(false)?;
    platform_qos::opt_out_process_power_throttling();
    shared::lanes::reset_volumes();
    OUTPUT_GAIN.set_db(0.0);
    reset_event_ids();
    start_event_dispatcher()?;
    let mut runtime = PlayerRuntime::new(PlayerConfig::from_options(config));
    runtime.device_watcher = device::DeviceWatcher::start(
        emit_event,
        handle_playback_output_device_event,
        handle_output_device_list_change,
    )
    .unwrap_or(None);
    {
        let mut guard = runtime_guard();
        *guard = Some(runtime);
        // Publish readiness while still holding the RUNTIME guard so it cannot
        // interleave with a concurrent shutdown_runtime: shutdown writes false
        // under the same guard before taking the runtime, so ready==true always
        // implies RUNTIME is populated.
        RUNTIME_READY.store(true, Ordering::Release);
    }
    start_core_dispatcher()?;
    echo_native_log::info("audio player initialized");
    Ok(())
}

#[napi]
pub fn destroy() -> napi::Result<()> {
    shutdown_runtime(true)
}

fn shutdown_runtime(clear_callback: bool) -> napi::Result<()> {
    // Early best-effort flip so lock-free control paths (set_volume from an
    // in-flight fade) start failing as soon as possible. The authoritative
    // write happens below under the RUNTIME guard.
    RUNTIME_READY.store(false, Ordering::Release);
    cancel_runtime_fade();
    invalidate_seek_requests();
    invalidate_source_open_requests();
    if clear_callback {
        clear_event_callback();
    }
    stop_core_dispatcher();
    let runtime = {
        let mut guard = runtime_guard();
        // Authoritative write under the same guard initialize() uses, so a
        // concurrent initialize cannot leave ready==true with RUNTIME=None.
        RUNTIME_READY.store(false, Ordering::Release);
        guard.take()
    };
    if let Some(mut runtime) = runtime {
        runtime.stop_session();
        echo_native_log::info("audio player runtime shut down");
    }
    // stop_session already clears this, but clear again in case shutdown raced a
    // runtime that was never fully initialized.
    set_current_shared(None);
    stop_event_dispatcher();
    Ok(())
}

#[napi]
pub fn register_event_handler(callback: EventCallback) -> napi::Result<()> {
    start_event_dispatcher()?;
    set_event_callback(callback)
}

#[napi]
pub fn register_log_handler(
    callback: ThreadsafeFunction<echo_native_log::NativeLogEntry>,
) -> napi::Result<()> {
    echo_native_log::set_log_handler(callback)
}

pub struct LoadFileTask {
    auxiliaries: Vec<multitrack::LaneSource>,
    url: String,
    seq: u64,
    /// 初始恢复位置（秒）：在首段 PCM 前完成定位，使定位网络等待也受启动预算约束。
    start_position: f64,
    audio_stream_ordinal: Option<usize>,
    open_request_seq: u64,
    interrupt: Arc<AtomicBool>,
}

pub struct SwitchSourceTask {
    url: String,
    seq: u64,
    audio_stream_ordinal: Option<usize>,
    open_request_seq: u64,
    interrupt: Arc<AtomicBool>,
}

#[derive(Default, Debug)]
struct SourceSwitchTimings {
    preflight_ms: u128,
    open_ms: u128,
    seek_ms: u128,
    catchup_ms: u128,
    handoff_ms: u128,
}

const SOURCE_SWITCH_TRACK_ENDED: &str = "source switch deferred: current track ended";

fn source_switch_track_ended(shared: &SharedAudio, generation: u64, track_seq: u64) -> bool {
    shared.has_decoded_eof()
        && !shared.should_stop_decoding()
        && shared.is_decode_generation_current(generation)
        && shared.current_track_seq() == track_seq
}

fn source_switch_worker_error(
    shared: &SharedAudio,
    generation: u64,
    track_seq: u64,
    fallback: &str,
) -> String {
    if source_switch_track_ended(shared, generation, track_seq) {
        SOURCE_SWITCH_TRACK_ENDED.to_string()
    } else {
        fallback.to_string()
    }
}

fn prepare_source_switch_worker(
    shared: &SharedAudio,
    commands: &SyncSender<decoder::DecodeCommand>,
    generation: u64,
    track_seq: u64,
    interrupt: Arc<AtomicBool>,
) -> Result<(), String> {
    if source_switch_track_ended(shared, generation, track_seq) {
        return Err(SOURCE_SWITCH_TRACK_ENDED.to_string());
    }
    let (reply, receive) = sync_channel(1);
    commands
        .try_send(decoder::DecodeCommand::PrepareSourceSwitch {
            track_seq,
            generation,
            interrupt,
            reply,
        })
        .map_err(|error| match error {
            TrySendError::Full(_) => {
                "source switch preparation unavailable: command queue full".to_string()
            }
            TrySendError::Disconnected(_) => source_switch_worker_error(
                shared,
                generation,
                track_seq,
                "source switch preparation unavailable: decoder disconnected",
            ),
        })?;
    receive
        .recv_timeout(Duration::from_secs(2))
        .map_err(|error| match error {
            RecvTimeoutError::Timeout => "source switch preparation timed out".to_string(),
            RecvTimeoutError::Disconnected => source_switch_worker_error(
                shared,
                generation,
                track_seq,
                "source switch preparation unavailable: decoder disconnected",
            ),
        })?
}

impl Task for SwitchSourceTask {
    type Output = (f64, f64);
    type JsValue = (f64, f64);

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let started = Instant::now();
        let url = self.url.clone();
        let seq = self.seq;
        let audio_stream = self.audio_stream_ordinal;
        let open_request_seq = self.open_request_seq;
        let interrupt = self.interrupt.clone();
        let interrupt_for_begin = interrupt.clone();
        let begin = call_core_command("begin-source-switch", move |runtime| {
            if !is_latest_source_open_request_seq(open_request_seq) {
                return Ok(None);
            }
            if runtime
                .session
                .as_ref()
                .is_some_and(|s| s.shared.lanes.get().is_some())
            {
                return Err(napi::Error::from_reason(
                    "use replace_lane during multi-source playback",
                ));
            }
            if seq > 0 && seq != runtime.current_seq {
                return Err(napi::Error::from_reason(
                    "source switch cancelled: track changed",
                ));
            }
            if runtime.session.as_ref().is_some_and(|session| {
                session.shared.has_decoded_eof() && !session.shared.should_stop_decoding()
            }) {
                return Err(napi::Error::from_reason(SOURCE_SWITCH_TRACK_ENDED));
            }
            runtime.cancel_pending_gapless_prepare();
            retire_prepared_next_background(runtime.prepared_next.take(), "source-switch-begin");
            let session = runtime
                .session
                .as_ref()
                .ok_or_else(|| napi::Error::from_reason("no active audio session".to_string()))?;
            let commands = session.decode_commands.as_ref().cloned().ok_or_else(|| {
                napi::Error::from_reason("active decoder is not available".to_string())
            })?;
            let plan = (
                session.shared.clone(),
                runtime.current_seq,
                session.shared.current_decode_generation(),
                commands,
                runtime.config.clone(),
            );
            runtime.begin_source_open(open_request_seq, interrupt_for_begin);
            Ok(Some(plan))
        })?;
        let Some((shared, current_seq, generation, commands, config)) = begin else {
            return Err(napi::Error::from_reason(
                "stale source switch ignored".to_string(),
            ));
        };

        type SwitchResult = (f64, f64, f64, Arc<embedded_metadata::EmbeddedMetadata>);
        let mut timings = SourceSwitchTimings::default();
        let operation = (|| -> napi::Result<SwitchResult> {
            prepare_source_switch_worker(
                &shared,
                &commands,
                generation,
                current_seq,
                interrupt.clone(),
            )
            .map_err(napi::Error::from_reason)?;
            timings.preflight_ms = started.elapsed().as_millis();
            let is_cancelled = || {
                !is_latest_source_open_request_seq(open_request_seq)
                    || !shared.is_decode_generation_current(generation)
                    || shared.current_track_seq() != current_seq
                    || shared.should_stop_decoding()
            };
            let source_error = |error: String| {
                napi::Error::from_reason(if is_cancelled() {
                    "source switch cancelled during preparation".to_string()
                } else {
                    error
                })
            };
            let open_started = Instant::now();
            let mut decoder = open_decoder_with_interrupt(
                url.clone(),
                audio_stream,
                Some(shared.mix_format.sample_rate),
                interrupt.clone(),
                config.packet_cache_options_for_url(&url),
                &config.stream_options().for_sequence(seq),
            )
            .map_err(source_error)?;
            timings.open_ms = open_started.elapsed().as_millis();
            // 无缝换源复用现有输出会话：独占自动策略下新旧采样率不同时，
            // 这里不会重建输出，只按会话采样率重采样。显式记录事实，避免误判。
            if !config.can_reuse_mix_sample_rate(
                decoder.source_sample_rate(),
                shared.mix_format.sample_rate,
            ) {
                emit_event(PlayerEvent::log(
                    "warn",
                    format!(
                        "seamless source switch keeps existing engine mix rate: source_sample_rate={}, engine_mix_sample_rate={}",
                        decoder.source_sample_rate(),
                        shared.mix_format.sample_rate
                    ),
                ));
            }
            let embedded_metadata = decoder.embedded_metadata();
            let duration = decoder.duration_secs();

            let mut seek_position_secs = shared.position_secs();
            if duration > 0.0 {
                seek_position_secs = seek_position_secs.min((duration - 0.1).max(0.0));
            }
            let seek_started = Instant::now();
            decoder
                .prepare_cancellable_seek(seek_position_secs, is_cancelled)
                .map_err(source_error)?;
            timings.seek_ms = seek_started.elapsed().as_millis();
            let catchup_started = Instant::now();
            let (switch_at_secs, predecoded) = decoder
                .prepare_source_switch_chunks(
                    seek_position_secs,
                    // Cover read-ahead in both the decoded queue and output ring.
                    0.5 + 2.0 * shared.requested_output_buffer_secs(),
                    || shared.position_secs(),
                    is_cancelled,
                )
                .map_err(source_error)?;
            timings.catchup_ms = catchup_started.elapsed().as_millis();

            let handoff_started = Instant::now();
            let interrupt_for_validation = interrupt.clone();
            let shared_for_validation = shared.clone();
            let valid = call_core_command("validate-source-switch", move |runtime| {
                Ok(
                    runtime.source_open_is_current(open_request_seq, &interrupt_for_validation)
                        && runtime.session.as_ref().is_some_and(|session| {
                            Arc::ptr_eq(&session.shared, &shared_for_validation)
                        })
                        && runtime.current_seq == current_seq,
                )
            })?;
            if !valid {
                return Err(napi::Error::from_reason(
                    "stale source switch ignored".to_string(),
                ));
            }

            let (reply_tx, reply_rx) = sync_channel(1);
            commands
                .send(decoder::DecodeCommand::SwitchSource {
                    track_seq: Some(current_seq),
                    decoder: Box::new(decoder),
                    predecoded,
                    switch_at_secs,
                    generation,
                    reply: reply_tx,
                })
                .map_err(|_| {
                    napi::Error::from_reason(source_switch_worker_error(
                        &shared,
                        generation,
                        current_seq,
                        "active decoder stopped",
                    ))
                })?;
            let switch_position = reply_rx
                .recv_timeout(Duration::from_secs(15))
                .map_err(|error| {
                    napi::Error::from_reason(match error {
                        RecvTimeoutError::Timeout => "source switch timed out".to_string(),
                        RecvTimeoutError::Disconnected => source_switch_worker_error(
                            &shared,
                            generation,
                            current_seq,
                            "active decoder stopped",
                        ),
                    })
                })?
                .map_err(|error| {
                    napi::Error::from_reason(if error == "source switch cancelled" {
                        source_switch_worker_error(&shared, generation, current_seq, &error)
                    } else {
                        error
                    })
                })?;
            timings.handoff_ms = handoff_started.elapsed().as_millis();
            Ok((switch_position, duration, switch_at_secs, embedded_metadata))
        })();

        let (switch_position, duration, switch_at_secs, embedded_metadata) = match operation {
            Ok(output) => output,
            Err(err) => {
                // A timed-out hand-off may still be queued on the decoder worker.
                // Cancel it before releasing the request so it cannot switch later.
                interrupt.store(true, Ordering::Release);
                let interrupt_for_error = interrupt.clone();
                let _ = call_core_command("finish-source-switch-error", move |runtime| {
                    runtime.clear_source_open_if_current(open_request_seq, &interrupt_for_error);
                    Ok(())
                });
                return Err(err);
            }
        };

        let interrupt_for_commit = interrupt.clone();
        call_core_command("commit-source-switch", move |runtime| {
            if !runtime.clear_source_open_if_current(open_request_seq, &interrupt_for_commit) {
                return Err(napi::Error::from_reason(
                    "stale source switch ignored".to_string(),
                ));
            }
            let Some(session_shared) = runtime
                .session
                .as_ref()
                .map(|session| session.shared.clone())
            else {
                return Err(napi::Error::from_reason(
                    "audio session changed during source switch".to_string(),
                ));
            };
            if !Arc::ptr_eq(&session_shared, &shared) || runtime.current_seq != current_seq {
                return Err(napi::Error::from_reason(
                    "stale source switch ignored".to_string(),
                ));
            }
            runtime.cancel_pending_gapless_prepare();
            retire_prepared_next_background(runtime.prepared_next.take(), "source-switch-commit");
            runtime.current_url = Some(url.clone());
            runtime.current_audio_stream_ordinal = audio_stream;
            runtime.embedded_metadata = Some(embedded_metadata);
            // The output session survives a seamless switch. Its telemetry must
            // advance with the runtime context, or the host drops every tick as stale.
            bind_seamless_source_context(runtime, &session_shared, seq);
            runtime.latest_load_seq = runtime.latest_load_seq.max(seq);
            runtime.state.duration = duration;
            emit_runtime_events(
                runtime,
                vec![
                    PlayerEvent::duration_change(duration),
                    PlayerEvent::log(
                        "info",
                        format!(
                            "source switched without output restart: position={switch_position:.3}, scheduled={switch_at_secs:.3}, total_ms={}, timings={timings:?}, url='{url}'",
                            started.elapsed().as_millis()
                        ),
                    ),
                ],
            );
            Ok(())
        })?;
        Ok((switch_position, duration))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

impl Task for LoadFileTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let url = self.url.clone();
        let audio_stream = self.audio_stream_ordinal;
        let seq = self.seq;
        let start_position = self.start_position;
        let open_request_seq = self.open_request_seq;
        let interrupt = self.interrupt.clone();
        let interrupt_for_begin = interrupt.clone();
        let multi = !self.auxiliaries.is_empty();
        let plan = call_core_command("begin-load", move |runtime| {
            if !is_latest_source_open_request_seq(open_request_seq) {
                return Ok(None);
            }
            runtime.cancel_idle_output_release();
            runtime.cancel_pending_seek_restart();
            runtime.cancel_pending_gapless_prepare();
            runtime.seek_restore_paused = None;
            retire_prepared_next_background(runtime.prepared_next.take(), "load-begin");
            runtime.latest_load_seq = seq;
            set_runtime_core_state(runtime, PlaybackCoreState::Loading, "load");
            if multi {
                disarm_transition(runtime, "multi-source");
            }
            let plan = if runtime.session.as_ref().is_some_and(|s| {
                multi
                    || s.shared.lanes.get().is_some()
                    || runtime.config.gapless_audio == GaplessAudioPolicy::No
            }) {
                runtime.stop_session();
                LoadPlan::Initial {
                    config: runtime.config.clone(),
                    dsp_settings: runtime.dsp_settings.clone(),
                    spatial_file_path: runtime.spatial_file_path.clone(),
                    pause_on_device_disconnect: runtime.pause_on_device_disconnect,
                }
            } else if let Some(session) = runtime.session.as_mut() {
                let shared = session.shared.clone();
                LoadPlan::Continuous(ContinuousLoadPlan {
                    shared,
                    request_seq: seq,
                    was_playing: runtime.state.playing && !runtime.state.paused,
                    config: runtime.config.clone(),
                    dsp_settings: runtime.dsp_settings.clone(),
                    spatial_file_path: runtime.spatial_file_path.clone(),
                })
            } else {
                LoadPlan::Initial {
                    config: runtime.config.clone(),
                    dsp_settings: runtime.dsp_settings.clone(),
                    spatial_file_path: runtime.spatial_file_path.clone(),
                    pause_on_device_disconnect: runtime.pause_on_device_disconnect,
                }
            };
            runtime.begin_source_open(open_request_seq, interrupt_for_begin);
            Ok(Some(plan))
        })?;

        let Some(plan) = plan else {
            return Ok(());
        };

        match plan {
            LoadPlan::Initial {
                config,
                dsp_settings,
                spatial_file_path,
                pause_on_device_disconnect,
            } => replace_source_async(
                std::mem::take(&mut self.auxiliaries),
                url,
                audio_stream,
                seq,
                start_position,
                config,
                dsp_settings,
                spatial_file_path,
                pause_on_device_disconnect,
                open_request_seq,
                interrupt,
            ),
            LoadPlan::Continuous(plan) => {
                let new_decoder = open_decoder_with_interrupt(
                    url.clone(),
                    audio_stream,
                    Some(plan.shared.mix_format.sample_rate),
                    interrupt.clone(),
                    plan.config.packet_cache_options_for_url(&url),
                    &plan.config.stream_options().for_sequence(seq),
                )
                .and_then(|mut decoder| {
                    // 恢复位置在首段 PCM 之前定位，使首次定位的网络等待同样受启动预算约束。
                    if start_position > 0.0 {
                        seek_source_open(
                            &mut decoder,
                            start_position,
                            open_request_seq,
                            &interrupt,
                        )?;
                    }
                    if source_open_cancelled(open_request_seq, &interrupt) {
                        return Err(SOURCE_OPEN_CANCELLED.to_string());
                    }
                    Ok(decoder)
                });
                match new_decoder {
                    Ok(decoder) => {
                        if !plan.config.can_reuse_mix_sample_rate(
                            decoder.source_sample_rate(),
                            plan.shared.mix_format.sample_rate,
                        ) {
                            let shared = plan.shared.clone();
                            let interrupt_for_validation = interrupt.clone();
                            // 丢弃探测解码器会取消其令牌，重新打开必须绑定新的可取消请求。
                            let interrupt = Arc::new(AtomicBool::new(false));
                            let interrupt_for_restart = interrupt.clone();
                            let restart =
                                call_core_command("restart-load-sample-rate", move |runtime| {
                                    if !runtime.source_open_is_current(
                                        open_request_seq,
                                        &interrupt_for_validation,
                                    ) || runtime.latest_load_seq != seq
                                        || !runtime.session.as_ref().is_some_and(|session| {
                                            Arc::ptr_eq(&session.shared, &shared)
                                        })
                                    {
                                        return Ok(None);
                                    }
                                    let output = runtime
                                        .session
                                        .as_mut()
                                        .and_then(|session| session.output_thread.take());
                                    runtime.stop_session();
                                    runtime
                                        .begin_source_open(open_request_seq, interrupt_for_restart);
                                    Ok(Some((runtime.pause_on_device_disconnect, output)))
                                })?;
                            let Some((pause_on_device_disconnect, output)) = restart else {
                                return Ok(());
                            };
                            if let Some(output) = output {
                                output.shutdown();
                            }
                            drop(decoder);
                            return replace_source_async(
                                Vec::new(),
                                url,
                                audio_stream,
                                seq,
                                start_position,
                                plan.config,
                                plan.dsp_settings,
                                plan.spatial_file_path,
                                pause_on_device_disconnect,
                                open_request_seq,
                                interrupt,
                            );
                        }
                        let embedded_metadata = decoder.embedded_metadata();
                        let duration = decoder.duration_secs();
                        let source_sample_format = decoder.source_sample_format();
                        let source_capabilities = decoder.capabilities();
                        let preferred_output_sample_format = plan
                            .config
                            .resolve_output_sample_format(source_sample_format);
                        let dsp_settings = match prepare_dsp_settings_for_mix_rate(
                            plan.dsp_settings,
                            plan.spatial_file_path.as_deref(),
                            plan.shared.mix_format.sample_rate,
                        ) {
                            Ok(settings) => settings,
                            Err(err) => {
                                echo_native_log::warn(format!(
                                    "audio source DSP preparation failed: seq={seq}, error={err}"
                                ));
                                let interrupt_for_command = interrupt.clone();
                                let was_playing = plan.was_playing;
                                let _ =
                                    call_core_command("finish-load-dsp-error", move |runtime| {
                                        if !runtime.clear_source_open_if_current(
                                            open_request_seq,
                                            &interrupt_for_command,
                                        ) {
                                            return Ok(());
                                        }
                                        set_runtime_core_state(
                                            runtime,
                                            if was_playing {
                                                PlaybackCoreState::Playing
                                            } else {
                                                PlaybackCoreState::Paused
                                            },
                                            "load-prepare-failed",
                                        );
                                        Ok(())
                                    });
                                return Err(napi::Error::from_reason(err));
                            }
                        };
                        let interrupt_for_commit = interrupt.clone();
                        let shared_for_validation = plan.shared.clone();
                        let valid =
                            call_core_command("validate-load-before-fade", move |runtime| {
                                Ok(runtime.source_open_is_current(
                                    open_request_seq,
                                    &interrupt_for_commit,
                                ) && runtime.latest_load_seq == plan.request_seq
                                    && runtime.session.as_ref().is_some_and(|session| {
                                        Arc::ptr_eq(&session.shared, &shared_for_validation)
                                    }))
                            })?;
                        if !valid {
                            return Ok(());
                        }

                        // Keep the old decoder and output live while the replacement opens. Once
                        // the new decoder is ready, ramp the old signal to zero for at least one
                        // normal device callback before clearing its queues.
                        if plan.was_playing {
                            plan.shared.set_volume(0.0);
                            thread::sleep(Duration::from_millis(TRANSPORT_FADE_OUT_MS));
                        }

                        let interrupt_for_commit = interrupt.clone();
                        let shared_after_commit = plan.shared.clone();
                        let committed = call_core_command("commit-load", move |runtime| {
                            if !runtime
                                .source_open_is_current(open_request_seq, &interrupt_for_commit)
                            {
                                return Ok(false);
                            }
                            runtime.clear_source_open_if_current(
                                open_request_seq,
                                &interrupt_for_commit,
                            );
                            let Some(session) = runtime.session.as_mut() else {
                                return Ok(false);
                            };
                            if !Arc::ptr_eq(&session.shared, &plan.shared)
                                || runtime.latest_load_seq != plan.request_seq
                            {
                                return Ok(false);
                            }
                            session.shared.paused.store(true, Ordering::Release);
                            session.shared.request_decode_stop();
                            session.stop_decode_background("load-replace");
                            let generation = session
                                .shared
                                .reset_for_decode_resume(start_position, &dsp_settings);
                            session
                                .shared
                                .set_source_sample_format(source_sample_format);
                            session
                                .shared
                                .set_preferred_output_sample_format(preferred_output_sample_format);
                            session.shared.bind_interrupt(decoder.decoder_interrupt());
                            session.shared.set_track_seq(seq);
                            let (decode_thread, decode_commands) = decoder::spawn_decode_worker(
                                decoder,
                                session.shared.clone(),
                                generation,
                            )
                            .map_err(napi::Error::from_reason)?;
                            session.decode_thread = Some(decode_thread);
                            session.decode_commands = Some(decode_commands);
                            // Restore the user's target while paused. reset_for_decode_resume
                            // publishes applied gain 0, so either plain play or a user fade starts
                            // the replacement source without a full-volume first sample.
                            session.shared.set_volume(user_volume());
                            session.shared.paused.store(true, Ordering::Release);
                            runtime.current_url = Some(url.clone());
                            runtime.current_audio_stream_ordinal = audio_stream;
                            runtime.current_seq = seq;
                            runtime.embedded_metadata = Some(embedded_metadata);
                            runtime.state.duration = duration;
                            runtime.state.time_pos = start_position;
                            runtime.state.playing = false;
                            runtime.state.paused = true;
                            update_runtime_audio_graph(runtime);
                            set_runtime_core_state(
                                runtime,
                                PlaybackCoreState::Paused,
                                "load-complete",
                            );
                            emit_runtime_events(
                                runtime,
                                vec![
                                    PlayerEvent::duration_change(duration),
                                    PlayerEvent::file_loaded_at(url.clone(), seq, start_position)
                                        .with_capabilities(source_capabilities),
                                    PlayerEvent::state_change(runtime.state.clone()),
                                ],
                            );
                            schedule_idle_output_release_for_runtime(runtime);
                            Ok(true)
                        })?;
                        if !committed
                            && Arc::ptr_eq(
                                &current_shared().unwrap_or_else(|| shared_after_commit.clone()),
                                &shared_after_commit,
                            )
                        {
                            shared_after_commit.set_volume(user_volume());
                        }
                        Ok(())
                    }
                    Err(err) => {
                        echo_native_log::warn(format!(
                            "audio source open failed: seq={seq}, stream={}, error={err}",
                            audio_stream
                                .map(|stream| stream.to_string())
                                .unwrap_or_else(|| "-".to_string())
                        ));
                        let interrupt_for_error = interrupt.clone();
                        let current =
                            call_core_command("finish-load-open-error", move |runtime| {
                                if !runtime
                                    .source_open_is_current(open_request_seq, &interrupt_for_error)
                                {
                                    return Ok(false);
                                }
                                runtime.clear_source_open_if_current(
                                    open_request_seq,
                                    &interrupt_for_error,
                                );
                                let matches_current_plan =
                                    runtime.session.as_ref().is_some_and(|session| {
                                        Arc::ptr_eq(&session.shared, &plan.shared)
                                    });
                                if !matches_current_plan
                                    || runtime.latest_load_seq != plan.request_seq
                                {
                                    return Ok(false);
                                }
                                // The old session was intentionally kept alive while the new
                                // decoder opened. An open failure must not turn that healthy
                                // session into silence; restore its logical state and let the
                                // renderer decide whether to try another candidate.
                                set_runtime_core_state(
                                    runtime,
                                    if plan.was_playing {
                                        PlaybackCoreState::Playing
                                    } else {
                                        PlaybackCoreState::Paused
                                    },
                                    "load-open-failed",
                                );
                                emit_runtime_event(
                                    runtime,
                                    PlayerEvent::state_change(runtime.state.clone()),
                                );
                                Ok(true)
                            })?;
                        if current {
                            Err(napi::Error::from_reason(err))
                        } else {
                            Ok(())
                        }
                    }
                }
            }
        }
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

#[napi]
pub fn begin_source_change() -> napi::Result<()> {
    invalidate_seek_requests();
    invalidate_source_open_requests();
    cancel_runtime_fade();
    call_core_command("begin-source-change", |runtime| {
        runtime.cancel_idle_output_release();
        runtime.cancel_pending_source_open();
        runtime.cancel_pending_seek_restart();
        runtime.cancel_pending_gapless_prepare();
        retire_prepared_next_background(runtime.prepared_next.take(), "source-change");
        runtime.armed_transition_request = None;
        runtime.seek_restore_paused = None;
        if let Some(session) = runtime.session.as_mut() {
            session.shared.paused.store(true, Ordering::Release);
            session.shared.request_decode_stop();
            session.stop_decode_background("source-change");
            // Invalidate in-flight decode/filter writes and discard both PCM queues.
            // Keep the output session open so rapid skips don't churn the audio device.
            session
                .shared
                .reset_for_decode_resume(0.0, &runtime.dsp_settings);
            session.shared.request_decode_stop();
        }
        runtime.current_url = None;
        runtime.state.playing = false;
        runtime.state.paused = true;
        runtime.state.time_pos = 0.0;
        runtime.state.duration = 0.0;
        set_runtime_core_state(runtime, PlaybackCoreState::Loading, "source-change");
        Ok(())
    })
}

#[napi]
pub fn load_file(
    url: String,
    seq: Option<f64>,
    start_position: Option<f64>,
) -> AsyncTask<LoadFileTask> {
    cancel_lane_attachment_for_transport();
    invalidate_seek_requests();
    cancel_runtime_fade();
    AsyncTask::new(LoadFileTask {
        auxiliaries: Vec::new(),
        url,
        seq: seq.unwrap_or(0.0).max(0.0) as u64,
        start_position: normalize_load_start_position(start_position),
        audio_stream_ordinal: None,
        open_request_seq: next_source_open_request_seq(),
        interrupt: Arc::new(AtomicBool::new(false)),
    })
}

#[napi]
pub fn load_mkv_track(
    url: String,
    track_id: i64,
    seq: Option<f64>,
    start_position: Option<f64>,
) -> AsyncTask<LoadFileTask> {
    cancel_lane_attachment_for_transport();
    invalidate_seek_requests();
    cancel_runtime_fade();
    AsyncTask::new(LoadFileTask {
        auxiliaries: Vec::new(),
        url,
        seq: seq.unwrap_or(0.0).max(0.0) as u64,
        start_position: normalize_load_start_position(start_position),
        audio_stream_ordinal: audio_stream_ordinal_from_track_id(track_id),
        open_request_seq: next_source_open_request_seq(),
        interrupt: Arc::new(AtomicBool::new(false)),
    })
}

/// 把前端传入的初始恢复位置归一为有限且非负的秒数。
fn normalize_load_start_position(value: Option<f64>) -> f64 {
    value
        .filter(|position| position.is_finite())
        .map(|position| position.max(0.0))
        .unwrap_or(0.0)
}

#[napi]
pub fn switch_source(
    url: String,
    track_id: Option<i64>,
    seq: Option<f64>,
) -> AsyncTask<SwitchSourceTask> {
    cancel_lane_attachment_for_transport();
    invalidate_seek_requests();
    AsyncTask::new(SwitchSourceTask {
        url,
        seq: seq.unwrap_or(0.0).max(0.0) as u64,
        audio_stream_ordinal: track_id.and_then(audio_stream_ordinal_from_track_id),
        open_request_seq: next_source_open_request_seq(),
        interrupt: Arc::new(AtomicBool::new(false)),
    })
}

pub struct PrepareNextSourceTask {
    url: String,
    seq: u64,
    audio_stream_ordinal: Option<usize>,
    pending_prepare: Option<(Arc<SharedAudio>, u64)>,
    interrupt: Arc<PreparationCancellation>,
    normalization_gain_db: f32,
    /// 三路混音会话下下一首的人声/伴奏分轨地址（人声在前、伴奏在后）。
    aux_urls: Vec<String>,
    /// 与分轨地址逐项对应的音轨编号；0 表示默认音轨。
    aux_track_ids: Option<Vec<u32>>,
    /// 每条分轨按主地址、备用地址排列的候选，保留同容器不同音轨槽位。
    aux_candidate_urls: Option<Vec<Vec<String>>>,
}

pub struct CommitPreparedNextSourceTask {
    transition_ms: f64,
}

struct GaplessPrepareGuard {
    shared: Arc<SharedAudio>,
    epoch: u64,
    interrupt: Arc<PreparationCancellation>,
}

impl Drop for GaplessPrepareGuard {
    fn drop(&mut self) {
        self.shared.finish_gapless_prepare(self.epoch);
        let epoch = self.epoch;
        let interrupt = self.interrupt.clone();
        dispatch_core_command(
            "finish-gapless-prepare",
            Box::new(move |runtime| {
                if runtime.gapless_prepare_interrupt.as_ref().is_some_and(
                    |(current_epoch, current_interrupt)| {
                        *current_epoch == epoch && Arc::ptr_eq(current_interrupt, &interrupt)
                    },
                ) {
                    runtime.gapless_prepare_interrupt = None;
                }
            }),
        );
    }
}

impl Drop for PrepareNextSourceTask {
    fn drop(&mut self) {
        if let Some((shared, epoch)) = self.pending_prepare.take() {
            shared.finish_gapless_prepare(epoch);
        }
    }
}

impl Task for PrepareNextSourceTask {
    type Output = bool;
    type JsValue = bool;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let Some((pending_shared, request_id)) = self.pending_prepare.take() else {
            return Ok(false);
        };
        let _pending = GaplessPrepareGuard {
            shared: pending_shared.clone(),
            epoch: request_id,
            interrupt: self.interrupt.clone(),
        };
        if !pending_shared.gapless_prepare_request_is_current(request_id) {
            return Ok(false);
        }
        let aux_sources = match multitrack::lane_sources_with_candidates(
            &self.aux_urls,
            self.aux_track_ids.as_deref(),
            self.aux_candidate_urls.as_deref(),
        ) {
            Ok(sources) => sources,
            Err(error) => {
                emit_event(PlayerEvent::log("warn", error));
                return Ok(false);
            }
        };
        let (sample_rate, current_seq, shared, config) =
            call_core_command("snapshot-next-source-preparation", |runtime| {
                let Some(session) = runtime.session.as_ref() else {
                    return Ok(None);
                };
                Ok(Some((
                    session.shared.mix_format.sample_rate,
                    runtime.current_seq,
                    session.shared.clone(),
                    runtime.config.clone(),
                )))
            })?
            .ok_or_else(|| napi::Error::from_reason("no active audio session".to_string()))?;

        if config.gapless_audio == GaplessAudioPolicy::No {
            return Ok(false);
        }

        // Song transitions: analyse both tracks and decide the cue points now, while the
        // current track still has plenty of time left.
        let (current_url, current_ordinal, current_gain_db, current_duration_secs) =
            call_core_command("snapshot-transition-context", |runtime| {
                Ok((
                    runtime.current_url.clone(),
                    runtime.current_audio_stream_ordinal,
                    runtime.dsp_settings.normalization_gain_db,
                    runtime.state.duration,
                ))
            })?;
        let preparation_started = Instant::now();
        emit_event(PlayerEvent::log(
            "info",
            format!("next source preparation started: request={request_id}"),
        ));
        let audio = match prepare_transition_audio(
            sample_rate,
            PreparedTransitionInputs {
                next_url: &self.url,
                next_audio_stream_ordinal: self.audio_stream_ordinal,
                current_url: current_url.as_deref(),
                current_audio_stream_ordinal: current_ordinal,
                current_duration_secs: Some(current_duration_secs)
                    .filter(|duration| duration.is_finite() && *duration > 0.0),
                config: &config,
                interrupt: &self.interrupt,
            },
        ) {
            Ok(audio) => audio,
            Err(err) => {
                if self.interrupt.is_cancelled() {
                    emit_event(PlayerEvent::log(
                        "info",
                        format!("next source preparation cancelled: {err}"),
                    ));
                    return Ok(false);
                }
                emit_event(PlayerEvent::log(
                    "warn",
                    format!("next source preparation failed; skipping prepared hand-off: {err}"),
                ));
                return Ok(false);
            }
        };
        let decoder = audio.decoder;
        let predecoded = audio.predecoded;
        let transition = audio.plan;
        let duration = decoder.duration_secs();
        let preferred_output_sample_format =
            config.resolve_output_sample_format(decoder.source_sample_format());
        // 三路混音会话：为下一首准备人声/伴奏分轨，入点与主轨过渡入点一致。
        // 通道自身的响度归一化直接设为下一首的增益，过渡后无需再改写。
        let lane_aux = if shared.lanes.get().is_some() && !self.aux_urls.is_empty() {
            let b_start = transition
                .as_ref()
                .map_or(0.0, |plan| plan.b_start_secs)
                .max(0.0);
            let urls = aux_sources;
            if urls.is_empty() {
                None
            } else {
                match multitrack::prepare_transition_aux(
                    &shared,
                    urls,
                    &config,
                    b_start,
                    &self.interrupt,
                    self.normalization_gain_db,
                ) {
                    Ok(aux) => Some(aux),
                    Err(err) => {
                        if self.interrupt.is_cancelled() {
                            emit_event(PlayerEvent::log(
                                "info",
                                format!("next source preparation cancelled: {err}"),
                            ));
                            return Ok(false);
                        }
                        emit_event(PlayerEvent::log(
                            "warn",
                            format!(
                                "transition stem lanes unavailable; skipping stem mix in transition: {err}"
                            ),
                        ));
                        return Ok(false);
                    }
                }
            }
        } else {
            None
        };
        // 三路混音会话必须带齐下一首分轨，否则 A 组衰减时缺少 B 组分轨可混。
        if shared.lanes.get().is_some() && lane_aux.is_none() {
            emit_event(PlayerEvent::log(
                "warn",
                "transition skipped: multi-source session without next stem lanes".to_string(),
            ));
            return Ok(false);
        }
        // 渲染层要求三路混音过渡但当前会话并非多路会话：拒绝准备，交由渲染层完整重载。
        if !self.aux_urls.is_empty() && shared.lanes.get().is_none() {
            emit_event(PlayerEvent::log(
                "warn",
                "transition skipped: stem mix requested without multi-source session".to_string(),
            ));
            return Ok(false);
        }
        let mut prepared = Some(PreparedNextSource {
            decoder,
            predecoded,
            url: self.url.clone(),
            audio_stream_ordinal: self.audio_stream_ordinal,
            seq: self.seq,
            duration,
            preferred_output_sample_format,
            normalization_gain_db: self.normalization_gain_db,
            transition,
            current_normalization_gain_db: current_gain_db,
            request_id,
            lane_aux,
        });

        let url_for_log = self.url.clone();
        call_core_command("commit-next-source-preparation", move |runtime| {
            let still_current = runtime.session.as_ref().is_some_and(|session| {
                Arc::ptr_eq(&session.shared, &shared)
                    && runtime.current_seq == current_seq
                    && session
                        .shared
                        .gapless_prepare_request_is_current(request_id)
            });
            if !still_current {
                retire_prepared_next_background(prepared.take(), "prepare-next-stale");
                return Ok(false);
            }
            let prepared = prepared.take().ok_or_else(|| {
                napi::Error::from_reason("prepared next source already committed".to_string())
            })?;
            runtime.gapless_prepare_interrupt = None;
            let has_transition = prepared.transition.is_some();
            let predecoded_chunks = prepared.predecoded.len();
            if has_transition {
                // Hand the prepared source to the decode worker: it owns the cut point.
                if !arm_prepared_transition(runtime, prepared) {
                    return Ok(false);
                }
            } else {
                let previous = runtime.prepared_next.replace(prepared);
                retire_prepared_next_background(previous, "prepare-next-replaced");
            }
            emit_runtime_event(
                runtime,
                PlayerEvent::log(
                    "info",
                    format!(
                        "gapless prepared next source: url='{}', predecoded_chunks={}, transition={}, request={}, elapsed_ms={}",
                        url_for_log, predecoded_chunks, has_transition, request_id,
                        preparation_started.elapsed().as_millis()
                    ),
                ),
            );
            Ok(true)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Move a prepared source with a transition plan into the decode worker. The worker keeps
/// it until the outgoing track reaches the cut point (or a manual skip starts it).
fn arm_prepared_transition(runtime: &mut PlayerRuntime, prepared: PreparedNextSource) -> bool {
    let Some(session) = runtime.session.as_ref() else {
        retire_prepared_next_background(Some(prepared), "arm-no-session");
        return false;
    };
    let Some(commands) = session.decode_commands.as_ref() else {
        retire_prepared_next_background(Some(prepared), "arm-no-decoder");
        return false;
    };
    let Some(plan) = prepared.transition.clone() else {
        return false;
    };
    let generation = session.shared.current_decode_generation();
    let mut info = TrackSwitchInfo::new(
        prepared.url.clone(),
        prepared.audio_stream_ordinal,
        prepared.seq,
        prepared.duration,
    );
    info.embedded_metadata = Some(prepared.decoder.embedded_metadata());
    info.capabilities = Some(prepared.decoder.capabilities());
    let mut prepared = prepared;
    let lane_aux = prepared.lane_aux.take();
    let mut armed = armed_transition_from_prepared(
        plan,
        prepared.decoder,
        prepared.predecoded,
        info,
        prepared.preferred_output_sample_format,
        prepared.current_normalization_gain_db,
        prepared.normalization_gain_db,
        prepared.request_id,
        runtime.current_seq,
    );
    armed.lane_aux = lane_aux;
    let request_id = prepared.request_id;
    match commands.try_send(decoder::DecodeCommand::ArmTransition {
        armed: Box::new(armed),
        generation,
    }) {
        Ok(()) => {
            runtime.armed_transition_request = Some(request_id);
            // The prepared slot stays empty: the decoder owns the source now. Keep a marker
            // so the renderer's "prepared" bookkeeping (clear/cancel) still reaches it.
            true
        }
        Err(err) => {
            emit_runtime_event(
                runtime,
                PlayerEvent::log("warn", format!("failed to arm song transition: {err}")),
            );
            false
        }
    }
}

/// Tell the decode worker to forget an armed transition (queue changed / prepare cleared).
fn disarm_transition(runtime: &mut PlayerRuntime, reason: &'static str) {
    let Some(request_id) = runtime.armed_transition_request.take() else {
        return;
    };
    if let Some(commands) = runtime
        .session
        .as_ref()
        .and_then(|session| session.decode_commands.as_ref())
    {
        let _ = commands.try_send(decoder::DecodeCommand::DisarmTransition {
            request_id: Some(request_id),
            reset_position_secs: None,
        });
    }
    let _ = reason;
}

impl Task for CommitPreparedNextSourceTask {
    type Output = bool;
    type JsValue = bool;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let transition_ms = if self.transition_ms.is_finite() {
            self.transition_ms.clamp(0.0, 100.0)
        } else {
            15.0
        };
        // An armed transition (fade / automix) starts immediately on a manual skip; the
        // decoder blends from the current position instead of cutting.
        let armed = call_core_command("commit-armed-transition", |runtime| {
            let Some(request_id) = runtime.armed_transition_request else {
                return Ok(None);
            };
            let Some(session) = runtime.session.as_ref() else {
                return Ok(None);
            };
            let Some(commands) = session.decode_commands.as_ref().cloned() else {
                return Ok(None);
            };
            let was_playing = runtime.state.playing && !runtime.state.paused;
            Ok(Some((
                request_id,
                commands,
                session.shared.clone(),
                runtime.dsp_settings.clone(),
                was_playing,
            )))
        })?;
        if let Some((_request_id, commands, shared, dsp_settings, was_playing)) = armed {
            // Fade the audible tail out over one transport fade so the cut at the audible
            // position cannot click, then drop the decode/output look-ahead so the blend
            // starts where the listener is (not seconds later). The reset also wakes a
            // worker blocked on a full queue (paused playback) and publishes a fresh
            // generation for the mixed audio.
            if was_playing {
                shared.set_volume(0.0);
                thread::sleep(Duration::from_millis(TRANSPORT_FADE_OUT_MS));
            }
            let resume_position_secs = shared.position_secs();
            shared.paused.store(true, Ordering::Release);
            let generation = shared.reset_for_decode_resume(resume_position_secs, &dsp_settings);
            shared.set_volume(user_volume());
            let max_overlap_secs = if was_playing {
                transition::decide::MANUAL_MAX_OVERLAP_SECS
            } else {
                0.0
            };
            let (reply_tx, reply_rx) = sync_channel(1);
            if commands
                .send(decoder::DecodeCommand::StartTransition {
                    max_overlap_secs,
                    resume_position_secs,
                    generation,
                    reply: reply_tx,
                })
                .is_ok()
            {
                match reply_rx.recv_timeout(Duration::from_secs(15)) {
                    Ok(Ok(())) => {
                        let resume_shared = shared.clone();
                        call_core_command_blocking(
                            "commit-armed-transition-started",
                            move |runtime| {
                                runtime.armed_transition_request = None;
                                runtime.cancel_idle_output_release();
                                let matches_session =
                                    runtime.session.as_ref().is_some_and(|session| {
                                        Arc::ptr_eq(&session.shared, &resume_shared)
                                    });
                                if !matches_session {
                                    return Ok(());
                                }
                                let needs_output_restart =
                                    runtime.session.as_ref().is_some_and(output_needs_restart);
                                if needs_output_restart {
                                    let config = runtime.config.clone();
                                    restart_output_for_runtime(runtime, config, false)?;
                                    runtime.cancel_idle_output_release();
                                }
                                if let Some(session) = runtime.session.as_ref() {
                                    mark_prepared_switch_resumed(
                                        &session.shared,
                                        &mut runtime.state,
                                    );
                                }
                                set_runtime_core_state(
                                    runtime,
                                    PlaybackCoreState::Playing,
                                    "prepared-transition-resume",
                                );
                                emit_runtime_event(
                                    runtime,
                                    PlayerEvent::state_change(runtime.state.clone()),
                                );
                                Ok(())
                            },
                        )?;
                        return Ok(true);
                    }
                    Ok(Err(err)) => {
                        emit_event(PlayerEvent::log(
                            "warn",
                            format!("armed transition could not start: {err}"),
                        ));
                    }
                    Err(_) => {
                        emit_event(PlayerEvent::log(
                            "warn",
                            "armed transition start timed out".to_string(),
                        ));
                    }
                }
            }
            call_core_command("commit-armed-transition-failed", move |runtime| {
                runtime.armed_transition_request = None;
                // Resume the outgoing track where it was so the fallback load does not
                // leave playback paused.
                if let Some(session) = runtime.session.as_ref() {
                    if Arc::ptr_eq(&session.shared, &shared) {
                        session.shared.paused.store(!was_playing, Ordering::Release);
                    }
                }
                Ok(())
            })?;
            return Ok(false);
        }

        let plan = call_core_command("commit-prepared-next-plan", |runtime| {
            let Some(next) = runtime.prepared_next.take() else {
                return Ok(None);
            };
            let Some(session) = runtime.session.as_ref() else {
                retire_prepared_next_background(Some(next), "manual-commit-no-session");
                return Ok(None);
            };
            let Some(commands) = session.decode_commands.as_ref().cloned() else {
                retire_prepared_next_background(Some(next), "manual-commit-no-decoder");
                return Ok(None);
            };
            Ok(Some((
                next,
                commands,
                session.shared.clone(),
                runtime.state.playing && !runtime.state.paused,
                session.shared.current_decode_generation(),
                session.shared.mix_format.sample_rate,
            )))
        })?;
        let Some((next, commands, shared, was_playing, generation, sample_rate)) = plan else {
            return Ok(false);
        };
        let transition_fade_frames =
            ((f64::from(sample_rate) * transition_ms / 1_000.0).round() as usize).max(1);
        let (reply_tx, reply_rx) = sync_channel(1);
        let mut info =
            TrackSwitchInfo::new(next.url, next.audio_stream_ordinal, next.seq, next.duration);
        info.embedded_metadata = Some(next.decoder.embedded_metadata());
        info.capabilities = Some(next.decoder.capabilities());
        // A manual skip should not wait for the old decoder/output queues to drain. Fade the
        // currently audible tail first; SwitchTrack then resets those queues and starts the
        // already-open decoder in the same output session.
        if was_playing {
            shared.set_volume(0.0);
            thread::sleep(Duration::from_millis(
                (transition_ms.ceil() as u64).max(TRANSPORT_FADE_OUT_MS),
            ));
        }
        if !shared.is_decode_generation_current(generation) {
            return Err(napi::Error::from_reason(
                "prepared track switch superseded".to_string(),
            ));
        }
        // 暂停时旧解码器可能阻塞在满队列，必须先发布新代次并清空积压，
        // 让它退出旧 push 等待后接收 SwitchTrack；不能把唯一的重置放在命令处理器里。
        shared.paused.store(true, Ordering::Release);
        let generation = shared.reset_for_decode_resume(0.0, &shared.dsp_settings());
        let send_result = commands.send(decoder::DecodeCommand::SwitchTrack {
            decoder: Box::new(next.decoder),
            predecoded: next.predecoded,
            lane_aux: next.lane_aux,
            info,
            preferred_output_sample_format: next.preferred_output_sample_format,
            normalization_gain_db: next.normalization_gain_db,
            transition_fade_frames,
            generation,
            reply: reply_tx,
        });
        if send_result.is_err() {
            shared.set_volume(user_volume());
            return Err(napi::Error::from_reason(
                "active decoder stopped".to_string(),
            ));
        }
        let switch_result = reply_rx.recv_timeout(Duration::from_secs(15));
        shared.set_volume(user_volume());
        switch_result
            .map_err(|_| napi::Error::from_reason("prepared track switch timed out".to_string()))?
            .map_err(napi::Error::from_reason)?;
        {
            // 装载期间暂停过输出；成功后统一恢复，并校验会话未被新请求替换。
            let resume_shared = shared.clone();
            call_core_command_blocking("resume-prepared-track-switch", move |runtime| {
                runtime.cancel_idle_output_release();
                let matches_session = runtime
                    .session
                    .as_ref()
                    .is_some_and(|session| Arc::ptr_eq(&session.shared, &resume_shared));
                if !matches_session {
                    return Err(napi::Error::from_reason(
                        "audio session changed while committing prepared track".to_string(),
                    ));
                }
                let needs_output_restart =
                    runtime.session.as_ref().is_some_and(output_needs_restart);
                if needs_output_restart {
                    let config = runtime.config.clone();
                    restart_output_for_runtime(runtime, config, false)?;
                    runtime.cancel_idle_output_release();
                }
                let session = runtime.session.as_ref().ok_or_else(|| {
                    napi::Error::from_reason(
                        "audio session ended while resuming prepared track".to_string(),
                    )
                })?;
                mark_prepared_switch_resumed(&session.shared, &mut runtime.state);
                set_runtime_core_state(
                    runtime,
                    PlaybackCoreState::Playing,
                    "prepared-track-switch-resume",
                );
                emit_runtime_event(runtime, PlayerEvent::state_change(runtime.state.clone()));
                Ok(())
            })?;
        }
        Ok(true)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

fn mark_prepared_switch_resumed(shared: &SharedAudio, state: &mut PlayerState) {
    shared.paused.store(false, Ordering::Release);
    state.playing = true;
    state.paused = false;
}

fn predecode_gapless_head(
    decoder: &mut decoder::DecoderData,
    mix_sample_rate: u32,
) -> Result<Vec<shared::DecodedAudioChunk>, String> {
    let target_frames = ((mix_sample_rate.max(1) as f64) * GAPLESS_PREDECODE_SECS) as usize;
    let mut frames = 0usize;
    let mut chunks = Vec::new();
    while frames < target_frames {
        let Some(chunk) = decoder.decode_next_chunk()? else {
            break;
        };
        frames = frames.saturating_add(chunk.estimated_mix_frames(mix_sample_rate));
        chunks.push(chunk);
    }
    Ok(chunks)
}

#[napi]
pub fn begin_next_source_preparation() -> napi::Result<f64> {
    call_core_command("begin-next-source-preparation", |runtime| {
        runtime.cancel_pending_gapless_prepare();
        retire_prepared_next_background(runtime.prepared_next.take(), "prepare-next-begin");
        disarm_transition(runtime, "prepare-next-begin");
        let Some(session) = runtime.session.as_ref() else {
            return Ok(0.0);
        };
        Ok(session.shared.begin_gapless_prepare() as f64)
    })
}

#[napi]
pub fn cancel_next_source_preparation(request_id: f64) -> napi::Result<bool> {
    let request_id = request_id.max(0.0) as u64;
    call_core_command("cancel-next-source-preparation", move |runtime| {
        if runtime
            .gapless_prepare_interrupt
            .as_ref()
            .is_some_and(|(epoch, _)| *epoch == request_id)
        {
            if let Some((_, interrupt)) = runtime.gapless_prepare_interrupt.take() {
                interrupt.cancel();
            }
        }
        let Some(session) = runtime.session.as_ref() else {
            return Ok(false);
        };
        let cancelled = session.shared.cancel_gapless_prepare(request_id);
        if cancelled
            || runtime
                .prepared_next
                .as_ref()
                .is_some_and(|source| source.request_id == request_id)
        {
            retire_prepared_next_background(runtime.prepared_next.take(), "prepare-next-cancel");
        }
        if runtime.armed_transition_request == Some(request_id) {
            disarm_transition(runtime, "prepare-next-cancel");
        }
        Ok(cancelled)
    })
}

#[napi]
pub fn prepare_next_source(
    url: String,
    track_id: Option<i64>,
    seq: Option<f64>,
    request_id: f64,
    normalization_gain_db: Option<f64>,
    aux_urls: Option<Vec<String>>,
    aux_track_ids: Option<Vec<u32>>,
    aux_candidate_urls: Option<Vec<Vec<String>>>,
) -> AsyncTask<PrepareNextSourceTask> {
    let request_id = request_id.max(0.0) as u64;
    let interrupt = Arc::new(PreparationCancellation::default());
    let interrupt_for_command = interrupt.clone();
    let pending_prepare = call_core_command("register-next-source-preparation", move |runtime| {
        let pending = runtime
            .session
            .as_ref()
            .filter(|session| {
                session
                    .shared
                    .gapless_prepare_request_is_current(request_id)
            })
            .map(|session| (session.shared.clone(), request_id));
        if pending.is_some() {
            runtime.gapless_prepare_interrupt = Some((request_id, interrupt_for_command.clone()));
        }
        Ok(pending)
    })
    .ok()
    .flatten();
    AsyncTask::new(PrepareNextSourceTask {
        url,
        seq: seq.unwrap_or(0.0).max(0.0) as u64,
        audio_stream_ordinal: track_id.and_then(audio_stream_ordinal_from_track_id),
        pending_prepare,
        interrupt,
        normalization_gain_db: normalization_gain_db.unwrap_or(0.0) as f32,
        aux_urls: aux_urls.unwrap_or_default(),
        aux_track_ids,
        aux_candidate_urls,
    })
}

#[napi]
pub fn commit_prepared_next_source(
    transition_ms: Option<f64>,
) -> AsyncTask<CommitPreparedNextSourceTask> {
    AsyncTask::new(CommitPreparedNextSourceTask {
        transition_ms: transition_ms.unwrap_or(15.0),
    })
}

#[napi]
pub fn clear_prepared_next_source() -> napi::Result<()> {
    call_core_command("clear-prepared-next-source", |runtime| {
        runtime.cancel_pending_gapless_prepare();
        retire_prepared_next_background(runtime.prepared_next.take(), "prepare-next-clear");
        disarm_transition(runtime, "prepare-next-clear");
        Ok(())
    })
}

pub struct GetTrackListTask {
    url: Option<String>,
    config: PlayerConfig,
}

impl Task for GetTrackListTask {
    type Output = Vec<TrackInfo>;
    type JsValue = Vec<TrackInfo>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let stream_options = self.config.stream_options();
        Ok(self
            .url
            .as_deref()
            .map(|url| list_tracks_for_url(url, &stream_options))
            .unwrap_or_default())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_track_list(url: Option<String>) -> AsyncTask<GetTrackListTask> {
    let (url, config) = RUNTIME
        .lock()
        .ok()
        .and_then(|runtime| {
            runtime.as_ref().map(|runtime| {
                (
                    url.clone().or_else(|| runtime.current_url.clone()),
                    runtime.config.clone(),
                )
            })
        })
        .unwrap_or_else(|| (url, PlayerConfig::default()));
    AsyncTask::new(GetTrackListTask { url, config })
}

pub struct PlayTask {
    source_request_seq: u64,
}

impl Task for PlayTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let source_request_seq = self.source_request_seq;
        call_core_command_blocking("play", move |runtime| {
            if !is_latest_source_open_request_seq(source_request_seq) {
                return Ok(());
            }
            resume_runtime_playback(runtime, false)
        })
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

fn resume_runtime_playback(runtime: &mut PlayerRuntime, fade_in: bool) -> napi::Result<()> {
    resume_runtime_playback_with_release_wait(runtime, fade_in, false)
}

/// `wait_for_release`：刚退役了共享输出、即将打开独占流时，让输出重启显式
/// 等待音频服务释放声卡（Linux 独占），避免校验撞上端点拆除窗口。
fn resume_runtime_playback_with_release_wait(
    runtime: &mut PlayerRuntime,
    fade_in: bool,
    wait_for_release: bool,
) -> napi::Result<()> {
    if runtime.current_url.is_none() || runtime.source_open_interrupt.is_some() {
        return Err(napi::Error::from_reason(
            "no audio source loaded".to_string(),
        ));
    }
    runtime.cancel_idle_output_release();
    let Some(session) = runtime.session.as_ref() else {
        return Err(napi::Error::from_reason(
            "no audio source loaded".to_string(),
        ));
    };
    let output_needs_restart = output_needs_restart(session);
    if output_needs_restart {
        let config = runtime.config.clone();
        restart_output_for_runtime_with_release_wait(runtime, config, false, wait_for_release)?;
        runtime.cancel_idle_output_release();
    }
    let Some(session) = runtime.session.as_ref() else {
        return Err(napi::Error::from_reason(
            "audio session ended while resuming output".to_string(),
        ));
    };
    if fade_in {
        session.shared.set_volume(0.0);
        session.shared.store_applied_output_gain(0.0);
    }
    session.shared.paused.store(false, Ordering::Release);
    runtime.state.playing = true;
    runtime.state.paused = false;
    set_runtime_core_state(
        runtime,
        PlaybackCoreState::Playing,
        if fade_in { "fade-play" } else { "play" },
    );
    emit_runtime_event(runtime, PlayerEvent::state_change(runtime.state.clone()));
    Ok(())
}

#[napi]
pub fn play() -> AsyncTask<PlayTask> {
    AsyncTask::new(PlayTask {
        source_request_seq: LATEST_SOURCE_OPEN_REQUEST_SEQ.load(Ordering::Acquire),
    })
}

#[napi]
pub fn pause() -> napi::Result<()> {
    cancel_runtime_fade();
    call_core_command("pause", |runtime| {
        if let Some(session) = runtime.session.as_ref() {
            session.shared.paused.store(true, Ordering::Release);
        }
        runtime.state.playing = false;
        runtime.state.paused = true;
        set_runtime_core_state(runtime, PlaybackCoreState::Paused, "pause");
        emit_runtime_event(runtime, PlayerEvent::state_change(runtime.state.clone()));
        schedule_idle_output_release_for_runtime(runtime);
        Ok(())
    })
}

#[napi]
pub fn stop() -> napi::Result<()> {
    cancel_runtime_fade();
    invalidate_seek_requests();
    invalidate_source_open_requests();
    call_core_command("stop", |runtime| {
        runtime.stop_session();
        runtime.state.time_pos = 0.0;
        update_runtime_audio_graph(runtime);
        set_runtime_core_state(runtime, PlaybackCoreState::Idle, "stop");
        emit_runtime_event(runtime, PlayerEvent::state_change(runtime.state.clone()));
        Ok(())
    })
}

/// 调整本机输出补偿增益：不取消正在进行的淡入淡出、不改变远程音量，立即原子生效。
#[napi]
pub fn set_output_gain_db(db: f64) -> bool {
    RUNTIME_READY.load(Ordering::Acquire) && OUTPUT_GAIN.set_db(db)
}

#[napi]
pub fn set_volume(volume: f64) -> napi::Result<()> {
    // Hot path for fades: apply straight to the active session's shared state
    // without touching the RUNTIME mutex, which load/seek tasks can hold for
    // long stretches. Volume is not part of PlayerRuntime state, so nothing
    // else needs the big lock. The readiness flag preserves with_runtime's
    // "player addon not initialized" contract for uninitialized/destroyed
    // runtimes; an initialized runtime without a session stays a silent no-op.
    if !RUNTIME_READY.load(Ordering::Acquire) {
        return Err(napi::Error::from_reason(
            "player addon not initialized".to_string(),
        ));
    }
    if !volume.is_finite() {
        return Err(napi::Error::from_reason(
            "volume must be finite".to_string(),
        ));
    }
    let normalized = (volume / 100.0).clamp(0.0, 1.5) as f32;
    cancel_runtime_fade();
    USER_VOLUME_BITS.store(normalized.to_bits(), Ordering::Release);
    set_session_volume(volume)
}

#[napi]
pub fn get_embedded_metadata(
    seq: f64,
    cover_cache_dir: Option<String>,
) -> AsyncTask<embedded_metadata::GetEmbeddedMetadataTask> {
    AsyncTask::new(embedded_metadata::GetEmbeddedMetadataTask {
        seq,
        cover_cache_dir,
    })
}

#[napi]
pub fn get_state() -> napi::Result<PlayerState> {
    with_runtime(|runtime| {
        if let Some(session) = runtime.session.as_ref() {
            runtime.state.time_pos = session.shared.position_secs();
        }
        Ok(runtime.state.clone())
    })
}

#[napi]
pub fn set_loop_file(loop_file: bool) -> napi::Result<()> {
    call_core_command("set-loop-file", move |runtime| {
        runtime.loop_file = loop_file;
        Ok(())
    })
}

#[cfg(test)]
mod runtime_state_tests {
    use super::*;

    #[test]
    fn seamless_source_switch_keeps_runtime_and_progress_context_in_sync() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.1,
            8.0,
            &DspSettings::default(),
        );
        let mut runtime = PlayerRuntime::new(PlayerConfig::default());
        runtime.current_seq = 10;
        shared.set_track_seq(10);
        let generation = shared.current_decode_generation();
        for seq in [11, 12, 15] {
            bind_seamless_source_context(&mut runtime, &shared, seq);
            let control =
                contextualize_runtime_event(&runtime, PlayerEvent::duration_change(120.0));
            let tick = contextualize_shared_event(&shared, PlayerEvent::time_update(42.0));
            assert_eq!(control.track_seq, Some(seq as f64));
            assert_eq!(tick.track_seq, control.track_seq);
            assert_eq!(shared.current_decode_generation(), generation);
            assert_eq!(tick.time, Some(42.0));
        }
    }

    struct SlowDrop(Arc<AtomicBool>);

    impl Drop for SlowDrop {
        fn drop(&mut self) {
            thread::sleep(Duration::from_millis(100));
            self.0.store(true, Ordering::Release);
        }
    }

    #[test]
    fn seek_completion_uses_the_latest_playback_intent() {
        let mut runtime = PlayerRuntime::new(PlayerConfig::default());
        runtime.state.paused = true;

        assert!(runtime.begin_seek_restore_paused());
        runtime.update_seek_restore_paused(false);

        assert!(!runtime.take_seek_restore_paused(0, true));
        assert!(runtime.seek_restore_paused.is_none());
    }

    #[test]
    fn stop_session_leaves_core_transition_to_the_event_emitting_caller() {
        let mut runtime = PlayerRuntime::new(PlayerConfig::default());
        runtime.core_state = PlaybackCoreState::Playing;

        runtime.stop_session();

        assert_eq!(runtime.core_state, PlaybackCoreState::Playing);
        assert!(!runtime.state.playing);
        assert!(runtime.state.paused);
    }

    #[test]
    fn superseding_source_open_interrupts_old_request_and_protects_new_slot() {
        let mut runtime = PlayerRuntime::new(PlayerConfig::default());
        let old_seq = next_source_open_request_seq();
        let old_interrupt = Arc::new(AtomicBool::new(false));
        runtime.begin_source_open(old_seq, old_interrupt.clone());

        let new_seq = next_source_open_request_seq();
        let new_interrupt = Arc::new(AtomicBool::new(false));
        runtime.begin_source_open(new_seq, new_interrupt.clone());

        assert!(old_interrupt.load(Ordering::Acquire));
        assert!(!new_interrupt.load(Ordering::Acquire));
        assert!(!runtime.clear_source_open_if_current(old_seq, &old_interrupt));
        assert!(runtime.source_open_is_current(new_seq, &new_interrupt));
        assert!(runtime.clear_source_open_if_current(new_seq, &new_interrupt));
        assert!(runtime.source_open_interrupt.is_none());
    }

    #[test]
    fn stable_core_state_transitions_update_pending_seek_intent() {
        let mut runtime = PlayerRuntime::new(PlayerConfig::default());
        runtime.state.paused = false;
        assert!(!runtime.begin_seek_restore_paused());

        set_runtime_core_state(
            &mut runtime,
            PlaybackCoreState::DeviceLost,
            "test-device-lost",
        );

        assert!(runtime.take_seek_restore_paused(0, false));
    }

    #[test]
    fn prepared_track_switch_resumes_a_paused_output() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.1,
            8.0,
            &DspSettings::default(),
        );
        let mut state = PlayerState {
            playing: false,
            paused: true,
            duration: 120.0,
            time_pos: 42.0,
        };

        mark_prepared_switch_resumed(&shared, &mut state);

        assert!(!shared.paused.load(Ordering::Acquire));
        assert!(state.playing);
        assert!(!state.paused);
    }

    #[test]
    fn prepared_next_retirement_does_not_block_the_dispatcher_caller() {
        let dropped = Arc::new(AtomicBool::new(false));
        let started = Instant::now();

        retire_value_background(
            Some(SlowDrop(dropped.clone())),
            "player-prepared-next-reaper-test".to_string(),
        );

        assert!(started.elapsed() < Duration::from_millis(50));
        let deadline = Instant::now() + Duration::from_secs(1);
        while !dropped.load(Ordering::Acquire) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(1));
        }
        assert!(dropped.load(Ordering::Acquire));
    }
}
