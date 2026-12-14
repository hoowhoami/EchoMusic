/**
 * 桌面壁纸显示设置。
 *
 * 壁纸窗口显示在桌面背景层：Windows 挂进 Explorer 的 WorkerW，macOS 与 Linux X11
 * 用 Electron 的 desktop 窗口类型；内容仍是主界面歌词页的只读副本，这里只描述
 * 「用哪些屏、显示什么、怎么省电」。
 */

/** 暂停时的行为：保持最后一句歌词静止，或收起壁纸露出系统壁纸。 */
export type WallpaperPauseBehavior = 'freeze' | 'hide';

/** 内容模式：跟随主界面歌词页，或只把歌词铺到桌面上（露出系统壁纸）。 */
export type WallpaperContentMode = 'follow' | 'lyric';

/** 「仅歌词」画面的质感参数：压暗层与浮尘粒子。 */
export interface WallpaperTextureSettings {
  /** 屏幕中心的不透明度（0~1），就是画面上的实际浓度，默认 0.15。 */
  centerDim: number;
  /** 屏幕边缘的不透明度（0~1），默认 0.85。 */
  edgeDim: number;
  /** 中心到边缘的过渡曲线（0~1）：越小越平，越大则中间变化小、靠边变暗快。 */
  curve: number;
  /** 浮尘粒子的数量系数（1 = 默认）。 */
  particleDensity: number;
  /** 浮尘粒子的尺寸系数（1 = 默认）。 */
  particleSize: number;
  /** 浮尘粒子的运动速度系数（1 = 默认，与数量/大小同一口径）：默认已比原先快 1.5 倍，0 静止。 */
  particleSpeed: number;
  /** 是否把画面压暗（中间浅、四周黑）。 */
  dimEnabled: boolean;
  /** 是否叠加浮尘粒子。 */
  particleEnabled: boolean;
  /** 壁纸是否穿透底色层：开启时桌面壁纸直通，关闭时由配色底色把壁纸盖住。 */
  passthroughEnabled: boolean;
}

export const DEFAULT_WALLPAPER_TEXTURE: WallpaperTextureSettings = {
  centerDim: 0.15,
  edgeDim: 0.85,
  curve: 0.5,
  particleDensity: 1,
  particleSize: 1,
  particleSpeed: 1,
  dimEnabled: true,
  particleEnabled: true,
  passthroughEnabled: false,
};

/** 「仅歌词」的整套配色：压暗底色、浮尘颜色与歌词颜色。 */
export type WallpaperPaletteKey = 'ink' | 'warm' | 'ocean' | 'dusk' | 'moss';

export interface WallpaperPalette {
  key: WallpaperPaletteKey;
  label: string;
  /** 压暗层的底色。 */
  dim: string;
  /** 浮尘粒子的颜色。 */
  particle: string;
  /** 歌词颜色；每套配色都给具体色值，不靠空字符串回退到播放页皮肤。 */
  lyric: string;
}

export const WALLPAPER_PALETTES: WallpaperPalette[] = [
  { key: 'ink', label: '墨黑', dim: '#000000', particle: '#ffffff', lyric: '#ffffff' },
  { key: 'warm', label: '暖褐', dim: '#190802', particle: '#ffc48d', lyric: '#ff9d4a' },
  { key: 'ocean', label: '深海', dim: '#020c15', particle: '#9cc4ff', lyric: '#5f9bff' },
  { key: 'dusk', label: '暮紫', dim: '#110318', particle: '#c6a4ff', lyric: '#9d63ff' },
  { key: 'moss', label: '苔绿', dim: '#020e08', particle: '#a1e8bd', lyric: '#5fd693' },
];

export const DEFAULT_WALLPAPER_PALETTE_KEY: WallpaperPaletteKey = 'ink';

export const getWallpaperPalette = (key: WallpaperPaletteKey | undefined): WallpaperPalette =>
  WALLPAPER_PALETTES.find((item) => item.key === key) ?? WALLPAPER_PALETTES[0];

/** 帧率量程：滑杆轨道固定铺满这段区间，真正能拖到多少由这块屏的刷新率决定。 */
export const WALLPAPER_MIN_FPS = 30;
export const WALLPAPER_MAX_FPS = 240;

