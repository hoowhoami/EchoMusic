import { DEFAULT_THEME_ACCENT } from '../../../shared/themePalette';
import { computed } from 'vue';
import type { Pinia } from 'pinia';
import { createPluginSpectrumSubscription } from './spectrumSubscription';
import type { EchoPluginDescriptor, PluginInstalledDspEngine } from '../../../shared/plugins';
import type { PluginTaskApi } from '../../../shared/tasks';
import { createFontApi } from '../../../shared/font';
import {
  parseAbLoopRangeInput,
  type AbLoopRangeInput,
  type AbLoopSnapshot,
} from '../../../shared/abLoop';
import { isWallpaperSurface } from '@/utils/windowSurface';
import type { AudioSpectrumFrame, AudioSpectrumOptions } from '../../../shared/audioSpectrum';
import type {
  DesktopLyricCommand,
  DesktopLyricSettings,
  DesktopLyricSnapshotMessage,
  DesktopLyricWindowBoundsUpdate,
} from '../../../shared/desktopLyric';
import type { MiniPlayerCommand, MiniPlayerSnapshot } from '../../../shared/miniPlayer';
import type {
  NowPlayingAppearancePayload,
  NowPlayingCommand,
  NowPlayingLyricPayload,
  NowPlayingSnapshot,
} from '../../../shared/nowPlaying';
import { DEFAULT_NOW_PLAYING_LYRIC } from '../../../shared/nowPlaying';
import type { IconifyIcon } from '@iconify/types';
import * as icons from '@/icons';
import type { Song } from '@/models/song';
import { usePlayerStore } from '@/stores/player';
import { usePlaylistStore, type SetPlaybackQueueOptions } from '@/stores/playlist';
import { useToastStore } from '@/stores/toast';
import type { AudioEffectValue, AudioQualityValue, PlayMode } from '@/types';
import request from '@/utils/request';
import { requestKugouVerification } from '@/utils/kugouVerification';
import { createThemedIconCoverUrl } from '@/utils/themedCover';
import {
  addSongToPlayLast,
  addSongToPlayNext,
  queueAndPlaySong,
  replaceQueueAndPlay,
} from '@/utils/playback';
import {
  registerPluginAudioSourceResolver,
  type PluginAudioSourceResolverContribution,
} from '../audioSource';
import {
  isPluginCustomSong,
  registerPluginFavoriteProvider,
  resolveTrackFavoriteView,
  stampPluginSongs,
  togglePluginFavoriteForSong,
  type PluginFavoriteProviderDefinition,
} from '../favorites';
import {
  registerPluginLyricCandidateProvider,
  registerPluginLyricResolver,
  type PluginLyricCandidateProviderContribution,
  type PluginLyricResolverContribution,
} from '../lyrics';
import { registerPluginLyricEffect, type PluginLyricEffectContribution } from '../lyricEffects';
import {
  createTaskOwner,
  invalidateTaskOwner,
  registerTask,
  type TaskActionRuntime,
  type TaskOwner,
} from '../taskPanel';

const taskApiOwners = new WeakMap<PluginTaskApi, TaskOwner>();

export const deactivateTaskApi = (api: PluginTaskApi): void => {
  const owner = taskApiOwners.get(api);
  if (!owner) return;
  invalidateTaskOwner(owner);
  taskApiOwners.delete(api);
};

export const createTaskApi = (pluginId: string, deps: RuntimeApiDeps): PluginTaskApi => {
  const owner = createTaskOwner(pluginId);
  const taskActionRuntime: TaskActionRuntime = {
    runAction: (action, invoke) =>
      deps.runPluginCallback(
        pluginId,
        `任务面板操作: ${action.label || action.id}`,
        invoke,
        undefined,
      ),
  };

  const api: PluginTaskApi = {
    register: (task) => {
      if (task.id.startsWith('echo:')) {
        throw new Error(`插件不能注册保留任务 ID: ${task.id}`);
      }
      return registerTask(owner, task, taskActionRuntime);
    },
  };
  taskApiOwners.set(api, owner);
  return api;
};

type PluginCallbackRunner = <T>(
  pluginId: string,
  source: string,
  callback: () => T,
  fallback: T,
) => T;

type PluginRuntimeErrorReporter = (
  pluginId: string,
  error: unknown,
  source?: string,
  fallback?: string,
) => unknown;

