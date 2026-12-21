//! Deterministic transport races; no physical audio device is required.
use super::*;

#[test]
fn source_switch_eof_during_preflight_is_deferred_but_live_disconnect_and_full_queue_are_errors() {
    for eof in [false, true] {
        let shared = Arc::new(SharedAudio::new(
            MixFormat::stereo_f32(48_000),
            0.2,
            8.0,
            &DspSettings::default(),
        ));
        shared.set_track_seq(7);
        let generation = shared.current_decode_generation();
        let (commands, receive) = sync_channel(1);
        let worker_shared = shared.clone();
        let worker = thread::spawn(move || {
            let command = receive.recv().unwrap();
            if eof {
                worker_shared.mark_decoded_eof();
            }
            drop(command);
        });
        let error = prepare_source_switch_worker(
            &shared,
            &commands,
            generation,
            7,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
        worker.join().unwrap();
        assert_eq!(
            error,
            if eof {
                SOURCE_SWITCH_TRACK_ENDED
            } else {
                "source switch preparation unavailable: decoder disconnected"
            }
        );
    }

    let shared = SharedAudio::new(
        MixFormat::stereo_f32(48_000),
        0.2,
        8.0,
        &DspSettings::default(),
    );
    shared.set_track_seq(7);
    let generation = shared.current_decode_generation();
    let (commands, receive) = sync_channel(1);
    commands.send(decoder::DecodeCommand::Stop).unwrap();
    assert_eq!(
        prepare_source_switch_worker(
            &shared,
            &commands,
            generation,
            7,
            Arc::new(AtomicBool::new(false))
        )
        .unwrap_err(),
        "source switch preparation unavailable: command queue full"
    );
    drop(receive);
    assert_eq!(
        prepare_source_switch_worker(
            &shared,
            &commands,
            generation,
            7,
            Arc::new(AtomicBool::new(false))
        )
        .unwrap_err(),
        "source switch preparation unavailable: decoder disconnected"
    );
    shared.mark_decoded_eof();
    assert_eq!(
        prepare_source_switch_worker(
            &shared,
            &commands,
            generation,
            7,
            Arc::new(AtomicBool::new(false))
        )
        .unwrap_err(),
        SOURCE_SWITCH_TRACK_ENDED
    );
    assert!(!source_switch_track_ended(&shared, generation, 8));
    assert!(!source_switch_track_ended(&shared, generation + 1, 7));
    shared.mark_decode_failed();
    assert!(!source_switch_track_ended(&shared, generation, 7));
}

#[test]
fn source_change_retains_output_session_but_drains_and_invalidates_old_audio() {
    let _runtime_guard = crate::TEST_RUNTIME_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    initialize(None).unwrap();
    let shared = Arc::new(SharedAudio::new(
        shared::MixFormat::stereo_f32(44_100),
        0.2,
        8.0,
        &DspSettings::default(),
    ));
    shared.paused.store(false, Ordering::Release);
    shared.set_track_seq(1);
    shared.set_position_secs(90.0);
    let old_generation = shared.current_decode_generation();
    assert!(shared.push_samples(&[0.5; 256]));
    let session_shared = shared.clone();
    let pending_interrupt = Arc::new(AtomicBool::new(false));
    let interrupt = pending_interrupt.clone();
    let old_request = next_source_open_request_seq();
    call_core_command("test-source-change-session", move |runtime| {
        runtime.session = Some(PlaybackSession {
            shared: session_shared.clone(),
            output_thread: None,
            filter_thread: None,
            decode_thread: None,
            decode_commands: None,
            position_thread: None,
        });
        set_current_shared(Some(session_shared));
        runtime.current_url = Some("old-source".to_string());
        runtime.state.playing = true;
        runtime.state.paused = false;
        runtime.begin_source_open(old_request, interrupt);
        Ok(())
    })
    .unwrap();
    let mut old_play = PlayTask {
        source_request_seq: old_request,
    };
    let mut old_load = load_file_task_for_test("must-not-be-opened".to_string(), 2);

    for _ in 0..12 {
        begin_source_change().unwrap();
    }
    old_play.compute().unwrap();
    old_load.compute().unwrap();

    assert!(Arc::ptr_eq(&shared, &current_shared().unwrap()));
    assert!(pending_interrupt.load(Ordering::Acquire));
    assert!(shared.paused.load(Ordering::Acquire));
    assert!(shared.current_decode_generation() > old_generation);
    assert!(
        !shared.push_output_samples_with_source_frames_for_decode_generation(
            &[0.5; 256],
            128,
            old_generation
        )
    );
    let mut output = [1.0; 256];
    assert_eq!(shared.pop_into(&mut output), 0);
    assert_eq!(output, [0.0; 256]);
    assert_eq!(shared.position_secs(), 0.0);
    assert!(!get_state().unwrap().playing);
    let mut current_play = PlayTask {
        source_request_seq: LATEST_SOURCE_OPEN_REQUEST_SEQ.load(Ordering::Acquire),
    };
    assert!(current_play
        .compute()
        .unwrap_err()
        .reason
        .contains("no audio source loaded"));
    destroy().unwrap();
}

#[test]
fn latest_load_produces_new_audio_and_an_advancing_clock_after_rapid_skips() {
    let _runtime_guard = crate::TEST_RUNTIME_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    initialize(None).unwrap();
    let shared = Arc::new(SharedAudio::new(
        shared::MixFormat::stereo_f32(44_100),
        0.2,
        8.0,
        &DspSettings::default(),
    ));
    assert!(shared.push_samples(&[0.5; 512]));
    let session_shared = shared.clone();
    call_core_command("test-latest-load-session", move |runtime| {
        runtime.session = Some(PlaybackSession {
            shared: session_shared.clone(),
            output_thread: None,
            filter_thread: Some(filter::spawn_filter_thread(session_shared.clone())),
            decode_thread: None,
            decode_commands: None,
            position_thread: None,
        });
        set_current_shared(Some(session_shared));
        runtime.current_url = Some("old-source".to_string());
        Ok(())
    })
    .unwrap();

    // The replacement is a negative constant; any positive PCM is stale old audio.
    let samples = 44_100u32 * 2;
    let mut wav = Vec::new();
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + samples * 2).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&44_100u32.to_le_bytes());
    wav.extend_from_slice(&(44_100u32 * 4).to_le_bytes());
    wav.extend_from_slice(&4u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(samples * 2).to_le_bytes());
    for _ in 0..samples {
        wav.extend_from_slice(&(-8192i16).to_le_bytes());
    }
    let path = std::env::temp_dir().join(format!("echo-latest-source-{}.wav", std::process::id()));
    std::fs::write(&path, wav).unwrap();

    let mut stale = Vec::new();
    for seq in 1..12 {
        begin_source_change().unwrap();
        stale.push(load_file_task_for_test(
            "must-not-be-opened".to_string(),
            seq,
        ));
    }
    begin_source_change().unwrap();
    let mut latest = load_file_task_for_test(path.to_string_lossy().into_owned(), 12);
    latest.compute().expect("latest source loads");
    for mut task in stale.into_iter().rev() {
        task.compute().unwrap();
    }
    assert_eq!(shared.current_track_seq(), 12);
    shared.paused.store(false, Ordering::Release);
    let mut output = [0.0; 512];
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let frames = loop {
        let frames = shared.pop_into(&mut output);
        if frames > 0 {
            break frames;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "new decoder must feed retained output"
        );
        thread::sleep(Duration::from_millis(1));
    };
    assert!(output[..frames * 2].iter().any(|sample| *sample < -0.1));
    assert!(output[..frames * 2].iter().all(|sample| *sample <= 0.001));
    assert!(shared.position_secs() > 0.0);
    destroy().unwrap();
    std::fs::remove_file(path).unwrap();
}

