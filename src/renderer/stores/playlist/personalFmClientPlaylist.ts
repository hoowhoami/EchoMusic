import type { Song } from '@/models/song';

/**
 * 官方客户端 `/persnfm.service/v2/personal_recommend` 的 client_playlist 单曲条目。
 * 字段含义来自 323 解包 `com.kugou.android.app.personalfm.a.a.e`：
 * - A：来源类别，1=歌单（含“我喜欢”）、2=本地音乐、3=播放历史且完整播放、4=播放历史未完整、5=垃圾桶
 * - T：加入/播放时间所在周数（基准 2018-01-01，每周 604800000ms，向上取整）
 * - C：出现在多少个歌单 / 同一键出现次数
 * - f：标志位，32=在“我喜欢”歌单；播放历史里 1=完整播放过
 * - s：播放入口来源位（见 utils/historySource）
 * - h：歌曲 hash
 * - m：mixsongid（官方新版请求同时携带 h 与 m）
 */
export interface PersonalFmClientPlaylistItem {
  A: number;
  T: number;
  C: number;
  f: number;
  h: string;
  m?: number;
  s: number;
}

const WEEK_MS = 604800000;
// 与 App 端 com.kugou.android.mymusic.d.c(long) 一致：2018-01-01 起算
const WEEK_BASE_MS = 1514736000000;
const FAVORITE_FLAG = 32;
/** 官方 CompleteValue 默认 120 秒：达到该实听时长视为“完整播放” */
const DEFAULT_COMPLETE_LISTEN_MS = 120_000;
/** 官方 CollectLimit 抓包为 600；本地音乐/下载来源本项目没有，故不占额度 */
const DEFAULT_COLLECT_LIMIT = 600;
/** 官方 PlayLimit 默认 500；读取本地播放历史时沿用同一上限，避免两处各写一个数字 */
export const DEFAULT_HISTORY_LIMIT = 500;
/** 官方 GarbageLimit 默认 100 */
const DEFAULT_GARBAGE_LIMIT = 100;
const DEFAULT_TOTAL_LIMIT = 1200;

const normalizeTimestampMs = (value: number | undefined): number => {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 0;
  // collecttime 是秒，lastPlayedAt/removedAt 是毫秒
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
};

/** hash 的统一口径：去空白、转小写。账号画像（personalFmProfile）与这里共用这一份 */
export const normalizeHash = (value: unknown): string =>
  String(value ?? '')
    .trim()
    .toLowerCase();

const normalizeMixSongId = (value: number | string | undefined): number => {
  const mixSongId = Number(value);
  return Number.isFinite(mixSongId) && mixSongId > 0 ? Math.floor(mixSongId) : 0;
};

/** App 端周数：ceil((timestamp - 2018-01-01) / 7 天)，小于 0 取 0 */
export const personalFmWeekOf = (timestampMs: number): number => {
  const timestamp = Number(timestampMs);
  if (!Number.isFinite(timestamp)) return 0;
  return Math.max(0, Math.ceil((timestamp - WEEK_BASE_MS) / WEEK_MS));
};

/** A=1 歌单成员：hash、mixsongid、加入时间（上游 collecttime，秒或毫秒均可） */
export interface PersonalFmCollectTrack {
  hash?: string;
  mixSongId?: number | string;
  collectTime?: number;
}

/** 一个账号歌单；“我喜欢”用 isLiked 标记（官方 f=32 只在这里置位） */
export interface PersonalFmCollectPlaylist {
  listid?: string | number;
  name?: string;
  isLiked?: boolean;
  tracks: readonly PersonalFmCollectTrack[];
}

/** A=3/4 本地播放历史（EchoMusic 每个 song_key 一条，代表最近一次播放） */
export interface PersonalFmHistoryTrack {
  hash?: string;
  mixSongId?: number | string;
  lastPlayedAt?: number;
  /** 本地累计实听时长（毫秒），跨多次播放 */
  listenedMs?: number;
  /** 歌曲时长（毫秒）；未知时完整播放阈值退回 CompleteValue */
  durationMs?: number;
  /** 本地累计播放次数；未知按 1 计 */
  playCount?: number;
  /** 官方来源位（play_history.source） */
  source?: number;
}

/** A=5 私人 FM 垃圾桶 */
export interface PersonalFmGarbageTrack {
  hash?: string;
  mixSongId?: number | string;
  removedAt?: number;
}

