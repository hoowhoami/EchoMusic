<script setup lang="ts">
import { computed, ref } from 'vue';
import { SliderTrack, SliderRange, SliderThumb } from 'reka-ui';
import SliderRoot from '@/components/ui/SliderRoot.vue';
import Popover from '@/components/ui/Popover.vue';
import Button from '@/components/ui/Button.vue';
import VolumeIcon from './VolumeIcon.vue';
import { usePlayerControls } from '@/composables/usePlayerControls';
import { useSettingStore } from '@/stores/setting';

const { player, handleVolumeChange, toggleMute } = usePlayerControls();
const settingStore = useSettingStore();
const volumeTooltip = computed(() =>
  settingStore.outputGainDb > 0
    ? `音量 ${Math.round(player.volume)}% · 输出增益补偿 +${settingStore.outputGainDb.toFixed(1)} dB`
    : `音量 ${Math.round(player.volume)}%`,
);

interface Props {
  variant?: 'lyric' | 'bar';
  side?: 'top' | 'bottom';
  open?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  variant: 'bar',
  side: 'top',
  open: undefined,
});
const emit = defineEmits<{ 'update:open': [open: boolean] }>();

const isMac = navigator.platform.toLowerCase().includes('mac');
const internalOpen = ref(false);
const popoverOpen = computed({
  get: () => props.open ?? internalOpen.value,
  set: (open: boolean) => {
    internalOpen.value = open;
    emit('update:open', open);
  },
});

const handleWheel = (e: WheelEvent) => {
  // 弹出层未打开时不拦截，让 Sidebar 正常滚动
  if (!popoverOpen.value) return;
  e.preventDefault();
  e.stopPropagation();

  const normalized = Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120);
  const step = (normalized / 120) * 5;
  const direction = isMac ? 1 : -1;
  player.adjustVolume(step * direction);
};
</script>

<template>
  <div class="flex items-center" @wheel="handleWheel">
    <Popover
      :show-arrow="false"
      v-model:open="popoverOpen"
      trigger="click"
      :side="side"
      align="center"
      :side-offset="8"
      content-class="vol-popover"
      @open-auto-focus="$event.preventDefault()"
    >
      <template #trigger>
        <Button
          variant="unstyled"
          size="none"
          type="button"
          :class="[
            'playback-action transition-colors',
            props.variant === 'lyric'
              ? 'flex h-10 w-10 items-center justify-center rounded-full transition-all hover:scale-110 active:scale-90'
              : 'flex h-9 w-9 items-center justify-center hover:scale-110 active:scale-90',
          ]"
          :tooltip="volumeTooltip"
          aria-label="音量"
        >
          <VolumeIcon />
        </Button>
      </template>
      <div class="vol-body">
        <SliderRoot
          :model-value="[player.volume]"
          :max="100"
          orientation="vertical"
          class="vol-slider echo-slider"
          @update:model-value="handleVolumeChange"
        >
          <SliderTrack class="echo-slider-track">
            <SliderRange class="echo-slider-range" />
          </SliderTrack>
          <SliderThumb
            class="echo-slider-thumb"
            aria-label="音量"
            :aria-valuetext="`${Math.round(player.volume)}%`"
          />
        </SliderRoot>
        <span class="vol-value">{{ Math.round(player.volume) }}</span>
        <span v-if="settingStore.outputGainDb > 0" class="vol-compensation">
          补偿 +{{ settingStore.outputGainDb.toFixed(1) }} dB
        </span>
      </div>
      <Button
        variant="unstyled"
        size="none"
        type="button"
        class="vol-mute-button flex h-6 w-full items-center justify-center"
        :aria-label="player.volume === 0 ? '取消静音' : '静音'"
        :aria-pressed="player.volume === 0"
        @click="toggleMute"
      >
        <VolumeIcon :width="16" :height="16" />
      </Button>
    </Popover>
  </div>
</template>

<style>
.vol-popover.echo-popover-content {
  width: auto;
  padding: 12px;
  border-color: var(--border-subtle);
}

.vol-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  height: 120px;
  gap: 6px;
}

.vol-slider {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  user-select: none;
  touch-action: none;
  cursor: pointer;
  width: 24px;
  flex: 1;
}

.vol-mute-button {
  margin-top: 6px;
  color: var(--color-text-secondary);
}

.vol-value {
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-secondary);
}

.vol-compensation {
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: var(--color-text-secondary);
}
</style>
