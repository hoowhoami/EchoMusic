//! End-to-end tests for song transitions: two synthetic WAV files run through the real
//! decode worker, filter thread and `SharedAudio` output ring (no audio device).

use super::*;
use crate::control::{
    armed_transition_from_prepared, prepare_transition_audio, PreparationCancellation,
    PreparedTransitionInputs,
};
use crate::decoder::{spawn_decode_worker, DecodeCommand, DecoderData};
use crate::dsp::DspSettings;
use crate::filter::spawn_filter_thread;
use crate::shared::{MixFormat, PlaybackSignal, SharedAudio, TrackSwitchInfo};
use crate::transition::{TransitionMode, TransitionSettings};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver};
use std::sync::Arc;
use std::time::{Duration, Instant};

static TEST_FILE_ID: AtomicU64 = AtomicU64::new(0);
const SR: u32 = 44_100;

struct TestWav(std::path::PathBuf);

impl TestWav {
    /// Stereo 16-bit WAV with `secs` seconds of a tone, optional leading/trailing silence
    /// and a kick on every beat at `bpm` (so the analyzer finds a grid).
    fn new(secs: f64, tone_hz: f32, bpm: f32, lead_silence: f64, tail_silence: f64) -> Self {
        Self::with_sample_rate(SR, secs, tone_hz, bpm, lead_silence, tail_silence)
    }

    fn with_sample_rate(
        sample_rate: u32,
        secs: f64,
        tone_hz: f32,
        bpm: f32,
        lead_silence: f64,
        tail_silence: f64,
    ) -> Self {
        let frames = (secs * f64::from(sample_rate)) as usize;
        let beat = 60.0 / f64::from(bpm);
        let mut samples = Vec::with_capacity(frames * 2);
        for frame in 0..frames {
            let t = frame as f64 / f64::from(sample_rate);
            let mut value = 0.0f32;
            if t >= lead_silence && t < secs - tail_silence {
                value = (2.0 * std::f32::consts::PI * tone_hz * frame as f32 / sample_rate as f32)
                    .sin()
                    * 0.25;
                let beat_pos = ((t - lead_silence) / beat).fract() * beat;
                if beat_pos < 0.05 {
                    let env = (-(beat_pos as f32) / 0.01).exp();
                    let beat_index = ((t - lead_silence) / beat) as usize;
                    let accent = if beat_index % 4 == 0 { 0.6 } else { 0.3 };
                    value +=
                        accent * env * (2.0 * std::f32::consts::PI * 60.0 * beat_pos as f32).sin();
                }
            }
            let sample = (value.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
            samples.push(sample);
            samples.push(sample);
        }
        let mut wav = Vec::with_capacity(44 + samples.len() * 2);
        let data_len = (samples.len() * 2) as u32;
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * 4).to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for sample in samples {
            wav.extend_from_slice(&sample.to_le_bytes());
        }
        let path = std::env::temp_dir().join(format!(
            "echo-transition-{}-{}.wav",
            std::process::id(),
            TEST_FILE_ID.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::write(&path, wav).expect("write WAV fixture");
        Self(path)
    }

    fn url(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}

impl Drop for TestWav {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn open(url: &str) -> DecoderData {
    DecoderData::open(
        url.to_string(),
        None,
        Some(SR),
        Arc::new(AtomicBool::new(false)),
        ffmpeg_audio::PacketCacheOptions::default(),
        &crate::stream::StreamOptions::default(),
    )
    .expect("open test wav")
}

#[test]
fn exclusive_auto_preparation_rejects_rate_changes_but_keeps_same_rate_gapless() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::None, 0.0);
    for source_rate in [44_100, 48_000, 96_000] {
        let wav = TestWav::with_sample_rate(source_rate, 0.2, 440.0, 120.0, 0.0, 0.0);
        for (exclusive, policy) in [
            (true, config::AudioSampleratePolicy::Auto),
            (false, config::AudioSampleratePolicy::Auto),
            (true, config::AudioSampleratePolicy::Fixed(48_000)),
        ] {
            let config = PlayerConfig {
                exclusive_output: exclusive,
                audio_samplerate: policy,
                ..PlayerConfig::default()
            };
            let interrupt = PreparationCancellation::default();
            let result = prepare_transition_audio(
                48_000,
                PreparedTransitionInputs {
                    next_url: &wav.url(),
                    next_audio_stream_ordinal: None,
                    current_url: None,
                    current_audio_stream_ordinal: None,
                    current_duration_secs: None,
                    config: &config,
                    interrupt: &interrupt,
                },
            );
            if exclusive && policy == config::AudioSampleratePolicy::Auto && source_rate != 48_000 {
                assert!(result.err().unwrap().contains("requires output restart"));
            } else {
                let audio = result.expect("compatible gapless source");
                assert_eq!(audio.decoder.source_sample_rate(), source_rate);
                assert_eq!(audio.decoder.mix_sample_rate(), 48_000);
                assert!(!audio.predecoded.is_empty());
            }
        }
    }
}

#[test]
fn exclusive_auto_loads_follow_each_track_rate_with_gapless_disabled_or_weak() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for (exclusive, policy, gapless) in [
        (
            true,
            config::AudioSampleratePolicy::Auto,
            GaplessAudioPolicy::No,
        ),
        (
            true,
            config::AudioSampleratePolicy::Auto,
            GaplessAudioPolicy::Weak,
        ),
        (
            true,
            config::AudioSampleratePolicy::Fixed(48_000),
            GaplessAudioPolicy::Weak,
        ),
        (
            false,
            config::AudioSampleratePolicy::Auto,
            GaplessAudioPolicy::Weak,
        ),
    ] {
        initialize(None).unwrap();
        let mut previous = Arc::new(SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.2,
            8.0,
            &DspSettings::default(),
        ));
        let shared = previous.clone();
        call_core_command("test-sample-rate-session", move |runtime| {
            runtime.config.exclusive_output = exclusive;
            runtime.config.audio_samplerate = policy;
            runtime.config.gapless_audio = gapless;
            runtime.config.audio_device = "echo-test-nonexistent-output".to_string();
            runtime.session = Some(PlaybackSession {
                shared: shared.clone(),
                output_thread: None,
                filter_thread: None,
                decode_thread: None,
                decode_commands: None,
                position_thread: None,
            });
            set_current_shared(Some(shared));
            Ok(())
        })
        .unwrap();
        for (index, source_rate) in [96_000, 44_100, 48_000, 48_000].into_iter().enumerate() {
            let wav = TestWav::with_sample_rate(source_rate, 0.2, 440.0, 120.0, 0.0, 0.0);
            begin_source_change().unwrap();
            crate::load_file_task_for_test(wav.url(), index as u64 + 1)
                .compute()
                .expect("source loads without a physical output");
            let current = current_shared().unwrap();
            let expected_rate = if exclusive && policy == config::AudioSampleratePolicy::Auto {
                source_rate
            } else {
                48_000
            };
            assert_eq!(current.mix_format.sample_rate, expected_rate);
            assert_eq!(
                Arc::ptr_eq(&previous, &current),
                gapless == GaplessAudioPolicy::Weak
                    && previous.mix_format.sample_rate == expected_rate
            );
            assert!(!current.should_stop_decoding());
            previous = current;
        }
        destroy().unwrap();
    }
}

#[test]
fn cancelled_analysis_seek_preserves_the_decoder_position() {
    let wav = TestWav::new(8.0, 440.0, 120.0, 0.0, 0.0);
    let mut decoder = open(&wav.url());
    let cancellation = PreparationCancellation::default();
    cancellation.cancel();
    let err = decoder
        .prepare_cancellable_seek(4.0, || cancellation.is_cancelled())
        .expect_err("cancelled seek");
    assert!(err.contains("cancelled"));
    let first = decoder
        .decode_next_chunk()
        .expect("decode")
        .expect("first chunk");
    assert!(first.pts_secs.unwrap_or(0.0).abs() < 0.01);
}

struct Rig {
    shared: Arc<SharedAudio>,
    commands: SyncSender<DecodeCommand>,
    control_rx: Receiver<()>,
    _telemetry_rx: Receiver<PlaybackSignal>,
    decode_thread: Option<std::thread::JoinHandle<Option<DecoderData>>>,
    filter_thread: Option<std::thread::JoinHandle<()>>,
}

impl Rig {
    fn start(a_url: &str) -> Self {
        Self::start_with_settings(a_url, &DspSettings::default())
    }

    fn start_with_settings(a_url: &str, settings: &DspSettings) -> Self {
        let shared = Arc::new(SharedAudio::new(
            MixFormat::stereo_f32(SR),
            0.5,
            8.0,
            settings,
        ));
        let (control_tx, control_rx) = sync_channel(64);
        let (telemetry_tx, telemetry_rx) = sync_channel(64);
        shared
            .bind_signal_senders(control_tx, telemetry_tx)
            .expect("bind");
        shared.paused.store(false, Ordering::Release);
        shared.set_track_seq(1);
        let filter_thread = spawn_filter_thread(shared.clone());
        let decoder = open(a_url);
        let generation = shared.current_decode_generation();
        let (decode_thread, commands) =
            spawn_decode_worker(decoder, shared.clone(), generation).expect("spawn worker");
        Self {
            shared,
            commands,
            control_rx,
            _telemetry_rx: telemetry_rx,
            decode_thread: Some(decode_thread),
            filter_thread: Some(filter_thread),
        }
    }

    /// Pull everything through the output ring until EOF; records the track-switch signal.
    fn drain(&mut self, max_secs: f64) -> (Vec<f32>, Option<(TrackSwitchInfo, usize)>) {
        let mut out = Vec::new();
        let mut buffer = vec![0.0f32; 1_024];
        let mut switch = None;
        let started = Instant::now();
        let max_samples = (max_secs * f64::from(SR)) as usize * 2;
        loop {
            let frames = self.shared.pop_into(&mut buffer);
            if frames > 0 {
                out.extend_from_slice(&buffer[..frames * 2]);
            } else if self.shared.is_drained_for_output() {
                break;
            } else {
                std::thread::sleep(Duration::from_millis(1));
            }
            if switch.is_none() {
                while let Ok(()) = self.control_rx.try_recv() {}
                if let Some(PlaybackSignal::TrackSwitch(info)) =
                    self.shared.take_pending_control_signal()
                {
                    switch = Some((info, out.len()));
                }
            }
            if out.len() >= max_samples || started.elapsed() > Duration::from_secs(60) {
                break;
            }
        }
        (out, switch)
    }

    fn stop(mut self) {
        self.shared.request_stop();
        let _ = self.commands.send(DecodeCommand::Stop);
        if let Some(handle) = self.decode_thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.filter_thread.take() {
            let _ = handle.join();
        }
    }
}

fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

#[test]
fn source_switch_catchup_handoff_keeps_output_samples_continuous() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let wav = TestWav::new(6.0, 440.0, 120.0, 0.0, 0.0);
    let mut reference = Rig::start(&wav.url());
    let (expected, _) = reference.drain(8.0);
    reference.stop();

    let mut replacement = open(&wav.url());
    replacement.prepare_cancellable_seek(0.0, || false).unwrap();
    let (switch_at_secs, predecoded) = replacement
        .prepare_source_switch_chunks(0.0, 1.5, || 0.0, || false)
        .unwrap();
    let mut rig = Rig::start(&wav.url());
    let (reply, received) = sync_channel(1);
    rig.commands
        .send(DecodeCommand::SwitchSource {
            decoder: Box::new(replacement),
            predecoded,
            switch_at_secs,
            generation: rig.shared.current_decode_generation(),
            track_seq: Some(1),
            reply,
        })
        .unwrap();
    let (actual, _) = rig.drain(8.0);
    rig.stop();
    assert!(received
        .recv_timeout(Duration::from_secs(1))
        .unwrap()
        .is_ok());
    assert_eq!(
        actual.len(),
        expected.len(),
        "no repeated or skipped frames"
    );
    let max_error = actual
        .iter()
        .zip(&expected)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0f32, f32::max);
    assert!(max_error < 1e-6, "switch changed samples: {max_error}");
}

