import type { Song, SongArtist, SongRelateGood } from '@/models/song';
import { resolveSongId } from '../../shared/historyStats';

/**
 * 云端播放历史 / 听歌排行与本机历史合并相关的纯函数。
 *
 * 协议对齐 EchoMusicNext `crates/echo-api/src/module/youth_*` 与
 * `HistoryOnlineSource.cpp` / `HistoryRecentSource.cpp`：
 * - 云端历史行：{ mxid, ot(秒), pc, op, info }
 * - 听歌排行行：{ album_audio_id, id, name, singername, album_name, hash, image, duration, listen_count, ... }
 * - 墓碑（op=0）不是收听记录，只负责移除同账号的云端条目。
 */

type UnknownRecord = Record<string, unknown>;

const toRecord = (value: unknown): UnknownRecord | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : null;

const readText = (value: unknown, fallback = ''): string => {
  if (value === undefined || value === null) return fallback;
  return String(value);
};

const pickText = (...values: unknown[]): string => {
  for (const value of values) {
    const text = readText(value).trim();
    if (text) return text;
  }
  return '';
};

const parseInteger = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : undefined;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

const parseNonNegative = (value: unknown): number | undefined => {
  const parsed = parseInteger(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
};

const normalizeCoverUrl = (value: unknown, size = 400): string => {
  let cover = readText(value).trim();
  if (!cover) return '';
  if (cover.startsWith('//')) cover = `https:${cover}`;
  cover = cover.replace('http://', 'https://');
  if (cover.includes('{size}')) cover = cover.replaceAll('{size}', String(size));
  return cover.replace('c1.kgimg.com', 'imge.kugou.com');
};

const normalizeDisplayText = (raw: string): string =>
  raw.replaceAll('_', ' ').replace(/\s+/g, ' ').trim();

const pickMessage = (body: UnknownRecord | null): string => {
  if (!body) return '';
  const candidates = [
    body.error_message,
    body.err_message,
    body.error,
    body.message,
    body.msg,
    body.errmsg,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
};

/**
 * 解析业务成功响应并返回 data。上游业务失败（status=0 / error_code 非 0）一律抛出错误。
 */
const readCloudData = (body: unknown, fallback: string): UnknownRecord => {
  const record = toRecord(body);
  if (!record) throw new Error(fallback);
  if (parseInteger(record.status) === 0) {
    throw new Error(pickMessage(record) || fallback);
  }
  const code = parseInteger(record.error_code ?? record.err_code ?? record.errcode);
  if (code !== undefined && code !== 0) {
    throw new Error(pickMessage(record) || fallback);
  }
  const data = toRecord(record.data);
  if (!data) throw new Error(fallback);
  return data;
};

/** 从请求异常中提取可展示给用户的错误文案（对齐 ApiClient::errorMessage）。 */
export const extractCloudErrorMessage = (error: unknown, fallback: string): string => {
  const err = error as { message?: unknown; response?: { body?: unknown }; body?: unknown } | null;
  const body = toRecord(err?.response?.body) ?? toRecord(err?.body);
  const message = pickMessage(body);
  if (message) return message;
  const errorMessage = typeof err?.message === 'string' ? err.message.trim() : '';
  // 请求封装对 HTTP 非 2xx 统一抛出 "API Error: xxx"，没有业务文案时退回调用方兜底文案
  if (errorMessage && !/^API Error:\s*\d+$/.test(errorMessage)) return errorMessage;
  return fallback;
};

const normalizeUploadId = (value: unknown): number => {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) return 0;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }
  const record = toRecord(value);
  if (!record) return 0;
  for (const key of ['mxid', 'mixid', 'mix_song_id', 'album_audio_id', 'audio_id', 'id']) {
    const id = normalizeUploadId(record[key]);
    if (id > 0) return id;
  }
  return 0;
};

