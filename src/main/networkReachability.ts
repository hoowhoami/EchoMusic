import net, { type LookupFunction } from 'node:net';

export interface TcpProbeTarget {
  host: string;
  port: number;
}

/**
 * 不依赖 DNS/DoH 的公网 TCP 连通性探测。
 * 用于区分「整机/上游网络不可达」与「只有 DoH 服务故障」：
 * 这里直接连接已知公网 IP，不经过系统 DNS，也不会触发 DoH。
 * 目标分散在不同服务商和端口，避免恰好与某个 DoH 服务商的地址重合而误判：
 * - 223.5.5.5:443 —— 阿里云公共 DNS（AliDNS）
 * - 119.29.29.29:80 —— 腾讯云公共 DNS（DNSPod）
 * - 182.254.116.117:80 —— 企业微信 HTTPDNS
 */
const DEFAULT_TARGETS: TcpProbeTarget[] = [
  { host: '223.5.5.5', port: 443 },
  { host: '119.29.29.29', port: 80 },
  { host: '182.254.116.117', port: 80 },
];

const DEFAULT_PROBE_TIMEOUT_MS = 1500;

const probeOne = (
  target: TcpProbeTarget,
  timeoutMs: number,
  lookup?: LookupFunction,
): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({
      host: target.host,
      port: target.port,
      ...(lookup ? { lookup } : {}),
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reachable);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });

/** 任意一个目标 TCP 可连接即认为外部网络可达；全部失败才判定网络不可达。 */
export const probeTcpReachability = async (
  targets: TcpProbeTarget[] = DEFAULT_TARGETS,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<boolean> => {
  if (targets.length === 0) return false;
  const results = await Promise.all(targets.map((target) => probeOne(target, timeoutMs)));
  return results.some(Boolean);
};

/** 把 Electron 返回的代理候选（如 http://127.0.0.1:7890、socks5h://host:1080）转成 TCP 探测目标。 */
export const toProxyProbeTarget = (proxyUrl: string): TcpProbeTarget | null => {
  try {
    const parsed = new URL(proxyUrl);
    const defaultPort =
      parsed.protocol === 'https:' ? 443 : parsed.protocol.startsWith('socks') ? 1080 : 80;
    const port = parsed.port ? Number(parsed.port) : defaultPort;
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  } catch {
    return null;
  }
};

/** 代理候选的主机是否全部为 IP 字面量；只有这种候选的端点探测不依赖域名解析。 */
export const areProxyEndpointsIpLiteral = (proxies: string[]): boolean =>
  proxies.length > 0 &&
  proxies.every((proxy) => {
    const target = toProxyProbeTarget(proxy);
    return target !== null && net.isIP(target.host) !== 0;
  });

/**
 * 探测代理服务器是否接受 TCP 连接；任一候选可连接即视为可达。
 * 代理主机是域名时通过 `lookup` 解析，与应用的 DoH 策略保持一致。
 */
export const probeProxyEndpointReachability = async (
  proxies: string[],
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  lookup?: LookupFunction,
): Promise<boolean> => {
  const targets = proxies
    .map((proxy) => toProxyProbeTarget(proxy))
    .filter((target): target is TcpProbeTarget => target !== null);
  if (targets.length === 0) return false;
  const results = await Promise.all(targets.map((target) => probeOne(target, timeoutMs, lookup)));
  return results.some(Boolean);
};