/** 把任意来源的帧率夹进量程；非数字按默认档处理前的兜底由调用方决定。 */
export const clampFrameRate = (fps: number): number =>
  Math.min(WALLPAPER_MAX_FPS, Math.max(WALLPAPER_MIN_FPS, Math.round(fps)));

/**
 * 下发给插件的节奏帧率：0 表示不限（主窗口，或壁纸没开帧率预算）。
 * 与 clampFrameRate 的区别是不能把 0 抬成 30 —— 「不限」必须能和「停画（frozen）」
 * 区分开，暂停时 fps 仍带原设定值，由 frozen 表示停。
 */
export const paceFpsOf = (fps: number): number =>
  Number.isFinite(fps) && fps > 0 ? Math.min(WALLPAPER_MAX_FPS, Math.round(fps)) : 0;

/**
 * 把持久化的屏幕 id 收敛到「当前真实存在的屏幕」上。
 *
 * Electron 在 Windows 上的 Display.id 并不稳定：换缩放、重挂、驱动更新、重启都可能换号。
 * 旧配置里留下的号一旦全部失效，设置页每块屏的开关都会判成关，主进程又回落到主屏接着画，
 * 看上去就是「开关全关着，壁纸还在动」。所以两边都先过一遍这里：交集为空时落回主屏。
 */
export const pickDisplayIds = (
  ids: readonly string[] | undefined,
  available: readonly string[],
  fallback: string,
): string[] => {
  const alive = new Set(available);
  const kept: string[] = [];
  for (const id of ids ?? []) {
    if (typeof id !== 'string' || !alive.has(id) || kept.includes(id)) continue;
    kept.push(id);
  }
  return kept.length > 0 ? kept : [fallback];
};

export interface WallpaperSettings {
  /** 目标显示器 id（Electron Display.id 的字符串形式）；首次启动会落成主屏 id。 */
  displayIds: string[];
  contentMode: WallpaperContentMode;
  pauseBehavior: WallpaperPauseBehavior;
  /**
   * 全局默认绘制帧率（帧/秒）。档位不再是固定几档，滑杆连续取值；
   * 前台窗口最大化时停画，其余时间按这个帧率跑。
   */
  frameRate: number;
  /**
   * 每块屏自己的绘制帧率（显示器 id → 帧/秒）。没配过的屏回落到 frameRate。
   * 多屏的刷新率常常不一样（144Hz 副屏配 60Hz 主屏），一刀切的帧率必然有一块屏在空烧。
   */
  frameRates: Record<string, number>;
  /** 「仅歌词」的整套配色。 */
  palette: WallpaperPaletteKey;
  /** 「仅歌词」的画面质感参数。 */
  texture: WallpaperTextureSettings;
}

export const DEFAULT_WALLPAPER_SETTINGS: WallpaperSettings = {
  displayIds: [],
  contentMode: 'follow',
  pauseBehavior: 'freeze',
  frameRate: 60,
  frameRates: {},
  palette: DEFAULT_WALLPAPER_PALETTE_KEY,
  texture: { ...DEFAULT_WALLPAPER_TEXTURE },
};

/** 可供选择的显示器。 */

export interface WallpaperDisplay {
  id: string;
  label: string;
  width: number;
  height: number;
  scaleFactor: number;
  /** 这块屏的刷新率（Hz）；系统没报出来时是 0。 */
  refreshRate: number;
  primary: boolean;
}

/** 壁纸层的平台可用性：能不能画、不能画时给用户看的原因。 */
export interface WallpaperSupport {
  supported: boolean;
  /** 不可用原因（Wayland 会话、原生模块缺失等）；可用时为空串。 */
  hint: string;
}

export interface WallpaperSupportContext {
  /** Linux 是否运行在原生 Wayland 会话。 */
  wayland: boolean;
  /** Windows 上原生模块是否加载成功。 */
  nativeAvailable: boolean;
}

/**
 * 各平台的桌面层能力不同：
 * - Windows：窗口必须挂进 Explorer 的 WorkerW，依赖原生模块；
 * - macOS：Electron 的 desktop 窗口类型直接放到桌面图标层之下；
 * - Linux：只有 X11 能设置桌面窗口类型；Wayland 需要 Layer Shell，Electron 窗口用不了。
 */
