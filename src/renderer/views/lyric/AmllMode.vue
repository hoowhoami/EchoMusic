<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { isPageFrozen, onPageFreezeChange } from '@/utils/pageFreeze';
import { cancelScheduledFrame, scheduleDrawFrame, type FrameHandle } from '@/utils/frameBudget';
import { OpeningLyricPlayer } from './amll/OpeningLyricPlayer';
import type { LyricLineMouseEvent } from '@applemusic-like-lyrics/core';
import '@applemusic-like-lyrics/core/style.css';
import { useLyricStore } from '@/stores/lyric';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { createLyricTimeline } from '@/composables/useLyricTimeline';
import { usePlayerControls } from '@/composables/usePlayerControls';
import DynamicAlbumCover from '@/components/music/DynamicAlbumCover.vue';
import { isLyricLineFiltered } from '@/utils/lyricFilter';
import { useLyricSkin } from './composables/useLyricSkin';
import {
  AMLL_TEXT_COLOR_FALLBACK,
  AMLL_TEXT_COLOR_FALLBACK_LIGHT,
  HOST_SKIN_KEYS,
  LYRIC_SKIN_AMLL_DEFAULTS,
  resolveLyricSkinColor,
  type LyricSkinConfigAmll,
} from './skins/config';
import { useLyricPageIsDark } from './composables/useLyricAppearance';
import { buildAmllLyricLines } from './amll/convertLyrics';
import { buildAmllHostStyle } from './amll/hostStyle';
import { afterPaint } from '@/utils/afterPaint';
import LyricScroller from './LyricScroller.vue';
import './coverInteraction.css';
import { useCoverInteraction } from './composables/useCoverInteraction';
import CoverFrostedGlass from './CoverFrostedGlass.vue';

const props = defineProps<{
  /** 动态壁纸配色自带的歌词颜色；空值表示跟随皮肤设置。 */
  colorOverride?: string;
}>();

const lyricStore = useLyricStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const { currentTrack } = usePlayerControls();
const { settings } = useLyricSkin<LyricSkinConfigAmll>(
  HOST_SKIN_KEYS.amll,
  LYRIC_SKIN_AMLL_DEFAULTS,
);

const {
  coverSurfaceRef,
  handleCoverPointerEnter,
  handleCoverPointerMove,
  handleCoverPointerDown,
  handleCoverPointerUp,
  resetCoverPressure,
} = useCoverInteraction();

// 与 LyricScroller 共用的全局歌词过滤配置
const lyricFilterConfig = computed(() => ({
  enabled: settingStore.lyricFilterEnabled,
  pattern: settingStore.lyricFilterPattern,
}));

// AMLL 引擎按时间定位当前行，直接剔除被过滤行即可让引擎自动跳到相邻可见行；
// 未启用过滤时保持原数组引用，避免行数组无谓重建。
const visibleLines = computed(() => {
  const config = lyricFilterConfig.value;
  if (!config.enabled) return lyricStore.displayLines;
  return lyricStore.displayLines.filter((line) => !isLyricLineFiltered(line, config));
});

// AMLL 要求传入数组内部信息不得修改：computed 每次重新构建全新数组，
// 始终保留译文和音译数据；显示开关只改变可见性，不重建时间轴和歌词组。
// 依赖 visibleLines 引用与「注音」偏好，切歌 / 过滤规则变化时才会重建。
const lyricLines = computed(() =>
  buildAmllLyricLines(visibleLines.value, 'both', lyricStore.showRomanizationAsRuby),
);

// 直接使用 AMLL core 实例：手动管理生命周期，命令式驱动时间轴，
// 避免 vue 绑定按帧触发响应式链路带来的额外开销。
// 引擎持有 DOM、动画和大量可变内部状态，不应进入 Vue 深度响应式系统。
const playerRef = shallowRef<OpeningLyricPlayer | null>(null);
const playerAreaRef = ref<HTMLElement | null>(null);

const timeline = createLyricTimeline();

// 帧率与时间轴节流配置：
// - AMLL 的 setCurrentTime 会遍历全部歌词组（O(n)）并分配多个 Set，逐帧调用
//   在高刷屏（120/144Hz）上会造成显著的 CPU 与 GC 压力。
// - update() 默认上限 60fps；开启高刷新率动画后跟随显示器刷新。
//   限帧按累计截止时间调度，保留时间余量，避免高刷屏意外降帧。
//   setCurrentTime 独立节流到 ~30fps，避免高刷屏放大时间轴计算开销。
const FRAME_INTERVAL = 1000 / 60;
const SET_TIME_INTERVAL = 1000 / 30; // setCurrentTime 节流到 ~30fps
const OVERSCAN_PX = 200; // 视口上下预渲染距离，默认 300 偏大

