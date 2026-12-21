use super::*;
use crate::audio_graph::{prepare_filter_graph, process_format_for_output};
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;

pub struct SetSpeedTask {
    speed: f64,
}

impl Task for SetSpeedTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        ensure_finite_parameter(self.speed, "playback speed")?;
        let speed = tempo::normalize_speed(self.speed);
        super::seek::apply_with_tempo_sync("set-speed", move |runtime| {
            if (runtime.dsp_settings.speed - speed).abs() < f32::EPSILON {
                return Ok(());
            }
            runtime.dsp_settings.speed = speed;
            let Some(session) = runtime.session.as_ref() else {
                return Ok(());
            };
            session
                .shared
                .reset_filter_for_dsp_change(&runtime.dsp_settings);
            let position = session.shared.position_secs();
            update_runtime_audio_graph(runtime);
            emit_runtime_event(runtime, PlayerEvent::time_update(position));
            Ok(())
        })
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

#[napi]
pub fn set_speed(speed: f64) -> AsyncTask<SetSpeedTask> {
    AsyncTask::new(SetSpeedTask { speed })
}

pub struct SetEqualizerTask {
    gains: Vec<f64>,
}

impl Task for SetEqualizerTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        if self.gains.len() != EQ_BAND_COUNT {
            return Err(napi::Error::from_reason(format!(
                "equalizer requires exactly {EQ_BAND_COUNT} gains"
            )));
        }
        if self.gains.iter().any(|value| !value.is_finite()) {
            return Err(napi::Error::from_reason(
                "equalizer gains must be finite".to_string(),
            ));
        }
        let mut next = [0.0f32; EQ_BAND_COUNT];
        for (index, value) in self.gains.iter().enumerate() {
            next[index] = value.clamp(-12.0, 12.0) as f32;
        }
        call_core_command("set-equalizer", move |runtime| {
            runtime.dsp_settings.equalizer = next;
            sync_current_session_dsp_settings(runtime);
            update_runtime_audio_graph(runtime);
            Ok(())
        })
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

#[napi]
pub fn set_equalizer(gains: Vec<f64>) -> AsyncTask<SetEqualizerTask> {
    AsyncTask::new(SetEqualizerTask { gains })
}

pub(crate) fn sync_current_session_dsp_settings(runtime: &PlayerRuntime) {
    if let Some(session) = runtime.session.as_ref() {
        // Output-time gain markers own the overlap reference. Synchronizing EQ or
        // graph settings must not replace it with the track's final gain.
        if session.shared.lanes.get().is_some() {
            session
                .shared
                .update_dsp_settings_preserving_normalization(&runtime.dsp_settings);
            for group in session.shared.all_lane_auxiliaries() {
                for lane in group.iter() {
                    lane.shared
                        .update_dsp_settings_preserving_normalization(&runtime.dsp_settings);
                }
            }
        } else {
            session
                .shared
                .update_dsp_settings_preserving_normalization(&runtime.dsp_settings);
        }
    }
}

pub(crate) fn prepare_dsp_settings_for_mix_rate(
    mut settings: DspSettings,
    spatial_file_path: Option<&str>,
    mix_sample_rate: u32,
) -> Result<DspSettings, String> {
    let Some(file_path) = spatial_file_path else {
        settings.spatial = None;
        return Ok(settings);
    };

    let can_reuse = settings.spatial.as_ref().is_some_and(|spatial| {
        spatial.file_path == file_path && spatial.sample_rate() == mix_sample_rate
    });
    if can_reuse {
        return Ok(settings);
    }

    settings.spatial = Some(prepare_spatial_effect(file_path, mix_sample_rate)?);
    Ok(settings)
}

pub struct SetAudioEffectTask {
    payload: serde_json::Value,
}

