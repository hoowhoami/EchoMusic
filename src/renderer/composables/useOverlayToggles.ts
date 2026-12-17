import { computed, readonly, ref } from 'vue';
import { useDesktopLyricStore } from '@/desktopLyric/store';

/**
 * 播放条 / 歌词页上的桌面层快捷开关。
 *
 * 桌面歌词与动态歌词壁纸各有一个独立按钮，互不影响：两个都开时桌面歌词浮动在
 * 壁纸之上。任务栏歌词与壁纸窗口都由主进程掌管，渲染层只订阅主进程广播的
 * 状态，切换时走各自的 IPC，不在这里维护第二份真相。
 */
const platform = window.electron?.platform;
/** 任务栏歌词依赖 Windows 任务栏宿主。 */
const taskbarSupported = platform === 'win32';
/**
 * 动态歌词壁纸在 Windows / macOS / Linux X11 可用；Wayland 原生会话没有桌面
 * 背景层，主进程状态里的 supported 会再校正一次（例如 Windows 原生模块缺失）。
 */
const wallpaperSupported = ref(
  platform === 'win32' ||
    platform === 'darwin' ||
    (platform === 'linux' && !window.electron?.isWayland),
);
const taskbarEnabled = ref(false);
const wallpaperEnabled = ref(false);
let taskbarStarted = false;
let wallpaperStarted = false;

const applyTaskbar = (state: { enabled?: boolean } | null | undefined) => {
  taskbarEnabled.value = Boolean(state && state.enabled);
};

const applyWallpaper = (state: { enabled?: boolean; supported?: boolean } | null | undefined) => {
  wallpaperEnabled.value = Boolean(state && state.enabled);
  if (typeof state?.supported === 'boolean') wallpaperSupported.value = state.supported;
};

const toggleTaskbar = async () => {
  const api = window.electron?.taskbarLyric;
  if (!api) return;
  applyTaskbar(await api.setEnabled(!taskbarEnabled.value));
};

const toggleWallpaper = async () => {
  const api = window.electron?.wallpaper;
  if (!api) return;
  applyWallpaper(await api.setEnabled(!wallpaperEnabled.value));
};

/** 桌面歌词开关以桌面歌词 store 为准（设置页、托盘、快捷键都改同一份）。 */
const desktopLyricEnabled = computed(() => useDesktopLyricStore().settings.enabled);

const toggleDesktopLyric = async () => {
  const desktopLyric = useDesktopLyricStore();
  await desktopLyric.setEnabled(!desktopLyric.settings.enabled);
};

const desktopLyricHint = computed(() =>
  desktopLyricEnabled.value ? '关闭桌面歌词' : '开启桌面歌词',
);

const wallpaperHint = computed(() =>
  wallpaperEnabled.value ? '关闭动态歌词壁纸' : '开启动态歌词壁纸',
);

export function useOverlayToggles() {
  const api = window.electron;
  if (!taskbarStarted && taskbarSupported) {
    taskbarStarted = true;
    void api.taskbarLyric
      .getState()
      .then(applyTaskbar)
      .catch(() => {});
    api.taskbarLyric.onStateChange(applyTaskbar);
  }
  if (!wallpaperStarted && wallpaperSupported.value) {
    wallpaperStarted = true;
    void api.wallpaper
      .getState()
      .then(applyWallpaper)
      .catch(() => {});
    api.wallpaper.onStateChange(applyWallpaper);
  }
  return {
    taskbarSupported,
    wallpaperSupported: readonly(wallpaperSupported),
    taskbarEnabled: readonly(taskbarEnabled),
    wallpaperEnabled: readonly(wallpaperEnabled),
    desktopLyricEnabled,
    toggleTaskbar,
    toggleWallpaper,
    toggleDesktopLyric,
    desktopLyricHint,
    wallpaperHint,
  };
}
