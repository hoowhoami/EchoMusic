import { net as electronNet } from 'electron';
import type { StartupNetworkStatus } from '../shared/app';
import { checkDohConnectivity, isDohEnabled } from './dohResolver';
import { getEffectiveNetworkSettings, getStartupDohFallback } from './networkSettings';
import {
  areProxyEndpointsIpLiteral,
  probeProxyEndpointReachability,
  probeTcpReachability,
} from './networkReachability';
import {
  probeKugouServiceReachability,
  resolveKugouServiceProxyRoute,
  type KugouServiceProbeResult,
} from './serviceReachability';

// 启动瞬间常伴随网卡切换（Wi-Fi 关联、VPN 拨号）与冷启动链路预热；网络变化类及超时类瞬时错误等待后重测一次再下结论。
const NETWORK_CHANGED_RETRY_DELAY_MS = 1000;
const PROXY_ENDPOINT_PROBE_TIMEOUT_MS = 1500;

let networkChangedRetryDelayMs = NETWORK_CHANGED_RETRY_DELAY_MS;

/** 仅供测试缩短重测等待；生产环境保持默认 1000ms。 */
export const setStartupNetworkRetryDelayForTesting = (delayMs: number): void => {
  networkChangedRetryDelayMs = delayMs;
};

const isNetworkChangedError = (error?: string): boolean => /ERR_NETWORK_CHANGED/i.test(error ?? '');

/**
 * 冷启动初期网络栈、路由或 DNS 尚未就绪时，探测常表现为超时中止、连接被重置或域名暂时解析失败，
 * 而非明确的 ERR_NETWORK_CHANGED；这类瞬时错误重测一次即可避开启动早期的假断网。
 */
const isTransientProbeError = (error?: string): boolean =>
  isNetworkChangedError(error) ||
  /aborted|超时|ERR_TIMED_OUT|ETIMEDOUT|ERR_CONNECTION_RESET|ERR_NAME_NOT_RESOLVED|ENOTFOUND/i.test(
    error ?? '',
  );

/** 真实业务链路探测与 DoH 检测并行：代理会代理解析域名，DoH 被屏蔽不代表酷狗服务不可达。 */
const runProbes = async () => {
  const service = probeKugouServiceReachability();
  // 未启用 DoH 时没有可检测的对象，网络是否可用完全由业务链路决定
  const result = isDohEnabled() ? await checkDohConnectivity() : { ok: false };
  return { result, service };
};

/**
 * 探测均已失败后的故障归类。`error` 取最终判定所依据的底层错误：
 * 启用 DoH 时是 DoH 探测的错误，未启用时是业务链路的错误。
 */
const classifyFailure = async (
  error: string | undefined,
  dohEnabled: boolean,
): Promise<StartupNetworkStatus> => {
  if (/ERR_INTERNET_DISCONNECTED/i.test(error ?? '') || isNetworkChangedError(error)) {
    return { status: 'network-unreachable', error };
  }
  // 启动时 DoH 配置可能被临时回退到默认服务商，提示必须描述本次运行实际生效的设置
  const settings = getEffectiveNetworkSettings();
  // 代理模式下两路探测都失败时，问题在代理链路而不是 DoH；
  // 网关地址被规则绕行（实际为直连）时仍按直连判断。
  if (settings.proxyMode !== 'direct') {
    const route = await resolveKugouServiceProxyRoute().catch(() => null);
    if (route === null) return { status: 'proxy-unreachable', detail: 'config', error };
    const proxies = route.filter(Boolean);
    // 代理地址为域名时，应用对它的解析同样依赖 DoH。走到这里说明 DoH 已不可用，应用连不上
    // 该代理的根因是域名解析而不是代理服务器；此时端点探测同样解析不了，会把安全 DNS
    // 故障误报成代理未启动，因此只在代理地址全部为 IP 时探测端点。
    if (proxies.length > 0 && (!dohEnabled || areProxyEndpointsIpLiteral(proxies))) {
      const endpointReachable = await probeProxyEndpointReachability(
        proxies,
        PROXY_ENDPOINT_PROBE_TIMEOUT_MS,
      );
      return {
        status: 'proxy-unreachable',
        detail: endpointReachable ? 'upstream' : 'endpoint',
        error,
      };
    }
  }
  // 直连模式下再做一次不依赖 DNS/DoH 的公网 TCP 探测；全失败更可能是整机/上游网络问题。
  const reachable = await probeTcpReachability();
  // 未启用 DoH 时业务不可达但公网可达，同样按网络异常提示，避免引导用户调整未启用的安全 DNS。
  if (dohEnabled && reachable) {
    return { status: 'doh-unreachable', provider: settings.dohProvider, error };
  }
  return { status: 'network-unreachable', error };
};

