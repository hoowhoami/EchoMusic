<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref } from 'vue';
import { useSettingStore } from '@/stores/setting';
import { usePlayerStore } from '@/stores/player';
import { clampPreferredAudioQuality, isViperAudioQuality } from '@/utils/song';
import type { AudioQualityValue } from '@/types';
import type { NetworkIdentityPermissionState } from '../../../../shared/domainAffinity';
import Switch from '@/components/ui/Switch.vue';
import Button from '@/components/ui/Button.vue';
import Slider from '@/components/ui/Slider.vue';
import InputNumber from '@/components/ui/InputNumber.vue';
import Select from '@/components/ui/Select.vue';
import { Icon } from '@iconify/vue';
import { iconPlayerPlay } from '@/icons';
import SettingsSectionShell from './SettingsSectionShell.vue';
import { audioQualityOptions, sectionTitles } from '../constants';
import { calculateNormalizationGainDb } from '../../../../shared/loudness';
import { RESUME_HINT_MAX_SECS, RESUME_HINT_MIN_SECS } from '@/utils/resumeHint';
import {
  MAX_FADE_CROSS_SECS,
  TRACK_TRANSITION_OPTIONS,
  type TrackTransitionMode,
} from '../../../../shared/trackTransition';

const settingStore = useSettingStore();
const playerStore = usePlayerStore();

// 弹窗按需加载，避免首次打开设置页就加载弹窗代码
const DomainAffinityScoresDialog = defineAsyncComponent(
  () => import('./DomainAffinityScoresDialog.vue'),
);
const DomainAffinityPermissionDialog = defineAsyncComponent(
  () => import('./DomainAffinityPermissionDialog.vue'),
);
const showDomainAffinityScores = ref(false);
const showDomainAffinityPermission = ref(false);
const domainAffinityPermissionChecking = ref(false);
const domainAffinityPermissionState = ref<NetworkIdentityPermissionState | null>(null);
const isMacPlatform = computed(
  () => typeof window !== 'undefined' && window.electron?.platform === 'darwin',
);
const showMacDomainAffinityPermissionWarning = computed(
  () =>
    isMacPlatform.value &&
    settingStore.domainAffinityEnabled &&
    Boolean(domainAffinityPermissionState.value?.requiresPermission),
);
const openDomainAffinityScores = () => {
  showDomainAffinityScores.value = true;
};
const openDomainAffinityPermissionGuide = () => {
  showDomainAffinityPermission.value = true;
};
const handleDomainAffinityPermissionGranted = (state: NetworkIdentityPermissionState) => {
  domainAffinityPermissionState.value = state;
  settingStore.domainAffinityEnabled = true;
};
const handleDomainAffinityToggle = async (enabled: boolean) => {
  if (!enabled) {
    settingStore.domainAffinityEnabled = false;
    return;
  }
  const checkPermission =
    typeof window !== 'undefined' ? window.electron?.network?.getIdentityPermission : undefined;
  if (!isMacPlatform.value || !checkPermission) {
    settingStore.domainAffinityEnabled = true;
    return;
  }
  if (domainAffinityPermissionChecking.value) return;
  domainAffinityPermissionChecking.value = true;
  try {
    const state = await checkPermission();
    domainAffinityPermissionState.value = state;
    if (!state.requiresPermission) {
      settingStore.domainAffinityEnabled = true;
    } else {
      settingStore.domainAffinityEnabled = false;
      showDomainAffinityPermission.value = true;
    }
  } catch {
    settingStore.domainAffinityEnabled = false;
    domainAffinityPermissionState.value = {
      status: 'unavailable',
      requiresPermission: true,
      canRequest: false,
      canOpenSettings: false,
    };
    showDomainAffinityPermission.value = true;
  } finally {
    domainAffinityPermissionChecking.value = false;
  }
};
onMounted(() => {
  if (!isMacPlatform.value || !settingStore.domainAffinityEnabled) return;
  const checkPermission = window.electron?.network?.getIdentityPermission;
  if (!checkPermission) return;
  void checkPermission()
    .then((state) => {
      domainAffinityPermissionState.value = state;
    })
    .catch(() => undefined);
});

const playbackQueueModeOptions = [
  { label: '当前歌曲所在列表', value: 'context' },
  { label: '仅当前歌曲', value: 'single' },
];

const availableAudioQualityOptions = computed(() =>
  audioQualityOptions.filter(
    (option) => settingStore.viperQualityEnabled !== false || !isViperAudioQuality(option.value),
  ),
);
// 描述跟着开关状态走：文案说的就是当前实际会发生的事
const resumePlayOnLocateHint = computed(() =>
  settingStore.resumeAutoPlayOnLocate ? '定位到会话后自动播放' : '仅定位到会话，不播放',
);

