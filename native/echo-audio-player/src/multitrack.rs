//! Persistent local stems. Only slot zero has a PlaybackSession and an AO.
use super::*;
use shared::lanes::{Auxiliary, LaneDecoder, MultiBus, MAX_LANES};

#[derive(Clone, Default)]
pub(crate) struct LaneSource {
    pub(crate) url: String,
    pub(crate) ordinal: Option<usize>,
}

/// 过渡分轨保留地址顺序及音轨选择，禁止按 URL 去重或丢弃空地址后错位配对。
pub(super) fn transition_lane_sources(
    urls: &[String],
    track_ids: Option<&[u32]>,
) -> Result<Vec<LaneSource>, String> {
    if urls.len() > MAX_LANES - 1 || urls.iter().any(|url| url.trim().is_empty()) {
        return Err("invalid transition audio sources".into());
    }
    if let Some(ids) = track_ids {
        if ids.len() != urls.len() || ids.iter().any(|id| *id > 256) {
            return Err("invalid transition audio track selection".into());
        }
    }
    Ok(urls
        .iter()
        .enumerate()
        .map(|(index, url)| LaneSource {
            url: url.clone(),
            ordinal: track_ids
                .and_then(|ids| ids.get(index))
                .and_then(|id| audio_stream_ordinal_from_track_id((*id).into())),
        })
        .collect())
}

#[napi]
pub fn set_stem_balance(position: f64) -> napi::Result<()> {
    shared::lanes::set_stem_balance(position)
}

#[napi]
pub fn load_lanes(
    urls: Vec<String>,
    seq: Option<f64>,
    start_position: Option<f64>,
    tracks: Option<Vec<u32>>,
) -> napi::Result<AsyncTask<LoadFileTask>> {
    if !(2..=MAX_LANES).contains(&urls.len()) || urls.iter().any(|s| s.trim().is_empty()) {
        return Err(napi::Error::from_reason(
            "expected two or three audio sources",
        ));
    }
    if output::airplay_tap::is_enabled() {
        return Err(napi::Error::from_reason(
            "multi-source playback does not support AirPlay",
        ));
    }
    let tracks = tracks.unwrap_or_else(|| vec![0; urls.len()]);
    if tracks.len() != urls.len() || tracks.iter().any(|id| *id > 256) {
        return Err(napi::Error::from_reason("invalid audio track selection"));
    }
    let mut sources = urls.into_iter().zip(tracks).map(|(url, id)| LaneSource {
        url,
        ordinal: audio_stream_ordinal_from_track_id(id.into()),
    });
    let primary = sources.next().unwrap();
    call_core_command("cancel-lane-open", |runtime| {
        runtime.cancel_pending_source_open();
        Ok(())
    })?;
    invalidate_seek_requests();
    cancel_runtime_fade();
    Ok(AsyncTask::new(LoadFileTask {
        url: primary.url,
        auxiliaries: sources.collect(),
        seq: seq.unwrap_or_default().max(0.) as u64,
        start_position: normalize_load_start_position(start_position),
        audio_stream_ordinal: primary.ordinal,
        open_request_seq: next_source_open_request_seq(),
        interrupt: Arc::new(AtomicBool::new(false)),
    }))
}

fn open(
    source: &LaneSource,
    config: &PlayerConfig,
    seq: u64,
    interrupt: Arc<AtomicBool>,
) -> Result<decoder::DecoderData, String> {
    let decoder = open_decoder_with_interrupt(
        source.url.clone(),
        source.ordinal,
        None,
        interrupt,
        config.packet_cache_options_for_url(&source.url),
        &config.stream_options().for_sequence(seq),
    )?;
    if decoder.is_live() {
        return Err("live inputs cannot be aligned to a file timeline".into());
    }
    Ok(decoder)
}

