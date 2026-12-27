<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
import ContextMenuPanel from './ContextMenuPanel.vue';
import { useCommentImageMenu } from '@/composables/useCommentImageMenu';
import type { CommentImage } from '@/models/comment';

const props = withDefaults(
  defineProps<{
    open: boolean;
    images: CommentImage[];
    startIndex?: number;
  }>(),
  { startIndex: 0 },
);
const emit = defineEmits<{ 'update:open': [value: boolean] }>();

const currentIndex = ref(0);
const stageRef = ref<HTMLElement | null>(null);
const hasMultiple = computed(() => props.images.length > 1);
const current = computed(() => props.images[currentIndex.value] ?? null);
const { menuOpen, menuX, menuY, openMenu, closeMenu, copyImage, copyImageAddress } =
  useCommentImageMenu(() => current.value);
const dialogTitle = computed(() =>
  hasMultiple.value ? `图片评论（${currentIndex.value + 1}/${props.images.length}）` : '图片评论',
);

/** 每档缩放 1.2 倍；每 100 像素滚动量缩放一档，鼠标一格与触控板连续滚动共用同一换算 */
const SCALE_STEP = 1.2;
const WHEEL_STEP_PIXELS = 100;
/** 缩放档数上下限取整：任意一档反向缩放都能精确回到 1 倍，不会停在 0.969 这类倍率 */
const MIN_ZOOM_STEPS = -4; // 约 0.48 倍
const MAX_ZOOM_STEPS = 10; // 约 6.19 倍

const zoomSteps = ref(0);
const zoomScale = computed(() => Number(Math.pow(SCALE_STEP, zoomSteps.value).toFixed(4)));
const offsetX = ref(0);
const offsetY = ref(0);
const isDragging = ref(false);
const imageRef = ref<HTMLImageElement | null>(null);
const scalePercent = computed(() => Math.round(zoomScale.value * 100));
const imageStyle = computed(() => ({
  transform: `translate(${offsetX.value}px, ${offsetY.value}px) scale(${zoomScale.value})`,
}));

const clampIndex = (value: number) =>
  Math.max(0, Math.min(props.images.length - 1, Number.isFinite(value) ? value : 0));

const clampOffset = (x: number, y: number, scale: number) => {
  const stage = stageRef.value;
  if (!stage || scale <= 1) return { x: 0, y: 0 };
  // 平移范围按图片实际渲染尺寸 × 倍率计算：窄图放大后仍窄于舞台时不允许横向拖动，
  // 否则竖图放大几格就能被整张拖出舞台
  const imageWidth = imageRef.value?.offsetWidth ?? 0;
  const imageHeight = imageRef.value?.offsetHeight ?? 0;
  const limitX = Math.max(0, (imageWidth * scale - stage.clientWidth) / 2);
  const limitY = Math.max(0, (imageHeight * scale - stage.clientHeight) / 2);
  // 上限为 0 时 Math.max 会得到 -0，加 0 归一成正零，避免位移出现 -0
  return {
    x: Math.max(-limitX, Math.min(limitX, x)) + 0,
    y: Math.max(-limitY, Math.min(limitY, y)) + 0,
  };
};

let dragStart: { x: number; y: number; offsetX: number; offsetY: number } | null = null;

const stopDragging = () => {
  dragStart = null;
  isDragging.value = false;
  window.removeEventListener('pointermove', handlePointerMove);
  window.removeEventListener('pointerup', stopDragging);
  window.removeEventListener('pointercancel', stopDragging);
};

const resetZoom = () => {
  zoomSteps.value = 0;
  offsetX.value = 0;
  offsetY.value = 0;
  // 还原时若仍在拖拽，立即结束，避免后续移动把位移又改回去
  stopDragging();
};

