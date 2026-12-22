export interface DomainAffinityContext {
  networkKey: string;
  /** 只允许 API 原始候选计分，插件替换的地址不参与。 */
  urls: string[];
  /** 随引擎运行时会话恢复，刷新主窗口不能为同一次起播重复计分。 */
  successfulPlaybackKeys?: string[];
}

export type DomainAffinityScores = Record<string, Record<string, number>>;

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

export const rankDomainAffinityUrls = (
  urls: string[],
  scores: Record<string, number> | undefined,
): string[] => {
  if (!scores || Object.values(scores).reduce((sum, value) => sum + readScore(value), 0) <= 100)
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

/** 每次实际加载的地址只计一次；暂停、恢复、重复进度事件不能刷分。 */
export const createDomainAffinitySuccessRecorder = (
  getNetworkKey: () => Promise<string | null>,
  addScore: (networkKey: string, domain: string) => void,
) => {
  const observed = new Set<string>();
  return async (
    context: DomainAffinityContext | null | undefined,
    url: string,
    playbackKey: string,
    isEnabled: () => boolean,
  ): Promise<void> => {
    if (!context || !playbackKey || !isEnabled() || !context.urls.includes(url)) return;
    const parsed = parseDomainAffinityUrl(url);
    if (!parsed) return;
    const key = JSON.stringify([context.networkKey, playbackKey, url]);
    if (observed.has(key) || context.successfulPlaybackKeys?.includes(key)) return;
    observed.add(key);
    if (observed.size > 512) observed.delete(observed.values().next().value!);
    try {
      // 网络在取地址与起播之间发生变化时，不把旧源的结果写到任意一个网络。
      if ((await getNetworkKey()) !== context.networkKey || !isEnabled()) return;
      if (context.successfulPlaybackKeys?.includes(key)) return;
      addScore(context.networkKey, parsed.domain);
      context.successfulPlaybackKeys = [...(context.successfulPlaybackKeys ?? []), key];
    } catch {
      // 无法确认当前网络时跳过计分，不影响播放。
    }
  };
};
