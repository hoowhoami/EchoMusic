import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import type { NowPlayingSnapshot } from '../../shared/nowPlaying';
import type { LyricLinePayload } from '../../shared/lyrics';
import { createLyricTimeline, findLyricIndexAtTimeMs } from '@/composables/useLyricTimeline';
import {
  findNextVisibleLyricIndex,
  resolveVisibleLyricIndex,
  type LyricFilterConfig,
} from '@/utils/lyricFilter';

/**
 * 任务栏歌词按本端规则解析主行、下一句预览与当前行结束参照行。
 * 当前时间落在被过滤行上时主行回溯到最近一条可见行；下一句预览跳过所有被过滤行。
 * 结束参照行取当前可见行在原始时间轴上的紧邻下一行（即便它随后会被过滤），
 * 避免把被过滤行占用的播放时长算进当前行的溢出滚动计时。
 */
export const resolveTaskbarLyricRows = (
  lines: LyricLinePayload[],
  timeMs: number,
  filter: LyricFilterConfig,
) => {
  const rawIndex = findLyricIndexAtTimeMs(lines, timeMs);
  const visibleIndex = resolveVisibleLyricIndex(lines, rawIndex, filter);
  const nextVisibleIndex = findNextVisibleLyricIndex(lines, visibleIndex, filter);
  return {
    line: visibleIndex >= 0 ? (lines[visibleIndex] ?? null) : null,
    nextLine: nextVisibleIndex >= 0 ? (lines[nextVisibleIndex] ?? null) : null,
    lineEndLine: visibleIndex >= 0 ? (lines[visibleIndex + 1] ?? null) : null,
  };
};

/** 复用播放时钟，歌词切行与逐字进度均从同一个时间轴派生。 */
export function useTaskbarLyrics() {
  const snapshot = shallowRef<NowPlayingSnapshot | null>(null);
  const timeMs = ref(0);
  const error = ref('');
  const timeline = createLyricTimeline();
  const playback = computed(() => snapshot.value?.playback);
  const lyric = computed(() => {
    const value = snapshot.value?.lyric;
    return value?.trackId === (playback.value?.lyricHash || playback.value?.trackId) ? value : null;
  });
  const rows = computed(() => {
    const value = lyric.value;
    return resolveTaskbarLyricRows(value?.lines ?? [], timeMs.value, {
      enabled: Boolean(value?.filterEnabled),
      pattern: String(value?.filterPattern ?? ''),
    });
  });
  const line = computed(() => rows.value.line);
  const nextLine = computed(() => rows.value.nextLine);
  const lineEndLine = computed(() => rows.value.lineEndLine);
  let frame = 0;
  let alive = true;
  let received = false;
  let dispose: (() => void) | undefined;
  // 逐字样式经 ref→props→computed→:style 全响应式链路更新，高刷屏（120/144Hz）会放大开销，
  // 与 AmllMode 一致把采样节流到 ~30fps，按累计截止时间调度并保留时间余量。
  const SAMPLE_INTERVAL_MS = 1000 / 30;
  let nextSampleTime: number | null = null;
  const sample = () => {
    timeMs.value = timeline.getTimelineMs(playback.value, lyric.value?.timeOffset ?? 0);
  };
  const tick = (timestamp: number) => {
    frame = 0;
    if (nextSampleTime !== null && timestamp + 0.001 < nextSampleTime) {
      frame = requestAnimationFrame(tick);
      return;
    }
    // 长帧只推进截止时间，不突发补算多帧
    const deadline = nextSampleTime ?? timestamp;
    const intervals = Math.max(
      1,
      Math.floor((timestamp - deadline + 0.001) / SAMPLE_INTERVAL_MS) + 1,
    );
    nextSampleTime = deadline + intervals * SAMPLE_INTERVAL_MS;
    sample();
    if (playback.value?.isPlaying && !document.hidden) frame = requestAnimationFrame(tick);
  };
  const schedule = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    nextSampleTime = null;
    sample();
    if (playback.value?.isPlaying && !document.hidden) frame = requestAnimationFrame(tick);
  };
  watch(snapshot, schedule);
  onMounted(async () => {
    document.addEventListener('visibilitychange', schedule);
    const api = window.electron?.nowPlaying;
    if (!api) {
      error.value = '连接不可用';
      return;
    }
    dispose = api.onSnapshot((value) => {
      received = true;
      snapshot.value = value;
      error.value = '';
    });
    try {
      const value = await api.getSnapshot();
      if (alive && !received) snapshot.value = value;
    } catch {
      if (alive) error.value = '连接失败，请重新打开任务栏歌词';
    }
  });
  onUnmounted(() => {
    alive = false;
    dispose?.();
    if (frame) cancelAnimationFrame(frame);
    document.removeEventListener('visibilitychange', schedule);
  });
  return { snapshot, playback, lyric, line, nextLine, lineEndLine, timeMs, error };
}
