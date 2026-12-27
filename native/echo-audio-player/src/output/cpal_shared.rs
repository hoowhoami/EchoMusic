use crate::audio_graph::soft_limit_sample;
#[cfg(not(target_os = "windows"))]
use crate::device::{device_display_name, select_output_device_checked};
#[cfg(not(target_os = "windows"))]
use crate::events::PlayerErrorCode;
#[cfg(not(target_os = "windows"))]
use crate::events::PlayerEvent;
#[cfg(not(target_os = "windows"))]
use crate::exclusive::ExclusiveGuard;
#[cfg(not(target_os = "windows"))]
use crate::output::{
    build_output_stats, output_buffer_mode_for_frames, output_start_was_cancelled,
    OutputStartSender, OutputStopToken,
};
#[cfg(not(target_os = "windows"))]
use crate::output::{report_output_start, report_output_start_failure};
use crate::shared::SharedAudio;
#[cfg(not(target_os = "windows"))]
use cpal::traits::{DeviceTrait, StreamTrait};
#[cfg(not(target_os = "windows"))]
use cpal::{
    BufferSize, ErrorKind, OutputCallbackInfo, SampleFormat, Stream, StreamConfig,
    SupportedBufferSize,
};
use ffmpeg_audio::{sys, SwrContext};
use std::collections::VecDeque;
use std::sync::atomic::Ordering;
use std::sync::Arc;
#[cfg(not(target_os = "windows"))]
use std::thread;
#[cfg(not(target_os = "windows"))]
use std::thread::JoinHandle;
#[cfg(not(target_os = "windows"))]
use std::time::Duration;
use std::{mem, ptr};

#[cfg(not(target_os = "windows"))]
pub(crate) fn spawn_shared_output_thread(
    device_name: String,
    exclusive: bool,
    shared: Arc<SharedAudio>,
    stop: OutputStopToken,
    emit: fn(PlayerEvent),
    start_notify: Option<OutputStartSender>,
) -> JoinHandle<()> {
    #[cfg(not(target_os = "windows"))]
    {
        let mut start_notify = start_notify;

        thread::spawn(move || {
            let device = match select_output_device_checked(&device_name, exclusive) {
                Ok(device) => device,
                Err(message) => {
                    let startup_failure =
                        report_output_start_failure(&mut start_notify, message.clone());
                    stop.request_stop();
                    if !startup_failure {
                        emit(PlayerEvent::error(
                            PlayerErrorCode::OutputDeviceUnavailable,
                            message,
                        ));
                    }
                    return;
                }
            };
            let resolved_device_name =
                device_display_name(&device).unwrap_or_else(|| device_name.clone());
            let backend_name = cpal_backend_name(&device);
            let supported = match device.default_output_config() {
                Ok(config) => config,
                Err(err) => {
                    let message = format!("failed to get default output config: {err}");
                    let startup_failure =
                        report_output_start_failure(&mut start_notify, message.clone());
                    stop.request_stop();
                    if !startup_failure {
                        emit(PlayerEvent::error(PlayerErrorCode::OutputConfig, message));
                    }
                    return;
                }
            };
            let base_stream_config = supported.config();
            let requested_buffer_frames = requested_cpal_buffer_frames(
                shared.requested_output_buffer_secs(),
                &base_stream_config,
            );
            let stream_config = cpal_stream_config_with_requested_buffer(
                &device,
                supported.sample_format(),
                base_stream_config,
                shared.requested_output_buffer_secs(),
            );
            if let Some(frames) = requested_buffer_frames {
                if !matches!(stream_config.buffer_size, BufferSize::Fixed(actual) if actual == frames)
                {
                    emit(PlayerEvent::log(
                        "warn",
                        format!(
                            "fixed output buffer not supported by device, falling back to default: requested='{device_name}', resolved='{resolved_device_name}', requested_frames={frames}, requested_secs={:.3}",
                            shared.requested_output_buffer_secs()
                        ),
                    ));
                }
            }
            let output_channels = usize::from(stream_config.channels.max(1));
            let exclusive_guard = if exclusive {
                match ExclusiveGuard::acquire(&device_name) {
                    Ok(guard) => guard,
                    Err(message) => {
                        let startup_failure =
                            report_output_start_failure(&mut start_notify, message.clone());
                        stop.request_stop();
                        if !startup_failure {
                            emit(PlayerEvent::error(
                                PlayerErrorCode::OutputExclusive,
                                message,
                            ));
                        }
                        return;
                    }
                }
            } else {
                None
            };
            let stream = match build_output_stream(
                &device,
                supported.sample_format(),
                stream_config,
                output_channels,
                device_name.clone(),
                resolved_device_name.clone(),
                shared.clone(),
                stop.clone(),
                emit,
            ) {
                Ok(stream) => stream,
                Err(message) => {
                    let startup_failure =
                        report_output_start_failure(&mut start_notify, message.clone());
                    stop.request_stop();
                    if !startup_failure {
                        emit(PlayerEvent::error(PlayerErrorCode::OutputStream, message));
                    }
                    return;
                }
            };
            let buffer_estimate =
                cpal_buffer_estimate(&stream, &stream_config, supported.buffer_size());
            let device_buffer_secs =
                buffer_estimate.frames as f64 / f64::from(stream_config.sample_rate.max(1));
            let output_stats = build_output_stats(
                backend_name,
                &shared,
                stream_config.sample_rate,
                output_channels,
                format!("{:?}", supported.sample_format()),
                buffer_estimate.mode,
                buffer_estimate.frames as f64,
                device_buffer_secs,
            );
            emit(PlayerEvent::log(
                "info",
                format!(
                    "audio output opening: backend={backend_name}, requested='{device_name}', resolved='{resolved_device_name}', exclusive={exclusive}, sample_rate={}, engine_sample_rate={}, channels={}, format={:?}, buffer_mode={}, buffer_frames={}",
                    stream_config.sample_rate,
                    shared.mix_format.sample_rate,
                    output_channels,
                    supported.sample_format(),
                    output_stats.buffer_mode,
                    output_stats.buffer_frames
                ),
            ));
            if output_start_was_cancelled(&stop, &shared, &mut start_notify) {
                return;
            }
            shared.update_output_stats(output_stats);
            if let Err(err) = stream.play() {
                let message = format!("failed to start audio output: {err}");
                let startup_failure =
                    report_output_start_failure(&mut start_notify, message.clone());
                stop.request_stop();
                if !startup_failure {
                    emit(PlayerEvent::error(PlayerErrorCode::OutputStream, message));
                }
                return;
            }
            shared.mark_output_started();
            report_output_start(&mut start_notify, Ok(()));
            emit(PlayerEvent::log(
                "info",
                format!("audio output started: resolved='{resolved_device_name}'"),
            ));
            while !stop.should_stop(&shared) {
                thread::sleep(Duration::from_millis(50));
            }
            drop(stream);
            drop(exclusive_guard);
        })
    }
}

#[cfg(not(target_os = "windows"))]
fn cpal_backend_name(device: &cpal::Device) -> &'static str {
    #[cfg(target_os = "linux")]
    {
        return match device.id().ok().map(|id| id.host()) {
            Some(cpal::HostId::PipeWire) => "pipewire",
            Some(cpal::HostId::PulseAudio) => "pulseaudio",
            Some(cpal::HostId::Alsa) => "alsa-shared",
            _ => "cpal",
        };
    }
    #[cfg(target_os = "macos")]
    {
        let _ = device;
        "coreaudio-shared"
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = device;
        "cpal"
    }
}

#[cfg(not(target_os = "windows"))]
#[derive(Clone, Debug, PartialEq, Eq)]
struct CpalBufferEstimate {
    frames: u32,
    mode: String,
}

#[cfg(not(target_os = "windows"))]
fn cpal_buffer_estimate(
    stream: &Stream,
    config: &StreamConfig,
    supported_buffer_size: &SupportedBufferSize,
) -> CpalBufferEstimate {
    match config.buffer_size {
        BufferSize::Fixed(frames) => CpalBufferEstimate {
            frames,
            mode: output_buffer_mode_for_frames(frames),
        },
        BufferSize::Default => cpal_host_controlled_buffer_estimate(stream, supported_buffer_size),
    }
}

#[cfg(not(target_os = "windows"))]
fn cpal_host_controlled_buffer_estimate(
    stream: &Stream,
    supported_buffer_size: &SupportedBufferSize,
) -> CpalBufferEstimate {
    let frames = stream
        .buffer_size()
        .ok()
        .filter(|frames| *frames > 0)
        .or_else(|| match supported_buffer_size {
            SupportedBufferSize::Range { min, .. } => Some(*min),
            SupportedBufferSize::Unknown => None,
        })
        .unwrap_or(0);
    CpalBufferEstimate {
        frames,
        mode: "host_controlled".to_string(),
    }
}

