//! 共享/独占输出模式切换时的采样率重建。
//!
//! 独占 + 自动采样率按音源采样率建立管线；只重启输出线程会沿用切换前
//! 共享会话的设备混音率（常见为 48 kHz），表现为"在线音乐仍被重采样到
//! 48k"。切换前先探测当前音源，目标采样率与现有会话不一致时冻结旧管线、
//! 按新配置重建音源，提交后再恢复播放状态；失败时保留旧会话与原配置。

use super::*;

/// 一次输出模式切换的重建计划（未冻结前）。
#[derive(Clone)]
struct OutputModePlan {
    previous_config: PlayerConfig,
    next_config: PlayerConfig,
    url: String,
    audio_stream_ordinal: Option<usize>,
    seq: u64,
    shared: Arc<SharedAudio>,
}

/// 已冻结的旧管线快照；重建失败时据此恢复。
#[derive(Clone)]
struct FrozenOutputMode {
    previous_config: PlayerConfig,
    next_config: PlayerConfig,
    shared: Arc<SharedAudio>,
    seq: u64,
    position: f64,
    was_playing: bool,
    dsp_settings: DspSettings,
    spatial_file_path: Option<String>,
    pause_on_device_disconnect: bool,
}

/// 应用新的输出设备/模式。采样率策略为自动且独占开关发生变化时，
/// 按当前音源采样率重建会话；其余情况沿用只重启输出的行为。
pub(crate) fn switch_output(device: String, exclusive: bool) -> napi::Result<()> {
    let plan = call_core_command_blocking("plan-output-mode-switch", move |runtime| {
        let mut next = runtime.config.clone();
        next.set_audio_device(&device);
        next.exclusive_output = exclusive;
        let rebuild = runtime.config.exclusive_output != next.exclusive_output
            && next.audio_samplerate == crate::config::AudioSampleratePolicy::Auto
            && runtime.session.is_some()
            && runtime.current_url.is_some()
            && runtime.source_open_interrupt.is_none()
            && !matches!(
                runtime.core_state,
                PlaybackCoreState::Loading | PlaybackCoreState::Seeking
            );
        if !rebuild {
            return restart_output_for_runtime(runtime, next, true).map(|_| None);
        }
        let Some(session) = runtime.session.as_ref() else {
            return Ok(None);
        };
        Ok(Some(OutputModePlan {
            previous_config: runtime.config.clone(),
            next_config: next,
            url: runtime.current_url.clone().unwrap_or_default(),
            audio_stream_ordinal: runtime.current_audio_stream_ordinal,
            seq: runtime.current_seq,
            shared: session.shared.clone(),
        }))
    })?;
    let Some(plan) = plan else {
        return Ok(());
    };

    // 探测当前音源采样率。网络源需要先建立连接；探测结果只用于选择引擎混音率。
    let interrupt = Arc::new(AtomicBool::new(false));
    let probe = open_decoder_with_interrupt(
        plan.url.clone(),
        plan.audio_stream_ordinal,
        None,
        interrupt.clone(),
        plan.next_config.packet_cache_options_for_url(&plan.url),
        &plan.next_config.stream_options(),
    );
    let probe = match probe {
        Ok(decoder) => decoder,
        Err(error) => {
            // 探测失败不阻断模式切换：沿用旧会话采样率，先让新输出可用。
            emit_event(PlayerEvent::log(
                "warn",
                format!(
                    "audio output mode rate probe failed; keeping current engine mix rate: {error}"
                ),
            ));
            return apply_output_mode_without_rebuild(plan.next_config.clone());
        }
    };
    let source_sample_rate = probe.source_sample_rate();
    let output_hint = if plan.next_config.exclusive_output {
        None
    } else {
        crate::device::preferred_output_sample_rate(&plan.next_config.audio_device, false)
    };
    let target_mix_sample_rate = plan
        .next_config
        .resolve_initial_mix_sample_rate(source_sample_rate, output_hint);
    if target_mix_sample_rate == plan.shared.mix_format.sample_rate {
        // 采样率不变：保持现有会话与缓冲，只重启输出线程。
        drop(probe);
        return apply_output_mode_without_rebuild(plan.next_config.clone());
    }

    let request_seq = next_source_open_request_seq();
    let frozen = call_core_command_blocking("freeze-output-mode-rebuild", {
        let plan = plan.clone();
        let interrupt = interrupt.clone();
        move |runtime| {
            let current_matches = runtime
                .session
                .as_ref()
                .is_some_and(|session| Arc::ptr_eq(&session.shared, &plan.shared))
                && runtime.current_seq == plan.seq
                && runtime.current_url.as_deref() == Some(plan.url.as_str());
            if !current_matches {
                return Ok(None);
            }
            let Some(session) = runtime.session.as_ref() else {
                return Ok(None);
            };
            let was_playing = runtime.state.playing && !runtime.state.paused;
            let position = if runtime.state.duration > 0.0 {
                session.shared.position_secs()
            } else {
                0.0
            };
            // 冻结旧管线：立即停止可听输出，位置以此刻为准，重建完成后再恢复。
            session.shared.paused.store(true, Ordering::Release);
            runtime.cancel_pending_gapless_prepare();
            runtime.armed_transition_request = None;
            runtime.cancel_idle_output_release();
            runtime.begin_source_open(request_seq, interrupt);
            set_runtime_core_state(
                runtime,
                PlaybackCoreState::OutputReconfig,
                "output-rate-rebuild",
            );
            Ok(Some(FrozenOutputMode {
                previous_config: plan.previous_config.clone(),
                next_config: plan.next_config.clone(),
                shared: plan.shared.clone(),
                seq: plan.seq,
                position,
                was_playing,
                dsp_settings: runtime.dsp_settings.clone(),
                spatial_file_path: runtime.spatial_file_path.clone(),
                pause_on_device_disconnect: runtime.pause_on_device_disconnect,
            }))
        }
    })?;
    let Some(frozen) = frozen else {
        // 探测期间状态被新的加载/切源改变：不能声称成功却没应用模式，
        // 退回只重启输出的旧行为，保证引擎配置与前端设置一致。
        return apply_output_mode_without_rebuild(plan.next_config.clone());
    };

    emit_event(PlayerEvent::log(
        "info",
        format!(
            "audio output mode sample rate rebuild: source_sample_rate={source_sample_rate}, previous_engine_mix_sample_rate={}, requested_engine_mix_sample_rate={target_mix_sample_rate}, exclusive={}, position_secs={:.3}",
            plan.shared.mix_format.sample_rate,
            plan.next_config.exclusive_output,
            frozen.position
        ),
    ));

    let prepared = prepare_source_with_decoder(
        plan.shared
            .lanes
            .get()
            .map(|bus| bus.urls())
            .unwrap_or_default(),
        plan.url.clone(),
        plan.audio_stream_ordinal,
        plan.seq,
        frozen.position,
        frozen.next_config.clone(),
        frozen.dsp_settings.clone(),
        frozen.spatial_file_path.clone(),
        frozen.pause_on_device_disconnect,
        interrupt.clone(),
        request_seq,
        Some(probe),
        // 延迟打开输出：旧输出在提交阶段退役后再启动新流，避免独占端点互斥。
        false,
    );
    let prepared = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            restore_frozen_output(frozen, request_seq, &interrupt)?;
            return Err(napi::Error::from_reason(error));
        }
    };

    let mut prepared = Some(prepared);
    let interrupt_for_commit = interrupt.clone();
    let fallback_config = plan.next_config.clone();
    call_core_command_blocking("commit-output-mode-rebuild", move |runtime| {
        if !runtime.clear_source_open_if_current(request_seq, &interrupt_for_commit) {
            if let Some(prepared) = prepared.take() {
                prepared.session.stop_background();
            }
            // 已被新的源请求取代：仍要落盘新的输出模式配置，避免前端与引擎
            // 设置不一致；复用旧会话按现有采样率重启输出。
            return restart_output_for_runtime(runtime, fallback_config, true);
        }
        let Some(prepared) = prepared.take() else {
            return Ok(());
        };
        let stale = runtime.current_seq != frozen.seq
            || !runtime
                .session
                .as_ref()
                .is_some_and(|session| Arc::ptr_eq(&session.shared, &frozen.shared));
        if stale {
            prepared.session.stop_background();
            return restart_output_for_runtime(runtime, fallback_config, true);
        }
        runtime.config = frozen.next_config.clone();
        apply_prepared_source(runtime, prepared);
        if frozen.was_playing {
            // 共享端点刚在 apply 中退役；打开独占流要等音频服务释放声卡。
            let wait_for_release =
                !frozen.previous_config.exclusive_output && frozen.next_config.exclusive_output;
            if let Err(error) =
                resume_runtime_playback_with_release_wait(runtime, false, wait_for_release)
            {
                // 新输出起不来（独占不可用等）：配置回退到切换前，避免引擎与
                // 前端设置不一致；新会话保留为暂停态，可继续用共享输出播放。
                runtime.config = frozen.previous_config.clone();
                let _ = restart_output_for_runtime(runtime, frozen.previous_config.clone(), false);
                return Err(error);
            }
        }
        Ok(())
    })?;
    Ok(())
}