interface RuntimeApiDeps {
  addDisposable: (dispose: () => void) => () => void;
  runPluginCallback: PluginCallbackRunner;
  reportPluginRuntimeError: PluginRuntimeErrorReporter;
}

export interface PluginThemedIconCoverOptions {
  icon: Pick<IconifyIcon, 'body'>;
  color?: string;
}

export interface PluginCoverApi {
  createThemedIconCoverUrl: (options: PluginThemedIconCoverOptions) => string;
}

export type PluginPlayTrackOptions = {
  playlist?: Song[];
  autoPlay?: boolean;
  sourceQueueId?: string | null;
};

export type PluginPlaybackQueueOptions = SetPlaybackQueueOptions & {
  filteredInvalidCount?: number;
  requestedSong?: Song;
};

export type PluginLyricCommand = Extract<
  NowPlayingCommand,
  | 'toggleTranslation'
  | 'toggleRomanization'
  | 'lyricOffsetBackward'
  | 'lyricOffsetForward'
  | 'lyricOffsetReset'
  | 'seekForward'
  | 'seekBackward'
>;

export type PluginKugouVerificationChallenge =
  | string
  | number
  | {
      eventId?: string | number;
      ssaCode?: string | number;
    };

export type PluginKugouVerificationResult =
  | {
      ok: true;
      eventId: string;
    }
  | {
      ok: false;
      error: string;
      canceled?: boolean;
    };

const clonePlaybackQueue = (queue: ReturnType<typeof usePlaylistStore>['activeQueue']) =>
  queue
    ? {
        ...queue,
        songs: queue.songs.slice(),
        queuedNextTrackIds: queue.queuedNextTrackIds.slice(),
        meta: { ...queue.meta },
      }
    : null;

/**
 * 插件自定义曲目入队后由宿主分配全局唯一 id（`<插件ID>:<sourceId>`）。插件仍可能
 * 按自己的原始 id/sourceId 调用 id 型 API，这里先在给定列表与各播放队列中解析出
 * 宿主 id；目录曲目 id 原样返回，行为不变。
 */
const resolvePluginQueueTrackId = (
  pluginId: string,
  playlistStore: ReturnType<typeof usePlaylistStore>,
  trackId: string | number,
  extraList?: Song[] | null,
): string => {
  const raw = String(trackId ?? '').trim();
  if (!raw) return '';
  const pools: Song[][] = [];
  if (extraList && extraList.length > 0) pools.push(extraList);
  for (const queue of playlistStore.playbackQueues) pools.push(queue.songs);
  for (const songs of pools) {
    if (songs.some((song) => String(song.id) === raw)) return raw;
  }
  const ownPrefix = `${pluginId}/`;
  for (const songs of pools) {
    const match = songs.find(
      (song) =>
        String(song.pluginSource ?? '').startsWith(ownPrefix) &&
        String(song.sourceId ?? '').trim() === raw,
    );
    if (match) return String(match.id);
  }
  return raw;
};

// 从共享默认值长出来：快照字段以后增加时，这里跟着自动补齐，不会因为漏字段编译报错。
const createFallbackLyricSnapshot = (): NowPlayingLyricPayload => ({
  ...DEFAULT_NOW_PLAYING_LYRIC,
  tips: '暂无歌词',
});

const createFallbackAppearanceSnapshot = (): NowPlayingAppearancePayload => ({
  isDark: document.documentElement.classList.contains('dark'),
  accentColor:
    document.documentElement.style.getPropertyValue('--color-primary').trim() ||
    DEFAULT_THEME_ACCENT,
});

const createFallbackNowPlayingSnapshot = (): NowPlayingSnapshot => ({
  playback: null,
  lyric: createFallbackLyricSnapshot(),
  appearance: createFallbackAppearanceSnapshot(),
  updatedAt: Date.now(),
});

const getNowPlayingSnapshot = () =>
  window.electron.nowPlaying?.getSnapshot?.() ??
  Promise.resolve(createFallbackNowPlayingSnapshot());

