import type { AbLoopSnapshot } from '../../../shared/abLoop';

export interface AbLoopHost {
  /** 当前曲目时长（毫秒），与 Next PlaybackService::durationMs 同口径。 */
  getDurationMs: () => number;
  /** 共享时钟投影后的当前位置（毫秒）。 */
  getPositionMs: () => number;
  /** 尚未确认的 seek 目标（毫秒）；为空时按投影位置打点。 */
  getSeekCheckpointMs?: () => number | null;
  /** 当前曲目是否具备 AB 循环能力（有曲目、非直播、可 seek、非远程投放）。 */
  isSupported: () => boolean;
  isLoading: () => boolean;
  hasError: () => boolean;
  isPlaying: () => boolean;
  /** 时钟是否正在推进（排除加载、定位、缓冲与卡死恢复）。 */
  isAdvancing: () => boolean;
  getPlaybackRate: () => number;
  isSeeking: () => boolean;
  /** 结束位置到达 EOF 时是否仍应继续播放（对齐 Next m_autoplay）。 */
  isAutoplay: () => boolean;
  seek: (positionMs: number) => void;
  play: () => void;
  onChanged?: (snapshot: AbLoopSnapshot) => void;
  setTimeout?: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface AbLoopController {
  configure: (startMs: number, endMs: number, enabled: boolean) => boolean;
  mark: (end: boolean) => void;
  reset: () => void;
  refresh: () => void;
  schedule: () => void;
  restartAtEnd: () => boolean;
  dispose: () => void;
}

const MAX_SCHEDULE_HORIZON_MS = 1000;

/**
 * AB 循环控制器，按 EchoMusicNext PlaybackAbLoop 的交互与边界语义复刻：
 * - 每首曲目一条区间，-1 表示未设置，0 是合法时间点；
 * - 开启时若区间变化或当前位置越界，立即从 A 点开始新一轮；
 * - 只有距 B 点不超过 1 秒才挂精确定时器，常规时钟回报会不断重排；
 * - 到达物理结尾由 restartAtEnd 接管，不切歌也不结束播放。
 */
export const createAbLoopController = (
  state: AbLoopSnapshot,
  host: AbLoopHost,
): AbLoopController => {
  const scheduleTimer =
    host.setTimeout ?? ((handler, delay) => globalThis.setTimeout(handler, delay));
  const cancelTimer =
    host.clearTimeout ??
    ((timer) => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>));
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  const stopTimer = () => {
    if (deadlineTimer !== null) {
      cancelTimer(deadlineTimer);
      deadlineTimer = null;
    }
  };

  const emitChanged = () => {
    host.onChanged?.({ ...state });
  };

  const durationMs = () => Math.max(0, Math.round(host.getDurationMs()));

  const apply = (startMs: number, endMs: number, enabled: boolean) => {
    if (state.startMs === startMs && state.endMs === endMs && state.enabled === enabled) return;
    const toggled = state.enabled !== enabled;
    state.startMs = startMs;
    state.endMs = endMs;
    state.enabled = enabled;
    // 开启后从 A 点开始一次干净的循环；暂停状态保持不变。
    const position = host.getPositionMs();
    if (enabled && (toggled || position < startMs || position >= endMs)) {
      host.seek(startMs);
    }
    schedule();
    emitChanged();
  };

  const reset = () => {
    apply(-1, -1, false);
  };

  const configure = (startMs: number, endMs: number, enabled: boolean) => {
    if (!state.available) return false;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
    const start = Math.round(startMs);
    const end = Math.round(endMs);
    const duration = durationMs();
    if (
      start < -1 ||
      end < -1 ||
      start >= duration ||
      end > duration ||
      (enabled && (start < 0 || end <= start))
    ) {
      return false;
    }
    apply(start, end, enabled);
    return true;
  };

  const mark = (end: boolean) => {
    if (!state.available) return;
    // 刚松开的进度条即使解码器尚未确认 seek，也已经拥有吸附后的目标位置；微调时间不做二次吸附。
    const checkpoint = host.getSeekCheckpointMs?.() ?? null;
    const position =
      checkpoint !== null && checkpoint >= 0 ? checkpoint : Math.round(host.getPositionMs());
    const start = end ? state.startMs : position;
    const endMs = end ? position : state.endMs;
    configure(start, endMs, state.enabled && start >= 0 && endMs > start);
  };

  const schedule = () => {
    stopTimer();
    if (!state.enabled || !state.available || !host.isPlaying() || !host.isAdvancing()) return;
    const rate = host.getPlaybackRate();
    const speed = Number.isFinite(rate) && rate > 0 ? rate : 1;
    const delay = (state.endMs - host.getPositionMs()) / speed;
    if (delay <= MAX_SCHEDULE_HORIZON_MS) {
      deadlineTimer = scheduleTimer(
        () => {
          deadlineTimer = null;
          if (!state.enabled || !state.available || !host.isPlaying() || !host.isAdvancing())
            return;
          if (host.getPositionMs() >= state.endMs) {
            host.seek(state.startMs);
          } else {
            schedule();
          }
        },
        Math.max(0, Math.ceil(delay)),
      );
    }
  };

  const refresh = () => {
    const supported = host.isSupported();
    const duration = durationMs();
    // 恢复已加载的解码器会短暂处于加载等待，区间与 seek 能力在此期间仍然有效。
    const ready = supported && duration > 0 && !host.isLoading() && !host.hasError();
    const updated = state.available !== ready;
    state.available = ready;
    if (
      (!supported || (ready && (state.startMs >= duration || state.endMs > duration))) &&
      (state.startMs >= 0 || state.endMs >= 0)
    ) {
      reset();
      return;
    }
    if (updated) {
      schedule();
      emitChanged();
    }
  };

  const restartAtEnd = () => {
    if (!state.enabled || !state.available || !host.isAutoplay()) return false;
    if (!host.isSeeking()) host.seek(state.startMs);
    host.play();
    return true;
  };

  const dispose = () => {
    stopTimer();
  };

  return { configure, mark, reset, refresh, schedule, restartAtEnd, dispose };
};
