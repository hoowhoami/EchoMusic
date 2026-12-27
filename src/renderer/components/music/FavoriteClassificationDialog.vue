<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useResizeObserver, useWindowSize } from '@vueuse/core';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
import Cover from '@/components/ui/Cover.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import { useFavoriteClassificationsStore } from '@/stores/favoriteClassifications';
import type { ClassificationRow } from '@/utils/favoriteClassificationRules';
import { iconCheckMark, iconFilter, iconHeartFilled, iconList, iconLoader2 } from '@/icons';

const props = defineProps<{ open: boolean; favoriteCount: number }>();
const emit = defineEmits<{ 'update:open': [value: boolean] }>();
const categories = useFavoriteClassificationsStore();
const { width: windowWidth, height: windowHeight } = useWindowSize();
const scrollbar = ref<InstanceType<typeof Scrollbar> | null>(null);
const bodyElement = ref<HTMLElement | null>(null);
const dialogContentElement = ref<HTMLElement | null>(null);
const scroller = computed(() => scrollbar.value?.wrapRef ?? null);
const errorElement = ref<HTMLElement | null>(null);
const errorHeight = ref(0);
const scrollTop = ref(0);
const viewportHeight = ref(0);
// 本次打开的页脚快照一直保留到退出动画结束，选卡不会闪成新分类。
const currentName = ref('');
const positioned = ref(false);
let openingRow = -1;
let openingGeneration = 0;

const cardHeight = 72;
const rowGap = 10;
const headingHeight = 35;
interface LayoutRow {
  row: ClassificationRow;
  index: number;
  top: number;
  height: number;
  key: string;
}
const layout = computed(() => {
  let top = 0;
  const rows: LayoutRow[] = categories.rows.map((row, index) => {
    const height = cardHeight + (row.title ? headingHeight : 0);
    const item = {
      row,
      index,
      top,
      height,
      key: `${row.group}:${row.cards[0]?.key ?? index}`,
    };
    top += height + rowGap;
    return item;
  });
  return { rows, height: Math.max(0, top - rowGap) };
});

// 实测标题、页脚与容器内边距占位，替代硬编码像素；错误区与卡片共存但不挤出窗口边界。
const chromeHeight = ref(0);
const measureChrome = () => {
  const body = bodyElement.value;
  const dialogBody = body?.parentElement ?? null;
  // DialogContent 随 activationKey 重建，每次从当前挂载的 body 向上取容器，避免命中已卸载的旧节点。
  const content = dialogBody?.parentElement ?? null;
  if (dialogContentElement.value !== content) {
    dialogContentElement.value = content;
  }
  if (!dialogBody || !content) return;
  const header = content.querySelector<HTMLElement>('.dialog-header');
  const footer = content.querySelector<HTMLElement>('.dialog-footer');
  const contentStyle = window.getComputedStyle(content);
  const bodyStyle = window.getComputedStyle(dialogBody);
  chromeHeight.value =
    (header?.offsetHeight ?? 0) +
    (footer?.offsetHeight ?? 0) +
    (Number.parseFloat(contentStyle.paddingTop) || 0) +
    (Number.parseFloat(contentStyle.paddingBottom) || 0) +
    (Number.parseFloat(bodyStyle.marginTop) || 0) +
    (Number.parseFloat(bodyStyle.marginBottom) || 0);
};
const bodyHeightLimit = computed(() =>
  Math.max(0, Math.min(640, windowHeight.value - 96) - chromeHeight.value),
);
const listHeightLimit = computed(() => Math.max(0, bodyHeightLimit.value - errorHeight.value));
const listHeight = computed(() =>
  categories.organizing
    ? listHeightLimit.value
    : Math.min(layout.value.height, listHeightLimit.value),
);
const skeletonRowCount = computed(() => Math.max(1, Math.ceil(listHeightLimit.value / 82)));
const progressText = computed(() => {
  const done = categories.processedCount;
  const total = categories.totalCount;
  return done < total && Math.min(580, windowWidth.value * 0.92) >= 390
    ? `正在整理… ${done} / ${total} 首`
    : '正在整理…';
});

