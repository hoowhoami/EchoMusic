import { useThemeStore } from './theme';
import { emptyTitlebarLayout } from '../plugins/titlebar';
import { emptyPlayerBarLayout } from '../layouts/playerBarActions';
import { emptySidebarLayout } from '../layouts/sidebarLayout';
import {
  DEFAULT_DISCOVERY_CARD_KEYS,
  DISCOVERY_CARD_DEFAULTS_VERSION,
  moveDiscoveryCardKey,
  resolveDiscoveryCardConfig,
  toggleDiscoveryCardKey,
} from '@/utils/discoveryCards';
import {
  DEFAULT_WINDOW_BACKGROUND,
  normalizeWindowBackground,
  resolveWindowBackground,
  type WindowBackground,
} from '../../shared/windowBackground';
import { applyWindowBackground } from '@/utils/windowBackground';
import { defineStore } from 'pinia';
import { normalizeClosePreferences, type CloseBehavior, type ThemeMode } from '../../shared/app';
import { DEFAULT_DEVTOOLS_DEBUG_PORT } from '../../shared/devTools';
import type { RecognizeAudioSource } from '../../shared/recognize';
import { normalizeLogSettings, type AppLogLevel, type LogSettings } from '../../shared/logging';
import type { AudioQualityValue, OutputDeviceOption, OutputDeviceStatus } from '../types';
import { buildFontFamily } from '../../shared/font';
import { DEFAULT_MINI_LYRIC_STYLE } from '../../shared/miniPlayer';
import {
  normalizeAudioEffectName,
  type DspProviderRecord,
  type SpatialAudioEffectEntry,
} from '../../shared/audio';
import { normalizeConvolutionMix } from '../../shared/audioEffectSupport';
import {
  DEFAULT_NETWORK_SETTINGS,
  normalizeNetworkSettings,
  type NetworkSettings,
} from '../../shared/network';
import type {
  WindowBackgroundFrostBackend,
  WindowBackgroundStrategyId,
  WindowBackgroundTransparentMode,
} from '../../shared/windowBackgroundStrategy';
import { configureRendererLogger } from '@/utils/logger';
import {
  clampFadeCrossSecs,
  DEFAULT_AUTOMIX_MATCH_TEMPO,
  DEFAULT_FADE_CROSS_SECS,
  DEFAULT_TRACK_TRANSITION_MODE,
  isTrackTransitionMode,
  type TrackTransitionMode,
} from '../../shared/trackTransition';
import {
  dspPresetBankKey,
  dspPresetSettingsPatch,
  parseDspPreset,
  type DspPresetBank,
} from '../../shared/dspProviderSettings';
import {
  isLyricPageBackgroundStyleConflict,
  type LyricPageBackgroundStyle,
} from '../../shared/lyricPageBackground';

/** 本地快捷键中不随平台变化的部分 */
const COMMON_DEFAULT_SHORTCUT_LABELS: Record<string, string> = {
  previousTrack: '⌘←',
  nextTrack: '⌘→',
  seekBackward: '⌥⌘←',
  seekForward: '⌥⌘→',
  toggleMainLyric: '⌘K',
  toggleDesktopLyric: '⌘D',
  volumeUp: '⌘↑',
  volumeDown: '⌘↓',
  toggleMute: '⌘M',
  toggleFavorite: '⌘L',
  togglePlayMode: '⌘P',
  toggleMiniPlayer: '⌘I',
  toggleSidebar: '⌘B',
};

/** 按平台解析本地快捷键默认值：Windows 用裸 Space 切换播放，其余平台维持 ⌘Space。
 *  抽成纯函数让模块求值、恢复动作与测试共用同一平台判定，避免分支漂移。 */
export const resolveDefaultShortcutLabels = (platform?: string | null): Record<string, string> => ({
  ...COMMON_DEFAULT_SHORTCUT_LABELS,
  togglePlayback: platform === 'win32' ? 'Space' : '⌘Space',
});

export const DEFAULT_SHORTCUT_LABELS: Record<string, string> = resolveDefaultShortcutLabels(
  typeof window !== 'undefined' ? window.electron?.platform : undefined,
);

/** 按平台解析域名亲和性默认开关：macOS 读取 Wi-Fi 需定位权限，默认关闭；其余平台默认开启。 */
export const resolveDefaultDomainAffinityEnabled = (platform?: string | null): boolean =>
  platform !== 'darwin';

export const DEFAULT_GLOBAL_SHORTCUT_LABELS: Record<string, string> = {
  togglePlayback: '⌘⇧Space',
  previousTrack: '⌘⇧←',
  nextTrack: '⌘⇧→',
  seekBackward: '⌥⌘⇧←',
  seekForward: '⌥⌘⇧→',
  toggleMainLyric: '⌘⇧K',
  toggleDesktopLyric: '⌘⇧D',
  volumeUp: '⌘⇧↑',
  volumeDown: '⌘⇧↓',
  toggleMute: '⌘⇧M',
  toggleFavorite: '⌘⇧L',
  togglePlayMode: '⌘⇧P',
  toggleMiniPlayer: '⌘⇧I',
  toggleWindow: '⌥⌘S',
  toggleSidebar: '⌘⇧B',
};

const getUniqueImpulseResponseName = (name: string, existingNames: string[]): string => {
  const baseName = normalizeAudioEffectName(name);
  const usedNames = new Set(
    existingNames.map((item) => normalizeAudioEffectName(item).toLocaleLowerCase()),
  );
  if (!usedNames.has(baseName.toLocaleLowerCase())) return baseName;

  let index = 2;
  while (true) {
    const nextName = `${baseName} ${index}`;
    if (!usedNames.has(nextName.toLocaleLowerCase())) return nextName;
    index += 1;
  }
};

const toImpulseResponseFilePayload = (file: SpatialAudioEffectEntry): SpatialAudioEffectEntry => ({
  id: String(file.id || ''),
  name: String(file.name || ''),
  size: Number(file.size) || 0,
  importedAt: Number(file.importedAt) || 0,
  format: file.format ? String(file.format) : undefined,
  kind: file.kind,
  source: file.source,
  artistId: file.artistId,
  artistName: file.artistName,
  impulseResponsePath: file.impulseResponsePath,
  vpfPath: file.vpfPath,
});

