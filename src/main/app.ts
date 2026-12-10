import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  net as electronNet,
  type BaseWindow,
} from 'electron';
import { initLogger, setDiagnosticStateListener } from './logger';
import log from './logger';
import { startEventLoopMonitor, stopEventLoopMonitor } from './eventLoopMonitor';
import { initApiServer } from './server';
import { registerIpcHandlers } from './ipc';
import {
  createWindow,
  getMainWindow,
  requestMainWindowClose,
  waitForMainWindowReady,
} from './window';
import { restoreActiveWindowMode, showMainWindowMode } from './window/modeController';
import { setActiveWindowMode } from './window/mode';
import { createDockMenu, destroyTray, initTray, refreshTray } from './tray';
import {
  destroyDesktopLyricWindow,
  getDesktopLyricSnapshot,
  toggleDesktopLyricLock,
  cleanupDesktopLyric,
} from './desktopLyric';
import { initPlayer, destroyPlayer } from './player';
import { initOutputRuntime, shutdownOutputRuntime } from './outputs/outputRuntime';
import { registerAudioSpectrumIpc, unregisterAudioSpectrumIpc } from './audioSpectrum';
import { initMediaControls, destroyMediaControls } from './mediaControls';
import { destroyAudioCapture } from './audioCapture';
import { cleanupMiniPlayer, showMiniPlayerWindow } from './miniPlayer';
import { initPowerMonitor } from './powerMonitor';
import {
  clearPluginRuntimeSession,
  refreshPluginMetadata,
  setPluginSafeMode,
  terminatePluginProcesses,
} from './plugins';
import { applyDesktopAppIcon, applyTaskbarShortcutIcon, refreshAppIconConfig } from './appIcons';
import { setupThumbarButtons } from './thumbar';
import { setupTaskbarThumbnail, destroyTaskbarThumbnail } from './taskbarThumbnail';
import { refreshTaskbarProgress } from './taskbarProgress';
import { restoreTaskbarPlayer, cleanupTaskbarPlayer } from './taskbarMediaBar';
import { configureApplicationMenu, configureWebContentsShortcuts } from './applicationMenu';
import { configureEditContextMenu } from './editContextMenu';
import { logMainMemory } from './diagnostics/memory';
import {
  flushPendingShareTargets,
  openShareUrl,
  openShareUrlFromArgv,
  registerShareProtocol,
} from './share';
import { isUpdateInstallQuitRequested } from './updateInstallQuit';
import type { PlayerController } from './player/controller';
import { getNetworkSettings, initializeNetworkSettings } from './networkSettings';
import { installNetworkPolicyLifecycle, recoverNetworkAfterWake } from './networkPolicy';
import { checkDohConnectivity } from './dohResolver';
import { probeTcpReachability } from './networkReachability';

const WM_TASKBARCREATED = 0x031a;
const playerRef: { current: PlayerController | null } = { current: null };
let disposePowerMonitor: (() => void) | null = null;

type StartupDohStatus =
  | { status: 'ok' }
  | { status: 'offline' }
  | { status: 'network-unreachable'; error?: string }
  | { status: 'doh-unreachable'; provider: string; error?: string };

// --- 初始化日志 ---
initLogger();
installNetworkPolicyLifecycle();

// --- 主进程事件循环卡顿探测器（仅诊断模式期间运行，避免常驻定时器开销）---
setDiagnosticStateListener((active) => {
  if (active) startEventLoopMonitor();
  else stopEventLoopMonitor();
});

const hasSafeModeArg = (argv: string[]) => argv.includes('--safe-mode');

app.on('open-url', (event, url) => {
  event.preventDefault();
  openShareUrl(url);
});

if (hasSafeModeArg(process.argv)) {
  void (async () => {
    const result = await setPluginSafeMode(true);
    if (result.ok) {
      log.warn('[Plugin] Safe mode enabled from command line');
    } else {
      log.error('[Plugin] Failed to enable safe mode from command line', result.error);
    }
  })();
}

const installWindowsTrayRecovery = () => {
  if (process.platform !== 'win32') return;
  const mainWindow = getMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;

  mainWindow.hookWindowMessage(WM_TASKBARCREATED, () => {
    refreshTray();
    refreshTaskbarProgress();
    // Windows 资源管理器重启后需要重新设置 thumbar 按钮
    try {
      setupThumbarButtons(mainWindow);
    } catch (err) {
      log.error('[Main] Failed to re-init thumbar after taskbar created:', err);
    }
    try {
      setupTaskbarThumbnail(mainWindow);
    } catch (err) {
      log.error('[Main] Failed to re-init taskbar thumbnail after taskbar created:', err);
    }
  });
};