#[cfg(all(test, not(target_os = "windows")))]
fn cpal_host_controlled_buffer_estimate_from_values(
    runtime_frames: Option<u32>,
    supported_buffer_size: &SupportedBufferSize,
) -> CpalBufferEstimate {
    let frames = runtime_frames
        .filter(|frames| *frames > 0)
        .or_else(|| match supported_buffer_size {
            SupportedBufferSize::Range { min, .. } => Some(*min),
            SupportedBufferSize::Unknown => None,
        })
        .unwrap_or(0);
    CpalBufferEstimate {
        frames,
        mode: "host_controlled".to_string(),
    }
}

#[cfg(not(target_os = "windows"))]
fn cpal_stream_config_with_requested_buffer(
    device: &cpal::Device,
    sample_format: SampleFormat,
    config: StreamConfig,
    requested_buffer_secs: f64,
) -> StreamConfig {
    let Some(frames) = requested_cpal_buffer_frames(requested_buffer_secs, &config) else {
        return config;
    };
    let fixed_supported = cpal_fixed_buffer_supported(device, sample_format, &config, frames);
    cpal_stream_config_with_fixed_buffer_support(config, frames, fixed_supported)
}

#[cfg(not(target_os = "windows"))]
fn cpal_stream_config_with_fixed_buffer_support(
    mut config: StreamConfig,
    frames: u32,
    fixed_supported: bool,
) -> StreamConfig {
    if fixed_supported {
        config.buffer_size = BufferSize::Fixed(frames);
    }
    config
}

#[cfg(not(target_os = "windows"))]
fn requested_cpal_buffer_frames(buffer_secs: f64, config: &StreamConfig) -> Option<u32> {
    if buffer_secs <= 0.0 || !buffer_secs.is_finite() {
        return None;
    }
    let frames = (buffer_secs * f64::from(config.sample_rate.max(1))).round();
    if frames <= 0.0 || !frames.is_finite() {
        return None;
    }
    Some(frames.clamp(1.0, u32::MAX as f64) as u32)
}

#[cfg(not(target_os = "windows"))]
fn cpal_fixed_buffer_supported(
    device: &cpal::Device,
    sample_format: SampleFormat,
    config: &StreamConfig,
    frames: u32,
) -> bool {
    let Ok(ranges) = device.supported_output_configs() else {
        return false;
    };
    cpal_fixed_buffer_supported_in_ranges(ranges, sample_format, config, frames)
}

#[cfg(not(target_os = "windows"))]
fn cpal_fixed_buffer_supported_in_ranges(
    ranges: impl IntoIterator<Item = cpal::SupportedStreamConfigRange>,
    sample_format: SampleFormat,
    config: &StreamConfig,
    frames: u32,
) -> bool {
    ranges.into_iter().any(|range| {
        range.sample_format() == sample_format
            && range.channels() == config.channels
            && range.min_sample_rate() <= config.sample_rate
            && range.max_sample_rate() >= config.sample_rate
            && match range.buffer_size() {
                SupportedBufferSize::Range { min, max } => frames >= *min && frames <= *max,
                SupportedBufferSize::Unknown => false,
            }
    })
}

