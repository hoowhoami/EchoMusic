/**
 * 壁纸页面「画不画、按多少帧画」的唯一判据来源。
 * 页面只负责把主进程的状态喂进来，决定放在这里 —— 这样它能在单测里被直接验证，
 * 不用去 grep 页面源码里的表达式。
 */
export type WallpaperPaintMode = 'live' | 'warming' | 'frozen';

export interface WallpaperPaintInput {
  /** 页面此刻该不该停画：看不见、被盖住、暂停。 */
  frozen: boolean;
  /** 暂停冻结前的预热脉冲：先给插件把这帧画出来的机会。 */
  warmingUp: boolean;
  /** 主进程给的帧预算；暂停时是 0（0 的语义是不限，不等于冻结）。 */
  frameRate: number;
  /** 设置里用户要的帧率：预热期间主进程给 0，得按这个值放行。 */
  configuredFrameRate: number;
}

/** 预热期间没有可用预算时的兜底帧率。 */
export const DEFAULT_WARM_UP_FPS = 60;

export const resolvePaintMode = (input: WallpaperPaintInput): WallpaperPaintMode => {
  if (!input.frozen) return 'live';
  return input.warmingUp ? 'warming' : 'frozen';
};

export const resolvePaintFps = (input: WallpaperPaintInput): number =>
  resolvePaintMode(input) === 'warming'
    ? input.configuredFrameRate || DEFAULT_WARM_UP_FPS
    : input.frameRate;

/** 下发给插件的帧率契约：预热期间只放帧率、不带 frozen。 */
export const resolvePaintFrame = (input: WallpaperPaintInput): { fps: number; frozen: boolean } => {
  const mode = resolvePaintMode(input);
  return { fps: resolvePaintFps(input), frozen: mode === 'frozen' };
};

export interface WallpaperWarmUpInput {
  /** 页面此刻是否冻结。 */
  frozen: boolean;
  /** 主进程帧策略原因：只有 'paused'（暂停且保留画面）才预热，最大化/隐藏/停用不预热。 */
  reason: string | undefined;
  /** 暂停时行为：只有 'freeze'（暂停壁纸）才预热，'hide'（关闭壁纸）不预热。 */
  pauseBehavior: string | undefined;
  /** 插件是否接上帧率契约（无 iframe 时帧门控也上报受控，所以还要再看 hasSurface）。 */
  frameActive: boolean;
  /** 页面里是否有会被预热样式藏起来的自绘画面（iframe 或 ctx.graphics 画布）。 */
  hasSurface: boolean;
  /** 插件是否已画出过画面。 */
  painted: boolean;
}

/**
 * 本轮暂停是否「确实会执行预热」的唯一判据：预热 watch 与 warmUpPending 必须共用同一份条件。
 * 一旦两边分叉（不启动预热却仍按待预热算），插件的歌词接管会被无限期挂起成死锁。
 * 纯 DOM 皮肤没有会被预热样式藏起来的自绘面，也不存在「画面藏着时让位会空白」，故不预热。
 */
export const shouldWarmUpWallpaper = (input: WallpaperWarmUpInput): boolean =>
  input.frozen &&
  input.reason === 'paused' &&
  input.pauseBehavior === 'freeze' &&
  input.frameActive &&
  input.hasSurface &&
  !input.painted;
