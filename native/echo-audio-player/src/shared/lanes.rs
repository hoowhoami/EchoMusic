//! The main decoder owns transport and timestamps. Secondary pipelines never
//! own a device, dispatch track events, or participate in gapless adoption.
use super::*;
use crate::decoder::{DecodeCommand, DecoderData};
use std::thread::JoinHandle;

pub(crate) const MAX_LANES: usize = 3;
// One atomic snapshot per device block. Three 21-bit fixed-point targets
// (0.0001 percentage point resolution) leave a bit for the stem slider.
const UNIT: u64 = 1_000_000;
const MASK: u64 = (1 << 21) - 1;
const STEM: u64 = 1 << 63;
const DEFAULTS: u64 = UNIT | (UNIT << 21) | (UNIT << 42);
static TARGETS: AtomicU64 = AtomicU64::new(DEFAULTS);
const HEADROOM: f32 = 0.501_187_2; // -6 dB, only on the multi-source bus.

pub fn set_lane_volume(slot: usize, volume: f64) -> napi::Result<()> {
    if slot >= MAX_LANES || !volume.is_finite() {
        return Err(napi::Error::from_reason("invalid audio lane or volume"));
    }
    let shift = slot * 21;
    let value = (volume.clamp(0., 150.) * 10_000.).round() as u64;
    let mut current = TARGETS.load(Ordering::Relaxed);
    loop {
        let next = (current & !(STEM | (MASK << shift))) | (value << shift);
        match TARGETS.compare_exchange_weak(current, next, Ordering::Release, Ordering::Relaxed) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
    Ok(())
}

fn target(mix: u64, slot: usize) -> u64 {
    (mix >> (slot * 21)) & MASK
}

pub fn lane_volume(slot: usize) -> Option<f64> {
    (slot < MAX_LANES).then(|| target(TARGETS.load(Ordering::Acquire), slot) as f64 / 10_000.)
}

/// Original is the clock even at either muted endpoint. Linear complementary
/// weights keep the common part of correlated stems at a constant level.
pub fn set_stem_balance(position: f64) -> napi::Result<()> {
    if !(-1.0..=1.0).contains(&position) {
        return Err(napi::Error::from_reason(
            "stem balance must be between -1 and 1",
        ));
    }
    let side = (position.abs() * UNIT as f64).round() as u64;
    let shift = if position < 0. { 21 } else { 42 };
    TARGETS.store(STEM | (UNIT - side) | (side << shift), Ordering::Release);
    Ok(())
}

pub(crate) fn reset_volumes() {
    TARGETS.store(DEFAULTS, Ordering::Release);
}

#[derive(Clone, Copy, Debug)]
pub struct LaneState {
    pub volume: f64,
    pub duration: f64,
    pub underruns: u64,
    pub buffered_frames: usize,
    pub ended: bool,
    pub failed: bool,
    pub paused: bool,
}

pub fn lane_state(slot: usize) -> Option<LaneState> {
    let main = crate::current_shared()?;
    let bus = main.lanes.get()?;
    let lane = bus.lane(&main, slot)?;
    Some(LaneState {
        volume: lane_volume(slot)?,
        duration: f64::from_bits(lane.lane.duration.load(Ordering::Acquire)),
        underruns: lane.lane.underruns.load(Ordering::Relaxed),
        buffered_frames: lane.realtime_output.buffered_samples() / main.mix_format.channels,
        ended: main.is_drained_for_output() || lane.is_drained_for_output(),
        failed: lane.decode_failed.load(Ordering::Acquire),
        paused: main.paused.load(Ordering::Acquire),
    })
}

#[derive(Default)]
pub(super) struct LaneClock {
    secondary: AtomicBool,
    duration: AtomicU64,
    cursor: AtomicU64,
    late_samples: AtomicUsize,
    underruns: AtomicU64,
    started: AtomicBool,
    applied: AtomicU64,
}

pub(crate) struct Auxiliary {
    pub shared: Arc<SharedAudio>,
    pub decoder: Mutex<LaneDecoder>,
    pub filter: Option<JoinHandle<()>>,
}

pub(crate) struct LaneDecoder {
    pub url: crate::multitrack::LaneSource,
    pub thread: Option<JoinHandle<Option<DecoderData>>>,
    pub commands: Option<SyncSender<DecodeCommand>>,
}

impl Drop for Auxiliary {
    fn drop(&mut self) {
        self.shared.request_stop();
        let decoder = self.decoder.get_mut().unwrap_or_else(|e| e.into_inner());
        decoder.commands.take();
        if let Some(handle) = decoder.thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.filter.take() {
            let _ = handle.join();
        }
    }
}

pub(crate) struct MultiBus {
    pub replacing: AtomicBool,
    pub rendering: AtomicBool,
    pub aux: Vec<Auxiliary>,
}

pub(crate) struct RenderGuard<'a>(&'a MultiBus);
impl Drop for RenderGuard<'_> {
    fn drop(&mut self) {
        self.0.rendering.store(false, Ordering::SeqCst);
    }
}

