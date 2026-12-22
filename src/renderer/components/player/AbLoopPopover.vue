<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Icon } from '@iconify/vue';
import Button from '@/components/ui/Button.vue';
import Badge from '@/components/ui/Badge.vue';
import Popover from '@/components/ui/Popover.vue';
import Switch from '@/components/ui/Switch.vue';
import Tag from '@/components/ui/Tag.vue';
import PlayerProgress from '@/components/player/PlayerProgress.vue';
import { iconRepeat } from '@/icons';
import { usePlayerStore } from '@/stores/player';
import { useLyricStore } from '@/stores/lyric';
import { useSettingStore } from '@/stores/setting';
import { findLyricIndexAtTimeMs } from '@/composables/useLyricTimeline';
import { resolveVisibleLyricIndex } from '@/utils/lyricFilter';
import { formatDuration } from '@/utils/format';
import { formatAbLoopTime } from '../../../shared/abLoop';

interface Props {
  showBadge?: boolean;
  open?: boolean;
  side?: 'top' | 'bottom';
}

const props = withDefaults(defineProps<Props>(), {
  showBadge: true,
  open: undefined,
  side: 'top',
});
const emit = defineEmits<{ 'update:open': [open: boolean] }>();

const player = usePlayerStore();
const lyricStore = useLyricStore();
const settingStore = useSettingStore();
const popoverRef = ref<InstanceType<typeof Popover> | null>(null);
const loop = computed(() => player.abLoop);
const durationMs = computed(() => Math.max(0, Math.round(Number(player.duration || 0) * 1000)));
const complete = computed(() => loop.value.startMs >= 0 && loop.value.endMs >= 0);
const valid = computed(() => complete.value && loop.value.endMs > loop.value.startMs);

const internalOpen = ref(false);
const popoverOpen = computed({
  get: () => props.open ?? internalOpen.value,
  set: (open: boolean) => {
    internalOpen.value = open;
    emit('update:open', open);
  },
});

const previewMs = ref(Math.round(Number(player.currentTime || 0) * 1000));

const statusText = computed(() => {
  if (valid.value) {
    return `循环时长 ${Number(((loop.value.endMs - loop.value.startMs) / 1000).toFixed(3))} 秒`;
  }
  if (complete.value) return '终点 B 必须晚于起点 A';
  return loop.value.startMs < 0 ? '请设置起点 A' : '请设置终点 B';
});

const points = computed(() => [
  {
    end: false,
    label: '起点',
    tag: 'A',
    value: loop.value.startMs,
    maximum: Math.max(0, durationMs.value - 1),
  },
  {
    end: true,
    label: '终点',
    tag: 'B',
    value: loop.value.endMs,
    maximum: durationMs.value,
  },
]);

const time = (ms: number) => formatAbLoopTime(ms, formatDuration);

const previewText = computed(() => {
  const lines = lyricStore.displayLines;
  if (lines.length > 0) {
    const timelineMs = Math.round(previewMs.value) + lyricStore.currentTimeOffset;
    const filter = {
      enabled: Boolean(settingStore.lyricFilterEnabled),
      pattern: String(settingStore.lyricFilterPattern ?? ''),
    };
    const index = resolveVisibleLyricIndex(
      lines,
      findLyricIndexAtTimeMs(lines, timelineMs),
      filter,
    );
    const text = index >= 0 ? String(lines[index]?.text ?? '') : '';
    if (text) return text;
  }
  const track = player.currentTrackSnapshot;
  return String(track?.name || track?.title || '');
});

const onToggle = (enabled: boolean) => {
  player.configureAbLoop(loop.value.startMs, loop.value.endMs, enabled);
};

const updatePoint = (end: boolean, ms: number) => {
  const start = end ? loop.value.startMs : ms;
  const endMs = end ? ms : loop.value.endMs;
  player.configureAbLoop(start, endMs, loop.value.enabled && start >= 0 && endMs > start);
};

watch(
  () => loop.value.available,
  (available) => {
    if (available) return;
    if (popoverOpen.value) popoverOpen.value = false;
    popoverRef.value?.close();
  },
);
</script>

