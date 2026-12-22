import { defineStore } from 'pinia';
import { useSettingStore } from './setting';
import { waitForSqlitePersistHydration } from './sqlitePersist';
import type { PlaybackSource, ResolvedAudioSource } from './player/types';
import {
  applyDomainAffinityFailure,
  createDomainAffinityFailureRecorder,
  createDomainAffinitySuccessRecorder,
  DOMAIN_AFFINITY_RANK_THRESHOLD,
  getDomainAffinityScoreEntries,
  rankDomainAffinityUrls,
  type DomainAffinityContextUpdater,
  type DomainAffinityScores,
} from '../../shared/domainAffinity';

const DEFAULT_RANK_NETWORK_BUDGET_MS = 150;
const NETWORK_BUDGET_EXCEEDED = Symbol('network-budget-exceeded');
const MAX_PENDING_NETWORK_ENTRIES = 64;

const getNetworkKey = async (): Promise<string | null> => {
  try {
    return (await window.electron?.network?.getIdentity?.()) ?? null;
  } catch {
    return null;
  }
};

let pendingNetworkSeq = 0;
const pendingNetworkKeys = new Map<number, Promise<string | null>>();

const registerPendingNetworkKey = (promise: Promise<string | null>): number => {
  const id = ++pendingNetworkSeq;
  const safePromise = promise.catch(() => null);
  pendingNetworkKeys.set(id, safePromise);
  if (pendingNetworkKeys.size > MAX_PENDING_NETWORK_ENTRIES) {
    const oldest = pendingNetworkKeys.keys().next().value;
    if (oldest !== undefined) pendingNetworkKeys.delete(oldest);
  }
  return id;
};

const resolvePendingNetworkKey = (pendingNetworkId: number): Promise<string | null> =>
  pendingNetworkKeys.get(pendingNetworkId) ?? Promise.resolve(null);

const hasEligibleRankingNetwork = (networks: DomainAffinityScores): boolean =>
  Object.values(networks).some(
    (scores) =>
      Object.values(scores).reduce(
        (sum, value) =>
          sum + (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0),
        0,
      ) > DOMAIN_AFFINITY_RANK_THRESHOLD,
  );

const waitForNetworkKeyWithBudget = async (
  promise: Promise<string | null>,
  budgetMs: number,
): Promise<{ settled: true; networkKey: string | null } | { settled: false }> => {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<typeof NETWORK_BUDGET_EXCEEDED>((resolve) => {
    timer = setTimeout(() => resolve(NETWORK_BUDGET_EXCEEDED), Math.max(0, budgetMs));
  });
  try {
    const result = await Promise.race([promise.catch(() => null), deadline]);
    if (result === NETWORK_BUDGET_EXCEEDED) return { settled: false };
    return { settled: true, networkKey: result };
  } finally {
    clearTimeout(timer!);
  }
};

let scoreResetRevision = 0;
let scoreResetOperation: Promise<void> | null = null;

/** 重置前已经发出的计分请求不能在重置完成后重新填回旧积分。 */
const getScoreNetworkKey = async (): Promise<string | null> => {
  const revision = scoreResetRevision;
  if (scoreResetOperation) await scoreResetOperation.catch(() => undefined);
  await waitForSqlitePersistHydration();
  if (revision !== scoreResetRevision) return null;
  const networkKey = await getNetworkKey();
  return revision === scoreResetRevision ? networkKey : null;
};

export interface RankDomainAffinitySourceOptions {
  /** 与音源解析并行启动的网络查询 Promise，避免取得播放地址后再串行等待。 */
  networkKeyPromise?: Promise<string | null>;
  /** 开启排序且存在高分网络时的最大等待预算（毫秒），超时则保持 API 顺序。 */
  rankTimeoutMs?: number;
}