impl MultiBus {
    // The output never waits for a control operation. Only the worker waits
    // for an already active callback before sampling the replacement cursor.
    pub fn begin_render(&self) -> Option<RenderGuard<'_>> {
        if self.rendering.swap(true, Ordering::SeqCst) {
            return None;
        }
        let guard = RenderGuard(self);
        (!self.replacing.load(Ordering::SeqCst)).then_some(guard)
    }

    pub fn wait_for_callback(&self) {
        while self.rendering.load(Ordering::SeqCst) {
            std::thread::yield_now();
        }
    }

    pub fn lane<'a>(&'a self, main: &'a SharedAudio, slot: usize) -> Option<&'a SharedAudio> {
        if slot == 0 {
            Some(main)
        } else {
            self.aux.get(slot - 1).map(|a| a.shared.as_ref())
        }
    }

    pub fn urls(&self) -> Vec<crate::multitrack::LaneSource> {
        self.aux
            .iter()
            .map(|a| {
                a.decoder
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .url
                    .clone()
            })
            .collect()
    }
}

impl SharedAudio {
    pub(crate) fn is_secondary(&self) -> bool {
        self.lane.secondary.load(Ordering::Acquire)
    }
    pub(crate) fn set_secondary(&self) {
        self.lane.secondary.store(true, Ordering::Release);
    }
    pub(crate) fn auxiliaries(&self) -> &[Auxiliary] {
        self.lanes.get().map_or(&[], |bus| &bus.aux)
    }

    pub(crate) fn set_lane_duration(&self, seconds: f64) {
        self.lane
            .duration
            .store(seconds.to_bits(), Ordering::Release);
        self.lane.applied.store(u64::MAX, Ordering::Release);
    }

    pub(crate) fn lane_position(&self) -> f64 {
        self.lane.cursor.load(Ordering::Acquire) as f64 / f64::from(self.mix_format.sample_rate)
    }

    pub(crate) fn set_lane_position(&self, position: f64) {
        self.lane.cursor.store(
            (position * f64::from(self.mix_format.sample_rate)).round() as u64,
            Ordering::Release,
        );
    }

    pub(super) fn reset_lane_clock(&self, position: f64) {
        self.set_lane_position(position);
        self.lane.late_samples.store(0, Ordering::Release);
        self.lane.started.store(false, Ordering::Release);
    }

