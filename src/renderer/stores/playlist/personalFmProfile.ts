import { getPlaylistTracksNew, getUserPlaylists } from '@/api/playlist';
import { mapPlaylistMeta, parsePlaylistTracks } from '@/utils/mappers/playlist';
import { captureUserSession, resolveAccountId } from '@/utils/userSession';
import { useUserStore } from '@/stores/user';
import logger from '@/utils/logger';
import {
  normalizeHash,
  type PersonalFmCollectPlaylist,
  type PersonalFmCollectTrack,
  type PersonalFmGarbageTrack,
} from './personalFmClientPlaylist';
import { findLikedPlaylist } from './helpers';

/**
 * 私人 FM 画像缓存：官方 client_playlist 的 A=1 来源是“本地库里的全部账号歌单”，
 * EchoMusic 没有本地库，因此按账号从云端拉取 /user/playlist + /playlist/track/all/new，
 * 只缓存构造器需要的精简字段（hash / mixsongid / collecttime）。
 */
export interface PersonalFmProfilePlaylist {
  listid: number;
  name: string;
  isLiked: boolean;
  count: number;
  updateTime: number;
  tracks: PersonalFmCollectTrack[];
}

export interface PersonalFmProfileCache {
  version: 2;
  accountId: string;
  fetchedAt: number;
  playlists: PersonalFmProfilePlaylist[];
}

export interface PersonalFmGarbageItem {
  hash: string;
  mixSongId?: number;
  removedAt: number;
}

const PROFILE_CACHE_VERSION = 2;
const PROFILE_CACHE_KEY_PREFIX = 'personal-fm:profile:v2:';
const GARBAGE_CACHE_KEY_PREFIX = 'personal-fm:garbage:v1:';
/** 歌单成员缓存 12 小时；期间每次 FM 会话启动都复用同一份快照 */
const PROFILE_TTL_MS = 12 * 60 * 60 * 1000;
const PLAYLIST_PAGE_SIZE = 200;
const TRACK_PAGE_SIZE = 300;
const FETCH_CONCURRENCY = 3;
/** 防止超大账号一次拉取上万首：官方本地库无上限，这里做工程兜底 */
const MAX_PLAYLISTS = 50;
const MAX_TRACKS_PER_PLAYLIST = 1000;
const MAX_TOTAL_TRACKS = 6000;
const MAX_GARBAGE_ITEMS = 100;

const profileCache = new Map<string, PersonalFmProfileCache>();
const profileLoads = new Map<string, Promise<PersonalFmProfileCache | null>>();
const profileRefreshes = new Map<string, Promise<PersonalFmProfileCache | null>>();
const garbageCache = new Map<string, PersonalFmGarbageItem[]>();
const garbageLoads = new Map<string, Promise<PersonalFmGarbageItem[]>>();
/** 每个账号一条在途写入链，用来串行化垃圾桶的读-改-写 */
const garbageWrites = new Map<string, Promise<void>>();

const normalizePositiveInt = (value: unknown): number => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
};

const readKv = async <T>(key: string): Promise<T | null> => {
  if (typeof window === 'undefined') return null;
  try {
    return (await window.electron?.storage?.getKv<T>(key)) ?? null;
  } catch (error) {
    logger.warn('PersonalFmProfile', 'Read kv failed:', key, error);
    return null;
  }
};

const writeKv = async (key: string, value: unknown): Promise<void> => {
  if (typeof window === 'undefined') return;
  try {
    await window.electron?.storage?.setKv(key, value);
  } catch (error) {
    logger.warn('PersonalFmProfile', 'Write kv failed:', key, error);
  }
};

const profileKey = (accountId: string) => `${PROFILE_CACHE_KEY_PREFIX}${accountId}`;
const garbageKey = (accountId: string) => `${GARBAGE_CACHE_KEY_PREFIX}${accountId}`;

const currentAccountId = (): string => resolveAccountId(useUserStore());

