import path from 'path';
import axios from 'axios';
import { safeStorage } from 'electron';
import log from './logger';
import { getKvStorage } from './storage/kv';
import { getPersistedRendererSettings } from './storage/persistedStores';
import {
  DEFAULT_NETWORK_SETTINGS,
  getNetworkProxyValidationError,
  getNetworkSettingsDohError,
  getNetworkSettingsValidationError,
  isKugouRequestUrl,
  normalizeNetworkSettings,
  writeUserAgentHeader,
  type NetworkSettings,
  type NetworkSettingsState,
  type NetworkSettingsUpdateRequest,
} from '../shared/network';
import { getStorePersistenceKey } from '../shared/storePersistence';
import { createElectronAxiosAdapter } from './electronAxiosAdapter';
import {
  APP_NETWORK_SESSION_PARTITION,
  KUGOU_API_SESSION_PARTITION,
  hasProxyPassword,
  initializeNetworkPolicy,
  updateNetworkPolicy,
} from './networkPolicy';

let currentNetworkSettings = DEFAULT_NETWORK_SETTINGS;
// 本次运行实际生效的网络设置；启动时 DoH 配置无效被临时回退后，它与用户保存的设置不同
let effectiveNetworkSettings = DEFAULT_NETWORK_SETTINGS;
let apiServerPath: string | undefined;
let currentProxyPassword = '';
let initialized = false;
let settingsUpdateQueue: Promise<NetworkSettingsState> = Promise.resolve({
  settings: DEFAULT_NETWORK_SETTINGS,
  hasProxyPassword: false,
});
const PROXY_PASSWORD_STORAGE_KEY = 'network:proxy-password';
// 酷狗 API 拦截器读取的当前自定义 UA；空值表示不注入，保持上游默认行为
let kugouUserAgent = '';
let kugouUserAgentInterceptorInstalled = false;

const decryptPersistedProxyPassword = (): string => {
  const encrypted = getKvStorage().get<string>(PROXY_PASSWORD_STORAGE_KEY);
  if (!encrypted || !safeStorage.isEncryptionAvailable()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  } catch (error) {
    log.warn('[Network] Failed to decrypt saved proxy password:', error);
    return '';
  }
};

const encryptProxyPassword = (password: string): string | null => {
  if (!password) return null;
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('当前系统无法安全保存代理密码');
  }
  return safeStorage.encryptString(password).toString('base64');
};

const persistNetworkState = (settings: NetworkSettings, proxyPassword: string) => {
  const encryptedProxyPassword = encryptProxyPassword(proxyPassword);
  const persistedSettings = getPersistedRendererSettings();
  getKvStorage().applyBatch([
    {
      key: getStorePersistenceKey('setting'),
      value: {
        ...persistedSettings,
        ...settings,
      },
    },
    encryptedProxyPassword
      ? { key: PROXY_PASSWORD_STORAGE_KEY, value: encryptedProxyPassword }
      : { key: PROXY_PASSWORD_STORAGE_KEY, delete: true },
  ]);
};

const loadPersistedNetworkSettings = (): NetworkSettings => {
  const persisted = getPersistedRendererSettings();
  const settings = normalizeNetworkSettings(persisted);
  currentProxyPassword = decryptPersistedProxyPassword();
  return settings;
};

export const getNetworkSettings = (): NetworkSettings => currentNetworkSettings;

/** 本次运行实际生效的网络设置；启动检测的故障提示应以此为准，而不是用户保存的值。 */
export const getEffectiveNetworkSettings = (): NetworkSettings => effectiveNetworkSettings;

export const refreshNetworkSettingsFromStorage = (): NetworkSettings => {
  if (initialized) return currentNetworkSettings;
  currentNetworkSettings = loadPersistedNetworkSettings();
  applyKugouApiNetworkSettings(currentNetworkSettings);
  return currentNetworkSettings;
};

export const getNetworkSettingsState = (): NetworkSettingsState => ({
  settings: { ...currentNetworkSettings },
  hasProxyPassword: hasProxyPassword(),
});

/** 启动时用户保存的 DoH 配置无效、已临时改用默认服务商的记录；供启动页展示强提示。 */
export interface StartupDohFallback {
  provider: string;
  appliedProvider: string;
  error?: string;
}

let startupDohFallback: StartupDohFallback | null = null;

export const getStartupDohFallback = (): StartupDohFallback | null => startupDohFallback;

/** 保留代理等其余设置，仅把 DoH 换成默认服务商；不写回持久化存储。 */
const withDefaultDohProvider = (settings: NetworkSettings): NetworkSettings => ({
  ...settings,
  dohProvider: DEFAULT_NETWORK_SETTINGS.dohProvider,
  dohCustomUrl: '',
});

