import type { Song } from '@/models/song';

export interface PluginLyricResolveContext {
  hash: string;
  track?: Song;
  duration: number;
  force: boolean;
  /** 宿主在本次读取完成前是否保留当前显示的歌词；所有调用路径未指定时统一为 false */
  preserveCurrent: boolean;
}

export type PluginLyricResolveResult =
  | string
  | {
      lyric?: string;
      decodeContent?: string;
      content?: string;
      source?: string;
    }
  | null
  | undefined
  | false;

export interface PluginLyricResolverContribution {
  id?: string;
  order?: number;
  match?: (context: PluginLyricResolveContext) => boolean | Promise<boolean>;
  resolve: (
    context: PluginLyricResolveContext,
  ) => PluginLyricResolveResult | Promise<PluginLyricResolveResult>;
}

/**
 * 插件回调可感知的请求句柄：超时、切歌或请求被新请求取代、关闭弹窗、
 * 提供方注销（插件停用、重载或同 id 重新注册）时 signal 会被中止。
 */
export interface PluginLyricRequest {
  signal: AbortSignal;
}

export interface PluginLyricCandidateListContext extends PluginLyricResolveContext {
  request: PluginLyricRequest;
}

export interface PluginLyricCandidateLoadContext extends PluginLyricCandidateListContext {
  candidateId: string;
}

/** list 返回的单个歌词版本：id 在同一提供方内稳定且唯一，title 为列表显示标题。 */
export interface PluginLyricCandidateItem {
  id: string;
  title: string;
  wordTimed?: boolean;
  scrollable?: boolean;
}

export type PluginLyricCandidateListResult = PluginLyricCandidateItem[] | null | undefined;

export interface PluginLyricCandidateProviderContribution {
  /** 列表中展示的来源名称（必填，最长 128 字符） */
  source: string;
  order?: number;
  /** 显式设为 true 时，首个版本参与自动匹配；默认只在「选择歌词」中提供候选 */
  automatic?: boolean;
  list: (
    context: PluginLyricCandidateListContext,
  ) => PluginLyricCandidateListResult | Promise<PluginLyricCandidateListResult>;
  load: (
    context: PluginLyricCandidateLoadContext,
  ) => PluginLyricResolveResult | Promise<PluginLyricResolveResult>;
}

/** 宿主侧的候选歌词条目，key 形如 plugin-list/<插件ID>/<提供方ID>/<版本ID>。 */
export interface PluginLyricOffer {
  key: string;
  pluginId: string;
  providerId: string;
  candidateId: string;
  title: string;
  source: string;
  wordTimed: boolean;
  scrollable: boolean;
}

export type PluginLyricOfferRef = Pick<PluginLyricOffer, 'pluginId' | 'providerId' | 'candidateId'>;

export interface ResolvedPluginLyric {
  pluginId: string;
  resolverId: string;
  source: string;
  decodeContent: string;
  /** 来自候选提供方时为对应版本的 key 与标题 */
  candidateKey?: string;
  title?: string;
}

interface RegisteredPluginLyricResolver {
  pluginId: string;
  id: string;
  order: number;
  match?: PluginLyricResolverContribution['match'];
  resolve: PluginLyricResolverContribution['resolve'];
  onError?: (source: string, error: unknown) => void;
}

interface RegisteredPluginLyricCandidateProvider {
  pluginId: string;
  id: string;
  order: number;
  source: string;
  automatic: boolean;
  list: PluginLyricCandidateProviderContribution['list'];
  load: PluginLyricCandidateProviderContribution['load'];
  onError?: (source: string, error: unknown) => void;
  /** 提供方生命周期：注销时中止，同步中止其所有在途回调的 request.signal */
  lifetime: AbortController;
}

