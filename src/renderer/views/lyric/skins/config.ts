import { useThemeStore } from '@/stores/theme';
import { LYRIC_COVER_COLOR_VALUE } from '@/stores/lyric';
import { LYRIC_PAGE_INK, resolveLyricPageIsDark, useSettingStore } from '@/stores/setting';
import { getNormalizedAccent, DEFAULT_ACCENT } from '@/utils/color';

/** 内置歌词页皮肤键前缀；第三方插件皮肤 key 为 JSON([pluginId, id])，不会带此前缀。 */
export const HOST_SKIN_PREFIX = 'host:';

export const HOST_SKIN_KEYS = {
  cover: 'host:cover',
  portrait: 'host:portrait',
  lyric: 'host:lyric',
  amll: 'host:amll',
  fullCover: 'host:fullCover',
  ktv: 'host:ktv',
} as const;

/**
 * 内置皮肤共用的歌词文本样式（字号 / 字重 / 行距 / 已播未播颜色 / 副行样式）。
 * 每个皮肤各持一份独立配置，互不干扰。
 *
 * 颜色沿用 EchoMusic 既有字符串约定：空字符串表示跟随全局设置，
 * `__cover__` 表示按歌词页外观取封面主题色，其余为显式颜色。
 * 这等价于 Next 的 textColor/unplayedTextColor + useCoverColor 三态组合，
 * 并保持旧版已持久化的 `__cover__` 配置兼容。
 *
 * 该配置作用于 Cover / Portrait / Simple Lyric 的 LyricScroller 排版。Next 的
 * alignPosition / hidePassedLines / enableSpring / enableBlur / enableScale /
 * wordFadeWidth 在 LyricScroller 中没有可调渲染机制（行锚点固定、无弹簧/模糊/缩放、
 * 逐字高亮为固定 50% 分割渐变），因此不声明这些字段，避免出现无效果的空转开关。
 */
export interface LyricTextStyleConfig extends Record<string, unknown> {
  fontScale: number;
  fontWeightIndex: number;
  playedColor: string;
  unplayedColor: string;
  /** 相邻两句歌词之间的距离倍率，0.5～2，默认 1（对齐 Next lineSpacingScale）。 */
  lineSpacingScale: number;
  /** 原文与译文、音译等副行之间的距离倍率，0～2，默认 1（对齐 Next secondarySpacingScale）。 */
  secondarySpacingScale: number;
  /** 副行颜色；空值沿用默认副行样式，`__cover__` 为旧版封面取色哨兵。 */
  secondaryTextColor: string;
  /** 副行是否按封面取色（对齐 Next secondaryUseCoverColor，优先级高于 secondaryTextColor）。 */
  secondaryUseCoverColor: boolean;
}

export const LYRIC_TEXT_STYLE_DEFAULTS: LyricTextStyleConfig = {
  fontScale: 1,
  fontWeightIndex: 8,
  playedColor: '',
  unplayedColor: '',
  lineSpacingScale: 1,
  secondarySpacingScale: 1,
  secondaryTextColor: '',
  secondaryUseCoverColor: false,
};

/**
 * 全部内置皮肤共用的自动收起配置；每个皮肤各持一份独立配置，开关默认关闭。
 * 写真收起的是歌词本身（另可选同时隐藏控制栏）；其它内置皮肤歌词不变，仅隐藏底部控制栏。
 */
export interface LyricAutoCollapseConfig extends Record<string, unknown> {
  autoCollapseEnabled: boolean;
  autoCollapseDelay: number;
}

export interface LyricSkinConfigCover extends LyricTextStyleConfig, LyricAutoCollapseConfig {
  dynamicAlbumCover: boolean;
}

export const LYRIC_AUTO_COLLAPSE_DEFAULTS: LyricAutoCollapseConfig = {
  autoCollapseEnabled: false,
  autoCollapseDelay: 5,
};

export const LYRIC_SKIN_COVER_DEFAULTS: LyricSkinConfigCover = {
  ...LYRIC_TEXT_STYLE_DEFAULTS,
  ...LYRIC_AUTO_COLLAPSE_DEFAULTS,
  dynamicAlbumCover: false,
};