#[test]
fn cancelled_source_request_stays_cancelled_after_reader_interrupt_reset() {
    let _guard = crate::TEST_RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let request = next_source_open_request_seq();
    let interrupt = AtomicBool::new(false);
    assert!(!source_open_cancelled(request, &interrupt));
    interrupt.store(true, Ordering::Release);
    assert!(source_open_cancelled(request, &interrupt));
    let newer = next_source_open_request_seq();
    // 模拟 seek 清除读者的临时 I/O 标记，旧请求仍必须保持取消。
    interrupt.store(false, Ordering::Release);
    assert!(source_open_cancelled(request, &interrupt));
    assert!(!source_open_cancelled(newer, &interrupt));
    let error = prepare_source(
        Vec::new(), "must-not-be-opened".into(), None, 1, 103.0,
        PlayerConfig::default(), DspSettings::default(), None, false,
        Arc::new(interrupt), request,
    ).err().unwrap();
    assert_eq!(error, SOURCE_OPEN_CANCELLED);
}

#[test]
fn cancelled_stem_prepare_cannot_open_following_lanes() {
    let _guard = crate::TEST_RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let request = next_source_open_request_seq();
    invalidate_source_open_requests();
    let main = Arc::new(SharedAudio::new(
        MixFormat::stereo_f32(48_000), 0.2, 8.0, &DspSettings::default(),
    ));
    let sources = vec![multitrack::LaneSource {
        url: "must-not-be-opened".into(), ordinal: None,
        ..multitrack::LaneSource::default()
    }];
    let result = multitrack::prepare(
        &main, sources, &PlayerConfig::default(), 103.0, 200.0,
        Arc::new(AtomicBool::new(false)), request,
    );
    assert_eq!(result.unwrap_err(), SOURCE_OPEN_CANCELLED);
    assert!(main.lanes.get().is_none());
}

#[test]
fn source_positioning_uses_request_cancellation_without_losing_valid_seek() {
    let _guard = crate::TEST_RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/embedded-metadata.flac");
    let config = PlayerConfig::default();
    let mut decoder = open_decoder(
        path.into(), None, None, config.packet_cache_options_for_url(path),
        &config.stream_options(),
    ).unwrap();
    let request = next_source_open_request_seq();
    let interrupt = AtomicBool::new(false);
    seek_source_open(&mut decoder, 0.05, request, &interrupt).unwrap();
    invalidate_source_open_requests();
    assert_eq!(
        seek_source_open(&mut decoder, 0.1, request, &interrupt).unwrap_err(),
        SOURCE_OPEN_CANCELLED,
    );
}
