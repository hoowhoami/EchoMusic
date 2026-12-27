<script setup lang="ts">
import { computed, ref } from 'vue';
import Button from '@/components/ui/Button.vue';
import SkinSettingSection from './SkinSettingSection.vue';
import SkinSettingSlider from './SkinSettingSlider.vue';
import Switch from '@/components/ui/Switch.vue';
import Select from '@/components/ui/Select.vue';
import ColorPickerDialog from '@/components/ui/ColorPickerDialog.vue';
import { useLyricSkin } from '../composables/useLyricSkin';
import {
  HOST_SKIN_KEYS,
  KTV_SECONDARY_COLOR_FALLBACK,
  KTV_VIDEO_FIT_OPTIONS,
  KTV_VIDEO_QUALITY_OPTIONS,
  LYRIC_FONT_WEIGHTS,
  LYRIC_SKIN_KTV_DEFAULTS,
  resolveKtvPlayedColor,
  resolveKtvUnplayedColor,
  resolveLyricSkinSecondaryColor,
  validateKtvSettings,
  type LyricSkinConfigKtv,
} from './config';
import { LYRIC_COVER_COLOR_VALUE, useLyricStore } from '@/stores/lyric';
import { useLyricPageIsDark } from '../composables/useLyricAppearance';
import {
  lyricColorPresetsFor,
  getLyricCoverDynamicOption,
} from '@/composables/useLyricColorPicker';
import AutoCollapseSkinSettings from './AutoCollapseSkinSettings.vue';

const { settings, patch } = useLyricSkin<LyricSkinConfigKtv>(
  HOST_SKIN_KEYS.ktv,
  LYRIC_SKIN_KTV_DEFAULTS,
  { validate: validateKtvSettings },
);
const lyricStore = useLyricStore();
const lyricIsDark = useLyricPageIsDark();

const fontScaleLabel = computed(() => `${Math.round(settings.value.fontScale * 100)}%`);
const fontWeightLabel = computed(
  () => `W${LYRIC_FONT_WEIGHTS[settings.value.fontWeightIndex] ?? 900}`,
);
const lineSpacingLabel = computed(() => `${Math.round(settings.value.lineSpacingScale * 100)}%`);
const secondarySpacingLabel = computed(
  () => `${Math.round(settings.value.secondarySpacingScale * 100)}%`,
);
const wordFadeWidthLabel = computed(() => settings.value.wordFadeWidth.toFixed(2));

const resolvedPlayedColor = computed(() =>
  resolveKtvPlayedColor(
    settings.value.playedColor,
    lyricStore.playedColor,
    lyricStore.effectivePlayedColor,
  ),
);
const resolvedUnplayedColor = computed(() =>
  resolveKtvUnplayedColor(
    settings.value.unplayedColor,
    lyricStore.unplayedColor,
    lyricStore.effectiveUnplayedColor,
  ),
);
const resolvedSecondaryColor = computed(() =>
  resolveLyricSkinSecondaryColor(settings.value, KTV_SECONDARY_COLOR_FALLBACK),
);

type ColorField = 'secondary' | 'played' | 'unplayed';
const activeField = ref<ColorField | null>(null);
const activeValue = computed(() => {
  if (activeField.value === 'secondary') {
    return settings.value.secondaryUseCoverColor
      ? LYRIC_COVER_COLOR_VALUE
      : resolvedSecondaryColor.value;
  }
  if (activeField.value === 'played') {
    return settings.value.playedColor || resolvedPlayedColor.value;
  }
  return settings.value.unplayedColor || resolvedUnplayedColor.value;
});
const activeTitle = computed(() => {
  if (activeField.value === 'secondary') return '选择副行颜色';
  return activeField.value === 'unplayed' ? '选择未播字色' : '选择已播字色';
});
const pickerOpen = computed(() => activeField.value !== null);
const dynamicOption = computed(() => {
  const option = getLyricCoverDynamicOption();
  return {
    ...option,
    label: activeField.value === 'secondary' ? '跟随封面取色' : '封面主题色',
  };
});
const openPicker = (field: ColorField) => {
  activeField.value = field;
};
const closePicker = () => {
  activeField.value = null;
};
const applyColor = (value: string) => {
  if (!activeField.value) return;
  if (activeField.value === 'secondary') {
    if (value === LYRIC_COVER_COLOR_VALUE) {
      patch({ secondaryTextColor: '', secondaryUseCoverColor: true });
    } else {
      patch({ secondaryTextColor: value, secondaryUseCoverColor: false });
    }
  } else {
    const field = activeField.value === 'unplayed' ? 'unplayedColor' : 'playedColor';
    patch({ [field]: value });
  }
  closePicker();
};

const hasCustomSettings = computed(() =>
  Object.entries(LYRIC_SKIN_KTV_DEFAULTS).some(([key, value]) => settings.value[key] !== value),
);
const restoreDefaults = () => patch({ ...LYRIC_SKIN_KTV_DEFAULTS });
</script>