pub(super) fn prepare(
    main: &Arc<SharedAudio>,
    urls: Vec<LaneSource>,
    config: &PlayerConfig,
    position: f64,
    duration: f64,
    interrupt: Arc<AtomicBool>,
    open_request_seq: u64,
) -> Result<(), String> {
    if urls.is_empty() {
        return Ok(());
    }
    let settings = main.dsp_settings();
    let mut aux = Vec::with_capacity(urls.len());
    main.set_lane_duration(duration);
    main.set_lane_position(position);
    for (index, url) in urls.into_iter().enumerate() {
        // 每路使用独立的 I/O 标记；请求序号取消后，即使 seek 重置标记也不能复活。
        let lane_interrupt = Arc::new(AtomicBool::new(false));
        {
            let mut guard = runtime_guard();
            let runtime = guard.as_mut().filter(|runtime| {
                runtime.source_open_is_current(open_request_seq, &interrupt)
                    && !source_open_cancelled(open_request_seq, &interrupt)
            }).ok_or_else(|| SOURCE_OPEN_CANCELLED.to_string())?;
            runtime.lane_open_interrupts.push(lane_interrupt.clone());
        }
        let cancelled = || source_open_cancelled(open_request_seq, &interrupt);
        if cancelled() {
            return Err(SOURCE_OPEN_CANCELLED.to_string());
        }
        let mut data = open(&url, config, main.current_track_seq(), lane_interrupt)
            .map_err(|error| {
                if cancelled() {
                    SOURCE_OPEN_CANCELLED.to_string()
                } else {
                    format!("audio lane {} open failed: {error}", index + 1)
                }
            })?;
        if position > 0. {
            seek_source_open(&mut data, position, open_request_seq, &interrupt)?;
            data.set_discard_before_secs(Some(position));
        }
        if cancelled() {
            return Err(SOURCE_OPEN_CANCELLED.to_string());
        }
        let graph = audio_graph::AudioFilterGraph::new(main.mix_format, &settings)
            .map_err(|e| format!("audio lane {} DSP initialization failed: {e}", index + 1))?;
        if cancelled() {
            return Err(SOURCE_OPEN_CANCELLED.to_string());
        }
        let shared = Arc::new(SharedAudio::with_output_buffer(
            main.mix_format,
            config.audio_buffer_secs,
            config.playback_stall_timeout_secs,
            &settings,
        ));
        shared.set_secondary();
        shared.set_track_seq(main.current_track_seq());
        shared.set_lane_duration(data.duration_secs());
        shared.bind_interrupt(data.interrupt_handle());
        let filter = filter::spawn_filter_thread_with_graph(shared.clone(), Some(graph))?;
        let mut lane = Auxiliary {
            shared,
            filter: Some(filter),
            decoder: Mutex::new(LaneDecoder {
                url,
                thread: None,
                commands: None,
            }),
        };
        if data.duration_secs() > 0. && position >= data.duration_secs() {
            lane.shared.mark_eof();
            aux.push(lane);
            continue;
        }
        let (handle, commands) = decoder::spawn_decode_worker(
            data,
            lane.shared.clone(),
            lane.shared.current_decode_generation(),
        )?;
        let worker = lane.decoder.get_mut().unwrap_or_else(|e| e.into_inner());
        worker.thread = Some(handle);
        worker.commands = Some(commands);
        aux.push(lane);
    }
    if source_open_cancelled(open_request_seq, &interrupt) {
        return Err(SOURCE_OPEN_CANCELLED.to_string());
    }
    main.lanes
        .set(MultiBus::new(aux))
        .map_err(|_| "audio lanes already initialized".to_string())
}

