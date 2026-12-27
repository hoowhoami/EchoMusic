<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { isPageFrozen, onPageFreezeChange } from '@/utils/pageFreeze';
import {
  COVER_FROSTED_GLASS_DEFAULTS,
  COVER_GLARE_FADE_MS,
  COVER_GLASS_TILT_SCALE,
  CoverFrostedGlassRenderer,
  coverGlassBasisFromTransform,
  coverGlassRenderSize,
  scaleCoverGlassTilt,
} from './coverFrostedGlassRenderer';

/**
 * 封面压花磨砂玻璃层（AM 与普通封面共用）：
 * 采样父级 .lyric-cover-surface 内已经渲染好的静态封面图或动态封面视频帧，
 * 在 WebGL 中经课程玻璃材质（折射色散、浮雕焦散、双瓣 GGX 高光）重绘后覆盖在封面上。
 * 不做背景深度计算、不含夹丝网；仅在封面变化、CSS 3D 倾斜过渡未收敛、高光线性过渡或视频换帧时绘制，静止后自停。
 * 光源高光（glare）在鼠标不在封面上时为 0，移入/移出时以线性速率在目标值与 0 之间过渡。
 * WebGL 不可用、上下文丢失或像素读取失败时自动隐藏画布，回落到原 DOM 封面。
 */
const canvasRef = ref<HTMLCanvasElement | null>(null);
const ready = ref(false);

let renderer: CoverFrostedGlassRenderer | null = null;
let surface: HTMLElement | null = null;
let mounted = false;
let contextLost = false;
let frame = 0;
let resizeDirty = true;
let needsTextureUpload = true;
let forceDraw = false;
let settleFrames = 0;
let lastTransform = '';
let sourceEl: HTMLImageElement | HTMLVideoElement | null = null;
let sourceUrl = '';
let lastVideoTime = -1;

// 高光强度线性过渡状态：初始不在封面上，glare 从 0 起步。
let currentGlare = 0;
let glareFrom = 0;
let glareTarget = 0;
let glareStartedAt = 0;
let glareAnimating = false;
let transformTransitionFlag = false;

let observer: MutationObserver | null = null;
let resizeObserver: ResizeObserver | null = null;
let disposeFreezeListener: (() => void) | null = null;

const setReady = (value: boolean) => {
  if (ready.value !== value) ready.value = value;
};

const stopFrames = () => {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
};

const canRun = () =>
  mounted && !contextLost && renderer !== null && !document.hidden && !isPageFrozen();

const isSourceReady = (source: HTMLImageElement | HTMLVideoElement) => {
  if (source instanceof HTMLImageElement) {
    return source.complete && source.naturalWidth > 0 && source.naturalHeight > 0;
  }
  return source.readyState >= 2 && source.videoWidth > 0;
};

/** 与 DynamicAlbumCover 显示口径一致：就绪且显示中的视频优先，其次当前静态封面图。 */
const findSource = (): HTMLImageElement | HTMLVideoElement | null => {
  if (!surface) return null;
  const video = surface.querySelector<HTMLVideoElement>('video.dynamic-cover-video.is-ready');
  if (video && isSourceReady(video)) return video;
  const img = surface.querySelector<HTMLImageElement>('img.cover-img');
  if (img) return img;
  return null;
};

const sourceKeyOf = (source: HTMLImageElement | HTMLVideoElement | null) => {
  if (!source) return '';
  if (source instanceof HTMLVideoElement) return `video:${source.currentSrc || source.src || ''}`;
  return `img:${source.currentSrc || source.src || ''}`;
};

const uploadSource = (source: HTMLImageElement | HTMLVideoElement) => {
  if (!renderer) return false;
  try {
    if (source instanceof HTMLImageElement) {
      renderer.setCoverSource(source, source.naturalWidth, source.naturalHeight);
    } else {
      const w = source.videoWidth || source.width || 1;
      const h = source.videoHeight || source.height || 1;
      renderer.setCoverSource(source, w, h);
    }
    sourceEl = source;
    sourceUrl = sourceKeyOf(source);
    lastVideoTime = source instanceof HTMLVideoElement ? source.currentTime : -1;
    needsTextureUpload = false;
    return true;
  } catch {
    return false;
  }
};

const createRenderer = () => {
  const canvas = canvasRef.value;
  if (!canvas) return false;
  try {
    renderer?.dispose();
    renderer = new CoverFrostedGlassRenderer(canvas);
    return true;
  } catch {
    renderer = null;
    setReady(false);
    return false;
  }
};

/** WebGL 彻底不可用时只隐藏玻璃层，保留原封面，不再反复重试。 */
const disableGlass = () => {
  stopFrames();
  needsTextureUpload = true;
  sourceEl = null;
  sourceUrl = '';
  setReady(false);
};