// --- 保持应用单例运行 ---
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  registerShareProtocol(getMainWindow);

  app.on('second-instance', (_event, argv) => {
    const openedShareUrl = openShareUrlFromArgv(argv);
    if (hasSafeModeArg(argv)) {
      void setPluginSafeMode(true);
      setActiveWindowMode('main');
    }
    if (!openedShareUrl) void restoreActiveWindowMode();
  });

  // IPC handler 必须在窗口创建前注册
  registerIpcHandlers({
    getMainWindow,
    playerRef,
  });

  const openSettingsFromNativeShell = async () => {
    await restoreActiveWindowMode();
    getMainWindow()?.webContents.send('app:open-settings');
  };

  // ⌘W / Ctrl+W 与主窗口关闭按钮一致；其他窗口有各自的关闭入口
  const closeWindowFromShortcut = (window: BaseWindow) => {
    if (window === getMainWindow()) requestMainWindowClose();
  };

  app.on('web-contents-created', (_event, contents) => {
    configureWebContentsShortcuts(contents, {
      openSettings: openSettingsFromNativeShell,
      closeWindow: closeWindowFromShortcut,
    });
    // 输入框右键编辑菜单（剪切/复制/粘贴/全选），对所有窗口与 iframe 生效
    configureEditContextMenu(contents);
  });

  app.whenReady().then(async () => {
    try {
      await initializeNetworkSettings();
    } catch (error) {
      log.error('[Network] Failed to initialize global network policy:', error);
      dialog.showErrorBox(
        '网络代理初始化失败',
        error instanceof Error ? error.message : '无法应用已保存的网络代理设置',
      );
      app.quit();
      return;
    }
    // DoH 联通检测与窗口创建并行执行；失败时只提示，不自动降级或修改配置。
    const dohConnectivity = (async (): Promise<StartupDohStatus> => {
      if (!electronNet.isOnline()) {
        log.info('[DoH] Startup connectivity check skipped: system offline');
        return { status: 'offline' };
      }
      const result = await checkDohConnectivity();
      if (result.ok) return { status: 'ok' };
      if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/i.test(result.error ?? '')) {
        return { status: 'network-unreachable', error: result.error };
      }
      const settings = getNetworkSettings();
      // 直连模式下再做一次不依赖 DNS/DoH 的公网 TCP 探测；全失败更可能是整机/上游网络问题。
      if (settings.proxyMode === 'direct') {
        const reachable = await probeTcpReachability();
        if (!reachable) return { status: 'network-unreachable', error: result.error };
      }
      return { status: 'doh-unreachable', provider: settings.dohProvider, error: result.error };
    })();
    configureApplicationMenu({
      openSettings: openSettingsFromNativeShell,
      closeWindow: closeWindowFromShortcut,
    });
    await logMainMemory('ready:start');

    const trayContext = {
      getMainWindow,
      restoreWindow: restoreActiveWindowMode,
      showMainWindow: showMainWindowMode,
      showMiniPlayer: showMiniPlayerWindow,
      getDesktopLyricSnapshot,
      toggleDesktopLyricLock,
    };

    // --- Loading 阶段：在窗口创建前完成核心服务初始化 ---
    try {
      await refreshPluginMetadata();
    } catch (error) {
      log.error('[Plugin] Failed to initialize plugin metadata:', error);
      await setPluginSafeMode(true);
    }

    // 注册频谱 IPC（渲染进程启动后立即可用，且拥有独立捕获生命周期）
    registerAudioSpectrumIpc(() => playerRef.current);

    // 并行初始化 API 服务器和播放引擎
    const [, playerInstance] = await Promise.all([
      initApiServer().catch((err) => {
        log.error('[Main] Failed to init API server:', err);
      }),
      initPlayer(getMainWindow).catch((err) => {
        log.error('[Main] Failed to init player:', err);
        return null;
      }),
    ]);

    playerRef.current = playerInstance ?? null;
    try {
      initOutputRuntime(() => playerRef.current);
    } catch (error) {
      log.error('[Main] Failed to init output session:', error);
    }
    log.info('[Main] Pre-window initialization complete', {
      playerAvailable: !!playerRef.current,
      platform: process.platform,
      arch: process.arch,
    });
    await logMainMemory('after core services');

    // 初始化原生媒体控制（SMTC / MPNowPlaying / MPRIS）
    initMediaControls(getMainWindow);

    // 注册系统挂起/唤醒处理：盒盖睡眠后暂停并释放 blocker，唤醒后重建音频并恢复播放
    disposePowerMonitor = initPowerMonitor({
      getMainWindow,
      getController: () => playerRef.current,
      recoverNetwork: recoverNetworkAfterWake,
    });

    // --- 创建主窗口 ---
    refreshAppIconConfig();
    applyDesktopAppIcon();
    applyTaskbarShortcutIcon();
    await logMainMemory('after app icons');
    await createWindow();
    void (async () => {
      const result = await dohConnectivity;
      if (result.status === 'ok') return;
      await waitForMainWindowReady();
      const mainWindow = getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (result.status === 'offline') {
        mainWindow.webContents.send('app:startup-notice', { kind: 'network-offline' });
        return;
      }
      if (result.status === 'network-unreachable') {
        log.warn('[Network] Startup connectivity probe failed', { error: result.error });
        mainWindow.webContents.send('app:startup-notice', {
          kind: 'network-unreachable',
          error: result.error,
        });
        return;
      }
      log.warn('[DoH] Startup connectivity check failed', {
        provider: result.provider,
        error: result.error,
      });
      mainWindow.webContents.send('app:startup-notice', {
        kind: 'doh-unreachable',
        provider: result.provider,
        error: result.error,
      });
    })();
    restoreTaskbarPlayer();
    await logMainMemory('after main window');
    openShareUrlFromArgv(process.argv);
    flushPendingShareTargets();

    // 初始化 Windows 任务栏缩略图工具栏按钮（上一曲/播放暂停/下一曲）
    // 需要在窗口显示后设置，否则按钮不会显示
    const mainWindow = getMainWindow();
    if (mainWindow) {
      const initThumbar = () => {
        try {
          setupThumbarButtons(mainWindow);
        } catch (err) {
          log.error('[Main] Failed to init thumbar:', err);
        }
        try {
          setupTaskbarThumbnail(mainWindow);
        } catch (err) {
          log.error('[Main] Failed to init taskbar thumbnail:', err);
        }
      };
      if (mainWindow.isVisible()) {
        initThumbar();
      } else {
        mainWindow.once('show', initThumbar);
      }
    }

    try {
      initTray(trayContext);
    } catch (err) {
      log.error('[Main] Failed to init tray:', err);
    }
    await logMainMemory('after tray');
    installWindowsTrayRecovery();

    if (process.platform === 'darwin') {
      app.dock?.setMenu(createDockMenu());
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('activate', async () => {
    const mainWindow = getMainWindow();

    if (mainWindow) {
      await restoreActiveWindowMode();
    } else {
      await createWindow();
      setupThumbarButtons(getMainWindow()!);
      setupTaskbarThumbnail(getMainWindow()!);
      installWindowsTrayRecovery();
      await restoreActiveWindowMode();
    }
  });

  let isExiting = false;

  app.on('before-quit', (event) => {
    if (isExiting) return;
    isExiting = true;
    event.preventDefault();
    stopEventLoopMonitor();
    disposePowerMonitor?.();
    disposePowerMonitor = null;
    const skipPlayerCleanup = isUpdateInstallQuitRequested();
    log.info('[Main] before-quit: hiding windows and scheduling cleanup');

    // 先在主窗口 HWND 仍有效时关闭 DWM iconic 缩略图，避免任务栏保留等待位图的缓存状态。
    destroyTaskbarThumbnail();
    cleanupTaskbarPlayer();

    // 第一步：立即隐藏所有窗口 + 销毁托盘，用户视觉上已退出
    destroyTray();
    BrowserWindow.getAllWindows().forEach((w) => {
      if (!w.isDestroyed()) w.hide();
    });

    // 第二步：让主线程完成一轮消息循环（渲染窗口隐藏），再执行阻塞清理
    setImmediate(async () => {
      log.info('[Main] before-quit: cleaning up native resources');
      try {
        try {
          await shutdownOutputRuntime();
        } catch (err) {
          log.warn('[Main] Failed to stop remote output during shutdown:', err);
        }
        await terminatePluginProcesses();
        globalShortcut.unregisterAll();
        clearPluginRuntimeSession();
        unregisterAudioSpectrumIpc();
        // 清理桌面歌词模块的事件监听器和定时器
        cleanupDesktopLyric();
        // 清理 mini 播放器模块的事件监听器和定时器
        cleanupMiniPlayer();
        destroyAudioCapture();
        destroyMediaControls();
        if (skipPlayerCleanup) {
          log.info('[Main] before-quit: update install requested, skipping native player cleanup');
        } else {
          destroyPlayer();
        }
        // 销毁桌面歌词窗口，确保清理所有定时器
        try {
          destroyDesktopLyricWindow();
        } catch (err) {
          log.warn('[Main] Failed to destroy desktop lyric window:', err);
        }
        // 销毁所有剩余窗口
        BrowserWindow.getAllWindows().forEach((w) => {
          if (!w.isDestroyed()) w.destroy();
        });
      } catch (err) {
        log.error('[Main] before-quit cleanup failed:', err);
      } finally {
        app.exit(0);
      }
    });
  });
}