let rafId: FrameHandle | null = null;
let disposePageFreeze: (() => void) | null = null;
let lastFrameTime: number | null = null;
let nextFrameTime: number | null = null;
let lastSetTimeAt = 0;
let settleUntil = 0;
let lastAppliedTimeMs = Number.NaN;
let openingOverlay: HTMLElement | null = null;
let openingLayoutPending = true;
let openingFrames = 0;
let hostResizeObserver: ResizeObserver | null = null;
let cancelInitialization: (() => void) | undefined;

const rafLoop = (timestamp: number) => {
  rafId = null;
  if (document.hidden || isPageFrozen()) {
    lastFrameTime = null;
    nextFrameTime = null;
    return;
  }

  const highRefreshRate = settings.value.highRefreshRate === true;
  if (!highRefreshRate && nextFrameTime !== null && timestamp + 0.001 < nextFrameTime) {
    rafId = scheduleDrawFrame('amll', rafLoop);
    return;
  }
  if (highRefreshRate) {
    nextFrameTime = null;
  } else {
    const deadline = nextFrameTime ?? timestamp;
    // 保留未用完的时间余量；长帧只推进截止时间，不突发补算多帧。
    const intervals = Math.max(1, Math.floor((timestamp - deadline + 0.001) / FRAME_INTERVAL) + 1);
    nextFrameTime = deadline + intervals * FRAME_INTERVAL;
  }

  // 使用实际更新时间差；首次/恢复时不累计隐藏期间的时间。
  const elapsed = lastFrameTime === null ? 0 : timestamp - lastFrameTime;

  const dt = Math.min(elapsed, 50);
  lastFrameTime = timestamp;
  const player = playerRef.value;
  if (player) {
    // Keep subsequent initial size/font/settings layouts instantaneous as well.
    // No extra layout pass is needed on each frame: the engine's existing calls
    // are forced while the host is entering. Restore springs after the opening.
    if (
      openingLayoutPending &&
      ++openingFrames >= 2 &&
      !openingOverlay?.hasAttribute('data-entering')
    ) {
      player.finishOpeningLayout();
      openingLayoutPending = false;
      openingOverlay = null;
    }
    const timelineMs = timeline.getTimelineMs(
      { clock: playerStore.playbackClock },
      lyricStore.currentTimeOffset,
      0,
    );
    // setCurrentTime 节流到 ~30fps：它会遍历全部歌词组（O(n)）并分配多个 Set，
    // 逐帧调用在高刷屏上造成显著 CPU 与 GC 压力。update() 按所选帧率推进动画。
    // 首次调用 lastSetTimeAt=0 会立即执行；seek/切歌时时间跳变最多延迟 ~33ms。
    if (
      Number.isFinite(timelineMs) &&
      lastAppliedTimeMs !== timelineMs &&
      timestamp - lastSetTimeAt >= SET_TIME_INTERVAL
    ) {
      player.setCurrentTime(timelineMs);
      lastAppliedTimeMs = timelineMs;
      lastSetTimeAt = timestamp;
    }
    player.update(dt);
  }
  // 暂停后留出有限时间让布局弹簧收敛，随后停止更新。
  if (playerStore.isPlaying || timestamp < settleUntil) {
    rafId = scheduleDrawFrame('amll', rafLoop);
  } else {
    lastFrameTime = null;
    nextFrameTime = null;
  }
};

const requestFrame = () => {
  if (!playerRef.value || document.hidden || isPageFrozen()) return;
  settleUntil = performance.now() + 1000;
  if (rafId !== null) return;
  lastFrameTime = null;
  nextFrameTime = null;
  rafId = scheduleDrawFrame('amll', rafLoop);
};

const handleVisibilityChange = () => {
  if (document.hidden) {
    cancelScheduledFrame(rafId);
    rafId = null;
    lastFrameTime = null;
    nextFrameTime = null;
    playerRef.value?.pause();
  } else {
    if (playerStore.isPlaying) playerRef.value?.resume();
    requestFrame();
  }
};