// 续播卡停留时长：3~60 秒，超范围直接夹回来，空输入回默认 10
const resumeHintVisibleInput = computed({
  get: () => String(settingStore.resumeHintVisibleSecs ?? 10),
  set: (value: string | number) => {
    const parsed = Number.parseInt(String(value).trim(), 10);
    settingStore.resumeHintVisibleSecs = Number.isNaN(parsed)
      ? 10
      : Math.max(RESUME_HINT_MIN_SECS, Math.min(parsed, RESUME_HINT_MAX_SECS));
  },
});

const defaultAudioQuality = computed(() =>
  clampPreferredAudioQuality(settingStore.defaultAudioQuality, settingStore.viperQualityEnabled),
);

const autoNextDelayInput = computed({
  get: () => String(settingStore.autoNextDelaySeconds ?? 0),
  set: (value: string | number) => {
    const parsed = Number.parseInt(String(value).trim(), 10);
    settingStore.autoNextDelaySeconds = Number.isNaN(parsed)
      ? 0
      : Math.max(0, Math.min(parsed, 600));
  },
});

const autoNextMaxAttemptsInput = computed({
  get: () => String(settingStore.autoNextMaxAttempts ?? 0),
  set: (value: string | number) => {
    const parsed = Number.parseInt(String(value).trim(), 10);
    settingStore.autoNextMaxAttempts = Number.isNaN(parsed)
      ? 1
      : Math.max(1, Math.min(parsed, 999));
  },
});

const handleVolumeNormalizationChange = (enabled: boolean) => {
  settingStore.volumeNormalization = enabled;
};

const trackTransitionOptions = TRACK_TRANSITION_OPTIONS;
const trackTransitionMode = computed(() => settingStore.effectiveTrackTransitionMode);
const transitionSelectOptions = computed(() =>
  trackTransitionOptions.map((option) => ({
    label: option.label,
    value: option.value,
  })),
);
const selectedTrackTransitionOption = computed(
  () =>
    trackTransitionOptions.find((option) => option.value === trackTransitionMode.value) ??
    trackTransitionOptions[0],
);
const selectTrackTransitionMode = (mode: TrackTransitionMode) => {
  if (trackTransitionMode.value === mode) return;
  settingStore.setTrackTransitionMode(mode);
};
const handleFadeCrossChange = (value: string) => {
  settingStore.setFadeCrossSecs(Number(value));
};

const handleReferenceLufsSlider = (value: number) => {
  settingStore.volumeNormalizationLufs = value;
};

const handleOutputGainDbSlider = (value: number) => {
  if (!Number.isFinite(value)) return;
  const clamped = Math.min(6, Math.max(0, value));
  settingStore.outputGainDb = Math.round(clamped * 10) / 10;
};

const volumeNormalizationStatus = computed(() => {
  const loudness = playerStore.currentResolvedAudioLoudness;
  if (!loudness) return '当前歌曲暂无响度信息，不会自动调整';
  const gainDb = calculateNormalizationGainDb(loudness, settingStore.volumeNormalizationLufs);
  if (Math.abs(gainDb) < 0.05) {
    return `当前歌曲 ${loudness.lufs.toFixed(1)} LUFS，无需调整`;
  }
  return `当前歌曲 ${loudness.lufs.toFixed(1)} LUFS，将${gainDb > 0 ? '提高' : '降低'} ${Math.abs(gainDb).toFixed(1)} dB`;
});
</script>

