const TRACK_LYRIC_OFFSET_LIMIT_MS = 20_000;
const GLOBAL_LYRIC_OFFSET_LIMIT_MS = 20_000;

const normalizeOffsetMs = (value: unknown, limitMs: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.round(Math.max(-limitMs, Math.min(limitMs, value)));
};

/** Per-track offsets advance lyric time when positive and are limited to ±20 seconds. */
export function normalizeLyricOffsetMs(value: unknown): number {
  return normalizeOffsetMs(value, TRACK_LYRIC_OFFSET_LIMIT_MS);
}

/** Global calibration advances lyric time when positive and is limited to ±20 seconds. */
export function normalizeGlobalLyricOffsetMs(value: unknown): number {
  return normalizeOffsetMs(value, GLOBAL_LYRIC_OFFSET_LIMIT_MS);
}

/**
 * 镜像窗口（桌面壁纸）要落下的两份偏移：单曲微调与全局校准，各自归一，互不换算。
 *
 * 快照按「事实」送，不按「结论」送。曾经只送相加后的有效值，镜像必须减去自己那份全局
 * 校准才能得到单曲偏移；而镜像的全局校准是启动时读的库值，主窗口运行中改过就减错，
 * 壁纸里的歌词被校准两次，这份偏移还会随持久化写回磁盘。两份值分开送，相加只发生一次。
 */
export function mirrorOffsetPair(
  trackOffsetMs: unknown,
  globalOffsetMs: unknown,
): { trackOffsetMs: number; globalOffsetMs: number } {
  return {
    trackOffsetMs: normalizeLyricOffsetMs(trackOffsetMs),
    globalOffsetMs: normalizeGlobalLyricOffsetMs(globalOffsetMs),
  };
}