// 壁纸窗口冻结（桌面被盖住 / 暂停且不显示壁纸）时同样停表，理由同 visibilitychange：
// 没有画面可看时不必再算动画。解冻后按播放状态恢复。
const handlePageFreezeChange = (frozen: boolean) => {
  if (frozen) {
    cancelScheduledFrame(rafId);
    rafId = null;
    lastFrameTime = null;
    nextFrameTime = null;
    playerRef.value?.pause();
  } else {
    if (playerStore.isPlaying) playerRef.value?.resume();
    requestFrame();
  }
};

// 窗口尺寸是歌词字号（vw/vh）与窄视口阈值的输入；
// 容器被 max-width 限制时宿主尺寸可能不变，仍需跟随窗口推帧刷新布局。
const handleWindowResize = () => requestFrame();

// 引擎把滚轮 / 触摸滚动的偏移只写进弹簧目标，DOM 位移要等 update() 逐帧提交；
// 暂停态没有常驻 rAF，交互时必须唤醒推帧循环，否则滚动完全不生效。
const handleHostScrollIntent = () => requestFrame();

const handleLineClick = (event: Event) => {
  const lineEvent = event as LyricLineMouseEvent;
  // Core forwards native click detail, so the second click identifies a double-click
  // without timers or depending on its internal lyric DOM/class names.
  if (lineEvent.button !== 0 || lineEvent.detail !== 2) return;
  const line = lineEvent.line.getLine();
  // Core advances the display start for its entrance animation; word timing
  // retains the actual singing position, including the whole-line fallback.
  const timeMs = line.words[0]?.startTime ?? line.startTime;
  if (!Number.isFinite(timeMs)) return;
  lineEvent.preventDefault();
  lineEvent.stopPropagation();
  playerStore.seek(timeMs / 1000);
  if (!playerStore.isPlaying) playerStore.togglePlay();
  const player = playerRef.value;
  player?.resetScroll();
  const timelineMs = timeline.getTimelineMs(
    { clock: playerStore.playbackClock },
    lyricStore.currentTimeOffset,
    0,
  );
  player?.setCurrentTime(timelineMs, true);
  lastAppliedTimeMs = timelineMs;
  requestFrame();
};

const initializePlayer = () => {
  const host = playerAreaRef.value;
  if (!host?.isConnected) return;
  const player = new OpeningLyricPlayer();
  player.addEventListener('line-click', handleLineClick);
  host.appendChild(player.getElement());
  player.initializeViewport();
  // 缩减视口外预渲染行数，减少每帧需要更新样式的 DOM 元素数量。
  player.setOverscanPx(OVERSCAN_PX);
  // Apply initial settings while there are no words to rebuild or relayout.
  const skin = settings.value;
  player.setAlignAnchor('center');
  player.setAlignPosition(skin.alignPosition);
  player.setEnableSpring(skin.enableSpring);
  player.setEnableBlur(skin.enableBlur);
  player.setEnableScale(skin.enableScale);
  player.setHidePassedLines(skin.hidePassedLines);
  player.setWordFadeWidth(skin.wordFadeWidth);
  player.setSecondaryVisibility(lyricStore.showTranslation, lyricStore.showRomanization);
  // Start at the live position so opening does not animate from the song's beginning.
  const initialTimeMs = timeline.getTimelineMs(
    { clock: playerStore.playbackClock },
    lyricStore.currentTimeOffset,
    0,
  );
  player.setLyricLines(lyricLines.value, initialTimeMs);
  lastAppliedTimeMs = initialTimeMs;
  if (playerStore.isPlaying) player.resume();
  else player.pause();
  playerRef.value = player;
  document.addEventListener('visibilitychange', handleVisibilityChange);
  disposePageFreeze = onPageFreezeChange(handlePageFreezeChange);
  lastFrameTime = performance.now();
  // 暂停时没有常驻 rAF，而引擎内部的 ResizeObserver 只会把新布局写入弹簧目标，
  // 不推帧就不会应用到 DOM，导致暂停状态调整窗口后歌词间距 / 缩放停留在旧值。
  // 这里监听宿主尺寸变化唤醒一帧收敛窗口，弹簧到位后循环自行停止。
  hostResizeObserver = new ResizeObserver(() => requestFrame());
  hostResizeObserver.observe(host);
  window.addEventListener('resize', handleWindowResize);
  // core 会在引擎元素上自行处理滚轮 / 触摸滚动，但只更新弹簧目标；
  // 暂停态循环自停后靠这些事件在宿主上重新排帧，把偏移提交到 DOM。
  host.addEventListener('wheel', handleHostScrollIntent, { passive: true });
  host.addEventListener('touchmove', handleHostScrollIntent, { passive: true });
  host.addEventListener('touchend', handleHostScrollIntent, { passive: true });
  requestFrame();
};

