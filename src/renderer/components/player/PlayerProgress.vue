<script setup lang="ts">
// 播放进度条独立子组件：player.currentTime 每 250ms 更新一次，若直接绑定在
// PlayerBar 根组件模板中，会让整个常驻 PlayerBar（三组按钮条 + 多个 Popover +
// 底部抽屉）跟着做全量 render + VNode diff。把进度相关状态全部收敛到本组件内，
// 高频更新只重渲染本组件。
import { computed, ref, watch } from 'vue';
import { SliderTrack, SliderRange, SliderThumb } from 'reka-ui';
import SliderRoot from '@/components/ui/SliderRoot.vue';
import ProgressBusyOverlay from '@/components/player/ProgressBusyOverlay.vue';
import ProgressPreviewTooltip from '@/components/player/ProgressPreviewTooltip.vue';
import AbLoopProgressOverlay from '@/components/player/AbLoopProgressOverlay.vue';
import { usePlayerStore } from '@/stores/player';
import { useDeferredSeek } from '@/composables/useDeferredSeek';
import { usePlaybackProgressStatus } from '@/composables/usePlaybackProgressStatus';
import { useProgressPreview } from '@/composables/useProgressPreview';
import { useLyricSeekSnap } from '@/composables/useLyricSeekSnap';
import { useSnappedSeek } from '@/composables/useSnappedSeek';
import LiveStatusDot from '@/components/player/LiveStatusDot.vue';

const props = withDefaults(
  defineProps<{
    /** 贴边进度条（AB 循环弹窗内）：隐藏两侧时间文本，仅保留滑块。 */
    edgeToEdge?: boolean;
    /** 弹窗预览：AB 循环未开启时也展示已打点的区间。 */
    previewAbLoop?: boolean;
  }>(),
  {
    edgeToEdge: false,
    previewAbLoop: false,
  },
);
const emit = defineEmits<{
  (e: 'displayedMs', ms: number): void;
}>();

const player = usePlayerStore();
const dragSeekSnap = useLyricSeekSnap(() => player.duration);

const formatTime = (seconds: number) => {
  if (!seconds || Number.isNaN(seconds)) return '00:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
};

const {
  pendingSeekTime,
  isDragging: isDraggingSeek,
  progressValue,
  handleStart: handleSeekStart,
  handleValueUpdate: handleSeek,
  handleCommit: handleSeekCommit,
  handleEnd: handleSeekEnd,
  handleCancel: handleSeekCancel,
} = useDeferredSeek({
  getCurrentTime: () => player.currentTime,
  seek: (time) => player.seek(time),
  disabled: () => Boolean(player.seekDisabledReason),
});

const { isBusy: isProgressBusy, ariaLabel: progressAriaLabel } = usePlaybackProgressStatus(
  () => player.playbackProgressBusyReason,
);

// hover 预览：指针位置实时换算时间与歌词
const progressSliderRef = ref<InstanceType<typeof SliderRoot> | null>(null);
const {
  anchorEl: progressPreviewAnchor,
  previewAnchorX: progressPreviewAnchorX,
  visible: isProgressPreviewVisible,
  previewTime: progressPreviewTime,
  previewPercent: progressPreviewPercent,
  previewRow: progressPreviewRow,
  handlePointerEnter: handleProgressPointerEnter,
  handlePointerMove: handleProgressPointerMove,
  handlePointerLeave: handleProgressPointerLeave,
} = useProgressPreview({
  anchorSource: progressSliderRef,
  getDuration: () => player.duration,
  pendingSeekTime,
  isDragging: isDraggingSeek,
  resolveSnap: dragSeekSnap.resolveSnap,
});

// 拖动中显示吸附后的预览时间（对齐 Next displayedMs 口径）；未拖动时保持真实播放进度。
const displayedMs = computed(() =>
  Math.round(
    (isDraggingSeek.value && pendingSeekTime.value !== null
      ? progressPreviewTime.value
      : player.currentTime) * 1000,
  ),
);
const displayTime = computed(() => formatTime(displayedMs.value / 1000));
watch(displayedMs, (ms) => emit('displayedMs', ms), { immediate: true });

