import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc';
import * as settings from '../src/shared/dspProviderSettings.ts';
import * as audio from '../src/shared/audio.ts';
import * as audioSupport from '../src/shared/audioEffectSupport.ts';
import * as songQuality from '../src/renderer/utils/song.ts';

// Exercise the actual SFC setup/watchers without Electron, DOM, or audio playback.
const tooltipOwnership = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(readFileSync('src/renderer/components/ui/tooltipOwnership.ts', 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code,
)(tooltipOwnership, tooltipOwnership.exports);

// 给音效弹窗测试桩补齐与真实 store 一致的 effective 读取方法；默认不设置 override 时行为与旧桩完全一致。
function withEffectiveSpatialStore(store) {
  if (!store || (typeof store !== 'object' && typeof store !== 'function')) return store;
  if (typeof store.getEffectiveSelectedImpulseResponse !== 'function') {
    store.getEffectiveSelectedImpulseResponse = () => {
      const overrideId = store.artistAutoEffectOverrideId;
      if (overrideId) {
        const found = (store.impulseResponseFiles ?? []).find((item) => item.id === overrideId);
        if (found) return found;
      }
      return typeof store.getSelectedImpulseResponse === 'function'
        ? store.getSelectedImpulseResponse()
        : ((store.impulseResponseFiles ?? []).find(
            (item) => item.id === store.selectedImpulseResponseId,
          ) ?? null);
    };
  }
  if (typeof store.getEffectiveImpulseResponseEnabled !== 'function') {
    store.getEffectiveImpulseResponseEnabled = () => {
      const overrideId = store.artistAutoEffectOverrideId;
      if (overrideId && (store.impulseResponseFiles ?? []).some((item) => item.id === overrideId)) {
        return true;
      }
      return Boolean(store.impulseResponseEnabled);
    };
  }
  if (typeof store.rememberDspProviderPreset !== 'function') {
    store.rememberDspProviderPreset = () => {};
  }
  if (typeof store.bypassSpatialAudioEffects !== 'function') {
    store.bypassSpatialAudioEffects = function () {
      this.artistAutoEffectOverrideId = null;
      this.impulseResponseEnabled = false;
      this.dspProviderEnabled = false;
    };
  }
  return store;
}

function setupComponent(t, file, props, imports = {}) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: 'navigation-test' });
  const { code } = transformSync(script.content, { loader: 'ts', format: 'cjs' });
  const module = { exports: {} };
  const modules = {
    './tooltipOwnership': tooltipOwnership.exports,
    vue: {
      ...vue,
      useId: () => 'settings-panel',
      onMounted() {},
      onUnmounted() {},
      onActivated() {},
      onDeactivated() {},
      inject: () => null,
      provide() {},
    },
    '@vueuse/core': { useThrottleFn: (fn) => fn },
    '../../../shared/dspProviderSettings': settings,
    '../../../shared/audio': audio,
    ...imports,
  };
  new Function('require', 'module', 'exports', code)(
    (id) => {
      const mod = modules[id] ?? {};
      if (id === '@/stores/setting' && typeof mod.useSettingStore === 'function') {
        return {
          ...mod,
          useSettingStore: (...args) => withEffectiveSpatialStore(mod.useSettingStore(...args)),
        };
      }
      if (id === '@/composables/usePlayerControls' && typeof mod.usePlayerControls === 'function') {
        return {
          ...mod,
          usePlayerControls: (...args) => {
            const controls = mod.usePlayerControls(...args);
            if (controls && controls.settingStore) {
              return {
                ...controls,
                settingStore: withEffectiveSpatialStore(controls.settingStore),
              };
            }
            return controls;
          },
        };
      }
      return mod;
    },
    module,
    module.exports,
  );
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const events = [];
  const api = scope.run(() =>
    module.exports.default.setup(props, {
      expose() {},
      emit: (...args) => events.push(args),
    }),
  );
  return { api, events, descriptor };
}

test('playback settings hide viper choices while preserving their saved preference', (t) => {
  const constants = { exports: {} };
  const source = readFileSync(
    new URL('../src/renderer/views/settings/constants.ts', import.meta.url),
    'utf8',
  );
  new Function(
    'require',
    'module',
    'exports',
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
  )(() => ({}), constants, constants.exports);
  const settingStore = vue.reactive({
    defaultAudioQuality: 'viper_tape',
    viperQualityEnabled: true,
    impulseResponseFiles: [],
  });
  const { api } = setupComponent(
    t,
    '../src/renderer/views/settings/components/PlaybackSettingsSection.vue',
    {},
    {
      pinia: { storeToRefs: () => ({}) },
      '@/stores/setting': { useSettingStore: () => settingStore },
      '@/stores/player': { usePlayerStore: () => ({}) },
      '@/stores/toast': { useToastStore: () => ({}) },
      '@/utils/song': songQuality,
      '../constants': constants.exports,
    },
  );
  assert.equal(api.availableAudioQualityOptions.value.length, 7);
  settingStore.viperQualityEnabled = false;
  assert.deepEqual(
    api.availableAudioQualityOptions.value.map((option) => option.value),
    ['128', '320', 'flac', 'high'],
  );
  assert.equal(api.defaultAudioQuality.value, 'high');
  assert.equal(settingStore.defaultAudioQuality, 'viper_tape');
  settingStore.viperQualityEnabled = true;
  assert.equal(api.defaultAudioQuality.value, 'viper_tape');
  assert.equal(api.availableAudioQualityOptions.value.length, 7);
});

