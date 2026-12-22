import { watch, type WatchStopHandle } from 'vue';
import { storeToRefs } from 'pinia';
import { usePlayerStore } from '@/stores/player';
import { usePlaylistStore } from '@/stores/playlist';
import { useLyricStore } from '@/stores/lyric';
import { useSettingStore } from '@/stores/setting';
import { useThemeStore } from '@/stores/theme';
import { useDesktopLyricStore } from '@/desktopLyric/store';
import { executeShortcutCommand } from '@/utils/shortcuts';
import { setWithLimit } from '@/utils/lruMap';
import { resolveFavoriteSongKey } from '@/stores/playlist/helpers';
import {
  favoriteExtensionsRevision,
  isPluginCustomSong,
  pluginFavoriteStateForSong,
  togglePluginFavoriteForSong,
} from '@/plugins/favorites';
import { getPlaybackQueuePresentation } from '@/utils/playbackQueuePresentation';
import type { Song } from '@/models/song';
import type {
  MiniPlayerCommand,
  MiniPlayerLyricPayload,
  MiniPlayerPlaybackPayload,
  MiniPlayerQueuePayload,
} from '../../shared/miniPlayer';
import {
  getLyricLinesIdentity,
  normalizeLyricLinePayload as normalizeSharedLyricLinePayload,
} from '../../shared/lyrics';
import { resolveCoverLyricColor } from '../../shared/lyricColor';
import { normalizeMiniLyricStyle } from '../../shared/miniPlayer';

const MINI_PLAYER_PROGRESS_SYNC_INTERVAL_MS = 120;
// 歌词面板未展开时使用较低的同步频率，减少 IPC 开销
const MINI_PLAYER_IDLE_SYNC_INTERVAL_MS = 500;
const FAVORITES_QUEUE_ID = 'queue:favorites';
// 收藏状态缓存上限，按歌曲键裁剪最旧条目，避免长会话无界增长
const FAVORITE_STATE_CACHE_MAX = 500;

const favoriteStateCache = new Map<string, boolean>();
const favoriteStateOverrides = new Map<string, boolean>();

const resolveSongArtist = (song: Song): string =>
  String(song.artist || song.artists?.map((item) => item.name).join(' / ') || '未知歌手');

const normalizeLyricLinePayload = normalizeSharedLyricLinePayload;

const resolveCurrentPlaybackQueue = () => {
  const playerStore = usePlayerStore();
  const playlistStore = usePlaylistStore();
  return (
    playlistStore.getQueueById(playerStore.currentSourceQueueId) ??
    playlistStore.activeQueue ??
    playlistStore.customPlaybackQueue ??
    null
  );
};

const resolveCurrentTrack = (): Song | null => {
  const playerStore = usePlayerStore();
  const playlistStore = usePlaylistStore();
  const currentId = playerStore.currentTrackId ? String(playerStore.currentTrackId) : '';
  if (!currentId) return null;
  // 优先用播放快照；尚未开始播放时（如刚打开应用）从已恢复的队列/收藏中按 id 回退解析，
  // 与主窗口 usePlayerControls.currentTrack 的解析保持一致，确保 mini 打开即显示当前歌曲。
  return (
    playerStore.currentTrackSnapshot ||
    resolveCurrentPlaybackQueue()?.songs.find((song) => String(song.id) === currentId) ||
    playlistStore.defaultList.find((song) => String(song.id) === currentId) ||
    playlistStore.favorites.find((song) => String(song.id) === currentId) ||
    null
  );
};

const resolveFavoriteCacheKey = (track: Song, fallbackId?: string | number | null) =>
  resolveFavoriteSongKey(track) || `id:${String(fallbackId ?? track.id ?? '')}`;

const isCurrentTrackFromFavoritesQueue = (track: Song) => {
  const playerStore = usePlayerStore();
  const queue = resolveCurrentPlaybackQueue();
  if (queue?.id !== FAVORITES_QUEUE_ID) return false;

  const currentId = String(playerStore.currentTrackId ?? track.id ?? '');
  const currentFavoriteKey = resolveFavoriteCacheKey(track, currentId);
  return queue.songs.some(
    (song) =>
      String(song.id) === currentId ||
      resolveFavoriteCacheKey(song, song.id) === currentFavoriteKey,
  );
};

