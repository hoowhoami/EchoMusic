<script setup lang="ts">
import { computed } from 'vue';
import { useSettingStore } from '@/stores/setting';
import { normalizeLyricPageAppearanceMode } from '../../../../shared/lyricPageAppearance';
import {
  LYRIC_PAGE_BACKGROUND_CONFLICT_HINT,
  LYRIC_PAGE_BACKGROUND_FPS_OPTIONS,
  LYRIC_PAGE_BACKGROUND_STYLE_OPTIONS,
  resolveLyricPageBackground,
  type LyricPageBackgroundStyle,
} from '../../../../shared/lyricPageBackground';
import { useLyricStore } from '@/stores/lyric';
import { useLyricColorPicker } from '@/composables/useLyricColorPicker';
import Select from '@/components/ui/Select.vue';
import Switch from '@/components/ui/Switch.vue';
import ColorPickerDialog from '@/components/ui/ColorPickerDialog.vue';
import { Icon } from '@iconify/vue';
import SettingsSectionShell from './SettingsSectionShell.vue';
import { sectionTitles } from '../constants';

const settingStore = useSettingStore();
const lyricStore = useLyricStore();
const { activeValue, activeTitle, isOpen, dynamicOption, presets, open, close, apply, reset } =
  useLyricColorPicker();

const appearanceModes = [
  { value: 'follow', label: '跟随主程序' },
  { value: 'dark', label: '深色' },
  { value: 'light', label: '浅色' },
];

// 背景设置统一走共享解析：旧版「封面模糊 / 背景律动」开关未迁移时也能显示正确档位。
const background = computed(() =>
  resolveLyricPageBackground({
    style: settingStore.lyricPageBackgroundStyle,
    fps: settingStore.lyricPageBackgroundFps,
    freezeOnPause: settingStore.lyricPageBackgroundFreezeOnPause,
    bassPulse: settingStore.lyricPageBackgroundBassPulse,
    legacyBlur: settingStore.lyricPageBackgroundBlur,
    legacyRhythm: settingStore.lyricPageBackgroundRhythm,
  }),
);

const backgroundStyleOptions = LYRIC_PAGE_BACKGROUND_STYLE_OPTIONS;
const backgroundFpsOptions = LYRIC_PAGE_BACKGROUND_FPS_OPTIONS.map((value) => ({
  value,
  label: value === 0 ? '不限制' : `${value} FPS`,
}));

const updateBackgroundStyle = (value: string | number | (string | number)[]) => {
  if (settingStore.lyricPageBackgroundStyleConflict) return;
  settingStore.lyricPageBackgroundStyle = value as LyricPageBackgroundStyle;
};
const updateBackgroundFps = (value: string | number | (string | number)[]) => {
  settingStore.lyricPageBackgroundFps = Number(value);
};
</script>

<template>
  <SettingsSectionShell id="pageLyric" :title="sectionTitles.pageLyric.label">
    <template #icon>
      <Icon
        v-if="sectionTitles.pageLyric.icon"
        :icon="sectionTitles.pageLyric.icon"
        width="20"
        height="20"
        class="text-primary-text"
      />
    </template>

    <div class="settings-item items-start">
      <div class="space-y-1">
        <h3 class="font-semibold">歌词颜色</h3>
        <p class="text-sm text-text-secondary">播放页皮肤未单独设置颜色时使用的已播与未播字色</p>
      </div>
      <div class="settings-color-stack">
        <div class="settings-color-grid">
          <div class="settings-color-item">
            <span class="text-[13px] font-semibold text-text-secondary">已播字色</span>
            <button
              type="button"
              class="settings-color-swatch"
              :style="{ backgroundColor: lyricStore.effectivePlayedColor }"
              @click="open('playedColor')"
            ></button>
          </div>
          <div class="settings-color-item">
            <span class="text-[13px] font-semibold text-text-secondary">未播字色</span>
            <button
              type="button"
              class="settings-color-swatch"
              :style="{ backgroundColor: lyricStore.effectiveUnplayedColor }"
              @click="open('unplayedColor')"
            ></button>
          </div>
        </div>
        <div class="settings-color-actions">
          <button
            class="settings-action echo-button-sized echo-button-standard"
            type="button"
            :class="{ invisible: !lyricStore.playedColor && !lyricStore.unplayedColor }"
            @click="reset"
          >
            重置
          </button>
        </div>
      </div>
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">外观模式</h3>
        <p class="text-sm text-text-secondary">
          歌词页深浅色：浅色使用封面主色提亮背景，跟随主程序时随深浅色模式切换
        </p>
      </div>
      <Select
        :model-value="normalizeLyricPageAppearanceMode(settingStore.lyricPageAppearanceMode)"
        :options="appearanceModes"
        aria-label="歌词页外观模式"
        class="w-36 shrink-0"
        @update:model-value="
          settingStore.lyricPageAppearanceMode = normalizeLyricPageAppearanceMode($event)
        "
      />
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">播放页背景</h3>
        <p class="text-sm text-text-secondary">
          纯色使用主题色；封面模糊与封面柔焦是静态封面效果；律动、流沙、极光、水光、星河、沙丘为动态背景
        </p>
        <p
          v-if="settingStore.lyricPageBackgroundStyleConflict"
          class="background-style-conflict"
          role="status"
        >
          {{ LYRIC_PAGE_BACKGROUND_CONFLICT_HINT }}
        </p>
      </div>
      <Select
        :model-value="background.style"
        :options="backgroundStyleOptions"
        :disabled="settingStore.lyricPageBackgroundStyleConflict"
        aria-label="播放页背景样式"
        class="w-36 shrink-0"
        @update:model-value="updateBackgroundStyle($event)"
      />
    </div>
    <template v-if="background.animated">
      <div class="settings-divider"></div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">背景帧率</h3>
          <p class="text-sm text-text-secondary">选择“不限制”时跟随屏幕刷新率，可能增加耗电</p>
        </div>
        <Select
          :model-value="background.fps"
          :options="backgroundFpsOptions"
          aria-label="动态背景帧率"
          class="w-36 shrink-0"
          @update:model-value="updateBackgroundFps($event)"
        />
      </div>
      <div v-if="background.style === 'flow'" class="settings-divider"></div>
      <div v-if="background.style === 'flow'" class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">低频脉动</h3>
          <p class="text-sm text-text-secondary">让律动背景随音乐低频轻微缩放</p>
        </div>
        <Switch v-model="settingStore.lyricPageBackgroundBassPulse" />
      </div>
      <div class="settings-divider"></div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">暂停时冻结背景</h3>
          <p class="text-sm text-text-secondary">暂停播放后让动态背景停在当前一帧</p>
        </div>
        <Switch v-model="settingStore.lyricPageBackgroundFreezeOnPause" />
      </div>
    </template>

    <ColorPickerDialog
      :open="isOpen"
      :title="activeTitle"
      :value="activeValue"
      :presets="presets"
      :dynamic-option="dynamicOption"
      @update:open="(nextOpen) => !nextOpen && close()"
      @confirm="apply"
    />
  </SettingsSectionShell>
</template>

<style scoped src="../settingsSection.css"></style>
<style scoped>
.background-style-conflict {
  color: var(--state-warning);
  font-size: 12px;
  line-height: 1.5;
}
</style>
