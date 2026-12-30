import { release } from 'node:os';
import {
  getWindowComposition,
  resolveWindowBackground,
  resolveRunningWindowBackground,
  normalizeWindowBackground,
  type WindowBackground,
} from '../../shared/windowBackground';
import {
  detectWindowBackgroundStrategy,
  resolveWindowBackgroundCapabilities,
} from '../../shared/windowBackgroundStrategy';
import { BrowserWindow, shell, app, nativeTheme, powerSaveBlocker, screen } from 'electron';
import { join } from 'path';
import { normalizeClosePreferences, normalizeThemeMode, type ThemeMode } from '../../shared/app';
import { AUTO_START_ARG } from '../../shared/system';
import { normalizeDevToolsDebugPort } from '../../shared/devTools';
import {
  getMainAppSettings,
  setMainAppSetting,
  setMainClosePreferences,
} from '../storage/settings';
import { getActiveWindowMode, setActiveWindowMode } from './mode';
import { isPluginRendererGoneFailureReason, reportPluginRendererFailure } from '../plugins';
import { ipcRegistry } from '../ipc/registry';
import { applyWindowAppIcon, resolveWindowIconPath } from '../appIcons';
import { logMainMemory } from '../diagnostics/memory';
import { installWindowBackgroundThrottling } from '../windowBackgroundThrottling';
import { resolveMainWindowPlacement, resolveWaylandWindowSize } from '../windowSizing';
import { isWaylandWindowingBackend } from '../../shared/windowing';
import { trackMainWindowState } from './state';
import { installWindowPointerEvents } from './pointer';
import { installWindowCaptionSupport } from './captionSupport';
import {
  applyWindowsComposition,
  readWindowsCompositionDiagnostics,
  supportsWindowsAccent,
} from './windowsComposition';
import { applyMacWindowBackground } from './macComposition';
import { getMainWindowChrome } from './chrome';
import { createHyprlandBackgroundController } from './hyprlandBackground';
import { installWindowZoom, registerWindowZoomHandlers } from './zoom';
import { waitForMainWindowStartup } from './startup';
import {
  installWindowFullscreen,
  installWindowFullscreenShortcut,
  isWindowFullscreen,
  isWindowFullscreenTransitioning,
  setWindowFullscreen,
} from './fullscreen';
import { normalizeZoomLevel, zoomLevelToFactor } from '../../shared/windowZoom';
import { supportsWindowSnapLayouts } from '../../shared/windowFrame';
import {
  enterMacBackgroundMode,
  isMacBackgroundMode,
  leaveMacBackgroundMode,
  syncMacDockVisibility,
  updateMacBackgroundOptions,
} from '../macBackgroundMode';

const initialSettings = getMainAppSettings();
let closePreferences = normalizeClosePreferences(initialSettings);
let currentTheme: ThemeMode = normalizeThemeMode(initialSettings.theme);
let windowBackground = normalizeWindowBackground(initialSettings.windowBackground);
let windowBackgroundActiveEnabled = windowBackground.enabled;
const osBuild = Number(release().split('.')[2]);
const windowBackgroundStrategy = detectWindowBackgroundStrategy({
  platform: process.platform,
  env: process.env,
});
const windowBackgroundCapabilities = resolveWindowBackgroundCapabilities({
  platform: process.platform,
  build: osBuild,
  strategy: windowBackgroundStrategy,
  windowsAccentAvailable: process.platform === 'win32' && supportsWindowsAccent(),
});
const supportsWindowFrost = windowBackgroundCapabilities.supportsFrost;

if (!supportsWindowFrost && process.platform !== 'win32') windowBackground.frosted = false;
let rememberWindowSize = initialSettings.rememberWindowSize;
let preventSleep = initialSettings.preventSleep;
let devToolsEnabled = initialSettings.devToolsEnabled;
let isPlaybackActive = false;
let systemSuspended = false;
let powerSaveBlockerId = -1;

