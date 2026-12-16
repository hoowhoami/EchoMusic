<script setup lang="ts">
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue';
import { isPageFrozen, onPageFreezeChange } from '@/utils/pageFreeze';
import { wallpaperFrameMode } from '@/wallpaper/frameContract';
import { isAnimatedLyricPageBackgroundStyle } from '../../../shared/lyricPageBackground';
import {
  LyricPageBackgroundRenderer,
  type LyricPageBackgroundRenderStyle,
} from './lyricPageBackgroundRenderer';
import type { AudioSpectrumSubscriptionHandle } from '../../../shared/audioSpectrum';

/**
 * 播放页背景画布（对齐 EchoMusicNext 的 PlaybackBackground）：
 * mesh / soft 画一帧静态画面；flow 与五种景观样式按帧率逐帧推进。
 * 暂停时是否冻结由 freezeOnPause 决定；页面冻结、窗口隐藏或 KeepAlive
 * 失活时一律停帧，避免看不见的页面继续占用合成器。
 * flow + bassPulse 时订阅低频频谱，按 next 的平滑口径驱动网格脉动。
 */
const props = defineProps<{
  /** 背景样式（纯色由宿主直接铺底色，不挂载本组件）。 */
  backgroundStyle: LyricPageBackgroundRenderStyle;
  coverUrl: string;
  /** 播放器是否在播放。 */
  playing: boolean;
  /** 暂停时冻结动态背景。 */
  freezeOnPause: boolean;
  /** 目标帧率；0 表示不限（跟随屏幕刷新率）。 */
  fps: number;
  /** 律动样式是否随低频脉动。 */
  bassPulse: boolean;
}>();

const emit = defineEmits<{ ready: [value: boolean] }>();

const canvas = ref<HTMLCanvasElement | null>(null);
const ready = ref(false);
const COVER_SETTLE_MS = 180;

let renderer: LyricPageBackgroundRenderer | null = null;
let disposed = false;
let mounted = false;
let active = true;
let contextLost = false;
let pageFrozen = false;
let frame = 0;
let loadTimer: number | null = null;
let image: HTMLImageElement | null = null;
let sequence = 0;
let loadedUrl = '';
/** 动画累计秒数；暂停冻结时保持不动。 */
let phase = 0;
let lastTick: number | null = null;
let layoutDirty = false;
let disposeFreezeListener: (() => void) | null = null;

let pulseStrength = 0;
let pulseHandle: AudioSpectrumSubscriptionHandle | null = null;

const animated = computed(() => isAnimatedLyricPageBackgroundStyle(props.backgroundStyle));

const setReady = (value: boolean) => {
  if (ready.value === value) return;
  ready.value = value;
  if (!disposed) emit('ready', value);
};

/** 壁纸帧率契约与设置帧率取更严的一档；两边都不限时返回 0（不限）。 */
const effectiveFps = () => {
  const limit = wallpaperFrameMode.value.fps;
  if (props.fps > 0 && limit > 0) return Math.min(props.fps, limit);
  return props.fps > 0 ? props.fps : limit;
};

/** 动态样式只在「正在播放」或「未开启暂停冻结」时推进。 */
const shouldAnimate = () => animated.value && (props.playing || !props.freezeOnPause);

const deliverable = () =>
  mounted &&
  active &&
  !document.hidden &&
  !pageFrozen &&
  !contextLost &&
  !wallpaperFrameMode.value.frozen;

const canRun = () => deliverable() && loadedUrl !== '' && shouldAnimate();

const pulseValue = () => (props.bassPulse && props.playing ? 0.1 + 0.24 * pulseStrength : 0);

const stopFrames = () => {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  lastTick = null;
};

const drawFrame = () => {
  if (!renderer || !loadedUrl) return;
  try {
    renderer.draw(phase, pulseValue());
    setReady(true);
  } catch {
    fail();
  }
};

