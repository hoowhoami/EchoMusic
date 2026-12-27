import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc';
import * as loudness from '../src/shared/loudness.ts';
import * as audio from '../src/shared/audio.ts';
import * as playback from '../src/shared/playback.ts';
import * as songQuality from '../src/renderer/utils/song.ts';

const requireSync = createRequire(import.meta.url);
const logger = { info() {}, warn() {}, error() {}, debug() {}, log() {} };

function compile(file, mocks = {}, windowMock = undefined) {
  const code = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', code)(
    (name) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith('.') || name.startsWith('@/')) {
        throw new Error(`Unmocked dependency: ${name}`);
      }
      return requireSync(name);
    },
    module,
    module.exports,
    windowMock,
  );
  return module.exports;
}

test('PlayerEngine.setOutputGainDb 收敛到 0~6 dB、0.1 步进且与音量/响度均衡独立', () => {
  const calls = [];
  const bridge = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === 'string' && prop.startsWith('on')) return () => () => {};
        if (prop === 'setOutputGainDb') {
          return (db) => {
            calls.push(['outputGain', db]);
            return Promise.resolve();
          };
        }
        if (prop === 'setVolume') {
          return (volume) => {
            calls.push(['volume', volume]);
            return Promise.resolve();
          };
        }
        if (prop === 'setNormalizationGain') {
          return (gainDb) => {
            calls.push(['normalization', gainDb]);
            return Promise.resolve();
          };
        }
        return undefined;
      },
    },
  );
  const { PlayerEngine } = compile(
    '../src/renderer/utils/player.ts',
    {
      './logger': logger,
      '../../shared/loudness': loudness,
      '../../shared/audio': audio,
      '../../shared/playback': playback,
    },
    { electron: { player: bridge } },
  );
  const engine = new PlayerEngine();

  // 默认 0 dB 重复下发被去重。
  engine.setOutputGainDb(0);
  assert.equal(calls.length, 0);

  engine.setOutputGainDb(3.71);
  assert.deepEqual(calls.pop(), ['outputGain', 3.7]);
  engine.setOutputGainDb(3.7);
  assert.equal(calls.length, 0);

  engine.setOutputGainDb(Number.NaN);
  engine.setOutputGainDb(Number.POSITIVE_INFINITY);
  assert.equal(calls.length, 0);

  engine.setOutputGainDb(7);
  assert.deepEqual(calls.pop(), ['outputGain', 6]);
  engine.setOutputGainDb(-2);
  assert.deepEqual(calls.pop(), ['outputGain', 0]);

  // 补偿变化不触碰用户音量与响度均衡；反过来音量变化也不重置补偿。
  calls.length = 0;
  engine.setOutputGainDb(3.7);
  engine.setVolume(50);
  assert.deepEqual(calls, [
    ['outputGain', 3.7],
    ['volume', 50],
  ]);
});

test('PlayerController 输出补偿立即直发原生、不进串行队列并在原生重初始化后恢复', () => {
  const { PlayerController } = compile('../src/main/player/controller.ts', {
    electron: { app: {} },
    '../logger': logger,
    './embeddedMetadata': { getEmbeddedCoverCache: () => ({}) },
    '../native/logging': { registerNativeLogHandler() {} },
    '../networkSettings': {
      refreshNetworkSettingsFromStorage: () => ({
        playerNetworkTimeoutSecs: 30,
        playerUserAgent: 'output-gain-test',
      }),
    },
    '../storage/persistedStores': { getPersistedRendererSettings: () => ({}) },
    '../networkPolicy': { resolveNativeProxyUrls: async () => [] },
    '../dohResolver': { getDohResolverUrls: () => [] },
    '../../shared/audioEffectSupport': { normalizeConvolutionMix: (value) => value },
    '../../shared/audio': audio,
  });
  const controller = new PlayerController();
  Object.defineProperty(controller, 'available', { get: () => true });
  // 原生尚未启动时下发只缓存、不抛错。
  controller.setOutputGainDb(3.71);

  const received = [];
  const fakeAddon = {
    registerEventHandler() {},
    initialize() {
      received.push(['initialize']);
    },
    setOutputGainDb(db) {
      received.push(['outputGain', db]);
      return true;
    },
    destroy() {},
  };
  controller.loadAddon = () => fakeAddon;
  // 若补偿下发误入串行队列 enqueue，这里直接抛错暴露。
  controller.enqueue = () => {
    throw new Error('output gain must not enter serial command queue');
  };

  assert.equal(controller.start(), true);
  assert.deepEqual(received, [['initialize'], ['outputGain', 3.7]]);

  controller.setOutputGainDb(6.5);
  assert.deepEqual(received.pop(), ['outputGain', 6]);
  controller.setOutputGainDb(Number.NaN);
  assert.equal(received.length, 2);

  // 模拟原生重启（start 会 destroy 并重新 loadAddon + initialize），补偿应自动恢复。
  controller.setOutputGainDb(2.4);
  assert.equal(controller.start(), true);
  assert.deepEqual(received.at(-1), ['outputGain', 2.4]);
});

