import { computed, readonly, ref } from 'vue';
import { useDesktopLyricStore } from '@/desktopLyric/store';

/**
 * 播放条 / 歌词页上的桌面层快捷开关。
 *
 * 桌面歌词与动态歌词壁纸各有一个独立按钮；两者互斥由主进程保证：打开壁纸会
 * 关掉桌面歌词，打开桌面歌词会让壁纸让位。任务栏歌词与壁纸窗口都由主进程掌管，
 * 渲染层只订阅主进程广播的状态，切换时走各自的 IPC，不在这里维护第二份真相。
 */
const supported = window.electron?.platform === 'win32';
const taskbarEnabled = ref(false);
const wallpaperEnabled = ref(false);
let started = false;

const applyTaskbar = (state: { enabled?: boolean } | null | undefined) => {
  taskbarEnabled.value = Boolean(state && state.enabled);
};

const applyWallpaper = (state: { enabled?: boolean } | null | undefined) => {
  wallpaperEnabled.value = Boolean(state && state.enabled);
  // 壁纸占住桌面层时主进程会关掉桌面歌词，这里同步本地标志，按钮才不会显示成开着。
  if (wallpaperEnabled.value) {
    useDesktopLyricStore().setLocal({ enabled: false });
  }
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
  const next = !desktopLyric.settings.enabled;
  // 两种形态互斥：打开桌面歌词前先让壁纸让位。主进程也会做这件事，
  // 这里先关掉是让两个按钮的 ON/OFF 立刻一致，不用等壁纸状态广播回来。
  if (next && wallpaperEnabled.value) await toggleWallpaper();
  await desktopLyric.setEnabled(next);
};

const desktopLyricHint = computed(() =>
  desktopLyricEnabled.value ? '关闭桌面歌词' : '开启桌面歌词',
);

const wallpaperHint = computed(() =>
  wallpaperEnabled.value ? '关闭动态歌词壁纸' : '开启动态歌词壁纸',
);

export function useOverlayToggles() {
  if (!started && supported) {
    started = true;
    const api = window.electron;
    void api.taskbarLyric
      .getState()
      .then(applyTaskbar)
      .catch(() => {});
    api.taskbarLyric.onStateChange(applyTaskbar);
    void api.wallpaper
      .getState()
      .then(applyWallpaper)
      .catch(() => {});
    api.wallpaper.onStateChange(applyWallpaper);
  }
  return {
    supported,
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