/** 以舞台中心为锚点缩放到指定档数 */
const zoomTo = (targetSteps: number, anchorX = 0, anchorY = 0) => {
  const steps = Math.max(MIN_ZOOM_STEPS, Math.min(MAX_ZOOM_STEPS, targetSteps));
  const nextScale = Number(Math.pow(SCALE_STEP, steps).toFixed(4));
  if (nextScale === zoomScale.value) return;
  // 以锚点为不动点缩放：锚点处的图像内容在缩放前后保持在原位
  const ratio = nextScale / zoomScale.value;
  const nextOffset = clampOffset(
    anchorX - (anchorX - offsetX.value) * ratio,
    anchorY - (anchorY - offsetY.value) * ratio,
    nextScale,
  );
  offsetX.value = nextOffset.x;
  offsetY.value = nextOffset.y;
  zoomSteps.value = steps;
};

const handleWheel = (event: WheelEvent) => {
  if (!current.value) return;
  // 横向滚动（触控板横滑、Shift+滚轮）的 deltaY 为 0，不参与缩放
  if (event.deltaY === 0) return;
  // 按滚动量连续换算档数，触控板的细碎滚动不再每条事件都放大一整档
  const delta = event.deltaMode === 1 ? event.deltaY * (WHEEL_STEP_PIXELS / 3) : event.deltaY;
  const steps = Math.max(-3, Math.min(3, -delta / WHEEL_STEP_PIXELS));
  if (steps === 0) return;
  const rect = stageRef.value?.getBoundingClientRect();
  const anchorX = rect ? event.clientX - (rect.left + rect.width / 2) : 0;
  const anchorY = rect ? event.clientY - (rect.top + rect.height / 2) : 0;
  zoomTo(zoomSteps.value + steps, anchorX, anchorY);
};

function handlePointerMove(event: PointerEvent) {
  if (!dragStart) return;
  const nextOffset = clampOffset(
    dragStart.offsetX + (event.clientX - dragStart.x),
    dragStart.offsetY + (event.clientY - dragStart.y),
    zoomScale.value,
  );
  offsetX.value = nextOffset.x;
  offsetY.value = nextOffset.y;
}

const handlePointerDown = (event: PointerEvent) => {
  // 仅放大后允许左键拖拽平移，避免与右键复制菜单冲突
  if (event.button !== 0 || zoomScale.value <= 1) return;
  event.preventDefault();
  dragStart = {
    x: event.clientX,
    y: event.clientY,
    offsetX: offsetX.value,
    offsetY: offsetY.value,
  };
  isDragging.value = true;
  window.addEventListener('pointermove', handlePointerMove);
  window.addEventListener('pointerup', stopDragging);
  window.addEventListener('pointercancel', stopDragging);
};

watch(
  () => [props.open, props.startIndex, props.images.length] as const,
  ([open, startIndex]) => {
    if (open) {
      currentIndex.value = clampIndex(startIndex);
      resetZoom();
    }
  },
  { immediate: true },
);

watch(currentIndex, () => {
  resetZoom();
});

const go = (delta: number) => {
  if (!hasMultiple.value) return;
  currentIndex.value = (currentIndex.value + delta + props.images.length) % props.images.length;
};

const handleKeydown = (event: KeyboardEvent) => {
  if (!props.open) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'c') {
    event.preventDefault();
    void copyImage();
    return;
  }
  // 键盘缩放：+ / - 以舞台中心为锚点缩放一档，0 还原
  if (!event.ctrlKey && !event.metaKey && !event.altKey) {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomTo(zoomSteps.value + 1);
      return;
    }
    if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoomTo(zoomSteps.value - 1);
      return;
    }
    if (event.key === '0') {
      event.preventDefault();
      resetZoom();
      return;
    }
  }
  if (!hasMultiple.value) return;
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    go(-1);
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    go(1);
  }
};

const handleImageKeydown = (event: KeyboardEvent) => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'c') {
    event.preventDefault();
    event.stopPropagation();
    void copyImage();
  }
};

// 打开大图后让图片区域获得焦点，Ctrl/Cmd+C 可直接复制当前图片
watch(
  () => props.open,
  (open) => {
    if (!open) return;
    void nextTick(() => {
      if (props.open) stageRef.value?.focus({ preventScroll: true });
    });
  },
  { flush: 'post' },
);

