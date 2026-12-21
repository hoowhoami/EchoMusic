use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use super::demuxer::Demuxer;
use super::packet_file::{FileRecord, PacketFile};
use crate::{AudioError, Result, core::timeline::Timeline, sys};

#[derive(Clone, Debug)]
pub struct PacketCacheOptions {
    pub disk_cache: bool,
    /// Invoked once for a file failure, on an I/O worker, outside the queue lock.
    pub disk_cache_error_handler: Option<fn(&str)>,
    pub cache_directory: Option<Arc<Path>>,
    pub max_bytes: usize,
    pub max_back_bytes: usize,
    pub max_duration: Duration,
    pub donate_forward_budget: bool,
    pub pause_wait: Option<Duration>,
    pub seek_timeout: Duration,
}

impl PacketCacheOptions {
    pub fn new(max_bytes: usize, max_back_bytes: usize, max_duration: Duration) -> Self {
        let max_bytes = max_bytes.max(1);
        Self {
            disk_cache: false,
            disk_cache_error_handler: None,
            cache_directory: None,
            max_bytes,
            max_back_bytes,
            max_duration,
            donate_forward_budget: true,
            pause_wait: None,
            seek_timeout: Duration::from_secs(2),
        }
    }

    pub fn with_donate_forward_budget(mut self, enabled: bool) -> Self {
        self.donate_forward_budget = enabled;
        self
    }

    pub fn with_pause_wait(mut self, pause_wait: Option<Duration>) -> Self {
        self.pause_wait = pause_wait;
        self
    }

    pub fn with_seek_timeout(mut self, seek_timeout: Duration) -> Self {
        self.seek_timeout = seek_timeout.max(Duration::from_millis(1));
        self
    }

    pub fn with_disk_cache(mut self, enabled: bool, directory: Option<PathBuf>) -> Self {
        self.disk_cache = enabled;
        self.cache_directory = directory.map(Arc::from);
        self
    }

    pub fn with_disk_cache_error_handler(mut self, handler: fn(&str)) -> Self {
        self.disk_cache_error_handler = Some(handler);
        self
    }
}

