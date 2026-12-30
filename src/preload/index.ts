import type { AudioLaneOptions } from '../shared/audio';
import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron';
import { pluginResourcesNative, managePluginGrants } from './pluginResources';
import log from 'electron-log/renderer';
import type { ApiServerStatus } from '../shared/apiServer';
import type {
  AppInfoResult,
  StartupNetworkStatus,
  UpdateDownloadResult,
  UpdateState,
} from '../shared/app';
import type { PlayMode } from '../shared/playback';
import type { PlayerRuntimeSession, PlayerSessionRestore } from '../shared/playerSession';
import type { TrackTransitionPlaybackInfo } from '../shared/trackTransition';
import type { MediaCapabilitiesInfo } from '../shared/mediaCapabilities';
import type { TaskbarLyricSettings, TaskbarLyricState } from '../shared/taskbar';
import type { WallpaperSettings, WallpaperState } from '../shared/wallpaper';
import type { BootInfo } from '../shared/system';
import type { SleepTimerAction, SleepTimerActionResult } from '../shared/sleepTimer';
import type {
  PluginGlobalShortcutRegistrationPayload,
  PluginGlobalShortcutRegistrationResult,
  PluginGlobalShortcutTriggerPayload,
  ShortcutRegistrationRequest,
  ShortcutRegistrationResult,
} from '../shared/shortcuts';
import type {
  DesktopLyricCommand,
  DesktopLyricClientRect,
  DesktopLyricSettings,
  DesktopLyricSnapshot,
  DesktopLyricSnapshotMessage,
  DesktopLyricSnapshotPatch,
  DesktopLyricWindowBoundsUpdate,
} from '../shared/desktopLyric';
import { isWaylandWindowingBackend } from '../shared/windowing';
import type {
  NowPlayingBroadcastPatch,
  NowPlayingCommand,
  NowPlayingSnapshot,
  NowPlayingSnapshotPatch,
} from '../shared/nowPlaying';
import { DEFAULT_NOW_PLAYING_APPEARANCE, DEFAULT_NOW_PLAYING_LYRIC } from '../shared/nowPlaying';
import type {
  MiniPlayerCommand,
  MiniPlayerSnapshot,
  MiniPlayerSnapshotPatch,
} from '../shared/miniPlayer';
import type {
  AudioEffectPlaybackOptions,
  DownloadCommunityAudioEffectRequest,
  DownloadCommunityAudioEffectResult,
  DspProviderRecord,
  ImportImpulseResponseResult,
  ResolveCommunityEffectDurationRequest,
  ResolveCommunityEffectDurationResult,
  SpatialAudioEffectEntry,
} from '../shared/audio';
import type {
  AudioSpectrumFrame,
  AudioSpectrumOptions,
  AudioSpectrumStatus,
  AudioSpectrumSubscribeResult,
  AudioSpectrumSubscriptionHandle,
} from '../shared/audioSpectrum';
import type { LogSettings } from '../shared/logging';
import type { NetworkSettingsState, NetworkSettingsUpdateRequest } from '../shared/network';
import type { NetworkIdentityPermissionState } from '../shared/domainAffinity';
import type { PluginTcpNativeApi } from '../shared/pluginTcp';
import type {
  TouchpadFrame,
  TouchpadStatus,
  TouchpadSubscribeResult,
  TouchpadSubscriptionHandle,
} from '../shared/touchpad';
import type {
  PluginBackupCreateResult,
  PluginBackupInspectResult,
  PluginBackupRestoreResult,
  PluginBackupScopeOptions,
  SettingsBackupExportRequest,
  SettingsBackupExportResult,
  SettingsBackupImportRequest,
  SettingsBackupImportResult,
  SettingsBackupInspectResult,
} from '../shared/settingsBackup';
import type { PlayerErrorPayload } from '../shared/playerError';
import type {
  PlayerAudioGraphParameterPatch,
  PlayerAudioGraphPlanPatch,
  PlayerAudioGraphSnapshot,
} from '../shared/playerAudioGraph';
import type { ResolvePlaylistRequest, ResolvePlaylistResponse } from '../shared/external';
import type {
  RecognizeCaptureRequest,
  RecognizeCaptureStatus,
  RecognizeInputDevice,
} from '../shared/recognize';
import type { ShareCaptureRect, ShareTarget } from '../shared/share';
import type {
  DiagnosticsAppProcessMetric,
  DiagnosticsMemorySnapshot,
  DiagnosticsNodeMemory,
  DiagnosticsResourceUsage,
  DiagnosticsResourceUsageEntry,
} from '../shared/diagnostics';
import type {
  CloudPickFilesResult,
  CloudPickMode,
  CloudUploadCheckFileResult,
  CloudUploadFileSnapshot,
  CloudUploadReadPartResult,
  CloudUploadScanResult,
} from '../shared/cloud';
import type {
  PluginAssetSourceResult,
  PluginAppIconRefreshResult,
  PluginDialogResult,
  PluginFileUrlResult,
  PluginFailureRecord,
  PluginListFilesOptions,
  PluginListFilesResult,
  PluginListImageFilesOptions,
  PluginListImageFilesResult,
  PluginListResult,
  PluginLocalInstallOptions,
  PluginLocalInstallResult,
  PluginMarketplaceInstallOptions,
  PluginMarketplaceInstallResult,
  PluginMarketplaceListResult,
  PluginMarketplaceRemoveSourceResult,
  PluginMarketplaceRequestOptions,
  PluginMarketplaceSourceInput,
  PluginMarketplaceSourceListResult,
  PluginMarketplaceSourceMutationResult,
  PluginMarketplaceSourcePatch,
  PluginNetworkIpcResult,
  PluginNetworkRequestOptions,
  PluginNetworkResponse,
  PluginOpenDialogOptions,
  PluginProcessLaunchOptions,
  PluginProcessLaunchResult,
  PluginProcessTerminateResult,
  PluginReadAudioMetadataResult,
  PluginReadFileBytesOptions,
  PluginReadFileBytesResult,
  PluginReadTextFileOptions,
  PluginReadTextFileResult,
  PluginReportFailureResult,
  PluginSetEnabledResult,
  PluginSetSafeModeResult,
  PluginSqliteCloseResult,
  PluginSqliteDeleteResult,
  PluginSqliteChangedEvent,
  PluginSqliteExecResult,
  PluginSqliteListResult,
  PluginSqliteOpenOptions,
  PluginSqliteOpenResult,
  PluginSqliteParams,
  PluginSqliteQueryOptions,
  PluginSqliteQueryResult,
  PluginSqliteRunResult,
  PluginSqliteStatement,
  PluginInstalledDspEngine,
  PluginInstallDspEngineResult,
  PluginUninstallDspEngines,
  PluginUninstallOptions,
  PluginUninstallResult,
  PluginWebServerCloseResult,
  PluginWebServerListenOptions,
  PluginWebServerListenResult,
  PluginWebServerRequest,
  PluginWebServerResponsePayload,
  PluginWebServerStatusResult,
  PluginWebSocketClosePayload,
  PluginWebSocketNativeCloseEvent,
  PluginWebSocketNativeErrorEvent,
  PluginWebSocketNativeMessageEvent,
  PluginWebSocketOpenEvent,
  PluginWebSocketSendPayload,
  PluginWebSocketUpgradeRequest,
  PluginWebSocketUpgradeResponse,
  PluginWriteFileData,
  PluginWriteFileOptions,
  PluginWriteFileResult,
  PluginDeleteFileResult,
  PluginRestoreIconResult,
  PluginWindowBounds,
  PluginWindowContextResult,
  PluginWindowResult,
  PluginWindowShowOptions,
  PluginShowOnTopOptions,
  PluginHostWindowTarget,
  PluginHostWindowResult,
} from '../shared/plugins';
import type {
  StorageAppendQueueItemsPayload,
  StorageHistoryAccountPayload,
  StorageHistoryAddListenTimePayload,
  StorageHistoryAddListenTimeResult,
  StorageHistoryEntry,
  StorageHistoryFindGroupKeysPayload,
  StorageHistoryGetEntriesPayload,
  StorageHistoryGroupKeyItem,
  StorageHistoryListenTotalResult,
  StorageHistoryRecordPlayPayload,
  StorageHistoryRemoveEntriesPayload,
  StoragePlaybackSnapshot,
  StoragePlaybackQueueState,
  StorageQueueIdPayload,
  StorageReplaceQueuePayload,
  StorageRemoveQueueItemPayload,
  StorageReorderQueueItemsPayload,
  StorageResetResult,
  StorageSetQueueCurrentTrackPayload,
  StorageUpdateQueueMetaPayload,
} from '../shared/storage';
import type { OpenccProfile } from '../shared/opencc';

const ipcListenerMap = new Map<
  string,
  WeakMap<(...args: any[]) => void, (...args: any[]) => void>
>();
const RENDERER_CONSOLE_LOG_LEVEL = 'info';

log.transports.console.level = RENDERER_CONSOLE_LOG_LEVEL;

const getWrappedListener = (channel: string, func: (...args: any[]) => void) => {
  let channelMap = ipcListenerMap.get(channel);
  if (!channelMap) {
    channelMap = new WeakMap();
    ipcListenerMap.set(channel, channelMap);
  }

  const existing = channelMap.get(func);
  if (existing) return existing;

  const wrapped = (_event: Electron.IpcRendererEvent, ...args: any[]) => func(...args);
  channelMap.set(func, wrapped);
  return wrapped;
};

const toMbFromKb = (kb: unknown) =>
  typeof kb === 'number' && Number.isFinite(kb) ? Math.round((kb / 1024) * 10) / 10 : null;

const toMbFromBytes = (bytes: unknown) =>
  typeof bytes === 'number' && Number.isFinite(bytes)
    ? Math.round((bytes / 1024 / 1024) * 10) / 10
    : null;

const getRendererProcessMemory = async () => {
  try {
    const info = (await process.getProcessMemoryInfo()) as unknown as Record<
      string,
      number | undefined
    >;
    const privateMb = toMbFromKb(info.private ?? info.privateBytes);
    const sharedMb = toMbFromKb(info.shared ?? info.sharedBytes);
    return {
      workingSetMb: toMbFromKb(info.workingSetSize),
      peakWorkingSetMb: toMbFromKb(info.peakWorkingSetSize),
      privateMb,
      sharedMb,
      residentSetMb: toMbFromKb(info.residentSet),
    };
  } catch {
    return null;
  }
};

const getPerformanceMemory = () => {
  const memory = (
    performance as Performance & {
      memory?: {
        usedJSHeapSize?: number;
        totalJSHeapSize?: number;
        jsHeapSizeLimit?: number;
      };
    }
  ).memory;
  if (!memory) return null;
  return {
    usedJsHeapMb: toMbFromBytes(memory.usedJSHeapSize),
    totalJsHeapMb: toMbFromBytes(memory.totalJSHeapSize),
    jsHeapLimitMb: toMbFromBytes(memory.jsHeapSizeLimit),
  };
};

const getRendererNodeMemory = (): DiagnosticsNodeMemory | null => {
  try {
    if (typeof process.memoryUsage !== 'function') return null;
    const usage = process.memoryUsage();
    return {
      rssMb: toMbFromBytes(usage.rss),
      heapTotalMb: toMbFromBytes(usage.heapTotal),
      heapUsedMb: toMbFromBytes(usage.heapUsed),
      externalMb: toMbFromBytes(usage.external),
      arrayBuffersMb: toMbFromBytes(usage.arrayBuffers),
    };
  } catch {
    return null;
  }
};