test('域名亲和性显示适用范围并通过开关双向更新设置', () => {
  const source = readFileSync(
    new URL(
      '../src/renderer/views/settings/components/PlaybackSettingsSection.vue',
      import.meta.url,
    ),
    'utf8',
  );
  const { descriptor } = parse(source);
  const content = descriptor.template.content;
  const headingIndex = content.indexOf('<h3 class="font-semibold">域名亲和性</h3>');
  assert.ok(headingIndex >= 0, '域名亲和性应有独立设置项');
  const rowStart = content.lastIndexOf('<div class="settings-item">', headingIndex);
  const dividerIndex = content.indexOf('<div class="settings-divider"></div>', headingIndex);
  assert.ok(rowStart >= 0 && dividerIndex > headingIndex);
  const row = content.slice(rowStart, dividerIndex);
  assert.match(row, /优先使用可用性高的域名/);
  assert.match(row, /仅对酷狗非云盘音乐生效/);
  assert.match(row, /开关只控制排序，关闭或分数不足时仍正常计分/);
  // 查看按钮与原开关包在同一个横向 flex 容器中
  assert.match(row, /<div class="flex shrink-0 items-center gap-3">/);
  const viewButton = row.match(/<Button[\s\S]*?<\/Button>/)?.[0];
  assert.ok(viewButton, '应提供查看分数按钮');
  assert.match(viewButton, /aria-label="查看域名亲和性分数"/);
  assert.match(viewButton, /class="settings-action"/);
  assert.match(viewButton, />\s*查看分数\s*</);
  assert.match(viewButton, /@click="openDomainAffinityScores"/);
  assert.match(
    row,
    /<Switch\s+:model-value="settingStore\.domainAffinityEnabled"\s+:disabled="domainAffinityPermissionChecking"\s+aria-label="域名亲和性"\s+@update:model-value="handleDomainAffinityToggle"\s*\/>/,
  );
  assert.ok(
    row.indexOf(viewButton) < row.indexOf(':model-value="settingStore.domainAffinityEnabled"'),
    '查看按钮应与开关并排且位于开关前',
  );
  // 打开分数弹窗不应触发数据重置
  assert.doesNotMatch(source, /resetScores/);

  const between = content.slice(dividerIndex, content.indexOf('音频播放失败时尝试 MV 音频'));
  assert.match(between, /class="settings-divider"/);
  assert.equal((between.match(/<h3/g) ?? []).length, 1, '应紧邻 MV 音频回退设置');

  // 弹窗按需异步加载，首次打开设置页不加载弹窗组件
  assert.match(
    descriptor.scriptSetup.content,
    /defineAsyncComponent\(\s*\(\)\s*=>\s*import\('\.\/DomainAffinityScoresDialog\.vue'\)/,
  );
  assert.match(
    descriptor.scriptSetup.content,
    /defineAsyncComponent\(\s*\(\)\s*=>\s*import\('\.\/DomainAffinityPermissionDialog\.vue'\)/,
  );
  assert.match(descriptor.scriptSetup.content, /const showDomainAffinityScores = ref\(false\)/);
  assert.match(
    content,
    /<DomainAffinityScoresDialog\s+v-if="showDomainAffinityScores"\s+v-model:open="showDomainAffinityScores"\s*\/>/,
  );
  assert.match(
    content,
    /<DomainAffinityPermissionDialog[\s\S]*?v-if="showDomainAffinityPermission"[\s\S]*?@granted="handleDomainAffinityPermissionGranted"/,
  );

  // 单独编译真实设置项，验证按钮与开关绑定，不运行播放器或网络依赖。
  const template = compileTemplate({
    source: row,
    filename: 'PlaybackSettingsSection.vue',
    id: 'affinity-test',
  });
  assert.deepEqual(template.errors, []);
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(template.code, { format: 'cjs' }).code,
  )(() => ({ ...vue, resolveComponent: (name) => name }), module, module.exports);
  const findAll = (node, predicate, found = []) => {
    if (!node || typeof node !== 'object') return found;
    if (Array.isArray(node)) {
      for (const child of node) findAll(child, predicate, found);
      return found;
    }
    if (predicate(node)) found.push(node);
    const children = node.children;
    if (Array.isArray(children)) {
      findAll(children, predicate, found);
    } else if (children && typeof children === 'object') {
      for (const slot of Object.values(children)) {
        if (typeof slot === 'function') findAll(slot(), predicate, found);
      }
    }
    return found;
  };
  const settingStore = vue.reactive({ domainAffinityEnabled: true, mvAudioFallbackEnabled: false });
  let openCalls = 0;
  let guideCalls = 0;
  const context = {
    settingStore,
    domainAffinityPermissionChecking: false,
    showMacDomainAffinityPermissionWarning: false,
    openDomainAffinityScores: () => {
      openCalls++;
    },
    openDomainAffinityPermissionGuide: () => {
      guideCalls++;
    },
    handleDomainAffinityToggle: (enabled) => {
      settingStore.domainAffinityEnabled = enabled;
    },
  };
  const renderRow = () => module.exports.render(context, []);
  const findSwitch = () =>
    findAll(
      renderRow(),
      (node) => node.type === 'Switch' && node.props?.['aria-label'] === '域名亲和性',
    )[0];
  const findViewButton = () =>
    findAll(
      renderRow(),
      (node) => node.type === 'Button' && node.props?.['aria-label'] === '查看域名亲和性分数',
    )[0];

  const switchNode = findSwitch();
  assert.ok(switchNode, '应能递归找到嵌套在 flex 容器中的开关');
  const readSwitchValue = (node) => node.props.modelValue ?? node.props['model-value'];
  assert.equal(readSwitchValue(switchNode), true);
  switchNode.props['onUpdate:modelValue'](false);
  assert.equal(settingStore.domainAffinityEnabled, false);
  assert.equal(readSwitchValue(findSwitch()), false);
  switchNode.props['onUpdate:modelValue'](true);
  assert.equal(settingStore.domainAffinityEnabled, true);
  assert.equal(settingStore.mvAudioFallbackEnabled, false);

  // macOS 已开启但权限缺失时显示权限提示及快捷引导按钮
  context.showMacDomainAffinityPermissionWarning = true;
  const guideButton = findAll(renderRow(), (node) => node.type === 'button')[0];
  assert.ok(guideButton, 'macOS 权限缺失时应展示查看开启指引按钮');
  guideButton.props.onClick();
  assert.equal(guideCalls, 1);

  // 开关关闭时查看按钮仍可独立打开分数弹窗
  context.showMacDomainAffinityPermissionWarning = false;
  settingStore.domainAffinityEnabled = false;
  const buttonNode = findViewButton();
  assert.ok(buttonNode, '开关关闭时也应提供查看分数按钮');
  assert.equal(buttonNode.props.variant, 'outline');
  assert.match(String(buttonNode.props.class), /settings-action/);
  buttonNode.props.onClick();
  assert.equal(openCalls, 1, '点击查看按钮应打开弹窗且不应重置分数');
  assert.equal(settingStore.domainAffinityEnabled, false, '查看分数不应改变开关状态');
  assert.equal(settingStore.mvAudioFallbackEnabled, false);
});

test('macOS 开启域名亲和性时先检查定位权限，未授权弹出引导，授权后自动开启开关', async () => {
  const source = readFileSync(
    new URL(
      '../src/renderer/views/settings/components/PlaybackSettingsSection.vue',
      import.meta.url,
    ),
    'utf8',
  );
  const { descriptor } = parse(source);
  const script = descriptor.scriptSetup.content;
  const toggleStart = script.indexOf('const handleDomainAffinityToggle =');
  const toggleEnd = script.indexOf('onMounted(', toggleStart);
  const toggleCode = transformSync(script.slice(toggleStart, toggleEnd), { loader: 'ts' }).code;

  let permissionState = {
    status: 'not-determined',
    requiresPermission: true,
    canRequest: true,
    canOpenSettings: true,
  };
  let permissionChecks = 0;
  const createHarness = (platform) => {
    const settingStore = vue.reactive({ domainAffinityEnabled: false });
    const showDomainAffinityPermission = vue.ref(false);
    const domainAffinityPermissionChecking = vue.ref(false);
    const domainAffinityPermissionState = vue.ref(null);
    const isMacPlatform = vue.computed(() => platform === 'darwin');
    const win = {
      electron: {
        platform,
        network: {
          getIdentityPermission: async () => {
            permissionChecks++;
            return permissionState;
          },
        },
      },
    };
    const handleDomainAffinityToggle = new Function(
      'settingStore',
      'isMacPlatform',
      'domainAffinityPermissionChecking',
      'domainAffinityPermissionState',
      'showDomainAffinityPermission',
      'window',
      `${toggleCode}; return handleDomainAffinityToggle;`,
    )(
      settingStore,
      isMacPlatform,
      domainAffinityPermissionChecking,
      domainAffinityPermissionState,
      showDomainAffinityPermission,
      win,
    );
    return {
      settingStore,
      showDomainAffinityPermission,
      domainAffinityPermissionState,
      handleDomainAffinityToggle,
    };
  };

  // 非 macOS 直接开启，不查权限
  const winHarness = createHarness('win32');
  await winHarness.handleDomainAffinityToggle(true);
  assert.equal(winHarness.settingStore.domainAffinityEnabled, true);
  assert.equal(winHarness.showDomainAffinityPermission.value, false);
  assert.equal(permissionChecks, 0);

  // macOS 未授权时保持关闭并打开引导弹窗
  const macHarness = createHarness('darwin');
  await macHarness.handleDomainAffinityToggle(true);
  assert.equal(permissionChecks, 1);
  assert.equal(macHarness.settingStore.domainAffinityEnabled, false, '未授权时不得开启假开关');
  assert.equal(macHarness.showDomainAffinityPermission.value, true, '未授权时弹出引导弹窗');
  assert.equal(macHarness.domainAffinityPermissionState.value.status, 'not-determined');

  // macOS 授权后开启直接生效
  permissionState = {
    status: 'authorized',
    requiresPermission: false,
    canRequest: false,
    canOpenSettings: false,
  };
  macHarness.showDomainAffinityPermission.value = false;
  await macHarness.handleDomainAffinityToggle(true);
  assert.equal(macHarness.settingStore.domainAffinityEnabled, true);
  assert.equal(macHarness.showDomainAffinityPermission.value, false);

  // 关闭开关直接生效，不再检查权限
  const checksBeforeDisable = permissionChecks;
  await macHarness.handleDomainAffinityToggle(false);
  assert.equal(macHarness.settingStore.domainAffinityEnabled, false);
  assert.equal(permissionChecks, checksBeforeDisable);

  // 引导弹窗包含核心交互按钮与说明文案
  const dialogSource = readFileSync(
    new URL(
      '../src/renderer/views/settings/components/DomainAffinityPermissionDialog.vue',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(dialogSource, /请求定位权限/);
  assert.match(dialogSource, /打开系统设置/);
  assert.match(dialogSource, /我已开启，重新检查/);
  assert.match(dialogSource, /不会收集或上传您的地理位置/);
  assert.match(dialogSource, /requestIdentityPermission/);
  assert.match(dialogSource, /openIdentityPermissionSettings/);
});

test('provider presets stay selectable after playback format is known', () => {
  const source = readFileSync(
    new URL('../src/renderer/components/player/EffectPopover.vue', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(source, /providerPresetAvailable/);
  assert.doesNotMatch(source, /supportedSampleRates\.includes\(rate\)/);
});

test('my-effects buttons disable unsupported downloads and use the guarded player action', (t) => {
  const file = {
    id: 'combined',
    name: '组合',
    kind: 'community-combined',
    impulseResponsePath: '/a.wav',
    vpfPath: '/a.vpf',
  };
  const state = vue.reactive({ engine: { kind: 'builtin' } });
  const selected = [];
  const store = vue.reactive({
    dspProviderEnabled: false,
    dspProviderPath: '',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '',
    impulseResponseEnabled: true,
    selectedImpulseResponseId: file.id,
    impulseResponseFiles: [file],
    getSelectedImpulseResponse: () => file,
    getDspProviderPreset: () => '',
    rememberDspProviderPreset() {},
    selectOriginalSpatialAudio() {
      this.impulseResponseEnabled = false;
    },
  });
  const player = vue.reactive({
    playbackDiagnostics: { graph: null },
    getSpatialAudioEffectSupport: (file) => audioSupport.audioEffectSupport(file, state.engine),
    selectSpatialAudioEffect: (id) => {
      if (audioSupport.audioEffectSupport(file, state.engine).status === 'supported')
        selected.push(id);
    },
    spatialAudioEffectApplying: false,
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );
  assert.equal(api.impulseResponseActive.value, false);
  assert.equal(api.impulseResponseSelected.value, false);
  assert.equal(api.impulseResponseSupport(file).status, 'unsupported');
  api.selectImpulseResponse(file.id);
  assert.equal(selected.length, 0);
  assert.equal(api.myEffectFileDisabled(file), true);
  assert.match(descriptor.template.content, /:disabled="myEffectFileDisabled\(file\)"/);
  state.engine = {
    kind: 'provider',
    manifest: { resources: [{ kind: 'vpf' }, { kind: 'impulse-response' }] },
  };
  assert.equal(api.impulseResponseSupport(file).status, 'supported');
  api.selectImpulseResponse(file.id);
  assert.deepEqual(selected, [file.id]);
  state.engine = { kind: 'checking' };
  assert.equal(api.impulseResponseActive.value, false, 'pending capability remains unavailable');
  assert.equal(api.impulseResponseSelected.value, true, 'only the existing highlight is retained');
  state.engine = { kind: 'builtin' };
  assert.equal(
    api.impulseResponseSelected.value,
    false,
    'confirmed rejection clears the highlight',
  );
  state.engine = { kind: 'checking' };
  assert.equal(api.impulseResponseSelected.value, false, 'a rejected selection is not revived');
  api.selectOriginalSound();
  assert.equal(store.impulseResponseEnabled, false, 'original cancels a pending saved selection');
});

test('Basic DSP convolution exposes a per-effect mix and providers hide the host control', (t) => {
  const file = {
    id: 'local-ir-sha256',
    name: '空间卷积',
    kind: 'imported-ir',
    impulseResponsePath: '/a.wav',
  };
  const mixes = {};
  const store = vue.reactive({
    dspProviderEnabled: false,
    dspProviderPath: '',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '',
    impulseResponseEnabled: true,
    selectedImpulseResponseId: file.id,
    impulseResponseFiles: [file],
    getSelectedImpulseResponse: () => file,
    getDspProviderPreset: () => '',
    getImpulseResponseMix: (id) => mixes[id] ?? 0.5,
    setImpulseResponseMix: (id, value) => {
      mixes[id] = value;
    },
  });
  const player = vue.reactive({
    playbackDiagnostics: { graph: null },
    getSpatialAudioEffectSupport: () => ({ status: 'supported', reason: '' }),
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );

  assert.equal(api.basicDspConvolutionActive.value, true);
  assert.equal(api.builtinAudioEngineActive.value, true);
  assert.equal(api.currentPlaybackEffectSelection.value.type, '本地音效');
  assert.equal(api.currentPlaybackEffectSelection.value.name, '空间卷积');
  assert.equal(api.convolutionMixPercent.value, 50);
  api.previewConvolutionMix(73);
  assert.equal(api.convolutionMixPercent.value, 73);
  api.commitConvolutionMix(73);
  assert.equal(mixes[file.id], 0.73);
  assert.match(descriptor.template.content, /!engineActive\s*&&\s*\(!selectedImpulseResponse/);
  assert.match(descriptor.template.content, /:disabled="!basicDspConvolutionActive"/);

  store.impulseResponseEnabled = false;
  assert.equal(api.basicDspConvolutionActive.value, false);
  assert.equal(api.builtinAudioEngineActive.value, true);

  store.impulseResponseEnabled = true;
  store.dspProviderEnabled = true;
  store.dspProviderPath = '/provider';
  assert.equal(api.basicDspConvolutionActive.value, false);
  assert.equal(api.builtinAudioEngineActive.value, false);
});

test('the current spatial effect is locatable without locking manual tab browsing', async (t) => {
  const files = [
    {
      id: 'headphone-effect',
      name: '耳机空间',
      kind: 'community-ir',
      source: 'headphone',
      impulseResponsePath: '/headphone.wav',
    },
    {
      id: 'artist-effect',
      name: '歌手现场',
      kind: 'community-ir',
      source: 'artist',
      impulseResponsePath: '/artist.wav',
    },
  ];
  const store = vue.reactive({
    dspProviderEnabled: true,
    dspProviderId: 'provider',
    dspProviderPath: '/provider',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '',
    impulseResponseEnabled: true,
    selectedImpulseResponseId: files[0].id,
    impulseResponseFiles: files,
    $patch(fn) {
      fn();
    },
    rememberDspProviderPreset() {},
    setDspProviderMode(mode) {
      this.dspProviderMode = mode;
    },
    getSelectedImpulseResponse() {
      return this.impulseResponseFiles.find((file) => file.id === this.selectedImpulseResponseId);
    },
    getDspProviderPreset: () => '',
    getImpulseResponseMix: () => 0.5,
  });
  const player = vue.reactive({
    playbackDiagnostics: {
      graph: {
        providerId: 'provider',
        providerPath: '/provider',
        providerMode: 'speaker',
        providerManifestJson: JSON.stringify({
          displayName: '测试引擎',
          presets: [{ id: 'stage', label: '现场' }],
        }),
      },
    },
    getSpatialAudioEffectSupport() {
      return {
        status:
          this.playbackDiagnostics.graph.providerMode === store.dspProviderMode
            ? 'supported'
            : 'checking',
        reason: '',
      };
    },
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );

  assert.equal(api.activeTab.value, 'myEffects');
  assert.equal(api.activeMyEffectSource.value, 'headphone');
  assert.equal(api.currentPlaybackEffectSelection.value.name, '耳机空间');
  assert.equal(api.isMyEffectSourceActive('headphone'), true);

  api.selectTab('engine');
  api.activeMyEffectSource.value = 'local';
  await vue.nextTick();
  assert.equal(api.activeTab.value, 'engine');
  assert.equal(api.activeMyEffectSource.value, 'local');

  for (const mode of ['headphone', 'speaker']) {
    api.setProviderMode(mode);
    await vue.nextTick();
    assert.equal(api.impulseResponseActive.value, false, 'mode change rechecks capability');
    assert.equal(api.impulseResponseSelected.value, true, 'the selected effect stays highlighted');
    assert.equal(api.currentPlaybackEffectSelection.value.name, '耳机空间');
    assert.equal(api.currentPlaybackEffectSelection.value.active, true);
    assert.equal(api.activeTab.value, 'engine');
    player.playbackDiagnostics.graph.providerMode = mode;
    await vue.nextTick();
    assert.equal(api.impulseResponseActive.value, true);
    assert.equal(api.activeTab.value, 'engine');
    assert.equal(api.activeMyEffectSource.value, 'local');
  }

  api.selectTab('eq');
  player.playbackDiagnostics.graph.providerMode = 'headphone';
  await vue.nextTick();
  player.playbackDiagnostics.graph.providerMode = 'speaker';
  await vue.nextTick();
  assert.equal(api.activeTab.value, 'eq', 'capability recovery preserves manual top-level tab');

  store.selectedImpulseResponseId = files[1].id;
  await vue.nextTick();
  assert.equal(api.activeTab.value, 'myEffects');
  assert.equal(api.activeMyEffectSource.value, 'artist');
  assert.equal(api.isMyEffectSourceActive('artist'), true);

  store.impulseResponseEnabled = false;
  store.dspProviderPresetJson = '{"presetId":"stage"}';
  await vue.nextTick();
  assert.equal(api.activeTab.value, 'engine');
  assert.equal(api.providerEffectActive.value, true);
  assert.equal(api.currentPlaybackEffectSelection.value.name, '现场');
  assert.equal(api.providerEqLocked.value, true);
  assert.equal(api.impulseResponseSelected.value, false);

  assert.match(descriptor.template.content, /class="current-spatial-effect-actions"/);
  assert.match(descriptor.template.content, /aria-label="启用音效"/);
  assert.match(descriptor.template.content, /:model-value="myEffectSwitchChecked"/);
  assert.match(
    descriptor.styles[0].content,
    /\.current-spatial-effect\s*{[\s\S]*min-height:\s*59px/,
  );
  assert.match(descriptor.template.content, /当前由音效引擎自动处理/);
  assert.match(descriptor.template.content, /class="my-effect-source-current"/);
});

test('provider panel loads once and survives transient metadata loss during mode switches', async (t) => {
  const store = vue.reactive({
    dspProviderEnabled: true,
    dspProviderPath: '/provider',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '',
    impulseResponseEnabled: false,
    selectedImpulseResponseId: '',
    impulseResponseFiles: [],
    getSelectedImpulseResponse: () => null,
    getDspProviderPreset: () => '',
    getImpulseResponseMix: () => 0.5,
  });
  const player = vue.reactive({
    playbackDiagnostics: { graph: null },
    dspProviderInspection: null,
    getSpatialAudioEffectSupport: () => ({ status: 'supported', reason: '' }),
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );

  assert.equal(api.providerConfigured.value, true);
  assert.equal(api.providerChecking.value, true);
  assert.equal(api.providerInspectionFailed.value, false);
  assert.match(descriptor.template.content, /v-else-if="providerChecking"/);
  assert.match(descriptor.template.content, /<div v-else class="provider-panel-body">/);

  player.dspProviderInspection = {
    path: '/provider',
    mode: 'speaker',
    status: 'ready',
    info: {
      providerId: 'provider-id',
      providerVersion: '1.0.0',
      manifestJson: JSON.stringify({
        displayName: '测试引擎',
        presets: [{ id: 'preset', label: '测试预设' }],
      }),
    },
  };
  assert.equal(api.providerChecking.value, false);
  assert.equal(api.providerDisplayName.value, '测试引擎');
  assert.equal(api.providerVersion.value, '1.0.0');
  assert.equal(api.providerPresets.value.length, 1);
  const presets = api.providerPresets.value;
  const info = player.dspProviderInspection.info;
  store.dspProviderMode = 'headphone';
  player.dspProviderInspection = null;
  await vue.nextTick();
  assert.equal(api.providerChecking.value, false, 'mode inspection must not replace the panel');
  assert.equal(api.providerDisplayName.value, '测试引擎');
  assert.equal(api.providerVersion.value, '1.0.0');
  assert.equal(
    api.providerPresets.value,
    presets,
    'keep the existing preset list during inspection',
  );

  player.playbackDiagnostics.graph = {
    providerId: info.providerId,
    providerVersion: info.providerVersion,
    providerManifestJson: info.manifestJson,
    providerPath: '/provider',
    providerMode: 'headphone',
  };
  await vue.nextTick();
  store.dspProviderMode = 'speaker';
  player.playbackDiagnostics.graph = { providerPath: '/provider', providerMode: 'speaker' };
  await vue.nextTick();
  assert.equal(
    api.providerChecking.value,
    false,
    'native descriptor reset must not replace the panel',
  );
  assert.equal(api.providerPresets.value[0].label, '测试预设');

  player.dspProviderInspection = {
    path: '/provider',
    mode: 'speaker',
    status: 'failed',
    info: null,
  };
  await vue.nextTick();
  assert.equal(api.providerInspectionFailed.value, true, 'cached metadata must not hide a failure');
  assert.equal(api.providerPresets.value.length, 0);
  player.dspProviderInspection = { path: '/provider', mode: 'speaker', status: 'ready', info };
  await vue.nextTick();
  assert.equal(api.providerPresets.value.length, 1);

  store.dspProviderPath = '/other-provider';
  await vue.nextTick();
  assert.equal(api.providerChecking.value, true, 'a different engine cannot reuse cached metadata');
  assert.equal(api.providerPresets.value.length, 0);
  player.dspProviderInspection = {
    path: '/other-provider',
    mode: 'speaker',
    status: 'failed',
    info: null,
  };
  await vue.nextTick();
  assert.equal(api.providerInspectionFailed.value, true);
  assert.equal(api.providerChecking.value, false);
});

test('installed providers are switched by engine picker and original sound keeps preset memory', async (t) => {
  const previousWindow = globalThis.window;
  const provider = {
    providerId: 'installed-provider',
    providerVersion: '2.0.0',
    path: '/installed-provider',
    originalFileName: 'installed-provider.dylib',
    manifestJson: JSON.stringify({
      displayName: '已安装引擎',
      description: '测试音效引擎',
      resources: [{ kind: 'vpf', extensions: ['.vpf'] }],
      presets: [{ id: 'room', label: '房间' }],
    }),
    stateJson: '{}',
    latencyFrames: 0,
    preferredBlockFrames: 0,
    maxChannels: 8,
    contentHash: 'hash',
    importedAt: 1,
  };
  globalThis.window = {
    electron: {
      player: {
        listDspProviders: async () => [provider],
      },
    },
  };
  t.after(() => {
    globalThis.window = previousWindow;
  });

  const activationModes = [];
  const store = vue.reactive({
    dspProviderEnabled: false,
    dspProviderId: '',
    dspProviderPath: '',
    dspProviderMode: 'headphone',
    dspProviderPresetJson: '',
    impulseResponseEnabled: false,
    selectedImpulseResponseId: '',
    impulseResponseFiles: [],
    getSelectedImpulseResponse: () => null,
    getDspProviderPreset: () => '',
    getImpulseResponseMix: () => 0.5,
    rememberDspProviderPreset() {},
    $patch(patch) {
      Object.assign(this, patch);
    },
    enableDspProviderSelection(selected, mode) {
      activationModes.push([selected.providerId, mode]);
      if (this.dspProviderId !== selected.providerId) this.dspProviderPresetJson = '';
      this.dspProviderEnabled = true;
      this.dspProviderId = selected.providerId;
      this.dspProviderPath = selected.path;
      this.dspProviderMode = mode;
      this.impulseResponseEnabled = false;
    },
    selectDspProviderPreset(json) {
      this.dspProviderEnabled = true;
      this.impulseResponseEnabled = false;
      this.dspProviderPresetJson = json;
    },
  });
  const player = vue.reactive({
    playbackDiagnostics: { graph: null },
    dspProviderInspection: null,
    getSpatialAudioEffectSupport: () => ({ status: 'supported', reason: '' }),
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );

  api.selectTab('engine');
  await vue.nextTick();
  await api.refreshInstalledProviders();
  assert.equal(api.installedProvidersLoaded.value, true);
  assert.equal(api.installedProviders.value.length, 1);
  assert.deepEqual(api.enginePickerOptions.value, [
    { label: '已安装引擎', value: 'installed-provider' },
  ]);
  assert.equal(api.selectedProviderId.value, '');
  assert.equal(api.originalPresetActive.value, true);
  assert.match(descriptor.template.content, /aria-label="切换音效引擎"/);
  assert.match(descriptor.template.content, /请从上方下拉框选择音效引擎/);
  assert.match(descriptor.template.content, /data-testid="dspOriginalOption"/);
  assert.match(descriptor.template.content, /原声由播放器提供/);

  api.selectEngineFromPicker(provider.providerId);
  assert.deepEqual(activationModes, [['installed-provider', 'headphone']]);
  assert.equal(store.dspProviderEnabled, true);
  assert.equal(store.dspProviderId, provider.providerId);
  assert.equal(store.dspProviderPath, provider.path);
  assert.equal(api.engineActive.value, true);

  // 已启用且同一引擎时重复选择不重复下发。
  api.selectEngineFromPicker(provider.providerId);
  assert.equal(activationModes.length, 1);

  api.setProviderPreset('room');
  assert.equal(api.providerEffectActive.value, true);
  assert.match(store.dspProviderPresetJson, /"room"/);

  // 点「原声」旁路引擎但保留引擎选择与预设 JSON；再从下拉选回同一引擎恢复预设。
  api.selectOriginalSound();
  assert.equal(api.engineActive.value, false);
  assert.equal(api.originalPresetActive.value, true);
  assert.equal(api.providerEffectActive.value, false);
  assert.equal(store.dspProviderId, provider.providerId);
  assert.match(store.dspProviderPresetJson, /"room"/);
  assert.equal(api.originalPresetActive.value, true);
  assert.equal(api.providerEqLocked.value, false);

  api.selectEngineFromPicker(provider.providerId);
  assert.equal(activationModes.length, 2);
  assert.equal(api.engineActive.value, true);
  assert.match(store.dspProviderPresetJson, /"room"/);
});

test('download cards disable by capability status, even if an unavailable reason is empty', (t) => {
  const state = vue.reactive({ support: { status: 'supported', reason: '' } });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/OnlineAudioEffectCard.vue',
    {
      effect: { name: '已下载音效' },
      plaza: { getEffectSupport: () => state.support },
    },
  );
  assert.equal(api.unavailable.value, false);
  for (const status of ['checking', 'unsupported']) {
    state.support = { status, reason: '' };
    assert.equal(api.unavailable.value, true);
    assert.equal(api.unavailableReason.value, '当前音效暂不可用');
  }
  state.support = { status: 'unsupported', reason: '当前引擎不支持此 VPF 音效' };
  assert.equal(api.unavailableReason.value, state.support.reason);
  state.support = { status: 'supported', reason: '' };
  assert.equal(api.unavailable.value, false);
  assert.equal(api.unavailableReason.value, '');
  assert.match(descriptor.template.content, /:disabled="unavailable \|\|/);
  assert.match(descriptor.template.content, /@click="plaza.actOnEffect\(effect\)"/);
});

test('settings remain inside the effect popover; back does not close or reapply effects', async (t) => {
  const store = vue.reactive({
    dspProviderEnabled: true,
    dspProviderPath: '/engine',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '{"presetId":"editable"}',
    impulseResponseEnabled: false,
    getSelectedImpulseResponse: () => null,
    getDspProviderPreset: () => '',
  });
  const controls = [{ id: 'speed', type: 'number', defaultValue: 10 }];
  const player = vue.reactive({
    playbackDiagnostics: {
      graph: {
        providerId: 'engine',
        providerPath: '/engine',
        providerManifestJson: JSON.stringify({
          presets: [
            { id: 'editable', label: '旋转', recommendedDevice: 'headphone', controls },
            { id: 'fixed', label: '固定', controls: [] },
          ],
        }),
      },
    },
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );
  // Verify containment as well as state: a sibling modal would regress this behavior.
  function ancestorsOfPanel(node, ancestors = []) {
    if (node.props?.some((p) => p.name === 'ref' && p.value?.content === 'providerSettingsPanel'))
      return ancestors;
    for (const child of node.children ?? []) {
      const found = ancestorsOfPanel(child, [...ancestors, node.tag]);
      if (found) return found;
    }
  }
  assert.ok(ancestorsOfPanel(descriptor.template.ast).includes('Popover'));
  assert.match(descriptor.template.content, /preset\.recommendedDevice === 'headphone'/);
  assert.match(descriptor.template.content, />\s*耳机<\/Tag/);

  let focusCount = 0;
  const event = { currentTarget: { focus: () => focusCount++ } };
  api.effectPopoverOpen.value = true;
  await vue.nextTick();
  await api.openProviderSettings('editable', event);
  assert.equal(api.providerSettingsOpen.value, true);
  assert.equal(api.effectPopoverOpen.value, true);
  await api.closeProviderSettings();
  assert.equal(api.providerSettingsOpen.value, false);
  assert.equal(api.effectPopoverOpen.value, true);
  assert.equal(focusCount, 1);
  assert.equal(store.dspProviderPresetJson, '{"presetId":"editable"}');

  await api.openProviderSettings('fixed', event);
  assert.equal(api.providerSettingsOpen.value, false);
  await api.openProviderSettings('editable', event);
  api.effectPopoverOpen.value = false;
  await vue.nextTick();
  assert.equal(api.providerSettingsOpen.value, false);
  api.effectPopoverOpen.value = true;
  await vue.nextTick();
  assert.equal(api.providerSettingsOpen.value, false);

  await api.openProviderSettings('editable', event);
  api.selectTab('eq');
  assert.equal(api.providerSettingsOpen.value, false);
  assert.equal(api.effectPopoverOpen.value, true);
});

test('editing cancels pending hover-close and keeps outside-click dismissal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const props = vue.reactive({ trigger: 'hover', delay: 100, duration: 100, disabled: false });
  const { api } = setupComponent(t, '../src/renderer/components/ui/Popover.vue', props);
  api.handleTriggerEnter();
  t.mock.timers.tick(100);
  assert.equal(api.isOpen.value, true);
  api.handleContentLeave();
  props.trigger = 'click';
  await vue.nextTick();
  t.mock.timers.tick(100);
  assert.equal(api.isOpen.value, true);
  api.handleContentLeave();
  t.mock.timers.tick(500);
  assert.equal(api.isOpen.value, true);
  api.handleDocumentMousedown({ target: {} });
  assert.equal(api.isOpen.value, false);
});

test('portalled select descendants do not dismiss the outer popover; siblings still do', (t) => {
  const props = () => vue.reactive({ trigger: 'click', disabled: false });
  const parent = setupComponent(t, '../src/renderer/components/ui/Popover.vue', props()).api;
  const child = setupComponent(t, '../src/renderer/components/ui/Popover.vue', props()).api;
  const grandchild = setupComponent(t, '../src/renderer/components/ui/Popover.vue', props()).api;
  const inside = {},
    nested = {},
    sibling = {};
  child.contentWrapRef.value = { contains: (target) => target === inside };
  grandchild.contentWrapRef.value = { contains: (target) => target === nested };
  const unregister = parent.registerPopoverBranch(child.containsPopoverTarget);
  child.registerPopoverBranch(grandchild.containsPopoverTarget);
  parent.handleTriggerClick();
  parent.handleDocumentMousedown({ target: inside });
  parent.handleDocumentMousedown({ target: nested });
  assert.equal(parent.isOpen.value, true);
  parent.handleDocumentMousedown({ target: sibling });
  assert.equal(parent.isOpen.value, false);
  parent.handleTriggerClick();
  unregister();
  parent.handleDocumentMousedown({ target: inside });
  assert.equal(parent.isOpen.value, false);
});

test('provider select uses project Select and retains numeric/JSON option types', async (t) => {
  const year = {
    id: 'year',
    type: 'select',
    defaultValue: 2010,
    options: [
      { value: 1930, label: '1930年' },
      { value: 2010, label: '2010年' },
      { value: 'sensor', label: '自动（需方向传感器）', disabled: true },
    ],
  };
  const aging = {
    id: 'aging',
    type: 'number',
    defaultValue: 0,
    range: { min: 0, max: 100, step: 1, minLabel: '全新', maxLabel: '老化', inverted: true },
  };
  const mode = {
    id: 'mode',
    type: 'boolean',
    defaultValue: true,
    options: [
      { value: false, label: '自动', disabled: true },
      { value: true, label: '手动' },
    ],
  };
  const writes = [];
  const store = vue.reactive({
    dspProviderEnabled: true,
    dspProviderPath: '/engine',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '{"presetId":"record"}',
    impulseResponseEnabled: false,
    getSelectedImpulseResponse: () => null,
    getDspProviderPreset: () => '',
    saveDspProviderPresetSettings: (json) => writes.push(JSON.parse(json)),
  });
  const player = vue.reactive({
    playbackDiagnostics: {
      graph: {
        providerId: 'engine',
        providerPath: '/engine',
        providerManifestJson: JSON.stringify({
          presets: [{ id: 'record', label: '唱片', controls: [year, aging, mode] }],
        }),
      },
    },
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );
  await api.openProviderSettings('record', { currentTarget: null });
  assert.deepEqual(api.providerSelectOptions(year), [
    { value: '1930', label: '1930年' },
    { value: '2010', label: '2010年' },
    { value: '"sensor"', label: '自动（需方向传感器）', disabled: true },
  ]);
  api.setProviderSelect(year, '1930');
  assert.equal(writes.at(-1).controls.year.value, 1930);
  api.setProviderSelect(year, 'invalid');
  api.setProviderSelect(year, '"sensor"');
  api.setProviderSelect(year, ['2010']);
  assert.equal(writes.length, 1);
  assert.equal(api.providerBooleanLabel(mode, false), '自动');
  assert.equal(api.providerBooleanLabel(mode, true), '手动');
  assert.equal(api.providerBooleanDisabled(mode), true);
  api.setProviderControl(mode, false);
  assert.equal(writes.length, 1);
  const structured = {
    id: 'scene',
    type: 'select',
    options: [{ value: { layout: 2 }, label: '双声道' }],
  };
  assert.equal(api.providerSelectOptions(structured)[0].value, '{"layout":2}');
  api.previewProviderControl(aging, 100);
  assert.equal(api.providerControlValue(aging), 100);
  assert.equal(writes.length, 1, 'drag preview does not send a command');
  api.setProviderControl(aging, 100);
  assert.equal(writes.at(-1).controls.aging.value, 100, 'left endpoint keeps API aging=100');
  api.setProviderControl(aging, 0);
  assert.equal(writes.at(-1).controls.aging.value, 0, 'right endpoint keeps API aging=0');
  assert.match(descriptor.template.content, /<Select\s/);
  assert.match(descriptor.template.content, /<Switch\s/);
  assert.doesNotMatch(descriptor.template.content, /<select\s/);
  assert.doesNotMatch(descriptor.template.content, /type="checkbox"/);
  assert.match(descriptor.template.content, /:inverted="control.range\?\.inverted \?\? false"/);
  assert.match(
    descriptor.template.content,
    /control.range.inverted \? control.range.maxLabel : control.range.minLabel/,
  );
});

test('project Select respects disabled state and keeps numeric values', (t) => {
  const props = vue.reactive({
    options: [{ value: 1930, label: '1930年' }],
    modelValue: 1930,
    disabled: true,
    multiple: false,
    filterable: false,
    clearable: false,
    maxTagCount: 1,
    virtualThreshold: 50,
  });
  const { api, events } = setupComponent(t, '../src/renderer/components/ui/Select.vue', props);
  api.handleSelect(props.options[0]);
  api.handleClear({ stopPropagation() {} });
  assert.deepEqual(events, []);
  props.disabled = false;
  api.handleSelect(props.options[0]);
  assert.deepEqual(events, [['update:modelValue', 1930]]);
});

test('歌曲音效面板将原声、人声、伴奏合并为伴唱开关与无级混音滑块', async (t) => {
  const store = vue.reactive({
    dspProviderEnabled: false,
    dspProviderPath: '',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '',
    impulseResponseEnabled: false,
    selectedImpulseResponseId: '',
    impulseResponseFiles: [],
    showAudioEffectBadge: true,
    stemMixingEnabled: false,
    stemBalance: 0,
    getSelectedImpulseResponse: () => null,
    getDspProviderPreset: () => '',
  });
  const calls = [];
  const player = vue.reactive({
    playbackDiagnostics: { graph: null },
    audioEffect: 'none',
    audioEffectApplying: false,
    isLoading: false,
    getSpatialAudioEffectSupport: () => ({ status: 'supported', reason: '' }),
    setStemMixingEnabled: (value) => calls.push(['enabled', value]),
    setStemBalance: (value) => calls.push(['balance', value]),
    previewStemBalance: (value) => calls.push(['preview', value]),
    setAudioEffect: (value) => calls.push(['effect', value]),
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({
          player,
          settingStore: store,
          currentTrack: vue.computed(() => ({ id: 'a' })),
          isResolvedCloudSource: vue.computed(() => false),
          isAudioEffectPresetSelectionDisabled: vue.computed(() => false),
          setAudioEffect: (value) => player.setAudioEffect(value),
        }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );
  assert.deepEqual(
    api.audioEffectOptions.map((option) => option.label),
    ['钢琴', '骨笛', '尤克里里', '唢呐', 'DJ'],
  );
  assert.equal(api.stemMixingEnabled.value, false, '伴唱混音默认关闭');
  assert.equal(api.stemBalance.value, 0, '默认居中在原声');
  assert.equal(api.stemBalanceLabel.value, '原声');
  api.toggleStemMixing(true);
  assert.deepEqual(calls, [['enabled', true]]);
  store.stemMixingEnabled = true;
  api.previewStemBalance(-0.5);
  assert.deepEqual(calls.at(-1), ['preview', -0.5]);
  assert.equal(api.stemBalanceLabel.value, '人声 50%');
  api.commitStemBalance(0.25);
  assert.deepEqual(calls.at(-1), ['balance', 0.25]);
  assert.equal(api.stemBalance.value, 0.25);
  assert.equal(api.stemBalanceLabel.value, '伴奏 25%');
  store.stemMixingEnabled = false;
  player.audioEffect = 'none';
  api.selectAudioEffectPreset('piano');
  assert.deepEqual(calls.at(-1), ['effect', 'piano']);
  player.audioEffect = 'piano';
  api.selectAudioEffectPreset('piano');
  assert.deepEqual(calls.at(-1), ['effect', 'none'], '再次点击当前预设恢复原声');
  store.stemMixingEnabled = true;
  api.commitStemBalance(0.5);
  store.stemMixingEnabled = false;
  assert.equal(api.displayedStemBalance.value, 0, '关闭混音时滑杆显示在原声挡');
  assert.equal(api.stemBalanceLabel.value, '原声');
  store.stemMixingEnabled = true;
  assert.equal(api.displayedStemBalance.value, 0.5, '重新开启时恢复记忆的比例');
  assert.match(descriptor.template.content, /aria-label="伴唱混音"/);
  assert.match(descriptor.template.content, />人声</);
  assert.match(descriptor.template.content, />原声</);
  assert.match(descriptor.template.content, />伴奏</);
  assert.match(descriptor.template.content, /:disabled="effectPresetDisabled"/);
});

test('歌手自动覆盖在音效弹窗中按 effective 展示、可手动切原声且不抢走当前浏览 tab', async (t) => {
  const manualFile = {
    id: 'community-effect-7',
    name: '日常音效',
    kind: 'community-ir',
    source: 'market',
    impulseResponsePath: '/daily.wav',
  };
  const artistFile = {
    id: 'community-effect-9',
    name: '歌手现场',
    kind: 'community-ir',
    source: 'artist',
    artistId: '6811',
    artistName: '张韶涵',
    impulseResponsePath: '/artist.wav',
  };
  const store = vue.reactive({
    dspProviderEnabled: false,
    dspProviderPath: '',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '',
    impulseResponseEnabled: false,
    selectedImpulseResponseId: '',
    impulseResponseFiles: [manualFile, artistFile],
    artistAutoEffectOverrideId: null,
    artistEffectAutoSwitchEnabled: false,
    getSelectedImpulseResponse() {
      return (
        this.impulseResponseFiles.find((item) => item.id === this.selectedImpulseResponseId) ?? null
      );
    },
    getImpulseResponseMix: () => 1,
    getDspProviderPreset: () => '',
    rememberDspProviderPreset() {},
    selectOriginalSpatialAudio() {
      this.artistAutoEffectOverrideId = null;
      this.impulseResponseEnabled = false;
    },
  });
  const player = vue.reactive({
    playbackDiagnostics: { graph: null },
    getSpatialAudioEffectSupport: () => ({ status: 'supported', reason: '' }),
    selectSpatialAudioEffect: () => true,
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': {
        useAudioEffectPlaza: () => ({ ensureLoaded() {}, selectCategory() {} }),
      },
    },
  );

  api.selectTab('plaza');
  assert.equal(api.activeTab.value, 'plaza');

  store.artistAutoEffectOverrideId = artistFile.id;
  await vue.nextTick();
  assert.equal(api.selectedImpulseResponse.value?.id, artistFile.id);
  assert.equal(api.impulseResponseActive.value, true);
  assert.equal(api.impulseResponseSelected.value, true);
  assert.equal(api.currentPlaybackEffectSelection.value.name, '歌手现场');
  assert.match(api.currentPlaybackEffectSelection.value.detail, /歌手自动启用/);
  assert.equal(api.activeTab.value, 'plaza', '自动套用不得把用户从音效广场切走');
  assert.equal(store.selectedImpulseResponseId, '', '底层手动选择保持不变');

  // 底层是原声时点击原声也必须能结束自动覆盖。
  api.selectOriginalSound();
  assert.equal(store.artistAutoEffectOverrideId, null);
  assert.equal(api.currentPlaybackEffectSelection.value.active, false);

  api.setArtistEffectAutoSwitch(true);
  assert.equal(store.artistEffectAutoSwitchEnabled, true);
  api.setArtistEffectAutoSwitch(false);
  assert.equal(store.artistEffectAutoSwitchEnabled, false);

  assert.match(
    descriptor.template.content,
    /v-if="group\.id === 'artist'" class="artist-auto-switch-row"/,
  );
  assert.match(descriptor.template.content, /@update:model-value="setArtistEffectAutoSwitch"/);

  const plazaSource = readFileSync(
    new URL('../src/renderer/components/player/EffectPlaza.vue', import.meta.url),
    'utf8',
  );
  assert.match(plazaSource, /:model-value="plaza\.artistEffectAutoSwitchEnabled"/);
  assert.match(plazaSource, /@update:model-value="plaza\.setArtistEffectAutoSwitchEnabled"/);
  assert.ok(!plazaSource.includes('不会按歌曲歌手自动切换'));
});
test('provider preset slider keeps dirty value during pending and never dims provider cards', async (t) => {
  const control = {
    id: 'aging',
    label: '老化程度',
    type: 'number',
    ownership: 'provider',
    defaultValue: 0,
    range: { min: 0, max: 100, step: 1 },
  };
  const writes = [];
  const bankJson = '{"presetId":"wide","controls":{"aging":{"value":7}}}';
  const store = vue.reactive({
    dspProviderEnabled: true,
    dspProviderId: 'engine',
    dspProviderPath: '/engine',
    dspProviderMode: 'speaker',
    dspProviderPresetJson: '{"presetId":"record","controls":{"aging":{"value":20}}}',
    impulseResponseEnabled: false,
    selectedImpulseResponseId: '',
    impulseResponseFiles: [
      { id: 'local-ir', name: '本地混响', kind: 'imported-ir', impulseResponsePath: '/ir.wav' },
    ],
    artistAutoEffectOverrideId: null,
    getSelectedImpulseResponse: () => null,
    getDspProviderPreset: (_engine, id) => (id === 'wide' ? bankJson : ''),
    saveDspProviderPresetSettings(json) {
      writes.push(json);
      this.dspProviderPresetJson = json;
    },
    rememberDspProviderPreset() {},
    selectDspProviderPreset() {},
  });
  const player = vue.reactive({
    spatialAudioEffectApplying: false,
    playbackDiagnostics: {
      graph: {
        providerId: 'engine',
        providerPath: '/engine',
        providerMode: 'speaker',
        providerPresetJson: store.dspProviderPresetJson,
        providerStateJson: JSON.stringify({
          presetId: 'record',
          controls: { aging: { value: 20, ownership: 'provider' } },
        }),
        providerManifestJson: JSON.stringify({
          displayName: '测试引擎',
          presets: [
            { id: 'record', label: '唱片', controls: [control] },
            { id: 'wide', label: '宽广', controls: [control] },
          ],
        }),
      },
    },
    dspProviderInspection: null,
    getSpatialAudioEffectSupport: () => ({ status: 'unsupported', reason: '当前引擎不支持 IR' }),
    selectSpatialAudioEffectCalls: [],
    selectSpatialAudioEffect(id, options) {
      this.selectSpatialAudioEffectCalls.push([id, options]);
      return true;
    },
  });
  const { api, descriptor } = setupComponent(
    t,
    '../src/renderer/components/player/EffectPopover.vue',
    {},
    {
      '@/composables/usePlayerControls': {
        usePlayerControls: () => ({ player, settingStore: store }),
      },
      '@/composables/useAudioEffectPlaza': { useAudioEffectPlaza: () => ({}) },
    },
  );

  await api.openProviderSettings('record', { currentTarget: null });
  assert.equal(api.providerSettingsOpen.value, true);
  assert.equal(api.showProviderPresetSavedNote.value, false, '正在生效的预设不显示滑杆提示');
  assert.doesNotMatch(descriptor.template.content, /滑杆松手后生效/);
  assert.match(descriptor.template.content, /参数自动保存，选用此音效时生效/);

  // 拖动中外部快照短暂回到旧值，dirty 草稿不被覆盖。
  api.previewProviderControl(control, 55);
  assert.equal(api.providerControlValue(control), 55);
  store.dspProviderPresetJson = '{"presetId":"record","controls":{"aging":{"value":30}}}';
  await vue.nextTick();
  assert.equal(api.providerControlValue(control), 55, 'dirty slider does not snap back');

  // pending 期间锁输入但卡片不降透明度、数值保持已提交目标。
  player.spatialAudioEffectApplying = true;
  assert.equal(api.providerControlDisabled(control), true);
  assert.equal(api.providerControlDimmed(control), false);
  const writeCountBeforePending = writes.length;
  api.setProviderControl(control, 80);
  assert.equal(writes.length, writeCountBeforePending);
  assert.match(descriptor.template.content, /'is-disabled': providerControlDimmed\(control\)/);
  assert.match(descriptor.styles[0].content, /--slider-disabled-opacity:\s*1/);

  player.spatialAudioEffectApplying = false;
  api.setProviderControl(control, 60);
  assert.equal(api.providerControlValue(control), 60);
  assert.equal(JSON.parse(writes.at(-1)).controls.aging.value, 60);

  await api.closeProviderSettings();
  await api.openProviderSettings('wide', { currentTarget: null });
  assert.equal(api.showProviderPresetSavedNote.value, true, '非当前预设显示自动保存提示');

  // 纯 IR 即使当前引擎不支持 IR 也可选（交给内置卷积），并传 preferBuiltIn:true。
  const pureIr = store.impulseResponseFiles[0];
  assert.equal(api.myEffectFileDisabled(pureIr), false);
  assert.equal(api.myEffectFileReason(pureIr), '');
  api.selectImpulseResponse(pureIr.id);
  assert.deepEqual(player.selectSpatialAudioEffectCalls.at(-1), [
    pureIr.id,
    { preferBuiltIn: true },
  ]);
});
