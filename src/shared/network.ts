export type NetworkProxyMode = 'system' | 'direct' | 'auto_detect' | 'pac_script' | 'fixed_servers';

/** 安全 DNS 模式；off 表示完全关闭 DoH，system 表示跟随系统（自动尝试 DoH） */
export type NetworkDohProvider =
  'off' | 'system' | 'cloudflare' | 'google' | 'quad9' | 'alidns' | 'dnspod' | 'custom';

/** 内置 DoH 服务商列表（仅加密 DNS，不支持明文配置）；按顺序尝试多个地址回退 */
export const NETWORK_DOH_PROVIDERS = {
  alidns: {
    label: '阿里云 DNS',
    urls: [
      'https://223.5.5.5/dns-query',
      'https://dns.alidns.com/dns-query',
      'https://223.6.6.6/dns-query',
    ],
  },
  dnspod: {
    label: '腾讯云 DNSPod',
    urls: [
      'https://1.12.12.12/dns-query',
      'https://doh.pub/dns-query',
      'https://120.53.53.53/dns-query',
    ],
  },
  cloudflare: {
    label: 'Cloudflare',
    urls: [
      'https://1.1.1.1/dns-query',
      'https://cloudflare-dns.com/dns-query',
      'https://1.0.0.1/dns-query',
    ],
  },
  google: {
    label: 'Google',
    urls: [
      'https://8.8.8.8/dns-query',
      'https://dns.google/dns-query',
      'https://8.8.4.4/dns-query',
    ],
  },
  quad9: {
    label: 'Quad9',
    urls: [
      'https://9.9.9.9/dns-query',
      'https://dns.quad9.net/dns-query',
      'https://149.112.112.112/dns-query',
    ],
  },
} as const;

export type NetworkBuiltinDohProvider = keyof typeof NETWORK_DOH_PROVIDERS;

export interface NetworkSettings {
  proxyMode: NetworkProxyMode;
  proxyPacScript: string;
  proxyRules: string;
  proxyUsername: string;
  proxyBypassRules: string;
  /** 安全 DNS 服务商；system 表示跟随系统（不强制 DoH） */
  dohProvider: NetworkDohProvider;
  /** 自定义 DoH 地址，仅当 dohProvider 为 custom 时生效 */
  dohCustomUrl: string;
  /** 全局自定义 User-Agent，作用于窗口/插件等全局网络栈；留空使用 Electron 默认值 */
  userAgent: string;
  /** 酷狗 API 专用 User-Agent，仅覆盖酷狗接口请求；留空保持上游默认行为 */
  kugouUserAgent: string;
  /** 原生播放器拉取音频流的 User-Agent；留空保持内置默认行为 */
  playerUserAgent: string;
  kugouApiTimeoutSecs: number;
  playerNetworkTimeoutSecs: number;
}

export interface NetworkSettingsUpdateRequest {
  settings: Partial<NetworkSettings>;
  proxyPassword?: string;
  clearProxyPassword?: boolean;
}

export interface NetworkSettingsState {
  settings: NetworkSettings;
  hasProxyPassword: boolean;
}

export interface NetworkProxyCredentials {
  username: string;
  password: string;
}

export const DEFAULT_NETWORK_SETTINGS: NetworkSettings = {
  proxyMode: 'direct',
  proxyPacScript: '',
  proxyRules: '',
  proxyUsername: '',
  proxyBypassRules: '<local>',
  dohProvider: 'alidns',
  dohCustomUrl: '',
  userAgent: '',
  kugouUserAgent: '',
  playerUserAgent: '',
  kugouApiTimeoutSecs: 0,
  playerNetworkTimeoutSecs: 60,
};

const clampNumber = (value: unknown, fallback: number, min: number, max: number) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};

export const normalizeProxyPacScript = (value: unknown): string => {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return '';
    if (url.protocol !== 'file:' && !url.hostname) return '';
    if (url.username || url.password) return '';
    return url.toString();
  } catch {
    return '';
  }
};