const normalizeResourceUsageEntry = (value: unknown): DiagnosticsResourceUsageEntry => {
  const record =
    value && typeof value === 'object' ? (value as Record<string, unknown>) : Object.create(null);
  return {
    count: typeof record.count === 'number' ? record.count : null,
    sizeMb: toMbFromBytes(record.size),
    liveSizeMb: toMbFromBytes(record.liveSize),
  };
};

const getResourceUsage = (): DiagnosticsResourceUsage | null => {
  try {
    const usage = webFrame.getResourceUsage() as unknown as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(usage).map(([key, value]) => [key, normalizeResourceUsageEntry(value)]),
    );
  } catch {
    return null;
  }
};

const toPlainIpcPayload = <T>(value: T): T => {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;

  const seen = new WeakSet<object>();
  return JSON.parse(
    JSON.stringify(value, (_key, nextValue) => {
      if (typeof nextValue === 'bigint') return nextValue.toString();
      if (typeof nextValue !== 'object' || nextValue === null) return nextValue;
      if (seen.has(nextValue)) return undefined;
      seen.add(nextValue);
      return nextValue;
    }),
  ) as T;
};

const invokeWithPlainPayload = <T = unknown>(channel: string, ...args: unknown[]) =>
  ipcRenderer.invoke(channel, ...args.map(toPlainIpcPayload)) as Promise<T>;

let audioSpectrumSubscriptionSeq = 0;
let touchpadSubscriptionSeq = 0;

/** 插件原生触控板订阅：帧按订阅 id 分发，订阅失败时自动移除监听。 */
const subscribeTouchpad = (
  pluginId: string,
  func: (frame: TouchpadFrame) => void,
): TouchpadSubscriptionHandle => {
  const subscriptionId = `touchpad-${Date.now()}-${++touchpadSubscriptionSeq}`;
  let disposed = false;
  const listener = (
    _event: Electron.IpcRendererEvent,
    frameSubscriptionId: string,
    frame: TouchpadFrame,
  ) => {
    if (!disposed && frameSubscriptionId === subscriptionId) func(frame);
  };
  ipcRenderer.on('plugins:touchpad:frame', listener);
  const ready = invokeWithPlainPayload<TouchpadSubscribeResult>('plugins:touchpad:subscribe', {
    pluginId,
    subscriptionId,
  })
    .catch((error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : String(error),
    }))
    .then((result) => {
      if (!result.ok) ipcRenderer.removeListener('plugins:touchpad:frame', listener);
      return result;
    });
  return {
    ready,
    setPaused: (paused: boolean) => {
      if (disposed) return;
      void invokeWithPlainPayload('plugins:touchpad:set-paused', { subscriptionId, paused }).catch(
        () => {},
      );
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      ipcRenderer.removeListener('plugins:touchpad:frame', listener);
      void invokeWithPlainPayload('plugins:touchpad:unsubscribe', { subscriptionId }).catch(
        () => {},
      );
    },
  };
};

const sendWithPlainPayload = (channel: string, ...args: unknown[]) => {
  ipcRenderer.send(channel, ...args.map(toPlainIpcPayload));
};

const isWayland = isWaylandWindowingBackend();

