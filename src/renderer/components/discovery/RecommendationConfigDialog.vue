<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { Icon } from '@iconify/vue';
import Sortable from 'sortablejs';
import Dialog from '@/components/ui/Dialog.vue';
import { useSettingStore } from '@/stores/setting';
import { DISCOVERY_CARD_CATALOG, normalizeDiscoveryCardKeys } from '@/utils/discoveryCards';
import { discoveryCardIcon } from './cardIcons';
import { iconMinus, iconPlus } from '@/icons';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: 'update:open', value: boolean): void }>();

const settings = useSettingStore();
settings.resolveRecommendationCardOrder();

const selectedKeys = computed(() => normalizeDiscoveryCardKeys(settings.recommendationCardOrder));
const selectedCards = computed(() =>
  selectedKeys.value.map((key) => ({
    key,
    title: DISCOVERY_CARD_CATALOG.find((card) => card.key === key)?.title ?? key,
  })),
);
const availableCards = computed(() => {
  const selected = new Set(selectedKeys.value);
  return DISCOVERY_CARD_CATALOG.filter((card) => !selected.has(card.key));
});

const openModel = computed({
  get: () => props.open,
  set: (value: boolean) => emit('update:open', value),
});

const listRef = ref<HTMLElement | null>(null);
let sortable: Sortable | null = null;
let disposed = false;

const setupSort = async () => {
  await nextTick();
  if (disposed) return;
  sortable?.destroy();
  sortable = null;
  if (!listRef.value) return;
  sortable = Sortable.create(listRef.value, {
    animation: 160,
    draggable: '[data-card-key]',
    filter: '[data-card-action]',
    preventOnFilter: false,
    onEnd: (event) => {
      const oldIndex = event.oldDraggableIndex ?? 0;
      const newIndex = event.newDraggableIndex ?? 0;
      const container = listRef.value;
      if (!container) return;
      const siblings = Array.from(
        container.querySelectorAll<HTMLElement>('[data-card-key]'),
      ).filter((el) => el !== event.item);
      // 还原 DOM 让 Vue 按保存后的顺序重新渲染
      if (event.item.parentElement === container) {
        container.insertBefore(event.item, siblings[oldIndex] ?? null);
      }
      settings.moveRecommendationCard(oldIndex, newIndex);
    },
  });
};

watch(
  () => props.open,
  async (value) => {
    if (value) await setupSort();
    else {
      sortable?.destroy();
      sortable = null;
    }
  },
);

watch(
  () => selectedKeys.value.join('|'),
  () => {
    if (props.open) void setupSort();
  },
);

const removeCard = (key: string) => {
  settings.toggleRecommendationCard(key);
};
const addCard = (key: string) => {
  settings.toggleRecommendationCard(key);
};
const restoreDefaults = () => {
  settings.restoreRecommendationCardDefaults();
};

onBeforeUnmount(() => {
  disposed = true;
  sortable?.destroy();
  sortable = null;
});
</script>

<template>
  <Dialog v-model:open="openModel" title="管理推荐" :showClose="true" contentClass="max-w-[520px]">
    <div class="flex flex-col gap-4">
      <p class="text-[12px] text-[var(--color-text-secondary)]">
        拖动调整推荐顺序，首项显示在页面顶部；至少保留一项推荐。
      </p>
      <div class="flex items-center justify-between">
        <span class="text-[17px] font-semibold text-[var(--color-text-main)]">已选推荐</span>
        <button
          type="button"
          class="rounded-full px-2.5 py-1 text-[11px] font-semibold text-[var(--color-primary-text)]"
          style="background: color-mix(in srgb, var(--color-primary) 12%, transparent)"
          @click="restoreDefaults"
        >
          恢复默认
        </button>
      </div>
      <div ref="listRef" class="flex max-h-[45vh] flex-col gap-2 overflow-y-auto">
        <div
          v-for="card in selectedCards"
          :key="card.key"
          :data-card-key="card.key"
          class="flex cursor-grab items-center gap-2.5 rounded-[var(--radius-control)] bg-[var(--control-muted-bg)] px-3 py-2 active:cursor-grabbing"
        >
          <Icon
            :icon="discoveryCardIcon(card.key)"
            width="18"
            height="18"
            class="flex-none text-[var(--color-text-secondary)]"
          />
          <span class="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-main)]">{{
            card.title
          }}</span>
          <button
            type="button"
            data-card-action
            class="flex h-7 w-7 flex-none items-center justify-center rounded-full text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--control-hover-bg)] disabled:opacity-40"
            :disabled="selectedCards.length <= 1"
            :aria-label="`移除${card.title}`"
            title="移除推荐"
            @click="removeCard(card.key)"
          >
            <Icon :icon="iconMinus" width="14" height="14" />
          </button>
        </div>
      </div>

      <div class="flex flex-col gap-2">
        <span class="text-[17px] font-semibold text-[var(--color-text-main)]">更多推荐</span>
        <div class="flex max-h-[35vh] flex-col gap-2 overflow-y-auto">
          <div
            v-for="card in availableCards"
            :key="card.key"
            class="flex items-center gap-2.5 rounded-[var(--radius-control)] bg-[var(--control-muted-bg)] px-3 py-2"
          >
            <Icon
              :icon="discoveryCardIcon(card.key)"
              width="18"
              height="18"
              class="flex-none text-[var(--color-text-secondary)]"
            />
            <span class="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-main)]">{{
              card.title
            }}</span>
            <button
              type="button"
              class="flex h-7 w-7 flex-none items-center justify-center rounded-full text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--control-hover-bg)]"
              :aria-label="`添加${card.title}`"
              title="添加推荐"
              @click="addCard(card.key)"
            >
              <Icon :icon="iconPlus" width="14" height="14" />
            </button>
          </div>
        </div>
      </div>
    </div>
  </Dialog>
</template>
