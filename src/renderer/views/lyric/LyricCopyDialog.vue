<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useVModel } from '@vueuse/core';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
import { useLyricStore } from '@/stores/lyric';
import { useToastStore } from '@/stores/toast';
import { iconCheckMark, iconCopy, iconCurrentLocation, iconMinus } from '@/icons';
import { formatLyricCopyText, type LyricCopyMode } from '@/utils/lyricCopy';

const props = defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
}>();

const open = useVModel(props, 'open', emit);
const lyricStore = useLyricStore();
const toastStore = useToastStore();

const listRef = ref<HTMLElement | null>(null);
// 弹窗内的翻译/音译开关只影响本次复制，不回写歌词页的显示状态。
const includeTranslation = ref(false);
const includeRomanization = ref(false);
const selectedIndices = ref<Set<number>>(new Set());
// Shift 连选的锚点（entries 中的位置），普通点击后更新。
let anchorPosition = -1;

// 与整首复制保持一致：纯空行不可选也不参与复制。
const entries = computed(() =>
  lyricStore.displayLines
    .map((line, index) => ({ index, line }))
    .filter((entry) => entry.line.text.trim().length > 0),
);

const entryPositions = computed(() => {
  const positions = new Map<number, number>();
  entries.value.forEach((entry, position) => positions.set(entry.index, position));
  return positions;
});

const hasTranslation = computed(() => lyricStore.hasTranslation);
const hasRomanization = computed(() => lyricStore.hasRomanization);

const copyMode = computed<LyricCopyMode>(() => {
  const translation = includeTranslation.value && hasTranslation.value;
  const romanization = includeRomanization.value && hasRomanization.value;
  if (translation && romanization) return 'both';
  if (translation) return 'translation';
  if (romanization) return 'romanization';
  return 'none';
});

// 每行预览直接用复制格式化函数生成，保证所见即所得。
const rows = computed(() =>
  entries.value.map((entry) => ({
    index: entry.index,
    parts: formatLyricCopyText([entry.line], copyMode.value).split('\n'),
  })),
);

const selectedCount = computed(
  () => rows.value.filter((row) => selectedIndices.value.has(row.index)).length,
);
const allSelected = computed(
  () => rows.value.length > 0 && selectedCount.value === rows.value.length,
);
const someSelected = computed(() => selectedCount.value > 0 && !allSelected.value);
const currentEntryPosition = computed(() => {
  const index = lyricStore.currentIndex;
  return index >= 0 ? (entryPositions.value.get(index) ?? -1) : -1;
});
const hasCurrentLine = computed(() => currentEntryPosition.value >= 0);

const copyText = computed(() => {
  const lines = entries.value
    .filter((entry) => selectedIndices.value.has(entry.index))
    .map((entry) => entry.line);
  return formatLyricCopyText(lines, copyMode.value).trim();
});

const hasLines = computed(() => entries.value.length > 0);
const allCopyText = computed(() =>
  formatLyricCopyText(
    entries.value.map((entry) => entry.line),
    copyMode.value,
  ).trim(),
);

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const scrollToPosition = async (position: number, smooth = false) => {
  await nextTick();
  const list = listRef.value;
  if (!list) return;
  const behavior = smooth && !prefersReducedMotion() ? 'smooth' : 'auto';
  if (position < 0) {
    list.scrollTo({ top: 0, behavior });
    return;
  }
  const row = list.querySelector<HTMLElement>(`[data-copy-line-position="${position}"]`);
  row?.scrollIntoView({ block: 'center', behavior });
};

// 前奏阶段 currentIndex 为 -1，此时默认不选中任何行。
const selectCurrentLine = () => {
  const index = lyricStore.currentIndex;
  const position = entryPositions.value.get(index);
  if (index < 0 || position === undefined) {
    selectedIndices.value = new Set();
    anchorPosition = -1;
    return;
  }
  selectedIndices.value = new Set([index]);
  anchorPosition = position;
};

const selectAll = () => {
  selectedIndices.value = new Set(rows.value.map((row) => row.index));
  anchorPosition = -1;
};

const clearSelection = () => {
  selectedIndices.value = new Set();
  anchorPosition = -1;
};

const toggleSelectAll = () => {
  if (rows.value.length === 0) return;
  if (allSelected.value) clearSelection();
  else selectAll();
};

const toggleLine = (entryIndex: number) => {
  const next = new Set(selectedIndices.value);
  if (next.has(entryIndex)) next.delete(entryIndex);
  else next.add(entryIndex);
  selectedIndices.value = next;
};

const handleLineClick = (entryIndex: number, event: MouseEvent) => {
  const position = entryPositions.value.get(entryIndex);
  if (position === undefined) return;
  if (event.shiftKey && anchorPosition >= 0) {
    const next = new Set(selectedIndices.value);
    const shouldSelect = !next.has(entryIndex);
    const start = Math.min(anchorPosition, position);
    const end = Math.max(anchorPosition, position);
    for (let i = start; i <= end; i += 1) {
      const index = entries.value[i]?.index;
      if (index === undefined) continue;
      if (shouldSelect) next.add(index);
      else next.delete(index);
    }
    selectedIndices.value = next;
    return;
  }
  toggleLine(entryIndex);
  anchorPosition = position;
};

