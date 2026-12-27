<script setup lang="ts">
defineOptions({ name: 'lyric-page' });

// 壁纸窗口复用同一套歌词页：presentation 为 'wallpaper' 时只保留画面，隐藏全部操作控件
const props = defineProps<{
  presentation?: 'host' | 'wallpaper';
  /** 壁纸「仅歌词」模式：背景压成半透明黑，歌词直接浮在桌面壁纸上。 */
  clearBackground?: boolean;
  /** 壁纸窗口使用：写真皮肤的歌词收起状态由播放页决定（沿用原字段名兼容快照链路）。 */
  portraitCollapsed?: boolean;
  /** 壁纸配色自带的歌词颜色；空值表示跟随皮肤设置。 */
  lyricColor?: string;
  /**
   * 壁纸窗口里插件（皮肤）自己画歌词时为真。此时只让出内置歌词版面（工具栏 + 内置版式），
   * 插件自己的内容照常显示——插件页就挂在本组件内部，整页隐藏会把插件一起藏掉。
   */
  yieldLyricsToPlugin?: boolean;
}>();

import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { LYRIC_PAGE_INK, useSettingStore } from '@/stores/setting';
import { useLyricStore } from '@/stores/lyric';
import { useToastStore } from '@/stores/toast';
import { useThemeStore } from '@/stores/theme';
import { lyricPageColorVariables } from '@/theme/colors';
import { usePlayerControls } from '@/composables/usePlayerControls';
import { useLyricBackground } from './composables/useLyricBackground';
import { useLyricSkin } from './composables/useLyricSkin';
import {
  HOST_SKIN_KEYS,
  LYRIC_AUTO_COLLAPSE_DEFAULTS,
  LYRIC_SKIN_FULL_COVER_DEFAULTS,
  normalizeLyricSkinSettings,
  type LyricAutoCollapseConfig,
  type LyricSkinConfigFullCover,
} from './skins/config';
import { useLyricAutoCollapse } from './composables/useLyricAutoCollapse';
import { portraitLyricCollapsed } from './portraitCollapseState';
import { useLyricPageIsDark } from './composables/useLyricAppearance';
import { coverFallbackRevision } from '@/plugins/coverFallback';
import { resolveCoverDisplayUrl } from '@/utils/cover';
import { resolveTrimmedCoverUrl } from '@/utils/coverTrim';
import LyricPageTitlebar from './LyricPageTitlebar.vue';
import PluginLyricsPageView from '@/plugins/PluginLyricsPageView';
import {
  resolveLyricsPage,
  resolveLyricSkinKey,
  HOST_SKIN_PREFIX,
  setSkinsOpenHandler,
} from '@/plugins/lyricsPage';
import type { LyricsPageContribution } from '@/plugins/lyricsPage';
import { useLyricsPageContext, type LyricsPagePanel } from './composables/useLyricsPageContext';
import QualityPopover from '@/components/player/QualityPopover.vue';
import EffectPopover from '@/components/player/EffectPopover.vue';
import type { Song } from '@/models/song';
import Button from '@/components/ui/Button.vue';
import AddToPlaylistDialog from '@/components/music/AddToPlaylistDialog.vue';
import DynamicAlbumCover from '@/components/music/DynamicAlbumCover.vue';
import PlayerQueueDrawer from '@/components/music/PlayerQueueDrawer.vue';
import BarrageControls from '@/components/music/BarrageControls.vue';
import BarrageLayer from '@/components/music/BarrageLayer.vue';
import CommentDrawer from '@/components/music/CommentDrawer.vue';
import CoverMode from './CoverMode.vue';
import PortraitMode from './PortraitMode.vue';
import LyricMode from './LyricMode.vue';
import KtvBackground from './KtvBackground.vue';
import { loadAmllMode, loadFullCoverMode, loadKtvMode } from './loaders';
// Apple Music（AMLL）皮肤为异步组件：仅当该皮肤被使用时才加载其依赖。
const AmllMode = /* #__PURE__ */ defineAsyncComponent(loadAmllMode);
// 全屏封面基于 Apple Music 样式独立改编，同样按需加载。
const FullCoverMode = /* #__PURE__ */ defineAsyncComponent(loadFullCoverMode);
// KTV 模式同样按需加载。
const KtvMode = /* #__PURE__ */ defineAsyncComponent(loadKtvMode);
import LyricPlayerControls from './LyricPlayerControls.vue';
import LyricSettingsDrawer from './LyricSettingsDrawer.vue';
import { openSettingsDialog } from '@/composables/useSettingsDialog';
import LyricSourceDialog from './LyricSourceDialog.vue';
import LyricCopyDialog from './LyricCopyDialog.vue';
import LyricPageBackground from './LyricPageBackground.vue';
import { resolveLyricPageBackground } from '../../../shared/lyricPageBackground';
import {
  iconChevronLeft,
  iconChevronRight,
  iconList,
  iconArrowBarDown,
  iconArrowBarToUp,
  iconRotateCcw,
  iconRotateCw,
  iconRefreshCw,
  iconCopy,
} from '@/icons';

const isWallpaper = computed(() => props.presentation === 'wallpaper');
// 壁纸的「仅歌词」要露出系统桌面壁纸，页面不能自带不透明底色；
// 写真皮肤原本把底色写在行内样式里，会把桌面盖成纯黑。
const isClearWallpaper = computed(() => isWallpaper.value && props.clearBackground === true);

const barrageRef = ref<InstanceType<typeof BarrageLayer> | null>(null);

const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const barrageEnabled = computed({
  get: () => settingStore.lyricBarrageEnabled,
  set: (value: boolean) => {
    settingStore.lyricBarrageEnabled = value;
  },
});
const lyricStore = useLyricStore();
const toastStore = useToastStore();
const themeStore = useThemeStore();

const controls = usePlayerControls();
const {
  currentTrack,
  isQueueDrawerOpen,
  showAddToPlaylistDialog,
  addToPlaylistTrack,
  isPlaylistLoading,
  createdPlaylists,
  addToPlaybackQueues,
  handleOpenAddToPlaylist,
  handleAddToQueue,
  handleSelectPlaylist,
} = controls;

const skin = computed(() =>
  resolveLyricsPage(
    resolveLyricSkinKey(settingStore.lyricsPageProvider, settingStore.lyricViewMode),
  ),
);
/** 自定义皮肤（插件提供）；内置皮肤返回 null。 */
const pluginPage = computed<LyricsPageContribution | null>(() => {
  const current = skin.value;
  return current && !current.key.startsWith(HOST_SKIN_PREFIX)
    ? (current as LyricsPageContribution)
    : null;
});
const isBuiltinSkin = computed(() => !pluginPage.value);
const titlebar = computed(() => skin.value?.titlebar ?? 'host');
/** 自定义皮肤是否使用宿主右侧歌词工具按钮。 */
const pluginTools = computed(() => pluginPage.value?.tools ?? 'host');

// 背景主题色
const coverUrl = computed(() => currentTrack.value?.coverUrl);
// 歌词页是否深色：由外观模式设置（深色/浅色/跟随主程序）与主程序主题共同决定
const lyricIsDark = useLyricPageIsDark();
const { backgroundColor } = useLyricBackground(coverUrl, lyricIsDark);
const displayCoverUrl = computed(() => {
  void coverFallbackRevision.value;
  return resolveCoverDisplayUrl(coverUrl.value, 400, { scope: 'lyric-background' });
});

// 当前模式（由当前皮肤推导，内置皮肤才使用）
const viewMode = computed(() => {
  const key = skin.value?.key ?? `${HOST_SKIN_PREFIX}cover`;
  if (key === `${HOST_SKIN_PREFIX}portrait`) return 'portrait';
  if (key === `${HOST_SKIN_PREFIX}cover`) return 'cover';
  if (key === `${HOST_SKIN_PREFIX}amll`) return 'amll';
  if (key === `${HOST_SKIN_PREFIX}fullCover`) return 'fullCover';
  if (key === `${HOST_SKIN_PREFIX}ktv`) return 'ktv';
  return 'lyric';
});

// 全屏封面皮肤的设置项：其中「临时关闭透明与毛玻璃」决定是否挂起窗口效果（见下方 fullCoverLayout）。
const { settings: fullCoverSkinSettings } = useLyricSkin<LyricSkinConfigFullCover>(
  HOST_SKIN_KEYS.fullCover,
  LYRIC_SKIN_FULL_COVER_DEFAULTS,
);