impl Task for SetAudioEffectTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let (
            impulse_response_path,
            provider_path,
            provider_preset_json,
            provider_resource_json,
            provider_mode,
            impulse_response_mix,
        ) = parse_audio_effect_payload(&self.payload).map_err(napi::Error::from_reason)?;
        let has_provider_resources = provider_resource_json.is_some();
        let provider_resource_json = provider_path.as_ref().map(|_| {
            let mut resources = provider_resource_json
                .as_deref()
                .and_then(|value| serde_json::from_str::<serde_json::Value>(value).ok())
                .and_then(|value| value.as_array().cloned())
                .unwrap_or_default();
            if let Some(path) = impulse_response_path.as_deref() {
                resources.push(serde_json::json!({
                    "kind": "impulse-response",
                    "path": path,
                }));
            }
            serde_json::Value::Array(resources).to_string()
        });
        let (mix_format, request_seq, base_settings, session_shared) =
            call_core_command("begin-audio-effect", |runtime| {
                runtime.spatial_request_seq = runtime.spatial_request_seq.wrapping_add(1);
                Ok((
                    runtime
                        .session
                        .as_ref()
                        .map(|session| session.shared.mix_format)
                        .unwrap_or_else(|| MixFormat::stereo_f32(48_000)),
                    runtime.spatial_request_seq,
                    runtime.dsp_settings.clone(),
                    runtime
                        .session
                        .as_ref()
                        .map(|session| session.shared.clone()),
                ))
            })?;

        if has_provider_resources && provider_path.is_none() {
            return Err(napi::Error::from_reason(
                "该音效资源需要外部 Provider，当前 Basic DSP 不支持".to_string(),
            ));
        }
        let spatial = match (
            provider_path.is_none(),
            impulse_response_path.as_deref(),
            Some(mix_format.sample_rate),
        ) {
            (true, Some(path), Some(rate)) => {
                Some(prepare_spatial_effect(path, rate).map_err(napi::Error::from_reason)?)
            }
            _ => None,
        };

        // Provider construction and sample-rate negotiation happen on this async task. The
        // external engine/output format stays fixed; only the graph's internal DSP bus may use a
        // different rate.
        let mut candidate = base_settings.clone();
        candidate.provider_path = provider_path.clone();
        candidate.provider_preset_json = provider_preset_json.clone();
        candidate.provider_resource_json = provider_resource_json.clone();
        candidate.provider_mode = provider_mode;
        if candidate.provider_path != base_settings.provider_path {
            candidate.provider_process_sample_rate = None;
        }
        candidate.spatial = spatial.clone();
        candidate.spatial_mix = impulse_response_mix;
        let (candidate, prepared_graph) =
            prepare_filter_graph(mix_format, candidate).map_err(napi::Error::from_reason)?;
        let can_reconfigure_provider_in_place = can_reconfigure_provider_in_place(
            session_shared.is_some(),
            mix_format,
            &base_settings,
            &candidate,
        );
        let provider_process_sample_rate = candidate.provider_process_sample_rate;
        // Validate all instances at the rate negotiated by the primary before
        // publishing any part of the preset. Each worker owns its fallback.
        let mut secondary_graphs = Vec::new();
        if let Some(main) = &session_shared {
            let mut index = 0usize;
            for group in main.all_lane_auxiliaries() {
                for _ in group.iter() {
                    secondary_graphs.push(
                        audio_graph::AudioFilterGraph::new(mix_format, &candidate).map_err(
                            |e| {
                                napi::Error::from_reason(format!(
                                    "audio lane {} DSP initialization failed: {e}",
                                    index + 1
                                ))
                            },
                        )?,
                    );
                    index += 1;
                }
            }
        }
        let mut prepared_graph = Some(prepared_graph);
        let mut remaining_graphs = secondary_graphs.into_iter();

        call_core_command("commit-audio-effect", move |runtime| {
            if runtime.spatial_request_seq != request_seq {
                emit_runtime_event(
                    runtime,
                    PlayerEvent::log("debug", "stale audio effect load ignored".to_string()),
                );
                return Ok(());
            }
            let current_shared = runtime
                .session
                .as_ref()
                .map(|session| session.shared.clone());
            if session_shared
                .as_ref()
                .zip(current_shared.as_ref())
                .is_some_and(|(before, current)| !Arc::ptr_eq(before, current))
                || session_shared.is_some() != current_shared.is_some()
            {
                return Err(napi::Error::from_reason(
                    "audio session changed while preparing effect".to_string(),
                ));
            }
            runtime.spatial_file_path = impulse_response_path;
            runtime.dsp_settings.provider_path = provider_path;
            runtime.dsp_settings.provider_preset_json = provider_preset_json;
            runtime.dsp_settings.provider_resource_json = provider_resource_json;
            runtime.dsp_settings.provider_mode = provider_mode;
            runtime.dsp_settings.provider_process_sample_rate = provider_process_sample_rate;
            runtime.dsp_settings.spatial = spatial;
            runtime.dsp_settings.spatial_mix = impulse_response_mix;
            if let Some(shared) = current_shared {
                // Keep the validated candidate until the filter worker knows whether the running
                // Provider accepted configure(). If opaque in-place configuration fails, the
                // candidate becomes the transactional fallback instead of killing playback.
                for group in shared.all_lane_auxiliaries() {
                    for lane in group.iter() {
                        let Some(graph) = remaining_graphs.next() else {
                            break;
                        };
                        lane.shared.stage_audio_effect_graph(
                            &runtime.dsp_settings,
                            graph,
                            can_reconfigure_provider_in_place,
                        );
                    }
                }
                shared.stage_audio_effect_graph(
                    &runtime.dsp_settings,
                    prepared_graph
                        .take()
                        .expect("prepared graph is consumed exactly once"),
                    can_reconfigure_provider_in_place,
                );
            }
            update_runtime_audio_graph(runtime);
            emit_runtime_event(
                runtime,
                PlayerEvent::log(
                    "info",
                    format!(
                        "audio effect applied: provider={}, impulse_response={}",
                        runtime.dsp_settings.provider_path.is_some(),
                        runtime.spatial_file_path.is_some()
                    ),
                ),
            );
            Ok(())
        })
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

