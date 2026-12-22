import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { parse, compileScript } from 'vue/compiler-sfc';
import { createRenderer, createSSRApp, defineComponent, h, markRaw, nextTick, reactive } from 'vue';
import { renderToString } from 'vue/server-renderer';

const require = createRequire(import.meta.url);
const cache = new Map();

function load(path, overrides = {}) {
  path = resolve(path);
  if (cache.has(path)) return cache.get(path);
  let source = readFileSync(path, 'utf8');
  if (path.endsWith('.vue')) {
    if (!source.includes('<script')) source = '<script setup>defineOptions({});</script>' + source;
    const { descriptor } = parse(source);
    source = compileScript(descriptor, { id: path, inlineTemplate: true }).content;
  }
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
  )(
    (id) => {
      if (id in overrides) return overrides[id];
      if (id.startsWith('@/')) {
        const relative = `src/renderer/${id.slice(2)}`;
        return load(
          relative.endsWith('.vue') || relative.endsWith('.ts') ? relative : `${relative}.ts`,
          overrides,
        );
      }
      if (id.startsWith('.')) {
        const relative = resolve(dirname(path), id);
        return load(
          relative.endsWith('.vue') || relative.endsWith('.ts') ? relative : `${relative}.ts`,
          overrides,
        );
      }
      return require(id);
    },
    module,
    module.exports,
  );
  cache.set(path, module.exports);
  return module.exports;
}

const Overlay = load('src/renderer/components/player/AbLoopProgressOverlay.vue').default;
const render = (component, props = {}) =>
  renderToString(createSSRApp({ render: () => h(component, props) }));

test('进度条 AB 循环装饰按可用性、开关与预览态展示', async () => {
  const loop = (overrides = {}) => ({
    available: true,
    enabled: true,
    startMs: 0,
    endMs: 60000,
    ...overrides,
  });
  const full = await render(Overlay, { loop: loop(), duration: 60 });
  assert.match(full, /progress-ab-loop/);
  assert.match(full, /progress-ab-span/);
  assert.match(full, /progress-ab-start/);
  assert.match(full, /progress-ab-end/);
  assert.match(full, /opacity:1/);

  const closedPreview = await render(Overlay, {
    loop: loop({ enabled: false }),
    duration: 60,
    preview: true,
  });
  assert.match(closedPreview, /progress-ab-loop/);
  assert.match(closedPreview, /progress-ab-span/);
  assert.match(closedPreview, /opacity:0\.55/);

  const closedBar = await render(Overlay, {
    loop: loop({ enabled: false }),
    duration: 60,
    preview: false,
  });
  assert.doesNotMatch(closedBar, /progress-ab-loop/);

  const unsetPreview = await render(Overlay, {
    loop: { available: true, enabled: false, startMs: -1, endMs: -1 },
    duration: 60,
    preview: true,
  });
  assert.doesNotMatch(unsetPreview, /progress-ab-loop/);

  const unavailable = await render(Overlay, {
    loop: loop({ available: false }),
    duration: 60,
  });
  assert.doesNotMatch(unavailable, /progress-ab-loop/);

  const startOnly = await render(Overlay, {
    loop: loop({ enabled: false, endMs: -1, startMs: 15000 }),
    duration: 60,
    preview: true,
  });
  assert.match(startOnly, /progress-ab-start/);
  assert.doesNotMatch(startOnly, /progress-ab-end/);
  assert.doesNotMatch(startOnly, /progress-ab-span/);
});