const locateCurrentLine = () => {
  if (!hasCurrentLine.value) return;
  selectCurrentLine();
  void scrollToPosition(currentEntryPosition.value, true);
};

const handleCopy = async () => {
  const text = copyText.value;
  if (!text || selectedCount.value === 0) return;
  try {
    await navigator.clipboard.writeText(text);
    toastStore.success(`已复制 ${selectedCount.value} 行歌词`);
    open.value = false;
  } catch {
    toastStore.actionFailed('复制歌词');
  }
};

// 一键复制全部：不改变当前选区，按当前译/音开关拼接全部可显示行。
const handleCopyAll = async () => {
  const text = allCopyText.value;
  if (!text || !hasLines.value) return;
  try {
    await navigator.clipboard.writeText(text);
    toastStore.success(`已复制 ${entries.value.length} 行歌词`);
    open.value = false;
  } catch {
    toastStore.actionFailed('复制歌词');
  }
};

// 打开期间歌词被替换或文本转换完成时，重置为当前播放行，避免选中错位。
watch(
  () => lyricStore.displayRevision,
  () => {
    if (!open.value) return;
    selectCurrentLine();
    void scrollToPosition(currentEntryPosition.value);
  },
);

watch(
  open,
  (isOpen) => {
    if (!isOpen) {
      anchorPosition = -1;
      return;
    }
    includeTranslation.value = hasTranslation.value && lyricStore.wantTranslation;
    includeRomanization.value = hasRomanization.value && lyricStore.wantRomanization;
    // 只在打开时快照当前播放行，不随播放进度改动用户的选择。
    selectCurrentLine();
    void scrollToPosition(currentEntryPosition.value);
  },
  { immediate: true },
);
</script>

<template>
  <Dialog v-model:open="open" title="复制歌词" showClose noScroll contentClass="lyric-copy-dialog">
    <div class="copy-dialog">
      <div class="copy-toolbar">
        <button
          type="button"
          role="checkbox"
          class="copy-select-all"
          :class="{ selected: allSelected || someSelected }"
          :aria-checked="allSelected ? 'true' : someSelected ? 'mixed' : 'false'"
          :disabled="rows.length === 0"
          :aria-label="`全选歌词，已选 ${selectedCount}/${rows.length}`"
          @click="toggleSelectAll"
        >
          <span class="copy-check" aria-hidden="true">
            <Icon v-if="allSelected" :icon="iconCheckMark" width="14" height="14" />
            <Icon v-else-if="someSelected" :icon="iconMinus" width="14" height="14" />
          </span>
          <span class="copy-count">{{ selectedCount }}/{{ rows.length }}</span>
        </button>
        <div class="copy-toolbar-right">
          <div
            v-if="hasTranslation || hasRomanization"
            class="copy-mode-tools"
            role="group"
            aria-label="附加内容"
          >
            <Button
              v-if="hasTranslation"
              type="button"
              tooltip="翻译"
              size="icon"
              class="action-icon copy-mode-btn"
              :variant="includeTranslation ? 'primary' : 'secondary'"
              :aria-pressed="includeTranslation"
              aria-label="翻译"
              @click="includeTranslation = !includeTranslation"
            >
              译
            </Button>
            <Button
              v-if="hasRomanization"
              type="button"
              tooltip="音译"
              size="icon"
              class="action-icon copy-mode-btn"
              :variant="includeRomanization ? 'primary' : 'secondary'"
              :aria-pressed="includeRomanization"
              aria-label="音译"
              @click="includeRomanization = !includeRomanization"
            >
              音
            </Button>
          </div>
          <Button
            v-if="hasCurrentLine"
            type="button"
            tooltip="回到当前行"
            size="icon"
            variant="secondary"
            class="action-icon copy-locate-btn"
            aria-label="回到当前行"
            @click="locateCurrentLine"
          >
            <Icon :icon="iconCurrentLocation" width="14" height="14" />
          </Button>
        </div>
      </div>

      <div ref="listRef" class="copy-line-list app-scrollbar" role="group" aria-label="歌词行">
        <div v-if="rows.length === 0" class="copy-empty">暂无可复制的歌词</div>
        <button
          v-for="(row, position) in rows"
          :key="row.index"
          type="button"
          role="checkbox"
          class="copy-line"
          :class="{
            selected: selectedIndices.has(row.index),
            current: row.index === lyricStore.currentIndex,
          }"
          :aria-checked="selectedIndices.has(row.index)"
          :data-copy-line-position="position"
          @click="handleLineClick(row.index, $event)"
        >
          <span class="copy-check" aria-hidden="true">
            <Icon
              v-if="selectedIndices.has(row.index)"
              :icon="iconCheckMark"
              width="14"
              height="14"
            />
          </span>
          <span class="copy-line-text">
            <span class="copy-line-primary">{{ row.parts[0] }}</span>
            <span
              v-for="(part, partIndex) in row.parts.slice(1)"
              :key="partIndex"
              class="copy-line-secondary"
            >
              {{ part }}
            </span>
          </span>
          <span v-if="row.index === lyricStore.currentIndex" class="copy-line-current">当前</span>
        </button>
      </div>
    </div>

    <template #footer>
      <div class="copy-footer">
        <Button
          type="button"
          variant="secondary"
          class="copy-all-btn"
          :disabled="!allCopyText"
          @click="handleCopyAll"
        >
          <Icon :icon="iconCopy" width="14" height="14" class="copy-icon-gap" />
          复制全部
        </Button>
        <div class="copy-footer-spacer" />
        <Button type="button" variant="secondary" class="copy-cancel-btn" @click="open = false"
          >取消</Button
        >
        <Button
          type="button"
          class="copy-confirm-btn"
          :disabled="selectedCount === 0 || !copyText"
          @click="handleCopy"
        >
          <Icon :icon="iconCopy" width="14" height="14" class="copy-icon-gap" />
          复制已选（{{ selectedCount }}）
        </Button>
      </div>
    </template>
  </Dialog>