impl Default for PacketCacheOptions {
    fn default() -> Self {
        Self::new(150 * 1024 * 1024, 50 * 1024 * 1024, Duration::from_secs(1))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PacketCacheStats {
    /// Append-only file length, including records whose indexes were pruned.
    pub file_cache_bytes: Option<u64>,
    /// A failed file creation/write falls back to memory without losing audio.
    pub disk_cache_error: Option<String>,
    pub forward_bytes: usize,
    pub back_bytes: usize,
    pub total_bytes: usize,
    pub forward_duration: Option<Duration>,
    pub seekable_ranges: Vec<PacketCacheSeekableRange>,
    pub eof: bool,
    pub pending_seek: bool,
    pub has_error: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PacketCacheSeekableRange {
    pub start: Duration,
    pub end: Duration,
}

pub(crate) struct CachedPacket {
    packet: *mut sys::AVPacket,
    disk: Option<(Arc<PacketFile>, FileRecord)>,
    pts: Option<Duration>,
    end: Option<Duration>,
    size: usize,
}

unsafe impl Send for CachedPacket {}

impl CachedPacket {
    pub(crate) const fn as_ptr(&self) -> *const sys::AVPacket {
        self.packet
    }

    fn clone_packet(&self) -> Result<Self> {
        unsafe {
            let packet = sys::av_packet_clone(self.packet);
            if packet.is_null() {
                return Err(AudioError::from_ffmpeg(sys::AVERROR_ENOMEM));
            }
            Ok(Self {
                packet,
                disk: self.disk.clone(),
                pts: self.pts,
                end: self.end,
                size: self.size,
            })
        }
    }

    fn offload(&mut self, file: &Arc<PacketFile>) {
        let Some(record) = (unsafe { file.append(self.packet) }) else {
            return;
        };
        unsafe {
            // Keep every AVPacket property (including opaque_ref) in the index,
            // but release payload and side data only after the complete write.
            sys::av_buffer_unref(&mut (*self.packet).buf);
            (*self.packet).data = std::ptr::null_mut();
            (*self.packet).size = 0;
            sys::av_packet_free_side_data(self.packet);
        }
        self.disk = Some((file.clone(), record));
        self.size = std::mem::size_of::<Self>() + std::mem::size_of::<sys::AVPacket>();
        unsafe {
            if !(*self.packet).opaque_ref.is_null() {
                self.size = self.size.saturating_add((*(*self.packet).opaque_ref).size);
            }
        }
    }

    fn materialize(mut self) -> Result<Self> {
        if let Some((file, record)) = self.disk.take() {
            let packet = unsafe { file.read(record, self.packet)? };
            unsafe {
                sys::av_packet_free(&mut self.packet);
            }
            self.packet = packet;
        }
        Ok(self)
    }
}

impl Drop for CachedPacket {
    fn drop(&mut self) {
        unsafe {
            if !self.packet.is_null() {
                sys::av_packet_free(&raw mut self.packet);
            }
        }
    }
}

struct PacketCacheRange {
    packets: VecDeque<CachedPacket>,
    base_index: u64,
    read_index: u64,
    cached_bytes: usize,
    read_bytes: usize,
    first_time: Option<Duration>,
    last_time: Option<Duration>,
    forward_start_time: Option<Duration>,
    eof: bool,
    last_used: u64,
}

impl PacketCacheRange {
    const fn new(base_index: u64, last_used: u64) -> Self {
        Self {
            packets: VecDeque::new(),
            base_index,
            read_index: base_index,
            cached_bytes: 0,
            read_bytes: 0,
            first_time: None,
            last_time: None,
            forward_start_time: None,
            eof: false,
            last_used,
        }
    }
}

struct PacketCacheState {
    ranges: Vec<PacketCacheRange>,
    current_range: usize,
    next_packet_index: u64,
    total_bytes: usize,
    stop: bool,
    pending_seek: Option<i64>,
    error: Option<AudioError>,
    read_failed: bool,
    read_cancelled: bool,
    seek_requested: bool,
    cancel_requested: bool,
    epoch: u64,
    seek_completed_epoch: u64,
    access_clock: u64,
    read_hysteresis: bool,
}

struct SharedPacketCache {
    state: Mutex<PacketCacheState>,
    changed: Condvar,
    disk_cache: Option<Arc<PacketFile>>,
    disk_cache_error: Option<String>,
}

/// 定位请求先唤醒消费者，只有物理定位或取消才中断 AVIO。
/// 中断 av_read_frame 可能留下半包或解析残留，不能仅清理 AVIO 后继续缓存。
pub struct DecoderInterrupt {
    cache: std::sync::Weak<SharedPacketCache>,
    io: Arc<AtomicBool>,
}

impl DecoderInterrupt {
    pub fn request_seek(&self) {
        if let Some(shared) = self.cache.upgrade()
            && let Ok(mut state) = shared.state.lock()
        {
            state.seek_requested = true;
            if state.seek_completed_epoch < state.epoch {
                // 新请求取代仍在等待传输完成的物理定位。
                self.io.store(true, Ordering::Release);
            }
            shared.changed.notify_all();
        }
    }

    pub fn cancel(&self) {
        if let Some(shared) = self.cache.upgrade()
            && let Ok(mut state) = shared.state.lock()
        {
            // 与消费者检查、进入等待使用同一把锁，避免通知丢失。
            self.io.store(true, Ordering::Release);
            state.cancel_requested = true;
            state.read_cancelled = true;
            shared.changed.notify_all();
        } else {
            self.io.store(true, Ordering::Release);
        }
    }

    pub fn reset(&self) {
        if let Some(shared) = self.cache.upgrade()
            && let Ok(mut state) = shared.state.lock()
            && state.cancel_requested
        {
            state.cancel_requested = false;
            // 只恢复实际取消的控制标记；解析残留仍须物理定位清理。
            // 不吞掉随后发布的定位请求，也不撤销正在进行的物理定位中断。
            if !state.stop && !state.seek_requested && state.seek_completed_epoch >= state.epoch {
                self.io.store(false, Ordering::Release);
            }
            shared.changed.notify_all();
        }
    }
}

pub(crate) struct PacketCache {
    shared: Arc<SharedPacketCache>,
    options: PacketCacheOptions,
    timeline: Timeline,
    has_returned_packet: bool,
    interrupt: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl PacketCache {
    pub(crate) fn new(demuxer: Demuxer, timeline: Timeline, options: PacketCacheOptions) -> Self {
        let interrupt = demuxer.interrupt_flag();
        let (disk_cache, disk_cache_error) = if options.disk_cache {
            match PacketFile::new(
                options.cache_directory.as_deref(),
                options.disk_cache_error_handler,
            ) {
                Ok(file) => (Some(Arc::new(file)), None),
                Err(error) => {
                    let message = format!("packet cache file creation failed: {error}");
                    if let Some(handler) = options.disk_cache_error_handler {
                        handler(&message);
                    }
                    (None, Some(message))
                }
            }
        } else {
            (None, None)
        };
        let shared = Arc::new(SharedPacketCache {
            disk_cache,
            disk_cache_error,
            state: Mutex::new(PacketCacheState {
                ranges: vec![PacketCacheRange::new(0, 0)],
                current_range: 0,
                next_packet_index: 0,
                total_bytes: 0,
                stop: false,
                pending_seek: None,
                error: None,
                read_failed: false,
                read_cancelled: false,
                seek_requested: false,
                cancel_requested: false,
                epoch: 0,
                seek_completed_epoch: 0,
                access_clock: 0,
                read_hysteresis: false,
            }),
            changed: Condvar::new(),
        });
        let worker_shared = shared.clone();
        let worker_options = options.clone();
        let worker = thread::Builder::new()
            .name("ffmpeg-audio-packet-cache".to_string())
            .spawn(move || {
                run_packet_cache_worker(demuxer, timeline, worker_options, worker_shared)
            })
            .expect("failed to spawn packet cache thread");

        Self {
            shared,
            options,
            timeline,
            has_returned_packet: false,
            interrupt,
            worker: Some(worker),
        }
    }

    pub(crate) fn interrupt_handle(&self) -> DecoderInterrupt {
        DecoderInterrupt {
            cache: Arc::downgrade(&self.shared),
            io: self.interrupt.clone(),
        }
    }

    pub(crate) fn read_packet(&mut self) -> Result<Option<CachedPacket>> {
        let mut state = self
            .shared
            .state
            .lock()
            .map_err(|_| AudioError::InvalidData("packet cache lock poisoned".to_string()))?;
        let mut buffering = false;
        loop {
            if state.stop {
                return Ok(None);
            }
            if state.seek_requested || state.cancel_requested || state.read_cancelled {
                return Err(AudioError::from_ffmpeg(sys::AVERROR_EXIT));
            }
            let current_range = state.current_range;
            if state.ranges[current_range].read_index < state.ranges[current_range].base_index {
                return Err(AudioError::InvalidData(
                    "packet cache read position fell behind retained window".to_string(),
                ));
            }

            let range = &state.ranges[current_range];
            let offset = (range.read_index - range.base_index) as usize;
            if offset < range.packets.len() {
                if buffering && !packet_cache_pause_ready(&state, current_range, &self.options) {
                    state = self.shared.changed.wait(state).map_err(|_| {
                        AudioError::InvalidData("packet cache lock poisoned".to_string())
                    })?;
                    continue;
                }
                let epoch = state.epoch;
                let range = &state.ranges[current_range];
                let read_index = range.read_index;
                let packet = &range.packets[offset];
                let cloned = packet.clone_packet()?;
                let packet_size = packet.size;
                // File I/O must not hold the queue lock: the demux worker,
                // statistics and cancellation/seek control remain responsive.
                let cloned = if cloned.disk.is_some() {
                    drop(state);
                    let cloned = cloned.materialize();
                    state = self.shared.state.lock().map_err(|_| {
                        AudioError::InvalidData("packet cache lock poisoned".to_string())
                    })?;
                    if state.stop {
                        return Ok(None);
                    }
                    // 磁盘还原期间释放过队列锁，控制请求必须优先于数据和磁盘错误。
                    if state.seek_requested || state.cancel_requested || state.read_cancelled {
                        return Err(AudioError::from_ffmpeg(sys::AVERROR_EXIT));
                    }
                    if state.epoch != epoch
                        || state.current_range != current_range
                        || state.ranges[current_range].read_index != read_index
                    {
                        continue;
                    }
                    cloned?
                } else {
                    cloned
                };
                let range = &mut state.ranges[current_range];
                // The producer may have pruned already-read packets while file
                // I/O released the queue lock. Rebase the offset on that new window.
                let offset = (range.read_index - range.base_index) as usize;
                range.read_index = range.read_index.saturating_add(1);
                range.read_bytes = range.read_bytes.saturating_add(packet_size);
                range.forward_start_time = range
                    .packets
                    .get(offset + 1)
                    .and_then(|packet| packet.pts.or(packet.end));
                touch_current_range(&mut state);
                prune_packet_cache(&mut state, &self.options);
                self.shared.changed.notify_all();
                self.has_returned_packet = true;
                return Ok(Some(cloned));
            }

            if state.read_failed {
                return Err(state.error.take().unwrap_or_else(|| {
                    AudioError::InvalidData(
                        "packet cache read failed; a real seek is required".to_string(),
                    )
                }));
            }
            if state.ranges[current_range].eof {
                return Ok(None);
            }

            buffering = self.options.pause_wait.is_some() && self.has_returned_packet;

            state =
                self.shared.changed.wait(state).map_err(|_| {
                    AudioError::InvalidData("packet cache lock poisoned".to_string())
                })?;
        }
    }

    pub(crate) fn seek_to(&mut self, target: Duration) -> Result<()> {
        self.seek(Some(target), self.timeline.seek_pts(target))
    }

    /// Restore the decoder cursor using raw ticks, without rounding through public time
    /// or replaying a cached range from a different frame boundary.
    pub(crate) fn seek_raw(&mut self, raw_pts: i64) -> Result<()> {
        self.seek(None, raw_pts)
    }

    fn seek(&mut self, target: Option<Duration>, raw_pts: i64) -> Result<()> {
        self.has_returned_packet = false;
        let mut state = self
            .shared
            .state
            .lock()
            .map_err(|_| AudioError::InvalidData("packet cache lock poisoned".to_string()))?;
        state.seek_requested = false;
        if state.cancel_requested {
            return Err(AudioError::from_ffmpeg(sys::AVERROR_EXIT));
        }
        if !self.interrupt.load(Ordering::Acquire)
            && target.is_some_and(|target| apply_cached_seek(&mut state, target))
        {
            self.shared.changed.notify_all();
            return Ok(());
        }
        // 缓存命中不得中断 AVIO；真实定位同锁废弃旧 epoch 后才允许工作线程发布结果。
        self.interrupt.store(true, Ordering::Release);
        let range_index = push_empty_range(&mut state);
        state.current_range = range_index;
        state.error = None;
        state.read_failed = false;
        state.read_cancelled = false;
        state.pending_seek = Some(raw_pts);
        state.epoch = state.epoch.wrapping_add(1);
        let epoch = state.epoch;
        state.read_hysteresis = false;
        prune_packet_cache(&mut state, &self.options);
        self.shared.changed.notify_all();

        let deadline = Instant::now() + self.options.seek_timeout;
        while !state.stop
            && !state.seek_requested
            && !state.cancel_requested
            && state.epoch == epoch
            && state.seek_completed_epoch < epoch
        {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                abort_timed_out_packet_cache_seek(&self.shared, &self.interrupt, &mut state, epoch);
                return Err(AudioError::InvalidData(
                    "packet cache seek timed out".to_string(),
                ));
            }
            let (next_state, wait_result) = self
                .shared
                .changed
                .wait_timeout(state, remaining)
                .map_err(|_| AudioError::InvalidData("packet cache lock poisoned".to_string()))?;
            state = next_state;
            if wait_result.timed_out()
                && !state.stop
                && !state.seek_requested
                && !state.cancel_requested
                && state.epoch == epoch
                && state.seek_completed_epoch < epoch
            {
                abort_timed_out_packet_cache_seek(&self.shared, &self.interrupt, &mut state, epoch);
                return Err(AudioError::InvalidData(
                    "packet cache seek timed out".to_string(),
                ));
            }
        }

        if state.seek_requested || state.cancel_requested {
            return Err(AudioError::from_ffmpeg(sys::AVERROR_EXIT));
        }
        if state.stop || state.epoch != epoch {
            return Err(AudioError::InvalidData(
                "packet cache seek interrupted".to_string(),
            ));
        }
        if let Some(error) = state.error.take() {
            return Err(error);
        }
        Ok(())
    }

    pub(crate) fn stats(&self) -> PacketCacheStats {
        let Ok(state) = self.shared.state.lock() else {
            return PacketCacheStats::default();
        };
        let range = &state.ranges[state.current_range];
        let seekable_ranges = packet_cache_seekable_ranges(&state);
        PacketCacheStats {
            file_cache_bytes: self.shared.disk_cache.as_ref().map(|file| file.bytes()),
            disk_cache_error: self.shared.disk_cache_error.clone().or_else(|| {
                self.shared
                    .disk_cache
                    .as_ref()
                    .and_then(|file| file.error())
            }),
            forward_bytes: packet_cache_forward_bytes(range),
            back_bytes: packet_cache_back_bytes(range),
            total_bytes: state.total_bytes,
            forward_duration: packet_cache_forward_duration(range),
            seekable_ranges,
            eof: range.eof,
            pending_seek: state.pending_seek.is_some() || state.seek_completed_epoch < state.epoch,
            has_error: state.read_failed,
        }
    }
}

fn apply_cached_seek(state: &mut PacketCacheState, target: Duration) -> bool {
    if state.read_failed || state.read_cancelled || state.cancel_requested {
        return false;
    }
    let Some((range_index, offset)) = packet_cache_seek_offset(state, target) else {
        return false;
    };
    state.current_range = range_index;
    let range = &mut state.ranges[range_index];
    set_packet_cache_read_offset(range, offset);
    touch_current_range(state);
    state.pending_seek = None;
    state.error = None;
    state.read_cancelled = false;
    state.read_hysteresis = false;
    true
}

fn packet_cache_pause_ready(
    state: &PacketCacheState,
    range_index: usize,
    options: &PacketCacheOptions,
) -> bool {
    let Some(pause_wait) = options.pause_wait else {
        return true;
    };
    let range = &state.ranges[range_index];
    if pause_wait.is_zero()
        || options.max_duration.is_zero()
        || range.eof
        || state.read_failed
        || state.read_cancelled
        || state.read_hysteresis
    {
        return true;
    }
    let Some(forward_duration) = packet_cache_forward_duration(range) else {
        // Timestamp-less streams cannot satisfy a duration-based pause target.
        // Resume as soon as a packet is available instead of waiting for the
        // entire byte budget or EOF.
        return true;
    };
    let forward_bytes = packet_cache_forward_bytes(range);
    forward_bytes >= options.max_bytes
        || forward_duration >= pause_wait
        || forward_duration >= options.max_duration
}

impl Drop for PacketCache {
    fn drop(&mut self) {
        if let Ok(mut state) = self.shared.state.lock() {
            state.stop = true;
            self.interrupt.store(true, Ordering::Release);
            self.shared.changed.notify_all();
        } else {
            self.interrupt.store(true, Ordering::Release);
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Demuxer {
    pub(crate) fn read_cached_packet(
        &mut self,
        timeline: Timeline,
    ) -> Result<Option<CachedPacket>> {
        let Some(packet) = self.read_packet()? else {
            return Ok(None);
        };
        unsafe {
            let cloned = sys::av_packet_clone(packet);
            if cloned.is_null() {
                return Err(AudioError::from_ffmpeg(sys::AVERROR_ENOMEM));
            }
            let pts = packet_pts(packet, timeline);
            let end = packet_end(packet, timeline).or(pts);
            let size = (*packet).size.max(0) as usize;
            Ok(Some(CachedPacket {
                packet: cloned,
                disk: None,
                pts,
                end,
                size,
            }))
        }
    }
}

fn run_packet_cache_worker(
    mut demuxer: Demuxer,
    timeline: Timeline,
    options: PacketCacheOptions,
    shared: Arc<SharedPacketCache>,
) {
    let interrupt = demuxer.interrupt_flag();
    loop {
        let action = {
            let mut state = match shared.state.lock() {
                Ok(state) => state,
                Err(_) => return,
            };
            loop {
                if state.stop {
                    return;
                }
                // 新命令尚未发布或取消尚未恢复时，不能清除传输中断。
                if state.seek_requested || state.cancel_requested {
                    state = match shared.changed.wait(state) {
                        Ok(state) => state,
                        Err(_) => return,
                    };
                    continue;
                }
                if let Some(target) = state.pending_seek.take() {
                    state.read_cancelled = false;
                    interrupt.store(false, Ordering::Release);
                    break PacketCacheAction::Seek {
                        target,
                        epoch: state.epoch,
                    };
                }

                prune_packet_cache(&mut state, &options);
                let range = &state.ranges[state.current_range];
                let forward_bytes = packet_cache_forward_bytes(range);
                let forward_duration = packet_cache_forward_duration(range);
                update_read_hysteresis(&mut state, &options, forward_bytes, forward_duration);
                if packet_cache_worker_can_read(&state, &options) {
                    break PacketCacheAction::Read { epoch: state.epoch };
                }

                state = match shared.changed.wait(state) {
                    Ok(state) => state,
                    Err(_) => return,
                };
            }
        };

        match action {
            PacketCacheAction::Seek { target, epoch } => {
                let result = demuxer.seek_to(target);
                complete_packet_cache_seek(&shared, epoch, result);
            }
            PacketCacheAction::Read { epoch } => match demuxer.read_cached_packet(timeline) {
                Ok(Some(mut packet)) => {
                    if let Some(file) = &shared.disk_cache {
                        packet.offload(file);
                    }
                    publish_packet_cache_packet(&shared, &options, &interrupt, epoch, packet);
                }
                Ok(None) => {
                    if interrupt.load(Ordering::Acquire) {
                        set_packet_cache_error(
                            &shared,
                            epoch,
                            AudioError::from_ffmpeg(sys::AVERROR_EXIT),
                        );
                        continue;
                    }
                    if let Ok(mut state) = shared.state.lock() {
                        if state.epoch != epoch {
                            continue;
                        }
                        let current_range = state.current_range;
                        state.ranges[current_range].eof = true;
                        prune_packet_cache(&mut state, &options);
                        shared.changed.notify_all();
                    }
                }
                Err(error) => set_packet_cache_error(&shared, epoch, error),
            },
        }
    }
}

enum PacketCacheAction {
    Seek { target: i64, epoch: u64 },
    Read { epoch: u64 },
}

fn publish_packet_cache_packet(
    shared: &SharedPacketCache,
    options: &PacketCacheOptions,
    interrupt: &AtomicBool,
    epoch: u64,
    packet: CachedPacket,
) {
    if let Ok(mut state) = shared.state.lock() {
        if state.stop || state.epoch != epoch {
            return;
        }
        // 即使 FFmpeg 返回成功，中断期间形成的半包也不能发布；reset 不清除此残留标记。
        if state.read_cancelled || state.cancel_requested || interrupt.load(Ordering::Acquire) {
            state.read_cancelled = true;
            shared.changed.notify_all();
            return;
        }
        let current_range = state.current_range;
        state.total_bytes = state.total_bytes.saturating_add(packet.size);
        state.next_packet_index = state.next_packet_index.saturating_add(1);
        push_packet_cache_packet(&mut state.ranges[current_range], packet);
        touch_current_range(&mut state);
        prune_packet_cache(&mut state, options);
        shared.changed.notify_all();
    }
}

fn complete_packet_cache_seek(shared: &SharedPacketCache, epoch: u64, result: Result<()>) {
    if let Ok(mut state) = shared.state.lock() {
        if state.epoch != epoch {
            return;
        }
        state.seek_completed_epoch = epoch;
        // 控制请求可能在物理定位完成前到达；即使传输返回成功，也不能宣告恢复。
        let result = if result.is_ok()
            && (state.read_cancelled || state.cancel_requested || state.seek_requested)
        {
            Err(AudioError::from_ffmpeg(sys::AVERROR_EXIT))
        } else {
            result
        };
        if let Err(error) = result {
            if is_interrupt_error(&error) {
                // 新控制请求中断定位时向等待者报告，但不标记永久读失败。
                // 下次必须物理定位清理解复用器，不能直接续读。
                state.error = Some(error);
                state.read_cancelled = true;
            } else {
                state.error = Some(error);
                state.read_failed = true;
            }
        }
        shared.changed.notify_all();
    }
}

fn abort_timed_out_packet_cache_seek(
    shared: &SharedPacketCache,
    interrupt: &AtomicBool,
    state: &mut PacketCacheState,
    epoch: u64,
) {
    if state.epoch != epoch || state.seek_completed_epoch >= epoch {
        return;
    }
    interrupt.store(true, Ordering::Release);
    state.epoch = state.epoch.wrapping_add(1);
    state.seek_completed_epoch = state.epoch;
    state.pending_seek = None;
    state.error = Some(AudioError::InvalidData(
        "packet cache seek timed out".to_string(),
    ));
    state.read_failed = true;
    state.read_cancelled = true;
    shared.changed.notify_all();
}

fn packet_cache_worker_can_read(state: &PacketCacheState, options: &PacketCacheOptions) -> bool {
    let range = &state.ranges[state.current_range];
    let forward_bytes = packet_cache_forward_bytes(range);
    let has_duration_budget = packet_cache_forward_duration(range)
        .map(|duration| duration < options.max_duration)
        .unwrap_or(true);
    !range.eof
        && !state.read_failed
        && !state.read_cancelled
        && !state.read_hysteresis
        && forward_bytes < options.max_bytes
        && has_duration_budget
}

fn push_empty_range(state: &mut PacketCacheState) -> usize {
    state.access_clock = state.access_clock.wrapping_add(1);
    let base_index = state.next_packet_index;
    state
        .ranges
        .push(PacketCacheRange::new(base_index, state.access_clock));
    state.ranges.len() - 1
}

fn touch_current_range(state: &mut PacketCacheState) {
    state.access_clock = state.access_clock.wrapping_add(1);
    let current_range = state.current_range;
    state.ranges[current_range].last_used = state.access_clock;
}

fn update_read_hysteresis(
    state: &mut PacketCacheState,
    options: &PacketCacheOptions,
    forward_bytes: usize,
    forward_duration: Option<Duration>,
) {
    let max_duration = options.max_duration;
    let over_duration = forward_duration
        .map(|duration| duration >= max_duration)
        .unwrap_or(false);
    if forward_bytes >= options.max_bytes || over_duration {
        state.read_hysteresis = true;
        return;
    }

    if !state.read_hysteresis {
        return;
    }

    let resume_bytes = options.max_bytes.saturating_mul(3) / 4;
    let below_bytes = forward_bytes <= resume_bytes;
    let below_duration = forward_duration
        .map(|duration| duration <= scale_duration(max_duration, 3, 4))
        .unwrap_or(true);
    if below_bytes && below_duration {
        state.read_hysteresis = false;
    }
}

fn scale_duration(duration: Duration, numerator: u32, denominator: u32) -> Duration {
    let micros =
        duration.as_micros().saturating_mul(numerator as u128) / denominator.max(1) as u128;
    Duration::from_micros(micros.min(u64::MAX as u128) as u64)
}

const fn packet_cache_forward_bytes(range: &PacketCacheRange) -> usize {
    range.cached_bytes.saturating_sub(range.read_bytes)
}

const fn packet_cache_back_bytes(range: &PacketCacheRange) -> usize {
    range.read_bytes
}

fn packet_cache_effective_back_bytes(
    range: &PacketCacheRange,
    options: &PacketCacheOptions,
) -> usize {
    if options.max_back_bytes == 0 {
        return 0;
    }
    if !options.donate_forward_budget {
        return options.max_back_bytes;
    }
    options.max_back_bytes.saturating_add(
        options
            .max_bytes
            .saturating_sub(packet_cache_forward_bytes(range)),
    )
}

fn packet_cache_forward_duration(range: &PacketCacheRange) -> Option<Duration> {
    range.last_time?.checked_sub(range.forward_start_time?)
}

fn packet_cache_seekable_ranges(state: &PacketCacheState) -> Vec<PacketCacheSeekableRange> {
    // Only the current range shares its prefetch tail with the demuxer's physical cursor,
    // so it is the only range that packet_cache_seek_offset can replay without a real seek.
    // Retained ranges remain useful for memory-budget pruning but must not be advertised to
    // the UI as immediately seekable.
    let Some(range) = state.ranges.get(state.current_range) else {
        return Vec::new();
    };
    let (Some(start), Some(end)) = (range.first_time, range.last_time) else {
        return Vec::new();
    };
    (end >= start)
        .then_some(PacketCacheSeekableRange { start, end })
        .into_iter()
        .collect()
}

fn packet_cache_seek_offset(state: &PacketCacheState, target: Duration) -> Option<(usize, usize)> {
    // The background demuxer has a single physical cursor, positioned at the prefetch tail of
    // the current range. Rewinding within that range is safe: cached packets are replayed and the
    // worker continues from the same tail. Switching directly to a retained non-current range is
    // not safe because its cached tail and the demuxer cursor are unrelated; when that cache runs
    // out, packets from the old cursor would be appended and create a timestamp discontinuity.
    // Return None for cross-range hits so seek_to performs a real demuxer seek and bumps the epoch.
    if state.read_failed {
        return None;
    }
    let range_index = state.current_range;
    let range = state.ranges.get(range_index)?;
    let first = range
        .packets
        .iter()
        .find_map(|packet| packet.pts.or(packet.end))?;
    let last = range
        .packets
        .iter()
        .rev()
        .find_map(|packet| packet.end.or(packet.pts))?;
    if target < first || target > last {
        return None;
    }

    range
        .packets
        .iter()
        .enumerate()
        .find(|(_, packet)| packet.end.or(packet.pts).is_some_and(|end| end >= target))
        .map(|(offset, _)| (range_index, offset))
}

fn prune_packet_cache(state: &mut PacketCacheState, options: &PacketCacheOptions) {
    if state.ranges.is_empty() {
        state
            .ranges
            .push(PacketCacheRange::new(state.next_packet_index, 0));
        state.current_range = 0;
    }

    let current_range = state.current_range;
    let back_bytes = packet_cache_effective_back_bytes(&state.ranges[current_range], &options);
    prune_packet_cache_range_back(state, current_range, back_bytes);
    prune_empty_non_current_ranges(state);

    let max_total_bytes = options
        .max_bytes
        .saturating_add(options.max_back_bytes)
        .max(1);
    while state.total_bytes > max_total_bytes && state.ranges.len() > 1 {
        let Some(remove_index) = state
            .ranges
            .iter()
            .enumerate()
            .filter(|(index, range)| *index != state.current_range && !range.packets.is_empty())
            .min_by_key(|(_, range)| range.last_used)
            .map(|(index, _)| index)
        else {
            break;
        };
        remove_range(state, remove_index);
    }
}

fn prune_packet_cache_range_back(
    state: &mut PacketCacheState,
    range_index: usize,
    back_bytes: usize,
) {
    let range = &mut state.ranges[range_index];
    let mut removed_bytes = 0usize;
    let mut removed_first_time = false;
    while range.base_index < range.read_index && range.read_bytes > back_bytes {
        let Some(packet) = range.packets.pop_front() else {
            break;
        };
        removed_first_time |=
            range.first_time.is_some() && packet.pts.or(packet.end) == range.first_time;
        removed_bytes = removed_bytes.saturating_add(packet.size);
        range.cached_bytes = range.cached_bytes.saturating_sub(packet.size);
        range.read_bytes = range.read_bytes.saturating_sub(packet.size);
        range.base_index = range.base_index.saturating_add(1);
    }

    if removed_bytes > 0 {
        state.total_bytes = state.total_bytes.saturating_sub(removed_bytes);
    }
    if removed_first_time {
        range.first_time = range
            .packets
            .iter()
            .find_map(|packet| packet.pts.or(packet.end));
    }
}

fn prune_empty_non_current_ranges(state: &mut PacketCacheState) {
    let mut index = 0usize;
    while index < state.ranges.len() {
        if index != state.current_range && state.ranges[index].packets.is_empty() {
            remove_range(state, index);
            continue;
        }
        index += 1;
    }
}

fn remove_range(state: &mut PacketCacheState, index: usize) {
    if state.current_range == index {
        debug_assert!(false, "current packet-cache range must not be removed");
        return;
    }
    let removed_bytes = state.ranges[index].cached_bytes;
    state.total_bytes = state.total_bytes.saturating_sub(removed_bytes);
    state.ranges.remove(index);
    if state.current_range > index {
        state.current_range -= 1;
    }
    if state.ranges.is_empty() {
        state
            .ranges
            .push(PacketCacheRange::new(state.next_packet_index, 0));
        state.current_range = 0;
    }
}

fn push_packet_cache_packet(range: &mut PacketCacheRange, packet: CachedPacket) {
    let had_forward_packets = range.read_index < range.base_index + range.packets.len() as u64;
    let start = packet.pts.or(packet.end);
    let end = packet.end.or(packet.pts);
    range.cached_bytes = range.cached_bytes.saturating_add(packet.size);
    if range.first_time.is_none() {
        range.first_time = start;
    }
    if let Some(end) = end {
        range.last_time = Some(end);
    }
    if !had_forward_packets {
        range.forward_start_time = start;
    }
    range.packets.push_back(packet);
}

fn set_packet_cache_read_offset(range: &mut PacketCacheRange, offset: usize) {
    let offset = offset.min(range.packets.len());
    range.read_index = range.base_index.saturating_add(offset as u64);
    range.read_bytes = range
        .packets
        .iter()
        .take(offset)
        .map(|packet| packet.size)
        .sum();
    range.forward_start_time = range
        .packets
        .get(offset)
        .and_then(|packet| packet.pts.or(packet.end));
}

fn set_packet_cache_error(shared: &SharedPacketCache, epoch: u64, error: AudioError) {
    if let Ok(mut state) = shared.state.lock() {
        if state.epoch != epoch {
            return;
        }
        if is_interrupt_error(&error) {
            // AVERROR_EXIT 表示控制中断；须等待物理定位清理解复用器，
            // 不能缓存定位续读或重试仍有残留的 AVIO。
            state.read_cancelled = true;
        } else {
            state.error = Some(error);
            state.read_failed = true;
        }
        shared.changed.notify_all();
    }
}

fn is_interrupt_error(error: &AudioError) -> bool {
    matches!(error, AudioError::FFmpeg(code, _) if *code == sys::AVERROR_EXIT)
}

fn packet_pts(packet: *const sys::AVPacket, timeline: Timeline) -> Option<Duration> {
    unsafe { timeline.packet_pts((*packet).pts) }
}

fn packet_end(packet: *const sys::AVPacket, timeline: Timeline) -> Option<Duration> {
    unsafe { timeline.packet_end((*packet).pts, (*packet).duration) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ptr;

    #[test]
    fn packet_cache_times_share_the_public_origin_and_nanosecond_precision() {
        let timeline = Timeline::new(
            sys::AVRational {
                num: 1,
                den: 44_100,
            },
            44_100,
        )
        .unwrap();
        let mut packet = unsafe { std::mem::zeroed::<sys::AVPacket>() };
        packet.pts = 44_145;
        packet.duration = 1;

        assert_eq!(
            packet_pts(&packet, timeline),
            Some(Duration::from_nanos(1_020_408))
        );
        assert_eq!(
            packet_end(&packet, timeline),
            Some(Duration::from_nanos(1_043_083))
        );

        packet.pts = 44_099;
        packet.duration = 2;
        assert_eq!(packet_pts(&packet, timeline), None);
        assert_eq!(
            packet_end(&packet, timeline),
            Some(Duration::from_nanos(22_675))
        );

        packet.pts = sys::AV_NOPTS_VALUE;
        assert_eq!(packet_pts(&packet, timeline), None);
        assert_eq!(packet_end(&packet, timeline), None);
    }

    fn packet_with_time(pts: u64, end: u64, size: usize) -> CachedPacket {
        CachedPacket {
            packet: ptr::null_mut(),
            disk: None,
            pts: Some(Duration::from_secs(pts)),
            end: Some(Duration::from_secs(end)),
            size,
        }
    }

    fn packet_without_time(size: usize) -> CachedPacket {
        CachedPacket {
            packet: ptr::null_mut(),
            disk: None,
            pts: None,
            end: None,
            size,
        }
    }

    pub(super) fn single_range_state(
        packets: Vec<CachedPacket>,
        base_index: u64,
        read_index: u64,
    ) -> PacketCacheState {
        let total_bytes = packets.iter().map(|packet| packet.size).sum();
        let range = test_range(packets, base_index, read_index, 0);
        PacketCacheState {
            ranges: vec![range],
            current_range: 0,
            next_packet_index: read_index,
            total_bytes,
            stop: false,
            pending_seek: None,
            error: None,
            read_failed: false,
            read_cancelled: false,
            seek_requested: false,
            cancel_requested: false,
            epoch: 0,
            seek_completed_epoch: 0,
            access_clock: 0,
            read_hysteresis: false,
        }
    }

    fn test_range(
        packets: Vec<CachedPacket>,
        base_index: u64,
        read_index: u64,
        last_used: u64,
    ) -> PacketCacheRange {
        let mut range = PacketCacheRange::new(base_index, last_used);
        for packet in packets {
            push_packet_cache_packet(&mut range, packet);
        }
        set_packet_cache_read_offset(&mut range, read_index.saturating_sub(base_index) as usize);
        range
    }

    fn cache_for_state(state: PacketCacheState) -> PacketCache {
        PacketCache {
            shared: Arc::new(SharedPacketCache {
                state: Mutex::new(state),
                changed: Condvar::new(),
                disk_cache: None,
                disk_cache_error: None,
            }),
            options: PacketCacheOptions::default(),
            timeline: Timeline::new(sys::AVRational { num: 1, den: 1 }, 0).unwrap(),
            has_returned_packet: false,
            interrupt: Arc::new(AtomicBool::new(false)),
            worker: None,
        }
    }

    #[test]
    fn seek_wakes_packet_consumer_without_interrupting_transport() {
        let mut cache = cache_for_state(single_range_state(Vec::new(), 0, 0));
        let handle = cache.interrupt_handle();
        let (tx, rx) = std::sync::mpsc::channel();
        let consumer = thread::spawn(move || {
            let read = cache.read_packet();
            tx.send(
                matches!(read, Err(AudioError::FFmpeg(code, _)) if code == sys::AVERROR_EXIT)
                    && !cache.interrupt.load(Ordering::Acquire),
            )
            .unwrap();
        });
        handle.request_seek();
        assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
        consumer.join().unwrap();
    }

    #[test]
    fn seek_request_takes_priority_over_cached_packets() {
        let mut cache = cache_for_state(single_range_state(
            vec![packet_with_time(10, 11, 100)],
            0,
            0,
        ));
        cache.interrupt_handle().request_seek();
        assert!(matches!(cache.read_packet(), Err(error) if is_interrupt_error(&error)));
        assert_eq!(cache.shared.state.lock().unwrap().ranges[0].read_index, 0);
        assert!(!cache.interrupt.load(Ordering::Acquire));
    }

    #[test]
    fn cached_seek_does_not_interrupt_avio_or_change_epoch() {
        let mut cache = cache_for_state(single_range_state(
            vec![packet_with_time(10, 11, 100), packet_with_time(11, 12, 100)],
            0,
            2,
        ));
        cache.interrupt_handle().request_seek();
        cache.seek_to(Duration::from_millis(10_500)).unwrap();
        assert!(!cache.interrupt.load(Ordering::Acquire));
        let state = cache.shared.state.lock().unwrap();
        assert_eq!(state.epoch, 0);
        assert_eq!(state.seek_completed_epoch, 0);
        assert_eq!(state.ranges.len(), 1);
        assert_eq!(state.ranges[0].read_index, 0);
        assert!(state.pending_seek.is_none());
        assert!(!state.seek_requested);
        assert!(!state.read_cancelled);
    }

    #[test]
    fn request_seek_interrupts_an_outstanding_physical_seek() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        state.epoch = 3;
        state.seek_completed_epoch = 2;
        let cache = cache_for_state(state);
        let handle = cache.interrupt_handle();
        handle.request_seek();
        assert!(cache.interrupt.load(Ordering::Acquire));
        handle.reset();
        assert!(cache.interrupt.load(Ordering::Acquire));
        assert!(cache.shared.state.lock().unwrap().seek_requested);
    }

    #[test]
    fn new_control_requests_wake_an_outstanding_physical_seek() {
        for cancel in [false, true] {
            let mut cache = cache_for_state(single_range_state(Vec::new(), 0, 0));
            let shared = cache.shared.clone();
            let handle = cache.interrupt_handle();
            let (tx, rx) = std::sync::mpsc::channel();
            let seeker = thread::spawn(move || {
                tx.send(matches!(cache.seek_raw(10), Err(error) if is_interrupt_error(&error)))
                    .unwrap();
            });
            let state = shared.state.lock().unwrap();
            let (mut state, timeout) = shared
                .changed
                .wait_timeout_while(state, Duration::from_secs(2), |state| {
                    state.pending_seek.is_none()
                })
                .unwrap();
            assert!(!timeout.timed_out());
            assert_eq!(state.epoch, 1);
            assert_eq!(state.seek_completed_epoch, 0);
            state.pending_seek.take();
            // 模拟工作线程已开始物理定位，下一次请求必须重新中断传输。
            handle.io.store(false, Ordering::Release);
            drop(state);
            if cancel {
                handle.cancel();
            } else {
                handle.request_seek();
            }
            assert!(handle.io.load(Ordering::Acquire));
            assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
            seeker.join().unwrap();
        }
    }

    #[test]
    fn cancel_wakes_packet_consumer_without_a_demux_worker() {
        let mut cache = cache_for_state(single_range_state(Vec::new(), 0, 0));
        let handle = cache.interrupt_handle();
        let (tx, rx) = std::sync::mpsc::channel();
        let consumer = thread::spawn(move || {
            tx.send(matches!(cache.read_packet(), Err(error) if is_interrupt_error(&error)))
                .unwrap();
        });
        handle.cancel();
        assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
        consumer.join().unwrap();
    }

    #[test]
    fn cancel_notifies_a_blocked_consumer_and_returns_exit_before_cached_data() {
        let mut cache = cache_for_state(single_range_state(
            vec![packet_with_time(10, 11, 100)],
            0,
            0,
        ));
        let handle = cache.interrupt_handle();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (tx, rx) = std::sync::mpsc::channel();
        let consumer = thread::spawn(move || {
            let state = cache.shared.state.lock().unwrap();
            ready_tx.send(()).unwrap();
            // 控制线程须取得同锁，因此就绪通知后必然在等待释放锁之后才能取消。
            let (state, timeout) = cache
                .shared
                .changed
                .wait_timeout_while(state, Duration::from_secs(2), |state| {
                    !state.cancel_requested
                })
                .unwrap();
            let notified = !timeout.timed_out() && state.cancel_requested;
            drop(state);
            tx.send(
                notified && matches!(cache.read_packet(), Err(error) if is_interrupt_error(&error)),
            )
            .unwrap();
        });
        ready_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        handle.cancel();
        assert!(rx.recv_timeout(Duration::from_secs(3)).unwrap());
        consumer.join().unwrap();
    }

    #[test]
    fn reset_preserves_a_new_seek_and_the_cancelled_demux_latch() {
        let mut cache = cache_for_state(single_range_state(Vec::new(), 0, 0));
        let handle = cache.interrupt_handle();
        handle.cancel();
        handle.request_seek();
        handle.reset();
        assert!(cache.interrupt.load(Ordering::Acquire));
        let state = cache.shared.state.lock().unwrap();
        assert!(state.seek_requested);
        assert!(state.read_cancelled);
        assert!(!state.cancel_requested);
        drop(state);
        assert!(matches!(cache.read_packet(), Err(error) if is_interrupt_error(&error)));
    }

    #[test]
    fn reset_does_not_clear_an_outstanding_physical_seek_interrupt() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        state.epoch = 2;
        state.seek_completed_epoch = 1;
        let cache = cache_for_state(state);
        let handle = cache.interrupt_handle();
        handle.cancel();
        handle.reset();
        assert!(cache.interrupt.load(Ordering::Acquire));
        assert!(cache.shared.state.lock().unwrap().read_cancelled);
    }

    #[test]
    fn cancelled_physical_seek_cannot_report_success_after_reset() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        state.epoch = 1;
        let cache = cache_for_state(state);
        let handle = cache.interrupt_handle();
        handle.cancel();
        handle.reset();
        complete_packet_cache_seek(&cache.shared, 1, Ok(()));
        let state = cache.shared.state.lock().unwrap();
        assert_eq!(state.seek_completed_epoch, 1);
        assert!(state.read_cancelled);
        assert!(!state.read_failed);
        assert!(state.error.as_ref().is_some_and(is_interrupt_error));
    }

    #[test]
    fn cancelled_read_requires_a_physical_seek_even_after_reset() {
        let mut cache = cache_for_state(single_range_state(
            vec![packet_with_time(10, 11, 100), packet_with_time(11, 12, 100)],
            0,
            0,
        ));
        let shared = cache.shared.clone();
        let interrupt = cache.interrupt.clone();
        let handle = cache.interrupt_handle();
        handle.cancel();
        handle.reset();
        assert!(!interrupt.load(Ordering::Acquire));
        assert!(matches!(cache.read_packet(), Err(error) if is_interrupt_error(&error)));
        let physical_seek = thread::spawn(move || {
            let state = shared.state.lock().unwrap();
            let (mut state, timeout) = shared
                .changed
                .wait_timeout_while(state, Duration::from_secs(2), |state| {
                    state.pending_seek.is_none()
                })
                .unwrap();
            assert!(!timeout.timed_out());
            assert_eq!(state.pending_seek.take(), Some(10));
            assert_eq!(state.epoch, 1);
            assert_ne!(state.current_range, 0);
            assert!(state.ranges[state.current_range].packets.is_empty());
            assert!(interrupt.load(Ordering::Acquire));
            let epoch = state.epoch;
            // 模拟工作线程接受物理定位，再发布对应 epoch 的完成结果。
            state.read_cancelled = false;
            interrupt.store(false, Ordering::Release);
            drop(state);
            complete_packet_cache_seek(&shared, epoch, Ok(()));
        });
        cache.seek_to(Duration::from_millis(10_500)).unwrap();
        physical_seek.join().unwrap();
        assert_eq!(cache.shared.state.lock().unwrap().seek_completed_epoch, 1);
    }

    #[test]
    fn physical_seek_retires_old_packet_and_error_results_before_publication() {
        let mut cache = cache_for_state(single_range_state(Vec::new(), 0, 0));
        let shared = cache.shared.clone();
        let interrupt = cache.interrupt.clone();
        let options = cache.options.clone();
        let physical_seek = thread::spawn(move || {
            let state = shared.state.lock().unwrap();
            let (mut state, timeout) = shared
                .changed
                .wait_timeout_while(state, Duration::from_secs(2), |state| {
                    state.pending_seek.is_none()
                })
                .unwrap();
            assert!(!timeout.timed_out());
            assert_eq!(state.epoch, 1);
            assert!(interrupt.load(Ordering::Acquire));
            state.pending_seek.take();
            let epoch = state.epoch;
            interrupt.store(false, Ordering::Release);
            drop(state);
            publish_packet_cache_packet(
                &shared,
                &options,
                &interrupt,
                0,
                packet_with_time(1, 2, 100),
            );
            set_packet_cache_error(&shared, 0, AudioError::InvalidData("old read".into()));
            complete_packet_cache_seek(&shared, 0, Err(AudioError::InvalidData("old seek".into())));
            let state = shared.state.lock().unwrap();
            assert_eq!(state.total_bytes, 0);
            assert_eq!(state.next_packet_index, 0);
            assert!(state.ranges[state.current_range].packets.is_empty());
            assert!(state.error.is_none());
            assert!(!state.read_failed);
            assert_eq!(state.seek_completed_epoch, 0);
            drop(state);
            complete_packet_cache_seek(&shared, epoch, Ok(()));
        });
        cache.seek_raw(10).unwrap();
        physical_seek.join().unwrap();
    }

    #[test]
    fn a_cancelled_successful_read_is_not_published_after_reset() {
        let cache = cache_for_state(single_range_state(Vec::new(), 0, 0));
        let handle = cache.interrupt_handle();
        handle.cancel();
        handle.reset();
        publish_packet_cache_packet(
            &cache.shared,
            &cache.options,
            &cache.interrupt,
            0,
            packet_with_time(1, 2, 100),
        );
        let state = cache.shared.state.lock().unwrap();
        assert!(state.read_cancelled);
        assert_eq!(state.total_bytes, 0);
        assert!(state.ranges[0].packets.is_empty());
    }

    #[test]
    fn packet_cache_forward_duration_uses_packet_timestamps() {
        let state = single_range_state(
            vec![
                packet_with_time(10, 11, 100),
                packet_with_time(11, 12, 100),
                packet_with_time(12, 14, 100),
            ],
            5,
            6,
        );

        assert_eq!(
            packet_cache_forward_duration(&state.ranges[0]),
            Some(Duration::from_secs(3)),
        );
    }

    #[test]
    fn packet_cache_byte_stats_split_back_and_forward_windows() {
        let state = single_range_state(
            vec![
                packet_with_time(10, 11, 80),
                packet_with_time(11, 12, 120),
                packet_with_time(12, 13, 160),
            ],
            5,
            7,
        );

        assert_eq!(packet_cache_back_bytes(&state.ranges[0]), 200);
        assert_eq!(packet_cache_forward_bytes(&state.ranges[0]), 160);
    }

    #[test]
    fn packet_cache_pause_waits_for_forward_duration_after_underrun() {
        let mut state = single_range_state(vec![packet_with_time(0, 1, 100)], 0, 0);
        let options = PacketCacheOptions::new(1_000, 0, Duration::from_secs(10))
            .with_pause_wait(Some(Duration::from_secs(2)));

        assert!(!packet_cache_pause_ready(&state, 0, &options));
        push_packet_cache_packet(&mut state.ranges[0], packet_with_time(1, 2, 100));
        assert!(packet_cache_pause_ready(&state, 0, &options));
    }

    #[test]
    fn packet_cache_pause_resumes_early_at_eof() {
        let mut state = single_range_state(vec![packet_with_time(0, 1, 100)], 0, 0);
        state.ranges[0].eof = true;
        let options = PacketCacheOptions::new(1_000, 0, Duration::from_secs(10))
            .with_pause_wait(Some(Duration::from_secs(2)));

        assert!(packet_cache_pause_ready(&state, 0, &options));
    }

    #[test]
    fn packet_cache_pause_does_not_hide_a_control_interrupt() {
        let mut state = single_range_state(vec![packet_with_time(0, 1, 100)], 0, 0);
        state.read_cancelled = true;
        let options = PacketCacheOptions::new(1_000, 0, Duration::from_secs(10))
            .with_pause_wait(Some(Duration::from_secs(2)));

        assert!(packet_cache_pause_ready(&state, 0, &options));
    }

    #[test]
    fn packet_cache_pause_skips_duration_wait_without_timestamps() {
        let state = single_range_state(vec![packet_without_time(100)], 0, 0);
        let options = PacketCacheOptions::new(150 * 1024 * 1024, 0, Duration::from_secs(10))
            .with_pause_wait(Some(Duration::from_secs(2)));

        assert!(packet_cache_pause_ready(&state, 0, &options));
    }

    #[test]
    fn packet_cache_pause_skips_duration_wait_when_forward_start_has_no_timestamp() {
        let state = single_range_state(
            vec![packet_without_time(100), packet_with_time(1, 2, 100)],
            0,
            0,
        );
        let options = PacketCacheOptions::new(150 * 1024 * 1024, 0, Duration::from_secs(10))
            .with_pause_wait(Some(Duration::from_secs(2)));

        assert!(packet_cache_pause_ready(&state, 0, &options));
    }

    #[test]
    fn packet_cache_back_buffer_can_use_unused_forward_budget() {
        let state = single_range_state(
            vec![
                packet_with_time(10, 11, 80),
                packet_with_time(11, 12, 120),
                packet_with_time(12, 13, 160),
            ],
            5,
            7,
        );
        let options = PacketCacheOptions::new(1_000, 200, Duration::from_secs(1));

        assert_eq!(
            packet_cache_effective_back_bytes(&state.ranges[0], &options),
            1_040
        );

        let no_donation = PacketCacheOptions::new(1_000, 200, Duration::from_secs(1))
            .with_donate_forward_budget(false);
        assert_eq!(
            packet_cache_effective_back_bytes(&state.ranges[0], &no_donation),
            200
        );

        let disabled = PacketCacheOptions::new(1_000, 0, Duration::from_secs(1));
        assert_eq!(
            packet_cache_effective_back_bytes(&state.ranges[0], &disabled),
            0
        );
    }

    #[test]
    fn packet_cache_back_pruning_updates_incremental_stats() {
        let mut state = single_range_state(
            vec![
                packet_with_time(10, 11, 80),
                packet_with_time(11, 12, 120),
                packet_with_time(12, 13, 160),
            ],
            5,
            7,
        );

        prune_packet_cache_range_back(&mut state, 0, 100);

        let range = &state.ranges[0];
        assert_eq!(range.base_index, 7);
        assert_eq!(range.read_index, 7);
        assert_eq!(packet_cache_back_bytes(range), 0);
        assert_eq!(packet_cache_forward_bytes(range), 160);
        assert_eq!(state.total_bytes, 160);
        assert_eq!(range.first_time, Some(Duration::from_secs(12)));
        assert_eq!(range.last_time, Some(Duration::from_secs(13)));
        assert_eq!(range.forward_start_time, Some(Duration::from_secs(12)));
    }

    #[test]
    fn packet_cache_back_pruning_preserves_first_time_after_timestamp_less_prefix() {
        let mut state = single_range_state(
            vec![
                packet_without_time(80),
                packet_with_time(10, 11, 120),
                packet_with_time(11, 12, 160),
            ],
            5,
            6,
        );

        prune_packet_cache_range_back(&mut state, 0, 0);

        let range = &state.ranges[0];
        assert_eq!(range.base_index, 6);
        assert_eq!(range.first_time, Some(Duration::from_secs(10)));
        assert_eq!(range.last_time, Some(Duration::from_secs(12)));
        assert_eq!(state.total_bytes, 280);
    }

    #[test]
    fn packet_cache_seek_rejects_target_before_retained_window() {
        let state = single_range_state(
            vec![
                packet_with_time(88, 89, 100),
                packet_with_time(89, 90, 100),
                packet_with_time(90, 91, 100),
            ],
            5,
            7,
        );

        assert_eq!(
            packet_cache_seek_offset(&state, Duration::from_secs(30)),
            None
        );
    }

    #[test]
    fn packet_cache_seek_uses_cached_packet_inside_retained_window() {
        let state = single_range_state(
            vec![
                packet_with_time(88, 89, 100),
                packet_with_time(89, 90, 100),
                packet_with_time(90, 91, 100),
            ],
            5,
            7,
        );

        assert_eq!(
            packet_cache_seek_offset(&state, Duration::from_millis(89_500)),
            Some((0, 1)),
        );
    }

    #[test]
    fn packet_cache_seek_rejects_retained_non_current_range() {
        let mut state = single_range_state(
            vec![packet_with_time(10, 11, 100), packet_with_time(11, 12, 100)],
            0,
            2,
        );
        state.ranges.push(test_range(
            vec![packet_with_time(90, 91, 100), packet_with_time(91, 92, 100)],
            2,
            2,
            1,
        ));
        state.current_range = 1;
        state.total_bytes = 400;

        assert_eq!(
            packet_cache_seek_offset(&state, Duration::from_millis(10_500)),
            None,
        );
    }

    #[test]
    fn packet_cache_prune_drops_old_non_current_ranges_over_budget() {
        let mut state = single_range_state(
            vec![packet_with_time(10, 11, 100), packet_with_time(11, 12, 100)],
            0,
            2,
        );
        state.ranges[0].last_used = 1;
        state.ranges.push(test_range(
            vec![packet_with_time(90, 91, 100), packet_with_time(91, 92, 100)],
            2,
            2,
            2,
        ));
        state.current_range = 1;
        state.total_bytes = 400;

        prune_packet_cache(
            &mut state,
            &PacketCacheOptions::new(150, 50, Duration::from_secs(10)),
        );

        assert_eq!(state.ranges.len(), 1);
        assert_eq!(
            packet_cache_seekable_ranges(&state),
            vec![PacketCacheSeekableRange {
                start: Duration::from_secs(90),
                end: Duration::from_secs(92),
            }]
        );
        assert_eq!(state.total_bytes, 200);
    }

    #[test]
    fn packet_cache_seekable_ranges_only_expose_the_current_range() {
        let mut state = single_range_state(
            vec![packet_with_time(10, 11, 100), packet_with_time(11, 12, 100)],
            0,
            2,
        );
        state.ranges.push(test_range(
            vec![packet_with_time(90, 91, 100), packet_with_time(91, 92, 100)],
            2,
            2,
            1,
        ));

        let ranges = packet_cache_seekable_ranges(&state);
        assert_eq!(
            ranges,
            vec![PacketCacheSeekableRange {
                start: Duration::from_secs(10),
                end: Duration::from_secs(12),
            }]
        );

        state.current_range = 1;
        assert_eq!(
            packet_cache_seekable_ranges(&state),
            vec![PacketCacheSeekableRange {
                start: Duration::from_secs(90),
                end: Duration::from_secs(92),
            }]
        );
    }

    #[test]
    fn packet_cache_seekable_ranges_do_not_expand_into_retained_overlaps() {
        let mut state = single_range_state(
            vec![packet_with_time(10, 11, 100), packet_with_time(11, 13, 100)],
            0,
            2,
        );
        state.ranges.push(test_range(
            vec![packet_with_time(12, 14, 100), packet_with_time(14, 15, 100)],
            2,
            2,
            1,
        ));

        let ranges = packet_cache_seekable_ranges(&state);
        assert_eq!(
            ranges,
            vec![PacketCacheSeekableRange {
                start: Duration::from_secs(10),
                end: Duration::from_secs(13),
            }]
        );
    }

    #[test]
    fn packet_cache_hysteresis_waits_for_lower_watermark() {
        let mut state = single_range_state(
            vec![packet_with_time(10, 11, 80), packet_with_time(11, 12, 30)],
            0,
            0,
        );
        let options = PacketCacheOptions::new(100, 0, Duration::from_secs(10));

        update_read_hysteresis(&mut state, &options, 110, Some(Duration::from_secs(2)));
        assert!(state.read_hysteresis);
        update_read_hysteresis(&mut state, &options, 90, Some(Duration::from_secs(2)));
        assert!(state.read_hysteresis);
        update_read_hysteresis(&mut state, &options, 70, Some(Duration::from_secs(2)));
        assert!(!state.read_hysteresis);
    }

    #[test]
    fn packet_cache_seek_completion_tracks_matching_epoch() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        state.epoch = 7;
        let shared = SharedPacketCache {
            disk_cache: None,
            disk_cache_error: None,
            state: Mutex::new(state),
            changed: Condvar::new(),
        };

        complete_packet_cache_seek(&shared, 6, Ok(()));
        assert_eq!(shared.state.lock().unwrap().seek_completed_epoch, 0);

        complete_packet_cache_seek(&shared, 7, Ok(()));
        let state = shared.state.lock().unwrap();
        assert_eq!(state.seek_completed_epoch, 7);
        assert!(state.error.is_none());
    }

    #[test]
    fn packet_cache_seek_completion_preserves_seek_error() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        state.epoch = 3;
        let shared = SharedPacketCache {
            disk_cache: None,
            disk_cache_error: None,
            state: Mutex::new(state),
            changed: Condvar::new(),
        };

        complete_packet_cache_seek(
            &shared,
            3,
            Err(AudioError::InvalidData("seek failed".to_string())),
        );
        let state = shared.state.lock().unwrap();
        assert_eq!(state.seek_completed_epoch, 3);
        assert!(state.error.is_some());
        assert!(state.read_failed);
    }

    #[test]
    fn packet_cache_read_error_latches_worker_and_rejects_cached_seek() {
        let mut state = single_range_state(
            vec![packet_with_time(10, 11, 100), packet_with_time(11, 12, 100)],
            0,
            0,
        );
        state.error = Some(AudioError::InvalidData("read failed".to_string()));
        state.read_failed = true;
        let options = PacketCacheOptions::new(1_000, 0, Duration::from_secs(10));

        assert!(!packet_cache_worker_can_read(&state, &options));
        assert_eq!(
            packet_cache_seek_offset(&state, Duration::from_millis(10_500)),
            None
        );

        let _ = state.error.take();
        assert!(!packet_cache_worker_can_read(&state, &options));
    }

    #[test]
    fn interrupted_demux_must_reposition_before_appending_to_cache() {
        let state = single_range_state(
            vec![packet_with_time(10, 11, 100), packet_with_time(11, 12, 100)],
            0,
            0,
        );
        let shared = SharedPacketCache {
            disk_cache: None,
            disk_cache_error: None,
            state: Mutex::new(state),
            changed: Condvar::new(),
        };

        set_packet_cache_error(&shared, 0, AudioError::from_ffmpeg(sys::AVERROR_EXIT));

        let mut state = shared.state.lock().unwrap();
        assert!(state.read_cancelled);
        assert!(!state.read_failed);
        assert!(state.error.is_none());
        assert!(!packet_cache_worker_can_read(
            &state,
            &PacketCacheOptions::new(1_000, 0, Duration::from_secs(10))
        ));
        assert_eq!(
            packet_cache_seek_offset(&state, Duration::from_millis(10_500)),
            Some((0, 0))
        );
        assert!(!apply_cached_seek(
            &mut state,
            Duration::from_millis(10_500)
        ));
        assert!(state.read_cancelled);
        assert!(!state.read_failed);
    }

    #[test]
    fn interrupted_seek_is_reported_without_latching_read_failure() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        state.epoch = 3;
        let shared = SharedPacketCache {
            disk_cache: None,
            disk_cache_error: None,
            state: Mutex::new(state),
            changed: Condvar::new(),
        };

        complete_packet_cache_seek(&shared, 3, Err(AudioError::from_ffmpeg(sys::AVERROR_EXIT)));

        let state = shared.state.lock().unwrap();
        assert_eq!(state.seek_completed_epoch, 3);
        assert!(state.error.is_some());
        assert!(state.read_cancelled);
        assert!(!state.read_failed);
    }

    #[test]
    fn timed_out_packet_cache_seek_invalidates_old_epoch_and_latches_error() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        state.epoch = 4;
        state.pending_seek = Some(30);
        let shared = SharedPacketCache {
            disk_cache: None,
            disk_cache_error: None,
            state: Mutex::new(state),
            changed: Condvar::new(),
        };
        let interrupt = AtomicBool::new(false);

        let mut state = shared.state.lock().unwrap();
        abort_timed_out_packet_cache_seek(&shared, &interrupt, &mut state, 4);

        assert_eq!(state.epoch, 5);
        assert_eq!(state.seek_completed_epoch, 5);
        assert!(state.pending_seek.is_none());
        assert!(state.read_failed);
        assert!(state.read_cancelled);
        assert!(state.error.is_some());
        assert!(interrupt.load(Ordering::Acquire));
    }

