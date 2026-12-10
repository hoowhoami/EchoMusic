import { createApp, nextTick } from 'vue';
import { createPinia } from 'pinia';
import { Icon } from '@iconify/vue';
import type { ComponentPublicInstance } from 'vue';
import App from './App.vue';
import router from './router';
import { isAbortError } from '../shared/abortError';
import { logger } from '@/utils/logger';
import { sqlitePersistPlugin } from '@/stores/sqlitePersist';
import { useSettingStore } from '@/stores/setting';
import { useToastStore } from '@/stores/toast';
import { installPluginRuntime } from '@/plugins/runtime';
import { installInputBehaviorGuard } from '@/utils/inputBehaviorGuard';
import { startRendererMemoryDiagnostics } from '@/utils/rendererMemoryDiagnostics';
import { openSettingsDialog } from '@/composables/useSettingsDialog';
import { NETWORK_DOH_PROVIDERS } from '../shared/network';
import './style.css';
import { markStartup } from '@/utils/startupTiming';

markStartup('entry-ready');

const app = createApp(App);
const pinia = createPinia();
pinia.use(sqlitePersistPlugin);

const ERROR_REDIRECT_DEDUPE_MS = 1200;
let lastErrorSignature = '';
let lastErrorAt = 0;

const getErrorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message || error.name || '发生了一些未知的错误';
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = Reflect.get(error, 'message');
    if (typeof message === 'string' && message.trim()) return message;
  }

  try {
    const serialized = JSON.stringify(error);
    return serialized === undefined ? '发生了一些未知的错误' : serialized;
  } catch {
    return String(error ?? '发生了一些未知的错误');
  }
};

const getErrorSummary = (error: unknown) => {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return {
    message: getErrorMessage(error),
  };
};

const getComponentSummary = (instance: ComponentPublicInstance | null): string => {
  if (!instance) return 'unknown';
  const type = instance.$?.type;
  if (typeof type === 'object' && type && 'name' in type && typeof type.name === 'string') {
    return type.name;
  }
  if (typeof type === 'object' && type && '__name' in type && typeof type.__name === 'string') {
    return type.__name;
  }
  return instance.$?.type ? 'anonymous-component' : 'unknown';
};

type PluginErrorSource =
  | {
      kind: 'plugin';
      pluginId: string;
    }
  | {
      kind: 'plugin-window';
      pluginId: string;
      windowId: string;
    };

const stringifyErrorSources = (...sources: unknown[]) =>
  sources
    .filter((source) => source !== null && source !== undefined)
    .map((source) =>
      source instanceof Error ? `${source.message}\n${source.stack ?? ''}` : String(source),
    )
    .join('\n');

const getPluginErrorSource = (...sources: unknown[]): PluginErrorSource | null => {
  const text = stringifyErrorSources(...sources);
  const windowMatch = text.match(/echo-plugin-window:([a-zA-Z0-9._-]+):([a-zA-Z0-9._-]+)/);
  if (windowMatch) {
    return {
      kind: 'plugin-window',
      pluginId: windowMatch[1],
      windowId: windowMatch[2],
    };
  }

  const pluginMatch = text.match(/echo-plugin:([a-zA-Z0-9._-]+)/);
  if (pluginMatch) {
    return {
      kind: 'plugin',
      pluginId: pluginMatch[1],
    };
  }

  return null;
};

const shouldSkipErrorRedirect = (status: string, message: string, from: string): boolean => {
  const signature = `${status}|${message}|${from}`;
  const now = Date.now();
  if (signature === lastErrorSignature && now - lastErrorAt < ERROR_REDIRECT_DEDUPE_MS) {
    return true;
  }
  lastErrorSignature = signature;
  lastErrorAt = now;
  return false;
};

const navigateToErrorPage = async (error: unknown, status: string): Promise<void> => {
  const currentRoute = router.currentRoute.value;
  if (currentRoute.name === 'error') return;

  const message = getErrorMessage(error);
  const from = currentRoute.fullPath;
  if (shouldSkipErrorRedirect(status, message, from)) return;

  try {
    await router.replace({
      name: 'error',
      query: {
        message,
        status,
        from,
      },
    });
  } catch (navigationError) {
    logger.error('App', 'Failed to navigate to error page', navigationError);
  }
};

app.config.errorHandler = (err: unknown, instance, info) => {
  if (isAbortError(err)) {
    logger.debug('App', 'Ignored abort in Vue error handler', getErrorSummary(err));
    return;
  }
  logger.error('App', 'Vue global exception catch', {
    error: getErrorSummary(err),
    component: getComponentSummary(instance),
    info,
  });
  void navigateToErrorPage(err, 'App Error');
};

