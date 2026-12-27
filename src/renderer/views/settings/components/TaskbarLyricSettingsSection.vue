<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { Icon } from '@iconify/vue';
import Select from '@/components/ui/Select.vue';
import Switch from '@/components/ui/Switch.vue';
import Slider from '@/components/ui/Slider.vue';
import {
  DEFAULT_TASKBAR_LYRIC_SETTINGS,
  isTaskbarSingleLineEffective,
  taskbarLyricEffectiveFontSize,
  taskbarLyricFontSizeMax,
  type TaskbarLyricSettings,
  type TaskbarLyricState,
} from '../../../../shared/taskbar';
import { sectionTitles } from '../constants';
import SettingsSectionShell from './SettingsSectionShell.vue';

const isWindows = computed(() => window.electron?.platform === 'win32');
const barEnabled = ref(false);
const barBusy = ref(false);
const barMessage = ref('');
const barSettings = ref({ ...DEFAULT_TASKBAR_LYRIC_SETTINGS });
/** 单行模式唯一生效口径：播放态只留封面时单行开关隐藏，字号上限与提示回到两行口径。 */
const barSingleLineEffective = computed(() => isTaskbarSingleLineEffective(barSettings.value));
const barFontSizeMax = computed(() => taskbarLyricFontSizeMax(barSettings.value));
const barFontSizeValue = computed(() => taskbarLyricEffectiveFontSize(barSettings.value));
const barPositionOptions = [
  { label: '自动', value: 'auto' },
  { label: '左侧', value: 'left' },
  { label: '中间', value: 'middle' },
  { label: '右侧', value: 'right' },
];
const barPositionDescription = computed(() => {
  const position = barSettings.value.position;
  if (position === 'auto') return '自动选择任务栏空闲的一侧';
  if (position === 'middle') return '在任务栏空闲区的中间显示';
  const side = position === 'left' ? '左' : '右';
  return `优先使用${side}侧空闲区，回退时保持${side}对齐`;
});
/**
 * 显示内容用三选一，不用三个开关。
 *
 * 封面 / 歌词 / 并排本来就互斥，开关能关到「一个都不剩」，任务栏上就留一条空条；
 * 三档写法顺手把这个空档堵住，也让「同一项在播放和暂停里各显不显」能分开存。
 */