fn can_reconfigure_provider_in_place(
    has_session: bool,
    mix_format: MixFormat,
    current: &DspSettings,
    candidate: &DspSettings,
) -> bool {
    has_session
        && current.provider_path.is_some()
        && current.provider_path == candidate.provider_path
        && current.provider_mode == candidate.provider_mode
        && current.provider_resource_json == candidate.provider_resource_json
        && process_format_for_output(mix_format, current)
            == process_format_for_output(mix_format, candidate)
        // Different presets may construct a model or FFT graph. Adopt the
        // candidate already prepared off-thread instead of rebuilding it on
        // the filter worker. Live controls for the same preset keep history.
        && same_provider_preset(
            current.provider_preset_json.as_deref(),
            candidate.provider_preset_json.as_deref(),
        )
        // `configure()` has no reset-to-default command. Clearing a selected preset must adopt
        // the freshly created candidate; otherwise the active Provider keeps processing with its
        // previous preset even though settings already say None.
        && !(current.provider_preset_json.is_some() && candidate.provider_preset_json.is_none())
}

fn same_provider_preset(current: Option<&str>, candidate: Option<&str>) -> bool {
    if current == candidate {
        return true;
    }
    let preset_id = |json: Option<&str>| {
        serde_json::from_str::<serde_json::Value>(json?)
            .ok()?
            .get("presetId")?
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
    };
    match (preset_id(current), preset_id(candidate)) {
        (Some(current), Some(candidate)) => current == candidate,
        _ => false,
    }
}

fn parse_audio_effect_payload(
    payload: &serde_json::Value,
) -> Result<
    (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        u32,
        f32,
    ),
    String,
