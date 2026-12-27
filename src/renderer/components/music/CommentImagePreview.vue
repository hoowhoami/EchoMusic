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

const MIN_SCALE = 0.5;
const MAX_SCALE = 6;
const SCALE_STEP = 1.2;

const zoomScale = ref(1);
const offsetX = ref(0);
const offsetY = ref(0);
const isDragging = ref(false);
const imageStyle = computed(() => ({
  transform: `translate(${offsetX.value}px, ${offsetY.value}px) scale(${zoomScale.value})`,
}));

const clampIndex = (value: number) =>
  Math.max(0, Math.min(props.images.length - 1, Number.isFinite(value) ? value : 0));

const clampOffset = (x: number, y: number, scale: number) => {
  const stage = stageRef.value;
  if (!stage || scale <= 1) return { x: 0, y: 0 };
  // 限制平移范围，避免图片被拖出舞台找不回来
  const limitX = (stage.clientWidth * scale) / 2;
  const limitY = (stage.clientHeight * scale) / 2;
  return {
    x: Math.max(-limitX, Math.min(limitX, x)),
    y: Math.max(-limitY, Math.min(limitY, y)),
  };
};

const resetZoom = () => {
  zoomScale.value = 1;
  offsetX.value = 0;
  offsetY.value = 0;
  isDragging.value = false;
};

const handleWheel = (event: WheelEvent) => {
  if (!current.value) return;
  const factor = event.deltaY < 0 ? SCALE_STEP : 1 / SCALE_STEP;
  const nextScale = Math.min(
    MAX_SCALE,
    Math.max(MIN_SCALE, Number((zoomScale.value * factor).toFixed(4))),
  );
  if (nextScale === zoomScale.value) return;
  if (stageRef.value) {
    const rect = stageRef.value.getBoundingClientRect();
    // 以鼠标指针所在位置为锚点缩放，保证指针下的图像点保持不动
    const mouseX = event.clientX - (rect.left + rect.width / 2);
    const mouseY = event.clientY - (rect.top + rect.height / 2);
    const ratio = nextScale / zoomScale.value;
    const nextOffset = clampOffset(
      mouseX - (mouseX - offsetX.value) * ratio,
      mouseY - (mouseY - offsetY.value) * ratio,
      nextScale,
    );
    offsetX.value = nextOffset.x;
    offsetY.value = nextOffset.y;
  }
  zoomScale.value = nextScale;
};

let dragStart: { x: number; y: number; offsetX: number; offsetY: number } | null = null;

const stopDragging = () => {
  dragStart = null;
  isDragging.value = false;
  window.removeEventListener('pointermove', handlePointerMove);
  window.removeEventListener('pointerup', stopDragging);
  window.removeEventListener('pointercancel', stopDragging);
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
        title="滚轮缩放，放大后拖拽平移，双击还原；右键或 Ctrl+C 复制图片"
        aria-label="评论图片，滚轮缩放，双击还原，按 Ctrl+C 复制当前图片"
        @contextmenu="openMenu"
        @wheel.prevent="handleWheel"
        @pointerdown="handlePointerDown"
        @dblclick="resetZoom"
      >
        <img
          v-if="current"
          :src="current.url"
          :alt="current.label || '评论图片'"
          :style="imageStyle"
          draggable="false"
        />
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

.comment-image-stage.is-zoomed {
  cursor: grab;
}

.comment-image-stage.is-dragging {
  cursor: grabbing;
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