/// 为过渡期间的下一首准备一组分轨通道（人声/伴奏）。通道从 `position` 开始解码，
/// 与下一首主轨的过渡入点对齐；由调用方在过渡开始时挂接到 lanes 总线。
/// 通道自身的响度归一化设为 `normalization_gain_db`（下一首的响度增益）。
pub(super) fn prepare_transition_aux(
    main: &Arc<SharedAudio>,
    urls: Vec<LaneSource>,
    config: &PlayerConfig,
    position: f64,
    interrupt: Arc<AtomicBool>,
    normalization_gain_db: f32,
) -> Result<Vec<Auxiliary>, String> {
    if urls.is_empty() {
        return Ok(Vec::new());
    }
    let settings = main.dsp_settings();
    let mut aux = Vec::with_capacity(urls.len());
    for (index, url) in urls.into_iter().enumerate() {
        if interrupt.load(Ordering::Acquire) {
            return Err("next source preparation cancelled".into());
        }
        let lane_interrupt = interrupt.clone();
        let mut data = open(&url, config, main.current_track_seq(), lane_interrupt)
            .map_err(|e| format!("transition audio lane {} open failed: {e}", index + 1))?;
        if position > 0. {
            data.seek(position)?;
            data.set_discard_before_secs(Some(position));
        }
        let graph = audio_graph::AudioFilterGraph::new(main.mix_format, &settings)
            .map_err(|e| format!("transition audio lane {} DSP initialization failed: {e}", index + 1))?;
        let shared = Arc::new(SharedAudio::with_output_buffer(
            main.mix_format,
            config.audio_buffer_secs,
            config.playback_stall_timeout_secs,
            &settings,
        ));
        shared.set_secondary();
        shared.set_normalization_gain_db(normalization_gain_db);
        shared.set_track_seq(main.current_track_seq());
        shared.set_lane_duration(data.duration_secs());
        shared.bind_interrupt(data.interrupt_handle());
        let filter = filter::spawn_filter_thread_with_graph(shared.clone(), Some(graph))?;
        let mut lane = Auxiliary {
            shared,
            filter: Some(filter),
            decoder: Mutex::new(LaneDecoder {
                url,
                thread: None,
                commands: None,
            }),
        };
        if data.duration_secs() > 0. && position >= data.duration_secs() {
            lane.shared.mark_eof();
            aux.push(lane);
            continue;
        }
        let (handle, commands) = decoder::spawn_decode_worker(
            data,
            lane.shared.clone(),
            lane.shared.current_decode_generation(),
        )?;
        let worker = lane.decoder.get_mut().unwrap_or_else(|e| e.into_inner());
        worker.thread = Some(handle);
        worker.commands = Some(commands);
        aux.push(lane);
    }
    Ok(aux)
}

fn restart_auxiliary(
    lane: &Auxiliary,
    data: decoder::DecoderData,
    url: LaneSource,
    position: f64,
    settings: &DspSettings,
) -> napi::Result<()> {
    let mut worker = lane.decoder.lock().unwrap_or_else(|e| e.into_inner());
    lane.shared.request_decode_stop();
    if let Some(tx) = worker.commands.take() {
        let _ = tx.try_send(decoder::DecodeCommand::Stop);
    }
    if let Some(handle) = worker.thread.take() {
        shared::session::join_decode_background(handle, "lane");
    }
    let generation = lane.shared.reset_for_decode_resume(position, settings);
    lane.shared.set_lane_duration(data.duration_secs());
    // Seeking beyond a shorter lane must not flush tempo/filter padding
    // into the mix or leave the paused lane waiting for that tail to drain.
    worker.url = url;
    if data.duration_secs() > 0. && position >= data.duration_secs() {
        lane.shared.mark_eof();
        return Ok(());
    }
    lane.shared.bind_interrupt(data.interrupt_handle());
    let (handle, commands) = decoder::spawn_decode_worker(data, lane.shared.clone(), generation)
        .map_err(napi::Error::from_reason)?;
    worker.thread = Some(handle);
    worker.commands = Some(commands);
    Ok(())
}