export interface BuildPersonalFmClientPlaylistOptions {
  /** 账号歌单成员（缓存）；isLiked 的歌单会被 likedTracks 替换以避免重复计数 */
  playlists?: readonly PersonalFmCollectPlaylist[];
  /** 实时“我喜欢”歌曲；传入后视为一个歌单参与 C 计算，并置 f=32 */
  likedTracks?: readonly PersonalFmCollectTrack[];
  history?: readonly PersonalFmHistoryTrack[];
  garbage?: readonly PersonalFmGarbageTrack[];
  /** 当前时间（毫秒），测试可注入 */
  now?: number;
  /** 完整播放判定阈值（毫秒），默认 120 秒 */
  completeListenMs?: number;
  collectLimit?: number;
  historyLimit?: number;
  garbageLimit?: number;
  totalLimit?: number;
}

type TimedItem = PersonalFmClientPlaylistItem & { timestamp: number };

const sortByTimestampDesc = (items: TimedItem[]): TimedItem[] =>
  items.sort((a, b) => b.timestamp - a.timestamp);

const sliceLimit = (items: TimedItem[], limit: number): TimedItem[] => {
  const safeLimit = Math.max(0, Math.floor(Number(limit) || 0));
  return safeLimit > 0 ? items.slice(0, safeLimit) : [];
};

/**
 * A=1：账号歌单 + “我喜欢”。
 * 官方本地库按 hash+周 去重并累加 C；这里按 hash 合并（同一首歌只上报一次），
 * C 取它在多少个不同歌单中出现，T 取最近一次加入时间所在周。
 */
const buildCollectEntries = (
  options: BuildPersonalFmClientPlaylistOptions,
  now: number,
): TimedItem[] => {
  const playlists = (options.playlists ?? []).filter((playlist) => !playlist.isLiked);
  const cachedLiked = (options.playlists ?? []).find((playlist) => playlist.isLiked);
  const likedSource: PersonalFmCollectPlaylist | undefined =
    options.likedTracks !== undefined
      ? { name: '我喜欢', isLiked: true, tracks: options.likedTracks }
      : cachedLiked;
  const sources = likedSource ? [...playlists, likedSource] : [...playlists];

  const merged = new Map<
    string,
    { timestamp: number; playlistKeys: Set<string>; favorite: boolean; mixSongId: number }
  >();
  sources.forEach((source, index) => {
    const sourceKey = String(source.listid ?? `source:${index}`);
    for (const track of source.tracks) {
      const hash = normalizeHash(track.hash);
      if (!hash) continue;
      const timestamp = normalizeTimestampMs(track.collectTime) || now;
      const mixSongId = normalizeMixSongId(track.mixSongId);
      let entry = merged.get(hash);
      if (!entry) {
        entry = { timestamp, playlistKeys: new Set(), favorite: false, mixSongId };
        merged.set(hash, entry);
      }
      entry.playlistKeys.add(sourceKey);
      if (timestamp > entry.timestamp) entry.timestamp = timestamp;
      if (!entry.mixSongId && mixSongId) entry.mixSongId = mixSongId;
      // 官方 f 位只在“我喜欢”歌单命中时置 32
      if (source.isLiked) entry.favorite = true;
    }
  });

  const items: TimedItem[] = [];
  for (const [hash, entry] of merged) {
    items.push({
      A: 1,
      T: personalFmWeekOf(entry.timestamp),
      C: entry.playlistKeys.size,
      f: entry.favorite ? FAVORITE_FLAG : 0,
      h: hash,
      ...(entry.mixSongId > 0 ? { m: entry.mixSongId } : {}),
      s: 0,
      timestamp: entry.timestamp,
    });
  }
  return sortByTimestampDesc(items);
};

/**
 * A=3/4：本地播放历史。
 * 官方按 hash+A+周 去重并累加 C；EchoMusic 的 play_history 每个 song_key 一条，
 * 这里仍保留同样的去重键，避免同一首歌在极端情况下重复上报。
 */
