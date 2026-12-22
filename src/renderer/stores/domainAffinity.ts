import { defineStore } from 'pinia';
import { useSettingStore } from './setting';
import { waitForSqlitePersistHydration } from './sqlitePersist';
import type { PlaybackSource, ResolvedAudioSource } from './player/types';
import {
  applyDomainAffinityFailure,
  createDomainAffinityFailureRecorder,
  createDomainAffinitySuccessRecorder,
  getDomainAffinityScoreEntries,
  rankDomainAffinityUrls,
  type DomainAffinityScores,
} from '../../shared/domainAffinity';

const getNetworkKey = async (): Promise<string | null> => {
  try {
    return (await window.electron?.network?.getIdentity?.()) ?? null;
  } catch {
    return null;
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

export const useDomainAffinityStore = defineStore('domainAffinity', {
  state: () => ({
    networks: {} as DomainAffinityScores,
    failureCounts: {} as DomainAffinityScores,
  }),
  getters: {
    scoreEntries: (state) => getDomainAffinityScoreEntries(state.networks, state.failureCounts),
  },
  actions: {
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
    async rankSource(source: ResolvedAudioSource): Promise<ResolvedAudioSource> {
      // 无论开关或分数是否满足排序条件，都要建立网络上下文以持续计分。
      // 首次创建 store 的 SQLite 恢复必须完成，避免用空分数排序或覆盖历史计分。
      await waitForSqlitePersistHydration();
      if (scoreResetOperation) await scoreResetOperation.catch(() => undefined);
      const networkKey = await getNetworkKey();
      if (!networkKey) return source;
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
      const ranked = useSettingStore().domainAffinityEnabled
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
export const createPlayerDomainAffinityFailureRecorder = () =>
  createDomainAffinityFailureRecorder(getScoreNetworkKey, (networkKey, domain) =>
    useDomainAffinityStore().recordFailure(networkKey, domain),
  );

/** 只在播放器确认原生输出进度增长后调用，不在 URL 获取或文件打开时计分。 */
export const createPlayerDomainAffinityRecorder = () => {
  // 与界面初始化并行预热系统查询进程；不复用结果，每次排序与计分仍查询实时网络。
  void waitForSqlitePersistHydration()
    .then(getNetworkKey)
    .catch(() => null);
  return createDomainAffinitySuccessRecorder(getScoreNetworkKey, (networkKey, domain) =>
    useDomainAffinityStore().addSuccess(networkKey, domain),
  );
};
