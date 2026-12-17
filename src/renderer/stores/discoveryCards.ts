/**
 * 首页「歌曲推荐」推荐卡片的数据与请求状态机（对齐 EchoMusicNext DiscoveryService）。
 *
 * - 卡片数据按 key 缓存，但进入首页（新页面实例）时整体重置，与 Next setPage('home') 一致；
 * - 只有处于可见/详情需求的卡片才会发起请求，最多同时 3 个请求；
 * - 卡片状态：0 空闲 / 1 加载中 / 2 已就绪 / 3 失败（同 Next DiscoveryService::State）。
 */
import { reactive } from 'vue';
import { defineStore } from 'pinia';
import { getDiscoveryCard, getNewSongCatalog } from '@/api/discovery';
import { getEverydayRecommend, getEverydayStyleRecommend } from '@/api/music';
import type { Song } from '@/models/song';
import {
  NEW_SONG_TABS,
  deriveDiscoveryCardSubtitle,
  parseDailyRecommendPayload,
  parseDiscoveryCardPayload,
  parseNewSongsPage,
  parseStyleRecommendPayload,
  resolveDiscoveryCardTitle,
  type DiscoveryCardGroup,
  type DiscoveryStyleGroup,
} from '@/utils/discoveryCards';

export const CARD_IDLE = 0;
export const CARD_LOADING = 1;
export const CARD_READY = 2;
export const CARD_ERROR = 3;

/** 同时进行的卡片请求上限（对齐 Next requestCard：最多三个独立卡片请求）。 */
const MAX_CARD_REQUESTS = 3;

export interface NewSongTabRecord {
  status: number;
  error: string;
  songs: Song[];
  total?: number;
  page: number;
  hasMore: boolean;
  loadingMore: boolean;
  subtitle: string;
}

export interface DiscoveryCardRecord {
  key: string;
  status: number;
  error: string;
  providerTitle: string;
  subtitle: string;
  songs: Song[];
  groups: DiscoveryCardGroup[];
  count?: number;
  hasMore: boolean;
  loadingMore: boolean;
  /** 新歌速递当前 Tab 与各 Tab 的分页缓存 */
  tab: number;
  tabs: Record<number, NewSongTabRecord>;
  /** 风格推荐分组与已选标签 */
  styleGroups: DiscoveryStyleGroup[];
  selectedTags: string[];
  /** 每日推荐日期（yyyy-MM-dd）与副标题 */
  dailyDate: string;
  dailySubtitle: string;
}

const createNewTab = (): NewSongTabRecord => ({
  status: CARD_IDLE,
  error: '',
  songs: [],
  total: undefined,
  page: 0,
  hasMore: false,
  loadingMore: false,
  subtitle: '',
});

const createCardRecord = (key: string): DiscoveryCardRecord => ({
  key,
  status: key === 'fm' ? CARD_READY : CARD_IDLE,
  error: '',
  providerTitle: '',
  subtitle: '',
  songs: [],
  groups: [],
  count: undefined,
  hasMore: false,
  loadingMore: false,
  tab: 0,
  tabs: {},
  styleGroups: [],
  selectedTags: [],
  dailyDate: '',
  dailySubtitle: '',
});

const readErrorMessage = (error: unknown): string => {
  const message = error instanceof Error ? error.message.trim() : '';
  if (message && !/^API Error:\s*\d+$/.test(message)) return message;
  return '推荐内容加载失败';
};

const collectDefaultStyleTags = (groups: DiscoveryStyleGroup[]): string[] => {
  const ids: string[] = [];
  for (const group of groups) {
    for (const tag of group.child) {
      if (tag.default && !ids.includes(tag.id)) ids.push(tag.id);
    }
  }
  return ids;
};

