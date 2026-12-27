<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import Switch from '@/components/ui/Switch.vue';
import type { XiaomiCastPrefs, XiaomiDeliveryMode } from '../../../shared/xiaomiCast';

const prefs = ref<XiaomiCastPrefs>({
  forceUrlApi: false,
  lightUp: false,
  deliveryMode: 'auto',
});

const modeHint = computed(() => {
  if (prefs.value.deliveryMode === 'relay') {
    return '局域网中转：音频经电脑局域网中转发送，支持拖动进度；要求音箱与电脑在同一局域网。';
  }
  if (prefs.value.deliveryMode === 'direct') {
    return '公网直链（异地）：音箱直接拉取公网音频 URL，支持非局域网异地投放；此模式不支持拖动进度（需请求头/本地文件源会自动中转）。';
  }
  return '自动：先判断音箱是否处于当前内网，在内网优先走局域网中转（支持拖动进度）；不在内网时公网 MP3 直链转公网直链直达，本地文件、回环或需鉴权头的源仍走局域网中转。';
});

const modes: Array<{ value: XiaomiDeliveryMode; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'relay', label: '局域网中转' },
  { value: 'direct', label: '公网直链（异地）' },
];

async function updatePrefs(patch: Partial<XiaomiCastPrefs>): Promise<void> {
  prefs.value = { ...prefs.value, ...patch };
  await window.electron?.output?.xiaomiSetPrefs(patch).catch(() => undefined);
}

onMounted(() => {
  void window.electron?.output
    ?.xiaomiGetPrefs()
    .then((loaded) => {
      if (loaded) prefs.value = loaded;
    })
    .catch(() => undefined);
});
</script>

<template>
  <div class="xiaomi-dev-prefs">
    <div class="xiaomi-mode-group">
      <span class="xiaomi-mode-label">音源投递方式</span>
      <div class="xiaomi-mode-buttons">
        <button
          v-for="item in modes"
          :key="item.value"
          type="button"
          class="xiaomi-mode-btn"
          :class="{ active: prefs.deliveryMode === item.value }"
          @click="updatePrefs({ deliveryMode: item.value })"
        >
          {{ item.label }}
        </button>
      </div>
      <p class="xiaomi-mode-hint">{{ modeHint }}</p>
    </div>

    <div class="xiaomi-pref-row">
      <span>强制 player_play_url（兼容模式）</span>
      <Switch
        :model-value="prefs.forceUrlApi"
        size="sm"
        @update:model-value="updatePrefs({ forceUrlApi: $event })"
      />
    </div>
    <div class="xiaomi-pref-row">
      <span>点亮播放灯 / 封面</span>
      <Switch
        :model-value="prefs.lightUp"
        size="sm"
        @update:model-value="updatePrefs({ lightUp: $event })"
      />
    </div>
  </div>
</template>

<style scoped>
.xiaomi-dev-prefs {
  display: grid;
  gap: 6px;
}

.xiaomi-mode-group {
  display: grid;
  gap: 5px;
  margin-top: 2px;
}

.xiaomi-mode-label {
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 700;
}

.xiaomi-mode-buttons {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.xiaomi-mode-btn {
  flex: 1 1 auto;
  padding: 4px 6px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-control);
  background: var(--field-bg);
  color: var(--color-text-secondary);
  font-size: 10px;
  font-weight: 700;
  white-space: nowrap;
  cursor: pointer;
}

.xiaomi-mode-btn.active {
  border-color: color-mix(in srgb, var(--color-primary) 45%, transparent);
  background: color-mix(in srgb, var(--color-primary) 12%, transparent);
  color: var(--color-primary-text);
}

.xiaomi-mode-hint {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 10px;
  line-height: 1.4;
}

.xiaomi-pref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--color-text-secondary);
  font-size: 11px;
}
</style>