export const createPlayerApi = (
  descriptor: EchoPluginDescriptor,
  deps: RuntimeApiDeps,
  pinia?: Pinia,
) => {
  let playerStore: ReturnType<typeof usePlayerStore> | null = null;
  let playlistStore: ReturnType<typeof usePlaylistStore> | null = null;
  const getPlayer = () => {
    playerStore ??= usePlayerStore(pinia);
    return playerStore;
  };
  const getPlaylist = () => {
    playlistStore ??= usePlaylistStore(pinia);
    return playlistStore;
  };
  // 插件入队的曲目统一由宿主盖章来源命名空间；克隆后再写入，避免修改插件侧对象。
  const stampSongs = (songs: Song[]) => stampPluginSongs(descriptor.id, songs);
  const stampSong = (song: Song) => stampSongs([song])[0];
  const favoriteState = computed(() =>
    resolveTrackFavoriteView(
      getPlayer().currentTrackSnapshot,
      (song) => getPlaylist().isFavoriteSong(song),
      getPlaylist().favoritesLoaded,
    ),
  );

  return {
    get store() {
      return getPlayer();
    },
    currentTrack: computed(() => getPlayer().currentTrackSnapshot),
    currentTrackId: computed(() => getPlayer().currentTrackId),
    currentTime: computed(() => getPlayer().currentTime),
    duration: computed(() => getPlayer().duration),
    isPlaying: computed(() => getPlayer().isPlaying),
    isLoading: computed(() => getPlayer().isLoading),
    playbackState: computed(() => getPlayer().playbackDisplayState),
    playbackTargetTrackId: computed(() => getPlayer().playbackTargetTrackId),
    playbackRate: computed(() => getPlayer().playbackRate),
    volume: computed(() => getPlayer().volume),
    playMode: computed(() => getPlayer().playMode),
    abLoop: computed<AbLoopSnapshot>(() => ({ ...getPlayer().abLoop })),
    audioQuality: computed(() => ({
      effective: getPlayer().getEffectiveAudioQuality(),
      resolved: getPlayer().currentResolvedAudioQuality,
      override: getPlayer().currentAudioQualityOverride,
    })),
    audioEffect: computed(() => ({
      current: getPlayer().audioEffect,
      resolved: getPlayer().currentResolvedAudioEffect,
    })),
    play: (trackId?: string | number, options?: PluginPlayTrackOptions) => {
      const player = getPlayer();
      const stampedPlaylist = options?.playlist ? stampSongs(options.playlist) : options?.playlist;
      const resolvedTrackId = resolvePluginQueueTrackId(
        descriptor.id,
        getPlaylist(),
        trackId ?? '',
        stampedPlaylist ?? null,
      );
      if (resolvedTrackId) {
        return player.playTrack(resolvedTrackId, stampedPlaylist, {
          autoPlay: options?.autoPlay,
          sourceQueueId: options?.sourceQueueId,
        });
      }
      if (!player.isPlaying) return player.togglePlay();
      return undefined;
    },
    pause: () => {
      const player = getPlayer();
      if (player.isPlaying) void player.togglePlay();
    },
    toggle: () => getPlayer().togglePlay(),
    stop: () => getPlayer().stop(),
    playTrack: (trackId: string | number, options?: PluginPlayTrackOptions) => {
      const stampedPlaylist = options?.playlist ? stampSongs(options.playlist) : options?.playlist;
      return getPlayer().playTrack(
        resolvePluginQueueTrackId(descriptor.id, getPlaylist(), trackId, stampedPlaylist ?? null),
        stampedPlaylist,
        {
          autoPlay: options?.autoPlay,
          sourceQueueId: options?.sourceQueueId,
        },
      );
    },
    playSong: (song: Song, options?: SetPlaybackQueueOptions) =>
      queueAndPlaySong(getPlaylist(), getPlayer(), stampSong(song), options),
    playNext: (song: Song, options?: SetPlaybackQueueOptions) =>
      addSongToPlayNext(getPlaylist(), getPlayer(), stampSong(song), options),
    playLast: (song: Song, options?: SetPlaybackQueueOptions) =>
      addSongToPlayLast(getPlaylist(), getPlayer(), stampSong(song), options),
    replaceQueueAndPlay: (songs: Song[], options: PluginPlaybackQueueOptions = {}) =>
      replaceQueueAndPlay(
        getPlaylist(),
        getPlayer(),
        stampSongs(songs),
        options.filteredInvalidCount,
        options.requestedSong ? stampSong(options.requestedSong) : options.requestedSong,
        options,
      ),
    next: () => getPlayer().next(),
    prev: () => getPlayer().prev(),
    dislikePersonalFm: () => getPlayer().dislikePersonalFm(),
    seek: (time: number) => getPlayer().seek(time),
    setVolume: (volume: number) => getPlayer().setVolume(volume),
    setPlaybackRate: (rate: number) => getPlayer().setPlaybackRate(rate),
    setPlayMode: (mode: PlayMode) => getPlayer().setPlayMode(mode),
    setAbLoop: (range: AbLoopRangeInput) => {
      const player = getPlayer();
      if (isWallpaperSurface()) {
        throw new Error('壁纸窗口是只读镜像，不能控制播放（setAbLoop）');
      }
      const parsed = parseAbLoopRangeInput(range);
      if (!parsed) {
        throw new Error('AB 循环需要整数 startMs、endMs 和布尔 enabled');
      }
      if (
        parsed.revision !== undefined &&
        String(parsed.revision) !== String(player.playbackRequestSeq)
      ) {
        throw new Error('播放曲目已切换');
      }
      if (!player.abLoop.available) {
        throw new Error('当前歌曲不支持 AB 循环');
      }
      if (!player.configureAbLoop(parsed.startMs, parsed.endMs, parsed.enabled)) {
        throw new Error('AB 循环区间无效');
      }
      return true;
    },
    setAudioQuality: (quality: AudioQualityValue | null, options?: { refresh?: boolean }) =>
      getPlayer().setCurrentAudioQualityOverride(quality, options),
    setAudioEffect: (effect: AudioEffectValue) => getPlayer().setAudioEffect(effect),
    toggleLyricView: (open?: boolean) => getPlayer().toggleLyricView(open),
    favoriteState,
    isFavorite: computed(() => favoriteState.value.favorite),
    toggleFavorite: () => {
      const track = getPlayer().currentTrackSnapshot;
      if (!track) return;
      if (isPluginCustomSong(track)) {
        togglePluginFavoriteForSong(track, true);
        return;
      }
      const playlist = getPlaylist();
      return playlist.isFavoriteSong(track)
        ? playlist.removeFavoriteSong(track)
        : playlist.addToFavorites(track);
    },
    audioSource: {
      register: (contribution: PluginAudioSourceResolverContribution) => {
        if (descriptor.manifest.capabilities?.audioSource !== true) {
          throw new Error('插件未声明音源解析能力');
        }
        return deps.addDisposable(
          registerPluginAudioSourceResolver(descriptor.id, contribution, (source, error) => {
            void deps.reportPluginRuntimeError(descriptor.id, error, source);
          }),
        );
      },
    },
    favorites: {
      registerProvider: (id: string, definition: PluginFavoriteProviderDefinition) => {
        if (
          descriptor.manifest.capabilities?.favorites !== true ||
          descriptor.manifest.capabilities?.audioSource !== true
        ) {
          throw new Error('插件未声明收藏接入能力');
        }
        const handle = registerPluginFavoriteProvider(
          descriptor.id,
          id,
          definition,
          (source, error) => {
            void deps.reportPluginRuntimeError(descriptor.id, error, source);
          },
        );
        if (handle) deps.addDisposable(() => handle.dispose());
        return handle;
      },
    },
  };
};

