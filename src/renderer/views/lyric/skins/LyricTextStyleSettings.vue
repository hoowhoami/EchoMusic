<script setup lang="ts">
import Button from '@/components/ui/Button.vue';
import SkinSettingSection from './SkinSettingSection.vue';
import SkinSettingSlider from './SkinSettingSlider.vue';
import { computed, ref } from 'vue';
import ColorPickerDialog from '@/components/ui/ColorPickerDialog.vue';
import { useLyricSkin } from '../composables/useLyricSkin';
import { LYRIC_COVER_COLOR_VALUE, useLyricStore } from '@/stores/lyric';
import {
  LYRIC_TEXT_STYLE_DEFAULTS,
  LYRIC_FONT_WEIGHTS,
  hasCustomLyricSkinSecondaryColor,
  resolveLyricSkinColor,
  resolveLyricSkinSecondaryColor,
  type LyricTextStyleConfig,
} from './config';
import {
  lyricColorPresetsFor,
  getLyricCoverDynamicOption,
} from '@/composables/useLyricColorPicker';
import { useLyricPageIsDark } from '../composables/useLyricAppearance';

/**
 * 单个皮肤内置的歌词文本样式设置（字号 / 字重 / 行距 / 已播未播与副行颜色）。
 * 每个内置皮肤各持一份独立配置，通过 skinKey 读写互不干扰。
 * 范围、步进与文案对齐 Next LyricTypographyRows / LyricStyleSections。
 */
const props = defineProps<{ skinKey: string }>();

const { settings, patch } = useLyricSkin<LyricTextStyleConfig>(
  props.skinKey,
  LYRIC_TEXT_STYLE_DEFAULTS,
  { preserveExtraFields: true },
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
const effectivePlayedColor = computed(() =>
  resolveLyricSkinColor(settings.value.playedColor, lyricStore.effectivePlayedColor),
);
const effectiveUnplayedColor = computed(() =>
  resolveLyricSkinColor(settings.value.unplayedColor, lyricStore.effectiveUnplayedColor),
);
const effectiveSecondaryColor = computed(() =>
  resolveLyricSkinSecondaryColor(settings.value, lyricStore.effectivePlayedColor),
);

type ColorField = 'secondary' | 'played' | 'unplayed';
const activeField = ref<ColorField | null>(null);
const activeValue = computed(() => {
  if (activeField.value === 'secondary') {
    return settings.value.secondaryUseCoverColor
      ? LYRIC_COVER_COLOR_VALUE
      : effectiveSecondaryColor.value;
  }
  const field = activeField.value === 'unplayed' ? 'unplayedColor' : 'playedColor';
  return (
    settings.value[field] ||
    (field === 'unplayedColor'
      ? lyricStore.effectiveUnplayedColor
      : lyricStore.effectivePlayedColor)
  );
});
const activeTitle = computed(() => {
  if (activeField.value === 'secondary') return '选择副行颜色';
  return activeField.value === 'unplayed' ? '选择未播字色' : '选择已播字色';
});
const pickerOpen = computed(() => activeField.value !== null);
// Next 中副行取色动态项文案为「跟随封面取色」，已播/未播为「封面主题色」。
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

const hasCustomTextStyle = computed(
  () =>
    settings.value.fontScale !== LYRIC_TEXT_STYLE_DEFAULTS.fontScale ||
    settings.value.fontWeightIndex !== LYRIC_TEXT_STYLE_DEFAULTS.fontWeightIndex ||
    settings.value.lineSpacingScale !== LYRIC_TEXT_STYLE_DEFAULTS.lineSpacingScale ||
    settings.value.secondarySpacingScale !== LYRIC_TEXT_STYLE_DEFAULTS.secondarySpacingScale ||
    Boolean(
      settings.value.playedColor ||
      settings.value.unplayedColor ||
      hasCustomLyricSkinSecondaryColor(settings.value),
    ),
);

// 只还原本组歌词文本样式，不影响同皮肤的其他设置（如封面动态封面、写真轮播等）。
const restoreDefaults = () => patch({ ...LYRIC_TEXT_STYLE_DEFAULTS });
</script>

<template>
  <SkinSettingSection title="歌词显示">
    <div class="setting-colors">
      <div class="setting-row">
        <div class="setting-text">
          <span class="setting-label">歌词颜色</span>
          <span class="setting-hint">分别设置副行、已播放与未播放的文字颜色；默认沿用全局设置</span>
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
          ><span class="color-swatch" :style="{ backgroundColor: effectiveSecondaryColor }" />
        </button>
        <button
          type="button"
          class="color-option soft-neutral-action app-focus-ring-soft"
          aria-label="已播字色"
          @click="openPicker('played')"
        >
          <span>已播</span
          ><span class="color-swatch" :style="{ backgroundColor: effectivePlayedColor }" />
        </button>
        <button
          type="button"
          class="color-option soft-neutral-action app-focus-ring-soft"
          aria-label="未播字色"
          @click="openPicker('unplayed')"
        >
          <span>未播</span
          ><span class="color-swatch" :style="{ backgroundColor: effectiveUnplayedColor }" />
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
    <template #footer>
      <Button
        variant="secondary"
        size="default"
        :disabled="!hasCustomTextStyle"
        @click="restoreDefaults"
        >恢复歌词默认</Button
      >
    </template>
  </SkinSettingSection>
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
.settings-color-grid-three {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
</style>
