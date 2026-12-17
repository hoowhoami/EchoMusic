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
  sleeveHeight: number;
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
const curatorName = computed(() => String(recommendation.value?.curator?.name ?? '').trim());
const curatorText = computed(() => (curatorName.value ? `${curatorName.value} 推荐` : ''));
const artworkUrl = computed(
  () => recommendation.value?.artworkUrl || props.song.coverUrl || props.song.cover || '',
);
const favorite = computed(() => isFavorite(props.song));
const current = computed(() => isCurrent(props.song));
const pending = computed(() => current.value && Boolean(playerStore.playbackIsLoading));
const playing = computed(() => current.value && playerStore.isPlaying);

const handlePlay = () => {
  void playOrToggle(props.song, props.contextSongs, props.queueOptions);
};

// 专辑封面按可用区域取正方形（等价 Next album: min(parent.width - 8, parent.height)）
const artworkArea = ref<HTMLElement | null>(null);
const { width: areaWidth, height: areaHeight } = useElementSize(artworkArea);
const artworkSize = computed(() => Math.max(0, Math.min(areaWidth.value - 8, areaHeight.value)));
</script>

<template>
  <div class="recommendation-vip-song group flex h-full min-w-0 flex-col gap-2">
    <div
      class="flex min-w-0 flex-col gap-1 rounded-[var(--radius-card)] p-4"
      :style="{
        height: `${sleeveHeight}px`,
        background:
          'color-mix(in srgb, color-mix(in srgb, var(--color-bg-main) 93%, var(--color-text-main) 7%) 88%, var(--color-primary) 12%)',
      }"
    >
      <div class="flex min-w-0 items-center gap-1">
        <span
          class="min-w-0 flex-1 truncate text-[14px] font-medium text-[var(--color-text-main)]"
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
      <div ref="artworkArea" class="relative mt-2 flex min-h-0 flex-1 items-center justify-center">
        <div
          class="relative flex-none overflow-hidden rounded-[2px]"
          :style="{ width: `${artworkSize}px`, height: `${artworkSize}px` }"
        >
          <div
            class="paper-edge absolute left-[7px] top-[5px] rounded-[2px]"
            :style="{ width: `${artworkSize}px`, height: `${Math.max(0, artworkSize - 10)}px` }"
          ></div>
          <Cover :url="artworkUrl" :size="300" :borderRadius="2" class="relative h-full w-full" />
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
      </div>
    </div>
    <div class="flex min-w-0 flex-col gap-1">
      <span class="truncate text-[12px] text-[var(--color-text-main)]">{{ reason }}</span>
      <span class="truncate text-[10px] text-[var(--color-text-secondary)]">{{ curatorText }}</span>
    </div>
  </div>
</template>

<style scoped>
.paper-edge {
  background: color-mix(in srgb, var(--color-primary) 14%, transparent);
}
</style>
