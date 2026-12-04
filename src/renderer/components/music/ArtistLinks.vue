<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Popover from '@/components/ui/Popover.vue';
import Tooltip from '@/components/ui/Tooltip.vue';
import type { SongArtist } from '@/models/song';
import { fitArtistLinks, type ArtistLinkFit } from '@/utils/artistLinks';

interface Props {
  artists: SongArtist[];
  /** 可用宽度；测量完成前传 Infinity，组件先按完整名字渲染 */
  availableWidth?: number;
  /** 分隔符两侧的单侧留白 */
  separatorSpacing?: number;
  /** 关闭全部跳转（批量操作等场景） */
  linksEnabled?: boolean;
  /** 只允许点击完整显示的名字（详情页对齐 Next：截断名字不跳转） */
  requireCompleteName?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  availableWidth: Number.POSITIVE_INFINITY,
  separatorSpacing: 4,
  linksEnabled: true,
  requireCompleteName: false,
});

const emit = defineEmits<{
  (e: 'artist-requested', id: string): void;
}>();

interface ArtistMeasurements {
  names: string[];
  nameWidths: number[];
  separatorWidth: number;
  counterWidths: number[];
  ellipsisWidth: number;
  firstCharWidth: number;
}

const measureRoot = ref<HTMLElement | null>(null);
const measurements = ref<ArtistMeasurements | null>(null);
const overflowPopover = ref<InstanceType<typeof Popover> | null>(null);
let disposed = false;

const artistNames = computed(() => props.artists.map((artist) => String(artist.name ?? '')));
const firstArtistFirstChar = computed(() => Array.from(artistNames.value[0] ?? '')[0] ?? '');
const effectiveWidth = computed(() =>
  Number.isFinite(props.availableWidth)
    ? Math.max(0, props.availableWidth)
    : Number.POSITIVE_INFINITY,
);

// 名字集合变化后旧宽度立即失效，避免同一行复用组件时按上一个歌手组合截断。
const measured = computed(() => {
  const value = measurements.value;
  return Boolean(
    value &&
    value.names.length === artistNames.value.length &&
    value.names.every((name, index) => name === artistNames.value[index]),
  );
});

const fit = computed<ArtistLinkFit | null>(() => {
  const value = measurements.value;
  if (!value || !measured.value) return null;
  return fitArtistLinks({
    nameWidths: value.nameWidths,
    separatorWidth: value.separatorWidth,
    spacing: props.separatorSpacing,
    availableWidth: effectiveWidth.value,
    counterWidths: value.counterWidths,
    ellipsisWidth: value.ellipsisWidth,
    firstCharWidth: value.firstCharWidth,
  });
});

const visibleArtists = computed(() =>
  fit.value ? props.artists.slice(0, fit.value.visibleCount) : props.artists,
);
const hiddenCount = computed(() => fit.value?.hiddenCount ?? 0);
const overflowVisible = computed(() =>
  Boolean(fit.value && fit.value.hiddenCount > 0 && fit.value.overflowWidth > 0),
);
const truncated = computed(() =>
  Boolean(fit.value && fit.value.naturalWidth > effectiveWidth.value),
);
const showTooltip = computed(() =>
  Boolean(fit.value && fit.value.visibleCount === 1 && truncated.value),
);
const tooltipText = computed(() => artistNames.value.join(' / '));
const firstWidth = computed(() => {
  if (!fit.value) return null;
  return Math.max(0, Math.min(effectiveWidth.value, fit.value.firstWidth));
});
const contentWidth = computed(() => {
  if (!fit.value) return null;
  return Math.ceil(Math.max(0, Math.min(effectiveWidth.value, fit.value.displayedWidth)));
});
const rootStyle = computed(() =>
  contentWidth.value === null ? undefined : { width: `${contentWidth.value}px` },
);

