import { watch, type WatchStopHandle } from 'vue';
import { storeToRefs } from 'pinia';
import { usePlayerStore } from '@/stores/player';
import { PERSONAL_FM_QUEUE_ID, usePlaylistStore } from '@/stores/playlist';
import { useLyricStore } from '@/stores/lyric';
import { useSettingStore } from '@/stores/setting';
import { useThemeStore } from '@/stores/theme';
import { useToastStore } from '@/stores/toast';
import { executeShortcutCommand } from '@/utils/shortcuts';
import { setWithLimit } from '@/utils/lruMap';
import type { Song } from '@/models/song';
import { resolveFavoriteSongKey } from '@/stores/playlist/helpers';
import {
  favoriteExtensionsRevision,
  isPluginCustomSong,
  pluginFavoriteStateForSong,
} from '@/plugins/favorites';
import type {
  NowPlayingCommand,
  NowPlayingPlaybackPayload,
  NowPlayingSnapshotPatch,
} from '../../shared/nowPlaying';
import { isNowPlayingCommand } from '../../shared/nowPlaying';
import {
  extractStaticLyricLines,
  getLyricLinesIdentity,
  normalizeLyricLinePayload,
} from '../../shared/lyrics';
import type { ShortcutCommand } from '../../shared/shortcuts';
import { portraitLyricCollapsed } from '@/views/lyric/portraitCollapseState';
import { normalizeGlobalLyricOffsetMs } from '../../shared/lyricOffset';

const NOW_PLAYING_PROGRESS_SYNC_INTERVAL_MS = 120;
const LYRIC_OFFSET_STEP_MS = 500;
const FAVORITES_QUEUE_ID = 'queue:favorites';
// 收藏状态缓存上限，按歌曲键裁剪最旧条目，避免长会话无界增长
const FAVORITE_STATE_CACHE_MAX = 500;

const favoriteStateCache = new Map<string, boolean>();

const SHORTCUT_COMMANDS = new Set<ShortcutCommand>([
  'togglePlayback',
  'previousTrack',
  'nextTrack',
  'seekForward',
  'seekBackward',
  'toggleMainLyric',
  'toggleDesktopLyric',
  'toggleLyricsMode',
  'cycleLyricsMode',
  'openLyricSource',
  'volumeUp',
  'volumeDown',
  'toggleMute',
  'toggleFavorite',
  'togglePlayMode',
  'toggleMiniPlayer',
  'toggleWindow',
  'toggleSidebar',
]);

const normalizeLinePayload = normalizeLyricLinePayload;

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
  // 插件自定义曲目的收藏由插件提供方维护，不进入酷狗收藏缓存。
  if (isPluginCustomSong(track)) return pluginFavoriteStateForSong(track).favorite;
  const cacheKey = resolveFavoriteCacheKey(track, playerStore.currentTrackId);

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

const buildPlaybackPayload = (): NowPlayingPlaybackPayload | null => {
  const playerStore = usePlayerStore();
  const track = playerStore.currentTrackSnapshot;
  if (!track || !playerStore.currentTrackId) return null;
  const lyricHash = String(track.hash ?? track.id ?? playerStore.currentTrackId ?? '').trim();
  const trackId = String(playerStore.currentTrackId);
  const duration = Number(playerStore.duration || track.duration || 0);
  const currentTime = Number(playerStore.currentTime || 0);
  const isPlaying = Boolean(playerStore.isPlaying);
  const playbackRate = Number(playerStore.playbackRate || 1);
  const updatedAt = Number(playerStore.currentTimeUpdatedAt || Date.now());
  const seekTimestamp = Number(playerStore.seekTimestamp || 0);

  return {
    trackId,
    albumAudioId: String(track.albumAudioId ?? track.mixSongId ?? '').trim() || undefined,
    lyricHash,
    title: String(track.name || '未知歌曲'),
    artist: String(
      track.artist || track.artists?.map((item: any) => item.name).join(' / ') || '未知歌手',
    ),
    album: String(track.album ?? track.albumName ?? ''),
    coverUrl: String(track.coverUrl || track.cover || ''),
    duration,
    currentTime,
    isPlaying,
    isFavorite: resolveFavoriteState(track as Song),
    isPersonalFM: resolveCurrentPlaybackQueue()?.id === PERSONAL_FM_QUEUE_ID,
    playbackRate,
    updatedAt,
    seekTimestamp,
    clock: playerStore.playbackClock,
    abLoop: playerStore.abLoop
      ? { ...playerStore.abLoop }
      : { available: false, enabled: false, startMs: -1, endMs: -1 },
  };
};

