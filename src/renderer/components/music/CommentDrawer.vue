<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue';
import type { ComponentPublicInstance } from 'vue';
import { useVModel } from '@vueuse/core';
import Drawer from '@/components/ui/Drawer.vue';
import DrawerHeader from '@/components/ui/DrawerHeader.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import CommentComposer from '@/components/music/CommentComposer.vue';
import CommentList from '@/components/music/CommentList.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import { useComments, type CommentResourceType } from '@/composables/useComments';
import type { MusicCommentOrder } from '@/api/comment';
import { iconClock, iconFlame } from '@/icons';

interface Props {
  open?: boolean;
  resourceId: string;
  resourceType?: CommentResourceType;
  mixSongId?: string;
  /** 歌曲 hash，用于热度/时间排行接口 */
  hash?: string;
  title?: string;
}

const props = withDefaults(defineProps<Props>(), {
  open: false,
  resourceType: 'music',
  title: '评论',
});

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
}>();

const open = useVModel(props, 'open', emit, { defaultValue: false });
const scrollRef = ref<HTMLElement | null>(null);
let currentResourceKey = '';

const setScrollRef = (target: Element | ComponentPublicInstance | null) => {
  scrollRef.value = target instanceof HTMLElement ? target : null;
};

const commentOrderValues: MusicCommentOrder[] = ['all', 'hot', 'new'];

const {
  isLoadingComments,
  comments,
  hasMore,
  commentOrder,
  setCommentOrder,
  singerComments,
  showCommentsEnd,
  fetchComments,
  updateResource,
  total,
  stop,
  resume,
} = useComments({
  resourceId: props.resourceId,
  resourceType: props.resourceType,
  mixSongId: props.mixSongId,
  hash: props.hash,
});

const commentOrderIndex = computed({
  get: () => commentOrderValues.indexOf(commentOrder.value),
  set: (value: number) => {
    const order = commentOrderValues[value];
    if (order) setCommentOrder(order);
  },
});

const handleScroll = () => {
  if (!scrollRef.value) return;
  const { scrollTop, scrollHeight, clientHeight } = scrollRef.value;
  if (scrollHeight - scrollTop - clientHeight < 300) {
    if (!isLoadingComments.value && hasMore.value) {
      void fetchComments();
    }
  }
};

const resourceKey = () =>
  `${props.resourceType}:${props.resourceId}:${props.mixSongId ?? ''}:${props.hash ?? ''}`;

// A lazy-mounted drawer may already be open. Handle visibility and resource
// together so the initial load runs and simultaneous prop changes fetch once.
watch(
  [() => open.value, resourceKey],
  async ([isOpen, key]) => {
    updateResource({
      resourceId: props.resourceId,
      resourceType: props.resourceType,
      mixSongId: props.mixSongId,
      hash: props.hash,
    });
    if (!isOpen) {
      stop();
      if (key !== currentResourceKey) currentResourceKey = '';
      return;
    }
    resume();
    if (key !== currentResourceKey || comments.value.length === 0) {
      currentResourceKey = key;
      await fetchComments(true);
    }
  },
  { immediate: true },
);

onScopeDispose(stop);
</script>

<template>
  <Drawer
    v-model:open="open"
    side="right"
    :title="title"
    overlayClass="comment-drawer-overlay"
    panelClass="comment-drawer"
  >
    <DrawerHeader class="comment-drawer-header" @close="open = false">
      <template #title
        ><div class="comment-drawer-heading">
          <div class="comment-drawer-title">{{ title }}</div>
          <div v-if="total > 0" class="comment-drawer-meta">{{ total }} 条</div>
        </div></template
      >
    </DrawerHeader>

    <Scrollbar
      :hide-scrollbar="false"
      class="flex-1 min-h-0"
      :content-props="{ ref: setScrollRef }"
      @scroll="handleScroll"
    >
      <div class="comment-drawer-body">
        <CustomTabBar
          v-if="resourceType === 'music'"
          v-model="commentOrderIndex"
          class="comment-drawer-order-tabs"
          size="sm"
          :tabs="['全部评论', '热度', '时间']"
          ariaLabel="评论顺序"
        >
          <template #tab="{ label, index }">
            <span class="comment-drawer-order-label">
              <Icon v-if="index === 1" :icon="iconFlame" width="12" height="12" />
              <Icon v-else-if="index === 2" :icon="iconClock" width="12" height="12" />
              {{ label }}
            </span>
          </template>
        </CustomTabBar>

        <div v-if="singerComments.length" class="comment-drawer-section">歌手说</div>
        <CommentList
          :resource-id="resourceId"
          v-if="singerComments.length"
          :comments="singerComments"
          :loading="false"
          :resourceType="resourceType"
          :fallbackMixSongId="mixSongId || resourceId"
          compact
          hide-empty
        />
        <div v-if="singerComments.length" class="comment-drawer-divider"></div>

        <CommentList
          :resource-id="resourceId"
          :comments="comments"
          :loading="isLoadingComments"
          :resourceType="resourceType"
          :fallbackMixSongId="mixSongId || resourceId"
          compact
          @deleted="fetchComments(true)"
        />

        <div v-if="isLoadingComments || showCommentsEnd" class="comment-drawer-load-more">
          <div v-if="isLoadingComments" class="comment-drawer-loading-inline">
            <div class="comment-drawer-loading-spinner"></div>
            <span>加载中...</span>
          </div>
          <div v-else class="comment-drawer-end-hint">已加载全部评论</div>
        </div>
      </div>
      <CommentComposer
        class="comment-drawer-composer"
        :resource="{
          type: resourceType,
          id: resourceType === 'music' ? mixSongId || resourceId : resourceId,
        }"
        @sent="fetchComments(true)"
      />
    </Scrollbar>
  </Drawer>
