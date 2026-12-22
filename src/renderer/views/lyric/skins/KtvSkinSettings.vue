<script setup lang="ts">
import { computed } from 'vue';
import Button from '@/components/ui/Button.vue';
import SkinSettingSection from './SkinSettingSection.vue';
import SkinSettingSlider from './SkinSettingSlider.vue';
import Switch from '@/components/ui/Switch.vue';
import Select from '@/components/ui/Select.vue';
import { useLyricSkin } from '../composables/useLyricSkin';
import {
  HOST_SKIN_KEYS,
  KTV_VIDEO_QUALITY_OPTIONS,
  LYRIC_SKIN_KTV_DEFAULTS,
  type LyricSkinConfigKtv,
} from './config';

const { settings, patch } = useLyricSkin<LyricSkinConfigKtv>(
  HOST_SKIN_KEYS.ktv,
  LYRIC_SKIN_KTV_DEFAULTS,
);

const fontScaleLabel = computed(() => `${Math.round(settings.value.fontScale * 100)}%`);

const hasCustomSettings = computed(
  () =>
    settings.value.backgroundVideo !== LYRIC_SKIN_KTV_DEFAULTS.backgroundVideo ||
    settings.value.videoQuality !== LYRIC_SKIN_KTV_DEFAULTS.videoQuality ||
    settings.value.fontScale !== LYRIC_SKIN_KTV_DEFAULTS.fontScale,
);

const restoreDefaults = () => patch({ ...LYRIC_SKIN_KTV_DEFAULTS });
</script>

<template>
  <div class="skin-settings">
    <SkinSettingSection title="背景视频">
      <div class="setting-row">
        <div class="setting-text">
          <span class="setting-label">KTV 背景视频</span>
          <span class="setting-hint"
            >播放歌曲 MV；没有正式 MV 时使用服务端兜底背景视频，不可用时回退普通背景</span
          >
        </div>
        <Switch
          :model-value="settings.backgroundVideo"
          aria-label="KTV 背景视频"
          @update:model-value="(v: boolean) => patch({ backgroundVideo: v })"
        />
      </div>
      <div class="setting-row">
        <div class="setting-text">
          <span class="setting-label">视频清晰度</span>
          <span class="setting-hint">清晰度越高越吃带宽与解码性能</span>
        </div>
        <Select
          class="ktv-quality-select"
          :model-value="settings.videoQuality"
          :options="KTV_VIDEO_QUALITY_OPTIONS"
          :disabled="!settings.backgroundVideo"
          aria-label="视频清晰度"
          @update:model-value="(value) => patch({ videoQuality: Number(value) })"
        />
      </div>
    </SkinSettingSection>

    <SkinSettingSection title="歌词样式">
      <SkinSettingSlider
        label="字号"
        hint="调整 KTV 歌词整体大小"
        :model-value="settings.fontScale"
        :value-label="fontScaleLabel"
        :min="0.7"
        :max="1.4"
        :step="0.1"
        @update:model-value="(value) => patch({ fontScale: value })"
      />
    </SkinSettingSection>

    <div class="skin-settings-footer">
      <Button
        variant="secondary"
        size="default"
        :disabled="!hasCustomSettings"
        @click="restoreDefaults"
        >恢复全部默认</Button
      >
    </div>
  </div>
</template>

<style scoped src="./skinSettings.css"></style>

<style scoped>
/* Select 触发器位于子组件内部，scoped 样式需要 :deep 才能命中 */
.ktv-quality-select {
  width: 112px;
  flex-shrink: 0;
}
</style>
