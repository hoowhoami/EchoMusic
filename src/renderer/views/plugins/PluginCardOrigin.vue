<script setup lang="ts">
import Tooltip from '@/components/ui/Tooltip.vue';
import PluginSourceInfo from './PluginSourceInfo.vue';

withDefaults(
  defineProps<{
    id: string;
    sourceName: string;
    sourceConflict?: boolean;
    sourceDescription?: string;
  }>(),
  { sourceConflict: false, sourceDescription: '' },
);
</script>

<template>
  <div class="plugin-card-origin">
    <Tooltip :content="`ID: ${id}`"
      ><div class="plugin-card-id">ID: {{ id }}</div></Tooltip
    >
    <PluginSourceInfo
      :name="sourceName"
      :label="sourceConflict ? '来源冲突: ' : '来源: '"
      :description="sourceDescription"
    />
  </div>
</template>

<style scoped>
.plugin-card-origin {
  display: flex;
  flex-direction: row;
  flex-wrap: nowrap;
  align-items: center;
  gap: 0.75rem;
  min-width: 0;
}

.plugin-card-id {
  flex: 1;
  min-width: 0;
  font-size: 0.6875rem;
  color: var(--color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plugin-card-origin :deep(.plugin-source-info) {
  flex: 0 1 auto;
  max-width: 55%;
  margin-left: auto;
  justify-content: flex-end;
}
</style>
