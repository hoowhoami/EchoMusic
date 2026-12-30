import { app } from 'electron';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import log from '../logger';
import type { NativeTaskbarLayout } from '../../shared/taskbar';
import type { TouchpadFrame } from '../../shared/touchpad';

export interface NativePlatform {
  getWindowCompositionDiagnostics?(handle: string): {
    acrylicDragHandlerInstalled?: boolean;
    acrylicSuspended?: boolean;
    acrylicLastOperationSucceeded?: boolean;
    acrylicKeepOnBlur?: boolean;
    legacyFrameRepairInstalled?: boolean;
    legacyFrameRepairLastSucceeded?: boolean;
    layered: boolean;
    noRedirectionBitmap: boolean;
    remoteSession: boolean;
    compositionEnabled?: boolean;
    accentState?: number;
    systemBackdrop?: number;
  } | null;
  setWindowComposition(handle: string, mode: number, keepOnBlur?: boolean, tint?: number): boolean;
  /** 失焦保持毛玻璃：WCA_FORCE_ACTIVEWINDOW_APPEARANCE(15)，旧版原生模块可能缺失。 */
  setWindowForceActiveAppearance?(handle: string, enabled: boolean): boolean;
  taskbarThumbnailEnable(handle: string, image: Buffer, width: number, height: number): void;
  taskbarThumbnailDisable(): void;
  taskbarThumbnailSetCover(image: Buffer, width: number, height: number): void;
}

let native: NativePlatform | null | undefined;
const loadAddon = () =>
  createRequire(join(process.cwd(), 'package.json'))(
    app.isPackaged
      ? join(process.resourcesPath, 'native/echo-platform-adaptor.node')
      : join(__dirname, '../../native/echo-platform-adaptor/echo-platform-adaptor.node'),
  );

export interface NativeWindowPointer {
  startWindowPointerMonitor(
    handle: Buffer,
    callback: (error: Error | null, point: { x: number; y: number }) => void,
  ): void;
  stopWindowPointerMonitor(): void;
}

let windowPointer: NativeWindowPointer | null | undefined;
export function getNativeWindowPointer(): NativeWindowPointer | null {
  if (windowPointer !== undefined) return windowPointer;
  windowPointer = null;
  if (process.platform !== 'darwin') return null;
  try {
    const candidate = loadAddon();
    if (
      typeof candidate.startWindowPointerMonitor !== 'function' ||
      typeof candidate.stopWindowPointerMonitor !== 'function'
    ) {
      throw new Error('Rebuild echo-platform-adaptor for window pointer support');
    }
    windowPointer = candidate as NativeWindowPointer;
  } catch (error) {
    log.warn('[NativePlatform] Window pointer monitor unavailable:', error);
  }
  return windowPointer;
}

export interface NativeWindowsDoubleClick {
  startWindowsDoubleClickMonitor(
    handle: Buffer,
    callback: (error: Error | null, point: { x: number; y: number }) => void,
  ): void;
  stopWindowsDoubleClickMonitor(): void;
  getWindowsDoubleClickDiagnostics?(): {
    installed: boolean;
    totalDblclick: number;
    foregroundDblclick: number;
  };
}

let windowsDoubleClick: NativeWindowsDoubleClick | null | undefined;
export function getWindowsDoubleClickMonitor(): NativeWindowsDoubleClick | null {
  if (windowsDoubleClick !== undefined) return windowsDoubleClick;
  windowsDoubleClick = null;
  if (process.platform !== 'win32') return null;
  try {
    const candidate = loadAddon();
    if (
      typeof candidate.startWindowsDoubleClickMonitor !== 'function' ||
      typeof candidate.stopWindowsDoubleClickMonitor !== 'function'
    ) {
      throw new Error('Rebuild echo-platform-adaptor for double-click monitor support');
    }
    windowsDoubleClick = candidate as NativeWindowsDoubleClick;
  } catch (error) {
    log.warn('[NativePlatform] Windows double-click monitor unavailable:', error);
  }
  return windowsDoubleClick;
}

export interface NativeWindowCaptionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface NativeWindowCaption {
  /** emulatedMaximize：透明窗口没有 WS_MAXIMIZEBOX，系统菜单的「最大化」按模拟最大化放行。 */
  installWindowCaption(
    handle: string,
    snapLayouts: boolean,
    emulatedMaximize: boolean,
    onSysMaximize: (error: Error | null, restore: boolean) => void,
  ): boolean;
  updateWindowCaption(
    handle: string,
    rects: NativeWindowCaptionRect[],
    maximized: boolean,
    fullscreen: boolean,
    interactionSuspended: boolean,
  ): boolean;
  uninstallWindowCaption(handle: string): boolean;
}