export const useDomainAffinityStore = defineStore('domainAffinity', {
  state: () => ({
    networks: {} as DomainAffinityScores,
    failureCounts: {} as DomainAffinityScores,
  }),
  getters: {
    scoreEntries: (state) => getDomainAffinityScoreEntries(state.networks, state.failureCounts),
  },
  actions: {
    /** 在音源解析伊始并行发起网络身份查询，与上游 HTTP 请求重叠。 */
    prefetchNetworkIdentity(): Promise<string | null> {
      return getNetworkKey();
    },
    resolvePendingNetworkKey(pendingNetworkId: number): Promise<string | null> {
      return resolvePendingNetworkKey(pendingNetworkId);
    },
    async resetScores(): Promise<void> {
      if (scoreResetOperation) return scoreResetOperation;
      const reset = async () => {
        await waitForSqlitePersistHydration();
        scoreResetRevision += 1;
        const previousNetworks = this.networks;
        const previousFailureCounts = this.failureCounts;
        this.networks = {};
        this.failureCounts = {};
        try {
          await this.$clearPersistedState();
        } catch (error) {
          // 持久化删除失败时恢复原记录，让用户明确失败后仍可重试。
          this.networks = previousNetworks;
          this.failureCounts = previousFailureCounts;
          throw error;
        }
      };
      scoreResetOperation = reset();
      try {
        await scoreResetOperation;
      } finally {
        scoreResetOperation = null;
      }
    },
    async rankSource(
      source: ResolvedAudioSource,
      options?: RankDomainAffinitySourceOptions,
    ): Promise<ResolvedAudioSource> {
      // 若调用方未并行预取，立即启动网络查询与 SQLite 恢复并行。
      const keyPromise = options?.networkKeyPromise ?? getNetworkKey();
      // 首次创建 store 的 SQLite 恢复必须完成，避免用空分数排序或覆盖历史计分。
      await waitForSqlitePersistHydration();
      if (scoreResetOperation) await scoreResetOperation.catch(() => undefined);

      const fallbackTrackId = source.source?.audioTrackId ?? source.audioTrackId ?? null;
      const candidates: PlaybackSource[] = [];
      const append = (candidate: PlaybackSource) => {
        if (
          !candidate.url ||
          candidates.some(
            (item) => item.url === candidate.url && item.audioTrackId === candidate.audioTrackId,
          )
        )
          return;
        candidates.push(candidate);
      };
      append(source.source ?? { url: source.url, audioTrackId: fallbackTrackId });
      source.sources?.forEach(append);
      source.urls?.forEach((url) => append({ url, audioTrackId: fallbackTrackId }));
      const urls = [...new Set(candidates.map((item) => item.url))];
      const initialPrimary = candidates[0];
      if (!initialPrimary) return source;

      const rankingEnabled = useSettingStore().domainAffinityEnabled;
      // 仅在排序开启、存在多候选且存在满门槛网络时才分配短等待预算；
      // 关闭排序或尚无高分网络时绝不阻塞起播，超时后继续异步核验网络并计分。
      const needsRankingWait =
        rankingEnabled && urls.length > 1 && hasEligibleRankingNetwork(this.networks);
      const budgetMs = needsRankingWait
        ? (options?.rankTimeoutMs ?? DEFAULT_RANK_NETWORK_BUDGET_MS)
        : 0;
      const waited = await waitForNetworkKeyWithBudget(keyPromise, budgetMs);
      if (!waited.settled) {
        const pendingNetworkId = registerPendingNetworkKey(keyPromise);
        return {
          ...source,
          url: initialPrimary.url,
          urls,
          source: initialPrimary,
          sources: candidates,
          audioTrackId: initialPrimary.audioTrackId,
          domainAffinity: { networkKey: null, urls, pendingNetworkId },
        };
      }
      const networkKey = waited.networkKey;
      if (!networkKey) return source;
      const ranked = rankingEnabled
        ? rankDomainAffinityUrls(urls, this.networks[networkKey])
        : urls;
      const order = new Map(ranked.map((url, index) => [url, index]));
      candidates.sort((left, right) => order.get(left.url)! - order.get(right.url)!);
      const primary = candidates[0];
      if (!primary) return source;
      return {
        ...source,
        url: primary.url,
        urls: ranked,
        source: primary,
        sources: candidates,
        audioTrackId: primary.audioTrackId,
        domainAffinity: { networkKey, urls },
      };
    },
    recordFailure(networkKey: string, domain: string) {
      const previous = this.networks[networkKey] ?? {};
      const counts = this.failureCounts[networkKey] ?? {};
      const next = applyDomainAffinityFailure(previous[domain], counts[domain]);
      this.failureCounts[networkKey] = { ...counts, [domain]: next.failures };
      this.networks[networkKey] = { ...previous, [domain]: next.score };
    },
    addSuccess(networkKey: string, domain: string) {
      const previous = this.networks[networkKey] ?? {};
      const value = previous[domain];
      const score = Number.isSafeInteger(value) && value > 0 ? value : 0;
      this.networks[networkKey] = {
        ...previous,
        [domain]: Math.min(Number.MAX_SAFE_INTEGER, score + 1),
      };
      // 成功后重新开始连续失败计数，下一次失败只记录、不扣分。
      this.failureCounts[networkKey] = { ...this.failureCounts[networkKey], [domain]: 0 };
    },
  },
  persist: true,
});

/** 计分始终使用网络隔离，不受排序开关或分数阈值影响，连续失败记录持久化。 */
export const createPlayerDomainAffinityFailureRecorder = (
  onContextChange?: DomainAffinityContextUpdater,
) =>
  createDomainAffinityFailureRecorder(
    getScoreNetworkKey,
    (networkKey, domain) => useDomainAffinityStore().recordFailure(networkKey, domain),
    { resolvePendingNetworkKey, onContextChange },
  );

/** 只在播放器确认原生输出进度增长后调用，不在 URL 获取或文件打开时计分。 */
export const createPlayerDomainAffinityRecorder = (
  onContextChange?: DomainAffinityContextUpdater,
) => {
  void waitForSqlitePersistHydration().catch(() => null);
  return createDomainAffinitySuccessRecorder(
    getScoreNetworkKey,
    (networkKey, domain) => useDomainAffinityStore().addSuccess(networkKey, domain),
    { resolvePendingNetworkKey, onContextChange },
  );
};
