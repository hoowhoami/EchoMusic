<script setup lang="ts">
import Tooltip from '@/components/ui/Tooltip.vue';
import { vTooltip } from '@/components/ui/tooltip';
import Tag from '@/components/ui/Tag.vue';
import SliderRoot from '@/components/ui/SliderRoot.vue';
import { computed, nextTick, ref, shallowRef, useId, watch } from 'vue';
import { useThrottleFn } from '@vueuse/core';
import { SliderTrack, SliderRange, SliderThumb, TabsRoot, TabsContent } from 'reka-ui';
import { Icon } from '@iconify/vue';
import Popover from '@/components/ui/Popover.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import Button from '@/components/ui/Button.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import TabsList from '@/components/ui/TabsList.vue';
import TabsTrigger from '@/components/ui/TabsTrigger.vue';
import Badge from '@/components/ui/Badge.vue';
import Select from '@/components/ui/Select.vue';
import Switch from '@/components/ui/Switch.vue';
import Slider from '@/components/ui/Slider.vue';
import { iconArrowLeft, iconSettings, iconSlidersHorizontal } from '@/icons';
import { usePlayerControls } from '@/composables/usePlayerControls';
import EffectPlaza from './EffectPlaza.vue';
import { useAudioEffectPlaza } from '@/composables/useAudioEffectPlaza';
import type { AudioEffectValue } from '@/types';
import {
  normalizeAudioEffectName,
  type DspProviderRecord,
  type SpatialAudioEffectEntry,
} from '../../../shared/audio';
import type {
  DspJsonValue,
  DspProviderControl,
  DspProviderManifest,
  DspProviderPreset,
  DspProviderRuntimeState,
} from '../../../shared/playerAudioGraph';
import { DEFAULT_BASIC_DSP_CONVOLUTION_MIX } from '../../../shared/audioEffectSupport';
import {
  configurablePresetControls,
  controlDefault,
  controlVisible,
  makeDspPresetJson,
  parseDspPreset,
  presetControls,
  presetControlValues,
  runtimeMatchesPreset,
  validControlValue,
  type DspControlValues,
} from '../../../shared/dspProviderSettings';

interface Props {
  variant?: 'lyric' | 'bar';
  side?: 'top' | 'bottom';
  open?: boolean;
}
const props = withDefaults(defineProps<Props>(), {
  variant: 'bar',
  side: 'top',
  open: undefined,
});
const emit = defineEmits<{ 'update:open': [open: boolean] }>();

const {
  player,
  settingStore,
  currentTrack,
  isResolvedCloudSource,
  isAudioEffectPresetSelectionDisabled,
  audioEffectButtonBadge,
  setAudioEffect,
} = usePlayerControls();

type EffectTab = 'effect' | 'eq' | 'irs' | 'plaza';
type ImpulseResponseLibraryTab = 'mine' | 'engine';

const activeTab = ref<EffectTab>('effect');
const internalOpen = ref(false);
const effectPopoverOpen = computed({
  get: () => props.open ?? internalOpen.value,
  set: (open: boolean) => {
    internalOpen.value = open;
    emit('update:open', open);
  },
});
const providerSettingsOpen = ref(false);
const providerSettingsPanel = ref<HTMLElement | null>(null);
const providerSettingsPanelId = useId();
let providerSettingsTrigger: HTMLElement | null = null;
const editingProviderPresetId = ref('');
const installedProviders = ref<DspProviderRecord[]>([]);
const installedProvidersLoading = ref(false);
const installedProvidersLoaded = ref(false);
const installedProvidersError = ref('');
const activatingProviderId = ref('');
const activeImpulseResponseLibraryTab = ref<ImpulseResponseLibraryTab>(
  settingStore.dspProviderEnabled && (settingStore.dspProviderId || settingStore.dspProviderPath)
    ? 'engine'
    : 'mine',
);
const audioEffectOptions: readonly { value: AudioEffectValue; label: string }[] = [
  { value: 'piano', label: '钢琴' },
  { value: 'subwoofer', label: '骨笛' },
  { value: 'ancient', label: '尤克里里' },
  { value: 'surnay', label: '唢呐' },
  { value: 'dj', label: 'DJ' },
  // { value: 'viper_atmos', label: '蝰蛇全景声' },
  // { value: 'viper_clear', label: '蝰蛇超清' },
];

// ── 伴唱混音：人声 / 原声 / 伴奏三路同播，滑杆无级调节混音比例 ──
const clampStemBalance = (value: unknown) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(-1, Math.min(1, parsed));
};
const stemMixingEnabled = computed(() => Boolean(settingStore.stemMixingEnabled));
const stemBalance = ref(clampStemBalance(settingStore.stemBalance ?? 0));
watch(
  () => settingStore.stemBalance,
  (value) => {
    stemBalance.value = clampStemBalance(value);
  },
);
// 混音关闭时滑杆展示在原声挡：音频留在原声，内部仍记忆上次的混音比例
const displayedStemBalance = computed(() => (stemMixingEnabled.value ? stemBalance.value : 0));
const stemBalanceLabel = computed(() => {
  const value = displayedStemBalance.value;
  if (Math.abs(value) < 0.005) return '原声';
  const percent = Math.round(Math.abs(value) * 100);
  return value < 0 ? `人声 ${percent}%` : `伴奏 ${percent}%`;
});
const stemMixUnavailable = computed(
  () => Boolean(currentTrack && currentTrack.value) && Boolean(isResolvedCloudSource?.value),
);
const stemMixSwitchDisabled = computed(
  () =>
    Boolean(isAudioEffectPresetSelectionDisabled?.value) ||
    Boolean(player.audioEffectApplying) ||
    Boolean(player.isLoading) ||
    stemMixUnavailable.value,
);
const stemMixSliderDisabled = computed(
  () =>
    !stemMixingEnabled.value ||
    Boolean(player.audioEffectApplying) ||
    Boolean(player.isLoading) ||
    stemMixUnavailable.value,
);
const effectPresetDisabled = computed(
  () =>
    Boolean(isAudioEffectPresetSelectionDisabled?.value) ||
    Boolean(player.audioEffectApplying) ||
    Boolean(player.isLoading) ||
    stemMixingEnabled.value,
);
const throttledPreviewStemBalance = useThrottleFn((value: number) => {
  player.previewStemBalance?.(value);
}, 50);
const previewStemBalance = (value: number | undefined) => {
  if (value === undefined || !stemMixingEnabled.value) return;
  stemBalance.value = clampStemBalance(value);
  throttledPreviewStemBalance(stemBalance.value);
};
const commitStemBalance = (value: number | undefined) => {
  if (value === undefined) return;
  const next = clampStemBalance(value);
  stemBalance.value = next;
  player.setStemBalance?.(next);
};
const toggleStemMixing = (enabled: boolean) => {
  if (stemMixSwitchDisabled.value) return;
  player.setStemMixingEnabled?.(Boolean(enabled));
};
// 原声已并入伴唱滑块的默认位置，再次点击当前预设可恢复原声
const selectAudioEffectPreset = (effect: AudioEffectValue) => {
  if (effectPresetDisabled.value) return;
  setAudioEffect(isAudioEffectOptionActive(effect) ? 'none' : effect);
};