</template>

<style scoped>
:global(.dialog-content.lyric-copy-dialog) {
  width: min(560px, 92vw);
  max-height: calc(100vh - 96px);
  border-radius: 16px;
}

.copy-dialog {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
}

.copy-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border-subtle);
}

.copy-select-all {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  padding: 2px 8px;
  border: 0;
  background: transparent;
  color: var(--color-text-main);
  cursor: pointer;
}

.copy-select-all:disabled {
  cursor: default;
  opacity: 0.6;
}

.copy-select-all:focus-visible {
  outline: 1px solid var(--color-primary);
  outline-offset: 3px;
  border-radius: var(--radius-control);
}

.copy-count {
  color: var(--color-text-main);
  font-size: 18px;
  font-weight: 700;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

.copy-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.copy-mode-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}

.copy-locate-btn {
  --button-height: var(--control-height-compact);
}

.copy-line-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  height: min(360px, 44vh);
  padding: 2px 6px 4px 0;
  overflow-y: auto;
}

.copy-mode-btn {
  --button-height: var(--control-height-compact);
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--radius-control);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition:
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard),
    box-shadow var(--motion-duration-fast) var(--motion-ease-standard);
}

.copy-empty {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  color: var(--color-text-secondary);
  font-size: 13px;
}

.copy-line {
  display: flex;
  flex-shrink: 0;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
  padding: 10px 8px;
  border: 0;
  border-radius: var(--radius-item);
  background: transparent;
  color: var(--color-text-main);
  text-align: left;
  transition: background-color 0.16s ease;
}

.copy-line:hover {
  background: var(--row-hover-bg);
}

.copy-line:focus-visible {
  outline: 1px solid var(--color-primary);
  outline-offset: -1px;
}

.copy-line.selected {
  background: color-mix(in srgb, var(--color-primary) 9%, transparent);
}

.copy-check {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 1px solid var(--control-checkbox-border);
  border-radius: var(--radius-control);
  background: var(--control-checkbox-bg);
  color: var(--control-checkbox-indicator);
  transition:
    background-color 0.16s ease,
    border-color 0.16s ease;
}

.copy-select-all:not(.selected):not(:disabled):hover .copy-check,
.copy-line:not(.selected):hover .copy-check {
  border-color: var(--control-checkbox-border-hover);
  background: var(--control-hover-bg);
}

.copy-line.selected .copy-check,
.copy-select-all.selected .copy-check {
  border-color: var(--control-checkbox-active-border);
  background: var(--control-active-bg);
}

.copy-line-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.copy-line-primary {
  font-size: 14px;
  font-weight: 500;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.copy-line-secondary {
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.copy-line.current .copy-line-primary {
  color: var(--color-primary);
  font-weight: 600;
}

.copy-line-current {
  flex-shrink: 0;
  align-self: center;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-primary) 12%, transparent);
  color: var(--color-primary);
  font-size: 11px;
  line-height: 1.5;
}

.copy-footer {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
}

.copy-footer-spacer {
  flex: 1;
  min-width: 6px;
}

/* 窄弹窗下收紧按钮内边距与间距，避免三个按钮挤压换行。 */
@media (max-width: 440px) {
  .copy-footer {
    gap: 6px;
  }

  .copy-all-btn,
  .copy-cancel-btn,
  .copy-confirm-btn {
    padding-inline: 10px;
    font-size: 12px;
  }

  .copy-icon-gap {
    margin-right: 4px;
  }
}

.copy-icon-gap {
  margin-right: 6px;
}

@media (prefers-reduced-motion: reduce) {
  .copy-line,
  .copy-check,
  .copy-mode-btn {
    transition: none;
  }
}
</style>