    // Only the callback advances the read cursor. Silence consumes time too:
    // retire late PCM in O(1) so a starved source never replays behind its peers.
    pub(crate) fn pull_lane(&self, output: &mut [f32], primary: bool) -> usize {
        output.fill(0.);
        let channels = self.mix_format.channels;
        let ring = &self.realtime_output;
        if primary && !self.lane.started.load(Ordering::Acquire) {
            if self.should_hold_for_buffering(
                ring.buffered_samples(),
                output.len().min(self.output_buffer_target_samples()),
            ) || ring.is_empty()
            {
                return 0;
            }
            self.lane.started.store(true, Ordering::Release);
        }
        let late = self.lane.late_samples.load(Ordering::Relaxed);
        let skipped = if late == 0 { 0 } else { ring.discard(late) };
        let (read, credit) = if skipped == late {
            ring.pop_into(output)
        } else {
            (0, 0)
        };
        if skipped + read > 0 {
            self.wake_output_producer();
        }
        self.normalize_output(&mut output[..read], None, None);
        let mut missing = output.len() - read;
        if missing != 0 {
            if self.eof.load(Ordering::Acquire) && ring.is_empty() {
                missing = 0;
            } else {
                self.lane.underruns.fetch_add(1, Ordering::Relaxed);
            }
        }
        self.lane
            .late_samples
            .store((late - skipped).saturating_add(missing), Ordering::Relaxed);
        if primary {
            let advance = credit + self.source_frames_for_output(missing);
            self.lane.cursor.fetch_add(advance, Ordering::AcqRel);
            self.played_samples.fetch_add(advance, Ordering::AcqRel);
        }
        (read + missing) / channels
    }

    pub(crate) fn lane_ramps(&self, frames: usize) -> [LaneRamp; MAX_LANES] {
        let next = TARGETS.load(Ordering::Acquire);
        let last = self.lane.applied.swap(next, Ordering::Relaxed);
        let last = if last == u64::MAX { next } else { last };
        let gain = |mix, slot| target(mix, slot) as f32 / UNIT as f32;
        let position = |mix| gain(mix, 2) - gain(mix, 1);
        // A jump across the midpoint must pass through the original. A direct
        // fade between isolated vocals and backing would dip at the centre.
        let cross = last & next & STEM != 0 && position(last) * position(next) < 0.;
        std::array::from_fn(|slot| {
            let from = if cross {
                position(last)
            } else {
                gain(last, slot)
            };
            let to = if cross {
                position(next)
            } else {
                gain(next, slot)
            };
            LaneRamp {
                start: from,
                step: (to - from) / frames.max(1) as f32,
                crossing: cross.then_some(slot),
            }
        })
    }

    pub(crate) fn mix_lanes(&self, output: &mut [f32], bus: &MultiBus) {
        let channels = self.mix_format.channels;
        let frames = self.pull_lane(output, true);
        if frames == 0 {
            return;
        }
        let active = &mut output[..frames * channels];
        let ramps = self.lane_ramps(frames);
        ramps[0].scale(active, channels);
        let mut scratch = [0f32; 2048];
        let chunk = scratch.len() / channels * channels;
        for (index, aux) in bus.aux.iter().enumerate() {
            let ramp = &ramps[index + 1];
            let mut offset = 0;
            for out in active.chunks_mut(chunk) {
                let input = &mut scratch[..out.len()];
                aux.shared.pull_lane(input, false);
                ramp.add(out, input, channels, offset);
                offset += out.len() / channels;
            }
        }
    }
}

pub(crate) struct LaneRamp {
    start: f32,
    step: f32,
    crossing: Option<usize>,
}

impl LaneRamp {
    fn gain(&self, index: usize) -> f32 {
        let value = self.start + self.step * (index + 1) as f32;
        HEADROOM
            * match self.crossing {
                Some(0) => 1. - value.abs(),
                Some(1) => (-value).max(0.),
                Some(_) => value.max(0.),
                None => value,
            }
    }

