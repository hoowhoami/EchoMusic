import { session } from 'electron';
import { parseElectronResolvedProxy } from '../shared/network';
import { KUGOU_API_SESSION_PARTITION } from './networkPolicy';

const KUGOU_SERVICE_PROBE_URL = 'https://gateway.kugou.com/';

export interface KugouServiceProbeResult {
  reachable: boolean;
  /** 链路不可达时的底层错误，供启动检测归类。 */
  error?: string;
}

/**
 * 通过真实业务网络会话探测酷狗服务是否可达。
 * 使用与酷狗 API 相同的 session，代理模式下由代理服务器解析域名，
 * 因此本地 DoH 被屏蔽不会影响这里的判断；任意 HTTP 响应都视为链路可用。
 */
export const probeKugouServiceReachability = async (
  timeoutMs = 5000,
): Promise<KugouServiceProbeResult> => {
  const controller = new AbortController();
  // 显式传入超时原因，避免默认 AbortError 文案「This operation was aborted」掩盖真实超时
  const timer = setTimeout(() => controller.abort(new Error('业务链路连接超时')), timeoutMs);
  try {
    const response = await session
      .fromPartition(KUGOU_API_SESSION_PARTITION)
      .fetch(KUGOU_SERVICE_PROBE_URL, { method: 'HEAD', signal: controller.signal });
    return { reachable: response.status > 0 };
  } catch (error) {
    return { reachable: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
};

// PAC 脚本下载缓慢时代理规则解析可能长时间不返回，启动检测不能无限等待
const PROXY_RESOLVE_TIMEOUT_MS = 5000;

/**
 * 解析酷狗网关地址实际使用的代理候选，顺序与 Chromium 回退顺序一致；空串表示直连。
 * PAC 下载失败或解析超时会抛出，由调用方归类为代理配置问题。
 */
export const resolveKugouServiceProxyRoute = async (
  timeoutMs = PROXY_RESOLVE_TIMEOUT_MS,
): Promise<string[]> => {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('获取代理规则超时')), timeoutMs);
  });
  try {
    // resolveProxy 本身无法取消，超时后只是放弃等待
    const resolved = await Promise.race([
      session.fromPartition(KUGOU_API_SESSION_PARTITION).resolveProxy(KUGOU_SERVICE_PROBE_URL),
      timeoutPromise,
    ]);
    return parseElectronResolvedProxy(resolved);
  } finally {
    if (timer) clearTimeout(timer);
  }
};
