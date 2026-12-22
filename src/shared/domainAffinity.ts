export type NetworkIdentityPermissionStatus =
  | 'not-required'
  | 'authorized'
  | 'not-determined'
  | 'denied'
  | 'restricted'
  | 'disabled'
  | 'unavailable';

export interface NetworkIdentityPermissionState {
  status: NetworkIdentityPermissionStatus;
  /** 是否需要先完成系统权限授权，才能在当前平台正常识别 Wi-Fi。 */
  requiresPermission: boolean;
  /** 是否可通过原生系统弹窗主动请求权限（如 macOS 尚未决定时）。 */
  canRequest: boolean;
  /** 是否支持直接打开系统隐私设置页引导用户手动开启。 */
  canOpenSettings: boolean;
}

const KNOWN_PERMISSION_STATUSES = new Set<NetworkIdentityPermissionStatus>([
  'not-required',
  'authorized',
  'not-determined',
  'denied',
  'restricted',
  'disabled',
  'unavailable',
]);

export const normalizeNetworkIdentityPermissionStatus = (
  value: unknown,
): NetworkIdentityPermissionStatus =>
  typeof value === 'string' &&
  KNOWN_PERMISSION_STATUSES.has(value as NetworkIdentityPermissionStatus)
    ? (value as NetworkIdentityPermissionStatus)
    : 'unavailable';