function rowAt(rows: LayoutRow[], position: number) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rows[middle].top + rows[middle].height <= position) low = middle + 1;
    else high = middle;
  }
  return Math.min(low, Math.max(0, rows.length - 1));
}
const visibleRows = computed(() => {
  const rows = layout.value.rows;
  if (!rows.length) return [];
  const start = Math.max(0, rowAt(rows, scrollTop.value) - 1);
  const end = Math.min(rows.length, rowAt(rows, scrollTop.value + viewportHeight.value) + 2);
  // 同步挂载可见行及紧邻一行，固定总高度，不在触控板惯性结束时重新估算布局。
  return rows.slice(start, end);
});

function updateViewport() {
  const element = scroller.value;
  viewportHeight.value = element?.clientHeight ?? 0;
  scrollTop.value = element?.scrollTop ?? 0;
}
function setScrollTop(top: number) {
  const element = scroller.value;
  if (!element) return;
  const target = Math.max(0, Math.min(top, element.scrollHeight - element.clientHeight));
  // 只在首次定位或模型重排时写原生位置，普通滚动不拦截 wheel、不使用平滑补偿。
  if (Math.abs(element.scrollTop - target) > 0.5) scrollbar.value?.setScrollTop(target);
  updateViewport();
}
function positionOnOpen() {
  const element = scroller.value;
  if (!props.open || positioned.value || !element || element.clientHeight <= 0) return;
  positioned.value = true;
  const row = layout.value.rows[openingRow];
  setScrollTop(row ? row.top + row.height / 2 - element.clientHeight / 2 : 0);
}
useResizeObserver(scroller, () => {
  updateViewport();
  positionOnOpen();
});
useResizeObserver(dialogContentElement, () => measureChrome());
watch(
  bodyElement,
  (element) => {
    if (!element) {
      dialogContentElement.value = null;
      return;
    }
    void nextTick(() => {
      measureChrome();
      updateViewport();
      positionOnOpen();
    });
  },
  { immediate: true, flush: 'post' },
);
useResizeObserver(errorElement, () => {
  errorHeight.value = errorElement.value?.offsetHeight ?? 0;
});
watch(
  errorElement,
  (element) => {
    errorHeight.value = element?.offsetHeight ?? 0;
  },
  { flush: 'post' },
);
watch(scroller, () => {
  void nextTick(() => {
    updateViewport();
    positionOnOpen();
  });
});

watch(
  () => props.open,
  (open) => {
    openingGeneration += 1;
    if (open) {
      currentName.value = categories.selectedName;
      openingRow = categories.selectedRow;
      positioned.value = false;
      scrollTop.value = 0;
      categories.open();
      void nextTick(() => {
        measureChrome();
        positionOnOpen();
      });
    } else {
      categories.close();
    }
  },
  { immediate: true, flush: 'sync' },
);

watch(layout, async (next, previous) => {
  if (!props.open || !positioned.value || !scroller.value || !previous.rows.length) return;
  const generation = openingGeneration;
  const element = scroller.value;
  const oldTop = element.scrollTop;
  const oldIndex = rowAt(previous.rows, oldTop);
  // 以当前视口中的歌曲分类为锚，分组标题/卡片更新后保留相对位置，不追踪选中项。
  const cardPositions = new Map<string, LayoutRow>();
  for (const row of next.rows) {
    for (const card of row.row.cards) cardPositions.set(card.key, row);
  }
  let anchor: { before: LayoutRow; after: LayoutRow } | undefined;
  for (let distance = 0; distance < previous.rows.length && !anchor; distance += 1) {
    for (const index of distance ? [oldIndex + distance, oldIndex - distance] : [oldIndex]) {
      const before = previous.rows[index];
      if (!before) continue;
      const after = before.row.cards.map((card) => cardPositions.get(card.key)).find(Boolean);
      if (after) {
        anchor = { before, after };
        break;
      }
    }
  }
  const delta = anchor
    ? anchor.after.top +
      (anchor.after.row.title ? headingHeight : 0) -
      anchor.before.top -
      (anchor.before.row.title ? headingHeight : 0)
    : 0;
  await nextTick();
  if (!props.open || generation !== openingGeneration || element !== scroller.value) return;
  // 保留模型更新与 DOM 提交之间已经发生的原生滚动位移。
  setScrollTop(element.scrollTop + delta);
});