// 拖动且命中歌词句首时，滑块的已播填充与拇指一起吸附到目标句首（与 Next 的 horizontalPosition 一致）。
const {
  sliderValue: progressSliderValue,
  commit: handleSeekCommitWithSnap,
  pointerUp: handleSeekPointerUp,
} = useSnappedSeek({
  pendingSeekTime,
  isDragging: isDraggingSeek,
  progressValue,
  resolveSnap: dragSeekSnap.resolveSnap,
  snapEnabled: dragSeekSnap.enabled,
  handleCommit: handleSeekCommit,
  handleEnd: handleSeekEnd,
});
</script>

<template>
  <!-- 进度条系统 - 动态伸缩至最大值 -->
  <div class="w-full max-w-120 flex items-center gap-3 px-1 h-3.5 min-w-0">
    <!-- 直播流：无时长、不可 seek，时间紧贴 LIVE 徽标，整组居中于播放按钮下方（红=异常 黄=缓冲 绿=正常） -->
    <div v-if="player.isLiveStream" class="flex-1 flex items-center justify-center gap-2 min-w-0">
      <span class="text-[10px] font-medium text-text-secondary shrink-0 tabular-nums">{{
        displayTime
      }}</span>
      <LiveStatusDot />
    </div>
    <template v-else>
      <span
        v-if="!props.edgeToEdge"
        class="text-[10px] font-medium text-text-secondary w-9 shrink-0 text-right tabular-nums"
        >{{ displayTime }}</span
      >
      <SliderRoot
        ref="progressSliderRef"
        :model-value="progressSliderValue"
        :disabled="Boolean(player.seekDisabledReason)"
        :title="player.seekDisabledReason || undefined"
        :max="player.duration || 100"
        :step="0.1"
        :aria-busy="isProgressBusy"
        :aria-label="progressAriaLabel"
        class="echo-slider echo-slider-progress relative flex items-center flex-1 min-w-0 h-4 group/progress"
        :data-dragging="isDraggingSeek"
        @update:model-value="handleSeek"
        @pointerdown.capture="handleSeekStart"
        @value-commit="handleSeekCommitWithSnap"
        @pointerup="handleSeekPointerUp"
        @pointercancel="handleSeekCancel"
        @pointerenter="handleProgressPointerEnter"
        @pointermove="handleProgressPointerMove"
        @pointerleave="handleProgressPointerLeave"
      >
        <SliderTrack class="echo-slider-track">
          <div class="climax-mark-layer">
            <template v-for="(mark, index) in player.climaxMarks" :key="`${mark.start}-${index}`">
              <span
                class="climax-tick"
                :style="{ left: `calc(${(mark.start * 100).toFixed(3)}% - 1px)` }"
              >
              </span>
              <span
                v-if="mark.end > mark.start"
                class="climax-tick"
                :style="{ left: `calc(${(mark.end * 100).toFixed(3)}% - 1px)` }"
              >
              </span>
            </template>
          </div>
          <SliderRange class="echo-slider-range">
            <ProgressBusyOverlay v-if="isProgressBusy" />
          </SliderRange>
        </SliderTrack>
        <SliderThumb
          class="echo-slider-thumb"
          :aria-label="progressAriaLabel"
          :aria-valuetext="displayTime"
        />
        <AbLoopProgressOverlay
          :loop="player.abLoop"
          :duration="player.duration"
          :preview="props.previewAbLoop"
        />
      </SliderRoot>
      <span
        v-if="!props.edgeToEdge"
        class="text-[10px] font-medium text-text-secondary w-9 shrink-0 text-left tabular-nums"
        >{{ formatTime(player.duration) }}</span
      >
    </template>
    <!-- hover 预览：时间 + 命中的歌词行 -->
    <ProgressPreviewTooltip
      :visible="isProgressPreviewVisible && !player.isLiveStream && !player.seekDisabledReason"
      :anchor="progressPreviewAnchor"
      :percent="progressPreviewPercent"
      :pointer-x="progressPreviewAnchorX"
      :time="progressPreviewTime"
      :duration="player.duration"
      :snapped-row="progressPreviewRow"
    />
  </div>
</template>

<style scoped>
.climax-mark-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.climax-tick {
  position: absolute;
  top: calc(50% - 3px);
  width: 2px;
  height: 6px;
  border-radius: 1px;
  background: color-mix(in srgb, var(--color-primary) 80%, transparent);
}

:global(.dark) .climax-tick {
  background: color-mix(in srgb, var(--color-primary) 65%, transparent);
}
</style>