function loadVueModule(source, imports) {
  const { code } = transformSync(source, { loader: 'ts', format: 'cjs' });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (id) => imports[id] ?? {},
    module,
    module.exports,
  );
  return module.exports;
}

test('「播放体验」输出增益补偿滑杆参数与位置符合口径且纳入搜索关键词', (t) => {
  const file = '../src/renderer/views/settings/components/PlaybackSettingsSection.vue';
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: 'output-gain-settings-test' });
  const compiled = compileTemplate({
    source: descriptor.template.content,
    filename: descriptor.filename,
    id: 'output-gain-settings-test',
    compilerOptions: { bindingMetadata: script.bindings },
  });
  assert.deepEqual(compiled.errors, []);
  const { render } = loadVueModule(compiled.code, { vue });

  const settingStore = vue.reactive({
    volumeNormalization: false,
    volumeNormalizationLufs: -14,
    outputGainDb: 0,
    domainAffinityEnabled: false,
    effectiveTrackTransitionMode: 'none',
    fadeCrossSecs: 0,
  });
  const setupApi = vue.effectScope().run(() => {
    const setupModule = loadVueModule(script.content, {
      vue: { ...vue, onMounted() {} },
      '@/stores/setting': { useSettingStore: () => settingStore },
      '@/stores/player': {
        usePlayerStore: () => ({ currentResolvedAudioLoudness: null }),
      },
      '@/utils/song': songQuality,
      '../../../../shared/loudness': loudness,
      '../../../../shared/trackTransition': {
        MAX_FADE_CROSS_SECS: 10,
        TRACK_TRANSITION_OPTIONS: [],
      },
      '../constants': {
        audioQualityOptions: [],
        sectionTitles: new Proxy({}, { get: () => ({ label: '' }) }),
      },
    });
    return setupModule.default.setup({}, { expose() {}, emit() {}, attrs: {}, slots: {} });
  });
  t.after(() => {});

  const SliderStub = { name: 'Slider' };
  const bindings = {
    ...setupApi,
    settingStore,
    Slider: SliderStub,
  };
  const sliderNodes = [];
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    const label = node.props?.['aria-label'] ?? node.props?.ariaLabel;
    if (node.type === SliderStub && label === '输出增益补偿') {
      sliderNodes.push(node);
    }
    if (Array.isArray(node.children)) visit(node.children);
    else if (node.children?.default) visit(node.children.default());
  };
  visit(render({}, [], {}, bindings, {}, {}));

  assert.equal(sliderNodes.length, 1);
  const props = sliderNodes[0].props;
  assert.equal(props.min, 0);
  assert.equal(props.max, 6);
  assert.equal(props.step, 0.1);
  assert.ok(props.showValue === true || props.showValue === '' || props['show-value'] === '');
  assert.equal(props['value-suffix'] ?? props.valueSuffix, ' dB');

  // 拖杆收敛到 0.1 精度与 0~6 边界，并写回设置存储。
  setupApi.handleOutputGainDbSlider(3.71);
  assert.equal(settingStore.outputGainDb, 3.7);
  setupApi.handleOutputGainDbSlider(9);
  assert.equal(settingStore.outputGainDb, 6);
  setupApi.handleOutputGainDbSlider(-1);
  assert.equal(settingStore.outputGainDb, 0);
  setupApi.handleOutputGainDbSlider(Number.NaN);
  assert.equal(settingStore.outputGainDb, 0);

  // 顺序位于参考响度之后、域名亲和性之前。
  const lufsIndex = source.indexOf('参考响度');
  const gainIndex = source.indexOf('<h3 class="font-semibold">输出增益补偿</h3>');
  const affinityIndex = source.indexOf('<h3 class="font-semibold">域名亲和性</h3>');
  assert.ok(lufsIndex > 0 && lufsIndex < gainIndex && gainIndex < affinityIndex);
  assert.ok(source.includes('提高本机音量，增益过高可能失真'));

  const settingsSource = readFileSync(
    new URL('../src/renderer/views/Settings.vue', import.meta.url),
    'utf8',
  );
  const playbackSection = settingsSource.slice(
    settingsSource.indexOf("id: 'playback'"),
    settingsSource.indexOf("id: 'spatialAudio'"),
  );
  assert.ok(playbackSection.includes("'输出增益补偿'"));
  assert.ok(playbackSection.includes("'dB'"));
});