const applyResize = () => {
  if (!renderer || !surface) return;
  resizeDirty = false;
  const rect = surface.getBoundingClientRect();
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const size = coverGlassRenderSize(rect.width, rect.height, dpr);
  renderer.resize(size.width, size.height);
  forceDraw = true;
};

/**
 * 判断封面 transform 的 CSS 过渡是否仍在进行。
 * 不能靠连续两帧 computed transform 字符串是否相同判断：按下左键刚触发过渡时首帧进度为 0，
 * 或合成器动画尚未同步回主线程，都会连续读到相同旧矩阵而误判收敛、提前停表。
 */
const hasActiveTransformTransition = (): boolean => {
  if (!surface) return false;
  if (typeof surface.getAnimations === 'function') {
    try {
      return surface.getAnimations().some((animation) => {
        const property = (animation as CSSTransition).transitionProperty;
        return property === 'transform' && animation.playState === 'running';
      });
    } catch {
      // 不支持 getAnimations 的环境回退到 transition 事件标记。
    }
  }
  return transformTransitionFlag;
};

/**
 * 按经过的墙钟时间线性推进高光强度，返回是否还在过渡中。
 * 与封面倾斜共用 data-pressed 命中状态：移出、失焦、页面隐藏或取消按压都会撤掉该标记，目标随之归零。
 */
const stepGlare = (now: number): boolean => {
  if (!surface) return false;
  const nextTarget = surface.hasAttribute('data-pressed') ? COVER_FROSTED_GLASS_DEFAULTS.glare : 0;
  if (nextTarget !== glareTarget) {
    // 中途反向（如淡入一半就移开）从当前值线性过渡，不跳变。
    glareFrom = currentGlare;
    glareTarget = nextTarget;
    glareStartedAt = now;
    glareAnimating = true;
  }
  if (!glareAnimating) return false;

  if (COVER_GLARE_FADE_MS <= 0) {
    currentGlare = glareTarget;
    glareAnimating = false;
  } else {
    const progress = Math.min(1, Math.max(0, (now - glareStartedAt) / COVER_GLARE_FADE_MS));
    currentGlare = glareFrom + (glareTarget - glareFrom) * progress;
    if (progress >= 1) {
      currentGlare = glareTarget;
      glareAnimating = false;
    }
  }
  return true;
};

const tick = () => {
  frame = 0;
  if (!canRun() || !renderer || !surface) return;

  if (resizeDirty) applyResize();

  let redraw = forceDraw;
  forceDraw = false;

  const found = findSource();
  const foundKey = sourceKeyOf(found);
  if (sourceUrl && foundKey !== sourceUrl) {
    // 切歌或视频/海报切换：新静态图未加载完成时先撤下玻璃层，避免旧封面盖住加载占位。
    if (found && isSourceReady(found)) {
      if (uploadSource(found)) redraw = true;
      else {
        disableGlass();
        return;
      }
    } else {
      sourceEl = found;
      sourceUrl = foundKey;
      needsTextureUpload = true;
      setReady(false);
    }
  } else if (found && (needsTextureUpload || sourceEl !== found) && isSourceReady(found)) {
    if (uploadSource(found)) redraw = true;
    else {
      disableGlass();
      return;
    }
  } else if (!found && sourceEl) {
    sourceEl = null;
    sourceUrl = '';
    setReady(false);
  }

  // 动态封面播放时按视频时钟换帧；未换帧且姿态已静止时不重复上传纹理。
  const video = sourceEl instanceof HTMLVideoElement ? sourceEl : null;
  if (video && !video.paused && !video.ended && video.readyState >= 2) {
    if (video.currentTime !== lastVideoTime && isSourceReady(video)) {
      if (uploadSource(video)) redraw = true;
      else {
        disableGlass();
        return;
      }
    }
  }

  // 读取 CSS 3D 倾斜的实际显示矩阵，使玻璃法线与高光过渡帧跟封面形变严格同步。
  const transform = getComputedStyle(surface).transform || 'none';
  if (transform !== lastTransform) {
    lastTransform = transform;
    settleFrames = 0;
    redraw = true;
  } else {
    settleFrames += 1;
  }

  const glareInTransition = stepGlare(performance.now());
  if (glareInTransition) redraw = true;

  // 只有纹理源已就绪（needsTextureUpload 为 false）才绘制并点亮玻璃层，避免旧纹理被当成新封面显示。
  if (redraw && sourceEl && !needsTextureUpload && renderer) {
    try {
      const basis = scaleCoverGlassTilt(
        coverGlassBasisFromTransform(transform),
        COVER_GLASS_TILT_SCALE,
      );
      renderer.draw(basis, { ...COVER_FROSTED_GLASS_DEFAULTS, glare: currentGlare });
      setReady(true);
    } catch {
      disableGlass();
      return;
    }
  }

  const transformTransitioning = hasActiveTransformTransition();
  const videoActive = video !== null && !video.paused && !video.ended && video.readyState >= 2;
  if (
    canRun() &&
    (videoActive || glareAnimating || transformTransitioning || settleFrames < 2 || resizeDirty)
  ) {
    frame = requestAnimationFrame(tick);
  }
};

