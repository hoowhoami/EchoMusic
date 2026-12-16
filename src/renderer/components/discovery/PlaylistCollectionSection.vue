<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useElementSize } from '@vueuse/core';
import { Icon } from '@iconify/vue';
import Cover from '@/components/ui/Cover.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import { iconChevronLeft, iconChevronRight } from '@/icons';

export interface PlaylistCollectionCard {
  id: string;
  title: string;
  coverUrl: string;
  extra: string;
  routeName: 'playlist-detail' | 'album-detail';
}

interface Props {
  heading: string;
  stateKey: string;
  items: PlaylistCollectionCard[];
  loading?: boolean;
  errorMessage?: string;
}

const props = withDefaults(defineProps<Props>(), {
  loading: false,
  errorMessage: '',
});

const emit = defineEmits<{ (e: 'retry'): void }>();

const router = useRouter();
const contentRef = ref<HTMLElement | null>(null);
const { width: contentWidth } = useElementSize(contentRef);
const scrollerRef = ref<HTMLElement | null>(null);

const columns = computed(() => Math.max(1, Math.floor((contentWidth.value + 20) / 200)));
const cardWidth = computed(() =>
  Math.max(0, Math.floor((contentWidth.value - (columns.value - 1) * 20) / columns.value)),
);
const skeletons = computed(() => props.loading && props.items.length === 0);
const empty = computed(() => !props.loading && props.items.length === 0);

const openCard = (card: PlaylistCollectionCard) => {
  void router.push({ name: card.routeName, params: { id: card.id } });
};

const scrollByCard = (direction: 1 | -1) => {
  const element = scrollerRef.value;
  if (!element) return;
  const step = (cardWidth.value + 20) * direction;
  element.scrollBy({ left: step, behavior: 'smooth' });
};
</script>

<template>
  <section class="playlist-collection-section" :data-state-key="stateKey">
    <div class="flex min-h-[36px] items-center gap-3">
      <h2 class="min-w-0 flex-1 truncate text-[15px] font-semibold text-[var(--color-text-main)]">
        {{ heading }}
      </h2>
      <slot name="actions" />
    </div>

    <div ref="contentRef" class="relative mt-4 min-w-0">
      <div
        v-if="empty"
        class="flex h-[130px] flex-col items-center justify-center gap-2 text-center"
      >
        <span class="text-[12px] text-[var(--color-text-secondary)]">{{
          errorMessage || '暂时没有内容'
        }}</span>
        <button
          v-if="errorMessage"
          type="button"
          class="rounded-full px-2.5 py-1 text-[11px] font-semibold text-[var(--color-primary-text)]"
          style="background: color-mix(in srgb, var(--color-primary) 12%, transparent)"
          @click="emit('retry')"
        >
          重试
        </button>
      </div>

      <div
        v-else
        ref="scrollerRef"
        class="collection-scroller flex min-w-0 snap-x gap-5 overflow-x-auto overflow-y-hidden pb-1"
      >
        <template v-if="skeletons">
          <div
            v-for="index in columns"
            :key="index"
            class="flex flex-none flex-col gap-2"
            :style="{ width: `${cardWidth}px` }"
            aria-hidden="true"
          >
            <Skeleton
              variant="rect"
              :width="cardWidth"
              :height="cardWidth"
              radius="var(--radius-media)"
            />
            <Skeleton variant="text" height="13" width="80%" />
            <Skeleton variant="text" height="11" width="50%" />
          </div>
        </template>
        <template v-else>
          <button
            v-for="card in items"
            :key="`${card.routeName}:${card.id}`"
            type="button"
            class="group flex flex-none snap-start flex-col gap-2 text-left"
            :style="{ width: `${cardWidth}px` }"
            @click="openCard(card)"
          >
            <Cover
              :url="card.coverUrl"
              :size="400"
              class="collection-card-cover block w-full overflow-hidden rounded-[var(--radius-media)]"
              :style="{ height: `${cardWidth}px` }"
            />
            <span class="truncate text-[13px] font-semibold text-[var(--color-text-main)]">{{
              card.title
            }}</span>
            <span class="truncate text-[11px] text-[var(--color-text-secondary)]">{{
              card.extra
            }}</span>
          </button>
        </template>
      </div>

      <template v-if="!empty && !skeletons && items.length > columns">
        <button
          type="button"
          class="collection-arrow left"
          aria-label="上一组"
          title="上一组"
          @click="scrollByCard(-1)"
        >
          <Icon :icon="iconChevronLeft" width="18" height="18" />
        </button>
        <button
          type="button"
          class="collection-arrow right"
          aria-label="下一组"
          title="下一组"
          @click="scrollByCard(1)"
        >
          <Icon :icon="iconChevronRight" width="18" height="18" />
        </button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.playlist-collection-section {
  border-radius: var(--radius-popover);
  background: color-mix(in srgb, var(--color-text-main) 4%, transparent);
  padding: 16px;
}

.collection-scroller {
  scrollbar-width: none;
  scroll-snap-type: x proximity;
}

.collection-scroller::-webkit-scrollbar {
  display: none;
}

.collection-card-cover {
  aspect-ratio: 1;
}

.collection-arrow {
  position: absolute;
  top: 50%;
  z-index: 2;
  display: flex;
  height: 48px;
  width: 38px;
  transform: translateY(-50%);
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-bg-main) 86%, transparent);
  color: var(--color-text-main);
  opacity: 0;
  transition: opacity 0.15s ease;
  box-shadow: 0 2px 8px rgb(0 0 0 / 12%);
}

.collection-arrow.left {
  left: -12px;
}

.collection-arrow.right {
  right: -12px;
}

.playlist-collection-section:hover .collection-arrow {
  opacity: 1;
}

.collection-arrow:hover {
  color: var(--color-primary-text);
}
</style>