contextBridge.exposeInMainWorld('electron', {
  platform: process.platform,
  isWayland,
  notifyPageMounted: () => ipcRenderer.send('main-window:page-mounted'),
  ipcRenderer: {
    send: (channel: string, ...args: any[]) => sendWithPlainPayload(channel, ...args),
    invoke: (channel: string, ...args: any[]) => invokeWithPlainPayload(channel, ...args),
    on: (channel: string, func: (...args: any[]) => void) => {
      const wrapped = getWrappedListener(channel, func);
      ipcRenderer.on(channel, wrapped);
    },
    off: (channel: string, func: (...args: any[]) => void) => {
      const wrapped = ipcListenerMap.get(channel)?.get(func);
      if (wrapped) {
        ipcRenderer.removeListener(channel, wrapped);
      }
    },
  },
  shortcuts: {
    register: (payload: ShortcutRegistrationRequest) =>
      invokeWithPlainPayload<ShortcutRegistrationResult>('shortcuts:register', payload),
    refresh: () => ipcRenderer.invoke('shortcuts:refresh') as Promise<ShortcutRegistrationResult>,
    setLocalEditableActive: (active: boolean) =>
      ipcRenderer.invoke('shortcuts:set-local-editable-active', active),
    registerPluginGlobal: (payload: PluginGlobalShortcutRegistrationPayload) =>
      invokeWithPlainPayload<PluginGlobalShortcutRegistrationResult>(
        'shortcuts:register-plugin-global',
        payload,
      ),
    unregisterPluginGlobal: (
      payload: Pick<PluginGlobalShortcutRegistrationPayload, 'pluginId' | 'registrationId'>,
    ) => invokeWithPlainPayload<boolean>('shortcuts:unregister-plugin-global', payload),
    onTrigger: (func: (command: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: string) => func(command);
      ipcRenderer.on('shortcut-trigger', listener);
      return () => ipcRenderer.removeListener('shortcut-trigger', listener);
    },
    onPluginGlobalTrigger: (func: (payload: PluginGlobalShortcutTriggerPayload) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: PluginGlobalShortcutTriggerPayload,
      ) => func(payload);
      ipcRenderer.on('plugin-global-shortcut-trigger', listener);
      return () => ipcRenderer.removeListener('plugin-global-shortcut-trigger', listener);
    },
  },
  windowControl: (action: 'minimize' | 'maximize' | 'close' | 'fullscreen') =>
    ipcRenderer.send('window-control', action),
  appInfo: {
    get: () => ipcRenderer.invoke('app:get-info') as Promise<AppInfoResult>,
    getChangelog: () => ipcRenderer.invoke('app:get-changelog') as Promise<string>,
    relaunch: () => ipcRenderer.invoke('app:relaunch') as Promise<boolean>,
    onOpenSettings: (func: (section?: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, section?: unknown) =>
        func(typeof section === 'string' ? section : undefined);
      ipcRenderer.on('app:open-settings', listener);
      return () => ipcRenderer.removeListener('app:open-settings', listener);
    },
    getStartupNetworkStatus: () =>
      ipcRenderer.invoke('app:get-startup-network-status') as Promise<StartupNetworkStatus>,
  },
  system: {
    getBootInfo: () => ipcRenderer.invoke('system:get-boot-info') as Promise<BootInfo>,
  },
  share: {
    copy: (text: string) => ipcRenderer.invoke('share:copy', text) as Promise<boolean>,
    readClipboard: () => ipcRenderer.invoke('share:read-clipboard') as Promise<string>,
    copyImageToClipboard: (dataUrl: string) =>
      ipcRenderer.invoke('share:copy-image-to-clipboard', dataUrl) as Promise<boolean>,
    copyImageUrlToClipboard: (url: string) =>
      ipcRenderer.invoke('share:copy-image-url-to-clipboard', url) as Promise<boolean>,
    copyCommentContentToClipboard: (payload: { text: string; imageUrl: string }) =>
      ipcRenderer.invoke('share:copy-comment-content-to-clipboard', payload) as Promise<boolean>,
    captureRectToClipboard: (rect: ShareCaptureRect) =>
      invokeWithPlainPayload<boolean>('share:capture-rect-to-clipboard', rect),
    onOpen: (func: (target: ShareTarget) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, target: ShareTarget) => func(target);
      ipcRenderer.on('share:open', listener);
      return () => ipcRenderer.removeListener('share:open', listener);
    },
  },
  fonts: {
    getAll: () => ipcRenderer.invoke('get-all-fonts') as Promise<string[]>,
  },
  opencc: {
    convertBatch: (texts: string[], profile: OpenccProfile) =>
      invokeWithPlainPayload<string[]>('opencc:convert-batch', { texts, profile }),
  },
  audioEffects: {
    importImpulseResponse: () =>
      ipcRenderer.invoke('audio:import-impulse-response') as Promise<ImportImpulseResponseResult>,
    downloadCommunityAudioEffect: (payload: DownloadCommunityAudioEffectRequest) =>
      invokeWithPlainPayload<DownloadCommunityAudioEffectResult>(
        'audio:download-community-audio-effect',
        payload,
      ),
    resolveCommunityEffectDuration: (payload: ResolveCommunityEffectDurationRequest) =>
      invokeWithPlainPayload<ResolveCommunityEffectDurationResult>(
        'audio:resolve-community-effect-duration',
        payload,
      ),
    deleteAudioEffect: (filePath: string) =>
      ipcRenderer.invoke('audio:delete-audio-effect', filePath) as Promise<boolean>,
    reconcileAudioEffects: (files: SpatialAudioEffectEntry[]) =>
      invokeWithPlainPayload<SpatialAudioEffectEntry[]>('audio:reconcile-audio-effects', files),
  },
  updater: {
    download: () => ipcRenderer.send('update:download'),
    cancelDownload: () => ipcRenderer.send('update:cancel-download'),
    install: (silent?: boolean) => ipcRenderer.invoke('update:install', { silent: !!silent }),
    getState: () => ipcRenderer.invoke('update:get-state') as Promise<UpdateState>,
    onDownloadStatus: (func: (result: UpdateDownloadResult) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, result: UpdateDownloadResult) =>
        func(result);
      ipcRenderer.on('update-download-status', listener);
      return () => ipcRenderer.removeListener('update-download-status', listener);
    },
  },
  apiServer: {
    start: () => ipcRenderer.invoke('api-server:start'),
    status: () => ipcRenderer.invoke('api-server:status') as Promise<ApiServerStatus>,
    identity: () =>
      ipcRenderer.invoke('device:identity') as Promise<{
        guid: string;
        mac: string;
        serverDev: string;
        mid: string;
      }>,
  },
  diagnostics: {
    getMemory: async (label?: string): Promise<DiagnosticsMemorySnapshot> => ({
      capturedAt: Date.now(),
      label,
      rendererPid: process.pid,
      renderer: await getRendererProcessMemory(),
      rendererNode: getRendererNodeMemory(),
      performance: getPerformanceMemory(),
      resources: getResourceUsage(),
      appProcesses: (await ipcRenderer.invoke(
        'diagnostics:get-app-memory',
      )) as DiagnosticsAppProcessMetric[],
    }),
  },
  api: {
    request: (config: {
      method: string;
      url: string;
      params?: Record<string, any>;
      data?: any;
      headers?: Record<string, string>;
      /** 可选：传入后可通过 api.cancel(requestId) 中止本次在途请求 */
      requestId?: string;
    }) => {
      const data = config?.data;
      // 二进制 body（如听歌识曲 PCM）经 JSON 序列化会被破坏，需保留原始引用。
      // ArrayBuffer.isView 与 toString tag 在 contextBridge 跨上下文场景下比
      // `instanceof` 更可靠；命中后仅对其余字段做普通序列化，data 走结构化克隆透传。
      const isBinary =
        !!data &&
        typeof data === 'object' &&
        (ArrayBuffer.isView(data) ||
          data instanceof ArrayBuffer ||
          Object.prototype.toString.call(data) === '[object ArrayBuffer]');
      if (isBinary) {
        const { data: _binary, ...rest } = config;
        void _binary;
        return ipcRenderer.invoke('api:request', { ...toPlainIpcPayload(rest), data });
      }
      return invokeWithPlainPayload('api:request', config);
    },
    cancel: (requestId: string) =>
      ipcRenderer.invoke('api:cancel', requestId) as Promise<{ ok: boolean }>,
  },
  cloud: {
    pickUploadFiles: (mode: CloudPickMode, multi?: boolean) =>
      ipcRenderer.invoke(
        'cloud:pick-upload-files',
        mode,
        multi ?? true,
      ) as Promise<CloudPickFilesResult>,
    scanUploadFiles: (paths: string[], folder: boolean, manual: boolean, jobId: string) =>
      ipcRenderer.invoke(
        'cloud:scan-upload-files',
        paths,
        folder,
        manual,
        jobId,
      ) as Promise<CloudUploadScanResult>,
    cancelUploadScan: (jobId: string) =>
      ipcRenderer.invoke('cloud:cancel-upload-scan', jobId) as Promise<{ ok: boolean }>,
    readUploadPart: (request: CloudUploadFileSnapshot & { part: number }) =>
      ipcRenderer.invoke('cloud:read-upload-part', request) as Promise<CloudUploadReadPartResult>,
    checkUploadFile: (request: CloudUploadFileSnapshot) =>
      ipcRenderer.invoke('cloud:check-upload-file', request) as Promise<CloudUploadCheckFileResult>,
  },
  tray: {
    syncPlayback: (payload: {
      isPlaying?: boolean;
      playMode?: PlayMode;
      volume?: number;
      trackTitle?: string;
      trackArtist?: string;
    }) => sendWithPlainPayload('tray:sync-playback', payload),
    onSetPlayMode: (func: (playMode: PlayMode) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, playMode: PlayMode) => func(playMode);
      ipcRenderer.on('tray:set-play-mode', listener);
      return () => ipcRenderer.removeListener('tray:set-play-mode', listener);
    },
  },
  power: {
    executeSleepTimerAction: (action: Exclude<SleepTimerAction, 'pause'>) =>
      ipcRenderer.invoke('sleep-timer:execute-action', action) as Promise<SleepTimerActionResult>,
    onResume: (func: () => void) => {
      const listener = () => func();
      ipcRenderer.on('power:resume', listener);
      return () => ipcRenderer.removeListener('power:resume', listener);
    },
  },
  desktopLyric: {
    getSnapshot: () =>
      ipcRenderer.invoke('desktop-lyric:get-snapshot') as Promise<DesktopLyricSnapshot>,
    getSessionNonce: () =>
      ipcRenderer.invoke('desktop-lyric:get-session-nonce') as Promise<string | null>,
    getWindow: () =>
      ipcRenderer.invoke('desktop-lyric:get-window') as Promise<{
        x: number;
        y: number;
        width: number;
        height: number;
      }>,
    getHover: () => ipcRenderer.invoke('desktop-lyric:get-hover') as Promise<boolean>,
    show: () => ipcRenderer.invoke('desktop-lyric:show') as Promise<DesktopLyricSnapshot>,
    hide: () => ipcRenderer.invoke('desktop-lyric:hide') as Promise<DesktopLyricSnapshot>,
    toggleLock: () =>
      ipcRenderer.invoke('desktop-lyric:toggle-lock') as Promise<DesktopLyricSnapshot>,
    updateSettings: (payload: Partial<DesktopLyricSettings>) =>
      invokeWithPlainPayload<DesktopLyricSnapshot>('desktop-lyric:update-settings', payload),
    updateWindow: (payload: DesktopLyricWindowBoundsUpdate) =>
      invokeWithPlainPayload<{ x: number; y: number; width: number; height: number }>(
        'desktop-lyric:update-window',
        payload,
      ),
    startDrag: (sessionId: string) =>
      ipcRenderer.invoke('desktop-lyric:start-drag', sessionId) as Promise<boolean>,
    move: (sessionId: string, x: number, y: number) =>
      ipcRenderer.send('desktop-lyric:move', sessionId, x, y),
    startResize: (sessionId: string) =>
      ipcRenderer.invoke('desktop-lyric:start-resize', sessionId) as Promise<boolean>,
    resize: (sessionId: string, payload: Required<DesktopLyricWindowBoundsUpdate>) =>
      sendWithPlainPayload('desktop-lyric:resize', sessionId, payload),
    endDrag: (sessionId: string) =>
      ipcRenderer.invoke('desktop-lyric:end-drag', sessionId) as Promise<{
        x: number;
        y: number;
        width: number;
        height: number;
      }>,
    endResize: (sessionId: string) =>
      ipcRenderer.invoke('desktop-lyric:end-resize', sessionId) as Promise<{
        x: number;
        y: number;
        width: number;
        height: number;
      }>,
    cancelResize: (sessionId: string) =>
      ipcRenderer.invoke('desktop-lyric:cancel-resize', sessionId) as Promise<{
        x: number;
        y: number;
        width: number;
        height: number;
      } | null>,
    cancelDrag: (sessionId: string) =>
      ipcRenderer.invoke('desktop-lyric:cancel-drag', sessionId) as Promise<{
        x: number;
        y: number;
        width: number;
        height: number;
      } | null>,
    onCancelDrag: (
      func: (bounds: { x: number; y: number; width: number; height: number } | null) => void,
    ) => {
      const listener = (_event: Electron.IpcRendererEvent, bounds: unknown) =>
        func(bounds as { x: number; y: number; width: number; height: number } | null);
      ipcRenderer.on('desktop-lyric:cancel-drag', listener);
      return () => ipcRenderer.removeListener('desktop-lyric:cancel-drag', listener);
    },
    onCancelResize: (
      func: (bounds: { x: number; y: number; width: number; height: number } | null) => void,
    ) => {
      const listener = (_event: Electron.IpcRendererEvent, bounds: unknown) =>
        func(bounds as { x: number; y: number; width: number; height: number } | null);
      ipcRenderer.on('desktop-lyric:cancel-resize', listener);
      return () => ipcRenderer.removeListener('desktop-lyric:cancel-resize', listener);
    },
    syncSnapshot: (payload: DesktopLyricSnapshotPatch) =>
      sendWithPlainPayload('desktop-lyric:sync-snapshot', payload),
    onSnapshot: (func: (snapshot: DesktopLyricSnapshotMessage) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        snapshotPayload: DesktopLyricSnapshotMessage,
      ) => func(snapshotPayload);
      ipcRenderer.on('desktop-lyric:snapshot', listener);
      return () => ipcRenderer.removeListener('desktop-lyric:snapshot', listener);
    },
    setIgnoreMouseEvents: (ignore: boolean) =>
      ipcRenderer.send('desktop-lyric:set-ignore-mouse-events', ignore),
    setUnlockButtonBounds: (payload: DesktopLyricClientRect | null) =>
      sendWithPlainPayload('desktop-lyric:set-unlock-button-bounds', payload),
    onHover: (func: (hovered: boolean) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, hovered: boolean) => func(hovered);
      ipcRenderer.on('desktop-lyric:hover', listener);
      return () => ipcRenderer.removeListener('desktop-lyric:hover', listener);
    },
    command: (command: DesktopLyricCommand) => ipcRenderer.send('desktop-lyric:command', command),
  },
  nowPlaying: {
    getSnapshot: () =>
      ipcRenderer.invoke('now-playing:get-snapshot') as Promise<NowPlayingSnapshot>,
    syncSnapshot: (payload: NowPlayingSnapshotPatch) =>
      sendWithPlainPayload('now-playing:sync-snapshot', payload),
    onSnapshot: (func: (snapshot: NowPlayingSnapshot) => void) => {
      // 主进程广播的是增量 patch（未变化部分省略），此处合并为完整快照再回调，
      // 上层（插件 API 等）保持接收全量快照的既有语义。
      // 约定：patch.lyric.lines === undefined 表示行数组未变，沿用上次接收值。
      let merged: NowPlayingSnapshot | null = null;
      let active = true;
      const pendingPatches: NowPlayingBroadcastPatch[] = [];
      let loadingFull = false;
      const mergePatch = (
        base: NowPlayingSnapshot,
        patch: NowPlayingBroadcastPatch,
      ): NowPlayingSnapshot => ({
        playback: patch.playback !== undefined ? patch.playback : base.playback,
        lyric:
          patch.lyric !== undefined
            ? {
                ...base.lyric,
                ...patch.lyric,
                ...(patch.lyric.lines === undefined ? { lines: base.lyric.lines } : {}),
              }
            : base.lyric,
        appearance: patch.appearance !== undefined ? patch.appearance : base.appearance,
        updatedAt: Date.now(),
      });
      const flushPending = () => {
        if (!active || !merged) return;
        while (pendingPatches.length > 0) merged = mergePatch(merged, pendingPatches.shift()!);
        func(merged);
      };
      // 订阅晚于播放开始时，首条可能只是增量 patch；先取一次全量做基线，
      // 期间到达的 patch 排队后按顺序合并，避免 patch 被当成完整快照。
      const loadFullSnapshot = () => {
        if (loadingFull || merged) return;
        loadingFull = true;
        void ipcRenderer
          .invoke('now-playing:get-snapshot')
          .then((snapshot: NowPlayingSnapshot) => {
            loadingFull = false;
            if (!active || merged) return;
            // 全量基线可能已经包含排队 patch 的状态；丢弃更旧的 patch，
            // 避免先回放旧值再被后续 patch 纠正造成短暂回退。
            for (let index = pendingPatches.length - 1; index >= 0; index -= 1) {
              if ((pendingPatches[index].updatedAt ?? 0) < snapshot.updatedAt) {
                pendingPatches.splice(index, 1);
              }
            }
            merged = snapshot;
            flushPending();
          })
          .catch(() => {
            loadingFull = false;
            if (!active || merged) return;
            merged = {
              playback: null,
              lyric: { ...DEFAULT_NOW_PLAYING_LYRIC },
              appearance: { ...DEFAULT_NOW_PLAYING_APPEARANCE },
              updatedAt: Date.now(),
            };
            flushPending();
          });
      };
      const listener = (_event: Electron.IpcRendererEvent, patch: NowPlayingBroadcastPatch) => {
        if (!active) return;
        if (merged) {
          merged = mergePatch(merged, patch);
          func(merged);
          return;
        }
        const isFullSnapshot =
          typeof (patch as Partial<NowPlayingSnapshot>).updatedAt === 'number' &&
          patch.appearance !== undefined &&
          patch.lyric?.lines !== undefined &&
          Object.prototype.hasOwnProperty.call(patch, 'playback');
        if (isFullSnapshot) {
          merged = patch as NowPlayingSnapshot;
          pendingPatches.length = 0;
          func(merged);
          return;
        }
        pendingPatches.push(patch);
        loadFullSnapshot();
      };
      ipcRenderer.on('now-playing:snapshot', listener);
      return () => {
        active = false;
        ipcRenderer.removeListener('now-playing:snapshot', listener);
      };
    },
    command: (command: NowPlayingCommand) => ipcRenderer.send('now-playing:command', command),
    invokeCommand: (command: NowPlayingCommand) =>
      invokeWithPlainPayload<boolean>('now-playing:command', command),
    onCommand: (func: (command: NowPlayingCommand) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: NowPlayingCommand) =>
        func(command);
      ipcRenderer.on('now-playing:command', listener);
      return () => ipcRenderer.removeListener('now-playing:command', listener);
    },
  },
  wallpaper: {
    getState: () => invokeWithPlainPayload<WallpaperState>('wallpaper:get-state'),
    setEnabled: (enabled: boolean) =>
      invokeWithPlainPayload<WallpaperState>('wallpaper:set-enabled', enabled),
    setSettings: (settings: Partial<WallpaperSettings>) =>
      invokeWithPlainPayload<WallpaperState>('wallpaper:set-settings', settings),
    reportPluginFrameSupport: (supported: boolean) =>
      invokeWithPlainPayload<null>('wallpaper:plugin-frame-support', supported),
    onStateChange: (callback: (state: WallpaperState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: WallpaperState) =>
        callback(state);
      ipcRenderer.on('wallpaper:state', listener);
      return () => ipcRenderer.removeListener('wallpaper:state', listener);
    },
  },
  taskbarLyric: {
    getState: () => invokeWithPlainPayload<TaskbarLyricState>('taskbar-player:get-state'),
    setEnabled: (enabled: boolean) =>
      invokeWithPlainPayload<TaskbarLyricState>('taskbar-player:set-enabled', enabled),
    setSettings: (settings: Partial<TaskbarLyricSettings>) =>
      invokeWithPlainPayload<TaskbarLyricState>('taskbar-player:set-settings', settings),
    setContentWidth: (width: number, align?: 'start' | 'center', left?: number) =>
      ipcRenderer.send('taskbar-player:content-width', { width, align, left }),
    setBlank: (blank: boolean) => ipcRenderer.send('taskbar-player:content-blank', blank),
    showMain: () => ipcRenderer.send('taskbar-player:show-main'),
    onStateChange: (callback: (state: TaskbarLyricState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: TaskbarLyricState) =>
        callback(state);
      ipcRenderer.on('taskbar-player:state', listener);
      return () => ipcRenderer.removeListener('taskbar-player:state', listener);
    },
  },
  miniPlayer: {
    getSnapshot: () =>
      ipcRenderer.invoke('mini-player:get-snapshot') as Promise<MiniPlayerSnapshot>,
    show: () => ipcRenderer.invoke('mini-player:show') as Promise<MiniPlayerSnapshot>,
    hide: () => ipcRenderer.invoke('mini-player:hide') as Promise<MiniPlayerSnapshot>,
    toggle: () => ipcRenderer.invoke('mini-player:toggle') as Promise<MiniPlayerSnapshot>,
    syncSnapshot: (payload: MiniPlayerSnapshotPatch) =>
      sendWithPlainPayload('mini-player:sync-snapshot', payload),
    setExpanded: (expanded: boolean) =>
      ipcRenderer.invoke('mini-player:set-expanded', expanded) as Promise<MiniPlayerSnapshot>,
    setAlwaysOnTop: (alwaysOnTop: boolean) =>
      ipcRenderer.invoke(
        'mini-player:set-always-on-top',
        alwaysOnTop,
      ) as Promise<MiniPlayerSnapshot>,
    getBounds: () =>
      ipcRenderer.invoke('mini-player:get-bounds') as Promise<{
        x: number;
        y: number;
        width: number;
        height: number;
      }>,
    startDrag: (sessionId: string) =>
      ipcRenderer.invoke('mini-player:start-drag', sessionId) as Promise<boolean>,
    move: (sessionId: string, x: number, y: number) =>
      ipcRenderer.send('mini-player:move', sessionId, x, y),
    endDrag: (sessionId: string) =>
      ipcRenderer.invoke('mini-player:end-drag', sessionId) as Promise<{
        x: number;
        y: number;
        width: number;
        height: number;
      } | null>,
    cancelDrag: (sessionId: string) =>
      ipcRenderer.invoke('mini-player:cancel-drag', sessionId) as Promise<{
        x: number;
        y: number;
        width: number;
        height: number;
      } | null>,
    applyExpandBounds: () =>
      ipcRenderer.invoke('mini-player:apply-expand-bounds') as Promise<MiniPlayerSnapshot>,
    onSnapshot: (func: (snapshot: MiniPlayerSnapshot) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, snapshotPayload: MiniPlayerSnapshot) =>
        func(snapshotPayload);
      ipcRenderer.on('mini-player:snapshot', listener);
      return () => ipcRenderer.removeListener('mini-player:snapshot', listener);
    },
    command: (command: MiniPlayerCommand) => ipcRenderer.send('mini-player:command', command),
    onCommand: (func: (command: MiniPlayerCommand) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: MiniPlayerCommand) =>
        func(command);
      ipcRenderer.on('mini-player:command', listener);
      return () => ipcRenderer.removeListener('mini-player:command', listener);
    },
    notifyLyricVisibility: (visible: boolean) =>
      ipcRenderer.send('mini-player:lyric-visibility', visible),
    onLyricVisibility: (func: (visible: boolean) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, visible: boolean) => func(visible);
      ipcRenderer.on('mini-player:lyric-visibility', listener);
      return () => ipcRenderer.removeListener('mini-player:lyric-visibility', listener);
    },
  },
  log: log.functions,
  logging: {
    get: () => ipcRenderer.invoke('logging:get-settings') as Promise<LogSettings>,
    update: (settings: Partial<LogSettings>) =>
      invokeWithPlainPayload<LogSettings>('logging:update-settings', settings),
  },
  network: {
    getIdentity: () => ipcRenderer.invoke('network:get-identity') as Promise<string | null>,
    getIdentityPermission: () =>
      ipcRenderer.invoke(
        'network:get-identity-permission',
      ) as Promise<NetworkIdentityPermissionState>,
    requestIdentityPermission: () =>
      ipcRenderer.invoke(
        'network:request-identity-permission',
      ) as Promise<NetworkIdentityPermissionState>,
    openIdentityPermissionSettings: () =>
      ipcRenderer.invoke('network:open-identity-permission-settings') as Promise<boolean>,
    get: () => ipcRenderer.invoke('network:get-settings') as Promise<NetworkSettingsState>,
    update: (request: NetworkSettingsUpdateRequest) =>
      invokeWithPlainPayload<NetworkSettingsState>('network:update-settings', request),
  },
  settingsBackup: {
    export: (request: SettingsBackupExportRequest) =>
      invokeWithPlainPayload<SettingsBackupExportResult>('settings-backup:export', request),
    inspect: () =>
      ipcRenderer.invoke('settings-backup:inspect') as Promise<SettingsBackupInspectResult>,
    import: (request: SettingsBackupImportRequest) =>
      invokeWithPlainPayload<SettingsBackupImportResult>('settings-backup:import', request),
  },
  player: {
    getEmbeddedMetadata: (request: import('../shared/embeddedMetadata').EmbeddedMetadataRequest) =>
      invokeWithPlainPayload('player:get-embedded-metadata', request),
    beginSourceChange: (lanes?: boolean) => ipcRenderer.invoke('player:begin-source-change', lanes),
    loadLanes: (
      urls: string[],
      requestId?: number,
      startPosition?: number,
      options?: AudioLaneOptions,
    ) => ipcRenderer.invoke('player:load-lanes', urls, requestId, startPosition, options),
    attachLanes: (urls: string[], requestId?: number, options?: AudioLaneOptions) =>
      ipcRenderer.invoke('player:attach-lanes', urls, requestId, options) as Promise<boolean>,
    cancelLaneAttachment: (requestId?: number) =>
      ipcRenderer.invoke('player:cancel-lane-attachment', requestId) as Promise<void>,
    setStemBalance: (position: number) => ipcRenderer.invoke('player:set-stem-balance', position),
    replaceLane: (slot: number, url: string) =>
      ipcRenderer.invoke('player:replace-lane', slot, url),
    setLaneVolume: (slot: number, volume: number) =>
      ipcRenderer.invoke('player:set-lane-volume', slot, volume),
    laneVolume: (slot: number) => ipcRenderer.invoke('player:lane-volume', slot),
    getLaneState: (slot: number) => ipcRenderer.invoke('player:lane-state', slot),
    load: (url: string, requestId?: number, startPosition?: number) =>
      ipcRenderer.invoke('player:load', url, requestId, startPosition),
    loadMkvTrack: (url: string, trackId: number, requestId?: number, startPosition?: number) =>
      ipcRenderer.invoke('player:load-mkv-track', url, trackId, requestId, startPosition),
    switchSource: (url: string, trackId?: number | null) =>
      ipcRenderer.invoke('player:switch-source', url, trackId),
    beginNextSourcePreparation: () => ipcRenderer.invoke('player:begin-next-source-preparation'),
    cancelNextSourcePreparation: (requestId: number) =>
      ipcRenderer.invoke('player:cancel-next-source-preparation', requestId),
    prepareNextSource: (
      url: string,
      requestId: number,
      trackId?: number | null,
      normalizationGainDb?: number,
      auxUrls?: string[] | null,
      auxTrackIds?: number[] | null,
      auxiliaryCandidateUrls?: string[][],
    ) =>
      ipcRenderer.invoke(
        'player:prepare-next-source',
        url,
        requestId,
        trackId,
        normalizationGainDb,
        auxUrls,
        auxTrackIds,
        ...(auxiliaryCandidateUrls !== undefined ? [auxiliaryCandidateUrls] : []),
      ),
    clearPreparedNextSource: () => ipcRenderer.invoke('player:clear-prepared-next-source'),
    commitPreparedNextSource: (transitionMs?: number) =>
      ipcRenderer.invoke('player:commit-prepared-next-source', transitionMs),
    getTrackList: (url?: string) => ipcRenderer.invoke('player:get-track-list', url),
    play: (requestId?: number) => ipcRenderer.invoke('player:play', requestId),
    pause: () => ipcRenderer.invoke('player:pause'),
    stop: () => ipcRenderer.invoke('player:stop'),
    seek: (time: number) => ipcRenderer.invoke('player:seek', time),
    setVolume: (volume: number) => ipcRenderer.invoke('player:set-volume', volume),
    setSpeed: (speed: number) => ipcRenderer.invoke('player:set-speed', speed),
    setEqualizer: (gains: number[]) => invokeWithPlainPayload('player:set-equalizer', gains),
    setAudioEffect: (options: AudioEffectPlaybackOptions | null) =>
      invokeWithPlainPayload('player:set-audio-effect', options),
    selectDspProvider: (mode: 'headphone' | 'speaker' = 'speaker') =>
      ipcRenderer.invoke('player:select-dsp-provider', mode) as Promise<DspProviderRecord | null>,
    listDspProviders: () =>
      ipcRenderer.invoke('player:list-dsp-providers') as Promise<DspProviderRecord[]>,
    inspectDspProvider: (path: string) => ipcRenderer.invoke('player:inspect-dsp-provider', path),
    deleteDspProvider: (providerId: string) =>
      ipcRenderer.invoke('player:delete-dsp-provider', providerId),
    getAudioGraph: () =>
      ipcRenderer.invoke('player:get-audio-graph') as Promise<PlayerAudioGraphSnapshot | null>,
    setAudioGraphParameter: (patch: PlayerAudioGraphParameterPatch) =>
      invokeWithPlainPayload('player:set-audio-graph-parameter', patch),
    setAudioGraphPlan: (plan: PlayerAudioGraphPlanPatch) =>
      invokeWithPlainPayload('player:set-audio-graph-plan', plan),
    setAudioOutput: (deviceName: string, exclusive: boolean) =>
      ipcRenderer.invoke('player:set-audio-output', deviceName, exclusive),
    getAudioDevices: () =>
      ipcRenderer.invoke('player:get-audio-devices') as Promise<
        Array<{ name: string; description: string; isDefault?: boolean }>
      >,
    setNormalizationGain: (gainDb: number) =>
      ipcRenderer.invoke('player:set-normalization-gain', gainDb),
    setOutputGainDb: (db: number) => ipcRenderer.invoke('player:set-output-gain-db', db),
    fade: (from: number, to: number, durationMs: number) =>
      ipcRenderer.invoke('player:fade', from, to, durationMs),
    cancelFade: () => ipcRenderer.invoke('player:cancel-fade'),
    pauseWithFade: (savedVolume: number, durationMs: number) =>
      ipcRenderer.invoke('player:pause-with-fade', savedVolume, durationMs),
    playWithFade: (targetVolume: number, durationMs: number, requestId?: number) =>
      ipcRenderer.invoke('player:play-with-fade', targetVolume, durationMs, requestId),
    getState: () => ipcRenderer.invoke('player:get-state'),
    getRuntimeSession: () =>
      ipcRenderer.invoke('player:get-runtime-session') as Promise<PlayerSessionRestore | null>,
    syncRuntimeSession: (session: PlayerRuntimeSession | null) =>
      ipcRenderer.invoke('player:sync-runtime-session', session) as Promise<void>,
    available: () => ipcRenderer.invoke('player:available') as Promise<boolean>,
    restart: () => ipcRenderer.invoke('player:restart') as Promise<boolean>,
    setPauseOnDeviceDisconnect: (enabled: boolean) =>
      ipcRenderer.invoke('player:set-pause-on-device-disconnect', enabled),
    setMediaTitle: (title: string) => ipcRenderer.invoke('player:set-media-title', title),
    setLoopFile: (loop: boolean) => ipcRenderer.invoke('player:set-loop-file', loop),
    setStallTimeout: (seconds: number) => ipcRenderer.invoke('player:set-stall-timeout', seconds),
    setTransitionSettings: (options: { mode?: string; fadeSecs?: number; matchTempo?: boolean }) =>
      invokeWithPlainPayload('player:set-transition-settings', options),
    getTransitionSettings: () => ipcRenderer.invoke('player:get-transition-settings'),
    getTransitionDiagnostics: () => ipcRenderer.invoke('player:get-transition-diagnostics'),
    onTimeUpdate: (
      func: (
        payload:
          number | { time?: number; trackSeq?: number; generation?: number; sampledAt?: number },
      ) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload:
          number | { time?: number; trackSeq?: number; generation?: number; sampledAt?: number },
      ) => func(payload);
      ipcRenderer.on('player:time-update', listener);
      return () => ipcRenderer.removeListener('player:time-update', listener);
    },
    onSeeked: (func: (time: number) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, time: number) => func(time);
      ipcRenderer.on('player:seeked', listener);
      return () => ipcRenderer.removeListener('player:seeked', listener);
    },
    onSeekStateChange: (
      func: (payload: {
        active: boolean;
        time?: number;
        trackSeq?: number;
        generation?: number;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: { active: boolean; time?: number; trackSeq?: number; generation?: number },
      ) => func(payload);
      ipcRenderer.on('player:seek-state-change', listener);
      return () => ipcRenderer.removeListener('player:seek-state-change', listener);
    },
    onPlaybackRestart: (func: (payload?: { time?: number; reason?: string }) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload?: { time?: number; reason?: string },
      ) => func(payload);
      ipcRenderer.on('player:playback-restart', listener);
      return () => ipcRenderer.removeListener('player:playback-restart', listener);
    },
    onDurationChange: (func: (duration: number) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, duration: number) => func(duration);
      ipcRenderer.on('player:duration-change', listener);
      return () => ipcRenderer.removeListener('player:duration-change', listener);
    },
    onFileLoaded: (
      func: (payload?: {
        path?: string;
        seq?: number;
        trackSeq?: number;
        generation?: number;
        startTime?: number;
        transition?: TrackTransitionPlaybackInfo;
        capabilities?: MediaCapabilitiesInfo;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload?: {
          path?: string;
          seq?: number;
          trackSeq?: number;
          generation?: number;
          startTime?: number;
          transition?: TrackTransitionPlaybackInfo;
          capabilities?: MediaCapabilitiesInfo;
        },
      ) => func(payload);
      ipcRenderer.on('player:file-loaded', listener);
      return () => ipcRenderer.removeListener('player:file-loaded', listener);
    },
    onStateChange: (
      func: (state: {
        playing?: boolean;
        paused?: boolean;
        timePos?: number;
        trackSeq?: number;
        generation?: number;
        sampledAt?: number;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        state: {
          playing?: boolean;
          paused?: boolean;
          timePos?: number;
          trackSeq?: number;
          generation?: number;
          sampledAt?: number;
        },
      ) => func(state);
      ipcRenderer.on('player:state-change', listener);
      return () => ipcRenderer.removeListener('player:state-change', listener);
    },
    onCoreStateChange: (
      func: (payload: {
        state?: string;
        reason?: string;
        trackSeq?: number;
        generation?: number;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: { state?: string; reason?: string; trackSeq?: number; generation?: number },
      ) => func(payload);
      ipcRenderer.on('player:core-state-change', listener);
      return () => ipcRenderer.removeListener('player:core-state-change', listener);
    },
    onAoStateChange: (
      func: (payload: {
        paused?: boolean;
        reason?: string;
        bufferingState?: number;
        bufferedSecs?: number;
        targetSecs?: number;
        trackSeq?: number;
        generation?: number;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: {
          paused?: boolean;
          reason?: string;
          bufferingState?: number;
          bufferedSecs?: number;
          targetSecs?: number;
          trackSeq?: number;
          generation?: number;
        },
      ) => func(payload);
      ipcRenderer.on('player:ao-state-change', listener);
      return () => ipcRenderer.removeListener('player:ao-state-change', listener);
    },
    onPlaybackEnd: (
      func: (reason: string, context?: { trackSeq?: number; generation?: number }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        reason: string,
        context?: { trackSeq?: number; generation?: number },
      ) => func(reason, context);
      ipcRenderer.on('player:playback-end', listener);
      return () => ipcRenderer.removeListener('player:playback-end', listener);
    },
    onStall: (func: (position: number) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, position: number) => func(position);
      ipcRenderer.on('player:stall', listener);
      return () => ipcRenderer.removeListener('player:stall', listener);
    },
    onError: (func: (payload: PlayerErrorPayload) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: PlayerErrorPayload) =>
        func(payload);
      ipcRenderer.on('player:error', listener);
      return () => ipcRenderer.removeListener('player:error', listener);
    },
    onAudioDeviceListChanged: (
      func: (payload: {
        devices: Array<{ name: string; description: string; isDefault?: boolean }>;
        deviceChangeKind?: string;
        disconnectedDevices?: Array<{ name: string; description: string; isDefault?: boolean }>;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: {
          devices: Array<{ name: string; description: string; isDefault?: boolean }>;
          deviceChangeKind?: string;
          disconnectedDevices?: Array<{ name: string; description: string; isDefault?: boolean }>;
        },
      ) => func(payload);
      ipcRenderer.on('player:audio-device-list-changed', listener);
      return () => ipcRenderer.removeListener('player:audio-device-list-changed', listener);
    },
    onPacketCacheStats: (
      func: (payload?: {
        forwardBytes: number;
        backBytes: number;
        totalBytes: number;
        forwardSecs?: number;
        seekableRanges: Array<{ startSecs: number; endSecs: number }>;
        eof: boolean;
        pendingSeek: boolean;
        hasError: boolean;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload?: {
          forwardBytes: number;
          backBytes: number;
          totalBytes: number;
          forwardSecs?: number;
          seekableRanges: Array<{ startSecs: number; endSecs: number }>;
          eof: boolean;
          pendingSeek: boolean;
          hasError: boolean;
        },
      ) => func(payload);
      ipcRenderer.on('player:packet-cache-stats', listener);
      return () => ipcRenderer.removeListener('player:packet-cache-stats', listener);
    },
    onAudioOutputStats: (
      func: (payload?: {
        backend: string;
        sampleRate: number;
        engineSampleRate: number;
        channels: number;
        format: string;
        bufferFrames: number;
        bufferSecs: number;
        requestedBufferSecs?: number;
        deviceBufferSecs?: number;
        softwareBufferSecs?: number;
        delaySecs: number;
        underruns: number;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload?: {
          backend: string;
          sampleRate: number;
          engineSampleRate: number;
          channels: number;
          format: string;
          bufferFrames: number;
          bufferSecs: number;
          requestedBufferSecs?: number;
          deviceBufferSecs?: number;
          softwareBufferSecs?: number;
          delaySecs: number;
          underruns: number;
        },
      ) => func(payload);
      ipcRenderer.on('player:audio-output-stats', listener);
      return () => ipcRenderer.removeListener('player:audio-output-stats', listener);
    },
    onAudioGraphChange: (func: (payload?: PlayerAudioGraphSnapshot) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload?: PlayerAudioGraphSnapshot) =>
        func(payload);
      ipcRenderer.on('player:audio-graph-change', listener);
      return () => ipcRenderer.removeListener('player:audio-graph-change', listener);
    },
  },
  audioSpectrum: {
    getStatus: () =>
      ipcRenderer.invoke('audio-spectrum:get-status') as Promise<AudioSpectrumStatus>,
    getSnapshot: () =>
      ipcRenderer.invoke('audio-spectrum:get-snapshot') as Promise<AudioSpectrumFrame | null>,
    subscribe: (
      options: AudioSpectrumOptions,
      func: (frame: AudioSpectrumFrame) => void,
      metadata?: { pluginId?: string },
    ): AudioSpectrumSubscriptionHandle => {
      const subscriptionId = `audio-spectrum-${Date.now()}-${++audioSpectrumSubscriptionSeq}`;
      let disposed = false;
      const listener = (
        _event: Electron.IpcRendererEvent,
        frameSubscriptionId: string,
        frame: AudioSpectrumFrame,
      ) => {
        if (frameSubscriptionId === subscriptionId) func(frame);
      };
      ipcRenderer.on('audio-spectrum:frame', listener);
      void invokeWithPlainPayload<AudioSpectrumSubscribeResult>('audio-spectrum:subscribe', {
        subscriptionId,
        pluginId: metadata?.pluginId,
        options,
      }).catch(() => {
        ipcRenderer.removeListener('audio-spectrum:frame', listener);
      });

      const setPaused = (paused: boolean) => {
        if (disposed) return;
        void invokeWithPlainPayload<AudioSpectrumStatus>('audio-spectrum:set-paused', {
          subscriptionId,
          paused,
        }).catch(() => {});
      };

      const dispose = () => {
        if (disposed) return;
        disposed = true;
        ipcRenderer.removeListener('audio-spectrum:frame', listener);
        void invokeWithPlainPayload<AudioSpectrumStatus>('audio-spectrum:unsubscribe', {
          subscriptionId,
        }).catch(() => {});
      };

      return { dispose, setPaused };
    },
  },
  recognize: {
    listInputDevices: () =>
      ipcRenderer.invoke('recognize:list-input-devices') as Promise<RecognizeInputDevice[]>,
    startAudioCapture: (request: RecognizeCaptureRequest) =>
      ipcRenderer.invoke(
        'recognize:start-audio-capture',
        request,
      ) as Promise<RecognizeCaptureStatus>,
    stopAudioCapture: () =>
      ipcRenderer.invoke('recognize:stop-audio-capture') as Promise<Uint8Array>,
    cancelAudioCapture: () => ipcRenderer.invoke('recognize:cancel-audio-capture'),
  },
  external: {
    resolvePlaylist: (req: ResolvePlaylistRequest) =>
      invokeWithPlainPayload<ResolvePlaylistResponse>('external:resolve-playlist', req),
  },
  plugins: {
    resources: pluginResourcesNative,
    manageGrants: managePluginGrants,
    list: () => ipcRenderer.invoke('plugins:list') as Promise<PluginListResult>,
    touchpad: {
      getStatus: (pluginId: string) =>
        ipcRenderer.invoke('plugins:touchpad:status', pluginId) as Promise<TouchpadStatus>,
      subscribe: subscribeTouchpad,
    },
    backups: {
      create: (
        pluginId: string,
        options?: PluginBackupScopeOptions,
        settingsData?: Record<string, unknown>,
      ) =>
        invokeWithPlainPayload<PluginBackupCreateResult>('plugins:backups:create', {
          pluginId,
          ...options,
          settingsData,
        }),
      inspect: (pluginId: string, data: ArrayBuffer | ArrayBufferView) =>
        ipcRenderer.invoke('plugins:backups:inspect', {
          pluginId,
          data,
        }) as Promise<PluginBackupInspectResult>,
      restore: (pluginId: string, token: string, options?: PluginBackupScopeOptions) =>
        invokeWithPlainPayload<PluginBackupRestoreResult>('plugins:backups:restore', {
          pluginId,
          token,
          ...options,
        }),
    },
    getDirectory: () => ipcRenderer.invoke('plugins:get-directory') as Promise<string>,
    openDirectory: () => ipcRenderer.invoke('plugins:open-directory') as Promise<string>,
    getDroppedFilePaths: (files: File[]) =>
      files.map((file) => webUtils.getPathForFile(file)).filter(Boolean),
    marketplace: {
      listSources: () =>
        ipcRenderer.invoke(
          'plugins:marketplace:sources:list',
        ) as Promise<PluginMarketplaceSourceListResult>,
      addSource: (input: PluginMarketplaceSourceInput, options?: PluginMarketplaceRequestOptions) =>
        invokeWithPlainPayload<PluginMarketplaceSourceMutationResult>(
          'plugins:marketplace:sources:add',
          input,
          options,
        ),
      patchSource: (sourceId: string, patch: PluginMarketplaceSourcePatch) =>
        invokeWithPlainPayload<PluginMarketplaceSourceMutationResult>(
          'plugins:marketplace:sources:patch',
          sourceId,
          patch,
        ),
      removeSource: (sourceId: string) =>
        ipcRenderer.invoke(
          'plugins:marketplace:sources:remove',
          sourceId,
        ) as Promise<PluginMarketplaceRemoveSourceResult>,
      list: (options?: PluginMarketplaceRequestOptions) =>
        invokeWithPlainPayload<PluginMarketplaceListResult>('plugins:marketplace:list', options),
      install: (sourceId: string, pluginId: string, options?: PluginMarketplaceInstallOptions) =>
        invokeWithPlainPayload<PluginMarketplaceInstallResult>(
          'plugins:marketplace:install',
          sourceId,
          pluginId,
          options,
        ),
    },
    reloadRuntimes: () => ipcRenderer.invoke('plugins:runtime-reload') as Promise<void>,
    icons: {
      refresh: () =>
        ipcRenderer.invoke('plugins:icons:refresh') as Promise<PluginAppIconRefreshResult>,
      restoreDefaultDesktopIcon: () =>
        ipcRenderer.invoke(
          'plugins:icons:restore-default-desktop',
        ) as Promise<PluginRestoreIconResult>,
      restoreDefaultTaskbarIcon: () =>
        ipcRenderer.invoke(
          'plugins:icons:restore-default-taskbar',
        ) as Promise<PluginRestoreIconResult>,
      setRuntimeWindowIcon: (iconPath: string) =>
        ipcRenderer.invoke(
          'plugins:icons:set-runtime-window-icon',
          iconPath,
        ) as Promise<PluginRestoreIconResult>,
      restoreDefaultWindowIcon: () =>
        ipcRenderer.invoke(
          'plugins:icons:restore-default-window-icon',
        ) as Promise<PluginRestoreIconResult>,
    },
    onRuntimeReloadRequested: (func: () => void) => {
      const listener = () => func();
      ipcRenderer.on('plugins:runtime-reload-requested', listener);
      return () => ipcRenderer.removeListener('plugins:runtime-reload-requested', listener);
    },
    setEnabled: (pluginId: string, enabled: boolean) =>
      ipcRenderer.invoke(
        'plugins:set-enabled',
        pluginId,
        enabled,
      ) as Promise<PluginSetEnabledResult>,
    setSafeMode: (enabled: boolean) =>
      ipcRenderer.invoke('plugins:set-safe-mode', enabled) as Promise<PluginSetSafeModeResult>,
    installLocal: (paths: string[], options?: PluginLocalInstallOptions) =>
      invokeWithPlainPayload<PluginLocalInstallResult>('plugins:install-local', paths, options),
    installDspEngine: async (
      pluginId: string,
      relativePath: string,
      sha256: string,
    ): Promise<PluginInstalledDspEngine> => {
      const result = (await ipcRenderer.invoke(
        'plugins:audio:install-dsp-engine',
        pluginId,
        relativePath,
        sha256,
      )) as PluginInstallDspEngineResult;
      if (result.ok) return result.engine;
      const error = new Error(result.error);
      error.name = 'PluginDspInstallError';
      if (result.code)
        Object.defineProperty(error, 'code', { value: result.code, enumerable: true });
      if (result.canceled)
        Object.defineProperty(error, 'canceled', { value: true, enumerable: true });
      throw error;
    },
    getUninstallEngines: (pluginId: string) =>
      ipcRenderer.invoke(
        'plugins:dsp-engines:uninstall-preview',
        pluginId,
      ) as Promise<PluginUninstallDspEngines>,
    uninstall: (pluginId: string, options?: PluginUninstallOptions) =>
      ipcRenderer.invoke('plugins:uninstall', pluginId, options) as Promise<PluginUninstallResult>,
    markStartup: (pluginIds: string[]) =>
      invokeWithPlainPayload<PluginReportFailureResult>('plugins:startup:mark', pluginIds),
    clearStartup: () =>
      ipcRenderer.invoke('plugins:startup:clear') as Promise<PluginReportFailureResult>,
    setActiveSession: (pluginIds: string[]) =>
      invokeWithPlainPayload<PluginReportFailureResult>('plugins:active-session:set', pluginIds),
    reportFailure: (
      failure: Omit<PluginFailureRecord, 'createdAt'> & {
        createdAt?: number;
        safeMode?: boolean;
      },
    ) => invokeWithPlainPayload<PluginReportFailureResult>('plugins:failure:report', failure),
    clearFailure: (pluginId?: string) =>
      invokeWithPlainPayload<PluginReportFailureResult>('plugins:failure:clear', pluginId),
    readAsset: (pluginId: string, asset: 'main' | 'style') =>
      ipcRenderer.invoke('plugins:read-asset', pluginId, asset) as Promise<PluginAssetSourceResult>,
    windows: {
      show: (pluginId: string, windowId: string, options?: PluginWindowShowOptions) =>
        invokeWithPlainPayload<PluginWindowResult>(
          'plugins:window:show',
          pluginId,
          windowId,
          options,
        ),
      hide: (pluginId: string, windowId: string) =>
        ipcRenderer.invoke(
          'plugins:window:hide',
          pluginId,
          windowId,
        ) as Promise<PluginWindowResult>,
      close: (pluginId: string, windowId: string) =>
        ipcRenderer.invoke(
          'plugins:window:close',
          pluginId,
          windowId,
        ) as Promise<PluginWindowResult>,
      move: (pluginId: string, windowId: string, bounds: Partial<PluginWindowBounds>) =>
        invokeWithPlainPayload<PluginWindowResult>(
          'plugins:window:move',
          pluginId,
          windowId,
          bounds,
        ),
      startDrag: (pluginId: string, windowId: string, sessionId: string) =>
        ipcRenderer.invoke(
          'plugins:window:start-drag',
          pluginId,
          windowId,
          sessionId,
        ) as Promise<boolean>,
      dragMove: (pluginId: string, windowId: string, sessionId: string, x: number, y: number) =>
        ipcRenderer.send('plugins:window:drag-move', pluginId, windowId, sessionId, x, y),
      endDrag: (pluginId: string, windowId: string, sessionId: string) =>
        ipcRenderer.invoke('plugins:window:end-drag', pluginId, windowId, sessionId),
      cancelDrag: (pluginId: string, windowId: string, sessionId: string) =>
        ipcRenderer.invoke('plugins:window:cancel-drag', pluginId, windowId, sessionId),
      startResize: (pluginId: string, windowId: string, sessionId: string) =>
        ipcRenderer.invoke(
          'plugins:window:start-resize',
          pluginId,
          windowId,
          sessionId,
        ) as Promise<boolean>,
      resize: (pluginId: string, windowId: string, sessionId: string, bounds: PluginWindowBounds) =>
        sendWithPlainPayload('plugins:window:resize', pluginId, windowId, sessionId, bounds),
      endResize: (pluginId: string, windowId: string, sessionId: string) =>
        ipcRenderer.invoke('plugins:window:end-resize', pluginId, windowId, sessionId),
      cancelResize: (pluginId: string, windowId: string, sessionId: string) =>
        ipcRenderer.invoke('plugins:window:cancel-resize', pluginId, windowId, sessionId),
      onCancelInteraction: (listener: (bounds?: PluginWindowBounds) => void) => {
        const wrapped = (_event: unknown, bounds?: PluginWindowBounds) => listener(bounds);
        ipcRenderer.on('plugins:window:cancel-interaction', wrapped);
        return () => ipcRenderer.removeListener('plugins:window:cancel-interaction', wrapped);
      },
      getBounds: (pluginId: string, windowId: string) =>
        ipcRenderer.invoke(
          'plugins:window:get-bounds',
          pluginId,
          windowId,
        ) as Promise<PluginWindowResult>,
      setIgnoreMouseEvents: (pluginId: string, windowId: string, ignore: boolean) =>
        ipcRenderer.invoke(
          'plugins:window:set-ignore-mouse-events',
          pluginId,
          windowId,
          ignore,
        ) as Promise<PluginWindowResult>,
      showOnTop: (pluginId: string, windowId: string, options?: PluginShowOnTopOptions) =>
        ipcRenderer.invoke(
          'plugins:window:show-on-top',
          pluginId,
          windowId,
          options,
        ) as Promise<PluginWindowResult>,
      getContext: (pluginId: string, windowId: string) =>
        ipcRenderer.invoke(
          'plugins:window:get-context',
          pluginId,
          windowId,
        ) as Promise<PluginWindowContextResult>,
      readAsset: (pluginId: string, windowId: string, asset: 'main' | 'style') =>
        ipcRenderer.invoke(
          'plugins:window:read-asset',
          pluginId,
          windowId,
          asset,
        ) as Promise<PluginAssetSourceResult>,
    },
    host: {
      showOnTop: (target?: PluginHostWindowTarget, options?: PluginShowOnTopOptions) =>
        ipcRenderer.invoke(
          'plugins:host:show-on-top',
          target ?? 'main',
          options,
        ) as Promise<PluginHostWindowResult>,
    },
    dialog: {
      selectDirectory: (options?: PluginOpenDialogOptions) =>
        invokeWithPlainPayload<PluginDialogResult>('plugins:dialog:select-directory', options),
      selectFiles: (options?: PluginOpenDialogOptions) =>
        invokeWithPlainPayload<PluginDialogResult>('plugins:dialog:select-files', options),
    },
    fs: {
      listFiles: (pluginId: string, directoryPath: string, options?: PluginListFilesOptions) =>
        invokeWithPlainPayload<PluginListFilesResult>(
          'plugins:fs:list-files',
          pluginId,
          directoryPath,
          options,
        ),
      listImageFiles: (directoryPath: string, options?: PluginListImageFilesOptions) =>
        invokeWithPlainPayload<PluginListImageFilesResult>(
          'plugins:fs:list-image-files',
          directoryPath,
          options,
        ),
      getFileUrl: (filePath: string) =>
        ipcRenderer.invoke('plugins:fs:get-file-url', filePath) as Promise<PluginFileUrlResult>,
      readTextFile: (pluginId: string, filePath: string, options?: PluginReadTextFileOptions) =>
        invokeWithPlainPayload<PluginReadTextFileResult>(
          'plugins:fs:read-text-file',
          pluginId,
          filePath,
          options,
        ),
      readFileBytes: (pluginId: string, filePath: string, options?: PluginReadFileBytesOptions) =>
        invokeWithPlainPayload<PluginReadFileBytesResult>(
          'plugins:fs:read-file-bytes',
          pluginId,
          filePath,
          options,
        ),
      readAudioMetadata: (pluginId: string, filePath: string) =>
        invokeWithPlainPayload<PluginReadAudioMetadataResult>(
          'plugins:fs:read-audio-metadata',
          pluginId,
          filePath,
        ),
      writeFile: (
        pluginId: string,
        filePath: string,
        data: PluginWriteFileData,
        options?: PluginWriteFileOptions,
      ) =>
        invokeWithPlainPayload<PluginWriteFileResult>(
          'plugins:fs:write-file',
          pluginId,
          filePath,
          data,
          options,
        ),
      deleteFile: (pluginId: string, filePath: string) =>
        ipcRenderer.invoke(
          'plugins:fs:delete-file',
          pluginId,
          filePath,
        ) as Promise<PluginDeleteFileResult>,
    },
    process: {
      launch: (pluginId: string, options: PluginProcessLaunchOptions) =>
        invokeWithPlainPayload<PluginProcessLaunchResult>(
          'plugins:process:launch',
          pluginId,
          options,
        ),
      terminate: (pluginId: string, pid: number) =>
        ipcRenderer.invoke(
          'plugins:process:terminate',
          pluginId,
          pid,
        ) as Promise<PluginProcessTerminateResult>,
    },
    net: {
      tcp: {
        connect: (pluginId, connectionId, options) =>
          ipcRenderer.invoke(
            'plugins:tcp:connect',
            pluginId,
            connectionId,
            toPlainIpcPayload(options),
          ),
        read: (pluginId, connectionId) =>
          ipcRenderer.invoke('plugins:tcp:read', pluginId, connectionId),
        write: (pluginId, connectionId, data) =>
          ipcRenderer.invoke('plugins:tcp:write', pluginId, connectionId, data),
        close: (pluginId, connectionId) =>
          ipcRenderer.invoke('plugins:tcp:close', pluginId, connectionId),
        end: (pluginId, connectionId) =>
          ipcRenderer.invoke('plugins:tcp:end', pluginId, connectionId),
      } satisfies PluginTcpNativeApi,
      request: async (
        pluginId: string,
        requestId: string,
        options: PluginNetworkRequestOptions,
      ) => {
        const { body, ...requestOptions } = options;
        const requestBody =
          body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? body : toPlainIpcPayload(body);
        const result = (await ipcRenderer.invoke(
          'plugins:net:request',
          pluginId,
          requestId,
          toPlainIpcPayload(requestOptions),
          requestBody,
        )) as PluginNetworkIpcResult;
        if (result.ok) return result.response as PluginNetworkResponse;
        const error = new Error(result.error.message);
        error.name = result.error.name || 'PluginNetworkRequestError';
        if (result.error.code) {
          Object.defineProperty(error, 'code', {
            value: result.error.code,
            enumerable: true,
            configurable: true,
          });
        }
        throw error;
      },
      cancel: (pluginId: string, requestId: string) =>
        ipcRenderer.invoke('plugins:net:cancel', pluginId, requestId) as Promise<boolean>,
    },
    webServer: {
      listen: (pluginId: string, options?: PluginWebServerListenOptions) =>
        invokeWithPlainPayload<PluginWebServerListenResult>(
          'plugins:web-server:listen',
          pluginId,
          options,
        ),
      status: (pluginId: string) =>
        ipcRenderer.invoke(
          'plugins:web-server:status',
          pluginId,
        ) as Promise<PluginWebServerStatusResult>,
      respond: (pluginId: string, payload: PluginWebServerResponsePayload) =>
        ipcRenderer.invoke('plugins:web-server:respond', pluginId, payload) as Promise<{
          ok: boolean;
          error?: string;
        }>,
      close: (pluginId: string) =>
        ipcRenderer.invoke(
          'plugins:web-server:close',
          pluginId,
        ) as Promise<PluginWebServerCloseResult>,
      onRequest: (func: (request: PluginWebServerRequest) => void) => {
        const listener = (_event: Electron.IpcRendererEvent, request: PluginWebServerRequest) =>
          func(request);
        ipcRenderer.on('plugins:web-server:request', listener);
        return () => ipcRenderer.removeListener('plugins:web-server:request', listener);
      },
      upgrade: (pluginId: string, payload: PluginWebSocketUpgradeResponse) =>
        ipcRenderer.invoke('plugins:web-server:ws-upgrade', pluginId, payload) as Promise<{
          ok: boolean;
          error?: string;
        }>,
      send: (pluginId: string, payload: PluginWebSocketSendPayload) =>
        ipcRenderer.invoke('plugins:web-server:ws-send', pluginId, payload) as Promise<{
          ok: boolean;
          error?: string;
        }>,
      ping: (pluginId: string, payload: PluginWebSocketSendPayload) =>
        ipcRenderer.invoke('plugins:web-server:ws-ping', pluginId, payload) as Promise<{
          ok: boolean;
          error?: string;
        }>,
      closeSocket: (pluginId: string, payload: PluginWebSocketClosePayload) =>
        ipcRenderer.invoke('plugins:web-server:ws-close', pluginId, payload) as Promise<{
          ok: boolean;
          error?: string;
        }>,
      onUpgrade: (func: (request: PluginWebSocketUpgradeRequest) => void) => {
        const listener = (
          _event: Electron.IpcRendererEvent,
          request: PluginWebSocketUpgradeRequest,
        ) => func(request);
        ipcRenderer.on('plugins:web-server:upgrade', listener);
        return () => ipcRenderer.removeListener('plugins:web-server:upgrade', listener);
      },
      onOpen: (func: (event: PluginWebSocketOpenEvent) => void) => {
        const listener = (_event: Electron.IpcRendererEvent, event: PluginWebSocketOpenEvent) =>
          func(event);
        ipcRenderer.on('plugins:web-server:ws-open', listener);
        return () => ipcRenderer.removeListener('plugins:web-server:ws-open', listener);
      },
      onMessage: (func: (event: PluginWebSocketNativeMessageEvent) => void) => {
        const listener = (
          _event: Electron.IpcRendererEvent,
          event: PluginWebSocketNativeMessageEvent,
        ) => func(event);
        ipcRenderer.on('plugins:web-server:ws-message', listener);
        return () => ipcRenderer.removeListener('plugins:web-server:ws-message', listener);
      },
      onClose: (func: (event: PluginWebSocketNativeCloseEvent) => void) => {
        const listener = (
          _event: Electron.IpcRendererEvent,
          event: PluginWebSocketNativeCloseEvent,
        ) => func(event);
        ipcRenderer.on('plugins:web-server:ws-close', listener);
        return () => ipcRenderer.removeListener('plugins:web-server:ws-close', listener);
      },
      onError: (func: (event: PluginWebSocketNativeErrorEvent) => void) => {
        const listener = (
          _event: Electron.IpcRendererEvent,
          event: PluginWebSocketNativeErrorEvent,
        ) => func(event);
        ipcRenderer.on('plugins:web-server:ws-error', listener);
        return () => ipcRenderer.removeListener('plugins:web-server:ws-error', listener);
      },
    },
    sqlite: {
      open: (pluginId: string, options?: PluginSqliteOpenOptions) =>
        invokeWithPlainPayload<PluginSqliteOpenResult>('plugins:sqlite:open', pluginId, options),
      exec: (pluginId: string, databaseId: string, sql: string) =>
        ipcRenderer.invoke(
          'plugins:sqlite:exec',
          pluginId,
          databaseId,
          sql,
        ) as Promise<PluginSqliteExecResult>,
      run: (pluginId: string, databaseId: string, sql: string, params?: PluginSqliteParams) =>
        invokeWithPlainPayload<PluginSqliteRunResult>(
          'plugins:sqlite:run',
          pluginId,
          databaseId,
          sql,
          params,
        ),
      all: (
        pluginId: string,
        databaseId: string,
        sql: string,
        params?: PluginSqliteParams,
        options?: PluginSqliteQueryOptions,
      ) =>
        invokeWithPlainPayload<PluginSqliteQueryResult>(
          'plugins:sqlite:all',
          pluginId,
          databaseId,
          sql,
          params,
          options,
        ),
      get: (pluginId: string, databaseId: string, sql: string, params?: PluginSqliteParams) =>
        invokeWithPlainPayload<PluginSqliteQueryResult>(
          'plugins:sqlite:get',
          pluginId,
          databaseId,
          sql,
          params,
        ),
      transaction: (pluginId: string, databaseId: string, statements: PluginSqliteStatement[]) =>
        invokeWithPlainPayload<PluginSqliteExecResult>(
          'plugins:sqlite:transaction',
          pluginId,
          databaseId,
          statements,
        ),
      close: (pluginId: string, databaseId: string) =>
        ipcRenderer.invoke(
          'plugins:sqlite:close',
          pluginId,
          databaseId,
        ) as Promise<PluginSqliteCloseResult>,
      list: (pluginId: string) =>
        ipcRenderer.invoke('plugins:sqlite:list', pluginId) as Promise<PluginSqliteListResult>,
      delete: (pluginId: string, name?: string) =>
        ipcRenderer.invoke(
          'plugins:sqlite:delete',
          pluginId,
          name,
        ) as Promise<PluginSqliteDeleteResult>,
      // 监听任意窗口里本插件数据库的写入：插件可据此在自己的多个窗口之间同步状态。
      onChanged: (listener: (event: PluginSqliteChangedEvent) => void) => {
        const wrapped = (_event: Electron.IpcRendererEvent, payload: PluginSqliteChangedEvent) => {
          if (!payload || typeof payload !== 'object') return;
          listener({
            pluginId: String(payload.pluginId || ''),
            databaseId: String(payload.databaseId || ''),
          });
        };
        ipcRenderer.on('plugins:sqlite:changed', wrapped);
        return () => ipcRenderer.removeListener('plugins:sqlite:changed', wrapped);
      },
    },
    storage: {
      get: <T = unknown>(pluginId: string, key: string) =>
        ipcRenderer.invoke('plugins:data:get', pluginId, key) as Promise<T | null>,
      set: (pluginId: string, key: string, value: unknown) =>
        invokeWithPlainPayload('plugins:data:set', pluginId, key, value),
      delete: (pluginId: string, key: string) =>
        ipcRenderer.invoke('plugins:data:delete', pluginId, key),
    },
  },
  storage: {
    getPlaybackSnapshot: () =>
      ipcRenderer.invoke('storage:playback:get-snapshot') as Promise<StoragePlaybackSnapshot>,
    getPlaybackQueue: (payload: StorageQueueIdPayload) =>
      invokeWithPlainPayload(
        'storage:playback:get-queue',
        payload,
      ) as Promise<StoragePlaybackQueueState | null>,
    replacePlaybackQueue: (payload: StorageReplaceQueuePayload) =>
      invokeWithPlainPayload(
        'storage:playback:replace-queue',
        payload,
      ) as Promise<StorageResetResult>,
    appendPlaybackQueueItems: (payload: StorageAppendQueueItemsPayload) =>
      invokeWithPlainPayload(
        'storage:playback:append-items',
        payload,
      ) as Promise<StorageResetResult>,
    updatePlaybackQueueMeta: (payload: StorageUpdateQueueMetaPayload) =>
      invokeWithPlainPayload(
        'storage:playback:update-queue-meta',
        payload,
      ) as Promise<StorageResetResult>,
    clearPlaybackQueue: (payload: StorageUpdateQueueMetaPayload) =>
      invokeWithPlainPayload(
        'storage:playback:clear-queue',
        payload,
      ) as Promise<StorageResetResult>,
    removePlaybackQueue: (payload: StorageQueueIdPayload) =>
      invokeWithPlainPayload(
        'storage:playback:remove-queue',
        payload,
      ) as Promise<StoragePlaybackSnapshot>,
    removePlaybackQueueItem: (payload: StorageRemoveQueueItemPayload) =>
      invokeWithPlainPayload(
        'storage:playback:remove-item',
        payload,
      ) as Promise<StorageResetResult>,
    reorderPlaybackQueueItems: (payload: StorageReorderQueueItemsPayload) =>
      invokeWithPlainPayload(
        'storage:playback:reorder-items',
        payload,
      ) as Promise<StorageResetResult>,
    setQueueCurrentTrack: (payload: StorageSetQueueCurrentTrackPayload) =>
      invokeWithPlainPayload(
        'storage:playback:set-current-track',
        payload,
      ) as Promise<StorageResetResult>,
    setActiveQueue: (queueId: string) =>
      ipcRenderer.invoke(
        'storage:playback:set-active-queue',
        queueId,
      ) as Promise<StorageResetResult>,
    getHistoryEntries: (payload?: StorageHistoryGetEntriesPayload) =>
      invokeWithPlainPayload<StorageHistoryEntry[]>('storage:history:get-entries', payload ?? {}),
    getHistoryGroupKeys: (payload: StorageHistoryFindGroupKeysPayload) =>
      invokeWithPlainPayload<StorageHistoryGroupKeyItem[]>(
        'storage:history:find-group-keys',
        payload,
      ),
    recordHistoryPlay: (payload: StorageHistoryRecordPlayPayload) =>
      invokeWithPlainPayload<StorageHistoryEntry | null>('storage:history:record-play', payload),
    addHistoryListenTime: (payload: StorageHistoryAddListenTimePayload) =>
      invokeWithPlainPayload<StorageHistoryAddListenTimeResult>(
        'storage:history:add-listen-time',
        payload,
      ),
    getHistoryListenTotal: (payload?: StorageHistoryAccountPayload) =>
      invokeWithPlainPayload<StorageHistoryListenTotalResult>(
        'storage:history:get-listen-total',
        payload ?? {},
      ),
    removeHistoryEntries: (payload: StorageHistoryRemoveEntriesPayload) =>
      invokeWithPlainPayload<StorageResetResult>('storage:history:remove-entries', payload),
    clearHistory: (payload?: StorageHistoryAccountPayload) =>
      invokeWithPlainPayload<StorageResetResult>('storage:history:clear', payload ?? {}),
    adoptHistoryLegacy: (payload: StorageHistoryAccountPayload) =>
      invokeWithPlainPayload<StorageResetResult>('storage:history:adopt-legacy', payload),
    getKv: <T = unknown>(key: string) =>
      ipcRenderer.invoke('storage:kv:get', key) as Promise<T | null>,
    setKv: (key: string, value: unknown) =>
      invokeWithPlainPayload<StorageResetResult>('storage:kv:set', key, value),
    deleteKv: (key: string) =>
      ipcRenderer.invoke('storage:kv:delete', key) as Promise<StorageResetResult>,
    resetAll: () => ipcRenderer.invoke('storage:reset-all') as Promise<StorageResetResult>,
  },
  mediaControls: {
    updateMetadata: (payload: {
      title: string;
      artist: string;
      album: string;
      coverUrl?: string;
      durationMs?: number;
    }) => invokeWithPlainPayload('media-control:update-metadata', payload),
    updateState: (payload: { status: string; playbackRate: number }) =>
      invokeWithPlainPayload('media-control:update-state', payload),
    updateTimeline: (payload: {
      currentTimeMs: number;
      totalTimeMs: number;
      isPlaying: boolean;
      playbackRate: number;
    }) => invokeWithPlainPayload('media-control:update-timeline', payload),
    updateSkipIntervals: (payload: { forwardMs: number; backwardMs: number }) =>
      invokeWithPlainPayload('media-control:update-skip-intervals', payload),
    available: () => ipcRenderer.invoke('media-control:available') as Promise<boolean>,
    onEvent: (func: (event: { type: string; positionMs?: number; offsetMs?: number }) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: { type: string; positionMs?: number; offsetMs?: number },
      ) => func(data);
      ipcRenderer.on('media-control:event', listener);
      return () => ipcRenderer.removeListener('media-control:event', listener);
    },
  },
  output: {
    listTargets: () => ipcRenderer.invoke('output:list-targets'),
    refresh: () => ipcRenderer.invoke('output:refresh'),
    connect: (
      targetId: string,
      pin?: string,
      initialMedia?: { url: string; mime?: string; durationMs?: number },
    ) => ipcRenderer.invoke('output:connect', targetId, pin, initialMedia),
    disconnect: () => ipcRenderer.invoke('output:disconnect'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('output:set-enabled', enabled),
    setBrowsing: (open: boolean) => ipcRenderer.invoke('output:set-browsing', open),
    setTrackMeta: (meta: {
      title?: string;
      artist?: string;
      album?: string;
      artwork?: string;
      durationMs?: number;
      mime?: string;
      headers?: Record<string, string>;
    }) => ipcRenderer.invoke('output:set-track-meta', meta),
    getSession: () => ipcRenderer.invoke('output:get-session'),
    clearRecords: () => ipcRenderer.invoke('output:clear-records'),
    xiaomiAuthStatus: () => ipcRenderer.invoke('output:xiaomi-auth-status'),
    xiaomiQrStart: () => ipcRenderer.invoke('output:xiaomi-qr-start'),
    xiaomiQrPoll: (sessionId: string) => ipcRenderer.invoke('output:xiaomi-qr-poll', sessionId),
    xiaomiQrCancel: (sessionId: string) => ipcRenderer.invoke('output:xiaomi-qr-cancel', sessionId),
    xiaomiLoginPassToken: (payload: { userId?: string; passToken: string }) =>
      ipcRenderer.invoke('output:xiaomi-login-pass-token', payload),
    xiaomiLogout: () => ipcRenderer.invoke('output:xiaomi-logout'),
    xiaomiGetPrefs: () => ipcRenderer.invoke('output:xiaomi-get-prefs'),
    xiaomiSetPrefs: (prefs: {
      forceUrlApi?: boolean;
      lightUp?: boolean;
      deliveryMode?: 'auto' | 'direct' | 'relay';
    }) => ipcRenderer.invoke('output:xiaomi-set-prefs', prefs),
    onEvent: (func: (event: { type: string; payload?: unknown }) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: { type: string; payload?: unknown },
      ) => func(data);
      ipcRenderer.on('output:event', listener);
      return () => ipcRenderer.removeListener('output:event', listener);
    },
  },
});

