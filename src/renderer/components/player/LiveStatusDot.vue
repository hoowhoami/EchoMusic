<script setup lang="ts">
// 直播流（HLS live）没有时长与可拖动进度，原进度条位置以状态点呈现：
// 红=播放异常，黄=正在缓冲（含加入直播的加载阶段），绿=正常播放。
// 暂停中的直播（恢复即重新加入语义）无缓冲无异常，绿点静默变暗表示未在播放。
import { computed } from 'vue';
import { usePlayerStore } from '@/stores/player';

const player = usePlayerStore();

type LiveDotStatus = 'error' | 'buffering' | 'normal';

const status = computed<LiveDotStatus>(() => {
  if (player.playbackDisplayState === 'error') return 'error';
  if (
    player.playbackDisplayState === 'loading' ||
    player.playbackProgressBusyReason === 'buffering'
  ) {
    return 'buffering';
  }
  return 'normal';
});

const STATUS_META = {
  error: { label: '播放异常', className: 'live-dot-error' },
  buffering: { label: '正在缓冲', className: 'live-dot-buffering' },
  normal: { label: '正常播放', className: 'live-dot-normal' },
} as const;

const meta = computed(() => STATUS_META[status.value]);
</script>

<template>
  <span
    class="live-dot"
    :class="[meta.className, { 'live-dot-idle': status === 'normal' && !player.isPlaying }]"
    role="status"
    :aria-label="`直播状态：${meta.label}`"
    :title="`直播 · ${meta.label}`"
  />
</template>

<style scoped>
.live-dot {
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  flex-shrink: 0;
}

.live-dot-normal {
  background: #22c55e;
  animation: live-dot-breathe 2.4s ease-in-out infinite;
}

.live-dot-buffering {
  background: #eab308;
  animation: live-dot-blink 1s ease-in-out infinite;
}

.live-dot-error {
  background: #ef4444;
}

/* 暂停中的直播：绿点静默变暗，区别于播放中的呼吸态 */
.live-dot-idle {
  animation: none;
  opacity: 0.35;
}

@keyframes live-dot-breathe {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.45;
  }
}

@keyframes live-dot-blink {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.3;
  }
}
</style>
