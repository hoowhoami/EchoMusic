use super::*;

pub struct SeekTask {
    position: f64,
    request_seq: u64,
}

pub(crate) struct SeekPlan {
    pub(crate) shared: Arc<SharedAudio>,
    pub(crate) was_paused: bool,
    /// Track the UI is on when the seek was issued (decides which deck a seek during a
    /// song transition applies to).
    pub(crate) track_seq: u64,
    pub(crate) url: String,
    pub(crate) audio_stream_ordinal: Option<usize>,
    pub(crate) generation: u64,
    pub(crate) request_seq: u64,
    pub(crate) config: PlayerConfig,
    pub(crate) interrupt: Option<Arc<AtomicBool>>,
    pub(crate) decode_commands: Option<SyncSender<decoder::DecodeCommand>>,
}

fn is_seek_plan_current(plan: &SeekPlan) -> napi::Result<bool> {
    with_runtime(|runtime| {
        let Some(session) = runtime.session.as_ref() else {
            return Ok(false);
        };
        Ok(Arc::ptr_eq(&session.shared, &plan.shared)
            && session.shared.is_decode_generation_current(plan.generation)
            && runtime.is_seek_request_current(plan.request_seq))
    })
}

pub(crate) fn mark_seek_plan_failed(plan: &SeekPlan) -> napi::Result<()> {
    let interrupt = plan.interrupt.clone();
    let request_seq = plan.request_seq;
    let shared = plan.shared.clone();
    let generation = plan.generation;
    call_core_command("mark-seek-failed", move |runtime| {
        runtime.clear_pending_seek_restart(interrupt.as_ref());
        if !runtime.is_seek_request_current(request_seq) {
            return Ok(());
        }
        let matches_plan = runtime.session.as_ref().is_some_and(|session| {
            Arc::ptr_eq(&session.shared, &shared)
                && session.shared.is_decode_generation_current(generation)
        });
        if !matches_plan {
            return Ok(());
        }
        runtime.clear_seek_restore_paused_if_current(request_seq);
        let Some(session) = runtime.session.as_mut() else {
            return Ok(());
        };
        session.shared.mark_decode_failed();
        session.shared.paused.store(true, Ordering::Release);
        runtime.state.playing = false;
        runtime.state.paused = true;
        set_runtime_core_state(runtime, PlaybackCoreState::Error, "seek-error");
        emit_runtime_event(runtime, PlayerEvent::state_change(runtime.state.clone()));
        schedule_idle_output_release_for_runtime(runtime);
        Ok(())
    })
}

pub(crate) fn open_decoder_at_position(
    plan: &SeekPlan,
    position: f64,
) -> napi::Result<decoder::DecoderData> {
    let mut decoder = if let Some(interrupt) = plan.interrupt.as_ref() {
        decoder::DecoderData::open(
            plan.url.clone(),
            plan.audio_stream_ordinal,
            Some(plan.shared.mix_format.sample_rate),
            interrupt.clone(),
            plan.config.packet_cache_options_for_url(&plan.url),
            &plan.config.stream_options(),
        )
    } else {
        open_decoder(
            plan.url.clone(),
            plan.audio_stream_ordinal,
            Some(plan.shared.mix_format.sample_rate),
            plan.config.packet_cache_options_for_url(&plan.url),
            &plan.config.stream_options(),
        )
    }
    .map_err(napi::Error::from_reason)?;

    if position > 0.0 {
        decoder
            .prepare_cancellable_seek(position, || {
                !is_latest_seek_request_seq(plan.request_seq)
                    || !plan.shared.is_decode_generation_current(plan.generation)
            })
            .map_err(napi::Error::from_reason)?;
        decoder.confirm_playback_restart_when_audio_ready(position);
    } else {
        decoder.confirm_playback_restart_when_audio_ready(position);
    }

    Ok(decoder)
}

