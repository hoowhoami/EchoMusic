<script setup lang="ts">
import Tooltip from '@/components/ui/Tooltip.vue';
import { vTooltip } from '@/components/ui/tooltip';
import { computed } from 'vue';
import { Icon } from '@iconify/vue';
import { iconLoader2, iconLock } from '@/icons';
import type { OutputTargetView } from '@/stores/output';

const props = withDefaults(
  defineProps<{
    target: OutputTargetView;
    connecting?: boolean;
    /** 在设备名称下方显示来源 tag（投放快捷合并列表使用）。 */
    showSourceTag?: boolean;
  }>(),
  {
    connecting: false,
    showSourceTag: false,
  },
);
const name = computed(() => {
  if (props.target.displayName) return props.target.displayName;
  if (props.target.protocol === 'xiaomi') return '小米音箱';
  return props.target.protocol === 'dlna' ? 'DLNA 设备' : 'AirPlay 设备';
});
const sourceTagLabel = computed(() => {
  if (props.target.protocol === 'dlna') return 'DLNA';
  if (props.target.protocol === 'airplay') return 'AirPlay';
  return '小米音箱';
});
const model = computed(() => {
  if (props.showSourceTag && props.target.protocol === 'xiaomi') {
    // 来源已由 tag 表明，副行只留型号/硬件标识，避免重复出现“小米 · 小米音箱”。
    return props.target.modelName || props.target.modelDescription || '';
  }
  return [...new Set([props.target.manufacturer, props.target.modelName].filter(Boolean))].join(
    ' · ',
  );
});
const address = computed(() => {
  if (props.target.location) {
    try {
      return new URL(props.target.location).hostname;
    } catch {
      // Discovery metadata may contain an invalid description URL.
    }
  }
  const addresses = props.target.addresses ?? [];
  return addresses.find((value) => !value.includes(':')) || addresses[0] || '';
});
const details = computed(
  () => props.target.note || [model.value, address.value].filter(Boolean).join(' · '),
);
</script>

<template>
  <span class="cast-device-info">
    <Tooltip :content="name"
      ><span class="cast-device-name">{{ name }}</span></Tooltip
    >
    <span v-if="connecting" class="cast-device-state" role="status">
      <Icon :icon="iconLoader2" width="12" height="12" class="animate-spin" />
      连接中
    </span>
    <span
      v-tooltip="'连接前需输入设备密码或验证码'"
      v-else-if="target.paired === false"
      class="cast-device-state is-pairing ui-badge badge-muted"
    >
      <Icon :icon="iconLock" width="11" height="11" aria-hidden="true" />
      <span>需验证</span>
    </span>
    <span class="cast-device-subrow">
      <span v-if="showSourceTag" class="cast-source-tag" :data-protocol="target.protocol">{{
        sourceTagLabel
      }}</span>
      <Tooltip
        :content="details"
        :description="model || address ? target.note : undefined"
        v-if="details || !showSourceTag"
        ><span class="cast-device-meta" :class="{ 'has-model': model && address }">
          <span
            v-if="model || (!address && target.note)"
            class="cast-device-model"
            data-tooltip-label
          >
            {{ model || target.note }}
          </span>
          <span v-if="model && address" class="cast-device-separator" aria-hidden="true">·</span>
          <span v-if="address" class="cast-device-address" data-tooltip-label>{{ address }}</span>
        </span></Tooltip
      >
    </span>
  </span>
</template>

<style scoped>
.cast-device-info {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  min-width: 0;
  width: 100%;
  gap: 3px 8px;
}
.cast-device-name {
  grid-column: 1;
  grid-row: 1;
  display: block;
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-main);
  font-size: 12px;
  font-weight: 650;
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cast-device-state {
  grid-column: 2;
  grid-row: 1;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--color-primary-text);
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
}
.cast-device-subrow {
  grid-column: 1 / -1;
  grid-row: 2;
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
}
.cast-source-tag {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 700;
  line-height: 15px;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
.cast-source-tag[data-protocol='dlna'] {
  color: #2563eb;
  background: color-mix(in srgb, #2563eb 11%, transparent);
}
.cast-source-tag[data-protocol='airplay'] {
  color: #7c3aed;
  background: color-mix(in srgb, #7c3aed 11%, transparent);
}
.cast-source-tag[data-protocol='xiaomi'] {
  color: #d97706;
  background: color-mix(in srgb, #d97706 13%, transparent);
}
.cast-device-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 5px;
  overflow: hidden;
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 400;
  line-height: 16px;
}
.cast-device-state.is-pairing {
  --badge-border: var(--border-subtle);
  color: var(--color-text-secondary);
  gap: 3px;
  font-size: 10px;
  line-height: 1;
}
.cast-device-model {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cast-device-address {
  flex: 0 0 auto;
  max-width: 100%;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cast-device-meta.has-model .cast-device-address {
  max-width: calc(100% - 16px);
}
.cast-device-separator {
  flex: 0 0 auto;
}
</style>
