import { BrowserWindow, screen, type Point, type Rectangle } from 'electron';
import log from '../logger';
import { ipcRegistry } from '../ipc/registry';
import {
  getNativeWindowCaption,
  type NativeWindowCaption,
  type NativeWindowCaptionRect,
} from '../native/platform';
import { nativeWindowHandle } from '../native/handle';

export interface CssCaptionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface CaptionSnapRendererPayload {
  rects: CssCaptionRect[];
  interactionSuspended: boolean;
}

export interface WindowCaptionSupportOptions {
  /** 测试或注入用；默认从 echo-platform-adaptor 加载。 */
  native?: NativeWindowCaption | null;
  /** 主窗口全屏（含模拟全屏）判定，默认 win.isFullScreen()。 */
  isFullscreen?: () => boolean;
  /**
   * 系统是否具备贴靠布局能力（Win11 且窗口非透明），由调用方按窗口背景一次性判定，
   * 默认 false。只有原生安装成功后才会对外报告贴靠可用。
   */
  snapLayouts?: boolean;
  /** 透明窗口按工作区模拟最大化，原生系统菜单的「最大化」需按此放行。 */
  emulatedMaximize?: boolean;
}

export interface WindowCaptionSupportController {
  updateFromRenderer(payload: unknown): void;
  syncNow(): void;
  dispose(): void;
}

const MAX_SNAP_BUTTON_RECTS = 16;
const controllers = new Map<number, WindowCaptionSupportController>();
/** 原生子类已安装且系统具备贴靠能力的窗口；渲染层只认这一份结论。 */
const snapLayoutsWindows = new Set<number>();
let ipcListenerRegistered = false;

export function sanitizeCaptionSnapPayload(value: unknown): CaptionSnapRendererPayload | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.rects)) return null;
  const rects: CssCaptionRect[] = [];
  for (const item of record.rects) {
    if (rects.length >= MAX_SNAP_BUTTON_RECTS) break;
    if (!item || typeof item !== 'object') continue;
    const rect = item as Record<string, unknown>;
    const { left, top, right, bottom } = rect as Record<
      'left' | 'top' | 'right' | 'bottom',
      unknown
    >;
    if (
      typeof left !== 'number' ||
      typeof top !== 'number' ||
      typeof right !== 'number' ||
      typeof bottom !== 'number' ||
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(right) ||
      !Number.isFinite(bottom) ||
      right <= left ||
      bottom <= top
    )
      continue;
    rects.push({ left, top, right, bottom });
  }
  return { rects, interactionSuspended: record.interactionSuspended === true };
}

/**
 * 将渲染层 CSS 像素矩形换算为屏幕物理像素矩形，与 window/pointer.ts 的坐标约定互为逆运算：
 * screenDip = contentOrigin + css * zoomFactor，再经 screen.dipToScreenPoint 转物理像素。
 */
export function computeCaptionPhysicalRects(
  contentBounds: Rectangle,
  zoomFactor: number,
  cssRects: ReadonlyArray<CssCaptionRect>,
  dipToScreenPoint: (point: Point) => Point,
): NativeWindowCaptionRect[] {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const result: NativeWindowCaptionRect[] = [];
  for (const rect of cssRects) {
    const topLeft = dipToScreenPoint({
      x: contentBounds.x + rect.left * zoom,
      y: contentBounds.y + rect.top * zoom,
    });
    const bottomRight = dipToScreenPoint({
      x: contentBounds.x + rect.right * zoom,
      y: contentBounds.y + rect.bottom * zoom,
    });
    if (bottomRight.x > topLeft.x && bottomRight.y > topLeft.y) {
      result.push({
        left: topLeft.x,
        top: topLeft.y,
        right: bottomRight.x,
        bottom: bottomRight.y,
      });
    }
  }
  return result;
}

/** 最大化 / 还原的唯一切换入口：Vue 标题栏按钮与原生系统菜单共用。 */
export type MaximizableWindow = Pick<
  BrowserWindow,
  'isDestroyed' | 'isMaximized' | 'maximize' | 'unmaximize'
>;

/**
 * 切换窗口最大化。不检查 isMaximizable()：Windows 上它只反映 WS_MAXIMIZEBOX，
 * 透明窗口没有该样式位，但 Electron 仍按工作区模拟 maximize()/unmaximize()。
 * restore 省略时按当前状态切换，显式传入时用于菜单的「最大化」/「还原」命令。
 */
export function toggleWindowMaximize(win: MaximizableWindow, restore?: boolean) {
  if (win.isDestroyed()) return;
  const shouldRestore = restore ?? win.isMaximized();
  if (shouldRestore) {
    if (win.isMaximized()) win.unmaximize();
    return;
  }
  if (!win.isMaximized()) win.maximize();
}

const noopController: WindowCaptionSupportController = {
  updateFromRenderer() {},
  syncNow() {},
  dispose() {},
};