// 背景设置：新字段未写入时按旧版「封面模糊 / 背景律动」开关推导。
const backgroundSettings = computed(() =>
  resolveLyricPageBackground({
    style: settingStore.lyricPageBackgroundStyle,
    fps: settingStore.lyricPageBackgroundFps,
    freezeOnPause: settingStore.lyricPageBackgroundFreezeOnPause,
    bassPulse: settingStore.lyricPageBackgroundBassPulse,
    legacyBlur: settingStore.lyricPageBackgroundBlur,
    legacyRhythm: settingStore.lyricPageBackgroundRhythm,
  }),
);
const backgroundStyleKind = computed(() => backgroundSettings.value.style);
/** 背景画布只接受非纯色样式（模板里由 hasCoverBackground 保证）。 */
const backgroundEffectStyle = computed(
  () => backgroundStyleKind.value as Exclude<typeof backgroundStyleKind.value, 'solid'>,
);
/** 模糊封面兜底层与动态背景都需要封面；纯色档不加载背景封面。 */
const hasCoverBackground = computed(() => backgroundStyleKind.value !== 'solid');
/** 毛玻璃窗口由系统背景接管，不再叠加播放页背景效果；壁纸「仅歌词」也不画背景；
 *  KTV 模式由背景视频接管画面，底层画布不空跑。 */
const backgroundEffectEnabled = computed(
  () =>
    !settingStore.effectiveWindowBackground.frosted &&
    viewMode.value !== 'portrait' &&
    viewMode.value !== 'ktv' &&
    !isClearWallpaper.value,
);

// 模糊背景封面 URL（用较小尺寸节省内存）
const blurCoverUrl = computed(() => {
  if (!hasCoverBackground.value || !displayCoverUrl.value) return '';
  const url = displayCoverUrl.value;
  // 替换尺寸参数为 400（模糊后不需要高分辨率）
  return url.replace(/\{size\}/g, '400').replace(/\/\d+(?=\/\d{8}\/)/, '/400');
});
const settledBlurCoverUrl = ref('');
let blurCoverSettleTimer: number | null = null;
const BLUR_COVER_SETTLE_MS = 180;
// 模糊背景图解码完成后再渐入：图片挂载即绘制会突然浮现（写真皮层有等价处理）
const blurImgLoaded = ref(false);

watch(
  blurCoverUrl,
  (url) => {
    if (blurCoverSettleTimer !== null) {
      window.clearTimeout(blurCoverSettleTimer);
      blurCoverSettleTimer = null;
    }
    if (!url) {
      settledBlurCoverUrl.value = '';
      return;
    }
    blurCoverSettleTimer = window.setTimeout(() => {
      blurCoverSettleTimer = null;
      settledBlurCoverUrl.value = url;
    }, BLUR_COVER_SETTLE_MS);
  },
  { immediate: true },
);

// 背景律动/景观由背景画布统一渲染：就绪前由静态模糊封面兜底。
const backgroundReady = ref(false);
/** 画布确实在展示：此时隐藏其下的静态模糊封面，避免两套背景叠加。 */
const isBackgroundVisible = computed(
  () => backgroundReady.value && hasCoverBackground.value && backgroundEffectEnabled.value,
);

// 切换背景样式时先收起背景层，等新画面就绪后再渐入。
watch([backgroundStyleKind, backgroundEffectEnabled], () => {
  backgroundReady.value = false;
});

// ===== 全屏封面（复刻 EchoMusicNext 的 fullCover 样式） =====
// 窄屏或无封面时不启用全屏封面，回落 Apple Music 版式；
// 有没有歌词（含加载中、纯文本歌词、暂无歌词）都不影响版式，始终使用全屏封面。
// 毛玻璃与透明窗口效果不得影响全屏封面版式：窗口背景只改变底层材质/透明度，
// 此时仍应保持整页封面布局，不能回落成双栏 Apple Music 样式。
const FULL_COVER_MIN_WIDTH = 768;
const readViewportWidth = () =>
  typeof window === 'undefined' ? 0 : Number(window.innerWidth) || 0;
const viewportWidth = ref(readViewportWidth());
const handleViewportResize = () => {
  viewportWidth.value = readViewportWidth();
};
const fullCoverConditionsMet = computed(
  () =>
    isBuiltinSkin.value &&
    viewMode.value === 'fullCover' &&
    viewportWidth.value > FULL_COVER_MIN_WIDTH &&
    Boolean(coverUrl.value),
);
// 整页封面大图：用大尺寸封面撑满左 60% 区域（next 解码上限 1600，这里取 1200 足够清晰）。
// 酷狗等图片 CDN 的尺寸写在路径段里（如 .../stdmusic/400/20200525/...），
// 与模糊兜底图一样把该路径段替换为 1200，否则拿到的仍是 400 原图放大。
const fullCoverBackdropUrl = computed(() => {
  void coverFallbackRevision.value;
  if (!coverUrl.value) return '';
  return resolveCoverDisplayUrl(coverUrl.value, 1200, { scope: 'lyric-background' })
    .replace(/\{size\}/g, '1200')
    .replace(/\/\d+(?=\/\d{8}\/)/, '/1200');
});
// 裁掉上下留白边后的展示地址（未裁切或裁切失败时回退原图地址）。
// 切歌时新封面需要裁边与解码，旧封面必须继续留在画面上，等新封面加载完成后再叠上去淡入，
// 否则每次切歌整张全屏封面会先消失再重建，壁纸看起来像被清空了一截。
const fullCoverBaseUrl = ref('');
const fullCoverIncomingUrl = ref('');
const fullCoverIncomingLoaded = ref(false);
const fullCoverImgFailed = ref(false);
// 静态封面实际裁掉的上下留白比例：动态封面视频按同一比例裁切，保持与静态封面一致的缩放。
const fullCoverBaseTrim = ref({ top: 0, bottom: 0 });
const fullCoverIncomingTrim = ref({ top: 0, bottom: 0 });
/** 已完成裁边（含无需裁切）的封面地址；未匹配当前封面时动态封面不启动。 */
const fullCoverTrimResolvedUrl = ref('');
/** 背景大图加载失败时回落 Apple Music 版式（对齐 next 的 failed 回退）。 */
const fullCoverLayout = computed(() => fullCoverConditionsMet.value && !fullCoverImgFailed.value);

// 整页封面版式实际绘制期间才临时关闭窗口透明/毛玻璃效果：只挂起渲染层效果并覆盖为不透明画面，
// 不改用户的窗口背景设置，切走皮肤或卸载歌词页即恢复。窄屏、无封面、封面加载失败都回落
// Apple Music 双栏版式，此时窗口效果照常生效，否则与设置项文案「进入全屏封面时」不符。
const shouldSuspendWindowBackground = computed(
  () =>
    !isWallpaper.value &&
    fullCoverLayout.value &&
    fullCoverSkinSettings.value.temporarilyDisableWindowEffects !== false,
);
watch(
  shouldSuspendWindowBackground,
  (suspend) => settingStore.setWindowBackgroundSuspended(suspend),
  { immediate: true },
);
/** 全屏封面大图挂在页面级背景层；壁纸「仅歌词」会隐藏整块背景层。 */
const fullCoverBackdropVisible = computed(() => fullCoverLayout.value && !isClearWallpaper.value);
/** 全屏封面动态封面：仅在开启、版式生效且当前封面裁切比例已就绪时加载。 */
const fullCoverDynamicEnabled = computed(
  () =>
    fullCoverBackdropVisible.value &&
    fullCoverSkinSettings.value.dynamicAlbumCover === true &&
    fullCoverTrimResolvedUrl.value !== '' &&
    fullCoverTrimResolvedUrl.value === fullCoverBackdropUrl.value,
);
const fullCoverDynamicTrim = computed(() =>
  fullCoverIncomingUrl.value && fullCoverTrimResolvedUrl.value === fullCoverBackdropUrl.value
    ? fullCoverIncomingTrim.value
    : fullCoverBaseTrim.value,
);

// 自动裁边需要先跨域解码图片再做画布像素检测：用序号作废过期任务并回收对象 URL。
const FULL_COVER_CROSSFADE_MS = 420;
let fullCoverTrimSeq = 0;
let fullCoverTrimAbort: AbortController | null = null;
let fullCoverBaseObjectUrl: string | null = null;
let fullCoverIncomingObjectUrl: string | null = null;
let fullCoverPromoteTimer: number | null = null;