pub(crate) fn attach_restarted_decoder(
    plan: &SeekPlan,
    decoder: decoder::DecoderData,
    position: f64,
    defer_restart_events_until_audio_ready: bool,
) -> napi::Result<()> {
    let mut decoder = Some(decoder);
    let interrupt = plan.interrupt.clone();
    let request_seq = plan.request_seq;
    let shared = plan.shared.clone();
    let generation = plan.generation;
    let was_paused = plan.was_paused;
    let config = plan.config.clone();
    call_core_command("attach-restarted-decoder", move |runtime| {
        runtime.clear_pending_seek_restart(interrupt.as_ref());
        if !runtime.is_seek_request_current(request_seq) {
            return Ok(());
        }
        let matches_plan = runtime.session.as_ref().is_some_and(|session| {
            Arc::ptr_eq(&session.shared, &shared)
                && session.shared.is_decode_generation_current(generation)
        });
        if !matches_plan {
            return Ok(());
        }
        let restore_paused = runtime.take_seek_restore_paused(request_seq, was_paused);
        let Some(session) = runtime.session.as_mut() else {
            return Ok(());
        };
        let decoder = decoder
            .take()
            .ok_or_else(|| napi::Error::from_reason("decoder already attached".to_string()))?;
        let source_sample_format = decoder.source_sample_format();
        session
            .shared
            .set_source_sample_format(source_sample_format);
        session.shared.set_preferred_output_sample_format(
            config.resolve_output_sample_format(source_sample_format),
        );
        session.shared.bind_interrupt(decoder.decoder_interrupt());
        let (decode_thread, decode_commands) =
            decoder::spawn_decode_worker(decoder, session.shared.clone(), generation)
                .map_err(napi::Error::from_reason)?;
        session.decode_thread = Some(decode_thread);
        session.decode_commands = Some(decode_commands);
        session
            .shared
            .paused
            .store(restore_paused, Ordering::Release);
        runtime.state.time_pos = position;
        runtime.state.playing = !restore_paused;
        runtime.state.paused = restore_paused;
        set_runtime_core_state(
            runtime,
            if restore_paused {
                PlaybackCoreState::Paused
            } else {
                PlaybackCoreState::Playing
            },
            "seek-complete",
        );
        if !defer_restart_events_until_audio_ready {
            emit_runtime_event(runtime, PlayerEvent::time_update(position));
        }
        Ok(())
    })
}

fn restore_seek_playback_state(
    plan: &SeekPlan,
    position: f64,
    reason: &'static str,
) -> napi::Result<()> {
    let shared = plan.shared.clone();
    let generation = plan.generation;
    let request_seq = plan.request_seq;
    let was_paused = plan.was_paused;
    call_core_command("restore-seek-playback-state", move |runtime| {
        let Some(shared) = runtime.session.as_ref().and_then(|session| {
            (Arc::ptr_eq(&session.shared, &shared)
                && session.shared.is_decode_generation_current(generation)
                && runtime.is_seek_request_current(request_seq))
            .then(|| session.shared.clone())
        }) else {
            return Ok(());
        };
        let restore_paused = runtime.take_seek_restore_paused(request_seq, was_paused);
        shared.paused.store(restore_paused, Ordering::Release);
        runtime.state.time_pos = position;
        runtime.state.playing = !restore_paused;
        runtime.state.paused = restore_paused;
        set_runtime_core_state(
            runtime,
            if restore_paused {
                PlaybackCoreState::Paused
            } else {
                PlaybackCoreState::Playing
            },
            reason,
        );
        emit_runtime_event(runtime, PlayerEvent::state_change(runtime.state.clone()));
        Ok(())
    })
}

#[cfg(test)]
thread_local! {
    static AFTER_SEEK_COMMAND_ENQUEUED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
}

fn publish_seek_command(
    shared: &SharedAudio,
    sender: &SyncSender<decoder::DecodeCommand>,
    command: decoder::DecodeCommand,
) -> Result<(), TrySendError<decoder::DecodeCommand>> {
    // 本地或缓存定位可能在发送线程恢复前完成；必须先唤醒再发布命令，
    // 避免解码线程清除临时唤醒后，又留下没有待处理命令的唤醒状态。
    shared.request_decode_interrupt();
    let result = sender.try_send(command);
    #[cfg(test)]
    if result.is_ok() {
        AFTER_SEEK_COMMAND_ENQUEUED.with(|hook| {
            if let Some(after_enqueue) = hook.borrow_mut().take() {
                after_enqueue();
            }
        });
    }
    result
}