> {
    if payload.is_null() {
        return Ok((None, None, None, None, 0, 0.5));
    }
    let object = payload
        .as_object()
        .ok_or_else(|| "invalid audio effect payload".to_string())?;
    let path = |name: &str| -> Result<Option<String>, String> {
        match object.get(name) {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(serde_json::Value::String(value)) => {
                let value = value.trim();
                Ok((!value.is_empty()).then(|| value.to_string()))
            }
            _ => Err(format!("invalid audio effect path: {name}")),
        }
    };
    let impulse_response_path = path("impulseResponsePath")?;
    let provider_path = path("providerPath")?;
    let provider_preset_json = match object.get("providerPresetJson") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(value)) => Some(value.clone()),
        _ => return Err("invalid provider preset".to_string()),
    };
    let provider_resource_json = object
        .get("providerResources")
        .filter(|value| !value.is_null())
        .map(serde_json::Value::to_string);
    let provider_mode = match object.get("providerMode") {
        None | Some(serde_json::Value::Null) => 1,
        Some(serde_json::Value::String(value)) if value == "speaker" => 1,
        Some(serde_json::Value::String(value)) if value == "headphone" => 0,
        _ => return Err("invalid provider mode".to_string()),
    };
    let impulse_response_mix = match object.get("impulseResponseMix") {
        None | Some(serde_json::Value::Null) => 1.0,
        Some(serde_json::Value::Number(value)) => value
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| "invalid impulse response mix".to_string())?
            .clamp(0.0, 1.0) as f32,
        _ => return Err("invalid impulse response mix".to_string()),
    };
    Ok((
        impulse_response_path,
        provider_path,
        provider_preset_json,
        provider_resource_json,
        provider_mode,
        impulse_response_mix,
    ))
}

#[napi]
pub fn set_audio_effect(payload: serde_json::Value) -> AsyncTask<SetAudioEffectTask> {
    AsyncTask::new(SetAudioEffectTask { payload })
}

pub struct SetNormalizationGainTask {
    gain_db: f64,
}

impl Task for SetNormalizationGainTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        ensure_finite_parameter(self.gain_db, "normalization gain")?;
        let gain_db = self.gain_db.clamp(-40.0, 24.0) as f32;
        call_core_command("set-normalization-gain", move |runtime| {
            runtime.dsp_settings.normalization_gain_db = gain_db;
            if let Some(session) = runtime.session.as_ref() {
                session.shared.set_normalization_gain_db(gain_db);
                // 显式响度命令仍更新各分轨；普通 EQ/音效同步不得覆盖各组的曲目增益。
                for group in session.shared.all_lane_auxiliaries() {
                    for lane in group.iter() {
                        lane.shared.set_normalization_gain_db(gain_db);
                    }
                }
            }
            sync_current_session_dsp_settings(runtime);
            update_runtime_audio_graph(runtime);
            Ok(())
        })
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