/** 执行一次启动阶段网络联通检测；启动流程与「重试启动」共用同一套判定。 */
export const checkStartupNetwork = async (): Promise<StartupNetworkStatus> => {
  try {
    if (!electronNet.isOnline()) {
      return { status: 'offline' };
    }
    const dohEnabled = isDohEnabled();
    let probes = await runProbes();
    let retried = false;
    for (;;) {
      if (dohEnabled && probes.result.ok) return { status: 'ok' };
      const serviceResult: KugouServiceProbeResult = await probes.service;
      const error = dohEnabled ? probes.result.error : serviceResult.error;
      // 网络变化或冷启动超时类瞬时错误等待后重测一次再下结论。
      if (!retried && !serviceResult.reachable && isTransientProbeError(error)) {
        retried = true;
        await new Promise((resolve) => setTimeout(resolve, networkChangedRetryDelayMs));
        probes = await runProbes();
        continue;
      }
      if (serviceResult.reachable) return { status: 'ok' };
      return await classifyFailure(error, dohEnabled);
    }
  } catch (error) {
    // 检测本身异常时按网络不可达处理，启动页仍能给出可操作的强提示。
    return {
      status: 'network-unreachable',
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * 网络本身可用时，若启动阶段发生过 DoH 配置回退，改为提示用户修正；
 * 断网、网络不可达等更严重的问题优先展示。
 */
const withStartupNotice = (result: StartupNetworkStatus): StartupNetworkStatus => {
  if (result.status !== 'ok') return result;
  const fallback = getStartupDohFallback();
  if (!fallback) return result;
  return { status: 'doh-fallback', ...fallback };
};

// 检测结果在完成后这段时间内仍可直接复用；超过后视为过时，改为重新检测
const STARTUP_CHECK_FRESH_MS = 10_000;

interface TrackedStartupCheck {
  promise: Promise<StartupNetworkStatus>;
  // 检测结束的时间戳；检测仍在进行中时为 null
  completedAt: number | null;
}

let trackedStartupCheck: TrackedStartupCheck | null = null;

/** 登记启动流程中并行执行的检测，供渲染层首次读取时复用，避免重复检测。 */
export const trackStartupNetworkCheck = (check: Promise<StartupNetworkStatus>): void => {
  const tracked: TrackedStartupCheck = { promise: check, completedAt: null };
  trackedStartupCheck = tracked;
  const markCompleted = () => {
    if (trackedStartupCheck === tracked) tracked.completedAt = Date.now();
  };
  void check.then(markCompleted, markCompleted);
};

/**
 * 获取启动网络检测结果：首次读取时，启动流程中的检测若仍在进行或刚结束不久，则直接复用；
 * 否则（例如接口服务启动失败，用户很久之后才点击「重试启动」）重新检测，避免沿用过时的结论。
 */
export const getStartupNetworkStatus = async (): Promise<StartupNetworkStatus> => {
  const tracked = trackedStartupCheck;
  // 登记的检测只被读取一次
  trackedStartupCheck = null;
  const isFresh =
    tracked !== null &&
    (tracked.completedAt === null || Date.now() - tracked.completedAt <= STARTUP_CHECK_FRESH_MS);
  if (isFresh) return tracked.promise.then(withStartupNotice);
  return withStartupNotice(await checkStartupNetwork());
};