const revokeFullCoverObjectUrl = (url: string | null) => {
  if (!url) return;
  URL.revokeObjectURL(url);
};

// 清掉尚未淡入完成的新封面；已经显示在底层的旧封面保持不动。
const clearFullCoverIncoming = () => {
  if (fullCoverPromoteTimer !== null) {
    window.clearTimeout(fullCoverPromoteTimer);
    fullCoverPromoteTimer = null;
  }
  revokeFullCoverObjectUrl(fullCoverIncomingObjectUrl);
  fullCoverIncomingObjectUrl = null;
  fullCoverIncomingUrl.value = '';
  fullCoverIncomingLoaded.value = false;
  fullCoverIncomingTrim.value = { top: 0, bottom: 0 };
};

// 条件不再满足（例如整页切回 Apple Music 版式或「仅歌词」隐藏背景）时彻底释放。
const clearFullCoverImages = () => {
  clearFullCoverIncoming();
  revokeFullCoverObjectUrl(fullCoverBaseObjectUrl);
  fullCoverBaseObjectUrl = null;
  fullCoverBaseUrl.value = '';
  fullCoverBaseTrim.value = { top: 0, bottom: 0 };
  fullCoverTrimResolvedUrl.value = '';
};

// 新封面完全淡入后再替换底图并回收旧对象 URL，保证交接期间画面上始终有封面。
const promoteFullCoverIncoming = () => {
  if (!fullCoverIncomingUrl.value) return;
  revokeFullCoverObjectUrl(fullCoverBaseObjectUrl);
  fullCoverBaseObjectUrl = fullCoverIncomingObjectUrl;
  fullCoverIncomingObjectUrl = null;
  fullCoverBaseUrl.value = fullCoverIncomingUrl.value;
  fullCoverIncomingUrl.value = '';
  fullCoverIncomingLoaded.value = false;
  fullCoverBaseTrim.value = fullCoverIncomingTrim.value;
};

const handleFullCoverIncomingLoaded = () => {
  if (!fullCoverIncomingUrl.value) return;
  fullCoverIncomingLoaded.value = true;
  if (fullCoverPromoteTimer !== null) window.clearTimeout(fullCoverPromoteTimer);
  fullCoverPromoteTimer = window.setTimeout(() => {
    fullCoverPromoteTimer = null;
    promoteFullCoverIncoming();
  }, FULL_COVER_CROSSFADE_MS);
};

const handleFullCoverIncomingError = () => {
  clearFullCoverImages();
  fullCoverImgFailed.value = true;
};

// 作废正在进行的裁边任务（含卸载场景），避免迟到的 Promise 回写状态或泄漏对象 URL。
const releaseFullCoverTrim = () => {
  fullCoverTrimSeq++;
  fullCoverTrimAbort?.abort();
  fullCoverTrimAbort = null;
  clearFullCoverImages();
};
watch(
  [fullCoverBackdropUrl, fullCoverConditionsMet, isClearWallpaper],
  ([url, conditionsMet, clearWallpaper]) => {
    const seq = (fullCoverTrimSeq += 1);
    fullCoverTrimAbort?.abort();
    fullCoverTrimAbort = null;
    // 新请求作废还没淡入完成的上一次结果；底层已显示的封面继续保留到新图就绪。
    clearFullCoverIncoming();
    fullCoverTrimResolvedUrl.value = '';
    fullCoverImgFailed.value = false;
    if (!url || !conditionsMet || clearWallpaper) {
      clearFullCoverImages();
      return;
    }
    const controller = new AbortController();
    fullCoverTrimAbort = controller;
    void resolveTrimmedCoverUrl(url, { signal: controller.signal }).then((result) => {
      if (seq !== fullCoverTrimSeq) {
        if (result.objectUrl) URL.revokeObjectURL(result.url);
        return;
      }
      fullCoverTrimAbort = null;
      fullCoverIncomingObjectUrl = result.objectUrl ? result.url : null;
      fullCoverIncomingLoaded.value = false;
      fullCoverIncomingTrim.value = result.trim ?? { top: 0, bottom: 0 };
      fullCoverTrimResolvedUrl.value = url;
      fullCoverIncomingUrl.value = result.url;
    });
  },
  { immediate: true },
);

// 歌词页分档配色：深色档保持历史值，浅色档为封面提亮浅调风格的配套中性色
const LYRIC_PAGE_PALETTES = {
  dark: {
    blurBase: '#000000', // 模糊封面底色
    fallbackBg: LYRIC_PAGE_INK, // 无封面主色时的兜底背景
    pluginBg: '#0a0f0e', // 插件皮肤页背景
    pluginFallbackBg: '#171718', // 插件皮肤页文字可读性计算的参考背景
    blurOverlay: 'rgba(0, 0, 0, 0.5)', // 模糊封面压暗遮罩
    dimOverlay: 'black', // 写真/封面兜底压暗遮罩
  },
  light: {
    blurBase: '#ffffff',
    fallbackBg: '#f5f5f7',
    pluginBg: '#f6f6f6',
    pluginFallbackBg: '#f6f6f6',
    blurOverlay: 'rgba(255, 255, 255, 0.55)',
    dimOverlay: 'white',
  },
} as const;
// KTV 模式固定深色舞台底，避免浅色主题下回退到亮背景导致白色描边歌词不可读
const lyricPalette = computed(() =>
  lyricIsDark.value || viewMode.value === 'ktv'
    ? LYRIC_PAGE_PALETTES.dark
    : LYRIC_PAGE_PALETTES.light,
);

/**
 * 模糊/景观背景上的压暗层。
 * 画布就绪后只加一层很轻的遮罩：mesh / soft 在渲染器里已经乘过 0.5，
 * 再叠原来的半透明黑会双重压暗成近黑；flow 与五种景观由 shader 自行压暗。
 * 画布未就绪（静态模糊封面兜底）时沿用原来的强遮罩保证文字可读。
 */
const blurOverlayStyle = computed(() => {
  if (!hasCoverBackground.value || !isBackgroundVisible.value) return undefined;
  return {
    background: lyricIsDark.value ? 'rgba(0, 0, 0, 0.16)' : 'rgba(255, 255, 255, 0.42)',
  };
});

// 背景样式
const backgroundStyle = computed(() => {
  if (viewMode.value === 'ktv') {
    return { backgroundColor: '#05060a' };
  }
  if (viewMode.value === 'portrait') {
    // 写真模式：封面背景启用时用底色承托，否则不设（让写真图片透出）
    if (hasCoverBackground.value && settledBlurCoverUrl.value) {
      return { backgroundColor: lyricPalette.value.blurBase };
    }
    return {};
  }
  // 启用封面背景（模糊封面 / 动态背景）时使用底色（图片叠加在上面）
  if (hasCoverBackground.value && settledBlurCoverUrl.value) {
    return { backgroundColor: lyricPalette.value.blurBase };
  }
  // 封面/歌词模式使用主题色
  if (backgroundColor.value) {
    return { backgroundColor: backgroundColor.value };
  }
  return { backgroundColor: lyricPalette.value.fallbackBg };
});

// 壁纸的「仅歌词」要露出系统桌面壁纸，页面不能自带不透明底色；
// 写真皮肤原本把底色写在行内样式里，会把桌面盖成纯黑。

const pageStyle = computed(() => ({
  ...lyricPageColorVariables(
    themeStore.accentColor,
    (isBuiltinSkin.value && backgroundStyle.value.backgroundColor) ||
      lyricPalette.value.pluginFallbackBg,
    // KTV 模式固定深色舞台：浅色主题下也使用浅色文字，避免顶栏/工具在视频上不可读
    lyricIsDark.value || viewMode.value === 'ktv',
  ),
  ...(isBuiltinSkin.value && viewMode.value === 'portrait' && !isClearWallpaper.value
    ? backgroundStyle.value
    : {}),
  // 分档背景变量：供 scoped CSS 与子皮肤（写真兜底/遮罩/插件页）引用
  '--lyric-page-bg': lyricPalette.value.fallbackBg,
  '--lyric-blur-overlay-bg': lyricPalette.value.blurOverlay,
  '--lyric-dim-overlay-bg': lyricPalette.value.dimOverlay,
  '--lyric-plugin-bg': lyricPalette.value.pluginBg,
  // 同步警告胶囊：深色档用亮黄、浅色档用深琥珀保证对比度
  '--lyric-warning-color': lyricIsDark.value ? 'rgba(255, 200, 50, 0.85)' : '#b45309',
  '--lyric-warning-bg': lyricIsDark.value ? 'rgba(255, 200, 50, 0.1)' : 'rgba(180, 83, 9, 0.08)',
}));

