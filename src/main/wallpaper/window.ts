/**
 * 桌面壁纸窗口：每块被选中的显示器一个窗口，显示在桌面背景层。
 * Windows 挂到 Explorer 的 WorkerW 上；macOS / Linux X11 交给 Electron 的
 * desktop 窗口类型，由系统把它放到桌面图标层之下。
 * 内容复用主渲染进程（index.html + #/wallpaper），因此不用重新注入 store。
 */
import { BrowserWindow, screen, type Display } from 'electron';
import { join } from 'node:path';
import { getNativeWallpaper, type NativeWallpaperMonitor } from '../native/platform';
import { getWallpaperSupport } from './support';
import { nativeWindowHandle } from '../native/handle';
import type { WallpaperFramePolicy } from './policy';
import { installWindowBackgroundThrottling } from '../windowBackgroundThrottling';
import log from '../logger';

export interface WallpaperSurface {
  displayId: string;
  win: BrowserWindow;
  monitor: NativeWallpaperMonitor | null;
  /** 这块屏的前台窗口当前是否最大化：是的话整块屏被盖住，壁纸停画。 */
  foregroundMaximized: boolean;
  /** 壁纸里的插件自绘画面没接帧率契约：冻结时宿主只能把窗口一起收起来。 */
  pluginFrameUnsupported: boolean;
  /** 这块屏当前的省电档位；每块屏各算各的。 */
  policy: WallpaperFramePolicy | null;
  attached: boolean;
  /** 这个窗口在该显示器上应占的屏幕矩形（DIP，Electron 口径）。 */
  rect: { x: number; y: number; width: number; height: number };
  /** 同一矩形的屏幕物理像素版本（仅 Windows 原生 SetWindowPos 使用）。 */
  nativeRect: { x: number; y: number; width: number; height: number };
  /** 这块屏的缩放系数，用于把渲染层上报的 CSS 像素换算成物理像素。 */
  scaleFactor: number;
  /** 已经下发给这个窗口的省电策略；新建窗口从这里开始是空，必须补下发一次。 */
  applied: { frameRate: number; visible: boolean; reason: WallpaperFramePolicy['reason'] } | null;
}

export interface WallpaperMonitorEvent {
  displayId: string;
  foregroundMaximized: boolean;
}

/** 等首帧的上限：dev 下壁纸窗口要重新加载整个前端，不能无限期等。 */
const FIRST_PAINT_TIMEOUT_MS = 1500;
/** 挂载前先让窗口显示一下，避免桌面上出现一块空白。 */
const ATTACH_SETTLE_MS = 60;
/** 挂上之后复摆的时机（毫秒）：覆盖「挂上 → 首帧 → 缩放稳定」这段窗口期。 */
const ATTACH_RESTACK_DELAYS_MS = [60, 400, 1200];
/** 前台状态轮询间隔：前台窗口最大化后，壁纸整块被盖住靠它发现。 */
const FOREGROUND_POLL_MS = 500;

/**
 * 壁纸在该显示器上应占的矩形。
 * Windows 上左右按整屏算（工作区左右会被桌面浮窗挤掉几像素，用工作区会导致两边
 * 露边），底边跟随工作区底边——任务栏不自动隐藏时让开任务栏，自动隐藏后工作区
 * 就是整块屏，壁纸随之铺满。macOS / Linux 的桌面层横跨整块屏幕，菜单栏、Dock
 * 与面板浮在壁纸之上，按整屏几何摆放。
 */
const displayBounds = (display: Display) => {
  const bounds = {
    x: Math.round(display.bounds.x),
    y: Math.round(display.bounds.y),
    width: Math.max(1, Math.round(display.bounds.width)),
    height: Math.max(1, Math.round(display.bounds.height)),
  };
  if (process.platform !== 'win32') return bounds;
  return {
    ...bounds,
    height: Math.max(
      1,
      Math.round(display.workArea.y + display.workArea.height - display.bounds.y),
    ),
  };
};

/** 显示器缩放系数；异常值（0/NaN）按 1 处理，否则原生侧会摆出 0 尺寸的窗口。 */
const scaleOf = (display: Display): number =>
  Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;

/**
 * 同一个矩形换算成屏幕物理像素。原生侧（SetWindowPos）按物理像素摆放，Electron 的
 * display.bounds / BrowserWindow 构造参数全是 DIP，两边不能混用：150% 缩放的
 * 2880×1620 屏按 DIP 摆出去只盖住 1920×1080，桌面会露 1/3。
 */
