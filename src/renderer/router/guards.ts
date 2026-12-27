import type { RouteLocationNormalized, RouteLocationRaw } from 'vue-router';
import { openSettingsDialog, settingsDialogOpen } from '@/composables/useSettingsDialog';

export interface SidebarHomeEntryTarget {
  path?: string;
  disabled?: boolean;
}

export interface MainRouteGuardOptions {
  /** 测试可注入首页入口解析；默认动态加载 sidebarHome 工具，保持原有延迟加载避免循环依赖 */
  getSidebarHomeEntry?: () => Promise<SidebarHomeEntryTarget>;
  openSettingsDialog?: () => void;
  setSettingsDialogOpen?: (open: boolean) => void;
}

export const shouldSkipHistory = (route: RouteLocationNormalized): boolean =>
  route.matched.some((record) => record.meta?.skipHistory === true);

/**
 * 主路由全局守卫（从 router/index.ts 抽出，供生产路由与插件导航测试共用同一份真实逻辑）：
 * - `/main` 重定向到当前配置的首页入口；
 * - `settings` 打开设置对话框并中止路由切换（首次直接进入时重定向回首页）；
 * - 跨 skipHistory 页面跳转时回写当前地址并 replace，避免历史栈残留中转页。
 */
export const createMainRouteGuard = (options: MainRouteGuardOptions = {}) => {
  const resolveHomeEntry =
    options.getSidebarHomeEntry ??
    (async () => {
      const { getSidebarHomeEntry } = await import('@/utils/sidebarHome');
      return getSidebarHomeEntry();
    });
  const showSettingsDialog =
    options.openSettingsDialog ??
    (() => {
      openSettingsDialog();
    });
  const setDialogOpen =
    options.setSettingsDialogOpen ??
    ((open: boolean) => {
      settingsDialogOpen.value = open;
    });

  return async (
    to: RouteLocationNormalized,
    from: RouteLocationNormalized,
  ): Promise<boolean | RouteLocationRaw> => {
    if (to.path === '/main') {
      const entry = await resolveHomeEntry();
      if (entry.path && !entry.disabled) return { path: entry.path, replace: true };
    }
    if (to.name === 'settings') {
      showSettingsDialog();
      return from.matched.length ? false : { path: '/main', replace: true };
    }
    if (from.matched.length) setDialogOpen(false);
    const skipToHistory = shouldSkipHistory(to);
    const skipFromHistory = from.matched.length > 0 && shouldSkipHistory(from);
    if ((!skipToHistory && !skipFromHistory) || to.redirectedFrom) return true;

    return {
      path: to.path,
      query: to.query,
      hash: to.hash,
      replace: true,
    };
  };
};