// 设置 Drawer：'skins' 为换肤面板（点皮肤卡进入该皮肤设置），'settings' 直接进入当前皮肤设置
const isSettingsOpen = ref(false);
const settingsView = ref<'skins' | 'settings'>('skins');
const openSettings = (view: 'skins' | 'settings') => {
  settingsView.value = view;
  isSettingsOpen.value = true;
};

// 写真模式 ref
const portraitModeRef = ref<InstanceType<typeof PortraitMode> | null>(null);

// 评论抽屉
const isCommentDrawerOpen = ref(false);
const commentTrack = ref<Song | null>(null);
const isQualityOpen = ref(false);
const isEffectOpen = ref(false);
const openComments = () => {
  if (!currentTrack.value) throw new Error('当前没有歌曲');
  commentTrack.value = { ...currentTrack.value };
  isCommentDrawerOpen.value = true;
};
const closePlaybackPanels = () => {
  isQueueDrawerOpen.value = false;
  isCommentDrawerOpen.value = false;
  showAddToPlaylistDialog.value = false;
  lyricStore.sourceDialogOpen = false;
  isQualityOpen.value = false;
  isEffectOpen.value = false;
};
const closePanels = () => {
  isSettingsOpen.value = false;
  settingsView.value = 'skins';
  closePlaybackPanels();
};
const openPanel = async (panel: LyricsPagePanel) => {
  if (
    ![
      'queue',
      'lyrics-picker',
      'quality-picker',
      'audio-effects',
      'comments',
      'add-to-playlist',
      'settings',
    ].includes(panel)
  ) {
    throw new Error('未知的播放页歌词面板');
  }
  if (['lyrics-picker', 'comments', 'add-to-playlist'].includes(panel) && !currentTrack.value) {
    throw new Error('当前没有歌曲');
  }
  if (panel === 'add-to-playlist' && !controls.canAddToPlaylist.value) {
    throw new Error('请先登录后添加到歌单');
  }
  closePanels();
  switch (panel) {
    case 'queue':
      isQueueDrawerOpen.value = true;
      break;
    case 'lyrics-picker':
      lyricStore.sourceDialogOpen = true;
      break;
    case 'quality-picker':
      isQualityOpen.value = true;
      break;
    case 'audio-effects':
      isEffectOpen.value = true;
      break;
    case 'comments':
      openComments();
      break;
    case 'add-to-playlist':
      await handleOpenAddToPlaylist();
      break;
    case 'settings':
      openSettings('skins');
      break;
  }
};
const pageContext = useLyricsPageContext(
  controls,
  titlebar,
  openPanel,
  closePanels,
  {
    enabled: barrageEnabled,
    send: (content: string) => barrageRef.value?.onSent(content),
  },
  { wallpaper: isWallpaper, clearBackground: isClearWallpaper },
);
watch(pluginPage, (next, previous) => {
  // The host skin drawer owns the switch and must remain open for further selections.
  if (next !== previous) closePlaybackPanels();
  // 仅当 provider 指向自定义皮肤但解析失败时才提示；用户主动切换到内置皮肤不提示
  if (previous && !next && !settingStore.lyricsPageProvider.startsWith(HOST_SKIN_PREFIX)) {
    toastStore.warning('自定义歌词页不可用，已恢复默认歌词页');
    settingStore.lyricsPageProvider = `${HOST_SKIN_PREFIX}cover`;
  }
});

// 鼠标活动状态（写真收起时控制按钮显隐；其它内置皮肤用于唤醒自动隐藏的控制栏）
const isMouseActive = ref(false);
let mouseActiveTimer: number | null = null;

const handlePageMouseMove = () => {
  if (isWallpaper.value) return;
  handleCollapseMouseMove();
  isMouseActive.value = true;
  if (mouseActiveTimer) window.clearTimeout(mouseActiveTimer);
  mouseActiveTimer = window.setTimeout(() => {
    isMouseActive.value = false;
    mouseActiveTimer = null;
  }, 3000);
};

// 内容区域 hover 状态（控制工具按钮显隐）
const isContentHovered = ref(false);

const handleContentEnter = () => {
  isContentHovered.value = true;
};

const handleContentLeave = () => {
  isContentHovered.value = false;
};

// 写真收起歌词本身；其它内置皮肤歌词不变，仅延迟隐藏底部控制栏。配置按皮肤键隔离。
type AutoCollapsePageSettings = LyricAutoCollapseConfig & { collapseHideControls?: boolean };
const activeCollapseSkinKey = computed(() => skin.value?.key ?? HOST_SKIN_KEYS.cover);
const activeCollapseDefaults = computed<Record<string, unknown>>(
  () =>
    (skin.value?.settings?.defaults as Record<string, unknown> | undefined) ??
    LYRIC_AUTO_COLLAPSE_DEFAULTS,
);
const autoCollapseSettings = computed<AutoCollapsePageSettings>(() => {
  const normalized = normalizeLyricSkinSettings(
    activeCollapseDefaults.value,
    settingStore.lyricsPageSkinConfigs[activeCollapseSkinKey.value],
  );
  const result: AutoCollapsePageSettings = {
    autoCollapseEnabled: normalized.autoCollapseEnabled === true,
    autoCollapseDelay: Number(normalized.autoCollapseDelay) || 5,
  };
  if (viewMode.value === 'portrait') {
    result.collapseHideControls = normalized.collapseHideControls === true;
  }
  return result;
});

const {
  isLyricCollapsed,
  isControlsHidden,
  isControlsRevealed,
  handleCollapseClick: handleLyricCollapseClick,
  handleMouseMove: handleCollapseMouseMove,
  handleWheel: handleCollapseWheel,
} = useLyricAutoCollapse({
  mode: computed(() => (viewMode.value === 'portrait' ? 'lyric' : 'controls')),
  settings: autoCollapseSettings,
  skinKey: activeCollapseSkinKey,
  enabled: computed(
    () => !isWallpaper.value && isBuiltinSkin.value && props.yieldLyricsToPlugin !== true,
  ),
  forcedCollapsed: computed(() =>
    isWallpaper.value && viewMode.value === 'portrait'
      ? (props.portraitCollapsed ?? false)
      : undefined,
  ),
  onCollapsedChange: (collapsed) => {
    // 主窗口是唯一写入方，同步给动态壁纸窗口；壁纸窗口自身只被动接收
    if (!isWallpaper.value) portraitLyricCollapsed.value = collapsed;
  },
});

// 歌词收起仅写真使用；底部控制栏隐藏则按皮肤区分：写真跟随歌词收起，其它皮肤独立隐藏控制栏
const isCollapsed = computed(
  () => isBuiltinSkin.value && viewMode.value === 'portrait' && isLyricCollapsed.value,
);
const hidePlayerControls = computed(() => {
  if (!isBuiltinSkin.value || isWallpaper.value) return false;
  if (viewMode.value === 'portrait') {
    return (
      isCollapsed.value &&
      autoCollapseSettings.value.collapseHideControls === true &&
      !isControlsRevealed.value
    );
  }
  return isControlsHidden.value;
});

// 歌词工具按钮
const hasLyrics = computed(() => lyricStore.displayLines.length > 0);

// 单曲歌词微调步长（秒），来自通用歌词设置，兜底 0.5s
const lyricOffsetStep = computed(() => {
  const step = Number(settingStore.lyricOffsetStep);
  return Number.isFinite(step) && step > 0 ? step : 0.5;
});
const lyricOffsetStepLabel = computed(() => `${lyricOffsetStep.value.toFixed(1)}s`);

const handleOffsetAdjust = (direction: 1 | -1) => {
  const deltaMs = direction * Math.round(lyricOffsetStep.value * 1000);
  const newOffset = lyricStore.adjustTimeOffset(deltaMs);
  const sign = newOffset >= 0 ? '+' : '';
  toastStore.success(`单曲歌词偏移: ${sign}${(newOffset / 1000).toFixed(1)}s`);
  lyricStore.updateCurrentIndex(playerStore.currentTime);
};

const handleOffsetReset = () => {
  lyricStore.resetTimeOffset();
  toastStore.success('单曲歌词偏移已重置');
  lyricStore.updateCurrentIndex(playerStore.currentTime);
};

const isCopyDialogOpen = ref(false);

