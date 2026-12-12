import { markRaw, toRaw } from 'vue';
import type { PlaylistMeta } from '@/models/playlist';
import type { Song } from '@/models/song';
import { resolveSongNamespace } from '@/utils/song';
import { withoutEmbeddedMetadata } from '../../../shared/embeddedMetadata';
import { withoutSearchHighlights } from '../../../shared/searchHighlight';
import { DEFAULT_PLAYBACK_QUEUE_ID, PERSONAL_FM_MODE } from './constants';
import type {
  PersonalFmMode,
  PersonalFmSongPoolId,
  PlaybackQueueMetaValueMap,
  PlaybackQueueState,
  PlaybackResumeScope,
  SetPlaybackQueueOptions,
} from './types';

const PERSONAL_FM_MODE_PRESENTATION: Record<
  PersonalFmMode,
  { title: string; subtitle: string; label: string }
> = {
  normal: { title: '红心 Radio', subtitle: '猜你喜欢', label: '红心 Radio' },
  small: { title: '小众 Radio', subtitle: '小众推荐', label: '小众 Radio' },
  peak: { title: '速览 Radio', subtitle: '速览推荐', label: '速览 Radio' },
  radio: { title: '电台 Radio', subtitle: '电台推荐', label: '电台 Radio' },
};

export const getPersonalFmModePresentation = (mode?: PersonalFmMode | string) => {
  const resolvedMode: PersonalFmMode =
    mode === 'small' || mode === 'peak' || mode === 'radio' ? mode : PERSONAL_FM_MODE;
  return {
    mode: resolvedMode,
    ...PERSONAL_FM_MODE_PRESENTATION[resolvedMode],
  };
};

export const getPersonalFmSongPoolPresentation = (songPoolId?: number | string) => {
  const resolvedSongPoolId: PersonalFmSongPoolId =
    Number(songPoolId) === 1 ? 1 : Number(songPoolId) === 2 ? 2 : 0;
  return {
    songPoolId: resolvedSongPoolId,
    label: resolvedSongPoolId === 1 ? '根据风格' : resolvedSongPoolId === 2 ? '探索' : '根据口味',
  };
};

const normalizePlaylistName = (value: string | undefined): string => String(value ?? '').trim();

export const getPlaylistIdentityValues = (playlist: PlaylistMeta): string[] =>
  [
    playlist.id,
    playlist.listid,
    playlist.listCreateGid,
    playlist.globalCollectionId,
    playlist.listCreateListid,
  ]
    .filter((value) => value !== undefined && value !== null && String(value) !== '')
    .map((value) => String(value));

// 真实全局身份 gid 形如 collection_3_{uid}_{listid}_0。
// mapper 在原始数据缺 gid 时会用 specialid 合成纯数字串（如 "40"），
// 那不是全局身份，不能参与 gid 匹配，否则又退回裸 ID 撞号的老问题。
const REAL_GID_PATTERN = /^collection_/i;
const isRealGid = (value: string | undefined): value is string =>
  typeof value === 'string' && REAL_GID_PATTERN.test(value);

const realGids = (playlist: PlaylistMeta): string[] =>
  [playlist.globalCollectionId, playlist.listCreateGid].filter(isRealGid);

// 原创建者身份键，即 collection_3_{uid}_{listid}_0 去掉固定前后缀后的核心成分；
// uid + 原创建列表号组合才是全局唯一的，任一成分缺失时返回空、不参与匹配。
const originalCollectionKey = (playlist: PlaylistMeta): string => {
  const { listCreateUserid, listCreateListid } = playlist;
  if (!listCreateUserid || listCreateUserid <= 0) return '';
  if (listCreateListid === undefined || listCreateListid === null || listCreateListid <= 0) {
    return '';
  }
  return `${listCreateUserid}_${listCreateListid}`;
};

/**
 * 判定「用户库歌单条目」与「展示侧歌单」是否为同一个收藏。
 * 1. 真实 gid（collection_ 前缀）有交集即命中，覆盖用户库 gid 与原创建者 gid 两种视图；
 * 2. 两侧都带真实原创建者 gid 却无交集时判定为不同歌单，不进入兜底；
 * 3. 否则用原创建者 userid+listid 组合键兜底：历史收藏条目可能只有收藏者命名空间
 *    gid 而缺 listCreateGid，详情侧又只有原创建者 gid，两边 gid 天然对不上，
 *    只有组合键能确认同一歌单。组合键并非裸 ID——它包含创建者账号，全局唯一。
 * 绝不直接比较 listid/listCreateListid 单值：它们按账号分配，跨歌单必撞号，
 * 曾导致探索页误报已收藏、取消收藏误删其他歌单。
 */