let windowCaption: NativeWindowCaption | null | undefined;
export function getNativeWindowCaption(): NativeWindowCaption | null {
  if (windowCaption !== undefined) return windowCaption;
  windowCaption = null;
  if (process.platform !== 'win32') return null;
  try {
    const candidate = loadAddon();
    if (
      typeof candidate.installWindowCaption !== 'function' ||
      typeof candidate.updateWindowCaption !== 'function' ||
      typeof candidate.uninstallWindowCaption !== 'function'
    ) {
      throw new Error('Rebuild echo-platform-adaptor for window caption support');
    }
    windowCaption = candidate as NativeWindowCaption;
  } catch (error) {
    log.warn('[NativePlatform] Window caption native support unavailable:', error);
  }
  return windowCaption;
}

export function getNativePlatform(): NativePlatform | null {
  if (native !== undefined) return native;
  native = null;
  if (process.platform !== 'win32') return native;
  try {
    const candidate = loadAddon();
    const methods: (keyof NativePlatform)[] = [
      'setWindowComposition',
      'taskbarThumbnailEnable',
      'taskbarThumbnailDisable',
      'taskbarThumbnailSetCover',
    ];
    if (!methods.every((method) => typeof candidate[method] === 'function')) {
      throw new Error('echo-platform-adaptor native API mismatch');
    }
    native = candidate as NativePlatform;
  } catch (error) {
    log.warn('[NativePlatform] Native addon unavailable; using system window fallback:', error);
  }
  return native ?? null;
}

export interface NativeTaskbarLyricSession {
  update(width: number): void;
  stop(): void;
}
interface NativeTaskbarLyric {
  TaskbarLyricSession: new (
    handle: string,
    width: number,
    callback: (layout: NativeTaskbarLayout) => void,
  ) => NativeTaskbarLyricSession;
  /** 当前会话挂载到的任务栏句柄（0 = 未挂载 / 任务栏当前不存在）。 */
  taskbarLyricMountedTaskbar?: () => number;
}
let taskbarLyric: NativeTaskbarLyric | null | undefined;
export function getNativeTaskbarLyric(): NativeTaskbarLyric | null {
  if (taskbarLyric !== undefined) return taskbarLyric;
  taskbarLyric = null;
  if (process.platform !== 'win32') return null;
  try {
    const candidate = loadAddon();
    if (typeof candidate.TaskbarLyricSession !== 'function')
      throw new Error('Rebuild echo-platform-adaptor for taskbar lyrics');
    taskbarLyric = candidate;
  } catch (error) {
    log.warn('[NativePlatform] Taskbar lyric unavailable:', error);
  }
  return taskbarLyric ?? null;
}

export interface NativeWallpaperMonitorState {
  /** 前台窗口就在这块屏上、且处于最大化：整块屏被盖住，壁纸可以停画。 */
  foregroundMaximized: boolean;
  /** 窗口句柄是否还有效；桌面层重建后子窗口会被销毁。 */
  alive: boolean;
}

export interface NativeWallpaperMonitor {
  setInterval(intervalMs: number): void;
  stop(): void;
}

export interface NativeWallpaper {
  /** 挂到桌面层（WorkerW）。返回值没有意义：失败会直接抛错。 */
  wallpaperAttach(handle: string): void;
  wallpaperResize(handle: string, x: number, y: number, width: number, height: number): void;
  wallpaperDetach(handle: string): void;
  WallpaperMonitor: new (
    handle: string,
    intervalMs: number,
    callback: (state: NativeWallpaperMonitorState) => void,
  ) => NativeWallpaperMonitor;
  /** 当前是否有独占全屏程序（D3D 全屏 / 演示模式）；不需要任何窗口句柄。 */
  isExclusiveFullscreen?: () => boolean;
}

let wallpaper: NativeWallpaper | null | undefined;
/**
 * Windows 专用的桌面层挂载能力。macOS / Linux 不需要原生挂载：桌面层级
 * 由 Electron 的 `type: 'desktop'` 窗口类型负责（见 wallpaper/window.ts）。
 */
export function getNativeWallpaper(): NativeWallpaper | null {
  if (wallpaper !== undefined) return wallpaper;
  wallpaper = null;
  if (process.platform !== 'win32') return null;
  try {
    const candidate = loadAddon();
    if (
      typeof candidate.wallpaperAttach !== 'function' ||
      typeof candidate.WallpaperMonitor !== 'function'
    )
      throw new Error('Rebuild echo-platform-adaptor for the desktop wallpaper');
    wallpaper = candidate as NativeWallpaper;
  } catch (error) {
    log.warn('[NativePlatform] Wallpaper unavailable:', error);
  }
  return wallpaper ?? null;
}