export const createAudioApi = (descriptor: EchoPluginDescriptor, deps: RuntimeApiDeps) => {
  const requireAudioSpectrumCapability = () => {
    if (descriptor.manifest.capabilities?.audioSpectrum !== true) {
      throw new Error('插件未声明音频频谱能力');
    }
  };

  return {
    installDspEngine: (path: string, sha256: string): Promise<PluginInstalledDspEngine> => {
      // 第一层门禁：未声明 dspInstall 同步抛错，绝不触达宿主 IPC。
      if (descriptor.manifest.capabilities?.dspInstall !== true) {
        throw new Error('插件未声明音效引擎安装能力');
      }
      const install = window.electron.plugins?.installDspEngine;
      if (!install) return Promise.reject(new Error('音效引擎安装 API 不可用'));
      return install(descriptor.id, path, sha256);
    },
    spectrum: {
      getStatus: () => {
        requireAudioSpectrumCapability();
        return (
          window.electron.audioSpectrum?.getStatus() ??
          Promise.resolve({
            available: false,
            running: false,
            provider: 'unavailable' as const,
            reason: '频谱 API 不可用',
          })
        );
      },
      getSnapshot: () => {
        requireAudioSpectrumCapability();
        return window.electron.audioSpectrum?.getSnapshot() ?? Promise.resolve(null);
      },
      subscribe: (options: AudioSpectrumOptions, handler: (frame: AudioSpectrumFrame) => void) => {
        requireAudioSpectrumCapability();
        return createPluginSpectrumSubscription(descriptor.id, options, handler, deps);
      },
    },
  };
};