#[test]
fn source_switch_empty_buffer_falls_back_to_uninterrupted_old_source() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let wav = TestWav::new(6.0, 440.0, 120.0, 0.0, 0.0);
    let mut reference = Rig::start(&wav.url());
    let (expected, _) = reference.drain(8.0);
    reference.stop();
    let mut rig = Rig::start(&wav.url());
    let (reply, received) = sync_channel(1);
    rig.commands
        .send(DecodeCommand::SwitchSource {
            decoder: Box::new(open(&wav.url())),
            predecoded: Vec::new(),
            switch_at_secs: 0.0,
            generation: rig.shared.current_decode_generation(),
            track_seq: Some(1),
            reply,
        })
        .unwrap();
    let (actual, _) = rig.drain(8.0);
    rig.stop();
    assert!(received
        .recv_timeout(Duration::from_secs(1))
        .unwrap()
        .unwrap_err()
        .contains("insufficient prepared audio"));
    assert_eq!(
        actual, expected,
        "rejected switch must not alter the old source output"
    );
}

#[test]
fn source_switch_after_decoder_eof_preserves_the_still_audible_tail() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let wav = TestWav::new(0.1, 440.0, 120.0, 0.0, 0.0);
    let mut reference = Rig::start(&wav.url());
    let (expected, _) = reference.drain(1.0);
    reference.stop();
    let mut rig = Rig::start(&wav.url());
    let deadline = Instant::now() + Duration::from_secs(2);
    while !rig.shared.has_decoded_eof() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(1));
    }
    assert!(rig.shared.has_decoded_eof());
    assert!(!rig.shared.is_drained_for_output());
    let error = prepare_source_switch_worker(
        &rig.shared,
        &rig.commands,
        rig.shared.current_decode_generation(),
        1,
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap_err();
    assert_eq!(error, SOURCE_SWITCH_TRACK_ENDED);
    let (actual, _) = rig.drain(1.0);
    rig.stop();
    assert_eq!(
        actual, expected,
        "deferral must leave all queued audio untouched"
    );
}

fn set_mode(mode: TransitionMode, fade_secs: f32) {
    let mut settings = crate::control::transition::TRANSITION_SETTINGS
        .lock()
        .expect("settings");
    *settings = TransitionSettings {
        mode,
        fade_secs,
        match_tempo: false,
    };
}

/// Prepare B exactly like `PrepareNextSourceTask` does and arm it on the worker.
fn prepare_and_arm(rig: &Rig, a_url: &str, b_url: &str, request_id: u64) -> f64 {
    let config = PlayerConfig::default();
    let interrupt = PreparationCancellation::default();
    let audio = prepare_transition_audio(
        SR,
        PreparedTransitionInputs {
            next_url: b_url,
            next_audio_stream_ordinal: None,
            current_url: Some(a_url),
            current_audio_stream_ordinal: None,
            current_duration_secs: None,
            config: &config,
            interrupt: &interrupt,
        },
    )
    .expect("prepare");
    let plan = audio.plan.expect("mode produces a plan");
    let decoder = audio.decoder;
    let predecoded = audio.predecoded;
    let b_start = plan.b_start_secs;
    let duration = decoder.duration_secs();
    let armed = armed_transition_from_prepared(
        plan,
        decoder,
        predecoded,
        TrackSwitchInfo::new(b_url.to_string(), None, 2, duration),
        shared::AudioSampleFormat::S16,
        0.0,
        -3.0,
        request_id,
        1,
    );
    rig.commands
        .send(DecodeCommand::ArmTransition {
            armed: Box::new(armed),
            generation: rig.shared.current_decode_generation(),
        })
        .expect("arm");
    b_start
}

#[test]
fn same_source_repeat_runs_every_selected_transition_mode() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let wav = TestWav::new(36.0, 440.0, 120.0, 1.0, 1.0);
    for mode in [
        TransitionMode::Gapless,
        TransitionMode::Fade,
        TransitionMode::AutomixBasic,
        TransitionMode::AutomixPro,
    ] {
        set_mode(mode, 3.0);
        let mut rig = Rig::start(&wav.url());
        let start = prepare_and_arm(&rig, &wav.url(), &wav.url(), 1);
        let (out, switch) = rig.drain(90.0);
        let (info, at_samples) = switch.expect("same-source playback boundary");
        assert_eq!(info.seq, 2);
        assert_eq!(info.url, wav.url());
        assert!((info.start_position_secs - start).abs() < 0.05);
        let transition = info.transition.expect("selected repeat mode");
        assert_eq!(transition.mode, mode.as_str());
        assert_eq!(transition.overlap_secs > 0.0, mode.overlaps());
        assert!(at_samples > 0 && at_samples < out.len());
        assert!(out.iter().all(|sample| sample.is_finite()));
        assert!(rms(&out) > 0.01, "repeat must produce audio for {mode:?}");
        assert_eq!(rig.shared.current_track_seq(), 2);
        rig.stop();
    }
}

#[test]
fn gapless_mode_trims_silence_and_switches_track_seq_continuously() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Gapless, 0.0);
    // 12 s track with 1.5 s of trailing silence (within the 20 % trim cap).
    let a = TestWav::new(12.0, 440.0, 120.0, 0.0, 1.5);
    let b = TestWav::new(8.0, 660.0, 120.0, 1.0, 0.0);
    let mut rig = Rig::start(&a.url());
    let b_start = prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    assert!((b_start - 1.0).abs() < 0.05, "b_start {b_start}");
    let (out, switch) = rig.drain(30.0);
    let (info, at_samples) = switch.expect("track switch signalled");
    assert_eq!(info.seq, 2);
    assert!((info.start_position_secs - 1.0).abs() < 0.05);
    let notice = info.transition.as_ref().expect("gapless playback notice");
    assert_eq!(notice.mode, "gapless");
    assert_eq!(notice.overlap_secs, 0.0);
    // A direct hand-off switches straight to B's own loudness gain at the boundary.
    assert!((info.normalization_gain_db.unwrap() - (-3.0)).abs() < 1e-5);
    let expected_b_gain = 10.0f32.powf(-3.0 / 20.0);
    assert!(
        (rig.shared.normalization_gain() - expected_b_gain).abs() < 1e-4,
        "final normalization gain {} expected {expected_b_gain}",
        rig.shared.normalization_gain()
    );
    // A's 1.5 s trailing silence was skipped: the switch happens around 10.5 s of output.
    let switch_secs = at_samples as f64 / 2.0 / f64::from(SR);
    assert!((switch_secs - 10.5).abs() < 0.3, "switch at {switch_secs}s");
    // Total output ≈ 10.5 s (A audible) + 7 s (B from 1 s) = 17.5 s, with no silent gap.
    let total_secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!((total_secs - 17.5).abs() < 0.3, "total {total_secs}s");
    let window = (0.1 * f64::from(SR)) as usize * 2;
    for start in (0..out.len().saturating_sub(window)).step_by(window) {
        assert!(
            rms(&out[start..start + window]) > 0.01,
            "silent gap at {}s",
            start as f64 / 2.0 / f64::from(SR)
        );
    }
    assert_eq!(rig.shared.current_track_seq(), 2);
    rig.stop();
}

#[test]
fn fade_keeps_silent_boundaries_through_decode_and_handoff() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 2.0);
    let a = TestWav::new(32.0, 440.0, 120.0, 0.0, 1.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.5, 0.0);
    let mut rig = Rig::start(&a.url());
    let b_start = prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    assert_eq!(b_start, 0.0, "plain fade must not skip B's silent head");
    let (output, boundary) = rig.drain(90.0);
    let (info, at_samples) = boundary.expect("fade boundary");
    assert_eq!(info.start_position_secs, 0.0);
    let switch_secs = at_samples as f64 / 2.0 / f64::from(SR);
    assert!((switch_secs - 30.0).abs() < 0.3, "switch at {switch_secs}");
    let total_secs = output.len() as f64 / 2.0 / f64::from(SR);
    assert!(
        (total_secs - 62.0).abs() < 0.3,
        "full untrimmed duration: {total_secs}"
    );
    rig.stop();
}

#[test]
fn fade_mode_overlaps_tracks_for_the_configured_duration() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 2.0);
    // Tracks must be at least 30 seconds long to support overlapping playback.
    let a = TestWav::new(32.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    let (out, switch) = rig.drain(90.0);
    let (info, at_samples) = switch.expect("track switch signalled");
    assert_eq!(info.seq, 2);
    let switch_secs = at_samples as f64 / 2.0 / f64::from(SR);
    // The boundary (UI switch) sits where the overlap starts: 32 − 2 = 30 s.
    let notice = info.transition.as_ref().expect("fade playback notice");
    assert_eq!(notice.mode, "fade");
    assert!((notice.overlap_secs - 2.0).abs() < 1e-6);
    assert!((switch_secs - 30.0).abs() < 0.3, "switch at {switch_secs}s");
    // Total = 30 s of A alone + 2 s overlap + 30 s of B alone = 62 s.
    let total_secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!((total_secs - 62.0).abs() < 0.3, "total {total_secs}s");
    // Energy stays continuous through the crossover (no dip below half, no overshoot).
    let sr2 = f64::from(SR) * 2.0;
    let before = rms(&out[(29.0 * sr2) as usize..(29.5 * sr2) as usize]);
    let middle = rms(&out[(30.8 * sr2) as usize..(31.2 * sr2) as usize]);
    let after = rms(&out[(32.5 * sr2) as usize..(33.0 * sr2) as usize]);
    assert!(
        middle > before * 0.5 && middle < before * 1.6,
        "before {before} middle {middle}"
    );
    assert!(after > before * 0.5, "after {after} before {before}");
    rig.stop();
}

#[test]
fn per_deck_dsp_transition_preserves_duration_at_non_unit_speed() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 2.0);
    let a = TestWav::new(32.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    for speed in [0.75, 1.25] {
        let settings = DspSettings {
            speed,
            ..DspSettings::default()
        };
        let mut rig = Rig::start_with_settings(&a.url(), &settings);
        prepare_and_arm(&rig, &a.url(), &b.url(), 1);
        let (output, switch) = rig.drain(100.0);
        let (_, at) = switch.expect("track switch");
        let actual_cut = at as f64 / (f64::from(SR) * 2.0);
        let actual_duration = output.len() as f64 / (f64::from(SR) * 2.0);
        assert!(
            (actual_cut - 30.0 / f64::from(speed)).abs() < 0.3,
            "cut={actual_cut} speed={speed}"
        );
        assert!(
            (actual_duration - 62.0 / f64::from(speed)).abs() < 0.3,
            "duration={actual_duration} speed={speed}"
        );
        assert!(rig.shared.is_drained_for_output());
        rig.stop();
    }
}

#[test]
fn speed_change_releases_blend_without_seek_or_decoder_reset() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 8.0);
    let a = TestWav::new(32.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    let generation = rig.shared.current_decode_generation();
    let mut buffer = [0.0; 1024];
    let started = Instant::now();
    while rig.shared.current_track_seq() != 2 && started.elapsed() < Duration::from_secs(5) {
        if rig.shared.pop_into(&mut buffer) == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        while rig.shared.take_pending_control_signal().is_some() {}
    }
    assert_eq!(rig.shared.current_track_seq(), 2);
    let mut settings = rig.shared.dsp_settings();
    settings.speed = 1.25;
    rig.shared.reset_filter_for_dsp_change(&settings);
    let b_gain = 10.0f32.powf(-3.0 / 20.0);
    let mut frames = 0;
    let started = Instant::now();
    while (rig.shared.normalization_gain() - b_gain).abs() > 1e-5
        && started.elapsed() < Duration::from_secs(5)
    {
        let consumed = rig.shared.pop_into(&mut buffer);
        frames += consumed;
        if consumed == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        while rig.shared.take_pending_control_signal().is_some() {}
    }
    assert!(
        (rig.shared.normalization_gain() - b_gain).abs() < 1e-5,
        "blend must release"
    );
    assert!(
        frames < SR as usize * 2,
        "release cannot wait for the remaining eight-second blend"
    );
    assert_eq!(rig.shared.current_decode_generation(), generation);
    let (output, _) = rig.drain(100.0);
    assert!(!output.is_empty());
    assert!(rig.shared.is_drained_for_output());
    assert_eq!(rig.shared.current_track_seq(), 2);
    rig.stop();
}

