<script setup lang="ts">
import { ref } from 'vue';
import type { CommentImage } from '@/models/comment';
import ContextMenuPanel from './ContextMenuPanel.vue';
import { useCommentImageMenu } from '@/composables/useCommentImageMenu';

const props = withDefaults(
  defineProps<{
    images: CommentImage[];
    compact?: boolean;
  }>(),
  { compact: false },
);
const emit = defineEmits<{ preview: [index: number] }>();

const activeIndex = ref(0);
const { menuOpen, menuX, menuY, openMenu, closeMenu, copyImage, copyImageAddress } =
  useCommentImageMenu(() => props.images[activeIndex.value] ?? null);

const openContextMenu = (event: MouseEvent, index: number) => {
  activeIndex.value = index;
  openMenu(event);
};
</script>

<template>
  <div
    class="comment-images"
    :class="[compact && 'is-compact', images.length === 1 && 'is-single']"
  >
    <button
      v-for="(image, index) in images"
      :key="`${image.url}-${index}`"
      type="button"
      class="comment-image-button"
      :aria-label="image.label || '查看图片'"
      @click="emit('preview', index)"
      @contextmenu="openContextMenu($event, index)"
    >
      <img
        :src="image.url"
        :alt="image.label || '评论图片'"
        loading="lazy"
        decoding="async"
        draggable="false"
      />
    </button>
  </div>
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

.comment-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
  max-width: 100%;
}

.comment-image-button {
  width: 86px;
  height: 86px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-item);
  overflow: hidden;
  background: var(--control-muted-bg);
  cursor: zoom-in;
  flex-shrink: 0;
}

.comment-images.is-single .comment-image-button {
  width: 160px;
  height: 160px;
}

.comment-image-button img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: transform 0.18s ease;
}

.comment-image-button:hover img {
  transform: scale(1.03);
}

.comment-images.is-compact {
  margin-top: 8px;
  gap: 5px;
}

.comment-images.is-compact .comment-image-button {
  width: 64px;
  height: 64px;
}

.comment-images.is-compact.is-single .comment-image-button {
  width: 118px;
  height: 118px;
}
</style>