watch(
  () =>
    [
      props.open,
      positioned.value,
      visibleRows.value.map((row) => row.row.cards.map((card) => card.first)),
    ] as const,
  () => {
    if (!props.open || !positioned.value) return;
    for (const row of visibleRows.value) {
      for (const card of row.row.cards) {
        if (Number(card.first) > 0) categories.requestCover(card.first);
      }
    }
  },
  { flush: 'post' },
);

function updateOpen(open: boolean) {
  if (!open) categories.close();
  emit('update:open', open);
}
onBeforeUnmount(() => categories.close());
</script>

<template>
  <Dialog
    :open="open"
    title="智能分类"
    description="选择分类，只查看这组收藏歌曲"
    show-close
    no-scroll
    flush-body
    content-class="favorite-classification-dialog"
    :content-style="{
      width: '580px',
      maxHeight: 'min(640px, calc(100dvh - 96px))',
      inset: '0',
    }"
    body-class="favorite-classification-body"
    @update:open="updateOpen"
  >
    <template #headerActions>
      <div v-if="categories.organizing" class="classification-progress" role="status">
        <Icon
          :icon="iconLoader2"
          width="16"
          height="16"
          class="classification-spinner"
          aria-hidden="true"
        />
        <span>{{ progressText }}</span>
      </div>
    </template>

    <div
      ref="bodyElement"
      class="classification-body"
      :style="{ maxHeight: `${bodyHeightLimit}px` }"
    >
      <div v-if="categories.error" ref="errorElement" class="classification-error" role="status">
        <span class="classification-error-message">{{ categories.error }}</span>
        <Button
          variant="soft-secondary"
          size="compact"
          type="button"
          :disabled="categories.loading"
          @click="categories.retry()"
          >重试</Button
        >
      </div>
      <div
        v-if="categories.organizing && !categories.rows.length"
        class="classification-skeleton"
        :style="{ height: `${listHeightLimit}px` }"
        aria-label="正在整理智能分类"
        aria-busy="true"
      >
        <div v-for="row in skeletonRowCount" :key="row" class="classification-skeleton-row">
          <Skeleton :height="72" />
          <Skeleton :height="72" />
        </div>
      </div>
      <div
        v-else-if="!categories.organizing && !categories.error && !categories.rows.length"
        class="classification-empty"
        role="status"
      >
        暂无智能分类，试试多收藏一些歌曲
      </div>
      <Scrollbar
        v-if="categories.rows.length"
        ref="scrollbar"
        class="classification-scroll"
        :style="{ height: `${listHeight}px` }"
        :scrollbar-right-inset="1"
        :content-props="{ class: 'classification-native-scroll', 'aria-label': '智能分类列表' }"
        @scroll="updateViewport"
      >
        <div class="classification-virtual-space" :style="{ height: `${layout.height}px` }">
          <div
            v-for="item in visibleRows"
            :key="item.key"
            class="classification-row"
            :style="{ top: `${item.top}px`, height: `${item.height}px` }"
          >
            <h4 v-if="item.row.title" class="classification-heading">{{ item.row.title }}</h4>
            <div class="classification-cards">
              <Button
                v-for="card in item.row.cards"
                :key="card.key"
                variant="unstyled"
                size="none"
                type="button"
                class="classification-card"
                :class="{ 'is-selected': categories.selectedKey === card.key }"
                :disabled="categories.pendingKey === card.key"
                :aria-pressed="categories.selectedKey === card.key"
                :aria-busy="categories.pendingKey === card.key"
                :aria-label="`${card.name}，${card.count} 首${categories.pendingKey === card.key ? '，正在加载…' : categories.failedKey === card.key ? '，加载失败，点击重试' : ''}`"
                :tooltip="categories.failedKey === card.key ? categories.cardError : card.name"
                @click="categories.choose(card.key)"
              >
                <span class="classification-card-copy">
                  <span class="classification-card-name">{{ card.name }}</span>
                  <span
                    class="classification-card-count"
                    :class="{ 'is-failed': categories.failedKey === card.key }"
                    >{{
                      categories.pendingKey === card.key
                        ? '正在加载…'
                        : categories.failedKey === card.key
                          ? '加载失败，点击重试'
                          : `${card.count} 首`
                    }}</span
                  >
                </span>
                <span class="classification-artwork" aria-hidden="true">
                  <Icon
                    v-if="categories.pendingKey === card.key"
                    :icon="iconLoader2"
                    width="22"
                    height="22"
                    class="classification-spinner"
                  />
                  <Cover
                    v-else
                    :url="categories.getCover(card.first)"
                    :width="56"
                    :height="56"
                    :size="120"
                    :alt="`${card.name}分类封面`"
                  />
                </span>
              </Button>
            </div>
          </div>
        </div>
      </Scrollbar>
    </div>

    <template #footer>
      <div class="classification-footer">
        <Icon
          :icon="currentName ? iconFilter : iconHeartFilled"
          width="16"
          height="16"
          class="classification-footer-icon"
          aria-hidden="true"
        />
        <span class="classification-footer-label">{{ currentName ? '当前分类' : '收藏歌曲' }}</span>
        <span class="classification-footer-current">{{
          currentName || `${favoriteCount} 首`
        }}</span>
        <Button
          :variant="currentName ? 'soft-secondary' : 'soft-primary'"
          size="default"
          type="button"
          :aria-pressed="!currentName"
          @click="categories.choose('')"
        >
          <Icon
            :icon="currentName ? iconList : iconCheckMark"
            width="16"
            height="16"
            aria-hidden="true"
          />
          全部歌曲
        </Button>
      </div>
    </template>
  </Dialog>