const lyricResolvers: RegisteredPluginLyricResolver[] = [];
const lyricCandidateProviders: RegisteredPluginLyricCandidateProvider[] = [];
const providerListeners = new Set<() => void>();
// 提供方增删后通知「选择歌词」重新拉取版本列表
const notifyProvidersChanged = () => {
  for (const listener of Array.from(providerListeners)) {
    try {
      listener();
    } catch {
      // 监听方异常不影响注册流程
    }
  }
};
export const onPluginLyricCandidateProvidersChanged = (listener: () => void) => {
  providerListeners.add(listener);
  return () => {
    providerListeners.delete(listener);
  };
};
const PLUGIN_LYRIC_RESOLVER_TIMEOUT_MS = 2500;
/** 单个提供方一次最多返回的版本数 */
const PLUGIN_LYRIC_CANDIDATE_LIMIT = 64;
/** 所有提供方合并后最多展示的版本数 */
const PLUGIN_LYRIC_OFFER_LIMIT = 256;
const PLUGIN_LYRIC_TOKEN = /^[A-Za-z0-9_.-]{1,128}$/;
const PROVIDER_KEYS = new Set(['order', 'source', 'automatic', 'list', 'load']);

export const PLUGIN_LYRIC_OFFER_PREFIX = 'plugin-list/';

export const getPluginLyricOfferKey = (ref: PluginLyricOfferRef) =>
  `${PLUGIN_LYRIC_OFFER_PREFIX}${ref.pluginId}/${ref.providerId}/${ref.candidateId}`;

export const isPluginLyricOfferKey = (key: string | null | undefined) =>
  Boolean(key?.startsWith(PLUGIN_LYRIC_OFFER_PREFIX));

const withResolverTimeout = async <T>(task: Promise<T>, source: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error(`${source} 超时`));
    }, PLUGIN_LYRIC_RESOLVER_TIMEOUT_MS);

    task.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });

const createAbortError = () => {
  const error = new Error('canceled');
  error.name = 'AbortError';
  return error;
};

/**
 * 以可取消请求调用插件回调：超时或任一外部 signal 中止时，同步中止传给插件的 request.signal，
 * 让插件内接入的可取消 IO 真正停下来。外部中止按 AbortError 拒绝，调用方据此静默丢弃。
 * timeoutMs 允许调用方按剩余预算收紧单次回调的超时。
 */
const invokeWithRequest = async <T>(
  source: string,
  run: (request: PluginLyricRequest) => T | Promise<T>,
  signals: ReadonlyArray<AbortSignal | undefined>,
  timeoutMs = PLUGIN_LYRIC_RESOLVER_TIMEOUT_MS,
): Promise<T> => {
  const sources = signals.filter((item): item is AbortSignal => Boolean(item));
  if (sources.some((item) => item.aborted)) throw createAbortError();
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      for (const item of sources) item.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => {
      controller.abort();
      finish(() => reject(createAbortError()));
    };
    const timer = window.setTimeout(
      () => {
        controller.abort();
        finish(() => reject(new Error(`${source} 超时`)));
      },
      Math.max(0, timeoutMs),
    );
    for (const item of sources) item.addEventListener('abort', onAbort, { once: true });

    let task: Promise<T>;
    try {
      task = Promise.resolve(run({ signal: controller.signal }));
    } catch (error) {
      task = Promise.reject(error);
    }
    task.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
};

const isAbort = (error: unknown) =>
  Boolean(error && typeof error === 'object' && Reflect.get(error, 'name') === 'AbortError');

const normalizeLyricResolveResult = (
  resolver: Pick<RegisteredPluginLyricResolver, 'pluginId' | 'id'>,
  result: PluginLyricResolveResult,
): ResolvedPluginLyric | null => {
  const value = typeof result === 'string' ? { decodeContent: result } : result;
  if (!value || typeof value !== 'object') return null;

  const decodeContent = String(value.decodeContent ?? value.lyric ?? value.content ?? '')
    .replace(/^\uFEFF/, '')
    .trim();
  if (!decodeContent) return null;

  return {
    pluginId: resolver.pluginId,
    resolverId: resolver.id,
    source: String(value.source || resolver.id || resolver.pluginId).trim(),
    decodeContent,
  };
};

