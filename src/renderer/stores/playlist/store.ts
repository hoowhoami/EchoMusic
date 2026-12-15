import { defineStore } from 'pinia';
import { shallowRef } from 'vue';
import type { PlaylistMeta } from '@/models/playlist';
import type { Song } from '@/models/song';
import { useUserStore } from '@/stores/user';
import { resolveAccountId } from '@/utils/userSession';
import {
  DEFAULT_PLAYBACK_QUEUE_ID,
  DISCOVER_QUEUE_ID,
  isTransientPlaybackQueue,
  LISTEN_TOGETHER_QUEUE_ID,
  MANUAL_PLAYBACK_QUEUE_ID,
  PERSONAL_FM_MODE,
  PERSONAL_FM_QUEUE_ID,
} from './constants';
import {
  findLikedPlaylist,
  getPersonalFmModePresentation,
  getPersonalFmSongPoolPresentation,
  getPlaylistIdentityValues,
  normalizePlaybackQueueRuntime,
  normalizePlaybackQueuesRuntime,
  withResumeScopeMeta,
  resolveFavoriteSongKeys,
  toRawSongList,
} from './helpers';
import { favoritesActions } from './favoritesActions';
import { personalFmActions } from './personalFmActions';
import { discoverActions } from './discoverActions';
import { queueActions } from './queueActions';
import { userActions } from './userActions';
import type { PersonalFmSyncState } from './personalFmSync';
import type { PersonalFmMode, PersonalFmSongPoolId, PlaybackQueueState } from './types';

// IPC 持久化前的纯化拷贝：structuredClone 比 JSON 往返快数倍且无字符串中间体，
// 含 reactive proxy 的少数场景（如嵌入了其他 store 的对象）回退 JSON 往返，
// 与 sqlitePersist 的 clone 兜底模式一致
const toPlain = <T>(value: T): T => {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value) as T;
    } catch {
      // reactive proxy 与平台对象无法结构化克隆，回退 JSON
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
};
const PERSONAL_FM_PREFERENCES_STORAGE_KEY = 'personal-fm:preferences';

const toStorageQueue = (queue: PlaybackQueueState) => {
  const storageQueue = {
    ...queue,
    songs: toRawSongList(queue.songs),
    meta: withResumeScopeMeta(queue),
  };
  delete storageQueue.playbackRevision;
  return storageQueue;
};

const toStorageQueueMeta = (queue: PlaybackQueueState): Omit<PlaybackQueueState, 'songs'> => ({
  id: queue.id,
  title: queue.title,
  subtitle: queue.subtitle,
  coverUrl: queue.coverUrl,
  type: queue.type,
  songCount: queue.songCount,
  filteredInvalidCount: queue.filteredInvalidCount,
  queuedNextTrackIds: queue.queuedNextTrackIds,
  currentTrackId: queue.currentTrackId,
  createdAt: queue.createdAt,
  updatedAt: queue.updatedAt,
  dynamic: queue.dynamic,
  meta: withResumeScopeMeta(queue),
  // 与队列内容一起回写：存储层按 (queue, account) 合并使用序号（取最大值），
  // 不会覆盖其他账号或旧快照里尚未带上来的记录
  usageByAccount: queue.usageByAccount,
});

export type { Song, SongRelateGood, SongArtist } from '@/models/song';
export type { PlaylistInfo } from '@/models/playlist';
export type {
  PersonalFmMode,
  PersonalFmSongPoolId,
  PersonalFmAction,
  PlaybackQueueMetaValueMap,
  PlaybackQueueState,
  SetPlaybackQueueOptions,
} from './types';
export {
  DEFAULT_PLAYBACK_QUEUE_ID,
  DISCOVER_QUEUE_ID,
  isTransientPlaybackQueue,
  FAVORITES_PAGE_SIZE,
  LISTEN_TOGETHER_QUEUE_ID,
  MANUAL_PLAYBACK_QUEUE_ID,
  MAX_PLAYBACK_QUEUE_COUNT,
  PERSONAL_FM_MODE,
  PERSONAL_FM_QUEUE_ID,
} from './constants';
export {
  getPersonalFmModePresentation,
  getPersonalFmSongPoolPresentation,
  resolveSongQueueKey,
} from './helpers';