/** 独占全屏：只查系统通知状态，壁纸窗口不在时也能问。 */
export function isExclusiveFullscreenActive(): boolean {
  const native = getNativeWallpaper();
  if (!native?.isExclusiveFullscreen) return false;
  try {
    return native.isExclusiveFullscreen() === true;
  } catch (error) {
    log.warn('[NativePlatform] 读取全屏状态失败:', error);
    return false;
  }
}

export interface NativeTouchpadMonitor {
  stop(): void;
}

export interface NativeTouchpad {
  /** 本机是否接有精确式触控板。 */
  hasPrecisionTouchpad(): boolean;
  /** 同一进程同一时刻只能有一个实例；回调在主线程上执行。 */
  TouchpadMonitor: new (callback: (frame: TouchpadFrame) => void) => NativeTouchpadMonitor;
}

let touchpad: NativeTouchpad | null | undefined;
/** Windows 精确式触控板原始输入（Raw Input），旧版原生模块缺失时返回 null。 */
export function getNativeTouchpad(): NativeTouchpad | null {
  if (touchpad !== undefined) return touchpad;
  touchpad = null;
  if (process.platform !== 'win32') return null;
  try {
    const candidate = loadAddon();
    if (
      typeof candidate.TouchpadMonitor !== 'function' ||
      typeof candidate.hasPrecisionTouchpad !== 'function'
    )
      throw new Error('Rebuild echo-platform-adaptor for touchpad raw input');
    touchpad = candidate as NativeTouchpad;
  } catch (error) {
    log.warn('[NativePlatform] Touchpad raw input unavailable:', error);
  }
  return touchpad ?? null;
}

export interface NativeNetworkIdentitySnapshot {
  adapterId: string;
  networkKind: 'guid';
  networkId: string;
  connected: boolean;
}

export interface NativeNetworkIdentity {
  /** 通过 Win32 IP Helper + NLM COM 异步读取活动默认出口的稳定网络快照。 */
  getWindowsNetworkIdentity(): Promise<NativeNetworkIdentitySnapshot | null>;
}

let networkIdentity: NativeNetworkIdentity | null | undefined;
/** Windows 原生网络身份识别，旧版原生模块缺失时返回 null，不回退到 PowerShell。 */
export function getNativeNetworkIdentity(): NativeNetworkIdentity | null {
  if (networkIdentity !== undefined) return networkIdentity;
  networkIdentity = null;
  if (process.platform !== 'win32') return null;
  try {
    const candidate = loadAddon();
    if (typeof candidate.getWindowsNetworkIdentity !== 'function') {
      throw new Error('Rebuild echo-platform-adaptor for native network identity');
    }
    networkIdentity = candidate as NativeNetworkIdentity;
  } catch (error) {
    log.warn('[NativePlatform] Native network identity unavailable:', error);
  }
  return networkIdentity ?? null;
}

export interface NativeMacNetworkIdentitySnapshot {
  mac: string;
  networkKind: 'ssid';
  networkId: string;
  connected: boolean;
}

export interface NativeMacNetworkIdentity {
  /** 通过 SystemConfiguration + CoreWLAN 异步读取活动默认 Wi-Fi 出口的稳定快照。 */
  getMacNetworkIdentity(): Promise<NativeMacNetworkIdentitySnapshot | null>;
  /** 只读检查 CoreLocation 定位权限状态，不会触发系统授权弹窗。 */
  getMacLocationPermissionStatus(): string;
  /** 在主线程触发 CoreLocation 授权请求并将应用登记至「定位服务」列表。 */
  requestMacLocationPermission(): string;
}

let macNetworkIdentity: NativeMacNetworkIdentity | null | undefined;
/** macOS 原生网络身份识别与定位权限接口，旧版原生模块缺失时返回 null，不回退到子进程命令。 */
export function getNativeMacNetworkIdentity(): NativeMacNetworkIdentity | null {
  if (macNetworkIdentity !== undefined) return macNetworkIdentity;
  macNetworkIdentity = null;
  if (process.platform !== 'darwin') return null;
  try {
    const candidate = loadAddon();
    if (
      typeof candidate.getMacNetworkIdentity !== 'function' ||
      typeof candidate.getMacLocationPermissionStatus !== 'function' ||
      typeof candidate.requestMacLocationPermission !== 'function'
    ) {
      throw new Error('Rebuild echo-platform-adaptor for macOS native network identity');
    }
    macNetworkIdentity = candidate as NativeMacNetworkIdentity;
  } catch (error) {
    log.warn('[NativePlatform] macOS native network identity unavailable:', error);
  }
  return macNetworkIdentity ?? null;
}