</template>

<style scoped>
@reference "@/style.css";

.comment-drawer-composer {
  position: sticky;
  bottom: 12px;
  z-index: 5;
  width: calc(100% - 32px);
  box-sizing: border-box;
  margin: 12px auto;
}

:global(.comment-drawer-overlay) {
  z-index: 1500;
  background: var(--surface-scrim-bg);
}

:global(.drawer-panel.comment-drawer) {
  z-index: 1510;
  padding: 0;
  top: var(--drawer-safe-top);
  right: 12px;
  bottom: var(--drawer-safe-bottom);
  width: min(460px, calc(100vw - 24px));
  border-radius: var(--radius-popover);
  box-shadow: var(--shadow-dialog);
  overflow: hidden;
  font-size: 13px;
}

@media (max-width: 420px) {
  :global(.drawer-panel.comment-drawer) {
    --drawer-top-gap: 4px;
    --drawer-bottom-gap: 8px;
    right: 8px;
    width: min(460px, calc(100vw - 16px));
  }
}

.comment-drawer-header {
  border-bottom: 1px solid var(--border-subtle);
}

.comment-drawer-heading {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.comment-drawer-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--color-text-main);
}

.comment-drawer-meta {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
}

.comment-drawer-body {
  padding: 12px 16px 24px;
}

.comment-drawer-order-tabs {
  width: 100%;
  margin-bottom: 4px;
}

.comment-drawer-order-label {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 抽屉内评论文字缩小 */
.comment-drawer-body :deep(.comment-name) {
  font-size: 12px;
}

.comment-drawer-body :deep(.comment-content) {
  font-size: 12px;
  margin-top: 8px;
}

.comment-drawer-body :deep(.comment-item) {
  padding: 14px;
  margin-bottom: 8px;
  border-radius: var(--radius-popover);
}

.comment-drawer-body :deep(.comment-avatar) {
  width: 30px;
  height: 30px;
  border-radius: var(--radius-popover);
}

.comment-drawer-body :deep(.comment-reply) {
  font-size: 11px;
  margin-top: 8px;
}

.comment-drawer-body :deep(.comment-like) {
  font-size: 10px;
  padding: 4px 8px;
}

.comment-drawer-body :deep(.comment-floor-inline) {
  padding: 10px 12px;
}

.comment-drawer-body :deep(.comment-floor-reply-content) {
  font-size: 12px;
}

.comment-drawer-body :deep(.comment-floor-reply-name) {
  font-size: 11px;
}

.comment-drawer-section {
  margin: 12px 0 8px;
  padding: 0 4px;
  font-size: 13px;
  font-weight: 700;
  color: var(--color-text-secondary);
}

.comment-drawer-divider {
  margin: 12px 4px;
  height: 1px;
  background: var(--border-subtle);
}

.comment-drawer-load-more {
  display: flex;
  justify-content: center;
  margin: 18px 0 12px;
}

.comment-drawer-loading-inline {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
}

.comment-drawer-loading-spinner {
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 2px solid color-mix(in srgb, var(--color-primary) 28%, transparent);
  border-top-color: var(--color-primary);
  animation: comment-drawer-spin 0.8s linear infinite;
}

@keyframes comment-drawer-spin {
  to {
    transform: rotate(360deg);
  }
}

.comment-drawer-end-hint {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
}
</style>