const isUploadResultFailure = (record: UnknownRecord): boolean => {
  if (record.success === false || record.ok === false || record.accepted === false) return true;
  if (record.success === true || record.ok === true || record.accepted === true) return false;
  const code = parseInteger(record.error_code ?? record.err_code ?? record.errcode ?? record.code);
  if (code !== undefined && code !== 0) return true;
  for (const key of ['result', 'status']) {
    const value = parseInteger(record[key]);
    if (value === undefined) continue;
    if (value === 0 || value >= 400) return true;
    if (value === 1 || value === 200) return false;
  }
  const message = record.error ?? record.errmsg ?? record.error_message ?? record.err_message;
  if (typeof message === 'string' && message.trim() && message.trim() !== '0') return true;
  return false;
};

/**
 * 校验概念版听歌历史上传（新增/删除共用同一日志接口）的逐条接受结果。
 * 上游整体成功不代表每条都生效：必须确认请求的 mxid 均出现在 uploaded_mix_ids，
 * 或出现在 upload_result 且未被标记失败；无法确认时同样视为失败，避免误删本机记录。
 */
export const assertYouthHistoryUploadAccepted = (
  response: unknown,
  expectedIds: Array<number | string>,
  fallback: string,
): void => {
  const body = toRecord(response);
  if (!body) throw new Error(fallback);
  const status = parseInteger(body.status);
  const code = parseInteger(body.error_code ?? body.err_code ?? body.errcode);
  if (
    (status !== undefined && status !== 1 && status !== 200) ||
    (code !== undefined && code !== 0)
  ) {
    throw new Error(pickMessage(body) || fallback);
  }
  const requested = [
    ...new Set(
      expectedIds
        .map((id) => Math.trunc(Number(id)))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];
  if (!requested.length) return;
  const data = toRecord(body.data) ?? body;
  const uploaded = Array.isArray(data.uploaded_mix_ids) ? data.uploaded_mix_ids : null;
  const results = Array.isArray(data.upload_result) ? data.upload_result : null;
  if (!uploaded && !results) throw new Error(fallback);
  const accepted = new Set<number>();
  const failed = new Map<number, string>();
  for (const raw of uploaded ?? []) {
    const id = normalizeUploadId(raw);
    if (id > 0) accepted.add(id);
  }
  for (const raw of results ?? []) {
    const record = toRecord(raw);
    if (!record) {
      const id = normalizeUploadId(raw);
      if (id > 0) accepted.add(id);
      continue;
    }
    const id = normalizeUploadId(record);
    if (isUploadResultFailure(record)) {
      if (id > 0) {
        failed.set(id, pickMessage(record) || fallback);
        accepted.delete(id);
      }
      continue;
    }
    if (id > 0 && !failed.has(id)) accepted.add(id);
  }
  const missing = requested.filter((id) => !accepted.has(id) || failed.has(id));
  if (missing.length) {
    const message = missing.map((id) => failed.get(id)).find(Boolean) || fallback;
    throw new Error(message);
  }
};

const buildRelateGoods = (...sources: UnknownRecord[]): SongRelateGood[] => {
  const goods: SongRelateGood[] = [];
  const push = (good: SongRelateGood) => {
    if (!good.hash && !good.quality && good.level === undefined) return;
    goods.push(good);
  };
  for (const source of sources) {
    const rawGoods = Array.isArray(source.relate_goods)
      ? source.relate_goods
      : Array.isArray(source.relateGoods)
        ? source.relateGoods
        : [];
    for (const raw of rawGoods) {
      const item = toRecord(raw);
      if (!item) continue;
      const hash = pickText(item.hash, item.Hash, item.file_hash, item.fileHash);
      const quality = pickText(item.quality, item.Quality, item.q);
      const level = parseNonNegative(item.level ?? item.quality_level ?? item.qualityLevel);
      push({
        ...(hash ? { hash } : {}),
        ...(quality ? { quality } : {}),
        ...(level !== undefined ? { level } : {}),
      });
    }
    const pushQuality = (hashValue: unknown, quality: string) => {
      const hash = readText(hashValue).trim();
      if (hash) goods.push({ hash, quality });
    };
    pushQuality(source.hash_128, '128');
    pushQuality(source.hash_320, '320');
    pushQuality(source.hash_sq ?? source.hash_flac, 'flac');
    pushQuality(source.hash_high, 'high');
  }
  return goods;
};

const buildArtists = (raw: UnknownRecord, singerName: string): SongArtist[] => {
  const artists: SongArtist[] = [];
  const singerinfo = Array.isArray(raw.singerinfo) ? raw.singerinfo : [];
  for (const item of singerinfo) {
    const record = toRecord(item);
    if (!record) continue;
    const name = pickText(record.name, record.author_name, record.singername);
    if (!name) continue;
    const id = record.id ?? record.artist_id ?? record.singerid;
    const pic = normalizeCoverUrl(pickText(record.pic, record.avatar, record.img));
    artists.push({
      ...(id !== undefined && id !== null && String(id) !== '' ? { id: String(id) } : {}),
      name,
      ...(pic ? { pic } : {}),
    });
  }
  if (artists.length === 0 && singerName) artists.push({ name: singerName });
  return artists;
};

/** 将云同步历史行里的 `info` 规整为可播放的 Song。 */
export const mapCloudHistorySong = (id: string, rawInfo: unknown): Song => {
  const info = toRecord(rawInfo) ?? {};
  const albuminfo =
    toRecord(info.albuminfo) ?? toRecord(info.album_info) ?? toRecord(info.albumInfo) ?? {};
  const rawTitle = pickText(info.name, info.songname, info.filename, '未知歌曲');
  const singerName = pickText(info.singername, info.singer, info.author_name);
  const artists = buildArtists(info, singerName);
  const singers = artists.length > 0 ? artists : singerName ? [{ name: singerName }] : [];
  const albumName = normalizeDisplayText(
    pickText(albuminfo.name, info.album_name, info.albumname, info.albumName),
  );
  const coverRaw = pickText(
    info.cover,
    info.img,
    info.pic,
    albuminfo.cover,
    albuminfo.sizable_cover,
  );
  const cover = normalizeCoverUrl(coverRaw, 400);
  const durationRaw = parseNonNegative(info.timelen ?? info.timelength ?? info.duration ?? 0);
  const duration = Math.floor((durationRaw ?? 0) / 1000);
  const numericId = Number(id);
  const mixSongId = Number.isInteger(numericId) && numericId > 0 ? numericId : 0;
  return {
    id,
    title: rawTitle,
    name: rawTitle,
    artist: normalizeDisplayText(
      singerName || artists.map((item) => item.name).join(', ') || '未知歌手',
    ),
    artists,
    singers,
    album: albumName,
    albumName,
    albumId: pickText(info.album_id, albuminfo.id, albuminfo.album_id),
    duration,
    coverUrl: cover,
    cover: coverRaw ? normalizeCoverUrl(coverRaw, 400) : '',
    audioUrl: '',
    hash: readText(info.hash),
    mixSongId,
    albumAudioId: mixSongId > 0 ? id : undefined,
    privilege: parseNonNegative(info.privilege),
    payType: parseNonNegative(info.pay_type ?? info.payType),
    oldCpy: parseNonNegative(info.media_old_cpy ?? info.old_cpy),
    relateGoods: buildRelateGoods(info),
  };
};

/** 将概念版听歌排行行规整为 Song（听歌次数独立放在 listenCount）。 */
export const mapYouthRankSong = (raw: unknown): Song => {
  const row = toRecord(raw) ?? {};
  const id = pickText(row.album_audio_id, row.albumAudioId, row.mixsongid, row.id);
  const singerName = pickText(row.singername, row.singer, row.author_name);
  const rawTitle = pickText(row.name, row.songname, '未知歌曲');
  const prefix = singerName ? `${singerName} - ` : '';
  const title = prefix && rawTitle.startsWith(prefix) ? rawTitle.slice(prefix.length) : rawTitle;
  const albumName = normalizeDisplayText(pickText(row.album_name, row.albumname));
  const coverRaw = pickText(row.image, row.cover, row.img, row.pic);
  const cover = normalizeCoverUrl(coverRaw, 400);
  const durationMs = parseNonNegative(row.duration ?? row.timelen ?? row.timelength ?? 0);
  const duration = Math.floor((durationMs ?? 0) / 1000);
  const numericId = Number(id);
  const mixSongId = Number.isInteger(numericId) && numericId > 0 ? numericId : 0;
  const artists: SongArtist[] = singerName ? [{ name: singerName }] : [];
  return {
    id,
    title,
    name: title,
    artist: normalizeDisplayText(singerName || '未知歌手'),
    artists,
    singers: artists,
    album: albumName,
    albumName,
    albumId: '',
    duration,
    coverUrl: cover,
    cover: coverRaw ? normalizeCoverUrl(coverRaw, 400) : '',
    audioUrl: '',
    hash: readText(row.hash),
    mixSongId,
    albumAudioId: mixSongId > 0 ? id : undefined,
    privilege: parseNonNegative(row.privilege),
    payType: parseNonNegative(row.pay_type ?? row.payType),
    oldCpy: parseNonNegative(row.old_cpy ?? row.oldCpy),
    relateGoods: buildRelateGoods(row),
    ...(parseNonNegative(row.listen_count) !== undefined
      ? { listenCount: parseNonNegative(row.listen_count) }
      : {}),
  };
};

export interface CloudHistoryItem {
  id: string;
  song: Song;
  /** 播放时间（ms）；缺失或非法为 -1 */
  playedAt: number;
  playCount?: number;
  /** 1=新增，0=墓碑（删除） */
  operation: number;
}

export interface CloudHistoryPage {
  items: CloudHistoryItem[];
  cursor: string;
  hasMore: boolean;
  summary: Record<string, unknown>;
}

export const normalizeYouthHistoryPage = (body: unknown): CloudHistoryPage => {
  const data = readCloudData(body, '读取云端播放历史失败');
  const rawSongs = Array.isArray(data.songs) ? data.songs : [];
  const items: CloudHistoryItem[] = [];
  for (const raw of rawSongs) {
    const row = toRecord(raw);
    if (!row) continue;
    const id = pickText(row.mxid, row.mixsongid, row.album_audio_id, row.id);
    if (!id) continue;
    const ot = parseNonNegative(row.ot);
    const pc = parseNonNegative(row.pc);
    const operation = parseNonNegative(row.op) ?? 1;
    items.push({
      id,
      song: mapCloudHistorySong(id, row.info),
      playedAt: ot !== undefined ? ot * 1000 : -1,
      ...(pc !== undefined ? { playCount: pc } : {}),
      operation,
    });
  }
  const cursor = typeof data.bp === 'string' ? data.bp : '';
  const hasMore = Boolean(data.has_more);
  return {
    items,
    cursor,
    hasMore,
    summary: {
      user_id: readText(data.userid),
      cursor,
      has_more: hasMore,
    },
  };
};

export interface CloudRankItem {
  id: string;
  song: Song;
  listenCount?: number;
}

export interface CloudRankPage {
  items: CloudRankItem[];
  summary: Record<string, unknown>;
}

export const normalizeYouthRankPage = (body: unknown): CloudRankPage => {
  const data = readCloudData(body, '读取听歌排行失败');
  const rawLists = Array.isArray(data.lists) ? data.lists : [];
  const items: CloudRankItem[] = [];
  for (const raw of rawLists) {
    const row = toRecord(raw);
    if (!row) continue;
    const id = pickText(row.album_audio_id, row.albumAudioId, row.mixsongid, row.id);
    if (!id) continue;
    const song = mapYouthRankSong(row);
    const listenCount = parseNonNegative(row.listen_count);
    items.push({
      id,
      song,
      ...(listenCount !== undefined ? { listenCount } : {}),
    });
  }
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'lists') continue;
    summary[key] = value;
  }
  return { items, summary };
};

