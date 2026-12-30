import type { AudioLaneOptions } from '../shared/audio';
import type {
  PluginResourcesNativeApi,
  PluginResourceResult,
  PluginFileGrantGroup,
  PluginGrantManagementAction,
} from '../shared/pluginFiles';
import type { ApiServerStatus } from '../shared/apiServer';
import type { PluginTcpNativeApi } from '../shared/pluginTcp';
import type { TouchpadFrame, TouchpadStatus, TouchpadSubscriptionHandle } from '../shared/touchpad';
import type {
  AppInfoResult,
  StartupNetworkStatus,
  UpdateDownloadResult,
  UpdateInstallResult,
  UpdateState,
} from '../shared/app';
import type { PlayMode } from '../shared/playback';
import type { PlayerRuntimeSession, PlayerSessionRestore } from '../shared/playerSession';
import type { TrackTransitionPlaybackInfo } from '../shared/trackTransition';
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
import type {
  NowPlayingCommand,
  NowPlayingSnapshot,
  NowPlayingSnapshotPatch,
} from '../shared/nowPlaying';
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
  AudioSpectrumSubscriptionHandle,
} from '../shared/audioSpectrum';
import type { LogSettings } from '../shared/logging';
import type { NetworkSettingsState, NetworkSettingsUpdateRequest } from '../shared/network';
import type { NetworkIdentityPermissionState } from '../shared/domainAffinity';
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
import type { DspProviderInspection } from '../shared/audio';
import type { ResolvePlaylistRequest, ResolvePlaylistResponse } from '../shared/external';
import type {
  RecognizeCaptureRequest,
  RecognizeCaptureStatus,
  RecognizeInputDevice,
} from '../shared/recognize';
import type { ShareCaptureRect, ShareTarget } from '../shared/share';
import type { DiagnosticsMemorySnapshot } from '../shared/diagnostics';
import type {
  CloudPickFilesResult,
  CloudPickMode,
  CloudUploadCheckFileResult,
  CloudUploadFileSnapshot,
  CloudUploadReadPartResult,
  CloudUploadScanResult,
} from '../shared/cloud';
import type { OpenccProfile } from '../shared/opencc';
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

type PlayerPacketCacheStats = {
  forwardBytes: number;
  backBytes: number;
  totalBytes: number;
  forwardSecs?: number;
  seekableRanges: Array<{ startSecs: number; endSecs: number }>;
  eof: boolean;
  pendingSeek: boolean;
  hasError: boolean;
};

type PlayerAudioOutputStats = {
  backend: string;
  sampleRate: number;
  engineSampleRate: number;
  channels: number;
  format: string;
  bufferMode: string;
  bufferFrames: number;
  bufferSecs: number;
  requestedBufferSecs?: number;
  deviceBufferSecs?: number;
  softwareBufferSecs?: number;
  aoBufferTargetSecs?: number;
  aoBufferCapacitySecs?: number;
  aoRequestFrames?: number;
  delaySecs: number;
  underruns: number;
};

type PlayerAoState = {
  paused?: boolean;
  reason?: string;
  bufferingState?: number;
  bufferedSecs?: number;
  targetSecs?: number;
  trackSeq?: number;
  generation?: number;
};

type PlayerStateChangePayload = {
  playing?: boolean;
  paused?: boolean;
  timePos?: number;
  trackSeq?: number;
  generation?: number;
  sampledAt?: number;
};

type PlayerTimeUpdatePayload = {
  time?: number;
  trackSeq?: number;
  generation?: number;
  sampledAt?: number;
};

type PlayerSeekStatePayload = {
  active: boolean;
  time?: number;
  trackSeq?: number;
  generation?: number;
};

type PlayerCoreStateChangePayload = {
  state?: string;
  reason?: string;
  trackSeq?: number;
  generation?: number;
};