fn try_seek_current_decoder(plan: &SeekPlan, position: f64) -> napi::Result<bool> {
    let Some(sender) = plan.decode_commands.as_ref() else {
        return Ok(false);
    };
    if !is_seek_plan_current(plan)? {
        return Ok(true);
    }

    // Retry loop for transient channel-full conditions.  The decoder drains the command
    // queue once per decode iteration; a Full error means the decoder is mid-frame but
    // will clear the backlog in <~20 ms.  Retrying avoids the expensive reopen path
    // (~50 ms) when the decoder only needs a moment to catch up.
    const SEEK_COMMAND_RETRIES: u32 = 8;
    let reply_rx = {
        let mut retries = 0u32;
        loop {
            let (reply_tx, reply_rx) = sync_channel(1);
            match publish_seek_command(
                &plan.shared,
                sender,
                decoder::DecodeCommand::Seek {
                    position_secs: position,
                    generation: plan.generation,
                    track_seq: Some(plan.track_seq),
                    reply: reply_tx,
                },
            ) {
                Ok(()) => break reply_rx,
                Err(TrySendError::Full(_)) => {
                    retries += 1;
                    if !is_seek_plan_current(plan)? {
                        return Ok(true);
                    }
                    if retries >= SEEK_COMMAND_RETRIES {
                        emit_shared_event(
                            &plan.shared,
                            PlayerEvent::log(
                                "warn",
                                format!(
                                    "decoder seek command full after {retries} retries; \
                                     falling back to reopen"
                                ),
                            ),
                        );
                        return Ok(false);
                    }
                    // Brief sleep so the decoder can drain its command queue.
                    std::thread::sleep(std::time::Duration::from_millis(2));
                }
                Err(TrySendError::Disconnected(_)) => {
                    if !is_seek_plan_current(plan)? {
                        return Ok(true);
                    }
                    emit_shared_event(
                        &plan.shared,
                        PlayerEvent::log(
                            "warn",
                            "decoder seek command disconnected; falling back to reopen".to_string(),
                        ),
                    );
                    return Ok(false);
                }
            }
        }
    };

    // A network demuxer may need a fresh HTTP range request before it can acknowledge the
    // command. Reopening after the local two-second budget cancels that useful request and starts
    // the same slow operation again. Keep the short bound for local files, but let remote seeks
    // finish within a bounded portion of the configured network timeout.
    let command_timeout = plan.config.seek_timeout_for_url(&plan.url);
    let started = Instant::now();
    let reply = loop {
        if !is_seek_plan_current(plan)? {
            return Ok(true);
        }
        let remaining = command_timeout.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            break Err(RecvTimeoutError::Timeout);
        }
        match reply_rx.recv_timeout(remaining.min(Duration::from_millis(100))) {
            Err(RecvTimeoutError::Timeout) => continue,
            result => break result,
        }
    };
    match reply {
        Ok(Ok(())) => {
            restore_seek_playback_state(plan, position, "seek-command")?;
            Ok(true)
        }
        Ok(Err(err)) => {
            if !is_seek_plan_current(plan)? {
                return Ok(true);
            }
            emit_shared_event(
                &plan.shared,
                PlayerEvent::log(
                    "warn",
                    format!("decoder seek command failed; falling back to reopen: {err}"),
                ),
            );
            Ok(false)
        }
        Err(RecvTimeoutError::Timeout) => {
            if !is_seek_plan_current(plan)? {
                return Ok(true);
            }
            emit_shared_event(
                &plan.shared,
                PlayerEvent::log(
                    "warn",
                    "decoder seek command timed out; falling back to reopen".to_string(),
                ),
            );
            Ok(false)
        }
        Err(RecvTimeoutError::Disconnected) => {
            if !is_seek_plan_current(plan)? {
                return Ok(true);
            }
            emit_shared_event(
                &plan.shared,
                PlayerEvent::log(
                    "warn",
                    "decoder seek command disconnected; falling back to reopen".to_string(),
                ),
            );
            Ok(false)
        }
    }
}

fn prepare_reopen_seek_plan(previous: &SeekPlan, position: f64) -> napi::Result<Option<SeekPlan>> {
    let interrupt = Arc::new(AtomicBool::new(false));
    let previous_shared = previous.shared.clone();
    let previous_generation = previous.generation;
    let request_seq = previous.request_seq;
    let was_paused = previous.was_paused;
    call_core_command("prepare-reopen-seek", move |runtime| {
        if !runtime.is_seek_request_current(request_seq) {
            return Ok(None);
        }
        let Some(session) = runtime.session.as_mut() else {
            return Ok(None);
        };
        if !Arc::ptr_eq(&session.shared, &previous_shared)
            || !session
                .shared
                .is_decode_generation_current(previous_generation)
        {
            return Ok(None);
        }
        runtime.seek_restart_interrupt = Some(interrupt.clone());
        session.shared.paused.store(true, Ordering::Release);
        session.shared.request_decode_stop();
        session.stop_decode_background("seek-fallback");
        let generation = session
            .shared
            .reset_for_decode_resume(position, &runtime.dsp_settings);
        runtime.state.time_pos = position;
        runtime.state.playing = false;
        runtime.state.paused = true;
        Ok(runtime.current_url.clone().map(|url| SeekPlan {
            shared: session.shared.clone(),
            was_paused,
            track_seq: runtime.current_seq,
            url,
            audio_stream_ordinal: runtime.current_audio_stream_ordinal,
            generation,
            request_seq,
            config: runtime.config.clone(),
            interrupt: Some(interrupt),
            decode_commands: None,
        }))
    })
}