const compareRegistration = (
  left: { order: number; pluginId: string; id: string },
  right: { order: number; pluginId: string; id: string },
) =>
  left.order - right.order ||
  left.pluginId.localeCompare(right.pluginId, 'zh-Hans-CN') ||
  left.id.localeCompare(right.id, 'zh-Hans-CN');

const sortLyricResolvers = () => {
  lyricResolvers.sort(compareRegistration);
};

export const registerPluginLyricResolver = (
  pluginId: string,
  contribution: PluginLyricResolverContribution,
  onError?: (source: string, error: unknown) => void,
) => {
  const id = String(contribution.id || 'default').trim() || 'default';
  const key = `${pluginId}:${id}`;
  const existingIndex = lyricResolvers.findIndex(
    (item) => item.pluginId === pluginId && item.id === id,
  );
  if (existingIndex >= 0) lyricResolvers.splice(existingIndex, 1);

  if (typeof contribution.resolve !== 'function') {
    throw new Error('歌词解析 resolve 必须是函数');
  }

  lyricResolvers.push({
    pluginId,
    id,
    order: Number(contribution.order ?? 1000),
    match: contribution.match,
    resolve: contribution.resolve,
    onError,
  });
  sortLyricResolvers();

  return () => {
    const index = lyricResolvers.findIndex((item) => `${item.pluginId}:${item.id}` === key);
    if (index >= 0) lyricResolvers.splice(index, 1);
  };
};

/**
 * 注册多版本歌词提供方：list 在打开「选择歌词」时返回版本列表，load 在预览或应用时
 * 才读取对应版本。同一插件内相同 id 的重复注册会替换旧注册。
 */
export const registerPluginLyricCandidateProvider = (
  pluginId: string,
  id: string,
  contribution: PluginLyricCandidateProviderContribution,
  onError?: (source: string, error: unknown) => void,
) => {
  const providerId = typeof id === 'string' ? id.trim() : '';
  if (!PLUGIN_LYRIC_TOKEN.test(providerId)) {
    throw new Error('歌词候选提供方 id 只能包含字母、数字、_ . -，且不超过 128 个字符');
  }
  if (!contribution || typeof contribution !== 'object' || Array.isArray(contribution)) {
    throw new Error('歌词候选提供方定义必须是对象');
  }
  const unknownKey = Object.keys(contribution).find((key) => !PROVIDER_KEYS.has(key));
  if (unknownKey) throw new Error(`歌词候选提供方不支持字段 ${unknownKey}`);
  if (typeof contribution.list !== 'function' || typeof contribution.load !== 'function') {
    throw new Error('歌词候选提供方的 list 与 load 必须是函数');
  }
  const source = typeof contribution.source === 'string' ? contribution.source.trim() : '';
  if (!source || source.length > 128) {
    throw new Error('歌词候选提供方 source 必须是 1-128 个字符的字符串');
  }
  const order = contribution.order ?? 1000;
  if (!Number.isInteger(order) || Math.abs(order) > 1_000_000) {
    throw new Error('歌词候选提供方 order 必须是绝对值不超过 1000000 的整数');
  }
  if (contribution.automatic !== undefined && typeof contribution.automatic !== 'boolean') {
    throw new Error('歌词候选提供方 automatic 必须是布尔值');
  }

  const existingIndex = lyricCandidateProviders.findIndex(
    (item) => item.pluginId === pluginId && item.id === providerId,
  );
  if (existingIndex >= 0) {
    // 同 id 重新注册：旧注册的在途回调一并中止
    lyricCandidateProviders.splice(existingIndex, 1)[0].lifetime.abort();
  }

  const entry: RegisteredPluginLyricCandidateProvider = {
    pluginId,
    id: providerId,
    order,
    source,
    automatic: contribution.automatic === true,
    list: contribution.list,
    load: contribution.load,
    onError,
    lifetime: new AbortController(),
  };
  lyricCandidateProviders.push(entry);
  lyricCandidateProviders.sort(compareRegistration);
  notifyProvidersChanged();

  return () => {
    // 按对象身份移除，避免误删同 id 的新注册
    const index = lyricCandidateProviders.indexOf(entry);
    if (index < 0) return;
    lyricCandidateProviders.splice(index, 1);
    entry.lifetime.abort();
    notifyProvidersChanged();
  };
};

