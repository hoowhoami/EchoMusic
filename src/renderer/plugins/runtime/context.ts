import * as Vue from 'vue';
import { watch, type App as VueApp } from 'vue';
import type { Pinia } from 'pinia';
import type { Router } from 'vue-router';
import type {
  EchoPluginDescriptor,
  EchoPluginManifest,
  PluginProcessLaunchOptions,
  PluginProcessLaunchResult,
  PluginProcessTerminateResult,
  PluginShowOnTopOptions,
  PluginHostWindowTarget,
} from '../../../shared/plugins';
import * as icons from '@/icons';
import { usePlayerStore } from '@/stores/player';
import type { PlayerEventName, PlayerEventPayload } from '@/stores/player/events';
import { usePlaylistStore } from '@/stores/playlist';
import { useLyricStore } from '@/stores/lyric';
import { useSettingStore } from '@/stores/setting';
import { useThemeStore } from '@/stores/theme';
import { executePluginCommandFromPlugin, registerPluginCommand } from '../registry';
import { createKugouApi, type PluginKugouApi } from '../kugou';
import {
  createAppearanceApi,
  createAudioApi,
  createCoverApi,
  createDesktopLyricApi,
  createFontsApi,
  createKugouVerificationApi,
  createLyricEffectsApi,
  createLyricsApi,
  createMiniPlayerApi,
  createPlayerApi,
  createPlaylistApi,
  createTaskApi,
  createToastApi,
  type PluginCoverApi,
} from './contextApis';
import {
  createPluginFsApi,
  createPluginHostApi,
  createPluginProcessApi,
  createPluginWindowsApi,
} from './hostApis';
import { serializeForIpc } from './ipc';
import { createPluginSqliteApi, createPluginWebServerApi } from './runtimeServices';
import { createDomApi, createRuntimeUiApi, createScrollApi } from './runtimeUi';
import { createShortcutsApi } from './shortcuts';
import { createStyleDisposer } from './styles';
import { createThemeApi, type PluginThemeApi } from './theme';
import { createPluginNetworkApi } from './network';
import { createPluginResourceApi } from './resources';
import { createPluginBackupsApi, type PluginBackupsApi } from './backups';
import { createPluginGraphicsApi, type PluginGraphicsApi } from './graphics';
import { createServerInterceptApi, type PluginServerInterceptApi } from './serverIntercept';
import { createPluginTouchpadApi } from './touchpad';
import type { PluginTouchpadApi } from '../../../shared/touchpad';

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

export interface PluginRuntimeHost {
  app: VueApp;
  router: Router;
  pinia: Pinia;
}

interface PluginContextRuntimeDeps {
  runPluginCallback: PluginCallbackRunner;
  reportPluginRuntimeError: PluginRuntimeErrorReporter;
}

