import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import { removeYouthPlayHistory } from '@/api/user';
import { useHistoryStore } from '@/stores/historyStore';
import { useHistoryOnlineStore } from '@/stores/historyOnlineStore';
import { useUserStore } from '@/stores/user';
import {
  assertYouthHistoryUploadAccepted,
  extractCloudErrorMessage,
  historyGroupKey,
  mergeRecentHistory,
} from '@/utils/cloudHistory';
import { captureUserSession, resolveAccountId, userSessionSources } from '@/utils/userSession';

interface RemovalTarget {
  /** 合并列表里的曲目展示 id（仅作快照保留，不作为删除匹配依据） */
  id: string;
  /** 所属合并分组键（对齐 Next row->group）：同一分组的本地多行与云端记录一次删净 */
  group: string;
  /** 可提交云端删除的曲库 id（mxid），非曲库曲目为 0 */
  songId: number;
  /** 本机历史中属于该曲目的 historyKey（删除期间新播放产生的新 key 不受影响） */
  localKeys: string[];
  /** 云端删除已确认（本机失败重试时不再重放云端删除） */
  cloudDone: boolean;
}

const BATCH_SIZE = 100;

/**
 * 合并历史的移除状态机（对齐 EchoMusicNext HistoryRecentSource）：
 * - 先按 100 首一批提交云端墓碑（op=0），云端确认后才删除本机记录；
 * - 云端失败不乐观删除、不自动重放，保留剩余批次等待手动重试；
 * - 云端已确认但本机删除失败时，重试只重做本机删除；
 * - 重新选中删除属于新的删除意图，即使旧批次云端已确认也要重新提交云端删除；
 * - 删除期间新播放的同名歌曲（新 historyKey）不受影响。
 */