const resolveFavoriteState = (track: Song): boolean => {
  const playerStore = usePlayerStore();
  const playlistStore = usePlaylistStore();
  // 插件自定义曲目由插件提供方维护收藏，不进入宿主酷狗收藏缓存/覆盖逻辑。
  if (isPluginCustomSong(track)) return pluginFavoriteStateForSong(track).favorite;
  const cacheKey = resolveFavoriteCacheKey(track, playerStore.currentTrackId);
  const override = favoriteStateOverrides.get(cacheKey);
  if (override !== undefined) return override;

  if (playlistStore.isFavoriteSong(track)) {
    setWithLimit(favoriteStateCache, cacheKey, true, FAVORITE_STATE_CACHE_MAX);
    return true;
  }

  if (playlistStore.favoritesLoaded) {
    setWithLimit(favoriteStateCache, cacheKey, false, FAVORITE_STATE_CACHE_MAX);
    return false;
  }

  const cached = favoriteStateCache.get(cacheKey);
  if (cached !== undefined) return cached;

  if (isCurrentTrackFromFavoritesQueue(track)) {
    setWithLimit(favoriteStateCache, cacheKey, true, FAVORITE_STATE_CACHE_MAX);
    return true;
  }

  return false;
};

const syncPlaybackSnapshotNow = () => {
  window.electron?.miniPlayer?.syncSnapshot({ playback: buildPlaybackPayload() });
};

let volumeRequestId: string | undefined;

const buildPlaybackPayload = (): MiniPlayerPlaybackPayload | null => {
  const playerStore = usePlayerStore();
  const lyricStore = useLyricStore();
  const track = resolveCurrentTrack();
  if (!track || !playerStore.currentTrackId) return null;

  const trackId = String(playerStore.currentTrackId);
  const trackSeq = Number(playerStore.nativeTrackSeq || 0);
  const duration = Number(playerStore.duration || track.duration || 0);
  const currentTime = Number(playerStore.currentTime || 0);
  const playbackRate = Number(playerStore.playbackRate || 1);
  const isPlaying = Boolean(playerStore.isPlaying);
  const isProgressBusy = Boolean(playerStore.playbackProgressIsBusy);
  const progressBusyReason = playerStore.playbackProgressBusyReason;
  const isLiveStream = Boolean(playerStore.isLiveStream);
  const displayState = playerStore.playbackDisplayState;
  const updatedAt = Number(playerStore.currentTimeUpdatedAt || Date.now());
  const seekTimestamp = Number(playerStore.seekTimestamp || 0);

  return {
    trackId,
    ...(trackSeq > 0 ? { trackSeq } : {}),
    title: String(track.name || track.title || '未知歌曲'),
    artist: resolveSongArtist(track),
    album: String(track.album ?? track.albumName ?? ''),
    coverUrl: String(track.coverUrl || track.cover || ''),
    duration,
    currentTime,
    playbackRate,
    isPlaying,
    isProgressBusy,
    progressBusyReason,
    isLiveStream,
    displayState,
    isFavorite: resolveFavoriteState(track),
    lyricsLabel: lyricStore.currentDisplayLabel,
    volume: Number(playerStore.volume || 0),
    volumeRequestId,
    lastNonZeroVolume: Number(playerStore.lastNonZeroVolume || 0),
    updatedAt,
    seekTimestamp,
    clock: playerStore.playbackClock,
    abLoop: playerStore.abLoop
      ? { ...playerStore.abLoop }
      : { available: false, enabled: false, startMs: -1, endMs: -1 },
  };
};

