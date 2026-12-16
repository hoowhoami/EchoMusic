<script setup lang="ts">
import { computed, ref } from 'vue';
import { useElementSize } from '@vueuse/core';
import { Icon } from '@iconify/vue';
import Cover from '@/components/ui/Cover.vue';
import { useRecommendationPlayback } from './useRecommendationPlayback';
import { iconHeart, iconHeartFilled, iconPause, iconPlay } from '@/icons';
import type { SetPlaybackQueueOptions } from '@/stores/playlist';
import type { Song } from '@/models/song';

interface Props {
  song: Song;
  contextSongs: Song[];
  queueOptions: SetPlaybackQueueOptions;
}

const props = defineProps<Props>();

const { playerStore, isFavorite, isCurrent, playOrToggle, toggleFavorite } =
  useRecommendationPlayback();

const title = computed(
  () =>
    String(props.song.name || props.song.title || '')
      .replace(/\s+/g, ' ')
      .trim() || '未知歌曲',
);
const artistText = computed(() =>
  String(props.song.artist ?? '')
    .replace(/\s+/g, ' ')
    .trim(),
);
const recommendation = computed(() => props.song.recommendation);
const reason = computed(() =>
  String(recommendation.value?.detail || recommendation.value?.headline || '')
    .replace(/\s+/g, ' ')
    .trim(),
);
const curator = computed(() => recommendation.value?.curator);
const curatorName = computed(() => String(curator.value?.name ?? '').trim());
const artworkUrl = computed(
  () => recommendation.value?.artworkUrl || props.song.coverUrl || props.song.cover || '',
);
const favorite = computed(() => isFavorite(props.song));
const current = computed(() => isCurrent(props.song));
const pending = computed(() => current.value && Boolean(playerStore.playbackIsLoading));
const playing = computed(() => current.value && playerStore.isPlaying);

const root = ref<HTMLElement | null>(null);
const { width: rootWidth, height: rootHeight } = useElementSize(root);
const artworkWidth = computed(() => Math.min(190, Math.floor(rootWidth.value * 0.42)));
const artworkHeight = computed(() =>
  Math.min(rootHeight.value || artworkWidth.value * 1.33, Math.floor((artworkWidth.value * 4) / 3)),
);

const handlePlay = () => {
  void playOrToggle(props.song, props.contextSongs, props.queueOptions);
};
</script>

<template>
  <div ref="root" class="recommendation-feature-song group flex h-full min-w-0 gap-4">
    <div
      class="relative flex-none self-start overflow-hidden rounded-[var(--radius-media)]"
      :style="{ width: `${artworkWidth}px`, height: `${artworkHeight}px` }"
    >
      <Cover :url="artworkUrl" :size="300" class="h-full w-full" />
      <button
        type="button"
        class="absolute left-1/2 top-1/2 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-[var(--radius-control)] bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100 disabled:opacity-100"
        :class="{ 'opacity-100': pending }"
        :disabled="pending"
        :aria-label="playing ? '暂停' : '播放'"
        :title="playing ? '暂停' : '播放'"
        @click.stop="handlePlay"
      >
        <Icon :icon="playing ? iconPause : iconPlay" width="16" height="16" />
      </button>
    </div>

    <div class="flex min-w-0 flex-1 flex-col gap-[7px] overflow-hidden">
      <div class="flex min-w-0 items-center gap-1">
        <span
          class="min-w-0 flex-1 truncate text-[17px] font-semibold text-[var(--color-text-main)]"
          >{{ title }}</span
        >
        <button
          type="button"
          class="flex h-8 w-8 flex-none items-center justify-center rounded-full transition-colors"
          :class="favorite ? 'text-[#ef4444]' : 'hover:text-red-600'"
          :aria-label="favorite ? '取消收藏' : '收藏'"
          :title="favorite ? '取消收藏' : '收藏'"
          @click.stop="toggleFavorite(song)"
        >
          <Icon :icon="favorite ? iconHeartFilled : iconHeart" width="16" height="16" />
        </button>
      </div>
      <span class="truncate text-[12px] text-[var(--color-text-secondary)]">{{ artistText }}</span>
      <p
        v-if="reason"
        class="line-clamp-4 text-[13px] leading-[1.4] text-[var(--color-text-secondary)]"
      >
        {{ reason }}
      </p>
      <div v-if="curatorName" class="mt-auto flex min-w-0 items-center gap-1.5">
        <div class="h-5 w-5 flex-none overflow-hidden rounded-full">
          <Cover
            :url="curator?.avatarUrl || ''"
            :size="40"
            :borderRadius="999"
            class="h-full w-full"
          />
        </div>
        <span class="truncate text-[10px] text-[var(--color-text-secondary)]"
          >{{ curatorName }} 推荐</span
        >
      </div>
    </div>
  </div>
</template>
