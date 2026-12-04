import type { Song } from '@/models/song';
import { reconcileQueuedNextForQueueReplacement } from '../../../shared/playbackQueueDecision';
import {
  DEFAULT_PLAYBACK_QUEUE_ID,
  DISCOVER_QUEUE_ID,
  isTransientPlaybackQueue,
  MANUAL_PLAYBACK_QUEUE_ID,
  MAX_PLAYBACK_QUEUE_COUNT,
  PERSONAL_FM_QUEUE_ID,
} from './constants';
import {
  addSongToMatchKeySet,
  buildPlaybackQueueState,
  buildSongMatchKeySet,
  bumpPlaybackQueueRevision,
  normalizePlaybackQueueRuntime,
  songMatchesKeySet,
  toRawSongList,
} from './helpers';
import type { PlaybackQueueState, SetPlaybackQueueOptions } from './types';

type QueueStoreShape = {
  activeQueueId: string;
  defaultList: Song[];
  ensurePlaybackQueue: (queueId?: string, options?: SetPlaybackQueueOptions) => PlaybackQueueState;
  getPreferredManualQueueOptions: (options?: SetPlaybackQueueOptions) => SetPlaybackQueueOptions;
  hydratePlaybackQueues: () => void;
  lastNonFmQueueId: string;
  markLastNonFmQueue: (queueId: string | number | null | undefined) => void;
  personalFmBuffer: Song[];
  personalFmSessionEpoch: number;
  /** 由 personalFmActions 提供；FM 会话重置时同步清空 mark_list / sync_point / 红心 hash。 */
  resetPersonalFmSyncState?: () => void;
  playbackQueues: PlaybackQueueState[];
  queueFilteredInvalidCount: number;
  queuedNextTrackIds: string[];
  persistQueueAppendToStorage: (queue: PlaybackQueueState, songs: Song[]) => void;
  persistQueueClearToStorage: (queue: PlaybackQueueState) => void;
  removePersonalFmQueue: (options?: { preserveBuffer?: boolean }) => void;
  persistQueueItemRemovalToStorage: (queue: PlaybackQueueState, songId: string | number) => void;
  persistQueueMetaToStorage: (queue: PlaybackQueueState) => void;
  persistQueueRemovalToStorage: (queueId: string) => void;
  persistQueueReorderToStorage: (queue: PlaybackQueueState) => void;
  persistQueueToStorage: (queue: PlaybackQueueState) => void;
  persistQueueCurrentTrackToStorage: (queueId: string, trackId: string | null) => void;
  recordPlaybackQueueUsage: (queueId?: string | number | null) => PlaybackQueueState | null;
  setPlaybackQueueWithOptions: (
    songs: Song[],
    filteredInvalidCount?: number,
    options?: SetPlaybackQueueOptions,
  ) => void;
  consumeQueuedNextTrackIds: (
    songIds: readonly (string | number)[],
    queueId?: string | number,
  ) => void;
  syncLegacyPlaybackState: () => void;
  trimPlaybackQueues: (limit?: number) => void;
};

