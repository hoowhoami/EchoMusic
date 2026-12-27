<script setup lang="ts">
import { computed } from 'vue';
import { usePlayerControls } from '@/composables/usePlayerControls';
import DynamicAlbumCover from '@/components/music/DynamicAlbumCover.vue';
import { usePlayerStore } from '@/stores/player';
import { useLyricStore } from '@/stores/lyric';
import LyricScroller from './LyricScroller.vue';
import { useLyricSkin } from './composables/useLyricSkin';
import {
  HOST_SKIN_KEYS,
  LYRIC_SKIN_COVER_DEFAULTS,
  hasCustomLyricSkinSecondaryColor,
  resolveLyricSkinColor,
  resolveLyricSkinSecondaryColor,
} from './skins/config';
import { resolvePlayedColor, resolveUnplayedColor } from './skins/colorOverride';
import './coverInteraction.css';
import { useCoverInteraction } from './composables/useCoverInteraction';
import CoverFrostedGlass from './CoverFrostedGlass.vue';

const { currentTrack } = usePlayerControls();
const playerStore = usePlayerStore();
const lyricStore = useLyricStore();
const { settings } = useLyricSkin(HOST_SKIN_KEYS.cover, LYRIC_SKIN_COVER_DEFAULTS);
const {
  coverSurfaceRef,
  handleCoverPointerEnter,
  handleCoverPointerMove,
  handleCoverPointerDown,
  handleCoverPointerUp,
  resetCoverPressure,
} = useCoverInteraction();

const props = defineProps<{
  /** 动态壁纸配色自带的歌词颜色；空值表示跟随皮肤设置。 */
  colorOverride?: string;
}>();

// 壁纸配色命中时覆盖已播/未播字色，未播字用同色半透明保留层次。
const playedColor = computed(() =>
  resolvePlayedColor(
    props.colorOverride,
    resolveLyricSkinColor(settings.value.playedColor, lyricStore.effectivePlayedColor),
  ),
);
const unplayedColor = computed(() =>
  resolveUnplayedColor(
    props.colorOverride,
    resolveLyricSkinColor(settings.value.unplayedColor, lyricStore.effectiveUnplayedColor),
  ),
);
// 副行仅在显式设置颜色或开启封面取色时下发自定义色，否则保留既有已播/未播叠加样式。
const secondaryColor = computed(() =>
  hasCustomLyricSkinSecondaryColor(settings.value)
    ? resolveLyricSkinSecondaryColor(settings.value, lyricStore.effectivePlayedColor)
    : '',
);
</script>

<template>
  <div class="cover-mode">
    <!-- 左侧：封面 + 歌曲信息 -->
    <section class="cover-side">
      <div
        class="cover-wrapper"
        data-lyric-cover
        @pointerenter="handleCoverPointerEnter"
        @pointermove="handleCoverPointerMove"
        @pointerdown="handleCoverPointerDown"
        @pointerup="handleCoverPointerUp"
        @pointerleave="resetCoverPressure"
        @pointercancel="resetCoverPressure"
      >
        <div ref="coverSurfaceRef" class="cover-surface lyric-cover-surface">
          <DynamicAlbumCover
            :enabled="settings.dynamicAlbumCover"
            :url="currentTrack?.coverUrl"
            :album-audio-id="currentTrack?.albumAudioId || currentTrack?.mixSongId"
            :album-id="currentTrack?.albumId"
            :active="playerStore.isPlaying"
            :size="800"
            :alt="currentTrack?.albumName || currentTrack?.name || '专辑封面'"
            class="cover-img"
          />
          <CoverFrostedGlass />
        </div>
      </div>
      <div class="song-info">
        <h1 class="song-title">{{ currentTrack?.name || '未在播放' }}</h1>
        <p class="song-artist">{{ currentTrack?.artist || '' }}</p>
      </div>
    </section>

    <!-- 右侧：歌词 -->
    <section class="lyric-side">
      <LyricScroller
        :font-scale="settings.fontScale"
        :font-weight-index="settings.fontWeightIndex"
        :played-color="playedColor"
        :unplayed-color="unplayedColor"
        :line-spacing-scale="settings.lineSpacingScale"
        :secondary-spacing-scale="settings.secondarySpacingScale"
        :secondary-color="secondaryColor"
      />
    </section>
  </div>
</template>

<style scoped>
.cover-mode {
  display: flex;
  gap: 32px;
  height: 100%;
  padding: 0 32px;
  max-width: 1400px;
  margin: 0 auto;
  width: 100%;
}

.cover-side {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: clamp(280px, 35%, 420px);
  padding: 24px 0;
}

.cover-wrapper {
  width: clamp(220px, 80%, 380px);
  aspect-ratio: 1;
  border-radius: var(--radius-media);
}

.cover-img {
  width: 100%;
  height: 100%;
}

.song-info {
  margin-top: 24px;
  text-align: center;
  width: 100%;
  max-width: 380px;
  padding: 0 16px;
}

.song-title {
  font-size: 22px;
  font-weight: 700;
  color: var(--color-text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.song-artist {
  margin-top: 6px;
  font-size: 14px;
  font-weight: 500;
  color: var(--color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sync-warning {
  margin-top: 8px;
  font-size: 11px;
  color: var(--lyric-warning-color);
  padding: 4px 12px;
  border-radius: 999px;
  background: var(--lyric-warning-bg);
  display: inline-block;
}

.lyric-side {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

@media (max-width: 768px) {
  .cover-mode {
    flex-direction: column;
    gap: 16px;
  }

  .cover-side {
    width: 100%;
    flex: 0 0 auto;
    padding: 16px 0 0;
  }

  .cover-wrapper {
    width: 160px;
  }

  .lyric-side {
    flex: 1;
  }
}
</style>
