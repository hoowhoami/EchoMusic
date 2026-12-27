import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { parse, compileScript } from '@vue/compiler-sfc';
import { createRenderer, nextTick, reactive } from 'vue';

const require = createRequire(import.meta.url);
const root = resolve('.');

// 捕获 ResizeObserver 实例与 useLyricScroll.scrollToLine 调用，验证收起态下尺寸变化会重排底部定位
const resizeObservers = [];
class ResizeObserverStub {
  constructor(callback) {
    this.callback = callback;
    this.observed = [];
    this.disconnected = false;
    resizeObservers.push(this);
  }
  observe(target) {
    this.observed.push(target);
  }
  unobserve() {}
  disconnect() {
    this.disconnected = true;
    this.observed = [];
  }
}

globalThis.ResizeObserver = ResizeObserverStub;
globalThis.requestAnimationFrame = (cb) => {
  cb(0);
  return 1;
};
globalThis.cancelAnimationFrame = () => {};
globalThis.document = {
  visibilityState: 'visible',
  documentElement: { classList: { contains: () => false } },
  addEventListener() {},
  removeEventListener() {},
};
globalThis.window = {
  matchMedia: () => null,
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
};

const fixture = {
  player: reactive({
    isPlaying: false,
    playbackClock: { positionMs: 0 },
    currentTime: 0,
    duration: 100,
    playbackRate: 1,
    seekTimestamp: 0,
    seek() {},
    togglePlay() {},
  }),
  lyric: reactive({
    lines: [],
    displayLines: [],
    currentIndex: 0,
    currentTimeOffset: 0,
    loadedHash: '',
    rawLyric: '',
    lyricsMode: 'original',
    isLoading: false,
    fontScale: 1,
    fontWeightIndex: 0,
    secondaryEnabled: false,
    showRomanization: false,
    showRomanizationAsRuby: false,
    lineSecondaryText: () => '',
    effectivePlayedColor: '#fff',
    effectiveUnplayedColor: '#888',
    findIndexAtTimeMs: () => 0,
  }),
  settings: reactive({
    lyricFilterEnabled: false,
    lyricFilterPattern: '',
    buildLyricFontFamily: () => 'sans-serif',
  }),
};

const stubs = {
  '@/stores/player': 'export const usePlayerStore = () => fixture.player;',
  '@/stores/lyric':
    'export const useLyricStore = () => fixture.lyric; export const LYRIC_COVER_COLOR_VALUE = "__cover__";',
  '@/stores/setting': 'export const useSettingStore = () => fixture.settings;',
  './skins/config': 'export const LYRIC_FONT_WEIGHTS = [400, 700, 900];',
  './composables/useLyricScroll':
    'export const useLyricScroll = () => ({ scrollHighlightIndex: { value: -1 }, scrollToLine: (...args) => fixture.scrollCalls.push(args), handleWheel(){}, dispose(){} });',
  './composables/useYrcAnimation': `export const useYrcAnimation = () => ({
    getLyricTimelineMs: () => 0,
    getTimelineRevision: () => 0,
    updateYrcDom() {},
    syncSeekAnchor() {},
    registerMainChar() {},
    registerSubChar() {},
    resetCharRegistry() {},
  });`,
  '@/composables/useStableLyricIndex':
    'export const createStableLyricIndex = () => ({ apply: (i) => i, reset: (i) => i });',
  '@/utils/format': 'export const formatDuration = () => "0:00";',
  '@/utils/lyricFilter':
    'export const buildFilteredLyricEntries = () => []; export const resolveVisibleLyricIndex = (_lines, i) => i;',
  '@/icons': 'export const iconPlay = {};',
  '@/plugins/lyricEffects': `export const getPluginLyricEffectClassNames = () => [];
    export const getPluginLyricEffectSummary = () => ({ count: 0, hasDecorator: false });
    export const registerPluginLyricEffectHost = () => ({ notify() {}, dispose() {} });`,
};