// 内置曲线已按对数频率重采样到当前标准 10 段，运行时不做旧频点迁移。
const eqPresets = [
  { name: '默认', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { name: '流行', gains: [3, 3, 2.3, 0.7, -1.4, -4, -4, -3.2, -1.2, 3] },
  { name: '摇滚', gains: [5, 5, 4.3, 3.4, 0.8, -1, -1, -0.6, 1.2, 5] },
  { name: '古典', gains: [4, 4, 3.3, 2.4, 1.3, 0, 0, 0.4, 1.4, 4] },
  { name: '爵士', gains: [3, 3, 2.3, 1.4, 1.7, -1, -1, -0.6, 0.4, 3] },
  { name: '电子', gains: [6, 6, 5.3, 1.8, -1.4, -4, -1.5, 0.8, 2.8, 6] },
  { name: '重金属', gains: [4, 4.1, 5.4, 4.7, 1.1, -2, -0.7, 0.8, 3.2, 4] },
  { name: '民谣', gains: [2, 2, 1.3, 0.4, 0.7, 2, 2, 1.6, 0.6, 2] },
];

const frequencies = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
const gains = computed(() => player.equalizerGains);
const selectedImpulseResponse = computed(() => settingStore.getEffectiveSelectedImpulseResponse());
const impulseResponseActive = computed(
  () =>
    settingStore.getEffectiveImpulseResponseEnabled() &&
    !!selectedImpulseResponse.value &&
    player.getSpatialAudioEffectSupport(selectedImpulseResponse.value).status === 'supported',
);
const providerConfigured = computed(
  () =>
    settingStore.dspProviderEnabled &&
    !!(settingStore.dspProviderId?.trim() || settingStore.dspProviderPath?.trim()),
);
const impulseResponseSelectionKey = computed(() =>
  settingStore.getEffectiveImpulseResponseEnabled() && selectedImpulseResponse.value
    ? JSON.stringify([
        providerConfigured.value ? settingStore.dspProviderPath : '',
        providerConfigured.value ? settingStore.dspProviderId : '',
        selectedImpulseResponse.value.id,
      ])
    : null,
);
const lastSupportedImpulseResponseKey = ref<string | null>(null);
watch(
  [
    impulseResponseSelectionKey,
    () =>
      selectedImpulseResponse.value
        ? player.getSpatialAudioEffectSupport(selectedImpulseResponse.value).status
        : null,
  ],
  ([selection, status]) => {
    if (status === 'supported') lastSupportedImpulseResponseKey.value = selection;
    else if (status !== 'checking' || selection !== lastSupportedImpulseResponseKey.value)
      lastSupportedImpulseResponseKey.value = null;
  },
  { immediate: true, flush: 'sync' },
);
// Keep the existing selection visible while this engine rechecks an output mode.
// Playback and action availability still use the live capability result.
const impulseResponseSelected = computed(
  () =>
    impulseResponseSelectionKey.value !== null &&
    impulseResponseSelectionKey.value === lastSupportedImpulseResponseKey.value,
);
const builtinAudioEngineActive = computed(
  () => !providerConfigured.value && !player.playbackDiagnostics.graph?.providerPath,
);
const basicDspConvolutionActive = computed(() => {
  const file = selectedImpulseResponse.value;
  if (!impulseResponseActive.value || !file?.impulseResponsePath) return false;
  return builtinAudioEngineActive.value;
});
const convolutionMixPreview = ref<number | null>(null);
const convolutionMixPercent = computed(() => {
  const file = selectedImpulseResponse.value;
  if (!file) return DEFAULT_BASIC_DSP_CONVOLUTION_MIX * 100;
  return (
    convolutionMixPreview.value ?? Math.round(settingStore.getImpulseResponseMix(file.id) * 100)
  );
});
watch(
  () => selectedImpulseResponse.value?.id,
  () => {
    convolutionMixPreview.value = null;
  },
);
const previewConvolutionMix = (value: number) => {
  convolutionMixPreview.value = Math.min(100, Math.max(0, value));
};
const commitConvolutionMix = (value: number) => {
  const file = selectedImpulseResponse.value;
  if (!file || !basicDspConvolutionActive.value) return;
  settingStore.setImpulseResponseMix(file.id, value / 100);
  convolutionMixPreview.value = null;
};
const providerRuntimeState = computed<DspProviderRuntimeState | null>(() => {
  const value = player.playbackDiagnostics.graph?.providerStateJson;
  if (!value) return null;
  try {
    return JSON.parse(value) as DspProviderRuntimeState;
  } catch {
    return null;
  }
});
const parseProviderManifestJson = (value?: string | null): DspProviderManifest | null => {
  if (!value) return null;
  try {
    const manifest = JSON.parse(value) as DspProviderManifest;
    return typeof manifest === 'object' && manifest !== null ? manifest : null;
  } catch {
    return null;
  }
};
const installedProviderManifest = (provider: DspProviderRecord) =>
  parseProviderManifestJson(provider.manifestJson);
const installedProviderDisplayName = (provider: DspProviderRecord) =>
  installedProviderManifest(provider)?.displayName?.trim() || provider.providerId || '音效引擎';
const installedProviderSummary = (provider: DspProviderRecord) => {
  const manifest = installedProviderManifest(provider);
  const resources = manifest?.resources ?? [];
  const labels: string[] = [];
  if (
    resources.some(
      (resource) =>
        resource.kind.toLowerCase() === 'vpf' ||
        resource.extensions?.some((extension) => extension.toLowerCase() === '.vpf'),
    )
  ) {
    labels.push('支持 VPF');
  }
  if (manifest?.presets?.length) labels.push(`${manifest.presets.length} 个预设`);
  if (provider.maxChannels > 0) labels.push(`最高 ${provider.maxChannels} 声道`);
  return labels;
};
const refreshInstalledProviders = async () => {
  if (
    installedProvidersLoading.value ||
    typeof window === 'undefined' ||
    !window.electron?.player?.listDspProviders
  ) {
    return;
  }
  installedProvidersLoading.value = true;
  installedProvidersError.value = '';
  try {
    installedProviders.value = await window.electron.player.listDspProviders();
  } catch (error) {
    installedProvidersError.value =
      error instanceof Error ? error.message : '读取已安装音效引擎失败';
  } finally {
    installedProvidersLoading.value = false;
    installedProvidersLoaded.value = true;
  }
};
const activateInstalledProvider = async (provider: DspProviderRecord) => {
  if (activatingProviderId.value) return;
  const mode = settingStore.dspProviderMode === 'headphone' ? 'headphone' : 'speaker';
  activatingProviderId.value = provider.providerId;
  installedProvidersError.value = '';
  try {
    await window.electron.player.setAudioEffect({
      providerPath: provider.path,
      providerMode: mode,
    });
    settingStore.configureDspProvider(provider, mode);
    const graph = await window.electron.player.getAudioGraph();
    player.playbackDiagnostics.graph = graph ? { ...graph, updatedAt: Date.now() } : null;
  } catch (error) {
    installedProvidersError.value =
      error instanceof Error
        ? error.message
        : `无法开启“${installedProviderDisplayName(provider)}”`;
  } finally {
    activatingProviderId.value = '';
  }
};
// Native graph rebuilds temporarily clear the runtime descriptor. Retain only
// presentation metadata for this configured engine, never its runtime state.
const providerPresentationKey = computed(() =>
  providerConfigured.value
    ? JSON.stringify([settingStore.dspProviderId, settingStore.dspProviderPath])
    : '',
);
const liveProviderPresentation = computed(() => {
  const graph = player.playbackDiagnostics.graph;
  const inspection = player.dspProviderInspection;
  const graphMatches = graph?.providerPath === settingStore.dspProviderPath;
  const inspectionMatches = inspection?.path === settingStore.dspProviderPath;
  if (graphMatches && graph?.providerId) {
    return {
      id: graph.providerId,
      version: graph.providerVersion || '',
      manifest: parseProviderManifestJson(graph.providerManifestJson),
    };
  }
  if (inspectionMatches && inspection?.status === 'ready' && inspection.info) {
    return {
      id: inspection.info.providerId,
      version: inspection.info.providerVersion || '',
      manifest: parseProviderManifestJson(inspection.info.manifestJson),
    };
  }
  return null;
});
const providerInspectionFailed = computed(
  () =>
    providerConfigured.value &&
    !liveProviderPresentation.value &&
    player.dspProviderInspection?.path === settingStore.dspProviderPath &&
    player.dspProviderInspection?.status === 'failed',
);
const providerPresentation = shallowRef<NonNullable<typeof liveProviderPresentation.value> | null>(
  null,
);
watch(
  [providerPresentationKey, liveProviderPresentation, providerInspectionFailed],
  ([key, live, failed], previous) => {
    if (!key || key !== previous?.[0] || failed) providerPresentation.value = null;
    if (key && live) providerPresentation.value = live;
  },
  { immediate: true, flush: 'sync' },
);
const providerManifest = computed(() => providerPresentation.value?.manifest ?? null);
const providerControls = computed<DspProviderControl[]>(() =>
  configurablePresetControls(providerManifest.value, editingProviderPresetId.value),
);
const providerPresets = computed(() => providerManifest.value?.presets ?? []);
// The active graph's format is not an engine capability boundary. Selecting a
// preset may rebuild the graph at one of the preset's declared sample rates.
const providerPresetDescription = (preset: DspProviderPreset) =>
  preset.description !== preset.label ? preset.description : undefined;
const providerDisplayName = computed(
  () =>
    providerManifest.value?.displayName?.trim() ||
    providerPresentation.value?.id ||
    '第三方音效引擎',
);
const providerVersion = computed(() => providerPresentation.value?.version || '');
const providerChecking = computed(
  () => providerConfigured.value && !providerPresentation.value && !providerInspectionFailed.value,
);
const activeProviderMode = computed(() => settingStore.dspProviderMode);
const providerVpfSupport = computed<'supported' | 'unsupported' | 'unknown'>(() => {
  const resources = providerManifest.value?.resources;
  if (!resources) return 'unknown';
  return resources.some(
    (resource) =>
      resource.kind.toLowerCase() === 'vpf' ||
      resource.extensions?.some((extension) => extension.toLowerCase() === '.vpf'),
  )
    ? 'supported'
    : 'unsupported';
});
const providerResourceSummary = computed(() => {
  const resources = providerManifest.value?.resources;
  if (!resources) return [];
  return resources.map((resource) => ({
    kind: resource.kind,
    extensions: resource.extensions?.join(', ') || '任意扩展名',
  }));
});
const effectiveProviderPresetJson = computed(() => settingStore.dspProviderPresetJson.trim());
const activeProviderPresetId = computed(
  () => parseDspPreset(effectiveProviderPresetJson.value).presetId,
);
const editingProviderPreset = computed(() =>
  providerPresets.value.find((p) => p.id === editingProviderPresetId.value),
);
const providerEngineId = computed(
  () =>
    (player.playbackDiagnostics.graph?.providerId ??
      player.dspProviderInspection?.info?.providerId ??
      settingStore.dspProviderId) ||
    '',
);
const editingProviderPresetActive = computed(
  () =>
    !impulseResponseActive.value &&
    !!editingProviderPresetId.value &&
    editingProviderPresetId.value === activeProviderPresetId.value,
);
const editingProviderPresetJson = computed(() =>
  editingProviderPresetActive.value
    ? effectiveProviderPresetJson.value
    : settingStore.getDspProviderPreset(providerEngineId.value, editingProviderPresetId.value),
);
const providerValues = ref<DspControlValues>({});
watch(
  [
    editingProviderPresetJson,
    editingProviderPresetId,
    providerSettingsOpen,
    () => JSON.stringify(providerControls.value),
    providerEngineId,
    activeProviderMode,
  ],
  () => {
    providerValues.value = presetControlValues(
      providerControls.value,
      editingProviderPresetJson.value,
    );
  },
  { immediate: true },
);
const providerRuntimeCurrent = computed(
  () =>
    editingProviderPresetActive.value &&
    runtimeMatchesPreset(providerRuntimeState.value, editingProviderPresetId.value) &&
    (settingStore.dspProviderId
      ? player.playbackDiagnostics.graph?.providerId === settingStore.dspProviderId
      : player.playbackDiagnostics.graph?.providerPath === settingStore.dspProviderPath) &&
    player.playbackDiagnostics.graph?.providerMode === activeProviderMode.value &&
    player.playbackDiagnostics.graph?.providerPresetJson === effectiveProviderPresetJson.value,
);
const visibleProviderControls = computed(() =>
  providerControls.value.filter((c) => controlVisible(c, providerValues.value)),
);
const providerSettingsApplied = computed(
  () =>
    providerRuntimeCurrent.value &&
    providerControls.value.every(
      (c) =>
        c.ownership === 'host' ||
        c.ownership === 'disabled' ||
        JSON.stringify(providerRuntimeState.value?.controls?.[c.id]?.value) ===
          JSON.stringify(providerValues.value[c.id]?.value),
    ),
);
const providerControlLabel = (control: DspProviderControl) => {
  const value = providerControlValue(control);
  return (
    control.options?.find((o) => JSON.stringify(o.value) === JSON.stringify(value))?.label ??
    (typeof value === 'boolean' ? (value ? '开启' : '关闭') : String(value))
  );
};
const providerEffectActive = computed(
  () =>
    activeProviderPresetId.value.length > 0 || effectiveProviderPresetJson.value.trim().length > 0,
);
const providerControlValue = (control: DspProviderControl): DspJsonValue =>
  providerValues.value[control.id]?.value ?? controlDefault(control);
const providerControlDisabled = (control: DspProviderControl) =>
  !providerSettingsOpen.value ||
  control.ownership === 'disabled' ||
  control.ownership === 'host' ||
  (providerRuntimeCurrent.value &&
    ['disabled', 'host'].includes(
      providerRuntimeState.value?.controls?.[control.id]?.ownership ?? '',
    ));
const providerBooleanLabel = (control: DspProviderControl, value: boolean) =>
  control.options?.find((option) => option.value === value)?.label ?? (value ? '开启' : '关闭');
const providerBooleanDisabled = (control: DspProviderControl) => {
  if (providerControlDisabled(control)) return true;
  const target = providerControlValue(control) !== true;
  if (!control.options?.length) return false;
  const targetOption = control.options.find((option) => option.value === target);
  return !targetOption || targetOption.disabled === true;
};
const setProviderMode = (mode: 'headphone' | 'speaker') => {
  if (!player.playbackDiagnostics.graph?.providerPath || activeProviderMode.value === mode) return;
  const id = activeProviderPresetId.value;
  settingStore.rememberDspProviderPreset(providerEngineId.value);
  settingStore.$patch(() => {
    settingStore.setDspProviderMode(mode);
    if (id)
      settingStore.setDspProviderPreset(
        makeDspPresetJson(
          id,
          presetControls(providerManifest.value, id),
          settingStore.getDspProviderPreset(providerEngineId.value, id),
        ),
        providerEngineId.value,
      );
  });
};
const previewProviderControl = (control: DspProviderControl, value: DspJsonValue) => {
  if (!providerControlDisabled(control) && validControlValue(control, value)) {
    providerValues.value = { ...providerValues.value, [control.id]: { value } };
  }
};
const setProviderControl = (control: DspProviderControl, value: DspJsonValue) => {
  if (
    providerControlDisabled(control) ||
    !player.playbackDiagnostics.graph?.providerPath ||
    !editingProviderPresetId.value ||
    !validControlValue(control, value)
  ) {
    return;
  }
  previewProviderControl(control, value);
  const presetJson = makeDspPresetJson(
    editingProviderPresetId.value,
    presetControls(providerManifest.value, editingProviderPresetId.value),
    JSON.stringify({
      presetId: editingProviderPresetId.value,
      controls: {
        ...parseDspPreset(editingProviderPresetJson.value).controls,
        ...providerValues.value,
      },
    }),
  );
  if (presetJson !== editingProviderPresetJson.value)
    settingStore.saveDspProviderPresetSettings(presetJson, providerEngineId.value);
};
const providerSelectOptions = (control: DspProviderControl) =>
  (control.options ?? []).map((option) => ({
    label: option.label,
    value: JSON.stringify(option.value),
    ...(option.disabled ? { disabled: true } : {}),
  }));
const setProviderSelect = (
  control: DspProviderControl,
  value: string | number | (string | number)[],
) => {
  const option = control.options?.find(
    (item) => !item.disabled && JSON.stringify(item.value) === value,
  );
  if (option) setProviderControl(control, option.value);
};
const resetProviderControls = () => {
  if (!editingProviderPresetId.value || !providerSettingsOpen.value) return;
  const json = makeDspPresetJson(
    editingProviderPresetId.value,
    presetControls(providerManifest.value, editingProviderPresetId.value),
  );
  providerValues.value = presetControlValues(providerControls.value, json);
  if (json !== editingProviderPresetJson.value)
    settingStore.saveDspProviderPresetSettings(json, providerEngineId.value);
};
const openProviderSettings = async (presetId: string, event: MouseEvent) => {
  if (!configurablePresetControls(providerManifest.value, presetId).length) return;
  providerSettingsTrigger = event.currentTarget as HTMLElement | null;
  editingProviderPresetId.value = presetId;
  providerSettingsOpen.value = true;
  await nextTick();
  providerSettingsPanel.value?.focus({ preventScroll: true });
};
const closeProviderSettings = async () => {
  providerSettingsOpen.value = false;
  await nextTick();
  if (effectPopoverOpen.value) providerSettingsTrigger?.focus({ preventScroll: true });
};
watch(
  effectPopoverOpen,
  (open) => {
    if (!open) providerSettingsOpen.value = false;
    else void refreshInstalledProviders();
  },
  { immediate: true },
);
// An open editor must never write into a newly loaded engine or output-mode bank.
watch(
  [
    providerEngineId,
    () => settingStore.dspProviderId,
    () => settingStore.dspProviderPath,
    activeProviderMode,
  ],
  () => {
    providerSettingsOpen.value = false;
  },
);
watch(providerControls, (controls) => {
  if (!controls.length) providerSettingsOpen.value = false;
});
const setProviderPreset = (presetId: string) => {
  // A rejected downloaded resource can temporarily leave the runtime graph
  // without a Provider descriptor. The configured and inspected engine is
  // still a valid target and must remain selectable for recovery.
  if (!providerConfigured.value || providerInspectionFailed.value) return;
  const preset = providerPresets.value.find((item) => item.id === presetId);
  if (!preset) return;
  if (
    !settingStore.artistAutoEffectOverrideId &&
    !impulseResponseActive.value &&
    providerEffectActive.value &&
    activeProviderPresetId.value === presetId
  ) {
    return;
  }
  settingStore.rememberDspProviderPreset(providerEngineId.value);
  settingStore.selectDspProviderPreset(
    makeDspPresetJson(
      presetId,
      presetControls(providerManifest.value, presetId),
      settingStore.getDspProviderPreset(providerEngineId.value, presetId),
    ),
    providerEngineId.value,
  );
};
const providerEqLocked = computed(() => {
  // A Provider owns the complete DSP graph. The Host keeps the user's EQ
  // values for later, but DspChain deliberately bypasses Host EQ while the
  // Provider is active so preset-owned EQ is never applied twice.
  return providerConfigured.value || !!player.playbackDiagnostics.graph?.providerPath;
});
const isAudioEffectOptionActive = (effect: AudioEffectValue) =>
  isResolvedCloudSource.value ? effect === 'none' : player.audioEffect === effect;

// 节流 EQ 更新，防止高频 IPC 调用导致音频卡顿
const throttledSetEq = useThrottleFn((newGains: number[]) => {
  player.setEq(newGains);
}, 100);

const updateGain = (index: number, value: number[] | undefined) => {
  if (!value || providerEqLocked.value) return;
  const newGains = [...gains.value];
  newGains[index] = value[0];
  // 立即更新 UI 状态
  player.equalizerGains = newGains;
  // 节流更新后端
  throttledSetEq(newGains);
};

const applyEqPreset = (presetGains: number[]) => {
  if (providerEqLocked.value) return;
  player.setEq([...presetGains]);
};

const isPresetActive = (presetGains: number[]) => {
  return gains.value.every((g, i) => Math.abs(g - presetGains[i]) < 0.1);
};

const resetGains = () => {
  if (providerEqLocked.value) return;
  player.setEq([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
};

const resetImpulseResponse = () => {
  // A pending saved selection can also be canceled before capability discovery
  // completes; checking must not make the original-sound button a no-op.
  // 自动覆盖生效期间底层也可能是原声，必须按 effective 判断以保证手动点原声能结束套用。
  if (!settingStore.getEffectiveImpulseResponseEnabled() && !providerEffectActive.value) return;
  settingStore.rememberDspProviderPreset(providerEngineId.value);
  settingStore.selectOriginalSpatialAudio();
};

const selectImpulseResponse = (id: string) => {
  player.selectSpatialAudioEffect(id);
};
const setArtistEffectAutoSwitch = (enabled: boolean) => {
  settingStore.artistEffectAutoSwitchEnabled = Boolean(enabled);
};
const impulseResponseSupport = (file: SpatialAudioEffectEntry) =>
  player.getSpatialAudioEffectSupport(file);

const myEffectSources = [
  { id: 'local', label: '本地导入' },
  { id: 'artist', label: '歌手音效' },
  { id: 'headphone', label: '耳机音效' },
  { id: 'market', label: '音效市场' },
] as const;
type MyEffectSource = (typeof myEffectSources)[number]['id'];
const getMyEffectSource = (file: SpatialAudioEffectEntry): MyEffectSource => {
  if (file.kind === 'imported-ir') return 'local';
  return file.source === 'artist' || file.source === 'headphone' ? file.source : 'market';
};
const getMyEffectSourceLabel = (source: MyEffectSource) =>
  myEffectSources.find((item) => item.id === source)?.label ?? '我的音效';
const activeMyEffectSourceId = computed<MyEffectSource | null>(() =>
  impulseResponseSelected.value && selectedImpulseResponse.value
    ? getMyEffectSource(selectedImpulseResponse.value)
    : null,
);
const myEffectLibraryContainsActive = computed(() => activeMyEffectSourceId.value !== null);
const engineLibraryContainsActive = computed(
  () => !impulseResponseSelected.value && providerEffectActive.value,
);
const spatialEffectActive = computed(
  () => myEffectLibraryContainsActive.value || engineLibraryContainsActive.value,
);
const isMyEffectSourceActive = (source: MyEffectSource) => activeMyEffectSourceId.value === source;

const currentPlaybackEffectSelection = computed(() => {
  if (impulseResponseSelected.value && selectedImpulseResponse.value) {
    const effect = selectedImpulseResponse.value;
    const type = effect.kind === 'imported-ir' ? '本地音效' : '在线音效';
    const source = getMyEffectSource(effect);
    return {
      active: true,
      name: getImpulseResponseDisplayName(effect.name),
      type,
      location: `我的音效 · ${getMyEffectSourceLabel(source)}`,
      detail: `${settingStore.artistAutoEffectOverrideId ? '歌手自动启用 · ' : ''}${
        providerConfigured.value || player.playbackDiagnostics.graph?.providerId
          ? `由 ${providerDisplayName.value} 处理`
          : '由内置音效引擎处理'
      }`,
    };
  }

  const presetId = activeProviderPresetId.value;
  const preset = providerPresets.value.find((item) => item.id === presetId);
  if (presetId && preset) {
    return {
      active: true,
      name: preset.label,
      type: '引擎预设',
      location: '引擎预设',
      detail: providerDisplayName.value,
    };
  }

  if (providerEffectActive.value) {
    return {
      active: true,
      name: '自定义调节',
      type: '引擎音效',
      location: '引擎预设',
      detail: providerDisplayName.value,
    };
  }

  return {
    active: false,
    name: '原声',
    type: '原声',
    location: '',
    detail: player.playbackDiagnostics.graph?.providerId
      ? `${providerDisplayName.value} 已就绪`
      : '内置音效引擎',
  };
});

const getImpulseResponseDisplayName = (name: string) => normalizeAudioEffectName(name);

const initialSelectedEffect = settingStore.getSelectedImpulseResponse();
const activeMyEffectSource = ref<string>(
  initialSelectedEffect ? getMyEffectSource(initialSelectedEffect) : 'local',
);
const myEffectGroups = computed(() =>
  myEffectSources.map((group) => ({
    ...group,
    files: settingStore.impulseResponseFiles.filter((file) => getMyEffectSource(file) === group.id),
  })),
);

const plaza = useAudioEffectPlaza();
const selectTab = (tab: EffectTab) => {
  providerSettingsOpen.value = false;
  activeTab.value = tab;
  if (tab === 'plaza') plaza.ensureLoaded();
};
const selectImpulseResponseLibraryTab = (tab: ImpulseResponseLibraryTab) => {
  activeImpulseResponseLibraryTab.value = tab;
};
const showCurrentSpatialEffect = () => {
  providerSettingsOpen.value = false;
  activeTab.value = 'irs';
  if (activeMyEffectSourceId.value) {
    activeImpulseResponseLibraryTab.value = 'mine';
    activeMyEffectSource.value = activeMyEffectSourceId.value;
  } else if (engineLibraryContainsActive.value) {
    activeImpulseResponseLibraryTab.value = 'engine';
  }
};
// Tab 自动定位只跟踪底层手动选择，忽略歌手自动覆盖的变化，避免自动切换抢走用户正在浏览的分类。
const manualSelectedImpulseResponse = computed(() => settingStore.getSelectedImpulseResponse());
const manualImpulseResponseActive = computed(
  () =>
    settingStore.impulseResponseEnabled &&
    !!manualSelectedImpulseResponse.value &&
    player.getSpatialAudioEffectSupport(manualSelectedImpulseResponse.value).status === 'supported',
);
const activeSpatialSelectionKey = computed(() => {
  // Track the saved selection, not transient capability checks during graph rebuilds.
  if (settingStore.impulseResponseEnabled && manualSelectedImpulseResponse.value)
    return `mine:${manualSelectedImpulseResponse.value.id}`;
  if (providerEffectActive.value) return `engine:${activeProviderPresetId.value || 'custom'}`;
  return 'original';
});
let lastLocatedSpatialSelection = 'original';
watch(
  [activeSpatialSelectionKey, manualImpulseResponseActive, providerEffectActive],
  ([selection, mineActive, engineActive]) => {
    if (selection === 'original') {
      lastLocatedSpatialSelection = selection;
    } else if (
      (selection.startsWith('mine:') ? mineActive : engineActive) &&
      selection !== lastLocatedSpatialSelection
    ) {
      lastLocatedSpatialSelection = selection;
      showCurrentSpatialEffect();
    }
  },
  { immediate: true },
);
const openMyEffectPlaza = (source: MyEffectSource) => {
  if (source === 'local') return;
  plaza.selectCategory(source);
  selectTab('plaza');
};
</script>

<template>
  <Popover
    :show-arrow="false"
    v-model:open="effectPopoverOpen"
    trigger="click"
    :side="side"
    align="center"
    :side-offset="8"
    content-class="effect-popover"
  >
    <template #trigger>
      <Button
        variant="unstyled"
        size="none"
        type="button"
        class="playback-action relative p-2 transition-all hover:scale-110 active:scale-90"
        tooltip="音效与均衡器"
        aria-label="音效与均衡器"
      >
        <span class="inline-flex w-5 h-5 items-center justify-center">
          <Icon :icon="iconSlidersHorizontal" width="20" height="20" />
        </span>
        <Badge
          v-if="currentTrack && settingStore.showAudioEffectBadge && audioEffectButtonBadge"
          :count="audioEffectButtonBadge"
          tone="accent"
          placement="floating"
          class="playerbar-action-badge"
        />
      </Button>
    </template>

    <div class="effect-layout">
      <!-- 左侧 Tab 切换 -->
      <div class="effect-sidebar">
        <button
          class="sidebar-item"
          :class="{ 'is-active': activeTab === 'effect' }"
          @click="selectTab('effect')"
        >
          歌曲音效
        </button>
        <button
          class="sidebar-item"
          :class="{ 'is-active': activeTab === 'eq' }"
          @click="selectTab('eq')"
        >
          均衡器
        </button>
        <button
          v-tooltip="spatialEffectActive ? '当前正在使用空间音效' : undefined"
          class="sidebar-item"
          :class="{
            'is-active': activeTab === 'irs',
            'contains-active': spatialEffectActive,
          }"
          :aria-label="spatialEffectActive ? '当前正在使用空间音效' : undefined"
          @click="selectTab('irs')"
        >
          <span>音效</span>
          <span v-if="spatialEffectActive" class="sidebar-current-dot" aria-hidden="true"></span>
        </button>
        <button
          type="button"
          class="sidebar-item"
          :class="{ 'is-active': activeTab === 'plaza' }"
          @click="selectTab('plaza')"
        >
          音效广场
        </button>
      </div>

      <!-- 右侧主内容 -->
      <div v-show="!providerSettingsOpen" class="effect-main">
        <EffectPlaza v-if="activeTab === 'plaza'" :plaza="plaza" />
        <!-- 音效面板 -->
        <div v-if="activeTab === 'effect'" class="panel-content">
          <div class="panel-header">
            <span class="panel-title">歌曲音效</span>
            <div v-if="player.audioEffectApplying" class="song-effect-pending" role="status">
              <span class="song-effect-spinner" aria-hidden="true"></span>
              <span>正在切换音效…</span>
            </div>
          </div>
          <div v-if="isResolvedCloudSource" class="panel-hint">当前使用云盘文件播放</div>
          <Scrollbar class="panel-scroll">
            <section class="stem-mix-card" :class="{ 'is-enabled': stemMixingEnabled }">
              <div class="stem-mix-heading">
                <div class="stem-mix-copy">
                  <strong>伴唱</strong>
                  <small>同时加载人声、原声与伴奏，滑杆无级调节混音比例</small>
                </div>
                <Switch
                  :model-value="stemMixingEnabled"
                  :disabled="stemMixSwitchDisabled"
                  aria-label="伴唱混音"
                  @update:model-value="toggleStemMixing"
                />
              </div>
              <div class="stem-mix-control" :class="{ 'is-disabled': !stemMixingEnabled }">
                <Slider
                  class="stem-mix-slider"
                  :model-value="displayedStemBalance"
                  :min="-1"
                  :max="1"
                  :step="0.01"
                  :disabled="stemMixSliderDisabled"
                  aria-label="伴唱混音比例"
                  :aria-valuetext="stemBalanceLabel"
                  @update:model-value="previewStemBalance"
                  @value-commit="commitStemBalance"
                />
                <div class="stem-mix-labels" aria-hidden="true">
                  <span :class="{ 'is-active': displayedStemBalance < -0.005 }">人声</span>
                  <span :class="{ 'is-active': Math.abs(displayedStemBalance) <= 0.005 }"
                    >原声</span
                  >
                  <span :class="{ 'is-active': displayedStemBalance > 0.005 }">伴奏</span>
                </div>
              </div>
            </section>
            <div class="effect-preset-grid" :aria-busy="player.audioEffectApplying">
              <Button
                v-for="option in audioEffectOptions"
                :key="option.value"
                type="button"
                size="none"
                :variant="
                  isAudioEffectOptionActive(option.value) ? 'soft-primary' : 'soft-secondary'
                "
                class="effect-preset-button"
                :aria-pressed="isAudioEffectOptionActive(option.value)"
                :title="isAudioEffectOptionActive(option.value) ? '再次点击恢复原声' : option.label"
                :disabled="effectPresetDisabled"
                @click="selectAudioEffectPreset(option.value)"
              >
                <span class="effect-preset-label">{{ option.label }}</span>
              </Button>
            </div>
            <div
              v-if="!player.audioEffectApplying && player.audioEffectError"
              class="song-effect-feedback"
              role="status"
            >
              <span class="song-effect-feedback-title">所选音效暂未生效</span>
              <p>{{ player.audioEffectError }}</p>
            </div>
          </Scrollbar>
        </div>

        <!-- 均衡器面板 -->
        <div v-if="activeTab === 'eq'" class="panel-content">
          <div class="panel-header">
            <span class="panel-title">自定义调节</span>
            <Button
              variant="secondary"
              size="compact"
              :disabled="providerEqLocked"
              @click="resetGains"
            >
              重置
            </Button>
          </div>

          <div v-if="providerEqLocked" class="panel-hint eq-bypass-hint">
            当前由音效引擎自动处理
          </div>

          <div class="eq-container" :class="{ 'is-disabled': providerEqLocked }">
            <div class="eq-bands">
              <div v-for="(gain, index) in gains" :key="index" class="eq-band">
                <SliderRoot
                  :model-value="[gain]"
                  :min="-12"
                  :max="12"
                  :step="0.1"
                  :disabled="providerEqLocked"
                  orientation="vertical"
                  class="eq-slider echo-slider"
                  @update:model-value="(val) => updateGain(index, val)"
                >
                  <SliderTrack class="echo-slider-track">
                    <SliderRange class="echo-slider-range" />
                  </SliderTrack>
                  <SliderThumb
                    class="echo-slider-thumb"
                    :aria-label="`${frequencies[index]} 均衡增益`"
                    :aria-valuetext="`${gain.toFixed(1)} dB`"
                  />
                </SliderRoot>
                <span class="eq-freq">{{ frequencies[index] }}</span>
              </div>
            </div>

            <div class="h-px shrink-0 bg-current opacity-5 my-3"></div>

            <div class="effect-preset-grid eq-preset-grid">
              <Button
                v-for="preset in eqPresets"
                :key="preset.name"
                type="button"
                size="none"
                :variant="isPresetActive(preset.gains) ? 'soft-primary' : 'soft-secondary'"
                class="effect-preset-button"
                :aria-pressed="isPresetActive(preset.gains)"
                :disabled="providerEqLocked"
                @click="applyEqPreset(preset.gains)"
              >
                <span class="effect-preset-label">{{ preset.name }}</span>
              </Button>
            </div>
          </div>
        </div>

        <!-- IR 面板 -->
        <div v-if="activeTab === 'irs'" class="panel-content irs-panel-content">
          <div class="panel-header irs-panel-header">
            <span class="panel-title">音效</span>
          </div>

          <div
            class="current-spatial-effect"
            :class="{ 'is-active': currentPlaybackEffectSelection.active }"
          >
            <div class="current-spatial-effect-copy">
              <button
                v-tooltip="`定位到${currentPlaybackEffectSelection.location}`"
                v-if="currentPlaybackEffectSelection.active"
                type="button"
                class="current-effect-location"
                :aria-label="`定位到${currentPlaybackEffectSelection.location}`"
                @click="showCurrentSpatialEffect"
              >
                <span>{{ currentPlaybackEffectSelection.name }}</span>
              </button>
              <strong v-else>{{ currentPlaybackEffectSelection.name }}</strong>
              <small>{{ currentPlaybackEffectSelection.detail }}</small>
            </div>
            <div class="current-spatial-effect-actions">
              <button
                v-tooltip="
                  currentPlaybackEffectSelection.active
                    ? '切换为原声；保留均衡器设置'
                    : '当前为原声'
                "
                type="button"
                class="original-effect-button app-focus-ring-soft echo-button-sized echo-button-standard"
                :class="[
                  !currentPlaybackEffectSelection.active
                    ? 'soft-accent-action'
                    : 'soft-neutral-action',
                  { 'is-active': !currentPlaybackEffectSelection.active },
                ]"
                :aria-pressed="!currentPlaybackEffectSelection.active"
                :disabled="!currentPlaybackEffectSelection.active"
                :aria-label="
                  currentPlaybackEffectSelection.active
                    ? '切换为原声；保留均衡器设置'
                    : '当前为原声'
                "
                @click="resetImpulseResponse"
              >
                <span>原声</span>
              </button>
            </div>
          </div>

          <section v-if="builtinAudioEngineActive" class="basic-dsp-mix-control">
            <div class="basic-dsp-mix-heading">
              <span>
                <strong>音效强度</strong>
                <small>{{
                  basicDspConvolutionActive ? '原声与当前音效的混合比例' : '启用空间音效后可调节'
                }}</small>
              </span>
            </div>
            <Slider
              class="basic-dsp-mix-slider"
              :model-value="convolutionMixPercent"
              :min="0"
              :max="100"
              :step="1"
              show-value
              value-suffix="%"
              :disabled="!basicDspConvolutionActive"
              aria-label="音效强度"
              @update:model-value="previewConvolutionMix"
              @value-commit="commitConvolutionMix"
            />
            <div class="basic-dsp-mix-labels" aria-hidden="true">
              <span>原声</span>
              <span>完整音效</span>
            </div>
          </section>

          <div class="irs-library-nav">
            <CustomTabBar
              class="irs-library-tabs"
              size="sm"
              :tabs="['引擎预设', '我的音效']"
              :model-value="activeImpulseResponseLibraryTab === 'engine' ? 0 : 1"
              aria-label="音效库"
              @update:model-value="
                selectImpulseResponseLibraryTab($event === 0 ? 'engine' : 'mine')
              "
            >
              <template #tab="{ label, index }">
                <span>{{ label }}</span>
                <span
                  v-if="index === 0 ? engineLibraryContainsActive : myEffectLibraryContainsActive"
                  class="library-current-dot"
                  role="img"
                  :aria-label="`当前音效位于${label}`"
                ></span>
              </template>
            </CustomTabBar>
          </div>

          <TabsRoot
            v-if="activeImpulseResponseLibraryTab === 'mine'"
            v-model="activeMyEffectSource"
            class="my-effect-library"
          >
            <TabsList variant="equal" class="my-effect-source-tabs" aria-label="我的音效分类">
              <TabsTrigger
                v-for="group in myEffectGroups"
                :key="group.id"
                :value="group.id"
                class="my-effect-source-tab"
                :data-highlighted="isMyEffectSourceActive(group.id) || undefined"
              >
                <span class="my-effect-source-label badge-label">
                  <span>{{ group.label }}</span>
                  <span
                    v-if="isMyEffectSourceActive(group.id)"
                    class="my-effect-source-current"
                    role="img"
                    :aria-label="`当前音效位于${group.label}`"
                  ></span>
                  <Badge
                    :count="group.files.length"
                    :tone="
                      activeMyEffectSource === group.id || isMyEffectSourceActive(group.id)
                        ? 'accent'
                        : 'neutral'
                    "
                  />
                </span>
              </TabsTrigger>
            </TabsList>
            <TabsContent
              v-for="group in myEffectGroups"
              :key="group.id"
              :value="group.id"
              class="my-effect-tab-panel"
            >
              <div v-if="group.id === 'artist'" class="artist-auto-switch-row">
                <div class="artist-auto-switch-copy">
                  <span>歌手音效自动切换</span>
                  <small>匹配歌手自动启用（多歌手歌曲除外），离开或停止后恢复原音效</small>
                </div>
                <Switch
                  size="sm"
                  :model-value="settingStore.artistEffectAutoSwitchEnabled"
                  aria-label="歌手音效自动切换"
                  @update:model-value="setArtistEffectAutoSwitch"
                />
              </div>
              <Scrollbar
                class="panel-scroll irs-panel-scroll"
                :content-props="{ class: 'irs-scroll-wrap' }"
              >
                <div v-if="group.files.length" class="effect-preset-grid">
                  <Tooltip
                    v-for="file in group.files"
                    :key="file.id"
                    :content="getImpulseResponseDisplayName(file.name)"
                    :description="impulseResponseSupport(file).reason"
                    ><Button
                      type="button"
                      size="none"
                      :variant="
                        file.id === selectedImpulseResponse?.id && impulseResponseSelected
                          ? 'soft-primary'
                          : 'soft-secondary'
                      "
                      class="effect-preset-button irs-preset-item"
                      :aria-pressed="
                        file.id === selectedImpulseResponse?.id && impulseResponseSelected
                      "
                      :aria-label="
                        impulseResponseSupport(file).reason ||
                        getImpulseResponseDisplayName(file.name)
                      "
                      :disabled="impulseResponseSupport(file).status !== 'supported'"
                      @click="selectImpulseResponse(file.id)"
                    >
                      <span class="effect-preset-label irs-preset-label" data-tooltip-label>
                        {{ getImpulseResponseDisplayName(file.name) }}
                      </span>
                    </Button></Tooltip
                  >
                </div>
                <div v-else class="my-effect-empty">
                  <span>{{
                    group.id === 'local' ? '暂无本地导入音效' : '此分类暂无已下载音效'
                  }}</span>
                  <small v-if="group.id === 'local'">在「设置 → 音效管理」中导入音效文件</small>
                  <template v-else>
                    <small>前往音效广场，找到喜欢的音效</small>
                    <button
                      type="button"
                      class="soft-neutral-action echo-button-sized echo-button-standard"
                      @click="openMyEffectPlaza(group.id)"
                    >
                      去音效广场
                    </button>
                  </template>
                </div>
              </Scrollbar>
            </TabsContent>
          </TabsRoot>

          <Scrollbar
            v-else
            class="panel-scroll provider-panel-scroll"
            :content-props="{ class: 'provider-scroll-wrap' }"
          >
            <div v-if="providerChecking" class="provider-panel-empty">
              <strong>正在加载音效引擎</strong>
              <span>正在读取引擎能力和预设，请稍候</span>
            </div>
            <div v-else-if="providerInspectionFailed" class="provider-panel-empty">
              <strong>音效引擎信息读取失败</strong>
              <span>请前往“设置 → 音效管理”检查或重新导入引擎</span>
            </div>
            <div v-else-if="providerConfigured" class="provider-panel-body">
              <section class="spatial-provider-card">
                <div class="provider-card-heading">
                  <span class="provider-card-copy">
                    <strong>{{ providerDisplayName }}</strong>
                    <small v-if="providerVersion"> v{{ providerVersion }} </small>
                  </span>
                  <span class="provider-status-dot">
                    {{ player.playbackDiagnostics.graph?.providerId ? '运行中' : '已就绪' }}
                  </span>
                </div>

                <div class="provider-mode-row">
                  <span>输出设备</span>
                  <CustomTabBar
                    class="spatial-provider-mode-tabs"
                    size="sm"
                    :tabs="['扬声器', '耳机']"
                    :model-value="activeProviderMode === 'speaker' ? 0 : 1"
                    role="radiogroup"
                    aria-label="输出设备"
                    @update:model-value="setProviderMode($event === 0 ? 'speaker' : 'headphone')"
                  />
                </div>

                <div class="provider-capabilities">
                  <span
                    class="provider-capability"
                    :class="{ 'is-supported': providerVpfSupport === 'supported' }"
                  >
                    VPF
                    {{
                      providerVpfSupport === 'supported'
                        ? '支持'
                        : providerVpfSupport === 'unsupported'
                          ? '不支持'
                          : '未声明'
                    }}
                  </span>
                  <span
                    v-tooltip="resource.extensions"
                    v-for="resource in providerResourceSummary"
                    :key="resource.kind"
                    class="provider-capability"
                  >
                    {{ resource.kind }}
                  </span>
                </div>
              </section>

              <section v-if="providerPresets.length > 0" class="provider-section">
                <div class="provider-section-heading">
                  <strong>引擎预设</strong>
                  <span>由当前音效引擎提供</span>
                </div>
                <div class="provider-preset-grid">
                  <div
                    v-for="preset in providerPresets"
                    :key="preset.id"
                    class="provider-preset-option soft-neutral-action"
                    :class="{
                      'soft-accent-action':
                        !impulseResponseSelected && activeProviderPresetId === preset.id,
                    }"
                  >
                    <Tooltip
                      :content="preset.label"
                      :description="providerPresetDescription(preset)"
                      ><button
                        type="button"
                        class="provider-preset-button soft-selection-trigger"
                        :aria-pressed="
                          !impulseResponseSelected && activeProviderPresetId === preset.id
                        "
                        :aria-label="preset.label"
                        @click="setProviderPreset(preset.id)"
                      >
                        <span class="provider-preset-label" data-tooltip-label>{{
                          preset.label
                        }}</span>
                        <Tag v-if="preset.recommendedDevice === 'headphone'" tone="accent"
                          >耳机</Tag
                        >
                      </button></Tooltip
                    >
                    <button
                      v-tooltip="`${preset.label}设置`"
                      v-if="configurablePresetControls(providerManifest, preset.id).length"
                      type="button"
                      class="action-icon provider-preset-settings echo-button-sized echo-button-icon"
                      :aria-label="`${preset.label}设置`"
                      :aria-controls="providerSettingsPanelId"
                      :aria-expanded="providerSettingsOpen && editingProviderPresetId === preset.id"
                      @click.stop="openProviderSettings(preset.id, $event)"
                    >
                      <Icon :icon="iconSettings" width="15" height="15" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </section>

              <div v-if="providerPresets.length === 0" class="provider-empty-note">
                当前引擎没有声明额外预设。
              </div>
            </div>
            <div
              v-else-if="!installedProvidersLoaded || installedProvidersLoading"
              class="provider-panel-empty"
            >
              <strong>正在查找音效引擎</strong>
              <span>正在读取已安装的第三方音效引擎</span>
            </div>
            <div v-else-if="installedProviders.length" class="provider-panel-body">
              <section
                v-for="provider in installedProviders"
                :key="provider.providerId"
                class="spatial-provider-card installed-provider-card"
              >
                <div class="provider-card-heading">
                  <span class="provider-card-copy">
                    <strong>{{ installedProviderDisplayName(provider) }}</strong>
                    <small v-if="provider.providerVersion">v{{ provider.providerVersion }}</small>
                  </span>
                  <span class="provider-status-dot is-installed">已安装</span>
                </div>
                <p
                  v-if="installedProviderManifest(provider)?.description"
                  class="installed-provider-description"
                >
                  {{ installedProviderManifest(provider)?.description }}
                </p>
                <div v-if="installedProviderSummary(provider).length" class="provider-capabilities">
                  <span
                    v-for="summary in installedProviderSummary(provider)"
                    :key="summary"
                    class="provider-capability"
                  >
                    {{ summary }}
                  </span>
                </div>
                <div class="installed-provider-actions">
                  <Tooltip :content="provider.originalFileName"
                    ><span>{{ provider.originalFileName }}</span></Tooltip
                  >
                  <Button
                    variant="outline"
                    size="compact"
                    type="button"
                    :loading="activatingProviderId === provider.providerId"
                    :disabled="!!activatingProviderId"
                    @click="activateInstalledProvider(provider)"
                  >
                    开启
                  </Button>
                </div>
              </section>
              <p v-if="installedProvidersError" class="installed-provider-error" role="alert">
                {{ installedProvidersError }}
              </p>
            </div>
            <div v-else class="provider-panel-empty">
              <strong>{{
                installedProvidersError ? '音效引擎读取失败' : '尚未导入音效引擎'
              }}</strong>
              <span>{{
                installedProvidersError || '请前往“设置 → 音效管理”导入第三方音效引擎'
              }}</span>
            </div>
          </Scrollbar>
        </div>
      </div>
      <section
        v-if="providerSettingsOpen"
        :id="providerSettingsPanelId"
        ref="providerSettingsPanel"
        class="effect-main provider-settings-view"
        :aria-label="`${editingProviderPreset?.label || '音效'}设置`"
        tabindex="-1"
        @keydown.esc.stop.prevent="closeProviderSettings"
      >
        <div class="provider-settings-header">
          <button
            v-tooltip="'返回引擎预设'"
            type="button"
            class="action-icon provider-settings-back echo-button-sized echo-button-icon"
            aria-label="返回引擎预设"
            @click="closeProviderSettings"
          >
            <Icon :icon="iconArrowLeft" width="18" height="18" aria-hidden="true" />
          </button>
          <div class="provider-settings-heading">
            <strong>{{ editingProviderPreset?.label || '音效' }}设置</strong>
            <small
              >{{ providerDisplayName }} ·
              {{ activeProviderMode === 'headphone' ? '耳机' : '扬声器' }}</small
            >
          </div>
          <Button variant="secondary" size="compact" @click="resetProviderControls"
            >恢复默认</Button
          >
        </div>
        <Scrollbar class="panel-scroll provider-settings-scroll">
          <section class="provider-settings-panel">
            <p class="provider-settings-note" role="status">
              {{
                editingProviderPresetActive
                  ? providerSettingsApplied
                    ? '已应用 · 滑杆松手后生效'
                    : '等待应用 · 滑杆松手后生效'
                  : '参数自动保存，选用此音效时生效'
              }}
            </p>
            <div class="provider-controls">
              <div
                v-for="control in visibleProviderControls"
                :key="control.id"
                class="provider-control"
                :class="{ 'is-disabled': providerControlDisabled(control) }"
              >
                <label class="provider-control-label">
                  <span>{{ control.label || control.id }}</span>
                  <span class="provider-control-value">
                    {{ providerControlLabel(control) }}{{ control.unit || '' }}
                  </span>
                </label>
                <div
                  v-if="
                    control.type === 'number' && typeof providerControlValue(control) === 'number'
                  "
                  class="provider-number-control"
                >
                  <SliderRoot
                    :model-value="[providerControlValue(control) as number]"
                    :min="control.range?.min ?? 0"
                    :max="control.range?.max ?? 1"
                    :step="control.range?.step ?? 0.01"
                    :inverted="control.range?.inverted ?? false"
                    :disabled="providerControlDisabled(control)"
                    class="provider-slider echo-slider"
                    :aria-label="control.label || control.id"
                    @update:model-value="
                      (value) => previewProviderControl(control, value?.[0] ?? 0)
                    "
                    @value-commit="(value) => setProviderControl(control, value?.[0] ?? 0)"
                  >
                    <SliderTrack class="echo-slider-track">
                      <SliderRange class="echo-slider-range" />
                    </SliderTrack>
                    <SliderThumb
                      class="echo-slider-thumb"
                      :aria-label="control.label || control.id"
                      :aria-valuetext="`${providerControlLabel(control)}${control.unit || ''}`"
                    />
                  </SliderRoot>
                  <div
                    v-if="control.range?.minLabel || control.range?.maxLabel"
                    class="provider-slider-labels"
                    aria-hidden="true"
                  >
                    <span>{{
                      control.range.inverted ? control.range.maxLabel : control.range.minLabel
                    }}</span>
                    <span>{{
                      control.range.inverted ? control.range.minLabel : control.range.maxLabel
                    }}</span>
                  </div>
                </div>
                <div v-else-if="control.type === 'boolean'" class="provider-switch-control">
                  <span>{{ providerBooleanLabel(control, false) }}</span>
                  <Switch
                    :model-value="providerControlValue(control) === true"
                    :disabled="providerBooleanDisabled(control)"
                    :aria-label="control.label || control.id"
                    @update:model-value="(value) => setProviderControl(control, value)"
                  />
                  <span>{{ providerBooleanLabel(control, true) }}</span>
                </div>
                <Select
                  v-else-if="control.type === 'select'"
                  size="small"
                  :model-value="JSON.stringify(providerControlValue(control))"
                  :options="providerSelectOptions(control)"
                  :disabled="providerControlDisabled(control)"
                  class="provider-select"
                  :aria-label="control.label || control.id"
                  @update:model-value="(value) => setProviderSelect(control, value)"
                />
                <span v-else class="provider-value">
                  {{ JSON.stringify(providerControlValue(control)) }}
                </span>
                <small v-if="control.description" class="provider-settings-note">{{
                  control.description
                }}</small>
              </div>
            </div>
          </section>
        </Scrollbar>
      </section>
    </div>
  </Popover>