export const removeLyricResolversByPlugin = (pluginId: string) => {
  for (let index = lyricResolvers.length - 1; index >= 0; index -= 1) {
    if (lyricResolvers[index].pluginId === pluginId) {
      lyricResolvers.splice(index, 1);
    }
  }
  let removedProvider = false;
  for (let index = lyricCandidateProviders.length - 1; index >= 0; index -= 1) {
    if (lyricCandidateProviders[index].pluginId === pluginId) {
      // 插件停用或重载：中止该提供方所有在途 list/load 的 request.signal
      lyricCandidateProviders.splice(index, 1)[0].lifetime.abort();
      removedProvider = true;
    }
  }
  if (removedProvider) notifyProvidersChanged();
};

export const hasPluginLyricCandidateProviders = () => lyricCandidateProviders.length > 0;

const isProviderActive = (provider: RegisteredPluginLyricCandidateProvider) =>
  lyricCandidateProviders.includes(provider);

/**
 * 校验 list 返回值：必须是不超过 64 项的数组，每项带合法唯一 id 与非空标题，不得携带正文。
 * 任一项不合法时整份结果作废并上报；返回 null/undefined 视为没有版本。
 */
const normalizeCandidateList = (
  provider: RegisteredPluginLyricCandidateProvider,
  value: unknown,
): PluginLyricOffer[] => {
  if (value === null || value === undefined) return [];
  const invalid = () => {
    provider.onError?.(
      `歌词候选: ${provider.id}`,
      new Error('歌词候选需返回不超过 64 项、id 唯一且带标题的数组'),
    );
    return [] as PluginLyricOffer[];
  };
  if (!Array.isArray(value) || value.length > PLUGIN_LYRIC_CANDIDATE_LIMIT) return invalid();

  const seen = new Set<string>();
  const offers: PluginLyricOffer[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid();
    const row = item as Record<string, unknown>;
    const candidateId = row.id;
    const title = typeof row.title === 'string' ? row.title.trim() : '';
    if (
      typeof candidateId !== 'string' ||
      !PLUGIN_LYRIC_TOKEN.test(candidateId) ||
      typeof row.title !== 'string' ||
      !title ||
      title.length > 256 ||
      ('wordTimed' in row && typeof row.wordTimed !== 'boolean') ||
      ('scrollable' in row && typeof row.scrollable !== 'boolean') ||
      'content' in row ||
      seen.has(candidateId)
    ) {
      return invalid();
    }
    seen.add(candidateId);
    const ref = { pluginId: provider.pluginId, providerId: provider.id, candidateId };
    offers.push({
      ...ref,
      key: getPluginLyricOfferKey(ref),
      title,
      source: provider.source,
      wordTimed: row.wordTimed === true,
      scrollable: row.scrollable !== false,
    });
  }
  return offers;
};

/**
 * 单次插件调用的上下文：signal 为调用方的中止源（切歌、关闭弹窗等），
 * deadline 为调用方给本轮 list+load 设定的共享截止时间（performance.now 时基）。
 */
interface ProviderCallOptions {
  signal?: AbortSignal;
  deadline?: number;
}

// 按共享截止时间收紧单次回调超时，单次仍不超过 2.5 秒
const remainingTimeout = (deadline?: number) =>
  deadline === undefined
    ? PLUGIN_LYRIC_RESOLVER_TIMEOUT_MS
    : Math.min(PLUGIN_LYRIC_RESOLVER_TIMEOUT_MS, Math.max(0, deadline - performance.now()));