// Secondary workers may already have exited at EOF. Reposition those readers
// before the primary seek acknowledgement releases the shared output.
pub(super) fn seek_auxiliaries(plan: &SeekPlan, position: f64) -> napi::Result<()> {
    let Some(bus) = plan.shared.lanes.get() else {
        return Ok(());
    };
    for (index, url) in bus.urls().into_iter().enumerate() {
        let interrupt = Arc::new(AtomicBool::new(false));
        let current = |runtime: &PlayerRuntime| {
            runtime
                .session
                .as_ref()
                .is_some_and(|s| Arc::ptr_eq(&s.shared, &plan.shared))
                && plan.shared.is_decode_generation_current(plan.generation)
                && runtime.is_seek_request_current(plan.request_seq)
        };
        if !with_runtime(|runtime| {
            if !current(runtime) {
                return Ok(false);
            }
            runtime.seek_restart_interrupt = Some(interrupt.clone());
            Ok(true)
        })? {
            return Ok(());
        }
        let candidate =
            open(&url, &plan.config, plan.track_seq, interrupt.clone()).and_then(|mut data| {
                if position > 0. {
                    data.seek(position)?;
                    data.set_discard_before_secs(Some(position));
                }
                Ok(data)
            });
        with_runtime(|runtime| {
            runtime.clear_pending_seek_restart(Some(&interrupt));
            if !current(runtime) {
                return Ok(());
            }
            let data = candidate.map_err(napi::Error::from_reason)?;
            restart_auxiliary(
                &plan.shared.auxiliaries()[index],
                data,
                url,
                position,
                &runtime.dsp_settings,
            )
        })?;
    }
    Ok(())
}

/// Replace one reader at the current mix cursor, preserving the other readers,
/// the device and the transport intent. Opening is off the dispatcher.
pub struct ReplaceLaneTask {
    slot: usize,
    url: String,
    sequence: u64,
    request: u64,
}

#[napi]
pub fn replace_lane(slot: u32, url: String, sequence: f64) -> AsyncTask<ReplaceLaneTask> {
    AsyncTask::new(ReplaceLaneTask {
        slot: slot as usize,
        url,
        sequence: sequence as u64,
        request: next_source_open_request_seq(),
    })
}

impl Task for ReplaceLaneTask {
    type Output = ();
    type JsValue = ();
    fn resolve(&mut self, _env: Env, _output: ()) -> napi::Result<()> {
        Ok(())
    }
    fn compute(&mut self) -> napi::Result<()> {
        let Self {
            slot,
            sequence,
            request,
            ..
        } = *self;
        let url = self.url.clone();
        let interrupt = Arc::new(AtomicBool::new(false));
        let guard = interrupt.clone();
        let (main, config) = call_core_command("begin-replace-lane", move |runtime| {
            let main = runtime
                .session
                .as_ref()
                .map(|s| s.shared.clone())
                .filter(|m| {
                    m.lanes.get().is_some()
                        && !m.lane_transition_active()
                        && slot <= m.auxiliaries().len()
                        && m.current_track_seq() == sequence
                        && is_latest_source_open_request_seq(request)
                })
                .ok_or_else(|| napi::Error::from_reason("audio lane is not active"))?;
            runtime.begin_source_open(request, guard);
            Ok((main, runtime.config.clone()))
        })?;
        let source = LaneSource { url, ordinal: None };
        let mut candidate = open(&source, &config, sequence, interrupt.clone());
        // No callback can advance either queue during positioning. The device
        // continues rendering silence and pause/play intent remains untouched.
        let position = if candidate.is_ok() {
            let bus = main.lanes.get().unwrap();
            bus.replacing.store(true, Ordering::SeqCst);
            bus.wait_for_callback();
            main.lane_position()
        } else {
            0.
        };
        if position > 0. {
            candidate = candidate.and_then(|mut data| {
                data.seek(position)?;
                data.set_discard_before_secs(Some(position));
                Ok(data)
            });
        }
        let active = main.clone();
        let result = call_core_command("replace-lane", move |runtime| {
            if !runtime.clear_source_open_if_current(request, &interrupt) {
                return Ok(());
            }
            let Some(session) = runtime
                .session
                .as_mut()
                .filter(|s| Arc::ptr_eq(&s.shared, &active))
            else {
                return Ok(());
            };
            let data = candidate.map_err(napi::Error::from_reason)?;
            if slot > 0 {
                return restart_auxiliary(
                    &active.auxiliaries()[slot - 1],
                    data,
                    source,
                    position,
                    &runtime.dsp_settings,
                );
            }
            let duration = data.duration_secs();
            let metadata = data.embedded_metadata();
            active.request_decode_stop();
            session.stop_decode_background("lane-primary");
            let generation = active.reset_for_decode_resume(position, &runtime.dsp_settings);
            active.set_lane_duration(duration);
            active.set_lane_position(position);
            active.bind_interrupt(data.interrupt_handle());
            active.set_source_sample_format(data.source_sample_format());
            let (handle, commands) = decoder::spawn_decode_worker(data, active.clone(), generation)
                .map_err(napi::Error::from_reason)?;
            session.decode_thread = Some(handle);
            session.decode_commands = Some(commands);
            runtime.current_url = Some(source.url);
            runtime.current_audio_stream_ordinal = source.ordinal;
            runtime.embedded_metadata = Some(metadata);
            runtime.state.duration = duration;
            emit_runtime_event(runtime, PlayerEvent::duration_change(duration));
            Ok(())
        });
        main.lanes
            .get()
            .unwrap()
            .replacing
            .store(false, Ordering::Release);
        result
    }
}

