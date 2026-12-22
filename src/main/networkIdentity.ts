import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';

const COMMAND_TIMEOUT_MS = 5_000;
const IDENTITY_TIMEOUT_MS = 8_000;

type CommandRunner = (file: string, args: readonly string[]) => Promise<string>;

export interface NetworkIdentityDependencies {
  platform?: string;
  runCommand?: CommandRunner;
  timeoutMs?: number;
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

let windowsWorker: ChildProcessWithoutNullStreams | null = null;
const windowsRequests: Array<{ resolve: (value: string) => void; reject: (error: Error) => void }> =
  [];

const stopWindowsWorker = (error: Error) => {
  const worker = windowsWorker;
  windowsWorker = null;
  worker?.kill();
  windowsRequests.splice(0).forEach((request) => request.reject(error));
};

process.once('exit', () => windowsWorker?.kill());

/** 常驻空闲 pwsh 仅复用脚本与系统模块，不缓存网络结果，避免每首歌冷启动数秒。 */
const runWindowsIdentityCommand = (): Promise<string> => {
  if (!windowsWorker) {
    const boundary = WINDOWS_NETWORK_IDENTITY_SCRIPT.lastIndexOf('\ntry {');
    const initialization = WINDOWS_NETWORK_IDENTITY_SCRIPT.slice(0, boundary);
    const query = WINDOWS_NETWORK_IDENTITY_SCRIPT.slice(boundary);
    const script = `${initialization}
while ($null -ne [Console]::ReadLine()) {
  & { ${query} } | ForEach-Object { [Console]::WriteLine($_) }
}`;
    const worker = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: 'pipe',
    });
    windowsWorker = worker;
    let buffer = '';
    worker.stdout.setEncoding('utf8');
    worker.stdout.on('data', (chunk: string) => {
      if (windowsWorker !== worker) return;
      buffer += chunk;
      if (buffer.length > 256 * 1024) {
        stopWindowsWorker(new Error('网络识别响应过大'));
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) windowsRequests.shift()?.resolve(line);
      }
    });
    worker.stderr.resume();
    const failed = () => {
      if (windowsWorker === worker) stopWindowsWorker(new Error('网络识别进程已退出'));
    };
    worker.on('error', failed);
    worker.on('exit', failed);
    worker.stdin.on('error', failed);
    // 空闲辅助进程不能阻止应用退出；查询本身的超时定时器保持在途请求存活。
    worker.unref();
    for (const stream of [worker.stdin, worker.stdout, worker.stderr]) {
      (stream as unknown as { unref?: () => void }).unref?.();
    }
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => stopWindowsWorker(new Error('网络识别超时')),
      COMMAND_TIMEOUT_MS,
    );
    windowsRequests.push({
      resolve: (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    });
    windowsWorker!.stdin.write('get\n');
  });
};

