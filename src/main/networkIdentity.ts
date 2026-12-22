import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type {
  NetworkIdentityPermissionState,
  NetworkIdentityPermissionStatus,
} from '../shared/domainAffinity';

const KNOWN_PERMISSION_STATUSES = new Set<NetworkIdentityPermissionStatus>([
  'not-required',
  'authorized',
  'not-determined',
  'denied',
  'restricted',
  'disabled',
  'unavailable',
]);

const normalizeNetworkIdentityPermissionStatus = (
  value: unknown,
): NetworkIdentityPermissionStatus =>
  typeof value === 'string' &&
  KNOWN_PERMISSION_STATUSES.has(value as NetworkIdentityPermissionStatus)
    ? (value as NetworkIdentityPermissionStatus)
    : 'unavailable';

const buildNetworkIdentityPermissionState = (
  status: NetworkIdentityPermissionStatus,
): NetworkIdentityPermissionState => {
  if (status === 'not-required' || status === 'authorized') {
    return { status, requiresPermission: false, canRequest: false, canOpenSettings: false };
  }
  if (status === 'not-determined') {
    return { status, requiresPermission: true, canRequest: true, canOpenSettings: true };
  }
  if (status === 'denied' || status === 'disabled' || status === 'restricted') {
    return { status, requiresPermission: true, canRequest: false, canOpenSettings: true };
  }
  return {
    status: 'unavailable',
    requiresPermission: true,
    canRequest: false,
    canOpenSettings: false,
  };
};

const COMMAND_TIMEOUT_MS = 5_000;
const IDENTITY_TIMEOUT_MS = 8_000;

/** macOS「系统设置 → 隐私与安全性 → 定位服务」直达 URL。 */
export const MAC_LOCATION_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices';

type CommandRunner = (file: string, args: readonly string[]) => Promise<string>;
export type WindowsIdentityReader = () => Promise<NetworkIdentitySnapshot | null>;
export type MacIdentityReader = () => Promise<NetworkIdentitySnapshot | null>;

export interface MacNetworkIdentityProvider {
  getIdentity: MacIdentityReader;
  getPermissionStatus: () => string;
  requestPermission: () => string;
}

export interface NetworkIdentityDependencies {
  platform?: string;
  runCommand?: CommandRunner;
  readWindowsIdentity?: WindowsIdentityReader;
  readMacIdentity?: MacIdentityReader;
  timeoutMs?: number;
}

export interface NetworkIdentityPermissionDependencies {
  platform?: string;
  getMacPermissionStatus?: () => string;
  requestMacPermission?: () => string;
  openSettingsUrl?: (url: string) => Promise<void>;
}

export interface NetworkIdentitySnapshot {
  adapterId?: string;
  mac?: string;
  networkKind: 'guid' | 'profile' | 'ssid';
  networkId: string;
  connected: boolean;
}

const normalizeGuid = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const guid = value.replace(/^\{(.*)\}$/, '$1').toLowerCase();
  return /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(guid) &&
    guid !== '00000000-0000-0000-0000-000000000000'
    ? guid
    : null;
};

const normalizeMac = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const mac = value.replace(/[:-]/g, '').toLowerCase();
  return /^[\da-f]{12}$/.test(mac) && mac !== '000000000000' && !(parseInt(mac.slice(0, 2), 16) & 1)
    ? mac
    : null;
};

const usableNetworkName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  !/^(?:unknown|<redacted>|--|\(null\))$/i.test(value.trim());

/** 只对稳定网卡与可靠网络签名的组合计分，不包含 DHCP 地址，也绝不退化成单独 MAC。 */
export const hashNetworkIdentity = (platform: string, value: unknown): string | null => {
  if (!['win32', 'linux', 'darwin'].includes(platform) || !value || typeof value !== 'object') {
    return null;
  }
  const snapshot = value as NetworkIdentitySnapshot;
  if (snapshot.connected !== true) return null;
  const adapterGuid = normalizeGuid(snapshot.adapterId);
  const mac = normalizeMac(snapshot.mac);
  if (!adapterGuid && !mac) return null;
  const network =
    snapshot.networkKind === 'guid'
      ? normalizeGuid(snapshot.networkId)
      : ['profile', 'ssid'].includes(snapshot.networkKind) && usableNetworkName(snapshot.networkId)
        ? snapshot.networkId
        : null;
  if (!network) return null;
  // 保留 SSID 的大小写和空格；JSON 分隔避免不同字段拼接产生碰撞，明文不离开主进程。
  return createHash('sha256')
    .update(
      JSON.stringify([
        'echo-network-v1',
        platform,
        adapterGuid ? `guid:${adapterGuid}` : `mac:${mac}`,
        snapshot.networkKind,
        network,
      ]),
    )
    .digest('hex');
};