export const initializeNetworkSettings = async () => {
  currentNetworkSettings = loadPersistedNetworkSettings();
  const proxyError = getNetworkProxyValidationError(currentNetworkSettings);
  if (proxyError) throw new Error(proxyError);
  // DoH 配置无效不应阻止启动：本次运行临时改用默认服务商，由启动页提示用户修正。
  const dohError = getNetworkSettingsDohError(currentNetworkSettings);
  let effectiveSettings = currentNetworkSettings;
  if (dohError) {
    log.warn('[Network] Invalid DoH settings at startup, using the default provider:', dohError);
    startupDohFallback = {
      provider: currentNetworkSettings.dohProvider,
      appliedProvider: DEFAULT_NETWORK_SETTINGS.dohProvider,
      error: dohError,
    };
    effectiveSettings = withDefaultDohProvider(currentNetworkSettings);
  }
  try {
    await initializeNetworkPolicy(effectiveSettings, currentProxyPassword);
  } catch (error) {
    // Chromium 拒绝当前 DoH 配置时同样回退到默认服务商；已是默认服务商或代理等其他问题则原样抛出。
    if (effectiveSettings.dohProvider === DEFAULT_NETWORK_SETTINGS.dohProvider) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    log.warn(
      '[Network] DoH configuration rejected at startup, using the default provider:',
      reason,
    );
    const fallbackSettings = withDefaultDohProvider(currentNetworkSettings);
    await initializeNetworkPolicy(fallbackSettings, currentProxyPassword);
    effectiveSettings = fallbackSettings;
    startupDohFallback = {
      provider: currentNetworkSettings.dohProvider,
      appliedProvider: fallbackSettings.dohProvider,
      error: reason,
    };
  }
  effectiveNetworkSettings = effectiveSettings;
  axios.defaults.adapter = createElectronAxiosAdapter(axios, APP_NETWORK_SESSION_PARTITION);
  initialized = true;
  applyKugouApiNetworkSettings(currentNetworkSettings);
  return getNetworkSettingsState();
};

const applyNetworkSettingsUpdate = async (
  request: NetworkSettingsUpdateRequest,
): Promise<NetworkSettingsState> => {
  const settings = request?.settings ?? {};
  const nextSettings = normalizeNetworkSettings({
    ...currentNetworkSettings,
    ...settings,
  });
  const validationError = getNetworkSettingsValidationError(nextSettings);
  if (validationError) throw new Error(validationError);
  let nextProxyPassword = currentProxyPassword;
  if (request?.proxyPassword !== undefined) {
    nextProxyPassword = request.proxyPassword;
  } else if (request?.clearProxyPassword) {
    nextProxyPassword = '';
  }
  const previousSettings = currentNetworkSettings;
  const previousProxyPassword = currentProxyPassword;
  try {
    await updateNetworkPolicy(nextSettings, nextProxyPassword);
    persistNetworkState(nextSettings, nextProxyPassword);
  } catch (error) {
    await updateNetworkPolicy(previousSettings, previousProxyPassword).catch((rollbackError) => {
      log.error('[Network] Failed to restore proxy policy after apply failure:', rollbackError);
    });
    throw error;
  }
  currentNetworkSettings = nextSettings;
  effectiveNetworkSettings = nextSettings;
  currentProxyPassword = nextProxyPassword;
  // 设置更新已通过校验，说明 DoH 配置已被修正，启动页不再提示临时回退。
  startupDohFallback = null;
  applyKugouApiNetworkSettings(currentNetworkSettings);
  return getNetworkSettingsState();
};

export const updateNetworkSettings = (
  request: NetworkSettingsUpdateRequest,
): Promise<NetworkSettingsState> => {
  const task = settingsUpdateQueue.then(() => applyNetworkSettingsUpdate(request));
  settingsUpdateQueue = task.catch(() => getNetworkSettingsState());
  return task;
};

export const applyKugouApiNetworkSettings = (
  settings = currentNetworkSettings,
  serverPath?: string,
) => {
  if (serverPath) apiServerPath = serverPath;
  // server 内所有 Axios 请求均使用 Chromium Session adapter。保留该环境变量会让
  // server 再解析一遍简化代理 URL，破坏 PAC、WPAD 和复杂 proxyRules 语义。
  delete process.env.KUGOU_API_PROXY;

  const targetServerPath = serverPath ?? apiServerPath;
  if (!targetServerPath) return;

  try {
    // Keep this outside server/ so the submodule stays untouched while its axios instance
    // still receives app-level network defaults.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const axios = require(path.join(targetServerPath, 'node_modules', 'axios'));
    axios.defaults.timeout = Math.max(0, Math.round(settings.kugouApiTimeoutSecs * 1000));
    axios.defaults.adapter = createElectronAxiosAdapter(axios, KUGOU_API_SESSION_PARTITION);
    kugouUserAgent = settings.kugouUserAgent;
    // server 侧所有酷狗请求共用这一个 axios 默认实例。request 拦截器在合并默认头之后
    // 运行，可覆盖 request.js 的 Android 默认 UA 与各模块显式协议 UA；空值直接放行。
    // 该实例同时服务微信/QQ 登录等第三方 OAuth 请求，因此只对酷狗域名注入。
    if (!kugouUserAgentInterceptorInstalled) {
      axios.interceptors.request.use(
        (config: { url?: unknown; baseURL?: unknown; headers?: unknown }) => {
          if (isKugouRequestUrl(config?.url, config?.baseURL)) {
            writeUserAgentHeader(config?.headers, kugouUserAgent);
          }
          return config;
        },
      );
      kugouUserAgentInterceptorInstalled = true;
    }
    log.info('[Network] Applied Kugou API network settings', {
      proxyMode: settings.proxyMode,
      timeoutSecs: settings.kugouApiTimeoutSecs,
      kugouUserAgent: settings.kugouUserAgent || '(default)',
      transport: 'chromium',
    });
  } catch (error) {
    log.warn('[Network] Failed to apply Kugou API axios defaults:', error);
  }
};