window.addEventListener('error', (event) => {
  const errorMessage = event.error?.message ?? event.message ?? '';
  const filename = event.filename ?? '';
  if (isAbortError(event.error) || isAbortError(errorMessage)) {
    event.preventDefault();
    logger.debug('App', 'Ignored abort window error', errorMessage);
    return;
  }
  const pluginSource = getPluginErrorSource(event.error, event.message, filename);
  if (pluginSource) {
    // Plugin runtime owns reporting and persistence for plugin errors.
    event.preventDefault();
    return;
  }

  // Skip benign browser warnings that don't affect functionality
  const ignoredErrors = [
    'ResizeObserver loop completed with undelivered notifications',
    'ResizeObserver loop limit exceeded',
    'Non-Error promise rejection captured',
    'Script error.', // Cross-origin script errors
  ];

  // Skip errors from browser extensions
  const extensionPrefixes = ['chrome-extension://', 'moz-extension://', 'safari-extension://'];

  if (
    ignoredErrors.some((ignored) => errorMessage.includes(ignored)) ||
    extensionPrefixes.some((prefix) => filename.includes(prefix))
  ) {
    logger.warn('App', 'Ignored benign window error', errorMessage);
    return;
  }

  logger.error('App', 'Window error event', event.error ?? event.message, {
    filename: event.filename,
    lineno: event.lineno,
    colno: event.colno,
  });
  void navigateToErrorPage(event.error ?? event.message, 'Window Error');
});

window.addEventListener('unhandledrejection', (event) => {
  if (isAbortError(event.reason)) {
    event.preventDefault();
    logger.debug('App', 'Ignored abort promise rejection', getErrorSummary(event.reason));
    return;
  }
  const pluginSource = getPluginErrorSource(event.reason);
  if (pluginSource) {
    // Plugin runtime owns reporting and persistence for plugin errors.
    event.preventDefault();
    return;
  }
  logger.error('App', 'Unhandled promise rejection', event.reason);
  void navigateToErrorPage(event.reason, 'Unhandled Rejection');
});

router.onError((error) => {
  const errorMessage = error.message ?? '';

  // Skip benign router errors
  const ignoredRouterErrors = [
    'Navigation cancelled',
    'Avoided redundant navigation',
    'NavigationDuplicated',
  ];

  if (ignoredRouterErrors.some((ignored) => errorMessage.includes(ignored))) {
    logger.warn('App', 'Ignored benign router error', errorMessage);
    return;
  }

  logger.error('App', 'Router error', error);
  void navigateToErrorPage(error, 'Route Error');
});

window.electron?.appInfo?.onOpenSettings?.((section) => {
  openSettingsDialog(section || 'interface');
});

app.use(pinia);
const toastStore = useToastStore(pinia);
window.electron?.appInfo?.onStartupNotice?.((notice) => {
  if (notice.kind === 'network-offline') {
    toastStore.standard(
      '当前设备未连接网络，安全 DNS 联通检测已跳过；联网后将按当前设置继续使用。',
      'info',
      8000,
      undefined,
      '网络未连接',
    );
    return;
  }
  if (notice.kind === 'network-unreachable') {
    toastStore.standard(
      '当前设备无法连接外部网络，暂时无法确认安全 DNS 状态；请检查网络连接后重试。',
      'warning',
      8000,
      undefined,
      '网络连接异常',
    );
    return;
  }
  const providerLabel =
    notice.provider === 'custom'
      ? '自定义 DoH'
      : (NETWORK_DOH_PROVIDERS as Record<string, { label: string }>)[notice.provider]?.label ||
        notice.provider;
  // 只提示、不自动降级；DoH 失败时保持当前设置，由用户决定是否关闭或更换。
  toastStore.standard(
    `无法通过「${providerLabel}」解析域名。已保持当前安全 DNS 设置，不会自动改用明文 DNS；请检查网络连接，或在「设置 → 网络」中更换 DoH 服务商/关闭安全 DNS。`,
    'warning',
    0,
    { label: '打开网络设置', handler: () => openSettingsDialog('network') },
    '安全 DNS 不可用',
  );
});
app.use(router);
app.component('Icon', Icon);
installPluginRuntime({ app, router, pinia });
startRendererMemoryDiagnostics();
installInputBehaviorGuard({
  isEnabled: () => useSettingStore().suppressDefaultKeyBehaviors,
});
router.afterEach((to, _from, failure) => {
  if (!failure && to.path.startsWith('/main/')) markStartup('main-route-ready');
});

// Mount the initial route and flush Vue's DOM before presenting the main window.
// requestAnimationFrame may pause indefinitely during initially-hidden startup.
const mountApplication = () => {
  markStartup('initial-route-ready');
  app.mount('#app');
  markStartup('app-mounted');
  void nextTick(() => window.electron?.notifyPageMounted());
};
void router.isReady().then(mountApplication, mountApplication);