const scheduleDraw = (force = true) => {
  if (force) forceDraw = true;
  if (!frame && canRun()) frame = requestAnimationFrame(tick);
};

const handleVisibilityChange = () => {
  if (document.hidden || isPageFrozen()) stopFrames();
  else scheduleDraw(true);
};

const handleContextLost = (event: Event) => {
  event.preventDefault();
  contextLost = true;
  stopFrames();
  renderer = null;
  sourceEl = null;
  sourceUrl = '';
  setReady(false);
};

const handleContextRestored = () => {
  if (!mounted || !contextLost) return;
  contextLost = false;
  if (!createRenderer()) return;
  resizeDirty = true;
  needsTextureUpload = true;
  lastTransform = '';
  scheduleDraw(true);
};

const handleSourceEvent = () => {
  needsTextureUpload = true;
  scheduleDraw(true);
};

const handleTransitionRun = (event: Event) => {
  if ((event as TransitionEvent).propertyName !== 'transform') return;
  transformTransitionFlag = true;
  scheduleDraw(true);
};

const handleTransitionEnd = (event: Event) => {
  if ((event as TransitionEvent).propertyName !== 'transform') return;
  transformTransitionFlag = false;
  // 收尾帧：transitionend / cancel 后再画一次，确保停表时落在最终矩阵。
  scheduleDraw(true);
};

onMounted(() => {
  const canvas = canvasRef.value;
  surface = canvas?.parentElement ?? null;
  if (!canvas || !surface) return;

  if (!createRenderer()) return;
  mounted = true;

  try {
    observer = new MutationObserver(() => scheduleDraw(true));
    observer.observe(surface, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'style',
        'src',
        'class',
        'data-pressed',
        'data-left-pressed',
        'data-pressure-phase',
      ],
    });
  } catch {
    observer = null;
  }

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      resizeDirty = true;
      scheduleDraw(true);
    });
    resizeObserver.observe(surface);
  }

  // load / loadeddata / playing / error 不冒泡，使用捕获阶段监听静态图与动态封面视频的就绪时机。
  surface.addEventListener('load', handleSourceEvent, true);
  surface.addEventListener('loadeddata', handleSourceEvent, true);
  surface.addEventListener('playing', handleSourceEvent, true);
  surface.addEventListener('error', handleSourceEvent, true);
  surface.addEventListener('transitionrun', handleTransitionRun);
  surface.addEventListener('transitionstart', handleTransitionRun);
  surface.addEventListener('transitionend', handleTransitionEnd);
  surface.addEventListener('transitioncancel', handleTransitionEnd);
  canvas.addEventListener('webglcontextlost', handleContextLost);
  canvas.addEventListener('webglcontextrestored', handleContextRestored);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  disposeFreezeListener = onPageFreezeChange((frozen) => {
    if (frozen) stopFrames();
    else scheduleDraw(true);
  });

  scheduleDraw(true);
});

onUnmounted(() => {
  mounted = false;
  stopFrames();
  observer?.disconnect();
  observer = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (surface) {
    surface.removeEventListener('load', handleSourceEvent, true);
    surface.removeEventListener('loadeddata', handleSourceEvent, true);
    surface.removeEventListener('playing', handleSourceEvent, true);
    surface.removeEventListener('error', handleSourceEvent, true);
    surface.removeEventListener('transitionrun', handleTransitionRun);
    surface.removeEventListener('transitionstart', handleTransitionRun);
    surface.removeEventListener('transitionend', handleTransitionEnd);
    surface.removeEventListener('transitioncancel', handleTransitionEnd);
  }
  const canvas = canvasRef.value;
  canvas?.removeEventListener('webglcontextlost', handleContextLost);
  canvas?.removeEventListener('webglcontextrestored', handleContextRestored);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  disposeFreezeListener?.();
  disposeFreezeListener = null;
  renderer?.dispose();
  renderer = null;
  surface = null;
});
</script>

<template>
  <canvas
    ref="canvasRef"
    class="cover-frosted-glass"
    :class="{ 'is-ready': ready }"
    aria-hidden="true"
  ></canvas>
</template>