</template>

<style>
.provider-settings-note {
  display: block;
  margin: 6px 0 0;
  color: var(--color-text-secondary);
  font-size: 11px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.provider-settings-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 0 14px 14px;
}
.provider-settings-view {
  min-height: 0;
  outline: none;
}
.provider-settings-header {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 8px;
  padding: 12px 10px;
}
.provider-settings-back {
  --button-height: var(--control-height-small);
  display: inline-flex;
  flex: 0 0 var(--button-height);
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--color-text-main);
  cursor: pointer;
}
.provider-settings-back:hover {
  background: var(--row-hover-bg);
}
.provider-settings-back:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}
.provider-settings-heading {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 3px;
}
.provider-settings-heading strong,
.provider-settings-heading small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.provider-settings-heading strong {
  color: var(--color-text-main);
  font-size: 13px;
}
.provider-settings-heading small {
  color: var(--color-text-secondary);
  font-size: 10px;
}
.effect-popover.echo-popover-content {
  width: min(540px, calc(100vw - 24px));
  height: min(460px, calc(100dvh - 24px), var(--reka-popover-content-available-height, 460px));
  padding: 0;
  overflow: visible;
  border-color: var(--border-subtle);
  display: flex;
}

.spatial-provider-card {
  padding: 12px;
  border: 1px solid transparent;
  border-radius: var(--radius-card);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--color-primary) 11%, transparent),
    color-mix(in srgb, var(--color-primary) 3%, transparent)
  );
}