const listProviderOffers = async (
  provider: RegisteredPluginLyricCandidateProvider,
  context: PluginLyricResolveContext,
  options: ProviderCallOptions = {},
): Promise<PluginLyricOffer[]> => {
  const source = `歌词候选: ${provider.id}`;
  try {
    const value = await invokeWithRequest(
      source,
      (request) => provider.list({ ...context, request }),
      [options.signal, provider.lifetime.signal],
      remainingTimeout(options.deadline),
    );
    if (!isProviderActive(provider)) return [];
    return normalizeCandidateList(provider, value);
  } catch (error) {
    if (!isAbort(error)) provider.onError?.(source, error);
    return [];
  }
};

const loadProviderCandidate = async (
  provider: RegisteredPluginLyricCandidateProvider,
  context: PluginLyricResolveContext,
  candidateId: string,
  title: string,
  options: ProviderCallOptions = {},
): Promise<ResolvedPluginLyric | null> => {
  const source = `歌词候选: ${provider.id}`;
  try {
    const value = await invokeWithRequest(
      source,
      (request) => provider.load({ ...context, candidateId, request }),
      [options.signal, provider.lifetime.signal],
      remainingTimeout(options.deadline),
    );
    if (!isProviderActive(provider)) return null;
    const result = normalizeLyricResolveResult(
      { pluginId: provider.pluginId, id: provider.id },
      value,
    );
    if (!result) return null;
    const ref = { pluginId: provider.pluginId, providerId: provider.id, candidateId };
    return {
      ...result,
      source: provider.source,
      candidateKey: getPluginLyricOfferKey(ref),
      title,
    };
  } catch (error) {
    // 只有调用方中止才向上抛；提供方注销引起的中止按「不可用」处理
    if (isAbort(error) && options.signal?.aborted) throw error;
    if (!isAbort(error)) provider.onError?.(source, error);
    return null;
  }
};

/**
 * 并发向所有提供方请求版本列表，按注册顺序合并（与完成先后无关），合计最多 256 项。
 */
export const listPluginLyricCandidates = async (
  context: PluginLyricResolveContext,
  signal?: AbortSignal,
): Promise<PluginLyricOffer[]> => {
  const providers = lyricCandidateProviders.slice();
  if (providers.length === 0) return [];
  const parts = await Promise.all(
    providers.map((provider) => listProviderOffers(provider, context, { signal })),
  );
  if (signal?.aborted) return [];
  return parts.flat().slice(0, PLUGIN_LYRIC_OFFER_LIMIT);
};

/** 直接按版本 ID 读取歌词，不重新 list；提供方已注销时返回 null。外部中止时抛 AbortError。 */
export const loadPluginLyricCandidate = async (
  context: PluginLyricResolveContext,
  ref: PluginLyricOfferRef & { title?: string },
  signal?: AbortSignal,
): Promise<ResolvedPluginLyric | null> => {
  const provider = lyricCandidateProviders.find(
    (item) => item.pluginId === ref.pluginId && item.id === ref.providerId,
  );
  if (!provider) return null;
  return loadProviderCandidate(provider, context, ref.candidateId, ref.title ?? '', { signal });
};

/**
 * 恢复用户记住的插件版本：先向该提供方重新 list 确认版本仍存在，再读取。
 * 提供方已注销、版本已不在列表或读取失败时返回 null（由调用方提示并保留选择）；
 * 外部 signal 中止（切歌或请求被取代）时抛 AbortError，并同步中止插件的 request.signal。
 */
export const loadPluginLyricSelection = async (
  context: PluginLyricResolveContext,
  ref: PluginLyricOfferRef,
  signal?: AbortSignal,
): Promise<ResolvedPluginLyric | null> => {
  const provider = lyricCandidateProviders.find(
    (item) => item.pluginId === ref.pluginId && item.id === ref.providerId,
  );
  if (!provider) return null;
  const offers = await listProviderOffers(provider, context, { signal });
  if (signal?.aborted) throw createAbortError();
  const offer = offers.find((item) => item.candidateId === ref.candidateId);
  if (!offer) return null;
  return loadProviderCandidate(provider, context, offer.candidateId, offer.title, { signal });
};

