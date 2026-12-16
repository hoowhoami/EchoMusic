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

// 外层保持固定命中区域，仅内层封面形变，避免边缘缩小后反复触发进出事件。
const coverSurfaceRef = ref<HTMLElement | null>(null);
const COVER_PRESSURE_ENTER_MS = 240;
const COVER_PRESSURE_PRESS_MS = 300;
let coverPressureFollowAt: number | null = null;
let coverPressureLeftDown = false;
let coverHighlightRotation = 0;
let coverHighlightTracking = false;

const resetCoverPressure = () => {
  coverPressureFollowAt = null;
  coverPressureLeftDown = false;
  coverHighlightTracking = false;
  // 保留光斑最后的朝向，离开时只淡出，避免从左上角等大角度反向转回零度。
  const surface = coverSurfaceRef.value;
  if (!surface) return;
  // 仅在退出边界读取一次当前角度；旋转尚未结束时也从实际显示朝向淡出，不跳到旧目标。
  const displayedRotation = Number.parseFloat(getComputedStyle(surface, '::after').rotate);
  if (Number.isFinite(displayedRotation)) {
    coverHighlightRotation = displayedRotation;
    surface.style.setProperty('--amll-cover-highlight-rotation', `${displayedRotation}deg`);
  }
  surface.removeAttribute('data-pressed');
  surface.removeAttribute('data-pressure-phase');
  surface.removeAttribute('data-left-pressed');
  surface.removeAttribute('data-highlight-tracking');
  for (const property of [
    '--amll-cover-rotate-x',
    '--amll-cover-rotate-y',
    '--amll-cover-highlight-x',
    '--amll-cover-highlight-y',
    '--amll-cover-highlight-scale-x',
    '--amll-cover-highlight-scale-y',
    '--amll-cover-highlight-opacity',
  ]) {
    surface.style.removeProperty(property);
  }
};

const updateCoverPressure = (
  event: PointerEvent,
  phase: 'enter' | 'move' | 'press',
  trackHighlight = false,
) => {
  // 悬停本身即可模拟压力，左键再加深倾斜与少量下压，不依赖设备 pressure；触摸滚动不触发。
  if (
    event.pointerType !== 'mouse' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    resetCoverPressure();
    return;
  }
  const surface = coverSurfaceRef.value;
  const host = event.currentTarget as HTMLElement | null;
  if (!surface || !host) return;
  const rect = host.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    resetCoverPressure();
    return;
  }
  const x = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1));
  const y = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1));
  const leftDown = (event.buttons & 1) !== 0;
  if (leftDown !== coverPressureLeftDown) {
    // 按下立即打断旧目标并柔和加深倾斜，松开仍快速恢复；不延迟写入目标姿态。
    coverPressureFollowAt = performance.now() + (leftDown ? COVER_PRESSURE_PRESS_MS : 0);
    phase = leftDown ? 'press' : 'move';
  }
  coverPressureLeftDown = leftDown;
  const maxTilt = leftDown ? 12 : 7;
  // 倾角与左键少量下压共用同一段 transform 过渡，从当前姿态连续重定向，无需排队。
  surface.style.setProperty('--amll-cover-rotate-x', `${-y * maxTilt}deg`);
  surface.style.setProperty('--amll-cover-rotate-y', `${x * maxTilt}deg`);
  // 用同一组倾角归一化折射强度，高光偏向抬起的一侧；左键加深倾斜时自然增强。
  const tiltX = (x * maxTilt) / 12;
  const tiltY = (y * maxTilt) / 12;
  const highlightStrength = Math.min(1, Math.hypot(tiltX, tiltY));
  surface.style.setProperty('--amll-cover-highlight-x', `${-tiltX * 18}%`);
  surface.style.setProperty('--amll-cover-highlight-y', `${-tiltY * 18}%`);
  if (highlightStrength > 0.02) {
    // 由倾斜向量求完整方向，以最短角差连续旋转，跨越 ±180° 不会反向绕一整圈。
    // 接近中心时保留方向并淡出，避免微小坐标噪声让光斑突然翻转。
    const direction = (Math.atan2(tiltY, tiltX) * 180) / Math.PI;
    const delta = ((((direction - coverHighlightRotation + 180) % 360) + 360) % 360) - 180;
    coverHighlightRotation += delta;
  }
  surface.style.setProperty('--amll-cover-highlight-rotation', `${coverHighlightRotation}deg`);
  surface.style.setProperty('--amll-cover-highlight-scale-x', `${1 + highlightStrength * 0.22}`);
  surface.style.setProperty('--amll-cover-highlight-scale-y', `${1 - highlightStrength * 0.12}`);
  surface.style.setProperty('--amll-cover-highlight-opacity', `${highlightStrength * 0.6}`);
  if (leftDown) surface.setAttribute('data-left-pressed', '');
  else surface.removeAttribute('data-left-pressed');
  surface.setAttribute('data-pressed', '');
  surface.setAttribute('data-pressure-phase', phase);
  if (phase === 'move' || trackHighlight) coverHighlightTracking = true;
  if (coverHighlightTracking) surface.setAttribute('data-highlight-tracking', '');
  else surface.removeAttribute('data-highlight-tracking');
};