export const queueActions = {
  getPreferredManualQueueOptions(this: QueueStoreShape, options: SetPlaybackQueueOptions = {}) {
    if (options.queueId) return { ...options };

    const activeQueue =
      this.playbackQueues.find((queue) => queue.id === this.activeQueueId) ?? null;

    if (activeQueue && !isTransientPlaybackQueue(activeQueue.id)) {
      this.markLastNonFmQueue(activeQueue.id);
      return { ...options, queueId: activeQueue.id };
    }

    const fallbackQueue =
      this.playbackQueues.find((queue) => queue.id === this.lastNonFmQueueId) ??
      this.playbackQueues.find((queue) => !isTransientPlaybackQueue(queue.id)) ??
      null;

    if (!fallbackQueue) {
      return { ...options, queueId: DEFAULT_PLAYBACK_QUEUE_ID };
    }

    this.markLastNonFmQueue(fallbackQueue.id);
    return {
      ...options,
      queueId: fallbackQueue.id,
      title: options.title ?? fallbackQueue.title,
      subtitle: options.subtitle ?? fallbackQueue.subtitle,
      coverUrl: options.coverUrl ?? fallbackQueue.coverUrl,
      type: options.type ?? fallbackQueue.type,
      dynamic: options.dynamic ?? fallbackQueue.dynamic,
      meta: options.meta ? { ...fallbackQueue.meta, ...options.meta } : { ...fallbackQueue.meta },
    };
  },
  getPlaybackQueueSongs(this: QueueStoreShape, queueId?: string | number | null) {
    const resolvedId = String(queueId ?? '');
    if (!resolvedId) return [];
    const queue = this.playbackQueues.find((item) => item.id === resolvedId);
    return queue?.songs.slice() ?? [];
  },
  syncLegacyPlaybackState(this: QueueStoreShape) {
    // All activation paths (including FM) synchronize here. Browsing away does not.
    if (
      this.activeQueueId !== DISCOVER_QUEUE_ID &&
      this.playbackQueues.some((queue) => queue.id === DISCOVER_QUEUE_ID)
    ) {
      this.playbackQueues = this.playbackQueues.filter((queue) => queue.id !== DISCOVER_QUEUE_ID);
      if (this.lastNonFmQueueId === DISCOVER_QUEUE_ID) {
        this.lastNonFmQueueId =
          this.playbackQueues.find((queue) => !isTransientPlaybackQueue(queue.id))?.id ??
          DEFAULT_PLAYBACK_QUEUE_ID;
      }
      this.persistQueueRemovalToStorage(DISCOVER_QUEUE_ID);
    }
    const activeQueue =
      this.playbackQueues.find((queue) => queue.id === this.activeQueueId) ??
      this.playbackQueues[0] ??
      null;

    if (!activeQueue) {
      if (this.defaultList.length > 0) this.defaultList = toRawSongList([]);
      this.queueFilteredInvalidCount = 0;
      if (this.queuedNextTrackIds.length > 0) this.queuedNextTrackIds = [];
      return;
    }

    if (this.defaultList !== activeQueue.songs) {
      this.defaultList = activeQueue.songs;
    }
    activeQueue.songCount = Math.max(activeQueue.songCount ?? 0, activeQueue.songs.length);
    this.queueFilteredInvalidCount = Math.max(0, activeQueue.filteredInvalidCount);
    if (this.queuedNextTrackIds !== activeQueue.queuedNextTrackIds) {
      this.queuedNextTrackIds = activeQueue.queuedNextTrackIds;
    }
    this.markLastNonFmQueue(activeQueue.id);
  },
  trimPlaybackQueues(this: QueueStoreShape, limit = MAX_PLAYBACK_QUEUE_COUNT) {
    if (this.playbackQueues.length <= limit) return;
    const protectedIds = new Set<string>([this.activeQueueId, DEFAULT_PLAYBACK_QUEUE_ID]);
    const removable = this.playbackQueues
      .filter((queue) => !protectedIds.has(queue.id))
      .sort((left, right) => left.createdAt - right.createdAt || left.updatedAt - right.updatedAt);

    const nextQueues = this.playbackQueues.slice();
    const removedIds: string[] = [];
    while (nextQueues.length > limit && removable.length > 0) {
      const target = removable.shift();
      if (!target) break;
      const index = nextQueues.findIndex((queue) => queue.id === target.id);
      if (index >= 0) {
        nextQueues.splice(index, 1);
        removedIds.push(target.id);
      }
    }

    this.playbackQueues = nextQueues.map(normalizePlaybackQueueRuntime);
    removedIds.forEach((id) => this.persistQueueRemovalToStorage(id));
  },
  hydratePlaybackQueues(this: QueueStoreShape) {
    if (this.playbackQueues.length > 0) {
      if (!this.playbackQueues.some((queue) => queue.id === this.activeQueueId)) {
        this.activeQueueId = this.playbackQueues[0]?.id ?? DEFAULT_PLAYBACK_QUEUE_ID;
      }
      this.syncLegacyPlaybackState();
      return;
    }

    if (
      this.defaultList.length === 0 &&
      this.queueFilteredInvalidCount === 0 &&
      this.queuedNextTrackIds.length === 0
    ) {
      return;
    }

    this.playbackQueues = [
      {
        ...buildPlaybackQueueState(
          {
            queueId: this.activeQueueId || DEFAULT_PLAYBACK_QUEUE_ID,
            title: '播放列表',
            type: 'default',
          },
          toRawSongList(this.defaultList),
          this.queueFilteredInvalidCount,
        ),
        queuedNextTrackIds: this.queuedNextTrackIds.slice(),
      },
    ];
    this.activeQueueId = this.playbackQueues[0].id;
    this.syncLegacyPlaybackState();
  },
  ensurePlaybackQueue(
    this: QueueStoreShape,
    queueId?: string,
    options: SetPlaybackQueueOptions = {},
  ) {
    this.hydratePlaybackQueues();
    const resolvedId = String(
      queueId ?? options.queueId ?? this.activeQueueId ?? DEFAULT_PLAYBACK_QUEUE_ID,
    );
    const matched = this.playbackQueues.find((queue) => queue.id === resolvedId);
    if (matched) return matched;

    const created = buildPlaybackQueueState({
      queueId: resolvedId,
      title: options.title,
      subtitle: options.subtitle,
      coverUrl: options.coverUrl,
      type: options.type,
      dynamic: options.dynamic,
      meta: options.meta,
    });
    this.playbackQueues.unshift(normalizePlaybackQueueRuntime(created));
    this.trimPlaybackQueues();
    this.persistQueueMetaToStorage(created);
    return created;
  },
  setActiveQueue(this: QueueStoreShape, queueId: string | number) {
    const previousActiveQueueId = this.activeQueueId;
    const matched = this.ensurePlaybackQueue(String(queueId));
    this.activeQueueId = matched.id;
    matched.updatedAt = Date.now();
    this.markLastNonFmQueue(matched.id);
    this.recordPlaybackQueueUsage(matched.id);
    if (previousActiveQueueId === PERSONAL_FM_QUEUE_ID && matched.id !== PERSONAL_FM_QUEUE_ID) {
      this.removePersonalFmQueue();
      return;
    }
    this.syncLegacyPlaybackState();
    this.persistQueueMetaToStorage(matched);
  },
  removePersonalFmQueue(this: QueueStoreShape, options?: { preserveBuffer?: boolean }) {
    this.personalFmSessionEpoch++;
    this.resetPersonalFmSyncState?.();
    const nextQueues = this.playbackQueues.filter((queue) => queue.id !== PERSONAL_FM_QUEUE_ID);
    this.playbackQueues = nextQueues.map(normalizePlaybackQueueRuntime);
    if (this.activeQueueId === PERSONAL_FM_QUEUE_ID) {
      const fallbackQueue =
        nextQueues.find((queue) => queue.id === this.lastNonFmQueueId) ??
        nextQueues.find((queue) => queue.id !== PERSONAL_FM_QUEUE_ID) ??
        nextQueues[0] ??
        null;
      this.activeQueueId = fallbackQueue?.id ?? DEFAULT_PLAYBACK_QUEUE_ID;
    }
    if (!options?.preserveBuffer) {
      this.personalFmBuffer = toRawSongList([]);
    }
    this.syncLegacyPlaybackState();
    const activeQueue = this.playbackQueues.find((queue) => queue.id === this.activeQueueId);
    if (activeQueue) this.persistQueueMetaToStorage(activeQueue);
    this.persistQueueRemovalToStorage(PERSONAL_FM_QUEUE_ID);
  },
  getQueueById(this: QueueStoreShape, queueId?: string | number | null) {
    const resolvedId = String(queueId ?? '');
    if (!resolvedId) return null;
    return this.playbackQueues.find((item) => item.id === resolvedId) ?? null;
  },
  updateQueueCurrentTrack(
    this: QueueStoreShape,
    songId: string | number | null | undefined,
    queueId?: string,
  ) {
    const targetQueue = this.ensurePlaybackQueue(queueId);
    targetQueue.currentTrackId =
      songId === undefined || songId === null || String(songId) === '' ? null : String(songId);
    targetQueue.updatedAt = Date.now();
    if (targetQueue.id === this.activeQueueId) {
      this.syncLegacyPlaybackState();
    }
    this.persistQueueCurrentTrackToStorage(targetQueue.id, targetQueue.currentTrackId);
  },
  getQueueRemainingSongCount(this: QueueStoreShape, queueId?: string, trackId?: string | null) {
    const targetQueue = this.ensurePlaybackQueue(queueId);
    const currentTrackId = String(trackId ?? targetQueue.currentTrackId ?? '');
    if (!currentTrackId) return targetQueue.songs.length;
    const currentIndex = targetQueue.songs.findIndex((song) => String(song.id) === currentTrackId);
    if (currentIndex === -1) return targetQueue.songs.length;
    return Math.max(0, targetQueue.songs.length - currentIndex - 1);
  },
  setPlaybackQueueWithOptions(
    this: QueueStoreShape,
    songs: Song[],
    filteredInvalidCount = 0,
    options: SetPlaybackQueueOptions = {},
  ) {
    const previousActiveQueueId = this.activeQueueId;
    const targetQueue = this.ensurePlaybackQueue(options.queueId, options);
    const previousSongs = targetQueue.songs;
    const nextSongs = toRawSongList(songs);
    const replacement = reconcileQueuedNextForQueueReplacement({
      previousTracks: previousSongs,
      nextTracks: nextSongs,
      queuedNextTrackIds: targetQueue.queuedNextTrackIds,
      preserveQueuedNext: options.preserveQueuedNext,
      getTrackId: (song) => song.id,
    });
    targetQueue.songs = nextSongs;
    targetQueue.songCount = targetQueue.songs.length;
    targetQueue.filteredInvalidCount = Math.max(0, filteredInvalidCount);
    if (replacement.orderChanged) {
      targetQueue.queuedNextTrackIds = replacement.queuedNextTrackIds;
      bumpPlaybackQueueRevision(targetQueue);
    }
    targetQueue.title = options.title?.trim() || targetQueue.title || '播放列表';
    targetQueue.subtitle = options.subtitle?.trim() ?? targetQueue.subtitle;
    targetQueue.coverUrl = options.coverUrl?.trim() ?? targetQueue.coverUrl;
    targetQueue.type = options.type ?? targetQueue.type;
    targetQueue.dynamic = options.dynamic ?? targetQueue.dynamic;
    targetQueue.meta = options.meta ? { ...targetQueue.meta, ...options.meta } : targetQueue.meta;
    if (
      targetQueue.currentTrackId &&
      !targetQueue.songs.some((song) => String(song.id) === String(targetQueue.currentTrackId))
    ) {
      targetQueue.currentTrackId = null;
    }
    targetQueue.updatedAt = Date.now();
    const shouldActivate = options.activate !== false;
    if (shouldActivate) {
      this.activeQueueId = targetQueue.id;
      this.markLastNonFmQueue(targetQueue.id);
      // 打开/切换队列即算一次使用：按当前账号记录，供“最近常听”过滤与排序。
      // 恢复快照（applyPlaybackSnapshot）不走这里，旧队列不会被推断归属给当前账号。
      this.recordPlaybackQueueUsage(targetQueue.id);
    }
    if (
      shouldActivate &&
      previousActiveQueueId === PERSONAL_FM_QUEUE_ID &&
      targetQueue.id !== PERSONAL_FM_QUEUE_ID
    ) {
      this.removePersonalFmQueue();
      return;
    }
    this.trimPlaybackQueues();
    this.syncLegacyPlaybackState();
    if (replacement.appendOnly)
      this.persistQueueAppendToStorage(targetQueue, nextSongs.slice(previousSongs.length));
    else this.persistQueueToStorage(targetQueue);
  },
  setPlaybackQueue(this: QueueStoreShape, songs: Song[], filteredInvalidCount = 0) {
    this.setPlaybackQueueWithOptions(songs, filteredInvalidCount);
  },
  clearPlaybackQueue(this: QueueStoreShape, queueId?: string | number) {
    const targetQueue = this.ensurePlaybackQueue(queueId != null ? String(queueId) : undefined);
    const playbackDecisionChanged =
      targetQueue.songs.length > 0 ||
      targetQueue.queuedNextTrackIds.length > 0 ||
      targetQueue.currentTrackId !== null;
    targetQueue.songs = toRawSongList([]);
    targetQueue.songCount = 0;
    targetQueue.filteredInvalidCount = 0;
    targetQueue.queuedNextTrackIds = [];
    targetQueue.currentTrackId = null;
    if (targetQueue.id === PERSONAL_FM_QUEUE_ID) {
      this.personalFmSessionEpoch++;
      this.resetPersonalFmSyncState?.();
      this.personalFmBuffer = toRawSongList([]);
    }
    if (playbackDecisionChanged) bumpPlaybackQueueRevision(targetQueue);
    targetQueue.updatedAt = Date.now();
    this.syncLegacyPlaybackState();
    this.persistQueueClearToStorage(targetQueue);
  },
  appendToPlaybackQueue(
    this: QueueStoreShape,
    songs: Song[],
    options: SetPlaybackQueueOptions = {},
  ) {
    if (songs.length === 0) return 0;
    const previousActiveQueueId = this.activeQueueId;
    const resolvedOptions =
      !options.queueId && isTransientPlaybackQueue(previousActiveQueueId)
        ? this.getPreferredManualQueueOptions(options)
        : options;
    const targetQueue = this.ensurePlaybackQueue(resolvedOptions.queueId, resolvedOptions);
    const shouldActivate =
      resolvedOptions.activate !== false &&
      (resolvedOptions.activate === true ||
        !isTransientPlaybackQueue(previousActiveQueueId) ||
        isTransientPlaybackQueue(targetQueue.id));
    if (targetQueue.songs.length === 0 && (targetQueue.songCount ?? 0) > 0) {
      // incoming 自身去重：与下方入队分支一致，采用命名空间隔离的键集语义
      // （曲库歌曲保留 isSameSong + id 兜底），避免 O(m²) 的 findIndex 双重扫描。
      const incoming: Song[] = [];
      const seenKeys = buildSongMatchKeySet([], true);
      for (const song of songs) {
        if (songMatchesKeySet(song, seenKeys)) continue;
        addSongToMatchKeySet(song, seenKeys, true);
        incoming.push(song);
      }
      if (incoming.length === 0) return 0;
      targetQueue.songCount = Math.max(0, targetQueue.songCount ?? 0) + incoming.length;
      bumpPlaybackQueueRevision(targetQueue);
      targetQueue.title = resolvedOptions.title?.trim() || targetQueue.title || '播放列表';
      targetQueue.subtitle = resolvedOptions.subtitle?.trim() ?? targetQueue.subtitle;
      targetQueue.coverUrl = resolvedOptions.coverUrl?.trim() ?? targetQueue.coverUrl;
      targetQueue.type = resolvedOptions.type ?? targetQueue.type;
      targetQueue.dynamic = resolvedOptions.dynamic ?? targetQueue.dynamic;
      targetQueue.meta = resolvedOptions.meta
        ? { ...targetQueue.meta, ...resolvedOptions.meta }
        : targetQueue.meta;
      targetQueue.updatedAt = Date.now();
      if (shouldActivate) {
        this.activeQueueId = targetQueue.id;
        this.markLastNonFmQueue(targetQueue.id);
      }
      if (
        shouldActivate &&
        previousActiveQueueId === PERSONAL_FM_QUEUE_ID &&
        targetQueue.id !== PERSONAL_FM_QUEUE_ID
      ) {
        this.removePersonalFmQueue();
        return incoming.length;
      }
      this.syncLegacyPlaybackState();
      this.persistQueueAppendToStorage(targetQueue, incoming);
      return incoming.length;
    }
    const nextList = targetQueue.songs.slice();
    const addedSongs: Song[] = [];
    let addedCount = 0;
    // 键集对曲库歌曲保留 isSameSong + id 兜底语义；插件自定义曲目按命名空间
    // 隔离，不同插件的同 id/hash 不会互相顶掉。新入队歌曲的键同步加入，
    // 保持原实现对 incoming 内部重复项同样去重的行为。
    const existingKeys = buildSongMatchKeySet(nextList, true);
    songs.forEach((song) => {
      if (songMatchesKeySet(song, existingKeys)) {
        return;
      }
      addSongToMatchKeySet(song, existingKeys, true);
      nextList.push(song);
      addedSongs.push(song);
      addedCount += 1;
    });
    if (addedCount === 0) return 0;
    targetQueue.songs = toRawSongList(nextList);
    targetQueue.songCount = nextList.length;
    bumpPlaybackQueueRevision(targetQueue);
    targetQueue.title = resolvedOptions.title?.trim() || targetQueue.title || '播放列表';
    targetQueue.subtitle = resolvedOptions.subtitle?.trim() ?? targetQueue.subtitle;
    targetQueue.coverUrl = resolvedOptions.coverUrl?.trim() ?? targetQueue.coverUrl;
    targetQueue.type = resolvedOptions.type ?? targetQueue.type;
    targetQueue.dynamic = resolvedOptions.dynamic ?? targetQueue.dynamic;
    targetQueue.meta = resolvedOptions.meta
      ? { ...targetQueue.meta, ...resolvedOptions.meta }
      : targetQueue.meta;
    targetQueue.updatedAt = Date.now();
    if (shouldActivate) {
      this.activeQueueId = targetQueue.id;
      this.markLastNonFmQueue(targetQueue.id);
    }
    if (
      shouldActivate &&
      previousActiveQueueId === PERSONAL_FM_QUEUE_ID &&
      targetQueue.id !== PERSONAL_FM_QUEUE_ID
    ) {
      this.removePersonalFmQueue();
      return addedCount;
    }
    this.trimPlaybackQueues();
    this.syncLegacyPlaybackState();
    this.persistQueueAppendToStorage(targetQueue, addedSongs);
    return addedCount;
  },
  removePlaybackQueue(this: QueueStoreShape, queueId: string | number) {
    this.hydratePlaybackQueues();
    const targetId = String(queueId ?? '');
    if (!targetId || targetId === MANUAL_PLAYBACK_QUEUE_ID) return;
    const nextQueues = this.playbackQueues.filter((queue) => queue.id !== targetId);
    if (nextQueues.length === this.playbackQueues.length) return;
    this.playbackQueues = nextQueues.map(normalizePlaybackQueueRuntime);
    if (this.activeQueueId === targetId) {
      this.activeQueueId = nextQueues[0]?.id ?? DEFAULT_PLAYBACK_QUEUE_ID;
    }
    if (this.lastNonFmQueueId === targetId) {
      const fallbackQueue = nextQueues.find((queue) => !isTransientPlaybackQueue(queue.id));
      this.lastNonFmQueueId = fallbackQueue?.id ?? DEFAULT_PLAYBACK_QUEUE_ID;
    }
    this.syncLegacyPlaybackState();
    this.persistQueueRemovalToStorage(targetId);
  },
  enqueuePlayNext(this: QueueStoreShape, songId: string | number, queueId?: string | number) {
    const id = String(songId ?? '');
    if (!id) return;
    const targetQueue = this.ensurePlaybackQueue(queueId != null ? String(queueId) : undefined);
    const nextQueuedIds = targetQueue.queuedNextTrackIds.filter((item) => item !== id);
    nextQueuedIds.unshift(id);
    if (
      nextQueuedIds.length === targetQueue.queuedNextTrackIds.length &&
      nextQueuedIds.every((item, index) => item === targetQueue.queuedNextTrackIds[index])
    )
      return;
    targetQueue.queuedNextTrackIds = nextQueuedIds;
    bumpPlaybackQueueRevision(targetQueue);
    targetQueue.updatedAt = Date.now();
    this.syncLegacyPlaybackState();
    this.persistQueueMetaToStorage(targetQueue);
  },
  enqueuePlayNextSequential(
    this: QueueStoreShape,
    songId: string | number,
    queueId?: string | number,
  ) {
    const id = String(songId ?? '');
    if (!id) return;
    const targetQueue = this.ensurePlaybackQueue(queueId != null ? String(queueId) : undefined);
    const nextQueuedIds = targetQueue.queuedNextTrackIds.filter((item) => item !== id);
    nextQueuedIds.push(id);
    if (
      nextQueuedIds.length === targetQueue.queuedNextTrackIds.length &&
      nextQueuedIds.every((item, index) => item === targetQueue.queuedNextTrackIds[index])
    )
      return;
    targetQueue.queuedNextTrackIds = nextQueuedIds;
    bumpPlaybackQueueRevision(targetQueue);
    targetQueue.updatedAt = Date.now();
    this.syncLegacyPlaybackState();
    this.persistQueueMetaToStorage(targetQueue);
  },
  consumeQueuedNextTrackId(
    this: QueueStoreShape,
    songId: string | number,
    queueId?: string | number,
  ) {
    const id = String(songId ?? '');
    if (!id) return;
    this.consumeQueuedNextTrackIds([id], queueId);
  },
  consumeQueuedNextTrackIds(
    this: QueueStoreShape,
    songIds: readonly (string | number)[],
    queueId?: string | number,
  ) {
    const ids = new Set(songIds.map((id) => String(id ?? '')).filter(Boolean));
    if (ids.size === 0) return;
    const targetQueue = this.ensurePlaybackQueue(queueId != null ? String(queueId) : undefined);
    if (targetQueue.queuedNextTrackIds.length === 0) return;
    const nextQueuedIds = targetQueue.queuedNextTrackIds.filter((item) => !ids.has(item));
    if (nextQueuedIds.length === targetQueue.queuedNextTrackIds.length) return;
    targetQueue.queuedNextTrackIds = nextQueuedIds;
    bumpPlaybackQueueRevision(targetQueue);
    targetQueue.updatedAt = Date.now();
    this.syncLegacyPlaybackState();
    this.persistQueueMetaToStorage(targetQueue);
  },
  peekQueuedNextTrackId(this: QueueStoreShape, queueId?: string | number): string | null {
    const targetQueue = this.ensurePlaybackQueue(queueId != null ? String(queueId) : undefined);
    return targetQueue.queuedNextTrackIds[0] ?? null;
  },
  syncQueuedNextTrackIds(this: QueueStoreShape, queueId?: string | number) {
    const targetQueue = this.ensurePlaybackQueue(queueId != null ? String(queueId) : undefined);
    if (targetQueue.queuedNextTrackIds.length === 0) return;
    const validIds = new Set(targetQueue.songs.map((song) => String(song.id)));
    const nextQueuedIds = targetQueue.queuedNextTrackIds.filter((id) => validIds.has(id));
    if (nextQueuedIds.length === targetQueue.queuedNextTrackIds.length) return;
    targetQueue.queuedNextTrackIds = nextQueuedIds;
    bumpPlaybackQueueRevision(targetQueue);
    targetQueue.updatedAt = Date.now();
    this.syncLegacyPlaybackState();
    this.persistQueueMetaToStorage(targetQueue);
  },
  removeFromQueue(
    this: QueueStoreShape,
    songId: string | number,
    queueId?: string | number,
    pluginSource?: string,
  ) {
    const id = String(songId ?? '');
    // 插件自定义曲目的 id 在入队时已改写为宿主全局唯一 id，id 本身即可精确定位；
    // pluginSource 参数保留用于兼容调用方，额外接受插件原始 sourceId（<插件ID>/ 前缀可省略）。
    const namespace = typeof pluginSource === 'string' ? pluginSource.trim() : '';
    const isTarget = (song: Song) => {
      if (String(song.id) !== id) return false;
      if (!namespace) return true;
      const songNamespace = String(song.pluginSource ?? '').trim();
      return songNamespace === namespace || songNamespace.endsWith(`/${namespace}`);
    };
    const targetQueue = this.ensurePlaybackQueue(queueId != null ? String(queueId) : undefined);
    const previousSongCount = targetQueue.songs.length;
    const previousQueuedCount = targetQueue.queuedNextTrackIds.length;
    targetQueue.songs = toRawSongList(targetQueue.songs.filter((song) => !isTarget(song)));
    targetQueue.songCount = targetQueue.songs.length;
    targetQueue.queuedNextTrackIds = targetQueue.queuedNextTrackIds.filter((item) => item !== id);
    if (targetQueue.currentTrackId === id) {
      targetQueue.currentTrackId = null;
    }
    if (
      targetQueue.songs.length !== previousSongCount ||
      targetQueue.queuedNextTrackIds.length !== previousQueuedCount
    ) {
      bumpPlaybackQueueRevision(targetQueue);
    }
    targetQueue.updatedAt = Date.now();
    this.syncLegacyPlaybackState();
    this.persistQueueItemRemovalToStorage(targetQueue, id);
  },
  reorderPlaybackQueue(
    this: QueueStoreShape,
    fromIndex: number,
    toIndex: number,
    queueId?: string | number,
  ) {
    if (fromIndex === toIndex) return;
    const targetQueue = this.ensurePlaybackQueue(queueId != null ? String(queueId) : undefined);
    if (fromIndex < 0 || fromIndex >= targetQueue.songs.length) return;

    const nextList = targetQueue.songs.slice();
    const [movedSong] = nextList.splice(fromIndex, 1);
    if (!movedSong) return;

    const normalizedTarget = Math.max(0, Math.min(toIndex, nextList.length));
    nextList.splice(normalizedTarget, 0, movedSong);
    targetQueue.songs = toRawSongList(nextList);
    targetQueue.songCount = nextList.length;
    bumpPlaybackQueueRevision(targetQueue);
    targetQueue.updatedAt = Date.now();
    this.syncLegacyPlaybackState();
    this.persistQueueReorderToStorage(targetQueue);
  },
};