// 启动时同步开机自启动状态，确保注册表与设置一致
// dev 模式下 Electron.app 为临时构建产物且未签名，macOS 会拒绝注册登录项，跳过避免报错
/** 注册/取消开机自启动；Windows 给自启动项带 AUTO_START_ARG，插件据此认出自启。 */
const applyLoginItemSettings = (openAtLogin: boolean) => {
  if (!app.isPackaged) return;
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin, args: [AUTO_START_ARG] });
    return;
  }
  app.setLoginItemSettings({ openAtLogin });
};
applyLoginItemSettings(initialSettings.autoLaunch);

let win: BrowserWindow | null = null;
let mainWindowStartup: Promise<void> | null = null;

/** 等待主窗口完成 Vue 挂载并发出 page-mounted 信号。 */
export const waitForMainWindowReady = (): Promise<void> => mainWindowStartup ?? Promise.resolve();
let initialMaximizePending = false;
const applyInitialMaximize = () => {
  if (!initialMaximizePending || !canUseMainWindow(win)) return;
  initialMaximizePending = false;
  win.maximize();
};
let isQuitting = false;
let windowPresentationRevision = 0;
let cancelPendingBackgroundClose = () => {};
let zoomController: ReturnType<typeof installWindowZoom> | null = null;
let backgroundUnavailableReason = '';
const usesWayland = isWaylandWindowingBackend();

const canUseMainWindow = (mainWindow: BrowserWindow | null): mainWindow is BrowserWindow => {
  return Boolean(mainWindow && !mainWindow.isDestroyed());
};

export function hideMainWindow() {
  if (!canUseMainWindow(win)) return;

  if (isWindowFullscreen(win)) {
    setWindowFullscreen(win, false);
  }

  if (win.isMinimized()) {
    win.restore();
  }

  win.setSkipTaskbar(true);
  win.hide();
}

// Main and mini windows share one foreground request, so a newer close wins.
export async function prepareWindowPresentation() {
  cancelPendingBackgroundClose();
  const revision = ++windowPresentationRevision;
  await leaveMacBackgroundMode();
  return () => !isQuitting && revision === windowPresentationRevision;
}

export async function showMainWindow(focus = true, forceRaise = false) {
  if (!canUseMainWindow(win)) return;
  const mainWindow = win;
  // Publish the requested mode before Dock restoration can trigger app.activate.
  setActiveWindowMode('main');
  const canPresent = await prepareWindowPresentation();
  await mainWindowStartup;
  if (!canPresent() || !canUseMainWindow(win) || win !== mainWindow) return;

  const wasVisible = win.isVisible();
  const wasMinimized = win.isMinimized();
  const wasFocused = win.isFocused();

  applyInitialMaximize();
  if (wasMinimized) {
    win.restore();
  }

  // 先 show 再 setSkipTaskbar(false)，确保窗口可见后任务栏条目能正确创建
  if (!wasVisible) {
    if (focus) win.show();
    else win.showInactive();
  }

  win.setSkipTaskbar(false);

  if (forceRaise || !wasVisible || wasMinimized || !wasFocused) {
    win.moveTop();
    if (focus) {
      win.focus();
      // macOS 的 show/moveTop/focus 都不会激活处于后台的应用，从托盘唤起时
      // 窗口会一直压在当前活跃应用的窗口之下，必须显式抢激活才能置前。
      if (process.platform === 'darwin') app.focus({ steal: true });
    }
  }
}

export function quitApplication() {
  isQuitting = true;
  app.quit();
}

export function requestMainWindowClose() {
  if (!canUseMainWindow(win)) return;

  if (isQuitting || closePreferences.closeBehavior === 'exit') {
    windowPresentationRevision++;
    cancelPendingBackgroundClose();
    quitApplication();
    return;
  }

  hideMainWindowToBackground();
}