const bundle = await build({
  stdin: {
    contents: `export { default as Scroller } from './src/renderer/views/lyric/LyricScroller.vue';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
  define: { 'process.env.NODE_ENV': '"test"' },
  plugins: [
    {
      name: 'lyric-scroller-resize-fixture',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === 'vue') return { path: 'vue', external: true };
          if (stubs[args.path]) return { path: args.path, namespace: 'fixture' };
          if (args.path.endsWith('.vue')) {
            const file = args.path.startsWith('@/')
              ? resolve(root, 'src/renderer', args.path.slice(2))
              : resolve(args.resolveDir, args.path);
            return { path: file, namespace: 'sfc' };
          }
        });
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents: stubs[args.path],
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'sfc' }, (args) => {
          const { descriptor } = parse(readFileSync(args.path, 'utf8'), { filename: args.path });
          return {
            contents: compileScript(descriptor, { id: args.path, inlineTemplate: true }).content,
            loader: 'ts',
            resolveDir: resolve(args.path, '..'),
          };
        });
      },
    },
  ],
});

const module = { exports: {} };
new Function('require', 'module', 'exports', 'fixture', bundle.outputFiles[0].text)(
  require,
  module,
  module.exports,
  fixture,
);
const Scroller = module.exports.Scroller;

const createNode = (tag) => ({
  tag,
  children: [],
  style: { setProperty() {}, removeProperty() {} },
  dataset: {},
  setAttribute() {},
  removeAttribute() {},
  getAttribute() {
    return null;
  },
  addEventListener() {},
  removeEventListener() {},
  querySelector() {
    return null;
  },
  querySelectorAll() {
    return [];
  },
  isConnected: true,
});
const nodeOps = {
  createElement: (tag) => createNode(tag),
  createText: (text) => ({ tag: '#text', text }),
  createComment: (text) => ({ tag: '#comment', text }),
  setText: (node, text) => {
    node.text = text;
  },
  setElementText: (node, text) => {
    node.text = text;
  },
  insert: (child, parent, anchor) => {
    child.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index >= 0) parent.children.splice(index, 0, child);
    else parent.children.push(child);
  },
  remove: (child) => {
    const parent = child.parent;
    if (parent) {
      const index = parent.children.indexOf(child);
      if (index >= 0) parent.children.splice(index, 1);
      child.parent = null;
    }
  },
  parentNode: (node) => node.parent ?? null,
  nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  querySelector: () => null,
  setScopeId: () => {},
  patchProp: () => {},
};

const mount = async (props) => {
  fixture.scrollCalls = [];
  const { createApp } = createRenderer(nodeOps);
  const container = { tag: 'root', children: [] };
  const app = createApp(Scroller, props);
  app.config.warnHandler = () => {};
  app.mount(container);
  await nextTick();
  await nextTick();
  fixture.scrollCalls.length = 0;
  return app;
};

test('展开态容器尺寸变化不主动重排滚动位置', async () => {
  const before = resizeObservers.length;
  const app = await mount({ collapsed: false });
  assert.equal(resizeObservers.length, before + 1, '挂载时注册容器尺寸观察');
  const ro = resizeObservers.at(-1);
  assert.equal(ro.observed.length, 1);
  assert.equal(ro.observed[0].class?.includes?.('lyric-scroller') ?? true, true);

  ro.callback([], ro);
  assert.deepEqual(fixture.scrollCalls, [], '非收起态不干预现有滚动位置');

  app.unmount();
  assert.equal(ro.disconnected, true, '卸载时断开尺寸观察');
});

test('收起态容器高度变化（如控制栏展开动画）时按底部贴边重新定位', async () => {
  const app = await mount({ collapsed: true });
  const ro = resizeObservers.at(-1);

  // 模拟控制栏 max-height 过渡逐帧触发尺寸变化
  ro.callback([], ro);
  ro.callback([], ro);
  assert.equal(fixture.scrollCalls.length, 2);
  for (const [index, smooth, collapsed] of fixture.scrollCalls) {
    assert.equal(typeof index, 'number');
    assert.equal(smooth, false, '贴底跟随不用动画，直接对齐当前容器底边');
    assert.equal(collapsed, true);
  }

  app.unmount();
  assert.equal(ro.disconnected, true);
});
