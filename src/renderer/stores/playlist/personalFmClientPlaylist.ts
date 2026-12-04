import type { Song } from '@/models/song';

/**
 * 官方客户端 client_playlist 单曲条目。
 * 字段含义来自 App 的 com.kugou.android.app.personalfm.a.a.e：
 * - A: 来源类别（1=歌单/FM，2=本地音乐等）
 * - T: 加入周数（基准 2018-01-01，每周 604800000ms）
 * - C: 出现在多少个歌单中
 * - f: 标志位（32 = 我喜欢）
 * - s: 来源位
 * - h: 歌曲 hash
 * - m: mixsongid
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
const DEFAULT_LIMIT = 600;
const FAVORITE_FLAG = 32;

const normalizeTimestampMs = (value: number | undefined): number => {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 0;
  // collectTime/cloudAddedAt 可能是秒，lastPlayedAt 是毫秒
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
};

/** App 端周数：ceil((timestamp - 2018-01-01) / 7 天)，小于 0 取 0 */
export const personalFmWeekOf = (timestampMs: number): number => {
  const timestamp = Number(timestampMs);
  if (!Number.isFinite(timestamp)) return 0;
  return Math.max(0, Math.ceil((timestamp - WEEK_BASE_MS) / WEEK_MS));
};

export interface BuildPersonalFmClientPlaylistOptions {
  /** “我喜欢”歌曲；用于 f=32 标志，并补充到列表末尾 */
  favoriteSongs?: readonly Song[];
  /** 当前时间（毫秒），测试可注入 */
  now?: number;
  /** 最多上报条数，官方抓包为 600 */
  limit?: number;
}

const isCustomSong = (song: Song): boolean => Boolean(song.sourceId || song.pluginSource);

/**
 * 从 FM 队列/缓冲和“我喜欢”构造官方 client_playlist。
 * 队列歌优先，随后补充收藏；按 hash 去重，最多 limit 条。
 */
export const buildPersonalFmClientPlaylist = (
  songs: readonly Song[],
  options: BuildPersonalFmClientPlaylistOptions = {},
): PersonalFmClientPlaylistItem[] => {
  const { favoriteSongs = [], now = Date.now(), limit = DEFAULT_LIMIT } = options;
  const favoriteHashes = new Set<string>();
  for (const song of favoriteSongs) {
    const hash = String(song.hash ?? '')
      .trim()
      .toLowerCase();
    if (hash) favoriteHashes.add(hash);
    const originalHash = String(song.originalHash ?? '')
      .trim()
      .toLowerCase();
    if (originalHash) favoriteHashes.add(originalHash);
  }

  const seen = new Set<string>();
  const items: PersonalFmClientPlaylistItem[] = [];
  const append = (song: Song) => {
    if (items.length >= limit) return;
    if (isCustomSong(song)) return;

    const hash = String(song.hash ?? '')
      .trim()
      .toLowerCase();
    if (!hash || seen.has(hash)) return;
    seen.add(hash);

    const timestamp =
      normalizeTimestampMs(song.collectTime) ||
      normalizeTimestampMs(song.cloudAddedAt) ||
      normalizeTimestampMs(song.lastPlayedAt) ||
      now;
    const mixSongId = Number(song.mixSongId);
    const item: PersonalFmClientPlaylistItem = {
      A: 1,
      T: personalFmWeekOf(timestamp),
      C: 1,
      f: favoriteHashes.has(hash) ? FAVORITE_FLAG : 0,
      h: hash,
      s: 0,
    };
    if (Number.isFinite(mixSongId) && mixSongId > 0) item.m = mixSongId;
    items.push(item);
  };

  for (const song of songs) append(song);
  for (const song of favoriteSongs) append(song);
  return items;
};