    pub fn scale(&self, output: &mut [f32], channels: usize) {
        for (i, frame) in output.chunks_exact_mut(channels).enumerate() {
            let gain = self.gain(i);
            for sample in frame {
                *sample *= gain;
            }
        }
    }
    pub fn add(&self, output: &mut [f32], input: &[f32], channels: usize, offset: usize) {
        for (i, (out, src)) in output
            .chunks_exact_mut(channels)
            .zip(input.chunks_exact(channels))
            .enumerate()
        {
            let gain = self.gain(offset + i);
            for (dst, sample) in out.iter_mut().zip(src) {
                *dst += sample * gain;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::cpal_shared::{fill_output_reusing, OutputResampler};

    fn fixture(count: usize) -> Arc<SharedAudio> {
        reset_volumes();
        let make = || {
            let s = Arc::new(SharedAudio::new(
                MixFormat::stereo_f32(48000),
                0.5,
                8.,
                &DspSettings::default(),
            ));
            s.set_lane_duration(1.);
            s.set_volume(1.);
            s.paused.store(false, Ordering::Release);
            s
        };
        let main = make();
        let aux = (1..count)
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
        assert!(main
            .lanes
            .set(MultiBus {
                aux,
                replacing: AtomicBool::new(false),
                rendering: AtomicBool::new(false)
            })
            .is_ok());
        main
    }

    fn render(main: &SharedAudio, frames: usize) -> Vec<f32> {
        let mut out = vec![0.; frames * 2];
        fill_output_reusing(&mut out, 2, main, &mut Vec::new());
        out
    }

    #[test]
    fn stem_slider_crosses_original_and_keeps_muted_lanes_in_sync() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        let bus = main.lanes.get().unwrap();
        // Isolate vocals on the left and backing on the right. The original
        // contains both. A changing signal detects replay after a mute.
        let sample = |frame: usize| (1 + frame % 29) as f32 * 0.01;
        for (slot, stereo) in [[1., 1.], [1., 0.], [0., 1.]].into_iter().enumerate() {
            let pcm: Vec<_> = (0..12000)
                .flat_map(|i| stereo.map(|x| x * sample(i)))
                .collect();
            let lane = bus.lane(&main, slot).unwrap();
            assert!(lane.push_samples(&pcm));
            lane.mark_eof();
        }
        assert!(set_stem_balance(f64::NAN).is_err());
        assert!(set_stem_balance(1.1).is_err());
        let mut previous = -1.;
        let mut cursor = 0;
        for next in [-1., -0.375, 0., 0.125, 1., -1., 1., 0.] {
            set_stem_balance(next).unwrap();
            let frames = 1280;
            let out = render(&main, frames);
            for (i, frame) in out.chunks(2).enumerate() {
                let p = (previous + (next - previous) * (i + 1) as f64 / frames as f64) as f32;
                let amplitude = HEADROOM * sample(cursor + i);
                assert!((frame[0] - amplitude * (1. - p.max(0.))).abs() < 1e-6);
                assert!((frame[1] - amplitude * (1. + p.min(0.))).abs() < 1e-6);
            }
            cursor += frames;
            assert_eq!(main.played_sample_count(), cursor as u64);
            previous = next;
        }
        assert_eq!(lane_volume(0), Some(100.));
        assert_eq!(lane_volume(1), Some(0.));
        assert_eq!(lane_volume(2), Some(0.));
        set_lane_volume(2, 133.3).unwrap();
        assert_eq!(lane_volume(2), Some(133.3));
        reset_volumes();
    }

    #[test]
    fn two_lanes_cancel_sample_for_sample_across_unequal_decoder_blocks() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(2);
        let second = &main.auxiliaries()[0].shared;
        let mut frame = 0;
        for len in [257, 509, 1024, 127].into_iter().cycle().take(1200) {
            let samples: Vec<_> = (frame..frame + len)
                .flat_map(|i| [(i % 173) as f32 / 200.; 2])
                .collect();
            for chunk in samples.chunks(226) {
                assert!(main.push_samples(chunk));
            }
            for chunk in samples.chunks(374) {
                assert!(second.push_samples(&chunk.iter().map(|v| -*v).collect::<Vec<_>>()));
            }
            assert!(render(&main, len).iter().all(|s| *s == 0.));
            frame += len;
        }
        assert_eq!(main.played_sample_count(), frame as u64);
        assert_eq!(second.lane.underruns.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn lane_gain_is_applied_after_preroll_and_before_final_limiter() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        let bus = main.lanes.get().unwrap();
        for (i, sample) in [0.1, 0.2, 0.3].iter().enumerate() {
            let lane = bus.lane(&main, i).unwrap();
            assert!(lane.push_samples(&vec![*sample; 20000]));
            lane.mark_eof();
        }
        assert!((render(&main, 50)[0] - 0.6 * HEADROOM).abs() < 1e-6);
        main.paused.store(true, Ordering::Release);
        set_lane_volume(1, 0.).unwrap();
        assert_eq!(render(&main, 8), vec![0.; 16]);
        assert_eq!(main.played_sample_count(), 50);
        main.paused.store(false, Ordering::Release);
        let out = render(&main, 2048);
        for (i, frame) in out.chunks(2).enumerate() {
            let expected = (0.6 - 0.2 * (i + 1) as f32 / 2048.) * HEADROOM;
            assert!((frame[0] - expected).abs() < 1e-6);
            assert_eq!(frame[0], frame[1]);
        }
        set_lane_volume(2, 200.).unwrap();
        assert!((render(&main, 64)[127] - 0.55 * HEADROOM).abs() < 1e-6);
        assert!(set_lane_volume(3, 100.).is_err());
        assert!(set_lane_volume(0, f64::NAN).is_err());
        let main = fixture(3);
        main.set_effect_limiter_active_for_test(true);
        for i in 0..3 {
            set_lane_volume(i, 150.).unwrap();
            assert!(main
                .lanes
                .get()
                .unwrap()
                .lane(&main, i)
                .unwrap()
                .push_samples(&[0.43, 0.43, 1., -1.]));
        }
        let out = render(&main, 2);
        assert!(out[0] > 0.95 && out[0] < 0.43 * 4.5 * HEADROOM);
        assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 1.));
        reset_volumes();
    }

