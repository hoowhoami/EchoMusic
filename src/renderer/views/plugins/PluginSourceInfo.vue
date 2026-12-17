<script setup lang="ts">
import Tooltip from '@/components/ui/Tooltip.vue';
withDefaults(
  defineProps<{
    name: string;
    label?: string;
    /** 附加悬浮说明（如来源冲突文案）；非空时悬停始终显示完整说明 */
    description?: string;
  }>(),
  { label: '来源: ', description: '' },
);
</script>

<template>
  <div class="plugin-source-info">
    <span class="plugin-source-label" v-text="label" />
    <Tooltip :content="name" :description="description" mode="overflow"
      ><span
        class="plugin-source-name"
        v-text="name === '未记录来源' ? '未记录' : name === '未知来源' ? '未知' : name.trim()"
    /></Tooltip>
  </div>
</template>

<style scoped>
.plugin-source-info {
  display: flex;
  align-items: center;
  gap: 0;
  min-width: 0;
  font-size: 0.6875rem;
  line-height: 1.5;
  color: var(--color-text-secondary);
}
.plugin-source-label {
  flex-shrink: 0;
  white-space: pre;
}
.plugin-source-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