#[test]
fn explicit_transition_reset_disarms_active_runner() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 2.0);
    let a = TestWav::new(32.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);

    let mut buffer = vec![0.0f32; 1_024];
    let mut drained = 0usize;
    let target = (29.8 * f64::from(SR)) as usize * 2;
    let started = Instant::now();
    while drained < target && started.elapsed() < Duration::from_secs(20) {
        let frames = rig.shared.pop_into(&mut buffer);
        if frames == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        drained += frames * 2;
    }

    let reset_position_secs = rig.shared.position_secs();
    let old_generation = rig.shared.current_decode_generation();
    rig.commands
        .send(DecodeCommand::DisarmTransition {
            request_id: None,
            reset_position_secs: Some(reset_position_secs),
        })
        .expect("disarm");
    let disarm_started = Instant::now();
    while rig.shared.current_decode_generation() == old_generation
        && disarm_started.elapsed() < Duration::from_secs(5)
    {
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_ne!(
        rig.shared.current_decode_generation(),
        old_generation,
        "disarm command was not processed"
    );

    let (out, switch) = rig.drain(10.0);
    assert!(switch.is_none(), "old transition still switched tracks");
    assert_eq!(rig.shared.current_track_seq(), 1);
    let remaining_secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!(
        remaining_secs < 3.0,
        "disarm should resume near {reset_position_secs:.2}s, got {remaining_secs:.2}s remaining"
    );
    rig.stop();
}

#[test]
fn automix_pro_mode_blends_on_the_beat_grid_and_hands_off_cleanly() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::AutomixPro, 5.0);
    // 40 s tracks at 120 / 123 bpm: close enough for a tempo-matched blend.
    let a = TestWav::new(40.0, 330.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(40.0, 550.0, 123.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    let diagnostics = crate::control::get_transition_diagnostics()
        .expect("diagnostics")
        .expect("plan recorded");
    assert!(
        diagnostics.contains("\"mode\":\"automix-pro\""),
        "{diagnostics}"
    );
    let (out, switch) = rig.drain(120.0);
    let (info, at_samples) = switch.expect("track switch signalled");
    assert_eq!(info.seq, 2);
    let switch_secs = at_samples as f64 / 2.0 / f64::from(SR);
    assert!(
        switch_secs > 20.0 && switch_secs < 40.0,
        "switch at {switch_secs}s"
    );
    let total_secs = out.len() as f64 / 2.0 / f64::from(SR);
    // A up to its cut (< 40 s) + the whole of B from its entry (≈ 40 s − b_start).
    assert!(
        total_secs > 50.0 && total_secs < 82.0,
        "total {total_secs}s"
    );
    // Nothing clips and there is no silent hole around the hand-off.
    assert!(out.iter().all(|s| s.abs() <= 1.0));
    let sr2 = f64::from(SR) * 2.0;
    let window = (0.25 * sr2) as usize;
    for start in ((switch_secs - 1.0) * sr2) as usize..((switch_secs + 8.0) * sr2) as usize {
        if start % window != 0 || start + window > out.len() {
            continue;
        }
        assert!(
            rms(&out[start..start + window]) > 0.01,
            "hole at {}s",
            start as f64 / sr2
        );
    }
    rig.stop();
}

#[test]
fn automix_basic_mode_uses_simple_exchange_on_the_grid() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::AutomixBasic, 5.0);
    // 40 s tracks at 120 / 121 bpm: within the 4 % basic tolerance → 4-bar simple exchange.
    let a = TestWav::new(40.0, 330.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(40.0, 550.0, 121.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    let diagnostics = crate::control::get_transition_diagnostics()
        .expect("diagnostics")
        .expect("plan recorded");
    assert!(
        diagnostics.contains("\"mode\":\"automix-basic\""),
        "{diagnostics}"
    );
    assert!(
        diagnostics.contains("\"template\":\"simple-exchange\""),
        "{diagnostics}"
    );
    assert!(diagnostics.contains("\"bars\":4"), "{diagnostics}");
    let (out, switch) = rig.drain(120.0);
    let (info, at_samples) = switch.expect("track switch signalled");
    assert_eq!(info.seq, 2);
    let switch_secs = at_samples as f64 / 2.0 / f64::from(SR);
    // 4 bars at 120 bpm = 8 s before A's last downbeat (≈ 38 s).
    assert!(
        switch_secs > 28.0 && switch_secs < 34.0,
        "switch at {switch_secs}s"
    );
    let total_secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!(
        total_secs > 60.0 && total_secs < 80.0,
        "total {total_secs}s"
    );
    assert!(out.iter().all(|s| s.abs() <= 1.0));
    let sr2 = f64::from(SR) * 2.0;
    let window = (0.25 * sr2) as usize;
    for start in ((switch_secs - 1.0) * sr2) as usize..((switch_secs + 10.0) * sr2) as usize {
        if start % window != 0 || start + window > out.len() {
            continue;
        }
        assert!(
            rms(&out[start..start + window]) > 0.01,
            "hole at {}s",
            start as f64 / sr2
        );
    }
    rig.stop();
}

#[test]
fn seek_during_overlap_abandons_deck_a_and_continues_on_b() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 3.0);
    let a = TestWav::new(32.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    // Consume until the boundary is crossed (overlap started).
    let mut buffer = vec![0.0f32; 1_024];
    let started = Instant::now();
    let mut switched = false;
    while started.elapsed() < Duration::from_secs(30) {
        let frames = rig.shared.pop_into(&mut buffer);
        if frames == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        while let Ok(()) = rig.control_rx.try_recv() {}
        if let Some(PlaybackSignal::TrackSwitch(_)) = rig.shared.take_pending_control_signal() {
            switched = true;
            break;
        }
    }
    assert!(switched, "overlap never started");
    // Seek B to 30 s mid-overlap.
    let generation = rig
        .shared
        .reset_for_decode_resume(30.0, &DspSettings::default());
    let (reply_tx, reply_rx) = sync_channel(1);
    rig.commands
        .send(DecodeCommand::Seek {
            position_secs: 30.0,
            generation,
            track_seq: Some(2),
            reply: reply_tx,
        })
        .expect("seek");
    reply_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("seek reply")
        .expect("seek ok");
    let (out, _) = rig.drain(20.0);
    // Only B's last 2 s remain.
    let total_secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!((total_secs - 2.0).abs() < 0.3, "total {total_secs}s");
    assert_eq!(rig.shared.current_track_seq(), 2);
    rig.stop();
}

// 与 fade/source_change 的全局 runtime 测试共用同一把锁：这些用例都会真实
// initialize/destroy，分成两把互不相关的锁等于没锁。
use crate::TEST_RUNTIME_LOCK as TEST_SERIAL;

#[test]
fn seek_on_outgoing_track_drops_the_old_plan_and_keeps_a_live() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 3.0);
    // Seek A while B is armed. User transport wins; the old plan must not cut A short.
    let a = TestWav::new(36.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    // Drain about one second while keeping the transition ahead of the audible position.
    let mut buffer = vec![0.0f32; 1_024];
    let mut drained = 0usize;
    let started = Instant::now();
    while drained < SR as usize * 2 && started.elapsed() < Duration::from_secs(10) {
        let frames = rig.shared.pop_into(&mut buffer);
        if frames == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        drained += frames * 2;
    }
    // Seek A (track_seq 1) to 20 s.
    let generation = rig
        .shared
        .reset_for_decode_resume(20.0, &DspSettings::default());
    let (reply_tx, reply_rx) = sync_channel(1);
    rig.commands
        .send(DecodeCommand::Seek {
            position_secs: 20.0,
            generation,
            track_seq: Some(1),
            reply: reply_tx,
        })
        .expect("seek");
    reply_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("seek reply")
        .expect("seek ok");
    let (out, switch) = rig.drain(90.0);
    assert!(
        switch.is_none(),
        "old transition switched tracks after seek"
    );
    assert_eq!(rig.shared.current_track_seq(), 1);
    let total_secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!((total_secs - 16.0).abs() < 0.4, "total {total_secs}s");
    rig.stop();
}

#[test]
fn seek_near_eof_does_not_wait_for_an_armed_transition_while_paused() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 3.0);
    let a = TestWav::new(36.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    rig.shared.paused.store(true, Ordering::Release);
    let generation = rig
        .shared
        .reset_for_decode_resume(35.0, &DspSettings::default());
    let (reply, result) = sync_channel(1);
    rig.commands
        .send(DecodeCommand::Seek {
            position_secs: 35.0,
            generation,
            track_seq: Some(1),
            reply,
        })
        .expect("seek");
    result
        .recv_timeout(Duration::from_secs(2))
        .expect("bounded seek reply")
        .expect("seek ok");
    assert!(rig.shared.paused.load(Ordering::Acquire));
    rig.shared.paused.store(false, Ordering::Release);
    let (out, switch) = rig.drain(5.0);
    assert!(switch.is_none());
    assert_eq!(rig.shared.current_track_seq(), 1);
    let secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!((secs - 1.0).abs() < 0.2, "audio after seek: {secs}s");
    rig.stop();
}

#[test]
fn stale_seek_does_not_disarm_a_newer_transition() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 3.0);
    let a = TestWav::new(36.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    let old_generation = rig.shared.current_decode_generation();
    let generation = rig
        .shared
        .reset_for_decode_resume(20.0, &DspSettings::default());
    let (reply, result) = sync_channel(1);
    rig.commands
        .send(DecodeCommand::Seek {
            position_secs: 20.0,
            generation,
            track_seq: Some(1),
            reply,
        })
        .expect("seek");
    result
        .recv_timeout(Duration::from_secs(2))
        .expect("reply")
        .expect("seek ok");
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    let (reply, result) = sync_channel(1);
    rig.commands
        .send(DecodeCommand::Seek {
            position_secs: 0.0,
            generation: old_generation,
            track_seq: Some(1),
            reply,
        })
        .expect("stale seek");
    // Unlike a real seek, a stale command does not reset the queue. Keep consuming
    // audio so the worker can leave its queue-capacity wait and handle the command.
    let (out, switch) = rig.drain(50.0);
    assert!(result
        .recv_timeout(Duration::from_secs(2))
        .expect("stale reply")
        .is_err());
    assert_eq!(switch.expect("new transition survived").0.seq, 2);
    let secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!((secs - 45.0).abs() < 0.4, "audio after seek: {secs}s");
    rig.stop();
}

#[test]
fn manual_start_blends_from_the_audible_position_with_the_short_cap() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Fade, 15.0);
    let a = TestWav::new(32.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(32.0, 880.0, 120.0, 0.0, 0.0);
    let mut rig = Rig::start(&a.url());
    prepare_and_arm(&rig, &a.url(), &b.url(), 1);
    // Play 2 s of A.
    let mut buffer = vec![0.0f32; 1_024];
    let mut drained = 0usize;
    let started = Instant::now();
    while drained < SR as usize * 2 * 2 && started.elapsed() < Duration::from_secs(10) {
        let frames = rig.shared.pop_into(&mut buffer);
        if frames == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        drained += frames * 2;
    }
    // Manual "next" like CommitPreparedNextSourceTask: reset at the audible position, then
    // StartTransition with the 4 s cap.
    let resume = rig.shared.position_secs();
    let generation = rig
        .shared
        .reset_for_decode_resume(resume, &DspSettings::default());
    let (reply_tx, reply_rx) = sync_channel(1);
    rig.commands
        .send(DecodeCommand::StartTransition {
            max_overlap_secs: crate::transition::decide::MANUAL_MAX_OVERLAP_SECS,
            resume_position_secs: resume,
            generation,
            reply: reply_tx,
        })
        .expect("start");
    reply_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("start reply")
        .expect("start ok");
    let (out, switch) = rig.drain(90.0);
    let (info, at_samples) = switch.expect("track switch signalled");
    assert_eq!(info.seq, 2);
    // The blend starts immediately (boundary within the first callbacks after the reset).
    let notice = info.transition.as_ref().expect("manual transition notice");
    assert_eq!(notice.mode, "fade");
    assert!(
        (notice.overlap_secs - 4.0).abs() < 1e-6,
        "notice must use the executed cap"
    );
    let switch_secs = at_samples as f64 / 2.0 / f64::from(SR);
    assert!(
        switch_secs < 0.3,
        "switch at {switch_secs}s after the manual start"
    );
    // Output = 4 s overlap + 28 s of B alone (32 s track).
    let total_secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!((total_secs - 32.0).abs() < 0.4, "total {total_secs}s");
    rig.stop();
}

