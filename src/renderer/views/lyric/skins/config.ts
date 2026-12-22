import { useThemeStore } from '@/stores/theme';
import { LYRIC_COVER_COLOR_VALUE } from '@/stores/lyric';
import { LYRIC_PAGE_INK, resolveLyricPageIsDark, useSettingStore } from '@/stores/setting';
import { getNormalizedAccent, DEFAULT_ACCENT } from '@/utils/color';

export const HOST_SKIN_KEYS = {
  cover: 'host:cover',
  portrait: 'host:portrait',
  lyric: 'host:lyric',
  amll: 'host:amll',
  fullCover: 'host:fullCover',
  ktv: 'host:ktv',
} as const;

/**
 * 内置皮肤共用的歌词文本样式（字号 / 字重 / 已播未播颜色）。
 * 每个皮肤各持一份独立配置，互不干扰。
 */
export interface LyricTextStyleConfig extends Record<string, unknown> {
  fontScale: number;
  fontWeightIndex: number;
  playedColor: string;
  unplayedColor: string;
}

export const LYRIC_TEXT_STYLE_DEFAULTS: LyricTextStyleConfig = {
  fontScale: 1,
  fontWeightIndex: 8,
  playedColor: '',
  unplayedColor: '',
};

export interface LyricSkinConfigCover extends LyricTextStyleConfig {
  dynamicAlbumCover: boolean;
}

export const LYRIC_SKIN_COVER_DEFAULTS: LyricSkinConfigCover = {
  ...LYRIC_TEXT_STYLE_DEFAULTS,
  dynamicAlbumCover: false,
};

/** 歌词皮肤配置即歌词文本样式本身。 */
export type LyricSkinConfigLyric = LyricTextStyleConfig;

export const LYRIC_SKIN_LYRIC_DEFAULTS: LyricSkinConfigLyric = { ...LYRIC_TEXT_STYLE_DEFAULTS };

export interface LyricSkinConfigPortrait extends LyricTextStyleConfig {
  backdropOpacity: number;
  carouselEnabled: boolean;
  carouselInterval: number;
  portraitFallbackCover: boolean;
  autoCollapseEnabled: boolean;
  autoCollapseDelay: number;
  collapseHideControls: boolean;
}

export const LYRIC_SKIN_PORTRAIT_DEFAULTS: LyricSkinConfigPortrait = {
  ...LYRIC_TEXT_STYLE_DEFAULTS,
  backdropOpacity: 50,
  carouselEnabled: true,
  carouselInterval: 15,
  portraitFallbackCover: false,
  autoCollapseEnabled: true,
  autoCollapseDelay: 5,
  collapseHideControls: false,
};

/** 内嵌 Apple Music 风格歌词（AMLL）的公用参数，Apple Music 与全屏封面皮肤各持独立一份。 */
export interface LyricSkinConfigAmllBase extends Record<string, unknown> {
  /** 活跃歌词行在组件高度上的居停位置，0.0～1.0，默认 0.5（垂直居中）。 */
  alignPosition: number;
  /** 是否使用物理弹簧算法驱动歌词位移动画。 */
  enableSpring: boolean;
  /** 开启后动画跟随屏幕刷新率；关闭时上限 60fps。 */
  highRefreshRate: boolean;
  /** 是否启用歌词行的模糊效果。 */
  enableBlur: boolean;
  /** 是否启用歌词行缩放律动。 */
  enableScale: boolean;
  /** 是否隐藏已经播放过的歌词行。 */
  hidePassedLines: boolean;
  /** 文字动画渐变宽度（以字号为倍数的倍数），需大于 0，默认 0.5。 */
  wordFadeWidth: number;
  /** 歌词文字颜色；空值回退主题默认白，`__cover__` 取封面主题色。 */
  textColor: string;
}

/** 内嵌 Apple Music 风格歌词（AMLL）的皮肤配置。 */
export interface LyricSkinConfigAmll extends LyricSkinConfigAmllBase {
  /** 是否启用视频专辑封面；没有动态资源时回退静态封面。 */
  dynamicAlbumCover: boolean;
}

const LYRIC_SKIN_AMLL_BASE_DEFAULTS: LyricSkinConfigAmllBase = {
  alignPosition: 0.5,
  enableSpring: true,
  highRefreshRate: false,
  enableBlur: true,
  enableScale: true,
  hidePassedLines: false,
  wordFadeWidth: 0.5,
  textColor: '',
};