export const normalizeProxyRules = (value: unknown): string => {
  const rules = String(value ?? '').trim();
  if (!rules || rules.length > 4096 || /[\u0000-\u001f\u007f]/.test(rules)) return '';
  const validSchemes = new Set(['http:', 'https:', 'socks:', 'socks4:', 'socks5:']);
  const isValidProxy = (value: string) => {
    const candidate = value.trim();
    if (!candidate || /\s/.test(candidate)) return false;
    if (candidate.toLowerCase() === 'direct://') return true;
    try {
      const url = new URL(candidate.includes('://') ? candidate : `http://${candidate}`);
      return (
        validSchemes.has(url.protocol) &&
        Boolean(url.hostname) &&
        !url.username &&
        !url.password &&
        (!url.pathname || url.pathname === '/') &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  };
  const validMappings = new Set(['http', 'https', 'ftp', 'socks']);
  const isValidGroup = (group: string) => {
    const separator = group.indexOf('=');
    const mapping = separator >= 0 ? group.slice(0, separator).trim().toLowerCase() : '';
    const proxyList = separator >= 0 ? group.slice(separator + 1) : group;
    if (separator >= 0 && !validMappings.has(mapping)) return false;
    const proxies = proxyList.split(',');
    return proxies.length > 0 && proxies.every(isValidProxy);
  };
  return rules.split(';').every(isValidGroup) ? rules : '';
};

export const addProxyCredentialsToUrl = (
  proxyUrl: string,
  credentials: NetworkProxyCredentials | undefined,
): string => {
  if (!credentials) return proxyUrl;
  let url: URL;
  try {
    url = new URL(proxyUrl);
  } catch {
    return proxyUrl;
  }
  // Chromium only authenticates HTTP(S) proxies. reqwest additionally supports
  // username/password authentication for SOCKS5; SOCKS4 credentials are not
  // supported by either transport used by EchoMusic.
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) return proxyUrl;
  url.username = credentials.username;
  url.password = credentials.password;
  return url.toString();
};

const normalizeProxyMode = (value: unknown): NetworkProxyMode => {
  if (
    value === 'system' ||
    value === 'direct' ||
    value === 'auto_detect' ||
    value === 'pac_script' ||
    value === 'fixed_servers'
  ) {
    return value;
  }
  return 'direct';
};

const normalizeProxyBypassRules = (value: unknown): string => {
  const rules = String(value ?? '')
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 100);
  return rules.join(',') || DEFAULT_NETWORK_SETTINGS.proxyBypassRules;
};

export const normalizeUserAgent = (value: unknown): string => {
  const raw = String(value ?? '').trim();
  // UA 会直接写入请求头，只接受可见 ASCII，避免 Chromium 拒绝非法请求头
  if (!raw || raw.length > 1024 || /[^\x20-\x7e]/.test(raw)) return '';
  return raw;
};

const normalizeDohProvider = (value: unknown): NetworkDohProvider => {
  const raw = String(value ?? '').trim();
  if (raw === 'off' || raw === 'system' || raw === 'custom') return raw;
  if (Object.hasOwn(NETWORK_DOH_PROVIDERS, raw)) return raw as NetworkBuiltinDohProvider;
  return DEFAULT_NETWORK_SETTINGS.dohProvider;
};

/** 校验并归一化自定义 DoH 地址：只接受 HTTPS，拒绝明文 DNS、模板与带凭据/片段的地址 */
export const normalizeDohUrl = (value: unknown): string => {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f]/.test(raw)) return '';
  // Node/原生端只支持 POST 固定地址；RFC 8484 的 GET 模板（{?dns}）会被 URL 解析器
  // 编码成错误路径，导致 Chromium 能用而 Node/Rust 静默失效，因此直接拒绝。
  if (raw.includes('{') || raw.includes('}')) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return '';
    if (!url.hostname || url.username || url.password || url.hash) return '';
    return url.toString();
  } catch {
    return '';
  }
};

/** 解析当前设置对应的 DoH 地址列表；空数组表示不使用自定义 DoH（关闭或跟随系统） */
export const resolveNetworkDohUrls = (
  settings: Pick<NetworkSettings, 'dohProvider' | 'dohCustomUrl'>,
): string[] => {
  if (settings.dohProvider === 'off' || settings.dohProvider === 'system') return [];
  if (settings.dohProvider === 'custom') {
    const url = normalizeDohUrl(settings.dohCustomUrl);
    return url ? [url] : [];
  }
  return [...(NETWORK_DOH_PROVIDERS[settings.dohProvider]?.urls ?? [])];
};

/** 兼容旧调用：返回首个 DoH 地址；完整回退列表请使用 resolveNetworkDohUrls。 */
export const resolveNetworkDohUrl = (
  settings: Pick<NetworkSettings, 'dohProvider' | 'dohCustomUrl'>,
): string | null => resolveNetworkDohUrls(settings)[0] ?? null;

/** 将自定义 UA 写入请求头对象，兼容 AxiosHeaders.set 与普通对象 */
export const writeUserAgentHeader = (headers: unknown, userAgent: string): void => {
  if (!userAgent || !headers || typeof headers !== 'object') return;
  const target = headers as { set?: (key: string, value: string) => void };
  if (typeof target.set === 'function') target.set('User-Agent', userAgent);
  else (headers as Record<string, unknown>)['User-Agent'] = userAgent;
};