export const useHistoryRecentStore = defineStore('historyRecent', () => {
  const deleting = ref(false);
  const errorMessage = ref('');
  const removedVersion = ref(0);
  const pendingCount = ref(0);
  const retryAvailable = computed(() => !deleting.value && pendingCount.value > 0);

  let pending: RemovalTarget[] = [];
  let batch: RemovalTarget[] = [];
  let processedCount = 0;
  let operatedAt = 0;
  let cloudWasActive = false;
  let commandEpoch = 0;
  let commandSession: (() => boolean) | null = null;
  let targetBuildSeq = 0;

  const userStore = useUserStore();
  const sessionSources = userSessionSources(userStore);
  const sessionKey = () => sessionSources.map((read) => String(read() ?? '')).join('|');

  const resetDeletion = () => {
    commandEpoch += 1;
    targetBuildSeq += 1;
    pending = [];
    batch = [];
    processedCount = 0;
    operatedAt = 0;
    cloudWasActive = false;
    commandSession = null;
    pendingCount.value = 0;
    deleting.value = false;
    errorMessage.value = '';
  };

  watch(sessionKey, resetDeletion, { flush: 'sync' });

  /**
   * 基于合并分组键（group，与 History 页 mergeRecentHistory 同一分组口径）构建删除目标：
   * 只按 group 精确匹配，不再用 id / resolveSongId 宽松匹配——私有源与曲库同号时，
   * 传 group 能保证不会命中另一条更新更靠前的云端 catalog 组并误发云端墓碑。
   * 选中一组即带走该组全部本地 historyKey（含同组旧 song_key 残留行）与对应云端 mxid。
   *
   * 本地 historyKey 同时合并内存 entries 与存储层定向查询：recordPlay 的内存置顶去重可能把
   * 同组旧行顶出 `entries.value`；存储侧按 group 筛行只回传 { group, historyKey }，不全量拉 payload。
   */
  const buildTargets = async (groups: string[]): Promise<RemovalTarget[]> => {
    const requested = [...new Set(groups.map((group) => String(group ?? '')).filter(Boolean))];
    if (!requested.length) return [];
    const requestedSet = new Set(requested);
    const historyStore = useHistoryStore();
    const onlineStore = useHistoryOnlineStore();
    const localKeysByGroup = new Map<string, string[]>();
    const addLocalKey = (group: string, historyKey: string) => {
      if (!group || !historyKey || !requestedSet.has(group)) return;
      const list = localKeysByGroup.get(group);
      if (list) {
        if (!list.includes(historyKey)) list.push(historyKey);
      } else {
        localKeysByGroup.set(group, [historyKey]);
      }
    };
    for (const entry of historyStore.entries) {
      if (!entry?.song || !entry.historyKey) continue;
      addLocalKey(historyGroupKey(entry.song, `local:${entry.historyKey}`), entry.historyKey);
    }

    const storage =
      typeof window !== 'undefined'
        ? (window.electron?.storage as
            | {
                getHistoryGroupKeys?: (payload: unknown) => Promise<unknown>;
                getHistoryEntries?: (payload: unknown) => Promise<unknown>;
              }
            | undefined)
        : undefined;
    const accountId = resolveAccountId(useUserStore());
    try {
      if (storage?.getHistoryGroupKeys) {
        const saved = await storage.getHistoryGroupKeys({ accountId, groups: requested });
        if (Array.isArray(saved)) {
          for (const item of saved) {
            const pair = item as { group?: unknown; historyKey?: unknown } | null;
            if (pair && typeof pair.group === 'string' && typeof pair.historyKey === 'string') {
              addLocalKey(pair.group, pair.historyKey);
            }
          }
        }
      } else if (storage?.getHistoryEntries) {
        // 兼容未暴露定向查询接口的旧 preload / 测试桩：回退全量读取后按 group 过滤。
        const saved = await storage.getHistoryEntries({
          accountId,
          offset: 0,
          limit: Number(historyStore.maxEntries) || 1000,
        });
        if (Array.isArray(saved)) {
          for (const item of saved) {
            const entry = item as {
              song?: (typeof historyStore.entries)[number]['song'];
              historyKey?: string;
            } | null;
            if (!entry?.song || !entry.historyKey) continue;
            addLocalKey(historyGroupKey(entry.song, `local:${entry.historyKey}`), entry.historyKey);
          }
        }
      }
    } catch {
      // 存储查询失败时回退内存已收集条目，不阻塞本地删除。
    }

    const merged = mergeRecentHistory(historyStore.entries, onlineStore.cloud.records);
    const mergedByGroup = new Map(merged.map((entry) => [entry.group, entry]));
    const targets: RemovalTarget[] = [];
    for (const group of requested) {
      const entry = mergedByGroup.get(group);
      const localKeys = new Set(localKeysByGroup.get(group) ?? []);
      for (const key of entry?.localKeys ?? []) localKeys.add(key);
      if (!entry && localKeys.size === 0) continue;
      // songId 只来自分组条目的曲库补全 id（已排除私有源与本地文件）；仅当条目不在内存合并集
      // 且分组本身是 catalog:<正整数> 时才按分组号推导，其余情况为 0（不发云端墓碑）。
      let songId = entry && entry.songId > 0 ? entry.songId : 0;
      if (!entry && group.startsWith('catalog:')) {
        const parsed = Number(group.slice('catalog:'.length));
        if (Number.isSafeInteger(parsed) && parsed > 0) songId = parsed;
      }
      targets.push({
        id: entry?.id || group,
        group,
        songId,
        localKeys: [...localKeys],
        cloudDone: false,
      });
    }
    return targets;
  };

  const fail = (message: string) => {
    pending = batch.concat(pending);
    batch = [];
    pendingCount.value = pending.length;
    deleting.value = false;
    errorMessage.value = processedCount
      ? `已处理 ${processedCount} 首，剩余 ${pending.length} 首未完成：${message}`
      : message;
  };

  const localDelete = async (epoch: number): Promise<boolean> => {
    const keys = new Set<string>();
    for (const record of batch) {
      for (const key of record.localKeys) keys.add(key);
    }
    if (keys.size) {
      const historyStore = useHistoryStore();
      const result = await historyStore.removeStoredEntries([...keys]);
      if (epoch !== commandEpoch || (commandSession && !commandSession())) return false;
      if (!result.ok) {
        const cloudAccepted = batch.some((record) => record.songId > 0 && record.cloudDone);
        fail(
          `${
            cloudAccepted ? '云端已处理，本机记录删除失败：' : '删除本机播放历史失败：'
          }${result.error ?? ''}`,
        );
        return false;
      }
    }
    processedCount += batch.length;
    batch = [];
    pendingCount.value = pending.length;
    return true;
  };

  const runNext = async (epoch: number) => {
    const onlineStore = useHistoryOnlineStore();
    while (epoch === commandEpoch) {
      if (commandSession && !commandSession()) return;
      if (!pending.length && !batch.length) {
        const completed = deleting.value;
        deleting.value = false;
        errorMessage.value = '';
        operatedAt = 0;
        pendingCount.value = 0;
        const restoreCloud = cloudWasActive;
        cloudWasActive = false;
        if (restoreCloud) onlineStore.setCloudActive(true);
        if (completed) removedVersion.value += 1;
        return;
      }
      deleting.value = true;
      if (!batch.length) {
        batch = pending.slice(0, BATCH_SIZE);
        pending = pending.slice(batch.length);
        pendingCount.value = pending.length + batch.length;
      }
      const batchIds: number[] = [];
      for (const record of batch) {
        if (record.songId > 0 && !record.cloudDone && !batchIds.includes(record.songId)) {
          batchIds.push(record.songId);
        }
      }
      if (!batchIds.length || !onlineStore.isAuthenticated()) {
        if (!(await localDelete(epoch))) return;
        continue;
      }
      try {
        const response = await removeYouthPlayHistory(batchIds, operatedAt);
        // 整体成功不等于逐条生效：校验 uploaded_mix_ids / upload_result，未全部接受不删本机
        assertYouthHistoryUploadAccepted(response, batchIds, '删除云端播放历史失败');
      } catch (error) {
        if (epoch !== commandEpoch || (commandSession && !commandSession())) return;
        fail(extractCloudErrorMessage(error, '删除云端播放历史失败'));
        return;
      }
      if (epoch !== commandEpoch || (commandSession && !commandSession())) return;
      for (const record of batch) record.cloudDone = true;
      onlineStore.removeAcknowledgedCloud(batchIds, operatedAt);
      if (!(await localDelete(epoch))) return;
    }
  };

  /** 按合并分组键（group）移除指定分组（同时同步当前账号的云端记录，私有源/非曲库组只删本机） */
  const removeMany = async (groups: string[]) => {
    if (deleting.value) return;
    // 进入函数即置忙：buildTargets 有异步存储查询，避免等待期间第二次调用把第一次静默作废。
    deleting.value = true;
    const session = captureUserSession(useUserStore());
    const buildSeq = ++targetBuildSeq;
    let selected: RemovalTarget[];
    try {
      selected = await buildTargets(groups);
    } catch (error) {
      if (buildSeq === targetBuildSeq) {
        deleting.value = false;
        errorMessage.value = extractCloudErrorMessage(error, '读取待删除历史失败');
      }
      return;
    }
    if (buildSeq !== targetBuildSeq || !session()) {
      if (buildSeq === targetBuildSeq) deleting.value = false;
      return;
    }
    if (!selected.length) {
      deleting.value = false;
      return;
    }
    const onlineStore = useHistoryOnlineStore();
    const hasPendingRetry = pending.length > 0;
    if (hasPendingRetry) {
      // 上次失败仍有待重试批次：按同一分组键合并新选择，不能静默覆盖旧 pending
      const existing = new Map(pending.map((record) => [record.group, record]));
      for (const target of selected) {
        const found = existing.get(target.group);
        if (!found) {
          pending.push(target);
          existing.set(target.group, target);
          continue;
        }
        found.localKeys = [...new Set([...found.localKeys, ...target.localKeys])];
        if (!found.songId && target.songId) found.songId = target.songId;
        // 重新选中删除是新的删除意图：旧批次可能已确认过云端删除，但之后的新播放
        // 会产生新的云端记录，必须重新提交云端删除，不能沿用旧的 cloudDone 回执
        found.cloudDone = false;
      }
    } else {
      pending = selected;
      batch = [];
    }
    processedCount = 0;
    operatedAt = Math.floor(Date.now() / 1000);
    errorMessage.value = '';
    deleting.value = true;
    pendingCount.value = pending.length;
    if (!hasPendingRetry) {
      cloudWasActive = onlineStore.cloud.active;
      if (cloudWasActive) onlineStore.setCloudActive(false);
    } else if (!cloudWasActive && onlineStore.cloud.active) {
      cloudWasActive = true;
      onlineStore.setCloudActive(false);
    }
    const epoch = ++commandEpoch;
    commandSession = captureUserSession(useUserStore());
    await runNext(epoch);
  };

  /** 重试上次失败后剩余的批次（云端已确认的批次只补做本机删除） */
  const retryDeletion = async () => {
    if (deleting.value || !pending.length) return;
    errorMessage.value = '';
    deleting.value = true;
    await runNext(commandEpoch);
  };

  return {
    deleting,
    errorMessage,
    retryAvailable,
    removedVersion,
    removeMany,
    retryDeletion,
    resetDeletion,
  };
});