export function installWindowCaptionSupport(
  win: BrowserWindow,
  options: WindowCaptionSupportOptions = {},
): WindowCaptionSupportController {
  const native =
    options.native !== undefined
      ? options.native
      : process.platform === 'win32'
        ? getNativeWindowCaption()
        : null;
  if (!native) return noopController;

  const handle = nativeWindowHandle(win);
  // closed 阶段 Electron 的原生窗口与 webContents 包装可能已失效，提前缓存引用并在使用时判空捕获。
  const windowId = win.id;
  const webContents = win.webContents;
  const snapLayouts = options.snapLayouts === true;
  const isFullscreen = () => (options.isFullscreen ? options.isFullscreen() : win.isFullScreen());

  let disposed = false;
  let nativeUninstalled = false;
  let cssRects: CssCaptionRect[] = [];
  let interactionSuspended = false;

  const syncNow = () => {
    try {
      if (disposed || win.isDestroyed() || webContents.isDestroyed()) return;
      const rects = computeCaptionPhysicalRects(
        win.getContentBounds(),
        webContents.getZoomFactor(),
        cssRects,
        (point) => screen.dipToScreenPoint(point),
      );
      native.updateWindowCaption(
        handle,
        rects,
        win.isMaximized(),
        isFullscreen(),
        interactionSuspended,
      );
    } catch (error) {
      log.warn('[WindowCaption] 同步最大化按钮命中区域失败:', error);
    }
  };

  const installed = (() => {
    try {
      return native.installWindowCaption(
        handle,
        snapLayouts,
        options.emulatedMaximize === true,
        (error, restore) => {
          if (error) {
            log.warn('[WindowCaption] 原生菜单最大化命令回调异常:', error);
            return;
          }
          try {
            toggleWindowMaximize(win, Boolean(restore));
          } catch (commandError) {
            // 菜单关闭到异步回调执行之间窗口可能已销毁，退出路径绝不向外抛异常。
            log.warn('[WindowCaption] 菜单最大化命令执行失败:', commandError);
          }
        },
      );
    } catch (error) {
      log.warn('[WindowCaption] 安装原生标题栏子类失败:', error);
      return false;
    }
  })();
  if (!installed) return noopController;
  // 透明窗口没有 WS_MAXIMIZEBOX，原生命中测试永远拿不到贴靠面板；原生安装失败同理。
  // 只有安装成功才登记，避免渲染层隐藏了 tooltip 却没有贴靠面板。
  if (snapLayouts) snapLayoutsWindows.add(windowId);

  const reSyncEvents: string[] = [
    'move',
    'resize',
    'maximize',
    'unmaximize',
    'restore',
    'enter-full-screen',
    'leave-full-screen',
  ];
  for (const eventName of reSyncEvents) win.on(eventName as never, syncNow);

  // 仅整页加载才清空旧页面的按钮缓存。哈希路由的 pushState / replaceState / 后退同样会触发
  // did-start-loading，但渲染层对相同负载去重后不会重发，清空会让贴靠布局在路由跳转后失效。
  const onNavigation = (
    _event: unknown,
    _url: string,
    isInPlace: boolean,
    isMainFrame: boolean,
  ) => {
    if (!isMainFrame || isInPlace) return;
    cssRects = [];
    interactionSuspended = false;
    syncNow();
  };
  webContents.on('did-start-navigation', onNavigation);

  const controller: WindowCaptionSupportController = {
    updateFromRenderer(payload: unknown) {
      if (disposed) return;
      const parsed = sanitizeCaptionSnapPayload(payload);
      if (!parsed) return;
      cssRects = parsed.rects;
      interactionSuspended = parsed.interactionSuspended;
      syncNow();
    },
    syncNow,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const eventName of reSyncEvents) {
        try {
          win.off(eventName as never, syncNow);
        } catch {
          // 窗口销毁阶段忽略解绑失败
        }
      }
      try {
        if (!win.isDestroyed() && !webContents.isDestroyed()) {
          webContents.off('did-start-navigation', onNavigation);
        }
      } catch {
        // closed 触发时原生 webContents 已销毁，无需也不能再调用 off
      }
      try {
        win.off('closed', onClosed);
      } catch {
        // 同上
      }
      if (controllers.get(windowId) === controller) controllers.delete(windowId);
      snapLayoutsWindows.delete(windowId);
      if (!nativeUninstalled) {
        nativeUninstalled = true;
        try {
          // 原生 HWND 销毁时已通过 WM_NCDESTROY 自行释放子类与状态，存活窗口才主动卸载。
          if (!win.isDestroyed()) native.uninstallWindowCaption(handle);
        } catch (error) {
          log.warn('[WindowCaption] 卸载原生标题栏子类失败:', error);
        }
      }
    },
  };

  function onClosed() {
    controller.dispose();
  }

  controllers.set(windowId, controller);
  win.once('closed', onClosed);
  ensureIpcListener();
  syncNow();
  return controller;
}

/** 该窗口当前能否弹出 Win11 贴靠布局；供 window:frame-state 下发给渲染层。 */
export function isWindowCaptionSnapLayoutsActive(win: Pick<BrowserWindow, 'id'>): boolean {
  return snapLayoutsWindows.has(win.id);
}

function ensureIpcListener() {
  if (ipcListenerRegistered) return;
  ipcListenerRegistered = true;
  ipcRegistry.registerListener('window:caption-snap-state', (event, payload: unknown) => {
    const browserWindow = BrowserWindow.fromWebContents(event.sender);
    if (
      !browserWindow ||
      event.sender !== browserWindow.webContents ||
      event.senderFrame !== browserWindow.webContents.mainFrame
    )
      return;
    controllers.get(browserWindow.id)?.updateFromRenderer(payload);
  });
}

/** 仅用于单元测试清理模块级注册表（不触碰 ipcRegistry 全局注册）。 */
export function clearWindowCaptionControllersForTest() {
  for (const controller of [...controllers.values()]) controller.dispose();
  controllers.clear();
  snapLayoutsWindows.clear();
}