.provider-card-heading,
.provider-mode-row,
.provider-section-heading,
.provider-control-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.provider-card-heading {
  margin-bottom: 12px;
}

.provider-card-copy {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 6px;
}

.provider-card-copy strong {
  overflow: hidden;
  color: var(--color-text-main);
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.provider-card-copy small,
.provider-section-heading span {
  color: var(--color-text-secondary);
  font-size: 9px;
  font-weight: 600;
}

.provider-status-dot {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
  color: #22a06b;
  font-size: 9px;
  font-weight: 700;
}

.provider-status-dot::before {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: currentColor;
  box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 14%, transparent);
  content: '';
}

.provider-status-dot.is-installed {
  color: var(--color-text-secondary);
}

.installed-provider-description,
.installed-provider-actions > span,
.installed-provider-error {
  color: var(--color-text-secondary);
  font-size: 10px;
}

.installed-provider-card .provider-card-heading {
  margin-bottom: 0;
}

.installed-provider-description {
  margin: 10px 0 0;
  line-height: 1.5;
}

.installed-provider-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 12px;
}

.installed-provider-actions > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.installed-provider-error {
  margin: 0;
  color: var(--color-danger, #d14343);
  text-align: center;
}

.provider-mode-row {
  color: var(--color-text-secondary);
  font-size: 10px;
  font-weight: 700;
}

.spatial-provider-mode-tabs {
  --custom-tab-width: 160px;
}

.provider-capabilities {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 10px;
}

.provider-capability {
  max-width: 100%;
  overflow: hidden;
  padding: 3px 7px;
  border: 1px solid var(--control-border);
  border-radius: 9999px;
  background: color-mix(in srgb, var(--color-bg-elevated) 72%, transparent);
  color: var(--color-text-secondary);
  font-size: 8px;
  font-weight: 700;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.provider-capability.is-supported {
  border-color: color-mix(in srgb, #22a06b 35%, transparent);
  color: #22a06b;
}

.effect-popover.echo-popover-content > div:first-child {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  border-radius: inherit;
  overflow: hidden;
}

.effect-layout {
  display: flex;
  width: 100%;
  height: 100%;
}

/* 侧边栏 */
.effect-sidebar {
  width: 88px;
  box-sizing: border-box;
  flex: 0 0 88px;
  background: var(--control-muted-bg);
  display: flex;
  flex-direction: column;
  padding: 12px 6px;
  gap: 4px;
  border-right: 1px solid var(--border-subtle);
}

.sidebar-item {
  position: relative;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-item);
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-secondary);
  transition: all 0.2s;
  cursor: pointer;
  border: none;
  background: transparent;
}

.sidebar-item:hover {
  background: var(--row-hover-bg);
  color: var(--color-text-main);
}

.sidebar-item.is-active {
  opacity: 1;
  background: var(--color-primary);
  color: var(--color-on-primary);
}

.sidebar-current-dot {
  position: absolute;
  top: 50%;
  right: 8px;
  width: 5px;
  height: 5px;
  border-radius: 9999px;
  background: var(--color-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 14%, transparent);
  transform: translateY(-50%);
}

.sidebar-item.is-active .sidebar-current-dot {
  background: white;
  box-shadow: 0 0 0 3px rgb(255 255 255 / 18%);
}

/* 主面板 */
.effect-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  width: auto;
  min-width: 0;
  align-self: stretch;
}