// 确保歌词加载
const currentTrackLyricHash = computed(() =>
  String(currentTrack.value?.hash ?? currentTrack.value?.id ?? '').trim(),
);

const ensureLyricsForCurrentTrack = () => {
  // 壁纸窗口是只读镜像：整份歌词（含译文/音译/同步状态）都由主窗口的快照送过来，
  // 它自己再请求一遍既多打一枪网络，又可能用较旧的响应覆盖掉快照刚写好的歌词。
  if (isWallpaper.value) return;
  const track = currentTrack.value;
  if (!track) return;

  const lyricHash = currentTrackLyricHash.value;
  if (!lyricHash) {
    if (lyricStore.lines.length === 0) lyricStore.clear('', '暂无歌词');
    return;
  }

  if (lyricStore.loadedHash !== lyricHash) {
    if (track.lyric) {
      lyricStore.setLyric(track.lyric, lyricHash);
    } else if (lyricStore.lines.length === 0) {
      lyricStore.clear(lyricHash, '歌词加载中...');
    }
  }

  void lyricStore.fetchLyrics(lyricHash, {
    preserveCurrent: Boolean(track.lyric),
    duration: track.duration ? track.duration * 1000 : undefined,
    track,
  });
};

// 关闭歌词页
const closeLyricPage = () => {
  playerStore.toggleLyricView(false);
};

// 键盘事件
const handleKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  // Modal dialogs own Escape and focus restoration, including dialogs above our drawers.
  if (document.querySelector('[role="dialog"][data-dialog-stack-interactive="true"]')) return;
  // Handle our panels before their window listeners can close them and expose the page.
  const openPanelRefs = [
    showAddToPlaylistDialog,
    isEffectOpen,
    isQualityOpen,
    isCommentDrawerOpen,
    isQueueDrawerOpen,
    isSettingsOpen,
  ];
  if (lyricStore.sourceDialogOpen) {
    lyricStore.sourceDialogOpen = false;
  } else {
    const panel = openPanelRefs.find((value) => value.value);
    if (panel) panel.value = false;
    else {
      // Let nested plugin/host dialogs process Escape themselves.
      if (
        Array.from(document.querySelectorAll('[role="dialog"]')).some(
          (el) => el.getAttribute('aria-hidden') !== 'true' && el.getClientRects().length > 0,
        )
      )
        return;
      closeLyricPage();
    }
  }
  event.preventDefault();
  event.stopImmediatePropagation();
};

watch(
  () => currentTrack.value?.id,
  () => {
    ensureLyricsForCurrentTrack();
  },
  { immediate: true },
);

onMounted(() => {
  ensureLyricsForCurrentTrack();
  window.addEventListener('keydown', handleKeydown, true);
  window.addEventListener('resize', handleViewportResize);
  // 注册换肤面板打开回调，供插件通过 ctx.ui.lyricsPage.openSkins() 调用
  setSkinsOpenHandler(() => openSettings('skins'));
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown, true);
  window.removeEventListener('resize', handleViewportResize);
  releaseFullCoverTrim();
  // 离开歌词页时恢复窗口透明/毛玻璃效果（只清掉歌词页自己的临时挂起）。
  settingStore.setWindowBackgroundSuspended(false);
  closePanels();
  if (mouseActiveTimer) window.clearTimeout(mouseActiveTimer);
  if (blurCoverSettleTimer !== null) window.clearTimeout(blurCoverSettleTimer);
  setSkinsOpenHandler(null);
});
</script>

