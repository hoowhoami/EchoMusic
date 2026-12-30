import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as pinia from 'pinia';
import * as vue from 'vue';
import * as audio from '../src/shared/audio.ts';
import * as audioSupport from '../src/shared/audioEffectSupport.ts';
import * as dspSettings from '../src/shared/dspProviderSettings.ts';

const compile = (path) =>
  transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;

const settingCode = compile('../src/renderer/stores/setting.ts');
const settingDependencies = {
  pinia: { defineStore: (_id, options) => options },
  '../plugins/titlebar': { emptyTitlebarLayout: () => ({}) },
  '../layouts/playerBarActions': { emptyPlayerBarLayout: () => ({}) },
  '../layouts/sidebarLayout': { emptySidebarLayout: () => ({}) },
  '../../shared/miniPlayer': { DEFAULT_MINI_LYRIC_STYLE: {} },
  '../../shared/network': { DEFAULT_NETWORK_SETTINGS: {} },
  '../../shared/audio': audio,
  '../../shared/audioEffectSupport': audioSupport,
  '../../shared/dspProviderSettings': dspSettings,
  './theme': { useThemeStore: () => ({ updateGeneralPreferences() {} }) },
  '@/utils/logger': { warn() {}, info() {}, error() {} },
  '@/utils/windowBackground': { applyWindowBackground() {} },
};

const createStore = (t) => {
  const instance = pinia.createPinia();
  const useStore = pinia.defineStore('setting-bypass-test', settingOptions);
  vue.createApp({}).use(instance);
  const store = useStore(instance);
  t.after(() => pinia.disposePinia(instance));
  return store;
};

const settingOptions = (() => {
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', 'window', settingCode)(
    (id) => (id in settingDependencies ? settingDependencies[id] : {}),
    mod,
    mod.exports,
    { electron: { platform: 'win32' } },
  );
  return mod.exports.useSettingStore;
})();

const presetJson = JSON.stringify({ presetId: 'gain', controls: { g: { value: 0.6 } } });

const seedEngineWithPreset = (store) => {
  store.dspProviderEnabled = true;
  store.dspProviderId = 'engine-a';
  store.dspProviderPath = '/managed/engine-a.dll';
  store.dspProviderMode = 'speaker';
  store.dspProviderPresetJson = presetJson;
  store.dspProviderPresetBank = { key: presetJson };
};

test('原声/关闭音效旁路引擎与 IR 但保留引擎选择、预设 JSON 和参数库', (t) => {
  const store = createStore(t);
  seedEngineWithPreset(store);
  store.impulseResponseEnabled = true;
  store.selectedImpulseResponseId = 'ir-1';
  store.impulseResponseFiles = [
    {
      id: 'ir-1',
      name: '混响',
      size: 1,
      importedAt: 1,
      kind: 'imported-ir',
      impulseResponsePath: '/a.wav',
    },
  ];
  store.artistAutoEffectOverrideId = null;

  // 记录 sync 监听到的 (engineEnabled, irEnabled) 序列，确保没有 (true, true) 之外的裸奔窗口。
  const trace = [];
  const stop = vue.watch(
    () => [store.dspProviderEnabled, store.impulseResponseEnabled],
    (pair) => trace.push(pair),
    { flush: 'sync' },
  );
  t.after(stop);

  store.bypassSpatialAudioEffects();
  assert.deepEqual(trace, [
    [true, false],
    [false, false],
  ]);
  assert.equal(store.dspProviderEnabled, false);
  assert.equal(store.impulseResponseEnabled, false);
  assert.equal(store.dspProviderId, 'engine-a');
  assert.equal(store.dspProviderPath, '/managed/engine-a.dll');
  assert.equal(store.dspProviderPresetJson, presetJson);
  assert.deepEqual(store.dspProviderPresetBank, { key: presetJson });

  const options = audioSupport.spatialAudioEffectOptions({
    providerPath: undefined,
    providerMode: 'speaker',
    providerPresetJson: store.dspProviderPresetJson,
    enabled: store.impulseResponseEnabled,
    file: store.getSelectedImpulseResponse(),
    support: { status: 'supported', reason: '' },
  });
  assert.equal(options, null, '旁路后下发空音效图即原生原声，不残留引擎路径或预设');
});

test('下拉框恢复同一引擎保留预设，切换不同引擎清空预设并关闭 IR', (t) => {
  const store = createStore(t);
  seedEngineWithPreset(store);
  store.dspProviderEnabled = false;
  store.impulseResponseEnabled = true;

  store.enableDspProviderSelection(
    { providerId: 'engine-a', path: '/managed/engine-a.dll' },
    'speaker',
  );
  assert.equal(store.dspProviderEnabled, true);
  assert.equal(store.dspProviderPresetJson, presetJson, '同一引擎旁路恢复保留预设');
  assert.equal(store.impulseResponseEnabled, false);

  store.enableDspProviderSelection(
    { providerId: 'engine-b', path: '/managed/engine-b.dll' },
    'headphone',
  );
  assert.equal(store.dspProviderId, 'engine-b');
  assert.equal(store.dspProviderMode, 'headphone');
  assert.equal(store.dspProviderPresetJson, '', '不同引擎不复用旧引擎预设');
});

test('被旁路状态下选预设会重新启用引擎；纯 IR 内置卷积保留引擎预设', (t) => {
  const store = createStore(t);
  seedEngineWithPreset(store);
  store.bypassSpatialAudioEffects();

  store.selectDspProviderPreset(presetJson, 'engine-a');
  assert.equal(store.dspProviderEnabled, true);
  assert.equal(store.impulseResponseEnabled, false);

  // 纯 IR 走内置卷积：关闭引擎但保留 presetJson，音频参数只含内置 IR 与 mix，不含 providerPresetJson。
  const ir = {
    id: 'local-ir',
    name: '本地卷积',
    size: 1,
    importedAt: 1,
    kind: 'imported-ir',
    impulseResponsePath: '/local.wav',
  };
  store.impulseResponseFiles = [ir];
  store.selectBuiltInImpulseResponse(ir.id);
  assert.equal(store.dspProviderEnabled, false);
  assert.equal(store.impulseResponseEnabled, true);
  assert.equal(store.selectedImpulseResponseId, ir.id);
  assert.equal(store.dspProviderPresetJson, presetJson);

  const builtInOptions = audioSupport.spatialAudioEffectOptions({
    providerPath: undefined,
    providerMode: 'speaker',
    providerPresetJson: store.dspProviderPresetJson,
    enabled: store.impulseResponseEnabled,
    file: store.getSelectedImpulseResponse(),
    support: { status: 'supported', reason: '' },
  });
  assert.ok(builtInOptions);
  assert.equal(builtInOptions.providerPath, undefined);
  assert.equal(builtInOptions.providerPresetJson, undefined);
  assert.equal(builtInOptions.impulseResponsePath, '/local.wav');

  // 带 VPF 的组合音效不走纯 IR 内置动作。
  store.impulseResponseFiles = [{ ...ir, id: 'combined', vpfPath: '/c.vpf' }];
  store.selectBuiltInImpulseResponse('combined');
  assert.equal(store.selectedImpulseResponseId, ir.id);
});