/** 歌词页外观模式的类型、纯解析函数与墨色锚点定义在 shared 纯模块，此处转发导出
 * 便于 store 消费方沿用单一导入面（tests 直接 import shared 真实现）。 */
import type { LyricPageAppearanceMode } from '../../shared/lyricPageAppearance';
export type { LyricPageAppearanceMode };
export { resolveLyricPageIsDark, LYRIC_PAGE_INK } from '../../shared/lyricPageAppearance';

export const useSettingStore = defineStore('setting', {
  state: () => ({
    titlebarLayout: emptyTitlebarLayout(),
    playerBarLayout: emptyPlayerBarLayout(),
    sidebarLayout: emptySidebarLayout(),
    // 首页「歌曲推荐」的卡片顺序（对齐 Next Recommendations 卡片配置）。
    // 空数组表示尚未配置，读取时由 resolveRecommendationCardOrder 回填默认顺序。
    recommendationCardOrder: [] as string[],
    recommendationCardDefaultsVersion: 0,
    windowBackground: { ...DEFAULT_WINDOW_BACKGROUND },
    windowBackgroundActiveEnabled: false,
    windowBackgroundLive: false,
    windowBackgroundFrostLive: false,
    windowBackgroundNeedsRestart: false,
    windowBackgroundUnavailableReason: '',
    windowBackgroundActiveFrosted: null as boolean | null,
    // 歌词页（如全屏封面皮肤）可临时挂起窗口透明与毛玻璃效果：仅渲染期生效，不持久化、不改写用户设置。
    windowBackgroundSuspended: false,
    windowBackgroundStrategy: 'default' as WindowBackgroundStrategyId,
    windowBackgroundTransparentMode: 'layered' as WindowBackgroundTransparentMode,
    supportsWindowFrost: false,
    windowFrostBackend: 'none' as WindowBackgroundFrostBackend,
    language: 'zh-CN',
    shortcutEnabled: true,
    suppressDefaultKeyBehaviors: true,
    autoPlay: true,
    rememberWindowSize: true,
    showPlaylistCount: true,
    lyricBarrageEnabled: false,
    mvBarrageEnabled: false,
    lyricBarrageConfig: { opacity: 100, fontSize: 17, speed: 1, area: 25, density: 2 },
    mvBarrageConfig: { opacity: 100, fontSize: 17, speed: 1, area: 25, density: 2 },
    searchDefaultEnabled: false,
    closeBehavior: 'tray' as CloseBehavior,
    hideDockInBackground: false,
    hideMenuBarInBackground: false,
    playbackQueueMode: 'context' as 'context' | 'single',
    autoPlayOnLaunch: false,
    /** 有声详情页「定位上次播放」后是否自动续播（高亮结束再起播）。 */
    resumeAutoPlayOnLocate: false,
    /** 续播卡总开关：关掉后提示卡、详情页卡、搜索页卡叠都不再出现 */
    resumeHintEnabled: true,
    /** 播放时自动弹出的续播提示卡 */
    resumeHintPopupEnabled: true,
    /** 详情页常驻的续播卡 */
    resumeHintPageEnabled: true,
    /** 搜索页的续播卡叠 */
    resumeHintDeckEnabled: true,
    /** 续播卡贴多久自己收走（秒） */
    resumeHintVisibleSecs: 10,
    volumeFade: true,
    /** 开始播放时淡入时长（ms），对齐 EchoMusicNext：0–3000 ms，默认 400 ms，0 表示直接播放。 */
    volumeFadeTime: 400,
    /** 歌曲过渡设置：无缝 / 淡入淡出 / 智能混音基础 / 智能混音进阶 / 关闭。 */
    trackTransitionMode: DEFAULT_TRACK_TRANSITION_MODE as TrackTransitionMode,
    /** 淡入淡出播放时长，0~15 秒。 */
    fadeCrossSecs: DEFAULT_FADE_CROSS_SECS,
    /** 节奏融合时是否把出曲变速对齐下一首 BPM。默认关，避免尾声听起来被催着走。 */
    automixMatchTempo: DEFAULT_AUTOMIX_MATCH_TEMPO,
    lyricViewMode: 'cover' as 'cover' | 'portrait' | 'lyric' | 'amll' | 'fullCover' | 'ktv',
    lyricsPageProvider: 'host:cover',
    /** 皮肤名 → 皮肤配置。由各皮肤的 defaults/validate 解释，宿主只负责隔离与持久化。 */
    lyricsPageSkinConfigs: {} as Record<string, Record<string, unknown>>,
    dynamicAlbumCover: false,
    lyricDynamicAlbumCover: false,
    lyricArtistBackdrop: true,
    lyricPortraitFallbackCover: false,
    lyricBackdropOpacity: 50,
    lyricCarouselEnabled: true,
    lyricCarouselInterval: 15,
    lyricAutoCollapseDelay: 5,
    lyricAutoCollapseEnabled: true,
    lyricCollapseHideControls: false,
    lyricPageBackgroundBlur: false,
    lyricPageBackgroundRhythm: false,
    /**
     * 播放页背景样式：'' 表示尚未由新设置面板写入，按上面的旧开关推导
     * （见 shared/lyricPageBackground 的 resolveLyricPageBackground）。
     */
    lyricPageBackgroundStyle: '' as '' | LyricPageBackgroundStyle,
    lyricPageBackgroundFps: 60,
    lyricPageBackgroundFreezeOnPause: false,
    /** 律动样式是否随音乐低频脉动。 */
    lyricPageBackgroundBassPulse: false,
    /** 歌词页外观模式：深色 / 浅色 / 跟随主程序。默认深色保持历史沉浸体验。 */
    lyricPageAppearanceMode: 'dark' as LyricPageAppearanceMode,
    lyricFilterEnabled: false,
    lyricFilterPattern: '',
    // 进度条点击/拖动时吸附歌词句首（与 EchoMusicNext 的 lyrics/snapToLyric 对应），默认开启
    lyricSnapToLyric: true,
    autoNext: false,
    mvAudioFallbackEnabled: false,
    domainAffinityEnabled: resolveDefaultDomainAffinityEnabled(
      typeof window !== 'undefined' ? window.electron?.platform : undefined,
    ),
    autoNextDelaySeconds: 3,
    autoNextMaxAttempts: 10,
    preventSleep: true,
    defaultAudioQuality: 'high' as AudioQualityValue,
    viperQualityEnabled: false,
    compatibilityMode: true,
    /** 伴唱混音：同时加载人声、原声、伴奏三路并按比例混音；默认关闭 */
    stemMixingEnabled: false,
    /** 伴唱混音比例：-1 人声、0 原声、1 伴奏 */
    stemBalance: 0,
    globalShortcutsEnabled: false,
    shortcutConflictPromptEnabled: true,
    shortcutBindings: {} as Record<string, string>,
    globalShortcutBindings: {} as Record<string, string>,
    defaultShortcutLabels: { ...DEFAULT_SHORTCUT_LABELS } as Record<string, string>,
    defaultGlobalShortcutLabels: { ...DEFAULT_GLOBAL_SHORTCUT_LABELS } as Record<string, string>,
    sidebarCollapsed: false,
    showFullscreenButton: true,
    outputDevice: 'default',
    outputDevices: [{ label: '系统默认', value: 'default' }] as OutputDeviceOption[],
    outputDeviceType: 'default' as 'default' | 'wasapi',
    exclusiveAudioDevice: false,
    outputDeviceStatus: 'idle' as OutputDeviceStatus,
    outputDeviceStatusMessage: '',
    pauseOnOutputDeviceDisconnect: false,
    networkPlaybackEnabled: false,
    showAudioQualityBadge: true,
    showAudioEffectBadge: true,
    showDesktopLyricStatus: true,
    taskbarCoverPreview: false,
    taskbarProgress: true,
    volumeNormalization: true,
    volumeNormalizationLufs: -14,
    // 本机输出补偿增益（dB，0~6，步进 0.1），与音量及响度均衡独立叠加。
    outputGainDb: 0,
    impulseResponseEnabled: false,
    selectedImpulseResponseId: '',
    impulseResponseFiles: [] as SpatialAudioEffectEntry[],
    impulseResponseMixById: {} as Record<string, number>,
    // 歌手音效自动切换总开关（持久化，默认关闭）。
    artistEffectAutoSwitchEnabled: false,
    // 以下为歌手自动套用运行态，只在内存生效、不持久化，避免临时音效覆盖用户基线。
    artistAutoEffectOverrideId: null as string | null,
    artistAutoEffectManualRevision: 0,
    artistAutoEffectCooldownIds: [] as string[],
    dspProviderEnabled: true,
    dspProviderId: '',
    // Runtime-resolved path. Kept in state for legacy hydration, but no longer persisted.
    dspProviderPath: '',
    dspProviderMode: 'speaker' as 'headphone' | 'speaker',
    dspProviderPresetJson: '',
    // Persisted by the existing SQLite store, independently per engine/device/preset.
    dspProviderPresetBank: {} as DspPresetBank,
    keepAliveEnabled: true,
    keepAliveMax: 20,
    playResumeTimeout: 5,
    silentUpdate: true,
    autoCheckUpdate: true,
    importBackgroundConfirmDismissed: false,
    cloudUploadBackgroundConfirmDismissed: false,
    checkPrerelease: false,
    githubProxyUrl: '',
    appVersion: '',
    isPrerelease: false,
    appIsPackaged: false,
    searchHistory: [] as string[],
    userAgreementAccepted: false,
    disableGpuAcceleration: false,
    highDpiEnabled: false,
    dpiScale: 1,
    autoLaunch: false,
    startMinimized: false,
    logLevel: 'info' as AppLogLevel,
    logApiResponseBody: false,
    logDiagnosticUntil: 0,
    // 字体设置
    globalFont: 'system-ui',
    lyricFont: 'follow',
    miniLyricFollowCoverColor: false,
    miniLyricPlayedColor: '',
    miniLyricUnplayedFollowCoverColor: false,
    miniLyricUnplayedColor: '',
    miniLyricFontSize: DEFAULT_MINI_LYRIC_STYLE.fontSize,
    miniLyricSecondaryFontSize: DEFAULT_MINI_LYRIC_STYLE.secondaryFontSize,
    miniLyricFontWeight: DEFAULT_MINI_LYRIC_STYLE.fontWeight,
    miniLyricAlignment: DEFAULT_MINI_LYRIC_STYLE.alignment,
    miniLyricLineGap: DEFAULT_MINI_LYRIC_STYLE.lineGap,
    miniLyricBackgroundBlur: DEFAULT_MINI_LYRIC_STYLE.backgroundBlur,
    // 输入设备（麦克风）
    inputDevice: 'default',
    recognizeAudioSource: 'system' as RecognizeAudioSource,
    // 歌手详情页的歌曲、专辑分别记住上次选择，跨歌手复用。
    artistSongSort: 'new' as 'new' | 'hot',
    artistAlbumSort: 'new' as 'new' | 'hot',
    // 侧边栏板块折叠状态
    sidebarSectionCollapsed: { discover: false, library: false } as Record<string, boolean>,
    // mpv-style audio buffering settings
    demuxerReadaheadSecs: 1,
    cache: 'auto' as 'auto' | 'yes' | 'no',
    cacheSecs: 3_600_000,
    cachePause: true,
    cachePauseWaitSecs: 1,
    demuxerMaxBytes: 150 * 1024 * 1024,
    demuxerMaxBackBytes: 50 * 1024 * 1024,
    audioBufferSecs: 0.2,
    audioSamplerate: 'auto',
    audioChannels: 'auto-safe',
    audioFormat: 'auto',
    gaplessAudio: 'weak',
    proxyMode: DEFAULT_NETWORK_SETTINGS.proxyMode,
    proxyPacScript: DEFAULT_NETWORK_SETTINGS.proxyPacScript,
    proxyRules: DEFAULT_NETWORK_SETTINGS.proxyRules,
    proxyUsername: DEFAULT_NETWORK_SETTINGS.proxyUsername,
    proxyBypassRules: DEFAULT_NETWORK_SETTINGS.proxyBypassRules,
    dohProvider: DEFAULT_NETWORK_SETTINGS.dohProvider,
    dohCustomUrl: DEFAULT_NETWORK_SETTINGS.dohCustomUrl,
    userAgent: DEFAULT_NETWORK_SETTINGS.userAgent,
    kugouUserAgent: DEFAULT_NETWORK_SETTINGS.kugouUserAgent,
    playerUserAgent: DEFAULT_NETWORK_SETTINGS.playerUserAgent,
    kugouApiTimeoutSecs: DEFAULT_NETWORK_SETTINGS.kugouApiTimeoutSecs,
    playerNetworkTimeoutSecs: DEFAULT_NETWORK_SETTINGS.playerNetworkTimeoutSecs,
    // 播放卡死检测：播放中进度超过该秒数无推进则判定卡死并自动恢复（0=禁用）
    playbackStallTimeout: 8,
    // 同一首歌连续卡死的最大自动恢复次数，超过则回退到失败提示/自动下一首
    playbackStallMaxAttempts: 3,
    // 快进 / 快退步长（秒）
    seekForwardOffset: 5,
    seekBackwardOffset: 5,
    // 单曲歌词微调步长（秒）
    lyricOffsetStep: 0.1,
    // DevTools 开关
    devToolsEnabled: false,
    // 开发者模式 CDP 调试端口，重启后生效
    devToolsDebugPort: DEFAULT_DEVTOOLS_DEBUG_PORT,
  }),
  getters: {
    floatingSurfaceFrosted: () => useThemeStore().floatingSurfaceFrosted,
    theme: () => useThemeStore().displayMode,
    effectiveWindowBackground: (state) =>
      state.windowBackgroundSuspended
        ? { ...DEFAULT_WINDOW_BACKGROUND }
        : resolveWindowBackground(
            state.windowBackground,
            state.windowBackgroundActiveEnabled,
            state.windowBackgroundActiveFrosted,
          ),
    /**
     * 背景样式与窗口透明/毛玻璃效果冲突：透明度大于 95 或开启窗口毛玻璃时禁用背景样式调节。
     * 全屏封面临时挂起窗口效果时解除限制；恢复后再参考主题偏好与实际毛玻璃状态。
     */
    lyricPageBackgroundStyleConflict(): boolean {
      if (this.windowBackgroundSuspended) return false;
      const themeStore = useThemeStore();
      return isLyricPageBackgroundStyleConflict(
        themeStore.windowTransparency,
        themeStore.activePreferences.windowFrosted === true ||
          this.effectiveWindowBackground.frosted,
      );
    },
    windowBackgroundRestartRequired: (state) => state.windowBackgroundNeedsRestart,
    /** Transition mode guarded against unknown persisted values. */
    effectiveTrackTransitionMode: (state): TrackTransitionMode =>
      isTrackTransitionMode(state.trackTransitionMode)
        ? state.trackTransitionMode
        : DEFAULT_TRACK_TRANSITION_MODE,
  },
  actions: {
    /** 读取并规范化首页推荐卡片顺序；首次读取或迁移旧默认时回写设置。 */
    resolveRecommendationCardOrder(): string[] {
      const resolved = resolveDiscoveryCardConfig(
        this.recommendationCardOrder,
        this.recommendationCardDefaultsVersion,
      );
      if (resolved.changed) {
        this.recommendationCardOrder = resolved.keys;
        this.recommendationCardDefaultsVersion = resolved.version;
      }
      return resolved.keys;
    },
    /** 添加/移除推荐卡片；至少保留一项。 */
    toggleRecommendationCard(key: string) {
      const next = toggleDiscoveryCardKey(this.resolveRecommendationCardOrder(), key);
      this.recommendationCardOrder = next;
    },
    /** 调整推荐卡片顺序（管理推荐弹窗拖动排序）。 */
    moveRecommendationCard(from: number, to: number) {
      this.recommendationCardOrder = moveDiscoveryCardKey(
        this.resolveRecommendationCardOrder(),
        from,
        to,
      );
    },
    /** 恢复默认推荐卡片顺序。 */
    restoreRecommendationCardDefaults() {
      this.recommendationCardOrder = [...DEFAULT_DISCOVERY_CARD_KEYS];
      this.recommendationCardDefaultsVersion = DISCOVERY_CARD_DEFAULTS_VERSION;
    },
    configureDspProvider(
      provider: Pick<DspProviderRecord, 'providerId' | 'path'>,
      mode: 'headphone' | 'speaker' = 'speaker',
    ) {
      this.dspProviderEnabled = true;
      this.dspProviderId = provider.providerId.trim();
      this.dspProviderPath = provider.path.trim();
      this.dspProviderMode = mode;
      this.dspProviderPresetJson = '';
    },
    disableDspProvider() {
      this.dspProviderEnabled = false;
      this.dspProviderId = '';
      this.dspProviderPath = '';
      this.dspProviderPresetJson = '';
    },
    setDspProviderMode(mode: 'headphone' | 'speaker') {
      this.dspProviderMode = mode;
    },
    setDspProviderPreset(presetJson: string, engineId?: string) {
      const json = presetJson.trim();
      const { presetId } = parseDspPreset(json);
      this.$patch({
        dspProviderPresetJson: json,
        ...(engineId && presetId
          ? {
              dspProviderPresetBank: {
                ...this.dspProviderPresetBank,
                [dspPresetBankKey(engineId, this.dspProviderMode, presetId)]: json,
              },
            }
          : {}),
      });
    },
    selectDspProviderPreset(presetJson: string, engineId?: string) {
      // 先关文件音效再切引擎状态，避免 sync 能力复检在切换中间态误判旧 IR 不支持。
      this.impulseResponseEnabled = false;
      this.artistAutoEffectOverrideId = null;
      this.$patch(() => {
        this.setDspProviderPreset(presetJson, engineId);
        this.dspProviderEnabled = true;
      });
      // 手动选择引擎预设优先于歌手自动套用：递增手动版本号供控制器锁存。
      this.artistAutoEffectManualRevision += 1;
    },
    /** 从音效面板顶部选择引擎：重新启用引擎；切到不同引擎时清空旧预设，同一引擎恢复其预设记忆。 */
    enableDspProviderSelection(
      provider: Pick<DspProviderRecord, 'providerId' | 'path'>,
      mode: 'headphone' | 'speaker' = 'speaker',
    ) {
      const nextId = provider.providerId.trim();
      const changedEngine = this.dspProviderId.trim() !== nextId;
      if (!changedEngine) this.rememberDspProviderPreset(this.dspProviderId);
      this.impulseResponseEnabled = false;
      this.artistAutoEffectOverrideId = null;
      this.dspProviderEnabled = true;
      this.dspProviderId = nextId;
      this.dspProviderPath = provider.path.trim();
      this.dspProviderMode = mode;
      if (changedEngine) this.dspProviderPresetJson = '';
      this.artistAutoEffectManualRevision += 1;
    },
    /**
     * 选择「原声」或关闭音效：同时旁路第三方引擎与文件音效，但保留已选引擎、预设 JSON 和参数库。
     * 按先清覆盖、再关 IR、最后关引擎的顺序赋值，避免 sync 能力复检把原 VPF 误判为不支持而弹回退提示。
     */
    bypassSpatialAudioEffects(options?: { manual?: boolean }) {
      this.artistAutoEffectOverrideId = null;
      this.impulseResponseEnabled = false;
      this.dspProviderEnabled = false;
      if (options?.manual !== false) this.artistAutoEffectManualRevision += 1;
    },
    /** 「我的音效」纯 IR 使用内置卷积：关闭引擎旁路但保留引擎选择和预设记忆。 */
    selectBuiltInImpulseResponse(id: string) {
      const file = this.impulseResponseFiles.find((item) => item.id === id);
      if (!file || !file.impulseResponsePath || file.vpfPath) return;
      this.impulseResponseEnabled = false;
      this.artistAutoEffectOverrideId = null;
      this.selectedImpulseResponseId = id;
      this.dspProviderEnabled = false;
      this.impulseResponseEnabled = true;
      this.artistAutoEffectManualRevision += 1;
    },
    saveDspProviderPresetSettings(presetJson: string, engineId: string) {
      this.$patch(dspPresetSettingsPatch(this, engineId, presetJson));
    },
    getDspProviderPreset(engineId: string, presetId: string) {
      const saved =
        this.dspProviderPresetBank?.[dspPresetBankKey(engineId, this.dspProviderMode, presetId)];
      return typeof saved === 'string' ? saved : '';
    },
    rememberDspProviderPreset(engineId: string) {
      const { presetId } = parseDspPreset(this.dspProviderPresetJson);
      if (engineId && presetId)
        this.dspProviderPresetBank = {
          ...this.dspProviderPresetBank,
          [dspPresetBankKey(engineId, this.dspProviderMode, presetId)]: this.dspProviderPresetJson,
        };
    },
    selectOriginalSpatialAudio(options?: { manual?: boolean }) {
      this.$patch({
        dspProviderPresetJson: '',
        impulseResponseEnabled: false,
      });
      this.artistAutoEffectOverrideId = null;
      // 系统失败回退传 manual:false，不应被误判为用户手动干预而锁存当前歌手。
      if (options?.manual !== false) this.artistAutoEffectManualRevision += 1;
    },
    async initWindowBackground() {
      const result = await window.electron?.ipcRenderer.invoke('window-background:get');
      if (!result) return;
      this.windowBackground = normalizeWindowBackground(result.background);
      this.windowBackgroundActiveEnabled = result.activeEnabled === true;
      this.windowBackgroundActiveFrosted =
        typeof result.activeFrosted === 'boolean' ? result.activeFrosted : null;
      this.windowBackgroundStrategy = result.strategy ?? 'default';
      this.windowBackgroundTransparentMode = result.transparentMode ?? 'layered';
      this.supportsWindowFrost = result.supportsFrost;
      this.windowFrostBackend = result.frostBackend ?? 'none';
      this.windowBackgroundLive = result.live === true;
      this.windowBackgroundFrostLive = result.frostLive === true;
      this.windowBackgroundNeedsRestart = result.restartRequired === true;
      this.windowBackgroundUnavailableReason = result.unavailableReason || '';
      applyWindowBackground(this.effectiveWindowBackground, {
        transparentMode: this.windowBackgroundTransparentMode,
      });
    },
    setWindowBackgroundSuspended(suspended: boolean) {
      if (this.windowBackgroundSuspended === suspended) return;
      this.windowBackgroundSuspended = suspended;
      // 立即把窗口背景的渲染态切到「无效果 / 恢复原值」，原生窗口材质本身不需要重配，
      // 歌词页用不透明背景覆盖整窗；退出歌词页后按用户原设置恢复。
      applyWindowBackground(this.effectiveWindowBackground, {
        transparentMode: this.windowBackgroundTransparentMode,
      });
    },
    async setWindowBackground(patch: Partial<WindowBackground>) {
      this.windowBackground = normalizeWindowBackground({ ...this.windowBackground, ...patch });
      applyWindowBackground(this.effectiveWindowBackground, {
        transparentMode: this.windowBackgroundTransparentMode,
      });
      await window.electron?.ipcRenderer.invoke('window-background:set', {
        ...this.windowBackground,
      });
      await this.initWindowBackground();
    },
    setTheme(theme: ThemeMode) {
      useThemeStore().updateGeneralPreferences({ mode: theme });
    },
    toggleShortcuts(enabled: boolean) {
      this.shortcutEnabled = enabled;
    },
    resetShortcutDefaults() {
      this.defaultShortcutLabels = { ...DEFAULT_SHORTCUT_LABELS };
      this.defaultGlobalShortcutLabels = { ...DEFAULT_GLOBAL_SHORTCUT_LABELS };
    },
    setTrackTransitionMode(mode: TrackTransitionMode) {
      this.trackTransitionMode = isTrackTransitionMode(mode) ? mode : DEFAULT_TRACK_TRANSITION_MODE;
    },
    setFadeCrossSecs(secs: number) {
      this.fadeCrossSecs = clampFadeCrossSecs(secs);
    },
    setAutomixMatchTempo(enabled: boolean) {
      this.automixMatchTempo = Boolean(enabled);
    },
    ensureShortcutDefaults() {
      this.defaultShortcutLabels = {
        ...(this.defaultShortcutLabels ?? {}),
        ...DEFAULT_SHORTCUT_LABELS,
      };
      this.defaultGlobalShortcutLabels = {
        ...(this.defaultGlobalShortcutLabels ?? {}),
        ...DEFAULT_GLOBAL_SHORTCUT_LABELS,
      };
    },
    openLogDirectory() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('open-log-directory', null);
      }
    },
    clearAppData() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('clear-app-data', null);
      }
      void window.electron?.storage?.resetAll?.();
      localStorage.clear();
      sessionStorage.clear();
      this.$reset();
      window.setTimeout(() => {
        window.location.reload();
      }, 80);
    },
    checkForUpdates(silent = false) {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('check-for-updates', {
          prerelease: this.checkPrerelease,
          silent,
          githubProxyUrl: this.githubProxyUrl,
        });
      }
    },
    async hydrateAppInfo() {
      if (!window.electron?.appInfo) return;
      try {
        const appInfo = await window.electron.appInfo.get();
        this.appVersion = String(appInfo.version || '').trim();
        this.isPrerelease = Boolean(appInfo.isPrerelease);
        this.appIsPackaged = Boolean(appInfo.isPackaged);
      } catch {
        // ignore hydration failure and keep current value
      }
    },
    openRepo() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('open-external', 'https://github.com/hoowhoami/EchoMusic');
      }
    },
    openDisclaimer() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('open-disclaimer', null);
      }
    },
    syncCloseBehavior() {
      const preferences = normalizeClosePreferences(this);
      this.$patch(preferences);
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-close-behavior', preferences.closeBehavior, {
          hideDockInBackground: preferences.hideDockInBackground,
          hideMenuBarInBackground: preferences.hideMenuBarInBackground,
        });
      }
    },
    syncTheme() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-theme', useThemeStore().nativeThemeSource);
      }
    },
    syncRememberWindowSize() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-remember-window-size', this.rememberWindowSize);
      }
    },
    syncPreventSleep(isPlaying = false) {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-power-save-blocker', {
          enabled: this.preventSleep,
          isPlaying,
        });
      }
    },
    syncDisableGpuAcceleration() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send(
          'update-disable-gpu-acceleration',
          this.disableGpuAcceleration,
        );
      }
    },
    syncHighDpiSettings() {
      this.dpiScale = Math.min(2, Math.max(0.5, Number(this.dpiScale) || 1));
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-high-dpi-settings', {
          enabled: this.highDpiEnabled,
          dpiScale: this.dpiScale,
        });
      }
    },
    syncAutoLaunch() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-auto-launch', this.autoLaunch);
      }
    },
    syncStartMinimized() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-start-minimized', this.startMinimized);
      }
    },
    syncTaskbarCoverPreview() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-taskbar-cover-preview', this.taskbarCoverPreview);
      }
    },
    syncTaskbarProgress() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-taskbar-progress', this.taskbarProgress);
      }
    },
    syncDevToolsEnabled() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-devtools-enabled', this.devToolsEnabled);
      }
    },
    syncDevToolsDebugPort() {
      if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('update-devtools-debug-port', this.devToolsDebugPort);
      }
    },
    getLogSettings(): LogSettings {
      return {
        level: this.logLevel,
        apiResponseBody: this.logApiResponseBody,
        diagnosticUntil: this.logDiagnosticUntil,
      };
    },
    applyLogSettings(settings?: Partial<LogSettings> | null) {
      const next = normalizeLogSettings(settings);
      this.logLevel = next.level;
      this.logApiResponseBody = next.apiResponseBody;
      this.logDiagnosticUntil = next.diagnosticUntil;
      configureRendererLogger(next);
      return next;
    },
    async hydrateLogSettings() {
      if (!window.electron?.logging) {
        configureRendererLogger(this.getLogSettings());
        return;
      }
      try {
        this.applyLogSettings(await window.electron.logging.get());
      } catch {
        configureRendererLogger(this.getLogSettings());
      }
    },
    syncLogSettings() {
      const settings = this.getLogSettings();
      configureRendererLogger(settings);
      if (window.electron?.logging) {
        void window.electron.logging.update(settings);
      } else if (window.electron?.ipcRenderer) {
        window.electron.ipcRenderer.send('logging:update-settings', settings);
      }
    },
    setLogLevel(level: AppLogLevel) {
      this.logLevel = level;
      this.syncLogSettings();
    },
    setLogApiResponseBody(enabled: boolean) {
      this.logApiResponseBody = enabled;
      this.syncLogSettings();
    },
    getNetworkSettings(): NetworkSettings {
      return normalizeNetworkSettings({
        proxyMode: this.proxyMode,
        proxyPacScript: this.proxyPacScript,
        proxyRules: this.proxyRules,
        proxyUsername: this.proxyUsername,
        proxyBypassRules: this.proxyBypassRules,
        dohProvider: this.dohProvider,
        dohCustomUrl: this.dohCustomUrl,
        userAgent: this.userAgent,
        kugouUserAgent: this.kugouUserAgent,
        playerUserAgent: this.playerUserAgent,
        kugouApiTimeoutSecs: this.kugouApiTimeoutSecs,
        playerNetworkTimeoutSecs: this.playerNetworkTimeoutSecs,
      });
    },
    applyNetworkSettings(settings: NetworkSettings) {
      this.proxyMode = settings.proxyMode;
      this.proxyPacScript = settings.proxyPacScript;
      this.proxyRules = settings.proxyRules;
      this.proxyUsername = settings.proxyUsername;
      this.proxyBypassRules = settings.proxyBypassRules;
      this.dohProvider = settings.dohProvider;
      this.dohCustomUrl = settings.dohCustomUrl;
      this.userAgent = settings.userAgent;
      this.kugouUserAgent = settings.kugouUserAgent;
      this.playerUserAgent = settings.playerUserAgent;
      this.kugouApiTimeoutSecs = settings.kugouApiTimeoutSecs;
      this.playerNetworkTimeoutSecs = settings.playerNetworkTimeoutSecs;
    },
    enableTemporaryDiagnosticLogging(minutes = 10) {
      this.logDiagnosticUntil = Date.now() + Math.max(1, minutes) * 60 * 1000;
      this.syncLogSettings();
    },
    disableTemporaryDiagnosticLogging() {
      this.logDiagnosticUntil = 0;
      this.syncLogSettings();
    },
    setOutputDeviceStatus(status: OutputDeviceStatus, message = '') {
      this.outputDeviceStatus = status;
      this.outputDeviceStatusMessage = message;
    },
    addImpulseResponseFile(file: SpatialAudioEffectEntry, options?: { select?: boolean }) {
      this.addImpulseResponseFiles([file], options);
    },
    addImpulseResponseFiles(files: SpatialAudioEffectEntry[], options?: { select?: boolean }) {
      const normalizedFiles: SpatialAudioEffectEntry[] = [];
      const incomingIds = new Set(files.map((item) => item.id));
      let names = this.impulseResponseFiles
        .filter((item) => !incomingIds.has(item.id))
        .map((item) => item.name);
      for (const file of files) {
        const normalizedFile = {
          ...file,
          name: getUniqueImpulseResponseName(file.name, names),
        };
        normalizedFiles.push(normalizedFile);
        names = [normalizedFile.name, ...names];
      }
      if (normalizedFiles.length === 0) return;
      const normalizedFile = {
        ...normalizedFiles[0],
      };
      this.impulseResponseFiles = [
        ...normalizedFiles,
        ...this.impulseResponseFiles.filter(
          (item) => !normalizedFiles.some((file) => file.id === item.id),
        ),
      ];
      if (options?.select !== false) this.selectedImpulseResponseId = normalizedFile.id;
    },
    async reconcileSpatialAudioEffects() {
      if (!window.electron?.audioEffects?.reconcileAudioEffects) return;
      const previousFiles = this.impulseResponseFiles;
      const previousSelected = previousFiles.find(
        (item) => item.id === this.selectedImpulseResponseId,
      );
      const nextFiles = await window.electron.audioEffects.reconcileAudioEffects(
        previousFiles.map(toImpulseResponseFilePayload),
      );
      const nextIds = new Set(nextFiles.map((item) => item.id));
      const previousByResource = new Map(
        previousFiles.map((item) => [
          `${item.kind}\0${item.impulseResponsePath ?? ''}\0${item.vpfPath ?? ''}`,
          item,
        ]),
      );
      const nextMixById: Record<string, number> = {};
      for (const file of nextFiles) {
        const previous = previousByResource.get(
          `${file.kind}\0${file.impulseResponsePath ?? ''}\0${file.vpfPath ?? ''}`,
        );
        const saved =
          this.impulseResponseMixById?.[file.id] ??
          (previous ? this.impulseResponseMixById?.[previous.id] : undefined);
        if (Number.isFinite(saved)) nextMixById[file.id] = normalizeConvolutionMix(saved);
      }
      this.impulseResponseFiles = nextFiles;
      this.impulseResponseMixById = nextMixById;
      if (this.selectedImpulseResponseId && !nextIds.has(this.selectedImpulseResponseId)) {
        const migratedSelection = previousSelected
          ? nextFiles.find(
              (item) =>
                item.kind === previousSelected.kind &&
                item.impulseResponsePath === previousSelected.impulseResponsePath &&
                item.vpfPath === previousSelected.vpfPath,
            )
          : undefined;
        if (migratedSelection) {
          this.selectedImpulseResponseId = migratedSelection.id;
        } else {
          // The selected resource no longer exists. Clear the selection instead of silently
          // switching to another effect so playback and UI both return to the original sound.
          this.selectedImpulseResponseId = '';
          this.impulseResponseEnabled = false;
        }
      }
      if (nextFiles.length === 0) {
        this.selectedImpulseResponseId = '';
        this.impulseResponseEnabled = false;
      }
    },
    removeImpulseResponseFile(id: string) {
      const target = this.impulseResponseFiles.find((item) => item.id === id);
      this.impulseResponseFiles = this.impulseResponseFiles.filter((item) => item.id !== id);
      if (Object.prototype.hasOwnProperty.call(this.impulseResponseMixById, id)) {
        const remaining = { ...this.impulseResponseMixById };
        delete remaining[id];
        this.impulseResponseMixById = remaining;
      }
      if (this.artistAutoEffectOverrideId === id) {
        this.artistAutoEffectOverrideId = null;
      }
      if (this.selectedImpulseResponseId === id) {
        // Deleting the selected effect means returning to the original sound. Do not select
        // the next list item implicitly; the player subscription will unload the active DSP.
        this.selectedImpulseResponseId = '';
        this.impulseResponseEnabled = false;
      }
      const resourcePath = target?.impulseResponsePath ?? target?.vpfPath;
      if (resourcePath && window.electron?.audioEffects) {
        void window.electron.audioEffects.deleteAudioEffect(resourcePath);
      }
    },
    setSelectedImpulseResponse(id: string) {
      if (!this.impulseResponseFiles.some((item) => item.id === id)) return;
      this.$patch({
        dspProviderPresetJson: '',
        selectedImpulseResponseId: id,
        impulseResponseEnabled: true,
      });
      // 手动优先：覆盖与手动 revision 在底层选择落好后同步更新，避免控制器读到半完成状态。
      this.artistAutoEffectOverrideId = null;
      this.artistAutoEffectManualRevision += 1;
    },
    // 以下方法仅由歌手自动切换控制器调用，不递增 manualRevision，避免把自身动作误判为手动干预。
    setArtistAutoEffectOverride(id: string | null) {
      if (this.artistAutoEffectOverrideId === id) return;
      if (id !== null && !this.impulseResponseFiles.some((item) => item.id === id)) return;
      this.artistAutoEffectOverrideId = id;
    },
    failArtistAutoEffectOverride(id: string) {
      if (this.artistAutoEffectOverrideId !== id) return;
      if (!this.artistAutoEffectCooldownIds.includes(id)) {
        this.artistAutoEffectCooldownIds = [...this.artistAutoEffectCooldownIds, id];
      }
      this.artistAutoEffectOverrideId = null;
    },
    clearArtistAutoEffectCooldown() {
      if (this.artistAutoEffectCooldownIds.length) this.artistAutoEffectCooldownIds = [];
    },
    updateImpulseResponseArtistMetadata(
      updates: Array<{ id: string; artistId?: string; artistName?: string }>,
    ) {
      if (!updates.length) return;
      const byId = new Map(updates.map((item) => [item.id, item]));
      let changed = false;
      const nextFiles = this.impulseResponseFiles.map((file) => {
        const update = byId.get(file.id);
        if (!update || file.source !== 'artist') return file;
        const nextArtistId =
          file.artistId || (update.artistId ? String(update.artistId).trim() : '');
        const nextArtistName =
          file.artistName || (update.artistName ? String(update.artistName).trim() : '');
        if (nextArtistId === (file.artistId || '') && nextArtistName === (file.artistName || '')) {
          return file;
        }
        changed = true;
        return {
          ...file,
          artistId: nextArtistId || undefined,
          artistName: nextArtistName || undefined,
        };
      });
      // 必须替换整个数组引用，sqlitePersist 的浅字段 watch 才能捕获并写入 SQLite。
      if (changed) this.impulseResponseFiles = nextFiles;
    },
    renameImpulseResponseFile(id: string, name: string) {
      const normalizedName = getUniqueImpulseResponseName(
        name,
        this.impulseResponseFiles.filter((item) => item.id !== id).map((item) => item.name),
      );
      this.impulseResponseFiles = this.impulseResponseFiles.map((item) =>
        item.id === id ? { ...item, name: normalizedName } : item,
      );
    },
    getSelectedImpulseResponse(): SpatialAudioEffectEntry | null {
      if (!this.selectedImpulseResponseId) return null;
      return (
        this.impulseResponseFiles.find((item) => item.id === this.selectedImpulseResponseId) ?? null
      );
    },
    getEffectiveSelectedImpulseResponse(): SpatialAudioEffectEntry | null {
      if (this.artistAutoEffectOverrideId) {
        const overrideFile = this.impulseResponseFiles.find(
          (item) => item.id === this.artistAutoEffectOverrideId,
        );
        if (overrideFile) return overrideFile;
      }
      return this.getSelectedImpulseResponse();
    },
    getEffectiveImpulseResponseEnabled(): boolean {
      if (
        this.artistAutoEffectOverrideId &&
        this.impulseResponseFiles.some((item) => item.id === this.artistAutoEffectOverrideId)
      ) {
        return true;
      }
      return this.impulseResponseEnabled;
    },
    getImpulseResponseMix(id: string): number {
      const saved = this.impulseResponseMixById?.[id];
      if (Number.isFinite(saved)) return normalizeConvolutionMix(saved);
      return normalizeConvolutionMix(undefined);
    },
    setImpulseResponseMix(id: string, value: number) {
      if (!this.impulseResponseFiles.some((item) => item.id === id)) return;
      this.impulseResponseMixById = {
        ...this.impulseResponseMixById,
        [id]: normalizeConvolutionMix(value),
      };
    },
    addToSearchHistory(keyword: string) {
      const normalized = keyword.trim();
      if (!normalized) return;
      this.searchHistory = [
        normalized,
        ...this.searchHistory.filter((item) => item !== normalized),
      ].slice(0, 20);
    },
    removeFromSearchHistory(keyword: string) {
      this.searchHistory = this.searchHistory.filter((item) => item !== keyword);
    },
    clearSearchHistory() {
      this.searchHistory = [];
    },
    acceptUserAgreement() {
      this.userAgreementAccepted = true;
    },
    // 获取系统字体列表
    async fetchSystemFonts(): Promise<string[]> {
      if (!window.electron?.fonts) return [];
      try {
        const fonts = await window.electron.fonts.getAll();
        return (fonts ?? []).map((f: string) => f.replace(/^['"]+|['"]+$/g, ''));
      } catch {
        return [];
      }
    },
    // 构建全局 font-family 字符串
    buildGlobalFontFamily(): string {
      return buildFontFamily(this.globalFont);
    },
    // 构建歌词区域 font-family 字符串
    buildLyricFontFamily(): string {
      if (!this.lyricFont || this.lyricFont === 'follow') return this.buildGlobalFontFamily();
      return buildFontFamily(this.lyricFont);
    },
    // 歌词页皮肤配置：宿主只负责隔离与持久化，解释权归皮肤 defaults/validate。
    getLyricSkinConfig(skinKey: string): Record<string, unknown> | undefined {
      return this.lyricsPageSkinConfigs[skinKey];
    },
    patchLyricSkinConfig(skinKey: string, config: Record<string, unknown>) {
      this.lyricsPageSkinConfigs = {
        ...this.lyricsPageSkinConfigs,
        [skinKey]: { ...config },
      };
    },
    resetLyricSkinConfig(skinKey: string) {
      if (!(skinKey in this.lyricsPageSkinConfigs)) return;
      const next = { ...this.lyricsPageSkinConfigs };
      delete next[skinKey];
      this.lyricsPageSkinConfigs = next;
    },
    /** 按 key 谓词批量清理皮肤配置（如卸载插件时移除其孤儿配置），键格式知识归 lyricsPage 模块。 */
    removeLyricSkinConfigsWhere(predicate: (skinKey: string) => boolean) {
      const entries = Object.entries(this.lyricsPageSkinConfigs);
      const kept = entries.filter(([skinKey]) => !predicate(skinKey));
      if (kept.length === entries.length) return;
      this.lyricsPageSkinConfigs = Object.fromEntries(kept);
    },
  },
  persist: {
    omit: [
      'dspProviderPath',
      'artistAutoEffectOverrideId',
      'artistAutoEffectManualRevision',
      'artistAutoEffectCooldownIds',
      'windowBackground',
      'windowBackgroundActiveEnabled',
      'windowBackgroundActiveFrosted',
      'windowBackgroundSuspended',
      'windowBackgroundStrategy',
      'windowBackgroundTransparentMode',
      'supportsWindowFrost',
      'windowBackgroundLive',
      'windowBackgroundFrostLive',
      'windowFrostBackend',
      'windowBackgroundNeedsRestart',
      'windowBackgroundUnavailableReason',
    ],
  },
});