/** 简洁歌词皮肤配置：歌词文本样式 + 自动收起。 */
export type LyricSkinConfigLyric = LyricTextStyleConfig & LyricAutoCollapseConfig;

export const LYRIC_SKIN_LYRIC_DEFAULTS: LyricSkinConfigLyric = {
  ...LYRIC_TEXT_STYLE_DEFAULTS,
  ...LYRIC_AUTO_COLLAPSE_DEFAULTS,
};

export interface LyricSkinConfigPortrait extends LyricTextStyleConfig, LyricAutoCollapseConfig {
  backdropOpacity: number;
  carouselEnabled: boolean;
  carouselInterval: number;
  portraitFallbackCover: boolean;
  /** 写真歌词收起时是否同时隐藏底部控制栏（仅写真使用）。 */
  collapseHideControls: boolean;
}

export const LYRIC_SKIN_PORTRAIT_DEFAULTS: LyricSkinConfigPortrait = {
  ...LYRIC_TEXT_STYLE_DEFAULTS,
  ...LYRIC_AUTO_COLLAPSE_DEFAULTS,
  backdropOpacity: 50,
  carouselEnabled: true,
  carouselInterval: 15,
  portraitFallbackCover: false,
  collapseHideControls: false,
};

/**
 * 内嵌 Apple Music 风格歌词（AMLL）的公用参数，Apple Music 与全屏封面皮肤各持独立一份。
 *
 * AMLL core 只暴露单一 `--amll-lp-color` 及位置/弹簧/模糊/缩放/隐藏已播放/渐变宽度 API，
 * 没有主色、未播色、副行色分槽着色与字号/字重/行距/副行距接口；因此 Next 的
 * unplayedTextColor / secondaryTextColor(+UseCoverColor) / fontScale / fontWeight /
 * lineSpacingScale / secondarySpacingScale 未在此声明，避免出现无效设置项。
 */
