import { reactive, watch } from 'vue';
import { defineStore } from 'pinia';
import { getYouthListenRank, getYouthListenRankTotal, getYouthPlayHistory } from '@/api/user';
import { useUserStore } from '@/stores/user';
import {
  extractCloudErrorMessage,
  normalizeYouthHistoryPage,
  normalizeYouthRankPage,
  normalizeYouthRankTotal,
  type CloudHistoryItem,
  type CloudHistoryRecord,
  type CloudRankItem,
} from '@/utils/cloudHistory';
import { userSessionSources } from '@/utils/userSession';

interface CloudSourceState {
  active: boolean;
  loading: boolean;
  loaded: boolean;
  hasMore: boolean;
  errorMessage: string;
  summary: Record<string, unknown>;
  records: CloudHistoryRecord[];
}

interface RankSourceState {
  active: boolean;
  loading: boolean;
  loaded: boolean;
  errorMessage: string;
  summary: Record<string, unknown>;
  items: CloudRankItem[];
}

type RankKind = 0 | 1;

/** 单次全量同步允许拉取的最大页数，防止异常游标/超大历史无限分页 */
export const MAX_CLOUD_HISTORY_PAGES = 100;

const createCloudState = (): CloudSourceState => ({
  active: false,
  loading: false,
  loaded: false,
  hasMore: false,
  errorMessage: '',
  summary: {},
  records: [],
});

const createRankState = (): RankSourceState => ({
  active: false,
  loading: false,
  loaded: false,
  errorMessage: '',
  summary: {},
  items: [],
});

/**
 * 云端历史 / 听歌排行数据源（对齐 EchoMusicNext 的 HistoryOnlineSource）：
 * - 云端历史按 bp 游标分页拉取，op=0 墓碑在日志顺序里移除记录；
 * - 删除云端记录成功后记录水位 deletedAt，过期快照不会复活已删除记录；
 * - 听歌排行分最近 7 天（0）与全部时间（1），总数与封面请求失败不影响榜单；
 * - 账号/会话变化时立即清空并作废在途请求。
 */