export const usePlaylistStore = defineStore('playlist', {
  state: () => ({
    defaultList: toRawSongList([]),
    favorites: shallowRef<Song[]>([]),
    favoritesLoaded: false,
    favoritesLoading: false,
    userCollectionsGeneration: 0,
    userPlaylists: [] as PlaylistMeta[],
    queueFilteredInvalidCount: 0,
    queuedNextTrackIds: [] as string[],
    playbackQueues: [] as PlaybackQueueState[],
    activeQueueId: DEFAULT_PLAYBACK_QUEUE_ID,
    lastNonFmQueueId: DEFAULT_PLAYBACK_QUEUE_ID,
    playbackStorageReady: false,
    /** 队列使用记录的单调序号，保证同一账号内的“最近常听”顺序稳定 */
    playbackUsageSeq: 0,
    playlistContentChangeSeq: 0,
    playlistContentVersions: {} as Record<string, number>,
    playlistContentChanges: {} as Record<
      string,
      { id: number; version: number; action: 'add' | 'remove' | 'refresh'; songs: Song[] }[]
    >,
    personalFmMode: PERSONAL_FM_MODE as PersonalFmMode,
    personalFmSongPoolId: 0 as PersonalFmSongPoolId,
    personalFmPreferencesReady: false,
    personalFmBuffer: toRawSongList([]),
    personalFmSessionEpoch: 0,
    /** 私人 FM 会话同步态（mark_list / sync_point / 会话内红心 hash），随账号和会话重置清空。 */
    personalFmSync: {
      scope: '',
      markList: '',
      syncPoint: 0,
      likedHashes: [],
    } as PersonalFmSyncState,
  }),
  getters: {
    likedPlaylist(state) {
      return findLikedPlaylist(state.userPlaylists);
    },
    activeQueue(state): PlaybackQueueState | null {
      return state.playbackQueues.find((queue) => queue.id === state.activeQueueId) ?? null;
    },
    getQueueSongCount() {
      return (queue: PlaybackQueueState | null | undefined) =>
        Math.max(0, queue?.songCount ?? queue?.songs.length ?? 0);
    },
    playbackQueueList(state): PlaybackQueueState[] {
      return state.playbackQueues
        .slice()
        .sort(
          (left, right) => right.updatedAt - left.updatedAt || right.createdAt - left.createdAt,
        );
    },
    historyPlaybackQueues(): PlaybackQueueState[] {
      return this.playbackQueueList.filter(
        (queue) =>
          queue.id !== this.activeQueueId &&
          queue.id !== MANUAL_PLAYBACK_QUEUE_ID &&
          !isTransientPlaybackQueue(queue.id) &&
          this.getQueueSongCount(queue) > 0,
      );
    },
    recentPlaybackQueues(): PlaybackQueueState[] {
      return this.playbackQueueList.filter(
        (queue) =>
          queue.id !== this.activeQueueId &&
          queue.id !== MANUAL_PLAYBACK_QUEUE_ID &&
          !isTransientPlaybackQueue(queue.id) &&
          this.getQueueSongCount(queue) > 0,
      );
    },
    customPlaybackQueue(): PlaybackQueueState | null {
      return (
        this.playbackQueues.find(
          (queue) => queue.id === MANUAL_PLAYBACK_QUEUE_ID && this.getQueueSongCount(queue) > 0,
        ) ?? null
      );
    },
    likedPlaylistQueryId(): string | number | null {
      const playlist = this.likedPlaylist;
      if (!playlist) return null;
      return (
        playlist.listCreateGid || playlist.globalCollectionId || playlist.listid || playlist.id
      );
    },
    likedPlaylistListId(): number | null {
      const playlist = this.likedPlaylist;
      if (!playlist?.listid) return null;
      return playlist.listid;
    },
    favoriteSongKeySet(state): Set<string> {
      return new Set(state.favorites.flatMap(resolveFavoriteSongKeys));
    },
  },
  actions: {
    replenishDiscoverQueue: discoverActions.replenishDiscoverQueue,
    applyPlaybackSnapshot(snapshot: {
      queues: PlaybackQueueState[];
      activeQueueId: string;
      lastNonFmQueueId: string;
    }) {
      this.playbackQueues = normalizePlaybackQueuesRuntime(
        (snapshot.queues ?? []) as PlaybackQueueState[],
      );
      this.activeQueueId = snapshot.activeQueueId || DEFAULT_PLAYBACK_QUEUE_ID;
      this.lastNonFmQueueId = snapshot.lastNonFmQueueId || this.activeQueueId;
      // 恢复各账号已持久化的使用序号，新的记录从最大值继续递增
      let usageSeq = 0;
      for (const queue of this.playbackQueues) {
        for (const value of Object.values(queue.usageByAccount ?? {})) {
          if (Number.isFinite(value)) usageSeq = Math.max(usageSeq, value);
        }
      }
      this.playbackUsageSeq = usageSeq;
      this.syncLegacyPlaybackState();
    },
    /**
     * 记录一次队列“使用”：打开/切换队列或真正开始播放时调用。
     * 队列内容全局共享，只有这份按账号的使用序号用于“最近常听”的过滤与排序；
     * 与上游一致，恢复快照（applyPlaybackSnapshot）时绝不记录，避免把旧队列推断给当前账号。
     */
    recordPlaybackQueueUsage(queueId?: string | number | null) {
      const resolvedId = String(queueId ?? this.activeQueueId ?? '');
      const queue = this.playbackQueues.find((item) => item.id === resolvedId);
      if (!queue) return null;
      const account = resolveAccountId(useUserStore());
      const nextUsage = this.playbackUsageSeq + 1;
      this.playbackUsageSeq = nextUsage;
      queue.usageByAccount = { ...(queue.usageByAccount ?? {}), [account]: nextUsage };
      return queue;
    },
    upsertPlaybackQueueInMemory(queue: PlaybackQueueState) {
      normalizePlaybackQueueRuntime(queue);
      const index = this.playbackQueues.findIndex((item) => item.id === queue.id);
      if (index === -1) this.playbackQueues.unshift(queue);
      else this.playbackQueues.splice(index, 1, queue);
      if (queue.id === this.activeQueueId) this.syncLegacyPlaybackState();
    },
    async loadPlaybackQueueFromStorage(queueId: string | number) {
      if (!window.electron?.storage) return this.getQueueById(queueId);
      const queue = await window.electron.storage.getPlaybackQueue({ queueId: String(queueId) });
      if (!queue) return null;
      this.upsertPlaybackQueueInMemory(queue as PlaybackQueueState);
      return this.getQueueById(queueId);
    },
    async ensurePlaybackQueueSongsLoaded(queueId: string | number) {
      const queue = this.getQueueById(queueId);
      if (!queue) return null;
      if (queue.songs.length > 0 || (queue.songCount ?? 0) === 0) return queue;
      return this.loadPlaybackQueueFromStorage(queue.id);
    },
    markLastNonFmQueue(queueId: string | number | null | undefined) {
      const resolvedId = String(queueId ?? '');
      if (
        !resolvedId ||
        isTransientPlaybackQueue(resolvedId) ||
        resolvedId === MANUAL_PLAYBACK_QUEUE_ID
      )
        return;
      this.lastNonFmQueueId = resolvedId;
    },
    async hydratePlaybackStateFromStorage() {
      if (!window.electron?.storage) {
        this.playbackStorageReady = true;
        return;
      }
      const snapshot = await window.electron.storage.getPlaybackSnapshot();
      this.playbackStorageReady = true;
      this.applyPlaybackSnapshot(
        snapshot as {
          queues: PlaybackQueueState[];
          activeQueueId: string;
          lastNonFmQueueId: string;
        },
      );
      if (this.playbackQueues.some((queue) => queue.id === PERSONAL_FM_QUEUE_ID)) {
        this.removePersonalFmQueue();
      }
      if (this.playbackQueues.some((queue) => queue.id === DISCOVER_QUEUE_ID)) {
        this.removePlaybackQueue(DISCOVER_QUEUE_ID);
      }
      if (this.playbackQueues.some((queue) => queue.id === LISTEN_TOGETHER_QUEUE_ID)) {
        this.removePlaybackQueue(LISTEN_TOGETHER_QUEUE_ID);
      }
    },
    async hydratePersonalFmPreferences() {
      const storage = window.electron?.storage;
      if (!storage) {
        this.personalFmPreferencesReady = true;
        return;
      }

      const preferences = await storage.getKv<{
        mode?: PersonalFmMode;
        songPoolId?: PersonalFmSongPoolId;
      }>(PERSONAL_FM_PREFERENCES_STORAGE_KEY);

      if (preferences && typeof preferences === 'object') {
        this.personalFmMode = getPersonalFmModePresentation(preferences.mode).mode;
        this.personalFmSongPoolId = getPersonalFmSongPoolPresentation(
          preferences.songPoolId,
        ).songPoolId;
      }
      this.personalFmPreferencesReady = true;
    },
    persistPersonalFmPreferences() {
      if (!this.personalFmPreferencesReady || !window.electron?.storage) return;
      void window.electron.storage.setKv(PERSONAL_FM_PREFERENCES_STORAGE_KEY, {
        mode: this.personalFmMode,
        songPoolId: this.personalFmSongPoolId,
      });
    },
    persistQueueToStorage(queue: PlaybackQueueState) {
      if (!this.playbackStorageReady || !window.electron?.storage) return;
      void window.electron.storage.replacePlaybackQueue(
        toPlain({
          queue: toStorageQueue(queue),
          activeQueueId: this.activeQueueId,
          lastNonFmQueueId: this.lastNonFmQueueId,
        }),
      );
    },
    persistQueueAppendToStorage(queue: PlaybackQueueState, songs: Song[]) {
      if (!this.playbackStorageReady || !window.electron?.storage || songs.length === 0) return;
      void window.electron.storage.appendPlaybackQueueItems(
        toPlain({
          queue: toStorageQueueMeta(queue),
          songs: toRawSongList(songs),
          activeQueueId: this.activeQueueId,
          lastNonFmQueueId: this.lastNonFmQueueId,
        }),
      );
    },
    persistQueueMetaToStorage(queue: PlaybackQueueState) {
      if (!this.playbackStorageReady || !window.electron?.storage) return;
      void window.electron.storage.updatePlaybackQueueMeta(
        toPlain({
          queue: toStorageQueueMeta(queue),
          activeQueueId: this.activeQueueId,
          lastNonFmQueueId: this.lastNonFmQueueId,
        }),
      );
    },
    persistQueueClearToStorage(queue: PlaybackQueueState) {
      if (!this.playbackStorageReady || !window.electron?.storage) return;
      void window.electron.storage.clearPlaybackQueue(
        toPlain({
          queue: toStorageQueueMeta(queue),
          activeQueueId: this.activeQueueId,
          lastNonFmQueueId: this.lastNonFmQueueId,
        }),
      );
    },
    persistQueueRemovalToStorage(queueId: string) {
      if (!this.playbackStorageReady || !window.electron?.storage) return;
      // 仅持久化删除，不要把返回的快照回灌内存：删除后调用方可能立即重建队列
      // （如私人 FM 首次播放的 recreate 流程），异步快照会用删除瞬间的过期状态覆盖
      // 刚建好的队列并改写 activeQueueId，导致首次播放队列被清空、需再点一次才生效。
      void window.electron.storage.removePlaybackQueue({ queueId });
    },
    persistQueueItemRemovalToStorage(queue: PlaybackQueueState, songId: string | number) {
      if (!this.playbackStorageReady || !window.electron?.storage) return;
      void window.electron.storage.removePlaybackQueueItem(
        toPlain({
          queueId: queue.id,
          songId,
          queuedNextTrackIds: queue.queuedNextTrackIds,
          currentTrackId: queue.currentTrackId,
          updatedAt: queue.updatedAt,
        }),
      );
    },
    persistQueueReorderToStorage(queue: PlaybackQueueState) {
      if (!this.playbackStorageReady || !window.electron?.storage) return;
      void window.electron.storage.reorderPlaybackQueueItems(
        toPlain({
          queueId: queue.id,
          songs: toRawSongList(queue.songs),
          updatedAt: queue.updatedAt,
        }),
      );
    },
    persistQueueCurrentTrackToStorage(queueId: string, trackId: string | null) {
      if (!this.playbackStorageReady || !window.electron?.storage) return;
      void window.electron.storage.setQueueCurrentTrack(
        toPlain({
          queueId,
          trackId,
        }),
      );
    },
    getPreferredManualQueueOptions: queueActions.getPreferredManualQueueOptions,
    getPlaybackQueueSongs: queueActions.getPlaybackQueueSongs,
    syncLegacyPlaybackState: queueActions.syncLegacyPlaybackState,
    trimPlaybackQueues: queueActions.trimPlaybackQueues,
    hydratePlaybackQueues: queueActions.hydratePlaybackQueues,
    ensurePlaybackQueue: queueActions.ensurePlaybackQueue,
    setActiveQueue: queueActions.setActiveQueue,
    removePersonalFmQueue: queueActions.removePersonalFmQueue,
    getQueueById: queueActions.getQueueById,
    updateQueueCurrentTrack: queueActions.updateQueueCurrentTrack,
    getQueueRemainingSongCount: queueActions.getQueueRemainingSongCount,
    getPersonalFmPreviewTrack: personalFmActions.getPersonalFmPreviewTrack,
    peekNextPersonalFmCandidate: personalFmActions.peekNextPersonalFmCandidate,
    commitPersonalFmCandidate: personalFmActions.commitPersonalFmCandidate,
    skipFailedPersonalFmCandidate: personalFmActions.skipFailedPersonalFmCandidate,
    replenishPersonalFmBuffer: personalFmActions.replenishPersonalFmBuffer,
    reportPersonalFmAdvance: personalFmActions.reportPersonalFmAdvance,
    reportPersonalFmFeedback: personalFmActions.reportPersonalFmFeedback,
    getPersonalFmDisplayTracks: personalFmActions.getPersonalFmDisplayTracks,
    updatePersonalFmMode: personalFmActions.updatePersonalFmMode,
    updatePersonalFmSongPool: personalFmActions.updatePersonalFmSongPool,
    isPersonalFmSessionResetPending: personalFmActions.isPersonalFmSessionResetPending,
    resetPersonalFmPreview: personalFmActions.resetPersonalFmPreview,
    refreshPersonalFmPreview: personalFmActions.refreshPersonalFmPreview,
    fetchPersonalFmSongs: personalFmActions.fetchPersonalFmSongs,
    startPersonalFm: personalFmActions.startPersonalFm,
    activatePersonalFmTrack: personalFmActions.activatePersonalFmTrack,
    ensurePersonalFmQueue: personalFmActions.ensurePersonalFmQueue,
    consumeNextPersonalFmTrack: personalFmActions.consumeNextPersonalFmTrack,
    ensureLikedPlaylistReady: favoritesActions.ensureLikedPlaylistReady,
    resetUserCollections: favoritesActions.resetUserCollections,
    isFavoriteSong: favoritesActions.isFavoriteSong,
    refreshFavoriteSongIdentity: favoritesActions.refreshFavoriteSongIdentity,
    findPlaylistByIdentity: userActions.findPlaylistByIdentity,
    isFavoriteAlbum: userActions.isFavoriteAlbum,
    isOwnedPlaylist: userActions.isOwnedPlaylist,
    canManagePlaylistSongs: userActions.canManagePlaylistSongs,
    getCreatedPlaylists: userActions.getCreatedPlaylists,
    resolveNumericListId: userActions.resolveNumericListId,
    rememberPlaylistSongs: favoritesActions.rememberPlaylistSongs,
    forgetPlaylistSongs: favoritesActions.forgetPlaylistSongs,
    hasCompleteKnownPlaylistSongs: favoritesActions.hasCompleteKnownPlaylistSongs,
    getKnownPlaylistSongs: favoritesActions.getKnownPlaylistSongs,
    syncCloudFavorites: favoritesActions.syncCloudFavorites,
    fetchLikedPlaylistSongs: favoritesActions.fetchLikedPlaylistSongs,
    waitForFavoritesLoaded: favoritesActions.waitForFavoritesLoaded,
    setPlaybackQueue: queueActions.setPlaybackQueue,
    setPlaybackQueueWithOptions: queueActions.setPlaybackQueueWithOptions,
    clearPlaybackQueue: queueActions.clearPlaybackQueue,
    appendToPlaybackQueue: queueActions.appendToPlaybackQueue,
    removePlaybackQueue: queueActions.removePlaybackQueue,
    enqueuePlayNext: queueActions.enqueuePlayNext,
    enqueuePlayNextSequential: queueActions.enqueuePlayNextSequential,
    consumeQueuedNextTrackId: queueActions.consumeQueuedNextTrackId,
    consumeQueuedNextTrackIds: queueActions.consumeQueuedNextTrackIds,
    peekQueuedNextTrackId: queueActions.peekQueuedNextTrackId,
    syncQueuedNextTrackIds: queueActions.syncQueuedNextTrackIds,
    removeFromQueue: queueActions.removeFromQueue,
    reorderPlaybackQueue: queueActions.reorderPlaybackQueue,
    markPlaylistContentChanged(
      listId: string | number | null | undefined,
      action: 'add' | 'remove' | 'refresh',
      songs: readonly Song[] = [],
    ) {
      if (listId === undefined || listId === null || String(listId) === '') return;
      const targetId = String(listId);
      const matched = this.findPlaylistByIdentity(targetId);
      const affectedIds = new Set([targetId]);
      if (matched) {
        getPlaylistIdentityValues(matched).forEach((id) => affectedIds.add(id));
      }

      const delta = action === 'add' ? songs.length : action === 'remove' ? -songs.length : 0;
      if (delta !== 0 && matched) {
        const index = this.userPlaylists.findIndex((playlist) => playlist === matched);
        if (index !== -1) {
          const count = Math.max(0, (matched.count ?? 0) + delta);
          this.userPlaylists.splice(index, 1, { ...matched, count });
        }
      }

      const nextVersions = { ...this.playlistContentVersions };
      const nextChanges = { ...this.playlistContentChanges };
      const rawSongs = toRawSongList(Array.from(songs) as Song[]);
      const changeId = this.playlistContentChangeSeq + 1;
      this.playlistContentChangeSeq = changeId;
      affectedIds.forEach((id) => {
        const version = (nextVersions[id] ?? 0) + 1;
        nextVersions[id] = version;
        nextChanges[id] = [
          ...(nextChanges[id] ?? []),
          { id: changeId, version, action, songs: rawSongs },
        ].slice(-20);
      });
      this.playlistContentVersions = nextVersions;
      this.playlistContentChanges = nextChanges;
    },
    addToPlaylist: favoritesActions.addToPlaylist,
    removeFromPlaylist: favoritesActions.removeFromPlaylist,
    addSongsToPlaylist: favoritesActions.addSongsToPlaylist,
    removeSongsFromPlaylist: favoritesActions.removeSongsFromPlaylist,
    addToFavorites: favoritesActions.addToFavorites,
    removeFromFavorites: favoritesActions.removeFromFavorites,
    removeFavoriteSong: favoritesActions.removeFavoriteSong,
    fetchUserPlaylists: userActions.fetchUserPlaylists,
    createPlaylist: userActions.createPlaylist,
    createPlaylistAndReturnId: userActions.createPlaylistAndReturnId,
    deleteOwnedPlaylist: userActions.deleteOwnedPlaylist,
    favoritePlaylist: userActions.favoritePlaylist,
    favoriteAlbum: userActions.favoriteAlbum,
    unfavoriteAlbum: userActions.unfavoriteAlbum,
    unfavoritePlaylist: userActions.unfavoritePlaylist,
  },
});