<template>
  <div
    class="lyric-page fixed inset-0 z-1300 h-screen w-screen overflow-hidden select-none transition-colors duration-500"
    :data-lyric-transition="
      isBuiltinSkin && ['cover', 'amll'].includes(viewMode) ? 'cover' : 'panel'
    "
    :class="{
      'is-portrait': isBuiltinSkin && viewMode === 'portrait',
      'is-plugin-page': !!pluginPage,
      'is-clear-wallpaper': isWallpaper && props.clearBackground,
      'is-plugin-lyrics': props.yieldLyricsToPlugin === true,
    }"
    :style="pageStyle"
    @mousemove="handlePageMouseMove"
  >
    <div
      v-if="isBuiltinSkin && viewMode !== 'portrait'"
      class="lyric-background"
      :style="backgroundStyle"
      aria-hidden="true"
    >
      <!-- 模糊封面兜底 / 背景画布；画布就绪后隐藏静态封面，避免两套背景叠加 -->
      <div v-if="hasCoverBackground" class="lyric-blur-bg">
        <img
          v-if="settledBlurCoverUrl"
          :src="settledBlurCoverUrl"
          class="lyric-blur-bg-img"
          :class="{
            'is-loaded': blurImgLoaded,
            'lyric-blur-bg-img--animated': isBackgroundVisible,
          }"
          @load="blurImgLoaded = true"
        />
        <LyricPageBackground
          v-if="backgroundEffectEnabled"
          :background-style="backgroundEffectStyle"
          :cover-url="settledBlurCoverUrl"
          :playing="playerStore.isPlaying"
          :freeze-on-pause="backgroundSettings.freezeOnPause"
          :fps="backgroundSettings.fps"
          :bass-pulse="backgroundSettings.bassPulse"
          @ready="backgroundReady = $event"
        />
        <div class="lyric-blur-bg-overlay" :style="blurOverlayStyle"></div>
      </div>
      <!-- KTV 模式背景视频：歌曲 MV / 服务端兜底背景视频，失败或关闭时保持透明回退普通背景 -->
      <KtvBackground v-if="isBuiltinSkin && viewMode === 'ktv' && !isClearWallpaper" />
      <!-- 全屏封面：左侧 60% 封面大图叠在背景样式之上，右缘渐隐 + 上下压暗
           （复刻 next lyric-fluid.frag 的 full 分支） -->
      <div v-if="fullCoverBackdropVisible" class="lyric-full-cover-bg">
        <div class="lyric-full-cover-art">
          <!-- 底图：旧封面，新封面淡入期间保持可见；新图完全显示后才替换 -->
          <img
            v-if="fullCoverBaseUrl"
            :key="`base:${fullCoverBaseUrl}`"
            :src="fullCoverBaseUrl"
            class="lyric-full-cover-img is-loaded"
            alt=""
          />
          <!-- 新封面：加载完成后叠在旧封面上方淡入 -->
          <img
            v-if="fullCoverIncomingUrl"
            :key="`incoming:${fullCoverIncomingUrl}`"
            :src="fullCoverIncomingUrl"
            class="lyric-full-cover-img lyric-full-cover-img--incoming"
            :class="{ 'is-loaded': fullCoverIncomingLoaded }"
            alt=""
            @load="handleFullCoverIncomingLoaded"
            @error="handleFullCoverIncomingError"
          />
          <!-- 动态封面：使用与裁切后静态封面相同的裁切比例与缩放大小覆盖在静态封面之上 -->
          <DynamicAlbumCover
            v-if="fullCoverDynamicEnabled"
            :enabled="true"
            :url="''"
            :album-audio-id="currentTrack?.albumAudioId || currentTrack?.mixSongId"
            :album-id="currentTrack?.albumId"
            :active="playerStore.isPlaying"
            :show-poster="false"
            :border-radius="0"
            :trim-top="fullCoverDynamicTrim.top"
            :trim-bottom="fullCoverDynamicTrim.bottom"
            class="lyric-full-cover-dynamic"
          />
          <div class="lyric-full-cover-shade"></div>
        </div>
      </div>
    </div>

    <!-- Always the lyric overlay header, not MainLayout's TitleBar. -->
    <LyricPageTitlebar v-if="titlebar === 'host' && !isWallpaper" @close="closeLyricPage" />

    <!-- 弹幕层：对所有皮肤统一渲染 -->
    <BarrageLayer
      ref="barrageRef"
      v-model:enabled="barrageEnabled"
      type="song"
      :hash="currentTrack?.hash || ''"
      :name="currentTrack?.name"
      :playing="playerStore.isPlaying"
    />

    <!-- 自定义皮肤页面：内容完全由插件控制，插件可通过 ctx.ui.components 自行引入宿主组件 -->
    <div
      v-if="pluginPage"
      class="plugin-lyrics-content"
      :class="{ 'with-host-titlebar': titlebar === 'host' }"
      @mouseenter="handleContentEnter"
      @mouseleave="handleContentLeave"
    >
      <PluginLyricsPageView
        :key="pluginPage.revision"
        :contribution="pluginPage"
        :page="pageContext"
      />
    </div>

    <!-- 自定义皮肤右侧歌词工具按钮 -->
    <div
      v-if="pluginPage && pluginTools === 'host' && !isWallpaper"
      class="lyric-page-tools no-drag"
      :style="{
        opacity: isContentHovered ? 1 : 0,
        pointerEvents: isContentHovered ? 'auto' : 'none',
      }"
      @mouseenter="handleContentEnter"
      @mouseleave="handleContentLeave"
    >
      <!-- 上组：歌词来源 / 时间调整 -->
      <div class="lyric-page-tools-group">
        <Button
          tooltip="选择歌词"
          variant="secondary"
          size="icon"
          class="action-icon lyric-page-tool-btn"
          aria-label="选择歌词"
          @click="lyricStore.sourceDialogOpen = true"
        >
          <Icon :icon="iconList" width="14" height="14" />
        </Button>
        <Button
          :tooltip="`歌词后退 ${lyricOffsetStepLabel}`"
          v-if="hasLyrics"
          variant="secondary"
          size="icon"
          class="action-icon lyric-page-tool-btn"
          :aria-label="`歌词后退 ${lyricOffsetStepLabel}`"
          @click="handleOffsetAdjust(-1)"
        >
          <Icon :icon="iconRotateCcw" width="15" height="15" />
        </Button>
        <Button
          :tooltip="`歌词前进 ${lyricOffsetStepLabel}`"
          v-if="hasLyrics"
          variant="secondary"
          size="icon"
          class="action-icon lyric-page-tool-btn"
          :aria-label="`歌词前进 ${lyricOffsetStepLabel}`"
          @click="handleOffsetAdjust(1)"
        >
          <Icon :icon="iconRotateCw" width="15" height="15" />
        </Button>
        <Button
          tooltip="重置单曲偏移"
          v-if="hasLyrics"
          variant="secondary"
          size="icon"
          class="action-icon lyric-page-tool-btn"
          :style="{
            visibility: lyricStore.currentTrackTimeOffset !== 0 ? 'visible' : 'hidden',
          }"
          aria-label="重置单曲偏移"
          @click="handleOffsetReset"
        >
          <Icon :icon="iconRefreshCw" width="14" height="14" />
        </Button>
      </div>

      <!-- 下组：翻译/音译/复制 -->
      <div v-if="hasLyrics" class="lyric-page-tools-group">
        <Button
          tooltip="翻译"
          v-if="lyricStore.hasTranslation"
          size="icon"
          class="action-icon lyric-page-tool-btn"
          :variant="lyricStore.wantTranslation ? 'primary' : 'secondary'"
          :aria-pressed="lyricStore.wantTranslation"
          aria-label="翻译"
          @click="lyricStore.wantTranslation = !lyricStore.wantTranslation"
        >
          译
        </Button>
        <Button
          tooltip="音译"
          v-if="lyricStore.hasRomanization"
          size="icon"
          class="action-icon lyric-page-tool-btn"
          :variant="lyricStore.wantRomanization ? 'primary' : 'secondary'"
          :aria-pressed="lyricStore.wantRomanization"
          aria-label="音译"
          @click="lyricStore.wantRomanization = !lyricStore.wantRomanization"
        >
          音
        </Button>
        <Button
          tooltip="复制歌词"
          variant="secondary"
          size="icon"
          class="action-icon lyric-page-tool-btn"
          aria-label="复制歌词"
          @click="isCopyDialogOpen = true"
        >
          <Icon :icon="iconCopy" width="14" height="14" />
        </Button>
      </div>
    </div>

    <template v-else>
      <!-- 顶部工具栏：左侧收起按钮，居中写真切换或歌曲信息 -->
      <div v-if="props.yieldLyricsToPlugin !== true" class="lyric-page-toolbar no-drag">
        <!-- 左侧：展开/折叠按钮（仅写真收起歌词时使用） -->
        <div class="toolbar-left">
          <Button
            v-if="viewMode === 'portrait' && !isWallpaper"
            variant="secondary"
            size="none"
            type="button"
            class="portrait-collapse-btn"
            :style="{
              opacity: isCollapsed && !isMouseActive ? 0 : 1,
              pointerEvents: isCollapsed && !isMouseActive ? 'none' : 'auto',
            }"
            :aria-expanded="!isCollapsed"
            :tooltip="isCollapsed ? '展开歌词' : '收起歌词'"
            tooltip-side="bottom"
            @click="handleLyricCollapseClick()"
          >
            <Icon
              :icon="isCollapsed ? iconArrowBarToUp : iconArrowBarDown"
              width="16"
              height="16"
            />
          </Button>
        </div>

        <!-- 中间：轮播切换按钮 或 歌曲信息（歌词模式） -->
        <div class="toolbar-center">
          <div v-if="viewMode === 'lyric' || viewMode === 'ktv'" class="toolbar-song-info">
            <span class="toolbar-song-title">{{ currentTrack?.name || '未在播放' }}</span>
            <span v-if="currentTrack?.artist" class="toolbar-song-artist">{{
              currentTrack.artist
            }}</span>
          </div>
          <div
            v-else-if="
              viewMode === 'portrait' &&
              portraitModeRef &&
              portraitModeRef.artistPortraitUrls?.length > 1
            "
            class="portrait-switcher soft-neutral-action"
            role="group"
            aria-label="写真切换"
            :aria-hidden="isCollapsed"
            :inert="isCollapsed"
            :style="{
              opacity: isCollapsed ? 0 : 1,
              pointerEvents: isCollapsed ? 'none' : 'auto',
            }"
          >
            <Button
              variant="ghost"
              size="none"
              type="button"
              class="portrait-switcher-btn"
              tooltip="上一张写真"
              tooltip-side="bottom"
              @click="portraitModeRef.showPreviousPortrait()"
            >
              <Icon :icon="iconChevronLeft" width="14" height="14" />
            </Button>
            <span class="portrait-switcher-label">{{ portraitModeRef.portraitCounterLabel }}</span>
            <Button
              variant="ghost"
              size="none"
              type="button"
              class="portrait-switcher-btn"
              tooltip="下一张写真"
              tooltip-side="bottom"
              @click="portraitModeRef.showNextPortrait()"
            >
              <Icon :icon="iconChevronRight" width="14" height="14" />
            </Button>
          </div>
        </div>
      </div>

      <!-- 主内容区域：插件接管歌词时整块卸载，宿主不再逐帧算遮罩（AMLL 那套很吃主线程） -->
      <div v-if="props.yieldLyricsToPlugin !== true" class="lyric-page-body">
        <div
          class="lyric-page-content"
          @mouseenter="handleContentEnter"
          @mouseleave="handleContentLeave"
          @wheel.passive="handleCollapseWheel"
        >
          <CoverMode v-if="viewMode === 'cover'" :color-override="lyricColor" />
          <PortraitMode
            v-else-if="viewMode === 'portrait'"
            ref="portraitModeRef"
            :collapsed="isCollapsed"
            :color-override="lyricColor"
          />
          <AmllMode v-else-if="viewMode === 'amll'" :color-override="lyricColor" />
          <FullCoverMode
            v-else-if="viewMode === 'fullCover'"
            :color-override="lyricColor"
            :full-cover="fullCoverLayout"
          />
          <KtvMode v-else-if="viewMode === 'ktv'" :interactive="!isWallpaper" />
          <LyricMode v-else :color-override="lyricColor" />
        </div>

        <!-- 歌词同步警告 -->
        <div v-if="lyricStore.lyricSyncWarning" class="lyric-sync-warning">
          播放时长与原曲存在差异，歌词可能不同步
        </div>

        <!-- 底部控制栏 -->
        <LyricPlayerControls
          v-if="!isWallpaper"
          :style="{
            opacity: hidePlayerControls ? 0 : 1,
            maxHeight: hidePlayerControls ? '0px' : '200px',
            overflow: hidePlayerControls ? 'hidden' : 'visible',
            pointerEvents: hidePlayerControls ? 'none' : undefined,
            transition: 'opacity 0.5s ease, max-height 0.5s ease',
          }"
          @open-queue="isQueueDrawerOpen = true"
          @open-comment="openComments"
          @open-add-to-playlist="handleOpenAddToPlaylist"
          @open-skins="openSettings('skins')"
        >
          <template #barrage="{ open, onUpdateOpen }">
            <BarrageControls
              v-model="barrageEnabled"
              variant="lyric"
              :open="open"
              :resource="{
                type: 'song-barrage',
                hash: currentTrack?.hash || '',
                name: currentTrack?.name,
              }"
              @update:open="onUpdateOpen?.($event)"
              @sent="barrageRef?.onSent($event)"
            />
          </template>
        </LyricPlayerControls>
      </div>

      <!-- 歌词工具按钮：从右上方固定起点排列 -->
      <div
        class="lyric-page-tools no-drag"
        :style="{
          opacity: isContentHovered ? 1 : 0,
          pointerEvents: isContentHovered ? 'auto' : 'none',
        }"
        @mouseenter="handleContentEnter"
        @mouseleave="handleContentLeave"
      >
        <!-- 上组：歌词来源 / 时间调整 -->
        <div class="lyric-page-tools-group">
          <Button
            tooltip="选择歌词"
            variant="secondary"
            size="icon"
            class="action-icon lyric-page-tool-btn"
            aria-label="选择歌词"
            @click="lyricStore.sourceDialogOpen = true"
          >
            <Icon :icon="iconList" width="14" height="14" />
          </Button>
          <Button
            :tooltip="`歌词后退 ${lyricOffsetStepLabel}`"
            v-if="hasLyrics"
            variant="secondary"
            size="icon"
            class="action-icon lyric-page-tool-btn"
            :aria-label="`歌词后退 ${lyricOffsetStepLabel}`"
            @click="handleOffsetAdjust(-1)"
          >
            <Icon :icon="iconRotateCcw" width="15" height="15" />
          </Button>
          <Button
            :tooltip="`歌词前进 ${lyricOffsetStepLabel}`"
            v-if="hasLyrics"
            variant="secondary"
            size="icon"
            class="action-icon lyric-page-tool-btn"
            :aria-label="`歌词前进 ${lyricOffsetStepLabel}`"
            @click="handleOffsetAdjust(1)"
          >
            <Icon :icon="iconRotateCw" width="15" height="15" />
          </Button>
          <Button
            tooltip="重置单曲偏移"
            v-if="hasLyrics"
            variant="secondary"
            size="icon"
            class="action-icon lyric-page-tool-btn"
            :style="{
              visibility: lyricStore.currentTrackTimeOffset !== 0 ? 'visible' : 'hidden',
            }"
            aria-label="重置单曲偏移"
            @click="handleOffsetReset"
          >
            <Icon :icon="iconRefreshCw" width="14" height="14" />
          </Button>
        </div>

        <!-- 下组：翻译/音译/复制 -->
        <div v-if="hasLyrics" class="lyric-page-tools-group">
          <Button
            tooltip="翻译"
            v-if="lyricStore.hasTranslation"
            size="icon"
            class="action-icon lyric-page-tool-btn"
            :variant="lyricStore.wantTranslation ? 'primary' : 'secondary'"
            :aria-pressed="lyricStore.wantTranslation"
            aria-label="翻译"
            @click="lyricStore.wantTranslation = !lyricStore.wantTranslation"
          >
            译
          </Button>
          <Button
            tooltip="音译"
            v-if="lyricStore.hasRomanization"
            size="icon"
            class="action-icon lyric-page-tool-btn"
            :variant="lyricStore.wantRomanization ? 'primary' : 'secondary'"
            :aria-pressed="lyricStore.wantRomanization"
            aria-label="音译"
            @click="lyricStore.wantRomanization = !lyricStore.wantRomanization"
          >
            音
          </Button>
          <Button
            tooltip="复制歌词"
            variant="secondary"
            size="icon"
            class="action-icon lyric-page-tool-btn"
            aria-label="复制歌词"
            @click="isCopyDialogOpen = true"
          >
            <Icon :icon="iconCopy" width="14" height="14" />
          </Button>
        </div>
      </div>
    </template>

    <!-- Shared host panels remain available to replacement pages. -->
    <div v-if="isQualityOpen || isEffectOpen" class="plugin-audio-panel-anchor no-drag">
      <QualityPopover v-if="isQualityOpen" v-model:open="isQualityOpen" />
      <EffectPopover v-if="isEffectOpen" v-model:open="isEffectOpen" />
    </div>

    <!-- 设置 Drawer -->
    <LyricSettingsDrawer
      v-model:open="isSettingsOpen"
      :view="settingsView"
      @update:view="settingsView = $event"
      @open-global-settings="
        isSettingsOpen = false;
        openSettingsDialog('lyric');
      "
    />

    <LyricSourceDialog
      v-model:open="lyricStore.sourceDialogOpen"
      :hash="currentTrackLyricHash"
      :duration="playerStore.duration || currentTrack?.duration || 0"
      :title="currentTrack?.name || currentTrack?.title"
      :artist="currentTrack?.artist"
      :embedded-title="currentTrack?.embeddedMetadata?.title"
      :embedded-artist="currentTrack?.embeddedMetadata?.artist"
      :embedded-lyric="currentTrack?.embeddedMetadata?.lyric"
      :album-audio-id="currentTrack?.albumAudioId ?? currentTrack?.mixSongId"
    />

    <LyricCopyDialog v-model:open="isCopyDialogOpen" />

    <!-- 播放队列抽屉 -->
    <PlayerQueueDrawer v-model:open="isQueueDrawerOpen" />

    <!-- 评论抽屉 -->
    <CommentDrawer
      v-if="commentTrack"
      v-model:open="isCommentDrawerOpen"
      :resourceId="
        commentTrack.mixSongId ? String(commentTrack.mixSongId) : String(commentTrack.id)
      "
      resourceType="music"
      :mixSongId="commentTrack.mixSongId ? String(commentTrack.mixSongId) : String(commentTrack.id)"
      :hash="commentTrack.hash || undefined"
      title="评论"
    />

    <!-- 添加到对话框 -->
    <AddToPlaylistDialog
      v-model:open="showAddToPlaylistDialog"
      :playbackQueues="addToPlaybackQueues"
      :playlists="createdPlaylists"
      :songs="addToPlaylistTrack ? [addToPlaylistTrack] : []"
      :loading="isPlaylistLoading"
      @selectQueue="handleAddToQueue"
      :addPlaylist="handleSelectPlaylist"
    />
  </div>
