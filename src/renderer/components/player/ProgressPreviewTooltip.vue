<script setup lang="ts">
// 进度条 hover 预览浮层：时间 + 指针位置命中的歌词行。
// 通过 Teleport 渲染到 body 并使用 fixed 定位，避免被播放栏面板的 overflow 裁剪。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useLyricStore } from '@/stores/lyric';
import { useSettingStore } from '@/stores/setting';
import { findLyricIndexAtTimeMs } from '@/composables/useLyricTimeline';
import { resolveVisibleLyricIndex } from '@/utils/lyricFilter';
import { formatDuration } from '@/utils/format';

const props = defineProps<{
  visible: boolean;
  /** 进度条根元素，用于定位卡片 */
  anchor: HTMLElement | null;
  /** 预览进度比例（0~1），指针不在滑轨上时用于定位与取时间 */
  percent: number;
  /** 指针视口横坐标；指针离开滑轨（拖到外部）时为 null，退回按比例定位 */
  pointerX?: number | null;
  /** 预览时间（秒） */
  time: number;
  /** 总时长（秒） */
  duration: number;
  /** 歌词吸附命中的行索引；>= 0 时直接展示该行，不再按时间反查 */
  snappedRow?: number;
}>();

const lyricStore = useLyricStore();
const settingStore = useSettingStore();

const cardRef = ref<HTMLElement | null>(null);
const cardWidth = ref(0);
const cardHeight = ref(0);
const viewportWidth = ref(0);
const anchorRect = ref({ left: 0, top: 0, width: 0 });

const isVisible = computed(() => props.visible && Boolean(props.anchor));

const previewLine = computed(() => {
  const lines = lyricStore.displayLines;
  if (!lines.length) return null;
  const snappedRow = props.snappedRow ?? -1;
  // 吸附命中时预览时间与行都由吸附结果给出，不受歌词偏移影响。
  if (snappedRow >= 0) return lines[snappedRow] ?? null;
  // 与歌词页高亮同一套时间轴：播放时间 + 全局/单曲歌词偏移。
  // 被过滤的行按歌词页规则回退到上一条可见行，避免提示卡显示已隐藏的制作信息。
  const timelineMs = Math.round(props.time * 1000) + lyricStore.currentTimeOffset;
  const filter = {
    enabled: Boolean(settingStore.lyricFilterEnabled),
    pattern: String(settingStore.lyricFilterPattern ?? ''),
  };
  const index = resolveVisibleLyricIndex(lines, findLyricIndexAtTimeMs(lines, timelineMs), filter);
  return index >= 0 ? (lines[index] ?? null) : null;
});

const previewSecondary = computed(() => {
  const line = previewLine.value;
  // 跟随歌词显示设置：只展示用户已开启的翻译 / 音译
  return line ? lyricStore.lineSecondaryText(line) : '';
});

const displayTime = computed(() => formatDuration(props.time));

const measureAnchor = () => {
  const el = props.anchor;
  if (!el) {
    anchorRect.value = { left: 0, top: 0, width: 0 };
    return;
  }
  const rect = el.getBoundingClientRect();
  anchorRect.value = { left: rect.left, top: rect.top, width: rect.width };
};

const measureCard = () => {
  const el = cardRef.value;
  if (!el) return;
  cardWidth.value = el.offsetWidth;
  cardHeight.value = el.offsetHeight;
};

const cardStyle = computed(() => {
  const { left, top, width } = anchorRect.value;
  const centerX = props.pointerX ?? left + width * props.percent;
  // 卡片以指针为水平中心，两端留出安全边距，避免超出窗口
  const half = cardWidth.value / 2;
  const minX = half + 8;
  const maxX = viewportWidth.value - half - 8;
  const clampedX = maxX >= minX ? Math.min(maxX, Math.max(minX, centerX)) : centerX;
  return {
    left: `${clampedX}px`,
    top: `${Math.max(8, top - cardHeight.value - 10)}px`,
  };
});

let cardObserver: ResizeObserver | null = null;
let anchorObserver: ResizeObserver | null = null;

const observeAnchor = () => {
  anchorObserver?.disconnect();
  anchorObserver = null;
  const el = props.anchor;
  if (!el) return;
  anchorObserver = new ResizeObserver(() => measureAnchor());
  anchorObserver.observe(el);
};

const handleWindowResize = () => {
  viewportWidth.value = window.innerWidth;
  measureAnchor();
};

onMounted(() => {
  viewportWidth.value = window.innerWidth;
  if (cardRef.value) {
    cardObserver = new ResizeObserver(() => measureCard());
    cardObserver.observe(cardRef.value);
    measureCard();
  }
  observeAnchor();
  measureAnchor();
  window.addEventListener('resize', handleWindowResize);
});

watch(
  () => props.anchor,
  () => {
    observeAnchor();
    measureAnchor();
  },
);

// 卡片宽度随歌词行变化时由 ResizeObserver 更新；显示瞬间补测一次防止旧尺寸
watch(isVisible, (visible) => {
  if (!visible) return;
  measureAnchor();
  measureCard();
});

onBeforeUnmount(() => {
  cardObserver?.disconnect();
  anchorObserver?.disconnect();
  window.removeEventListener('resize', handleWindowResize);
});
</script>

<template>
  <Teleport to="body">
    <div
      ref="cardRef"
      class="progress-preview app-tooltip-surface"
      :class="{ 'is-visible': isVisible }"
      :style="cardStyle"
      aria-hidden="true"
    >
      <div class="progress-preview-time">{{ displayTime }} / {{ formatDuration(duration) }}</div>
      <div v-if="previewLine?.text" class="progress-preview-lyric">{{ previewLine.text }}</div>
      <div v-if="previewSecondary" class="progress-preview-secondary">{{ previewSecondary }}</div>
    </div>
  </Teleport>
</template>

<style scoped>
.progress-preview {
  position: fixed;
  z-index: 10020;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1px;
  max-width: min(420px, calc(100vw - 32px));
  padding: 8px 16px;
  border-radius: 16px;
  text-align: center;
  pointer-events: none;
  transform: translateX(-50%);
  opacity: 0;
  visibility: hidden;
  translate: 0 2px;
  transition:
    opacity var(--motion-duration-fast, 120ms) var(--motion-ease-standard, ease),
    translate var(--motion-duration-fast, 120ms) var(--motion-ease-standard, ease),
    visibility var(--motion-duration-fast, 120ms) var(--motion-ease-standard, ease);
}

.progress-preview.is-visible {
  opacity: 1;
  visibility: visible;
  translate: 0 0;
}

.progress-preview-time {
  font-size: 11px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--color-text-secondary);
  font-variant-numeric: tabular-nums;
}

.progress-preview-lyric {
  max-width: 100%;
  overflow: hidden;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.progress-preview-secondary {
  max-width: 100%;
  overflow: hidden;
  font-size: 11px;
  line-height: 1.4;
  color: var(--color-text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .progress-preview {
    transition: none;
  }
}
</style>
