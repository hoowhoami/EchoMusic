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
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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

/**
 * 解析酷狗网关地址实际使用的代理候选，顺序与 Chromium 回退顺序一致；空串表示直连。
 * PAC 下载失败等情况会抛出，由调用方归类为代理配置问题。
 */
export const resolveKugouServiceProxyRoute = async (): Promise<string[]> => {
  const resolved = await session
    .fromPartition(KUGOU_API_SESSION_PARTITION)
    .resolveProxy(KUGOU_SERVICE_PROBE_URL);
  return parseElectronResolvedProxy(resolved);
};
