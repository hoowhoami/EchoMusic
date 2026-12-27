import { defineStore } from 'pinia';
import { isProxy, isRef, ref, toRaw, unref } from 'vue';
import type { Song } from '@/models/song';
import { useUserStore } from '@/stores/user';
import { resolveAccountId } from '@/utils/userSession';
import type { StorageHistoryAddListenTimeResult, StorageHistoryEntry } from '../../shared/storage';
import { historyGroupKey } from '../../shared/historyStats';
import { withoutEmbeddedMetadata } from '../../shared/embeddedMetadata';
import { withoutSearchHighlights } from '../../shared/searchHighlight';
import logger from '@/utils/logger';
import { completeSongMetadata } from '@/services/songMetadata';
import { needsSongMetadata } from '@/utils/mappers/songMetadata';
import { HISTORY_MAX_ENTRIES } from '@/utils/historyLimits';

export interface LocalHistoryEntry {
  /** 歌曲完整信息（可独立渲染，不依赖远端 API） */
  song: Song;
  /** 最后播放时间戳（ms） */
  lastPlayedAt: number;
  /** 播放次数（本地累计） */
  playCount: number;
  /** 本地累计实听时长（ms，老数据为 0） */
  listenedMs: number;
  /** 官方私 FM 播放入口来源位（s 字段）；老数据/未知来源为 0 */
  source: number;
  /** 去重键 = `${mxid}:${lastPlayedAt}` */
  historyKey: string;
}

/** 退场动画时长（ms），需与 CSS animation-duration 一致 */
const EXIT_ANIM_MS = 250;

const toLocalEntry = (entry: StorageHistoryEntry): LocalHistoryEntry => ({
  song: {
    // 兼容修复前已入库的数据：读取时同样丢弃查询态高亮
    ...withoutSearchHighlights(withoutEmbeddedMetadata(entry.song as Song)),
    historyKey: entry.historyKey,
    lastPlayedAt: entry.lastPlayedAt,
    playCount: entry.playCount,
  },
  lastPlayedAt: entry.lastPlayedAt,
  playCount: entry.playCount,
  listenedMs: Number(entry.listenedMs) || 0,
  source: Number(entry.source) || 0,
  historyKey: entry.historyKey,
});

/**
 * 递归解除响应式包装。snapshot 的嵌套字段（artists/singers/relateGoods 等）会被
 * spread 重建路径深度代理后存进 raw target，单层 toRaw 解不干净；IPC 结构化克隆
 * 拒绝任何 Proxy 节点（"An object could not be cloned"），必须整棵树都还原成普通对象。
 */
const deepToRaw = <T>(value: T): T => {
  let raw: unknown = value;
  if (isRef(raw)) raw = unref(raw);
  if (isProxy(raw)) raw = toRaw(raw);
  if (Array.isArray(raw)) return raw.map((item) => deepToRaw(item)) as unknown as T;
  if (raw && typeof raw === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(raw)) out[key] = deepToRaw(item);
    return out as T;
  }
  return raw as T;
};

/**
 * 内存条目的身份/去重键：与历史分组共用 historyGroupKey，
 * 保证私有插件源同号曲目与公开曲库曲目各自独立留存，不因 resolveSongId 同号而互相顶掉。
 */
const entryIdentityKey = (song: Song, fallbackKey = '') => historyGroupKey(song, fallbackKey);

const upsertEntryAtTop = (
  current: LocalHistoryEntry[],
  entry: LocalHistoryEntry,
  maxEntries: number,
) => {
  const targetKey = entryIdentityKey(entry.song, entry.historyKey);
  const filtered = current.filter(
    (item) => entryIdentityKey(item.song, item.historyKey) !== targetKey,
  );
  return [entry, ...filtered].slice(0, maxEntries);
};