export const initNowPlayingSync = async () => {
  if (!window.electron?.nowPlaying) return () => {};

  const playerStore = usePlayerStore();
  const playlistStore = usePlaylistStore();
  const lyricStore = useLyricStore();
  const settingStore = useSettingStore();
  const themeStore = useThemeStore();
  const toastStore = useToastStore();
  const stops: WatchStopHandle[] = [];
  const {
    playbackClock,
    currentTime,
    currentTimeUpdatedAt,
    isPlaying,
    duration,
    playbackRate,
    currentTrackId,
    currentTrackSnapshot,
    seekTimestamp,
  } = storeToRefs(playerStore);
  const { favorites, favoritesLoaded } = storeToRefs(playlistStore);
  const {
    displayLines,
    displayRevision,
    currentIndex,
    loadedHash,
    rawLyric,
    currentTimeOffset,
    wantTranslation,
    wantRomanization,
    textConversionMode,
    hasTranslation,
    hasRomanization,
    isLoading,
    tips,
  } = storeToRefs(lyricStore);

  let lyricRevision = 0;
  let lastSyncedPlaybackKey = '';
  let lastSyncedLyricKey = '';
  let lastSyncedAppearanceKey = '';
  let progressSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let progressSyncQueued = false;

  const sendPatch = (patch: NowPlayingSnapshotPatch) => {
    window.electron?.nowPlaying?.syncSnapshot(patch);
  };

  const buildLyricPayload = (includeLines: boolean) => {
    const playback = buildPlaybackPayload();
    // 歌词快照的 trackId 必须与 lines 属于同一首：切歌瞬间播放状态可能先于歌词更新，
    // 直接取播放状态的曲目标识会把上一首的行数组挂到新 trackId 下，镜像窗口据此
    // 重建歌词、甚至在标题已换新歌时短暂显示旧歌词。优先沿用歌词 store 正在持有的曲目。
    const trackId = loadedHash.value || playback?.lyricHash || playback?.trackId || null;
    const ownsLines = Boolean(trackId) && loadedHash.value === trackId;
    const activeLines =
      includeLines && ownsLines ? displayLines.value.map(normalizeLinePayload) : [];
    // 纯文本歌词（没有可播放的时间轴行）在歌词页靠静态兜底显示，而镜像窗口不解析原始文本，
    // 只能靠这份行数组还原，否则壁纸里就是空白。与 lines 一样只在行变化的那次随快照走，
    // 进度快照不带该字段时主进程沿用上一条。按原始时间轴判断，避免 OpenCC 异步转换时
    // displayLines 暂时为空而把带时间轴歌词当成静态文本。
    const activeStaticLines =
      includeLines && ownsLines && lyricStore.lines.length === 0
        ? extractStaticLyricLines(rawLyric.value)
        : [];
    return {
      trackId,
      revision: lyricRevision,
      ...(includeLines ? { lines: activeLines, staticLines: activeStaticLines } : {}),
      currentIndex: currentIndex.value,
      timeOffset: currentTimeOffset.value,
      // 偏移的两份来源各送各的：镜像窗口只需要事实，不需要替主窗口做减法。
      trackTimeOffset: lyricStore.currentTrackTimeOffset,
      globalTimeOffset: normalizeGlobalLyricOffsetMs(lyricStore.globalTimeOffsetMs),
      wantTranslation: wantTranslation.value,
      wantRomanization: wantRomanization.value,
      textConversionMode: textConversionMode.value,
      hasTranslation: hasTranslation.value,
      hasRomanization: hasRomanization.value,
      mode: lyricStore.lyricsMode,
      snapToLyric: Boolean(settingStore.lyricSnapToLyric),
      filterEnabled: Boolean(settingStore.lyricFilterEnabled),
      filterPattern: String(settingStore.lyricFilterPattern ?? ''),
      isLoading: isLoading.value,
      tips: tips.value,
      syncWarning: lyricStore.lyricSyncWarning,
    };
  };

  const syncPlaybackSnapshot = () => {
    const playback = buildPlaybackPayload();
    const lyric = buildLyricPayload(false);
    const nextKey = JSON.stringify({
      playback,
      currentIndex: lyric.currentIndex,
      timeOffset: lyric.timeOffset,
      syncWarning: lyric.syncWarning,
    });
    if (nextKey === lastSyncedPlaybackKey) return;
    sendPatch({ playback, lyric });
    lastSyncedPlaybackKey = nextKey;
  };

  const syncLyricSnapshot = () => {
    const nextLyricBody = buildLyricPayload(true);
    // 轻量签名替代全量 JSON.stringify：行数组以引用身份去重（O(1)），
    // 避免每次同步对几十至几百 KB 的行数组做两次全量序列化
    const nextKey = [
      nextLyricBody.trackId ?? '',
      getLyricLinesIdentity(displayLines.value),
      displayLines.value.length,
      displayRevision.value,
      loadedHash.value,
      // 静态兜底行取自 rawLyric：文本变了就要抬 revision，否则镜像窗口收不到新行。
      // 只取长度做签名：正文变化必然同时带来行引用变化，这里兜住的是极端情况。
      rawLyric.value.length,
      nextLyricBody.wantTranslation,
      nextLyricBody.wantRomanization,
      nextLyricBody.textConversionMode,
      nextLyricBody.hasTranslation,
      nextLyricBody.hasRomanization,
      nextLyricBody.timeOffset,
      nextLyricBody.mode,
      nextLyricBody.snapToLyric,
      nextLyricBody.filterEnabled,
      nextLyricBody.filterPattern,
      nextLyricBody.isLoading,
      nextLyricBody.tips,
      nextLyricBody.syncWarning,
    ].join('\u001f');
    if (nextKey === lastSyncedLyricKey) return;
    lyricRevision += 1;
    const lyric = { ...nextLyricBody, revision: lyricRevision };
    sendPatch({ playback: buildPlaybackPayload(), lyric });
    lastSyncedLyricKey = nextKey;
    lastSyncedPlaybackKey = '';
  };

  const syncAppearanceSnapshot = () => {
    const appearance = {
      isDark: themeStore.isDark,
      colors: themeStore.cssTokens,
      floatingSurfaceFrosted: themeStore.floatingSurfaceFrosted,
      accentColor: themeStore.accentColor,
      fontFamily: settingStore.buildGlobalFontFamily(),
      lyricsPageProvider: settingStore.lyricsPageProvider,
      lyricViewMode: settingStore.lyricViewMode,
      lyricPageBackgroundStyle: settingStore.lyricPageBackgroundStyle,
      lyricPageBackgroundFps: settingStore.lyricPageBackgroundFps,
      lyricPageBackgroundFreezeOnPause: settingStore.lyricPageBackgroundFreezeOnPause,
      lyricPageBackgroundBassPulse: settingStore.lyricPageBackgroundBassPulse,
      portraitLyricCollapsed: portraitLyricCollapsed.value,
    };
    const nextKey = JSON.stringify(appearance);
    if (nextKey === lastSyncedAppearanceKey) return;
    sendPatch({ appearance });
    lastSyncedAppearanceKey = nextKey;
  };

  const scheduleProgressSync = () => {
    progressSyncQueued = true;
    if (progressSyncTimer) return;
    progressSyncTimer = setTimeout(() => {
      progressSyncTimer = null;
      if (!progressSyncQueued) return;
      progressSyncQueued = false;
      syncPlaybackSnapshot();
    }, NOW_PLAYING_PROGRESS_SYNC_INTERVAL_MS);
  };

  const handleCommand = (command: NowPlayingCommand) => {
    // 带参数的对象命令：seek / setVolume / adjustVolume，由 nowPlaying 命令通道转发至主播放器
    if (typeof command !== 'string') {
      if (command.type === 'seek') {
        playerStore.seek(Math.max(0, command.value));
        syncPlaybackSnapshot();
      } else if (command.type === 'setVolume') {
        playerStore.setVolume(Math.min(100, Math.max(0, command.value)));
        syncPlaybackSnapshot();
      } else if (command.type === 'adjustVolume') {
        playerStore.adjustVolume(command.delta);
        syncPlaybackSnapshot();
      } else if (command.type === 'abLoop') {
        if (
          command.revision !== undefined &&
          String(command.revision) !== String(playerStore.playbackRequestSeq)
        )
          return;
        if (
          playerStore.abLoop?.available &&
          playerStore.configureAbLoop(command.startMs, command.endMs, command.enabled)
        ) {
          syncPlaybackSnapshot();
        }
      }
      return;
    }
    if (SHORTCUT_COMMANDS.has(command as ShortcutCommand)) {
      executeShortcutCommand(command as ShortcutCommand);
      syncPlaybackSnapshot();
      return;
    }
    if (command === 'toggleTranslation') {
      lyricStore.wantTranslation = !lyricStore.wantTranslation;
      syncLyricSnapshot();
      return;
    }
    if (command === 'toggleRomanization') {
      lyricStore.wantRomanization = !lyricStore.wantRomanization;
      syncLyricSnapshot();
      return;
    }
    if (command === 'lyricOffsetBackward' || command === 'lyricOffsetForward') {
      const delta =
        command === 'lyricOffsetBackward' ? -LYRIC_OFFSET_STEP_MS : LYRIC_OFFSET_STEP_MS;
      const nextOffset = lyricStore.adjustTimeOffset(delta);
      const sign = nextOffset >= 0 ? '+' : '';
      toastStore.success(`单曲歌词偏移: ${sign}${(nextOffset / 1000).toFixed(1)}s`);
      lyricStore.updateCurrentIndex(playerStore.currentTime);
      syncPlaybackSnapshot();
      return;
    }
    if (command === 'lyricOffsetReset') {
      lyricStore.resetTimeOffset();
      toastStore.success('单曲歌词偏移已重置');
      lyricStore.updateCurrentIndex(playerStore.currentTime);
      syncPlaybackSnapshot();
    }
  };

  const disposeCommandListener = window.electron.nowPlaying.onCommand((command) => {
    if (isNowPlayingCommand(command)) handleCommand(command);
  });

  stops.push(
    watch(
      [
        playbackClock,
        currentTime,
        currentTimeUpdatedAt,
        isPlaying,
        duration,
        playbackRate,
        currentTrackId,
        currentTrackSnapshot,
        seekTimestamp,
        () => playerStore.abLoop?.available,
        () => playerStore.abLoop?.enabled,
        () => playerStore.abLoop?.startMs,
        () => playerStore.abLoop?.endMs,
        favorites,
        favoritesLoaded,
        favoriteExtensionsRevision,
        () => resolveCurrentPlaybackQueue()?.songs?.length ?? 0,
      ],
      scheduleProgressSync,
      // favorites/currentTrackSnapshot 均为整体替换更新（无字段级原地修改），无需 deep traverse
      {},
    ),
    watch(
      [
        displayLines,
        displayRevision,
        loadedHash,
        rawLyric,
        wantTranslation,
        wantRomanization,
        hasTranslation,
        hasRomanization,
        isLoading,
        tips,
        () => settingStore.lyricSnapToLyric,
        () => settingStore.lyricFilterEnabled,
        () => settingStore.lyricFilterPattern,
      ],
      syncLyricSnapshot,
      { immediate: true },
    ),
    watch([currentIndex, currentTimeOffset], syncPlaybackSnapshot),
    watch(
      () => [
        themeStore.isDark,
        themeStore.sourceColor,
        themeStore.coverColor,
        themeStore.cssTokens,
        themeStore.floatingSurfaceFrosted,
        settingStore.globalFont,
        settingStore.lyricsPageProvider,
        settingStore.lyricViewMode,
        settingStore.lyricPageBackgroundStyle,
        settingStore.lyricPageBackgroundFps,
        settingStore.lyricPageBackgroundFreezeOnPause,
        settingStore.lyricPageBackgroundBassPulse,
        portraitLyricCollapsed.value,
      ],
      syncAppearanceSnapshot,
      { immediate: true },
    ),
  );

  syncLyricSnapshot();
  syncPlaybackSnapshot();
  syncAppearanceSnapshot();

  return () => {
    if (progressSyncTimer) clearTimeout(progressSyncTimer);
    progressSyncTimer = null;
    disposeCommandListener();
    stops.forEach((stop) => stop());
  };
};
