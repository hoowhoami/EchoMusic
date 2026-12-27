//! Persistent local stems. Only slot zero has a PlaybackSession and an AO.
use super::*;
use shared::lanes::{Auxiliary, LaneDecoder, MultiBus, MAX_LANES};

#[derive(Clone, Default)]
pub(crate) struct LaneSource {
    pub(crate) url: String,
    pub(crate) ordinal: Option<usize>,
    pub(crate) candidate_urls: Vec<String>,
    pub(crate) shared_input: Option<Arc<crate::stream::shared_input::SharedInput>>,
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
            ..LaneSource::default()
        })
        .collect())
}

/// 保留槽位与音轨映射，候选仅在槽内去重，不能按 URL 合并人声/伴奏。
pub(super) fn lane_sources_with_candidates(
    urls: &[String],
    tracks: Option<&[u32]>,
    candidates: Option<&[Vec<String>]>,
) -> Result<Vec<LaneSource>, String> {
    let mut sources = transition_lane_sources(urls, tracks)?;
    if let Some(candidates) = candidates {
        if candidates.len() != sources.len()
            || candidates.iter().flatten().any(|url| url.trim().is_empty())
        {
            return Err("invalid audio lane candidate mapping".into());
        }
        for (source, candidates) in sources.iter_mut().zip(candidates) {
            for candidate in std::iter::once(&source.url).chain(candidates) {
                if !source.candidate_urls.contains(candidate) {
                    source.candidate_urls.push(candidate.clone());
                }
            }
        }
    }
    Ok(sources)
}