watch(
  () => props.open,
  (open) => {
    if (typeof window === 'undefined') return;
    if (open) window.addEventListener('keydown', handleKeydown);
    else window.removeEventListener('keydown', handleKeydown);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', handleKeydown);
  if (typeof window !== 'undefined') stopDragging();
});
</script>

<template>
  <Dialog
    :open="open"
    :title="dialogTitle"
    show-close
    no-scroll
    :close-on-escape="!menuOpen"
    :close-on-interact-outside="!menuOpen"
    content-class="comment-image-preview-dialog"
    body-class="comment-image-preview-body"
    :content-style="{
      width: 'min(860px, 92vw)',
      maxWidth: '92vw',
      maxHeight: 'calc(100vh - 80px)',
    }"
    @update:open="emit('update:open', $event)"
  >
    <div class="comment-image-preview" @keydown="handleImageKeydown">
      <div
        ref="stageRef"
        class="comment-image-stage"
        :class="{ 'is-zoomed': zoomScale > 1, 'is-dragging': isDragging }"
        tabindex="0"
        title="滚轮或 +/- 缩放，放大后拖拽平移，双击或按 0 还原；右键或 Ctrl+C 复制图片"
        aria-label="评论图片，滚轮缩放，双击还原，按 Ctrl+C 复制当前图片"
        @contextmenu="openMenu"
        @wheel.prevent="handleWheel"
        @pointerdown="handlePointerDown"
        @dblclick="resetZoom"
      >
        <img
          v-if="current"
          ref="imageRef"
          :src="current.url"
          :alt="current.label || '评论图片'"
          :style="imageStyle"
          draggable="false"
        />
        <span v-if="zoomScale !== 1" class="comment-image-scale" aria-live="polite">
          {{ scalePercent }}%
        </span>
      </div>
      <div v-if="hasMultiple" class="comment-image-nav">
        <Button variant="secondary" size="compact" type="button" @click="go(-1)"> 上一张 </Button>
        <span class="comment-image-index">{{ currentIndex + 1 }} / {{ images.length }}</span>
        <Button variant="secondary" size="compact" type="button" @click="go(1)"> 下一张 </Button>
      </div>
    </div>
  </Dialog>
  <ContextMenuPanel :open="menuOpen" :x="menuX" :y="menuY" :z-index="9990" @close="closeMenu">
    <button type="button" class="song-context-item" role="menuitem" @click="copyImage">
      复制图片
    </button>
    <button type="button" class="song-context-item" role="menuitem" @click="copyImageAddress">
      复制图片地址
    </button>
  </ContextMenuPanel>
</template>

<style scoped>
@reference "@/style.css";

.comment-image-preview {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  min-height: 0;
}

.comment-image-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 160px;
  border-radius: var(--radius-item);
  background: var(--control-muted-bg);
  overflow: hidden;
  cursor: zoom-in;
}

/* 放大后给宽图一个足够高的视口，否则可看区域只有原图高度 */
.comment-image-stage.is-zoomed {
  min-height: min(68vh, 640px);
  cursor: grab;
}

.comment-image-stage.is-dragging {
  cursor: grabbing;
}

.comment-image-scale {
  position: absolute;
  top: 8px;
  right: 8px;
  padding: 2px 8px;
  border-radius: 999px;
  /* 角标浮在图片上，不随主题取色，深浅色下都保持可读 */
  background: rgb(0 0 0 / 0.62);
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}

.comment-image-stage:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--color-primary) 65%, transparent);
  outline-offset: 2px;
}

.comment-image-stage img {
  display: block;
  flex-shrink: 0;
  max-width: 100%;
  max-height: min(68vh, 640px);
  width: auto;
  height: auto;
  object-fit: contain;
  user-select: none;
  transform-origin: center center;
}

.comment-image-nav {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
}

.comment-image-index {
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
</style>
