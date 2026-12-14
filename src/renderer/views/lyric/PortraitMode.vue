<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue';
import { useThrottleFn } from '@vueuse/core';
import { usePlayerControls } from '@/composables/usePlayerControls';
import { useSettingStore } from '@/stores/setting';
import { useLyricPortrait } from '@/composables/useLyricPortrait';
import { useLyricBackground } from './composables/useLyricBackground';
import { useLyricPageIsDark } from './composables/useLyricAppearance';
import { coverFallbackRevision } from '@/plugins/coverFallback';
import { resolveCoverDisplayUrl } from '@/utils/cover';
import Cover from '@/components/ui/Cover.vue';
import LyricScroller from './LyricScroller.vue';
import { portraitLyricCollapsed } from './portraitCollapseState';
import { useLyricStore } from '@/stores/lyric';
import { useLyricSkin } from './composables/useLyricSkin';
import {
  HOST_SKIN_KEYS,
  LYRIC_SKIN_PORTRAIT_DEFAULTS,
  resolveLyricSkinColor,
} from './skins/config';
import { resolvePlayedColor, resolveUnplayedColor } from './skins/colorOverride';
import { resolveLyricPageBackground } from '../../../shared/lyricPageBackground';

const { currentTrack } = usePlayerControls();
const settingStore = useSettingStore();
const lyricStore = useLyricStore();
const { settings } = useLyricSkin(HOST_SKIN_KEYS.portrait, LYRIC_SKIN_PORTRAIT_DEFAULTS);

const currentTrackLyricHash = computed(() =>
  String(currentTrack.value?.hash ?? currentTrack.value?.id ?? '').trim(),
);

// 背景主题色（无写真时使用）。兜底背景与遮罩直接消费 LyricPage 下发的分档变量，
// 避免与 LyricPage 的 lyricPalette 重复维护两份同值配置。
const coverUrl = computed(() => currentTrack.value?.coverUrl);
const lyricIsDark = useLyricPageIsDark();
const { backgroundColor } = useLyricBackground(coverUrl, lyricIsDark);
const fallbackBg = 'var(--lyric-page-bg, #1a1d22)';
const blurOverlayColor = 'var(--lyric-blur-overlay-bg, rgba(0, 0, 0, 0.5))';
const dimOverlayColor = 'var(--lyric-dim-overlay-bg, black)';
// 写真遮罩不透明度：浅色档深字落在普遍偏暗的写真相册上不可读，
// 遮罩（白色提亮）需要保留下限，避免用户把 backdropOpacity 调到 100 后完全无遮罩
const dimOverlayOpacity = computed(() => {
  const userOpacity = 1 - settings.value.backdropOpacity / 100;
  return lyricIsDark.value ? userOpacity : Math.max(0.4, userOpacity);
});
const displayCoverUrl = computed(() => {
  void coverFallbackRevision.value;
  return resolveCoverDisplayUrl(coverUrl.value, 400, { scope: 'lyric-background' });
});

// 模糊封面背景（无写真时的备选背景）：与播放页背景设置保持同一口径
// （除纯色档外的样式都需要封面兜底）。
const hasCoverBackground = computed(
  () =>
    resolveLyricPageBackground({
      style: settingStore.lyricPageBackgroundStyle,
      legacyBlur: settingStore.lyricPageBackgroundBlur,
      legacyRhythm: settingStore.lyricPageBackgroundRhythm,
    }).style !== 'solid',
);
const blurCoverUrl = computed(() => {
  if (!hasCoverBackground.value || !displayCoverUrl.value) return '';
  const url = displayCoverUrl.value;
  return url.replace(/\{size\}/g, '400').replace(/\/\d+(?=\/\d{8}\/)/, '/400');
});

// 写真
const {
  artistPortraitUrls,
  activePortraitUrl,
  hasPortraitGallery,
  portraitCounterLabel,
  showPreviousPortrait,
  showNextPortrait,
  ensureArtistBackdropForCurrentTrack,
  startPortraitCarousel,
  stopPortraitCarousel,
  dispose: disposePortrait,
} = useLyricPortrait({
  currentTrack,
  currentTrackLyricHash,
  carousel: {
    enabled: computed(() => Boolean(settings.value.carouselEnabled)),
    interval: computed(() => settings.value.carouselInterval),
  },
});