const captureAccountScope = (accountId: string) => {
  const isCurrentSession = captureUserSession(useUserStore());
  return () => isCurrentSession() && currentAccountId() === accountId;
};

const isProfileCache = (value: unknown): value is PersonalFmProfileCache => {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === PROFILE_CACHE_VERSION &&
    typeof record.accountId === 'string' &&
    Number.isFinite(Number(record.fetchedAt)) &&
    Array.isArray(record.playlists)
  );
};

const isProfileFresh = (cache: PersonalFmProfileCache | null): cache is PersonalFmProfileCache =>
  Boolean(cache && Date.now() - Number(cache.fetchedAt) < PROFILE_TTL_MS);

/** 同步读取内存快照：FM 请求构造 client_playlist 时使用，不阻塞请求。 */
export const getPersonalFmProfileSnapshot = (accountId: string): PersonalFmProfileCache | null =>
  profileCache.get(accountId) ?? null;

/** 只读 KV（不发起网络请求）；同一账号并发调用共享一次读取。 */
export const loadPersonalFmProfile = (
  accountId = currentAccountId(),
): Promise<PersonalFmProfileCache | null> => {
  const memory = profileCache.get(accountId);
  if (memory) return Promise.resolve(memory);
  const pending = profileLoads.get(accountId);
  if (pending) return pending;
  const promise = (async () => {
    const stored = await readKv<PersonalFmProfileCache>(profileKey(accountId));
    if (isProfileCache(stored) && stored.accountId === accountId) {
      // 读 KV 期间可能已经切号，不能把旧账号快照写进内存
      if (currentAccountId() === accountId) profileCache.set(accountId, stored);
      return stored;
    }
    return null;
  })().finally(() => {
    if (profileLoads.get(accountId) === promise) profileLoads.delete(accountId);
  });
  profileLoads.set(accountId, promise);
  return promise;
};

type RawPlaylistItem = {
  listid?: unknown;
  name?: unknown;
  count?: unknown;
  is_def?: unknown;
  is_default?: unknown;
  update_time?: unknown;
  source?: unknown;
};

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const readPlaylistItems = (response: unknown): RawPlaylistItem[] => {
  // 报错必须抛出而不是返回空数组：空数组会被当成“账号没有歌单”，
  // 让一份空画像以新鲜缓存的形式覆盖掉原本可用的旧缓存。
  if (!response || typeof response !== 'object') {
    throw new Error('歌单列表响应为空');
  }
  const record = response as Record<string, unknown>;
  if ('status' in record && Number(record.status) !== 1) {
    throw new Error(`歌单列表接口返回错误状态：status=${String(record.status)}`);
  }
  const data =
    record.data && typeof record.data === 'object'
      ? (record.data as Record<string, unknown>)
      : undefined;
  const raw = data?.info ?? record.info ?? data?.list ?? record.list ?? [];
  if (!Array.isArray(raw)) throw new Error('歌单列表响应格式无法识别');
  return raw as RawPlaylistItem[];
};

/** 官方会排除“每日歌曲推荐”这种系统生成歌单；收藏的专辑（source=2）也不属于歌单成员 */
const shouldIncludePlaylist = (meta: ReturnType<typeof mapPlaylistMeta>): boolean => {
  if (!normalizePositiveInt(meta.listid)) return false;
  if (Number(meta.source) === 2) return false;
  if (meta.name.startsWith('每日歌曲推荐')) return false;
  return true;
};

/**
 * 拉取单个歌单的全部成员；请求失败或接口报错时抛出，由调用方决定沿用旧缓存还是放弃本次刷新。
 */