.panel-content {
  min-height: 0;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  align-self: stretch;
}

.panel-header {
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  flex-shrink: 0;
}

.panel-title {
  font-size: 14px;
  font-weight: 700;
  color: var(--color-text-main);
}

.panel-hint {
  margin: -4px 16px 8px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--color-text-secondary);
}

.song-effect-feedback {
  margin: 4px 8px 12px;
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--control-bg);
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.song-effect-feedback-title {
  color: var(--color-text-main);
  font-weight: 500;
}

.song-effect-feedback p {
  margin: 3px 0 0;
}

.song-effect-pending {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: 12px;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.song-effect-spinner {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  border: 2px solid var(--border-subtle);
  border-top-color: var(--color-primary-text);
  border-radius: 50%;
  animation: song-effect-spin 0.8s linear infinite;
}

@keyframes song-effect-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .song-effect-spinner {
    animation: none;
  }
}

.panel-scroll {
  flex: 1;
  width: 100%;
  min-width: 0;
  align-self: stretch;
}

.irs-panel-content,
.irs-panel-scroll,
.effect-popover .irs-scroll-wrap,
.effect-popover .irs-scroll-wrap > .scrollbar-view {
  width: 100% !important;
  min-width: 0 !important;
  align-self: stretch !important;
  box-sizing: border-box;
}