export const normalizeYouthRankTotal = (body: unknown): Record<string, unknown> => {
  const data = readCloudData(body, '读取听歌排行失败');
  return { ...data };
};

export interface LocalHistoryLike {
  song: Song;
  lastPlayedAt: number;
  historyKey: string;
}

export interface CloudHistoryRecord {
  id: string;
  song: Song;
  /** 最近播放时间（ms），缺失为 -1 */
  playedAt: number;
  /** 云端日志顺序，仅用于同时间戳排序 */
  sequence: number;
  playCount?: number;
}

export interface MergedHistoryEntry {
  /** 合并后的曲目身份（resolveSongId 口径） */
  id: string;
  /** 用于展示与播放的歌曲（本机记录优先，仅云端时取云端歌曲） */
  song: Song;
  /** 本机与云端中较新的播放时间（ms） */
  lastPlayedAt: number;
  /** 该曲目在本机历史里的 historyKey 列表 */
  localKeys: string[];
  hasLocal: boolean;
  hasCloud: boolean;
}

/**
 * 合并分组键：曲库曲目按 catalog id 归并（同名不同 id 绝不合并），
 * 非曲库音源依次按 hash / 身份兜底。
 */
export const historyGroupKey = (song: Song, fallbackId = ''): string => {
  const fallback = fallbackId || resolveSongId(song);
  const resolveNumericId = (value: unknown): number => {
    const text = String(value ?? '').trim();
    if (!/^\d+$/.test(text)) return 0;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  };
  const catalogId = resolveNumericId(song.mixSongId) || resolveNumericId(song.id);
  if (catalogId > 0) return `catalog:${catalogId}`;
  const hash = readText(song.hash).trim().toLowerCase();
  if (hash) return `audio:${hash}`;
  return `identity:${resolveSongId(song) || fallback}`;
};

