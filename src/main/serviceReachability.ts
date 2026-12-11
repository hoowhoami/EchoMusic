import { session } from 'electron';
import { KUGOU_API_SESSION_PARTITION } from './networkPolicy';

const KUGOU_SERVICE_PROBE_URL = 'https://gateway.kugou.com/';

/**
 * 通过真实业务网络会话探测酷狗服务是否可达。
 * 使用与酷狗 API 相同的 session，代理模式下由代理服务器解析域名，
 * 因此本地 DoH 被屏蔽不会影响这里的判断；任意 HTTP 响应都视为链路可用。
 */
export const probeKugouServiceReachability = async (timeoutMs = 5000): Promise<boolean> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await session
      .fromPartition(KUGOU_API_SESSION_PARTITION)
      .fetch(KUGOU_SERVICE_PROBE_URL, { method: 'HEAD', signal: controller.signal });
    return response.status > 0;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};