const handleCoverPointerEnter = (event: PointerEvent) => {
  coverHighlightTracking = false;
  coverPressureFollowAt = performance.now() + COVER_PRESSURE_ENTER_MS;
  updateCoverPressure(event, 'enter');
};

const handleCoverPointerMove = (event: PointerEvent) => {
  if (coverPressureFollowAt === null) {
    handleCoverPointerEnter(event);
    return;
  }
  // 坐标始终立即更新，但最初的移动不抢占进入或左键按下的慢速段；结束后再快速跟随。
  // 这里只区分过渡速率，没有延迟事件处理，也无需定时器或额外帧循环。
  const initialPhase = coverPressureLeftDown ? 'press' : 'enter';
  updateCoverPressure(event, performance.now() < coverPressureFollowAt ? initialPhase : 'move');
};

const handleCoverPointerDown = (event: PointerEvent) => {
  if (event.button !== 0) return;
  updateCoverPressure(event, 'move', true);
};

const handleCoverPointerUp = (event: PointerEvent) => {
  if (event.button !== 0) return;
  updateCoverPressure(event, 'move', true);
};

const handleCoverVisibilityChange = () => {
  if (document.hidden) resetCoverPressure();
};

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
  window.addEventListener('blur', resetCoverPressure);
  document.addEventListener('visibilitychange', handleCoverVisibilityChange);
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
  window.removeEventListener('blur', resetCoverPressure);
  document.removeEventListener('visibilitychange', handleCoverVisibilityChange);
  resetCoverPressure();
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
        <div ref="coverSurfaceRef" class="amll-cover-surface">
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

.amll-cover-surface {
  position: relative;
  isolation: isolate;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  overflow: hidden;
  pointer-events: none;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.3);
  transform: perspective(900px) translateZ(0) rotateX(0deg) rotateY(0deg) scale(1);
  transition:
    transform 320ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 320ms ease;
}

/* 多层柔和椭圆光斑模拟曲面折射，只改变位移、旋转、形状与透明度，不绘制固定斜线。 */
.amll-cover-surface::after {
  content: '';
  position: absolute;
  inset: -45%;
  z-index: 1;
  pointer-events: none;
  background:
    radial-gradient(
      ellipse 32% 20% at 50% 50%,
      rgba(255, 255, 255, 0.65) 0%,
      rgba(245, 250, 255, 0.32) 30%,
      rgba(215, 235, 255, 0.1) 58%,
      transparent 82%
    ),
    radial-gradient(
      ellipse 34% 24% at 40% 42%,
      rgba(145, 210, 255, 0.22) 0%,
      rgba(185, 225, 255, 0.08) 42%,
      transparent 78%
    ),
    radial-gradient(
      ellipse 30% 22% at 62% 58%,
      rgba(255, 200, 225, 0.18) 0%,
      rgba(255, 225, 240, 0.06) 45%,
      transparent 80%
    );
  mix-blend-mode: screen;
  opacity: 0;
  translate: var(--amll-cover-highlight-x, 0%) var(--amll-cover-highlight-y, 0%);
  rotate: var(--amll-cover-highlight-rotation, 0deg);
  scale: var(--amll-cover-highlight-scale-x, 1) var(--amll-cover-highlight-scale-y, 1);
  /* 进入时直接定向再淡入，离开保持朝向；位置、形状与透明度仍平滑过渡。 */
  transition-property: translate, scale, opacity;
  transition-duration: inherit;
  transition-timing-function: inherit;
}

.amll-cover-surface[data-pressed]::after {
  opacity: var(--amll-cover-highlight-opacity, 0);
}

/* 只有内部移动或左键交互才平滑旋转，进出封面不插值到默认方向。 */
.amll-cover-surface[data-pressed][data-highlight-tracking]::after {
  transition-property: translate, scale, opacity, rotate;
}

.amll-cover-surface[data-pressed] {
  transform: perspective(900px) translateZ(-12px) rotateX(var(--amll-cover-rotate-x, 0deg))
    rotateY(var(--amll-cover-rotate-y, 0deg)) scale(0.97);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.24);
  transition-duration: 240ms;
  transition-timing-function: cubic-bezier(0.25, 0.46, 0.45, 0.94);
}

/* 左键仅在悬停基础上轻微加深，和倾斜共用按下及松开的过渡速率。 */
.amll-cover-surface[data-pressed][data-left-pressed] {
  transform: perspective(900px) translateZ(-16px) rotateX(var(--amll-cover-rotate-x, 0deg))
    rotateY(var(--amll-cover-rotate-y, 0deg)) scale(0.965);
}

.amll-cover-surface[data-pressed][data-pressure-phase='move'] {
  transition-duration: 120ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}

.amll-cover-surface[data-pressed][data-pressure-phase='press'] {
  transition-duration: 300ms;
  transition-timing-function: cubic-bezier(0.25, 0.46, 0.45, 0.94);
}

@media (prefers-reduced-motion: reduce) {
  .amll-cover-surface,
  .amll-cover-surface[data-pressed],
  .amll-cover-surface[data-pressed][data-left-pressed] {
    transform: none;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.3);
    transition: none;
  }

  .amll-cover-surface::after,
  .amll-cover-surface[data-pressed]::after {
    opacity: 0;
    transition: none;
  }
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