const normalizeKugouVerificationEventId = (challenge: PluginKugouVerificationChallenge) => {
  if (typeof challenge === 'string' || typeof challenge === 'number') {
    return String(challenge || '').trim();
  }

  return String(challenge?.eventId ?? challenge?.ssaCode ?? '').trim();
};

export const createKugouVerificationApi = (descriptor: EchoPluginDescriptor) => {
  const requireKugouVerificationCapability = () => {
    if (descriptor.manifest.capabilities?.kugouVerification !== true) {
      throw new Error('插件未声明酷狗安全验证能力');
    }
  };

  return {
    request: async (
      challenge: PluginKugouVerificationChallenge,
    ): Promise<PluginKugouVerificationResult> => {
      requireKugouVerificationCapability();

      const eventId = normalizeKugouVerificationEventId(challenge);
      if (!eventId) return { ok: false, error: '缺少安全验证事件标识' };

      try {
        await requestKugouVerification({ eventId }, (verifyUrl, verifyParams) =>
          request.get(verifyUrl, {
            params: verifyParams,
            skipKugouVerification: true,
          }),
        );
        return { ok: true, eventId };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error || '安全验证失败');
        return {
          ok: false,
          error: message,
          canceled: message.includes('已取消安全验证'),
        };
      }
    },
  };
};

export const createLyricsApi = (descriptor: EchoPluginDescriptor, deps: RuntimeApiDeps) => ({
  registerResolver: (contribution: PluginLyricResolverContribution) => {
    if (descriptor.manifest.capabilities?.lyrics !== true) {
      throw new Error('插件未声明歌词解析能力');
    }
    return deps.addDisposable(
      registerPluginLyricResolver(descriptor.id, contribution, (source, error) => {
        void deps.reportPluginRuntimeError(descriptor.id, error, source);
      }),
    );
  },
  /**
   * 向「选择歌词」提供多个歌词版本：list 返回版本列表，load 按版本 ID 读取歌词。
   * 默认只作为候选；显式设置 automatic: true 时首个版本才参与自动匹配。
   */
  registerCandidateProvider: (
    id: string,
    contribution: PluginLyricCandidateProviderContribution,
  ) => {
    if (descriptor.manifest.capabilities?.lyrics !== true) {
      throw new Error('插件未声明歌词解析能力');
    }
    return deps.addDisposable(
      registerPluginLyricCandidateProvider(descriptor.id, id, contribution, (source, error) => {
        void deps.reportPluginRuntimeError(descriptor.id, error, source);
      }),
    );
  },
  getSnapshot: async () => (await getNowPlayingSnapshot()).lyric,
  onSnapshot: (handler: (lyric: NowPlayingLyricPayload, snapshot: NowPlayingSnapshot) => void) => {
    const dispose =
      window.electron.nowPlaying?.onSnapshot?.((snapshot) =>
        deps.runPluginCallback(
          descriptor.id,
          '歌词快照事件',
          () => handler(snapshot.lyric, snapshot),
          undefined,
        ),
      ) ?? (() => undefined);
    return deps.addDisposable(dispose);
  },
  command: (command: PluginLyricCommand) => window.electron.nowPlaying?.command?.(command),
});

export const createLyricEffectsApi = (descriptor: EchoPluginDescriptor, deps: RuntimeApiDeps) => ({
  register: (contribution: PluginLyricEffectContribution) => {
    if (descriptor.manifest.capabilities?.lyricEffects !== true) {
      throw new Error('插件未声明歌词动效能力');
    }
    return deps.addDisposable(
      registerPluginLyricEffect(descriptor.id, contribution, (source, error) => {
        void deps.reportPluginRuntimeError(descriptor.id, error, source);
      }),
    );
  },
});