#[napi]
pub fn set_lane_volume(slot: u32, volume: f64) -> napi::Result<()> {
    shared::lanes::set_lane_volume(slot as usize, volume)
}
#[napi]
pub fn lane_volume(slot: u32) -> Option<f64> {
    shared::lanes::lane_volume(slot as usize)
}
#[napi]
pub fn get_lane_state(slot: u32) -> Option<serde_json::Value> {
    let state = shared::lanes::lane_state(slot as usize)?;
    Some(serde_json::json!({
        "volume":state.volume,"duration":state.duration,"bufferedFrames":state.buffered_frames,
        "underruns":state.underruns,"ended":state.ended,"failed":state.failed,"paused":state.paused
    }))
}

#[cfg(test)]
mod transition_lane_tests {
    use super::*;

    #[test]
    fn same_url_stems_keep_distinct_audio_stream_ordinals() {
        // 同一文件第一轨为伴奏、第二轨为人声，滑块槽位仍是人声在前。
        let urls = vec!["stems.mkv".into(), "stems.mkv".into()];
        let sources = transition_lane_sources(&urls, Some(&[2, 1])).unwrap();
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].url, sources[1].url);
        assert_eq!(sources[0].ordinal, Some(1));
        assert_eq!(sources[1].ordinal, Some(0));
    }

    #[test]
    fn standalone_stems_and_legacy_requests_use_default_streams() {
        let urls = vec!["vocal.flac".into(), "accompaniment.flac".into()];
        for ids in [None, Some(&[0, 0][..])] {
            let sources = transition_lane_sources(&urls, ids).unwrap();
            assert_eq!(sources[0].url, "vocal.flac");
            assert_eq!(sources[1].url, "accompaniment.flac");
            assert!(sources.iter().all(|source| source.ordinal.is_none()));
        }
    }

    #[test]
    fn invalid_track_mapping_is_rejected_instead_of_selecting_default() {
        let urls = vec!["stems.mkv".into(), "stems.mkv".into()];
        for ids in [&[2][..], &[2, 1, 0][..], &[257, 1][..]] {
            assert!(transition_lane_sources(&urls, Some(ids)).is_err());
        }
    }

    #[test]
    fn empty_url_is_rejected_without_shifting_track_ids() {
        let urls = vec!["".into(), "stems.mkv".into()];
        assert!(transition_lane_sources(&urls, Some(&[2, 1])).is_err());
        assert!(transition_lane_sources(&[], None).unwrap().is_empty());
    }
}