const runSystemCommand: CommandRunner = (file, args) => {
  if (file === 'pwsh') return runWindowsIdentityCommand();
  return new Promise((resolve, reject) => {
    // 不使用 shell；所有脚本固定，网卡名也只作为独立参数传递，不接收渲染进程输入。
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

// 使用系统网络签名而非受 Location 权限影响的 netsh/WLAN 文本；任何查询失败都返回 null。
// NLM 的网络 GUID 区分同一网卡连接的不同 Wi-Fi，且不因 DHCP 地址变化而改变。
export const WINDOWS_NETWORK_IDENTITY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
# GUID 不能通过 PowerShell 的 IDispatch 自动化返回，使用 .NET 类型化 COM 接口读取。
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("DCB00005-570F-4A9B-8D69-199FDBA5723B"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
interface EchoNetworkConnection {
  [return: MarshalAs(UnmanagedType.Interface)] object GetNetwork();
  bool IsConnectedToInternet { [return: MarshalAs(UnmanagedType.VariantBool)] get; }
  bool IsConnected { [return: MarshalAs(UnmanagedType.VariantBool)] get; }
  uint GetConnectivity();
  Guid GetConnectionId();
  Guid GetAdapterId();
}
[ComImport, Guid("DCB00002-570F-4A9B-8D69-199FDBA5723B"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
interface EchoNetwork {
  [return: MarshalAs(UnmanagedType.BStr)] string GetName();
  void SetName([MarshalAs(UnmanagedType.BStr)] string name);
  [return: MarshalAs(UnmanagedType.BStr)] string GetDescription();
  void SetDescription([MarshalAs(UnmanagedType.BStr)] string description);
  Guid GetNetworkId();
}
public static class EchoNetworkIds {
  public static string AdapterId(object connection) {
    return ((EchoNetworkConnection)connection).GetAdapterId().ToString();
  }
  public static string NetworkId(object network) {
    return ((EchoNetwork)network).GetNetworkId().ToString();
  }
}
'@
function Read-NetworkIdentity {
  $routes = @(Get-NetRoute -PolicyStore ActiveStore | Where-Object {
    $_.DestinationPrefix -eq '0.0.0.0/0' -or $_.DestinationPrefix -eq '::/0'
  })
  $candidates = @(
    foreach ($route in $routes) {
      $ip = Get-NetIPInterface -InterfaceIndex $route.InterfaceIndex -AddressFamily $route.AddressFamily
      $adapter = Get-NetAdapter -InterfaceIndex $route.InterfaceIndex -IncludeHidden
      if ($ip.ConnectionState -eq 'Connected' -and $adapter.Status -eq 'Up') {
        [PSCustomObject]@{
          Metric = [long]$route.RouteMetric + [long]$ip.InterfaceMetric
          Adapter = $adapter
        }
      }
    }
  )
  if ($candidates.Count -eq 0) { return $null }
  $best = @($candidates | Sort-Object Metric)[0]
  $interfaces = @($candidates | Where-Object { $_.Metric -eq $best.Metric } |
    ForEach-Object { $_.Adapter.ifIndex } | Sort-Object -Unique)
  if ($interfaces.Count -ne 1) { return $null }
  $adapter = $best.Adapter
  # 不把 VPN/虚拟网卡的默认路由错误归因到另一张物理网卡。
  if (-not $adapter.HardwareInterface) { return $null }
  $profiles = @(Get-NetConnectionProfile -InterfaceIndex $adapter.ifIndex)
  if ($profiles.Count -ne 1) { return $null }
  $adapterId = ([guid]$adapter.InterfaceGuid).ToString()
  # NLM 没有可靠的 ProgID，使用系统固定 CLSID，避免 pwsh 创建 COM 实例失败。
  $manager = [Activator]::CreateInstance([type]::GetTypeFromCLSID([guid]'DCB00C01-570F-4A9B-8D69-199FDBA5723B'))
  $networks = @(
    foreach ($connection in $manager.GetNetworkConnections()) {
      if ([EchoNetworkIds]::AdapterId($connection) -eq $adapterId -and $connection.IsConnected) {
        $network = $connection.GetNetwork()
        if ($network.IsConnected -and $network.GetName() -ceq $profiles[0].Name) {
          [EchoNetworkIds]::NetworkId($network)
        }
      }
    }
  ) | Sort-Object -Unique
  if (@($networks).Count -ne 1) { return $null }
  [PSCustomObject]@{
    adapterId = $adapterId
    networkKind = 'guid'
    networkId = @($networks)[0]
    connected = $true
  }
}
try {
  # 再读取一次签名，拒绝在路由或 Wi-Fi 切换过程中产生的混合快照。
  $first = Read-NetworkIdentity | ConvertTo-Json -Compress
  $second = Read-NetworkIdentity | ConvertTo-Json -Compress
  if ($first -and $first -ceq $second) { $first } else { 'null' }
} catch { 'null' }
`;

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

/** macOS 的 route get 直接查询内核出口，不能用列表里第一张 Wi-Fi 网卡替代实际默认接口。 */
export const parseMacDefaultInterface = (text: string | null): string | null => {
  if (!text || !/^\s*flags: <[^>]*\bUP\b[^>]*>/m.test(text)) return null;
  return /^\s*interface: ([\w.:-]+)\s*$/m.exec(text)?.[1] || null;
};

const readMacIdentity = async (run: CommandRunner): Promise<NetworkIdentitySnapshot | null> => {
  const [v4, v6, hardware] = await Promise.all([
    safeCommand(run, '/sbin/route', ['-n', 'get', 'default']),
    safeCommand(run, '/sbin/route', ['-n', 'get', '-inet6', 'default']),
    safeCommand(run, '/usr/sbin/networksetup', ['-listallhardwareports']),
  ]);
  const interfaces = new Set(
    [parseMacDefaultInterface(v4), parseMacDefaultInterface(v6)].filter(Boolean),
  );
  // 两个地址族出口不同时，macOS 的输出不能可靠比较综合 metric，宁可不识别。
  if (interfaces.size !== 1 || hardware === null) return null;
  const iface = [...interfaces][0]!;
  const port = hardware.split(/\r?\n\s*\r?\n/).find((block) => {
    return (
      /^Hardware Port: (?:Wi-Fi|AirPort)\s*$/m.test(block) &&
      /^Device: ([\w.:-]+)\s*$/m.exec(block)?.[1] === iface
    );
  });
  const mac = normalizeMac(port && /^Ethernet Address: ([\da-f:]+)\s*$/im.exec(port)?.[1]);
  if (!mac) return null;
  const wifi = await safeCommand(run, '/usr/sbin/networksetup', ['-getairportnetwork', iface]);
  const ssid = wifi && /^Current Wi-Fi Network: (.*)$/m.exec(wifi)?.[1];
  return usableNetworkName(ssid)
    ? { mac, networkKind: 'ssid', networkId: ssid, connected: true }
    : null;
};

/** 可注入系统命令用于测试；只合并正在执行的请求，结束后立即清除，不做时间缓存。 */
export const createNetworkIdentityGetter = (
  dependencies: NetworkIdentityDependencies = {},
): (() => Promise<string | null>) => {
  const platform = dependencies.platform ?? process.platform;
  const run = dependencies.runCommand ?? runSystemCommand;
  const timeoutMs = dependencies.timeoutMs ?? IDENTITY_TIMEOUT_MS;
  let inFlight: Promise<string | null> | null = null;
  const query = async (): Promise<string | null> => {
    if (platform === 'win32') {
      const text = await run('pwsh', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        WINDOWS_NETWORK_IDENTITY_SCRIPT,
      ]);
      return hashNetworkIdentity(platform, JSON.parse(text.trim().replace(/^\uFEFF/, '')));
    }
    if (platform !== 'linux' && platform !== 'darwin') return null;
    const read = platform === 'linux' ? readLinuxIdentity : readMacIdentity;
    // 多条系统命令之间可能切换 Wi-Fi；稳定的连续快照才可用于网络计分。
    const first = hashNetworkIdentity(platform, await read(run));
    if (!first) return null;
    const second = hashNetworkIdentity(platform, await read(run));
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