export const LYRIC_SKIN_AMLL_DEFAULTS: LyricSkinConfigAmll = {
  ...LYRIC_SKIN_AMLL_BASE_DEFAULTS,
  dynamicAlbumCover: false,
};

/**
 * 全屏封面皮肤配置：基于 Apple Music 样式独立成皮肤（左侧封面由背景层绘制），
 * 沿用同一套 AMLL 歌词参数，动态专辑封面开关仅控制全屏背景，回落双栏时使用静态封面。
 */
export type LyricSkinConfigFullCover = LyricSkinConfigAmllBase & {
  /** 是否启用动态专辑封面（视频封面）；没有动态资源时回退裁切后的静态封面。 */
  dynamicAlbumCover: boolean;
  /**
   * 全屏封面版式实际生效期间临时关闭窗口透明与毛玻璃效果，退出该版式（切皮肤、窄屏或
   * 无封面回落）后恢复。只影响该版式显示期间的窗口外观，不改写用户的窗口背景设置；默认开启。
   */
  temporarilyDisableWindowEffects: boolean;
};

export const LYRIC_SKIN_FULL_COVER_DEFAULTS: LyricSkinConfigFullCover = {
  ...LYRIC_SKIN_AMLL_BASE_DEFAULTS,
  dynamicAlbumCover: true,
  temporarilyDisableWindowEffects: true,
};

/** KTV 模式：背景视频（歌曲 MV / 服务端兜底背景视频）+ 卡拉 OK 风格逐字歌词。 */
export interface LyricSkinConfigKtv extends Record<string, unknown> {
  /** 是否加载 KTV 背景视频；关闭或无可用视频时回退普通歌词页背景 */
  backgroundVideo: boolean;
  /** /ktv/bg/video 的 quality 参数：1 标清 / 2 高清（默认 QHD）/ 3 超清 / 4 原画 */
  videoQuality: number;
  /** KTV 歌词字号倍率 */
  fontScale: number;
}

export const LYRIC_SKIN_KTV_DEFAULTS: LyricSkinConfigKtv = {
  backgroundVideo: true,
  videoQuality: 2,
  fontScale: 1,
};

/** KTV 背景视频清晰度档位（对应接口 quality 参数）。 */
export const KTV_VIDEO_QUALITY_OPTIONS: { label: string; value: number }[] = [
  { label: '标清', value: 1 },
  { label: '高清', value: 2 },
  { label: '超清', value: 3 },
  { label: '原画', value: 4 },
];

export function validateKtvSettings(values: Record<string, unknown>) {
  const quality = Number(values.videoQuality);
  const fontScale = Number(values.fontScale);
  let errors: string[] | undefined;
  if (!Number.isInteger(quality) || quality < 1 || quality > 4) {
    errors = ['视频清晰度无效'];
  } else if (!Number.isFinite(fontScale) || fontScale < 0.7 || fontScale > 1.4) {
    errors = ['歌词字号需在 70%~140% 之间'];
  }
  return { errors };
}

export const AMLL_TEXT_COLOR_FALLBACK = '#ffffff';
/** 浅色歌词页的 AMLL 文字回退色：深色文字保证浅背景可读。 */
export const AMLL_TEXT_COLOR_FALLBACK_LIGHT = LYRIC_PAGE_INK;

export const LYRIC_FONT_WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900] as const;

export const lyricSkinFontWeight = (index: number) =>
  LYRIC_FONT_WEIGHTS[Math.max(0, Math.min(8, Math.round(index)))] ?? 900;

/** 皮肤内歌词颜色的统一解析：空值回退默认色，`__cover__` 按歌词页外观取封面主题色。 */
export function resolveLyricSkinColor(value: string, fallback: string): string {
  if (value !== LYRIC_COVER_COLOR_VALUE) return value || fallback;
  const settingStore = useSettingStore();
  const themeStore = useThemeStore();
  const isDark = resolveLyricPageIsDark(settingStore.lyricPageAppearanceMode, themeStore.isDark);
  return getNormalizedAccent(themeStore.coverColor || DEFAULT_ACCENT, isDark);
}