const buildHistoryEntries = (
  options: BuildPersonalFmClientPlaylistOptions,
  now: number,
): TimedItem[] => {
  const completeListenMs = Math.max(
    0,
    Number(options.completeListenMs ?? DEFAULT_COMPLETE_LISTEN_MS) || 0,
  );
  const merged = new Map<string, TimedItem>();
  for (const track of options.history ?? []) {
    const hash = normalizeHash(track.hash);
    if (!hash) continue;
    const timestamp = normalizeTimestampMs(track.lastPlayedAt) || now;
    const listenedMs = Math.max(0, Number(track.listenedMs) || 0);
    // 近似规则（官方口径无法离线验证）：listenedMs 是跨多次播放的累计值，而官方 CompleteValue
    // 针对的是单次播放，因此按“单次平均实听 = 累计实听 / 播放次数”判定；
    // 阈值再与歌曲时长取小，否则不足 2 分钟的短曲永远只能记成未完整播放。
    const playCount = Math.max(1, Math.floor(Number(track.playCount) || 1));
    const durationMs = Math.max(0, Number(track.durationMs) || 0);
    const threshold = durationMs > 0 ? Math.min(completeListenMs, durationMs) : completeListenMs;
    const complete = listenedMs / playCount >= threshold;
    const A = complete ? 3 : 4;
    const week = personalFmWeekOf(timestamp);
    const key = `${hash}|${A}|${week}`;
    const mixSongId = normalizeMixSongId(track.mixSongId);
    const source = Math.max(0, Math.floor(Number(track.source) || 0));
    const existing = merged.get(key);
    if (existing) {
      existing.C += 1;
      if (timestamp > existing.timestamp) existing.timestamp = timestamp;
      if (!existing.m && mixSongId) existing.m = mixSongId;
      continue;
    }
    merged.set(key, {
      A,
      T: week,
      C: 1,
      f: complete ? 1 : 0,
      h: hash,
      ...(mixSongId > 0 ? { m: mixSongId } : {}),
      s: source,
      timestamp,
    });
  }
  return sortByTimestampDesc([...merged.values()]);
};

/** A=5：私人 FM 垃圾桶；官方每个 hash 只保留最近一次 */
const buildGarbageEntries = (
  options: BuildPersonalFmClientPlaylistOptions,
  now: number,
): TimedItem[] => {
  const merged = new Map<string, TimedItem>();
  for (const track of options.garbage ?? []) {
    const hash = normalizeHash(track.hash);
    if (!hash) continue;
    const timestamp = normalizeTimestampMs(track.removedAt) || now;
    const mixSongId = normalizeMixSongId(track.mixSongId);
    const existing = merged.get(hash);
    if (existing) {
      if (timestamp > existing.timestamp) existing.timestamp = timestamp;
      if (!existing.m && mixSongId) existing.m = mixSongId;
      continue;
    }
    merged.set(hash, {
      A: 5,
      T: personalFmWeekOf(timestamp),
      C: 1,
      f: 0,
      h: hash,
      ...(mixSongId > 0 ? { m: mixSongId } : {}),
      s: 0,
      timestamp,
    });
  }
  return sortByTimestampDesc([...merged.values()]);
};

/**
 * 用用户真实数据构造官方语义的 client_playlist：
 * - A=1 账号歌单（含“我喜欢”，f=32）
 * - A=3/4 本地播放历史（完整/未完整）
 * - A=5 私人 FM 垃圾桶
 * 当前 FM 队列不再参与构造（官方不上传队列本身）。
 */
export const buildPersonalFmClientPlaylist = (
  options: BuildPersonalFmClientPlaylistOptions = {},
): PersonalFmClientPlaylistItem[] => {
  const now = Number(options.now) || Date.now();
  const collectLimit = options.collectLimit ?? DEFAULT_COLLECT_LIMIT;
  const historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
  const garbageLimit = options.garbageLimit ?? DEFAULT_GARBAGE_LIMIT;
  const totalLimit = options.totalLimit ?? DEFAULT_TOTAL_LIMIT;

  const collect = sliceLimit(buildCollectEntries(options, now), collectLimit);
  const history = sliceLimit(buildHistoryEntries(options, now), historyLimit);
  const garbage = sliceLimit(buildGarbageEntries(options, now), garbageLimit);
  // 与官方一致：歌单条目优先，其次播放历史，最后垃圾桶；总量做最后兜底。
  const merged = [...collect, ...history, ...garbage];
  const limited =
    Number.isFinite(totalLimit) && totalLimit > 0 ? merged.slice(0, totalLimit) : merged;
  return limited.map((item) => ({
    A: item.A,
    T: item.T,
    C: item.C,
    f: item.f,
    h: item.h,
    ...(item.m ? { m: item.m } : {}),
    s: item.s,
  }));
};

/** 把 Song[] 转成构造器需要的精简歌单成员；FM 会话启动上报实时“我喜欢”时使用。 */
export const toPersonalFmCollectTracks = (
  songs: readonly Pick<Song, 'hash' | 'mixSongId' | 'collectTime'>[],
): PersonalFmCollectTrack[] =>
  songs.map((song) => ({
    hash: song.hash,
    mixSongId: song.mixSongId,
    collectTime: song.collectTime,
  }));