type NativePlatformIdentityAddon = {
  getWindowsNetworkIdentity?: () => Promise<NetworkIdentitySnapshot | null>;
  getMacNetworkIdentity?: () => Promise<NetworkIdentitySnapshot | null>;
  getMacLocationPermissionStatus?: () => string;
  requestMacLocationPermission?: () => string;
};

let registeredWindowsIdentityReader: WindowsIdentityReader | null = null;
let registeredMacIdentityProvider: MacNetworkIdentityProvider | null = null;
let standalonePlatformAddon: NativePlatformIdentityAddon | null | undefined;

/** 由 Electron 主进程注册统一加载的 Windows 原生读取器，避免本模块直接耦合 electron 包。 */
export const registerWindowsNetworkIdentityReader = (
  reader: WindowsIdentityReader | null,
): void => {
  registeredWindowsIdentityReader = reader;
};

/** 由 Electron 主进程注册统一加载的 macOS 原生读取器与定位权限接口。 */
export const registerMacNetworkIdentityProvider = (
  provider: MacNetworkIdentityProvider | null,
): void => {
  registeredMacIdentityProvider = provider;
};

const loadStandalonePlatformAddon = (): NativePlatformIdentityAddon | null => {
  if (standalonePlatformAddon !== undefined) return standalonePlatformAddon;
  standalonePlatformAddon = null;
  if (process.platform !== 'win32' && process.platform !== 'darwin') return null;
  const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
  const candidates = [
    ...(typeof process.resourcesPath === 'string' && process.resourcesPath
      ? [join(process.resourcesPath, 'native/echo-platform-adaptor.node')]
      : []),
    join(process.cwd(), 'native/echo-platform-adaptor/echo-platform-adaptor.node'),
  ];
  for (const candidatePath of candidates) {
    try {
      const loaded = nodeRequire(candidatePath) as NativePlatformIdentityAddon;
      if (loaded && typeof loaded === 'object') {
        standalonePlatformAddon = loaded;
        return standalonePlatformAddon;
      }
    } catch {
      // 当前候选路径不存在或版本不匹配时继续尝试下一路径，全部失败后保守返回 null。
    }
  }
  return null;
};

/** Windows 仅走系统原生 IP Helper + NLM COM 接口，绝不启动脚本子进程。 */
const readWindowsNativeIdentity: WindowsIdentityReader = async () => {
  if (registeredWindowsIdentityReader) {
    return registeredWindowsIdentityReader();
  }
  const addon = loadStandalonePlatformAddon();
  if (typeof addon?.getWindowsNetworkIdentity !== 'function') return null;
  return addon.getWindowsNetworkIdentity();
};

/** macOS 仅走系统原生 SystemConfiguration + CoreWLAN + CoreLocation 接口，绝不拉起子进程。 */
const readMacNativeIdentity: MacIdentityReader = async () => {
  if (registeredMacIdentityProvider) {
    return registeredMacIdentityProvider.getIdentity();
  }
  const addon = loadStandalonePlatformAddon();
  if (typeof addon?.getMacNetworkIdentity !== 'function') return null;
  return addon.getMacNetworkIdentity();
};

const readMacNativePermissionStatus = (): string => {
  if (registeredMacIdentityProvider) {
    return registeredMacIdentityProvider.getPermissionStatus();
  }
  const addon = loadStandalonePlatformAddon();
  if (typeof addon?.getMacLocationPermissionStatus !== 'function') return 'unavailable';
  return addon.getMacLocationPermissionStatus();
};

const requestMacNativePermission = (): string => {
  if (registeredMacIdentityProvider) {
    return registeredMacIdentityProvider.requestPermission();
  }
  const addon = loadStandalonePlatformAddon();
  if (typeof addon?.requestMacLocationPermission !== 'function') return 'unavailable';
  return addon.requestMacLocationPermission();
};