export const useHistoryStore = defineStore('history', () => {
  const entries = ref<LocalHistoryEntry[]>([]);
  const maxEntries = ref(HISTORY_MAX_ENTRIES);
  const hydrated = ref(false);
  /**
   * 历史加载状态。hydrated 只回答「读到一份可信数据了吗」，不能拿来当 UI 的加载判据：
   * 没有 storage / 读失败时它永远是 false，界面据此渲染就会永久停在骨架屏。
   */
  const loadState = ref<'idle' | 'loading' | 'ready' | 'unavailable'>('idle');
  /** 终身累计实听毫秒（独立聚合，不受历史裁剪/删除/清空影响）；null 表示尚未取到 */
  const listenedTotalMs = ref<number | null>(null);

  /**
   * 播放记录版本号。每次 recordPlay 递增，供 History.vue 监听以触发滚动动画。
   */
  const playRecordVersion = ref(0);

  /**
   * 用户主动清空历史的次数。
   *
   * 清空之后 entries 是空数组，而「读失败」「还没读完」也是空数组；想按历史裁剪
   * 续播记录的一方必须能分辨这两种空，否则要么把数据全删，要么什么都不删。
   */
  const clearVersion = ref(0);

  /** 退场动画进行中时，标记对应歌曲的 historyKey。SongList 据此渲染 is-leaving class */
  const promotedKey = ref<string | null>(null);
  /** 正在被删除的歌曲 historyKey 集合（退场动画期间标记，动画结束后实际移除） */
  const removingKeys = ref(new Set<string>());
  let hydratePromise: Promise<void> | null = null;
  /** 已加载数据所属的账号键；与当前账号不一致时 hydrate 会清空并重新加载 */
  let hydratedAccount: string | null = null;
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPromotion: LocalHistoryEntry | null = null;
  let removeTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  /** 页面按需发起补全；不写播放记录，避免改变次数、时间和置顶动画。 */
  const completeMetadata = async (isCurrent: () => boolean) => {
    const requestGeneration = generation;
    const ownsScope = () => requestGeneration === generation && isCurrent();
    if (!ownsScope()) return;
    const snapshot = entries.value.filter(
      (entry) => !removingKeys.value.has(entry.historyKey) && needsSongMetadata(entry.song),
    );
    if (!snapshot.length) return;
    try {
      const originals = snapshot.map((entry) => entry.song);
      const completed = await completeSongMetadata(originals, ownsScope);
      if (!ownsScope()) return;
      const updates = new Map<Song, Song>();
      completed.forEach((song, index) => {
        if (song !== originals[index]) updates.set(originals[index], song);
      });
      if (!updates.size) return;
      let changed = false;
      const next = entries.value.map((entry) => {
        const song = updates.get(entry.song);
        if (!song || removingKeys.value.has(entry.historyKey)) return entry;
        changed = true;
        return { ...entry, song };
      });
      if (changed) entries.value = next;
    } catch (error) {
      if (ownsScope()) logger.warn('HistoryStore', 'Complete song metadata failed', error);
    }
  };

  /**
   * 本地历史的账号键：登录账号为 userid 字符串，匿名账号为 "0"，
   * 与存储层的账号列口径一致（空串只代表升级前未归属的旧数据）。
   */
  const currentAccountId = () => resolveAccountId(useUserStore());

  /** 账号切换：作废在途加载/补全，并立即清空旧账号的视图数据，避免串号与闪现 */
  const resetForAccountChange = () => {
    generation += 1;
    entries.value = [];
    listenedTotalMs.value = null;
    removingKeys.value = new Set();
    promotedKey.value = null;
    pendingPromotion = null;
    if (exitTimer !== null) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    if (removeTimer !== null) {
      clearTimeout(removeTimer);
      removeTimer = null;
    }
    hydrated.value = false;
    hydratedAccount = null;
    loadState.value = 'idle';
  };

  const hydrate = async () => {
    const accountId = currentAccountId();
    if (hydrated.value && hydratedAccount === accountId) return;
    // 切号（已有其他账号的数据）时先清空；同账号并发调用只等待在途结果。
    if (hydratedAccount !== null && hydratedAccount !== accountId) resetForAccountChange();
    if (hydratePromise) {
      await hydratePromise;
      if (hydrated.value && hydratedAccount === accountId) return;
      // 在途请求结束时账号可能已经变化：它可能在等待期间写入了旧账号的数据
      // （切号瞬间 hydrateAccount 还是 null，开头的检查不会触发 reset）。
      // 这里必须复检，否则新账号加载完成前会短暂展示旧账号的条目。
      if (hydratedAccount !== null && hydratedAccount !== accountId) resetForAccountChange();
    }
    const storage = window.electron?.storage;
    if (!storage) {
      // 不能把「读不到历史」当成「历史是空的」：上层续播裁剪会据此把进度与续播桶全删。
      loadState.value = 'unavailable';
      logger.warn('HistoryStore', 'Storage unavailable, history stays unloaded');
      return;
    }
    const requestGeneration = generation;
    // 终身累计与条目分开取：聚合读取失败不影响历史列表展示
    const loadListenTotal = async () => {
      try {
        return (await storage.getHistoryListenTotal?.({ accountId })) ?? null;
      } catch (error) {
        logger.warn('HistoryStore', 'Load listen total failed', error);
        return null;
      }
    };
    loadState.value = 'loading';
    hydratePromise = (async () => {
      // 升级迁移：旧版未归属（空账号）的历史与累计由首次访问的账号接住。
      // 幂等且失败不阻塞读取；渲染层与存储层都按账号过滤，不会串号。
      try {
        await storage.adoptHistoryLegacy?.({ accountId });
      } catch (error) {
        logger.warn('HistoryStore', 'Adopt legacy history failed', error);
      }
      // adopt 期间可能切号：账号不一致时放弃本次结果，交给新的 hydrate 重新加载
      if (requestGeneration !== generation || currentAccountId() !== accountId) return;
      const [saved, total] = await Promise.all([
        storage.getHistoryEntries({ accountId, offset: 0, limit: maxEntries.value }),
        loadListenTotal(),
      ]);
      // 加载期间可能又切了账号：不要把上一账号的结果写进当前视图
      if (requestGeneration !== generation || currentAccountId() !== accountId) return;
      entries.value = (saved ?? []).map(toLocalEntry);
      const lifetime = Number(total?.listenedMs);
      if (total?.ok && Number.isFinite(lifetime) && lifetime >= 0) {
        listenedTotalMs.value = lifetime;
      }
      hydrated.value = true;
      hydratedAccount = accountId;
      loadState.value = 'ready';
    })()
      .catch((error) => {
        loadState.value = 'unavailable';
        logger.warn('HistoryStore', 'Load history failed', error);
      })
      .finally(() => {
        hydratePromise = null;
      });
    return hydratePromise;
  };

  const applyRecordedEntry = (entry: LocalHistoryEntry, previousKey?: string | null) => {
    if (exitTimer !== null) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    if (pendingPromotion) {
      entries.value = upsertEntryAtTop(entries.value, pendingPromotion, maxEntries.value);
      pendingPromotion = null;
    }
    promotedKey.value = null;
    const current = entries.value;
    const targetKey = entryIdentityKey(entry.song, entry.historyKey);
    const existingIndex = current.findIndex(
      (item) => entryIdentityKey(item.song, item.historyKey) === targetKey,
    );

    if (existingIndex <= 0) {
      entries.value = upsertEntryAtTop(current, entry, maxEntries.value);
      playRecordVersion.value++;
      return;
    }

    const oldKey = previousKey ?? current[existingIndex].historyKey;
    pendingPromotion = entry;
    promotedKey.value = oldKey;
    exitTimer = setTimeout(() => {
      entries.value = upsertEntryAtTop(entries.value, entry, maxEntries.value);
      pendingPromotion = null;
      promotedKey.value = null;
      exitTimer = null;
      playRecordVersion.value++;
    }, EXIT_ANIM_MS);
  };

  /** 记录一次播放，由 player 在 play 事件触发时调用；source 为官方私 FM 来源位 */
  const recordPlay = async (song: Song, options?: { source?: number }) => {
    // 与 addListenTime 同理：先整树解除响应式 Proxy，避免 IPC 结构化克隆失败；
    // 搜索关键词高亮属于查询上下文，不能随历史落库
    song = withoutSearchHighlights(withoutEmbeddedMetadata(deepToRaw(song)));
    const requestGeneration = generation;
    if (!hydrated.value) await hydrate();
    if (requestGeneration !== generation) return;
    const now = Date.now();
    const targetKey = entryIdentityKey(song);
    const existing = entries.value.find(
      (entry) => entryIdentityKey(entry.song, entry.historyKey) === targetKey,
    );

    let stored: StorageHistoryEntry | null | undefined;
    try {
      stored = await window.electron?.storage?.recordHistoryPlay({
        accountId: currentAccountId(),
        song,
        playedAt: now,
        maxEntries: maxEntries.value,
        source: Math.max(0, Math.floor(Number(options?.source) || 0)),
      });
    } catch {
      return;
    }
    if (!stored || requestGeneration !== generation) return;

    applyRecordedEntry(toLocalEntry(stored), existing?.historyKey);
  };

  /**
   * 累加一段本地实听时长。
   * 条目维度：条目不存在（被删除/被上限 prune）时存储层不会重建，这里也不新建；
   * 终身累计维度：无论条目是否存在都会累加，历史变动不影响总时长。
   */
  const addListenTime = async (song: Song, listenedMs: number, accountId?: string) => {
    const amount = Math.round(Number(listenedMs));
    if (!Number.isFinite(amount) || amount <= 0) return;
    // snapshot 顶层与嵌套字段都可能带响应式 Proxy（内嵌元数据补全等路径会用普通字面量
    // 重建 snapshot，从 reactive state 读出即 Proxy，且 spread 时嵌套字段也被深度代理），
    // IPC 结构化克隆拒绝 Proxy（"An object could not be cloned"），异常被上层吞掉导致
    // 时长静默丢失；整树解除包装后再落库，同时剥离只属于搜索上下文的关键词高亮
    const plain = withoutSearchHighlights(withoutEmbeddedMetadata(deepToRaw(song)));
    // 结算目标账号由调用方指定：切号瞬间的时长要记回开始计时时的旧账号
    const targetAccount = accountId ?? currentAccountId();
    let result: StorageHistoryAddListenTimeResult | undefined;
    try {
      result = await window.electron?.storage?.addHistoryListenTime?.({
        accountId: targetAccount,
        song: plain,
        listenedMs: amount,
      });
    } catch (error) {
      logger.warn('HistoryStore', 'Add listen time failed', error);
      return;
    }
    if (!result?.ok) return;
    // 结算给其他账号时，回传的累计总值属于那个账号，不能覆盖当前账号的缓存
    if (targetAccount !== currentAccountId()) return;
    // 终身累计是权威总值，直接覆盖本地缓存
    const lifetime = Number(result.totalListenedMs);
    if (Number.isFinite(lifetime) && lifetime >= 0) listenedTotalMs.value = lifetime;
    if (!result.updated) return;
    const targetKey = entryIdentityKey(plain);
    const entry = entries.value.find(
      (item) => entryIdentityKey(item.song, item.historyKey) === targetKey,
    );
    if (!entry) return;
    // 优先采用存储层回传的权威总值，避免本地增量与并发写入漂移
    const total = Number(result.listenedMs);
    entry.listenedMs = Number.isFinite(total) ? total : (Number(entry.listenedMs) || 0) + amount;
  };

  /** 清空当前账号的本地播放历史（立即生效，无动画） */
  const clear = () => {
    generation += 1;
    hydrated.value = true;
    loadState.value = 'ready';
    clearVersion.value += 1;
    hydratedAccount = currentAccountId();
    entries.value = [];
    removingKeys.value = new Set();
    promotedKey.value = null;
    pendingPromotion = null;
    if (exitTimer !== null) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    if (removeTimer !== null) {
      clearTimeout(removeTimer);
      removeTimer = null;
    }
    void window.electron?.storage
      ?.clearHistory({ accountId: currentAccountId() })
      .catch((error) => {
        logger.warn('HistoryStore', 'Clear history failed', error);
      });
  };

  /** 删除单条播放历史（退场动画 → 250ms 后实际移除） */
  const removeEntry = (historyKey: string) => {
    removeEntries([historyKey]);
  };

  /** 批量删除播放历史（退场动画 → 250ms 后实际移除） */
  const removeEntries = (historyKeys: string[]) => {
    if (!historyKeys.length) return;
    void window.electron?.storage
      ?.removeHistoryEntries({ accountId: currentAccountId(), historyKeys })
      .catch((error) => {
        logger.warn('HistoryStore', 'Remove history failed', error);
      });
    removingKeys.value = new Set([...removingKeys.value, ...historyKeys]);
    if (removeTimer !== null) clearTimeout(removeTimer);
    removeTimer = setTimeout(() => {
      const keySet = removingKeys.value;
      entries.value = entries.value.filter((entry) => !keySet.has(entry.historyKey));
      removingKeys.value = new Set();
      removeTimer = null;
    }, EXIT_ANIM_MS);
  };

  /**
   * 合并历史删除本机记录（无退场动画）：等待存储层确认，失败时返回错误供上层重试。
   * 只删除传入的 historyKey——删除期间同一首歌的新播放会生成新的 historyKey，不会被误删。
   */
  const removeStoredEntries = async (
    historyKeys: string[],
  ): Promise<{ ok: boolean; error?: string }> => {
    const keys = [...new Set(historyKeys.filter((key) => Boolean(key)))];
    if (!keys.length) return { ok: true };
    const storage = window.electron?.storage;
    if (!storage?.removeHistoryEntries) return { ok: false, error: '本机播放历史暂不可用' };
    const accountId = currentAccountId();
    const requestGeneration = generation;
    try {
      const result = await storage.removeHistoryEntries({ accountId, historyKeys: keys });
      if (result && (result as { ok?: boolean }).ok === false) {
        return { ok: false, error: '本机播放历史删除失败' };
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error && error.message ? error.message : '本机播放历史删除失败',
      };
    }
    if (requestGeneration === generation && currentAccountId() === accountId) {
      const keySet = new Set(keys);
      entries.value = entries.value.filter((entry) => !keySet.has(entry.historyKey));
    }
    return { ok: true };
  };

  /** 获取全部条目（返回副本，避免外部修改响应式数组） */
  const getAllEntries = (): LocalHistoryEntry[] => [...entries.value];

  /** 分页获取条目 */
  const getEntries = (options?: { offset?: number; limit?: number }): LocalHistoryEntry[] => {
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? entries.value.length;
    return entries.value.slice(offset, offset + limit);
  };

  return {
    entries,
    maxEntries,
    hydrated,
    loadState,
    clearVersion,
    listenedTotalMs,
    playRecordVersion,
    promotedKey,
    removingKeys,
    hydrate,
    completeMetadata,
    recordPlay,
    addListenTime,
    clear,
    removeEntry,
    removeEntries,
    removeStoredEntries,
    getAllEntries,
    getEntries,
  };
});