.effect-popover .scroll-area,
.effect-popover .scrollbar-wrap,
.effect-popover .scrollbar-view {
  width: 100%;
  min-width: 0;
  align-self: stretch;
}

/* Preset grids retain their geometry; Button owns all action colors and states. */
.effect-preset-button {
  display: inline-flex;
  width: 100%;
  margin: 0;
  min-width: 0;
  min-height: 38px;
  padding: 8px 10px;
  border: 0;
  border-radius: var(--radius-control);
  align-items: center;
  justify-content: center;
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
}

.effect-preset-label {
  min-width: 0;
  flex: 1;
  text-align: center;
  overflow-wrap: anywhere;
}

.effect-preset-grid {
  display: grid;
  width: 100%;
  min-width: 0;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  padding: 8px;
  box-sizing: border-box;
}

.stem-mix-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 8px 8px 0;
  padding: 10px 12px 8px;
  box-sizing: border-box;
  border: 1px solid transparent;
  border-radius: var(--radius-card);
  background: var(--control-muted-bg);
  transition:
    background-color 0.2s,
    border-color 0.2s;
}

.stem-mix-card.is-enabled {
  border-color: color-mix(in srgb, var(--color-primary) 28%, transparent);
  background: color-mix(in srgb, var(--color-primary) 7%, var(--control-muted-bg));
}