onMounted(() => {
  openingOverlay = playerAreaRef.value?.closest<HTMLElement>('.lyric-overlay-host') ?? null;
  // Cover geometry is ready now. Do not make entry wait for all lyric word DOM:
  // first let the page/cover animation start and paint, then build the engine.
  if (openingOverlay?.hasAttribute('data-entering')) {
    cancelInitialization = afterPaint(initializePlayer);
  } else {
    initializePlayer();
  }
});

onUnmounted(() => {
  cancelInitialization?.();
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  disposePageFreeze?.();
  disposePageFreeze = null;
  cancelScheduledFrame(rafId);
  window.removeEventListener('resize', handleWindowResize);
  hostResizeObserver?.disconnect();
  hostResizeObserver = null;
  rafId = null;
  const player = playerRef.value;
  if (player) {
    player.removeEventListener('line-click', handleLineClick);
    player.dispose();
  }
  playerRef.value = null;
  openingOverlay = null;
  const host = playerAreaRef.value;
  if (host) {
    host.removeEventListener('wheel', handleHostScrollIntent);
    host.removeEventListener('touchmove', handleHostScrollIntent);
    host.removeEventListener('touchend', handleHostScrollIntent);
    host.replaceChildren();
  }
});

// 歌词行变化时重建（引用不同才会触发）
watch(lyricLines, (lines) => {
  playerRef.value?.setLyricLines(
    lines,
    timeline.getTimelineMs({ clock: playerStore.playbackClock }, lyricStore.currentTimeOffset, 0),
  );
  if (!playerStore.isPlaying || document.hidden) playerRef.value?.pause();
  requestFrame();
});

watch(
  () => [lyricStore.showTranslation, lyricStore.showRomanization] as const,
  ([translation, romanization]) => {
    playerRef.value?.setSecondaryVisibility(translation, romanization);
    requestFrame();
  },
);

watch(
  () => playerStore.isPlaying,
  (playing) => {
    const player = playerRef.value;
    if (playing && !document.hidden) player?.resume();
    else player?.pause();
    requestFrame();
  },
);

// 暂停状态不需要常驻 rAF，但拖动进度/歌词偏移仍需刷新一次。
watch(
  () => [playerStore.currentTime, lyricStore.currentTimeOffset],
  () => requestFrame(),
);

// Initial settings are applied before lyric construction; subsequent changes stay live.
watch(
  () =>
    [
      playerRef.value,
      settings.value.alignPosition,
      settings.value.enableSpring,
      settings.value.enableBlur,
      settings.value.enableScale,
      settings.value.hidePassedLines,
      settings.value.wordFadeWidth,
    ] as const,
  ([player, position, spring, blur, scale, hide, fade], previous) => {
    if (!player) return;
    const initial = player !== previous?.[0];
    if (initial) return;
    if (position !== previous?.[1]) player.setAlignPosition(position);
    if (spring !== previous?.[2]) player.setEnableSpring(spring);
    if (blur !== previous?.[3]) player.setEnableBlur(blur);
    if (scale !== previous?.[4]) player.setEnableScale(scale);
    if (hide !== previous?.[5]) player.setHidePassedLines(hide);
    if (fade !== previous?.[6]) player.setWordFadeWidth(fade);
    requestFrame();
  },
);

const lyricIsDark = useLyricPageIsDark();
// 壁纸配色命中时用它当歌词文字色，否则沿用皮肤设置。
const textColorOverride = computed(() => props.colorOverride?.trim() ?? '');
const resolvedTextColor = computed(
  () =>
    textColorOverride.value ||
    resolveLyricSkinColor(
      settings.value.textColor,
      lyricIsDark.value ? AMLL_TEXT_COLOR_FALLBACK : AMLL_TEXT_COLOR_FALLBACK_LIGHT,
    ),
);
// 歌词字体继承与颜色 CSS 变量的组装规则见 amll/hostStyle.ts。
// 深色档皮肤没配文字色时不下发变量（保持 core 白字默认）；但壁纸配色带了歌词色时
// 即使皮肤没配也要下发，否则深色档会落到 core 默认白，换哪套配色字都是白的。
// 浅色档必须显式下发深色文字，并下发深色 hover 高亮（core 默认白色 6% hover 在浅底不可见）。
const hostTextColor = computed(
  () =>
    textColorOverride.value ||
    settings.value.textColor ||
    (lyricIsDark.value ? '' : AMLL_TEXT_COLOR_FALLBACK_LIGHT),
);
const playerAreaStyle = computed(() => ({
  ...buildAmllHostStyle(
    settingStore.buildLyricFontFamily(),
    hostTextColor.value,
    resolvedTextColor.value,
  ),
  ...(lyricIsDark.value ? {} : { '--amll-lp-hover-bg-color': 'rgba(0, 0, 0, 0.06)' }),
}));
</script>