// 隐藏主窗口；关闭行为为「最小化到托盘」时按偏好进入 macOS 后台模式。
export function hideMainWindowToBackground() {
  if (!canUseMainWindow(win)) return;
  windowPresentationRevision++;
  cancelPendingBackgroundClose();

  if (
    process.platform !== 'darwin' ||
    closePreferences.closeBehavior !== 'tray' ||
    (!closePreferences.hideDockInBackground && !closePreferences.hideMenuBarInBackground)
  ) {
    hideMainWindow();
    return;
  }

  const mainWindow = win;
  const finishClose = () => {
    cancelPendingBackgroundClose();
    if (isQuitting || !canUseMainWindow(mainWindow) || mainWindow !== win) return;
    hideMainWindow();
    enterMacBackgroundMode(closePreferences);
  };
  // AppKit must leave the fullscreen Space before changing the activation policy.
  if (isWindowFullscreen(mainWindow) || isWindowFullscreenTransitioning(mainWindow)) {
    const timer = setTimeout(finishClose, 10_000);
    cancelPendingBackgroundClose = () => {
      clearTimeout(timer);
      mainWindow.removeListener('leave-full-screen', finishClose);
      cancelPendingBackgroundClose = () => {};
    };
    mainWindow.once('leave-full-screen', finishClose);
    setWindowFullscreen(mainWindow, false);
    return;
  }
  finishClose();
}

// 监听应用准备退出
app.on('before-quit', () => {
  cancelPendingBackgroundClose();
  flushPersistWindowState();
  isQuitting = true;
});

