import { isWaylandWindowingBackend } from '../../shared/windowing';
import { resolveWallpaperSupport, type WallpaperSupport } from '../../shared/wallpaper';
import { getNativeWallpaper } from '../native/platform';

let resolved: WallpaperSupport | null = null;

/** 壁纸层是否可用、不可用时为什么；窗口后端与原生模块在一次运行内不会变，结果缓存。 */
export const getWallpaperSupport = (): WallpaperSupport => {
  if (!resolved) {
    resolved = resolveWallpaperSupport(process.platform, {
      wayland: isWaylandWindowingBackend(),
      nativeAvailable: getNativeWallpaper() !== null,
    });
  }
  return resolved;
};