.stem-mix-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.stem-mix-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.stem-mix-copy strong {
  color: var(--color-text-main);
  font-size: 13px;
  font-weight: 700;
}

.stem-mix-copy small {
  color: var(--color-text-secondary);
  font-size: 10px;
  line-height: 1.4;
}

.stem-mix-control {
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: opacity 0.2s;
}

.stem-mix-control.is-disabled {
  opacity: 0.5;
}

.stem-mix-slider {
  width: 100%;
}

.stem-mix-slider .echo-slider {
  --slider-thumb-size: 16px;
  width: 100%;
}

.stem-mix-slider .echo-slider-track {
  height: 10px;
  background: color-mix(in srgb, var(--color-text-main) 14%, transparent);
}

.stem-mix-slider .echo-slider-thumb {
  box-shadow:
    0 0 0 2px var(--color-primary),
    0 1px 4px rgb(0 0 0 / 24%);
}

.stem-mix-labels {
  display: flex;
  justify-content: space-between;
  padding: 0 2px;
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.4;
}

.stem-mix-labels .is-active {
  color: var(--color-primary-text);
  font-weight: 700;
}

.effect-preset-grid > .effect-preset-button {
  justify-self: stretch;
  align-self: stretch;
}

/* 均衡器特定样式 */
.eq-container {
  flex: 1;
  min-height: 0;
  padding: 8px 16px 16px;
  display: flex;
  flex-direction: column;
}

