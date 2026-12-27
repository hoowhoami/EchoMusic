import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { build } from 'esbuild';
import { parse, compileScript } from '@vue/compiler-sfc';
import {
  computed,
  createRenderer,
  defineComponent,
  effectScope,
  h,
  nextTick,
  reactive,
  ref,
} from 'vue';

const require = createRequire(import.meta.url);
const root = resolve('.');
const fixture = {};
const stubs = {
  '@/stores/player': 'export const usePlayerStore = () => fixture.controls.player;',
  '@/stores/setting':
    'export const useSettingStore = () => fixture.settings; export const LYRIC_PAGE_INK = "#1a1d22"; export const resolveLyricPageIsDark = (mode, appIsDark) => (mode === "follow" ? appIsDark : mode !== "light");',
  '@/stores/lyric':
    'export const useLyricStore = () => fixture.lyric; export const LYRIC_COVER_COLOR_VALUE = "__cover__";',
  '@/stores/toast': 'export const useToastStore = () => fixture.toast;',
  '@/stores/theme': 'export const useThemeStore = () => fixture.theme;',
  '@/composables/usePlayerControls': 'export const usePlayerControls = () => fixture.controls;',
  '@/plugins/coverFallback': 'export const coverFallbackRevision = { value: 0 };',
  '@/utils/cover':
    'export const resolveCoverDisplayUrl = (url, size = 400) => String(url ?? "").replace("{size}", String(size));',
  '@/utils/coverTrim':
    'export const resolveTrimmedCoverUrl = (...args) => fixture.coverTrim(...args);',
};
const realComponents = new Set(['LyricPage.vue', 'LyricPageTitlebar.vue', 'OverlayHeader.vue']);
const bundle = await build({
  stdin: {
    contents: `export * from './src/renderer/plugins/lyricsPage';
      export { default as Boundary } from './src/renderer/plugins/PluginLyricsPageView';
      export { default as Page } from './src/renderer/views/lyric/LyricPage.vue';
      export { useLyricsPageContext } from './src/renderer/views/lyric/composables/useLyricsPageContext';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
  plugins: [
    {
      name: 'lyric-host-fixture',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === 'vue') return { path: 'vue', external: true };
          if (stubs[args.path]) return { path: args.path, namespace: 'fixture' };
          if (args.path === '@/icons') return { path: args.path, namespace: 'fixture' };
          if (args.path.endsWith('/useLyricBackground'))
            return { path: 'background', namespace: 'fixture' };
          if (args.path.endsWith('.vue')) {
            const file = args.path.startsWith('@/')
              ? resolve(root, 'src/renderer', args.path.slice(2))
              : resolve(args.resolveDir, args.path);
            return {
              path: file,
              namespace: realComponents.has(basename(file)) ? 'sfc' : 'component',
            };
          }
        });
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents:
            stubs[args.path] ??
            (args.path === 'background'
              ? 'export const useLyricBackground = () => ({ backgroundColor: { value: "" } });'
              : 'export const iconChevronDown={}, iconChevronLeft={}, iconChevronRight={}, iconList={}, iconSettings={}, iconArrowBarDown={}, iconArrowBarToUp={}, iconRotateCcw={}, iconRotateCw={}, iconRefreshCw={}, iconCopy={}, iconShirt={};'),
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'component' }, (args) => ({
          // 用 CommonJS 导出：esbuild 把动态 import 的模块包成 { default: exports }，
          // Vue 的异步组件才能正确解包到组件本身。
          contents: `const { h } = require('vue'); module.exports = { name: ${JSON.stringify(basename(args.path))},
          inheritAttrs: false, setup(_, { attrs, slots }) { return () => h(${JSON.stringify(basename(args.path))}, attrs, slots.default?.()); } };`,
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
const api = module.exports;
const makeApi = (id = 'test', errors = []) =>
  api.createLyricsPageApi(
    id,
    () => {},
    (source, error) => errors.push({ source, error }),
    true,
  );
const key = (id = 'test', page = 'custom') => JSON.stringify([id, page]);
afterEach(() => {
  ['test', 'other'].forEach(api.removeLyricsPagesByPlugin);
});

// Exercise real Vue mounting/error capture without an Electron window or music account.
const node = (type, text = '') => ({ type, text, children: [], props: {}, parent: null });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => node('#text', text),
  createComment: (text) => node('#comment', text),
  setText: (el, text) => {
    el.text = text;
  },
  setElementText: (el, text) => {
    el.text = text;
    el.children = [];
  },
  parentNode: (el) => el.parent,
  nextSibling: (el) => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  patchProp: (el, name, old, value) => {
    el.props[name] = value;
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
const flatten = (tree) => [tree, ...tree.children.flatMap(flatten)];
const find = (tree, type) => flatten(tree).find((el) => el.type === type);
const flush = async () => {
  for (let i = 0; i < 5; i++) await nextTick();
};

function setupFixture(t) {
  const calls = [];
  const listeners = new Map();
  const oldWindow = globalThis.window,
    oldDocument = globalThis.document;
  const cleanups = [];
  fixture.cleanups = cleanups;
  fixture.coverTrim = async (url) => ({ url, objectUrl: false });
  globalThis.window = {
    electron: { platform: 'linux' },
    setTimeout,
    clearTimeout,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
  };
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };
  t.after(() => {
    cleanups.forEach((cleanup) => cleanup());
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
  });
  fixture.settings = reactive({
    lyricViewMode: 'cover',
    lyricsPageProvider: 'host',
    effectiveWindowBackground: {},
    lyricOffsetStep: 0.5,
    lyricPageAppearanceMode: 'dark',
    lyricsPageSkinConfigs: {},
    setWindowBackgroundSuspended(value) {
      fixture.suspensionCalls.push(value);
    },
  });
  fixture.suspensionCalls = [];
  fixture.lyric = reactive({
    lines: [],
    displayLines: [],
    rawLyric: '',
    sourceDialogOpen: false,
    currentTimeOffset: 0,
    loadedHash: '',
    clear() {},
    fetchLyrics() {},
    updateCurrentIndex() {},
    adjustTimeOffset(ms) {
      this.currentTimeOffset += ms;
    },
    resetTimeOffset() {
      this.currentTimeOffset = 0;
    },
  });
  fixture.toast = { warning: (value) => calls.push(['warning', value]), success() {} };
  fixture.theme = reactive({ accentColor: '#00cc65', isDark: true });
  const player = reactive({
    currentTime: 2,
    duration: 120,
    volume: 50,
    playMode: 'list',
    audioEffect: 'none',
    isPlaying: true,
    toggleLyricView: (value) => calls.push(['visible', value]),
    togglePlay: () => calls.push(['toggle']),
    next: () => calls.push(['next']),
    prev: () => calls.push(['prev']),
    setVolume(value) {
      this.volume = value;
    },
    seek: (value) => calls.push(['seek', value]),
    setPlayMode(value) {
      this.playMode = value;
    },
    playTrack: (...args) => calls.push(['playTrack', ...args]),
  });
  const track = { id: 'a', name: 'Song A', hash: 'hash-a', mixSongId: '100' };
  fixture.controls = {
    player,
    playlist: { removeFromQueue: (...args) => calls.push(['remove', ...args]) },
    settingStore: fixture.settings,
    currentTrack: ref(track),
    currentPlaybackQueue: ref({ id: 'queue-a', songs: [track] }),
    isQueueDrawerOpen: ref(false),
    showAddToPlaylistDialog: ref(false),
    isPlaylistLoading: ref(false),
    createdPlaylists: ref([]),
    addToPlaybackQueues: ref([]),
    canAddToPlaylist: ref(true),
    handleOpenAddToPlaylist() {
      fixture.controls.showAddToPlaylistDialog.value = true;
    },
    handleAddToQueue() {},
    handleSelectPlaylist() {},
    isFavorite: ref(false),
    toggleFavorite: () => calls.push(['favorite']),
    isAudioQualityDisabled: (value) => value === 'high',
    isAudioQualityHidden: (value) =>
      fixture.settings.viperQualityEnabled === false && value.startsWith('viper_'),
    effectiveAudioQuality: ref('flac'),
    isAudioEffectPresetSelectionDisabled: ref(false),
    isAudioSourceSwitching: ref(false),
    playModeLabel: ref('列表循环'),
    canShareCurrentTrack: ref(true),
    isResolvedCloudSource: ref(false),
    hasCloudAudioSourceOption: ref(false),
    toggleMute() {},
    setPlaybackRate() {},
    cyclePlayMode() {},
    ensureCurrentTrackCatalogQualities() {},
    setAudioQuality: (value) => calls.push(['quality', value]),
    setCloudAudioSource() {},
    setAudioEffect() {},
    handleShareCurrentTrack() {},
    toggleDesktopLyric() {},
  };
  return { calls, listeners };
}

function mountPage(props) {
  const tree = node('root');
  const app = renderer.createApp(api.Page, props);
  app.component('Icon', { render: () => h('icon') });
  app.mount(tree);
  fixture.cleanups.push(() => app.unmount());
  return tree;
}

test('registrations are namespaced, validated, and old disposers cannot remove replacements', () => {
  const one = makeApi(),
    other = makeApi('other');
  const component = { render: () => null };
  const dispose = one.register({ id: 'custom', component });
  other.register({ id: 'custom', component, titlebar: 'none' });
  one.register({ id: 'custom', component, title: 'New' });
  dispose();
  dispose();
  assert.equal(api.resolveLyricsPage(key()).title, 'New');
  assert.equal(api.resolveLyricsPage(key()).titlebar, 'host');
  assert.equal(api.resolveLyricsPage(key('other')).titlebar, 'none');
  assert.equal(api.resolveLyricsPage('host'), undefined);
  for (const input of [
    { id: '', component },
    { id: 'bad', component: null },
    { id: 'bad', component, titlebar: 'main' },
  ])
    assert.throws(() => one.register(input));
  assert.throws(() => one.usePage(), /setup/);
  api.removeLyricsPagesByPlugin('test');
  assert.equal(api.lyricsPages.value.length, 7); // 6 built-in skins + 1 plugin page
});

test('host and none modes replace native content, keep shared panels, and revoke stale actions', async (t) => {
  setupFixture(t);
  let page;
  const plugin = makeApi();
  const component = defineComponent({
    setup() {
      page = plugin.usePage();
      return () => h('replacement');
    },
  });
  const dispose = plugin.register({ id: 'custom', component });
  const tree = mountPage();
  assert.ok(find(tree, 'CoverMode.vue'));
  fixture.settings.lyricsPageProvider = key();
  await flush();
  assert.ok(find(tree, 'replacement'));
  assert.ok(find(tree, 'header'));
  assert.match(find(tree, 'header').props.class, /overlay-header/);
  assert.equal(find(tree, 'CoverMode.vue'), undefined);
  assert.equal(find(tree, 'LyricPlayerControls.vue'), undefined);
  assert.ok(flatten(tree).some((el) => String(el.props.class).includes('with-host-titlebar')));
  assert.ok(find(tree, 'LyricSourceDialog.vue'));
  const oldPage = page;
  plugin.register({ id: 'custom', component, titlebar: 'none' });
  dispose();
  await flush();
  assert.equal(find(tree, 'header'), undefined);
  assert.ok(find(tree, 'replacement'));
  assert.throws(() => oldPage.playback.next(), /失效/);
  assert.equal(page.state.value.titlebar, 'none');
  api.removeLyricsPagesByPlugin('test');
  await flush();
  assert.ok(find(tree, 'CoverMode.vue'));
  assert.ok(find(tree, 'header'));
  assert.throws(() => page.panels.open('queue'), /失效/);
});

test('switching skins preserves the host skin drawer while cleaning transient panels', async (t) => {
  const { calls, listeners } = setupFixture(t);
  const plugin = makeApi();
  const component = { render: () => h('replacement') };
  plugin.register({ id: 'custom', component });
  plugin.register({ id: 'second', component });
  const tree = mountPage();
  plugin.openSkins();
  await flush();
  const drawer = find(tree, 'LyricSettingsDrawer.vue');
  assert.equal(drawer.props.open, true);
  for (const provider of [key(), key('test', 'second'), 'host:cover', key()]) {
    fixture.controls.isQueueDrawerOpen.value = true;
    fixture.lyric.sourceDialogOpen = true;
    fixture.settings.lyricsPageProvider = provider;
    await flush();
    assert.equal(find(tree, 'LyricSettingsDrawer.vue'), drawer, 'drawer stays mounted');
    assert.equal(drawer.props.open, true, provider);
    assert.equal(drawer.props.view, 'skins');
    assert.equal(fixture.controls.isQueueDrawerOpen.value, false);
    assert.equal(fixture.lyric.sourceDialogOpen, false);
  }
  api.removeLyricsPagesByPlugin('test');
  await flush();
  assert.equal(drawer.props.open, true, 'fallback leaves skin selection available');
  assert.equal(fixture.settings.lyricsPageProvider, 'host:cover');
  listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
  await flush();
  assert.equal(drawer.props.open, false, 'explicit Escape still closes the drawer');
  assert.equal(
    calls.some(([name]) => name === 'visible'),
    false,
    'Escape keeps the player open',
  );
});

test('render failures recover native content, reset selection, and do not retry on each open', async (t) => {
  setupFixture(t);
  const errors = [];
  let attempts = 0;
  makeApi('test', errors).register({
    id: 'custom',
    component: {
      render() {
        attempts++;
        throw Error('broken');
      },
    },
  });
  fixture.settings.lyricsPageProvider = key();
  const tree = mountPage();
  await flush();
  assert.ok(find(tree, 'CoverMode.vue'));
  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  assert.equal(fixture.settings.lyricsPageProvider, 'host:cover');
  assert.equal(api.resolveLyricsPage(key()), undefined);
  api.retryAndSelectLyricsPage(key(), (next) => {
    fixture.settings.lyricsPageProvider = next;
  });
  await flush();
  assert.equal(attempts, 2);
  assert.ok(find(tree, 'CoverMode.vue'));
  assert.equal(fixture.settings.lyricsPageProvider, 'host:cover');
});

test('lyrics page register throws without capabilities.lyricsPage', () => {
  const denied = api.createLyricsPageApi(
    'denied',
    () => {},
    () => {},
    false,
  );
  assert.throws(
    () => denied.register({ id: 'custom', component: { render: () => null } }),
    /lyricsPage/,
  );
  assert.equal(api.resolveLyricsPage(key('denied')), undefined);
});

test('scoped barrage.enabled stays live and is revoked after unmount', () => {
  const enabled = { value: false };
  const page = {
    barrage: {
      get enabled() {
        return enabled.value;
      },
      set enabled(value) {
        enabled.value = value;
      },
      send() {},
    },
  };
  let active = true;
  const scoped = api.scopeLyricsPageContext(page, () => active);
  assert.equal(scoped.barrage.enabled, false);
  enabled.value = true;
  assert.equal(scoped.barrage.enabled, true);
  scoped.barrage.enabled = false;
  assert.equal(enabled.value, false);
  active = false;
  assert.throws(() => scoped.barrage.enabled, /失效/);
  assert.throws(() => {
    scoped.barrage.enabled = true;
  }, /失效/);
});

test('plugin panels use host surfaces; comments keep their original song and Escape closes the panel first', async (t) => {
  const { calls, listeners } = setupFixture(t);
  let page;
  const plugin = makeApi();
  plugin.register({
    id: 'custom',
    component: {
      setup() {
        page = plugin.usePage();
        return () => h('replacement');
      },
    },
  });
  fixture.settings.lyricsPageProvider = key();
  const tree = mountPage();
  await page.panels.open('comments');
  await flush();
  assert.equal(find(tree, 'CommentDrawer.vue').props.resourceId, '100');
  fixture.controls.currentTrack.value = { id: 'b', name: 'Song B', mixSongId: '200' };
  await flush();
  assert.equal(find(tree, 'CommentDrawer.vue').props.resourceId, '100');
  await page.panels.open('quality-picker');
  await flush();
  assert.equal(find(tree, 'CommentDrawer.vue').props.open, false);
  assert.equal(find(tree, 'QualityPopover.vue').props.open, true);
  await page.panels.open('audio-effects');
  await flush();
  assert.equal(find(tree, 'QualityPopover.vue'), undefined);
  assert.equal(find(tree, 'EffectPopover.vue').props.open, true);
  await page.panels.open('lyrics-picker');
  assert.equal(fixture.lyric.sourceDialogOpen, true);
  const escape = () =>
    listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
  escape();
  assert.equal(fixture.lyric.sourceDialogOpen, false);
  assert.equal(
    calls.some(([name]) => name === 'visible'),
    false,
  );
  escape();
  assert.deepEqual(calls.at(-1), ['visible', false]);
  fixture.controls.canAddToPlaylist.value = false;
  await assert.rejects(page.panels.open('add-to-playlist'), /登录/);
  await assert.rejects(page.panels.open('unknown'), /未知/);
});

test('page controls share reactive playback and validate seek, volume, queues, and audio availability', async (t) => {
  const { calls } = setupFixture(t);
  const scope = effectScope();
  const page = scope.run(() =>
    api.useLyricsPageContext(
      fixture.controls,
      computed(() => 'host'),
      () => {},
      () => {},
    ),
  );
  t.after(() => scope.stop());
  page.playback.next();
  page.playback.prev();
  page.playback.toggle();
  page.playback.seek(300);
  page.playback.setVolume(200);
  assert.equal(page.state.value.volume, 100);
  assert.deepEqual(calls.slice(0, 4), [['next'], ['prev'], ['toggle'], ['seek', 120]]);
  assert.throws(() => page.playback.seek(NaN));
  page.playback.setMode('single');
  assert.equal(page.state.value.playMode, 'single');
  assert.throws(() => page.playback.setMode('invalid'));
  page.queue.play('a');
  page.queue.remove('a');
  assert.equal(calls.at(-2)[3].sourceQueueId, 'queue-a');
  assert.deepEqual(calls.at(-1), ['remove', 'a', 'queue-a']);
  assert.throws(() => page.queue.play('missing'));
  assert.throws(() => page.audio.setQuality('high'), /不可用/);
  page.audio.setQuality('flac');
  assert.deepEqual(calls.at(-1), ['quality', 'flac']);
  assert.equal(
    page.state.value.qualityOptions.some((option) => option.value === 'viper_tape'),
    true,
  );
  for (const quality of ['viper_clear', 'viper_tape', 'viper_atmos']) {
    assert.equal(
      page.state.value.qualityOptions.some((option) => option.value === quality),
      true,
    );
    page.audio.setQuality(quality);
    assert.deepEqual(calls.at(-1), ['quality', quality]);
    assert.equal(page.state.value.audioEffectOptions.includes(quality), false);
  }
  fixture.settings.viperQualityEnabled = false;
  assert.deepEqual(
    page.state.value.qualityOptions.map((option) => option.value),
    ['128', '320', 'flac', 'high'],
  );
  const selectionCount = calls.length;
  for (const quality of ['viper_clear', 'viper_tape', 'viper_atmos']) {
    assert.throws(() => page.audio.setQuality(quality), /不可用/);
  }
  assert.equal(calls.length, selectionCount);
  fixture.settings.viperQualityEnabled = true;
  assert.equal(page.state.value.qualityOptions.length, 7);
  page.lyrics.adjustOffset(500);
  assert.equal(page.state.value.lyrics.timeOffset, 500);
  page.lyrics.resetOffset();
  assert.equal(page.state.value.lyrics.timeOffset, 0);
  await page.favorite.toggle();
  assert.deepEqual(calls.at(-1), ['favorite']);
  scope.stop();
  assert.throws(() => page.panels.open('queue'), /关闭/);
});

test('full cover skin is built in and resolves from provider or view mode', async (t) => {
  setupFixture(t);
  fixture.settings.lyricsPageProvider = 'host:fullCover';
  fixture.settings.lyricViewMode = 'fullCover';
  const tree = mountPage();
  await flush();
  assert.ok(find(tree, 'FullCoverMode.vue'));
  assert.equal(api.resolveLyricsPage('host:fullCover').title, '全屏封面');
  assert.equal(api.resolveLyricSkinKey('host:fullCover', 'fullCover'), 'host:fullCover');
  assert.equal(api.resolveLyricSkinKey('host', 'fullCover'), 'host:fullCover');
  assert.equal(api.resolveLyricSkinKey('host', 'portrait'), 'host:portrait');
});

test('non-portrait skins only auto-hide player controls after delay and keep lyrics unchanged', async (t) => {
  setupFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fixture.settings.lyricsPageProvider = 'host:cover';
  fixture.settings.lyricViewMode = 'cover';
  fixture.settings.lyricsPageSkinConfigs = {
    'host:cover': { autoCollapseEnabled: true, autoCollapseDelay: 5 },
    'host:ktv': { autoCollapseEnabled: false, autoCollapseDelay: 5 },
  };
  const tree = mountPage();
  await flush();

  const findPortraitButton = () =>
    flatten(tree).find(
      (el) =>
        el.type === 'Button.vue' && String(el.props.class ?? '').includes('portrait-collapse-btn'),
    );
  const controls = () => find(tree, 'LyricPlayerControls.vue');

  assert.equal(findPortraitButton(), undefined, '非写真皮肤不显示歌词收起按钮');
  assert.equal(
    find(tree, 'CoverMode.vue').props.collapsed,
    undefined,
    '非写真皮肤不下发歌词收起状态',
  );
  assert.equal(controls().props.style.opacity, 1);

  // 默认延迟 5s（外加 500ms 初始缓冲）：按 50ms 小步推进让嵌套定时器在准确时刻排期
  const advanceTimers = (ms) => {
    let remaining = ms;
    while (remaining > 0) {
      const step = Math.min(50, remaining);
      t.mock.timers.tick(step);
      remaining -= step;
    }
  };
  advanceTimers(5499);
  await flush();
  assert.equal(controls().props.style.opacity, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(controls().props.style.opacity, 0);
  assert.equal(controls().props.style.maxHeight, '0px');
  assert.ok(find(tree, 'CoverMode.vue'), '控制栏隐藏后封面歌词组件照常挂载');

  // 鼠标在页面上移动立即恢复控制栏显示
  const pageRoot = flatten(tree).find(
    (el) => el.type === 'div' && String(el.props.class ?? '').includes('lyric-page'),
  );
  pageRoot.props.onMousemove();
  await flush();
  assert.equal(controls().props.style.opacity, 1);

  // 切到独立关闭开关的 KTV：控制栏不再自动隐藏，歌词组件同样不收起
  fixture.settings.lyricsPageProvider = 'host:ktv';
  fixture.settings.lyricViewMode = 'ktv';
  await flush();
  assert.equal(findPortraitButton(), undefined);
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(controls().props.style.opacity, 1);
  assert.equal(find(tree, 'KtvMode.vue').props.collapsed, undefined);
});

test('portrait skin keeps lyric collapse and its own collapseHideControls option', async (t) => {
  setupFixture(t);
  fixture.settings.lyricsPageProvider = 'host:portrait';
  fixture.settings.lyricViewMode = 'portrait';
  fixture.settings.lyricsPageSkinConfigs = {
    'host:portrait': {
      autoCollapseEnabled: false,
      autoCollapseDelay: 5,
      collapseHideControls: true,
    },
    'host:cover': { autoCollapseEnabled: false, autoCollapseDelay: 5 },
  };
  const tree = mountPage();
  await flush();

  const button = flatten(tree).find(
    (el) =>
      el.type === 'Button.vue' && String(el.props.class ?? '').includes('portrait-collapse-btn'),
  );
  assert.ok(button, '写真皮肤保留顶部歌词收起按钮');
  button.props.onClick();
  await flush();
  assert.equal(find(tree, 'PortraitMode.vue').props.collapsed, true);
  assert.equal(find(tree, 'LyricPlayerControls.vue').props.style.opacity, 0);

  // 切到封面（歌词不变化，控制栏按封面独立配置保持显示）
  fixture.settings.lyricsPageProvider = 'host:cover';
  fixture.settings.lyricViewMode = 'cover';
  await flush();
  assert.equal(find(tree, 'CoverMode.vue').props.collapsed, undefined);
  assert.equal(find(tree, 'LyricPlayerControls.vue').props.style.opacity, 1);
});

test('portrait hidden controls reappear on mouse activity without expanding lyrics', async (t) => {
  setupFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fixture.settings.lyricsPageProvider = 'host:portrait';
  fixture.settings.lyricViewMode = 'portrait';
  fixture.settings.lyricsPageSkinConfigs = {
    'host:portrait': {
      autoCollapseEnabled: true,
      autoCollapseDelay: 5,
      collapseHideControls: true,
    },
  };
  const tree = mountPage();
  await flush();
  const advanceTimers = (ms) => {
    let remaining = ms;
    while (remaining > 0) {
      const step = Math.min(50, remaining);
      t.mock.timers.tick(step);
      remaining -= step;
    }
  };
  const controls = () => find(tree, 'LyricPlayerControls.vue');

  advanceTimers(5500);
  await flush();
  assert.equal(find(tree, 'PortraitMode.vue').props.collapsed, true);
  assert.equal(controls().props.style.opacity, 0, '写真自动收起后底栏隐藏');

  const pageRoot = flatten(tree).find(
    (el) => el.type === 'div' && String(el.props.class ?? '').includes('lyric-page'),
  );
  pageRoot.props.onMousemove();
  await flush();
  assert.equal(controls().props.style.opacity, 1, '鼠标活动后底栏立即恢复显示');
  assert.equal(controls().props.style.pointerEvents, undefined);
  assert.equal(find(tree, 'PortraitMode.vue').props.collapsed, true, '歌词仍保持底部两行收起');

  advanceTimers(5000);
  await flush();
  assert.equal(controls().props.style.opacity, 0, '再次闲置后底栏重新隐藏');
  assert.equal(find(tree, 'PortraitMode.vue').props.collapsed, true);
});

test('wallpaper presentation only passes broadcast collapsed state to portrait lyrics', async (t) => {
  setupFixture(t);
  fixture.settings.lyricsPageProvider = 'host:portrait';
  fixture.settings.lyricViewMode = 'portrait';
  const tree = mountPage({ presentation: 'wallpaper', portraitCollapsed: true });
  await flush();
  assert.equal(find(tree, 'PortraitMode.vue').props.collapsed, true);

  fixture.settings.lyricsPageProvider = 'host:amll';
  fixture.settings.lyricViewMode = 'amll';
  await flush();
  assert.equal(
    find(tree, 'AmllMode.vue').props.collapsed,
    undefined,
    '壁纸端非写真皮肤歌词也不收起',
  );
});

test('ktv skin is built in and resolves from provider or view mode', async (t) => {
  setupFixture(t);
  fixture.settings.lyricsPageProvider = 'host:ktv';
  fixture.settings.lyricViewMode = 'ktv';
  const tree = mountPage();
  await flush();
  assert.equal(api.resolveLyricsPage('host:ktv').title, 'KTV');
  assert.equal(api.resolveLyricSkinKey('host:ktv', 'ktv'), 'host:ktv');
  assert.equal(api.resolveLyricSkinKey('host', 'ktv'), 'host:ktv');
  assert.ok(find(tree, 'KtvMode.vue'));
});

test('full cover layout stays stable while a switched track is loading lyrics', async (t) => {
  setupFixture(t);
  globalThis.window.innerWidth = 1280;
  fixture.settings.lyricsPageProvider = 'host:fullCover';
  fixture.settings.lyricViewMode = 'fullCover';
  fixture.controls.currentTrack.value = {
    id: 'b',
    name: 'Song B',
    hash: 'hash-b',
    mixSongId: '200',
    coverUrl: 'https://imge.kugou.com/stdmusic/400/20200525/20200525180206299226.jpg',
  };
  fixture.lyric.lines = [{}];
  fixture.lyric.displayLines = [{}];
  const tree = mountPage();
  await flush();
  assert.equal(
    find(tree, 'img').props.src,
    'https://imge.kugou.com/stdmusic/1200/20200525/20200525180206299226.jpg',
    '全屏封面大图应把 CDN 路径里的尺寸段替换为 1200',
  );
  const props = () => {
    const node = find(tree, 'FullCoverMode.vue');
    return node.props['full-cover'] ?? node.props.fullCover;
  };
  assert.equal(props(), true);
  // 切歌瞬间旧歌词被清空、新歌词还在加载：应保持全屏封面版式，不能先闪出 Apple Music 封面卡片
  fixture.lyric.lines = [];
  fixture.lyric.displayLines = [];
  fixture.lyric.isLoading = true;
  await flush();
  assert.equal(props(), true);
  // 歌词加载完成
  fixture.lyric.lines = [{}];
  fixture.lyric.displayLines = [{}];
  fixture.lyric.isLoading = false;
  await flush();
  assert.equal(props(), true);
  // 无时间轴纯文本歌词走静态兜底显示，同样算有歌词，应保持全屏封面版式
  fixture.lyric.lines = [];
  fixture.lyric.displayLines = [];
  fixture.lyric.rawLyric = 'nothing';
  await flush();
  assert.equal(props(), true);
  // 没有歌词（加载完成但无任何歌词）时也保持全屏封面版式，不再回落 Apple Music 双栏样式
  fixture.lyric.rawLyric = '';
  await flush();
  assert.equal(props(), true);
});

test('切歌等待新封面期间保留旧封面，避免壁纸消失重建', async (t) => {
  setupFixture(t);
  globalThis.window.innerWidth = 1280;
  fixture.settings.lyricsPageProvider = 'host:fullCover';
  fixture.settings.lyricViewMode = 'fullCover';
  fixture.controls.currentTrack.value = {
    id: 'a',
    name: 'Song A',
    hash: 'hash-a',
    coverUrl: 'https://imge.kugou.com/stdmusic/400/20200525/20200525180206299226.jpg',
  };
  fixture.lyric.lines = [{}];
  fixture.lyric.displayLines = [{}];
  const pending = [];
  fixture.coverTrim = (url, options) => {
    let resolve;
    const promise = new Promise((res) => (resolve = res));
    pending.push({ url, signal: options?.signal, resolve });
    return promise;
  };
  const tree = mountPage();
  await flush();
  const fullA = 'https://imge.kugou.com/stdmusic/1200/20200525/20200525180206299226.jpg';
  const fullB = 'https://imge.kugou.com/stdmusic/1200/20200525/20200525180206299299.jpg';
  const imgSrcs = () =>
    flatten(tree)
      .filter((el) => el.type === 'img')
      .map((el) => el.props.src);
  pending[0].resolve({ url: fullA, objectUrl: false });
  await flush();
  assert.ok(imgSrcs().includes(fullA), '首张全屏封面应显示');
  // 首张封面加载完成并完成淡入，成为底图
  const firstIncoming = flatten(tree).find((el) => el.type === 'img' && el.props.src === fullA);
  firstIncoming.props.onLoad?.();
  await new Promise((resolve) => setTimeout(resolve, 480));
  await flush();
  assert.ok(imgSrcs().includes(fullA), '首张封面应成为底图');

  // 切歌：新歌进入歌词加载中，新封面裁边还没返回，旧封面必须继续留在画面上
  fixture.controls.currentTrack.value = {
    id: 'b',
    name: 'Song B',
    hash: 'hash-b',
    coverUrl: 'https://imge.kugou.com/stdmusic/400/20200525/20200525180206299299.jpg',
  };
  fixture.lyric.lines = [];
  fixture.lyric.displayLines = [];
  fixture.lyric.isLoading = true;
  await flush();
  assert.ok(pending.length >= 2, '切歌后应发起新封面裁边');
  assert.ok(imgSrcs().includes(fullA), '新封面未就绪前旧封面不能消失');

  // 裁边完成、新图尚未加载完成：旧封面仍在底层，新封面作为 incoming 层叠上去
  pending.at(-1).resolve({ url: fullB, objectUrl: false });
  await flush();
  assert.ok(imgSrcs().includes(fullA), '新封面淡入期间旧封面不能消失');
  assert.ok(imgSrcs().includes(fullB), '新封面应挂载到 incoming 层');

  // 新图加载完成并走完淡入：底图换成新封面，旧图移除
  const incoming = flatten(tree).find((el) => el.type === 'img' && el.props.src === fullB);
  incoming.props.onLoad?.();
  await new Promise((resolve) => setTimeout(resolve, 480));
  await flush();
  assert.ok(!imgSrcs().includes(fullA), '淡入完成后应移除旧封面');
  assert.ok(imgSrcs().includes(fullB), '新封面应成为底图');
});

test('full cover layout is unaffected by frosted or transparent window effects', async (t) => {
  setupFixture(t);
  globalThis.window.innerWidth = 1280;
  fixture.settings.lyricsPageProvider = 'host:fullCover';
  fixture.settings.lyricViewMode = 'fullCover';
  fixture.settings.effectiveWindowBackground = { enabled: true, frosted: true, transparency: 100 };
  fixture.controls.currentTrack.value = {
    id: 'b',
    name: 'Song B',
    hash: 'hash-b',
    mixSongId: '200',
    coverUrl: 'https://imge.kugou.com/stdmusic/400/20200525/20200525180206299226.jpg',
  };
  fixture.lyric.lines = [{}];
  fixture.lyric.displayLines = [{}];
  const tree = mountPage();
  await flush();
  const props = () => {
    const node = find(tree, 'FullCoverMode.vue');
    return node.props['full-cover'] ?? node.props.fullCover;
  };
  assert.equal(props(), true, '毛玻璃开启时仍应保持全屏封面版式');
  fixture.settings.effectiveWindowBackground = { enabled: true, frosted: false, transparency: 60 };
  await flush();
  assert.equal(props(), true, '透明效果开启时仍应保持全屏封面版式');
});

test('全屏封面默认临时关闭窗口透明与毛玻璃，可在皮肤配置中关闭', async (t) => {
  setupFixture(t);
  globalThis.window.innerWidth = 1280;
  fixture.controls.currentTrack.value = {
    id: 'b',
    name: 'Song B',
    hash: 'hash-b',
    mixSongId: '200',
    coverUrl: 'https://imge.kugou.com/stdmusic/400/20200525/20200525180206299226.jpg',
  };
  fixture.lyric.lines = [{}];
  fixture.lyric.displayLines = [{}];
  fixture.settings.lyricsPageProvider = 'host:fullCover';
  fixture.settings.lyricViewMode = 'fullCover';
  mountPage();
  await flush();
  assert.equal(fixture.suspensionCalls.at(-1), true, '默认应临时关闭窗口透明与毛玻璃');
  fixture.settings.lyricsPageSkinConfigs = {
    'host:fullCover': { temporarilyDisableWindowEffects: false },
  };
  await flush();
  assert.equal(fixture.suspensionCalls.at(-1), false, '关闭开关后应恢复窗口透明与毛玻璃');
  fixture.settings.lyricsPageSkinConfigs = {
    'host:fullCover': { temporarilyDisableWindowEffects: true },
  };
  await flush();
  assert.equal(fixture.suspensionCalls.at(-1), true);
  // 切到其他皮肤时恢复用户原有的窗口背景效果
  fixture.settings.lyricsPageProvider = 'host:cover';
  fixture.settings.lyricViewMode = 'cover';
  await flush();
  assert.equal(fixture.suspensionCalls.at(-1), false);
});

test('回落 Apple Music 双栏版式时不挂起窗口透明与毛玻璃', async (t) => {
  const { listeners } = setupFixture(t);
  globalThis.window.innerWidth = 1280;
  fixture.controls.currentTrack.value = {
    id: 'b',
    name: 'Song B',
    hash: 'hash-b',
    mixSongId: '200',
    coverUrl: 'https://imge.kugou.com/stdmusic/400/20200525/20200525180206299226.jpg',
  };
  fixture.lyric.lines = [{}];
  fixture.lyric.displayLines = [{}];
  fixture.settings.lyricsPageProvider = 'host:fullCover';
  fixture.settings.lyricViewMode = 'fullCover';
  mountPage();
  await flush();
  assert.equal(fixture.suspensionCalls.at(-1), true, '整页封面版式生效时应挂起窗口效果');

  // 窗口收窄 → 回落双栏版式，窗口效果照常生效（设置项文案只说「进入全屏封面时」）
  globalThis.window.innerWidth = 600;
  listeners.get('resize')();
  await flush();
  assert.equal(fixture.suspensionCalls.at(-1), false, '窄屏回落双栏版式时不应挂起窗口效果');

  // 恢复宽度、换到没有封面的歌曲 → 同样回落，不再挂起
  globalThis.window.innerWidth = 1280;
  listeners.get('resize')();
  await flush();
  assert.equal(fixture.suspensionCalls.at(-1), true, '重新满足条件后应恢复挂起');
  fixture.controls.currentTrack.value = { id: 'c', name: 'Song C', hash: 'hash-c' };
  await flush();
  assert.equal(fixture.suspensionCalls.at(-1), false, '无封面回落时不应挂起窗口效果');
});

test('unmount during cover trim revokes late object URL instead of writing state', async (t) => {
  setupFixture(t);
  globalThis.window.innerWidth = 1280;
  fixture.settings.lyricsPageProvider = 'host:fullCover';
  fixture.settings.lyricViewMode = 'fullCover';
  fixture.controls.currentTrack.value = {
    id: 'b',
    name: 'Song B',
    hash: 'hash-b',
    mixSongId: '200',
    coverUrl: 'https://imge.kugou.com/stdmusic/400/20200525/20200525180206299226.jpg',
  };
  fixture.lyric.lines = [{}];
  fixture.lyric.displayLines = [{}];
  const pending = [];
  fixture.coverTrim = (url, options) => {
    let resolve;
    const promise = new Promise((res) => (resolve = res));
    pending.push({ url, signal: options?.signal, resolve });
    return promise;
  };
  const tree = node('root');
  const app = renderer.createApp(api.Page);
  app.component('Icon', { render: () => h('icon') });
  app.mount(tree);
  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    app.unmount();
  };
  fixture.cleanups.push(unmount);
  await flush();
  assert.ok(pending.length >= 1, '挂载后应发起封面裁边请求');
  const last = pending.at(-1);
  assert.equal(last.signal.aborted, false);
  const revoked = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (value) => revoked.push(value);
  t.after(() => {
    URL.revokeObjectURL = originalRevoke;
  });
  unmount();
  assert.equal(last.signal.aborted, true, '卸载应中止进行中的裁边请求');
  last.resolve({ url: 'blob:late-trim', objectUrl: true });
  await flush();
  assert.deepEqual(revoked, ['blob:late-trim']);
  assert.ok(
    !flatten(tree).some((el) => el.type === 'img' && el.props.src === 'blob:late-trim'),
    '卸载后不得再把迟到的裁边结果写入展示地址',
  );
});