#[napi]
pub fn set_normalization_gain(gain_db: f64) -> AsyncTask<SetNormalizationGainTask> {
    AsyncTask::new(SetNormalizationGainTask { gain_db })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn equalizer_preserves_each_lane_gain_but_explicit_normalization_still_updates_all() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        crate::initialize(None).unwrap();
        let make = |gain| {
            let shared = Arc::new(SharedAudio::new(
                MixFormat::stereo_f32(48000),
                0.5,
                8.,
                &DspSettings::default(),
            ));
            shared.set_normalization_gain_db(gain);
            shared
        };
        let main = make(-4.);
        let a = make(-6.);
        let b = make(-9.);
        let auxiliary = |shared: Arc<SharedAudio>| crate::shared::lanes::Auxiliary {
            shared,
            filter: None,
            decoder: Mutex::new(crate::shared::lanes::LaneDecoder {
                url: Default::default(),
                thread: None,
                commands: None,
            }),
        };
        assert!(main
            .lanes
            .set(crate::shared::lanes::MultiBus::new(vec![auxiliary(
                a.clone()
            )]))
            .is_ok());
        crate::shared::lanes::install_lane_transition(&main, vec![auxiliary(b.clone())], false);
        main.push_samples(&[0.; 128]);
        main.mark_gain_marker(-2.);
        let attached = main.clone();
        call_core_command("test-eq-lane-session", move |runtime| {
            runtime.dsp_settings.normalization_gain_db = -2.;
            runtime.session = Some(PlaybackSession {
                shared: attached,
                output_thread: None,
                filter_thread: None,
                decode_thread: None,
                decode_commands: None,
                position_thread: None,
            });
            Ok(())
        })
        .unwrap();
        SetEqualizerTask {
            gains: vec![3.; EQ_BAND_COUNT],
        }
        .compute()
        .unwrap();
        for (lane, gain) in [(&main, -4.), (&a, -6.), (&b, -9.)] {
            assert!((lane.normalization_gain() - 10.0f32.powf(gain / 20.)).abs() < 1e-6);
            assert_eq!(lane.dsp_settings().normalization_gain_db, gain);
            assert_eq!(lane.dsp_settings().equalizer[0], 3.);
            let mut settings = lane.dsp_settings();
            settings.normalization_gain_db = -2.;
            settings.speed = 1.25;
            lane.reset_filter_for_dsp_change(&settings);
            assert!((lane.normalization_gain() - 10.0f32.powf(gain / 20.)).abs() < 1e-6);
        }
        SetNormalizationGainTask { gain_db: -3. }.compute().unwrap();
        for lane in [&main, &a, &b] {
            assert!((lane.normalization_gain() - 10.0f32.powf(-3. / 20.)).abs() < 1e-6);
            assert_eq!(lane.dsp_settings().normalization_gain_db, -3.);
        }
        crate::destroy().unwrap();
    }

    #[test]
    fn audio_effect_payload_normalizes_basic_dsp_mix() {
        let payload = serde_json::json!({
            "impulseResponsePath": "/tmp/test.wav",
            "impulseResponseMix": 1.5,
        });
        let parsed = parse_audio_effect_payload(&payload).expect("payload should parse");
        assert_eq!(parsed.5, 1.0);

        let defaulted = parse_audio_effect_payload(&serde_json::json!({
            "impulseResponsePath": "/tmp/test.wav"
        }))
        .expect("payload should default");
        assert_eq!(defaulted.5, 1.0);
    }

    #[test]
    fn audio_effect_payload_rejects_non_numeric_mix() {
        let payload = serde_json::json!({
            "impulseResponsePath": "/tmp/test.wav",
            "impulseResponseMix": "50%",
        });
        assert!(parse_audio_effect_payload(&payload).is_err());
    }

    #[test]
    fn clearing_provider_preset_requires_candidate_graph_swap() {
        let current = DspSettings {
            provider_path: Some("provider.dylib".to_string()),
            provider_preset_json: Some(r#"{"presetId":"bass"}"#.to_string()),
            provider_process_sample_rate: Some(48_000),
            ..DspSettings::default()
        };
        let candidate = DspSettings {
            provider_preset_json: None,
            ..current.clone()
        };

        assert!(!can_reconfigure_provider_in_place(
            true,
            MixFormat::stereo_f32(48_000),
            &current,
            &candidate,
        ));

        let mut next_preset = candidate;
        next_preset.provider_preset_json = Some(r#"{"presetId":"vocal"}"#.to_string());
        assert!(!can_reconfigure_provider_in_place(
            true,
            MixFormat::stereo_f32(48_000),
            &current,
            &next_preset,
        ));
        next_preset.provider_preset_json =
            Some(r#"{"presetId":"bass","controls":{"gain":{"value":2}}}"#.to_string());
        assert!(can_reconfigure_provider_in_place(
            true,
            MixFormat::stereo_f32(48_000),
            &current,
            &next_preset
        ));
        assert!(!same_provider_preset(
            Some(r#"{"opaque":1}"#),
            Some(r#"{"opaque":2}"#)
        ));
    }
}
