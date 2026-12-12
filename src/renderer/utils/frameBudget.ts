import { isPageFrozen } from './pageFreeze';

/**
 * 壁纸窗口的渲染帧预算。
 *
 * 主进程的 webContents.setFrameRate() 只对离屏渲染生效，对挂在桌面层的普通窗口
 * 完全不起作用，所以策略下发的目标帧率只能落在页面侧：各个自绘循环在真正
 * 下一帧交给 scheduleDrawFrame() 安排：没到点先等着，到点才向合成器要帧。
 *
 * 预算由壁纸窗口按策略下发（0 = 不限）。每个循环各自计数，避免多个循环互相
 * 抢配额把其中一路饿死；主窗口从不设置预算，永远是 0，行为不受影响。
 *
 * 冻结不用 0 表达：0 的语义是「不限」，用它兼职会得到「一冻结就放开所有限制」。
 * 冻结由 pageFreeze 单独判定，这里只负责在冻结期间不向合成器要帧。
 */
let budgetFps = 0;
/** 冻结期间的自检间隔：不解冻就一直等，解冻后自动接回预算。 */
const FROZEN_RETRY_MS = 250;
const lastDrawAt = new Map<string, number>();

export const setRenderFrameRate = (fps: number): void => {
  const next = Number.isFinite(fps) && fps > 0 ? Math.min(fps, 240) : 0;
  if (next === budgetFps) return;
  budgetFps = next;
  // 换档后立刻放行一帧，避免刚解冻时画面卡到下一个周期。
  lastDrawAt.clear();
};

export interface FrameHandle {
  raf: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * 按预算安排下一帧：只有到点才向合成器要帧。
 *
 * 在 rAF 回调里直接再 requestAnimationFrame，等于按显示器刷新率（高刷屏 144Hz）
 * 每帧都把合成器叫醒 —— 预算只挡住「画不画」，挡不住「要不要一帧」，
 * 所以出帧数恒等于刷新率、帧预算看不出差别。这里未到点先用 setTimeout 等，
 * 到点才 requestAnimationFrame，一个预算周期只唤醒一次。
 */
export const scheduleDrawFrame = (key: string, draw: (now: number) => void): FrameHandle => {
  const handle: FrameHandle = { raf: null, timer: null };
  const request = () => {
    handle.timer = null;
    handle.raf = requestAnimationFrame((now) => {
      handle.raf = null;
      // 截止时间必须用 performance.now() 记：rAF 回调参数是合成器预测的呈现时间，
      // 在桌面层子窗口里会明显超前于 performance.now()（实测偏 ~68ms）。两者混用会把
      // 「等一个 5ms 的预算周期」算成「等 73ms」，非 0 预算下帧率直接掉到十几帧。
      // draw 仍收 rAF 时间戳：动画内部前后帧都用同一个时基，差值才是真实耗时。
      lastDrawAt.set(key, performance.now());
      draw(now);
    });
  };
  const armBudget = () => {
    if (budgetFps <= 0) {
      request();
      return;
    }
    const wait = (lastDrawAt.get(key) ?? 0) + 1000 / budgetFps - performance.now();
    if (wait <= 0) request();
    else handle.timer = setTimeout(request, wait);
  };
  // 冻结期间只用慢速 setTimeout 自检（不碰 requestAnimationFrame，合成器就不会被叫醒），
  // 解冻后第一轮自检就把循环接回预算，不用各个循环各自订阅冻结事件。
  const waitWhileFrozen = () => {
    handle.timer = null;
    if (isPageFrozen()) {
      handle.timer = setTimeout(waitWhileFrozen, FROZEN_RETRY_MS);
      return;
    }
    armBudget();
  };
  waitWhileFrozen();
  return handle;
};

export const cancelScheduledFrame = (handle: FrameHandle | null | undefined): void => {
  if (!handle) return;
  if (handle.raf !== null) cancelAnimationFrame(handle.raf);
  if (handle.timer !== null) clearTimeout(handle.timer);
  handle.raf = null;
  handle.timer = null;
};