export interface EchoPluginContext {
  id: string;
  manifest: EchoPluginManifest;
  descriptor: EchoPluginDescriptor;
  app: VueApp;
  vue: typeof Vue;
  router: Router;
  pinia: Pinia;
  stores: {
    player: ReturnType<typeof usePlayerStore>;
    playlist: ReturnType<typeof usePlaylistStore>;
    lyric: ReturnType<typeof useLyricStore>;
    settings: ReturnType<typeof useSettingStore>;
    theme: ReturnType<typeof useThemeStore>;
  };
  player: ReturnType<typeof createPlayerApi>;
  audio: ReturnType<typeof createAudioApi>;
  playlist: ReturnType<typeof createPlaylistApi>;
  lyric: ReturnType<typeof useLyricStore>;
  lyrics: ReturnType<typeof createLyricsApi>;
  lyricEffects: ReturnType<typeof createLyricEffectsApi>;
  kugou: PluginKugouApi;
  kugouVerification: ReturnType<typeof createKugouVerificationApi>;
  settings: ReturnType<typeof useSettingStore>;
  theme: PluginThemeApi;
  graphics: PluginGraphicsApi;
  appearance: ReturnType<typeof createAppearanceApi>;
  fonts: ReturnType<typeof createFontsApi>;
  input: {
    touchpad: PluginTouchpadApi;
  };
  cover: PluginCoverApi;
  scroll: ReturnType<typeof createScrollApi>;
  appIcons: {
    refresh: () => Promise<unknown>;
    restoreDefaultDesktopIcon: () => Promise<unknown>;
    restoreDefaultTaskbarIcon: () => Promise<unknown>;
    setRuntimeWindowIcon: (iconPath: string) => Promise<unknown>;
    restoreDefaultWindowIcon: () => Promise<unknown>;
  };
  nowPlaying: Window['electron']['nowPlaying'];
  desktopLyric: ReturnType<typeof createDesktopLyricApi>;
  miniPlayer: ReturnType<typeof createMiniPlayerApi>;
  windows: ReturnType<typeof createPluginWindowsApi>;
  host: {
    showOnTop: (
      target?: PluginHostWindowTarget,
      options?: PluginShowOnTopOptions,
    ) => Promise<unknown>;
  };
  toast: ReturnType<typeof createToastApi>;
  storage: {
    get: <T = unknown>(key: string) => Promise<T | null>;
    set: (key: string, value: unknown) => Promise<unknown>;
    delete: (key: string) => Promise<unknown>;
  };
  backups: PluginBackupsApi;
  dialog: NonNullable<Window['electron']['plugins']>['dialog'];
  fs: ReturnType<typeof createPluginFsApi>;
  process: {
    launch: (options: PluginProcessLaunchOptions) => Promise<PluginProcessLaunchResult>;
    terminate: (pid: number) => Promise<PluginProcessTerminateResult>;
  };
  webServer: ReturnType<typeof createPluginWebServerApi>;
  sqlite: ReturnType<typeof createPluginSqliteApi>;
  ui: ReturnType<typeof createRuntimeUiApi>;
  commands: {
    register: (
      id: string,
      handler: (...args: unknown[]) => unknown,
      options?: { title?: string },
    ) => () => void;
    execute: (id: string, ...args: unknown[]) => unknown;
  };
  shortcuts: {
    register: (accelerator: string, handler: () => void) => () => void;
    registerGlobal: (accelerator: string, handler: () => void) => Promise<() => void>;
  };
  css: {
    inject: (cssText: string, options?: { id?: string }) => () => void;
  };
  events: {
    onTrackChange: (handler: (track: unknown) => void) => () => void;
    onPlaybackChange: (handler: (isPlaying: boolean) => void) => () => void;
    onPlaybackStateChange: (
      handler: (state: ReturnType<typeof usePlayerStore>['playbackDisplayState']) => void,
    ) => () => void;
    onPlay: (
      handler: (payload: PlayerEventPayload) => void,
      options?: { immediate?: boolean },
    ) => () => void;
    onPause: (handler: (payload: PlayerEventPayload) => void) => () => void;
    onEnded: (handler: (payload: PlayerEventPayload) => void) => () => void;
    onSeek: (handler: (payload: PlayerEventPayload) => void) => () => void;
    onError: (handler: (payload: PlayerEventPayload) => void) => () => void;
    onTimeUpdate: (handler: (payload: PlayerEventPayload) => void) => () => void;
    onAbLoopChange: (handler: (payload: PlayerEventPayload) => void) => () => void;
    on: (event: PlayerEventName, handler: (payload: PlayerEventPayload) => void) => () => void;
  };
  dom: {
    query: <T extends Element = Element>(selector: string) => T | null;
    queryAll: <T extends Element = Element>(selector: string) => T[];
    observe: (
      selector: string,
      handler: (element: Element) => void | (() => void),
      options?: { root?: Element | Document; once?: boolean },
    ) => () => void;
  };
  net: ReturnType<typeof createPluginNetworkApi>;
  server: PluginServerInterceptApi;
  icons: typeof icons;
  tasks: ReturnType<typeof createTaskApi>;
  electron: Window['electron'];
  dispose: (dispose: () => void) => () => void;
}