    #[test]
    fn missing_frames_are_skipped_and_secondary_eof_never_controls_transport() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        let a = &main.auxiliaries()[0].shared;
        let b = &main.auxiliaries()[1].shared;
        main.push_samples(&[0.; 2]);
        a.push_samples(&[0.1; 2]);
        a.mark_eof();
        b.push_samples(&[0.2; 2]);
        let first = render(&main, 3);
        assert!((first[0] - 0.3 * HEADROOM).abs() < 1e-6);
        assert_eq!(main.played_sample_count(), 3);
        assert_eq!(main.lane.underruns.load(Ordering::Relaxed), 1);
        assert_eq!(b.lane.underruns.load(Ordering::Relaxed), 1);
        assert_eq!(a.lane.underruns.load(Ordering::Relaxed), 0);
        main.push_samples(&[0.9, 0.9, 0.9, 0.9, 0.1, 0.1]);
        main.mark_eof();
        b.push_samples(&[0.8, 0.8, 0.8, 0.8, 0.3, 0.3, 0.4, 0.4]);
        let last = render(&main, 4);
        assert!((last[0] - 0.4 * HEADROOM).abs() < 1e-6);
        assert_eq!(&last[2..], &[0.; 6]);
        assert_eq!(main.played_sample_count(), 4);
        assert!(main.is_drained_for_output());
        assert_eq!(b.realtime_output.buffered_samples(), 2);
    }

    #[test]
    fn resampled_lane_gain_is_live_even_with_pending_device_frames() {
        let _lock = crate::TEST_RUNTIME_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let main = fixture(3);
        main.push_samples(&vec![0.; 12000]);
        main.auxiliaries()[0]
            .shared
            .push_samples(&vec![0.25; 12000]);
        main.auxiliaries()[1].shared.push_samples(&vec![0.; 12000]);
        let mut resampler = OutputResampler::new(48000, 44100, 2, 2).unwrap();
        resampler.reserve_for_session(256, &main).unwrap();
        let mut out = [0.; 512];
        resampler.fill_output(&mut out, 2, &main);
        let cursor = main.played_sample_count();
        assert!(cursor > 512);
        assert!((out[511] - 0.25 * HEADROOM).abs() < 1e-4);
        set_lane_volume(1, 0.).unwrap();
        resampler.fill_output(&mut out, 2, &main);
        assert_eq!(main.played_sample_count(), cursor);
        assert!(out[0] > out[255] && out[255] > out[510]);
        assert!(out[511].abs() < 1e-6);
        reset_volumes();
    }
}