const syncPowerSaveBlocker = () => {
  const shouldBlock = preventSleep && isPlaybackActive && !systemSuspended;
  if (shouldBlock) {
    if (powerSaveBlockerId === -1 || !powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
    return;
  }

  if (powerSaveBlockerId !== -1 && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
    powerSaveBlocker.stop(powerSaveBlockerId);
  }
  powerSaveBlockerId = -1;
};

// 系统挂起期间强制释放 power-save-blocker；唤醒后允许按播放状态重新获取。
// 由 powerMonitor 的 suspend/resume 调用，避免唤醒后残留一个失效的 blocker。
export function setSystemSuspended(suspended: boolean) {
  systemSuspended = suspended;
  syncPowerSaveBlocker();
}

const getMainWindowBackgroundColor = () =>
  currentTheme === 'dark' || (currentTheme === 'system' && nativeTheme.shouldUseDarkColors)
    ? '#26262a'
    : '#f5f5f7';

let activeComposition = getWindowComposition(
  windowBackground,
  process.platform,
  osBuild,
  windowBackgroundStrategy,
);
let windowBackgroundActiveFrosted: boolean | null = windowBackground.frosted;
let windowBackgroundRestartRequired = false;
let hyprlandBackgroundController: ReturnType<typeof createHyprlandBackgroundController> | null =
  null;
export const getMainWindowClientCornerRadius = () => activeComposition.clientCornerRadius;

const syncHyprlandBackground = (remapped = false) => {
  if (!hyprlandBackgroundController) return;
  hyprlandBackgroundController.setBlurEnabled(
    windowBackgroundActiveEnabled && windowBackgroundActiveFrosted === true,
    remapped,
  );
};

const syncMainWindowBackground = () => {
  if (!canUseMainWindow(win)) return;
  if (nativeTheme.themeSource !== currentTheme) nativeTheme.themeSource = currentTheme;
  if (process.platform === 'win32') {
    const state = resolveRunningWindowBackground(
      windowBackground,
      process.platform,
      activeComposition.transparent,
      Number(release().split('.')[2]),
    );
    windowBackgroundRestartRequired = state.restartRequired;
    backgroundUnavailableReason = '';
    try {
      applyWindowsComposition(win, state.background, osBuild);
      win.setBackgroundColor(
        state.background.enabled ? '#00000000' : getMainWindowBackgroundColor(),
      );
      windowBackgroundActiveEnabled = state.background.enabled;
      windowBackgroundActiveFrosted = state.background.frosted;
    } catch (error) {
      windowBackgroundActiveEnabled = false;
      windowBackgroundActiveFrosted = false;
      backgroundUnavailableReason = error instanceof Error ? error.message : '系统背景效果不可用';
      win.setBackgroundColor(getMainWindowBackgroundColor());
    }
  }
  if (process.platform !== 'win32') {
    const state = resolveRunningWindowBackground(
      windowBackground,
      process.platform,
      activeComposition.transparent,
      windowBackgroundCapabilities,
    );
    windowBackgroundRestartRequired = state.restartRequired;
    windowBackgroundActiveEnabled = state.background.enabled;
    windowBackgroundActiveFrosted = state.background.frosted;
    if (process.platform === 'darwin') {
      const dark =
        currentTheme === 'dark' || (currentTheme === 'system' && nativeTheme.shouldUseDarkColors);
      applyMacWindowBackground(win, state.background, activeComposition.transparent, dark);
    } else {
      win.setBackgroundColor(
        state.background.enabled ? '#00000000' : getMainWindowBackgroundColor(),
      );
    }
  }
  syncHyprlandBackground();
  // Publish only after native materials and surface colors agree with the renderer state.
  win.webContents.send('window-background:changed', readBackgroundState());
};

const readBackgroundState = () => ({
  background: windowBackground,
  activeEnabled: windowBackgroundActiveEnabled,
  activeFrosted: windowBackgroundActiveFrosted,
  supportsFrost: supportsWindowFrost,
  frostBackend: windowBackgroundCapabilities.frostBackend,
  strategy: windowBackgroundCapabilities.strategy,
  transparentMode: windowBackgroundCapabilities.transparentMode,
  live: windowBackgroundCapabilities.live,
  frostLive: windowBackgroundCapabilities.frostLive,
  restartRequired: windowBackgroundRestartRequired,
  unavailableReason: backgroundUnavailableReason,
});

export const registerMainWindowPreferenceHandlers = () => {
  registerWindowZoomHandlers(
    () => win,
    () => zoomController,
  );
  nativeTheme.on('updated', syncMainWindowBackground);
  ipcRegistry.registerHandler('window-background:get', readBackgroundState);
  ipcRegistry.registerHandler('window-background:diagnostics', (event) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
      throw new Error('仅主窗口可以读取窗口诊断信息');
    return {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      chromiumVersion: process.versions.chrome,
      platform: process.platform,
      osRelease: release(),
      packaged: app.isPackaged,
      gpuFeatures: app.getGPUFeatureStatus(),
      background: readBackgroundState(),
      nativeWindowBackground: win.getBackgroundColor(),
      nativeWindowBackgroundIncludesAlpha: false, // Electron returns RGB hex only.
      composition: activeComposition,
      windows: process.platform === 'win32' ? readWindowsCompositionDiagnostics(win) : undefined,
    };
  });
  ipcRegistry.registerHandler('window-background:set', (event, value: WindowBackground) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
      throw new Error('仅主窗口可以调整背景');
    windowBackground = normalizeWindowBackground(value);
    if (!supportsWindowFrost && process.platform !== 'win32') windowBackground.frosted = false;

    setMainAppSetting('windowBackground', windowBackground);
    syncMainWindowBackground();
    return windowBackground;
  });
  ipcRegistry.registerListener(
    'update-close-behavior',
    (_event, behavior: unknown, icons: unknown) => {
      const options = icons && typeof icons === 'object' ? (icons as Record<string, unknown>) : {};
      closePreferences = normalizeClosePreferences({
        closeBehavior: behavior,
        hideDockInBackground: options.hideDockInBackground,
        hideMenuBarInBackground: options.hideMenuBarInBackground,
      });
      setMainClosePreferences(closePreferences);
      if (closePreferences.closeBehavior !== 'tray') {
        cancelPendingBackgroundClose();
        void leaveMacBackgroundMode();
      } else {
        updateMacBackgroundOptions(closePreferences);
      }
    },
  );

  ipcRegistry.registerListener('update-theme', (event, theme: ThemeMode) => {
    // 只有主窗口拥有应用主题的权威状态；壁纸等只读镜像窗口发送的主题来源可能滞后，
    // 接受它们会让 nativeTheme 在两种模式间来回切换，造成全窗口深浅色持续闪烁。
    if (!canUseMainWindow(win) || event.sender !== win.webContents) return;
    currentTheme = normalizeThemeMode(theme);
    setMainAppSetting('theme', theme);
    syncMainWindowBackground();
  });

  ipcRegistry.registerListener('update-remember-window-size', (_event, enabled: boolean) => {
    rememberWindowSize = enabled;
    windowStateTracker?.flush();
    setMainAppSetting('rememberWindowSize', enabled);
  });

  ipcRegistry.registerListener('update-start-minimized', (_event, enabled: boolean) => {
    setMainAppSetting('startMinimized', enabled);
  });

  ipcRegistry.registerListener('update-auto-launch', (_event, enabled: boolean) => {
    setMainAppSetting('autoLaunch', enabled);
    // dev 模式下跳过登录项注册（未签名 app 必然被 macOS 拒绝），仅持久化设置
    applyLoginItemSettings(enabled);
  });

  ipcRegistry.registerListener('update-power-save-blocker', (_event, payload) => {
    preventSleep = Boolean(payload?.enabled);
    isPlaybackActive = Boolean(payload?.isPlaying);
    setMainAppSetting('preventSleep', preventSleep);
    syncPowerSaveBlocker();
  });

  ipcRegistry.registerListener('update-devtools-enabled', (_event, enabled: boolean) => {
    devToolsEnabled = enabled;
    setMainAppSetting('devToolsEnabled', enabled);
  });

  ipcRegistry.registerListener('update-devtools-debug-port', (_event, port: number) => {
    // 渲染进程传入的值不可信，持久化前统一归一化
    setMainAppSetting('devToolsDebugPort', normalizeDevToolsDebugPort(port));
  });
};