export const useHistoryOnlineStore = defineStore('historyOnline', () => {
  const userStore = useUserStore();

  const cloud = reactive<CloudSourceState>(createCloudState());
  const week = reactive<RankSourceState>(createRankState());
  const all = reactive<RankSourceState>(createRankState());
  const rankSources: Record<RankKind, RankSourceState> = { 0: week, 1: all };

  /** 发布中的云端记录（按 id 索引） */
  let cloudPublished = new Map<string, CloudHistoryRecord>();
  /** 已确认删除的水位：id -> operatedAt(ms)，不早于该时间的旧记录不得复活 */
  const cloudDeletedAt = new Map<string, number>();
  let cloudSequence = 0;
  let cloudCursor = '';
  let cloudRefreshPending = false;
  let cloudReplace = true;
  let cloudEpoch = 0;

  const rankEpoch: Record<RankKind, number> = { 0: 0, 1: 0 };
  const rankPageSummary: Record<RankKind, Record<string, unknown>> = { 0: {}, 1: {} };
  const rankTotalSummary: Record<RankKind, Record<string, unknown>> = { 0: {}, 1: {} };
  const rankTotalPending: Record<RankKind, boolean> = { 0: false, 1: false };
  const rankRefreshPending: Record<RankKind, boolean> = { 0: false, 1: false };

  let sessionGeneration = 0;

  const sessionSources = userSessionSources(userStore);
  const sessionKey = () => sessionSources.map((read) => String(read() ?? '')).join('|');

  const isAuthenticated = (): boolean => {
    if (!userStore.isLoggedIn) return false;
    const userid = String(userStore.info?.userid ?? userStore.info?.userId ?? '');
    return /^\d+$/.test(userid) && Number(userid) > 0 && Boolean(userStore.info?.token);
  };

  const publishCloud = () => {
    cloud.records = Array.from(cloudPublished.values())
      .map((record) => ({ ...record }))
      .sort((a, b) =>
        a.playedAt !== b.playedAt ? b.playedAt - a.playedAt : b.sequence - a.sequence,
      );
  };

  const setCloudPublished = (records: Map<string, CloudHistoryRecord>) => {
    cloudPublished = new Map(records);
    publishCloud();
  };

  const cancelCloud = () => {
    cloudEpoch += 1;
    cloud.loading = false;
  };

  /** 把一页云端日志事实按顺序应用到暂存表（含墓碑与删除水位判定）。 */
  const applyCloudFacts = (working: Map<string, CloudHistoryRecord>, items: CloudHistoryItem[]) => {
    for (const item of items) {
      const key = item.id;
      if (!key) continue;
      const sequence = ++cloudSequence;
      if (item.operation === 0) {
        working.delete(key);
        const deletedAt = cloudDeletedAt.get(key);
        // 日志里出现墓碑就代表删除已处理；缺 ot 的墓碑无法比较时间，也直接解除删除水位
        if (deletedAt !== undefined && (item.playedAt < 0 || item.playedAt >= deletedAt)) {
          cloudDeletedAt.delete(key);
        }
        continue;
      }
      const deletedAt = cloudDeletedAt.get(key);
      if (deletedAt !== undefined && item.playedAt <= deletedAt) continue;
      cloudDeletedAt.delete(key);
      const existing = working.get(key);
      // 旧记录不能覆盖已暂存的更新播放时间
      if (existing && item.playedAt < existing.playedAt) continue;
      working.set(key, {
        id: key,
        song: item.song,
        playedAt: item.playedAt,
        sequence,
        ...(item.playCount !== undefined ? { playCount: item.playCount } : {}),
      });
    }
  };

  const loadCloud = async (replace: boolean) => {
    if (!cloud.active || cloud.loading || !isAuthenticated()) return;
    cloudReplace = replace;
    const token = ++cloudEpoch;
    cloud.loading = true;
    cloud.errorMessage = '';
    const working = replace ? new Map<string, CloudHistoryRecord>() : new Map(cloudPublished);
    if (replace) cloudSequence = 0;
    let cursor = replace ? '' : cloudCursor;
    let pages = 0;
    try {
      for (;;) {
        const body = await getYouthPlayHistory(cursor || undefined);
        if (token !== cloudEpoch) return;
        const page = normalizeYouthHistoryPage(body);
        pages += 1;
        applyCloudFacts(working, page.items);
        cloud.summary = page.summary;
        const complete = !page.hasMore;
        // 刷新与增量都要求游标前进：重复游标会导致无限循环
        if (page.hasMore && (!page.cursor || page.cursor === cursor)) {
          cloudCursor = page.cursor;
          cloud.loaded = true;
          cloud.hasMore = false;
          cloud.errorMessage = '云端历史分页未前进，请刷新后重试';
          if (replace) cloudRefreshPending = false;
          return;
        }
        if (page.hasMore && pages >= MAX_CLOUD_HISTORY_PAGES) {
          cloudCursor = page.cursor;
          cloud.loaded = true;
          cloud.hasMore = false;
          cloud.errorMessage = '云端历史分页过多，请稍后重试';
          if (replace) cloudRefreshPending = false;
          return;
        }
        cursor = page.cursor;
        cloudCursor = cursor;
        cloud.hasMore = page.hasMore;
        if (complete) {
          setCloudPublished(working);
          cloud.loaded = true;
          if (replace) cloudRefreshPending = false;
          return;
        }
        // 冷启动先发布第一页前缀，避免整段同步期间列表空白；后续页完成后整体替换
        if (cloudPublished.size === 0) setCloudPublished(working);
      }
    } catch (error) {
      if (token !== cloudEpoch) return;
      cloud.errorMessage = extractCloudErrorMessage(error, '读取云端播放历史失败');
    } finally {
      if (token === cloudEpoch) cloud.loading = false;
    }
  };

  const setCloudActive = (active: boolean) => {
    cloud.active = active;
    if (!active) {
      cancelCloud();
      return;
    }
    if (cloudRefreshPending || (!cloud.loaded && !cloud.errorMessage)) {
      void loadCloud(cloudRefreshPending || cloudCursor === '');
    }
  };

  const refreshCloud = () => {
    // 页面显式刷新（重新挂载/刷新当前来源）时同时激活来源
    cloud.active = true;
    cancelCloud();
    cloudRefreshPending = true;
    cloud.errorMessage = '';
    void loadCloud(true);
  };

  const retryCloud = () => {
    if (cloud.loading || !cloud.active) return;
    cloud.errorMessage = '';
    void loadCloud(cloudReplace);
  };

  const loadMoreCloud = () => {
    if (!cloud.hasMore || cloud.errorMessage || cloud.loading || !cloud.active) return;
    void loadCloud(false);
  };

  /** 云端删除被确认后：作废旧读取、补水印、立即从已发布记录移除。 */
  const removeAcknowledgedCloud = (ids: Array<number | string>, operatedAt: number) => {
    cancelCloud();
    const deletedAt = operatedAt * 1000;
    let touched = false;
    for (const raw of ids) {
      const key = String(raw);
      if (!key) continue;
      cloudDeletedAt.set(key, deletedAt);
      if (cloudPublished.delete(key)) touched = true;
    }
    if (touched) publishCloud();
  };

  const applyRankSummary = (kind: RankKind) => {
    rankSources[kind].summary = { ...rankPageSummary[kind], ...rankTotalSummary[kind] };
  };

  const cancelRank = (kind: RankKind) => {
    rankEpoch[kind] += 1;
    rankSources[kind].loading = false;
  };

  const loadRank = async (kind: RankKind, replace: boolean) => {
    const source = rankSources[kind];
    if (!source.active || source.loading || !isAuthenticated()) return;
    const token = ++rankEpoch[kind];
    source.loading = true;
    source.errorMessage = '';
    if (!rankTotalPending[kind]) {
      rankTotalPending[kind] = true;
      const sessionToken = sessionGeneration;
      void getYouthListenRankTotal()
        .then((res) => {
          if (sessionToken !== sessionGeneration) return;
          const summary = normalizeYouthRankTotal(res);
          rankTotalSummary[kind] = { ...rankTotalSummary[kind], ...summary };
          applyRankSummary(kind);
        })
        .catch(() => {
          // 可选的总数/封面信息失败不影响榜单本体
        })
        .finally(() => {
          if (sessionToken === sessionGeneration) rankTotalPending[kind] = false;
        });
    }
    try {
      const body = await getYouthListenRank(kind);
      if (token !== rankEpoch[kind]) return;
      const page = normalizeYouthRankPage(body);
      rankPageSummary[kind] = page.summary;
      applyRankSummary(kind);
      source.items = page.items;
      source.loaded = true;
      if (replace) rankRefreshPending[kind] = false;
    } catch (error) {
      if (token !== rankEpoch[kind]) return;
      source.errorMessage = extractCloudErrorMessage(error, '读取听歌排行失败');
    } finally {
      if (token === rankEpoch[kind]) source.loading = false;
    }
  };

  const setRankActive = (kind: RankKind, active: boolean) => {
    const source = rankSources[kind];
    source.active = active;
    if (!active) {
      cancelRank(kind);
      return;
    }
    if (rankRefreshPending[kind] || (!source.loaded && !source.errorMessage)) {
      void loadRank(kind, true);
    }
  };

  const refreshRank = (kind: RankKind) => {
    const source = rankSources[kind];
    // 页面显式刷新时同时激活对应榜单来源
    source.active = true;
    cancelRank(kind);
    rankRefreshPending[kind] = true;
    source.errorMessage = '';
    void loadRank(kind, true);
  };

  const retryRank = (kind: RankKind) => {
    const source = rankSources[kind];
    if (source.loading || !source.active) return;
    source.errorMessage = '';
    void loadRank(kind, true);
  };

  const resetAll = () => {
    sessionGeneration += 1;
    cancelCloud();
    cloudPublished = new Map();
    cloudDeletedAt.clear();
    cloudSequence = 0;
    cloudCursor = '';
    cloudRefreshPending = false;
    cloudReplace = true;
    Object.assign(cloud, createCloudState());

    for (const kind of [0, 1] as const) {
      rankEpoch[kind] += 1;
      rankPageSummary[kind] = {};
      rankTotalSummary[kind] = {};
      rankTotalPending[kind] = false;
      rankRefreshPending[kind] = false;
      Object.assign(rankSources[kind], createRankState());
    }
  };

  // 会话（登录态/账号/令牌/账号修订）变化即清空所有账号级云端状态
  watch(
    sessionKey,
    () => {
      resetAll();
    },
    { flush: 'sync' },
  );

  return {
    cloud,
    week,
    all,
    isAuthenticated,
    setCloudActive,
    refreshCloud,
    retryCloud,
    loadMoreCloud,
    removeAcknowledgedCloud,
    setRankActive,
    refreshRank,
    retryRank,
    resetAll,
  };
});
