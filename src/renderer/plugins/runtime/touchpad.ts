import type { EchoPluginDescriptor } from '../../../shared/plugins';
import type { PluginTouchpadApi, TouchpadFrame, TouchpadStatus } from '../../../shared/touchpad';

type TouchpadApiDeps = {
  addDisposable: (dispose: () => void) => () => void;
  /** 包装插件回调：异常隔离与错误上报。 */
  runCallback: (source: string, callback: () => void) => void;
};

const UNAVAILABLE = '插件触控板 API 不可用';

/**
 * ctx.input.touchpad：Windows 精确式触控板原始触点。
 *
 * 门禁两层：这里先按 manifest 的 nativeTouchpad 能力拒绝（同步抛错，便于开发期发现），
 * 主进程订阅时再按内存中的插件记录复核（安全模式、启用状态、兼容性与能力）。
 * 窗口隐藏时暂停投递，插件停用时自动退订。
 */
export const createPluginTouchpadApi = (
  descriptor: EchoPluginDescriptor,
  deps: TouchpadApiDeps,
): PluginTouchpadApi => {
  const requireCapability = () => {
    if (descriptor.manifest.capabilities?.nativeTouchpad !== true) {
      throw new Error('插件未声明原生触控板能力（capabilities.nativeTouchpad）');
    }
  };

  return {
    getStatus: (): Promise<TouchpadStatus> => {
      requireCapability();
      return (
        window.electron.plugins?.touchpad?.getStatus(descriptor.id) ??
        Promise.resolve({ supported: false, present: false, reason: UNAVAILABLE })
      );
    },
    subscribe: (handler, options) => {
      requireCapability();
      const reportError = (error: string) => {
        if (options?.onError) deps.runCallback('触控板订阅失败', () => options.onError?.(error));
      };
      const handle = window.electron.plugins?.touchpad?.subscribe(
        descriptor.id,
        (frame: TouchpadFrame) => deps.runCallback('触控板事件', () => handler(frame)),
      );
      if (!handle) {
        queueMicrotask(() => reportError(UNAVAILABLE));
        return deps.addDisposable(() => undefined);
      }

      let disposed = false;
      void handle.ready.then((result) => {
        if (!disposed && !result.ok) reportError(result.error);
      });
      const syncVisibility = () => handle.setPaused(document.visibilityState === 'hidden');
      document.addEventListener('visibilitychange', syncVisibility);
      if (document.visibilityState === 'hidden') syncVisibility();

      return deps.addDisposable(() => {
        if (disposed) return;
        disposed = true;
        document.removeEventListener('visibilitychange', syncVisibility);
        handle.dispose();
      });
    },
  };
};