const runSystemCommand: CommandRunner = (file, args) => {
  return new Promise((resolve, reject) => {
    // 不使用 shell；所有命令固定，网卡名也只作为独立参数传递，不接收渲染进程输入。
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
};

const safeCommand = async (
  run: CommandRunner,
  file: string,
  args: readonly string[],
): Promise<string | null> => {
  try {
    return await run(file, args);
  } catch {
    return null;
  }
};

const jsonArray = (text: string | null): Record<string, unknown>[] => {
  if (text === null) return [];
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value) || value.some((item) => !item || typeof item !== 'object')) {
    throw new Error('无效的网络路由数据');
  }
  return value;
};

/** Linux 按实际默认路由 metric 选活动接口；等价多路径无法确定出口时保守放弃。 */
export const selectLinuxDefaultInterface = (
  routes: Record<string, unknown>[],
  links: Record<string, unknown>[],
): string | null => {
  const candidates = routes
    .filter((route) => {
      if (route.dst !== 'default' || (route.type && route.type !== 'unicast')) return false;
      if (Array.isArray(route.flags) && route.flags.includes('linkdown')) return false;
      if (Array.isArray(route.nexthops)) return true;
      const link = links.find((item) => item.ifname === route.dev);
      return (
        link &&
        Array.isArray(link.flags) &&
        link.flags.includes('UP') &&
        link.flags.includes('LOWER_UP') &&
        !link.flags.includes('LOOPBACK')
      );
    })
    .map((route) => ({ route, metric: route.metric === undefined ? 0 : Number(route.metric) }))
    .filter(({ metric }) => Number.isFinite(metric) && metric >= 0)
    .sort((a, b) => a.metric - b.metric);
  if (!candidates.length) return null;
  const best = candidates.filter((item) => item.metric === candidates[0].metric);
  if (best.some(({ route }) => Array.isArray(route.nexthops))) return null;
  const interfaces = new Set(best.map(({ route }) => route.dev));
  const selected = best[0].route.dev;
  return interfaces.size === 1 && typeof selected === 'string' && /^[\w.:-]+$/.test(selected)
    ? selected
    : null;
};

/** nmcli 的转义只用于字段分隔，不能直接 split(':')，否则含冒号的 SSID 会被截断。 */
export const splitNmcliFields = (line: string): string[] => {
  const fields = [''];
  let escaped = false;
  for (const char of line) {
    if (escaped) {
      fields[fields.length - 1] += char;
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === ':') {
      fields.push('');
    } else {
      fields[fields.length - 1] += char;
    }
  }
  if (escaped) fields[fields.length - 1] += '\\';
  return fields;
};

const readLinuxIdentity = async (run: CommandRunner): Promise<NetworkIdentitySnapshot | null> => {
  const [v4, v6, linkText] = await Promise.all([
    safeCommand(run, 'ip', ['-j', '-4', 'route', 'show', 'default']),
    safeCommand(run, 'ip', ['-j', '-6', 'route', 'show', 'default']),
    safeCommand(run, 'ip', ['-j', 'link', 'show']),
  ]);
  // ip 查询失败不同于没有该地址族的路由（后者是 []），不能忽略潜在的实际出口。
  if (v4 === null || v6 === null || linkText === null) return null;
  const links = jsonArray(linkText);
  const iface = selectLinuxDefaultInterface([...jsonArray(v4), ...jsonArray(v6)], links);
  if (!iface) return null;
  const link = links.find((item) => item.ifname === iface);
  const mac = normalizeMac(link?.permaddr) || normalizeMac(link?.address);
  if (!mac) return null;
  const wifi = await safeCommand(run, 'nmcli', [
    '-t',
    '--escape',
    'yes',
    '-f',
    'IN-USE,SSID',
    'device',
    'wifi',
    'list',
    'ifname',
    iface,
    '--rescan',
    'no',
  ]);
  if (wifi !== null) {
    const active = wifi
      .split(/\r?\n/)
      .map(splitNmcliFields)
      .filter((fields) => fields[0] === '*');
    if (active.length !== 1 || active[0].length !== 2 || !usableNetworkName(active[0][1])) {
      return null;
    }
    return { mac, networkKind: 'ssid', networkId: active[0][1], connected: true };
  }
  // 无 NetworkManager 的系统使用 iw；有工具但权限不足/未连接时，不用 MAC 或网关地址降级。
  const wireless = await safeCommand(run, 'iw', ['dev', iface, 'link']);
  if (!wireless || !/^Connected to [\da-f:]{17} /im.test(wireless)) return null;
  const ssid = /^\s*SSID: (.*)$/m.exec(wireless)?.[1];
  return usableNetworkName(ssid)
    ? { mac, networkKind: 'ssid', networkId: ssid, connected: true }
    : null;
};