type AutomaticEntry =
  | {
      kind: 'resolver';
      order: number;
      pluginId: string;
      id: string;
      resolver: RegisteredPluginLyricResolver;
    }
  | {
      kind: 'provider';
      order: number;
      pluginId: string;
      id: string;
      provider: RegisteredPluginLyricCandidateProvider;
    };

/**
 * 自动匹配中单个提供方的首个版本：list 与 load 共用一份 2.5 秒预算，
 * 单家最坏耗时不超过一次回调超时。
 */
const resolveProviderFirst = async (
  provider: RegisteredPluginLyricCandidateProvider,
  context: PluginLyricResolveContext,
  signal: AbortSignal,
): Promise<ResolvedPluginLyric | null> => {
  const deadline = performance.now() + PLUGIN_LYRIC_RESOLVER_TIMEOUT_MS;
  const [first] = await listProviderOffers(provider, context, { signal, deadline });
  if (!first || signal.aborted) return null;
  try {
    return await loadProviderCandidate(provider, context, first.candidateId, first.title, {
      signal,
      deadline,
    });
  } catch {
    // 被中止的读取已没有调用方等待结果
    return null;
  }
};

/**
 * 自动匹配：解析器与显式 automatic 的候选提供方按 order 统一排队，取第一份有效歌词。
 * 候选提供方一开始就并发读取（各自独立 2.5 秒预算），按顺序取用结果，不会逐家串行
 * 拖慢后续的在线兜底；得到结果、外部 signal 中止时其余在途读取会被一并中止。
 * 解析器（registerResolver）不接收 request，仍按顺序逐个调用。
 */
export const resolvePluginLyric = async (
  context: PluginLyricResolveContext,
  signal?: AbortSignal,
): Promise<ResolvedPluginLyric | null> => {
  if (signal?.aborted) return null;
  const entries: AutomaticEntry[] = [
    ...lyricResolvers.map((resolver) => ({
      kind: 'resolver' as const,
      order: resolver.order,
      pluginId: resolver.pluginId,
      id: resolver.id,
      resolver,
    })),
    ...lyricCandidateProviders
      .filter((provider) => provider.automatic)
      .map((provider) => ({
        kind: 'provider' as const,
        order: provider.order,
        pluginId: provider.pluginId,
        id: provider.id,
        provider,
      })),
  ].sort(compareRegistration);

  // 本轮自动匹配的中止源：外部中止或本轮结束时，中止尚未用到的候选读取
  const round = new AbortController();
  const onAbort = () => round.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const pending = new Map<
    RegisteredPluginLyricCandidateProvider,
    Promise<ResolvedPluginLyric | null>
  >();
  for (const entry of entries) {
    if (entry.kind === 'provider') {
      pending.set(entry.provider, resolveProviderFirst(entry.provider, context, round.signal));
    }
  }

  try {
    for (const entry of entries) {
      if (round.signal.aborted) return null;
      if (entry.kind === 'provider') {
        const result = await pending.get(entry.provider);
        if (round.signal.aborted) return null;
        if (result) return result;
        continue;
      }

      const resolver = entry.resolver;
      const source = `歌词解析: ${resolver.id}`;
      try {
        const matched = resolver.match
          ? await withResolverTimeout(Promise.resolve(resolver.match(context)), source)
          : true;
        if (!matched) continue;

        const result = normalizeLyricResolveResult(
          resolver,
          await withResolverTimeout(Promise.resolve(resolver.resolve(context)), source),
        );
        if (result) return result;
      } catch (error) {
        resolver.onError?.(source, error);
      }
    }
    return null;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    round.abort();
  }
};
