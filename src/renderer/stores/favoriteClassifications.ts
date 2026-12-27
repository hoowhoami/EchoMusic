import { computed, ref, shallowRef, watch, onScopeDispose } from 'vue';
import { createFavoriteClassificationWorker } from '@/services/favoriteClassificationWorker';
import { defineStore } from 'pinia';
import type { Song } from '@/models/song';
import {
  extractClassificationErrorMessage,
  getFavoriteAudioCover,
  getFavoriteAudioExtend,
  getFavoriteClassificationSongs,
  getFavoriteClassificationVersion,
  type AudioCoverData,
  type AudioExtendData,
  type ClassificationDefinitionData,
  type ClassificationSongsData,
  type SongClassificationFact,
} from '@/api/favoriteClassifications';
import {
  classifyFavorites,
  resolveCollectedAtSeconds,
  resolveFavoriteClassificationSongId,
  type ClassificationCard,
  type ClassificationFactEntry,
  type ClassificationResult,
  type ClassificationRow,
} from '@/utils/favoriteClassificationRules';
import {
  FACT_LIFETIME_MS,
  indexedDbClassificationCache,
  type ClassificationCacheEntry,
  type ClassificationCacheStorage,
} from '@/utils/favoriteClassificationCache';
import { usePlaylistStore } from '@/stores/playlist';
import { useUserStore } from '@/stores/user';

const MAX_FACT_CACHE_SIZE = 12000;
const MAX_SERVER_CACHE_SIZE = 32;
const FACT_BATCH_SIZE = 50;
const MAX_FACT_ATTEMPTS = 3;
const MAX_CONSECUTIVE_BATCH_FAILURES = 3;
const MAX_COVER_CONCURRENCY = 3;
const MAX_SYNC_SECONDS = 86400;

interface CacheNode<V> {
  value: V;
  expiresAt: number;
  cost: number;
}

class TtlLruCache<K, V> {
  private readonly store = new Map<K, CacheNode<V>>();
  private readonly limit: number;
  private totalCost = 0;

  constructor(
    limit: number,
    private readonly byteLimit: number,
    private readonly costOf: (value: V) => number,
  ) {
    this.limit = limit;
  }

  private remove(key: K): void {
    const node = this.store.get(key);
    if (node) this.totalCost -= node.cost;
    this.store.delete(key);
  }

  private prune(): void {
    while (this.store.size > this.limit || this.totalCost > this.byteLimit) {
      const oldest = this.store.keys().next();
      if (oldest.done) break;
      this.remove(oldest.value);
    }
  }