// 酷狗自有域名后缀。酷狗 UA 只注入这些 host，避免污染同实例上的微信/QQ 登录等第三方请求。
const KUGOU_HOST_SUFFIXES = ['kugou.com', 'kgimg.com'] as const;

export const isKugouHost = (hostname: string): boolean => {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  return KUGOU_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
};

/** 判断 axios 请求是否指向酷狗域名；相对 URL 用 baseURL 解析，无法解析时按非酷狗处理 */
export const isKugouRequestUrl = (url: unknown, baseURL?: unknown): boolean => {
  try {
    const rawUrl = String(url ?? '');
    const rawBase = baseURL === undefined || baseURL === null ? '' : String(baseURL);
    const resolved = rawBase ? new URL(rawUrl, rawBase) : new URL(rawUrl);
    return isKugouHost(resolved.hostname);
  } catch {
    return false;
  }
};

export const normalizeNetworkSettings = (
  value: Partial<NetworkSettings> | Record<string, unknown> | null | undefined,
): NetworkSettings => {
  const source = value ?? {};

  return {
    proxyMode: normalizeProxyMode(Reflect.get(source, 'proxyMode')),
    proxyPacScript: normalizeProxyPacScript(Reflect.get(source, 'proxyPacScript')),
    proxyRules: normalizeProxyRules(Reflect.get(source, 'proxyRules')),
    proxyUsername: String(Reflect.get(source, 'proxyUsername') ?? '').trim(),
    proxyBypassRules: normalizeProxyBypassRules(Reflect.get(source, 'proxyBypassRules')),
    dohProvider: normalizeDohProvider(Reflect.get(source, 'dohProvider')),
    dohCustomUrl: normalizeDohUrl(Reflect.get(source, 'dohCustomUrl')),
    userAgent: normalizeUserAgent(Reflect.get(source, 'userAgent')),
    kugouUserAgent: normalizeUserAgent(Reflect.get(source, 'kugouUserAgent')),
    playerUserAgent: normalizeUserAgent(Reflect.get(source, 'playerUserAgent')),
    kugouApiTimeoutSecs: clampNumber(
      Reflect.get(source, 'kugouApiTimeoutSecs'),
      DEFAULT_NETWORK_SETTINGS.kugouApiTimeoutSecs,
      0,
      300,
    ),
    playerNetworkTimeoutSecs: clampNumber(
      Reflect.get(source, 'playerNetworkTimeoutSecs'),
      DEFAULT_NETWORK_SETTINGS.playerNetworkTimeoutSecs,
      1,
      300,
    ),
  };
};

/** 仅校验代理相关字段；代理配置无效时应用无法按用户意图联网。 */
export const getNetworkProxyValidationError = (settings: NetworkSettings): string | null => {
  if (settings.proxyMode === 'pac_script' && !settings.proxyPacScript) {
    return 'PAC 脚本地址无效';
  }
  if (settings.proxyMode === 'fixed_servers' && !settings.proxyRules) {
    return '手动代理规则无效';
  }
  return null;
};

/** 仅校验安全 DNS 相关字段。 */
export const getNetworkSettingsDohError = (settings: NetworkSettings): string | null => {
  if (settings.dohProvider === 'custom' && !normalizeDohUrl(settings.dohCustomUrl)) {
    return '自定义 DoH 地址无效：仅支持 HTTPS 的 RFC 8484 地址，不支持明文 DNS';
  }
  return null;
};

export const getNetworkSettingsValidationError = (settings: NetworkSettings): string | null =>
  getNetworkProxyValidationError(settings) ?? getNetworkSettingsDohError(settings);

export const parseElectronResolvedProxy = (value: string): string[] => {
  const candidates: string[] = [];
  for (const rawEntry of value.split(';')) {
    const [rawKind, endpoint] = rawEntry.trim().split(/\s+/, 2);
    const kind = rawKind.toUpperCase();
    let candidate: string | undefined;
    if (kind === 'DIRECT') candidate = '';
    else if (kind === 'PROXY' && endpoint) candidate = `http://${endpoint}`;
    else if (kind === 'HTTPS' && endpoint) candidate = `https://${endpoint}`;
    else if ((kind === 'SOCKS' || kind === 'SOCKS4') && endpoint) {
      candidate = `socks4://${endpoint}`;
    } else if (kind === 'SOCKS5' && endpoint) {
      candidate = `socks5h://${endpoint}`;
    }
    if (candidate !== undefined && !candidates.includes(candidate)) candidates.push(candidate);
  }
  return candidates;
};