export const buildNetworkIdentityPermissionState = (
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

export interface DomainAffinityContext {
  /** 取址时确认的网络身份；若起播预算内尚未返回则先置 null，由在途查询异步补全。 */
  networkKey: string | null;
  /** 只允许 API 原始候选计分，插件替换的地址不参与。 */
  urls: string[];
  /** 随引擎运行时会话恢复，刷新主窗口不能为同一次起播重复计分。 */
  successfulPlaybackKeys?: string[];
  /** 同一次加载的错误事件与 Promise 拒绝只能记录一次失败。 */
  failedPlaybackKeys?: string[];
  /** 起播预算超时后仍在途的初始网络识别标识（仅当前进程有效，刷新后不误计）。 */
  pendingNetworkId?: number;
}

export type DomainAffinityContextUpdater = (
  previous: DomainAffinityContext,
  next: DomainAffinityContext,
) => void;

export type DomainAffinityPendingNetworkResolver = (
  pendingNetworkId: number,
) => Promise<string | null>;

export interface DomainAffinityRecorderOptions {
  resolvePendingNetworkKey?: DomainAffinityPendingNetworkResolver;
  onContextChange?: DomainAffinityContextUpdater;
}

export type DomainAffinityScores = Record<string, Record<string, number>>;

export interface DomainAffinityScoreEntry {
  networkKey: string;
  domain: string;
  score: number;
  failures: number;
  willDeduct: boolean;
}

/** 列表展示始终高分在前，保留不同网络的独立记录，不受播放排序阈值影响。 */
export const getDomainAffinityScoreEntries = (
  networks: DomainAffinityScores,
  failureCounts: DomainAffinityScores,
): DomainAffinityScoreEntry[] => {
  const entries: DomainAffinityScoreEntry[] = [];
  const networkKeys = new Set([...Object.keys(networks), ...Object.keys(failureCounts)]);
  for (const networkKey of networkKeys) {
    const scores = networks[networkKey] ?? {};
    const counts = failureCounts[networkKey] ?? {};
    for (const domain of new Set([...Object.keys(scores), ...Object.keys(counts)])) {
      const failures = readScore(counts[domain]);
      entries.push({
        networkKey,
        domain,
        score: readScore(scores[domain]),
        failures,
        willDeduct: failures > 0,
      });
    }
  }
  return entries.sort(
    (left, right) =>
      right.score - left.score ||
      left.domain.localeCompare(right.domain) ||
      left.networkKey.localeCompare(right.networkKey),
  );
};

export type DomainAffinityFailureRecorder = (
  context: DomainAffinityContext | null | undefined,
  url: string,
  playbackKey: string,
  error: unknown,
) => Promise<void>;

/** 网络与域名首次连续失败只登记，后续失败逐次扣一分，成功后重新开始计数。 */
export const applyDomainAffinityFailure = (score: unknown, failures: unknown) => {
  const currentScore = readScore(score);
  const currentFailures = readScore(failures);
  return {
    score: Math.max(0, currentScore - (currentFailures > 0 ? 1 : 0)),
    failures: Math.min(Number.MAX_SAFE_INTEGER, currentFailures + 1),
  };
};

export const parseDomainAffinityUrl = (value: string) => {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (!url.hostname.includes('.') || /^[\d.]+$/.test(url.hostname)) return null;
    // 使用原始后缀，不能归一化路径、查询参数顺序或转义字符后再比较。
    const match = value.match(/^https?:\/\/[^/?#]+(.*)$/i);
    return match ? { domain: url.hostname.toLowerCase(), suffix: match[1] } : null;
  } catch {
    return null;
  }
};

const readScore = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;

/** 同一网络下所有域名累计分数严格超过该阈值后才按高分域名重排，避免少量样本影响起播。 */
export const DOMAIN_AFFINITY_RANK_THRESHOLD = 20;

export const rankDomainAffinityUrls = (
  urls: string[],
  scores: Record<string, number> | undefined,
): string[] => {
  if (
    !scores ||
    Object.values(scores).reduce((sum, value) => sum + readScore(value), 0) <=
      DOMAIN_AFFINITY_RANK_THRESHOLD
  )
    return [...urls];
  const parsed = urls.map(parseDomainAffinityUrl);
  const suffix = parsed[0]?.suffix;
  // 不同文件、签名或查询参数的候选维持原顺序，绝不拼接或改写播放地址。
  if (suffix === undefined || parsed.some((item) => !item || item.suffix !== suffix))
    return [...urls];
  return urls
    .map((url, index) => ({ url, index, score: readScore(scores[parsed[index]!.domain]) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((item) => item.url);
};

/** 只归因真正的音源失败，取消、设备、DSP 与定位操作不应惩罚 CDN。 */
export const isDomainAffinityPlaybackFailure = (error: unknown): boolean => {
  const value = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const code = typeof value.errorCode === 'string' ? value.errorCode : '';
  const message = typeof error === 'string' ? error : String(value.message ?? '');
  if (code && !['network', 'decode', 'cache'].includes(code)) return false;
  if (
    /abort|supersed|cancel|stale|output|device|dsp|filter|seek|source switch (?:timed out|preparation unavailable|preparation timed out)|active decoder stopped/i.test(
      message,
    )
  )
    return false;
  return !!code || !!message.trim();
};

const trackObservedKey = (observed: Set<string>, key: string) => {
  observed.add(key);
  if (observed.size > 512) observed.delete(observed.values().next().value!);
};

const buildNextContext = (
  context: DomainAffinityContext,
  networkKey: string,
  patch: Pick<DomainAffinityContext, 'successfulPlaybackKeys' | 'failedPlaybackKeys'>,
): DomainAffinityContext => {
  const successfulPlaybackKeys = patch.successfulPlaybackKeys ?? context.successfulPlaybackKeys;
  const failedPlaybackKeys = patch.failedPlaybackKeys ?? context.failedPlaybackKeys;
  return {
    networkKey,
    urls: [...context.urls],
    ...(successfulPlaybackKeys?.length
      ? { successfulPlaybackKeys: [...successfulPlaybackKeys] }
      : {}),
    ...(failedPlaybackKeys?.length ? { failedPlaybackKeys: [...failedPlaybackKeys] } : {}),
  };
};

/** 每次实际加载的地址只计一次；暂停、恢复、重复进度事件不能刷分。 */
export const createDomainAffinitySuccessRecorder = (
  getNetworkKey: () => Promise<string | null>,
  addScore: (networkKey: string, domain: string) => void,
  options?: DomainAffinityRecorderOptions,
) => {
  const observed = new Set<string>();
  return async (
    context: DomainAffinityContext | null | undefined,
    url: string,
    playbackKey: string,
  ): Promise<void> => {
    if (!context || !playbackKey || !context.urls.includes(url)) return;
    const parsed = parseDomainAffinityUrl(url);
    if (!parsed) return;
    let initialNetworkKey = context.networkKey;
    if (!initialNetworkKey) {
      if (typeof context.pendingNetworkId !== 'number' || !options?.resolvePendingNetworkKey) {
        return;
      }
      const pendingKey = JSON.stringify(['pending', context.pendingNetworkId, playbackKey, url]);
      if (observed.has(pendingKey)) return;
      trackObservedKey(observed, pendingKey);
      try {
        initialNetworkKey = await options.resolvePendingNetworkKey(context.pendingNetworkId);
      } catch {
        return;
      }
      if (!initialNetworkKey) return;
    }
    const key = JSON.stringify([initialNetworkKey, playbackKey, url]);
    if (observed.has(key) || context.successfulPlaybackKeys?.includes(key)) return;
    trackObservedKey(observed, key);
    try {
      // 网络在取地址与起播之间发生变化时，不把旧源的结果写到任意一个网络。
      if ((await getNetworkKey()) !== initialNetworkKey) return;
      if (context.successfulPlaybackKeys?.includes(key)) return;
      addScore(initialNetworkKey, parsed.domain);
      const nextKeys = [...(context.successfulPlaybackKeys ?? []), key];
      context.networkKey = initialNetworkKey;
      delete context.pendingNetworkId;
      context.successfulPlaybackKeys = nextKeys;
      options?.onContextChange?.(
        context,
        buildNextContext(context, initialNetworkKey, { successfulPlaybackKeys: nextKeys }),
      );
    } catch {
      // 无法确认当前网络时跳过计分，不影响播放。
    }
  };
};

/** 失败去重在首个 await 前登记，避免原生错误与加载拒绝并发重复扣分。 */
export const createDomainAffinityFailureRecorder = (
  getNetworkKey: () => Promise<string | null>,
  recordFailure: (networkKey: string, domain: string) => void,
  options?: DomainAffinityRecorderOptions,
): DomainAffinityFailureRecorder => {
  const observed = new Set<string>();
  return async (context, url, playbackKey, error) => {
    if (
      !context ||
      !playbackKey ||
      !context.urls.includes(url) ||
      !isDomainAffinityPlaybackFailure(error)
    )
      return;
    const parsed = parseDomainAffinityUrl(url);
    if (!parsed) return;
    let initialNetworkKey = context.networkKey;
    if (!initialNetworkKey) {
      if (typeof context.pendingNetworkId !== 'number' || !options?.resolvePendingNetworkKey) {
        return;
      }
      const pendingKey = JSON.stringify(['pending', context.pendingNetworkId, playbackKey, url]);
      if (observed.has(pendingKey)) return;
      trackObservedKey(observed, pendingKey);
      try {
        initialNetworkKey = await options.resolvePendingNetworkKey(context.pendingNetworkId);
      } catch {
        return;
      }
      if (!initialNetworkKey) return;
    }
    const key = JSON.stringify([initialNetworkKey, playbackKey, url]);
    if (observed.has(key) || context.failedPlaybackKeys?.includes(key)) return;
    trackObservedKey(observed, key);
    try {
      if ((await getNetworkKey()) !== initialNetworkKey) return;
      if (context.failedPlaybackKeys?.includes(key)) return;
      recordFailure(initialNetworkKey, parsed.domain);
      const nextKeys = [...(context.failedPlaybackKeys ?? []), key];
      context.networkKey = initialNetworkKey;
      delete context.pendingNetworkId;
      context.failedPlaybackKeys = nextKeys;
      options?.onContextChange?.(
        context,
        buildNextContext(context, initialNetworkKey, { failedPlaybackKeys: nextKeys }),
      );
    } catch {
      // 网络无法确认或存储不可用时不扣分，也不阻塞备用地址恢复。
    }
  };
};