// Independent filter queues can contain different amounts of old-tempo PCM.
// Start all lanes at the same source frame when a speed change commits. Issue
// the request on the dispatcher so a later user seek/load always supersedes it.
pub(super) fn apply_with_tempo_sync(
    name: &'static str,
    apply: impl FnOnce(&mut PlayerRuntime) -> napi::Result<()> + Send + 'static,
) -> napi::Result<()> {
    let pending = call_core_command(name, move |runtime| {
        let before = runtime.dsp_settings.speed;
        apply(runtime)?;
        if before == runtime.dsp_settings.speed || runtime.seek_restore_paused.is_some() {
            return Ok(None);
        }
        Ok(runtime
            .session
            .as_ref()
            .filter(|s| s.shared.lanes.get().is_some())
            .map(|s| SeekTask {
                position: s.shared.position_secs(),
                request_seq: next_seek_request_seq(),
            }))
    })?;
    if let Some(mut task) = pending {
        task.compute()?;
    }
    Ok(())
}

impl Task for SeekTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let position = self.position.max(0.0);
        let request_seq = self.request_seq;
        if !is_latest_seek_request_seq(request_seq) {
            return Ok(());
        }
        let plan = call_core_command("begin-seek", move |runtime| {
            if !runtime.accept_seek_request_seq(request_seq) {
                return Ok(None);
            }
            runtime.cancel_pending_source_open();
            let Some(url) = runtime.current_url.clone() else {
                return Ok(None);
            };
            let Some((shared, decode_commands)) = runtime
                .session
                .as_ref()
                .map(|session| (session.shared.clone(), session.decode_commands.clone()))
            else {
                return Ok(None);
            };
            let was_paused = runtime.begin_seek_restore_paused();
            set_runtime_core_state(runtime, PlaybackCoreState::Seeking, "seek");
            runtime.cancel_pending_seek_restart();
            runtime.cancel_pending_gapless_prepare();
            retire_prepared_next_background(runtime.prepared_next.take(), "seek");
            runtime.armed_transition_request = None;
            shared.paused.store(true, Ordering::Release);
            let generation = shared.reset_for_decode_resume(position, &runtime.dsp_settings);
            runtime.state.time_pos = position;
            runtime.state.playing = false;
            runtime.state.paused = true;
            emit_runtime_event(runtime, PlayerEvent::seek(position));
            Ok(Some(SeekPlan {
                shared,
                was_paused,
                track_seq: runtime.current_seq,
                url,
                audio_stream_ordinal: runtime.current_audio_stream_ordinal,
                generation,
                request_seq,
                config: runtime.config.clone(),
                interrupt: None,
                decode_commands,
            }))
        })?;

        let Some(plan) = plan else {
            return Ok(());
        };

        if let Err(error) = crate::multitrack::seek_auxiliaries(&plan, position) {
            if !is_seek_plan_current(&plan)? {
                return Ok(());
            }
            mark_seek_plan_failed(&plan)?;
            return Err(error);
        }
        if try_seek_current_decoder(&plan, position)? {
            return Ok(());
        }

        let Some(plan) = prepare_reopen_seek_plan(&plan, position)? else {
            return Ok(());
        };

        match open_decoder_at_position(&plan, position)
            .and_then(|decoder| attach_restarted_decoder(&plan, decoder, position, true))
        {
            Ok(()) => Ok(()),
            Err(err) => {
                if !is_seek_plan_current(&plan)? {
                    return Ok(());
                }
                mark_seek_plan_failed(&plan)?;
                emit_event(
                    PlayerEvent::error(
                        events::PlayerErrorCode::Seek,
                        format!("failed to seek playback: {err}"),
                    )
                    .with_playback_context(plan.shared.current_track_seq(), plan.generation),
                );
                Err(err)
            }
        }
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

