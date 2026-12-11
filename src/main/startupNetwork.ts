import { net as electronNet } from 'electron';
import type { StartupNetworkStatus } from '../shared/app';
import { checkDohConnectivity } from './dohResolver';
import { getNetworkSettings } from './networkSettings';
import { probeTcpReachability } from './networkReachability';
import { probeKugouServiceReachability } from './serviceReachability';

/** 执行一次启动阶段网络联通检测；启动流程与「重试启动」共用同一套判定。 */
export const checkStartupNetwork = async (): Promise<StartupNetworkStatus> => {
  try {
    if (!electronNet.isOnline()) {
      return { status: 'offline' };
    }
    // 真实业务链路探测与 DoH 检测并行：代理会代理解析域名，DoH 被屏蔽不代表酷狗服务不可达。
    const serviceReachable = probeKugouServiceReachability();
    const result = await checkDohConnectivity();
    if (result.ok) return { status: 'ok' };
    if (await serviceReachable) return { status: 'ok' };
    if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/i.test(result.error ?? '')) {
      return { status: 'network-unreachable', error: result.error };
    }
    const settings = getNetworkSettings();
    // 直连模式下再做一次不依赖 DNS/DoH 的公网 TCP 探测；全失败更可能是整机/上游网络问题。
    if (settings.proxyMode === 'direct') {
      const reachable = await probeTcpReachability();
      if (!reachable) return { status: 'network-unreachable', error: result.error };
    }
    return { status: 'doh-unreachable', provider: settings.dohProvider, error: result.error };
  } catch (error) {
    // 检测本身异常时按网络不可达处理，启动页仍能给出可操作的强提示。
    return {
      status: 'network-unreachable',
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

let pendingStartupCheck: Promise<StartupNetworkStatus> | null = null;

/** 登记启动流程中并行执行的检测，供渲染层首次读取时复用，避免重复检测。 */
export const trackStartupNetworkCheck = (check: Promise<StartupNetworkStatus>): void => {
  pendingStartupCheck = check;
};

/**
 * 获取启动网络检测结果：首次读取复用启动流程中的在途检测，
 * 之后（例如用户点击「重试启动」）重新执行一次检测。
 */
export const getStartupNetworkStatus = async (): Promise<StartupNetworkStatus> => {
  const current = pendingStartupCheck;
  if (current) {
    pendingStartupCheck = null;
    return current;
  }
  return checkStartupNetwork();
};