/// Test-only sink for engine log events (the event dispatcher needs a JS callback in
/// production; here we intercept `emit_event` through the hook in `lib.rs`).
pub(crate) static TEST_EVENT_SINK: Mutex<Option<std::sync::mpsc::Sender<PlayerEvent>>> =
    Mutex::new(None);

/// Drive the real napi runtime (`initialize` → `LoadFileTask` → `PrepareNextSourceTask` →
/// natural EOF) exactly as the app does, and check that a Fade transition is actually
/// rendered. The output device cannot be opened in CI, so the audio callback is emulated
/// by draining `SharedAudio` ourselves.
#[test]
fn runtime_fade_transition_is_rendered_through_the_real_prepare_path() {
    run_runtime_transition_settings_test(SettingsChangeTiming::Unchanged);
}

#[test]
fn runtime_settings_change_reprepares_without_resetting_current_audio() {
    run_runtime_transition_settings_test(SettingsChangeTiming::Prepared);
}

#[test]
fn runtime_settings_change_preserves_the_playing_transition() {
    run_runtime_transition_settings_test(SettingsChangeTiming::Playing);
}

#[derive(Clone, Copy, PartialEq)]
enum SettingsChangeTiming {
    Unchanged,
    Prepared,
    Playing,
}

#[test]
fn cancelling_a_completed_prepare_only_retires_its_own_source() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    crate::initialize(None).expect("initialize");
    crate::set_transition_settings(Some(crate::control::TransitionSettingsOptions {
        mode: Some("none".to_string()),
        fade_secs: None,
        match_tempo: None,
    }))
    .expect("settings");
    let a = TestWav::new(8.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(8.0, 880.0, 120.0, 0.0, 0.0);
    crate::load_file_task_for_test(a.url(), 1)
        .compute()
        .expect("load");
    crate::stop_output_for_test();
    let shared = crate::current_shared().expect("session");
    let generation = shared.current_decode_generation();
    let old_id = crate::begin_next_source_preparation().expect("old request");
    let new_id = crate::begin_next_source_preparation().expect("new request");
    let mut prepare = crate::prepare_next_source_task_for_test(b.url(), 2, new_id as u64, 0.0);
    assert!(prepare.compute().expect("prepare"));
    assert!(
        !shared.gapless_prepare_is_pending(),
        "preparation has completed"
    );
    crate::cancel_next_source_preparation(old_id).expect("cancel old");
    let retained_id = call_core_command("test-prepared-id", |runtime| {
        Ok(runtime
            .prepared_next
            .as_ref()
            .map(|source| source.request_id))
    })
    .expect("prepared id");
    crate::cancel_next_source_preparation(new_id).expect("cancel completed");
    let cleared = call_core_command("test-prepared-cleared", |runtime| {
        Ok(runtime.prepared_next.is_none())
    })
    .expect("prepared cleared");
    let final_generation = shared.current_decode_generation();
    crate::destroy().ok();
    assert_eq!(retained_id, Some(new_id as u64));
    assert!(cleared, "completed source was not retired");
    assert_eq!(final_generation, generation);
}

fn run_runtime_transition_settings_test(timing: SettingsChangeTiming) {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let (event_tx, event_rx) = std::sync::mpsc::channel::<PlayerEvent>();
    *TEST_EVENT_SINK.lock().unwrap() = Some(event_tx);
    crate::initialize(None).expect("initialize");
    crate::set_transition_settings(Some(crate::control::TransitionSettingsOptions {
        mode: Some("fade".to_string()),
        fade_secs: Some(3.0),
        match_tempo: None,
    }))
    .expect("settings");
    // Realistic lengths: the fade mode refuses to overlap tracks shorter than 30 s.
    let a = TestWav::new(40.0, 440.0, 120.0, 0.0, 0.0);
    let b = TestWav::new(40.0, 880.0, 120.0, 0.0, 0.0);

    // load A (seq 1) the way `loadFile` does.
    let mut load = crate::load_file_task_for_test(a.url(), 1);
    load.compute().expect("load A");
    let shared = crate::current_shared().expect("session");
    crate::stop_output_for_test();
    shared.paused.store(false, Ordering::Release);
    // Pull a little audio so the clock advances (emulating the audio callback).
    let mut buffer = vec![0.0f32; 2_048];
    let mut out = Vec::<f32>::new();
    let pull = |shared: &SharedAudio, out: &mut Vec<f32>, buffer: &mut Vec<f32>, secs: f64| {
        let target = out.len() + (secs * f64::from(shared.mix_format.sample_rate)) as usize * 2;
        let started = Instant::now();
        while out.len() < target && started.elapsed() < Duration::from_secs(20) {
            let frames = shared.pop_into(buffer);
            if frames == 0 {
                std::thread::sleep(Duration::from_millis(1));
            } else {
                out.extend_from_slice(&buffer[..frames * 2]);
            }
        }
    };
    pull(&shared, &mut out, &mut buffer, 1.0);

    // prepare B (seq 2) the way `prepareGaplessNext` does.
    let request_id = crate::begin_next_source_preparation().expect("begin") as u64;
    assert!(request_id > 0);
    let generation = shared.current_decode_generation();
    // Renderer reloads reapply the same settings while playback/preparation continues.
    crate::set_transition_settings(Some(crate::control::TransitionSettingsOptions {
        mode: Some("fade".to_string()),
        fade_secs: Some(3.0),
        match_tempo: None,
    }))
    .expect("reapply settings");
    assert!(
        shared.gapless_prepare_request_is_current(request_id),
        "unchanged settings cancelled the pending preparation"
    );
    let mut prepare = crate::prepare_next_source_task_for_test(b.url(), 2, request_id, -3.0);
    let prepared = prepare.compute().expect("prepare B");
    assert!(prepared, "prepareNextSource returned false");
    let diag = crate::get_transition_diagnostics().unwrap();
    eprintln!("diag = {diag:?}");

    let change_settings = || {
        crate::set_transition_settings(Some(crate::control::TransitionSettingsOptions {
            mode: Some("gapless".to_string()),
            fade_secs: Some(3.0),
            match_tempo: None,
        }))
        .expect("change settings");
    };
    let target_seq = if timing == SettingsChangeTiming::Prepared {
        change_settings();
        assert!(!shared.gapless_prepare_request_is_current(request_id));
        let replacement_id = crate::begin_next_source_preparation().expect("reprepare") as u64;
        let mut replacement =
            crate::prepare_next_source_task_for_test(b.url(), 3, replacement_id, -3.0);
        assert!(replacement.compute().expect("prepare with new settings"));
        3
    } else {
        2
    };

    // Drain to the end of both tracks, recording the boundary.
    let started = Instant::now();
    let mut switch_at = None;
    loop {
        let frames = shared.pop_into(&mut buffer);
        if frames > 0 {
            out.extend_from_slice(&buffer[..frames * 2]);
        } else if shared.is_drained_for_output() {
            break;
        } else {
            std::thread::sleep(Duration::from_millis(1));
        }
        if switch_at.is_none() && shared.current_track_seq() == target_seq {
            switch_at = Some(out.len());
            if timing == SettingsChangeTiming::Playing {
                change_settings();
            }
        }
        if started.elapsed() > Duration::from_secs(60) {
            break;
        }
    }
    let logs: Vec<String> = event_rx
        .try_iter()
        .filter_map(|event| event.message)
        .collect();
    for line in &logs {
        eprintln!("LOG {line}");
    }
    let output_rate = f64::from(shared.mix_format.sample_rate);
    let total_secs = out.len() as f64 / 2.0 / output_rate;
    let switch_secs = switch_at.map(|s| s as f64 / 2.0 / output_rate);
    let final_generation = shared.current_decode_generation();
    let final_track_gain = crate::call_core_command("check-track-gain", |runtime| {
        Ok(runtime.dsp_settings.normalization_gain_db)
    })
    .expect("track gain");
    let final_output_gain = shared.normalization_gain();
    eprintln!("total = {total_secs:.2}s switch = {switch_secs:?}");
    crate::destroy().ok();
    *TEST_EVENT_SINK.lock().unwrap() = None;
    assert!(
        (final_track_gain + 3.0).abs() < 1e-6,
        "next prepare/seek must use B's own gain"
    );
    assert!((final_output_gain - 10.0f32.powf(-3.0 / 20.0)).abs() < 1e-5);
    assert_eq!(
        final_generation, generation,
        "transition settings reset decoding"
    );
    assert!(
        logs.iter()
            .any(|l| l.contains("transition planned: mode=fade")),
        "no plan logged"
    );
    assert!(
        !logs
            .iter()
            .any(|l| l.contains("transition head analysis started: mode=fade")),
        "timed fades must not decode a silence-analysis window"
    );
    assert!(
        switch_at.is_some(),
        "prepared source never reached playback"
    );
    if timing != SettingsChangeTiming::Prepared {
        assert!(
            logs.iter()
                .any(|l| l.contains("transition finished; incoming track continues")),
            "the original fade did not finish"
        );
    }
    let expected_secs = if timing == SettingsChangeTiming::Prepared {
        80.0
    } else {
        77.0
    };
    assert!(
        (total_secs - expected_secs).abs() < 0.5,
        "expected {expected_secs}s of audio, got {total_secs}"
    );
}

/// Minimal HTTP/1.1 range server on a background thread (std only), serving files from a
/// directory. Mirrors what a CDN does for FLAC streaming: `Accept-Ranges: bytes` + 206.
struct RangeServer {
    port: u16,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl RangeServer {
    fn start(root: std::path::PathBuf) -> Self {
        Self::start_chunked(root, usize::MAX)
    }

    fn start_chunked(root: std::path::PathBuf, response_bytes: usize) -> Self {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.set_nonblocking(true).expect("nonblocking");
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = stop.clone();
        let thread = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::Acquire) {
                let (mut stream, _) = match listener.accept() {
                    Ok(pair) => pair,
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(_) => break,
                };
                let root = root.clone();
                std::thread::spawn(move || {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    loop {
                        let mut buf = Vec::new();
                        let mut byte = [0u8; 1];
                        while !buf.ends_with(b"\r\n\r\n") {
                            match stream.read(&mut byte) {
                                Ok(1) => buf.push(byte[0]),
                                _ => return,
                            }
                        }
                        let request = String::from_utf8_lossy(&buf).to_string();
                        let mut lines = request.lines();
                        let first = lines.next().unwrap_or_default();
                        let mut parts = first.split_whitespace();
                        let method = parts.next().unwrap_or("GET");
                        let path = parts.next().unwrap_or("/");
                        let file = root.join(path.trim_start_matches('/'));
                        let Ok(data) = std::fs::read(&file) else {
                            let _ = stream
                                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
                            return;
                        };
                        let size = data.len();
                        let mut range = None;
                        for line in lines {
                            if let Some(value) = line
                                .strip_prefix("Range: bytes=")
                                .or_else(|| line.strip_prefix("range: bytes="))
                            {
                                let mut ends = value.split('-');
                                let start = ends.next().unwrap_or("").parse::<usize>().ok();
                                let end = ends.next().unwrap_or("").parse::<usize>().ok();
                                range = Some((
                                    start.unwrap_or(0),
                                    end.unwrap_or(size - 1)
                                        .min(size - 1)
                                        .min(start.unwrap_or(0).saturating_add(response_bytes - 1)),
                                ));
                            }
                        }
                        let (status, start, end) = match range {
                            Some((s, e)) => ("206 Partial Content", s, e),
                            None => ("200 OK", 0, size - 1),
                        };
                        if start >= size || start > end {
                            let _ = stream.write_all(
                                b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\n\r\n",
                            );
                            return;
                        }
                        let body = &data[start..=end];
                        let mut header = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: audio/flac\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\n",
                            body.len()
                        );
                        if range.is_some() {
                            header.push_str(&format!(
                                "Content-Range: bytes {start}-{end}/{size}\r\n"
                            ));
                        }
                        header.push_str("\r\n");
                        if stream.write_all(header.as_bytes()).is_err() {
                            return;
                        }
                        if method != "HEAD" && stream.write_all(body).is_err() {
                            return;
                        }
                    }
                });
            }
        });
        Self {
            port,
            stop,
            thread: Some(thread),
        }
    }

    fn url(&self, name: &str) -> String {
        format!("http://127.0.0.1:{}/{name}", self.port)
    }
}

