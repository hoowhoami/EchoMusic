<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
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
const hasMultiple = computed(() => props.images.length > 1);
const current = computed(() => props.images[currentIndex.value] ?? null);
const dialogTitle = computed(() =>
  hasMultiple.value ? `图片评论（${currentIndex.value + 1}/${props.images.length}）` : '图片评论',
);

const clampIndex = (value: number) =>
  Math.max(0, Math.min(props.images.length - 1, Number.isFinite(value) ? value : 0));

watch(
  () => [props.open, props.startIndex, props.images.length] as const,
  ([open, startIndex]) => {
    if (open) currentIndex.value = clampIndex(startIndex);
  },
  { immediate: true },
);

const go = (delta: number) => {
  if (!hasMultiple.value) return;
  currentIndex.value = (currentIndex.value + delta + props.images.length) % props.images.length;
};

const handleKeydown = (event: KeyboardEvent) => {
  if (!props.open || !hasMultiple.value) return;
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    go(-1);
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    go(1);
  }
};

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
});
</script>

<template>
  <Dialog
    :open="open"
    :title="dialogTitle"
    show-close
    no-scroll
    content-class="comment-image-preview-dialog"
    body-class="comment-image-preview-body"
    :content-style="{
      width: 'min(860px, 92vw)',
      maxWidth: '92vw',
      maxHeight: 'calc(100vh - 80px)',
    }"
    @update:open="emit('update:open', $event)"
  >
    <div class="comment-image-preview">
      <div class="comment-image-stage">
        <img
          v-if="current"
          :src="current.url"
          :alt="current.label || '评论图片'"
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
}

.comment-image-stage img {
  display: block;
  max-width: 100%;
  max-height: min(68vh, 640px);
  width: auto;
  height: auto;
  object-fit: contain;
  user-select: none;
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