export const displayPhysicalBounds = (display: Display) => {
  const bounds = displayBounds(display);
  const scale = scaleOf(display);
  // 原点不能乘本屏缩放：DIP 坐标是各屏首尾相接的，原点里已经含有别的屏按别的缩放
  // 折算出的偏移（主屏 150%、副屏 100% 上下排列时，副屏 DIP 原点 y=720 乘 1 得 720，
  // 而它的物理原点在 1080），乘出来整块窗口就偏了。交给 Electron 的 DIP→物理换算。
  const origin = screen.dipToScreenPoint({
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
  });
  return {
    x: Math.round(origin.x),
    y: Math.round(origin.y),
    width: Math.max(1, Math.round(bounds.width * scale)),
    height: Math.max(1, Math.round(bounds.height * scale)),
  };
};

/** 目标矩形是否已经就是这个尺寸（任务栏显示/隐藏、改分辨率都会走到这里）。 */
export const surfaceMatchesDisplay = (surface: WallpaperSurface, display: Display): boolean => {
  const bounds = displayBounds(display);
  return (
    surface.rect.x === bounds.x &&
    surface.rect.y === bounds.y &&
    surface.rect.width === bounds.width &&
    surface.rect.height === bounds.height
  );
};

/**
 * 等第一帧能显示就返回，不等整页加载完。ready-to-show 在 Chromium 画出首帧时
 * 触发：dev 下整个前端要在壁纸窗口里重新加载一遍，等 did-finish-load 要好几秒，
 * 而挂载只需要已经合成过一帧。1.5 秒还没出首帧就直接往下走，剩下的内容挂上去
 * 之后继续加载。
 */
const waitForFirstPaint = (win: BrowserWindow): Promise<void> =>
  new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, FIRST_PAINT_TIMEOUT_MS);
    win.once('ready-to-show', finish);
    win.webContents.once('did-fail-load', finish);
  });