impl Drop for RangeServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[test]
fn http_gapless_flac_skips_head_and_plays_to_end() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Gapless, 0.0);
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    // Force multiple Range responses even during B's head analysis and predecode.
    let server = RangeServer::start_chunked(root, 4093);
    let url = server.url("gapless-silence.flac");
    let mut rig = Rig::start(&url);
    let b_start = prepare_and_arm(&rig, &url, &url, 1);
    assert!((b_start - 1.0).abs() < 0.05, "b_start {b_start}");
    let (out, switch) = rig.drain(40.0);
    let (info, at_samples) = switch.expect("FLAC track switch");
    assert_eq!(info.seq, 2);
    assert!((info.start_position_secs - b_start).abs() < 1.0 / f64::from(SR));
    let switch_secs = at_samples as f64 / 2.0 / f64::from(SR);
    assert!((switch_secs - 14.5).abs() < 0.15, "switch at {switch_secs}");
    let total_secs = out.len() as f64 / 2.0 / f64::from(SR);
    assert!(
        (total_secs - 29.5).abs() < 0.15,
        "output ended at {total_secs}"
    );
    assert!(
        (rig.shared.position_secs() - 16.0).abs() < 0.15,
        "B clock ended at {}",
        rig.shared.position_secs()
    );
    let window = SR as usize / 10 * 2;
    for start in
        ((14.0 * f64::from(SR)) as usize * 2..(27.0 * f64::from(SR)) as usize * 2).step_by(window)
    {
        assert!(
            rms(&out[start..start + window]) > 0.01,
            "silent gap at {}",
            start as f64 / 2.0 / f64::from(SR)
        );
    }
    rig.stop();
}

#[test]
fn http_flac_reader_replacement_keeps_frames_and_timestamps() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let server = RangeServer::start_chunked(root, 4093);
    let url = server.url("gapless-silence.flac");
    let cancellation = PreparationCancellation::default();
    let config = PlayerConfig::default();
    let open = || {
        DecoderData::open(
            url.clone(),
            None,
            Some(SR),
            cancellation.reader_interrupt(),
            config.packet_cache_options_for_url(&url),
            &config.stream_options(),
        )
        .unwrap()
    };
    let mut decoder = open();
    decoder.predecode_chunks(6.0).unwrap();
    let mut tail = open();
    tail.prepare_seamless_seek(4.0).unwrap();
    tail.predecode_chunks(12.0).unwrap();
    drop(tail);
    // Replacing the analysed reader used to cancel the newly opened reader here,
    // truncating a FLAC packet and producing AVERROR_INVALIDDATA after the hand-off.
    decoder = open();
    decoder.set_discard_before_secs(Some(1.0));
    let mut frames = 0;
    while let Some(chunk) = decoder.decode_next_chunk().expect("decode B through EOF") {
        let expected_pts = 1.0 + frames as f64 / f64::from(SR);
        let pts = chunk.pts_secs.expect("B timestamp");
        // Frame PTS is rounded to microseconds; trimming rounds up to a whole sample.
        assert!(
            (pts - expected_pts).abs() < 1.0 / f64::from(SR) + 1.0e-6,
            "B timestamp {pts} expected {expected_pts} after {frames} frames"
        );
        frames += chunk.frames;
    }
    assert!(
        frames.abs_diff(15 * SR as usize) <= 1,
        "decoded {frames} frames"
    );
    assert!(!cancellation.is_cancelled());
}

#[test]
fn http_flac_cached_seek_keeps_input_intact_and_decodes_through_eof() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let server = RangeServer::start_chunked(root, 4093);
    let url = server.url("gapless-silence.flac");
    let config = PlayerConfig::default();
    let mut decoder = DecoderData::open(
        url.clone(),
        None,
        Some(SR),
        Arc::new(AtomicBool::new(false)),
        config.packet_cache_options_for_url(&url),
        &config.stream_options(),
    )
    .unwrap();
    decoder.predecode_chunks(6.0).unwrap();
    let input_interrupt = decoder.interrupt_handle();

    // 模拟定位命令发布前唤醒消费者；不能取消正在填充缓存的 HTTP 输入。
    decoder.decoder_interrupt().request_seek();
    // 解码器可以先交付已缓存的帧，下一次取包时才观察到定位唤醒。
    let mut interrupted = false;
    for _ in 0..64 {
        if decoder.decode_next_chunk().is_err() {
            interrupted = true;
            break;
        }
    }
    assert!(interrupted, "定位唤醒必须到达解码消费者");
    assert!(!input_interrupt.load(Ordering::Acquire));
    decoder.prepare_seamless_seek(2.0).unwrap();
    decoder.predecode_chunks(2.0).unwrap();
    decoder.decoder_interrupt().request_seek();
    decoder.prepare_seamless_seek(1.0).unwrap();
    decoder.set_discard_before_secs(Some(1.0));
    assert!(!input_interrupt.load(Ordering::Acquire));

    let mut frames = 0usize;
    while let Some(chunk) = decoder
        .decode_next_chunk()
        .expect("缓存定位后持续解码至结尾")
    {
        let expected_pts = 1.0 + frames as f64 / f64::from(SR);
        assert!(
            (chunk.pts_secs.unwrap() - expected_pts).abs() < 1.0 / f64::from(SR) + 1.0e-6,
            "缓存定位后的时间戳必须连续"
        );
        frames += chunk.frames;
    }
    assert!(
        frames.abs_diff(15 * SR as usize) <= 1,
        "decoded {frames} frames"
    );
}

#[test]
fn http_flac_backup_resumes_through_eof_after_startup_timeout() {
    // 首选地址只接收连接而不返回响应，预算耗尽后打开独立备用输入。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let bad_url = format!("http://{}/silent.flac", listener.local_addr().unwrap());
    let (stop, wait) = std::sync::mpsc::channel();
    let silent_server = std::thread::spawn(move || {
        let (_socket, _) = listener.accept().unwrap();
        let _ = wait.recv_timeout(Duration::from_secs(3));
    });
    let config = PlayerConfig::default();
    let started = Instant::now();
    let failed = DecoderData::open(
        bad_url.clone(),
        None,
        Some(SR),
        Arc::new(AtomicBool::new(false)),
        config.packet_cache_options_for_url(&bad_url),
        &crate::stream::StreamOptions {
            network_timeout: Duration::from_millis(100),
            ..crate::stream::StreamOptions::default()
        },
    );
    let _ = stop.send(());
    silent_server.join().unwrap();
    assert!(failed.is_err());
    assert!(started.elapsed() < Duration::from_secs(2));

    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let server = RangeServer::start_chunked(root, 4093);
    let url = server.url("gapless-silence.flac");
    let mut decoder = DecoderData::open(
        url.clone(),
        None,
        Some(SR),
        Arc::new(AtomicBool::new(false)),
        config.packet_cache_options_for_url(&url),
        &config.stream_options(),
    )
    .unwrap();
    // 与备用源的 startPosition 路径一致：先定位，再产出可播放的 PCM。
    decoder.prepare_seamless_seek(1.0).unwrap();
    decoder.set_discard_before_secs(Some(1.0));
    let mut frames = 0usize;
    while let Some(chunk) = decoder.decode_next_chunk().expect("备用源断点续播至结尾") {
        frames += chunk.frames;
    }
    assert!(
        frames.abs_diff(15 * SR as usize) <= 1,
        "decoded {frames} frames"
    );
    assert!(!decoder.startup_budget_active_for_test());
}

#[test]
fn plain_gapless_activation_rebinds_seek_and_stop_to_the_incoming_reader() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    initialize(None).unwrap();
    let wav = TestWav::new(3.0, 440.0, 120.0, 0.0, 0.0);
    let old_decoder = open(&wav.url());
    let old_io = old_decoder.interrupt_handle();
    let next_decoder = open(&wav.url());
    let next_io = next_decoder.interrupt_handle();
    let shared = Arc::new(SharedAudio::new(
        MixFormat::stereo_f32(SR),
        0.2,
        8.0,
        &DspSettings::default(),
    ));
    shared.set_track_seq(1);
    shared.bind_interrupt(old_decoder.decoder_interrupt());
    let for_core = shared.clone();
    let url = wav.url();
    call_core_command("test-plain-gapless-binding", move |runtime| {
        runtime.session = Some(PlaybackSession {
            shared: for_core,
            output_thread: None,
            filter_thread: None,
            decode_thread: None,
            decode_commands: None,
            position_thread: None,
        });
        runtime.prepared_next = Some(PreparedNextSource {
            duration: next_decoder.duration_secs(),
            preferred_output_sample_format: next_decoder.source_sample_format(),
            decoder: next_decoder,
            predecoded: Vec::new(),
            url,
            audio_stream_ordinal: None,
            seq: 2,
            normalization_gain_db: 0.0,
            transition: None,
            current_normalization_gain_db: 0.0,
            request_id: 1,
            lane_aux: None,
        });
        Ok(())
    })
    .unwrap();
    let GaplessDecodeResult::Activated(Some(mut activation)) =
        activate_gapless_next_decoder(shared.clone(), shared.current_decode_generation())
    else {
        panic!("无过渡计划也必须接管下一首");
    };
    shared.request_decode_interrupt();
    assert!(!old_io.load(Ordering::Acquire));
    assert!(!next_io.load(Ordering::Acquire));
    assert!(activation.decoder.decode_next_chunk().is_err());
    activation.decoder.prepare_seamless_seek(0.0).unwrap();
    assert!(activation.decoder.decode_next_chunk().unwrap().is_some());
    shared.request_stop();
    assert!(next_io.load(Ordering::Acquire));
    assert!(!old_io.load(Ordering::Acquire));
    destroy().unwrap();
}

#[test]
fn transition_stem_readers_keep_independent_io_and_stop_boundaries() {
    let wav = TestWav::new(4.0, 660.0, 120.0, 0.0, 0.0);
    let main = Arc::new(SharedAudio::new(
        MixFormat::stereo_f32(SR),
        0.2,
        8.0,
        &DspSettings::default(),
    ));
    let cancellation = PreparationCancellation::default();
    let sources = (0..2)
        .map(|_| multitrack::LaneSource {
            url: wav.url(),
            ordinal: None,
            ..multitrack::LaneSource::default()
        })
        .collect();
    let mut aux = multitrack::prepare_transition_aux(
        &main,
        sources,
        &PlayerConfig::default(),
        1.0,
        &cancellation,
        0.0,
    )
    .unwrap();
    assert_eq!(aux.len(), 2);
    for lane in &aux {
        lane.shared.paused.store(false, Ordering::Release);
    }
    // 停止/回收第一路不能取消第二路；消费量必须超过输出和解码队列的缓存容量。
    let first = aux.remove(0);
    first.shared.request_stop();
    drop(first);
    let second = aux.remove(0);
    let started = Instant::now();
    let mut output = vec![0.0; 2048];
    let mut frames = 0usize;
    while frames < SR as usize && started.elapsed() < Duration::from_secs(3) {
        frames += second.shared.pop_into(&mut output);
        std::thread::yield_now();
    }
    drop(second);
    assert!(
        frames >= SR as usize,
        "第二路必须持续出声，实际 {frames} 帧"
    );
    assert!(!cancellation.is_cancelled());
}

