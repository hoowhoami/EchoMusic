import type { BrowserWindow } from 'electron';

/**
 * 背景节流：窗口不该被 Chromium 判成「后台」时放开，判成后台时关上。
 *
 * 全模块只有这里写 webContents.setBackgroundThrottling —— 其他模块要按自己的策略控制，
 * 一律调 setWindowThrottlingOverride()。两个写入者会互相覆盖，壁纸窗口就踩过这个坑。
 */
interface ThrottleState {
  /** 窗口自己声明的节流开关；null 表示按可见性 / 最小化推导。 */
  override: boolean | null;
  /** 按事件推导出来的默认值，构造时为 true（与构造参数 backgroundThrottling 一致）。 */
  derived: boolean;
  /** 上一次真正写进 webContents 的值，用来跳过重复写入。 */
  applied: boolean | null;
}

const states = new WeakMap<BrowserWindow, ThrottleState>();

function applyThrottling(win: BrowserWindow): void {
  const state = states.get(win);
  if (!state || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const next = state.override ?? state.derived;
  if (state.applied === next) return;
  state.applied = next;
  win.webContents.setBackgroundThrottling(next);
}

/** Keep shown UI animating even when Chromium classifies it as occluded. */
export function installWindowBackgroundThrottling(win: BrowserWindow): void {
  const state: ThrottleState = { override: null, derived: true, applied: null };
  states.set(win, state);
  const onShow = () => {
    state.derived = win.isMinimized();
    applyThrottling(win);
  };
  const onHide = () => {
    state.derived = true;
    applyThrottling(win);
  };
  const onRestore = () => {
    state.derived = !win.isVisible() || win.isMinimized();
    applyThrottling(win);
  };

  // Constructors start with backgroundThrottling:true and show:false. Do not
  // force visibility here: floating windows still need their ready-to-show paint,
  // while the main window deliberately uses paintWhenInitiallyHidden:false.
  win.on('show', onShow);
  win.on('hide', onHide);
  win.on('minimize', onHide);
  win.on('restore', onRestore);
  win.once('closed', () => {
    states.delete(win);
    win.off('show', onShow);
    win.off('hide', onHide);
    win.off('minimize', onHide);
    win.off('restore', onRestore);
  });
}

/**
 * 由窗口的属主声明节流开关（true = 允许 Chromium 降频）。
 *
 * 传 null 表示交回可见性推导。壁纸窗口在「看不见」时传 true：窗口已被隐藏，
 * 页面本来就不该再出帧，让 Chromium 直接停掉比降到 1fps 更省。
 */
export function setWindowThrottlingOverride(win: BrowserWindow, throttling: boolean | null): void {
  const state = states.get(win);
  if (!state || state.override === throttling) return;
  state.override = throttling;
  applyThrottling(win);
}
