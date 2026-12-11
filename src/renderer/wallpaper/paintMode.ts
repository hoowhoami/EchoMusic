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