const playingDisplayOptions = [
  { label: '封面', value: 'cover' },
  { label: '歌词', value: 'lyrics' },
  { label: '两者', value: 'both' },
];
/** 暂停态没有可滚动的歌词，第三档换成「歌名·歌手」，同样是三选一。 */
const pausedDisplayOptions = [
  { label: '封面', value: 'cover' },
  { label: '歌名·歌手', value: 'name' },
  { label: '两者', value: 'both' },
];
let alive = true;
let receivedState = false;
let disposeBarState: (() => void) | undefined;
const applyBarState = (state: TaskbarLyricState) => {
  if (!alive) return;
  barEnabled.value = Boolean(state.enabled);
  if (state.settings) barSettings.value = state.settings;
  barMessage.value =
    state.enabled && !state.visible ? '已开启，等待任务栏可用空间；全屏时暂时隐藏' : '';
};
const onBarState = (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  receivedState = true;
  applyBarState(raw as TaskbarLyricState);
};
onMounted(async () => {
  if (!isWindows.value) return;
  try {
    disposeBarState = window.electron.taskbarLyric.onStateChange(onBarState);
    const state = await window.electron.taskbarLyric.getState();
    if (!receivedState) applyBarState(state);
  } catch {
    barMessage.value = '读取失败，可点击重新显示重试';
  }
});
onUnmounted(() => {
  alive = false;
  disposeBarState?.();
});
const setBar = async (value: boolean) => {
  if (barBusy.value) return;
  barBusy.value = true;
  barMessage.value = '';
  try {
    const state = await window.electron.taskbarLyric.setEnabled(value);
    applyBarState(state);
  } catch (error) {
    barMessage.value = `打开失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    barBusy.value = false;
  }
};
const setBarSettings = async (patch: Partial<TaskbarLyricSettings>) => {
  try {
    applyBarState(await window.electron.taskbarLyric.setSettings(patch));
  } catch (error) {
    if (alive)
      barMessage.value = `设置失败：${error instanceof Error ? error.message : String(error)}`;
  }
};
</script>

<template>
  <SettingsSectionShell
    v-if="isWindows"
    id="taskbarLyric"
    :title="sectionTitles.taskbarLyric.label"
  >
    <template #icon>
      <Icon
        :icon="sectionTitles.taskbarLyric.icon"
        width="20"
        height="20"
        class="text-primary-text"
      />
    </template>
    <div class="settings-item">
      <div class="min-w-0 flex-1 space-y-1">
        <h3 class="font-semibold">启用任务栏歌词</h3>
        <p
          id="taskbar-lyric-status"
          role="status"
          aria-live="polite"
          class="text-sm text-text-secondary"
        >
          {{ barMessage || '在 Windows 主任务栏显示歌词，悬停时显示播放控制' }}
        </p>
      </div>
      <div class="flex items-center gap-3 shrink-0">
        <button
          v-if="barEnabled"
          type="button"
          class="settings-action echo-button-sized echo-button-standard"
          :disabled="barBusy"
          @click="setBar(true)"
        >
          重新显示
        </button>
        <Switch
          aria-label="启用任务栏歌词"
          aria-describedby="taskbar-lyric-status"
          :model-value="barEnabled"
          :disabled="barBusy"
          @update:model-value="setBar(Boolean($event))"
        />
      </div>
    </div>
    <template v-if="barEnabled">
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">歌词位置</h3>
          <p class="text-sm text-text-secondary">{{ barPositionDescription }}</p>
        </div>
        <Select
          class="shrink-0 w-45"
          aria-label="任务栏歌词位置"
          :model-value="barSettings.position"
          :options="barPositionOptions"
          @update:model-value="
            setBarSettings({ position: $event as TaskbarLyricSettings['position'] })
          "
        />
      </div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">最大宽度</h3>
          <p class="text-sm text-text-secondary">按歌词内容收窄，不占用空白区的点击空间</p>
        </div>
        <Slider
          class="w-45"
          :model-value="barSettings.maxWidth"
          :min="160"
          :max="800"
          :step="10"
          show-value
          value-suffix=" px"
          aria-label="任务栏歌词最大宽度"
          @update:model-value="barSettings.maxWidth = $event"
          @value-commit="setBarSettings({ maxWidth: $event })"
        />
      </div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">歌词字号</h3>
          <p v-if="barSingleLineEffective" class="text-sm text-text-secondary">
            单行模式可设置更大字号，显示大小按任务栏高度撑满适配
          </p>
        </div>
        <Slider
          class="w-45"
          :model-value="barFontSizeValue"
          :min="11"
          :max="barFontSizeMax"
          show-value
          value-suffix=" px"
          aria-label="任务栏歌词字号"
          @update:model-value="barSettings.fontSize = $event"
          @value-commit="setBarSettings({ fontSize: $event })"
        />
      </div>
      <div class="settings-item">
        <h3 class="font-semibold">播放时显示</h3>
        <Select
          class="shrink-0 w-45"
          aria-label="播放时显示"
          :model-value="barSettings.playingDisplay"
          :options="playingDisplayOptions"
          @update:model-value="
            setBarSettings({ playingDisplay: $event as TaskbarLyricSettings['playingDisplay'] })
          "
        />
      </div>
      <div class="settings-item">
        <h3 class="font-semibold">暂停时显示</h3>
        <Select
          class="shrink-0 w-45"
          aria-label="暂停时显示"
          :model-value="barSettings.pausedDisplay"
          :options="pausedDisplayOptions"
          @update:model-value="
            setBarSettings({ pausedDisplay: $event as TaskbarLyricSettings['pausedDisplay'] })
          "
        />
      </div>
      <!-- 播放态只留封面时没有歌词可翻、也没有字可高亮，这些项跟着收起来。 -->
      <template v-if="barSettings.playingDisplay !== 'cover'">
        <div class="settings-item">
          <div class="space-y-1">
            <h3 class="font-semibold">单行模式</h3>
            <p class="text-sm text-text-secondary">只显示当前一行歌词，不显示翻译、音译和下一句</p>
          </div>
          <Switch
            aria-label="单行模式"
            :model-value="barSettings.singleLine"
            @update:model-value="setBarSettings({ singleLine: Boolean($event) })"
          />
        </div>
        <div class="settings-item">
          <div class="space-y-1">
            <h3 class="font-semibold">显示翻译</h3>
            <p v-if="barSingleLineEffective" class="text-sm text-text-secondary">
              单行模式下禁止显示翻译和音译
            </p>
          </div>
          <Switch
            aria-label="显示翻译"
            :model-value="barSettings.showTranslation && !barSingleLineEffective"
            :disabled="barSingleLineEffective"
            @update:model-value="setBarSettings({ showTranslation: Boolean($event) })"
          />
        </div>
        <div class="settings-item">
          <h3 class="font-semibold">逐字高亮</h3>
          <Switch
            :model-value="barSettings.wordByWord"
            @update:model-value="setBarSettings({ wordByWord: Boolean($event) })"
          />
        </div>
      </template>
    </template>
  </SettingsSectionShell>
</template>

<style scoped src="../settingsSection.css"></style>
