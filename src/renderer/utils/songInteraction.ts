export interface SongMemoryText {
  date: string;
  text: string;
}

export interface SongMemoryPlay {
  total: number | null;
  duration: number | null;
  text: string;
}

export interface SongMemoryMeet {
  days: number | null;
  text: string;
}

export interface SongMemory {
  name: string;
  cover: string;
  singerName: string;
  firstListen: SongMemoryText | null;
  accumulatePlay: SongMemoryPlay | null;
  firstLike: SongMemoryText | null;
  meetDays: SongMemoryMeet | null;
}

export interface SingerMemory {
  singerId: string;
  name: string;
  avatar: string;
  followDay: number | null;
  listenTotal: number | null;
  listenDuration: number | null;
}

export interface SongInteraction {
  songMemory: SongMemory | null;
  singerMemory: SingerMemory | null;
  listeningCount: number | null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};
const number = (value: unknown): number | null => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
};
const nonnegative = (value: unknown): number | null => {
  const result = number(value);
  return result !== null && result >= 0 ? result : null;
};

/** 业务错误与有效空数据分开处理，不能把失败响应当成没有听歌回忆。 */
const responseData = (value: unknown): Record<string, unknown> => {
  const payload = record(value);
  const code = payload?.errcode ?? payload?.error_code ?? payload?.err_code;
  if (!payload || Number(payload.status) !== 1 || (code != null && Number(code) !== 0)) {
    throw new Error('歌曲互动数据加载失败');
  }
  return record(payload.data) ?? {};
};

const memoryText = (value: unknown): SongMemoryText | null => {
  const source = record(value);
  if (!source) return null;
  const date = text(source.date);
  const phrase = text(source.text);
  return date || phrase ? { date, text: phrase } : null;
};

const memoryPlay = (value: unknown): SongMemoryPlay | null => {
  const source = record(value);
  if (!source) return null;
  const total = nonnegative(source.total);
  const duration = nonnegative(source.duration);
  const phrase = text(source.text);
  return total !== null || duration !== null || phrase ? { total, duration, text: phrase } : null;
};

const memoryMeet = (value: unknown): SongMemoryMeet | null => {
  const source = record(value);
  if (!source) return null;
  const days = nonnegative(source.days);
  const phrase = text(source.text);
  return days !== null || phrase ? { days, text: phrase } : null;
};

export const parseSongInteraction = (payload: unknown): SongInteraction => {
  const data = responseData(payload);

  const songRaw = record(data.song_memory);
  const songInfo = record(songRaw?.song_info);
  const songName = text(songInfo?.name);
  const songCover = text(songInfo?.cover);
  const songSingerName = text(songInfo?.singer_name);
  const firstListen = memoryText(songRaw?.first_listen);
  const accumulatePlay = memoryPlay(songRaw?.accumulate_play);
  const firstLike = memoryText(songRaw?.first_like);
  const meetDays = memoryMeet(songRaw?.meet_days);
  // 只保留接口实际返回的个人记录或歌曲信息，未登录时 song_memory 为空不再生成空卡片。
  const hasSongMemory = Boolean(
    songName ||
    songCover ||
    songSingerName ||
    firstListen ||
    accumulatePlay ||
    firstLike ||
    meetDays,
  );
  const songMemory: SongMemory | null = hasSongMemory
    ? {
        name: songName,
        cover: songCover,
        singerName: songSingerName,
        firstListen,
        accumulatePlay,
        firstLike,
        meetDays,
      }
    : null;

  const singerRaw = record(data.singer_memory);
  const singerInfo = record(singerRaw?.singer_info);
  const singerId = text(singerInfo?.singer_id);
  const singerName = text(singerInfo?.name);
  const singerAvatar = text(singerInfo?.avatar);
  const listenTotal = nonnegative(singerRaw?.listen_total);
  const listenDuration = nonnegative(singerRaw?.listen_duration);
  const hasSingerMemory = Boolean(
    singerId || singerName || singerAvatar || listenTotal !== null || listenDuration !== null,
  );
  const singerMemory: SingerMemory | null = hasSingerMemory
    ? {
        singerId,
        name: singerName,
        avatar: singerAvatar,
        followDay: nonnegative(singerRaw?.follow_day),
        listenTotal,
        listenDuration,
      }
    : null;

  // 实时在听人数按当前歌曲匹配，缺少混音 ID 时取第一条；接口关闭展示时不显示旧人数。
  let listeningCount: number | null = null;
  if (number(data.realtime_show) !== 0) {
    const realtime = record(data.realtime);
    const counts = list(realtime?.count_result)
      .map((item) => record(item))
      .filter((item): item is Record<string, unknown> => Boolean(item));
    const mixSongId = text(songInfo?.mixsongid);
    const hit = counts.find((item) => mixSongId && text(item.mixsongid) === mixSongId) ?? counts[0];
    const count = hit ? nonnegative(hit.count) : null;
    listeningCount = count !== null && count > 0 ? count : null;
  }

  return { songMemory, singerMemory, listeningCount };
};

export const formatSongInteractionNumber = (value: number | null): string =>
  value === null ? '—' : Math.round(value).toLocaleString('zh-CN');

/** 听歌时长接口单位为秒，展示时按分钟四舍五入（与客户端展示口径一致），非零秒数至少记 1 分钟。 */
export const songInteractionMinutes = (seconds: number | null): number | null =>
  seconds === null ? null : seconds <= 0 ? 0 : Math.max(1, Math.round(seconds / 60));