const buildQueuePayload = (): MiniPlayerQueuePayload => {
  const playerStore = usePlayerStore();
  const queue = resolveCurrentPlaybackQueue();
  const currentTrackId = playerStore.currentTrackId ? String(playerStore.currentTrackId) : null;
  if (!queue) {
    return { queueId: null, title: '', currentTrackId, tracks: [] };
  }
  return {
    queueId: queue.id,
    title: getPlaybackQueuePresentation(queue).title,
    currentTrackId,
    tracks: queue.songs.map((song) => ({
      trackId: String(song.id),
      title: String(song.name || song.title || '未知歌曲'),
      artist: resolveSongArtist(song),
      coverUrl: String(song.coverUrl || song.cover || ''),
    })),
  };
};

const buildLyricPayload = (): MiniPlayerLyricPayload => {
  const playerStore = usePlayerStore();
  const lyricStore = useLyricStore();
  const desktopLyricStore = useDesktopLyricStore();
  const settingStore = useSettingStore();
  return {
    trackId: playerStore.currentTrackId ? String(playerStore.currentTrackId) : null,
    lines: lyricStore.displayLines.map(normalizeLyricLinePayload),
    currentIndex: lyricStore.currentIndex,
    timeOffset: lyricStore.currentTimeOffset,
    wantTranslation: lyricStore.wantTranslation,
    wantRomanization: lyricStore.wantRomanization,
    showRomanizationAsRuby: lyricStore.showRomanizationAsRuby,
    textConversionMode: lyricStore.textConversionMode,
    hasTranslation: lyricStore.hasTranslation,
    hasRomanization: lyricStore.hasRomanization,
    desktopLyricEnabled: desktopLyricStore.settings.enabled,
    snapToLyric: Boolean(settingStore.lyricSnapToLyric),
    filterEnabled: Boolean(settingStore.lyricFilterEnabled),
    filterPattern: String(settingStore.lyricFilterPattern ?? ''),
    isLoading: lyricStore.isLoading,
    tips: lyricStore.tips,
  };
};

const buildLyricStatePayload = () => {
  const lyricStore = useLyricStore();
  const desktopLyricStore = useDesktopLyricStore();
  const settingStore = useSettingStore();
  return {
    currentIndex: lyricStore.currentIndex,
    timeOffset: lyricStore.currentTimeOffset,
    desktopLyricEnabled: desktopLyricStore.settings.enabled,
    snapToLyric: Boolean(settingStore.lyricSnapToLyric),
    filterEnabled: Boolean(settingStore.lyricFilterEnabled),
    filterPattern: String(settingStore.lyricFilterPattern ?? ''),
  };
};

const queuePayloadKey = (payload: MiniPlayerQueuePayload | null | undefined): string => {
  if (!payload) return '';
  return [
    payload.queueId ?? '',
    payload.currentTrackId ?? '',
    payload.tracks.map((track) => track.trackId).join(','),
  ].join('|');
};

// 轻量签名替代全量 JSON.stringify：行数组以引用身份去重（O(1)），
// 避免每次同步对全部歌词行做全量序列化。lines 本身是 normalize 后的新数组
// 无稳定引用，因此需基于上游 displayLines 构造
const lyricLinesPayloadKey = (
  payload: MiniPlayerLyricPayload,
  sourceLines: readonly unknown[],
  displayRevision: number,
): string =>
  [
    payload.trackId ?? '',
    getLyricLinesIdentity(sourceLines),
    sourceLines.length,
    displayRevision,
    payload.wantTranslation,
    payload.wantRomanization,
    payload.showRomanizationAsRuby,
    payload.textConversionMode,
    payload.hasTranslation,
    payload.hasRomanization,
    payload.isLoading,
    payload.tips,
  ].join('\u001f');