test('进度条 AB 循环装饰在客户端从非激活切换为激活后正确测量宽度并响应尺寸变化', async (t) => {
  const oldResizeObserver = globalThis.ResizeObserver;
  const observers = [];
  globalThis.ResizeObserver = class MockResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(el) {
      this.observed.push(el);
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      this.callback();
    }
  };
  t.after(() => {
    globalThis.ResizeObserver = oldResizeObserver;
  });

  const makeNode = (type, text = '') =>
    markRaw({
      type,
      text,
      children: [],
      props: {},
      style: {},
      parent: null,
      clientWidth: 400,
    });
  const clientRenderer = createRenderer({
    createElement: makeNode,
    createText: (text) => makeNode('#text', text),
    createComment: (text) => makeNode('#comment', text),
    setText: (el, text) => {
      el.text = text;
    },
    setElementText: (el, text) => {
      el.text = text;
      el.children = [];
    },
    parentNode: (el) => el.parent,
    nextSibling: (el) => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
    patchProp: (el, key, _prev, value) => {
      el.props[key] = value;
      if (key === 'style') el.style = value || {};
    },
    insert(el, parent, anchor = null) {
      if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
      el.parent = parent;
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, el);
    },
    remove(el) {
      if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
      el.parent = null;
    },
  });
  const flatten = (node) => [node, ...node.children.flatMap(flatten)];
  const findByClass = (tree, className) =>
    flatten(tree).find((item) => item.props.class === className);

  const state = reactive({
    loop: { available: true, enabled: false, startMs: -1, endMs: -1 },
    duration: 60,
    preview: false,
  });
  const tree = makeNode('root');
  const app = clientRenderer.createApp({
    render: () =>
      h(Overlay, { loop: state.loop, duration: state.duration, preview: state.preview }),
  });
  app.mount(tree);
  t.after(() => app.unmount());
  await nextTick();

  // 初始挂载时 active 为 false，不渲染也不绑定观测器
  assert.equal(findByClass(tree, 'progress-ab-loop'), undefined);
  assert.equal(observers.length, 0);

  // 后续激活后，立即按真实 clientWidth(400) 计算几何并绑定 ResizeObserver
  state.loop = { available: true, enabled: true, startMs: 15000, endMs: 45000 };
  await nextTick();
  await nextTick();
  const rootEl = findByClass(tree, 'progress-ab-loop');
  assert.ok(rootEl);
  assert.equal(observers.length, 1);
  assert.equal(observers[0].observed[0], rootEl);
  assert.equal(findByClass(tree, 'progress-ab-span')?.style.left, '100px');
  assert.equal(findByClass(tree, 'progress-ab-span')?.style.width, '200px');
  assert.equal(findByClass(tree, 'progress-ab-start')?.style.left, '99px');
  assert.equal(findByClass(tree, 'progress-ab-end')?.style.left, '299px');

  // 容器缩放后 ResizeObserver 回调同步更新几何
  rootEl.clientWidth = 200;
  observers[0].trigger();
  await nextTick();
  assert.equal(findByClass(tree, 'progress-ab-span')?.style.left, '50px');
  assert.equal(findByClass(tree, 'progress-ab-span')?.style.width, '100px');

  // 关闭循环移除节点时断开观测器，避免泄漏
  state.loop = { available: true, enabled: false, startMs: 15000, endMs: 45000 };
  await nextTick();
  assert.equal(observers[0].disconnected, true);
});

test('AB 循环弹窗按 Next 文案展示状态、打点与操作按钮', async () => {
  const playerState = reactive({
    abLoop: { available: true, enabled: false, startMs: 28000, endMs: 36000 },
    duration: 60,
    currentTime: 28,
    currentTrackSnapshot: { name: '测试歌曲' },
    configureAbLoop() {},
    markAbLoop() {},
  });
  let lastProgressProps = null;
  const PopoverStub = defineComponent({
    name: 'PopoverStub',
    setup(_, { slots, expose }) {
      expose({ close() {}, open() {} });
      return () => h('div', { class: 'popover-stub' }, [slots.trigger?.(), slots.default?.()]);
    },
  });
  const ButtonStub = defineComponent({
    name: 'ButtonStub',
    props: { disabled: Boolean, tooltip: String },
    setup(props, { slots, attrs }) {
      return () =>
        h(
          'button',
          {
            'data-stub': 'button',
            disabled: props.disabled || undefined,
            'aria-label': attrs['aria-label'],
            'data-tooltip': props.tooltip,
          },
          slots.default?.(),
        );
    },
  });
  const PassStub = (name, tag = 'span') =>
    defineComponent({
      name,
      setup(_, { slots, attrs }) {
        return () => h(tag, attrs, slots.default?.());
      },
    });
  const SwitchStub = defineComponent({
    name: 'SwitchStub',
    props: { modelValue: Boolean, disabled: Boolean },
    setup(props) {
      return () =>
        h('button', {
          'data-stub': 'switch',
          role: 'switch',
          'aria-checked': props.modelValue ? 'true' : 'false',
          disabled: props.disabled || undefined,
          'aria-label': '启用 AB 循环',
        });
    },
  });
  const PlayerProgressStub = defineComponent({
    name: 'PlayerProgressStub',
    props: { edgeToEdge: Boolean, previewAbLoop: Boolean },
    setup(props) {
      return () => {
        lastProgressProps = { ...props };
        return h('div', {
          'data-stub': 'progress',
          'data-edge-to-edge': String(props.edgeToEdge),
          'data-preview-ab-loop': String(props.previewAbLoop),
        });
      };
    },
  });

  const asDefault = (component) => ({ __esModule: true, default: component });
  const AbLoopPopover = load('src/renderer/components/player/AbLoopPopover.vue', {
    '@iconify/vue': { Icon: PassStub('IconStub') },
    '@/components/ui/Popover.vue': asDefault(PopoverStub),
    '@/components/ui/Button.vue': asDefault(ButtonStub),
    '@/components/ui/Badge.vue': asDefault(PassStub('BadgeStub')),
    '@/components/ui/Switch.vue': asDefault(SwitchStub),
    '@/components/ui/Tag.vue': asDefault(PassStub('TagStub')),
    '@/components/player/PlayerProgress.vue': asDefault(PlayerProgressStub),
    '@/icons': { iconRepeat: { body: '<path />' } },
    '@/stores/player': { usePlayerStore: () => playerState },
    '@/stores/lyric': { useLyricStore: () => ({ displayLines: [], currentTimeOffset: 0 }) },
    '@/stores/setting': {
      useSettingStore: () => ({ lyricFilterEnabled: false, lyricFilterPattern: '' }),
    },
    '@/composables/useLyricTimeline': { findLyricIndexAtTimeMs: () => -1 },
    '@/utils/lyricFilter': { resolveVisibleLyricIndex: () => -1 },
  }).default;

  const renderPopover = () => render(AbLoopPopover, { showBadge: true });

  let html = await renderPopover();
  assert.match(html, /AB 循环/);
  assert.match(html, /循环时长 8 秒/);
  assert.match(html, /起点/);
  assert.match(html, /终点/);
  assert.match(html, /00:28\.0/);
  assert.match(html, /00:36\.0/);
  assert.match(html, /设为当前/);
  assert.match(html, /−0\.1 秒/);
  assert.match(html, /\+0\.1 秒/);
  assert.match(html, /清除/);
  assert.match(html, /aria-label="将起点设为当前时间"/);
  assert.match(html, /aria-label="将终点设为当前时间"/);
  assert.match(html, /aria-label="启用 AB 循环"/);
  assert.match(html, /data-edge-to-edge="true"/);
  assert.match(html, /data-preview-ab-loop="true"/);
  assert.match(html, /data-tooltip="AB 循环"/);
  assert.deepEqual(lastProgressProps, { edgeToEdge: true, previewAbLoop: true });

  playerState.abLoop.startMs = -1;
  playerState.abLoop.endMs = -1;
  html = await renderPopover();
  assert.match(html, /请设置起点 A/);
  assert.match(html, /--:--\.-/);
  assert.match(html, /data-stub="switch"[^>]*disabled/);

  playerState.abLoop.startMs = 28000;
  html = await renderPopover();
  assert.match(html, /请设置终点 B/);

  playerState.abLoop.startMs = 36000;
  playerState.abLoop.endMs = 28000;
  html = await renderPopover();
  assert.match(html, /终点 B 必须晚于起点 A/);

  playerState.abLoop.startMs = 28000;
  playerState.abLoop.endMs = 36000;
  playerState.abLoop.enabled = true;
  html = await renderPopover();
  assert.match(html, /aria-checked="true"/);
});