export const createPluginContext = (
  descriptor: EchoPluginDescriptor,
  host: PluginRuntimeHost,
  disposables: Array<() => void>,
  deps: PluginContextRuntimeDeps,
): EchoPluginContext => {
  const { reportPluginRuntimeError, runPluginCallback } = deps;
  const addDisposable = (dispose: () => void) => {
    disposables.push(dispose);
    return dispose;
  };
  const resourceApi = createPluginResourceApi(descriptor.id, addDisposable);
  let playerStore: ReturnType<typeof usePlayerStore> | null = null;
  let playlistStore: ReturnType<typeof usePlaylistStore> | null = null;

  const getPlayerStore = () => {
    playerStore ??= usePlayerStore(host.pinia);
    return playerStore;
  };

  const getPlaylistStore = () => {
    playlistStore ??= usePlaylistStore(host.pinia);
    return playlistStore;
  };

  const registerPlayerEvent = (
    event: PlayerEventName,
    handler: (payload: PlayerEventPayload) => void,
    options?: { immediate?: boolean },
  ) => {
    const activePlayerStore = getPlayerStore();
    const wrapped = (payload: PlayerEventPayload) =>
      runPluginCallback(descriptor.id, `播放事件: ${event}`, () => handler(payload), undefined);
    const off = activePlayerStore.onPlayerEvent(event, wrapped);
    addDisposable(off);
    // immediate：订阅时若当前已处于该状态，立即用当前状态回调一次（仅对 play 有意义）
    if (options?.immediate && event === 'play' && activePlayerStore.isPlaying) {
      wrapped(activePlayerStore.getPlayerEventPayload('play'));
    }
    return off;
  };
  const lyricStore = useLyricStore();
  const settingStore = useSettingStore();
  const themeStore = useThemeStore();
  const apiDeps = {
    addDisposable,
    runPluginCallback,
    reportPluginRuntimeError,
  };

  const context: EchoPluginContext = {
    id: descriptor.id,
    manifest: descriptor.manifest,
    descriptor,
    app: host.app,
    vue: Vue,
    router: host.router,
    pinia: host.pinia,
    stores: {
      get player() {
        return getPlayerStore();
      },
      get playlist() {
        return getPlaylistStore();
      },
      lyric: lyricStore,
      settings: settingStore,
      theme: themeStore,
    },
    player: createPlayerApi(descriptor, apiDeps, host.pinia),
    audio: createAudioApi(descriptor, apiDeps),
    playlist: createPlaylistApi(descriptor.id, host.pinia),
    lyric: lyricStore,
    lyrics: createLyricsApi(descriptor, apiDeps),
    lyricEffects: createLyricEffectsApi(descriptor, apiDeps),
    kugou: createKugouApi(descriptor),
    kugouVerification: createKugouVerificationApi(descriptor),
    settings: settingStore,
    theme: createThemeApi(
      descriptor.id,
      addDisposable,
      reportPluginRuntimeError,
      descriptor.manifest.capabilities?.theme === true,
    ),
    graphics: createPluginGraphicsApi({
      addDisposable,
      runCallback: (source, callback) =>
        runPluginCallback(descriptor.id, source, callback, undefined),
    }),
    appearance: createAppearanceApi(descriptor.id, apiDeps),
    fonts: createFontsApi(),
    input: {
      touchpad: createPluginTouchpadApi(descriptor, {
        addDisposable,
        runCallback: (source, callback) =>
          runPluginCallback(descriptor.id, source, callback, undefined),
      }),
    },
    cover: createCoverApi(() => themeStore.sourceColor),
    scroll: createScrollApi(descriptor.id, addDisposable, runPluginCallback),
    appIcons: {
      refresh: () => window.electron.plugins?.icons.refresh() ?? Promise.resolve({ ok: false }),
      restoreDefaultDesktopIcon: () =>
        window.electron.plugins?.icons.restoreDefaultDesktopIcon() ??
        Promise.resolve({ ok: false, error: '图标 API 不可用' }),
      restoreDefaultTaskbarIcon: () =>
        window.electron.plugins?.icons.restoreDefaultTaskbarIcon() ??
        Promise.resolve({ ok: false, error: '图标 API 不可用' }),
      setRuntimeWindowIcon: (iconPath: string) =>
        window.electron.plugins?.icons.setRuntimeWindowIcon(iconPath) ??
        Promise.resolve({ ok: false, error: '图标 API 不可用' }),
      restoreDefaultWindowIcon: () =>
        window.electron.plugins?.icons.restoreDefaultWindowIcon() ??
        Promise.resolve({ ok: false, error: '图标 API 不可用' }),
    },
    nowPlaying: window.electron.nowPlaying,
    desktopLyric: createDesktopLyricApi(descriptor, apiDeps),
    miniPlayer: createMiniPlayerApi(descriptor, apiDeps),
    windows: createPluginWindowsApi(descriptor.id),
    host: createPluginHostApi(),
    toast: createToastApi(),
    storage: {
      get: <T = unknown>(key: string) =>
        window.electron.plugins?.storage.get<T>(descriptor.id, key) ?? Promise.resolve(null),
      set: (key: string, value: unknown) =>
        window.electron.plugins?.storage.set(
          descriptor.id,
          key,
          serializeForIpc(value, 'ctx.storage.set'),
        ) ?? Promise.resolve(null),
      delete: (key: string) =>
        window.electron.plugins?.storage.delete(descriptor.id, key) ?? Promise.resolve(null),
    },
    backups: createPluginBackupsApi(descriptor, {
      addDisposable,
      reportPluginRuntimeError,
    }),
    dialog: {
      selectDirectory: (options) =>
        window.electron.plugins?.dialog.selectDirectory(
          serializeForIpc(options) as typeof options,
        ) ?? Promise.resolve({ canceled: true, paths: [] }),
      selectFiles: (options) =>
        window.electron.plugins?.dialog.selectFiles(serializeForIpc(options) as typeof options) ??
        Promise.resolve({ canceled: true, paths: [] }),
    },
    fs: createPluginFsApi(descriptor.id, resourceApi),
    process: createPluginProcessApi(descriptor.id),
    webServer: createPluginWebServerApi(
      descriptor,
      addDisposable,
      runPluginCallback,
      reportPluginRuntimeError,
    ),
    sqlite: createPluginSqliteApi(descriptor, addDisposable),
    ui: createRuntimeUiApi(
      descriptor.id,
      host,
      addDisposable,
      runPluginCallback,
      reportPluginRuntimeError,
      descriptor.manifest.capabilities,
    ),
    commands: {
      register: (id, handler, options) => {
        const dispose = registerPluginCommand(descriptor.id, {
          id,
          title: options?.title,
          handler: (...args) =>
            runPluginCallback(
              descriptor.id,
              `插件命令: ${options?.title || id}`,
              () => handler(...args),
              undefined,
            ),
        });
        return addDisposable(dispose);
      },
      // 优先按 (pluginId, id) 执行本插件命令；未注册时再回退到全局查找。
      execute: (id, ...args) => executePluginCommandFromPlugin(descriptor.id, id, ...args),
    },
    shortcuts: createShortcutsApi(descriptor.id, addDisposable, runPluginCallback),
    css: {
      inject: (cssText, options) =>
        addDisposable(createStyleDisposer(descriptor.id, cssText, options?.id)),
    },
    events: {
      onTrackChange: (handler) =>
        addDisposable(
          watch(
            () => getPlayerStore().currentTrackSnapshot,
            (track) =>
              runPluginCallback(descriptor.id, '播放曲目变化事件', () => handler(track), undefined),
            // currentTrackSnapshot 均为整体替换更新（见 stores/player/playback.ts），
            // 无需 deep 遍历整首歌曲对象；deep 还会让嵌套元数据回写误触发切歌事件
          ),
        ),
      onPlaybackChange: (handler) =>
        addDisposable(
          watch(
            () => getPlayerStore().isPlaying,
            (isPlaying) =>
              runPluginCallback(
                descriptor.id,
                '播放状态变化事件',
                () => handler(isPlaying),
                undefined,
              ),
          ),
        ),
      onPlaybackStateChange: (handler) =>
        addDisposable(
          watch(
            () => getPlayerStore().playbackDisplayState,
            (state) =>
              runPluginCallback(
                descriptor.id,
                '播放展示状态变化事件',
                () => handler(state),
                undefined,
              ),
          ),
        ),
      onPlay: (handler, options) => registerPlayerEvent('play', handler, options),
      onPause: (handler) => registerPlayerEvent('pause', handler),
      onEnded: (handler) => registerPlayerEvent('ended', handler),
      onSeek: (handler) => registerPlayerEvent('seek', handler),
      onError: (handler) => registerPlayerEvent('error', handler),
      onTimeUpdate: (handler) => registerPlayerEvent('timeupdate', handler),
      onAbLoopChange: (handler) => registerPlayerEvent('abloopchange', handler),
      on: (event, handler) => registerPlayerEvent(event, handler),
    },
    dom: createDomApi(descriptor.id, addDisposable, runPluginCallback),
    net: createPluginNetworkApi(descriptor, addDisposable, resourceApi),
    server: createServerInterceptApi(descriptor, apiDeps),
    icons,
    tasks: createTaskApi(descriptor.id, apiDeps),
    electron: window.electron,
    dispose: addDisposable,
  };

  return context;
};