#[cfg(not(target_os = "windows"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CpalOutputErrorAction {
    Ignore { reason: &'static str },
    Recover { reason: &'static str },
    Escalate { reason: &'static str },
}

#[cfg(not(target_os = "windows"))]
fn classify_cpal_output_error(
    kind: ErrorKind,
    _requested_device_name: &str,
) -> CpalOutputErrorAction {
    match kind {
        ErrorKind::Xrun => CpalOutputErrorAction::Ignore { reason: "xrun" },
        // CPAL's CoreAudio DefaultOutput AudioUnit and PipeWire default node reroute the live
        // stream themselves. Rebuilding here would duplicate that transition; backends that lose
        // the route report DeviceNotAvailable/StreamInvalidated instead.
        ErrorKind::DeviceChanged => CpalOutputErrorAction::Ignore {
            reason: "device-changed",
        },
        ErrorKind::DeviceNotAvailable => CpalOutputErrorAction::Recover {
            reason: "device-not-available",
        },
        ErrorKind::StreamInvalidated => CpalOutputErrorAction::Recover {
            reason: "stream-invalidated",
        },
        _ => CpalOutputErrorAction::Escalate { reason: "backend" },
    }
}

#[cfg(not(target_os = "windows"))]
fn update_live_output_delay(shared: &SharedAudio, info: &OutputCallbackInfo) {
    let timestamp = info.timestamp();
    let delay = timestamp.playback.duration_since(timestamp.callback);
    shared.update_live_output_delay_secs(delay.as_secs_f64());
}

#[cfg(not(target_os = "windows"))]
fn build_output_stream(
    device: &cpal::Device,
    sample_format: SampleFormat,
    config: StreamConfig,
    output_channels: usize,
    requested_device_name: String,
    resolved_device_name: String,
    shared: Arc<SharedAudio>,
    stop: OutputStopToken,
    emit: fn(PlayerEvent),
) -> Result<Stream, String> {
    let error_shared = shared.clone();
    let error_stop = stop.clone();
    let output_sample_rate = config.sample_rate.max(1);
    let realtime_frames = match config.buffer_size {
        BufferSize::Fixed(frames) => frames.max(1) as usize,
        BufferSize::Default => super::MIN_REALTIME_BUFFER_FRAMES,
    }
    .max(super::MIN_REALTIME_BUFFER_FRAMES);
    let output_scratch_capacity = realtime_frames.saturating_mul(output_channels.max(1));
    let graph_scratch_capacity = realtime_frames.saturating_mul(shared.mix_format.channels.max(1));
    let err_fn = move |err: cpal::Error| {
        if error_stop.should_stop(&error_shared) {
            return;
        }
        let action = classify_cpal_output_error(err.kind(), &requested_device_name);
        let message = format!(
            "audio output error: requested='{requested_device_name}', resolved='{resolved_device_name}', kind={:?}, error={err}",
            err.kind()
        );
        match action {
            CpalOutputErrorAction::Ignore { reason } => {
                emit(PlayerEvent::log(
                    "warn",
                    format!("{message}, action=ignore, reason={reason}"),
                ));
            }
            CpalOutputErrorAction::Recover { reason } => {
                if error_shared.should_pause_on_device_disconnect()
                    && super::is_disconnect_recovery_reason(reason)
                {
                    error_stop.request_stop();
                    emit(PlayerEvent::error_with_reason(
                        PlayerErrorCode::OutputRuntime,
                        message,
                        reason,
                    ));
                } else {
                    crate::request_output_recovery(error_shared.clone(), reason, message);
                }
            }
            CpalOutputErrorAction::Escalate { reason } => {
                error_stop.request_stop();
                emit(PlayerEvent::error_with_reason(
                    PlayerErrorCode::OutputRuntime,
                    message,
                    reason,
                ));
            }
        }
    };
    match sample_format {
        SampleFormat::F32 => {
            let callback_stop = stop.clone();
            let mut graph_scratch = Vec::<f32>::with_capacity(graph_scratch_capacity);
            let mut resampler = OutputResampler::new(
                shared.mix_format.sample_rate,
                output_sample_rate,
                shared.mix_format.channels,
                output_channels,
            )?;
            resampler.reserve_for_session(realtime_frames, &shared)?;
            device
                .build_output_stream(
                    config,
                    move |data: &mut [f32], info| {
                        update_live_output_delay(&shared, info);
                        if callback_stop.should_stop(&shared) {
                            data.fill(0.0);
                            return;
                        }
                        if can_copy_graph_to_device(&shared, output_sample_rate, output_channels) {
                            fill_output_reusing(data, output_channels, &shared, &mut graph_scratch)
                        } else {
                            resampler.fill_output(data, output_channels, &shared)
                        }
                    },
                    err_fn,
                    None,
                )
                .map_err(|err| format!("failed to build f32 output stream: {err}"))
        }
        SampleFormat::I16 => {
            let callback_stop = stop.clone();
            let mut output_scratch = Vec::<f32>::with_capacity(output_scratch_capacity);
            let mut graph_scratch = Vec::<f32>::with_capacity(graph_scratch_capacity);
            let mut resampler = OutputResampler::new(
                shared.mix_format.sample_rate,
                output_sample_rate,
                shared.mix_format.channels,
                output_channels,
            )?;
            resampler.reserve_for_session(realtime_frames, &shared)?;
            device
                .build_output_stream(
                    config,
                    move |data: &mut [i16], info| {
                        update_live_output_delay(&shared, info);
                        if callback_stop.should_stop(&shared) {
                            data.fill(0);
                            return;
                        }
                        if data.len() > output_scratch.capacity() {
                            data.fill(0);
                            return;
                        }
                        fill_output_converted(
                            data,
                            output_channels,
                            &shared,
                            &mut output_scratch,
                            &mut graph_scratch,
                            &mut resampler,
                        )
                    },
                    err_fn,
                    None,
                )
                .map_err(|err| format!("failed to build i16 output stream: {err}"))
        }
        SampleFormat::U16 => {
            let callback_stop = stop;
            let mut output_scratch = Vec::<f32>::with_capacity(output_scratch_capacity);
            let mut graph_scratch = Vec::<f32>::with_capacity(graph_scratch_capacity);
            let mut resampler = OutputResampler::new(
                shared.mix_format.sample_rate,
                output_sample_rate,
                shared.mix_format.channels,
                output_channels,
            )?;
            resampler.reserve_for_session(realtime_frames, &shared)?;
            device
                .build_output_stream(
                    config,
                    move |data: &mut [u16], info| {
                        update_live_output_delay(&shared, info);
                        if callback_stop.should_stop(&shared) {
                            data.fill(0);
                            return;
                        }
                        if data.len() > output_scratch.capacity() {
                            data.fill(0);
                            return;
                        }
                        fill_output_converted(
                            data,
                            output_channels,
                            &shared,
                            &mut output_scratch,
                            &mut graph_scratch,
                            &mut resampler,
                        )
                    },
                    err_fn,
                    None,
                )
                .map_err(|err| format!("failed to build u16 output stream: {err}"))
        }
        _ => Err("audio output sample format is not available".to_string()),
    }
}

fn forward_or_silence(
    output: &mut [f32],
    channels: usize,
    sample_rate: u32,
    volume: f32,
    shared: &SharedAudio,
) {
    if shared.lanes.get().is_none() && super::airplay_tap::is_enabled() {
        super::airplay_tap::push_f32(output, channels, sample_rate);
        output.fill(0.0);
        return;
    }
    // 只在 deck 混音与采样率转换之后，对最终本机 PCM 施加一次合并增益（含输出补偿）。
    process_output_signal(
        output,
        channels,
        sample_rate,
        crate::OUTPUT_GAIN.apply(volume),
        shared,
    );
}

fn pull_output(shared: &SharedAudio, output: &mut [f32]) {
    if let Some(bus) = shared.lanes.get() {
        shared.mix_lanes(output, bus);
    } else {
        shared.pop_into(output);
    }
}

pub(crate) fn fill_output_reusing(
    output: &mut [f32],
    output_channels: usize,
    shared: &SharedAudio,
    graph_scratch: &mut Vec<f32>,
) {
    let _render = match shared.lanes.get() {
        Some(bus) => match bus.begin_render() {
            Some(guard) => Some(guard),
            None => {
                output.fill(0.);
                return;
            }
        },
        None => None,
    };
    if shared.paused.load(Ordering::Acquire) || shared.should_stop_output() {
        output.fill(0.0);
        return;
    }
    let volume = shared.volume();
    let output_channels = output_channels.max(1);
    let graph_channels = shared.mix_format.channels.max(1);
    if output_channels == graph_channels {
        pull_output(shared, output);
        forward_or_silence(
            output,
            output_channels,
            shared.mix_format.sample_rate,
            volume,
            shared,
        );
    } else {
        let frames = output.len() / output_channels;
        graph_scratch.resize(frames * graph_channels, 0.0);
        pull_output(shared, graph_scratch);
        map_channels_to_output(graph_scratch, graph_channels, output, output_channels);
        forward_or_silence(
            output,
            output_channels,
            shared.mix_format.sample_rate,
            volume,
            shared,
        );
    }
    if shared.is_drained_for_output() && shared.mark_end_reported() {
        shared.notify_playback_end();
    }
}

#[cfg(not(target_os = "windows"))]
fn fill_output_converted<T>(
    output: &mut [T],
    output_channels: usize,
    shared: &SharedAudio,
    output_scratch: &mut Vec<f32>,
    graph_scratch: &mut Vec<f32>,
    resampler: &mut OutputResampler,
) where
    T: cpal::Sample + cpal::FromSample<f32>,
{
    output_scratch.resize(output.len(), 0.0);
    if can_copy_graph_to_device(shared, resampler.output_sample_rate, output_channels) {
        fill_output_reusing(output_scratch, output_channels, shared, graph_scratch);
    } else {
        resampler.fill_output(output_scratch, output_channels, shared);
    }
    for (target, sample) in output.iter_mut().zip(output_scratch.iter().copied()) {
        *target = T::from_sample(sample);
    }
}

pub(crate) struct OutputResampler {
    /// 常驻主组的分轨转换器。
    auxiliaries: Vec<OutputResampler>,
    /// 过渡期间下一首分轨组的转换器（预留固定槽位，避免在实时回调里分配）。
    transition_auxiliaries: Vec<OutputResampler>,
    /// 上一次回调看到的过渡分组状态，用于检测激活/转正切换。
    transition_active_seen: bool,
    /// 上一次回调看到的过渡分轨组地址，用于识别过渡结束后主组是否被替换为 B 组。
    transition_group_ptr: usize,
    primary_group_ptr: usize,
    /// 输入端跨界只决定 B 分轨何时送入 SWR，绝不提前激活设备端包络。
    input_transition_engaged: bool,
    /// 距设备消费点的边界帧数，含 converted_pending 和 SWR 的滤波延迟。
    pending_lane_boundary: Option<usize>,
    /// 同曲附加的设备边界，与歌曲过渡标记完全独立。
    pending_attachment_boundary: Option<usize>,
    input_attachment_seen: bool,
    lane_delay_frames: usize,
    lane_sample_remainder: u64,
    context: SwrContext,
    input_sample_rate: u32,
    output_sample_rate: u32,
    input_channels: usize,
    output_channels: usize,
    converted_pending: VecDeque<f32>,
    input_scratch: Vec<f32>,
    converted_scratch: Vec<f32>,
    device_output: Vec<f32>,
    realtime_frame_capacity: usize,
    decode_generation: u64,
    generation_fade_frames: usize,
    generation_fade_elapsed: usize,
}

impl OutputResampler {
    pub(crate) fn new(
        input_sample_rate: u32,
        output_sample_rate: u32,
        input_channels: usize,
        output_channels: usize,
    ) -> Result<Self, String> {
        let input_channels = input_channels.max(1);
        let output_channels = output_channels.max(1);
        Ok(Self {
            auxiliaries: Vec::new(),
            transition_auxiliaries: Vec::new(),
            transition_active_seen: false,
            transition_group_ptr: 0,
            primary_group_ptr: 0,
            input_transition_engaged: false,
            pending_lane_boundary: None,
            pending_attachment_boundary: None,
            input_attachment_seen: false,
            lane_delay_frames: 0,
            lane_sample_remainder: 0,
            context: build_swr_context(
                input_sample_rate,
                output_sample_rate,
                input_channels,
                output_channels,
            )?,
            input_sample_rate: input_sample_rate.max(1),
            output_sample_rate: output_sample_rate.max(1),
            input_channels,
            output_channels,
            converted_pending: VecDeque::new(),
            input_scratch: Vec::new(),
            converted_scratch: Vec::new(),
            device_output: Vec::new(),
            realtime_frame_capacity: 0,
            decode_generation: 0,
            generation_fade_frames: 0,
            generation_fade_elapsed: 0,
        })
    }

    pub(crate) fn reserve_for_session(
        &mut self,
        frames: usize,
        shared: &SharedAudio,
    ) -> Result<(), String> {
        self.reserve_realtime_capacity(frames)?;
        let make = || -> Result<OutputResampler, String> {
            let mut converter = Self::new(
                self.input_sample_rate,
                self.output_sample_rate,
                self.input_channels,
                self.output_channels,
            )?;
            converter.reserve_realtime_capacity(frames)?;
            Ok(converter)
        };
        // 手动切歌可能改变辅助组数量；固定预留槽位，设备回调内不能分配转换器。
        for _ in 0..(crate::shared::lanes::MAX_LANES - 1) {
            self.auxiliaries.push(make()?);
        }
        self.primary_group_ptr = Arc::as_ptr(&shared.auxiliaries()) as usize;
        // 过渡期间最多再挂一组下一首分轨（人声/伴奏），提前预留转换器。
        for _ in 0..(crate::shared::lanes::MAX_LANES - 1) {
            self.transition_auxiliaries.push(make()?);
        }
        Ok(())
    }

    pub(crate) fn reserve_realtime_capacity(&mut self, output_frames: usize) -> Result<(), String> {
        let output_frames = output_frames.max(1);
        let input_frames = self
            .input_frames_for_output(output_frames)
            .saturating_add(256)
            .max(2048);
        let output_frames_i32 = i32::try_from(output_frames)
            .map_err(|_| "realtime output capacity is too large".to_string())?;
        let expected_frames = self
            .context
            .get_out_samples(
                i32::try_from(input_frames)
                    .map_err(|_| "realtime resampler capacity is too large".to_string())?,
            )
            .map_err(|err| format!("failed to size realtime resampler buffers: {err}"))?
            .max(output_frames_i32) as usize;
        try_reserve_samples(
            &mut self.input_scratch,
            input_frames.saturating_mul(self.input_channels),
        )?;
        // After warm-up, swr_get_out_samples also includes the retained filter delay. Keep one
        // callback of headroom so that slightly larger post-warm estimates cannot grow this Vec
        // on the realtime thread.
        let converted_scratch_frames = expected_frames.saturating_add(output_frames);
        try_reserve_samples(
            &mut self.converted_scratch,
            converted_scratch_frames.saturating_mul(self.output_channels),
        )?;
        try_reserve_samples(
            &mut self.device_output,
            output_frames.saturating_mul(self.output_channels),
        )?;
        let pending_samples = converted_scratch_frames.saturating_mul(self.output_channels);
        self.converted_pending
            .try_reserve(pending_samples.saturating_sub(self.converted_pending.len()))
            .map_err(|err| format!("failed to reserve realtime resampler queue: {err}"))?;
        // Reset before warming, then force libswresample to allocate lazy internal
        // delay/buffer state before the device callback starts. Reinitializing after
        // this conversion would free the C-side buffers that the warm-up just created.
        self.context
            .flush()
            .map_err(|err| format!("failed to reset output resampler before warm-up: {err}"))?;
        self.input_scratch
            .resize(input_frames.saturating_mul(self.input_channels), 0.0);
        self.converted_scratch.clear();
        convert_with_swr(
            &mut self.context,
            &self.input_scratch,
            input_frames,
            self.output_channels,
            &mut self.converted_scratch,
        )?;
        self.input_scratch.clear();
        self.converted_scratch.clear();
        self.device_output.clear();
        self.converted_pending.clear();
        self.lane_delay_frames = self
            .context
            .delay(i64::from(self.output_sample_rate))
            .max(0) as usize;
        self.realtime_frame_capacity = output_frames;
        Ok(())
    }

    pub(crate) fn fill_output(
        &mut self,
        output: &mut [f32],
        output_channels: usize,
        shared: &SharedAudio,
    ) {
        output.fill(0.0);
        let _render = match shared.lanes.get() {
            Some(bus) => match bus.begin_render() {
                Some(guard) => Some(guard),
                None => {
                    output.fill(0.);
                    return;
                }
            },
            None => None,
        };
        if shared.paused.load(Ordering::Acquire) || shared.should_stop_output() {
            return;
        }

        self.sync_decode_generation(shared);
        for converter in &mut self.auxiliaries {
            converter.sync_decode_generation(shared);
        }
        let output_channels = output_channels.max(1);
        let frames = output.len() / output_channels;
        if frames == 0 {
            return;
        }
        if self.realtime_frame_capacity > 0 && frames > self.realtime_frame_capacity {
            return;
        }

        self.device_output.resize(frames * output_channels, 0.0);
        self.device_output.fill(0.0);
        self.fill_device(frames, shared);
        let take = output.len().min(self.device_output.len());
        output[..take].copy_from_slice(&self.device_output[..take]);

        if shared.is_drained_for_output()
            && self.converted_pending.is_empty()
            && shared.mark_end_reported()
        {
            shared.notify_playback_end();
        }
    }

    fn fill_device(&mut self, frames: usize, shared: &SharedAudio) {
        self.sync_lane_groups(shared);
        if shared.lanes.get().is_some() {
            self.fill_lanes(frames, shared);
        } else {
            self.ensure_converted_frames(frames, shared);
        }
        if self.converted_pending.len() < self.device_output.len()
            && !shared.is_drained_for_output()
        {
            return;
        }
        let take_samples = self.device_output.len().min(self.converted_pending.len());
        for sample in self.device_output.iter_mut().take(take_samples) {
            *sample = self.converted_pending.pop_front().unwrap_or(0.0);
        }
        if shared.lanes.get().is_some() && take_samples > 0 {
            let channels = self.output_channels;
            let count = take_samples / channels;
            // 预读边界可跨多次设备回调；只在真实输出经过它时激活 B。
            let boundary_frame = self.pending_lane_boundary.and_then(|remaining| {
                if count >= remaining {
                    self.pending_lane_boundary = None;
                    shared.engage_lane_transition();
                    Some(remaining)
                } else {
                    self.pending_lane_boundary = Some(remaining - count);
                    None
                }
            });
            let delay = count.min(self.lane_delay_frames);
            self.lane_delay_frames -= delay;
            let numerator = (count - delay) as u64 * u64::from(self.input_sample_rate)
                + self.lane_sample_remainder;
            let engine_frames = numerator / u64::from(self.output_sample_rate);
            self.lane_sample_remainder = numerator % u64::from(self.output_sample_rate);
            let engine_samples = engine_frames as usize * self.input_channels;
            shared.consume_resampled_lane_timeline(engine_samples);
            let output = &mut self.device_output[..take_samples];
            let attachment_boundary = self.pending_attachment_boundary.and_then(|remaining| {
                if count >= remaining {
                    self.pending_attachment_boundary = None;
                    Some(remaining)
                } else {
                    self.pending_attachment_boundary = Some(remaining - count);
                    None
                }
            });
            let ramps = shared.lane_ramps(
                count,
                boundary_frame,
                attachment_boundary,
                self.output_sample_rate,
            );
            ramps.primary[0].scale(output, channels);
            for (slot, converter) in self.auxiliaries.iter_mut().enumerate() {
                converter.device_output.resize(take_samples, 0.);
                for sample in &mut converter.device_output {
                    *sample = converter.converted_pending.pop_front().unwrap_or(0.);
                }
                if let Some(ramp) = ramps.primary.get(slot + 1) {
                    ramp.add(output, &converter.device_output, channels, 0);
                }
            }
            // 过渡分轨组：未跨边界前只消费其静音输出以保持转换时钟一致；
            // 跨边界后按 B 组包络混入。
            if shared.lane_transition_active() {
                let engaged = ramps.transition_engaged;
                for (slot, converter) in self.transition_auxiliaries.iter_mut().enumerate() {
                    converter.device_output.resize(take_samples, 0.);
                    for sample in &mut converter.device_output {
                        *sample = converter.converted_pending.pop_front().unwrap_or(0.);
                    }
                    if engaged {
                        if let Some(ramp) = ramps
                            .transition
                            .as_ref()
                            .and_then(|transition| transition.get(slot + 1))
                        {
                            ramp.add(output, &converter.device_output, channels, 0);
                        }
                    }
                }
            }
            shared.advance_lane_transition_promote(engine_samples);
            if boundary_frame.is_some() && shared.lane_transition_snapshot().direct {
                shared.request_lane_transition_promote();
            }
        } else {
            // 单流也消费预留辅助转换器的静音，使其 SWR 相位、pending 与主路一致。
            for converter in &mut self.auxiliaries {
                let take = take_samples.min(converter.converted_pending.len());
                converter.converted_pending.drain(..take);
            }
        }
        self.apply_generation_fade();
        forward_or_silence(
            &mut self.device_output,
            self.output_channels,
            self.output_sample_rate,
            shared.volume(),
            shared,
        );
    }

    fn sync_decode_generation(&mut self, shared: &SharedAudio) {
        let generation = shared.current_decode_generation();
        if generation == self.decode_generation {
            return;
        }
        self.decode_generation = generation;
        // converted_pending belongs entirely to the previous generation. Do not flush/recreate
        // SWR here: this method runs in the realtime callback and that operation may allocate.
        // A short zero-origin fade masks the bounded filter history retained inside SWR.
        self.converted_pending.clear();
        self.converted_scratch.clear();
        self.device_output.clear();
        self.pending_lane_boundary = None;
        self.pending_attachment_boundary = None;
        // seek 后已安装分轨从新的共同入点起播，不再等待旧曲内接入点。
        self.input_attachment_seen = shared.lanes.get().is_some_and(|bus| bus.is_attached());
        self.input_transition_engaged = false;
        self.lane_sample_remainder = 0;
        self.lane_delay_frames = self
            .context
            .delay(i64::from(self.output_sample_rate))
            .max(0) as usize;
        self.generation_fade_frames = ((self.output_sample_rate as usize * 15) / 1_000).max(1);
        self.generation_fade_elapsed = 0;
    }

    fn apply_generation_fade(&mut self) {
        if self.generation_fade_elapsed >= self.generation_fade_frames {
            return;
        }
        let channels = self.output_channels.max(1);
        for frame in self.device_output.chunks_exact_mut(channels) {
            let gain = ((self.generation_fade_elapsed + 1) as f32
                / self.generation_fade_frames as f32)
                .min(1.0);
            for sample in frame {
                *sample *= gain;
            }
            self.generation_fade_elapsed = self.generation_fade_elapsed.saturating_add(1);
        }
    }

    /// 跟踪主组/过渡分轨组的切换：过渡结束且 B 组转正时交换转换器状态，
    /// 并清理复用槽位，避免在下一次过渡里带入旧流残余。
    fn sync_lane_groups(&mut self, shared: &SharedAudio) {
        if shared.lanes.get().is_none() {
            return;
        }
        let active = shared.lane_transition_active();
        let primary = shared.auxiliaries();
        let primary_ptr = Arc::as_ptr(&primary) as usize;
        let transition = shared.transition_auxiliaries();
        let transition_ptr = transition
            .as_ref()
            .map_or(0, |group| Arc::as_ptr(group) as usize);
        let promoted = self.transition_active_seen
            && !active
            && self.transition_group_ptr != 0
            && primary_ptr == self.transition_group_ptr;
        if promoted {
            std::mem::swap(&mut self.auxiliaries, &mut self.transition_auxiliaries);
        } else if self.primary_group_ptr != 0
            && primary_ptr != self.primary_group_ptr
            && !shared
                .lanes
                .get()
                .is_some_and(|bus| bus.is_attached() && !self.input_attachment_seen)
        {
            for converter in &mut self.auxiliaries {
                converter.reset_realtime_buffers();
            }
        }
        self.primary_group_ptr = primary_ptr;
        if self.transition_active_seen && !active {
            for converter in self.transition_auxiliaries.iter_mut() {
                converter.reset_realtime_buffers();
            }
            self.transition_group_ptr = 0;
        }
        if active {
            if !self.transition_active_seen || transition_ptr != self.transition_group_ptr {
                self.input_transition_engaged = shared.lane_transition_engaged();
                self.pending_lane_boundary = None;
                for converter in self.transition_auxiliaries.iter_mut() {
                    converter.reset_realtime_buffers();
                }
            }
            self.transition_group_ptr = transition_ptr;
        }
        self.transition_active_seen = active;
    }

    fn reset_realtime_buffers(&mut self) {
        self.converted_pending.clear();
        self.converted_scratch.clear();
        self.device_output.clear();
    }

    // Feed every SWR instance exactly the primary input frame count, including
    // silence. Converted queues remain separate until this device callback.
    fn fill_lanes(&mut self, frames: usize, shared: &SharedAudio) {
        for converter in &mut self.auxiliaries {
            converter.sync_decode_generation(shared);
        }
        for converter in &mut self.transition_auxiliaries {
            converter.sync_decode_generation(shared);
        }
        while self.converted_pending.len() / self.output_channels < frames {
            // 每次取数前重新对齐分轨组（过渡转正可能发生在两次回调之间）。
            self.sync_lane_groups(shared);
            let primary_aux = shared.auxiliaries();
            let transition_aux = shared.transition_auxiliaries();
            let missing = frames - self.converted_pending.len() / self.output_channels;
            let needed = self
                .input_frames_for_output(missing)
                .saturating_add(256)
                .max(2048);
            self.input_scratch.resize(needed * self.input_channels, 0.);
            let cursor = shared.played_sample_count();
            let pull = shared.pull_primary_lane_deferred(&mut self.input_scratch);
            let count = pull.frames;
            let attached = shared.lanes.get().filter(|bus| bus.is_attached());
            let attach_offset = attached.map_or(0, |bus| {
                bus.attachment_input_offset(cursor, count, shared.speed())
            });
            if attached.is_some() && !self.input_attachment_seen && attach_offset < count {
                self.pending_attachment_boundary = Some(
                    self.converted_pending.len() / self.output_channels
                        + self
                            .context
                            .delay(i64::from(self.output_sample_rate))
                            .max(0) as usize
                        + (attach_offset as u64 * u64::from(self.output_sample_rate))
                            .div_ceil(u64::from(self.input_sample_rate))
                            as usize,
                );
                self.input_attachment_seen = true;
            }
            if let Some(offset) = pull.boundary_frame {
                let device_offset = (offset as u64 * u64::from(self.output_sample_rate))
                    .div_ceil(u64::from(self.input_sample_rate))
                    as usize;
                self.pending_lane_boundary = Some(
                    self.converted_pending.len() / self.output_channels
                        + self
                            .context
                            .delay(i64::from(self.output_sample_rate))
                            .max(0) as usize
                        + device_offset,
                );
                self.input_transition_engaged = true;
            }
            if count == 0 {
                if shared.is_drained_for_output() {
                    self.flush_converter();
                    for converter in &mut self.auxiliaries {
                        converter.flush_converter();
                    }
                    for converter in &mut self.transition_auxiliaries {
                        converter.flush_converter();
                    }
                }
                break;
            }
            if !self.convert_input(count) {
                break;
            }
            // 常驻主组分轨：与主轨输入同帧数进转换器。
            for (slot, converter) in self.auxiliaries.iter_mut().enumerate() {
                converter
                    .input_scratch
                    .resize(count * self.input_channels, 0.);
                converter.input_scratch.fill(0.);
                if let Some(lane) = primary_aux.get(slot) {
                    if attached.is_some() {
                        if attach_offset < count {
                            let frame = cursor
                                + (attach_offset as f64 * f64::from(shared.speed())).round() as u64;
                            lane.shared.pull_attached_aux(
                                &mut converter.input_scratch[attach_offset * self.input_channels..],
                                frame,
                                &pull,
                                attach_offset,
                            );
                        }
                    } else {
                        lane.shared.pull_aux_lane(&mut converter.input_scratch);
                    }
                }
                converter.convert_input(count);
            }
            // 过渡组分轨：激活但未跨边界时喂静音保持转换时钟；跨边界时从边界帧开始接入。
            if shared.lane_transition_active() {
                let engaged = self.input_transition_engaged;
                let boundary_offset = if engaged {
                    pull.boundary_frame.unwrap_or(0).min(count)
                } else {
                    count
                };
                for (converter, lane) in self
                    .transition_auxiliaries
                    .iter_mut()
                    .zip(transition_aux.iter().flat_map(|group| group.iter()))
                {
                    converter
                        .input_scratch
                        .resize(count * self.input_channels, 0.);
                    converter.input_scratch.fill(0.);
                    if engaged && boundary_offset < count {
                        lane.shared.pull_aux_lane(
                            &mut converter.input_scratch[boundary_offset * self.input_channels..],
                        );
                    }
                    converter.convert_input(count);
                }
                // 过渡组尚未安装（prepare 提交前）时仍推进预留转换器的时钟。
                if transition_aux.is_none() {
                    for converter in self.transition_auxiliaries.iter_mut() {
                        converter
                            .input_scratch
                            .resize(count * self.input_channels, 0.);
                        converter.convert_input(count);
                    }
                }
            }
        }
    }

    fn convert_input(&mut self, count: usize) -> bool {
        self.converted_scratch.clear();
        if convert_with_swr(
            &mut self.context,
            &self.input_scratch[..count * self.input_channels],
            count,
            self.output_channels,
            &mut self.converted_scratch,
        )
        .is_err()
        {
            return false;
        }
        self.converted_pending
            .extend(self.converted_scratch.iter().copied());
        true
    }

    fn ensure_converted_frames(&mut self, needed_frames: usize, shared: &SharedAudio) {
        while self.converted_pending.len() / self.output_channels < needed_frames {
            let missing_output_frames =
                needed_frames.saturating_sub(self.converted_pending.len() / self.output_channels);
            let input_frames = self
                .input_frames_for_output(missing_output_frames)
                .saturating_add(256)
                .max(2048);
            self.input_scratch
                .resize(input_frames * self.input_channels, 0.0);
            let consumed_frames = shared.pop_into(&mut self.input_scratch);
            if consumed_frames == 0 {
                if shared.is_drained_for_output() {
                    self.flush_converter();
                }
                break;
            }
            if !self.convert_input(consumed_frames) {
                break;
            }
            for converter in &mut self.auxiliaries {
                converter
                    .input_scratch
                    .resize(consumed_frames * self.input_channels, 0.);
                converter.input_scratch.fill(0.);
                converter.convert_input(consumed_frames);
            }
        }
    }

    fn input_frames_for_output(&self, output_frames: usize) -> usize {
        ((output_frames as u128 * self.input_sample_rate as u128) / self.output_sample_rate as u128)
            as usize
    }

    fn flush_converter(&mut self) {
        self.converted_scratch.clear();
        if convert_with_swr(
            &mut self.context,
            &[],
            0,
            self.output_channels,
            &mut self.converted_scratch,
        )
        .is_ok()
        {
            self.converted_pending
                .extend(self.converted_scratch.iter().copied());
        }
    }
}

fn try_reserve_samples<T>(buffer: &mut Vec<T>, required: usize) -> Result<(), String> {
    buffer
        .try_reserve_exact(required.saturating_sub(buffer.len()))
        .map_err(|err| format!("failed to reserve realtime audio buffer: {err}"))
}

fn build_swr_context(
    input_sample_rate: u32,
    output_sample_rate: u32,
    input_channels: usize,
    output_channels: usize,
) -> Result<SwrContext, String> {
    let input_rate = i32::try_from(input_sample_rate.max(1))
        .map_err(|_| "input sample rate is too large for output resampler".to_string())?;
    let output_rate = i32::try_from(output_sample_rate.max(1))
        .map_err(|_| "output sample rate is too large for output resampler".to_string())?;
    unsafe {
        let mut input_layout = mem::zeroed::<sys::AVChannelLayout>();
        let mut output_layout = mem::zeroed::<sys::AVChannelLayout>();
        sys::av_channel_layout_default(&raw mut input_layout, input_channels.max(1) as i32);
        sys::av_channel_layout_default(&raw mut output_layout, output_channels.max(1) as i32);
        let result = SwrContext::new(
            &output_layout,
            sys::AVSampleFormat_AV_SAMPLE_FMT_FLT,
            output_rate,
            &input_layout,
            sys::AVSampleFormat_AV_SAMPLE_FMT_FLT,
            input_rate,
        )
        .map_err(|err| format!("failed to create output resampler: {err}"));
        sys::av_channel_layout_uninit(&raw mut input_layout);
        sys::av_channel_layout_uninit(&raw mut output_layout);
        result
    }
}

fn convert_with_swr(
    context: &mut SwrContext,
    input: &[f32],
    input_frames: usize,
    output_channels: usize,
    output: &mut Vec<f32>,
) -> Result<(), String> {
    let input_frames_i32 = i32::try_from(input_frames)
        .map_err(|_| "output resampler input is too large".to_string())?;
    let expected_frames = context
        .get_out_samples(input_frames_i32)
        .map_err(|err| format!("failed to size output resampler buffer: {err}"))?;
    if expected_frames <= 0 {
        return Ok(());
    }
    let expected_samples = (expected_frames as usize)
        .checked_mul(output_channels.max(1))
        .ok_or_else(|| "output resampler sample count overflowed".to_string())?;
    output.resize(expected_samples, 0.0);
    let byte_len = output
        .len()
        .checked_mul(mem::size_of::<f32>())
        .ok_or_else(|| "output resampler byte count overflowed".to_string())?;
    let input_ptrs = [if input.is_empty() {
        ptr::null()
    } else {
        input.as_ptr().cast::<u8>()
    }];
    let actual_frames = unsafe {
        let output_bytes = std::slice::from_raw_parts_mut(
            output.as_mut_ptr().cast::<mem::MaybeUninit<u8>>(),
            byte_len,
        );
        context
            .convert_packed(input_ptrs.as_ptr(), input_frames_i32, output_bytes)
            .map_err(|err| format!("failed to resample output buffer: {err}"))?
    };
    output.truncate(actual_frames.saturating_mul(output_channels.max(1)));
    Ok(())
}

fn process_output_signal(
    output: &mut [f32],
    channels: usize,
    sample_rate: u32,
    target_gain: f32,
    shared: &SharedAudio,
) {
    let channels = channels.max(1);
    // 歌曲响度均衡已在 SharedAudio::pop_into 的精确 PCM 边界施加；这里在本机 PCM
    // 边界一次性施加合并后的音量与输出补偿增益，AirPlay 抽头不经过这一级增益。
    // Ramp from the gain applied at the end of the previous buffer to the current
    // target across this buffer, so fades and volume changes stay zipper-free even
    // though the control side only updates the target every ~16 ms.
    let start_gain = shared.applied_output_gain().unwrap_or(target_gain);
    // The per-sample |scaled| <= 1.0 guard below is the definitive clipping protection
    // (mixed decks can sum past unity even when each deck passes its own limiter). Once
    // the scaled sample is within range it must pass untouched, even when normalization
    // is boosting: baked normalization is already inside the samples, so requiring
    // normalization_gain() <= 1.0 here would knee compression on 0.95..1.0 content for
    // no protection gain.
    let preserve_effect_limiter = shared.lanes.get().is_none()
        && shared.effect_limiter_active()
        && start_gain.max(target_gain) <= 1.0;
    let frames = output.len() / channels;
    if frames == 0 || (start_gain - target_gain).abs() <= f32::EPSILON {
        for sample in output.iter_mut() {
            let scaled = *sample * target_gain;
            *sample = if preserve_effect_limiter && scaled.abs() <= 1.0 {
                scaled
            } else {
                soft_limit_sample(scaled)
            };
        }
    } else {
        let step = (target_gain - start_gain) / frames as f32;
        let mut chunks = output.chunks_exact_mut(channels);
        for (frame_index, frame) in chunks.by_ref().enumerate() {
            let gain = start_gain + step * (frame_index + 1) as f32;
            for sample in frame.iter_mut() {
                let scaled = *sample * gain;
                *sample = if preserve_effect_limiter && scaled.abs() <= 1.0 {
                    scaled
                } else {
                    soft_limit_sample(scaled)
                };
            }
        }
        // A trailing partial frame (malformed buffer) still gets the target gain
        // so no sample is ever emitted unscaled.
        for sample in chunks.into_remainder() {
            let scaled = *sample * target_gain;
            *sample = if preserve_effect_limiter && scaled.abs() <= 1.0 {
                scaled
            } else {
                soft_limit_sample(scaled)
            };
        }
    }
    shared.store_applied_output_gain(target_gain);
    shared.set_spectrum_sample_rate(sample_rate);
    shared.spectrum_ring.push_interleaved(output, channels);
}

fn can_copy_graph_to_device(
    shared: &SharedAudio,
    output_sample_rate: u32,
    output_channels: usize,
) -> bool {
    output_sample_rate == shared.mix_format.sample_rate
        && output_channels.max(1) == shared.mix_format.channels.max(1)
}

fn map_channels_to_output(
    input: &[f32],
    input_channels: usize,
    output: &mut [f32],
    output_channels: usize,
) {
    output.fill(0.0);
    let input_channels = input_channels.max(1);
    let output_channels = output_channels.max(1);
    if input.is_empty() {
        return;
    }
    for (frame_index, frame) in output.chunks_exact_mut(output_channels).enumerate() {
        let input_frame_start = frame_index * input_channels;
        if output_channels == 1 {
            let mut sum = 0.0;
            let mut count = 0usize;
            for sample in input
                .get(input_frame_start..input_frame_start + input_channels)
                .unwrap_or(&[])
            {
                sum += *sample;
                count += 1;
            }
            frame[0] = if count == 0 { 0.0 } else { sum / count as f32 };
            continue;
        }
        if input_channels == 1 {
            let sample = input.get(input_frame_start).copied().unwrap_or(0.0);
            for target in frame.iter_mut() {
                *target = sample;
            }
            continue;
        }
        let copy_channels = output_channels.min(input_channels);
        if let Some(input_frame) = input.get(input_frame_start..input_frame_start + input_channels)
        {
            frame[..copy_channels].copy_from_slice(&input_frame[..copy_channels]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::DspSettings;
    use crate::shared::{MixFormat, MIX_CHANNELS};

    #[test]
    fn output_resampler_converts_engine_rate_to_device_rate() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            1.0,
            8.0,
            &DspSettings::default(),
        );
        shared.paused.store(false, Ordering::Release);

        let input_frames = 4096usize;
        let mut samples = Vec::with_capacity(input_frames * MIX_CHANNELS);
        for frame in 0..input_frames {
            let value = frame as f32 / input_frames as f32;
            samples.push(value);
            samples.push(-value);
        }
        assert!(shared.push_samples(&samples));
        shared.mark_eof();

        let mut resampler = OutputResampler::new(48_000, 44_100, MIX_CHANNELS, MIX_CHANNELS)
            .expect("output resampler should initialize");
        let mut output = vec![0.0; 441 * MIX_CHANNELS];
        resampler.fill_output(&mut output, MIX_CHANNELS, &shared);

        assert!(output.iter().any(|sample| sample.abs() > 0.001));
        assert!(shared.played_sample_count() > 0);
        assert!(shared.played_sample_count() <= input_frames as u64);
    }

    #[test]
    fn output_resampler_discards_pending_pcm_when_decode_generation_changes() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            1.0,
            8.0,
            &DspSettings::default(),
        );
        let mut resampler = OutputResampler::new(48_000, 44_100, MIX_CHANNELS, MIX_CHANNELS)
            .expect("output resampler should initialize");
        resampler.decode_generation = shared.current_decode_generation();
        resampler.converted_pending.extend([0.75, -0.75]);
        resampler.converted_scratch.extend([0.5, -0.5]);
        resampler.device_output.extend([0.25, -0.25]);

        shared.reset_for_decode_resume(0.0, &DspSettings::default());
        resampler.sync_decode_generation(&shared);

        assert!(resampler.converted_pending.is_empty());
        assert!(resampler.converted_scratch.is_empty());
        assert!(resampler.device_output.is_empty());
        assert_eq!(resampler.generation_fade_elapsed, 0);
        assert!(resampler.generation_fade_frames > 0);

        resampler.device_output.resize(MIX_CHANNELS * 2, 1.0);
        resampler.apply_generation_fade();
        assert!(resampler.device_output[0] > 0.0);
        assert!(resampler.device_output[0] < 0.01);
        assert!(resampler.device_output[2] > resampler.device_output[0]);
    }

    #[test]
    fn reserved_output_resampler_does_not_grow_rust_buffers_in_callback() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            1.0,
            8.0,
            &DspSettings::default(),
        );
        shared.paused.store(false, Ordering::Release);
        assert!(shared.push_samples(&vec![0.25; 4096 * MIX_CHANNELS]));
        shared.mark_eof();

        let mut resampler = OutputResampler::new(48_000, 44_100, MIX_CHANNELS, MIX_CHANNELS)
            .expect("output resampler should initialize");
        resampler
            .reserve_realtime_capacity(512)
            .expect("realtime buffers should reserve");
        let capacities = (
            resampler.converted_pending.capacity(),
            resampler.input_scratch.capacity(),
            resampler.converted_scratch.capacity(),
            resampler.device_output.capacity(),
        );
        let mut output = vec![0.0; 512 * MIX_CHANNELS];

        resampler.fill_output(&mut output, MIX_CHANNELS, &shared);

        assert_eq!(
            capacities,
            (
                resampler.converted_pending.capacity(),
                resampler.input_scratch.capacity(),
                resampler.converted_scratch.capacity(),
                resampler.device_output.capacity(),
            )
        );
    }

    #[test]
    fn output_resampler_maps_stereo_to_device_channels() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(44_100),
            1.0,
            8.0,
            &DspSettings::default(),
        );
        shared.paused.store(false, Ordering::Release);
        let mut samples = Vec::new();
        for frame in 0..4096 {
            let value = frame as f32 / 4096.0;
            samples.push(value);
            samples.push(-value);
        }
        assert!(shared.push_samples(&samples));
        shared.mark_eof();

        let mut resampler = OutputResampler::new(44_100, 48_000, MIX_CHANNELS, 4)
            .expect("output resampler should initialize");
        let mut output = vec![0.0; 512 * 4];
        resampler.fill_output(&mut output, 4, &shared);

        assert!(output
            .chunks_exact(4)
            .any(|frame| frame[0].abs() > 0.001 || frame[1].abs() > 0.001));
        assert!(output.chunks_exact(4).all(|frame| frame[2] == 0.0));
        assert!(output.chunks_exact(4).all(|frame| frame[3] == 0.0));
    }

    #[test]
    fn output_resampler_holds_partial_pending_audio_during_underflow() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(44_100),
            1.0,
            8.0,
            &DspSettings::default(),
        );
        shared.paused.store(false, Ordering::Release);

        let input_frames = 2048usize;
        let mut samples = Vec::with_capacity(input_frames * MIX_CHANNELS);
        for frame in 0..input_frames {
            let value = (frame as f32 + 1.0) / input_frames as f32;
            samples.push(value);
            samples.push(-value);
        }
        assert!(shared.push_samples(&samples));

        let mut resampler = OutputResampler::new(44_100, 48_000, MIX_CHANNELS, MIX_CHANNELS)
            .expect("output resampler should initialize");
        let mut first_output = vec![0.0; 64 * MIX_CHANNELS];
        resampler.fill_output(&mut first_output, MIX_CHANNELS, &shared);
        assert!(first_output.iter().any(|sample| sample.abs() > 0.001));

        let mut underflow_output = vec![0.0; 131_072 * MIX_CHANNELS];
        resampler.fill_output(&mut underflow_output, MIX_CHANNELS, &shared);

        assert!(underflow_output.iter().all(|sample| *sample == 0.0));
        assert_eq!(shared.output_underrun_count(), 1);
    }

    #[test]
    fn shared_output_path_records_underrun_for_all_backends() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            1.0,
            8.0,
            &DspSettings::default(),
        );
        shared.paused.store(false, Ordering::Release);

        let mut output = vec![0.0; 256 * MIX_CHANNELS];
        let mut scratch = Vec::new();
        fill_output_reusing(&mut output, MIX_CHANNELS, &shared, &mut scratch);

        assert_eq!(shared.output_underrun_count(), 1);
    }

    #[test]
    fn resampled_output_path_records_underrun_for_all_backends() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(44_100),
            1.0,
            8.0,
            &DspSettings::default(),
        );
        shared.paused.store(false, Ordering::Release);
        let mut resampler = OutputResampler::new(44_100, 48_000, MIX_CHANNELS, MIX_CHANNELS)
            .expect("output resampler should initialize");

        let mut output = vec![0.0; 256 * MIX_CHANNELS];
        resampler.fill_output(&mut output, MIX_CHANNELS, &shared);

        assert_eq!(shared.output_underrun_count(), 1);
    }

    // 以下测试依赖 cpal 类型与非 Windows 平台的实现，与实现侧的 cfg 门控保持一致。
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn requested_cpal_buffer_frames_follow_audio_buffer_secs() {
        let config = StreamConfig {
            channels: 2,
            sample_rate: 48_000,
            buffer_size: BufferSize::Default,
        };

        assert_eq!(requested_cpal_buffer_frames(0.2, &config), Some(9_600));
        assert_eq!(requested_cpal_buffer_frames(0.0, &config), None);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn cpal_fixed_buffer_supported_checks_range_and_unknown() {
        let config = StreamConfig {
            channels: 2,
            sample_rate: 48_000,
            buffer_size: BufferSize::Default,
        };
        let matching_range = cpal::SupportedStreamConfigRange::new(
            2,
            44_100,
            96_000,
            SupportedBufferSize::Range {
                min: 256,
                max: 9_600,
            },
            SampleFormat::F32,
        );
        let too_small_range = cpal::SupportedStreamConfigRange::new(
            2,
            44_100,
            96_000,
            SupportedBufferSize::Range {
                min: 256,
                max: 4_800,
            },
            SampleFormat::F32,
        );
        let unknown_range = cpal::SupportedStreamConfigRange::new(
            2,
            44_100,
            96_000,
            SupportedBufferSize::Unknown,
            SampleFormat::F32,
        );

        assert!(cpal_fixed_buffer_supported_in_ranges(
            [matching_range],
            SampleFormat::F32,
            &config,
            9_600
        ));
        assert!(!cpal_fixed_buffer_supported_in_ranges(
            [too_small_range],
            SampleFormat::F32,
            &config,
            9_600
        ));
        assert!(!cpal_fixed_buffer_supported_in_ranges(
            [unknown_range],
            SampleFormat::F32,
            &config,
            9_600
        ));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn cpal_stream_config_with_requested_buffer_keeps_default_when_fixed_unsupported() {
        let config = StreamConfig {
            channels: 2,
            sample_rate: 48_000,
            buffer_size: BufferSize::Default,
        };
        let stream_config = cpal_stream_config_with_fixed_buffer_support(config, 9_600, false);

        assert_eq!(stream_config.buffer_size, BufferSize::Default);

        let fixed_config = cpal_stream_config_with_fixed_buffer_support(config, 9_600, true);
        assert_eq!(fixed_config.buffer_size, BufferSize::Fixed(9_600));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn cpal_output_error_classification_keeps_xrun_nonfatal() {
        assert_eq!(
            classify_cpal_output_error(ErrorKind::Xrun, "auto"),
            CpalOutputErrorAction::Ignore { reason: "xrun" }
        );
    }

    #[test]
    fn local_output_paths_apply_linear_volume_once() {
        fn render(position: f32, sample_rate: u32, channels: usize) -> Vec<f32> {
            let shared = SharedAudio::new(
                MixFormat::stereo_f32(48_000),
                1.0,
                8.0,
                &DspSettings::default(),
            );
            shared.set_volume(position);
            shared.paused.store(false, Ordering::Release);
            let samples: Vec<f32> = (0..4096)
                .flat_map(|frame| {
                    let value = 0.25 * (frame as f32 * 0.1).sin();
                    [value, -value]
                })
                .collect();
            assert!(shared.push_samples(&samples));
            shared.mark_eof();
            let mut output = vec![0.0; 256 * channels];
            if sample_rate == 48_000 {
                fill_output_reusing(&mut output, channels, &shared, &mut Vec::new());
            } else {
                let mut resampler =
                    OutputResampler::new(48_000, sample_rate, MIX_CHANNELS, channels)
                        .expect("output resampler should initialize");
                resampler.fill_output(&mut output, channels, &shared);
            }
            // Output conversion must not change the position stored for controls/fades.
            assert_eq!(shared.volume(), position);
            output
        }

        for (sample_rate, channels) in [(48_000, 2), (48_000, 4), (44_100, 2), (44_100, 4)] {
            let full_volume = render(1.0, sample_rate, channels);
            assert!(full_volume.iter().any(|sample| sample.abs() > 0.01));
            for position in [0.0, 0.1, 0.3, 0.5, 0.8] {
                let output = render(position, sample_rate, channels);
                for (sample, full_sample) in output.iter().zip(&full_volume) {
                    assert!(
                        (sample - full_sample * position).abs() < 0.000001,
                        "position {position} at {sample_rate} Hz/{channels} channels: {sample} != {}",
                        full_sample * position
                    );
                }
            }
        }
    }

    #[test]
    fn output_signal_compensation_is_independent_of_volume_and_track_gain() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.2,
            8.0,
            &DspSettings::default(),
        );
        let gain = crate::OutputGain::unity();
        let render = |volume, mut pcm: [f32; 4]| {
            process_output_signal(&mut pcm, 2, 48_000, gain.apply(volume), &shared);
            pcm
        };
        let quiet = [0.25, -0.25, 0.25, -0.25];
        assert_eq!(render(0.5, quiet), [0.125, -0.125, 0.125, -0.125]);
        assert!(gain.set_db(3.7));
        let boosted = render(0.5, quiet);
        assert!(boosted[0] > 0.125 && boosted[0] < boosted[2]);
        assert!((boosted[2] - 0.191386).abs() < 1e-5);
        assert_eq!(boosted[3], -boosted[2]);
        for invalid in [f64::NAN, f64::INFINITY, -1.0, 6.1] {
            assert!(!gain.set_db(invalid));
        }
        assert_eq!(render(0.5, quiet)[2], boosted[2]);
        shared.set_normalization_gain_db(-3.7);
        assert!(shared.push_samples(&quiet));
        let mut normalized = [0.; 4];
        assert_eq!(shared.pop_into(&mut normalized), 2);
        assert!((render(0.5, normalized)[2] - 0.125).abs() < 1e-5);
        assert!(gain.set_db(6.0));
        let loud = render(1.5, [1., -1., 1., -1.]);
        assert!(loud.iter().all(|s| s.abs() <= 1. && s.abs() > 0.95));
        assert_eq!(render(0., quiet)[2], 0.);
        assert!(gain.set_db(0.));
        assert_eq!(render(1., quiet)[2], 0.25);
    }

    #[test]
    fn output_signal_ramps_between_buffer_gains_without_steps() {
        let mix_format = MixFormat::stereo_f32(48_000);
        let settings = DspSettings::default();
        let shared = SharedAudio::new(mix_format, 0.2, 8.0, &settings);

        // First buffer establishes the applied gain (no history -> direct apply).
        let mut first = [1.0f32; 8];
        process_output_signal(&mut first, 2, 48_000, 0.2, &shared);
        assert!(first.iter().all(|sample| (sample - 0.2).abs() < 0.0001));

        // Second buffer targets a higher gain and must ramp per frame from the
        // previously applied value instead of jumping.
        let mut second = [1.0f32; 8];
        process_output_signal(&mut second, 2, 48_000, 0.6, &shared);
        // 4 frames ramping 0.2 -> 0.6 in equal steps of 0.1, ending exactly on target.
        let expected = [0.3f32, 0.3, 0.4, 0.4, 0.5, 0.5, 0.6, 0.6];
        for (sample, expected) in second.iter().zip(expected) {
            assert!(
                (sample - expected).abs() < 0.0001,
                "ramped sample {sample} != expected {expected}"
            );
        }
        // Both channels of one frame share the same gain.
        assert_eq!(second[0], second[1]);

        // A steady third buffer applies the target uniformly again.
        let mut third = [1.0f32; 4];
        process_output_signal(&mut third, 2, 48_000, 0.6, &shared);
        assert!(third.iter().all(|sample| (sample - 0.6).abs() < 0.0001));
    }

    #[test]
    fn output_signal_ramp_history_resets_with_output_start() {
        let mix_format = MixFormat::stereo_f32(48_000);
        let settings = DspSettings::default();
        let shared = SharedAudio::new(mix_format, 0.2, 8.0, &settings);

        let mut first = [1.0f32; 4];
        process_output_signal(&mut first, 2, 48_000, 1.0, &shared);
        assert_eq!(shared.applied_output_gain(), Some(1.0));

        shared.prepare_output_start();
        assert_eq!(shared.applied_output_gain(), None);

        // After a stream restart the new target applies directly, no ramp from 1.0.
        let mut second = [1.0f32; 4];
        process_output_signal(&mut second, 2, 48_000, 0.25, &shared);
        assert!(second.iter().all(|sample| (sample - 0.25).abs() < 0.0001));
    }

    #[test]
    fn output_signal_applies_latest_normalization_gain() {
        let mix_format = MixFormat::stereo_f32(48_000);
        let mut settings = DspSettings::default();
        let shared = SharedAudio::new(mix_format, 0.2, 8.0, &settings);
        let mut output = [0.25, -0.25];

        settings.normalization_gain_db = 6.0;
        shared.update_dsp_settings(&settings);
        assert!(shared.push_samples(&output));
        assert_eq!(shared.pop_into(&mut output), 1);
        process_output_signal(&mut output, 2, 48_000, 0.5, &shared);

        let expected = 0.25 * 0.5 * settings.normalization_gain_linear();
        assert!((output[0] - expected).abs() < 0.00001);
        assert!((output[1] + expected).abs() < 0.00001);
    }

    #[test]
    fn output_signal_soft_limits_normalization_gain_overload() {
        let mix_format = MixFormat::stereo_f32(48_000);
        let mut settings = DspSettings::default();
        let shared = SharedAudio::new(mix_format, 0.2, 8.0, &settings);
        let mut output = [0.9, -0.9];

        settings.normalization_gain_db = 3.0;
        shared.update_dsp_settings(&settings);
        assert!(shared.push_samples(&output));
        assert_eq!(shared.pop_into(&mut output), 1);
        process_output_signal(&mut output, 2, 48_000, 1.0, &shared);

        assert!(output[0] < 1.0);
        assert!(output[0] > 0.95);
        assert!(output[1] > -1.0);
        assert!(output[1] < -0.95);
    }

    #[test]
    fn output_signal_preserves_process_unit_limiter_below_unity_gain() {
        let mix_format = MixFormat::stereo_f32(48_000);
        let settings = DspSettings::default();
        let shared = SharedAudio::new(mix_format, 0.2, 8.0, &settings);
        shared.set_effect_limiter_active_for_test(true);
        let mut output = [0.98, -0.98];

        process_output_signal(&mut output, 2, 48_000, 1.0, &shared);

        assert_eq!(output, [0.98, -0.98]);
    }

    #[test]
    fn summed_decks_are_peak_protected_even_when_provider_has_a_limiter() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.2,
            8.0,
            &DspSettings::default(),
        );
        shared.set_effect_limiter_active_for_test(true);
        let mut output = [1.5, -1.5];
        process_output_signal(&mut output, 2, 48_000, 1.0, &shared);
        assert!(output
            .iter()
            .all(|sample| sample.is_finite() && sample.abs() <= 1.0));
    }

    #[test]
    fn boosted_normalization_preserves_in_range_samples_and_caps_overs() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.2,
            8.0,
            &DspSettings::default(),
        );
        let mut settings = DspSettings::default();
        settings.normalization_gain_db = 6.0;
        shared.update_dsp_settings(&settings);
        shared.set_effect_limiter_active_for_test(true);
        // Normalization is baked into the samples by pop_into; the callback only applies
        // volume. A final scaled sample at 0.97 must pass untouched, while a true
        // overshoot (mixed decks > unity even after per-deck limiting) is still capped.
        let mut output = [0.97, 1.5];
        process_output_signal(&mut output, 2, 48_000, 1.0, &shared);
        assert!(
            (output[0] - 0.97).abs() < 1e-5,
            "in-range boosted sample must pass unchanged, got {}",
            output[0]
        );
        assert!(
            output[1].is_finite() && output[1].abs() <= 1.0,
            "overshoot must be capped, got {}",
            output[1]
        );
    }

    #[test]
    fn output_signal_ignores_non_finite_normalization_gain() {
        let mix_format = MixFormat::stereo_f32(48_000);
        let mut settings = DspSettings::default();
        let shared = SharedAudio::new(mix_format, 0.2, 8.0, &settings);
        let mut output = [0.25, -0.25];

        settings.normalization_gain_db = f32::NAN;
        shared.update_dsp_settings(&settings);
        assert!(shared.push_samples(&output));
        assert_eq!(shared.pop_into(&mut output), 1);
        process_output_signal(&mut output, 2, 48_000, 0.5, &shared);

        assert_eq!(output, [0.125, -0.125]);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn cpal_output_error_classification_marks_route_errors_recoverable() {
        assert_eq!(
            classify_cpal_output_error(ErrorKind::DeviceChanged, "auto"),
            CpalOutputErrorAction::Ignore {
                reason: "device-changed"
            }
        );
        assert_eq!(
            classify_cpal_output_error(ErrorKind::DeviceChanged, "hw:0,0"),
            CpalOutputErrorAction::Ignore {
                reason: "device-changed"
            }
        );
        assert_eq!(
            classify_cpal_output_error(ErrorKind::DeviceNotAvailable, "hw:0,0"),
            CpalOutputErrorAction::Recover {
                reason: "device-not-available"
            }
        );
        assert_eq!(
            classify_cpal_output_error(ErrorKind::StreamInvalidated, "hw:0,0"),
            CpalOutputErrorAction::Recover {
                reason: "stream-invalidated"
            }
        );
        assert_eq!(
            classify_cpal_output_error(ErrorKind::BackendError, "auto"),
            CpalOutputErrorAction::Escalate { reason: "backend" }
        );
    }

    #[test]
    fn disconnect_recovery_reason_excludes_default_device_changes() {
        assert!(super::super::is_disconnect_recovery_reason(
            "device-not-available"
        ));
        assert!(super::super::is_disconnect_recovery_reason(
            "stream-invalidated"
        ));
        assert!(!super::super::is_disconnect_recovery_reason(
            "device-changed"
        ));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn cpal_default_buffer_range_uses_min_as_conservative_estimate() {
        let estimate = cpal_host_controlled_buffer_estimate_from_values(
            None,
            &SupportedBufferSize::Range {
                min: 512,
                max: 9_600,
            },
        );

        assert_eq!(estimate.frames, 512);
        assert_eq!(estimate.mode, "host_controlled");
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn cpal_runtime_buffer_size_overrides_default_range_estimate() {
        let estimate = cpal_host_controlled_buffer_estimate_from_values(
            Some(2_048),
            &SupportedBufferSize::Range {
                min: 512,
                max: 9_600,
            },
        );

        assert_eq!(estimate.frames, 2_048);
        assert_eq!(estimate.mode, "host_controlled");
    }
}
