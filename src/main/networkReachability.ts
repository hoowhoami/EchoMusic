import net from 'node:net';

export interface TcpProbeTarget {
  host: string;
  port: number;
}

/**
 * 不依赖 DNS/DoH 的公网 TCP 连通性探测。
 * 用于区分「整机/上游网络不可达」与「只有 DoH 服务故障」：
 * 这里直接连接已知公网 IP，不经过系统 DNS，也不会触发 DoH。
 */
const DEFAULT_TARGETS: TcpProbeTarget[] = [
  { host: '223.5.5.5', port: 443 },
  { host: '1.1.1.1', port: 443 },
];

const probeOne = (target: TcpProbeTarget, timeoutMs: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: target.host, port: target.port });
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
  timeoutMs = 1500,
): Promise<boolean> => {
  if (targets.length === 0) return false;
  const results = await Promise.all(targets.map((target) => probeOne(target, timeoutMs)));
  return results.some(Boolean);
};