const tick = () => {
  frame = 0;
  if (!canRun() || !renderer || !loadedUrl) return;
  // 帧预算用 performance.now：壁纸窗口的 rAF 时间戳是合成器预测值，两者混用会误判节拍。
  const now = performance.now();
  const fps = effectiveFps();
  const interval = fps > 0 ? 1000 / fps : 0;
  const delta = lastTick === null ? interval : now - lastTick;
  if (interval <= 0 || delta >= interval - 0.1) {
    // 长时间隐藏后的第一帧不跳时间，动画从冻结处继续。
    if (lastTick !== null) phase += Math.min(Math.max(delta, 0), 250) / 1000;
    lastTick = now;
    if (layoutDirty) resize();
    drawFrame();
  }
  if (canRun()) frame = requestAnimationFrame(tick);
};

const startFrames = () => {
  if (frame || !canRun()) return;
  lastTick = null;
  frame = requestAnimationFrame(tick);
};

const resize = () => {
  if (!renderer) return;
  try {
    renderer.resize(window.innerWidth, window.innerHeight);
    layoutDirty = false;
    // 改变后备尺寸会清空画布：静态样式立即补画一帧，动画样式由下一帧接管。
    if (loadedUrl) drawFrame();
  } catch {
    fail();
  }
};

const scheduleResize = () => {
  layoutDirty = true;
  if (canRun()) startFrames();
  else if (loadedUrl) resize();
};

const cancelLoad = () => {
  sequence++;
  if (loadTimer !== null) window.clearTimeout(loadTimer);
  loadTimer = null;
  if (image) {
    image.onload = image.onerror = null;
    image.src = '';
    image = null;
  }
};

const releaseRenderer = () => {
  stopFrames();
  renderer?.dispose();
  renderer = null;
  loadedUrl = '';
  phase = 0;
  setReady(false);
};

const fail = () => {
  cancelLoad();
  releaseRenderer();
};

/** 频谱订阅与页面可见性、播放状态绑定；不可投递时只暂停，不重建。 */
const syncPulseSubscription = () => {
  const want = mounted && props.backgroundStyle === 'flow' && props.bassPulse;
  if (want && !pulseHandle) {
    const api = window.electron?.audioSpectrum;
    if (api) {
      pulseHandle = api.subscribe(
        { minFrequency: 80, maxFrequency: 180, fps: 30, binCount: 16, smoothing: 0 },
        (spectrum) => {
          if (!mounted || !props.playing || document.hidden || pageFrozen) return;
          const bins = spectrum.bins;
          if (!bins.length) return;
          let sum = 0;
          let peak = 0;
          for (const bin of bins) {
            sum += bin * bin;
            peak = Math.max(peak, bin);
          }
          const energy = 0.7 * Math.sqrt(sum / bins.length) + 0.3 * peak;
          const target = Math.max(0, Math.min(1, (energy - 0.16) * 2.2));
          if (target === pulseStrength) return;
          const next =
            pulseStrength + (target - pulseStrength) * (target > pulseStrength ? 0.45 : 0.14);
          pulseStrength = Math.abs(target - next) < 0.0001 ? target : next;
        },
      );
    }
  } else if (!want && pulseHandle) {
    pulseHandle.dispose();
    pulseHandle = null;
    pulseStrength = 0;
  }
  if (pulseHandle) {
    pulseHandle.setPaused(!props.playing || !deliverable());
  }
};