export interface LyricSkinConfigAmllBase extends Record<string, unknown>, LyricAutoCollapseConfig {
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
  ...LYRIC_AUTO_COLLAPSE_DEFAULTS,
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

/**
 * KTV 模式：背景视频（歌曲 MV / 服务端兜底背景视频）+ 卡拉 OK 风格逐字歌词。
 * 字段与 Next Ktv 分支对齐：不含弹簧/模糊/缩放/隐藏已播放/歌词位置（Next KTV 提前返回空 key）。
 */
export interface LyricSkinConfigKtv extends Record<string, unknown>, LyricAutoCollapseConfig {
  /** 是否加载 KTV 背景视频；关闭或无可用视频时回退普通歌词页背景 */
  backgroundVideo: boolean;
  /** /ktv/bg/video 的 quality 参数：1 标清 / 2 高清（默认 QHD）/ 3 超清 / 4 原画 */
  videoQuality: number;
  /** 背景视频填充方式：false 铺满窗口（cover），true 完整显示（contain） */
  videoFit: boolean;
  /** KTV 歌词字号倍率 */
  fontScale: number;
  /** 主歌词字重索引（0~8 对应 100~900，默认 8=900） */
  fontWeightIndex: number;
  /** 已播字色；空值沿用全局显式设置，均未设置时使用 KTV 默认蓝 */
  playedColor: string;
  /** 未播字色；空值沿用全局显式设置，均未设置时使用 KTV 默认白 */
  unplayedColor: string;
  /** 副行（音译/翻译）颜色 */
  secondaryTextColor: string;
  /** 副行是否按封面取色 */
  secondaryUseCoverColor: boolean;
  /** 当前句与下一句预告之间的间距倍率，0.5～2，默认 1 */
  lineSpacingScale: number;
  /** 主歌词与副行之间的间距倍率，0～2，默认 1 */
  secondarySpacingScale: number;
  /** 开启后逐帧动画跟随屏幕刷新率；关闭时上限 60fps */
  highRefreshRate: boolean;
  /** 逐字高亮渐变宽度，0.05～1，KTV 默认 0.05 */
  wordFadeWidth: number;
}

export const LYRIC_SKIN_KTV_DEFAULTS: LyricSkinConfigKtv = {
  ...LYRIC_AUTO_COLLAPSE_DEFAULTS,
  backgroundVideo: true,
  videoQuality: 2,
  videoFit: false,
  fontScale: 1,
  fontWeightIndex: 8,
  playedColor: '',
  unplayedColor: '',
  secondaryTextColor: '',
  secondaryUseCoverColor: false,
  lineSpacingScale: 1,
  secondarySpacingScale: 1,
  highRefreshRate: false,
  wordFadeWidth: 0.05,
};

/** KTV 默认字色：沿用 EchoMusic 既有 KTV 视觉（Next 为 #345bff），仅在皮肤与全局都未指定时使用。 */
export const KTV_DEFAULT_PLAYED_COLOR = '#2442ff';
export const KTV_DEFAULT_UNPLAYED_COLOR = '#ffffff';
/** KTV 副行默认色：沿用既有半透明白，仅作空值回退。 */
export const KTV_SECONDARY_COLOR_FALLBACK = 'rgb(255 255 255 / 90%)';

/** KTV 背景视频清晰度档位（对应接口 quality 参数）。 */
export const KTV_VIDEO_QUALITY_OPTIONS: { label: string; value: number }[] = [
  { label: '标清', value: 1 },
  { label: '高清', value: 2 },
  { label: '超清', value: 3 },
  { label: '原画', value: 4 },
];

/** 视频填充方式选项：Select 仅支持 string/number，UI 层用 0/1 映射 boolean。 */
export const KTV_VIDEO_FIT_OPTIONS: { label: string; value: number }[] = [
  { label: '铺满窗口', value: 0 },
  { label: '完整显示', value: 1 },
];

export function validateKtvSettings(values: Record<string, unknown>) {
  let errors: string[] | undefined;
  // 数值字段与 normalizeLyricSkinSettings 对齐：undefined 跳过校验并由规范化回退默认值；
  // null/空串/布尔值等不经 Number() 强转为 0，统一交给 parseFiniteNumber 解析。
  if (values.videoQuality !== undefined) {
    const quality = parseFiniteNumber(values.videoQuality);
    if (quality === null || !Number.isInteger(quality) || quality < 1 || quality > 4) {
      errors = ['视频清晰度无效'];
    }
  }
  if (!errors && values.fontScale !== undefined) {
    const fontScale = parseFiniteNumber(values.fontScale);
    if (fontScale === null || fontScale < 0.7 || fontScale > 1.4) {
      errors = ['歌词字号需在 70%~140% 之间'];
    }
  }
  if (!errors && values.fontWeightIndex !== undefined) {
    const weightIndex = parseFiniteNumber(values.fontWeightIndex);
    if (
      weightIndex === null ||
      !Number.isInteger(weightIndex) ||
      weightIndex < 0 ||
      weightIndex > 8
    ) {
      errors = ['歌词字重无效'];
    }
  }
  if (!errors && values.lineSpacingScale !== undefined) {
    const spacing = parseFiniteNumber(values.lineSpacingScale);
    if (spacing === null || spacing < 0.5 || spacing > 2) {
      errors = ['行间距需在 50%~200% 之间'];
    }
  }
  if (!errors && values.secondarySpacingScale !== undefined) {
    const secondarySpacing = parseFiniteNumber(values.secondarySpacingScale);
    if (secondarySpacing === null || secondarySpacing < 0 || secondarySpacing > 2) {
      errors = ['副行间距需在 0%~200% 之间'];
    }
  }
  if (!errors && values.wordFadeWidth !== undefined) {
    const fade = parseFiniteNumber(values.wordFadeWidth);
    if (fade === null || fade < 0.05 || fade > 1) {
      errors = ['渐变宽度需在 0.05~1 之间'];
    }
  }
  if (
    !errors &&
    ((values.playedColor !== undefined && !isValidLyricSkinColor(values.playedColor)) ||
      (values.unplayedColor !== undefined && !isValidLyricSkinColor(values.unplayedColor)) ||
      (values.secondaryTextColor !== undefined &&
        !isValidLyricSkinColor(values.secondaryTextColor)))
  ) {
    errors = ['歌词颜色格式无效'];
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

/** 解析副行颜色：封面取色开关优先于显式颜色；空值回退默认副行色（对齐 Next pageSecondary）。 */
export function resolveLyricSkinSecondaryColor(
  settings: Pick<LyricTextStyleConfig, 'secondaryTextColor' | 'secondaryUseCoverColor'>,
  fallback: string,
): string {
  if (settings.secondaryUseCoverColor) {
    return resolveLyricSkinColor(LYRIC_COVER_COLOR_VALUE, fallback);
  }
  return settings.secondaryTextColor
    ? resolveLyricSkinColor(settings.secondaryTextColor, fallback)
    : fallback;
}

/**
 * KTV 字色解析（对齐 Next LyricColors.ktvPlayed / ktvUnplayed）：
 * 皮肤显式颜色/封面取色优先；否则沿用全局显式设置（含跟随封面），均未设置时回退 KTV 默认色。
 */
export function resolveKtvPlayedColor(
  skinColor: string,
  globalColor: string,
  effectiveGlobalColor: string,
): string {
  if (skinColor) return resolveLyricSkinColor(skinColor, KTV_DEFAULT_PLAYED_COLOR);
  if (globalColor) return effectiveGlobalColor || KTV_DEFAULT_PLAYED_COLOR;
  return KTV_DEFAULT_PLAYED_COLOR;
}

export function resolveKtvUnplayedColor(
  skinColor: string,
  globalColor: string,
  effectiveGlobalColor: string,
): string {
  if (skinColor) return resolveLyricSkinColor(skinColor, KTV_DEFAULT_UNPLAYED_COLOR);
  if (globalColor) return effectiveGlobalColor || KTV_DEFAULT_UNPLAYED_COLOR;
  return KTV_DEFAULT_UNPLAYED_COLOR;
}

/** 是否启用了自定义副行颜色（显式颜色或封面取色），用于关闭默认半透明叠加。 */
export function hasCustomLyricSkinSecondaryColor(
  settings: Pick<LyricTextStyleConfig, 'secondaryTextColor' | 'secondaryUseCoverColor'>,
): boolean {
  return Boolean(settings.secondaryUseCoverColor || settings.secondaryTextColor);
}

const CSS_NUMBER = '[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)';
const CSS_PERCENT = `${CSS_NUMBER}%`;
const CSS_NUM_OR_PCT = `${CSS_NUMBER}%?`;
const CSS_HUE = `${CSS_NUMBER}(?:deg|rad|grad|turn)?`;
const CSS_ALPHA = `${CSS_NUMBER}%?`;

// 严格匹配标准 #hex、rgb[a]()、hsl[a]() 数值/百分比/角度语法，拒绝 rgb(foo) 等非法值导致文字透明消失。
const LYRIC_SKIN_COLOR_PATTERN = new RegExp(
  `^(?:` +
    `#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})` +
    `|rgba?\\(\\s*(?:` +
    `${CSS_NUM_OR_PCT}\\s*,\\s*${CSS_NUM_OR_PCT}\\s*,\\s*${CSS_NUM_OR_PCT}(?:\\s*,\\s*${CSS_ALPHA})?` +
    `|${CSS_NUM_OR_PCT}\\s+${CSS_NUM_OR_PCT}\\s+${CSS_NUM_OR_PCT}(?:\\s*\\/\\s*${CSS_ALPHA})?` +
    `)\\s*\\)` +
    `|hsla?\\(\\s*(?:` +
    `${CSS_HUE}\\s*,\\s*${CSS_PERCENT}\\s*,\\s*${CSS_PERCENT}(?:\\s*,\\s*${CSS_ALPHA})?` +
    `|${CSS_HUE}\\s+${CSS_PERCENT}\\s+${CSS_PERCENT}(?:\\s*\\/\\s*${CSS_ALPHA})?` +
    `)\\s*\\)` +
    `)$`,
  'i',
);

/**
 * 颜色合法性校验：空字符串（跟随全局）与旧版 `__cover__` 哨兵视为合法，
 * 其余仅接受 #hex / rgb[a]() / hsl[a]()，避免脏值写入样式。
 */
export function isValidLyricSkinColor(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed === LYRIC_COVER_COLOR_VALUE) return true;
  return LYRIC_SKIN_COLOR_PATTERN.test(trimmed);
}

const parseFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const clampFiniteNumber = (
  value: unknown,
  fallback: unknown,
  min: number,
  max: number,
  integer = false,
): number => {
  const base = typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : min;
  const parsed = parseFiniteNumber(value);
  if (parsed === null) return base;
  const clamped = Math.min(max, Math.max(min, parsed));
  return integer ? Math.round(clamped) : clamped;
};

const normalizeLyricSkinColor = (value: unknown, fallback: unknown): string => {
  const base = typeof fallback === 'string' ? fallback : '';
  if (value === undefined) return base;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return '';
  return isValidLyricSkinColor(trimmed) ? trimmed : '';
};

/**
 * 按字段语义规范化皮肤配置（读取与写入共用）：
 * - 数值字段按 Next 范围夹取并回退非有限值；字重索引/清晰度取整
 * - 颜色字段校验格式，非法值回退空字符串
 * - 旧版 secondaryTextColor='__cover__' 迁移为 secondaryUseCoverColor=true
 * - 封面取色开关为 true 时清理 secondaryTextColor（对齐 Next 优先级）
 * - 仅保留 defaults 中声明的字段，未知脏键不进入运行态
 */
export function normalizeLyricSkinSettings<T extends Record<string, unknown>>(
  defaults: T,
  stored: Record<string, unknown> | undefined,
): T {
  const result: Record<string, unknown> = { ...defaults };
  if (!stored || typeof stored !== 'object') return result as T;
  for (const key of Object.keys(defaults)) {
    if (!(key in stored) || stored[key] === undefined) continue;
    const raw = stored[key];
    const fallback = defaults[key];
    switch (key) {
      case 'fontScale':
        result[key] = clampFiniteNumber(raw, fallback, 0.7, 1.4);
        break;
      case 'fontWeightIndex':
        result[key] = clampFiniteNumber(raw, fallback, 0, 8, true);
        break;
      case 'lineSpacingScale':
        result[key] = clampFiniteNumber(raw, fallback, 0.5, 2);
        break;
      case 'secondarySpacingScale':
        result[key] = clampFiniteNumber(raw, fallback, 0, 2);
        break;
      case 'wordFadeWidth':
        result[key] = clampFiniteNumber(raw, fallback, 0.05, 1);
        break;
      case 'alignPosition':
        result[key] = clampFiniteNumber(raw, fallback, 0, 1);
        break;
      case 'videoQuality':
        result[key] = clampFiniteNumber(raw, fallback, 1, 4, true);
        break;
      case 'autoCollapseDelay':
        result[key] = clampFiniteNumber(raw, fallback, 5, 60, true);
        break;
      case 'playedColor':
      case 'unplayedColor':
      case 'secondaryTextColor':
      case 'textColor':
        result[key] = normalizeLyricSkinColor(raw, fallback);
        break;
      default:
        result[key] =
          typeof raw === typeof fallback || fallback === undefined || fallback === null
            ? raw
            : fallback;
        break;
    }
  }
  if (result.secondaryTextColor === LYRIC_COVER_COLOR_VALUE) {
    result.secondaryTextColor = '';
    if ('secondaryUseCoverColor' in result) result.secondaryUseCoverColor = true;
  }
  if (result.secondaryUseCoverColor === true && 'secondaryTextColor' in result) {
    result.secondaryTextColor = '';
  }
  return result as T;
}