const resolveArtistId = (artist: SongArtist): string => {
  const parsed = Number.parseInt(String(artist.id ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? String(parsed) : '';
};

const isNavigable = (artist: SongArtist): boolean =>
  props.linksEnabled &&
  Boolean(resolveArtistId(artist)) &&
  String(artist.name ?? '').trim().length > 0;

const isArtistEnabled = (artist: SongArtist, index: number): boolean => {
  if (!isNavigable(artist)) return false;
  if (!props.requireCompleteName) return true;
  if (index > 0) return true;
  const value = fit.value;
  const metrics = measurements.value;
  if (!value || !metrics) return false;
  return value.firstWidth >= metrics.nameWidths[0];
};

const handleArtistClick = (artist: SongArtist, index: number) => {
  if (!isArtistEnabled(artist, index)) return;
  emit('artist-requested', resolveArtistId(artist));
};

const handleMenuSelect = (artist: SongArtist) => {
  if (!isNavigable(artist)) return;
  overflowPopover.value?.close();
  emit('artist-requested', resolveArtistId(artist));
};

const widthOf = (element: Element | null): number =>
  element ? Math.ceil(element.getBoundingClientRect().width) : 0;

const measureNow = () => {
  const root = measureRoot.value;
  if (!root) return;
  const nameNodes = Array.from(root.querySelectorAll<HTMLElement>('[data-artist-measure-name]'));
  const counterNodes = Array.from(
    root.querySelectorAll<HTMLElement>('[data-artist-measure-counter]'),
  );
  measurements.value = {
    names: [...artistNames.value],
    nameWidths: nameNodes.map((node) => widthOf(node)),
    separatorWidth: widthOf(root.querySelector('[data-artist-measure-separator]')),
    counterWidths: counterNodes.map((node) => widthOf(node)),
    ellipsisWidth: widthOf(root.querySelector('[data-artist-measure-ellipsis]')),
    firstCharWidth: widthOf(root.querySelector('[data-artist-measure-first-char]')),
  };
};

const refreshMeasurement = () => {
  if (!disposed) measureNow();
};

let measureObserver: ResizeObserver | null = null;

// 测量层是 max-content 的绝对定位元素：字体加载、字号变化或容器从隐藏变为可见
// 都会改变它的尺寸，用它兜底重测，避免零宽挂载后名字宽度一直停留在 0。
// 观察对象随 v-if 出现/消失，放在 watch 里统一接管。
watch(
  measureRoot,
  (el) => {
    measureObserver?.disconnect();
    measureObserver = null;
    if (!el || typeof ResizeObserver !== 'function') return;
    measureObserver = new ResizeObserver(refreshMeasurement);
    measureObserver.observe(el);
  },
  { flush: 'post' },
);

onMounted(() => {
  measureNow();
  document.fonts?.ready.then(refreshMeasurement).catch(() => {});
  document.fonts?.addEventListener('loadingdone', refreshMeasurement);
});

onBeforeUnmount(() => {
  disposed = true;
  measureObserver?.disconnect();
  measureObserver = null;
  document.fonts?.removeEventListener('loadingdone', refreshMeasurement);
});

watch(
  () => artistNames.value.join('\u0000'),
  async () => {
    await nextTick();
    measureNow();
  },
);

// 歌手列表切换（队列换歌/行复用）时收起浮层，避免菜单停留在旧歌手集合上。
watch(
  () => props.artists,
  () => overflowPopover.value?.close(),
);
</script>

<template>
  <Tooltip
    v-if="artists.length > 0"
    :content="tooltipText"
    :disabled="!showTooltip"
    mode="always"
    side="top"
  >
    <span class="artist-links" :style="rootStyle">
      <template v-for="(artist, index) in visibleArtists" :key="`${artist.name}-${index}`">
        <span
          v-if="index > 0"
          class="artist-links-separator"
          :style="{ margin: `0 ${separatorSpacing}px` }"
          aria-hidden="true"
          >/</span
        >
        <button
          type="button"
          class="artist-links-name"
          :style="index === 0 && firstWidth !== null ? { width: `${firstWidth}px` } : undefined"
          :disabled="!isArtistEnabled(artist, index)"
          @click.stop="handleArtistClick(artist, index)"
        >
          {{ artist.name }}
        </button>
      </template>

      <Popover
        v-if="overflowVisible"
        ref="overflowPopover"
        trigger="click"
        side="bottom"
        align="start"
        :show-arrow="false"
        :side-offset="4"
        content-class="artist-links-menu"
      >
        <template #trigger>
          <button
            type="button"
            class="artist-links-overflow"
            :style="{ marginLeft: `${separatorSpacing}px` }"
            :disabled="!linksEnabled"
            :aria-label="`查看全部 ${artists.length} 位歌手`"
          >
            +{{ hiddenCount }}
          </button>
        </template>
        <div class="artist-links-menu-list">
          <button
            v-for="(artist, index) in artists"
            :key="`menu-${artist.name}-${index}`"
            type="button"
            class="artist-links-menu-item"
            :disabled="!isNavigable(artist)"
            @click="handleMenuSelect(artist)"
          >
            {{ artist.name }}
          </button>
        </div>
      </Popover>

      <span ref="measureRoot" class="artist-links-measure" aria-hidden="true">
        <span
          v-for="(name, index) in artistNames"
          :key="`measure-name-${index}`"
          class="artist-links-measure-item"
          data-artist-measure-name
          >{{ name }}</span
        >
        <span class="artist-links-measure-item" data-artist-measure-separator>/</span>
        <span class="artist-links-measure-item" data-artist-measure-ellipsis>…</span>
        <span class="artist-links-measure-item" data-artist-measure-first-char>{{
          firstArtistFirstChar
        }}</span>
        <span
          v-for="count in artists.length"
          :key="`measure-counter-${count}`"
          class="artist-links-measure-item"
          data-artist-measure-counter
          >+{{ count }}</span
        >
      </span>
    </span>
  </Tooltip>
</template>

<style scoped>
.artist-links {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  vertical-align: middle;
  flex: 0 1 auto;
}

.artist-links-name,
.artist-links-separator,
.artist-links-overflow {
  flex: 0 0 auto;
  min-width: 0;
  font: inherit;
  line-height: inherit;
  letter-spacing: inherit;
  color: inherit;
  background: none;
  border: 0;
  padding: 0;
  white-space: nowrap;
}

.artist-links-name {
  display: inline-block;
  /* 首名会写入固定宽度；容器被 flex 收缩时用 max-width 兜底，让省略号仍然成立 */
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: left;
}

.artist-links-name:not(:disabled) {
  cursor: pointer;
}

.artist-links-name:not(:disabled):hover,
.artist-links-overflow:hover {
  color: var(--color-primary-text);
}

/* 纯文本歌手与截断后不可跳转的名字不拦截鼠标，让悬浮提示仍能拿到整行事件 */
.artist-links-name:disabled {
  pointer-events: none;
}

.artist-links-overflow {
  cursor: pointer;
}

/* Popover 的触发器包裹层也是 flex item，必须保持 +N 的完整宽度 */
.artist-links :deep(.echo-popover-trigger) {
  flex: 0 0 auto;
}

.artist-links-measure {
  position: absolute;
  top: 0;
  left: -10000px;
  width: max-content;
  visibility: hidden;
  pointer-events: none;
  white-space: pre;
}

.artist-links-measure-item {
  display: inline-block;
  white-space: pre;
}

:global(.echo-popover-content.artist-links-menu) {
  min-width: 120px;
  max-width: 320px;
  max-height: 320px;
  overflow-y: auto;
  padding: 4px;
}

.artist-links-menu-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.artist-links-menu-item {
  display: block;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-main);
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}

.artist-links-menu-item:hover {
  background: var(--control-hover-bg);
}

.artist-links-menu-item:disabled {
  cursor: default;
  opacity: 0.55;
}

.artist-links-menu-item:disabled:hover {
  background: transparent;
}
</style>