/// 不重建会话，只应用新的输出设备/模式（旧行为）。
fn apply_output_mode_without_rebuild(next_config: PlayerConfig) -> napi::Result<()> {
    call_core_command_blocking("apply-output-mode-without-rebuild", move |runtime| {
        restart_output_for_runtime(runtime, next_config, true)
    })
}

/// 重建失败：恢复旧配置并解冻原会话，保证探测失败不打断现有播放。
fn restore_frozen_output(
    frozen: FrozenOutputMode,
    request_seq: u64,
    interrupt: &Arc<AtomicBool>,
) -> napi::Result<()> {
    let interrupt = interrupt.clone();
    call_core_command_blocking("restore-output-mode-rebuild", move |runtime| {
        if !runtime.clear_source_open_if_current(request_seq, &interrupt) {
            // 已被更新的源请求取代：由新请求负责后续状态。
            return Ok(());
        }
        runtime.config = frozen.previous_config.clone();
        if let Some(session) = runtime
            .session
            .as_ref()
            .filter(|session| Arc::ptr_eq(&session.shared, &frozen.shared))
        {
            session
                .shared
                .paused
                .store(!frozen.was_playing, Ordering::Release);
        }
        set_runtime_core_state(
            runtime,
            if frozen.was_playing {
                PlaybackCoreState::Playing
            } else {
                PlaybackCoreState::Paused
            },
            "output-rate-rebuild-restored",
        );
        Ok(())
    })?;
    Ok(())
}