export const matchesFavoriteEntry = (entry: PlaylistMeta, meta: PlaylistMeta): boolean => {
  const metaGids = realGids(meta);
  if (realGids(entry).some((gid) => metaGids.includes(gid))) return true;
  // 原创建者 gid 是可直接对照的身份：两侧都有且不一致，说明不是同一歌单。
  const entryOriginGid = isRealGid(entry.listCreateGid) ? entry.listCreateGid : '';
  const metaOriginGid = isRealGid(meta.listCreateGid) ? meta.listCreateGid : '';
  if (entryOriginGid && metaOriginGid && entryOriginGid !== metaOriginGid) return false;
  const entryOrigin = originalCollectionKey(entry);
  return entryOrigin !== '' && entryOrigin === originalCollectionKey(meta);
};

export const findLikedPlaylist = (playlists: PlaylistMeta[]): PlaylistMeta | undefined => {
  let index = playlists.findIndex(
    (playlist) => normalizePlaylistName(playlist.name) === '我喜欢的音乐',
  );
  if (index === -1) {
    index = playlists.findIndex((playlist) =>
      normalizePlaylistName(playlist.name).includes('喜欢'),
    );
  }
  if (index === -1) {
    index = playlists.findIndex((playlist) => playlist.type === 1 || playlist.isDefault === true);
  }
  if (index === -1) {
    index = playlists.findIndex((playlist) => normalizePlaylistName(playlist.name) === '默认收藏');
  }
  return index === -1 ? undefined : playlists[index];
};

/**
 * 这个歌单里的歌能不能删。
 *
 * 与「能不能改歌单信息/封面」不是同一件事：默认收藏（isDefault）是账号自带、不允许改名换封面，
 * 但它终归是自己的歌单，被误收藏的歌必须能从这里移除，否则收藏兜底落进来之后用户自己都清不掉。
 * 收藏夹（source === 2）是别人的歌单，一律不许动。
 */
export const canRemoveSongsFromPlaylist = (
  playlist: PlaylistMeta | undefined,
  currentUserId?: number,
): boolean => {
  if (!playlist || !currentUserId) return false;
  if (playlist.source === 2) return false;
  if (playlist.isDefault === true) return true;
  return playlist.listCreateUserid === currentUserId;
};

export const resolveSongQueueKey = (song: Song): string => {
  const base =
    String(song.mixSongId ?? '0') !== '0'
      ? `mx:${String(song.mixSongId)}`
      : song.hash
        ? `hash:${song.hash.toLowerCase()}`
        : `id:${String(song.id)}`;
  // 插件自定义曲目的 hash/mx 仍可能是插件内局部值：队列身份必须带宿主命名
  // 空间，否则不同插件的同 hash 曲目会互相顶掉（后入队者被静默丢弃）。
  // 命名空间只在显式声明 sourceId 时生效，未声明的曲库歌曲保持旧键格式。
  const namespace = resolveSongNamespace(song);
  return namespace ? `pl:${namespace}\u001f${base}` : base;
};

