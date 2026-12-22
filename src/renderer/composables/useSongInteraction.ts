import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { getPlayPageRelated } from '@/api/music';
import { useUserStore } from '@/stores/user';
import { parseSongInteraction, type SongInteraction } from '@/utils/songInteraction';

/** 互动标签页独立加载，离开页面或切换歌曲后拒绝迟到响应。 */
export function useSongInteraction(options: {
  songId: () => string;
  singerId: () => string;
  enabled: () => boolean;
}) {
  const userStore = useUserStore();
  const songId = computed(() => (/^[1-9]\d*$/.test(options.songId()) ? options.songId() : ''));
  const singerId = computed(() =>
    /^[1-9]\d*$/.test(options.singerId()) ? options.singerId() : '',
  );
  const key = computed(() =>
    songId.value && singerId.value
      ? `${userStore.accountRevision}:${songId.value}:${singerId.value}`
      : '',
  );
  const data = ref<SongInteraction | null>(null);
  const loading = ref(false);
  const error = ref(false);
  let epoch = 0;
  let disposed = false;
  let loadedKey = '';

  const current = (generation: number, target: string) =>
    !disposed && epoch === generation && key.value === target && options.enabled();

  const load = async (force = false) => {
    const target = key.value;
    if (!target || !options.enabled() || disposed) return;
    // 仅在同一账号会话、歌曲与歌手组合内复用成功数据，重试时重新拉取。
    if (!force && loadedKey === target && data.value) return;
    const generation = epoch;
    loading.value = true;
    error.value = false;
    try {
      const result = parseSongInteraction(await getPlayPageRelated(songId.value, singerId.value));
      if (!current(generation, target)) return;
      data.value = result;
      loadedKey = target;
    } catch {
      if (current(generation, target)) error.value = true;
    } finally {
      if (current(generation, target)) loading.value = false;
    }
  };

  // 个人回忆不能跨账号显示：同步清空并使旧请求失效，加载仍交给下方合并调度且尊重 enabled。
  watch(
    () => userStore.accountRevision,
    () => {
      epoch++;
      data.value = null;
      loadedKey = '';
      loading.value = false;
      error.value = false;
    },
    { flush: 'sync' },
  );

  let previousKey = '';
  watch(
    [key, options.enabled],
    ([nextKey, enabled]) => {
      epoch++;
      loading.value = false;
      if (nextKey !== previousKey) {
        previousKey = nextKey;
        data.value = null;
        error.value = false;
        loadedKey = '';
      }
      if (enabled && nextKey && !disposed) void load();
    },
    // 歌曲与歌手标识通常在同一次详情刷新中一起变化，默认调度合并，避免中间组合触发多余请求。
    { immediate: true },
  );

  onBeforeUnmount(() => {
    disposed = true;
    epoch++;
  });

  return {
    songId,
    singerId,
    data,
    loading,
    error,
    retry: () => load(true),
  };
}