</template>

<style scoped>
.lyric-page {
  color: var(--color-text-main);
}

.lyric-page.is-portrait {
  background-color: var(--lyric-page-bg);
}

.lyric-background {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-color: var(--lyric-page-bg);
  transition: background-color 0.5s ease;
}

/* 模糊封面背景 */
.lyric-blur-bg {
  position: absolute;
  inset: 0;
  z-index: 0;
  overflow: hidden;
  pointer-events: none;
}

.lyric-blur-bg-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  filter: blur(40px);
  transform: scale(1.2);
  opacity: 0;
  transition:
    opacity 0.8s ease,
    transform 0.8s ease;
}

/* 解码完成后渐入 */
.lyric-blur-bg-img.is-loaded {
  opacity: 1;
}

/* 动态背景接管后隐藏静态模糊封面（保留元素以维持加载状态） */
.lyric-blur-bg-img--animated {
  opacity: 0;
}

.lyric-blur-bg-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  background: var(--lyric-blur-overlay-bg);
}

/* ===== 全屏封面大图（复刻 next lyric-fluid.frag 的 full 分支） ===== */
.lyric-full-cover-bg {
  position: absolute;
  inset: 0;
  z-index: 1;
  overflow: hidden;
  pointer-events: none;
}

/* 封面区域 = 屏幕左侧 60% 宽、全高；object-fit: cover 对齐 shader 的 crop 取景；
   右缘在屏幕宽度 8%→60% 间淡出（1 - smoothstep(0.08, 0.60, uv.x)） */
.lyric-full-cover-art {
  position: absolute;
  inset: 0 auto 0 0;
  width: 60%;
  overflow: hidden;
  -webkit-mask-image: linear-gradient(
    to right,
    #000 0%,
    #000 13.33%,
    rgb(0 0 0 / 84.4%) 35%,
    rgb(0 0 0 / 50%) 56.67%,
    rgb(0 0 0 / 15.6%) 78.33%,
    transparent 100%
  );
  mask-image: linear-gradient(
    to right,
    #000 0%,
    #000 13.33%,
    rgb(0 0 0 / 84.4%) 35%,
    rgb(0 0 0 / 50%) 56.67%,
    rgb(0 0 0 / 15.6%) 78.33%,
    transparent 100%
  );
}