export const dedupeSongs = (songs: Song[]): Song[] => {
  const seen = new Set<string>();
  return songs.filter((song) => {
    const key = resolveSongQueueKey(song);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const toRawSong = (song: Song): Song => markRaw(toRaw(song));

export const toRawSongList = (songs: Song[] = []): Song[] => {
  if (
    (songs as { __v_skip?: boolean }).__v_skip === true &&
    !songs.some((song) => song.embeddedMetadata !== undefined || song.highlights !== undefined)
  )
    return songs;
  // 队列属于歌曲集合：搜索关键词高亮是查询上下文，写入持久化与内存队列前统一剥离
  return markRaw(
    songs.map((song) => toRawSong(withoutSearchHighlights(withoutEmbeddedMetadata(toRaw(song))))),
  );
};

const RESUME_SCOPE_META_KIND = 'resumeScopeKind';
const RESUME_SCOPE_META_ID = 'resumeScopeId';

const RESUME_SCOPE_KINDS: readonly PlaybackResumeScope['kind'][] = [
  'audiobook',
  'album',
  'artist',
  'playlist',
];

const isResumeScopeKind = (value: unknown): value is PlaybackResumeScope['kind'] =>
  typeof value === 'string' && (RESUME_SCOPE_KINDS as readonly string[]).includes(value);

/**
 * 队列归属在内存里，落库时被镜像进 meta（见 store.ts 的 withResumeScopeMeta）。
 * 水合恢复的队列没有 resumeScope 字段，这里从 meta 还原，重启后仍能认领详情页的桶；
 * 没有归属的队列（搜索、收藏等入口起播）保持 null。
 */
const restoreResumeScope = (queue: PlaybackQueueState): void => {
  if (queue.resumeScope) return;
  const meta = queue.meta ?? {};
  const kind = meta.resumeScopeKind;
  const id = meta.resumeScopeId;
  if (isResumeScopeKind(kind) && id !== null && id !== undefined && String(id) !== '') {
    queue.resumeScope = { kind, id: String(id) };
  }
};

/**
 * 队列归属（从详情页起播时认领的那个桶）只存在内存里，重启恢复的队列就丢了归属，
 * 之后在同一队列里听什么都不再写回详情页的桶。落库前把它镜像进 meta（meta 存
 * meta_json），水合时再由 restoreResumeScope 还原。
 */
export const withResumeScopeMeta = (
  queue: Pick<PlaybackQueueState, 'meta' | 'resumeScope'>,
): PlaybackQueueMetaValueMap => {
  const meta: PlaybackQueueMetaValueMap = { ...queue.meta };
  delete meta[RESUME_SCOPE_META_KIND];
  delete meta[RESUME_SCOPE_META_ID];
  const scope = queue.resumeScope;
  if (scope) {
    meta[RESUME_SCOPE_META_KIND] = scope.kind;
    meta[RESUME_SCOPE_META_ID] = scope.id;
  }
  return meta;
};

export const normalizePlaybackQueueRuntime = (queue: PlaybackQueueState): PlaybackQueueState => {
  queue.songs = toRawSongList(queue.songs ?? []);
  const playbackRevision = Number(queue.playbackRevision);
  queue.playbackRevision = Number.isSafeInteger(playbackRevision)
    ? Math.max(0, playbackRevision)
    : 0;
  restoreResumeScope(queue);
  return queue;
};

export const bumpPlaybackQueueRevision = (queue: PlaybackQueueState): number => {
  const playbackRevision = Number(queue.playbackRevision);
  const current = Number.isSafeInteger(playbackRevision) ? Math.max(0, playbackRevision) : 0;
  queue.playbackRevision = current >= Number.MAX_SAFE_INTEGER ? 1 : current + 1;
  return queue.playbackRevision;
};

export const normalizePlaybackQueuesRuntime = (
  queues: PlaybackQueueState[] = [],
): PlaybackQueueState[] => queues.map(normalizePlaybackQueueRuntime);

export const includesPlaylistIdentity = (playlist: PlaylistMeta, id: string): boolean =>
  getPlaylistIdentityValues(playlist).includes(id);

export const buildPlaybackQueueState = (
  options: SetPlaybackQueueOptions = {},
  songs: Song[] = [],
  filteredInvalidCount = 0,
): PlaybackQueueState => {
  const now = Date.now();
  return {
    id: String(options.queueId ?? DEFAULT_PLAYBACK_QUEUE_ID),
    title: options.title?.trim() || '播放列表',
    subtitle: options.subtitle?.trim() || '',
    coverUrl: options.coverUrl?.trim() || '',
    type: options.type ?? 'default',
    songs: toRawSongList(songs),
    filteredInvalidCount: Math.max(0, filteredInvalidCount),
    queuedNextTrackIds: [],
    currentTrackId: null,
    playbackRevision: 0,
    createdAt: now,
    updatedAt: now,
    dynamic: options.dynamic ?? false,
    meta: { ...(options.meta ?? {}) },
    resumeScope: options.resumeScope ?? null,
  };
};

export const resolveSongNumericId = (song: Song | null | undefined): string => {
  if (!song) return '';
  const candidates = [song.songId, song.mixSongId, song.fileId, song.id];
  for (const candidate of candidates) {
    const parsed = Number.parseInt(String(candidate ?? ''), 10);
    if (Number.isFinite(parsed) && parsed > 0) return String(parsed);
  }
  return String(song.id ?? '');
};

export const resolveFavoriteSongKey = (song: Song | null | undefined): string => {
  if (!song) return '';
  const queueKey = resolveSongQueueKey(song);
  if (queueKey) return queueKey;
  return `id:${String(song.id ?? '')}`;
};

/** 收藏身份同时保留 ID 与 hash，播放补全 ID 后仍可匹配歌单中的原始记录。 */
export const resolveFavoriteSongKeys = (song: Song | null | undefined): string[] => {
  if (!song) return [];
  const keys: string[] = [];
  const mixSongId = String(song.mixSongId ?? '').trim();
  const hash = String(song.hash ?? '')
    .trim()
    .toLowerCase();
  if (mixSongId && mixSongId !== '0') keys.push(`mx:${mixSongId}`);
  if (hash) keys.push(`hash:${hash}`);
  // id 可能是列表行 ID；有歌曲身份时不以它跨来源匹配，避免误认不同歌曲。
  const id = String(song.id ?? '').trim();
  if (keys.length === 0 && id && id !== '0') keys.push(`id:${id}`);
  return keys;
};

export const buildPlaylistTrackPayload = (song: Song): string =>
  `${song.name}|${song.hash}|${song.albumId || 0}|${song.mixSongId}`;

/**
 * 批量匹配用的身份键集。曲库歌曲与 isSameSong 语义一致：mixSongId/hash 任一相等
 * 即视为同一首（可选 id 兜底）；插件自定义曲目的键带宿主命名空间，只与同命名
 * 空间曲目匹配——不同插件的同 hash（例如同一份本地音频）不能互相顶掉。
 * 用于把批量场景的 O(n×m) 双重扫描降为 O(n+m)。
 */
const matchKeyScope = (song: Song): string => {
  const namespace = resolveSongNamespace(song);
  return namespace ? `pl:${namespace}\u001f` : '';
};

export const addSongToMatchKeySet = (song: Song, keys: Set<string>, includeId: boolean): void => {
  const scope = matchKeyScope(song);
  const mixSongId = String(song.mixSongId ?? '0');
  if (mixSongId !== '0') keys.add(`${scope}mx:${mixSongId}`);
  const hash = String(song.hash ?? '')
    .trim()
    .toLowerCase();
  if (hash) keys.add(`${scope}hash:${hash}`);
  if (includeId) keys.add(`${scope}id:${String(song.id)}`);
};

export const buildSongMatchKeySet = (songs: Song[], includeId = false): Set<string> => {
  const keys = new Set<string>();
  for (const song of songs) addSongToMatchKeySet(song, keys, includeId);
  return keys;
};

/** 判断单曲是否命中键集（与 addSongToMatchKeySet 同一命名空间口径）。 */
export const songMatchesKeySet = (song: Song, keys: Set<string>): boolean => {
  const scope = matchKeyScope(song);
  const mixSongId = String(song.mixSongId ?? '0');
  if (mixSongId !== '0' && keys.has(`${scope}mx:${mixSongId}`)) return true;
  const hash = String(song.hash ?? '')
    .trim()
    .toLowerCase();
  if (hash && keys.has(`${scope}hash:${hash}`)) return true;
  const id = String(song.id);
  if (keys.has(`${scope}id:${id}`)) return true;
  return false;
};

export const removeSongsFromKnownList = (existing: Song[], songs: Song[]): Song[] => {
  if (existing.length === 0 || songs.length === 0) return existing.slice();
  const removedKeys = buildSongMatchKeySet(songs, true);
  return existing.filter((item) => !songMatchesKeySet(item, removedKeys));
};

export const mergeQueueSongs = (existing: Song[], incoming: Song[]): Song[] => {
  if (incoming.length === 0) return existing.slice();
  const seen = new Set(existing.map((song) => resolveSongQueueKey(song)));
  const next = existing.slice();
  incoming.forEach((song) => {
    const key = resolveSongQueueKey(song);
    if (seen.has(key)) return;
    seen.add(key);
    next.push(song);
  });
  return next;
};

export const appendQueueSong = (queue: PlaybackQueueState, song: Song): boolean => {
  const key = resolveSongQueueKey(song);
  const exists = queue.songs.some((item) => resolveSongQueueKey(item) === key);
  if (exists) return false;
  const rawSong = toRawSong(withoutEmbeddedMetadata(toRaw(song)));
  const existing = queue.songs as Song[] & { __v_skip?: boolean };
  // 旧队列数组已 markRaw 且歌曲不含 embeddedMetadata 时走增量 concat，
  // 避免触发 toRawSongList 对整条队列逐首重建对象（FM 逐首追加时的 O(n) 分配）；
  // 否则退回全量规整路径保持行为一致。
  if (existing.__v_skip === true && !existing.some((item) => item.embeddedMetadata !== undefined)) {
    queue.songs = markRaw(existing.concat(rawSong));
  } else {
    queue.songs = toRawSongList([...queue.songs, rawSong]);
  }
  return true;
};