test('播放栏、歌词页与更多菜单接入 AB 循环操作与徽标色调', async () => {
  const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  for (const file of [
    'src/renderer/layouts/PlayerBar.vue',
    'src/renderer/views/lyric/LyricPlayerControls.vue',
  ]) {
    const source = read(file);
    assert.match(source, /id: 'ab-loop'/);
    assert.match(source, /title: 'AB 循环'/);
    assert.match(source, /component: 'ab-loop'/);
    assert.match(source, /defaultPlacement: 'more'/);
    assert.match(source, /order: 45/);
    assert.match(source, /AbLoopPopover/);
  }
  const playerProgress = read('src/renderer/components/player/PlayerProgress.vue');
  assert.match(playerProgress, /AbLoopProgressOverlay/);
  assert.match(playerProgress, /preview-ab-loop|previewAbLoop/);
  const lyricControls = read('src/renderer/views/lyric/LyricPlayerControls.vue');
  assert.match(lyricControls, /AbLoopProgressOverlay/);
  const moreMenu = read('src/renderer/layouts/PlayerBarMoreMenu.vue');
  assert.match(moreMenu, /'ab-loop'/);
  assert.match(moreMenu, /AbLoopPopover/);
  const mini = read('src/renderer/miniPlayer/MiniPlayerView.vue');
  assert.match(mini, /AbLoopProgressOverlay/);
  assert.match(mini, /playback\?\.abLoop/);
  const taskbar = read('src/renderer/taskbarPlayer/TaskbarPlayerView.vue');
  assert.match(taskbar, /AbLoopProgressOverlay/);
  assert.match(taskbar, /playback\.abLoop/);

  const actionsSource = read('src/renderer/layouts/playerBarActions.ts')
    .replace(/^import type [^\n]*\r?\n/gm, '')
    .replace(/^export /gm, '');
  const { code } = transformSync(`${actionsSource}\nreturn { getPlayerBarBadgeTone };`, {
    loader: 'ts',
  });
  const { getPlayerBarBadgeTone } = new Function(code)();
  assert.equal(getPlayerBarBadgeTone('ab-loop', 'ON'), 'accent');
  assert.equal(getPlayerBarBadgeTone('ab-loop', 'OFF'), 'muted');
});