/**
 * 合并本机与云端历史，按最近播放时间倒序（相同时间按 id 升序）。
 * 云端只贡献成员关系与时间，不改变本机统计口径。
 */
export const mergeRecentHistory = (
  localEntries: LocalHistoryLike[],
  cloudRecords: Iterable<CloudHistoryRecord>,
): MergedHistoryEntry[] => {
  const groups = new Map<string, MergedHistoryEntry>();
  for (const entry of localEntries) {
    const key = historyGroupKey(entry.song, entry.historyKey);
    const id = resolveSongId(entry.song) || entry.historyKey;
    const found = groups.get(key);
    if (found) {
      if (!found.localKeys.includes(entry.historyKey)) found.localKeys.push(entry.historyKey);
      found.hasLocal = true;
      if (entry.lastPlayedAt > found.lastPlayedAt) {
        found.lastPlayedAt = entry.lastPlayedAt;
        found.id = id;
        found.song = {
          ...entry.song,
          lastPlayedAt: entry.lastPlayedAt,
          historyKey: entry.historyKey,
        };
      }
      continue;
    }
    groups.set(key, {
      id,
      song: {
        ...entry.song,
        lastPlayedAt: entry.lastPlayedAt,
        historyKey: entry.historyKey,
      },
      lastPlayedAt: entry.lastPlayedAt,
      localKeys: [entry.historyKey],
      hasLocal: true,
      hasCloud: false,
    });
  }
  for (const record of cloudRecords) {
    const key = historyGroupKey(record.song, record.id);
    const found = groups.get(key);
    if (found) {
      if (record.playedAt > found.lastPlayedAt) found.lastPlayedAt = record.playedAt;
      found.hasCloud = true;
      continue;
    }
    const id = record.id || resolveSongId(record.song);
    groups.set(key, {
      id,
      song: {
        ...record.song,
        id: record.song.id || id,
        lastPlayedAt: record.playedAt,
        historyKey: `cloud:${id}`,
        ...(record.playCount !== undefined ? { playCount: record.playCount } : {}),
      },
      lastPlayedAt: record.playedAt,
      localKeys: [],
      hasLocal: false,
      hasCloud: true,
    });
  }
  const ordered = Array.from(groups.values()).sort((a, b) => {
    if (a.lastPlayedAt !== b.lastPlayedAt) return b.lastPlayedAt - a.lastPlayedAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  for (const entry of ordered) {
    entry.song = { ...entry.song, lastPlayedAt: entry.lastPlayedAt };
  }
  return ordered;
};

/** 云端删除可用的曲库 id（有限正整数），非曲库歌曲返回 0。 */
export const resolveCloudSongId = (song: Song | null | undefined): number => {
  if (!song) return 0;
  for (const candidate of [song.mixSongId, song.id, song.albumAudioId]) {
    const text = String(candidate ?? '').trim();
    if (!/^\d+$/.test(text)) continue;
    const value = Number(text);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return 0;
};
