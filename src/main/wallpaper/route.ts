import { isWallpaperRoute } from '../../shared/wallpaperRoute';

/**
 * 壁纸窗口的内容复用主渲染进程的同一个入口（index.html + #/wallpaper），主进程这一侧
 * 拿不到渲染进程的路由对象，唯一可靠的事实就是 URL。
 * 判定规则本身放在 src/shared/wallpaperRoute.ts，渲染进程的 windowSurface 用的是同一份。
 */
/** 这次 IPC 是不是从某个壁纸窗口发出来的（壁纸窗口只读，写盘一律不许）。 */
export const isWallpaperSender = (
  contents: { getURL: () => string } | null | undefined,
): boolean => {
  if (!contents) return false;
  try {
    return isWallpaperRoute(contents.getURL());
  } catch {
    // 窗口已销毁：当作不是壁纸窗口，调用方各自的正常错误处理会接管。
    return false;
  }
};