const executeMiniPlayerCommand = (command: MiniPlayerCommand) => {
  if (typeof command === 'string') {
    if (command === 'toggleFavorite') {
      const playlistStore = usePlaylistStore();
      const playerStore = usePlayerStore();
      const track = resolveCurrentTrack();
      if (!track) return;
      if (isPluginCustomSong(track)) {
        // 插件曲目由注册表异步读写；Mini 状态经快照在注册表变更后回同步。
        togglePluginFavoriteForSong(track, true);
        return;
      }
      const cacheKey = resolveFavoriteCacheKey(track, playerStore.currentTrackId);
      const wasFavorite = resolveFavoriteState(track);
      favoriteStateOverrides.set(cacheKey, !wasFavorite);
      syncPlaybackSnapshotNow();

      const request = wasFavorite
        ? playlistStore.removeFavoriteSong(track)
        : playlistStore.addToFavorites(track);
      void Promise.resolve(request)
        .then((success) => {
          favoriteStateOverrides.delete(cacheKey);
          if (success !== false) {
            setWithLimit(favoriteStateCache, cacheKey, !wasFavorite, FAVORITE_STATE_CACHE_MAX);
            syncPlaybackSnapshotNow();
            return;
          }
          setWithLimit(favoriteStateCache, cacheKey, wasFavorite, FAVORITE_STATE_CACHE_MAX);
          syncPlaybackSnapshotNow();
        })
        .catch(() => {
          favoriteStateOverrides.delete(cacheKey);
          setWithLimit(favoriteStateCache, cacheKey, wasFavorite, FAVORITE_STATE_CACHE_MAX);
          syncPlaybackSnapshotNow();
        });
      return;
    }
    if (
      command === 'togglePlayback' ||
      command === 'previousTrack' ||
      command === 'nextTrack' ||
      command === 'toggleDesktopLyric' ||
      command === 'toggleMute'
    ) {
      executeShortcutCommand(command);
    }
    if (command === 'toggleTranslation') {
      const lyricStore = useLyricStore();
      lyricStore.wantTranslation = !lyricStore.wantTranslation;
    }
    if (command === 'toggleRomanization') {
      const lyricStore = useLyricStore();
      lyricStore.wantRomanization = !lyricStore.wantRomanization;
    }
    if (command === 'toggleRomanizationAsRuby') {
      const lyricStore = useLyricStore();
      lyricStore.showRomanizationAsRuby = !lyricStore.showRomanizationAsRuby;
    }
    return;
  }

  const playerStore = usePlayerStore();
  if (command.type === 'setVolume') {
    playerStore.setVolume(command.value);
    volumeRequestId = command.requestId;
    window.electron.miniPlayer?.syncSnapshot({ playback: buildPlaybackPayload() });
    return;
  }
  if (command.type === 'adjustVolume') {
    playerStore.adjustVolume(command.delta);
    return;
  }
  if (command.type === 'seek') {
    playerStore.seek(command.value);
    return;
  }
  if (command.type === 'playQueueTrack') {
    const queue = resolveCurrentPlaybackQueue();
    const trackId = String(command.trackId);
    if (trackId === String(playerStore.currentTrackId)) {
      playerStore.togglePlay();
      return;
    }
    void playerStore.playTrack(trackId, queue?.songs ?? [], {
      sourceQueueId: queue?.id ?? null,
    });
  }
};