<template>
  <SettingsSectionShell id="playback" :title="sectionTitles.playback.label">
    <template #icon>
      <Icon :icon="iconPlayerPlay" width="20" height="20" class="text-primary-text" />
    </template>

    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">播放时载入队列</h3>
        <p class="text-sm text-text-secondary">单击或双击播放歌曲时，选择要载入的歌曲范围</p>
      </div>
      <Select
        class="w-45 shrink-0"
        :model-value="settingStore.playbackQueueMode"
        :options="playbackQueueModeOptions"
        @update:model-value="settingStore.playbackQueueMode = $event as 'context' | 'single'"
      />
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">启动时自动播放</h3>
        <p class="text-sm text-text-secondary">启动后自动播放恢复的会话</p>
      </div>
      <Switch v-model="settingStore.autoPlayOnLaunch" />
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">定位后自动续播</h3>
        <p class="text-sm text-text-secondary">{{ resumePlayOnLocateHint }}</p>
      </div>
      <Switch v-model="settingStore.resumeAutoPlayOnLocate" />
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">续播卡</h3>
        <p class="text-sm text-text-secondary">快捷的续播入口</p>
      </div>
      <Switch v-model="settingStore.resumeHintEnabled" />
    </div>
    <template v-if="settingStore.resumeHintEnabled">
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">搜索卡</h3>
          <p class="text-sm text-text-secondary">搜索词命中关键词，提示跳转继续播放</p>
        </div>
        <Switch v-model="settingStore.resumeHintDeckEnabled" />
      </div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">详情卡</h3>
          <p class="text-sm text-text-secondary">直接进入专辑、歌手等详情页时，提示已有续播记录</p>
        </div>
        <Switch v-model="settingStore.resumeHintPageEnabled" />
      </div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">提示卡</h3>
          <p class="text-sm text-text-secondary">播放时会话命中关键词，提示跳转继续播放</p>
        </div>
        <Switch v-model="settingStore.resumeHintPopupEnabled" />
      </div>
      <template v-if="settingStore.resumeHintPopupEnabled">
        <div class="settings-item">
          <div class="space-y-1">
            <h3 class="font-semibold">提示卡停留时间</h3>
            <p class="text-sm text-text-secondary">提示卡贴出后多久消失</p>
          </div>
          <InputNumber
            class="w-24 shrink-0"
            :model-value="resumeHintVisibleInput"
            :min="RESUME_HINT_MIN_SECS"
            :max="RESUME_HINT_MAX_SECS"
            :step="1"
            suffix="秒"
            @update:model-value="resumeHintVisibleInput = $event"
          />
        </div>
      </template>
    </template>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">默认音质</h3>
        <p class="text-sm text-text-secondary">新歌曲使用此音质，当前歌曲可在播放器中调整</p>
      </div>
      <Select
        class="w-45 shrink-0"
        :model-value="defaultAudioQuality"
        :options="availableAudioQualityOptions"
        @update:model-value="settingStore.defaultAudioQuality = $event as AudioQualityValue"
      />
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">开启蝰蛇音质</h3>
        <p class="text-sm text-text-secondary">
          显示蝰蛇母带、超清和全景声，仍需歌曲支持及对应权益
        </p>
      </div>
      <Switch v-model="settingStore.viperQualityEnabled" />
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">智能兼容模式</h3>
        <p class="text-sm text-text-secondary">首选音质不可用时自动尝试备选</p>
      </div>
      <Switch v-model="settingStore.compatibilityMode" />
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">歌曲过渡</h3>
        <p class="text-sm text-text-secondary">{{ selectedTrackTransitionOption.description }}</p>
      </div>
      <Select
        class="w-45 shrink-0"
        :model-value="trackTransitionMode"
        :options="transitionSelectOptions"
        aria-label="歌曲过渡"
        @update:model-value="selectTrackTransitionMode($event as TrackTransitionMode)"
      />
    </div>
    <template v-if="trackTransitionMode === 'fade'">
      <div class="settings-divider"></div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">过渡时长</h3>
          <p class="text-sm text-text-secondary">调整两首歌交叠淡入淡出的时间</p>
        </div>
        <InputNumber
          class="w-45 shrink-0"
          :model-value="settingStore.fadeCrossSecs"
          :min="0"
          :max="MAX_FADE_CROSS_SECS"
          :step="1"
          suffix="秒"
          @update:model-value="handleFadeCrossChange"
        />
      </div>
    </template>
    <template v-if="trackTransitionMode === 'automix-pro'">
      <div class="settings-divider"></div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">对齐节拍</h3>
          <p class="text-sm text-text-secondary">
            将当前歌曲尾声微调到下一首的速度，关闭时保持原速
          </p>
        </div>
        <Switch
          :model-value="settingStore.automixMatchTempo"
          @update:model-value="settingStore.setAutomixMatchTempo"
        />
      </div>
    </template>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">开始播放时淡入</h3>
        <p class="text-sm text-text-secondary">播放新歌曲时，音量从静音渐起</p>
      </div>
      <Switch v-model="settingStore.volumeFade" />
    </div>
    <template v-if="settingStore.volumeFade">
      <div class="settings-divider"></div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">淡入时长</h3>
          <p class="text-sm text-text-secondary">
            调整开始播放时的音量渐起时长，0 毫秒表示直接播放
          </p>
        </div>
        <Slider
          class="w-48"
          :model-value="settingStore.volumeFadeTime"
          aria-label="淡入时长"
          :min="0"
          :max="3000"
          :step="50"
          show-value
          :value-suffix="'ms'"
          @update:model-value="settingStore.volumeFadeTime = $event"
          @value-commit="settingStore.volumeFadeTime = $event"
        />
      </div>
    </template>

    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">音量均衡</h3>
        <p class="text-sm text-text-secondary">自动平衡不同歌曲的播放响度</p>
      </div>
      <Switch
        :model-value="settingStore.volumeNormalization"
        @update:model-value="handleVolumeNormalizationChange"
      />
    </div>
    <template v-if="settingStore.volumeNormalization">
      <div class="settings-divider"></div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">参考响度</h3>
          <p class="text-sm text-text-secondary">设定歌曲的目标响度；仅对带有响度信息的音源生效</p>
          <p class="text-xs text-text-secondary">{{ volumeNormalizationStatus }}</p>
        </div>
        <Slider
          class="w-48"
          :model-value="settingStore.volumeNormalizationLufs"
          aria-label="参考响度"
          :min="-20"
          :max="-8"
          :step="1"
          show-value
          :value-suffix="' LUFS'"
          @update:model-value="handleReferenceLufsSlider($event)"
          @value-commit="handleReferenceLufsSlider($event)"
        />
      </div>
    </template>

    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">输出增益补偿</h3>
        <p class="text-sm text-text-secondary">提高本机音量，增益过高可能失真</p>
      </div>
      <Slider
        class="w-48"
        :model-value="settingStore.outputGainDb"
        aria-label="输出增益补偿"
        :min="0"
        :max="6"
        :step="0.1"
        show-value
        value-suffix=" dB"
        @update:model-value="handleOutputGainDbSlider($event)"
        @value-commit="handleOutputGainDbSlider($event)"
      />
    </div>

    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">域名亲和性</h3>
        <p class="text-sm text-text-secondary">
          优先使用可用性高的域名，仅对酷狗非云盘音乐生效。开关只控制排序，关闭或分数不足时仍正常计分
        </p>
        <p
          v-if="showMacDomainAffinityPermissionWarning"
          class="text-xs text-primary-text"
          role="status"
        >
          当前未获得 macOS 定位服务权限，暂无法识别 Wi-Fi。
          <button
            type="button"
            class="underline underline-offset-2 hover:opacity-80"
            @click="openDomainAffinityPermissionGuide"
          >
            查看开启指引
          </button>
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-3">
        <Button
          variant="outline"
          size="default"
          class="settings-action"
          aria-label="查看域名亲和性分数"
          @click="openDomainAffinityScores"
        >
          查看分数
        </Button>
        <Switch
          :model-value="settingStore.domainAffinityEnabled"
          :disabled="domainAffinityPermissionChecking"
          aria-label="域名亲和性"
          @update:model-value="handleDomainAffinityToggle"
        />
      </div>
    </div>
    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">音频播放失败时尝试 MV 音频</h3>
        <p class="text-sm text-text-secondary">
          普通音频获取或解码失败后，尝试曲库 MV 音轨并从头播放，可能与原曲版本不同
        </p>
      </div>
      <Switch
        v-model="settingStore.mvAudioFallbackEnabled"
        aria-label="音频播放失败时尝试 MV 音频"
      />
    </div>
    <div class="settings-divider"></div>

    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">自动跳过错误</h3>
        <p class="text-sm text-text-secondary">
          播放失败时停留在当前歌曲，并按设定延迟自动尝试下一首
        </p>
      </div>
      <Switch v-model="settingStore.autoNext" />
    </div>
    <template v-if="settingStore.autoNext">
      <div class="settings-divider"></div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">失败后切换延迟</h3>
          <p class="text-sm text-text-secondary">给用户留出确认失败状态的时间，再自动切换</p>
        </div>
        <InputNumber
          class="w-45"
          :model-value="autoNextDelayInput"
          :min="0"
          :max="600"
          :step="1"
          placeholder="0"
          suffix="秒"
          @update:model-value="autoNextDelayInput = $event"
        />
      </div>
      <div class="settings-divider"></div>
      <div class="settings-item">
        <div class="space-y-1">
          <h3 class="font-semibold">最大自动切换次数</h3>
          <p class="text-sm text-text-secondary">连续失败时最多自动尝试的次数，避免无限跳歌</p>
        </div>
        <InputNumber
          class="w-45"
          :model-value="autoNextMaxAttemptsInput"
          :min="1"
          :max="999"
          :step="1"
          placeholder="10"
          suffix="次"
          @update:model-value="autoNextMaxAttemptsInput = $event"
        />
      </div>
    </template>

    <div class="settings-divider"></div>
    <div class="settings-item">
      <div class="space-y-1">
        <h3 class="font-semibold">防止系统休眠</h3>
        <p class="text-sm text-text-secondary">播放音乐时阻止系统进入睡眠</p>
      </div>
      <Switch v-model="settingStore.preventSleep" />
    </div>

    <DomainAffinityScoresDialog
      v-if="showDomainAffinityScores"
      v-model:open="showDomainAffinityScores"
    />
    <DomainAffinityPermissionDialog
      v-if="showDomainAffinityPermission"
      v-model:open="showDomainAffinityPermission"
      v-model:permission-state="domainAffinityPermissionState"
      @granted="handleDomainAffinityPermissionGranted"
    />
  </SettingsSectionShell>
</template>

<style scoped src="../settingsSection.css"></style>