#[napi]
pub fn seek(time: f64) -> AsyncTask<SeekTask> {
    invalidate_source_open_requests();
    let request_seq = next_seek_request_seq();
    // Cancel analysis before queuing async work so it cannot occupy all worker slots
    // while the user's seek waits to begin.
    if RUNTIME_READY.load(Ordering::Acquire) {
        let _ = call_core_command("prioritize-user-seek", move |runtime| {
            if is_latest_seek_request_seq(request_seq) {
                runtime.cancel_pending_lane_attachment();
                runtime.cancel_pending_gapless_prepare();
                retire_prepared_next_background(runtime.prepared_next.take(), "seek-request");
                runtime.armed_transition_request = None;
            }
            Ok(())
        });
    }
    AsyncTask::new(SeekTask {
        position: time,
        request_seq,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::{FilterInput, MixFormat};

    fn test_decoder() -> decoder::DecoderData {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("vendor/ffmpeg-audio/crates/ffmpeg_audio/tests/assets/seek_test.aac");
        decoder::DecoderData::open(
            path.to_string_lossy().into_owned(),
            None,
            Some(48_000),
            Arc::new(AtomicBool::new(false)),
            ffmpeg_audio::PacketCacheOptions::default(),
            &crate::stream::StreamOptions::default(),
        )
        .expect("test asset decoder")
    }

    #[test]
    fn seek_acknowledged_before_sender_returns_keeps_decoder_reading() {
        let shared = Arc::new(SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.05,
            8.0,
            &DspSettings::default(),
        ));
        let decoder = test_decoder();
        let interrupt = decoder.interrupt_handle();
        shared.bind_interrupt(decoder.decoder_interrupt());
        let (worker, sender) = decoder::spawn_decode_worker(decoder, shared.clone(), 0).unwrap();
        let generation = shared.reset_for_decode_resume(0.0, &DspSettings::default());
        let (reply, replied) = sync_channel(1);
        let acknowledgement = Arc::new(Mutex::new(None));
        let observed = acknowledgement.clone();
        AFTER_SEEK_COMMAND_ENQUEUED.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                // 暂停发送线程，确保真实解码线程完成定位并清除唤醒后才继续。
                *observed.lock().unwrap() = Some(replied.recv_timeout(Duration::from_secs(1)));
            }));
        });
        let published = publish_seek_command(
            &shared,
            &sender,
            decoder::DecodeCommand::Seek {
                position_secs: 0.0,
                generation,
                track_seq: None,
                reply,
            },
        );
        let interrupted_after_acknowledgement = interrupt.load(Ordering::Acquire);
        let drain_shared = shared.clone();
        let (drained, received) = sync_channel(1);
        let drain = thread::spawn(move || {
            let mut frames = 0;
            // 消费量超过有界解码队列，不能由定位前的残留帧伪造继续解码。
            while frames < 12_000 {
                match drain_shared.pop_decoded_for_filter(drain_shared.current_filter_generation())
                {
                    FilterInput::Frame(chunk) => frames += chunk.frames,
                    _ => break,
                }
            }
            let _ = drained.send(frames);
        });
        let produced = received.recv_timeout(Duration::from_secs(1));
        // 先停止并回收线程，再断言；竞态回归时也不留下忙循环或等待线程。
        shared.request_stop();
        worker.join().unwrap();
        drain.join().unwrap();
        assert!(published.is_ok());
        assert!(matches!(
            acknowledgement.lock().unwrap().as_ref(),
            Some(Ok(Ok(())))
        ));
        assert!(!interrupted_after_acknowledgement);
        assert!(
            matches!(produced, Ok(frames) if frames >= 12_000),
            "decoder must continue beyond its bounded queue: {produced:?}"
        );
    }

    #[test]
    fn full_seek_command_wakes_consumer_on_every_publish_attempt() {
        let shared = SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.05,
            8.0,
            &DspSettings::default(),
        );
        let mut decoder = test_decoder();
        let interrupt = decoder.interrupt_handle();
        shared.bind_interrupt(decoder.decoder_interrupt());
        let (sender, _receiver) = sync_channel(1);
        assert!(sender.try_send(decoder::DecodeCommand::Stop).is_ok());
        for _ in 0..2 {
            let (reply, _replied) = sync_channel(1);
            assert!(matches!(
                publish_seek_command(
                    &shared,
                    &sender,
                    decoder::DecodeCommand::Seek {
                        position_secs: 0.0,
                        generation: shared.current_decode_generation(),
                        track_seq: None,
                        reply,
                    },
                ),
                Err(TrySendError::Full(_))
            ));
            assert!(!interrupt.load(Ordering::Acquire));
            // 精确定位可能留下已解码的裁剪帧；越过这些帧后，消费者仍应退出包等待。
            assert!((0..32).any(|_| decoder.decode_next_chunk().is_err()));
            // 真正定位清除临时唤醒，下一次发布必须重新唤醒同一个消费者。
            decoder.prepare_cancellable_seek(0.0, || false).unwrap();
        }
        assert!(!shared.should_stop_decoding());
    }
}
