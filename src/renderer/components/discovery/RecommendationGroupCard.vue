<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Icon } from '@iconify/vue';
import Cover from '@/components/ui/Cover.vue';
import { getDiscoveryCard } from '@/api/discovery';
import { parseDiscoveryCardPayload, type DiscoveryCardGroup } from '@/utils/discoveryCards';
import { replaceQueueAndPlay } from '@/utils/playback';
import { useRecommendationPlayback } from './useRecommendationPlayback';
import { iconChevronRight, iconPause, iconPlay } from '@/icons';
import type { Song } from '@/models/song';

interface Props {
  group: DiscoveryCardGroup;
  cardKey: string;
  index: number;
  /** 卡片完整歌曲集合（分组按 startIndex/songCount 切片） */
  songs: Song[];
  /** 单分组卡片把「更多」提升到卡片头部时，组内不再重复显示 */
  promoteMore?: boolean;
}

const props = withDefaults(defineProps<Props>(), { promoteMore: false });

const router = useRouter();
const { playlistStore, playerStore, toastStore } = useRecommendationPlayback();
const busy = ref(false);

const accent = computed(() =>
  /^#[0-9a-fA-F]{6}$/.test(props.group.color || '') ? props.group.color : 'var(--color-primary)',
);

const queueKey = computed(() =>
  props.cardKey === '3103'
    ? `queue:recommendation-stream:3103:${props.group.id}`
    : `queue:recommendation:${props.cardKey}:group:${props.index}`,
);

const current = computed(() => {
  const queueId = playerStore.currentSourceQueueId;
  if (!queueId || queueId !== queueKey.value) return false;
  if (props.cardKey !== '3103') return true;
  const queue = playlistStore.getQueueById?.(queueKey.value);
  return !queue || queue.title === props.group.title;
});

const pending = computed(
  () => busy.value || (current.value && Boolean(playerStore.playbackIsLoading)),
);

const streamable = computed(() =>
  props.cardKey !== '3103' ? true : String(props.group.id ?? '').length > 0,
);

const moreEnabled = computed(() => props.group.songCount > 0 && streamable.value);

const groupSongs = () => {
  const start = Math.max(0, props.group.startIndex);
  return props.songs.slice(start, start + Math.max(0, props.group.songCount));
};

const loadFeedSongs = async (): Promise<Song[]> => {
  const payload = await getDiscoveryCard({
    cardId: 3103,
    tagid: props.group.id,
    detail: true,
    page: 1,
    pagesize: 30,
  });
  return parseDiscoveryCardPayload('3103', payload).songs;
};

const playGroup = async (songOffset = -1) => {
  if (busy.value || !moreEnabled.value) return;
  if (current.value && songOffset < 0) {
    if (!playerStore.playbackIsLoading) await playerStore.togglePlay();
    return;
  }
  busy.value = true;
  try {
    const list = props.cardKey === '3103' ? await loadFeedSongs() : groupSongs();
    if (list.length === 0) return;
    const requested = songOffset >= 0 ? list[songOffset] : undefined;
    const played = await replaceQueueAndPlay(playlistStore, playerStore, list, 0, requested, {
      queueId: queueKey.value,
      title: props.group.title || '',
      subtitle: props.group.description || '',
      coverUrl: props.group.coverUrl || list[0]?.coverUrl,
      type: 'recommendation',
    });
    if (!played) toastStore.unavailable('当前歌曲');
  } catch {
    toastStore.actionFailed('播放');
  } finally {
    busy.value = false;
  }
};

const openMore = () => {
  if (!moreEnabled.value) return;
  if (props.cardKey === 'new') {
    void router.push({ name: 'new-song' });
    return;
  }
  const query: Record<string, string> = { group: String(props.index) };
  if (props.cardKey === '3103') {
    query.tag = props.group.id;
    query.label = props.group.title;
    query.description = props.group.description;
  }
  void router.push({
    name: 'recommendation-detail',
    params: { key: props.cardKey },
    query,
  });
};
</script>

<template>
  <div class="recommendation-group-card group flex min-w-0 gap-4">
    <div
      class="relative aspect-square w-[36%] max-w-[180px] flex-none self-start overflow-hidden rounded-[var(--radius-media)]"
    >
      <Cover :url="group.coverUrl" :size="240" class="h-full w-full" />
      <button
        v-if="streamable"
        type="button"
        class="absolute left-1/2 top-1/2 flex h-10 w-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100 disabled:opacity-100"
        :class="{ 'opacity-100': pending }"
        :disabled="pending || !moreEnabled"
        :aria-label="current && !busy ? '暂停' : '播放'"
        :title="current && !busy ? '暂停' : '播放'"
        @click.stop="playGroup()"
      >
        <Icon
          :icon="current && !busy && !playerStore.playbackIsLoading ? iconPause : iconPlay"
          width="18"
          height="18"
        />
      </button>
    </div>

    <div class="flex min-w-0 flex-1 flex-col gap-2">
      <div class="flex min-w-0 items-center gap-2">
        <span class="truncate text-[21px] font-semibold leading-tight" :style="{ color: accent }">{{
          group.title
        }}</span>
        <button
          v-if="!promoteMore"
          type="button"
          class="ml-auto inline-flex flex-none items-center gap-0.5 rounded px-1 text-[11px] font-semibold text-[var(--color-text-secondary)] hover:text-[var(--color-text-main)] disabled:opacity-40"
          :disabled="!moreEnabled"
          aria-label="更多"
          @click.stop="openMore"
        >
          更多
          <Icon :icon="iconChevronRight" width="12" height="12" />
        </button>
      </div>
      <p
        v-if="group.description"
        class="line-clamp-2 text-[13px] leading-[1.4] text-[var(--color-text-secondary)]"
      >
        {{ group.description }}
      </p>
      <div class="flex min-w-0 flex-col gap-1">
        <button
          v-for="(song, songIndex) in group.preview"
          :key="`${song.id}-${songIndex}`"
          type="button"
          class="flex min-w-0 flex-col items-start rounded px-0.5 text-left hover:bg-[var(--row-hover-bg)]"
          :disabled="!song.id"
          @click.stop="playGroup(songIndex)"
        >
          <span class="w-full truncate text-[14px] font-medium text-[var(--color-text-main)]">{{
            song.title
          }}</span>
          <span
            v-if="song.artist"
            class="w-full truncate text-[11px] text-[var(--color-text-secondary)]"
            >{{ song.artist }}</span
          >
        </button>
      </div>
    </div>
  </div>
</template>