export const resolveWallpaperSupport = (
  platform: string,
  context: WallpaperSupportContext,
): WallpaperSupport => {
  if (platform === 'win32') {
    return context.nativeAvailable
      ? { supported: true, hint: '' }
      : {
          supported: false,
          hint: '原生壁纸模块未能加载，请重新安装或构建 echo-platform-adaptor 后再试。',
        };
  }
  if (platform === 'darwin') return { supported: true, hint: '' };
  if (platform === 'linux') {
    return context.wayland
      ? {
          supported: false,
          hint: 'Wayland 原生会话不支持桌面壁纸层；可用 X11 会话或以 --ozone-platform=x11 启动后再试。',
        }
      : { supported: true, hint: '' };
  }
  return { supported: false, hint: '当前平台不支持桌面壁纸。' };
};

/** 主进程回给渲染层的壁纸运行状态。 */
export interface WallpaperState {
  enabled: boolean;
  supported: boolean;
  /** 不可用时的原因；可用时为空串。 */
  supportHint: string;
  attached: boolean;
  activeDisplayIds: string[];
  /** 壁纸窗口按屏上报自己的显示器 id；主窗口/设置页的全局面貌没有这个字段。 */
  displayId?: string;
  /** 当前生效的帧率；0 表示暂停绘制。 */
  frameRate: number;
  /** 每块屏当前生效的帧率（显示器 id → 帧/秒），0 表示这块屏暂停绘制。 */
  activeFrameRates: Record<string, number>;
  /** 每块屏当前为 0 帧的原因（maximized/paused/fullscreen），供设置页说清楚为什么停了。 */
  activeReasons: Record<string, string>;
  /** 当前策略原因，便于渲染层决定是否冻结动画。 */
  reason: string;
  displays: WallpaperDisplay[];
  settings: WallpaperSettings;
}

const CONTENT_MODES: WallpaperContentMode[] = ['follow', 'lyric'];

const PALETTE_KEYS: WallpaperPaletteKey[] = WALLPAPER_PALETTES.map((item) => item.key);

const clampDecimal = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
};

const normalizeTexture = (
  input: Partial<WallpaperTextureSettings> | null | undefined,
): WallpaperTextureSettings => {
  const raw = (input ?? {}) as Partial<WallpaperTextureSettings> & {
    // 旧版字段：只在迁移老配置时用，读出来立刻换算成新口径。
    edgeStart?: number;
    edgeDarkness?: number;
  };
  const legacy = typeof raw.edgeDarkness === 'number' || typeof raw.edgeStart === 'number';
  // 旧版中心压暗是「滑块值 × 0.3」的映射，这里反算回真实浓度；旧版压黑范围与曲线同义。
  const centerDim = legacy
    ? clampDecimal(
        typeof raw.centerDim === 'number'
          ? raw.centerDim * 0.3
          : DEFAULT_WALLPAPER_TEXTURE.centerDim,
        DEFAULT_WALLPAPER_TEXTURE.centerDim,
        0,
        1,
      )
    : clampDecimal(raw.centerDim, DEFAULT_WALLPAPER_TEXTURE.centerDim, 0, 1);
  return {
    centerDim,
    edgeDim: legacy
      ? clampDecimal(raw.edgeDarkness, DEFAULT_WALLPAPER_TEXTURE.edgeDim, 0, 1)
      : clampDecimal(raw.edgeDim, DEFAULT_WALLPAPER_TEXTURE.edgeDim, 0, 1),
    curve: legacy
      ? clampDecimal(raw.edgeStart, DEFAULT_WALLPAPER_TEXTURE.curve, 0, 1)
      : clampDecimal(raw.curve, DEFAULT_WALLPAPER_TEXTURE.curve, 0, 1),
    particleDensity: clampDecimal(
      raw.particleDensity,
      DEFAULT_WALLPAPER_TEXTURE.particleDensity,
      0,
      2,
    ),
    particleSize: clampDecimal(raw.particleSize, DEFAULT_WALLPAPER_TEXTURE.particleSize, 0, 2),
    particleSpeed: clampDecimal(raw.particleSpeed, DEFAULT_WALLPAPER_TEXTURE.particleSpeed, 0, 2),
    dimEnabled: raw.dimEnabled !== false,
    particleEnabled: raw.particleEnabled !== false,
    // 默认关闭：老配置里没有这个字段时也按「不穿透」处理。
    passthroughEnabled: raw.passthroughEnabled === true,
  };
};

