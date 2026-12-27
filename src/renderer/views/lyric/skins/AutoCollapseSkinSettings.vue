<script setup lang="ts">
import { computed } from 'vue';
import Switch from '@/components/ui/Switch.vue';
import SkinSettingSection from './SkinSettingSection.vue';
import SkinSettingSlider from './SkinSettingSlider.vue';
import { useLyricSkin } from '../composables/useLyricSkin';
import { LYRIC_AUTO_COLLAPSE_DEFAULTS, type LyricAutoCollapseConfig } from './config';

type AutoCollapseSettings = LyricAutoCollapseConfig & { collapseHideControls?: boolean };

/**
 * 内置皮肤共用的「自动收起」设置分区，按 skinKey 读写各自独立的配置槽位，开关默认关闭。
 * - collapseLyrics=true（写真）：收起歌词本身到底部两行，可另选同时隐藏控制栏；
 * - collapseLyrics=false（其它内置皮肤）：歌词本身不变，仅延迟隐藏底部控制栏。
 * preserveExtraFields 保证局部 patch 不会覆盖同皮肤的其它字段。
 */
const props = withDefaults(defineProps<{ skinKey: string; collapseLyrics?: boolean }>(), {
  collapseLyrics: false,
});

const autoCollapseDefaults: AutoCollapseSettings = props.collapseLyrics
  ? { ...LYRIC_AUTO_COLLAPSE_DEFAULTS, collapseHideControls: false }
  : LYRIC_AUTO_COLLAPSE_DEFAULTS;

const { settings, patch } = useLyricSkin<AutoCollapseSettings>(
  props.skinKey,
  autoCollapseDefaults,
  { preserveExtraFields: true },
);

const autoCollapseDelayLabel = computed(() => `${settings.value.autoCollapseDelay} 秒`);
const enabledLabel = computed(() => (props.collapseLyrics ? '歌词自动收起' : '自动收起控制栏'));
const enabledHint = computed(() =>
  props.collapseLyrics ? '无操作后保留底部两行歌词' : '无操作后隐藏底部控制栏，歌词保持不变',
);

const autoCollapseEnabled = computed({
  get: () => Boolean(settings.value.autoCollapseEnabled),
  set: (enabled: boolean) => patch({ autoCollapseEnabled: enabled }),
});

const collapseHideControls = computed({
  get: () => Boolean(settings.value.collapseHideControls),
  set: (enabled: boolean) => patch({ collapseHideControls: enabled }),
});
</script>

<template>
  <SkinSettingSection title="自动收起">
    <div class="setting-row">
      <div class="setting-text">
        <span class="setting-label">{{ enabledLabel }}</span>
        <span class="setting-hint">{{ enabledHint }}</span>
      </div>
      <Switch v-model="autoCollapseEnabled" :aria-label="enabledLabel" />
    </div>
    <SkinSettingSlider
      v-if="settings.autoCollapseEnabled"
      label="收起延迟"
      :model-value="settings.autoCollapseDelay"
      :value-label="autoCollapseDelayLabel"
      :min="5"
      :max="60"
      :step="1"
      @update:model-value="(value) => patch({ autoCollapseDelay: value })"
    />
    <div v-if="props.collapseLyrics && settings.autoCollapseEnabled" class="setting-row">
      <div class="setting-text">
        <span class="setting-label">收起时隐藏控制栏</span>
        <span class="setting-hint">保留更完整的写真画面</span>
      </div>
      <Switch v-model="collapseHideControls" aria-label="收起时隐藏控制栏" />
    </div>
  </SkinSettingSection>
</template>

<style scoped src="./skinSettings.css"></style>
