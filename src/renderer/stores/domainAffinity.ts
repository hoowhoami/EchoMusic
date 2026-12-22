import { defineStore } from 'pinia';
import { useSettingStore } from './setting';
import { waitForSqlitePersistHydration } from './sqlitePersist';
import type { PlaybackSource, ResolvedAudioSource } from './player/types';
import {
  applyDomainAffinityFailure,
  createDomainAffinityFailureRecorder,
  createDomainAffinitySuccessRecorder,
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

export const useDomainAffinityStore = defineStore('domainAffinity', {
  state: () => ({
    networks: {} as DomainAffinityScores,
    failureCounts: {} as DomainAffinityScores,
  }),
  actions: {
    async rankSource(source: ResolvedAudioSource): Promise<ResolvedAudioSource> {
      if (!useSettingStore().domainAffinityEnabled) return source;
      // 首次创建 store 的 SQLite 恢复必须完成，避免用空分数排序或覆盖历史计分。
      await waitForSqlitePersistHydration();
      const networkKey = await getNetworkKey();
      if (!networkKey || !useSettingStore().domainAffinityEnabled) return source;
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
      const ranked = rankDomainAffinityUrls(urls, this.networks[networkKey]);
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

/** 与成功积分使用相同的网络隔离与开关，连续失败记录由 SQLite 持久化。 */
export const createPlayerDomainAffinityFailureRecorder = () =>
  createDomainAffinityFailureRecorder(
    async () => {
      await waitForSqlitePersistHydration();
      return getNetworkKey();
    },
    (networkKey, domain) => useDomainAffinityStore().recordFailure(networkKey, domain),
    () => useSettingStore().domainAffinityEnabled,
  );

/** 只在播放器确认原生输出进度增长后调用，不在 URL 获取或文件打开时计分。 */
export const createPlayerDomainAffinityRecorder = () => {
  // 与界面初始化并行预热系统查询进程；不复用结果，每次排序与计分仍查询实时网络。
  void waitForSqlitePersistHydration()
    .then(() => (useSettingStore().domainAffinityEnabled ? getNetworkKey() : null))
    .catch(() => null);
  return createDomainAffinitySuccessRecorder(getNetworkKey, (networkKey, domain) =>
    useDomainAffinityStore().addSuccess(networkKey, domain),
  );
};