const fetchPlaylistTracks = async (
  listid: number,
  expectedCount: number,
  takeSlot: () => boolean,
): Promise<PersonalFmCollectTrack[]> => {
  const tracks: PersonalFmCollectTrack[] = [];
  let page = 1;
  let receivedTotal = 0;
  while (tracks.length < MAX_TRACKS_PER_PLAYLIST && takeSlot()) {
    let response: unknown;
    try {
      response = await getPlaylistTracksNew(listid, page, TRACK_PAGE_SIZE);
    } catch (error) {
      throw new Error(`歌单 ${listid} 第 ${page} 页成员拉取失败：${describeError(error)}`);
    }
    if (!response || typeof response !== 'object') {
      throw new Error(`歌单 ${listid} 第 ${page} 页响应为空`);
    }
    const record = response as Record<string, unknown>;
    if ('status' in record && Number(record.status) !== 1) {
      throw new Error(`歌单 ${listid} 第 ${page} 页返回错误状态：status=${String(record.status)}`);
    }

    const parsed = parsePlaylistTracks(response);
    const received = parsed.songs.length + parsed.filteredCount;
    if (received <= 0) break;
    receivedTotal += received;

    for (const song of parsed.songs) {
      if (tracks.length >= MAX_TRACKS_PER_PLAYLIST) break;
      const hash = normalizeHash(song.hash);
      if (!hash) continue;
      tracks.push({
        hash,
        mixSongId: normalizePositiveInt(song.mixSongId) || undefined,
        collectTime: normalizePositiveInt(song.collectTime) || undefined,
      });
    }

    const total =
      normalizePositiveInt((record.data as Record<string, unknown> | undefined)?.count) ||
      expectedCount;
    if (
      received < TRACK_PAGE_SIZE ||
      (total > 0 && receivedTotal >= total) ||
      tracks.length >= MAX_TRACKS_PER_PLAYLIST
    ) {
      break;
    }
    page += 1;
  }
  return tracks;
};

/**
 * 拉取全部账号歌单成员。并发 3、单歌单最多 1000 首、总量最多 6000 首；
 * 按 update_time 倒序优先保证最近改动的歌单在限额内。
 * 单个歌单拉取失败时沿用 previous（上一次缓存）里同一歌单的成员；全部失败则抛出。
 */
