import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { getSongExponent, getSongExponentRank, getSongExponentTrend } from '@/api/music';
import {
  parseSongExponentBase,
  parseSongExponentRanks,
  parseSongExponentTrend,
  type SongExponentBase,
  type SongExponentPoint,
  type SongExponentRank,
} from '@/utils/songExponent';

/** 数据标签页独立加载，三个区块互不阻塞；离开页面后拒绝迟到响应。 */
export function useSongExponent(options: { songId: () => string; enabled: () => boolean }) {
  const songId = computed(() => (/^[1-9]\d*$/.test(options.songId()) ? options.songId() : ''));
  const base = ref<SongExponentBase | null>(null);
  const ranks = ref<SongExponentRank[]>([]);
  const trend = ref<SongExponentPoint[]>([]);
  const days = ref<30 | 90 | 366>(30);
  const loadingBase = ref(false);
  const loadingRanks = ref(false);
  const loadingTrend = ref(false);
  const errorBase = ref(false);
  const errorRanks = ref(false);
  const errorTrend = ref(false);
  let epoch = 0;
  let trendGeneration = 0;
  let disposed = false;
  let baseLoaded = false;
  let ranksLoaded = false;
  // 每首歌仅保留三个时间窗口，切换时间范围时不重复请求已成功的数据。
  const trendCache = new Map<30 | 90 | 366, SongExponentPoint[]>();
  const current = (generation: number, id: string) =>
    !disposed && epoch === generation && songId.value === id && options.enabled();

  const loadBase = async (force = false) => {
    if (
      !songId.value ||
      !options.enabled() ||
      disposed ||
      loadingBase.value ||
      (baseLoaded && !force)
    )
      return;
    const generation = epoch;
    const id = songId.value;
    loadingBase.value = true;
    errorBase.value = false;
    try {
      const result = parseSongExponentBase(await getSongExponent(id));
      if (!current(generation, id)) return;
      base.value = result;
      baseLoaded = true;
    } catch {
      if (current(generation, id)) errorBase.value = true;
    } finally {
      if (current(generation, id)) loadingBase.value = false;
    }
  };

  const loadRanks = async (force = false) => {
    if (
      !songId.value ||
      !options.enabled() ||
      disposed ||
      loadingRanks.value ||
      (ranksLoaded && !force)
    )
      return;
    const generation = epoch;
    const id = songId.value;
    loadingRanks.value = true;
    errorRanks.value = false;
    try {
      const result = parseSongExponentRanks(await getSongExponentRank(id));
      if (!current(generation, id)) return;
      ranks.value = result;
      ranksLoaded = true;
    } catch {
      if (current(generation, id)) errorRanks.value = true;
    } finally {
      if (current(generation, id)) loadingRanks.value = false;
    }
  };

  const loadTrend = async (force = false) => {
    if (!songId.value || !options.enabled() || disposed) return;
    const window = days.value;
    const token = ++trendGeneration;
    errorTrend.value = false;
    const cached = trendCache.get(window);
    trend.value = cached ?? [];
    if (cached && !force) {
      loadingTrend.value = false;
      return;
    }
    const generation = epoch;
    const id = songId.value;
    loadingTrend.value = true;
    try {
      const result = parseSongExponentTrend(await getSongExponentTrend(id, window));
      if (!current(generation, id) || token !== trendGeneration) return;
      trendCache.set(window, result);
      trend.value = result;
    } catch {
      if (current(generation, id) && token === trendGeneration) errorTrend.value = true;
    } finally {
      if (current(generation, id) && token === trendGeneration) loadingTrend.value = false;
    }
  };

  const reload = () => Promise.all([loadBase(true), loadRanks(true), loadTrend(true)]);
  const selectDays = (value: 30 | 90 | 366) => {
    days.value = value;
  };
  watch(
    days,
    () => {
      void loadTrend();
    },
    { flush: 'sync' },
  );
  watch(
    [songId, options.enabled],
    ([id, enabled], previous) => {
      epoch++;
      trendGeneration++;
      loadingBase.value = loadingRanks.value = loadingTrend.value = false;
      if (id !== previous?.[0]) {
        base.value = null;
        ranks.value = [];
        trend.value = [];
        errorBase.value = errorRanks.value = errorTrend.value = false;
        baseLoaded = ranksLoaded = false;
        trendCache.clear();
      }
      if (enabled && id && !disposed) {
        void loadBase();
        void loadRanks();
        void loadTrend();
      }
    },
    { immediate: true, flush: 'sync' },
  );
  onBeforeUnmount(() => {
    disposed = true;
    epoch++;
    trendGeneration++;
  });

  return {
    base,
    ranks,
    trend,
    days,
    loadingBase,
    loadingRanks,
    loadingTrend,
    errorBase,
    errorRanks,
    errorTrend,
    selectDays,
    reload,
    retryBase: () => loadBase(true),
    retryRanks: () => loadRanks(true),
    retryTrend: () => loadTrend(true),
  };
}