    #[test]
    fn packet_cache_seek_timeout_is_configurable() {
        let options = PacketCacheOptions::default().with_seek_timeout(Duration::from_secs(15));
        assert_eq!(options.seek_timeout, Duration::from_secs(15));
    }

    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "current packet-cache range must not be removed")]
    fn removing_current_packet_cache_range_is_a_debug_invariant_violation() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        remove_range(&mut state, 0);
    }

    #[test]
    #[cfg(not(debug_assertions))]
    fn removing_current_packet_cache_range_preserves_it_in_release() {
        let mut state = single_range_state(Vec::new(), 0, 0);
        let bytes = state.total_bytes;
        remove_range(&mut state, 0);
        assert_eq!(state.current_range, 0);
        assert_eq!(state.ranges.len(), 1);
        assert_eq!(state.total_bytes, bytes);
    }
}

#[cfg(test)]
mod disk_tests {
    use super::*;

    #[test]
    fn pruning_back_packets_during_disk_read_preserves_the_forward_time() {
        let file = Arc::new(PacketFile::new(None, None).unwrap());
        let packets = (1..=3)
            .map(|seconds| {
                let raw = unsafe { sys::av_packet_alloc() };
                assert!(!raw.is_null());
                unsafe {
                    assert_eq!(sys::av_new_packet(raw, 16), 0);
                    std::ptr::write_bytes((*raw).data, seconds as u8, 16);
                }
                let mut packet = CachedPacket {
                    packet: raw,
                    disk: None,
                    size: 16,
                    pts: Some(Duration::from_secs(seconds)),
                    end: Some(Duration::from_secs(seconds + 1)),
                };
                packet.offload(&file);
                packet
            })
            .collect();
        let shared = Arc::new(SharedPacketCache {
            state: Mutex::new(super::tests::single_range_state(packets, 0, 1)),
            changed: Condvar::new(),
            disk_cache: Some(file.clone()),
            disk_cache_error: None,
        });
        let mut cache = PacketCache {
            shared: shared.clone(),
            options: PacketCacheOptions::new(1024 * 1024, 0, Duration::from_secs(60)),
            timeline: Timeline::new(sys::AVRational { num: 1, den: 1 }, 0).unwrap(),
            has_returned_packet: false,
            interrupt: Arc::new(AtomicBool::new(false)),
            worker: None,
        };
        let io_lock = file.hold_io_for_test();
        let references = Arc::strong_count(&file);
        let reader = thread::spawn(move || {
            let packet = cache.read_packet().unwrap().unwrap();
            (packet, cache.stats().forward_duration)
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while Arc::strong_count(&file) == references {
            assert!(
                Instant::now() < deadline,
                "decoder did not reach the file read"
            );
            thread::sleep(Duration::from_millis(1));
        }
        {
            let mut state = shared
                .state
                .try_lock()
                .expect("file read held the packet queue lock");
            prune_packet_cache_range_back(&mut state, 0, 0);
            assert_eq!(state.ranges[0].base_index, 1);
        }
        drop(io_lock);
        let (_, duration) = reader.join().unwrap();
        assert_eq!(duration, Some(Duration::from_secs(1)));
    }

    #[test]
    fn control_requests_during_disk_materialization_take_priority_over_packets() {
        for cancel in [false, true] {
            let file = Arc::new(PacketFile::new(None, None).unwrap());
            let raw = unsafe { sys::av_packet_alloc() };
            assert!(!raw.is_null());
            unsafe {
                assert_eq!(sys::av_new_packet(raw, 16), 0);
                std::ptr::write_bytes((*raw).data, 37, 16);
            }
            let mut packet = CachedPacket {
                packet: raw,
                disk: None,
                pts: Some(Duration::from_secs(1)),
                end: Some(Duration::from_secs(2)),
                size: 16,
            };
            packet.offload(&file);
            assert!(packet.disk.is_some());
            let shared = Arc::new(SharedPacketCache {
                state: Mutex::new(super::tests::single_range_state(vec![packet], 0, 0)),
                changed: Condvar::new(),
                disk_cache: Some(file.clone()),
                disk_cache_error: None,
            });
            let mut cache = PacketCache {
                shared: shared.clone(),
                options: PacketCacheOptions::default(),
                timeline: Timeline::new(sys::AVRational { num: 1, den: 1 }, 0).unwrap(),
                has_returned_packet: false,
                interrupt: Arc::new(AtomicBool::new(false)),
                worker: None,
            };
            let handle = cache.interrupt_handle();
            let io_lock = file.hold_io_for_test();
            let references = Arc::strong_count(&file);
            let (tx, rx) = std::sync::mpsc::channel();
            let consumer = thread::spawn(move || {
                tx.send(matches!(cache.read_packet(), Err(error) if is_interrupt_error(&error)))
                    .unwrap();
            });
            let deadline = Instant::now() + Duration::from_secs(2);
            while Arc::strong_count(&file) == references {
                assert!(
                    Instant::now() < deadline,
                    "consumer did not start materialization"
                );
                thread::yield_now();
            }
            // 文件锁确保还原未完成，队列锁已释放，控制请求在重新加锁前到达。
            if cancel {
                handle.cancel();
            } else {
                handle.request_seek();
                assert!(!handle.io.load(Ordering::Acquire));
            }
            drop(io_lock);
            assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
            consumer.join().unwrap();
            assert_eq!(shared.state.lock().unwrap().ranges[0].read_index, 0);
        }
    }

    #[test]
    fn offloading_releases_payload_and_side_data_but_restores_them_before_decode() {
        let file = Arc::new(PacketFile::new(None, None).unwrap());
        let raw = unsafe { sys::av_packet_alloc() };
        assert!(!raw.is_null());
        unsafe {
            assert_eq!(sys::av_new_packet(raw, 1024 * 1024), 0);
            std::ptr::write_bytes((*raw).data, 37, (*raw).size as usize);
            let side = sys::av_packet_new_side_data(
                raw,
                sys::AVPacketSideDataType_AV_PKT_DATA_SKIP_SAMPLES,
                10,
            );
            assert!(!side.is_null());
            std::ptr::write_bytes(side, 0, 10);
            *side = 3;
            (*raw).pts = 44100;
            (*raw).duration = 4096;
        }
        let mut packet = CachedPacket {
            packet: raw,
            disk: None,
            pts: Some(Duration::from_secs(1)),
            end: Some(Duration::from_secs(2)),
            size: 1024 * 1024,
        };
        packet.offload(&file);
        assert!(packet.disk.is_some());
        assert!(packet.size < 1024);
        assert!(unsafe {
            (*raw).buf.is_null() && (*raw).data.is_null() && (*raw).side_data.is_null()
        });
        let disk_bytes = file.bytes();
        for _ in 0..3 {
            let restored = packet.clone_packet().unwrap().materialize().unwrap();
            unsafe {
                assert_eq!((*restored.packet).size, 1024 * 1024);
                assert_eq!(*(*restored.packet).data, 37);
                assert_eq!((*restored.packet).pts, 44100);
                assert_eq!((*restored.packet).duration, 4096);
                assert_eq!(*(*(*restored.packet).side_data).data, 3);
            }
        }
        assert_eq!(file.bytes(), disk_bytes);
        drop(packet);
        assert_eq!(
            file.bytes(),
            disk_bytes,
            "pruning metadata must not shrink the append-only file"
        );
    }
}
