<script setup lang="ts">
import { computed } from 'vue';
import type { ThemeOverride } from './model';
import { customBackgroundImageStyle } from './imageStyle';

const props = defineProps<{ image: string; background: ThemeOverride['background'] }>();
const style = computed(() => customBackgroundImageStyle(props.image, props.background));
const crop = computed(() => props.background.crop);
// 裁剪框只选定构图区域，渲染始终等比缩放铺满（contain 时留白），避免窗口比例变化拉伸图片
const preserveAspectRatio = computed(() =>
  props.background.fit === 'contain' ? 'xMidYMid meet' : 'xMidYMid slice',
);
</script>

<template>
  <div class="theme-image-frame">
    <svg
      v-if="crop"
      class="theme-image-cropped"
      :viewBox="`${crop.x} ${crop.y} ${crop.width} ${crop.height}`"
      :preserveAspectRatio="preserveAspectRatio"
      aria-hidden="true"
    >
      <image :href="image" :width="crop.sourceWidth" :height="crop.sourceHeight" />
    </svg>
    <div v-else class="theme-image-artwork" :style="style" />
  </div>
</template>

<style scoped>
.theme-image-frame {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}
.theme-image-artwork {
  position: absolute;
  background-repeat: no-repeat;
}
.theme-image-cropped {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
}
</style>
