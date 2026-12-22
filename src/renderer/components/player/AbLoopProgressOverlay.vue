<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { resolveAbLoopOverlayGeometry, type AbLoopSnapshot } from '../../../shared/abLoop';

const props = withDefaults(
  defineProps<{
    loop?: AbLoopSnapshot | null;
    /** 当前曲目总时长（秒），与播放进度条一致。 */
    duration?: number;
    /** 弹出面板内的预览：未开启时也显示已打点的 A/B 区间。 */
    preview?: boolean;
  }>(),
  {
    loop: null,
    duration: 0,
    preview: false,
  },
);

const rootRef = ref<HTMLElement | null>(null);
const width = ref(0);

const measure = (el: HTMLElement | null = rootRef.value) => {
  width.value = el?.clientWidth ?? 0;
};

const active = computed(() => {
  const loop = props.loop;
  if (!loop || !loop.available) return false;
  return loop.enabled || (props.preview && (loop.startMs >= 0 || loop.endMs >= 0));
});

const geometry = computed(() => {
  const loop = props.loop;
  const durationMs = Math.max(0, Math.round(Number(props.duration) * 1000));
  if (!loop) return resolveAbLoopOverlayGeometry(0, 0, -1, -1);
  return resolveAbLoopOverlayGeometry(width.value, durationMs, loop.startMs, loop.endMs);
});

const rootStyle = computed(() => ({
  opacity: props.loop?.enabled ? 1 : 0.55,
}));

const spanStyle = computed(() => ({
  left: `${geometry.value.span.x}px`,
  width: `${geometry.value.span.width}px`,
  height: `${geometry.value.span.height}px`,
}));

const startStyle = computed(() => ({
  left: `${geometry.value.start.x}px`,
}));

const endStyle = computed(() => ({
  left: `${geometry.value.end.x}px`,
}));

// 根节点受 v-if="active" 控制，初始挂载常为 null；通过监听 rootRef 在出现/重建时重新测量并绑定观测器。
watch(
  rootRef,
  (el, _prev, onCleanup) => {
    measure(el);
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure(el));
    observer.observe(el);
    onCleanup(() => {
      observer.disconnect();
    });
  },
  { flush: 'post', immediate: true },
);
</script>

<template>
  <!-- 进度条上方四像素区域展示 AB 区间，所有指针输入仍归滑块。 -->
  <div
    v-if="active"
    ref="rootRef"
    class="progress-ab-loop"
    :style="rootStyle"
    aria-hidden="true"
    data-ab-loop
  >
    <span v-if="geometry.valid" class="progress-ab-span" :style="spanStyle" />
    <span v-if="geometry.start.visible" class="progress-ab-start" :style="startStyle" />
    <span v-if="geometry.end.visible" class="progress-ab-end" :style="endStyle" />
  </div>
</template>

<style scoped>
.progress-ab-loop {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(50% + 4px);
  height: 4px;
  pointer-events: none;
  z-index: 2;
}

.progress-ab-span,
.progress-ab-start,
.progress-ab-end {
  position: absolute;
  top: 0;
  border-radius: 1px;
  background: var(--color-primary);
}

.progress-ab-start,
.progress-ab-end {
  width: 2px;
  height: 4px;
}
</style>
