<script setup lang="ts">
import { computed } from 'vue';
import { Icon } from '@iconify/vue';
import Cover from '@/components/ui/Cover.vue';
import { usePlaylistStore, type SetPlaybackQueueOptions } from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { useToastStore } from '@/stores/toast';
import { getSongPrivilegeTags, getSongQualityTag, isPlayableSong } from '@/utils/song';
import { playSongInContext, replaceQueueAndPlay } from '@/utils/playback';
import { iconHeart, iconHeartFilled, iconPause, iconPlay } from '@/icons';
import type { Song } from '@/models/song';

interface Props {
  song: Song;
  contextSongs: Song[];
  queueOptions: SetPlaybackQueueOptions;
  /** 单击打开详情（3107 概念免费听） */
  openOnClick?: boolean;
  /** 播放交由外部处理（3107 走概念免费听队列） */
  customPlayback?: boolean;
  onOpen?: () => void;
  onCustomPlay?: () => void | Promise<void>;
}

const props = withDefaults(defineProps<Props>(), {
  openOnClick: false,
  customPlayback: false,
  onOpen: undefined,
  onCustomPlay: undefined,
});

const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const toastStore = useToastStore();

const songId = computed(() => String(props.song.id ?? ''));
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
const coverUrl = computed(() => props.song.coverUrl || props.song.cover || '');
const recommendation = computed(() => props.song.recommendation);
const reason = computed(() =>
  String(recommendation.value?.detail || recommendation.value?.headline || '')
    .replace(/\s+/g, ' ')
    .trim(),
);
const curatorName = computed(() => String(recommendation.value?.curator?.name ?? '').trim());
const reasonText = computed(() => {
  if (!reason.value) return '';
  return curatorName.value ? `${curatorName.value} 推荐 · ${reason.value}` : reason.value;
});
const playable = computed(() => isPlayableSong(props.song));
const privilegeTags = computed(() => getSongPrivilegeTags(props.song));
const qualityLabel = computed(() => getSongQualityTag(props.song));
const favorite = computed(() => playlistStore.isFavoriteSong(props.song));
const current = computed(() => String(playerStore.currentTrackId ?? '') === songId.value);
const pending = computed(() => current.value && Boolean(playerStore.playbackIsLoading));
const playing = computed(() => current.value && playerStore.isPlaying);

const playSong = async () => {
  if (!playable.value) {
    toastStore.unavailable('当前歌曲');
    return;
  }
  try {
    const context = props.contextSongs.slice();
    const played =
      settingStore.playbackQueueMode === 'context'
        ? await replaceQueueAndPlay(
            playlistStore,
            playerStore,
            context,
            0,
            props.song,
            props.queueOptions,
          )
        : await playSongInContext(
            playlistStore,
            playerStore,
            props.song,
            context,
            0,
            props.queueOptions,
          );
    if (!played) toastStore.unavailable('当前歌曲');
  } catch {
    toastStore.actionFailed('播放');
  }
};

const handleCoverPlay = async () => {
  if (props.customPlayback) {
    await props.onCustomPlay?.();
    return;
  }
  if (current.value) {
    await playerStore.togglePlay();
    return;
  }
  await playSong();
};

const handleDoubleTap = async () => {
  if (pending.value) return;
  if (props.customPlayback) {
    await props.onCustomPlay?.();
    return;
  }
  await playSong();
};

const handleRowClick = () => {
  if (props.openOnClick) props.onOpen?.();
};

const toggleFavorite = async () => {
  try {
    if (favorite.value) await playlistStore.removeFavoriteSong(props.song);
    else await playlistStore.addToFavorites(props.song);
  } catch {
    toastStore.actionFailed('操作');
  }
};
</script>

<template>
  <div
    class="recommendation-song-row group flex min-w-0 cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] p-1.5"
    :class="{ 'is-open': openOnClick }"
    :style="{ opacity: playable ? 1 : 0.45 }"
    @click="handleRowClick"
    @dblclick="handleDoubleTap"
  >
    <div class="relative h-[54px] w-[54px] flex-none overflow-hidden rounded-[var(--radius-media)]">
      <Cover :url="coverUrl" :size="120" class="h-full w-full" />
      <button
        type="button"
        class="row-play-btn absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100"
        :class="{ 'opacity-100': pending }"
        :disabled="pending"
        :aria-label="playing ? '暂停' : '播放'"
        :title="playing ? '暂停' : '播放'"
        @click.stop="handleCoverPlay"
      >
        <Icon :icon="playing ? iconPause : iconPlay" width="18" height="18" />
      </button>
    </div>

    <div class="flex min-w-0 flex-1 flex-col justify-center gap-0.5 overflow-hidden">
      <div class="flex min-w-0 items-center gap-1">
        <span
          class="truncate text-[13px] font-semibold"
          :class="current ? 'text-[var(--color-primary-text)]' : 'text-[var(--color-text-main)]'"
          >{{ title }}</span
        >
        <span
          v-for="tag in privilegeTags"
          :key="tag.label"
          class="flex-none rounded px-1 text-[10px] font-semibold leading-4"
          :style="{ color: tag.color, backgroundColor: `${tag.color}1a` }"
          >{{ tag.label }}</span
        >
        <span
          v-if="qualityLabel"
          class="flex-none rounded bg-[#06B6D41a] px-1 text-[10px] font-semibold leading-4 text-[#06B6D4]"
          >{{ qualityLabel }}</span
        >
      </div>
      <span class="truncate text-[12px] text-[var(--color-text-secondary)]">{{ artistText }}</span>
      <span v-if="reasonText" class="truncate text-[10px] text-[var(--color-text-secondary)]">{{
        reasonText
      }}</span>
    </div>

    <button
      type="button"
      class="flex h-8 w-8 flex-none items-center justify-center rounded-full transition-colors"
      :class="favorite ? 'text-[#ef4444]' : 'hover:text-red-600'"
      :aria-label="favorite ? '取消收藏' : '收藏'"
      :title="favorite ? '取消收藏' : '收藏'"
      @click.stop="toggleFavorite"
    >
      <Icon :icon="favorite ? iconHeartFilled : iconHeart" width="16" height="16" />
    </button>
  </div>
</template>

<style scoped>
.recommendation-song-row {
  transition: background-color var(--motion-duration-fast, 0.15s) ease;
}

.recommendation-song-row:hover {
  background: var(--row-hover-bg);
}
</style>
