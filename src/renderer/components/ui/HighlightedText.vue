<script setup lang="ts">
import { computed } from 'vue';
import { parseHighlightedText } from '@/utils/highlight';

const props = defineProps<{ text: string }>();
const segments = computed(() => parseHighlightedText(props.text ?? ''));
</script>

<template>
  <template v-for="(segment, index) in segments" :key="index">
    <span v-if="segment.highlighted" class="highlight-mark">{{ segment.text }}</span>
    <template v-else>{{ segment.text }}</template>
  </template>
</template>

<style scoped>
.highlight-mark {
  color: var(--color-primary-text);
}
</style>