  get(key: K, now = Date.now()): V | undefined {
    const node = this.store.get(key);
    if (!node) return undefined;
    if (node.expiresAt <= now) {
      this.remove(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, node);
    return node.value;
  }

  peek(key: K, now = Date.now()): V | undefined {
    const node = this.store.get(key);
    if (!node || node.expiresAt <= now) return undefined;
    return node.value;
  }

  set(key: K, value: V, ttlMs: number, now = Date.now()): void {
    if (ttlMs <= 0) return;
    this.remove(key);
    const cost = this.costOf(value);
    if (cost > this.byteLimit) return;
    this.store.set(key, { value, expiresAt: now + ttlMs, cost });
    this.totalCost += cost;
    this.prune();
  }

  /** 原地替换缓存值但不延长原过期时间（用于将原始特征升级为已匹配 Tags） */
  updateValue(key: K, value: V, now = Date.now()): void {
    const node = this.store.get(key);
    if (!node || node.expiresAt <= now) return;
    this.totalCost -= node.cost;
    node.value = value;
    node.cost = this.costOf(value);
    this.totalCost += node.cost;
    this.prune();
  }

  clear(): void {
    this.store.clear();
    this.totalCost = 0;
  }
}

export interface FavoriteClassificationsApi {
  getVersion(version: number, signal?: AbortSignal): Promise<ClassificationDefinitionData>;
  getSongs(cid: number, name: string, signal?: AbortSignal): Promise<ClassificationSongsData>;
  getExtend(ids: readonly string[], signal?: AbortSignal): Promise<AudioExtendData>;
  getCover(id: string, signal?: AbortSignal): Promise<AudioCoverData>;
}

export interface FavoriteClassificationsSource {
  getAccountId(): number;
  getSongs(): readonly Song[];
  isLoaded(): boolean;
  isLoading(): boolean;
  refreshFavorites(): void;
}

export interface FavoriteClassificationsDeps {
  api: FavoriteClassificationsApi;
  cache: ClassificationCacheStorage;
  source: FavoriteClassificationsSource;
  now?: () => number;
  /** 生产环境使用 Worker；测试可注入可控的异步任务来校验快照代次。 */
  classify?: (...args: Parameters<typeof classifyFavorites>) => Promise<ClassificationResult>;
  disposeWorker?: () => void;
}

const buildServerCacheKey = (cardKey: string, version: number) => `${cardKey}:${version}`;

const emptyCard = (): ClassificationCard => ({
  key: '',
  name: '',
  type: 0,
  version: 0,
  count: 0,
  first: '',
  ids: [],
  row: -1,
  local: false,
});

const isSameIdList = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

const computeSnapshotSignature = (songs: readonly Song[]): string => {
  const parts: string[] = new Array(songs.length);
  for (let i = 0; i < songs.length; i += 1) {
    const song = songs[i];
    parts[i] = `${resolveFavoriteClassificationSongId(song)}:${resolveCollectedAtSeconds(song)}`;
  }
  return parts.join(',');
};

/**
 * 创建收藏歌曲智能分类控制器（账号级常驻，完整复刻 Next FavoriteClassifications 状态机）。
 */
export const createFavoriteClassificationsController = (deps: FavoriteClassificationsDeps) => {
  const getNow = deps.now ?? (() => Date.now());
  const computeClassification =
    deps.classify ??
    (async (...args: Parameters<typeof classifyFavorites>) => classifyFavorites(...args));

  // 响应式状态（供页面与弹窗绑定）
  const rows = shallowRef<ClassificationRow[]>([]);
  const selected = shallowRef<ClassificationCard>(emptyCard());
  const selectedRow = ref(-1);
  const error = ref('');
  const pendingKey = ref('');
  const failedKey = ref('');
  const cardError = ref('');
  const totalCount = ref(0);
  const processedCount = ref(0);
  const organizing = ref(false);
  const appliedRevision = ref(0);
  const resetRevision = ref(0);
  const coverMap = ref<Record<string, string>>({});

  // 非响应式运行态
  let started = false;
  let dialogOpen = false;
  let waiting = false;
  let working = false;
  let requestInFlight = false;
  let stage: 'definitions' | 'facts' = 'definitions';
  let snapshotChanged = false;
  let lastSnapshotSignature = '';
  let sessionGen = 0;
  let workGen = 0;
  let cardGen = 0;
  let coverGen = 0;
  let backgroundAbort: AbortController | undefined;
  let cardAbort: AbortController | undefined;
  const coverAborts = new Set<AbortController>();
  let sourceWasComplete = false;

  let definition: ClassificationDefinitionData | null = null;
  let syncUntil = 0;
  const factCache = new TtlLruCache<string, ClassificationFactEntry>(
    MAX_FACT_CACHE_SIZE,
    8 * 1024 * 1024,
    (value) => JSON.stringify(value).length * 2,
  );
  const serverCache = new TtlLruCache<string, string[]>(
    MAX_SERVER_CACHE_SIZE,
    2 * 1024 * 1024,
    (value) => 1 + value.length * 8,
  );
  let activeFacts = new Map<string, ClassificationFactEntry>();
  let missingIds: string[] = [];
  let currentBatch: string[] = [];
  let consecutiveBatchFailures = 0;
  const attempts = new Map<string, number>();
  let positions = new Map<string, number>();
  let cards = new Map<string, ClassificationCard>();
  const coverQueue: string[] = [];
  let coverInFlight = 0;

  const selectedKey = computed(() => selected.value.key);
  const selectedName = computed(() => selected.value.name);
  const loading = computed(() => organizing.value || pendingKey.value.length > 0);

  const syncProgressState = () => {
    const total = positions.size;
    const inFlightBatch = requestInFlight && stage === 'facts' ? currentBatch.length : 0;
    totalCount.value = total;
    processedCount.value = Math.max(0, total - missingIds.length - inFlightBatch);
    organizing.value = requestInFlight || waiting || working;
  };

  const persistEntries = (scope: number, entries: ClassificationCacheEntry[]) => {
    if (entries.length === 0) return;
    void deps.cache.write(scope, entries).catch(() => {});
  };

  const cancelDialogWork = () => {
    cardGen += 1;
    cardAbort?.abort();
    cardAbort = undefined;
    for (const controller of coverAborts) controller.abort();
    coverAborts.clear();
    coverGen += 1;
    coverQueue.length = 0;
    coverInFlight = 0;
    pendingKey.value = '';
    failedKey.value = '';
    cardError.value = '';
    // 移除未取到封面的占位空串，下次打开弹窗允许重新请求
    const nextCovers: Record<string, string> = {};
    for (const [id, url] of Object.entries(coverMap.value)) {
      if (url) nextCovers[id] = url;
    }
    coverMap.value = nextCovers;
  };

  const cancelBackgroundWork = () => {
    workGen += 1;
    backgroundAbort?.abort();
    backgroundAbort = undefined;
    waiting = false;
    working = false;
    requestInFlight = false;
    snapshotChanged = false;
    missingIds = [];
    currentBatch = [];
    consecutiveBatchFailures = 0;
    activeFacts = new Map();
    error.value = '';
    syncProgressState();
  };

  const publish = (result: ClassificationResult) => {
    cards = result.cards;
    // 若正在请求的卡片已被新定义移除，放弃该在途选卡请求
    const activeCardKey = pendingKey.value || failedKey.value;
    if (activeCardKey && !cards.has(activeCardKey)) {
      cardGen += 1;
      cardAbort?.abort();
      cardAbort = undefined;
      pendingKey.value = '';
      failedKey.value = '';
      cardError.value = '';
    }

    const currentSelected = selected.value;
    const matchedCard = currentSelected.key ? cards.get(currentSelected.key) : undefined;
    selectedRow.value = matchedCard ? matchedCard.row : -1;

    if (
      currentSelected.local &&
      (matchedCard?.local || result.selectedKey === currentSelected.key)
    ) {
      const nextIds = matchedCard?.local ? matchedCard.ids : result.selectedIds;
      if (!isSameIdList(currentSelected.ids, nextIds)) {
        selected.value = {
          ...currentSelected,
          ids: nextIds,
          count: nextIds.length,
          row: matchedCard ? matchedCard.row : -1,
        };
      }
    }

    rows.value = result.rows;
  };

  const applyCard = (card: ClassificationCard) => {
    selectedRow.value = card.row;
    selected.value = card;
    pendingKey.value = '';
    failedKey.value = '';
    cardError.value = '';
    appliedRevision.value += 1;
  };

  const showServerCards = (token: number, session: number) => {
    if (token !== workGen || session !== sessionGen || !definition) return;
    working = true;
    syncProgressState();
    if (rows.value.length === 0) {
      publish(classifyFavorites([], definition, new Map(), '', Math.floor(getNow() / 1000)));
    }
    working = false;
    syncProgressState();
    void nextBatch(token, session);
  };

  const rebuild = async (token: number, session: number) => {
    if (token !== workGen || session !== sessionGen || !definition) return;
    working = true;
    syncProgressState();

    const currentSongs = deps.source.getSongs();
    const factsSnapshot = activeFacts;
    activeFacts = new Map();
    let result: ClassificationResult;
    try {
      result = await computeClassification(
        currentSongs,
        definition,
        factsSnapshot,
        selected.value.key,
        Math.floor(getNow() / 1000),
      );
    } catch (err) {
      if (token !== workGen || session !== sessionGen) return;
      working = false;
      error.value = extractClassificationErrorMessage(err, '智能分类整理失败');
      syncProgressState();
      return;
    }
    if (token !== workGen || session !== sessionGen) return;

    const now = getNow();
    for (const [id, tags] of result.matched.entries()) {
      factCache.updateValue(id, tags, now);
    }

    working = false;
    if (token !== workGen || session !== sessionGen) return;

    if (snapshotChanged) {
      void begin();
      return;
    }

    publish(result);
    syncProgressState();
  };

  const nextBatch = async (token: number, session: number) => {
    if (token !== workGen || session !== sessionGen) return;
    if (snapshotChanged) {
      void begin();
      return;
    }

    if (missingIds.length > 0 && definition?.visible !== false) {
      stage = 'facts';
      currentBatch = missingIds.slice(0, FACT_BATCH_SIZE);
      missingIds = missingIds.slice(currentBatch.length);
      requestInFlight = true;
      syncProgressState();

      try {
        const response = await deps.api.getExtend(currentBatch, backgroundAbort?.signal);
        if (token !== workGen || session !== sessionGen) return;
        requestInFlight = false;
        consecutiveBatchFailures = 0;

        const batchSet = new Set(currentBatch);
        const now = getNow();
        const expires = now + FACT_LIFETIME_MS;
        const cacheEntries: ClassificationCacheEntry[] = [];
        const items = Array.isArray(response?.items) ? response.items : [];

        for (const item of items) {
          const id = String(item?.id ?? '');
          if (!id || !batchSet.has(id) || Number(item?.status ?? 1) !== 1) continue;
          const cleanItem: SongClassificationFact = {
            id,
            published: item.published,
            language: item.language,
            year: item.year,
            genre: item.genre,
            attributes: item.attributes,
            bpm: item.bpm,
            artists: item.artists,
            status: item.status,
          };
          cacheEntries.push({
            key: id,
            expires,
            data: cleanItem as unknown as Record<string, unknown>,
          });
          factCache.set(id, cleanItem, FACT_LIFETIME_MS, now);
          activeFacts.set(id, cleanItem);
          attempts.delete(id);
        }

        persistEntries(0, cacheEntries);
        for (const id of currentBatch) {
          if (!activeFacts.has(id)) {
            attempts.set(id, (attempts.get(id) ?? 0) + 1);
          }
        }
        currentBatch = [];
        syncProgressState();
        void nextBatch(token, session);
        return;
      } catch (err) {
        if (token !== workGen || session !== sessionGen) return;
        requestInFlight = false;
        consecutiveBatchFailures += 1;
        error.value = extractClassificationErrorMessage(err, '部分歌曲的分类信息加载失败');
        for (const id of currentBatch) {
          attempts.set(id, (attempts.get(id) ?? 0) + 1);
        }
        currentBatch = [];
        syncProgressState();
        // 网络不可达等整批连续失败时及时熔断，避免离线环境继续刷完数十上百个必败批次
        if (consecutiveBatchFailures >= MAX_CONSECUTIVE_BATCH_FAILURES) {
          void rebuild(token, session);
          return;
        }
        void nextBatch(token, session);
        return;
      }
    }

    void rebuild(token, session);
  };

  const loadDefinitions = async (token: number, session: number) => {
    if (token !== workGen || session !== sessionGen) return;
    const now = getNow();
    if (definition && now < syncUntil) {
      showServerCards(token, session);
      return;
    }

    stage = 'definitions';
    requestInFlight = true;
    syncProgressState();

    try {
      const currentVersion = Number(definition?.version ?? 0);
      const result = await deps.api.getVersion(currentVersion, backgroundAbort?.signal);
      if (token !== workGen || session !== sessionGen) return;
      requestInFlight = false;

      const unchanged =
        definition !== null &&
        (result.visible ?? true) &&
        Number(result.version ?? 0) > 0 &&
        Number(result.version) === Number(definition.version) &&
        (!Array.isArray(result.cards) || result.cards.length === 0);

      if (!unchanged) {
        definition = result;
      }

      const rawSyncSeconds = Number(result.sync_seconds ?? 0);
      const clampedSeconds = Math.max(
        0,
        Math.min(MAX_SYNC_SECONDS, Number.isFinite(rawSyncSeconds) ? rawSyncSeconds : 0),
      );
      const ttlMs = clampedSeconds * 1000;
      const doneAt = getNow();
      syncUntil = doneAt + ttlMs;

      const account = deps.source.getAccountId();
      if (account > 0 && definition) {
        const persisted: ClassificationDefinitionData = {
          ...definition,
          sync_until: syncUntil,
        };
        persistEntries(account, [
          {
            key: 'definitions',
            expires: doneAt + FACT_LIFETIME_MS,
            data: persisted as unknown as Record<string, unknown>,
          },
        ]);
      }

      syncProgressState();
      showServerCards(token, session);
    } catch (err) {
      if (token !== workGen || session !== sessionGen) return;
      requestInFlight = false;
      error.value = extractClassificationErrorMessage(err, '智能分类加载失败');
      syncProgressState();
    }
  };

  const prepare = async (token: number, session: number) => {
    const currentSongs = deps.source.getSongs();
    const now = getNow();
    positions = new Map();
    activeFacts = new Map();
    missingIds = [];

    for (let i = 0; i < currentSongs.length; i += 1) {
      const id = resolveFavoriteClassificationSongId(currentSongs[i]);
      if (!id || positions.has(id)) continue;
      positions.set(id, i);
      const cached = factCache.get(id, now);
      if (cached) {
        activeFacts.set(id, cached);
      } else if ((attempts.get(id) ?? 0) < MAX_FACT_ATTEMPTS) {
        missingIds.push(id);
      }
    }

    const account = deps.source.getAccountId();
    if (!account || (missingIds.length === 0 && definition !== null)) {
      syncProgressState();
      void loadDefinitions(token, session);
      return;
    }

    working = true;
    syncProgressState();

    try {
      const entries = await deps.cache.read(account, missingIds);
      if (token !== workGen || session !== sessionGen) return;
      working = false;

      const loadedAt = getNow();
      for (const entry of entries) {
        // 系统时钟轻微回拨（NTP 校准）会导致 ttl 略超生命周期，钳制上限而非整批丢弃
        const ttl = Math.min(entry.expires - loadedAt, FACT_LIFETIME_MS);
        if (!Number.isFinite(ttl) || ttl <= 0) continue;
        if (entry.key === 'definitions') {
          if (definition === null) {
            const data = { ...(entry.data as ClassificationDefinitionData) };
            const until = Number(data.sync_until ?? 0);
            delete data.sync_until;
            definition = data;
            const remaining = Math.max(0, Math.min(MAX_SYNC_SECONDS * 1000, until - loadedAt));
            syncUntil = loadedAt + remaining;
          }
        } else if (entry.key.startsWith('songs:')) {
          const rawIds = Array.isArray(entry.data?.ids) ? entry.data.ids : [];
          const ids = rawIds.map((v) => String(v)).filter((v) => v.length > 0);
          serverCache.set(entry.key.slice(6), ids, ttl, loadedAt);
        } else {
          const fact = entry.data as unknown as SongClassificationFact;
          if (!entry.key || String(fact?.id ?? '') !== entry.key) continue;
          factCache.set(entry.key, fact, ttl, loadedAt);
          activeFacts.set(entry.key, fact);
        }
      }

      missingIds = missingIds.filter((id) => !activeFacts.has(id));
      syncProgressState();
      void loadDefinitions(token, session);
    } catch {
      if (token !== workGen || session !== sessionGen) return;
      working = false;
      syncProgressState();
      void loadDefinitions(token, session);
    }
  };

  const begin = () => {
    cancelBackgroundWork();
    const token = workGen;
    const session = sessionGen;
    backgroundAbort = new AbortController();
    sourceWasComplete = deps.source.isLoaded();
    positions = new Map();
    const currentSongs = deps.source.getSongs();
    lastSnapshotSignature = computeSnapshotSignature(currentSongs);

    if (!deps.source.isLoaded()) {
      waiting = deps.source.isLoading();
      if (!waiting) {
        error.value = '收藏歌曲尚未加载完成';
      }
      syncProgressState();
      return;
    }

    if (currentSongs.length === 0) {
      publish({
        cards: new Map(),
        rows: [],
        selectedKey: selected.value.key,
        selectedIds: [],
        matched: new Map(),
      });
      syncProgressState();
      return;
    }

    void prepare(token, session);
  };

  const start = () => {
    if (started) return;
    if (deps.source.getAccountId() <= 0) return;
    started = true;
    begin();
  };

  const open = () => {
    if (!started) start();
    if (!started) return;
    dialogOpen = true;
    if (!organizing.value && definition !== null && getNow() >= syncUntil) {
      begin();
    }
  };

  const close = () => {
    if (!dialogOpen) return;
    dialogOpen = false;
    cancelDialogWork();
  };

  const clearSelection = () => {
    close();
    selectedRow.value = -1;
    selected.value = emptyCard();
  };

  const reset = () => {
    sessionGen += 1;
    deps.disposeWorker?.();
    sourceWasComplete = false;
    resetRevision.value += 1;
    started = false;
    dialogOpen = false;
    cancelDialogWork();
    cancelBackgroundWork();
    positions = new Map();
    lastSnapshotSignature = '';
    definition = null;
    syncUntil = 0;
    factCache.clear();
    serverCache.clear();
    attempts.clear();
    coverMap.value = {};
    cards = new Map();
    selectedRow.value = -1;
    selected.value = emptyCard();
    rows.value = [];
    syncProgressState();
  };

  const retry = () => {
    if (!dialogOpen || loading.value) return;
    if (!deps.source.isLoaded()) {
      deps.source.refreshFavorites();
      begin();
    } else {
      attempts.clear();
      begin();
    }
  };

  const choose = async (key: string) => {
    if (!dialogOpen) return;
    if (!key) {
      cancelDialogWork();
      applyCard(emptyCard());
      return;
    }
    if (!cards.has(key) || key === pendingKey.value) return;

    // 切换卡片时取消前一个在途请求
    cardGen += 1;
    cardAbort?.abort();
    cardAbort = undefined;
    pendingKey.value = '';
    failedKey.value = '';
    cardError.value = '';

    const card = { ...cards.get(key)! };
    if (card.ids.length === 0 && card.version > 0) {
      const cachedIds = serverCache.get(buildServerCacheKey(key, card.version), getNow());
      if (cachedIds) {
        card.ids = cachedIds;
        applyCard(card);
        return;
      }
    }

    if (card.ids.length > 0) {
      applyCard(card);
      return;
    }

    const requestTicket = cardGen;
    const session = sessionGen;
    pendingKey.value = key;
    cardAbort = new AbortController();

    try {
      const response = await deps.api.getSongs(card.type, card.name, cardAbort.signal);
      if (requestTicket !== cardGen || session !== sessionGen || !dialogOpen) return;

      const items = Array.isArray(response?.items) ? response.items : [];
      const ids: string[] = [];
      for (const item of items) {
        const id = String(item?.id ?? '').trim();
        if (id && id !== '0') ids.push(id);
      }
      card.ids = ids;

      const version = Number(response?.version ?? 0);
      if (version > 0) {
        const cacheKey = buildServerCacheKey(card.key, version);
        const now = getNow();
        serverCache.set(cacheKey, ids, FACT_LIFETIME_MS, now);
        const account = deps.source.getAccountId();
        if (account > 0) {
          persistEntries(account, [
            {
              key: `songs:${cacheKey}`,
              expires: now + FACT_LIFETIME_MS,
              data: { ids },
            },
          ]);
        }
      }

      applyCard(card);
    } catch (err) {
      if (requestTicket !== cardGen || session !== sessionGen) return;
      pendingKey.value = '';
      failedKey.value = key;
      cardError.value = extractClassificationErrorMessage(err, '暂时无法获取这组歌曲');
    }
  };

  const pumpCovers = () => {
    while (dialogOpen && coverQueue.length > 0 && coverInFlight < MAX_COVER_CONCURRENCY) {
      const id = coverQueue.shift()!;
      const currentSongs = deps.source.getSongs();
      const idx = !snapshotChanged ? positions.get(id) : undefined;
      const indexedSong = idx !== undefined ? currentSongs[idx] : undefined;
      const localSong =
        indexedSong && resolveFavoriteClassificationSongId(indexedSong) === id
          ? indexedSong
          : currentSongs.find((song) => resolveFavoriteClassificationSongId(song) === id);
      const localCover = localSong
        ? String(localSong.coverUrl || localSong.cover || '').trim()
        : '';

      if (localCover) {
        coverMap.value = { ...coverMap.value, [id]: localCover };
        continue;
      }

      coverInFlight += 1;
      const ticket = coverGen;
      const session = sessionGen;
      const abort = new AbortController();
      coverAborts.add(abort);
      void deps.api
        .getCover(id, abort.signal)
        .then((res) => {
          coverAborts.delete(abort);
          if (ticket !== coverGen || session !== sessionGen) return;
          coverInFlight = Math.max(0, coverInFlight - 1);
          const url = String(res?.cover_url ?? '').trim();
          if (url) {
            coverMap.value = { ...coverMap.value, [id]: url };
          }
          pumpCovers();
        })
        .catch(() => {
          coverAborts.delete(abort);
          if (ticket !== coverGen || session !== sessionGen) return;
          coverInFlight = Math.max(0, coverInFlight - 1);
          pumpCovers();
        });
    }
  };

  const requestCover = (id: string) => {
    if (!dialogOpen || !id || Object.prototype.hasOwnProperty.call(coverMap.value, id)) return;
    coverMap.value = { ...coverMap.value, [id]: '' };
    coverQueue.push(id);
    pumpCovers();
  };

  const getCover = (id: string): string => coverMap.value[id] ?? '';

  /** 根据当前选中分类筛选歌曲（按分类卡片歌曲顺序排列并去重） */
  const filterSongs = (songs: readonly Song[]): Song[] => {
    const active = selected.value;
    if (!active.key) return songs.slice();

    const byId = new Map<string, Song>();
    for (let i = 0; i < songs.length; i += 1) {
      const id = resolveFavoriteClassificationSongId(songs[i]);
      if (id && !byId.has(id)) {
        byId.set(id, songs[i]);
      }
    }

    const filtered: Song[] = [];
    const seen = new Set<string>();
    for (const id of active.ids) {
      if (seen.has(id)) continue;
      const matched = byId.get(id);
      if (matched) {
        filtered.push(matched);
        seen.add(id);
      }
    }
    return filtered;
  };

  /** 当前分类对应的队列上下文（对齐 Next FavoritesService::projectSongs） */
  const queueContext = computed(() => {
    const key = selectedKey.value;
    if (!key) {
      return {
        queueId: 'queue:favorites',
        title: '我最喜爱',
        subtitle: '',
        type: 'playlist' as const,
      };
    }
    return {
      queueId: `queue:favorites:${key}`,
      title: `我最喜爱 · ${selectedName.value}`,
      subtitle: '',
      type: 'playlist' as const,
    };
  });

  /** 收藏快照或加载态变化时调用（与 Next FavoriteSongIndex 信号对齐） */
  const handleFavoritesChanged = () => {
    if (!started) return;
    if (waiting && !deps.source.isLoading()) {
      begin();
      return;
    }
    if (!deps.source.isLoaded()) return;
    if (!sourceWasComplete) {
      begin();
      return;
    }

    const currentSongs = deps.source.getSongs();
    const signature = computeSnapshotSignature(currentSongs);
    if (signature === lastSnapshotSignature) return;

    if (requestInFlight || working) {
      snapshotChanged = true;
      return;
    }
    begin();
  };

  const peekCachedFact = (id: string) => factCache.peek(id, getNow());

  return {
    rows,
    selectedKey,
    selectedName,
    selectedRow,
    loading,
    organizing,
    pendingKey,
    failedKey,
    cardError,
    processedCount,
    totalCount,
    error,
    appliedRevision,
    resetRevision,
    coverMap,
    queueContext,
    start,
    open,
    close,
    choose,
    retry,
    clearSelection,
    reset,
    requestCover,
    getCover,
    filterSongs,
    handleFavoritesChanged,
    peekCachedFact,
  };
};

export const useFavoriteClassificationsStore = defineStore('favoriteClassifications', () => {
  const playlistStore = usePlaylistStore();
  const userStore = useUserStore();

  const resolveAccountId = () => {
    if (!userStore.isLoggedIn) return 0;
    const raw = Number(userStore.info?.userid ?? userStore.info?.userId ?? 0);
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
  };

  const worker = createFavoriteClassificationWorker((...args) => classifyFavorites(...args));
  const controller = createFavoriteClassificationsController({
    classify: worker.classify,
    disposeWorker: worker.dispose,
    api: {
      getVersion: getFavoriteClassificationVersion,
      getSongs: getFavoriteClassificationSongs,
      getExtend: getFavoriteAudioExtend,
      getCover: getFavoriteAudioCover,
    },
    cache: indexedDbClassificationCache,
    source: {
      getAccountId: resolveAccountId,
      getSongs: () => playlistStore.favorites,
      isLoaded: () => playlistStore.favoritesLoaded,
      isLoading: () => playlistStore.favoritesLoading,
      refreshFavorites: () => {
        // 喜爱歌单元数据尚未拿到 listId 时（即便已有 queryId）统一先拉用户歌单（内部会补拉喜爱歌曲），
        // 避免仅有 queryId 时静默空操作或直接调 fetchLikedPlaylistSongs 命中空歌单分支清空收藏。
        void (async () => {
          if (!playlistStore.likedPlaylistListId) {
            await playlistStore.fetchUserPlaylists();
            return;
          }
          await playlistStore.fetchLikedPlaylistSongs(true);
        })().catch(() => {});
      },
    },
  });

  // 会话代次也必须隔离：同一账号重新登录或换令牌不能接收旧会话的在途结果。
  watch(
    () => [resolveAccountId(), userStore.accountRevision, userStore.info?.token] as const,
    (nextSession, previousSession) => {
      if (nextSession.some((value, index) => value !== previousSession[index])) {
        controller.reset();
      }
    },
    { flush: 'sync' },
  );

  // 收藏歌曲快照或加载态变化时后台协调（切 tab / 离开页面不中断）
  watch(
    () => [playlistStore.favorites, playlistStore.favoritesLoaded, playlistStore.favoritesLoading],
    () => {
      controller.handleFavoritesChanged();
    },
  );

  onScopeDispose(() => controller.reset());
  return controller;
});