// 主窗口首屏在 Vue 和异步设置恢复之前使用已保存的主题。
const initialThemeArgument = process.argv.find((arg) => arg.startsWith('--echo-initial-dark='));
if (initialThemeArgument) {
  contextBridge.exposeInMainWorld('echoInitialDark', initialThemeArgument.endsWith('=true'));
}

const initialBackgroundArgument = process.argv.find((arg) =>
  arg.startsWith('--echo-window-background='),
);
if (initialBackgroundArgument) {
  contextBridge.exposeInMainWorld(
    'echoWindowBackground',
    JSON.parse(initialBackgroundArgument.slice('--echo-window-background='.length)),
  );
}

// Native titlebar geometry is expressed in DIPs while DOM layout uses zoomed CSS pixels.
const macTitlebar = typeof process !== 'undefined' && process.platform === 'darwin';
let nativeFullscreen = false;
// Transparent Windows windows keep drawing the native caption buttons while fullscreen.
let fullscreenKeepsNativeControls = false;
const controlsOverlay = (
  navigator as Navigator & {
    windowControlsOverlay?: EventTarget & { visible: boolean; getTitlebarAreaRect(): DOMRect };
  }
).windowControlsOverlay;
let lastTitlebarArea: { x: number; width: number } | null = null;
const syncWindowZoomGeometry = () => {
  const root = document.documentElement;
  if (!root) return;
  const factor = webFrame.getZoomFactor();
  root.style.setProperty('--window-zoom-factor', String(factor));
  // Electron can briefly report an empty WCO rectangle while the transparent
  // window is being recomposed. Keep the last valid safe area for that frame so
  // the app's right-side actions cannot move underneath the native close button.
  const overlayVisible = controlsOverlay?.visible === true;
  const nativeControlsHidden = nativeFullscreen && !fullscreenKeepsNativeControls;
  const reportedRect =
    !nativeControlsHidden && overlayVisible ? controlsOverlay.getTitlebarAreaRect() : null;
  if (reportedRect && reportedRect.width > 0 && Number.isFinite(reportedRect.x)) {
    lastTitlebarArea = { x: reportedRect.x, width: reportedRect.width };
  }
  // Fullscreen returns an empty rectangle; never reserve an entire viewport for it.
  const fullscreen = nativeControlsHidden || Boolean(document.fullscreenElement);
  const rect =
    !fullscreen && overlayVisible
      ? reportedRect && reportedRect.width > 0
        ? reportedRect
        : lastTitlebarArea
      : null;
  const inset = rect && rect.width > 0 ? Math.max(0, window.innerWidth - rect.x - rect.width) : 0;
  // macOS keeps the 14/14 traffic-light anchor aligned with the collapsed sidebar.
  // Reserve its 80x46 DIP strip centrally; WCO may report a wider safe area.
  const leftInset = Math.max(
    rect && rect.width > 0 ? Math.max(0, rect.x) : 0,
    macTitlebar && !fullscreen ? 80 / factor : 0,
  );
  root.style.setProperty('--window-controls-inset', `${inset}px`);
  root.style.setProperty('--window-controls-left-inset', `${leftInset}px`);
  root.style.setProperty(
    '--window-controls-left-height',
    leftInset > 0 ? (macTitlebar ? `${46 / factor}px` : `max(46px, ${35 / factor}px)`) : '0px',
  );
};
ipcRenderer.on(
  'window:fullscreen-changed',
  (_event, fullscreen: boolean, details?: { nativeControls?: boolean }) => {
    nativeFullscreen = fullscreen;
    fullscreenKeepsNativeControls = details?.nativeControls === true;
    syncWindowZoomGeometry();
  },
);
ipcRenderer.on('window:exit-html-fullscreen', () => {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
});
document.addEventListener('fullscreenchange', () => {
  syncWindowZoomGeometry();
  // Native window and HTML fullscreen notifications may precede WCO layout updates.
  requestAnimationFrame(syncWindowZoomGeometry);
});
ipcRenderer.on('window:zoom-changed', syncWindowZoomGeometry);
// setTitleBarOverlay() and transparent-window composition update asynchronously
// on Linux. Re-read the WCO safe area after the background preference changes.
ipcRenderer.on('window-background:changed', () => {
  syncWindowZoomGeometry();
  window.requestAnimationFrame(syncWindowZoomGeometry);
});
let syncGeometryFrame = 0;
// 拖拽缩放期间 resize/geometrychange 每帧触发，rAF 合帧避免每帧重复
// 读取 WCO 矩形并写 CSS 变量（读写交错会造成布局抖动）
const scheduleWindowZoomGeometrySync = () => {
  if (syncGeometryFrame) return;
  syncGeometryFrame = requestAnimationFrame(() => {
    syncGeometryFrame = 0;
    syncWindowZoomGeometry();
  });
};
controlsOverlay?.addEventListener('geometrychange', scheduleWindowZoomGeometrySync);
window.addEventListener('resize', scheduleWindowZoomGeometrySync);
window.addEventListener('DOMContentLoaded', syncWindowZoomGeometry, { once: true });