export interface IElectronAPI {
  platform: string;
  isWayland?: boolean;
  notifyPageMounted: () => void;
  ipcRenderer: {
    send: (channel: string, ...args: unknown[]) => void;
    invoke: (channel: string, ...args: unknown[]) => Promise<any>;
    on: (channel: string, func: (...args: unknown[]) => void) => void;
    off: (channel: string, func: (...args: unknown[]) => void) => void;
  };
  shortcuts: {
    register: (payload: ShortcutRegistrationRequest) => Promise<ShortcutRegistrationResult>;
    refresh: () => Promise<ShortcutRegistrationResult>;
    setLocalEditableActive: (active: boolean) => Promise<void>;
    registerPluginGlobal: (
      payload: PluginGlobalShortcutRegistrationPayload,
    ) => Promise<PluginGlobalShortcutRegistrationResult>;
    unregisterPluginGlobal: (
      payload: Pick<PluginGlobalShortcutRegistrationPayload, 'pluginId' | 'registrationId'>,
    ) => Promise<boolean>;
    onTrigger: (func: (command: string) => void) => () => void;
    onPluginGlobalTrigger: (
      func: (payload: PluginGlobalShortcutTriggerPayload) => void,
    ) => () => void;
  };
  windowControl: (action: 'minimize' | 'maximize' | 'close' | 'fullscreen') => void;
  appInfo: {
    get: () => Promise<AppInfoResult>;
    getChangelog: () => Promise<string>;
    relaunch: () => Promise<boolean>;
    onOpenSettings: (func: (section?: string) => void) => () => void;
    getStartupNetworkStatus: () => Promise<StartupNetworkStatus>;
  };
  share?: {
    copy: (text: string) => Promise<boolean>;
    readClipboard: () => Promise<string>;
    copyImageToClipboard: (dataUrl: string) => Promise<boolean>;
    copyImageUrlToClipboard: (url: string) => Promise<boolean>;
    copyCommentContentToClipboard: (payload: {
      text: string;
      imageUrl: string;
    }) => Promise<boolean>;
    captureRectToClipboard: (rect: ShareCaptureRect) => Promise<boolean>;
    onOpen: (func: (target: ShareTarget) => void) => () => void;
  };
  fonts: {
    getAll: () => Promise<string[]>;
  };
  opencc: {
    convertBatch: (texts: string[], profile: OpenccProfile) => Promise<string[]>;
  };
  audioEffects: {
    importImpulseResponse: () => Promise<ImportImpulseResponseResult>;
    downloadCommunityAudioEffect: (
      payload: DownloadCommunityAudioEffectRequest,
    ) => Promise<DownloadCommunityAudioEffectResult>;
    resolveCommunityEffectDuration: (
      payload: ResolveCommunityEffectDurationRequest,
    ) => Promise<ResolveCommunityEffectDurationResult>;
    deleteAudioEffect: (filePath: string) => Promise<boolean>;
    reconcileAudioEffects: (files: SpatialAudioEffectEntry[]) => Promise<SpatialAudioEffectEntry[]>;
  };
  updater: {
    download: () => void;
    cancelDownload: () => void;
    install: (silent?: boolean) => Promise<UpdateInstallResult>;
    getState: () => Promise<UpdateState>;
    onDownloadStatus: (func: (result: UpdateDownloadResult) => void) => () => void;
  };
  apiServer: {
    start: () => Promise<{ success: boolean; error?: string }>;
    status: () => Promise<ApiServerStatus>;
    identity: () => Promise<{ guid: string; mac: string; serverDev: string; mid: string }>;
  };
  diagnostics?: {
    getMemory: (label?: string) => Promise<DiagnosticsMemorySnapshot>;
  };
  api: {
    request: (config: {
      method: string;
      url: string;
      params?: Record<string, any>;
      data?: any;
      headers?: Record<string, string>;
      /** 可选：传入后可通过 api.cancel(requestId) 中止本次在途请求 */
      requestId?: string;
    }) => Promise<{
      status: number;
      body: any;
      cookie?: string[];
      headers?: Record<string, string>;
    }>;
    cancel: (requestId: string) => Promise<{ ok: boolean }>;
  };
  cloud: {
    pickUploadFiles: (mode: CloudPickMode, multi?: boolean) => Promise<CloudPickFilesResult>;
    scanUploadFiles: (
      paths: string[],
      folder: boolean,
      manual: boolean,
      jobId: string,
    ) => Promise<CloudUploadScanResult>;
    cancelUploadScan: (jobId: string) => Promise<{ ok: boolean }>;
    readUploadPart: (
      request: CloudUploadFileSnapshot & { part: number },
    ) => Promise<CloudUploadReadPartResult>;
    checkUploadFile: (request: CloudUploadFileSnapshot) => Promise<CloudUploadCheckFileResult>;
  };
  tray: {
    syncPlayback: (payload: {
      isPlaying?: boolean;
      playMode?: PlayMode;
      volume?: number;
      trackTitle?: string;
      trackArtist?: string;
    }) => void;
    onSetPlayMode: (func: (playMode: PlayMode) => void) => () => void;
  };
  power: {
    executeSleepTimerAction: (
      action: Exclude<SleepTimerAction, 'pause'>,
    ) => Promise<SleepTimerActionResult>;
    onResume: (func: () => void) => () => void;
  };
  desktopLyric: {
    getSnapshot: () => Promise<DesktopLyricSnapshot>;
    getSessionNonce: () => Promise<string | null>;
    getWindow: () => Promise<{ x: number; y: number; width: number; height: number }>;
    getHover: () => Promise<boolean>;
    show: () => Promise<DesktopLyricSnapshot>;
    hide: () => Promise<DesktopLyricSnapshot>;
    toggleLock: () => Promise<DesktopLyricSnapshot>;
    updateSettings: (payload: Partial<DesktopLyricSettings>) => Promise<DesktopLyricSnapshot>;
    updateWindow: (
      payload: DesktopLyricWindowBoundsUpdate,
    ) => Promise<{ x: number; y: number; width: number; height: number }>;
    startDrag: (sessionId: string) => Promise<boolean>;
    move: (sessionId: string, x: number, y: number) => void;
    startResize: (sessionId: string) => Promise<boolean>;
    resize: (sessionId: string, payload: Required<DesktopLyricWindowBoundsUpdate>) => void;
    endDrag: (
      sessionId: string,
    ) => Promise<{ x: number; y: number; width: number; height: number } | null>;
    endResize: (
      sessionId: string,
    ) => Promise<{ x: number; y: number; width: number; height: number } | null>;
    cancelResize: (
      sessionId: string,
    ) => Promise<{ x: number; y: number; width: number; height: number } | null>;
    cancelDrag: (
      sessionId: string,
    ) => Promise<{ x: number; y: number; width: number; height: number } | null>;
    onCancelDrag: (
      func: (bounds: { x: number; y: number; width: number; height: number } | null) => void,
    ) => () => void;
    onCancelResize: (
      func: (bounds: { x: number; y: number; width: number; height: number } | null) => void,
    ) => () => void;
    syncSnapshot: (payload: DesktopLyricSnapshotPatch) => void;
    onSnapshot: (func: (snapshot: DesktopLyricSnapshotMessage) => void) => () => void;
    setIgnoreMouseEvents: (ignore: boolean) => void;
    setUnlockButtonBounds: (payload: DesktopLyricClientRect | null) => void;
    onHover: (func: (hovered: boolean) => void) => () => void;
    command: (command: DesktopLyricCommand) => void;
  };
  nowPlaying: {
    getSnapshot: () => Promise<NowPlayingSnapshot>;
    syncSnapshot: (payload: NowPlayingSnapshotPatch) => void;
    onSnapshot: (func: (snapshot: NowPlayingSnapshot) => void) => () => void;
    command: (command: NowPlayingCommand) => void;
    invokeCommand: (command: NowPlayingCommand) => Promise<boolean>;
    onCommand: (func: (command: NowPlayingCommand) => void) => () => void;
  };
  system: {
    getBootInfo: () => Promise<BootInfo>;
  };
  wallpaper: {
    getState: () => Promise<WallpaperState>;
    setEnabled: (enabled: boolean) => Promise<WallpaperState>;
    setSettings: (settings: Partial<WallpaperSettings>) => Promise<WallpaperState>;
    reportPluginFrameSupport: (supported: boolean) => Promise<null>;
    onStateChange: (callback: (state: WallpaperState) => void) => () => void;
  };
  taskbarLyric: {
    getState: () => Promise<TaskbarLyricState>;
    setEnabled: (enabled: boolean) => Promise<TaskbarLyricState>;
    setSettings: (settings: Partial<TaskbarLyricSettings>) => Promise<TaskbarLyricState>;
    setContentWidth: (width: number, align?: 'start' | 'center', left?: number) => void;
    setBlank: (blank: boolean) => void;
    showMain: () => void;
    onStateChange: (callback: (state: TaskbarLyricState) => void) => () => void;
  };
  miniPlayer: {
    getSnapshot: () => Promise<MiniPlayerSnapshot>;
    show: () => Promise<MiniPlayerSnapshot>;
    hide: () => Promise<MiniPlayerSnapshot>;
    toggle: () => Promise<MiniPlayerSnapshot>;
    syncSnapshot: (payload: MiniPlayerSnapshotPatch) => void;
    setExpanded: (expanded: boolean) => Promise<MiniPlayerSnapshot>;
    setAlwaysOnTop: (alwaysOnTop: boolean) => Promise<MiniPlayerSnapshot>;
    getBounds: () => Promise<{ x: number; y: number; width: number; height: number }>;
    startDrag: (sessionId: string) => Promise<boolean>;
    move: (sessionId: string, x: number, y: number) => void;
    endDrag: (
      sessionId: string,
    ) => Promise<{ x: number; y: number; width: number; height: number } | null>;
    cancelDrag: (
      sessionId: string,
    ) => Promise<{ x: number; y: number; width: number; height: number } | null>;
    applyExpandBounds: () => Promise<MiniPlayerSnapshot>;
    onSnapshot: (func: (snapshot: MiniPlayerSnapshot) => void) => () => void;
    command: (command: MiniPlayerCommand) => void;
    onCommand: (func: (command: MiniPlayerCommand) => void) => () => void;
    notifyLyricVisibility?: (visible: boolean) => void;
    onLyricVisibility?: (func: (visible: boolean) => void) => () => void;
  };
  log: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
    debug: (...args: unknown[]) => void;
    verbose: (...args: unknown[]) => void;
  };
  logging?: {
    get: () => Promise<LogSettings>;
    update: (settings: Partial<LogSettings>) => Promise<LogSettings>;
  };
  network?: {
    getIdentity: () => Promise<string | null>;
    getIdentityPermission?: () => Promise<NetworkIdentityPermissionState>;
    requestIdentityPermission?: () => Promise<NetworkIdentityPermissionState>;
    openIdentityPermissionSettings?: () => Promise<boolean>;
    get: () => Promise<NetworkSettingsState>;
    update: (request: NetworkSettingsUpdateRequest) => Promise<NetworkSettingsState>;
  };
  settingsBackup: {
    export: (request: SettingsBackupExportRequest) => Promise<SettingsBackupExportResult>;
    inspect: () => Promise<SettingsBackupInspectResult>;
    import: (request: SettingsBackupImportRequest) => Promise<SettingsBackupImportResult>;
  };
  audioSpectrum?: {
    getStatus: () => Promise<AudioSpectrumStatus>;
    getSnapshot: () => Promise<AudioSpectrumFrame | null>;
    subscribe: (
      options: AudioSpectrumOptions,
      func: (frame: AudioSpectrumFrame) => void,
      metadata?: { pluginId?: string },
    ) => AudioSpectrumSubscriptionHandle;
  };
  recognize: {
    listInputDevices: () => Promise<RecognizeInputDevice[]>;
    startAudioCapture: (request: RecognizeCaptureRequest) => Promise<RecognizeCaptureStatus>;
    stopAudioCapture: () => Promise<Uint8Array>;
    cancelAudioCapture: () => Promise<void>;
  };
  external: {
    resolvePlaylist: (req: ResolvePlaylistRequest) => Promise<ResolvePlaylistResponse>;
  };
  plugins?: {
    list: () => Promise<PluginListResult>;
    touchpad: {
      getStatus: (pluginId: string) => Promise<TouchpadStatus>;
      subscribe: (
        pluginId: string,
        func: (frame: TouchpadFrame) => void,
      ) => TouchpadSubscriptionHandle;
    };
    backups: {
      create: (
        pluginId: string,
        options?: PluginBackupScopeOptions,
        settingsData?: Record<string, unknown>,
      ) => Promise<PluginBackupCreateResult>;
      inspect: (
        pluginId: string,
        data: ArrayBuffer | ArrayBufferView,
      ) => Promise<PluginBackupInspectResult>;
      restore: (
        pluginId: string,
        token: string,
        options?: PluginBackupScopeOptions,
      ) => Promise<PluginBackupRestoreResult>;
    };
    getDirectory: () => Promise<string>;
    openDirectory: () => Promise<string>;
    getDroppedFilePaths: (files: File[]) => string[];
    marketplace: {
      listSources: () => Promise<PluginMarketplaceSourceListResult>;
      addSource: (
        input: PluginMarketplaceSourceInput,
        options?: PluginMarketplaceRequestOptions,
      ) => Promise<PluginMarketplaceSourceMutationResult>;
      patchSource: (
        sourceId: string,
        patch: PluginMarketplaceSourcePatch,
      ) => Promise<PluginMarketplaceSourceMutationResult>;
      removeSource: (sourceId: string) => Promise<PluginMarketplaceRemoveSourceResult>;
      list: (options?: PluginMarketplaceRequestOptions) => Promise<PluginMarketplaceListResult>;
      install: (
        sourceId: string,
        pluginId: string,
        options?: PluginMarketplaceInstallOptions,
      ) => Promise<PluginMarketplaceInstallResult>;
    };
    reloadRuntimes: () => Promise<void>;
    icons: {
      refresh: () => Promise<PluginAppIconRefreshResult>;
      restoreDefaultDesktopIcon: () => Promise<PluginRestoreIconResult>;
      restoreDefaultTaskbarIcon: () => Promise<PluginRestoreIconResult>;
      setRuntimeWindowIcon: (iconPath: string) => Promise<PluginRestoreIconResult>;
      restoreDefaultWindowIcon: () => Promise<PluginRestoreIconResult>;
    };
    resources: PluginResourcesNativeApi;
    manageGrants: (
      pluginId?: string,
      grantId?: string,
      action?: PluginGrantManagementAction,
    ) => Promise<PluginResourceResult<PluginFileGrantGroup[]>>;
    onRuntimeReloadRequested: (func: () => void) => () => void;
    setEnabled: (pluginId: string, enabled: boolean) => Promise<PluginSetEnabledResult>;
    setSafeMode: (enabled: boolean) => Promise<PluginSetSafeModeResult>;
    installLocal: (
      paths: string[],
      options?: PluginLocalInstallOptions,
    ) => Promise<PluginLocalInstallResult>;
    installDspEngine: (
      pluginId: string,
      relativePath: string,
      sha256: string,
    ) => Promise<PluginInstalledDspEngine>;
    getUninstallEngines: (pluginId: string) => Promise<PluginUninstallDspEngines>;
    uninstall: (
      pluginId: string,
      options?: PluginUninstallOptions,
    ) => Promise<PluginUninstallResult>;
    markStartup: (pluginIds: string[]) => Promise<PluginReportFailureResult>;
    clearStartup: () => Promise<PluginReportFailureResult>;
    setActiveSession: (pluginIds: string[]) => Promise<PluginReportFailureResult>;
    reportFailure: (
      failure: Omit<PluginFailureRecord, 'createdAt'> & {
        createdAt?: number;
        safeMode?: boolean;
      },
    ) => Promise<PluginReportFailureResult>;
    clearFailure: (pluginId?: string) => Promise<PluginReportFailureResult>;
    readAsset: (pluginId: string, asset: 'main' | 'style') => Promise<PluginAssetSourceResult>;
    windows: {
      show: (
        pluginId: string,
        windowId: string,
        options?: PluginWindowShowOptions,
      ) => Promise<PluginWindowResult>;
      hide: (pluginId: string, windowId: string) => Promise<PluginWindowResult>;
      close: (pluginId: string, windowId: string) => Promise<PluginWindowResult>;
      move: (
        pluginId: string,
        windowId: string,
        bounds: Partial<PluginWindowBounds>,
      ) => Promise<PluginWindowResult>;
      startDrag: (pluginId: string, windowId: string, sessionId: string) => Promise<boolean>;
      dragMove: (
        pluginId: string,
        windowId: string,
        sessionId: string,
        x: number,
        y: number,
      ) => void;
      endDrag: (pluginId: string, windowId: string, sessionId: string) => Promise<unknown>;
      cancelDrag: (pluginId: string, windowId: string, sessionId: string) => Promise<unknown>;
      startResize: (pluginId: string, windowId: string, sessionId: string) => Promise<boolean>;
      resize: (
        pluginId: string,
        windowId: string,
        sessionId: string,
        bounds: PluginWindowBounds,
      ) => void;
      endResize: (pluginId: string, windowId: string, sessionId: string) => Promise<unknown>;
      cancelResize: (pluginId: string, windowId: string, sessionId: string) => Promise<unknown>;
      onCancelInteraction: (listener: (bounds?: PluginWindowBounds) => void) => () => void;
      getBounds: (pluginId: string, windowId: string) => Promise<PluginWindowResult>;
      setIgnoreMouseEvents: (
        pluginId: string,
        windowId: string,
        ignore: boolean,
      ) => Promise<PluginWindowResult>;
      showOnTop: (
        pluginId: string,
        windowId: string,
        options?: PluginShowOnTopOptions,
      ) => Promise<PluginWindowResult>;
      getContext: (pluginId: string, windowId: string) => Promise<PluginWindowContextResult>;
      readAsset: (
        pluginId: string,
        windowId: string,
        asset: 'main' | 'style',
      ) => Promise<PluginAssetSourceResult>;
    };
    host: {
      showOnTop: (
        target?: PluginHostWindowTarget,
        options?: PluginShowOnTopOptions,
      ) => Promise<PluginHostWindowResult>;
    };
    dialog: {
      selectDirectory: (options?: PluginOpenDialogOptions) => Promise<PluginDialogResult>;
      selectFiles: (options?: PluginOpenDialogOptions) => Promise<PluginDialogResult>;
    };
    fs: {
      listFiles: (
        pluginId: string,
        directoryPath: string,
        options?: PluginListFilesOptions,
      ) => Promise<PluginListFilesResult>;
      listImageFiles: (
        directoryPath: string,
        options?: PluginListImageFilesOptions,
      ) => Promise<PluginListImageFilesResult>;
      getFileUrl: (filePath: string) => Promise<PluginFileUrlResult>;
      readTextFile: (
        pluginId: string,
        filePath: string,
        options?: PluginReadTextFileOptions,
      ) => Promise<PluginReadTextFileResult>;
      readFileBytes: (
        pluginId: string,
        filePath: string,
        options?: PluginReadFileBytesOptions,
      ) => Promise<PluginReadFileBytesResult>;
      readAudioMetadata: (
        pluginId: string,
        filePath: string,
      ) => Promise<PluginReadAudioMetadataResult>;
      writeFile: (
        pluginId: string,
        filePath: string,
        data: PluginWriteFileData,
        options?: PluginWriteFileOptions,
      ) => Promise<PluginWriteFileResult>;
      deleteFile: (pluginId: string, filePath: string) => Promise<PluginDeleteFileResult>;
    };
    process: {
      launch: (
        pluginId: string,
        options: PluginProcessLaunchOptions,
      ) => Promise<PluginProcessLaunchResult>;
      terminate: (pluginId: string, pid: number) => Promise<PluginProcessTerminateResult>;
    };
    net: {
      tcp: PluginTcpNativeApi;
      request: (
        pluginId: string,
        requestId: string,
        options: PluginNetworkRequestOptions,
      ) => Promise<PluginNetworkResponse>;
      cancel: (pluginId: string, requestId: string) => Promise<boolean>;
    };
    webServer: {
      listen: (
        pluginId: string,
        options?: PluginWebServerListenOptions,
      ) => Promise<PluginWebServerListenResult>;
      status: (pluginId: string) => Promise<PluginWebServerStatusResult>;
      respond: (
        pluginId: string,
        payload: PluginWebServerResponsePayload,
      ) => Promise<{ ok: boolean; error?: string }>;
      close: (pluginId: string) => Promise<PluginWebServerCloseResult>;
      onRequest: (func: (request: PluginWebServerRequest) => void) => () => void;
      upgrade: (
        pluginId: string,
        payload: PluginWebSocketUpgradeResponse,
      ) => Promise<{ ok: boolean; error?: string }>;
      send: (
        pluginId: string,
        payload: PluginWebSocketSendPayload,
      ) => Promise<{ ok: boolean; error?: string }>;
      ping: (
        pluginId: string,
        payload: PluginWebSocketSendPayload,
      ) => Promise<{ ok: boolean; error?: string }>;
      closeSocket: (
        pluginId: string,
        payload: PluginWebSocketClosePayload,
      ) => Promise<{ ok: boolean; error?: string }>;
      onUpgrade: (func: (request: PluginWebSocketUpgradeRequest) => void) => () => void;
      onOpen: (func: (event: PluginWebSocketOpenEvent) => void) => () => void;
      onMessage: (func: (event: PluginWebSocketNativeMessageEvent) => void) => () => void;
      onClose: (func: (event: PluginWebSocketNativeCloseEvent) => void) => () => void;
      onError: (func: (event: PluginWebSocketNativeErrorEvent) => void) => () => void;
    };
    sqlite: {
      open: (
        pluginId: string,
        options?: PluginSqliteOpenOptions,
      ) => Promise<PluginSqliteOpenResult>;
      exec: (pluginId: string, databaseId: string, sql: string) => Promise<PluginSqliteExecResult>;
      run: (
        pluginId: string,
        databaseId: string,
        sql: string,
        params?: PluginSqliteParams,
      ) => Promise<PluginSqliteRunResult>;
      all: (
        pluginId: string,
        databaseId: string,
        sql: string,
        params?: PluginSqliteParams,
        options?: PluginSqliteQueryOptions,
      ) => Promise<PluginSqliteQueryResult>;
      get: (
        pluginId: string,
        databaseId: string,
        sql: string,
        params?: PluginSqliteParams,
      ) => Promise<PluginSqliteQueryResult>;
      transaction: (
        pluginId: string,
        databaseId: string,
        statements: PluginSqliteStatement[],
      ) => Promise<PluginSqliteExecResult>;
      close: (pluginId: string, databaseId: string) => Promise<PluginSqliteCloseResult>;
      list: (pluginId: string) => Promise<PluginSqliteListResult>;
      delete: (pluginId: string, name?: string) => Promise<PluginSqliteDeleteResult>;
      // 订阅任意窗口里本插件数据库的写入；返回退订函数。
      onChanged: (listener: (event: PluginSqliteChangedEvent) => void) => () => void;
    };
    storage: {
      get: <T = unknown>(pluginId: string, key: string) => Promise<T | null>;
      set: (pluginId: string, key: string, value: unknown) => Promise<{ ok: boolean }>;
      delete: (pluginId: string, key: string) => Promise<{ ok: boolean }>;
    };
  };
  storage?: {
    getPlaybackSnapshot: () => Promise<StoragePlaybackSnapshot>;
    getPlaybackQueue: (payload: StorageQueueIdPayload) => Promise<StoragePlaybackQueueState | null>;
    replacePlaybackQueue: (payload: StorageReplaceQueuePayload) => Promise<StorageResetResult>;
    appendPlaybackQueueItems: (
      payload: StorageAppendQueueItemsPayload,
    ) => Promise<StorageResetResult>;
    updatePlaybackQueueMeta: (
      payload: StorageUpdateQueueMetaPayload,
    ) => Promise<StorageResetResult>;
    clearPlaybackQueue: (payload: StorageUpdateQueueMetaPayload) => Promise<StorageResetResult>;
    removePlaybackQueue: (payload: StorageQueueIdPayload) => Promise<StoragePlaybackSnapshot>;
    removePlaybackQueueItem: (
      payload: StorageRemoveQueueItemPayload,
    ) => Promise<StorageResetResult>;
    reorderPlaybackQueueItems: (
      payload: StorageReorderQueueItemsPayload,
    ) => Promise<StorageResetResult>;
    setQueueCurrentTrack: (
      payload: StorageSetQueueCurrentTrackPayload,
    ) => Promise<StorageResetResult>;
    setActiveQueue: (queueId: string) => Promise<StorageResetResult>;
    getHistoryEntries: (
      payload?: StorageHistoryGetEntriesPayload,
    ) => Promise<StorageHistoryEntry[]>;
    getHistoryGroupKeys: (
      payload: StorageHistoryFindGroupKeysPayload,
    ) => Promise<StorageHistoryGroupKeyItem[]>;
    recordHistoryPlay: (
      payload: StorageHistoryRecordPlayPayload,
    ) => Promise<StorageHistoryEntry | null>;
    addHistoryListenTime: (
      payload: StorageHistoryAddListenTimePayload,
    ) => Promise<StorageHistoryAddListenTimeResult>;
    getHistoryListenTotal: (
      payload?: StorageHistoryAccountPayload,
    ) => Promise<StorageHistoryListenTotalResult>;
    removeHistoryEntries: (
      payload: StorageHistoryRemoveEntriesPayload,
    ) => Promise<StorageResetResult>;
    clearHistory: (payload?: StorageHistoryAccountPayload) => Promise<StorageResetResult>;
    adoptHistoryLegacy: (payload: StorageHistoryAccountPayload) => Promise<StorageResetResult>;
    getKv: <T = unknown>(key: string) => Promise<T | null>;
    setKv: (key: string, value: unknown) => Promise<StorageResetResult>;
    deleteKv: (key: string) => Promise<StorageResetResult>;
    resetAll: () => Promise<StorageResetResult>;
  };
  mediaControls: {
    updateMetadata: (payload: {
      title: string;
      artist: string;
      album: string;
      coverUrl?: string;
      durationMs?: number;
    }) => Promise<void>;
    updateState: (payload: { status: string; playbackRate: number }) => Promise<void>;
    updateTimeline: (payload: {
      currentTimeMs: number;
      totalTimeMs: number;
      isPlaying: boolean;
      playbackRate: number;
    }) => Promise<void>;
    updateSkipIntervals: (payload: { forwardMs: number; backwardMs: number }) => Promise<void>;
    available: () => Promise<boolean>;
    onEvent: (
      func: (event: { type: string; positionMs?: number; offsetMs?: number }) => void,
    ) => () => void;
  };
  output: {
    listTargets: () => Promise<
      Array<{
        targetId: string;
        protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
        displayName: string;
        location?: string;
        addresses?: string[];
        manufacturer?: string;
        manufacturerUrl?: string;
        modelName?: string;
        hardware?: string;
        modelDescription?: string;
        modelNumber?: string;
        modelUrl?: string;
        serialNumber?: string;
        udn?: string;
        upc?: string;
        presentationUrl?: string;
        note?: string;
        paired?: boolean;
      }>
    >;
    refresh: () => Promise<
      Array<{
        targetId: string;
        protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
        displayName: string;
        location?: string;
        addresses?: string[];
        manufacturer?: string;
        manufacturerUrl?: string;
        modelName?: string;
        hardware?: string;
        modelDescription?: string;
        modelNumber?: string;
        modelUrl?: string;
        serialNumber?: string;
        udn?: string;
        upc?: string;
        presentationUrl?: string;
        note?: string;
        paired?: boolean;
      }>
    >;
    connect: (
      targetId: string,
      pin?: string,
      initialMedia?: import('../shared/playbackOutput').OutputInitialMedia,
    ) => Promise<{ ok: boolean; error?: string }>;
    disconnect: () => Promise<{
      snapshot?: {
        protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
        targetId?: string | null;
        displayName: string;
        state: string;
        actualFormat: string | null;
      } | null;
      targets?: Array<{
        targetId: string;
        protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
        displayName: string;
        location?: string;
        addresses?: string[];
        manufacturer?: string;
        manufacturerUrl?: string;
        modelName?: string;
        hardware?: string;
        modelDescription?: string;
        modelNumber?: string;
        modelUrl?: string;
        serialNumber?: string;
        udn?: string;
        upc?: string;
        presentationUrl?: string;
        note?: string;
        paired?: boolean;
      }>;
      diagnostics?: string;
      searching?: boolean;
      xiaomiAuth?: import('../shared/xiaomiCast').XiaomiAuthStatus | null;
    }>;
    setEnabled: (enabled: boolean) => Promise<{
      snapshot?: {
        protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
        targetId?: string | null;
        displayName: string;
        state: string;
        actualFormat: string | null;
      } | null;
      diagnostics?: string;
      searching?: boolean;
      xiaomiAuth?: import('../shared/xiaomiCast').XiaomiAuthStatus | null;
    }>;
    setBrowsing: (open: boolean) => Promise<boolean>;
    setTrackMeta: (meta: {
      title?: string;
      artist?: string;
      album?: string;
      artwork?: string;
      durationMs?: number;
      mime?: string;
      headers?: Record<string, string>;
    }) => Promise<void>;
    getSession: () => Promise<{
      snapshot?: {
        protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
        targetId?: string | null;
        displayName: string;
        state: string;
        actualFormat: string | null;
        capabilities?: {
          dsp?: boolean;
          relayed?: boolean;
          seek?: 'by-time' | 'by-relative' | 'none';
        };
      } | null;
      targets?: Array<{
        targetId: string;
        protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
        displayName: string;
        location?: string;
        addresses?: string[];
        manufacturer?: string;
        manufacturerUrl?: string;
        modelName?: string;
        hardware?: string;
        modelDescription?: string;
        modelNumber?: string;
        modelUrl?: string;
        serialNumber?: string;
        udn?: string;
        upc?: string;
        presentationUrl?: string;
        note?: string;
        paired?: boolean;
      }>;
      diagnostics?: string;
      searching?: boolean;
      xiaomiAuth?: import('../shared/xiaomiCast').XiaomiAuthStatus | null;
    }>;
    clearRecords: () => Promise<{
      diagnostics?: string;
      searching?: boolean;
      xiaomiAuth?: import('../shared/xiaomiCast').XiaomiAuthStatus | null;
    }>;
    xiaomiAuthStatus: () => Promise<import('../shared/xiaomiCast').XiaomiAuthStatus>;
    xiaomiQrStart: () => Promise<import('../shared/xiaomiCast').XiaomiQrStartResult>;
    xiaomiQrPoll: (sessionId: string) => Promise<import('../shared/xiaomiCast').XiaomiQrPollView>;
    xiaomiQrCancel: (sessionId: string) => Promise<void>;
    xiaomiLoginPassToken: (payload: {
      userId?: string;
      passToken: string;
    }) => Promise<import('../shared/xiaomiCast').XiaomiLoginViewResult>;
    xiaomiLogout: () => Promise<{
      diagnostics?: string;
      searching?: boolean;
      xiaomiAuth?: import('../shared/xiaomiCast').XiaomiAuthStatus | null;
    }>;
    xiaomiGetPrefs: () => Promise<import('../shared/xiaomiCast').XiaomiCastPrefs>;
    xiaomiSetPrefs: (
      prefs: Partial<import('../shared/xiaomiCast').XiaomiCastPrefs>,
    ) => Promise<import('../shared/xiaomiCast').XiaomiCastPrefs>;
    onEvent: (func: (event: { type: string; payload?: unknown }) => void) => () => void;
  };
  player: {
    getEmbeddedMetadata: (
      request: import('../shared/embeddedMetadata').EmbeddedMetadataRequest,
    ) => Promise<import('../shared/embeddedMetadata').EmbeddedTrackMetadata | null>;
    beginSourceChange: (lanes?: boolean) => Promise<number>;
    loadLanes: (
      urls: string[],
      requestId?: number,
      startPosition?: number,
      options?: AudioLaneOptions,
    ) => Promise<{ seq: number; duration: number } | null>;
    /** 仅附加两路分轨；旧 bridge 可能没有接口，调用方必须保留原声降级。 */
    attachLanes?: (
      urls: string[],
      requestId?: number,
      options?: AudioLaneOptions,
    ) => Promise<boolean>;
    cancelLaneAttachment?: (requestId?: number) => Promise<void>;
    replaceLane: (slot: number, url: string) => Promise<void>;
    setStemBalance: (position: number) => Promise<void>;
    setLaneVolume: (slot: number, volume: number) => Promise<void>;
    laneVolume: (slot: number) => Promise<number | null>;
    getLaneState: (slot: number) => Promise<import('../shared/audio').AudioLaneState | null>;
    load: (
      url: string,
      requestId?: number,
      startPosition?: number,
    ) => Promise<{ seq: number; duration: number } | null>;
    loadMkvTrack: (
      url: string,
      trackId: number,
      requestId?: number,
      startPosition?: number,
    ) => Promise<{ seq: number; duration: number } | null>;
    switchSource: (
      url: string,
      trackId?: number | null,
    ) => Promise<[number, number, number] | null>;
    beginNextSourcePreparation: () => Promise<number | null>;
    cancelNextSourcePreparation: (requestId: number) => Promise<boolean>;
    prepareNextSource: (
      url: string,
      requestId: number,
      trackId?: number | null,
      normalizationGainDb?: number,
      auxUrls?: string[] | null,
      auxTrackIds?: number[] | null,
      auxiliaryCandidateUrls?: string[][],
    ) => Promise<number | null>;
    clearPreparedNextSource: () => Promise<void>;
    commitPreparedNextSource: (transitionMs?: number) => Promise<boolean>;
    getTrackList: (url?: string) => Promise<
      Array<{
        id: number;
        type: string;
        codec?: string;
        selected?: boolean;
        title?: string;
        lang?: string;
      }>
    >;
    play: (requestId?: number) => Promise<void>;
    pause: () => Promise<void>;
    stop: () => Promise<void>;
    seek: (time: number) => Promise<void>;
    setVolume: (volume: number) => Promise<void>;
    setSpeed: (speed: number) => Promise<void>;
    setEqualizer: (gains: number[]) => Promise<void>;
    setAudioEffect: (options: AudioEffectPlaybackOptions | null) => Promise<void>;
    selectDspProvider: (mode?: 'headphone' | 'speaker') => Promise<DspProviderRecord | null>;
    listDspProviders: () => Promise<DspProviderRecord[]>;
    inspectDspProvider: (path: string) => Promise<DspProviderInspection>;
    deleteDspProvider: (providerId: string) => Promise<void>;
    getAudioGraph: () => Promise<PlayerAudioGraphSnapshot | null>;
    setAudioGraphParameter: (patch: PlayerAudioGraphParameterPatch) => Promise<void>;
    setAudioGraphPlan: (plan: PlayerAudioGraphPlanPatch) => Promise<void>;
    setAudioOutput: (deviceName: string, exclusive: boolean) => Promise<void>;
    getAudioDevices: () => Promise<
      Array<{ name: string; description: string; isDefault?: boolean }>
    >;
    setNormalizationGain: (gainDb: number) => Promise<void>;
    setOutputGainDb: (db: number) => Promise<void>;
    fade: (from: number, to: number, durationMs: number) => Promise<void>;
    cancelFade: () => Promise<void>;
    pauseWithFade: (savedVolume: number, durationMs: number) => Promise<void>;
    playWithFade: (targetVolume: number, durationMs: number, requestId?: number) => Promise<void>;
    getState: () => Promise<{
      playing: boolean;
      paused: boolean;
      duration: number;
      timePos: number;
      volume: number;
      speed: number;
      idle: boolean;
      path: string;
      audioDevice: string;
      trackSeq?: number;
    } | null>;
    getRuntimeSession: () => Promise<PlayerSessionRestore | null>;
    syncRuntimeSession: (session: PlayerRuntimeSession | null) => Promise<void>;
    available: () => Promise<boolean>;
    restart: () => Promise<boolean>;
    setPauseOnDeviceDisconnect: (enabled: boolean) => Promise<void>;
    setMediaTitle: (title: string) => Promise<void>;
    setLoopFile: (loop: boolean) => Promise<void>;
    setStallTimeout: (seconds: number) => Promise<void>;
    setTransitionSettings: (options: {
      mode?: string;
      fadeSecs?: number;
      matchTempo?: boolean;
    }) => Promise<{
      mode: string;
      fadeSecs: number;
      matchTempo: boolean;
      prefetchLeadSecs: number;
    } | null>;
    getTransitionSettings: () => Promise<{
      mode: string;
      fadeSecs: number;
      matchTempo: boolean;
      prefetchLeadSecs: number;
    } | null>;
    getTransitionDiagnostics: () => Promise<string | null>;
    onTimeUpdate: (func: (payload: number | PlayerTimeUpdatePayload) => void) => () => void;
    onSeeked: (func: (time: number) => void) => () => void;
    onSeekStateChange: (func: (payload: PlayerSeekStatePayload) => void) => () => void;
    onPlaybackRestart: (func: (payload?: { time?: number; reason?: string }) => void) => () => void;
    onDurationChange: (func: (duration: number) => void) => () => void;
    onFileLoaded: (
      func: (payload?: {
        path?: string;
        seq?: number;
        trackSeq?: number;
        generation?: number;
        /** Start position of the new track (song transitions enter at a cue point). */
        startTime?: number;
        transition?: TrackTransitionPlaybackInfo;
      }) => void,
    ) => () => void;
    onStateChange: (func: (state: PlayerStateChangePayload) => void) => () => void;
    onCoreStateChange: (func: (payload: PlayerCoreStateChangePayload) => void) => () => void;
    onAoStateChange: (func: (payload: PlayerAoState) => void) => () => void;
    onPlaybackEnd: (
      func: (reason: string, context?: { trackSeq?: number; generation?: number }) => void,
    ) => () => void;
    onStall: (func: (position: number) => void) => () => void;
    onError: (func: (payload: PlayerErrorPayload) => void) => () => void;
    onAudioDeviceListChanged: (
      func: (payload: {
        devices: Array<{ name: string; description: string; isDefault?: boolean }>;
        deviceChangeKind?: string;
        disconnectedDevices?: Array<{ name: string; description: string; isDefault?: boolean }>;
      }) => void,
    ) => () => void;
    onPacketCacheStats: (func: (payload?: PlayerPacketCacheStats) => void) => () => void;
    onAudioOutputStats: (func: (payload?: PlayerAudioOutputStats) => void) => () => void;
    onAudioGraphChange: (func: (payload?: PlayerAudioGraphSnapshot) => void) => () => void;
  };
}

declare global {
  interface Window {
    electron: IElectronAPI;
  }
}

export {};