<template>
  <div class="skin-settings">
    <SkinSettingSection title="视频">
      <div class="setting-row">
        <div class="setting-text">
          <span class="setting-label">KTV 背景视频</span>
          <span class="setting-hint">登录并开启动效后，优先显示 MV，其次是背景视频</span>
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
        </div>
        <Select
          class="ktv-select"
          :model-value="settings.videoQuality"
          :options="KTV_VIDEO_QUALITY_OPTIONS"
          :disabled="!settings.backgroundVideo"
          aria-label="视频清晰度"
          @update:model-value="(value) => patch({ videoQuality: Number(value) })"
        />
      </div>
      <div class="setting-row">
        <div class="setting-text">
          <span class="setting-label">视频填充方式</span>
        </div>
        <Select
          class="ktv-select"
          :model-value="settings.videoFit ? 1 : 0"
          :options="KTV_VIDEO_FIT_OPTIONS"
          :disabled="!settings.backgroundVideo"
          aria-label="视频填充方式"
          @update:model-value="(value) => patch({ videoFit: Number(value) === 1 })"
        />
      </div>
    </SkinSettingSection>

    <SkinSettingSection title="歌词显示">
      <div class="setting-colors">
        <div class="setting-row">
          <div class="setting-text">
            <span class="setting-label">歌词颜色</span>
            <span class="setting-hint"
              >分别设置副行、已播放与未播放的文字颜色；默认沿用全局设置</span
            >
          </div>
        </div>
        <div class="settings-color-grid settings-color-grid-three">
          <button
            type="button"
            class="color-option soft-neutral-action app-focus-ring-soft"
            aria-label="副行颜色"
            @click="openPicker('secondary')"
          >
            <span>副行</span
            ><span class="color-swatch" :style="{ backgroundColor: resolvedSecondaryColor }" />
          </button>
          <button
            type="button"
            class="color-option soft-neutral-action app-focus-ring-soft"
            aria-label="已播字色"
            @click="openPicker('played')"
          >
            <span>已播</span
            ><span class="color-swatch" :style="{ backgroundColor: resolvedPlayedColor }" />
          </button>
          <button
            type="button"
            class="color-option soft-neutral-action app-focus-ring-soft"
            aria-label="未播字色"
            @click="openPicker('unplayed')"
          >
            <span>未播</span
            ><span class="color-swatch" :style="{ backgroundColor: resolvedUnplayedColor }" />
          </button>
        </div>
      </div>
    </SkinSettingSection>

    <SkinSettingSection title="歌词样式">
      <SkinSettingSlider
        label="字号"
        :model-value="settings.fontScale"
        :value-label="fontScaleLabel"
        :min="0.7"
        :max="1.4"
        :step="0.1"
        @update:model-value="(value) => patch({ fontScale: value })"
      />
      <SkinSettingSlider
        label="字重"
        :model-value="settings.fontWeightIndex"
        :value-label="fontWeightLabel"
        :min="0"
        :max="8"
        :step="1"
        @update:model-value="(value) => patch({ fontWeightIndex: value })"
      />
      <SkinSettingSlider
        label="歌词句间距"
        hint="相邻两句歌词之间的距离，不影响句内换行"
        :model-value="settings.lineSpacingScale"
        :value-label="lineSpacingLabel"
        :min="0.5"
        :max="2"
        :step="0.1"
        @update:model-value="(value) => patch({ lineSpacingScale: value })"
      />
      <SkinSettingSlider
        label="主副歌词间距"
        hint="原文与译文、音译之间的距离"
        :model-value="settings.secondarySpacingScale"
        :value-label="secondarySpacingLabel"
        :min="0"
        :max="2"
        :step="0.1"
        @update:model-value="(value) => patch({ secondarySpacingScale: value })"
      />
    </SkinSettingSection>

    <SkinSettingSection title="歌词动画">
      <div class="setting-row">
        <div class="setting-text">
          <span class="setting-label">高刷新率动画</span>
          <span class="setting-hint">跟随屏幕刷新率，可能增加性能开销；关闭时上限 60fps</span>
        </div>
        <Switch
          :model-value="settings.highRefreshRate"
          aria-label="高刷新率动画"
          @update:model-value="(v: boolean) => patch({ highRefreshRate: v })"
        />
      </div>
      <SkinSettingSlider
        label="渐变宽度"
        hint="逐字高亮的过渡范围，以字号为单位"
        :model-value="settings.wordFadeWidth"
        :value-label="wordFadeWidthLabel"
        :min="0.05"
        :max="1"
        :step="0.05"
        @update:model-value="(value) => patch({ wordFadeWidth: value })"
      />
    </SkinSettingSection>

    <AutoCollapseSkinSettings :skin-key="HOST_SKIN_KEYS.ktv" />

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
  <ColorPickerDialog
    :open="pickerOpen"
    :title="activeTitle"
    :value="activeValue"
    :presets="lyricColorPresetsFor(lyricIsDark)"
    :dynamic-option="dynamicOption"
    @update:open="(open: boolean) => !open && closePicker()"
    @confirm="applyColor"
  />
</template>

<style scoped src="./skinSettings.css"></style>

<style scoped>
/* Select 触发器位于子组件内部，scoped 样式需要 :deep 才能命中 */
.ktv-select {
  width: 112px;
  flex-shrink: 0;
}

.settings-color-grid-three {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
</style>