export const createWallpaperSurface = async (
  display: Display,
  onMonitorState: (event: WallpaperMonitorEvent) => void,
  /** 窗口被系统销毁（桌面层重建）时回调，由主进程决定重建。 */
  onLost: () => void,
): Promise<WallpaperSurface | null> => {
  const support = getWallpaperSupport();
  if (!support.supported) {
    log.warn('[Wallpaper] 当前平台或桌面环境不支持壁纸层:', support.hint);
    return null;
  }
  // Windows 需要把窗口挂进 WorkerW 并走原生摆放；macOS/Linux 由 Electron 的
  // desktop 窗口类型负责层级，窗口自己按整屏矩形摆放。
  const useNativeAttach = process.platform === 'win32';
  const native = useNativeAttach ? getNativeWallpaper() : null;
  if (useNativeAttach && !native) {
    log.warn('[Wallpaper] 原生模块不支持壁纸挂载，请重新构建 echo-platform-adaptor');
    return null;
  }
  const bounds = displayBounds(display);
  const nativeRect = useNativeAttach ? displayPhysicalBounds(display) : bounds;
  const candidate = new BrowserWindow({
    ...bounds,
    title: 'EchoMusic 桌面壁纸',
    frame: false,
    // 无边框窗口默认仍带 WS_THICKFRAME，客户区四边被隐形边框吃掉 7px，
    // 画面就填不满窗口，桌面上会露出原来壁纸的窄条。
    thickFrame: false,
    // 透明底：仅歌词模式要让系统桌面壁纸透出来，其余模式由页面自己画背景。
    transparent: true,
    backgroundColor: '#00000000',
    show: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: process.platform !== 'linux',
    // 桌面层窗口不参与任务切换：Windows 用工具窗口；macOS / Linux 用 Electron 的
    // desktop 类型（macOS 把窗口放到桌面图标层之下，Linux X11 设置
    // _NET_WM_WINDOW_TYPE_DESKTOP）。
    type:
      process.platform === 'win32'
        ? 'toolbar'
        : process.platform === 'darwin' || process.platform === 'linux'
          ? 'desktop'
          : undefined,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // 壁纸窗口要加载插件的 file:// 页面与插件本地服务，与主窗口保持一致，否则 iframe 被同源策略拦下、页面根本不加载。
      webSecurity: false,
      allowRunningInsecureContent: true,
      backgroundThrottling: true,
      zoomFactor: 1,
      disableDialogs: true,
    },
  });
  installWindowBackgroundThrottling(candidate);
  // 页面 <title> 会把窗口标题覆盖成 `EchoMusic`，固定住便于排查时按标题找窗口。
  candidate.on('page-title-updated', (event) => event.preventDefault());
  const surface: WallpaperSurface = {
    displayId: String(display.id),
    win: candidate,
    monitor: null,
    foregroundMaximized: false,
    policy: null,
    attached: false,
    rect: bounds,
    nativeRect,
    scaleFactor: scaleOf(display),
    pluginFrameUnsupported: false,
    applied: null,
  };
  // 监听要在 loadURL 之前挂上：ready-to-show 可能就在加载过程中触发，晚了就漏掉。
  const painted = waitForFirstPaint(candidate);
  try {
    const dev = process.env.VITE_DEV_SERVER_URL;
    if (dev) {
      const url = new URL('index.html', dev);
      url.hash = '/wallpaper';
      await candidate.loadURL(url.toString());
    } else {
      await candidate.loadFile(join(__dirname, '../../dist/index.html'), { hash: '/wallpaper' });
    }
    await painted;
    if (candidate.isDestroyed()) return null;
    // 首帧已经有了，再让窗口显示一小会儿，避免刚挂上去时桌面上出现一块空白。
    candidate.showInactive();
    await new Promise((resolve) => setTimeout(resolve, ATTACH_SETTLE_MS));
    if (candidate.isDestroyed()) return null;
  } catch (error) {
    // 加载失败（dev server 拒连、dist 缺失）必须销毁窗口再走重试：show:false 的窗口
    // 没人管也没人销毁，重试还会再建一个，孤儿窗口连同渲染进程就这样越攒越多。
    if (!candidate.isDestroyed()) candidate.destroy();
    log.warn('[Wallpaper] 壁纸页面加载失败，稍后重试挂载:', error);
    return null;
  }
  try {
    if (useNativeAttach) {
      const addon = native;
      if (!addon) throw new Error('原生壁纸模块不可用');
      const handle = nativeWindowHandle(candidate);
      addon.wallpaperAttach(handle);
      addon.wallpaperResize(
        handle,
        nativeRect.x,
        nativeRect.y,
        nativeRect.width,
        nativeRect.height,
      );
      surface.attached = true;
      log.info(
        '[Wallpaper] 已挂载到显示器 ' +
          surface.displayId +
          '（屏幕 ' +
          display.size.width +
          'x' +
          display.size.height +
          '，窗口 ' +
          bounds.width +
          'x' +
          bounds.height +
          '）',
      );
      // 挂载完立刻复摆几次：Chromium 在窗口「重新显示」时会按屏幕坐标恢复自己那份
      // bounds，插屏时系统报的矩形也可能滞后。三次覆盖「挂上→首帧→缩放稳定」这段窗口期。
      for (const delay of ATTACH_RESTACK_DELAYS_MS) {
        const timer = setTimeout(() => {
          if (surface.win.isDestroyed()) return;
          try {
            resyncWallpaperSurface(surface);
          } catch (error) {
            log.warn('[Wallpaper] 挂载后复摆失败:', error);
          }
        }, delay);
        surface.win.once('closed', () => clearTimeout(timer));
      }
      surface.monitor = new addon.WallpaperMonitor(handle, FOREGROUND_POLL_MS, (state) => {
        // 只认明确的 false：原生模块版本不一致时字段可能读成 undefined，
        // 用 !state.alive 会把它当成窗口没了，进而每 5 秒重建一次。
        if (state.alive === false) {
          onLost();
          return;
        }
        surface.foregroundMaximized = state.foregroundMaximized === true;
        onMonitorState({
          displayId: surface.displayId,
          foregroundMaximized: surface.foregroundMaximized,
        });
      });
    } else {
      // macOS / Linux：没有 reparent，窗口按整屏矩形摆放，层级由 desktop 窗口类型决定。
      candidate.setBounds(bounds);
      // 桌面层不接受鼠标：点击落到桌面图标与系统壁纸所在的那一层。
      candidate.setIgnoreMouseEvents(true);
      if (process.platform === 'linux') {
        // _NET_WM_STATE_STICKY + 全部工作区：切换虚拟桌面时壁纸跟着走。
        candidate.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
      }
      surface.attached = true;
      log.info(
        '[Wallpaper] 已挂载到桌面层（显示器 ' +
          surface.displayId +
          '，窗口 ' +
          bounds.width +
          'x' +
          bounds.height +
          '）',
      );
    }
  } catch (error) {
    log.error('[Wallpaper] 挂载失败:', error);
    candidate.destroy();
    return null;
  }
  return surface;
};

/**
 * 按记录的屏幕矩形把窗口重新摆一遍。挂载后它是桌面宿主的子窗口，而 Chromium
 * 在窗口重新显示时仍会按屏幕坐标恢复自己那份 bounds，落点就会整整偏一个宿主
 * 原点，所以每次把它显示出来之后都要按父窗口坐标重新摆一次。
 */