export const createDesktopLyricApi = (descriptor: EchoPluginDescriptor, deps: RuntimeApiDeps) => ({
  getSnapshot: () => window.electron.desktopLyric.getSnapshot(),
  getWindow: () => window.electron.desktopLyric.getWindow(),
  show: () => window.electron.desktopLyric.show(),
  hide: () => window.electron.desktopLyric.hide(),
  toggleLock: () => window.electron.desktopLyric.toggleLock(),
  updateSettings: (payload: Partial<DesktopLyricSettings>) =>
    window.electron.desktopLyric.updateSettings(payload),
  updateWindow: (payload: DesktopLyricWindowBoundsUpdate) =>
    window.electron.desktopLyric.updateWindow(payload),
  onSnapshot: (handler: (message: DesktopLyricSnapshotMessage) => void) => {
    const dispose = window.electron.desktopLyric.onSnapshot((message) =>
      deps.runPluginCallback(descriptor.id, '桌面歌词快照事件', () => handler(message), undefined),
    );
    return deps.addDisposable(dispose);
  },
  command: (command: DesktopLyricCommand) => window.electron.desktopLyric.command(command),
});

export const createMiniPlayerApi = (descriptor: EchoPluginDescriptor, deps: RuntimeApiDeps) => {
  const miniPlayer = window.electron.miniPlayer;
  const runCommand = (command: MiniPlayerCommand) => miniPlayer.command(command);

  return {
    getSnapshot: () => miniPlayer.getSnapshot(),
    show: () => miniPlayer.show(),
    hide: () => miniPlayer.hide(),
    toggle: () => miniPlayer.toggle(),
    setExpanded: (expanded: boolean) => miniPlayer.setExpanded(expanded),
    setAlwaysOnTop: (alwaysOnTop: boolean) => miniPlayer.setAlwaysOnTop(alwaysOnTop),
    getBounds: () => miniPlayer.getBounds(),
    // 跳转到指定播放位置（秒）。通过 command 通道转发，保留浮窗自身的 seekTimestamp 同步逻辑。
    seek: (value: number) => runCommand({ type: 'seek', value }),
    // 设置音量（0-100）。requestId 可选，用于关联浮窗音量滑块的请求，避免 UI 抖动。
    setVolume: (value: number, requestId?: string) =>
      runCommand({ type: 'setVolume', value, ...(requestId ? { requestId } : {}) }),
    // 相对调整音量，delta 可正可负，最终结果会被 clamp 到 [0,100]。
    adjustVolume: (delta: number) => runCommand({ type: 'adjustVolume', delta }),
    onSnapshot: (handler: (snapshot: MiniPlayerSnapshot) => void) => {
      const dispose = miniPlayer.onSnapshot((snapshot) =>
        deps.runPluginCallback(
          descriptor.id,
          'Mini 播放器快照事件',
          () => handler(snapshot),
          undefined,
        ),
      );
      return deps.addDisposable(dispose);
    },
    command: (command: MiniPlayerCommand) => miniPlayer.command(command),
  };
};

export const createAppearanceApi = (pluginId: string, deps: RuntimeApiDeps) => ({
  getSnapshot: async () => (await getNowPlayingSnapshot()).appearance,
  onSnapshot: (
    handler: (appearance: NowPlayingAppearancePayload, snapshot: NowPlayingSnapshot) => void,
  ) => {
    const dispose =
      window.electron.nowPlaying?.onSnapshot?.((snapshot) =>
        deps.runPluginCallback(
          pluginId,
          '外观快照事件',
          () => handler(snapshot.appearance, snapshot),
          undefined,
        ),
      ) ?? (() => undefined);
    return deps.addDisposable(dispose);
  },
});

export const createFontsApi = () =>
  createFontApi(() => window.electron.fonts?.getAll?.() ?? Promise.resolve([]));

export const createCoverApi = (getSourceColor: () => string): PluginCoverApi => ({
  createThemedIconCoverUrl: (options) => {
    const iconBody =
      options?.icon && typeof options.icon.body === 'string'
        ? options.icon.body
        : icons.iconMusic.body;
    return createThemedIconCoverUrl(options?.color || getSourceColor(), { body: iconBody });
  },
});

