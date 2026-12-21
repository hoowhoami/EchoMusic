//! 使用本地 HTTP 输入真实 demux/decode，不依赖输出设备或公网地址。
use super::*;
use ffmpeg_audio::PacketCacheOptions;
use std::{
    io::{Read, Write},
    net::TcpListener,
    thread,
    time::{Duration, Instant},
};

fn wav() -> Vec<u8> {
    let samples = 4096u32;
    let mut out = Vec::new();
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + samples * 2).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&48000u32.to_le_bytes());
    out.extend_from_slice(&96000u32.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(samples * 2).to_le_bytes());
    for n in 0..samples {
        out.extend_from_slice(&((n % 1000) as i16).to_le_bytes());
    }
    out
}

fn spawn_wav_server(
    bytes: Vec<u8>,
) -> (String, std::sync::mpsc::Sender<()>, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/audio.wav", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let (stop, wait) = std::sync::mpsc::channel();
    let server = thread::spawn(move || loop {
        if wait.try_recv().is_ok() {
            break;
        }
        let (mut socket, _) = match listener.accept() {
            Ok(value) => value,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(2));
                continue;
            }
            Err(error) => panic!("fixture accept: {error}"),
        };
        socket
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let mut header = Vec::new();
        while !header.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            if socket.read(&mut byte).unwrap_or(0) == 0 {
                break;
            }
            header.extend_from_slice(&byte);
        }
        let request = String::from_utf8_lossy(&header).to_ascii_lowercase();
        let range = request
            .lines()
            .find_map(|l| l.strip_prefix("range: bytes="));
        let (start, end) = range
            .map(|v| {
                let (start, end) = v.split_once('-').unwrap();
                (
                    start.parse::<usize>().unwrap(),
                    if end.is_empty() {
                        bytes.len() - 1
                    } else {
                        end.parse::<usize>().unwrap().min(bytes.len() - 1)
                    },
                )
            })
            .unwrap_or((0, bytes.len() - 1));
        assert!(start <= end);
        let body = &bytes[start..=end];
        let _ = write!(
                socket,
                "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
                body.len(),
                bytes.len()
            );
        let _ = socket.write_all(body);
    });
    (url, stop, server)
}

#[test]
fn startup_first_pcm_disables_budget_without_dropping_audio() {
    let (url, stop, server) = spawn_wav_server(wav());
    let mut decoder = decoder::open_decoder(
        url,
        None,
        None,
        PacketCacheOptions::default(),
        &stream::StreamOptions::default(),
    )
    .unwrap();
    let mut frames = 0;
    while let Some(chunk) = decoder.decode_next_chunk().unwrap() {
        frames += chunk.frames;
    }
    let active = decoder.startup_budget_active_for_test();
    drop(decoder);
    let _ = stop.send(());
    server.join().unwrap();
    assert_eq!(frames, 4096);
    assert!(!active);
}

#[test]
fn preparation_reader_skips_playback_startup_budget() {
    let (url, stop, server) = spawn_wav_server(wav());
    let mut decoder = decoder::open_decoder_for_preparation(
        url,
        None,
        None,
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        PacketCacheOptions::default(),
        &stream::StreamOptions::default(),
    )
    .unwrap();
    let active = decoder.startup_budget_active_for_test();
    let mut frames = 0;
    while let Some(chunk) = decoder.decode_next_chunk().unwrap() {
        frames += chunk.frames;
    }
    drop(decoder);
    let _ = stop.send(());
    server.join().unwrap();
    assert_eq!(frames, 4096);
    assert!(!active);
}

#[test]
fn startup_exhausted_budget_is_not_success_or_normal_eof() {
    let timing = input_timing::InputTiming::new(None, Duration::ZERO);
    assert!(timing.check_startup_budget().is_err());
    timing.first_pcm();
    assert!(timing.check_startup_budget().is_ok());

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/empty-body.wav", listener.local_addr().unwrap());
    let (stop, wait) = std::sync::mpsc::channel();
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut request = [0; 4096];
        let _ = socket.read(&mut request);
        let bytes = wav();
        write!(
            socket,
            "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes 0-{}/{}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
            bytes.len(), bytes.len() - 1, bytes.len()
        ).unwrap();
        // 完整 WAV 头可让 FFmpeg 完成探测，PCM 正文却一直没有到达。
        socket.write_all(&bytes[..44]).unwrap();
        let _ = wait.recv_timeout(Duration::from_secs(3));
    });
    let started = Instant::now();
    let result = decoder::open_decoder(
        url,
        None,
        None,
        PacketCacheOptions::default(),
        &stream::StreamOptions {
            network_timeout: Duration::from_millis(100),
            ..stream::StreamOptions::default()
        },
    )
    .and_then(|mut data| data.decode_next_chunk());
    let _ = stop.send(());
    server.join().unwrap();
    assert!(result.is_err(), "没有首帧的网络超时不能折叠成正常 EOF");
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn startup_partial_header_stall_returns_network_failure_before_backoff() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/audio.wav", listener.local_addr().unwrap());
    let (stop, wait) = std::sync::mpsc::channel();
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut header = [0; 4096];
        let _ = socket.read(&mut header);
        socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 4096\r\nContent-Range: bytes 0-4095/4096\r\nConnection: close\r\n\r\nRIFF0000").unwrap();
        let _ = wait.recv_timeout(Duration::from_secs(3));
    });
    let started = Instant::now();
    let result = decoder::open_decoder(
        url,
        None,
        None,
        PacketCacheOptions::default(),
        &stream::StreamOptions {
            network_timeout: Duration::from_millis(100),
            ..stream::StreamOptions::default()
        },
    );
    assert!(result.is_err());
    assert!(started.elapsed() >= Duration::from_millis(50));
    assert!(started.elapsed() < Duration::from_secs(1));
    let _ = stop.send(());
    server.join().unwrap();
}