/// 按同一容器地址分组准备分轨：每个候选先校验首段可播放 PCM，所有指定音轨都通过后
/// 才认领该候选；网络容器只下载一次并在各音轨间复用，本地文件直接打开且不做整文件缓存。
fn prepare_stem_inputs(
    sources: &[LaneSource],
    config: &PlayerConfig,
    sequence: u64,
    mut new_interrupt: impl FnMut() -> Arc<AtomicBool>,
    is_cancelled: impl Fn() -> bool,
) -> Result<Vec<(LaneSource, decoder::DecoderData)>, String> {
    let mut inputs: Vec<(usize, LaneSource, decoder::DecoderData)> =
        Vec::with_capacity(sources.len());
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for (index, source) in sources.iter().enumerate() {
        if let Some(group) = groups
            .iter_mut()
            .find(|group| sources[group[0]].url == source.url)
        {
            group.push(index);
        } else {
            groups.push(vec![index]);
        }
    }
    for group in groups {
        if is_cancelled() {
            return Err("stem preparation cancelled".into());
        }
        let first = &sources[group[0]];
        let mut seen = std::collections::HashSet::new();
        let mut selected: Result<Vec<(usize, LaneSource, decoder::DecoderData)>, String> =
            Err("no common stem source".to_string());
        for (candidate_index, url) in std::iter::once(&first.url)
            .chain(&first.candidate_urls)
            .enumerate()
        {
            if is_cancelled() {
                return Err("stem preparation cancelled".into());
            }
            if !seen.insert(url.as_str()) {
                continue;
            }
            // 同容器两轨必须选同一个候选，不能让两条车道的地址/音轨错配。
            if group.iter().any(|index| {
                let source = &sources[*index];
                source.url != *url && !source.candidate_urls.contains(url)
            }) {
                continue;
            }
            // 独立文件不能悄悄塌缩到同一个备用地址。
            if inputs.iter().any(|(_, source, _)| source.url == *url) {
                continue;
            }
            let attempt = (|| -> Result<Vec<(usize, LaneSource, decoder::DecoderData)>, String> {
                // 网络容器复用整份下载快照；本地文件按路径直接打开。
                let shared_input = if stream::is_network_url(url) {
                    Some(crate::stream::shared_input::SharedInput::download(
                        url,
                        new_interrupt(),
                        &config.stream_options().for_sequence(sequence),
                    )?)
                } else {
                    None
                };
                let mut selected_group = Vec::with_capacity(group.len());
                for index in &group {
                    if is_cancelled() {
                        return Err("stem preparation cancelled".into());
                    }
                    let source = LaneSource {
                        url: url.clone(),
                        ordinal: sources[*index].ordinal,
                        candidate_urls: sources[*index].candidate_urls.clone(),
                        shared_input: shared_input.clone(),
                    };
                    let mut data = open(&source, config, sequence, new_interrupt())?;
                    data.prime_stem()?;
                    selected_group.push((*index, source, data));
                }
                Ok(selected_group)
            })();
            match attempt {
                Ok(group_inputs) => {
                    let cache_bytes = group_inputs
                        .first()
                        .and_then(|(_, source, _)| source.shared_input.as_ref())
                        .map(|input| input.len().to_string())
                        .unwrap_or_else(|| "-".to_string());
                    echo_native_log::info(format!(
                        "分轨输入就绪：候选={} 音轨数={} 下载字节={}",
                        candidate_index + 1,
                        group.len(),
                        cache_bytes
                    ));
                    selected = Ok(group_inputs);
                    break;
                }
                Err(error) => {
                    if is_cancelled() {
                        return Err("stem preparation cancelled".into());
                    }
                    echo_native_log::warn(format!(
                        "分轨候选 {} 不可用，继续尝试备用：{}",
                        candidate_index + 1,
                        error
                    ));
                    selected = Err(error);
                }
            }
        }
        if is_cancelled() {
            return Err("stem preparation cancelled".into());
        }
        inputs.extend(selected?);
    }
    // 分组会合并不相邻的同地址分轨，输出必须恢复槽位顺序。
    inputs.sort_by_key(|(index, _, _)| *index);
    Ok(inputs
        .into_iter()
        .map(|(_, source, data)| (source, data))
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
    candidate_urls: Option<Vec<Vec<String>>>,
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
    if candidate_urls.as_ref().is_some_and(|candidates| {
        candidates.len() != urls.len()
            || candidates.iter().flatten().any(|url| url.trim().is_empty())
    }) {
        return Err(napi::Error::from_reason(
            "invalid audio lane candidate mapping",
        ));
    }
    let mut sources = urls
        .into_iter()
        .zip(tracks)
        .enumerate()
        .map(|(index, (url, id))| LaneSource {
            url,
            ordinal: audio_stream_ordinal_from_track_id(id.into()),
            candidate_urls: candidate_urls
                .as_ref()
                .and_then(|candidates| candidates.get(index))
                .cloned()
                .unwrap_or_default(),
            ..LaneSource::default()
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

/// 每次请求独立分配 token。cancelled 不交给 reader，seek 不能将其复活。
pub(crate) struct LaneAttachmentRequest {
    sequence: u64,
    main: Arc<SharedAudio>,
    generation: u64,
    cancelled: AtomicBool,
    interrupts: Mutex<Vec<Arc<AtomicBool>>>,
}

impl LaneAttachmentRequest {
    fn reader_interrupt(&self) -> Arc<AtomicBool> {
        let mut interrupts = self.interrupts.lock().unwrap_or_else(|e| e.into_inner());
        let interrupt = Arc::new(AtomicBool::new(!self.valid()));
        interrupts.push(interrupt.clone());
        interrupt
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        for io in self
            .interrupts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
        {
            io.store(true, Ordering::Release);
        }
    }

    fn valid(&self) -> bool {
        !self.cancelled.load(Ordering::Acquire)
            && self.main.current_track_seq() == self.sequence
            && self.main.is_decode_generation_current(self.generation)
            && !self.main.should_stop_decoding()
    }

    fn current(&self, runtime: &PlayerRuntime) -> bool {
        self.valid()
            && runtime
                .session
                .as_ref()
                .is_some_and(|s| Arc::ptr_eq(&s.shared, &self.main))
            && runtime
                .lane_attachment
                .as_ref()
                .is_some_and(|r| std::ptr::eq(r.as_ref(), self))
    }
}

/// 确认请求正是当前已驻留的两条分轨。关闭/重新开启或迟到确认不能要求重载主轨。
fn matches_attached_sources(main: &SharedAudio, sources: &[LaneSource]) -> bool {
    let lanes = main.auxiliaries();
    lanes.len() == sources.len()
        && lanes.iter().zip(sources).all(|(lane, source)| {
            let decoder = lane.decoder.lock().unwrap_or_else(|e| e.into_inner());
            (decoder.url.url == source.url || source.candidate_urls.contains(&decoder.url.url))
                && decoder.url.ordinal == source.ordinal
        })
}

pub struct AttachLanesTask {
    sources: Result<Vec<LaneSource>, String>,
    request: Option<Arc<LaneAttachmentRequest>>,
    config: PlayerConfig,
    balance: Option<f64>,
}

/// 不改变主队列、generation、设备或播放意图；失败/过期均解析为 false。
#[napi(ts_return_type = "Promise<boolean>")]
pub fn attach_lanes(
    urls: Vec<String>,
    sequence: f64,
    tracks: Option<Vec<u32>>,
    balance: Option<f64>,
    candidate_urls: Option<Vec<Vec<String>>>,
) -> AsyncTask<AttachLanesTask> {
    let sources = lane_sources_with_candidates(&urls, tracks.as_deref(), candidate_urls.as_deref())
        .and_then(|sources| {
            if sources.len() != 2
                || !sequence.is_finite()
                || sequence < 0.
                || balance.is_some_and(|b| !(-1.0..=1.0).contains(&b))
            {
                return Err("invalid lane attachment".into());
            }
            Ok(sources)
        });
    let expected_sources = sources.as_ref().ok().cloned().unwrap_or_default();
    let registration = if sources.is_ok() && !output::airplay_tap::is_enabled() {
        call_core_command("begin-lane-attachment", move |runtime| {
            let main = runtime
                .session
                .as_ref()
                .map(|s| s.shared.clone())
                .filter(|s| {
                    s.current_track_seq() == sequence as u64
                        && !s.lane_transition_active()
                        && (s.lanes.get().is_none()
                            || matches_attached_sources(s, &expected_sources))
                        && !s.should_stop_decoding()
                        && runtime.seek_restore_paused.is_none()
                });
            let Some(main) = main else {
                return Ok(None);
            };
            runtime.cancel_pending_lane_attachment();
            let request = Arc::new(LaneAttachmentRequest {
                sequence: sequence as u64,
                generation: main.current_decode_generation(),
                main,
                cancelled: AtomicBool::new(false),
                interrupts: Mutex::new(Vec::new()),
            });
            runtime.lane_attachment = Some(request.clone());
            Ok(Some((request, runtime.config.clone())))
        })
        .ok()
        .flatten()
    } else {
        None
    };
    let (request, config) =
        registration.map_or((None, PlayerConfig::default()), |(r, c)| (Some(r), c));
    AsyncTask::new(AttachLanesTask {
        sources,
        request,
        config,
        balance,
    })
}

#[napi]
pub fn cancel_lane_attachment(sequence: Option<f64>) -> napi::Result<()> {
    if sequence.is_some_and(|s| !s.is_finite() || s < 0.) {
        return Err(napi::Error::from_reason("invalid lane attachment sequence"));
    }
    call_core_command("cancel-lane-attachment", move |runtime| {
        if runtime
            .lane_attachment
            .as_ref()
            .is_some_and(|r| sequence.is_none_or(|s| s as u64 == r.sequence))
        {
            runtime.cancel_pending_lane_attachment();
        }
        Ok(())
    })
}

impl AttachLanesTask {
    fn prepare_attachment(
        &self,
        request: &Arc<LaneAttachmentRequest>,
    ) -> Result<Vec<Auxiliary>, String> {
        let main = &request.main;
        let settings = main.dsp_settings();
        let inputs = prepare_stem_inputs(
            self.sources.as_ref().map_err(Clone::clone)?,
            &self.config,
            request.sequence,
            || request.reader_interrupt(),
            || !request.valid(),
        )?;
        let mut lanes = Vec::with_capacity(2);
        for (source, mut data) in inputs {
            if !request.valid() {
                return Err("lane attachment cancelled".into());
            }
            let frame = main.played_sample_count();
            let position = frame as f64 / f64::from(main.mix_format.sample_rate);
            if position > 0. {
                data.prepare_cancellable_seek(position, || !request.valid())?;
                data.set_discard_before_secs(Some(position));
            }
            if !request.valid() {
                return Err("lane attachment cancelled".into());
            }
            let shared = Arc::new(SharedAudio::with_output_buffer(
                main.mix_format,
                self.config.audio_buffer_secs,
                self.config.playback_stall_timeout_secs,
                &settings,
            ));
            shared.set_secondary();
            shared.set_track_seq(request.sequence);
            shared.set_lane_position(position);
            shared.set_lane_duration(data.duration_secs());
            shared.bind_interrupt(data.decoder_interrupt());
            let graph = audio_graph::AudioFilterGraph::new(main.mix_format, &settings)?;
            let filter = filter::spawn_filter_thread_with_graph(shared.clone(), Some(graph))?;
            let mut lane = Auxiliary {
                shared,
                filter: Some(filter),
                decoder: Mutex::new(LaneDecoder {
                    url: source.clone(),
                    thread: None,
                    commands: None,
                }),
            };
            let (worker, commands) = decoder::spawn_decode_worker(
                data,
                lane.shared.clone(),
                lane.shared.current_decode_generation(),
            )?;
            let decoder = lane.decoder.get_mut().unwrap_or_else(|e| e.into_inner());
            decoder.thread = Some(worker);
            decoder.commands = Some(commands);
            lanes.push(lane);
        }
        // 后台持续丢弃已播放 PCM，保持有限缓冲可追上主轨；实时线程不等待解码。
        let deadline = Instant::now() + Duration::from_secs(10);
        // 不能要求超过用户的输出缓冲目标，否则低延迟会话永远无法达到 ready。
        let preroll = (f64::from(main.mix_format.sample_rate)
            * self.config.audio_buffer_secs.clamp(0.05, 0.1)) as usize;
        loop {
            if !request.valid() {
                return Err("lane attachment cancelled".into());
            }
            let cursor = main.played_sample_count();
            let mut ready = true;
            for lane in &lanes {
                lane.shared.discard_lane_before(cursor);
                if lane.shared.lane_decode_failed() {
                    return Err("audio lane decode failed".into());
                }
                ready &= lane.shared.lane_input_frame() >= cursor
                    && lane.shared.buffered_output_samples() >= preroll * main.mix_format.channels;
                if lane.shared.is_drained_for_output() {
                    return Err("audio lane ended before attachment".into());
                }
            }
            if ready {
                return Ok(lanes);
            }
            if Instant::now() >= deadline {
                return Err("audio lane attachment timed out".into());
            }
            thread::park_timeout(Duration::from_millis(2));
        }
    }
}

impl Task for AttachLanesTask {
    type Output = bool;
    type JsValue = bool;
    fn compute(&mut self) -> napi::Result<bool> {
        let Some(request) = self.request.clone() else {
            return Ok(false);
        };
        if request.main.lanes.get().is_some() {
            let sources = self.sources.as_ref().ok().cloned().unwrap_or_default();
            let balance = self.balance;
            return Ok(call_core_command("reuse-lane-attachment", move |runtime| {
                if !request.current(runtime)
                    || request.main.lane_transition_active()
                    || !matches_attached_sources(&request.main, &sources)
                {
                    if runtime
                        .lane_attachment
                        .as_ref()
                        .is_some_and(|active| Arc::ptr_eq(active, &request))
                    {
                        runtime.cancel_pending_lane_attachment();
                    }
                    return Ok(false);
                }
                runtime.lane_attachment = None;
                shared::lanes::set_stem_balance(balance.unwrap_or(0.))?;
                Ok(true)
            })
            .unwrap_or(false));
        }
        let candidate = self.prepare_attachment(&request);
        Ok(self.commit_attachment(request, candidate))
    }
    fn resolve(&mut self, _env: Env, output: bool) -> napi::Result<bool> {
        Ok(output)
    }
}

impl AttachLanesTask {
    fn commit_attachment(
        &self,
        request: Arc<LaneAttachmentRequest>,
        candidate: Result<Vec<Auxiliary>, String>,
    ) -> bool {
        let balance = self.balance;
        let current = request.clone();
        let result = call_core_command("commit-lane-attachment", move |runtime| {
            if !current.current(runtime) {
                if runtime
                    .lane_attachment
                    .as_ref()
                    .is_some_and(|r| Arc::ptr_eq(r, &current))
                {
                    runtime.cancel_pending_lane_attachment();
                }
                return Ok(false);
            }
            let Ok(lanes) = candidate else {
                runtime.cancel_pending_lane_attachment();
                return Ok(false);
            };
            let main = &current.main;
            // 为 dispatcher 与回调的并发留接入余量；实际 PCM 在输入点才消费。
            let start = main.played_sample_count() + main.mix_format.sample_rate as u64 / 25;
            if lanes.iter().any(|lane| {
                lane.shared.lane_input_frame() > start
                    || lane.shared.buffered_output_samples()
                        < ((start - lane.shared.lane_input_frame()) as f64
                            / f64::from(main.speed())) as usize
                            * main.mix_format.channels
            }) {
                runtime.cancel_pending_lane_attachment();
                return Ok(false);
            }
            // 准备读取器期间响度可能已多次变化。在处理后续增益变更的同一个 dispatcher 上，
            // 用当前原声增益一次性发布两条分轨，避免分轨停留在准备阶段的过期快照。
            let gain_db = 20. * main.normalization_gain().max(0.000001).log10();
            for lane in &lanes {
                lane.shared.set_normalization_gain_db(gain_db);
            }
            let installed = main.lanes.set(MultiBus::new_attached(lanes, start)).is_ok();
            runtime.lane_attachment = None;
            if installed {
                main.set_lane_duration(runtime.state.duration);
                main.prepare_attached_lane_clock();
                shared::lanes::set_stem_balance(balance.unwrap_or(0.))?;
            }
            Ok(installed)
        });
        if !matches!(result, Ok(true)) {
            request.cancel();
        }
        result.unwrap_or(false)
    }
}

fn open(
    source: &LaneSource,
    config: &PlayerConfig,
    seq: u64,
    interrupt: Arc<AtomicBool>,
) -> Result<decoder::DecoderData, String> {
    let decoder = if let Some(input) = &source.shared_input {
        decoder::DecoderData::open_shared_input(
            input,
            source.ordinal,
            interrupt,
            config.packet_cache_options_for_url(&source.url),
        )?
    } else {
        open_decoder_with_interrupt(
            source.url.clone(),
            source.ordinal,
            None,
            interrupt,
            config.packet_cache_options_for_url(&source.url),
            &config.stream_options().for_sequence(seq),
        )?
    };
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
    let inputs = prepare_stem_inputs(
        &urls,
        config,
        main.current_track_seq(),
        || {
            let io = Arc::new(AtomicBool::new(false));
            let mut guard = runtime_guard();
            if let Some(runtime) = guard.as_mut().filter(|runtime| {
                runtime.source_open_is_current(open_request_seq, &interrupt)
                    && !source_open_cancelled(open_request_seq, &interrupt)
            }) {
                runtime.lane_open_interrupts.push(io.clone());
            } else {
                io.store(true, Ordering::Release);
            }
            io
        },
        || {
            source_open_cancelled(open_request_seq, &interrupt)
                || {
                    let guard = runtime_guard();
                    guard.as_ref().is_none_or(|runtime| {
                        !runtime.source_open_is_current(open_request_seq, &interrupt)
                    })
                }
        },
    )
    .map_err(|error| {
        if source_open_cancelled(open_request_seq, &interrupt) {
            SOURCE_OPEN_CANCELLED.to_string()
        } else {
            error
        }
    })?;
    let settings = main.dsp_settings();
    let mut aux = Vec::with_capacity(inputs.len());
    main.set_lane_duration(duration);
    main.set_lane_position(position);
    for (index, (url, mut data)) in inputs.into_iter().enumerate() {
        // 请求序号取消后，即使 seek 重置读者标记也不能复活。
        {
            let guard = runtime_guard();
            let current = guard.as_ref().is_some_and(|runtime| {
                runtime.source_open_is_current(open_request_seq, &interrupt)
                    && !source_open_cancelled(open_request_seq, &interrupt)
            });
            if !current {
                return Err(SOURCE_OPEN_CANCELLED.to_string());
            }
        }
        let cancelled = || source_open_cancelled(open_request_seq, &interrupt);
        if cancelled() {
            return Err(SOURCE_OPEN_CANCELLED.to_string());
        }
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
        shared.bind_interrupt(data.decoder_interrupt());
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
    cancellation: &PreparationCancellation,
    normalization_gain_db: f32,
) -> Result<Vec<Auxiliary>, String> {
    if urls.is_empty() {
        return Ok(Vec::new());
    }
    let inputs = prepare_stem_inputs(
        &urls,
        config,
        main.current_track_seq(),
        || cancellation.reader_interrupt(),
        || cancellation.is_cancelled(),
    )?;
    let settings = main.dsp_settings();
    let mut aux = Vec::with_capacity(inputs.len());
    for (index, (url, mut data)) in inputs.into_iter().enumerate() {
        if cancellation.is_cancelled() {
            return Err("next source preparation cancelled".into());
        }
        if position > 0. {
            data.prepare_cancellable_seek(position, || cancellation.is_cancelled())?;
            data.set_discard_before_secs(Some(position));
        }
        if cancellation.is_cancelled() {
            return Err("next source preparation cancelled".into());
        }
        let graph =
            audio_graph::AudioFilterGraph::new(main.mix_format, &settings).map_err(|e| {
                format!(
                    "transition audio lane {} DSP initialization failed: {e}",
                    index + 1
                )
            })?;
        let shared = Arc::new(SharedAudio::with_output_buffer(
            main.mix_format,
            config.audio_buffer_secs,
            config.playback_stall_timeout_secs,
            &settings,
        ));
        shared.set_secondary();
        shared.set_normalization_gain_db(normalization_gain_db);
        shared.set_lane_position(position);
        shared.set_track_seq(main.current_track_seq());
        shared.set_lane_duration(data.duration_secs());
        shared.bind_interrupt(data.decoder_interrupt());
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
    wait_for_transition_aux(&aux, main, config, cancellation)?;
    Ok(aux)
}

/// 创建读者不等于可播放：两路必须实际产出 PCM，失败时整组拒绝，保留当前曲输出。
fn wait_for_transition_aux(
    aux: &[Auxiliary],
    main: &SharedAudio,
    config: &PlayerConfig,
    cancellation: &PreparationCancellation,
) -> Result<(), String> {
    let preroll = (f64::from(main.mix_format.sample_rate)
        * config.audio_buffer_secs.clamp(0.05, 0.1)) as usize
        * main.mix_format.channels;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if cancellation.is_cancelled() {
            return Err("next source preparation cancelled".into());
        }
        let mut ready = true;
        for (index, lane) in aux.iter().enumerate() {
            let buffered = lane.shared.buffered_output_samples();
            if lane.shared.lane_decode_failed() {
                return Err(format!("transition audio lane {} decode failed", index + 1));
            }
            if lane.shared.is_drained_for_output() {
                return Err(format!(
                    "transition audio lane {} ended before producing playable PCM",
                    index + 1
                ));
            }
            // 短分轨允许带着不足 preroll 的尾段接入，但空 EOF 绝不能认作就绪。
            ready &= buffered >= preroll || (buffered > 0 && lane.shared.lane_output_ended());
        }
        if ready {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err("transition audio lanes timed out before playable PCM".into());
        }
        thread::park_timeout(Duration::from_millis(2));
    }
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
    lane.shared.bind_interrupt(data.decoder_interrupt());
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
            let lanes = plan.shared.auxiliaries();
            restart_auxiliary(&lanes[index], data, url, position, &runtime.dsp_settings)?;
            if bus.is_attached() {
                // seek 的主时钟包含设备延迟偏移；两路 PCM 都从同一 seek 位置解码，
                // 辅助游标必须采用同样的偏移，不能因此额外丢掉一段分轨。
                lanes[index].shared.set_lane_position(
                    plan.shared.played_sample_count() as f64
                        / f64::from(plan.shared.mix_format.sample_rate),
                );
            }
            Ok(())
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
        let shared_input = main.auxiliaries().iter().find_map(|lane| {
            let decoder = lane.decoder.lock().unwrap_or_else(|e| e.into_inner());
            (decoder.url.url == url)
                .then(|| decoder.url.shared_input.clone())
                .flatten()
        });
        let source = LaneSource {
            url,
            shared_input,
            ..LaneSource::default()
        };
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
            active.bind_interrupt(data.decoder_interrupt());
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

    fn test_main() -> Arc<SharedAudio> {
        initialize(None).unwrap();
        let main = Arc::new(SharedAudio::new(
            MixFormat::stereo_f32(48000),
            0.5,
            8.,
            &DspSettings::default(),
        ));
        main.set_track_seq(71);
        main.paused.store(false, Ordering::Release);
        main.push_samples(&vec![0.1; 40000]);
        main.mark_eof();
        let shared = main.clone();
        call_core_command("test-attach-session", move |runtime| {
            runtime.session = Some(PlaybackSession {
                shared: shared.clone(),
                output_thread: None,
                filter_thread: None,
                decode_thread: None,
                decode_commands: None,
                position_thread: None,
            });
            runtime.current_seq = 71;
            runtime.current_url = Some("original.wav".into());
            runtime.state.playing = true;
            runtime.state.paused = false;
            set_current_shared(Some(shared));
            Ok(())
        })
        .unwrap();
        main
    }

    fn test_task(main: &Arc<SharedAudio>, urls: Vec<String>) -> AttachLanesTask {
        let request = Arc::new(LaneAttachmentRequest {
            sequence: main.current_track_seq(),
            main: main.clone(),
            generation: main.current_decode_generation(),
            cancelled: AtomicBool::new(false),
            interrupts: Mutex::new(Vec::new()),
        });
        let active = request.clone();
        let config = call_core_command("test-attach-register", move |runtime| {
            runtime.cancel_pending_lane_attachment();
            runtime.lane_attachment = Some(active);
            Ok(runtime.config.clone())
        })
        .unwrap();
        AttachLanesTask {
            sources: transition_lane_sources(&urls, None),
            request: Some(request),
            config,
            balance: Some(-1.),
        }
    }

    fn test_wav(rate: u32) -> std::path::PathBuf {
        test_wav_with_frames(rate, rate as usize * 2)
    }

    fn test_wav_with_frames(rate: u32, frames: usize) -> std::path::PathBuf {
        static NEXT_WAV_ID: std::sync::atomic::AtomicUsize =
            std::sync::atomic::AtomicUsize::new(0);
        let samples = frames * 2;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + (samples * 2) as u32).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&rate.to_le_bytes());
        bytes.extend_from_slice(&(rate * 4).to_le_bytes());
        bytes.extend_from_slice(&4u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&((samples * 2) as u32).to_le_bytes());
        for _ in 0..samples {
            bytes.extend_from_slice(&3277i16.to_le_bytes());
        }
        let path = std::env::temp_dir().join(format!(
            "echo-attach-{}-{}-{}.wav",
            std::process::id(),
            rate,
            NEXT_WAV_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn local_stem_prime_keeps_first_pcm_and_rejects_empty_container() {
        let open_local = |path: &std::path::Path| {
            let url = path.to_string_lossy().into_owned();
            let config = PlayerConfig::default();
            decoder::DecoderData::open(
                url.clone(),
                None,
                None,
                Arc::new(AtomicBool::new(false)),
                config.packet_cache_options_for_url(&url),
                &config.stream_options(),
            )
        };
        let valid = test_wav(44100);
        let mut primed = open_local(&valid).unwrap();
        let mut baseline = open_local(&valid).unwrap();
        primed.prime_stem().unwrap();
        assert_eq!(
            primed.decode_next_chunk().unwrap().unwrap(),
            baseline.decode_next_chunk().unwrap().unwrap(),
            "预解码不能丢弃或改写首帧 PCM"
        );
        let mut primed_frames = 0usize;
        while let Some(chunk) = primed.decode_next_chunk().unwrap() {
            primed_frames += chunk.frames;
        }
        let mut baseline_frames = 0usize;
        while let Some(chunk) = baseline.decode_next_chunk().unwrap() {
            baseline_frames += chunk.frames;
        }
        assert_eq!(primed_frames, baseline_frames, "预解码后剩余 PCM 必须完整");

        let empty = test_wav_with_frames(44100, 0);
        let mut empty_decoder = open_local(&empty).expect("空 WAV 容器仍应能创建解码器");
        assert_eq!(
            empty_decoder.prime_stem().unwrap_err(),
            "stem has no playable PCM"
        );
        std::fs::remove_file(valid).unwrap();
        std::fs::remove_file(empty).unwrap();
    }

    #[test]
    fn local_standalone_stems_are_primed_in_slot_order() {
        let a = test_wav(44100);
        let b = test_wav(32000);
        let urls = vec![
            a.to_string_lossy().into_owned(),
            b.to_string_lossy().into_owned(),
        ];
        let sources = transition_lane_sources(&urls, None).unwrap();
        let config = PlayerConfig::default();
        let inputs = prepare_stem_inputs(
            &sources,
            &config,
            71,
            || Arc::new(AtomicBool::new(false)),
            || false,
        )
        .unwrap();
        assert_eq!(inputs.len(), 2);
        assert_eq!(inputs[0].0.url, urls[0]);
        assert_eq!(inputs[1].0.url, urls[1]);
        assert!(inputs.iter().all(|(source, _)| source.shared_input.is_none()));
        for (_, mut data) in inputs {
            assert!(
                data.decode_next_chunk().unwrap().is_some(),
                "本地独立分轨预解码后应直接产出首段 PCM"
            );
        }
        std::fs::remove_file(a).unwrap();
        std::fs::remove_file(b).unwrap();
    }

    #[test]
    fn corrupt_local_standalone_stem_is_rejected_without_touching_main() {
        let (main, _) = transition_ready_fixture();
        main.set_track_seq(71);
        main.push_samples(&[0.125; 512]);
        let bad = test_wav_with_frames(44100, 0);
        let urls = vec![bad.to_string_lossy().into_owned(); 2];
        let sources = transition_lane_sources(&urls, None).unwrap();
        let error = prepare_transition_aux(
            &main,
            sources,
            &PlayerConfig::default(),
            0.,
            &PreparationCancellation::default(),
            0.,
        )
        .err()
        .expect("损坏的本地分轨必须被拒绝");
        assert!(error.contains("no playable PCM"), "unexpected error: {error}");
        assert!(main.lanes.get().is_none());
        assert_eq!(main.current_track_seq(), 71);
        assert_eq!(main.buffered_output_samples(), 512);
        std::fs::remove_file(bad).unwrap();
    }

    #[test]
    fn corrupt_local_stem_candidates_fall_back_to_next_file_per_slot() {
        let (main, _) = transition_ready_fixture();
        main.set_track_seq(71);
        let bad_a = test_wav_with_frames(44100, 0);
        let bad_b = test_wav_with_frames(32000, 0);
        let good_a = test_wav(44100);
        let good_b = test_wav(32000);
        let urls = vec![
            bad_a.to_string_lossy().into_owned(),
            bad_b.to_string_lossy().into_owned(),
        ];
        let candidates = vec![
            vec![
                urls[0].clone(),
                good_a.to_string_lossy().into_owned(),
            ],
            vec![
                urls[1].clone(),
                good_b.to_string_lossy().into_owned(),
            ],
        ];
        let sources =
            lane_sources_with_candidates(&urls, None, Some(&candidates)).unwrap();
        let aux = prepare_transition_aux(
            &main,
            sources,
            &PlayerConfig::default(),
            0.,
            &PreparationCancellation::default(),
            0.,
        )
        .unwrap();
        assert_eq!(aux.len(), 2);
        for (lane, expected) in aux.iter().zip([&good_a, &good_b]) {
            assert_eq!(
                lane.decoder.lock().unwrap().url.url,
                expected.to_string_lossy()
            );
        }
        drop(aux);
        for path in [bad_a, bad_b, good_a, good_b] {
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn attachment_uses_the_last_gain_changed_during_preparation() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let vocal = test_wav(44100);
        let backing = test_wav(32000);
        // 与真实 set_normalization_gain 命令一致地同步主路与已安装分轨。
        let apply_gain = |gain_db: f64| {
            call_core_command("test-attach-set-gain", move |runtime| {
                let gain_db = gain_db.clamp(-40.0, 24.0) as f32;
                runtime.dsp_settings.normalization_gain_db = gain_db;
                if let Some(session) = runtime.session.as_ref() {
                    session.shared.set_normalization_gain_db(gain_db);
                    for group in session.shared.all_lane_auxiliaries() {
                        for lane in group.iter() {
                            lane.shared.set_normalization_gain_db(gain_db);
                        }
                    }
                }
                Ok(())
            })
            .unwrap();
        };
        for rate in [48000, 44100] {
            let main = test_main();
            main.set_volume(1.);
            assert!(crate::set_output_gain_db(3.));
            let task = test_task(
                &main,
                vec![
                    vocal.to_string_lossy().into(),
                    backing.to_string_lossy().into(),
                ],
            );
            let request = task.request.clone().unwrap();
            let candidate = task.prepare_attachment(&request).unwrap();
            // 复现两条读取器已就绪、但尚未提交发布之间响度再次变化的窗口。
            apply_gain(2.);
            apply_gain(-6.);
            assert!(task.commit_attachment(request, Ok(candidate)));

            let mut converter =
                output::cpal_shared::OutputResampler::new(48000, rate, 2, 2).unwrap();
            converter.reserve_for_session(256, &main).unwrap();
            let mut scratch = Vec::new();
            let mut pcm = [0.; 512];
            for (gain_db, expected) in [(-6., 0.070795), (0., 0.141254)] {
                if gain_db == 0. {
                    apply_gain(0.);
                }
                for lane in main.auxiliaries().iter() {
                    assert!(
                        (lane.shared.normalization_gain() - main.normalization_gain()).abs() < 1e-6
                    );
                }
                // 输入均为 0.1。附加与平滑完成后，各平衡位置净增益均为 -3 dB
                // （关闭均衡后的 +3 dB 补偿）。
                for balance in [-1., -0.5, 0., 0.5, 1.] {
                    set_stem_balance(balance).unwrap();
                    for _ in 0..if balance == -1. { 18 } else { 2 } {
                        if rate == 48000 {
                            output::cpal_shared::fill_output_reusing(
                                &mut pcm,
                                2,
                                &main,
                                &mut scratch,
                            );
                        } else {
                            converter.fill_output(&mut pcm, 2, &main);
                        }
                    }
                    assert!(
                        pcm.iter().all(|sample| (sample - expected).abs() < 0.0001),
                        "rate={rate} gain={gain_db} balance={balance} sample={}",
                        pcm[0]
                    );
                }
            }
            assert!(crate::set_output_gain_db(0.));
            destroy().unwrap();
        }
        std::fs::remove_file(vocal).unwrap();
        std::fs::remove_file(backing).unwrap();
    }

    #[test]
    fn attachment_real_readers_fail_safely_then_commit_without_changing_main() {
        let _lock = TEST_RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let main = test_main();
        let mut output = [0.; 400];
        output::cpal_shared::fill_output_reusing(&mut output, 2, &main, &mut Vec::new());
        let cursor = main.played_sample_count();
        let generation = main.current_decode_generation();
        let queued = main.buffered_output_samples();
        let mut failure = test_task(&main, vec!["missing-attach-file.wav".into(); 2]);
        assert!(!failure.compute().unwrap());
        assert!(main.lanes.get().is_none());
        let a = test_wav(44100);
        let b = test_wav(32000);
        let mut task = test_task(
            &main,
            vec![a.to_string_lossy().into(), b.to_string_lossy().into()],
        );
        assert!(task.compute().unwrap());
        assert_eq!(main.current_track_seq(), 71);
        assert_eq!(main.current_decode_generation(), generation);
        assert_eq!(main.played_sample_count(), cursor);
        assert_eq!(main.buffered_output_samples(), queued);
        assert!(!main.paused.load(Ordering::Acquire));
        assert_eq!(main.auxiliaries().len(), 2);
        let installed = main.auxiliaries();
        let mut repeated = test_task(
            &main,
            vec![a.to_string_lossy().into(), b.to_string_lossy().into()],
        );
        assert!(
            repeated.compute().unwrap(),
            "同组已安装但确认迟到时应直接认领"
        );
        assert!(Arc::ptr_eq(&installed, &main.auxiliaries()));
        assert_eq!(main.current_decode_generation(), generation);
        assert_eq!(main.played_sample_count(), cursor);
        assert_eq!(main.buffered_output_samples(), queued);
        drop(installed);
        drop(repeated);
        output::cpal_shared::fill_output_reusing(&mut output, 2, &main, &mut Vec::new());
        assert!(
            output.iter().all(|s| (*s - 0.1).abs() < 1e-6),
            "future attachment cannot change original before its input point"
        );
        destroy().unwrap();
        drop(task);
        drop(failure);
        drop(main);
        std::fs::remove_file(a).unwrap();
        std::fs::remove_file(b).unwrap();
    }

    #[test]
    fn attachment_real_readers_support_low_latency_output_buffers() {
        let _lock = TEST_RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let main = test_main();
        let path = test_wav(44100);
        let mut task = test_task(&main, vec![path.to_string_lossy().into(); 2]);
        task.config.audio_buffer_secs = 0.05;
        assert!(
            task.compute().unwrap(),
            "ready threshold must fit a 50 ms output target"
        );
        destroy().unwrap();
        drop(task);
        drop(main);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn attachment_tokens_reject_late_jobs_and_stale_sequence_cancellation() {
        let _lock = TEST_RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let main = test_main();
        let mut old = test_task(&main, vec!["unused.wav".into(); 2]);
        let mut newer = test_task(&main, vec!["unused.wav".into(); 2]);
        cancel_lane_attachment(Some(70.)).unwrap();
        assert!(newer.request.as_ref().unwrap().valid());
        assert!(!old.compute().unwrap());
        assert!(newer
            .request
            .as_ref()
            .unwrap()
            .current(runtime_guard().as_ref().unwrap()));
        cancel_lane_attachment(Some(71.)).unwrap();
        assert!(!newer.compute().unwrap());
        let mut seek_job = test_task(&main, vec!["unused.wav".into(); 2]);
        let _seek = seek(0.2);
        assert!(!seek_job.compute().unwrap());
        let mut generation_job = test_task(&main, vec!["unused.wav".into(); 2]);
        main.reset_for_decode_resume(0.3, &DspSettings::default());
        assert!(!generation_job.compute().unwrap());
        let mut source_job = test_task(&main, vec!["unused.wav".into(); 2]);
        begin_source_change().unwrap();
        assert!(!source_job.compute().unwrap());
        assert!(main.lanes.get().is_none());
        let stopped_main = test_main();
        let mut stop_job = test_task(&stopped_main, vec!["unused.wav".into(); 2]);
        stop().unwrap();
        assert!(stop_job
            .request
            .as_ref()
            .unwrap()
            .cancelled
            .load(Ordering::Acquire));
        assert!(!stop_job.compute().unwrap());
        let destroyed_main = test_main();
        let mut destroy_job = test_task(&destroyed_main, vec!["unused.wav".into(); 2]);
        destroy().unwrap();
        assert!(destroy_job
            .request
            .as_ref()
            .unwrap()
            .cancelled
            .load(Ordering::Acquire));
        assert!(!destroy_job.compute().unwrap());
    }

    #[test]
    fn attachment_cancel_interrupts_blocked_http_without_stopping_original() {
        use std::net::TcpListener;
        let _lock = TEST_RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let main = test_main();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/lane.wav", listener.local_addr().unwrap());
        let (accepted, connected) = std::sync::mpsc::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let server = thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            accepted.send(()).unwrap();
            let _ = wait.recv_timeout(Duration::from_secs(5));
            drop(socket);
        });
        let mut task = test_task(&main, vec![url; 2]);
        let io_request = task.request.as_ref().unwrap().clone();
        let worker = thread::spawn(move || task.compute().unwrap());
        connected.recv_timeout(Duration::from_secs(3)).unwrap();
        set_stem_balance(-1.).unwrap();
        let mut preparing_pcm = [0.; 256];
        output::cpal_shared::fill_output_reusing(&mut preparing_pcm, 2, &main, &mut Vec::new());
        assert!(
            preparing_pcm.iter().all(|s| (*s - 0.1).abs() < 1e-6),
            "pending attachment must not alter the original"
        );
        assert_eq!(main.played_sample_count(), 128);
        let begin = Instant::now();
        cancel_lane_attachment(Some(71.)).unwrap();
        assert!(io_request.cancelled.load(Ordering::Acquire));
        assert!(io_request
            .interrupts
            .lock()
            .unwrap()
            .iter()
            .all(|i| i.load(Ordering::Acquire)));
        let mut pcm = [0.; 256];
        output::cpal_shared::fill_output_reusing(&mut pcm, 2, &main, &mut Vec::new());
        assert!(pcm.iter().all(|s| (*s - 0.1).abs() < 1e-6));
        assert!(!worker.join().unwrap());
        assert!(
            begin.elapsed() < Duration::from_secs(3),
            "cancel should interrupt HTTP before fixture release"
        );
        let _ = release.send(());
        server.join().unwrap();
        assert!(main.lanes.get().is_none());
        assert_eq!(main.current_track_seq(), 71);
        destroy().unwrap();
    }

    fn transition_ready_fixture() -> (Arc<SharedAudio>, Vec<Auxiliary>) {
        let make = || {
            Arc::new(SharedAudio::new(
                MixFormat::stereo_f32(48000),
                0.2,
                8.,
                &DspSettings::default(),
            ))
        };
        let main = make();
        let aux = (0..2)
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
        (main, aux)
    }

    #[test]
    fn transition_stems_reject_any_dead_lane_instead_of_claiming_ready() {
        for failed in [false, true] {
            for slots in [vec![0], vec![1], vec![0, 1]] {
                let (main, aux) = transition_ready_fixture();
                main.set_track_seq(71);
                main.push_samples(&[0.1; 256]);
                for (index, lane) in aux.iter().enumerate() {
                    if slots.contains(&index) {
                        if failed {
                            lane.shared.mark_decode_failed();
                        } else {
                            lane.shared.mark_eof();
                        }
                    } else {
                        lane.shared.push_samples(&vec![0.2; 9600]);
                    }
                }
                let result = wait_for_transition_aux(
                    &aux,
                    &main,
                    &PlayerConfig::default(),
                    &PreparationCancellation::default(),
                );
                let message = result.unwrap_err();
                assert!(message.contains(&format!("lane {}", slots[0] + 1)));
                assert_eq!(main.current_track_seq(), 71);
                assert_eq!(main.played_sample_count(), 0);
                assert_eq!(main.buffered_output_samples(), 256);
                assert!(main.lanes.get().is_none(), "失败分轨不能改变当前曲总线");
            }
        }
    }

    #[test]
    fn transition_stems_wait_for_both_pcm_without_consuming_their_input() {
        let (main, aux) = transition_ready_fixture();
        let incoming = aux[1].shared.clone();
        aux[0].shared.push_samples(&vec![0.; 4800]);
        let producer = thread::spawn(move || {
            thread::park_timeout(Duration::from_millis(20));
            incoming.push_samples(&vec![0.2; 4800]);
        });
        wait_for_transition_aux(
            &aux,
            &main,
            &PlayerConfig {
                audio_buffer_secs: 0.05,
                ..PlayerConfig::default()
            },
            &PreparationCancellation::default(),
        )
        .unwrap();
        producer.join().unwrap();
        for lane in &aux {
            assert_eq!(lane.shared.buffered_output_samples(), 4800);
            assert_eq!(lane.shared.lane_input_frame(), 0);
        }
    }

    #[test]
    fn transition_stems_allow_short_buffered_tails_but_cancel_empty_waits() {
        let (main, aux) = transition_ready_fixture();
        for lane in &aux {
            lane.shared.push_samples(&[0.; 32]);
            lane.shared.mark_eof();
        }
        let cancellation = PreparationCancellation::default();
        wait_for_transition_aux(&aux, &main, &PlayerConfig::default(), &cancellation).unwrap();
        let (main, aux) = transition_ready_fixture();
        let cancellation = Arc::new(PreparationCancellation::default());
        let pending = cancellation.clone();
        let canceller = thread::spawn(move || {
            thread::park_timeout(Duration::from_millis(20));
            pending.cancel();
        });
        let started = Instant::now();
        assert!(
            wait_for_transition_aux(&aux, &main, &PlayerConfig::default(), &cancellation)
                .unwrap_err()
                .contains("cancelled")
        );
        canceller.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn transition_real_readers_reject_a_stem_ended_before_the_entry_point() {
        let (main, _) = transition_ready_fixture();
        let path = test_wav(44100);
        let sources =
            transition_lane_sources(&vec![path.to_string_lossy().into(); 2], None).unwrap();
        let result = prepare_transition_aux(
            &main,
            sources,
            &PlayerConfig::default(),
            3.,
            &PreparationCancellation::default(),
            0.,
        );
        std::fs::remove_file(path).unwrap();
        assert!(result
            .err()
            .unwrap()
            .contains("ended before producing playable PCM"));
    }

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
    fn candidate_mapping_keeps_distinct_stems_and_deduplicates_only_within_slots() {
        let urls = vec!["primary.mkv".into(); 2];
        let candidates = vec![
            vec![
                "primary.mkv".into(),
                "backup.mkv".into(),
                "backup.mkv".into()
            ];
            2
        ];
        let sources =
            lane_sources_with_candidates(&urls, Some(&[2, 1]), Some(&candidates)).unwrap();
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].ordinal, Some(1));
        assert_eq!(sources[1].ordinal, Some(0));
        for source in sources {
            assert_eq!(source.candidate_urls, vec!["primary.mkv", "backup.mkv"]);
        }
        assert!(lane_sources_with_candidates(&urls, None, Some(&candidates[..1])).is_err());
        let invalid = vec![vec!["".into()]; 2];
        assert!(lane_sources_with_candidates(&urls, None, Some(&invalid)).is_err());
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
