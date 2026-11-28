/**
 * 壁纸窗口与主窗口共用同一个 index.html，只能靠路由判定身份。
 * 主进程拿的是完整 URL（file:///...index.html#/wallpaper），渲染进程拿的是 location.hash，
 * 所以这里两种输入都接受，避免两处各写一份判定后慢慢走样。
 */
export const WALLPAPER_ROUTE = '/wallpaper';

const takeHash = (value: string): string => {
  const index = value.indexOf('#');
  return index >= 0 ? value.slice(index + 1) : value;
};

export const isWallpaperRoute = (value: string | null | undefined): boolean => {
  if (!value) return false;
  const path = takeHash(value).split(/[?#]/)[0];
  return path === WALLPAPER_ROUTE;
};