#[test]
fn failed_tail_analysis_reopens_b_at_zero() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    set_mode(TransitionMode::Gapless, 0.0);
    let b = TestWav::new(8.0, 660.0, 120.0, 1.0, 0.0);
    let config = PlayerConfig::default();
    let interrupt = PreparationCancellation::default();
    let audio = prepare_transition_audio(
        SR,
        PreparedTransitionInputs {
            next_url: &b.url(),
            next_audio_stream_ordinal: None,
            current_url: Some("/nonexistent/echo-transition-outgoing.wav"),
            current_audio_stream_ordinal: None,
            current_duration_secs: None,
            config: &config,
            interrupt: &interrupt,
        },
    )
    .expect("fallback prepare");
    assert!(audio.plan.is_none());
    assert_eq!(audio.predecoded[0].pts_secs, Some(0.0));
    let mut frames: usize = audio.predecoded.iter().map(|chunk| chunk.frames).sum();
    let mut decoder = audio.decoder;
    while let Some(chunk) = decoder.decode_next_chunk().expect("fallback decode") {
        frames += chunk.frames;
    }
    assert_eq!(
        frames,
        8 * SR as usize,
        "fallback must retain the entire B track"
    );
}

#[test]
fn analysis_reader_teardown_does_not_cancel_playback_or_the_request() {
    let wav = TestWav::new(8.0, 660.0, 120.0, 1.0, 0.0);
    let cancellation = PreparationCancellation::default();
    let analysis_interrupt = cancellation.reader_interrupt();
    let playback_interrupt = cancellation.reader_interrupt();
    let mut analysis = DecoderData::open(
        wav.url(),
        None,
        Some(SR),
        analysis_interrupt.clone(),
        ffmpeg_audio::PacketCacheOptions::default(),
        &crate::stream::StreamOptions::default(),
    )
    .expect("analysis reader");
    analysis.prepare_seamless_seek(2.0).expect("analysis seek");
    drop(analysis);
    assert!(
        analysis_interrupt.load(Ordering::Acquire),
        "reader shutdown sets its own flag"
    );
    assert!(
        !playback_interrupt.load(Ordering::Acquire),
        "sibling must remain readable"
    );
    assert!(!cancellation.is_cancelled());
    cancellation.cancel();
    assert!(playback_interrupt.load(Ordering::Acquire));
    assert!(
        cancellation.reader_interrupt().load(Ordering::Acquire),
        "readers registered after cancellation must also be cancelled"
    );
}

/// Two FLAC files served over HTTP (like the CDN in production). Reproduces the failure
/// seen in the field: preparing the next track analysed both streams via seeks into a
/// partially cached network FLAC and returned `nativeSeq: null`, so no transition ran.
#[test]
#[ignore = "manual test requiring /tmp/track_a.flac and /tmp/track_b.flac"]
fn http_flac_prepare_survives_network_seek_errors_and_blends() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let root = std::env::temp_dir();
    let a_path = root.join("track_a.flac");
    let b_path = root.join("track_b.flac");
    if !a_path.exists() || !b_path.exists() {
        eprintln!("skipping: /tmp/track_a.flac + track_b.flac not present (generate with ffmpeg)");
        return;
    }
    let server = RangeServer::start(root);
    let (event_tx, event_rx) = std::sync::mpsc::channel::<PlayerEvent>();
    *TEST_EVENT_SINK.lock().unwrap() = Some(event_tx);
    crate::initialize(None).expect("initialize");
    crate::set_transition_settings(Some(crate::control::TransitionSettingsOptions {
        mode: Some("automix-pro".to_string()),
        fade_secs: Some(5.0),
        match_tempo: None,
    }))
    .expect("settings");

    let mut load = crate::load_file_task_for_test(server.url("track_a.flac"), 1);
    load.compute().expect("load A");
    let shared = crate::current_shared().expect("session");
    shared.paused.store(false, Ordering::Release);
    let mut buffer = vec![0.0f32; 4_096];
    let mut out = Vec::<f32>::new();
    // Play ~2 s, then prepare B like the renderer does 75 s before the end.
    let started = Instant::now();
    while out.len() < 2 * 2 * SR as usize && started.elapsed() < Duration::from_secs(20) {
        let frames = shared.pop_into(&mut buffer);
        if frames == 0 {
            std::thread::sleep(Duration::from_millis(1));
        } else {
            out.extend_from_slice(&buffer[..frames * 2]);
        }
    }
    let request_id = crate::begin_next_source_preparation().expect("begin") as u64;
    let mut prepare =
        crate::prepare_next_source_task_for_test(server.url("track_b.flac"), 2, request_id, -3.0);
    let prepare_started = Instant::now();
    let prepared = prepare.compute();
    eprintln!(
        "prepare took {:?} → {:?}",
        prepare_started.elapsed(),
        prepared.as_ref().map(|_| ())
    );
    let logs: Vec<String> = event_rx.try_iter().filter_map(|e| e.message).collect();
    for line in &logs {
        eprintln!("LOG {line}");
    }
    crate::destroy().ok();
    *TEST_EVENT_SINK.lock().unwrap() = None;
    assert!(
        prepared.expect("prepare must not error"),
        "prepare returned false"
    );
    assert!(
        logs.iter()
            .any(|l| l.contains("transition planned: mode=automix-pro")),
        "no plan logged"
    );
    assert!(
        logs.iter()
            .any(|l| l.contains("gapless prepared next source") && l.contains("transition=true")),
        "prepared source not armed"
    );
}

#[test]
#[ignore = "manual seek probe requiring /tmp/track_a.flac"]
fn probe_http_flac_seek_behaviour() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let root = std::env::temp_dir();
    if !root.join("track_a.flac").exists() {
        return;
    }
    let server = RangeServer::start(root);
    let config = PlayerConfig::default();
    let interrupt = Arc::new(AtomicBool::new(false));
    let url = server.url("track_a.flac");
    let mut decoder = DecoderData::open(
        url.clone(),
        None,
        None,
        interrupt.clone(),
        config.packet_cache_options_for_url(&url),
        &config.stream_options(),
    )
    .expect("open http flac");
    eprintln!("duration = {}", decoder.duration_secs());
    for target in [1.0, 60.0, 110.0, 150.0, 190.0] {
        let started = Instant::now();
        let r = decoder.prepare_seamless_seek(target);
        eprintln!(
            "seek {target}: {:?} in {:?}",
            r.as_ref().map(|_| ()),
            started.elapsed()
        );
        if r.is_ok() {
            match decoder.decode_next_chunk() {
                Ok(Some(c)) => eprintln!("   first chunk pts {:?} frames {}", c.pts_secs, c.frames),
                other => eprintln!("   decode: {:?}", other.map(|c| c.map(|c| c.frames))),
            }
        }
    }
    // Local file for comparison.
    let local = std::env::temp_dir()
        .join("track_a.flac")
        .to_string_lossy()
        .into_owned();
    let mut local_decoder = DecoderData::open(
        local.clone(),
        None,
        None,
        Arc::new(AtomicBool::new(false)),
        config.packet_cache_options_for_url(&local),
        &config.stream_options(),
    )
    .expect("open local");
    let r = local_decoder.prepare_seamless_seek(110.0);
    eprintln!("LOCAL seek 110: {:?}", r.as_ref().map(|_| ()));
}

#[test]
fn exclusive_auto_streaming_source_rebuilds_output_when_rate_changes() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    initialize(None).unwrap();
    call_core_command("http-rate-config", |runtime| {
        runtime.config.exclusive_output = true;
        runtime.config.gapless_audio = GaplessAudioPolicy::Weak;
        runtime.config.audio_device = "__echo_test_missing_output__".to_string();
        Ok(())
    })
    .unwrap();
    // 先用 96k 本地源建立会话（模拟高采样率本地曲目）。
    let wav96 = TestWav::with_sample_rate(96_000, 1.0, 440.0, 120.0, 0.0, 0.0);
    begin_source_change().unwrap();
    load_file_task_for_test(wav96.url(), 1).compute().unwrap();
    assert_eq!(current_shared().unwrap().mix_format.sample_rate, 96_000);

    // 在线源按 HTTP 拉流：44.1k 应重建输出并跟随音源采样率。
    let wav44 = TestWav::with_sample_rate(44_100, 1.5, 440.0, 120.0, 0.0, 0.0);
    let server = RangeServer::start(std::env::temp_dir());
    let name = std::path::Path::new(&wav44.url())
        .file_name()
        .expect("fixture name")
        .to_string_lossy()
        .into_owned();
    begin_source_change().unwrap();
    load_file_task_for_test(server.url(&name), 2)
        .compute()
        .unwrap();
    assert_eq!(current_shared().unwrap().mix_format.sample_rate, 44_100);
    destroy().unwrap();
}

#[test]
fn output_mode_switch_rebuilds_exclusive_auto_source_rate() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    initialize(None).unwrap();
    let wav = TestWav::with_sample_rate(44_100, 2.0, 440.0, 120.0, 0.0, 0.0);
    // 旧会话模拟共享输出的 48 kHz 设备混音率，播放中打开独占。
    let old_shared = Arc::new(SharedAudio::new(
        MixFormat::stereo_f32(48_000),
        0.2,
        8.0,
        &DspSettings::default(),
    ));
    old_shared.paused.store(true, Ordering::Release);
    let shared_for_core = old_shared.clone();
    let url = wav.url();
    call_core_command("install-shared-session-for-mode-switch", move |runtime| {
        runtime.config.exclusive_output = false;
        runtime.config.audio_samplerate = crate::config::AudioSampleratePolicy::Auto;
        runtime.config.audio_device = "__echo_test_missing_output__".to_string();
        runtime.current_url = Some(url.clone());
        runtime.current_audio_stream_ordinal = None;
        runtime.current_seq = 1;
        runtime.latest_load_seq = 1;
        runtime.state.duration = 2.0;
        runtime.state.playing = false;
        runtime.state.paused = true;
        runtime.core_state = PlaybackCoreState::Paused;
        runtime.session = Some(PlaybackSession {
            shared: shared_for_core.clone(),
            output_thread: None,
            filter_thread: None,
            decode_thread: None,
            decode_commands: None,
            position_thread: None,
        });
        set_current_shared(Some(shared_for_core.clone()));
        Ok(())
    })
    .unwrap();

    crate::control::output_reconfigure::switch_output(
        "__echo_test_missing_output__".to_string(),
        true,
    )
    .unwrap();

    let current = current_shared().expect("rebuilt session");
    assert_eq!(current.mix_format.sample_rate, 44_100);
    assert!(!Arc::ptr_eq(&old_shared, &current));
    assert!(!current.should_stop_decoding());
    let (exclusive, device) = call_core_command_blocking("read-mode-config", |runtime| {
        Ok((
            runtime.config.exclusive_output,
            runtime.config.audio_device.clone(),
        ))
    })
    .unwrap();
    assert!(exclusive);
    assert_eq!(device, "__echo_test_missing_output__");
    destroy().unwrap();
}

