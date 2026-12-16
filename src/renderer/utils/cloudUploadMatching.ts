// 云盘上传匹配 / 错误文案规则（对齐 EchoMusicNext CloudUploadService 的评分与提示）。
// 纯函数模块，供 store 与单测直接复用。

export const cloudText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

/** 解析数字（Qt 的 toInteger/toLongLong 语义：非数字按 0 处理） */
export const cloudNumber = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return 0;
    const parsed = Number(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

export interface CloudUploadMatchTarget {
  title: string;
  artist: string;
  duration: number;
}

/** 候选歌手拼接（Next artists()：过滤空名后以 " / " 连接） */
export const joinUploadArtists = (candidate: unknown): string => {
  const record =
    candidate && typeof candidate === 'object' ? (candidate as Record<string, unknown>) : null;
  const list = record && Array.isArray(record.artists) ? record.artists : [];
  const names: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = cloudText((item as Record<string, unknown>).name);
    if (name) names.push(name);
  }
  return names.join(' / ');
};

/** 对齐 Next normalized()：去小写、去括号段、只保留 Unicode 字母与数字 */
export const normalizeUploadMatchText = (value: unknown): string =>
  cloudText(value)
    .toLowerCase()
    .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');

/** 搜索关键词：歌名歌手 / 歌名 / 歌手歌名，压缩空白后去重且跳过空串 */
export const buildUploadKeywords = (target: Pick<CloudUploadMatchTarget, 'title' | 'artist'>) => {
  const keywords: string[] = [];
  const add = (value: string) => {
    const keyword = value.replace(/\s+/g, ' ').trim();
    if (keyword && !keywords.includes(keyword)) keywords.push(keyword);
  };
  add(`${target.title} ${target.artist}`);
  add(target.title);
  add(`${target.artist} ${target.title}`);
  return keywords;
};

interface UploadMatchRank {
  title: number;
  artist: number;
  delta: number;
}

/** 对齐 Next matchRank：缺 hash 或不可接受的候选返回 null */
const matchRank = (
  targetTitle: string,
  targetArtist: string,
  targetDuration: number,
  candidate: unknown,
): UploadMatchRank | null => {
  const record =
    candidate && typeof candidate === 'object' ? (candidate as Record<string, unknown>) : {};
  if (!cloudText(record.hash)) return null;
  const b = normalizeUploadMatchText(cloudText(record.title));
  let title = 0;
  let extra = 0;
  if (targetTitle && b) {
    if (targetTitle === b) {
      title = 1;
    } else if (targetTitle.includes(b) || b.includes(targetTitle)) {
      title = 0.85;
      extra = Math.abs(targetTitle.length - b.length) / Math.min(targetTitle.length, b.length);
    } else {
      const left = new Set(Array.from(targetTitle));
      const right = new Set(Array.from(b));
      let intersection = 0;
      for (const char of left) if (right.has(char)) intersection += 1;
      const union = Math.max(1, left.size + right.size - intersection);
      title = intersection / union;
    }
  }
  const otherArtist = normalizeUploadMatchText(joinUploadArtists(candidate));
  let artist = targetArtist ? 0 : 0.5;
  if (targetArtist && otherArtist) {
    if (targetArtist === otherArtist) artist = 1;
    else if (targetArtist.includes(otherArtist) || otherArtist.includes(targetArtist)) {
      artist = 0.9;
    }
  }
  let durationScore = 0.5;
  let delta = Infinity;
  const candidateDuration = cloudNumber(record.duration_ms);
  if (targetDuration > 0 && candidateDuration > 0) {
    delta = Math.abs(targetDuration - candidateDuration);
    durationScore = delta <= 5000 ? 1 : delta <= 15000 ? 0.5 : 0;
  }
  const total = 0.55 * title + 0.3 * artist + 0.15 * durationScore;
  const acceptable =
    title >= 0.85 && extra <= 0.5 && (total >= 0.72 || (total >= 0.65 && artist >= 0.9));
  if (!acceptable) return null;
  // 粗粒度时长档位只决定是否可接受；歌名与歌手同样匹配时，优先时长差最小的版本，未知时长排最后
  return { title, artist, delta };
};

const isBetterRank = (rank: UploadMatchRank, best: UploadMatchRank): boolean => {
  if (rank.title !== best.title) return rank.title > best.title;
  if (rank.artist !== best.artist) return rank.artist > best.artist;
  return rank.delta < best.delta;
};

/** 对齐 Next CloudUploadService::bestMatch：在候选页中按排名选出最佳可接受项 */
export const bestUploadMatch = <T>(
  target: CloudUploadMatchTarget,
  candidates: readonly T[],
): T | null => {
  const title = normalizeUploadMatchText(target.title);
  const artist = normalizeUploadMatchText(target.artist);
  let best: UploadMatchRank | null = null;
  let result: T | null = null;
  for (const candidate of candidates) {
    const rank = matchRank(title, artist, target.duration, candidate);
    if (!rank) continue;
    if (!best || isBetterRank(rank, best)) {
      best = rank;
      result = candidate;
    }
  }
  return result;
};

export interface CloudApiFailureLike {
  kind?: string;
  code?: number | string | null;
  message?: string;
  retry_after_seconds?: number | string | null;
  challenge?: { event_id?: string };
}

/** 对齐 Next ApiClient::errorMessage：空消息/通用业务失败回落到操作兜底文案，并附带错误码 */
export const cloudApiErrorMessage = (
  error: CloudApiFailureLike | null | undefined,
  fallback: string,
): string => {
  let message = String(error?.message ?? '').trim();
  if (!message || (error?.kind === 'business' && message === '请求失败')) {
    message = String(fallback || '').trim();
  }
  if (!message) return '';
  const code = typeof error?.code === 'number' && Number.isFinite(error.code) ? error.code : null;
  if (code !== null && !message.includes('错误码')) {
    message += `（错误码 ${code}）`;
  }
  return message;
};

/** 对齐 Next retry_after_seconds 截断：0..86400 */
export const clampRetryAfter = (value: unknown): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(86400, Math.max(0, Math.trunc(parsed)));
};
