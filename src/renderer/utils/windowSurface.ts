import { isWallpaperRoute } from '../../shared/wallpaperRoute';

/**
 * 渲染层窗口角色。
 *
 * 主窗口、Mini 播放器、桌面壁纸三种窗口共用同一份 index.html 与同一套 store，
 * 「谁是只读镜像」只能靠路由判定 —— 桌面壁纸窗口在 #/wallpaper 上渲染，
 * 它不拥有播放引擎，看到的一切都来自主窗口广播。
 * 判定规则与主进程共用 src/shared/wallpaperRoute.ts。
 */
/** 当前渲染层是不是桌面壁纸（桌面层上的只读镜像窗口）。 */
export const isWallpaperSurface = (): boolean => {
  if (typeof window === 'undefined') return false;
  return isWallpaperRoute(window.location?.hash ?? '');
};