#[test]
fn failed_exclusive_restart_falls_back_to_previous_output_mode() {
    let _guard = TEST_SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    initialize(None).unwrap();
    let wav = TestWav::with_sample_rate(44_100, 2.0, 440.0, 120.0, 0.0, 0.0);
    let old_shared = Arc::new(SharedAudio::new(
        MixFormat::stereo_f32(48_000),
        0.2,
        8.0,
        &DspSettings::default(),
    ));
    old_shared.paused.store(false, Ordering::Release);
    let shared_for_core = old_shared.clone();
    let url = wav.url();
    call_core_command("install-playing-session-for-mode-switch", move |runtime| {
        runtime.config.exclusive_output = false;
        runtime.config.audio_samplerate = crate::config::AudioSampleratePolicy::Auto;
        runtime.config.audio_device = "__echo_test_missing_output__".to_string();
        runtime.current_url = Some(url.clone());
        runtime.current_audio_stream_ordinal = None;
        runtime.current_seq = 1;
        runtime.latest_load_seq = 1;
        runtime.state.duration = 2.0;
        runtime.state.playing = true;
        runtime.state.paused = false;
        runtime.core_state = PlaybackCoreState::Playing;
        runtime.session = Some(PlaybackSession {
            shared: shared_for_core.clone(),
            output_thread: None,
            filter_thread: None,
            decode_thread: None,
            decode_commands: None,
            position_thread: None,
        });
        set_current_shared(Some(shared_for_core.clone()));
        Ok(())
    })
    .unwrap();

    // 设备不存在：重建后的独占输出必然启动失败。
    let error = crate::control::output_reconfigure::switch_output(
        "__echo_test_missing_output__".to_string(),
        true,
    )
    .expect_err("exclusive output must fail on a missing device");
    assert!(!error.reason.contains("session ended"));
    // 失败后配置必须回退，避免引擎留在独占模式而前端设置已回滚。
    let (exclusive, device) = call_core_command_blocking("read-fallback-config", |runtime| {
        Ok((
            runtime.config.exclusive_output,
            runtime.config.audio_device.clone(),
        ))
    })
    .unwrap();
    assert!(!exclusive);
    assert_eq!(device, "__echo_test_missing_output__");
    // 新会话已按音源采样率建立，只是输出不可用。
    assert_eq!(current_shared().unwrap().mix_format.sample_rate, 44_100);
    destroy().unwrap();
}

#[cfg(test)]
mod shared_mkv_tests {
    use super::*;
    use crate::shared::lanes::Auxiliary;
    use std::collections::BTreeMap;
    use std::io::{Read, Seek, SeekFrom, Write};
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::Condvar;

    const RATE: u32 = 8_000;
    const BLOCK_FRAMES: usize = 160;
    const BLOCKS: usize = 60;

    fn ebml(id: &[u8], payload: &[u8]) -> Vec<u8> {
        // 使用已知长度的 EBML 元素，保留全一值给未知长度标记。
        let size = payload.len() as u64;
        let width = (1..=8).find(|n| size < (1u64 << (7 * n)) - 1).unwrap();
        let encoded = (size | (1u64 << (7 * width))).to_be_bytes();
        let mut bytes = id.to_vec();
        bytes.extend_from_slice(&encoded[8 - width..]);
        bytes.extend_from_slice(payload);
        bytes
    }

    fn uint(id: &[u8], value: u64) -> Vec<u8> {
        let bytes = value.to_be_bytes();
        let start = bytes.iter().position(|byte| *byte != 0).unwrap_or(7);
        ebml(id, &bytes[start..])
    }

    /// 内联生成约 80 KiB、1.2 秒的双 PCM 音轨 MKV，不依赖外部程序或未入库文件。
    /// 第一轨是 200 Hz 伴奏，第二轨是 600 Hz 人声；false 表示声明音轨但不给首帧。
    fn mkv_fixture(playable: &[bool]) -> Vec<u8> {
        let mut header = Vec::new();
        for (id, value) in [
            (&[0x42, 0x86][..], 1),
            (&[0x42, 0xf7][..], 1),
            (&[0x42, 0xf2][..], 4),
            (&[0x42, 0xf3][..], 8),
        ] {
            header.extend(uint(id, value));
        }
        header.extend(ebml(&[0x42, 0x82], b"matroska"));
        header.extend(uint(&[0x42, 0x87], 4));
        header.extend(uint(&[0x42, 0x85], 2));
        let mut file = ebml(&[0x1a, 0x45, 0xdf, 0xa3], &header);

        let mut info = uint(&[0x2a, 0xd7, 0xb1], 1_000_000);
        info.extend(ebml(&[0x4d, 0x80], b"echo-test"));
        info.extend(ebml(&[0x57, 0x41], b"echo-test"));
        info.extend(ebml(&[0x44, 0x89], &1200f64.to_be_bytes()));
        let mut segment = ebml(&[0x15, 0x49, 0xa9, 0x66], &info);
        let mut tracks = Vec::new();
        for index in 0..playable.len() {
            let track = index as u64 + 1;
            let mut entry = uint(&[0xd7], track);
            entry.extend(uint(&[0x73, 0xc5], track));
            entry.extend(uint(&[0x83], 2));
            entry.extend(uint(&[0x88], u64::from(index == 0)));
            entry.extend(ebml(&[0x86], b"A_PCM/INT/LIT"));
            let mut audio = ebml(&[0xb5], &f64::from(RATE).to_be_bytes());
            audio.extend(uint(&[0x9f], 2));
            audio.extend(uint(&[0x62, 0x64], 16));
            entry.extend(ebml(&[0xe1], &audio));
            tracks.extend(ebml(&[0xae], &entry));
        }
        segment.extend(ebml(&[0x16, 0x54, 0xae, 0x6b], &tracks));
        let mut cues = Vec::new();
        for block_index in 0..BLOCKS {
            let timestamp = block_index as u64 * 20;
            let cluster_position = segment.len() as u64;
            let mut cluster = uint(&[0xe7], timestamp);
            let mut cue = uint(&[0xb3], timestamp);
            for (index, has_pcm) in playable.iter().enumerate() {
                if !has_pcm {
                    continue;
                }
                // SimpleBlock：音轨 VINT、相对时间戳、关键帧标志、双声道小端 PCM。
                let mut block = vec![0x81 + index as u8, 0, 0, 0x80];
                let hz = if index == 0 { 200.0 } else { 600.0 };
                for frame in 0..BLOCK_FRAMES {
                    let t = (block_index * BLOCK_FRAMES + frame) as f64 / f64::from(RATE);
                    let sample =
                        (0.25 * i16::MAX as f64 * (2.0 * std::f64::consts::PI * hz * t).sin())
                            as i16;
                    block.extend_from_slice(&sample.to_le_bytes());
                    block.extend_from_slice(&sample.to_le_bytes());
                }
                cluster.extend(ebml(&[0xa3], &block));
                let mut position = uint(&[0xf7], index as u64 + 1);
                position.extend(uint(&[0xf1], cluster_position));
                cue.extend(ebml(&[0xb7], &position));
            }
            segment.extend(ebml(&[0x1f, 0x43, 0xb6, 0x75], &cluster));
            cues.extend(ebml(&[0xbb], &cue));
        }
        // 为缓存解码器的 seek/reopen 路径提供真实的每轨定位索引。
        segment.extend(ebml(&[0x1c, 0x53, 0xbb, 0x6b], &cues));
        file.extend(ebml(&[0x18, 0x53, 0x80, 0x67], &segment));
        file
    }

    enum Response {
        Media(Vec<u8>),
        Missing,
        Stalled(Vec<u8>),
    }

    /// 每个连接只处理一个请求，计数在写响应前完成；退出时唤醒并回收所有线程。
    struct CountingServer {
        address: SocketAddr,
        counts: Arc<Mutex<BTreeMap<(String, String), usize>>>,
        stop: Arc<AtomicBool>,
        release: Arc<(Mutex<bool>, Condvar)>,
        stalled: Receiver<()>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl CountingServer {
        fn start(routes: Vec<(&str, Response)>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let routes: BTreeMap<String, Response> = routes
                .into_iter()
                .map(|(path, response)| (format!("/{path}"), response))
                .collect();
            let routes = Arc::new(routes);
            let counts = Arc::new(Mutex::new(BTreeMap::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let release = Arc::new((Mutex::new(false), Condvar::new()));
            let (stalled_tx, stalled) = std::sync::mpsc::channel();
            let worker_counts = counts.clone();
            let worker_stop = stop.clone();
            let worker_release = release.clone();
            let thread = std::thread::spawn(move || {
                let mut workers = Vec::new();
                while let Ok((mut socket, _)) = listener.accept() {
                    if worker_stop.load(Ordering::Acquire) {
                        break;
                    }
                    let routes = routes.clone();
                    let counts = worker_counts.clone();
                    let release = worker_release.clone();
                    let stalled = stalled_tx.clone();
                    workers.push(std::thread::spawn(move || {
                        socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                        socket.set_write_timeout(Some(Duration::from_secs(2))).unwrap();
                        let mut request = Vec::new();
                        let mut byte = [0; 1];
                        while !request.ends_with(b"\r\n\r\n") {
                            if request.len() >= 16 * 1024 || socket.read(&mut byte).ok() != Some(1) {
                                return;
                            }
                            request.push(byte[0]);
                        }
                        let request = String::from_utf8_lossy(&request);
                        let mut parts = request.split_whitespace();
                        let method = parts.next().unwrap().to_string();
                        let path = parts.next().unwrap().to_string();
                        *counts.lock().unwrap().entry((method.clone(), path.clone())).or_insert(0) += 1;
                        let response = routes.get(&path).unwrap_or(&Response::Missing);
                        let (status, body) = match response {
                            Response::Media(bytes) | Response::Stalled(bytes) => ("200 OK", bytes.as_slice()),
                            Response::Missing => ("404 Not Found", &[][..]),
                        };
                        let header = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: audio/x-matroska\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        if socket.write_all(header.as_bytes()).is_err() || method == "HEAD" {
                            return;
                        }
                        if matches!(response, Response::Stalled(_)) {
                            // 响应头和部分实体已交付后才通知测试，确保取消发生在下载中。
                            if socket.write_all(&body[..body.len().min(8)]).is_err() {
                                return;
                            }
                            let _ = stalled.send(());
                            let (lock, wake) = &*release;
                            drop(wake.wait_timeout_while(
                                lock.lock().unwrap(), Duration::from_secs(10), |released| !*released,
                            ).unwrap());
                            return;
                        }
                        let _ = socket.write_all(body);
                    }));
                }
                for worker in workers {
                    worker.join().unwrap();
                }
            });
            Self {
                address,
                counts,
                stop,
                release,
                stalled,
                thread: Some(thread),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}/{path}", self.address)
        }

        fn gets(&self, path: &str) -> usize {
            self.counts
                .lock()
                .unwrap()
                .get(&("GET".into(), format!("/{path}")))
                .copied()
                .unwrap_or(0)
        }

        fn release_stalls(&self) {
            let (lock, wake) = &*self.release;
            *lock.lock().unwrap() = true;
            wake.notify_all();
        }
    }

    impl Drop for CountingServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            self.release_stalls();
            // 唤醒阻塞的 accept，不用轮询或固定等待。
            let _ = TcpStream::connect_timeout(&self.address, Duration::from_secs(1));
            if let Some(thread) = self.thread.take() {
                thread.join().unwrap();
            }
        }
    }

    fn main_audio() -> Arc<SharedAudio> {
        let main = Arc::new(SharedAudio::new(
            MixFormat::stereo_f32(RATE),
            0.2,
            8.0,
            &DspSettings::default(),
        ));
        main.set_track_seq(71);
        main.paused.store(false, Ordering::Release);
        main.set_normalization_gain_db(-3.0);
        main.push_samples(&[0.125; 512]);
        main
    }

    fn sources(primary: &str, backups: &[String]) -> Vec<multitrack::LaneSource> {
        let urls = vec![primary.to_string(); 2];
        // 候选故意重复主地址和备用，验证槽内去重不会合并两条音轨。
        let mut candidates = vec![primary.to_string()];
        candidates.extend_from_slice(backups);
        candidates.extend_from_slice(backups);
        multitrack::lane_sources_with_candidates(
            &urls,
            Some(&[2, 1]),
            Some(&[candidates.clone(), candidates]),
        )
        .unwrap()
    }

    fn prepare(
        main: &Arc<SharedAudio>,
        sources: Vec<multitrack::LaneSource>,
        cancellation: &PreparationCancellation,
    ) -> Result<Vec<Auxiliary>, String> {
        multitrack::prepare_transition_aux(
            main,
            sources,
            &PlayerConfig::default(),
            0.0,
            cancellation,
            0.0,
        )
    }