export const placeWallpaperSurface = (surface: WallpaperSurface): void => {
  if (!surface.attached || surface.win.isDestroyed()) return;
  // macOS / Linux 的桌面窗口没有 reparent，Electron 的屏幕坐标就是窗口坐标。
  if (process.platform !== 'win32') {
    surface.win.setBounds(surface.rect);
    return;
  }
  const native = getNativeWallpaper();
  if (!native) return;
  // 隐藏期间一律不摆：原生摆放带 SWP_SHOWWINDOW，会把窗口在 Win32 层重新显示，
  // 而 Chromium 仍按「隐藏」对待（不重绘），桌面上就留下那块窗口的空壳。
  if (surface.win.isVisible?.() === false) return;
  try {
    const { x, y, width, height } = surface.nativeRect;
    native.wallpaperResize(nativeWindowHandle(surface.win), x, y, width, height);
  } catch (error) {
    log.warn('[Wallpaper] 摆放窗口失败:', error);
  }
};

/**
 * 显示器矩形变化（任务栏显示/隐藏、改分辨率、改缩放）后按新矩形摆一遍。
 * 窗口只是换尺寸，内容不重建，歌词和播放不会中断。
 */
export const resizeWallpaperSurface = (surface: WallpaperSurface, display: Display): void => {
  if (surface.win.isDestroyed()) return;
  const bounds = displayBounds(display);
  surface.rect = bounds;
  surface.nativeRect = process.platform === 'win32' ? displayPhysicalBounds(display) : bounds;
  surface.scaleFactor = scaleOf(display);
  if (!surface.attached || process.platform !== 'win32') {
    // 普通顶层窗口或 macOS/Linux 的桌面窗口：窗口坐标就是屏幕坐标，交给 Electron 摆。
    surface.win.setBounds(bounds);
    return;
  }
  // 挂载之后它是桌面宿主的子窗口：Electron 的 setBounds 会把屏幕坐标直接当
  // 子窗口坐标用，落点整整偏一个宿主原点（还会被再夹一次），所以只走原生。
  placeWallpaperSurface(surface);
};

/** 按显示器 id 找回当前那块屏；拔掉了就返回 null。 */
const findDisplay = (displayId: string): Display | null =>
  screen.getAllDisplays().find((display) => String(display.id) === displayId) ?? null;

/**
 * 用「当前这块屏的真实矩形」校准并摆放窗口，返回矩形是否变了。
 *
 * 插拔屏幕的瞬间 Electron 报的 bounds 可能还是旧的：新屏常常先以主屏原点 (0,0)
 * 出现，几百毫秒后才改成本来的位置。窗口是按创建那一刻的矩形挂上去的，只信那一刻，
 * 就会留在主屏上——用户在设置里勾的是副屏，画面上却出现在主屏，看上去就是「反了」。
 * 所以挂载之后、以及每次显示器事件之后都要按最新几何复摆一遍。
 */
export const resyncWallpaperSurface = (surface: WallpaperSurface): boolean => {
  if (surface.win.isDestroyed()) return false;
  const display = findDisplay(surface.displayId);
  if (!display) return false;
  if (!surfaceMatchesDisplay(surface, display)) {
    resizeWallpaperSurface(surface, display);
    return true;
  }
  placeWallpaperSurface(surface);
  return false;
};

/** 这块屏的刷新率；取不到时返回 0，由调用方按档位原值处理。 */
export const surfaceRefreshRate = (surface: WallpaperSurface): number => {
  const frequency = findDisplay(surface.displayId)?.displayFrequency ?? 0;
  return Number.isFinite(frequency) && frequency > 0 ? frequency : 0;
};

export const destroyWallpaperSurface = (surface: WallpaperSurface): void => {
  try {
    surface.monitor?.stop();
  } catch (error) {
    log.warn('[Wallpaper] 停止前台状态监控失败:', error);
  }
  surface.monitor = null;
  const native = process.platform === 'win32' ? getNativeWallpaper() : null;
  if (native && surface.attached) {
    try {
      native.wallpaperDetach(nativeWindowHandle(surface.win));
    } catch (error) {
      log.warn('[Wallpaper] 解挂失败:', error);
    }
    surface.attached = false;
  }
  if (!surface.win.isDestroyed()) surface.win.destroy();
};

/** 按显示器 id 找当前显示器；找不到或已被拔掉时回落到主屏。 */
export const resolveDisplays = (displayIds: string[]): Display[] => {
  const all = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const wanted = displayIds
    .map((id) => all.find((display) => String(display.id) === id))
    .filter((display): display is Display => Boolean(display));
  if (wanted.length) return wanted;
  return [primary];
};