/** 只认数字帧率并夹进量程；读不出来返回 null，交给调用方兜底。 */
const readFrameRate = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? clampFrameRate(value) : null;

/** 每块屏的帧率表：键为显示器 id，值夹进量程；认得档位名的老值就地换算，其余丢掉。 */
const normalizeFrameRates = (input: unknown): Record<string, number> => {
  const next: Record<string, number> = {};
  if (!input || typeof input !== 'object') return next;
  for (const [rawId, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const id = String(rawId).trim();
    if (!id) continue;
    const fps = readFrameRate(rawValue);
    if (fps === null) continue;
    next[id] = fps;
  }
  return next;
};

/**
 * 某块屏实际用的帧率：单独配过用它，没配过回落到全局那一个。
 * 主进程算策略、设置页显示滑杆都走这里，两边不会各算一套。
 */
export const frameRateOf = (
  settings: Pick<WallpaperSettings, 'frameRate' | 'frameRates'>,
  displayId: string,
): number => settings.frameRates?.[displayId] ?? settings.frameRate;

/**
 * 丢掉已经不存在的屏留下的帧率键。
 *
 * 只做这一件事：屏幕重插、换口之后 id 会变，旧屏的键再没人读得懂，留着只会越攒越多。
 *
 * 刷新率刻意不在这里参与收敛。刷新率是瞬时事实——虚拟显示器、扩展坞、系统省电、
 * 驱动重连都可能让一次读数掉到 60，而那一次读数写进配置就是永久的：用户设的 144 被
 * 改成 60 之后，就算刷新率恢复也不会自己变回来。上限在真正生效的地方夹
 * （主进程 applyPolicy 用 Math.min(设定, 当前刷新率)），配置里保留的始终是用户的选择。
 */
export const reconcileFrameRates = (
  rates: Record<string, number>,
  displays: readonly Pick<WallpaperDisplay, 'id'>[],
): { rates: Record<string, number>; changed: boolean } => {
  const existing = new Set(displays.map((display) => display.id));
  const next: Record<string, number> = {};
  let changed = false;
  for (const [id, value] of Object.entries(rates ?? {})) {
    if (!existing.has(id)) {
      changed = true;
      continue;
    }
    next[id] = value;
  }
  return { rates: next, changed };
};

export const normalizeWallpaperSettings = (
  input: Partial<WallpaperSettings> | null | undefined = {},
): WallpaperSettings => {
  const raw = (input ?? {}) as Partial<WallpaperSettings> & {
    frameRate?: unknown;
    frameRates?: unknown;
  };
  const ids = Array.isArray(raw.displayIds)
    ? raw.displayIds
        .filter((id) => typeof id === 'string' && id.trim().length > 0)
        .map((id) => String(id).trim())
        .filter((id) => id.length > 0)
    : DEFAULT_WALLPAPER_SETTINGS.displayIds;
  return {
    displayIds: Array.from(new Set(ids)),
    contentMode: CONTENT_MODES.includes(raw.contentMode as WallpaperContentMode)
      ? (raw.contentMode as WallpaperContentMode)
      : DEFAULT_WALLPAPER_SETTINGS.contentMode,
    pauseBehavior: raw.pauseBehavior === 'hide' ? 'hide' : 'freeze',
    frameRate: readFrameRate(raw.frameRate) ?? DEFAULT_WALLPAPER_SETTINGS.frameRate,
    frameRates: normalizeFrameRates(raw.frameRates),
    palette: PALETTE_KEYS.includes(raw.palette as WallpaperPaletteKey)
      ? (raw.palette as WallpaperPaletteKey)
      : DEFAULT_WALLPAPER_PALETTE_KEY,
    texture: normalizeTexture(raw.texture),
  };
};