.eq-container.is-disabled .eq-bands {
  --slider-disabled-opacity: 1;
  opacity: 0.42;
}

.eq-bypass-hint {
  margin-top: -8px;
  color: var(--color-primary-text);
}

.eq-container.is-disabled .eq-slider {
  cursor: not-allowed;
}

.eq-bands {
  display: flex;
  justify-content: space-between;
  flex: 1;
  min-height: 0;
}

.eq-preset-grid {
  flex-shrink: 0;
  padding: 0;
}

.irs-panel-header {
  gap: 16px;
}

.original-effect-button {
  --button-height: 26px;
  --button-padding-x: 10px;
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  min-width: 46px;
  border-radius: var(--radius-control);
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
}

.original-effect-button.is-active {
  cursor: default;
}

.original-effect-button.is-active::after {
  height: 4px;
  position: absolute;
  top: 3px;
  right: 3px;
  width: 4px;
  border-radius: 50%;
  background: var(--color-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-primary) 14%, transparent);
  content: '';
}

.original-effect-button:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.current-spatial-effect {
  display: flex;
  width: auto;
  min-height: 59px;
  max-width: calc(100% - 20px);
  box-sizing: border-box;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: -2px 10px 8px;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-card);
  background: var(--control-muted-bg);
}

.current-spatial-effect.is-active {
  background: color-mix(in srgb, var(--color-primary) 7%, transparent);
}

.current-spatial-effect-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
}

.current-spatial-effect-copy strong {
  display: flex;
  min-height: 26px;
  align-items: center;
  overflow: hidden;
  color: var(--color-text-main);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.current-spatial-effect-copy small {
  max-width: 100%;
  overflow: hidden;
  color: var(--color-text-secondary);
  font-size: 9px;
  font-weight: 550;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.current-spatial-effect-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
}

.current-effect-location {
  display: inline-flex;
  max-width: 100%;
  height: 26px;
  align-items: center;
  padding: 0;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--color-primary-text);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}

.current-effect-location span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.current-effect-location:hover {
  color: color-mix(in srgb, var(--color-primary-text) 78%, var(--color-text-main));
}

.current-effect-location:focus-visible,
.original-effect-button:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.basic-dsp-mix-control {
  display: flex;
  width: auto;
  max-width: calc(100% - 20px);
  box-sizing: border-box;
  flex: 0 0 auto;
  flex-direction: column;
  gap: 5px;
  margin: 0 10px 8px;
  padding: 9px 10px 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-card);
  background: var(--control-muted-bg);
}

.basic-dsp-mix-heading > span {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.basic-dsp-mix-heading strong {
  color: var(--color-text-main);
  font-size: 11px;
}

.basic-dsp-mix-heading small,
.basic-dsp-mix-labels {
  color: var(--color-text-secondary);
  font-size: 9px;
}

.basic-dsp-mix-slider {
  width: 100%;
}

.basic-dsp-mix-labels {
  display: flex;
  justify-content: space-between;
  font-weight: 600;
}

.irs-preset-item {
  display: flex;
  width: 100%;
  min-width: 0;
  min-height: 42px;
}

.my-effect-library,
.my-effect-tab-panel {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.my-effect-tab-panel[data-state='inactive'] {
  display: none;
}

.artist-auto-switch-row {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 14px 10px;
}
.artist-auto-switch-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}
.artist-auto-switch-copy span {
  color: var(--color-text-main);
  font-size: 12px;
  font-weight: 600;
}
.artist-auto-switch-copy small {
  color: var(--color-text-secondary);
  font-size: 10px;
  line-height: 1.4;
}

.my-effect-source-tabs {
  --underline-tab-height: 34px;
  margin: 0 10px 3px;
}

.my-effect-source-label {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.my-effect-source-current,
.library-current-dot {
  flex: 0 0 auto;
  width: 5px;
  height: 5px;
  border-radius: 9999px;
  background: var(--color-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 14%, transparent);
}

.my-effect-empty button:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
  border-radius: var(--radius-control);
}

.my-effect-empty {
  display: flex;
  min-height: 140px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 16px;
  color: var(--color-text-secondary);
  text-align: center;
  font-size: 12px;
}

.my-effect-empty small {
  font-size: 10px;
}

.my-effect-empty button {
  --button-height: var(--control-height-small);
  --button-padding-x: 10px;
  margin-top: 3px;
  border-radius: var(--radius-control);
  font-size: 11px;
  cursor: pointer;
}

.irs-preset-label {
  display: -webkit-box;
  flex: 0 1 100%;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  font-size: 12px;
  line-height: 1.25;
  overflow-wrap: anywhere;
}

.irs-panel-empty {
  height: 170px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 700;
}

.irs-panel-empty small {
  font-size: 10px;
  font-weight: 500;
}

.irs-library-nav {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 10px 8px;
}

.irs-library-tabs {
  min-width: 0;
  flex: 1;
}

.provider-panel-scroll,
.effect-popover .provider-scroll-wrap,
.effect-popover .provider-scroll-wrap > .scrollbar-view {
  width: 100% !important;
  min-width: 0 !important;
  align-self: stretch !important;
  box-sizing: border-box;
}

.provider-panel-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 0 10px 12px;
}

.provider-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.provider-section-heading {
  padding: 0 2px;
}

.provider-section-heading strong {
  color: var(--color-text-main);
  font-size: 11px;
}

.provider-preset-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
}

.provider-preset-option {
  display: flex;
  min-width: 0;
  align-items: center;
  border: 0;
  border-radius: var(--radius-item);
}

.provider-preset-button {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 38px;
  align-items: center;
  gap: 6px;
  padding: 7px 9px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.provider-preset-button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.provider-preset-label {
  flex: 1;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 700;
}

.provider-preset-settings {
  --button-height: var(--control-height-small);
  display: inline-flex;
  flex: 0 0 var(--button-height);
  margin-right: 4px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.provider-preset-settings:hover {
  background: color-mix(in srgb, currentColor 12%, transparent);
}

.provider-preset-button:focus-visible,
.provider-preset-settings:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -3px;
}

.provider-settings-panel .provider-control {
  padding: 12px;
  gap: 12px;
}

.provider-settings-panel .provider-control-label {
  font-size: 13px;
}

.provider-settings-panel .provider-control-value,
.provider-settings-panel .provider-switch-control,
.provider-settings-panel .provider-select {
  font-size: 12px;
}

.provider-controls {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.provider-control {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
}

.provider-control.is-disabled {
  --slider-disabled-opacity: 1;
  opacity: 0.42;
}

.provider-control-label {
  color: var(--color-text-main);
  font-size: 10px;
  font-weight: 700;
}

.provider-control-value {
  color: var(--color-text-secondary);
  font-size: 9px;
  font-variant-numeric: tabular-nums;
}

.provider-slider {
  position: relative;
  display: flex;
  width: 100%;
  height: 24px;
  align-items: center;
  user-select: none;
  touch-action: none;
}

.provider-slider-labels {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  color: var(--color-text-secondary);
  font-size: 11px;
}

.provider-switch-control {
  display: inline-flex;
  width: fit-content;
  align-items: center;
  gap: 8px;
  color: var(--color-text-secondary);
  font-size: 10px;
  font-weight: 600;
}

.provider-select {
  width: 100%;
  min-width: 0;
}

.provider-value {
  min-height: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  background: var(--color-bg-elevated);
  color: var(--color-text-main);
  font-size: 10px;
}

.provider-value {
  display: flex;
  align-items: center;
  overflow-wrap: anywhere;
}

.provider-panel-empty {
  display: flex;
  min-height: 190px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 16px;
  color: var(--color-text-secondary);
  text-align: center;
}

.provider-panel-empty strong {
  color: var(--color-text-main);
  font-size: 12px;
}

.provider-panel-empty span,
.provider-empty-note {
  color: var(--color-text-secondary);
  font-size: 10px;
  font-weight: 600;
}

.provider-empty-note {
  padding: 12px;
  border: 1px dashed var(--control-border);
  border-radius: var(--radius-control);
  text-align: center;
}

.eq-band {
  display: flex;
  flex-direction: column;
  align-items: center;
  min-height: 0;
  gap: 8px;
  width: 28px;
}

.eq-slider {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  user-select: none;
  touch-action: none;
  cursor: pointer;
  width: 100%;
  flex: 1;
  min-height: 0;
}

.eq-freq {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 700;
  color: var(--color-text-secondary);
}
</style>