export const createPlaylistApi = (pluginId: string, pinia?: Pinia) => {
  let playlistStore: ReturnType<typeof usePlaylistStore> | null = null;
  let playerStore: ReturnType<typeof usePlayerStore> | null = null;
  const getPlaylist = () => {
    playlistStore ??= usePlaylistStore(pinia);
    return playlistStore;
  };
  const getPlayer = () => {
    playerStore ??= usePlayerStore(pinia);
    return playerStore;
  };
  // 与 ctx.player 入队一致：插件提交的曲目由宿主盖章来源命名空间。
  const stampSongs = (songs: Song[]) => stampPluginSongs(pluginId, songs);
  const stampSong = (song: Song) => stampSongs([song])[0];

  return {
    get store() {
      return getPlaylist();
    },
    activeQueue: computed(() => clonePlaybackQueue(getPlaylist().activeQueue)),
    queues: computed(() => getPlaylist().playbackQueueList.map(clonePlaybackQueue).filter(Boolean)),
    getActiveQueue: () => clonePlaybackQueue(getPlaylist().activeQueue),
    getQueue: (queueId: string | number) => clonePlaybackQueue(getPlaylist().getQueueById(queueId)),
    getQueueSongs: (queueId?: string | number | null) =>
      queueId === undefined || queueId === null
        ? (getPlaylist().activeQueue?.songs ?? getPlaylist().defaultList).slice()
        : getPlaylist().getPlaybackQueueSongs(queueId),
    setActiveQueue: (queueId: string | number) => getPlaylist().setActiveQueue(queueId),
    setPlaybackQueue: (songs: Song[], filteredInvalidCount = 0) =>
      getPlaylist().setPlaybackQueue(stampSongs(songs), filteredInvalidCount),
    setPlaybackQueueWithOptions: (
      songs: Song[],
      filteredInvalidCount = 0,
      options?: SetPlaybackQueueOptions,
    ) =>
      getPlaylist().setPlaybackQueueWithOptions(stampSongs(songs), filteredInvalidCount, options),
    replace: (songs: Song[], options: PluginPlaybackQueueOptions = {}) =>
      getPlaylist().setPlaybackQueueWithOptions(
        stampSongs(songs),
        options.filteredInvalidCount,
        options,
      ),
    replaceAndPlay: (songs: Song[], options: PluginPlaybackQueueOptions = {}) =>
      replaceQueueAndPlay(
        getPlaylist(),
        getPlayer(),
        stampSongs(songs),
        options.filteredInvalidCount,
        options.requestedSong ? stampSong(options.requestedSong) : options.requestedSong,
        options,
      ),
    append: (songs: Song[], options?: SetPlaybackQueueOptions) =>
      getPlaylist().appendToPlaybackQueue(stampSongs(songs), options),
    appendToPlaybackQueue: (songs: Song[], options?: SetPlaybackQueueOptions) =>
      getPlaylist().appendToPlaybackQueue(stampSongs(songs), options),
    playSong: (song: Song, options?: SetPlaybackQueueOptions) =>
      queueAndPlaySong(getPlaylist(), getPlayer(), stampSong(song), options),
    playNext: (song: Song, options?: SetPlaybackQueueOptions) =>
      addSongToPlayNext(getPlaylist(), getPlayer(), stampSong(song), options),
    playLast: (song: Song, options?: SetPlaybackQueueOptions) =>
      addSongToPlayLast(getPlaylist(), getPlayer(), stampSong(song), options),
    enqueuePlayNext: (songId: string | number) =>
      getPlaylist().enqueuePlayNext(resolvePluginQueueTrackId(pluginId, getPlaylist(), songId)),
    enqueuePlayNextSequential: (songId: string | number) =>
      getPlaylist().enqueuePlayNextSequential(
        resolvePluginQueueTrackId(pluginId, getPlaylist(), songId),
      ),
    clear: (queueId?: string | number) => getPlaylist().clearPlaybackQueue(queueId),
    remove: (songId: string | number, queueId?: string | number, pluginSource?: string) =>
      getPlaylist().removeFromQueue(
        resolvePluginQueueTrackId(pluginId, getPlaylist(), songId),
        queueId,
        pluginSource,
      ),
    reorder: (fromIndex: number, toIndex: number, queueId?: string | number) =>
      getPlaylist().reorderPlaybackQueue(fromIndex, toIndex, queueId),
  };
};

export const createToastApi = () => {
  const toast = useToastStore();
  return {
    info: toast.info,
    success: toast.success,
    warning: toast.warning,
    danger: toast.danger,
    show: toast.show,
  };
};