/** 平台网络识别权限检查、请求与系统设置跳转控制器；仅 macOS 需要定位权限。 */
export const createNetworkIdentityPermissionController = (
  dependencies: NetworkIdentityPermissionDependencies = {},
) => {
  const platform = dependencies.platform ?? process.platform;
  const readStatus = dependencies.getMacPermissionStatus ?? readMacNativePermissionStatus;
  const requestStatus = dependencies.requestMacPermission ?? requestMacNativePermission;
  const openSettingsUrl = dependencies.openSettingsUrl;

  const toState = (raw: unknown): NetworkIdentityPermissionState => {
    const normalized: NetworkIdentityPermissionStatus =
      normalizeNetworkIdentityPermissionStatus(raw);
    return buildNetworkIdentityPermissionState(normalized);
  };

  return {
    getPermissionState(): NetworkIdentityPermissionState {
      if (platform !== 'darwin') {
        return buildNetworkIdentityPermissionState('not-required');
      }
      try {
        return toState(readStatus());
      } catch {
        return buildNetworkIdentityPermissionState('unavailable');
      }
    },
    requestPermission(): NetworkIdentityPermissionState {
      if (platform !== 'darwin') {
        return buildNetworkIdentityPermissionState('not-required');
      }
      try {
        return toState(requestStatus());
      } catch {
        return buildNetworkIdentityPermissionState('unavailable');
      }
    },
    async openPermissionSettings(): Promise<boolean> {
      if (platform !== 'darwin' || !openSettingsUrl) return false;
      try {
        await openSettingsUrl(MAC_LOCATION_SETTINGS_URL);
        return true;
      } catch {
        return false;
      }
    },
  };
};

const defaultPermissionController = createNetworkIdentityPermissionController();

export const getNetworkIdentityPermissionState = (): NetworkIdentityPermissionState =>
  defaultPermissionController.getPermissionState();

export const requestNetworkIdentityPermission = (): NetworkIdentityPermissionState =>
  defaultPermissionController.requestPermission();

/** 可注入原生读取器或系统命令用于测试；只合并正在执行的请求，结束后立即清除，不做时间缓存。 */
export const createNetworkIdentityGetter = (
  dependencies: NetworkIdentityDependencies = {},
): (() => Promise<string | null>) => {
  const platform = dependencies.platform ?? process.platform;
  const run = dependencies.runCommand ?? runSystemCommand;
  const readWindows = dependencies.readWindowsIdentity ?? readWindowsNativeIdentity;
  const readMac = dependencies.readMacIdentity ?? readMacNativeIdentity;
  const timeoutMs = dependencies.timeoutMs ?? IDENTITY_TIMEOUT_MS;
  let inFlight: Promise<string | null> | null = null;
  const query = async (): Promise<string | null> => {
    if (platform === 'win32') {
      // Windows 原生模块内部已做连续双次快照比对，直接校验并哈希。
      return hashNetworkIdentity(platform, await readWindows());
    }
    if (platform === 'darwin') {
      // macOS 原生模块内部已做定位权限校验与连续双次快照比对，绝不拉起子进程。
      return hashNetworkIdentity(platform, await readMac());
    }
    if (platform !== 'linux') return null;
    // 多条系统命令之间可能切换 Wi-Fi；稳定的连续快照才可用于网络计分。
    const first = hashNetworkIdentity(platform, await readLinuxIdentity(run));
    if (!first) return null;
    const second = hashNetworkIdentity(platform, await readLinuxIdentity(run));
    return first === second ? first : null;
  };
  return () => {
    if (inFlight) return inFlight;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const pending = Promise.race([query(), deadline])
      .catch(() => null)
      .finally(() => clearTimeout(timer));
    inFlight = pending;
    void pending.then(() => {
      if (inFlight === pending) inFlight = null;
    });
    return pending;
  };
};

export const getCurrentNetworkIdentity: () => Promise<string | null> =
  createNetworkIdentityGetter();