const portraitLayers = ref<[string, string]>(['', '']);
const visiblePortraitLayer = ref<0 | 1>(0);
const hasVisiblePortrait = computed(() =>
  Boolean(portraitLayers.value[0] || portraitLayers.value[1]),
);
const showCoverFallback = computed(
  () => Boolean(settings.value.portraitFallbackCover) && !hasVisiblePortrait.value,
);
const blurLayers = ref<[string, string]>(['', '']);
const visibleBlurLayer = ref<0 | 1>(0);
const hasVisibleBlur = computed(() => Boolean(blurLayers.value[0] || blurLayers.value[1]));

let portraitSwapToken = 0;
let portraitCleanupTimer: number | null = null;
let blurSwapToken = 0;
let blurCleanupTimer: number | null = null;

const clearPortraitCleanupTimer = () => {
  if (portraitCleanupTimer !== null) {
    window.clearTimeout(portraitCleanupTimer);
    portraitCleanupTimer = null;
  }
};

const clearBlurCleanupTimer = () => {
  if (blurCleanupTimer !== null) {
    window.clearTimeout(blurCleanupTimer);
    blurCleanupTimer = null;
  }
};

const preloadImage = async (url: string) => {
  if (!url) return;
  const img = new Image();
  img.decoding = 'async';
  img.src = url;

  if (img.complete) {
    await img.decode?.().catch(() => {});
    return;
  }

  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('portrait-image-load-failed'));
    });
  } catch {
    // 首次加载失败，可能是 Chromium 磁盘缓存了错误响应，附加时间戳绕过缓存重试一次
    const retryImg = new Image();
    retryImg.decoding = 'async';
    const separator = url.includes('?') ? '&' : '?';
    retryImg.src = `${url}${separator}_t=${Date.now()}`;

    await new Promise<void>((resolve, reject) => {
      retryImg.onload = () => resolve();
      retryImg.onerror = () => reject(new Error('portrait-image-load-failed'));
    });

    await retryImg.decode?.().catch(() => {});
    return;
  }

  await img.decode?.().catch(() => {});
};

const clearPortraitLayers = () => {
  clearPortraitCleanupTimer();
  portraitLayers.value = ['', ''];
  visiblePortraitLayer.value = 0;
};

const clearBlurLayers = () => {
  clearBlurCleanupTimer();
  blurLayers.value = ['', ''];
  visibleBlurLayer.value = 0;
};