<template>
  <!-- Apple Music 原版：左侧封面 + 歌曲信息（复刻 Apple Music 歌词页结构），右侧 AMLL 歌词引擎 -->
  <div class="amll-mode">
    <!-- 左侧：封面 + 歌曲信息（复刻 Apple Music 歌词页结构） -->
    <section class="amll-side">
      <div
        class="amll-cover-wrapper"
        data-lyric-cover
        @pointerenter="handleCoverPointerEnter"
        @pointermove="handleCoverPointerMove"
        @pointerdown="handleCoverPointerDown"
        @pointerup="handleCoverPointerUp"
        @pointerleave="resetCoverPressure"
        @pointercancel="resetCoverPressure"
      >
        <div ref="coverSurfaceRef" class="amll-cover-surface lyric-cover-surface">
          <DynamicAlbumCover
            :enabled="settings.dynamicAlbumCover"
            :url="currentTrack?.coverUrl"
            :album-audio-id="currentTrack?.albumAudioId || currentTrack?.mixSongId"
            :album-id="currentTrack?.albumId"
            :active="playerStore.isPlaying"
            :size="800"
            :alt="currentTrack?.albumName || currentTrack?.name || '专辑封面'"
            class="amll-cover-img"
          />
          <CoverFrostedGlass />
        </div>
      </div>
      <div class="amll-song-info">
        <h1 class="amll-song-title">{{ currentTrack?.name || '未在播放' }}</h1>
        <p class="amll-song-artist">{{ currentTrack?.artist || '' }}</p>
      </div>
    </section>

    <!-- 右侧：AMLL 歌词引擎 -->
    <section class="amll-player-area" :style="playerAreaStyle">
      <div
        v-show="lyricStore.displayLines.length > 0"
        ref="playerAreaRef"
        class="amll-engine-host"
      ></div>
      <LyricScroller v-if="lyricStore.displayLines.length === 0" />
    </section>
  </div>
</template>

<style scoped>
.amll-player-area :deep([class$='_romanWord']) {
  display: var(--echo-amll-roman-display, flex);
}

.amll-mode {
  display: flex;
  gap: 32px;
  height: 100%;
  padding: 0 32px;
  max-width: 1400px;
  margin: 0 auto;
  width: 100%;
}

.amll-side {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: clamp(280px, 35%, 420px);
  padding: 24px 0;
}

.amll-cover-wrapper {
  width: clamp(220px, 80%, 380px);
  aspect-ratio: 1;
  border-radius: var(--radius-media);
}

.amll-cover-img {
  width: 100%;
  height: 100%;
}

.amll-song-info {
  margin-top: 24px;
  text-align: center;
  width: 100%;
  max-width: 380px;
  padding: 0 16px;
}

.amll-song-title {
  font-size: 22px;
  font-weight: 700;
  color: var(--color-text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.amll-song-artist {
  margin-top: 6px;
  font-size: 14px;
  font-weight: 500;
  color: var(--color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.amll-player-area {
  flex: 1;
  min-width: 0;
  min-height: 0;
  position: relative;
}

.amll-engine-host {
  width: 100%;
  height: 100%;
  /* core 歌词用 mix-blend-mode: plus-lighter，锁定混合作用域在引擎内部，
   * 避免宿主堆叠上下文变化时浅色档歌词被整体加亮而消失 */
  isolation: isolate;
}

@media (max-width: 768px) {
  .amll-mode {
    flex-direction: column;
    gap: 16px;
  }

  .amll-side {
    width: 100%;
    flex: 0 0 auto;
    padding: 16px 0 0;
  }

  .amll-cover-wrapper {
    width: 160px;
  }

  .amll-player-area {
    flex: 1;
  }
}
</style>