const fetchAllPlaylists = async (
  accountId: string,
  isScopeCurrent: () => boolean,
  previous: readonly PersonalFmProfilePlaylist[] = [],
): Promise<PersonalFmProfilePlaylist[]> => {
  const rawItems: RawPlaylistItem[] = [];
  let page = 1;
  while (page <= 50) {
    const response = await getUserPlaylists(page, PLAYLIST_PAGE_SIZE);
    if (!isScopeCurrent()) return [];
    const items = readPlaylistItems(response);
    if (items.length === 0) break;
    rawItems.push(...items);
    if (items.length < PLAYLIST_PAGE_SIZE) break;
    page += 1;
  }

  const entries = rawItems
    .map((item) => {
      const meta = mapPlaylistMeta(item);
      return { meta, flagged: Number(item.is_def ?? item.is_default ?? 0) === 2 };
    })
    .filter(({ meta }) => shouldIncludePlaylist(meta));

  // “我喜欢”以服务端标志（is_def=2）为准，带标志的都算。只有没有任何歌单带标志时才按名称兜底，
  // 口径直接复用收藏 store 的 findLikedPlaylist，不在这里另写一套启发式；
  // 它的“名称含喜欢”偏宽，所以只做兜底，不能排在标志前面。
  const fallbackLiked = entries.some(({ flagged }) => flagged)
    ? undefined
    : findLikedPlaylist(entries.map(({ meta }) => meta));
  const candidates = entries
    .map(({ meta, flagged }) => ({ meta, isLiked: flagged || meta === fallbackLiked }))
    .sort((a, b) => Number(b.meta.updateTime ?? 0) - Number(a.meta.updateTime ?? 0))
    .slice(0, MAX_PLAYLISTS);

  let totalTracks = 0;
  const results: PersonalFmProfilePlaylist[] = new Array(candidates.length);
  let nextIndex = 0;
  // 成功 / 失败的歌单数：全部失败通常意味着网络或风控整体异常，交由调用方保留旧缓存
  let fetchedCount = 0;
  let failedCount = 0;
  const takeSlot = () => totalTracks < MAX_TOTAL_TRACKS;
  const previousTracks = new Map<number, PersonalFmCollectTrack[]>(
    previous.map((playlist) => [playlist.listid, playlist.tracks]),
  );

  const worker = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= candidates.length) return;
      const { meta, isLiked } = candidates[index];
      const listid = normalizePositiveInt(meta.listid);
      if (!listid) {
        results[index] = {
          listid: 0,
          name: meta.name,
          isLiked,
          count: 0,
          updateTime: Number(meta.updateTime ?? 0),
          tracks: [],
        };
        continue;
      }
      if (!takeSlot()) {
        results[index] = {
          listid,
          name: meta.name,
          isLiked,
          count: Number(meta.count ?? 0),
          updateTime: Number(meta.updateTime ?? 0),
          tracks: [],
        };
        continue;
      }
      let tracks: PersonalFmCollectTrack[];
      try {
        tracks = await fetchPlaylistTracks(listid, Number(meta.count ?? 0), takeSlot);
        fetchedCount += 1;
      } catch (error) {
        if (!isScopeCurrent()) return;
        logger.warn('PersonalFmProfile', 'Fetch playlist tracks failed:', listid, error);
        failedCount += 1;
        // 单个歌单失败不拖累整次刷新：沿用旧缓存里同一歌单的成员，其余歌单照常更新
        tracks = previousTracks.get(listid) ?? [];
      }
      if (!isScopeCurrent()) return;
      totalTracks += tracks.length;
      results[index] = {
        listid,
        name: meta.name,
        isLiked,
        count: Number(meta.count ?? 0),
        updateTime: Number(meta.updateTime ?? 0),
        tracks,
      };
    }
  };

  const workers = Array.from({ length: Math.min(FETCH_CONCURRENCY, candidates.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  if (!isScopeCurrent()) return [];
  if (failedCount > 0 && fetchedCount === 0) {
    throw new Error(`全部 ${failedCount} 个歌单的成员拉取失败`);
  }
  // 并发也会让总曲目数略超上限；这里按歌单顺序裁掉尾部，保证缓存体积可控。
  let remaining = MAX_TOTAL_TRACKS;
  return results.filter(Boolean).map((playlist) => {
    const tracks = playlist.tracks.slice(0, Math.max(0, remaining));
    remaining -= tracks.length;
    return { ...playlist, tracks };
  });
};

/**
 * 强制刷新账号画像。失败时保留旧缓存：歌单列表报错或全部歌单成员拉取失败则整次放弃，
 * 单个歌单失败则沿用旧缓存里同一歌单的成员；并发调用共享同一在途请求。
 */
export const refreshPersonalFmProfile = (
  accountId = currentAccountId(),
): Promise<PersonalFmProfileCache | null> => {
  const pending = profileRefreshes.get(accountId);
  if (pending) return pending;
  const isScopeCurrent = captureAccountScope(accountId);
  const promise = (async () => {
    try {
      // 先把上一次的缓存读进内存，拉取过程中单个歌单失败时才能沿用它的成员
      const previous = (await loadPersonalFmProfile(accountId))?.playlists ?? [];
      const playlists = await fetchAllPlaylists(accountId, isScopeCurrent, previous);
      if (!isScopeCurrent()) return profileCache.get(accountId) ?? null;
      const cache: PersonalFmProfileCache = {
        version: PROFILE_CACHE_VERSION,
        accountId,
        fetchedAt: Date.now(),
        playlists,
      };
      profileCache.set(accountId, cache);
      await writeKv(profileKey(accountId), cache);
      return cache;
    } catch (error) {
      logger.warn('PersonalFmProfile', 'Refresh profile failed:', accountId, error);
      return profileCache.get(accountId) ?? null;
    }
  })().finally(() => {
    if (profileRefreshes.get(accountId) === promise) profileRefreshes.delete(accountId);
  });
  profileRefreshes.set(accountId, promise);
  return promise;
};

/**
 * FM 会话启动时调用：先读 KV（命中则同步可用），过期/缺失时在后台刷新。
 * 返回的 Promise 只等待 KV 读取，不等待网络刷新。
 */
export const ensurePersonalFmProfile = async (
  accountId = currentAccountId(),
): Promise<PersonalFmProfileCache | null> => {
  const cache = await loadPersonalFmProfile(accountId);
  if (!isProfileFresh(cache)) void refreshPersonalFmProfile(accountId);
  return cache;
};

/** 构造器输入：把缓存歌单转成 client_playlist 的 A=1 来源 */
export const getPersonalFmCollectPlaylists = (
  cache: PersonalFmProfileCache | null,
): PersonalFmCollectPlaylist[] => {
  if (!cache) return [];
  return cache.playlists.map((playlist) => ({
    listid: playlist.listid,
    name: playlist.name,
    isLiked: playlist.isLiked,
    tracks: playlist.tracks,
  }));
};

/** 只读 KV（不发起网络请求）；同一账号并发调用共享一次读取。 */
export const loadPersonalFmGarbage = (accountId: string): Promise<PersonalFmGarbageItem[]> => {
  const memory = garbageCache.get(accountId);
  if (memory) return Promise.resolve(memory);
  const pending = garbageLoads.get(accountId);
  if (pending) return pending;
  const promise = (async () => {
    const stored = await readKv<PersonalFmGarbageItem[]>(garbageKey(accountId));
    const items = Array.isArray(stored)
      ? stored
          .map((item) => ({
            hash: normalizeHash(item?.hash),
            mixSongId: normalizePositiveInt(item?.mixSongId) || undefined,
            removedAt: Number(item?.removedAt) || 0,
          }))
          .filter((item) => item.hash)
          .slice(0, MAX_GARBAGE_ITEMS)
      : [];
    if (currentAccountId() === accountId) garbageCache.set(accountId, items);
    return items;
  })().finally(() => {
    if (garbageLoads.get(accountId) === promise) garbageLoads.delete(accountId);
  });
  garbageLoads.set(accountId, promise);
  return promise;
};

export const getPersonalFmGarbageSnapshot = (accountId: string): PersonalFmGarbageTrack[] =>
  (garbageCache.get(accountId) ?? []).map((item) => ({
    hash: item.hash,
    mixSongId: item.mixSongId,
    removedAt: item.removedAt,
  }));

/**
 * 记录/移除 FM 垃圾桶条目（账号隔离，上限 100，按最近移除时间倒序）。
 * 写入是“先内存、后异步落 KV”，不阻塞 FM 请求。
 * 同一账号的写入按调用顺序串行：这是“读取-计算-写回”，并发调用会读到同一份旧列表而后写覆盖前写。
 */
export const updatePersonalFmGarbage = async (
  track: { hash?: string; mixSongId?: number | string } | null | undefined,
  removed: boolean,
): Promise<void> => {
  const hash = normalizeHash(track?.hash);
  if (!hash) return;
  const accountId = currentAccountId();
  // 排在上一次写入之后；上一次失败不应堵住后续写入
  const pending = (garbageWrites.get(accountId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      const current = await loadPersonalFmGarbage(accountId);
      const next = removed
        ? current.filter((item) => item.hash !== hash)
        : [
            {
              hash,
              mixSongId: normalizePositiveInt(track?.mixSongId) || undefined,
              removedAt: Date.now(),
            },
            ...current.filter((item) => item.hash !== hash),
          ].slice(0, MAX_GARBAGE_ITEMS);
      garbageCache.set(accountId, next);
      await writeKv(garbageKey(accountId), next);
    });
  garbageWrites.set(accountId, pending);
  try {
    await pending;
  } finally {
    if (garbageWrites.get(accountId) === pending) garbageWrites.delete(accountId);
  }
};