const props = defineProps<{
  /** 动态壁纸窗口使用：收起状态由播放页广播过来，本地不再自己计时收起。 */
  forcedCollapsed?: boolean;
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

// ── 收起逻辑 ──
const isLyricCollapsed = ref(false);
// 手动展开后不再自动收起，直到再次点击收起。
const manualExpanded = ref(false);
let collapseTimer: number | null = null;

const clearCollapseTimer = () => {
  if (collapseTimer !== null) {
    window.clearTimeout(collapseTimer);
    collapseTimer = null;
  }
};

const scheduleCollapse = () => {
  clearCollapseTimer();
  if (props.forcedCollapsed !== undefined) return;
  if (manualExpanded.value) return;
  if (!settings.value.autoCollapseEnabled) return;
  const delay = Math.max(settings.value.autoCollapseDelay || 5, 5) * 1000;
  collapseTimer = window.setTimeout(() => {
    collapseTimer = null;
    isLyricCollapsed.value = true;
  }, delay);
};

const handleCollapseClick = () => {
  if (!isLyricCollapsed.value) {
    manualExpanded.value = false;
    clearCollapseTimer();
    isLyricCollapsed.value = true;
    return;
  }
  // 点开就保持展开，不再按定时器自己缩回去。
  manualExpanded.value = true;
  clearCollapseTimer();
  isLyricCollapsed.value = false;
};

// 播放页把收起状态共享出去（壁纸窗口据此渲染）；壁纸窗口自己是被动方，不回写。
if (props.forcedCollapsed === undefined) {
  watch(
    isLyricCollapsed,
    (collapsed) => {
      portraitLyricCollapsed.value = collapsed;
    },
    // 挂载时也要同步一次：重新打开播放页默认是展开的，
    // 不同步的话壁纸端会停留在上一次的收起状态。
    { immediate: true },
  );
}
watch(
  () => props.forcedCollapsed,
  (collapsed) => {
    if (collapsed === undefined) return;
    clearCollapseTimer();
    manualExpanded.value = !collapsed;
    isLyricCollapsed.value = collapsed;
  },
  { immediate: true },
);

// 鼠标活动
const isMouseActive = ref(false);
let mouseActiveTimer: number | null = null;

const handleMouseMove = useThrottleFn(() => {
  isMouseActive.value = true;
  if (mouseActiveTimer) window.clearTimeout(mouseActiveTimer);
  mouseActiveTimer = window.setTimeout(() => {
    isMouseActive.value = false;
    mouseActiveTimer = null;
  }, 3000);
  if (!isLyricCollapsed.value) scheduleCollapse();
}, 200);

// 滚轮展开
const handleWheel = () => {
  if (isLyricCollapsed.value) {
    isLyricCollapsed.value = false;
  }
  scheduleCollapse();
};

watch(
  () => [currentTrack.value?.id],
  () => void ensureArtistBackdropForCurrentTrack(),
  { immediate: true },
);

watch(
  currentTrackLyricHash,
  () => {
    // 切歌时旧写真立即失效，宁可先退回新歌封面/底色，也不让用户感知到串图。
    portraitSwapToken += 1;
    clearPortraitLayers();
  },
  { immediate: true },
);

watch(
  activePortraitUrl,
  async (url) => {
    const normalizedUrl = String(url ?? '').trim();
    const token = ++portraitSwapToken;

    if (!normalizedUrl) {
      clearPortraitLayers();
      return;
    }

    const currentVisibleUrl = portraitLayers.value[visiblePortraitLayer.value];
    if (normalizedUrl === currentVisibleUrl) return;

    try {
      await preloadImage(normalizedUrl);
      if (token !== portraitSwapToken) return;

      const nextLayer = (visiblePortraitLayer.value === 0 ? 1 : 0) as 0 | 1;
      const currentLayer = visiblePortraitLayer.value;

      portraitLayers.value[nextLayer] = normalizedUrl;
      visiblePortraitLayer.value = nextLayer;

      clearPortraitCleanupTimer();
      portraitCleanupTimer = window.setTimeout(() => {
        if (token !== portraitSwapToken) return;
        portraitLayers.value[currentLayer] = '';
        portraitCleanupTimer = null;
      }, 260);
    } catch {
      if (token !== portraitSwapToken) return;
      if (!hasVisiblePortrait.value) {
        clearPortraitLayers();
      }
    }
  },
  { immediate: true },
);

watch(
  blurCoverUrl,
  async (url) => {
    const normalizedUrl = String(url ?? '').trim();
    const token = ++blurSwapToken;

    if (!normalizedUrl) {
      clearBlurLayers();
      return;
    }

    const currentVisibleUrl = blurLayers.value[visibleBlurLayer.value];
    if (normalizedUrl === currentVisibleUrl) return;

    try {
      await preloadImage(normalizedUrl);
      if (token !== blurSwapToken) return;

      const nextLayer = (visibleBlurLayer.value === 0 ? 1 : 0) as 0 | 1;
      const currentLayer = visibleBlurLayer.value;

      blurLayers.value[nextLayer] = normalizedUrl;
      visibleBlurLayer.value = nextLayer;

      clearBlurCleanupTimer();
      blurCleanupTimer = window.setTimeout(() => {
        if (token !== blurSwapToken) return;
        blurLayers.value[currentLayer] = '';
        blurCleanupTimer = null;
      }, 260);
    } catch {
      if (token !== blurSwapToken) return;
      if (!hasVisibleBlur.value) {
        clearBlurLayers();
      }
    }
  },
  { immediate: true },
);

watch(
  () => [settings.value.carouselEnabled, settings.value.carouselInterval],
  () => {
    if (settings.value.carouselEnabled && hasPortraitGallery.value) {
      startPortraitCarousel();
    } else {
      stopPortraitCarousel();
    }
  },
);

onMounted(() => {
  void ensureArtistBackdropForCurrentTrack();
  setTimeout(() => scheduleCollapse(), 500);
});

onUnmounted(() => {
  disposePortrait();
  clearCollapseTimer();
  clearPortraitCleanupTimer();
  clearBlurCleanupTimer();
  if (mouseActiveTimer) window.clearTimeout(mouseActiveTimer);
});

defineExpose({
  isLyricCollapsed,
  handleCollapseClick,
  artistPortraitUrls,
  portraitCounterLabel,
  showPreviousPortrait,
  showNextPortrait,
  isMouseActive,
});
</script>

<template>
  <div class="portrait-mode" @mousemove="handleMouseMove" @wheel.passive="handleWheel">
    <!-- 写真背景 -->
    <div class="portrait-backdrop" :style="{ backgroundColor: backgroundColor || fallbackBg }">
      <div class="portrait-blur-stack">
        <img
          v-for="(_, layerIndex) in blurLayers"
          v-show="blurLayers[layerIndex]"
          :key="`blur-${layerIndex}`"
          :src="blurLayers[layerIndex]"
          class="portrait-blur-img"
          :class="{ 'is-visible': visibleBlurLayer === layerIndex }"
        />
        <div
          v-if="hasVisibleBlur"
          class="portrait-blur-overlay"
          :style="{ background: blurOverlayColor }"
        ></div>
      </div>
      <div class="portrait-media-stack">
        <Cover
          v-if="showCoverFallback"
          :url="coverUrl"
          :size="800"
          :border-radius="0"
          alt="歌曲封面"
          class="portrait-cover-fallback"
          :show-border="false"
        />
        <img
          v-for="(_, layerIndex) in portraitLayers"
          v-show="portraitLayers[layerIndex]"
          :key="layerIndex"
          :src="portraitLayers[layerIndex]"
          :alt="`${currentTrack?.artist || '歌手'}写真`"
          class="portrait-img"
          :class="{ 'is-visible': visiblePortraitLayer === layerIndex }"
        />
      </div>
    </div>

    <!-- 遮罩层（有写真或启用封面兜底时压暗/提亮，透明度由设置控制） -->
    <div
      v-if="hasVisiblePortrait || showCoverFallback"
      class="portrait-overlay"
      :style="{ opacity: dimOverlayOpacity, background: dimOverlayColor }"
    ></div>

    <!-- 歌词区域 -->
    <div class="portrait-lyric-area">
      <LyricScroller
        :collapsed="isLyricCollapsed"
        :font-scale="settings.fontScale"
        :font-weight-index="settings.fontWeightIndex"
        :played-color="playedColor"
        :unplayed-color="unplayedColor"
      />
    </div>
  </div>
</template>

<style scoped>
.portrait-mode {
  position: relative;
  height: 100%;
  width: 100%;
  overflow: hidden;
  z-index: 2;
}

.portrait-backdrop {
  position: fixed;
  inset: 0;
  overflow: hidden;
  z-index: 0;
  pointer-events: none;
}

.portrait-media-stack {
  position: absolute;
  inset: 0;
}

.portrait-cover-fallback {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

.portrait-blur-stack {
  position: absolute;
  inset: 0;
}

.portrait-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
  user-select: none;
  opacity: 0;
  transition: opacity 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  will-change: opacity;
}

.portrait-img.is-visible {
  opacity: 1;
}

.portrait-blur-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  filter: blur(40px);
  transform: scale(1.2);
  user-select: none;
  opacity: 0;
  transition: opacity 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  will-change: opacity;
}

.portrait-blur-img.is-visible {
  opacity: 1;
}

.portrait-blur-overlay {
  position: absolute;
  inset: 0;
  /* 颜色由模板内联的 --lyric-blur-overlay-bg 分档变量提供 */
}

.portrait-overlay {
  position: fixed;
  inset: 0;
  /* 颜色由模板内联的 --lyric-dim-overlay-bg 分档变量提供 */
  pointer-events: none;
  z-index: 1;
}

.portrait-lyric-area {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  bottom: 0;
  z-index: 10;
}
</style>