export const initMiniPlayerSync = async () => {
  if (!window.electron?.miniPlayer) return () => {};

  const playerStore = usePlayerStore();
  const playlistStore = usePlaylistStore();
  const lyricStore = useLyricStore();
  const settingStore = useSettingStore();
  const themeStore = useThemeStore();
  const desktopLyricStore = useDesktopLyricStore();
  const stops: WatchStopHandle[] = [];
  const {
    playbackClock,
    currentTime,
    isPlaying,
    duration,
    playbackRate,
    currentTrackId,
    currentTrackSnapshot,
    nativeTrackSeq,
    volume,
    currentSourceQueueId,
    seekTimestamp,
    playbackProgressBusyReason,
    playbackProgressIsBusy,
  } = storeToRefs(playerStore);
  const { favorites, favoritesLoaded } = storeToRefs(playlistStore);
  const {
    displayLines,
    displayRevision,
    wantTranslation,
    wantRomanization,
    showRomanizationAsRuby,
    hasTranslation,
    hasRomanization,
    tips,
    currentTimeOffset,
  } = storeToRefs(lyricStore);

  let lastSyncedPlaybackKey = '';
  let lastSyncedQueueKey = '';
  let lastSyncedLyricLinesKey = '';
  let lastSyncedLyricStateKey = '';
  let progressSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let progressSyncQueued = false;
  // mini 窗口歌词面板是否展开中（由 mini 窗口通过 IPC 通知主渲染进程）
  let miniLyricPanelVisible = false;

  // 监听 mini 窗口歌词面板状态变更，动态调整同步频率
  const disposeLyricVisibilityListener = window.electron.miniPlayer.onLyricVisibility?.(
    (visible: boolean) => {
      miniLyricPanelVisible = visible;
    },
  );

  const getProgressSyncInterval = () =>
    miniLyricPanelVisible
      ? MINI_PLAYER_PROGRESS_SYNC_INTERVAL_MS
      : MINI_PLAYER_IDLE_SYNC_INTERVAL_MS;

  const syncPlaybackSnapshot = () => {
    const playback = buildPlaybackPayload();
    const nextPlaybackKey = JSON.stringify({ playback });
    if (nextPlaybackKey === lastSyncedPlaybackKey) return;

    window.electron.miniPlayer?.syncSnapshot({ playback });
    lastSyncedPlaybackKey = nextPlaybackKey;
  };

  const syncQueueSnapshot = () => {
    const queue = buildQueuePayload();
    const nextQueueKey = queuePayloadKey(queue);
    if (nextQueueKey === lastSyncedQueueKey) return;

    window.electron.miniPlayer?.syncSnapshot({ queue });
    lastSyncedQueueKey = nextQueueKey;
  };

  const syncLyricLinesSnapshot = () => {
    const lyric = buildLyricPayload();
    const nextLinesKey = lyricLinesPayloadKey(lyric, displayLines.value, displayRevision.value);
    const nextStateKey = JSON.stringify({
      currentIndex: lyric.currentIndex,
      timeOffset: lyric.timeOffset,
      desktopLyricEnabled: lyric.desktopLyricEnabled,
      snapToLyric: lyric.snapToLyric,
      filterEnabled: lyric.filterEnabled,
      filterPattern: lyric.filterPattern,
    });
    if (nextLinesKey === lastSyncedLyricLinesKey && nextStateKey === lastSyncedLyricStateKey) {
      return;
    }

    window.electron.miniPlayer?.syncSnapshot({ lyric });
    lastSyncedLyricLinesKey = nextLinesKey;
    lastSyncedLyricStateKey = nextStateKey;
  };

  const syncLyricStateSnapshot = () => {
    const lyric = buildLyricStatePayload();
    const nextStateKey = JSON.stringify(lyric);
    if (nextStateKey === lastSyncedLyricStateKey) return;

    window.electron.miniPlayer?.syncSnapshot({ lyric });
    lastSyncedLyricStateKey = nextStateKey;
  };

  const syncAppearanceSnapshot = () => {
    const coverLyricColor =
      themeStore.coverColorReady &&
      (settingStore.miniLyricFollowCoverColor || settingStore.miniLyricUnplayedFollowCoverColor)
        ? resolveCoverLyricColor(
            themeStore.coverColor,
            themeStore.isDark ? 'dark' : 'light',
            themeStore.accentSurfaces,
          )
        : undefined;
    window.electron.miniPlayer?.syncSnapshot({
      appearance: {
        isDark: themeStore.isDark,
        colors: themeStore.cssTokens,
        floatingSurfaceFrosted: themeStore.floatingSurfaceFrosted,
        accentColor: themeStore.accentColor,
        lyricPlayedColor:
          (settingStore.miniLyricFollowCoverColor ? coverLyricColor : undefined) ||
          settingStore.miniLyricPlayedColor ||
          undefined,
        lyricUnplayedColor:
          (settingStore.miniLyricUnplayedFollowCoverColor ? coverLyricColor : undefined) ||
          settingStore.miniLyricUnplayedColor ||
          undefined,
        lyricStyle: normalizeMiniLyricStyle({
          fontSize: settingStore.miniLyricFontSize,
          secondaryFontSize: settingStore.miniLyricSecondaryFontSize,
          fontWeight: settingStore.miniLyricFontWeight,
          alignment: settingStore.miniLyricAlignment,
          lineGap: settingStore.miniLyricLineGap,
          backgroundBlur: settingStore.miniLyricBackgroundBlur,
        }),
        fontFamily: settingStore.buildGlobalFontFamily(),
      },
    });
  };

  const scheduleProgressSync = () => {
    progressSyncQueued = true;
    if (progressSyncTimer) return;

    progressSyncTimer = setTimeout(() => {
      progressSyncTimer = null;
      if (!progressSyncQueued) return;
      progressSyncQueued = false;
      syncPlaybackSnapshot();
      syncLyricStateSnapshot();
    }, getProgressSyncInterval());
  };

  const disposeSnapshotListener = window.electron.miniPlayer.onSnapshot(() => {
    // 仅用于保持注册（主进程不再广播给主渲染进程），无需处理
  });

  const disposeCommandListener = window.electron.miniPlayer.onCommand(executeMiniPlayerCommand);

  stops.push(
    watch(
      [
        playbackClock,
        currentTime,
        isPlaying,
        duration,
        playbackRate,
        currentTrackId,
        currentTrackSnapshot,
        nativeTrackSeq,
        volume,
        seekTimestamp,
        playbackProgressBusyReason,
        playbackProgressIsBusy,
        // 直播标识与展示态供 Mini 的 LIVE 徽标判定；用 getter 保持响应性
        () => playerStore.isLiveStream,
        () => playerStore.playbackDisplayState,
        () => playerStore.abLoop?.available,
        () => playerStore.abLoop?.enabled,
        () => playerStore.abLoop?.startMs,
        () => playerStore.abLoop?.endMs,
        favorites,
        favoritesLoaded,
        favoriteExtensionsRevision,
        // 启动恢复后快照可能为空，需在队列歌曲加载完成时按 id 重新解析当前曲
        () => resolveCurrentPlaybackQueue()?.songs?.length ?? 0,
      ],
      scheduleProgressSync,
      { immediate: true },
    ),
  );

  stops.push(
    watch(
      [
        displayLines,
        displayRevision,
        wantTranslation,
        wantRomanization,
        showRomanizationAsRuby,
        hasTranslation,
        hasRomanization,
        currentTimeOffset,
        tips,
        () => desktopLyricStore.settings.enabled,
        () => settingStore.lyricSnapToLyric,
        () => settingStore.lyricFilterEnabled,
        () => settingStore.lyricFilterPattern,
      ],
      syncLyricLinesSnapshot,
      { immediate: true },
    ),
  );

  stops.push(
    watch(
      [
        currentSourceQueueId,
        currentTrackId,
        () => resolveCurrentPlaybackQueue()?.songs?.length ?? 0,
        () => resolveCurrentPlaybackQueue()?.songCount,
      ],
      syncQueueSnapshot,
      { immediate: true },
    ),
  );

  stops.push(
    watch(
      [
        () => settingStore.theme,
        () => settingStore.globalFont,
        () => themeStore.isDark,
        () => themeStore.sourceColor,
        () => themeStore.cssTokens,
        () => themeStore.floatingSurfaceFrosted,
        () => themeStore.accentMode,
        () => themeStore.customColor,
        () => themeStore.coverColor,
        () => themeStore.coverColorReady,
        () => settingStore.miniLyricFollowCoverColor,
        () => settingStore.miniLyricPlayedColor,
        () => settingStore.miniLyricUnplayedFollowCoverColor,
        () => settingStore.miniLyricUnplayedColor,
        () => settingStore.miniLyricFontSize,
        () => settingStore.miniLyricSecondaryFontSize,
        () => settingStore.miniLyricFontWeight,
        () => settingStore.miniLyricAlignment,
        () => settingStore.miniLyricLineGap,
        () => settingStore.miniLyricBackgroundBlur,
      ],
      syncAppearanceSnapshot,
      { immediate: true },
    ),
  );

  return () => {
    disposeSnapshotListener();
    disposeCommandListener();
    disposeLyricVisibilityListener?.();
    if (progressSyncTimer) {
      clearTimeout(progressSyncTimer);
      progressSyncTimer = null;
    }
    stops.forEach((stop) => stop());
  };
};
