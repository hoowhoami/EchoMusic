import { useLyricStore } from '@/stores/lyric';
import { useSettingStore } from '@/stores/setting';
import { isLyricLineFiltered } from '@/utils/lyricFilter';
import { resolveLyricSnapTargetMs } from '@/utils/lyricSnap';

export interface LyricSeekSnapResult {
  /** 吸附后的目标时间（秒） */
  time: number;
  /** 命中的歌词行索引 */
  row: number;
}

/**
 * 进度条歌词吸附：读取设置、当前歌词行与过滤配置，把任意播放时间换算成
 * 吸附后的歌词句首。规则与 EchoMusicNext 的 snapIndexAt / singingStartAt 一致，
 * 供播放栏进度条与歌词页底栏进度条共用。
 */
export function useLyricSeekSnap(getDuration: () => number) {
  const lyricStore = useLyricStore();
  const settingStore = useSettingStore();

  const enabled = () => Boolean(settingStore.lyricSnapToLyric);

  const resolveSnap = (timeSeconds: number): LyricSeekSnapResult | null => {
    if (!enabled()) return null;
    const durationMs = Math.round(Number(getDuration()) * 1000);
    if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
    const positionMs = Math.round(Number(timeSeconds) * 1000);
    if (!Number.isFinite(positionMs)) return null;
    const filterEnabled = Boolean(settingStore.lyricFilterEnabled);
    const filter = {
      enabled: filterEnabled,
      pattern: String(settingStore.lyricFilterPattern ?? ''),
    };
    const target = resolveLyricSnapTargetMs(lyricStore.displayLines, positionMs, durationMs, {
      key: `${filterEnabled ? '1' : '0'}\u0000${filterEnabled ? filter.pattern : ''}`,
      isFiltered: (line) => isLyricLineFiltered(line, filter),
    });
    if (!target) return null;
    return { time: target.timeMs / 1000, row: target.row };
  };

  return { enabled, resolveSnap };
}
