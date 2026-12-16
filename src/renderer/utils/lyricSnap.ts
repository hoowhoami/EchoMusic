/**
 * 进度条歌词吸附的纯计算规则，与 EchoMusicNext 的 LyricModel::snapIndexAt 保持一致：
 * 距下一句 2.5 秒内对齐下一句句首，否则回到当前句首，最多回退 10 秒。
 *
 * 起唱时间只取歌词原始时间（优先首字时间，其次行时间），不使用播放界面的
 * 全局 / 单曲歌词偏移——与 Next 的 singingStartAt 口径一致，避免偏移改变 seek 落点。
 */

export const LYRIC_SNAP_LEAD_MS = 2500;
export const LYRIC_SNAP_REPLAY_MS = 10000;

export type LyricSnapLine = {
  time: number;
  text: string;
  characters?: ReadonlyArray<{ startTime?: number }> | null;
};

export type LyricSnapOnset = {
  timeMs: number;
  index: number;
};

export type LyricSnapFilter = {
  /** 过滤配置的签名，用作 onset 表缓存键；配置变化时重建。 */
  key: string;
  isFiltered: (line: LyricSnapLine) => boolean;
};

export type LyricSnapTarget = {
  /** 命中的歌词行索引 */
  row: number;
  /** 目标句首的原始时间（毫秒） */
  timeMs: number;
};

/** 歌词行起唱时间（毫秒）：优先首字时间，缺省回落到行时间。 */
export const readLyricSingingStartMs = (line: LyricSnapLine): number => {
  const firstCharStart = line.characters?.[0]?.startTime;
  if (typeof firstCharStart === 'number' && Number.isFinite(firstCharStart)) return firstCharStart;
  return Math.round((Number(line.time) || 0) * 1000);
};

// onset 表按歌词数组引用与过滤签名缓存：拖动进度时每帧都要查询，
// 不能每次都重新遍历并排序整份歌词。数组被替换（切歌 / 解析 / 简繁转换）时旧缓存随 WeakMap 回收。
const onsetCache = new WeakMap<readonly LyricSnapLine[], Map<string, readonly LyricSnapOnset[]>>();
const ONSET_CACHE_KEYS_PER_LINES = 8;

const buildLyricOnsets = (
  lines: readonly LyricSnapLine[],
  filter?: LyricSnapFilter,
): LyricSnapOnset[] => {
  const onsets: LyricSnapOnset[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || !String(line.text ?? '').trim()) continue;
    if (filter?.isFiltered(line)) continue;
    const timeMs = readLyricSingingStartMs(line);
    if (!Number.isFinite(timeMs)) continue;
    onsets.push({ timeMs, index });
  }
  // 逐字起唱时间可能和展示顺序不同，按时间排序；同一时间保持行序稳定。
  onsets.sort((a, b) => a.timeMs - b.timeMs || a.index - b.index);
  return onsets;
};

const getLyricOnsets = (
  lines: readonly LyricSnapLine[],
  filter?: LyricSnapFilter,
): readonly LyricSnapOnset[] => {
  if (!lines.length) return [];
  const key = filter?.key ?? '';
  let byKey = onsetCache.get(lines);
  if (!byKey) {
    byKey = new Map();
    onsetCache.set(lines, byKey);
  }
  const cached = byKey.get(key);
  if (cached) return cached;
  const onsets = buildLyricOnsets(lines, filter);
  if (byKey.size >= ONSET_CACHE_KEYS_PER_LINES) byKey.clear();
  byKey.set(key, onsets);
  return onsets;
};

/**
 * 计算进度调整时的吸附目标行；返回 -1 表示不吸附。
 * 规则与 Next 一致：不处理时间轴缺失 / 边界位置，优先吸附 2.5 秒内即将到来的下一句，
 * 否则回退到 10 秒内的当前句首。
 */
export const findLyricSnapIndexAtTimeMs = (
  lines: readonly LyricSnapLine[],
  positionMs: number,
  durationMs: number,
  filter?: LyricSnapFilter,
): number => {
  if (!lines.length || !Number.isFinite(positionMs) || !Number.isFinite(durationMs)) return -1;
  if (positionMs <= 0 || positionMs >= durationMs) return -1;
  const onsets = getLyricOnsets(lines, filter);
  if (!onsets.length) return -1;

  // lower_bound：第一条起唱时间不早于当前位置的歌词。
  let low = 0;
  let high = onsets.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (onsets[mid]!.timeMs < positionMs) low = mid + 1;
    else high = mid;
  }

  const next = low < onsets.length ? onsets[low] : null;
  if (next && next.timeMs < durationMs && next.timeMs - positionMs <= LYRIC_SNAP_LEAD_MS) {
    return next.index;
  }
  if (low === 0) return -1;
  const current = onsets[low - 1];
  if (!current) return -1;
  return positionMs - current.timeMs <= LYRIC_SNAP_REPLAY_MS ? current.index : -1;
};

/** 返回吸附目标行与该句首的原始时间（毫秒）；无可吸附目标时返回 null。 */
export const resolveLyricSnapTargetMs = (
  lines: readonly LyricSnapLine[],
  positionMs: number,
  durationMs: number,
  filter?: LyricSnapFilter,
): LyricSnapTarget | null => {
  const row = findLyricSnapIndexAtTimeMs(lines, positionMs, durationMs, filter);
  if (row < 0) return null;
  const timeMs = readLyricSingingStartMs(lines[row]!);
  if (!Number.isFinite(timeMs)) return null;
  return { row, timeMs };
};