.lyric-full-cover-img {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
  opacity: 0;
  transition: opacity 0.4s ease;
}

.lyric-full-cover-img.is-loaded {
  opacity: 1;
}

/* 新封面叠在旧封面上淡入：旧图保持不透明，避免切歌时封面消失一帧 */
.lyric-full-cover-img--incoming {
  z-index: 1;
}

/* 动态封面视频层：与静态封面占据同一个封面区域，视频未就绪时保持透明露出静态封面 */
.lyric-full-cover-dynamic {
  position: absolute;
  inset: 0;
  z-index: 2;
}

/* 顶部 0~18% 压暗至 26%，底部 69~100% 压暗至 56%（按 next 的 smoothstep 采样） */
.lyric-full-cover-shade {
  position: absolute;
  inset: 0;
  z-index: 3;
  pointer-events: none;
  background:
    linear-gradient(
      to bottom,
      rgb(0 0 0 / 26%) 0%,
      rgb(0 0 0 / 21.9%) 4.5%,
      rgb(0 0 0 / 13%) 9%,
      rgb(0 0 0 / 4.1%) 13.5%,
      rgb(0 0 0 / 0%) 18%
    ),
    linear-gradient(
      to bottom,
      rgb(0 0 0 / 0%) 69%,
      rgb(0 0 0 / 8.8%) 76.75%,
      rgb(0 0 0 / 28%) 84.5%,
      rgb(0 0 0 / 47.2%) 92.25%,
      rgb(0 0 0 / 56%) 100%
    );
}

.is-plugin-page {
  background: var(--lyric-plugin-bg);
}
.plugin-lyrics-content {
  position: absolute;
  inset: 0;
  overflow: hidden;
  isolation: isolate;
}
.plugin-audio-panel-anchor {
  position: absolute;
  right: 24px;
  bottom: 24px;
  z-index: 80;
}

.lyric-page-toolbar {
  position: fixed;
  /* Match OverlayHeader's native caption clearance when the page is zoomed out. */
  top: max(56px, calc(35px / var(--window-zoom-factor, 1) + 10px));
  left: 16px;
  right: 16px;
  z-index: 60;
  display: grid;
  grid-template-columns: minmax(32px, 1fr) auto minmax(32px, 1fr);
  column-gap: 12px;
  align-items: center;
  height: 36px;
}

.toolbar-left {
  display: flex;
  align-items: center;
  min-width: 0;
}

.toolbar-song-info {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: min(400px, calc(100vw - 160px));
  overflow: hidden;
}

.toolbar-song-title {
  display: block;
  font-size: 18px;
  font-weight: 700;
  color: var(--color-text-main);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.toolbar-song-artist {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-text-secondary);
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.toolbar-sync-warning {
  font-size: 11px;
  color: var(--lyric-warning-color);
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--lyric-warning-bg);
  white-space: nowrap;
}

.lyric-sync-warning {
  position: fixed;
  bottom: 100px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 50;
  font-size: 11px;
  color: var(--lyric-warning-color);
  padding: 4px 14px;
  border-radius: 999px;
  background: var(--lyric-warning-bg);
  white-space: nowrap;
  pointer-events: none;
}

.toolbar-center {
  display: flex;
  align-items: center;
  justify-content: center;
}

.toolbar-right {
  gap: 8px;
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-width: 0;
}

.portrait-collapse-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-control);
  border: 0;
  padding: 0;
}

.portrait-switcher {
  display: inline-flex;
  align-items: center;
  gap: 0;
  padding: 2px;
  height: 32px;
  box-sizing: border-box;
  border-radius: var(--radius-control);
  border: 0;
  transition: opacity var(--motion-duration-fast) var(--motion-ease-standard);
}

.portrait-switcher-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-control);
  padding: 0;
  border: 0;
}

.portrait-switcher-label {
  font-size: 12px;
  font-weight: 700;
  color: inherit;
  min-width: 3em;
  font-variant-numeric: tabular-nums;
  text-align: center;
  padding: 0 2px;
}

.lyric-page-body {
  position: absolute;
  inset: 0;
  top: 96px;
  display: flex;
  flex-direction: column;
}

/* 插件在壁纸里接管歌词：内置歌词工具栏与主体由模板 v-if 直接卸载，不再靠 visibility 藏。
   旧写法用 visibility: hidden，元素仍在文档里，AMLL 每帧还在算逐字遮罩，壁纸里那套 3D
   就被主线程拖成十几帧。插件内容（.plugin-lyrics-content）不受影响。 */

.lyric-page-content {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  position: relative;
  z-index: 2;
}

/* 歌词工具按钮 */
.lyric-page-tools {
  position: fixed;
  top: max(104px, calc(35px / var(--window-zoom-factor, 1) + 58px));
  right: 16px;
  bottom: 112px;
  z-index: 60;
  display: flex;
  flex-direction: column;
  gap: 24px;
  align-items: center;
  overflow-y: auto;
  scrollbar-width: none;
  transition: opacity 0.2s ease;
}

.lyric-page-tools-group {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.lyric-page-tool-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-control);
  border: 0;
  font-size: 12px;
  font-weight: 700;
  font-family:
    system-ui,
    -apple-system,
    sans-serif;
  cursor: pointer;
  transition:
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard),
    box-shadow var(--motion-duration-fast) var(--motion-ease-standard);
}

/* 壁纸「仅歌词」：保留当前皮肤自己的歌词排版，只把背景与封面摘掉。
   放在样式表末尾以覆盖各皮肤自带的底色。 */
.lyric-page.is-clear-wallpaper,
.lyric-page.is-clear-wallpaper.is-portrait {
  background: transparent;
  text-shadow: 0 1px 10px rgb(0 0 0 / 45%);
}

/* 压暗只有一层：壁纸页的 WallpaperDim 画布层，参数来自壁纸设置（布纹压暗），
   这里不再叠加写死的 CSS 渐变，否则两层压暗只有一层可调。 */

.lyric-page.is-clear-wallpaper .lyric-background {
  display: none;
}

/* AMLL 皮肤本身是「整列靠左、每行文字左对齐」（Apple Music 原样）。
   摘掉封面侧栏后这一列会贴到屏幕左边，这里把它收成一栏并居中放置。
   宽度跟随视口：跟随播放页时歌词栏约占 62%，这里沿用同一比例；
   上下限只为极端尺寸兜底（小屏不至于挤成一列，超宽屏不至于拉成一条长句）。 */
.lyric-page.is-clear-wallpaper :deep(.amll-mode) {
  justify-content: center;
  max-width: none;
  padding: 0 clamp(16px, 2.5vw, 48px);
}

.lyric-page.is-clear-wallpaper :deep(.amll-player-area) {
  flex: 0 1 clamp(360px, 62vw, 1080px);
  max-width: clamp(360px, 62vw, 1080px);
}

/* 全屏封面在「仅歌词」里摘掉占位与歌曲信息，只保留居中歌词栏 */
.lyric-page.is-clear-wallpaper :deep(.full-cover-mode) {
  justify-content: center;
  max-width: none;
  padding: 0 clamp(16px, 2.5vw, 48px);
}

.lyric-page.is-clear-wallpaper :deep(.full-cover-spacer),
.lyric-page.is-clear-wallpaper :deep(.full-cover-heading),
.lyric-page.is-clear-wallpaper :deep(.full-cover-side) {
  display: none;
}

.lyric-page.is-clear-wallpaper :deep(.full-cover-lyric-area) {
  flex: 0 1 clamp(360px, 62vw, 1080px);
  max-width: clamp(360px, 62vw, 1080px);
}

/* 封面、写真背景、歌曲信息栏都不属于歌词本身。
   写真皮肤还有一层全屏压暗遮罩，背景摘掉以后它就只剩一块黑，一并隐藏。 */
.lyric-page.is-clear-wallpaper :deep(.cover-side),
.lyric-page.is-clear-wallpaper :deep(.amll-side),
.lyric-page.is-clear-wallpaper :deep(.portrait-backdrop),
.lyric-page.is-clear-wallpaper :deep(.portrait-media-stack),
.lyric-page.is-clear-wallpaper :deep(.portrait-overlay),
.lyric-page.is-clear-wallpaper :deep(.portrait-blur-overlay) {
  display: none;
}

@media (prefers-reduced-motion: reduce) {
  .lyric-page-tool-btn,
  .portrait-switcher {
    transition: none;
  }
}
</style>