<template>
  <Popover
    ref="popoverRef"
    :show-arrow="false"
    trigger="click"
    :open="popoverOpen"
    :disabled="!loop.available"
    :side="props.side"
    align="center"
    :side-offset="8"
    content-class="ab-loop-popover"
    @update:open="popoverOpen = $event"
  >
    <template #trigger>
      <Button
        variant="unstyled"
        size="none"
        type="button"
        class="playback-action relative inline-flex items-center justify-center p-2 leading-none transition-all hover:scale-110 active:scale-90"
        :class="{ 'is-active': loop.enabled }"
        :disabled="!loop.available"
        tooltip="AB 循环"
        aria-label="AB 循环"
        :aria-expanded="popoverOpen"
        aria-haspopup="dialog"
      >
        <Icon :icon="iconRepeat" width="20" height="20" />
        <Badge
          v-if="props.showBadge"
          :count="loop.enabled ? 'ON' : 'OFF'"
          :tone="loop.enabled ? 'accent' : 'muted'"
          placement="floating"
          class="playerbar-action-badge"
        />
      </Button>
    </template>

    <section class="ab-loop-panel" aria-label="AB 循环" @keydown.esc="popoverOpen = false">
      <header class="ab-loop-header">
        <h2 class="ab-loop-title">AB 循环</h2>
        <Switch
          :model-value="loop.enabled"
          :disabled="!valid"
          size="sm"
          aria-label="启用 AB 循环"
          @update:model-value="onToggle"
        />
        <span class="ab-loop-status" :class="{ 'is-error': complete && !valid }">
          {{ statusText }}
        </span>
      </header>

      <div class="ab-loop-preview">
        <div class="ab-loop-preview-row">
          <span class="ab-loop-preview-text">{{ previewText }}</span>
          <span class="ab-loop-preview-time">{{ time(previewMs) }}</span>
        </div>
        <PlayerProgress edge-to-edge preview-ab-loop @displayed-ms="previewMs = $event" />
      </div>

      <template v-for="(point, index) in points" :key="point.tag">
        <div v-if="index > 0" class="ab-loop-divider" aria-hidden="true" />
        <div class="ab-loop-point">
          <div class="ab-loop-point-head">
            <Tag :tone="point.value < 0 ? 'muted' : 'accent'" size="sm" class="ab-loop-point-tag">
              {{ point.tag }}
            </Tag>
            <span class="ab-loop-point-label">{{ point.label }}</span>
            <span class="ab-loop-point-time" :class="{ 'is-unset': point.value < 0 }">
              {{ time(point.value) }}
            </span>
          </div>
          <div class="ab-loop-point-actions">
            <button
              type="button"
              class="ab-loop-point-button app-focus-ring-soft"
              :disabled="!loop.available"
              :aria-label="point.end ? '将终点设为当前时间' : '将起点设为当前时间'"
              @click="player.markAbLoop(point.end)"
            >
              设为当前
            </button>
            <button
              type="button"
              class="ab-loop-point-button app-focus-ring-soft"
              :disabled="point.value <= 0"
              @click="updatePoint(point.end, Math.max(0, point.value - 100))"
            >
              −0.1 秒
            </button>
            <button
              type="button"
              class="ab-loop-point-button app-focus-ring-soft"
              :disabled="!(point.value >= 0 && point.value < point.maximum)"
              @click="updatePoint(point.end, Math.min(point.maximum, point.value + 100))"
            >
              +0.1 秒
            </button>
            <button
              type="button"
              class="ab-loop-point-button is-plain app-focus-ring-soft"
              :disabled="point.value < 0"
              @click="updatePoint(point.end, -1)"
            >
              清除
            </button>
          </div>
        </div>
      </template>
    </section>
  </Popover>
</template>

<style>
.ab-loop-popover.echo-popover-content {
  width: min(372px, calc(100vw - 24px));
  padding: 20px;
}
</style>

<style scoped>
.ab-loop-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--color-text-main);
}

.ab-loop-header {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.ab-loop-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
}

.ab-loop-status {
  flex: 1 1 120px;
  min-width: 0;
  text-align: right;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}

.ab-loop-status.is-error {
  color: var(--state-danger);
}

.ab-loop-preview {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ab-loop-preview-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ab-loop-preview-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-text-secondary);
}

.ab-loop-preview-time {
  flex: 0 0 auto;
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.ab-loop-point {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.ab-loop-point-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ab-loop-point-label {
  flex: 1 1 auto;
  font-size: 13px;
  font-weight: 600;
}

.ab-loop-point-time {
  font-size: 15px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--color-primary-text);
}

.ab-loop-point-time.is-unset {
  color: var(--color-text-secondary);
}

.ab-loop-point-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ab-loop-point-button {
  flex: 1 1 0;
  min-width: 0;
  height: 28px;
  padding: 0 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--color-text-main) 5%, transparent);
  color: var(--color-text-main);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    border-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard);
}

.ab-loop-point-button:hover:not(:disabled) {
  background: var(--control-hover-bg);
}

.ab-loop-point-button.is-plain {
  border-color: transparent;
  background: transparent;
  color: var(--color-text-secondary);
}

.ab-loop-point-button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.ab-loop-divider {
  height: 1px;
  background: var(--border-subtle);
}
</style>
