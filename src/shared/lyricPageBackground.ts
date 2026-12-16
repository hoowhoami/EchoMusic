/**
 * 播放页背景设置的共享模型与推导（对齐 EchoMusicNext 的「背景样式」）。
 *
 * 背景样式共九档：
 * - solid：纯色（使用主题/封面主色）；
 * - mesh：封面模糊（静态的扭曲模糊封面）；
 * - soft：封面柔焦（重度虚化的封面）；
 * - flow：律动（封面模糊后随时间流动，可叠加低频脉动）；
 * - sand / aurora / water / galaxy / dunes：流沙 / 极光 / 水光 / 星河 / 沙丘，
 *   由封面取色后生成的动态景观。
 *
 * 旧版本只持久化了「封面模糊背景」与「背景律动」两个布尔开关。为了让旧用户升级后
 * 保持原有画面，样式字段允许为空（表示尚未由新设置面板写入），此时按旧开关推导：
 * 模糊 + 律动 → 律动；仅模糊 → 封面模糊；都没开 → 纯色。上一版未发布的
 * blur / animation 样式名也在这里折叠到对应新样式。
 */
export type LyricPageBackgroundStyle =
  'solid' | 'mesh' | 'soft' | 'flow' | 'sand' | 'aurora' | 'water' | 'galaxy' | 'dunes';

/** 需要逐帧重绘的动态样式；mesh / soft 是静态画面。 */
export const LYRIC_PAGE_BACKGROUND_ANIMATED_STYLES = [
  'flow',
  'sand',
  'aurora',
  'water',
  'galaxy',
  'dunes',
] as const;

/** 持久化在设置 store / 外观快照里的原始值（空字符串表示未设置）。 */
export interface LyricPageBackgroundPreferences {
  style?: string;
  fps?: number;
  freezeOnPause?: boolean;
  /** 律动样式下是否随音乐低频脉动。 */
  bassPulse?: boolean;
  /** 旧版开关：封面模糊背景。 */
  legacyBlur?: boolean;
  /** 旧版开关：背景律动（旧版只在模糊封面下生效）。 */
  legacyRhythm?: boolean;
}

export interface ResolvedLyricPageBackground {
  style: LyricPageBackgroundStyle;
  /** 目标帧率；0 表示不限（跟随屏幕刷新率）。 */
  fps: number;
  /** 暂停时冻结动态背景，默认关闭（与 next 一致）。 */
  freezeOnPause: boolean;
  /** 律动样式的低频脉动，默认关闭。 */
  bassPulse: boolean;
  /** 是否为逐帧动画样式（flow / 五种景观）。 */
  animated: boolean;
}

export const LYRIC_PAGE_BACKGROUND_FPS_DEFAULT = 60;
export const LYRIC_PAGE_BACKGROUND_FPS_OPTIONS = [30, 60, 0] as const;

/** 设置面板与换肤抽屉共用的样式选项，顺序与 EchoMusicNext 一致。 */
export const LYRIC_PAGE_BACKGROUND_STYLE_OPTIONS: {
  value: LyricPageBackgroundStyle;
  label: string;
}[] = [
  { value: 'solid', label: '纯色' },
  { value: 'mesh', label: '封面模糊' },
  { value: 'soft', label: '封面柔焦' },
  { value: 'flow', label: '律动' },
  { value: 'sand', label: '流沙' },
  { value: 'aurora', label: '极光' },
  { value: 'water', label: '水光' },
  { value: 'galaxy', label: '星河' },
  { value: 'dunes', label: '沙丘' },
];

/** 样式脏值守卫：非法值返回 undefined，交由调用方决定回退。 */
export const normalizeLyricPageBackgroundStyle = (
  value: unknown,
): LyricPageBackgroundStyle | undefined => {
  switch (value) {
    case 'solid':
    case 'mesh':
    case 'soft':
    case 'flow':
    case 'sand':
    case 'aurora':
    case 'water':
    case 'galaxy':
    case 'dunes':
      return value;
    default:
      return undefined;
  }
};

/** 帧率只接受三档：30 / 60 / 不限（0），其它值回退默认 60。 */
export const normalizeLyricPageBackgroundFps = (value: unknown): number => {
  const parsed = Number(value);
  return parsed === 0 || parsed === 30 ? parsed : LYRIC_PAGE_BACKGROUND_FPS_DEFAULT;
};

export const isAnimatedLyricPageBackgroundStyle = (style: LyricPageBackgroundStyle): boolean =>
  (LYRIC_PAGE_BACKGROUND_ANIMATED_STYLES as readonly string[]).includes(style);

/** 旧开关迁移：模糊 + 律动 → 律动；仅模糊 → 封面模糊；都没开 → 纯色。 */
const migratedStyle = (preferences: LyricPageBackgroundPreferences): LyricPageBackgroundStyle => {
  if (preferences.legacyBlur && preferences.legacyRhythm) return 'flow';
  if (preferences.legacyBlur) return 'mesh';
  return 'solid';
};

/** 解析最终生效的背景设置；style 缺省时按旧开关推导。 */
export const resolveLyricPageBackground = (
  preferences: LyricPageBackgroundPreferences,
): ResolvedLyricPageBackground => {
  let style = normalizeLyricPageBackgroundStyle(preferences.style);
  if (!style && preferences.style === 'blur') style = 'mesh';
  if (!style && preferences.style === 'animation') style = 'flow';
  style ??= migratedStyle(preferences);
  return {
    style,
    fps: normalizeLyricPageBackgroundFps(preferences.fps),
    freezeOnPause: preferences.freezeOnPause === true,
    bassPulse: preferences.bassPulse === true,
    animated: isAnimatedLyricPageBackgroundStyle(style),
  };
};

/** 背景样式与窗口透明/毛玻璃效果冲突时展示给用户的提示。 */
export const LYRIC_PAGE_BACKGROUND_CONFLICT_HINT =
  '窗口透明度大于 95 或已开启窗口毛玻璃时，与背景样式功能冲突，暂不可调节';

/**
 * 播放页背景样式是否因窗口透明/毛玻璃设置而不可调节：
 * 透明度大于 95（严格大于）或开启窗口毛玻璃任一条件满足即冲突。
 */
export const isLyricPageBackgroundStyleConflict = (
  windowTransparency: unknown,
  frosted: unknown,
): boolean => {
  const transparency = Number(windowTransparency);
  return (Number.isFinite(transparency) && transparency > 95) || frosted === true;
};