const reconcile = () => {
  cancelLoad();
  if (!mounted || !canvas.value) return;
  if (!props.coverUrl) {
    releaseRenderer();
    return;
  }
  if (!renderer) {
    try {
      renderer = new LyricPageBackgroundRenderer(canvas.value, props.backgroundStyle);
      resize();
    } catch {
      fail();
      return;
    }
  } else {
    resize();
  }
  if (canRun()) startFrames();
  if (loadedUrl === props.coverUrl) return;
  const request = sequence;
  const url = props.coverUrl;
  loadTimer = window.setTimeout(() => {
    loadTimer = null;
    if (request !== sequence || !renderer) return;
    const pending = new Image();
    image = pending;
    pending.crossOrigin = 'anonymous';
    const releaseImage = () => {
      pending.onload = pending.onerror = null;
      pending.src = '';
      if (image === pending) image = null;
    };
    pending.onload = () => {
      if (request !== sequence || image !== pending || !renderer) {
        releaseImage();
        return;
      }
      try {
        renderer.setCover(pending, url);
        loadedUrl = url;
        // 先画一帧再决定是否继续动画：暂停冻结时也要有静态画面可看。
        drawFrame();
        startFrames();
      } catch {
        fail();
      } finally {
        releaseImage();
      }
    };
    pending.onerror = () => {
      if (request === sequence && image === pending) fail();
      releaseImage();
    };
    pending.src = url;
  }, COVER_SETTLE_MS);
};

const syncMotion = () => {
  if (canRun()) startFrames();
  else stopFrames();
  // 静态样式没有动画循环：窗口最小化/页面冻结恢复后浏览器可能丢弃过绘制缓冲，
  // 这里补画一帧，避免恢复时露出黑底。动态样式同样无害（按当前相位重画）。
  if (layoutDirty && !contextLost) resize();
  else if (deliverable() && loadedUrl) drawFrame();
  syncPulseSubscription();
};

const handleContextLost = (event: Event) => {
  if (!mounted || event.currentTarget !== canvas.value) return;
  event.preventDefault();
  contextLost = true;
  cancelLoad();
  stopFrames();
  renderer = null;
  loadedUrl = '';
  phase = 0;
  setReady(false);
  syncPulseSubscription();
};

const handleContextRestored = (event: Event) => {
  if (!mounted || event.currentTarget !== canvas.value) return;
  contextLost = false;
  reconcile();
  syncPulseSubscription();
};

watch(
  () => props.backgroundStyle,
  () => {
    releaseRenderer();
    reconcile();
    syncPulseSubscription();
  },
  { flush: 'post' },
);
watch(
  () => props.coverUrl,
  () => reconcile(),
  { flush: 'post' },
);
watch(
  () => [props.playing, props.freezeOnPause, props.fps],
  () => {
    if (!props.playing) pulseStrength = 0;
    lastTick = null;
    syncMotion();
  },
  { flush: 'post' },
);
watch(
  () => props.bassPulse,
  () => syncPulseSubscription(),
  { flush: 'post' },
);
watch(
  () => wallpaperFrameMode.value.fps,
  () => {
    lastTick = null;
    startFrames();
  },
);
watch(() => wallpaperFrameMode.value.frozen, syncMotion);

const handleVisibilityChange = () => syncMotion();

onMounted(() => {
  mounted = true;
  pageFrozen = isPageFrozen();
  reconcile();
  syncPulseSubscription();
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('resize', scheduleResize);
  disposeFreezeListener = onPageFreezeChange((frozen) => {
    pageFrozen = frozen;
    syncMotion();
  });
});

onActivated(() => {
  active = true;
  reconcile();
  syncPulseSubscription();
});

onDeactivated(() => {
  active = false;
  cancelLoad();
  stopFrames();
  syncPulseSubscription();
});

onUnmounted(() => {
  mounted = false;
  disposed = true;
  cancelLoad();
  releaseRenderer();
  pulseHandle?.dispose();
  pulseHandle = null;
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  window.removeEventListener('resize', scheduleResize);
  disposeFreezeListener?.();
  disposeFreezeListener = null;
});
</script>

<template>
  <canvas
    ref="canvas"
    v-show="ready"
    class="lyric-page-background-canvas"
    width="1"
    height="1"
    aria-hidden="true"
    @webglcontextlost="handleContextLost"
    @webglcontextrestored="handleContextRestored"
  />
</template>

<style scoped>
.lyric-page-background-canvas {
  position: absolute;
  inset: 0;
  z-index: 1;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
</style>