    fn drain_lane(lane: &Auxiliary) -> Vec<f32> {
        lane.shared.paused.store(false, Ordering::Release);
        let mut samples = Vec::new();
        let mut buffer = [0.0; 512];
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(3) {
            let frames = lane.shared.pop_into(&mut buffer);
            samples.extend_from_slice(&buffer[..frames * 2]);
            if lane.shared.is_drained_for_output() {
                break;
            }
            if frames == 0 {
                std::thread::park_timeout(Duration::from_millis(1));
            }
        }
        assert!(lane.shared.is_drained_for_output(), "分轨未持续解码至 EOF");
        assert!(!lane.shared.lane_decode_failed());
        assert!(
            samples.len() >= RATE as usize * 2,
            "必须消费超过准备缓冲的一秒 PCM"
        );
        samples
    }

    fn assert_tone(samples: &[f32], wanted_hz: f64, other_hz: f64) {
        assert!(samples.iter().all(|sample| sample.is_finite()));
        assert!(rms(samples) > 0.05, "不能把两路静音视为不同音轨");
        let power = |hz: f64| {
            let (mut real, mut imag) = (0.0, 0.0);
            for (frame, sample) in samples.iter().step_by(2).enumerate() {
                let phase = 2.0 * std::f64::consts::PI * hz * frame as f64 / f64::from(RATE);
                real += f64::from(*sample) * phase.cos();
                imag += f64::from(*sample) * phase.sin();
            }
            real * real + imag * imag
        };
        assert!(
            power(wanted_hz) > 100.0 * power(other_hz),
            "音轨频率选择错误：期望 {wanted_hz} Hz"
        );
    }

    #[test]
    fn same_mkv_downloads_once_and_real_lane_pipelines_decode_distinct_tracks() {
        let server = CountingServer::start(vec![(
            "stems.mkv",
            Response::Media(mkv_fixture(&[true, true])),
        )]);
        let main = main_audio();
        let aux = prepare(
            &main,
            sources(&server.url("stems.mkv"), &[]),
            &PreparationCancellation::default(),
        )
        .unwrap();
        assert_eq!(aux.len(), 2);
        let vocal_source = aux[0].decoder.lock().unwrap().url.clone();
        let backing_source = aux[1].decoder.lock().unwrap().url.clone();
        assert_eq!(vocal_source.ordinal, Some(1));
        assert_eq!(backing_source.ordinal, Some(0));
        assert!(Arc::ptr_eq(
            vocal_source.shared_input.as_ref().unwrap(),
            backing_source.shared_input.as_ref().unwrap()
        ));
        let vocal = drain_lane(&aux[0]);
        let backing = drain_lane(&aux[1]);
        assert_tone(&vocal, 600.0, 200.0);
        assert_tone(&backing, 200.0, 600.0);
        assert_eq!(vocal.len(), backing.len());
        let difference: Vec<f32> = vocal.iter().zip(&backing).map(|(a, b)| a - b).collect();
        assert!(rms(&difference) > 0.1, "同一轨重复解码不能冒充人声/伴奏");
        drop(aux);
        assert_eq!(server.gets("stems.mkv"), 1, "完整容器只能 GET 一次");
        assert!(main.lanes.get().is_none(), "准备不能提前接入主总线");
    }

    #[test]
    fn missing_corrupt_or_incomplete_mkv_falls_back_once_for_the_whole_group() {
        for failed in [
            Response::Missing,
            Response::Media(b"not a media container".to_vec()),
            Response::Media(mkv_fixture(&[true])),
            Response::Media(mkv_fixture(&[true, false])),
        ] {
            let server = CountingServer::start(vec![
                ("primary.mkv", failed),
                ("backup.mkv", Response::Media(mkv_fixture(&[true, true]))),
                ("unused.mkv", Response::Media(mkv_fixture(&[true, true]))),
            ]);
            let backups = vec![server.url("backup.mkv"), server.url("unused.mkv")];
            let main = main_audio();
            let aux = prepare(
                &main,
                sources(&server.url("primary.mkv"), &backups),
                &PreparationCancellation::default(),
            )
            .unwrap();
            assert_eq!(aux.len(), 2);
            for lane in &aux {
                assert_eq!(
                    lane.decoder.lock().unwrap().url.url,
                    backups[0],
                    "两轨必须认领同一备用地址"
                );
            }
            assert_tone(&drain_lane(&aux[0]), 600.0, 200.0);
            assert_tone(&drain_lane(&aux[1]), 200.0, 600.0);
            drop(aux);
            assert_eq!(server.gets("primary.mkv"), 1);
            assert_eq!(server.gets("backup.mkv"), 1);
            assert_eq!(server.gets("unused.mkv"), 0, "成功后不再访问其余候选");
        }
    }

    #[test]
    fn all_candidates_failing_rejects_even_a_partially_valid_group_without_touching_main() {
        let server = CountingServer::start(vec![
            ("primary.mkv", Response::Media(mkv_fixture(&[true, false]))),
            ("backup.mkv", Response::Media(b"invalid MKV".to_vec())),
            ("missing.mkv", Response::Missing),
        ]);
        let main = main_audio();
        let before = (
            main.current_decode_generation(),
            main.played_sample_count(),
            main.buffered_output_samples(),
            main.normalization_gain(),
        );
        let mut sources = sources(
            &server.url("primary.mkv"),
            &[server.url("backup.mkv"), server.url("missing.mkv")],
        );
        // 第一条能解码、第二条没有首帧，也必须整组拒绝，不能提交半组。
        sources[0].ordinal = Some(0);
        sources[1].ordinal = Some(1);
        let result = prepare(&main, sources, &PreparationCancellation::default());
        assert!(result.is_err());
        assert!(main.lanes.get().is_none());
        assert_eq!(main.current_track_seq(), 71);
        assert!(!main.paused.load(Ordering::Acquire));
        assert!(!main.should_stop_decoding());
        assert_eq!(
            before,
            (
                main.current_decode_generation(),
                main.played_sample_count(),
                main.buffered_output_samples(),
                main.normalization_gain(),
            )
        );
        let mut original = [0.0; 512];
        assert_eq!(main.pop_into(&mut original), 256);
        // pop_into 会应用主轨原有的 -3 dB 归一化，不能把正常增益误判为分轨改动。
        let expected = 0.125 * before.3;
        assert!(
            original
                .iter()
                .all(|sample| (*sample - expected).abs() < 1e-6),
            "失败不能清空或改变原声 PCM"
        );
        for path in ["primary.mkv", "backup.mkv", "missing.mkv"] {
            assert_eq!(server.gets(path), 1);
        }
    }

    #[test]
    fn already_cancelled_group_never_visits_any_candidate() {
        let server = CountingServer::start(vec![
            ("primary.mkv", Response::Media(mkv_fixture(&[true, true]))),
            ("backup.mkv", Response::Media(mkv_fixture(&[true, true]))),
        ]);
        let cancellation = PreparationCancellation::default();
        cancellation.cancel();
        let main = main_audio();
        let result = prepare(
            &main,
            sources(&server.url("primary.mkv"), &[server.url("backup.mkv")]),
            &cancellation,
        );
        assert!(result.err().unwrap().contains("cancelled"));
        assert!(
            server.counts.lock().unwrap().is_empty(),
            "取消后连 HEAD 都不应发送"
        );
        assert!(main.lanes.get().is_none());
        assert_eq!(main.buffered_output_samples(), 512);
    }

    #[test]
    fn cancelling_a_blocked_download_returns_before_release_and_never_tries_backup() {
        let server = CountingServer::start(vec![
            ("primary.mkv", Response::Stalled(mkv_fixture(&[true, true]))),
            ("backup.mkv", Response::Media(mkv_fixture(&[true, true]))),
        ]);
        let cancellation = Arc::new(PreparationCancellation::default());
        let pending = cancellation.clone();
        let main = main_audio();
        let pending_main = main.clone();
        let sources = sources(&server.url("primary.mkv"), &[server.url("backup.mkv")]);
        let (finished, result) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let prepared = prepare(&pending_main, sources, &pending).map(drop);
            let _ = finished.send(prepared);
        });
        server
            .stalled
            .recv_timeout(Duration::from_secs(3))
            .expect("已收到响应头和部分下载实体");
        let started = Instant::now();
        cancellation.cancel();
        let completed = result.recv_timeout(Duration::from_secs(2));
        let elapsed = started.elapsed();
        // 无论断言结果如何都先释放服务器，避免失败用例遗留阻塞线程。
        server.release_stalls();
        worker.join().unwrap();
        assert!(completed
            .expect("取消必须在服务器释放前返回")
            .unwrap_err()
            .contains("cancelled"));
        assert!(
            elapsed < Duration::from_secs(2),
            "取消不能等满每地址八秒预算"
        );
        assert_eq!(server.gets("primary.mkv"), 1);
        assert_eq!(server.gets("backup.mkv"), 0);
        assert!(main.lanes.get().is_none());
        assert_eq!(main.current_track_seq(), 71);
        assert_eq!(main.buffered_output_samples(), 512);
        assert!(!main.should_stop_decoding());
    }

    #[test]
    fn shared_cache_survives_one_lane_cancellation_and_sibling_seek_and_reopen_without_gets() {
        let fixture = mkv_fixture(&[true, true]);
        let server = CountingServer::start(vec![("stems.mkv", Response::Media(fixture.clone()))]);
        let cancellation = PreparationCancellation::default();
        let main = main_audio();
        let mut aux =
            prepare(&main, sources(&server.url("stems.mkv"), &[]), &cancellation).unwrap();
        let source = aux[1].decoder.lock().unwrap().url.clone();
        let cache = source.shared_input.as_ref().unwrap().clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let sibling_interrupt = Arc::new(AtomicBool::new(false));
        let mut first = cache.reader(cancelled.clone());
        let mut sibling = cache.reader(sibling_interrupt.clone());
        let mut prefix = [0; 4];
        first.read_exact(&mut prefix).unwrap();
        cancelled.store(true, Ordering::Release);
        assert_eq!(
            first.read(&mut prefix).unwrap_err().kind(),
            std::io::ErrorKind::Interrupted
        );
        assert_eq!(
            first.seek(SeekFrom::Start(0)).unwrap_err().kind(),
            std::io::ErrorKind::Interrupted
        );
        drop(first);
        let first_lane = aux.remove(0);
        first_lane.shared.request_stop();
        drop(first_lane);
        assert!(!cancellation.is_cancelled());
        assert!(!sibling_interrupt.load(Ordering::Acquire));
        sibling.seek(SeekFrom::End(-4)).unwrap();
        sibling.read_exact(&mut prefix).unwrap();
        assert_eq!(&prefix, &fixture[fixture.len() - 4..]);
        sibling.seek(SeekFrom::Start(0)).unwrap();
        sibling.read_exact(&mut prefix).unwrap();
        assert_eq!(&prefix, &fixture[..4]);
        assert_tone(&drain_lane(&aux[0]), 200.0, 600.0);
        drop(aux);

        // 与 EOF 后重启分轨相同，从音源快照中的缓存重新创建解码器并定位。
        let mut reopened = DecoderData::open_shared_input(
            &cache,
            source.ordinal,
            Arc::new(AtomicBool::new(false)),
            PlayerConfig::default().packet_cache_options_for_url(&source.url),
        )
        .unwrap();
        reopened.prepare_seamless_seek(0.4).unwrap();
        reopened.set_discard_before_secs(Some(0.4));
        let mut frames = 0;
        while let Some(chunk) = reopened.decode_next_chunk().expect("缓存定位后解码到 EOF")
        {
            let expected = 0.4 + frames as f64 / f64::from(RATE);
            assert!((chunk.pts_secs.unwrap() - expected).abs() < 1.0 / f64::from(RATE) + 1e-6);
            frames += chunk.frames;
        }
        assert_eq!(frames, RATE as usize * 4 / 5);
        assert_eq!(server.gets("stems.mkv"), 1, "取消、定位和重启都只能读缓存");
        assert!(!cancellation.is_cancelled());
    }
}