let windowStateTracker: ReturnType<typeof trackMainWindowState> | null = null;
const flushPersistWindowState = () => windowStateTracker?.flush();

export function getMainWindow() {
  return win;
}

export async function createWindow() {
  await logMainMemory('createWindow:start');
  const preload = join(__dirname, '../preload/index.js');
  const url = process.env.VITE_DEV_SERVER_URL;
  const indexHtml = join(__dirname, '../../dist/index.html');

  const initialBgColor = getMainWindowBackgroundColor();

  const initialWindowState = getMainAppSettings().windowState;
  const displays = screen.getAllDisplays();
  const placement = usesWayland
    ? resolveWaylandWindowSize(rememberWindowSize ? initialWindowState : null)
    : resolveMainWindowPlacement(
        rememberWindowSize ? initialWindowState : null,
        displays,
        screen.getPrimaryDisplay().id,
      );
  const windowIconPath = process.platform === 'darwin' ? '' : resolveWindowIconPath();
  await logMainMemory('createWindow:before BrowserWindow');

  windowBackgroundActiveEnabled = windowBackground.enabled;
  activeComposition = getWindowComposition(
    windowBackground,
    process.platform,
    osBuild,
    windowBackgroundStrategy,
  );
  windowBackgroundActiveFrosted = windowBackground.frosted;
  windowBackgroundRestartRequired = false;
  win = new BrowserWindow({
    title: 'EchoMusic',
    ...(windowIconPath ? { icon: windowIconPath } : {}),
    ...placement.bounds,
    minWidth: placement.minWidth,
    minHeight: placement.minHeight,
    show: false, // 初始不显示，防止白屏
    // Never-shown tray/background windows must be hidden to Chromium as well.
    // Startup waits for Vue's mounted DOM instead of a hidden first paint.
    paintWhenInitiallyHidden: false,
    backgroundColor: windowBackground.enabled ? '#00000000' : initialBgColor,
    ...getMainWindowChrome(process.platform),
    // Electron's WS_THICKFRAME option is Windows-only, independent of materials.
    ...(process.platform === 'win32' ? { thickFrame: !activeComposition.transparent } : {}),
    transparent: activeComposition.transparent,
    roundedCorners: activeComposition.clientCornerRadius === 0,
    ...(process.platform === 'darwin'
      ? {
          // Prime Vibrancy at creation; the alpha surface stays available for live effects.
          // syncMainWindowBackground removes the material before loading in off mode.
          vibrancy: 'under-window' as const,
          visualEffectState: 'active' as const,
          acceptFirstMouse: true,
        }
      : {}),
    hasShadow: true,
    webPreferences: {
      preload,
      additionalArguments: [
        `--echo-initial-dark=${initialBgColor === '#26262a'}`,
        `--echo-window-background=${JSON.stringify({
          ...resolveWindowBackground(windowBackground, windowBackgroundActiveEnabled),
          transparentMode: windowBackgroundCapabilities.transparentMode,
          clientCornerRadius:
            rememberWindowSize && initialWindowState.isMaximized
              ? 0
              : activeComposition.clientCornerRadius,
        })}`,
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      enableWebSQL: false,
      webSecurity: false, // 禁用 CORS 限制
      allowRunningInsecureContent: true, // 允许混合内容
      backgroundThrottling: true, // Initial hidden state; show/hide policy is installed below.
      zoomFactor: zoomLevelToFactor(normalizeZoomLevel(getMainAppSettings().windowZoomLevel)),
      devTools: devToolsEnabled, // 控制是否允许打开开发者工具
    },
  });
  installWindowBackgroundThrottling(win);
  // Windows cannot give a transparent window WS_THICKFRAME (Windows 10 clear/frost).
  // Electron then emulates fullscreen and maximize with SetBounds: isFullScreen()
  // stays false and native maximize requests can be swallowed.
  const emulatedWindowChrome = process.platform === 'win32' && activeComposition.transparent;
  installWindowFullscreen(win, { emulated: emulatedWindowChrome });
  if (process.platform === 'darwin') {
    // Keep sheets below the same fixed native strip as the traffic lights.
    win.setSheetOffset(46);
  }
  if (displays.length > 1 && process.platform !== 'linux') {
    // VS Code's Electron workaround: the constructor can clamp a secondary
    // display's larger bounds to the primary display before the HWND is placed.
    win.setBounds(placement.bounds);
  }
  const mainWindow = win;
  initialMaximizePending = rememberWindowSize && initialWindowState.isMaximized === true;
  const startupPresentationRevision = windowPresentationRevision;
  mainWindowStartup = waitForMainWindowStartup(mainWindow, () => {
    flushPersistWindowState();
    void logMainMemory('main window:page-mounted');
    if (
      mainWindow === win &&
      !isQuitting &&
      windowPresentationRevision === startupPresentationRevision &&
      !initialSettings.startMinimized &&
      !isMacBackgroundMode() &&
      getActiveWindowMode() !== 'mini'
    ) {
      applyInitialMaximize();
      mainWindow.show();
      void logMainMemory('main window:after show');
    }
  });

  if (windowBackgroundStrategy === 'hyprland') {
    hyprlandBackgroundController = createHyprlandBackgroundController(mainWindow);
  }
  installWindowPointerEvents(mainWindow, {
    emulatedMaximize: emulatedWindowChrome,
    isFullscreen: () => isWindowFullscreen(mainWindow),
  });
  installWindowCaptionSupport(mainWindow, {
    isFullscreen: () => isWindowFullscreen(mainWindow),
    // 透明窗口没有 WS_MAXIMIZEBOX，系统不会为它弹出贴靠面板，不报告该能力
    snapLayouts:
      supportsWindowSnapLayouts(process.platform, osBuild) && !activeComposition.transparent,
    emulatedMaximize: emulatedWindowChrome,
  });
  windowStateTracker = trackMainWindowState(win, {
    initial: initialWindowState,
    // Keep saved maximization while startup remains hidden and maximize is deferred.
    enabled: () => rememberWindowSize && !initialMaximizePending,
    save: (state) => setMainAppSetting('windowState', state),
    supportsPosition: !usesWayland,
    macOS: process.platform === 'darwin',
    transitioning: () => isWindowFullscreenTransitioning(mainWindow),
    fullscreen: () => isWindowFullscreen(mainWindow),
  });
  zoomController = installWindowZoom(win);
  installWindowFullscreenShortcut(win);
  syncMainWindowBackground();
  await logMainMemory('createWindow:after BrowserWindow');

  applyWindowAppIcon(win);
  await logMainMemory('createWindow:after window icon');

  // The native surface address is reliable after mapping, not before first paint.
  // Hide/show can also recreate its property; re-apply after every map.
  win.on('show', () => syncHyprlandBackground(true));
  win.on('leave-full-screen', () => {
    if (isMacBackgroundMode()) {
      hideMainWindow();
      void syncMacDockVisibility();
    }
  });

  win.webContents.once('dom-ready', () => {
    void logMainMemory('main window:dom-ready');
  });

  win.webContents.once('did-finish-load', () => {
    void logMainMemory('main window:did-finish-load');
    const memoryLogTimer = setTimeout(
      () => void logMainMemory('main window:did-finish-load +2s'),
      2000,
    );
    if (typeof memoryLogTimer.unref === 'function') memoryLogTimer.unref();
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (!isPluginRendererGoneFailureReason(details.reason)) {
      if (details.reason === 'killed' && !isQuitting && win && !win.isDestroyed()) {
        win.reload();
      }
      return;
    }

    const pluginFailureRecorded = reportPluginRendererFailure(
      'render-process-gone',
      `主界面渲染进程异常退出：${details.reason}`,
    );
    if (pluginFailureRecorded && win && !win.isDestroyed()) {
      win.reload();
    }
  });
  win.on('unresponsive', () => {
    reportPluginRendererFailure('unresponsive', '主界面渲染进程无响应，已记录插件救援信息。');
  });

  if (url) {
    win.loadURL(url);
  } else {
    win.loadFile(indexHtml);
  }
  await logMainMemory('createWindow:after load request');

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:')) shell.openExternal(url);
    return { action: 'deny' };
  });

  const handleSystemSessionEnd = () => {
    isQuitting = true;
    flushPersistWindowState();
  };

  if (process.platform === 'win32') {
    // Windows 关机/重启/注销不会触发 app.before-quit，必须在窗口会话结束事件里落盘。
    win.on('query-session-end', handleSystemSessionEnd);
    win.on('session-end', handleSystemSessionEnd);
  }

  // 拦截关闭事件
  win.on('close', (event) => {
    flushPersistWindowState();
    if (isQuitting) return;

    if (closePreferences.closeBehavior !== 'exit') {
      event.preventDefault();
    }
    requestMainWindowClose();
  });

  win.on('closed', () => {
    cancelPendingBackgroundClose();
    windowStateTracker?.dispose();
    windowStateTracker = null;
    syncPowerSaveBlocker();
    zoomController = null;
    win = null;
  });

  const hideMainIfMiniMode = () => {
    if (!win || win.isDestroyed()) return;
    if (getActiveWindowMode() !== 'mini') return;
    hideMainWindow();
  };

  win.on('show', hideMainIfMiniMode);
  win.on('focus', hideMainIfMiniMode);

  return win;
}

export function restoreWindow() {
  return showMainWindow();
}