export const useDiscoveryCardsStore = defineStore('discoveryCards', () => {
  const cards = reactive<Record<string, DiscoveryCardRecord>>({});
  /** 当前处于需求中的卡片（首页可见卡片 / 推荐详情页当前卡片） */
  const demand = new Set<string>();
  /** 在途请求：requestKey → generation */
  const inflight = new Map<string, number>();
  const generations = new Map<string, number>();

  const ensureCard = (key: string): DiscoveryCardRecord => {
    if (!cards[key]) cards[key] = createCardRecord(key);
    return cards[key];
  };

  const bumpGeneration = (requestKey: string): number => {
    const next = (generations.get(requestKey) ?? 0) + 1;
    generations.set(requestKey, next);
    return next;
  };

  const isCurrent = (requestKey: string, generation: number) =>
    generations.get(requestKey) === generation;

  const ensureNewTab = (record: DiscoveryCardRecord, index: number): NewSongTabRecord => {
    if (!record.tabs[index]) record.tabs[index] = createNewTab();
    return record.tabs[index];
  };

  const syncNewCardView = (record: DiscoveryCardRecord) => {
    const tab = ensureNewTab(record, record.tab);
    record.status = tab.status;
    record.error = tab.error;
    record.songs = tab.songs;
    record.subtitle = tab.subtitle;
    record.hasMore = tab.hasMore;
    record.loadingMore = tab.loadingMore;
    record.groups = [];
  };

  const inflightCount = () => inflight.size;

  const finishRequest = (requestKey: string, generation: number) => {
    if (inflight.get(requestKey) === generation) inflight.delete(requestKey);
    pumpDemand();
  };

  const requestNumeric = async (record: DiscoveryCardRecord) => {
    const requestKey = record.key;
    if (inflightCount() >= MAX_CARD_REQUESTS) return;
    const generation = bumpGeneration(requestKey);
    inflight.set(requestKey, generation);
    record.status = CARD_LOADING;
    record.error = '';
    try {
      const payload = await getDiscoveryCard({ cardId: Number(record.key) });
      if (!isCurrent(requestKey, generation)) return;
      const data = parseDiscoveryCardPayload(record.key, payload);
      record.providerTitle = data.providerTitle;
      record.subtitle = data.subtitle;
      record.songs = data.songs;
      record.groups = data.groups;
      record.count = data.count;
      record.status = CARD_READY;
    } catch (error) {
      if (!isCurrent(requestKey, generation)) return;
      record.status = CARD_ERROR;
      record.error = readErrorMessage(error);
    } finally {
      finishRequest(requestKey, generation);
    }
  };

  const requestDaily = async (record: DiscoveryCardRecord) => {
    const requestKey = 'daily';
    if (inflightCount() >= MAX_CARD_REQUESTS) return;
    const generation = bumpGeneration(requestKey);
    inflight.set(requestKey, generation);
    record.status = CARD_LOADING;
    record.error = '';
    try {
      const payload = await getEverydayRecommend();
      if (!isCurrent(requestKey, generation)) return;
      const data = parseDailyRecommendPayload(payload);
      record.songs = data.songs;
      record.dailyDate = data.date;
      record.dailySubtitle = data.subtitle;
      record.status = CARD_READY;
    } catch (error) {
      if (!isCurrent(requestKey, generation)) return;
      record.status = CARD_ERROR;
      record.error = readErrorMessage(error);
    } finally {
      finishRequest(requestKey, generation);
    }
  };

  const requestStyle = async (record: DiscoveryCardRecord) => {
    const requestKey = 'style';
    if (inflightCount() >= MAX_CARD_REQUESTS) return;
    const generation = bumpGeneration(requestKey);
    inflight.set(requestKey, generation);
    record.status = CARD_LOADING;
    record.error = '';
    try {
      const payload = await getEverydayStyleRecommend({ tagids: record.selectedTags.join(',') });
      if (!isCurrent(requestKey, generation)) return;
      const data = parseStyleRecommendPayload(payload);
      const initial = record.styleGroups.length === 0;
      if (data.groups.length > 0) record.styleGroups = data.groups;
      if (initial && record.selectedTags.length === 0) {
        record.selectedTags = collectDefaultStyleTags(record.styleGroups);
      }
      record.songs = data.songs;
      record.status = CARD_READY;
    } catch (error) {
      if (!isCurrent(requestKey, generation)) return;
      record.status = CARD_ERROR;
      record.error = readErrorMessage(error);
    } finally {
      finishRequest(requestKey, generation);
    }
  };

  const requestNewTab = async (record: DiscoveryCardRecord, append: boolean) => {
    const index = record.tab;
    const tab = ensureNewTab(record, index);
    const requestKey = `new:${index}`;
    if (append) {
      if (!tab.hasMore || tab.loadingMore || tab.status !== CARD_READY) return;
    } else if (inflightCount() >= MAX_CARD_REQUESTS) {
      return;
    }
    const generation = bumpGeneration(requestKey);
    inflight.set(requestKey, generation);
    if (append) tab.loadingMore = true;
    else {
      tab.status = CARD_LOADING;
      tab.error = '';
    }
    if (record.tab === index) syncNewCardView(record);
    const page = append ? tab.page + 1 : 1;
    try {
      const payload = await getNewSongCatalog(NEW_SONG_TABS[index].rankId, page);
      if (!isCurrent(requestKey, generation)) return;
      const data = parseNewSongsPage(payload);
      const seen = new Set((append ? tab.songs : []).map((song) => String(song.id)));
      const fresh = data.songs.filter((song) => {
        const id = String(song.id);
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      tab.songs = append ? [...tab.songs, ...fresh] : fresh;
      if (data.total !== undefined) tab.total = data.total;
      else if (!append) tab.total = undefined;
      tab.page = page;
      tab.hasMore = fresh.length > 0 && (tab.total === undefined || tab.songs.length < tab.total);
      tab.loadingMore = false;
      tab.status = CARD_READY;
      if (!append) tab.subtitle = deriveDiscoveryCardSubtitle(record.key, tab.songs);
      if (record.tab === index) syncNewCardView(record);
    } catch (error) {
      if (!isCurrent(requestKey, generation)) return;
      if (append) {
        // 追加失败保留已有内容，只清掉加载更多状态（对齐 Next failCard 的追加语义）
        tab.loadingMore = false;
      } else {
        tab.status = CARD_ERROR;
        tab.error = readErrorMessage(error);
      }
      if (record.tab === index) syncNewCardView(record);
    } finally {
      finishRequest(requestKey, generation);
    }
  };

  const requestCard = async (key: string, append = false): Promise<void> => {
    const record = ensureCard(key);
    if (key === 'fm') {
      record.status = CARD_READY;
      return;
    }
    if (key === 'daily') return requestDaily(record);
    if (key === 'style') return requestStyle(record);
    if (key === 'new') return requestNewTab(record, append);
    return requestNumeric(record);
  };

  function pumpDemand() {
    if (inflightCount() >= MAX_CARD_REQUESTS) return;
    for (const key of Array.from(demand)) {
      if (inflightCount() >= MAX_CARD_REQUESTS) break;
      const record = cards[key];
      if (!record || record.status !== CARD_IDLE) continue;
      void requestCard(key);
    }
  }

  /** 卡片进入/离开需求（首页可见性或详情页打开）。 */
  const activateCard = (key: string, active: boolean) => {
    if (active) {
      demand.add(key);
      const record = ensureCard(key);
      if (key === 'fm') {
        record.status = CARD_READY;
        return;
      }
      if (record.status === CARD_IDLE) void requestCard(key);
    } else {
      demand.delete(key);
    }
  };

  /** 重新加载某张卡片（保留已有内容直到新响应返回）。 */
  const refreshCard = (key: string) => {
    const record = ensureCard(key);
    if (key === 'fm') return;
    if (key === 'new') {
      void requestNewTab(record, false);
      return;
    }
    void requestCard(key);
  };

  /** 切换新歌速递分类 Tab；首次打开该 Tab 时按需请求。 */
  const selectNewSongTab = (index: number) => {
    const record = ensureCard('new');
    if (index < 0 || index >= NEW_SONG_TABS.length || index === record.tab) return;
    record.tab = index;
    const tab = ensureNewTab(record, index);
    syncNewCardView(record);
    if (tab.status === CARD_IDLE && demand.has('new')) void requestNewTab(record, false);
  };

  /** 新歌速递加载更多（当前 Tab 下一页）。 */
  const loadMoreNewSongs = () => {
    const record = ensureCard('new');
    void requestNewTab(record, true);
  };

  /** 风格推荐切换标签并重新请求。 */
  const toggleStyleTag = (tagId: string) => {
    const record = ensureCard('style');
    const known = record.styleGroups.some((group) => group.child.some((tag) => tag.id === tagId));
    if (!known) return;
    record.selectedTags = record.selectedTags.includes(tagId)
      ? record.selectedTags.filter((value) => value !== tagId)
      : [...record.selectedTags, tagId];
    void requestStyle(record);
  };

  /** 进入首页：重置全部卡片数据与需求（对齐 Next setPage('home') 的新实例清空）。 */
  const enterHome = () => {
    demand.clear();
    for (const key of Array.from(generations.keys())) {
      generations.set(key, (generations.get(key) ?? 0) + 1);
    }
    inflight.clear();
    for (const key of Object.keys(cards)) delete cards[key];
  };

  /** 离开首页/详情：取消已无需求的可见标记（保留已加载数据）。 */
  const clearDemand = () => {
    demand.clear();
  };

  const card = (key: string): DiscoveryCardRecord => ensureCard(key);

  const cardTitle = (key: string, record?: DiscoveryCardRecord): string =>
    resolveDiscoveryCardTitle(key, record?.providerTitle ?? '');

  return {
    cards,
    ensureCard,
    card,
    cardTitle,
    activateCard,
    refreshCard,
    selectNewSongTab,
    loadMoreNewSongs,
    toggleStyleTag,
    enterHome,
    clearDemand,
  };
});