</template>

<style scoped>
:deep(.favorite-classification-body) {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.classification-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.classification-progress {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--floating-text-secondary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}

.classification-spinner {
  flex-shrink: 0;
  color: var(--floating-accent-text);
  animation: classification-spin 1s linear infinite;
}

.classification-error {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 12px;
  padding: 8px 24px 12px 0;
}

.classification-error-message {
  flex: 1;
  min-width: 0;
  max-height: 80px;
  overflow: auto;
  overflow-wrap: anywhere;
  color: var(--control-danger-text);
  font-size: 12px;
}

.classification-scroll {
  flex-shrink: 1;
}

/* 关闭浏览器自动锚定，由模型更新时的单次分类锚点补偿负责。 */
.classification-scroll :deep(.classification-native-scroll) {
  overflow-anchor: none;
  scroll-behavior: auto;
  scroll-padding-top: 0;
}

.classification-virtual-space {
  position: relative;
  margin-right: 24px;
}

.classification-row {
  position: absolute;
  left: 0;
  right: 0;
}

.classification-heading {
  box-sizing: border-box;
  height: 35px;
  margin: 0;
  padding-top: 6px;
  color: var(--floating-text-main);
  font-size: 14px;
  font-weight: 700;
  line-height: 21px;
}

.classification-cards,
.classification-skeleton-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: 12px;
}

.classification-card {
  display: flex;
  box-sizing: border-box;
  align-items: center;
  gap: 8px;
  height: 72px;
  min-width: 0;
  padding: 8px 8px 8px 14px;
  border: 1px solid transparent;
  border-radius: var(--radius-card);
  background: var(--control-muted-bg);
  text-align: left;
}

.classification-card:enabled:hover,
.classification-card:enabled:focus-visible {
  background: var(--control-hover-bg);
}

.classification-card.is-selected {
  border-color: var(--color-primary);
  background: var(--control-accent-hover-bg);
}

.classification-card-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.classification-card-name,
.classification-card-count {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.classification-card-name {
  color: var(--floating-text-main);
  font-size: 14px;
  font-weight: 600;
  line-height: 21px;
}

.classification-card.is-selected .classification-card-name {
  color: var(--floating-accent-text);
}

.classification-card-count {
  color: var(--floating-text-secondary);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
}

.classification-card-count.is-failed {
  color: var(--control-danger-text);
}

.classification-artwork {
  display: flex;
  flex: 0 0 56px;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
}

.classification-skeleton {
  display: flex;
  flex-direction: column;
  flex-shrink: 1;
  gap: 10px;
  overflow: hidden;
  padding-right: 24px;
}

.classification-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 116px;
  padding-right: 24px;
  color: var(--floating-text-secondary);
  font-size: 13px;
  text-align: center;
}

.classification-footer {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
}

.classification-footer-icon {
  flex-shrink: 0;
  color: var(--floating-accent-text);
}

.classification-footer-label {
  flex-shrink: 0;
  color: var(--floating-text-secondary);
  font-size: 12px;
  font-weight: 500;
}

.classification-footer-current {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--floating-text-main);
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@keyframes classification-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .classification-spinner {
    animation: none;
  }
}
</style>
