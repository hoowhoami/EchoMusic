import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { parse, compileScript } from '@vue/compiler-sfc';
import { computed, createRenderer, h, nextTick, reactive, ref } from 'vue';

const require = createRequire(import.meta.url);
const root = resolve('.');
const fixture = {};
const stubs = {
  '@/stores/lyric': 'export const useLyricStore = () => fixture.lyric;',
  '@/stores/player': 'export const usePlayerStore = () => fixture.player;',
  '@/stores/setting': 'export const useSettingStore = () => fixture.settings;',
  '@/composables/usePlayerControls': 'export const usePlayerControls = () => fixture.controls;',
  '@/utils/pageFreeze':
    'export const isPageFrozen = () => false; export const onPageFreezeChange = () => () => {};',
  '@/utils/frameBudget':
    'export const scheduleDrawFrame = () => ({ raf: null, timer: null }); export const cancelScheduledFrame = () => {};',
  '@/utils/lyricFilter': 'export const isLyricLineFiltered = () => false;',
  '@/composables/useLyricTimeline': `
    export const createLyricTimeline = () => ({
      getTimelineMs: (_playback, offset = 0) => fixture.timelineMs + offset,
    });
    export const findLyricIndexAtTimeMs = (lines, ms) => {
      let index = -1;
      for (let i = 0; i < lines.length; i += 1) {
        const start = lines[i].characters?.[0]?.startTime ?? Math.round((lines[i].time || 0) * 1000);
        if (ms >= start) index = i;
      }
      return index;
    };
  `,
  './composables/useLyricSkin':
    'import { computed } from "vue"; export const useLyricSkin = () => ({ settings: computed(() => fixture.skinSettings) });',
  './skins/config': `
    export const HOST_SKIN_KEYS = { ktv: 'host:ktv' };
    export const LYRIC_SKIN_KTV_DEFAULTS = { backgroundVideo: true, videoQuality: 2, fontScale: 1 };
  `,
};

const bundle = await build({
  stdin: {
    contents: `export { default as KtvMode } from './src/renderer/views/lyric/KtvMode.vue';`,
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
      name: 'ktv-mode-fixture',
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
const KtvMode = module.exports.KtvMode;

const node = (type, text = '') => ({
  type,
  text,
  children: [],
  props: {},
  parent: null,
  style: {
    props: {},
    setProperty(name, value) {
      this.props[name] = value;
    },
  },
});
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
const textOf = (tree) =>
  flatten(tree)
    .filter((item) => item.type !== '#comment')
    .map((item) => item.text || '')
    .join('');
const hasClass = (item, name) =>
  String(item.props.class ?? '')
    .split(/\s+/)
    .includes(name);
const findButton = (tree, label) =>
  flatten(tree).find((item) => item.type === 'button' && textOf(item).trim() === label);
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await nextTick();
};

const makeCharLine = (time, text) => {
  const chars = [...text].map((char, index) => ({
    text: char,
    startTime: time + index * 200,
    endTime: time + (index + 1) * 200,
  }));
  return { time: time / 1000, text, characters: chars, charactersEstimated: false };
};

function setup(t, { interactive = true } = {}) {
  const calls = [];
  const oldDocument = globalThis.document;
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  };
  fixture.skinSettings = reactive({ backgroundVideo: true, videoQuality: 2, fontScale: 1 });
  fixture.timelineMs = 1000;
  fixture.settings = reactive({
    lyricFilterEnabled: false,
    lyricFilterPattern: '',
    buildLyricFontFamily: () => 'sans-serif',
    stemMixingEnabled: false,
    stemBalance: 0,
  });
  fixture.player = reactive({
    playbackClock: { positionMs: 1000 },
    currentTime: 1,
    playbackRate: 1,
    isPlaying: false,
    audioEffect: 'none',
    audioEffectApplying: false,
    audioEffectError: '',
    isLoading: false,
    stemMixStream: null,
    setStemMixingEnabled(enabled) {
      calls.push(['enabled', enabled]);
      fixture.settings.stemMixingEnabled = enabled;
      fixture.player.stemMixStream = enabled ? { trackId: 'a' } : null;
    },
    setStemBalance(value) {
      calls.push(['balance', value]);
      fixture.settings.stemBalance = value;
    },
    setAudioEffect(effect) {
      calls.push(['audio-effect', effect]);
      fixture.player.audioEffect = effect;
    },
  });
  const effectDisabled = ref(false);
  fixture.controls = {
    currentTrack: ref({ id: 'a', albumAudioId: '64656859' }),
    isResolvedCloudSource: computed(() => false),
    isAudioEffectPresetSelectionDisabled: effectDisabled,
    setAudioEffect: (effect) => {
      calls.push(effect);
      fixture.player.audioEffect = effect;
    },
  };
  fixture.lyric = reactive({
    displayLines: [makeCharLine(0, '你炸了我的山'), makeCharLine(6000, '推我过忘川')],
    rawLyric: '',
    isLoading: false,
    currentTimeOffset: 0,
    lyricsMode: 'none',
    showTranslation: false,
    showRomanization: false,
  });

  const tree = node('root');
  const app = renderer.createApp({
    render: () => h(KtvMode, { interactive }),
  });
  app.mount(tree);
  t.after(() => {
    app.unmount();
    globalThis.document = oldDocument;
  });
  return { tree, calls, effectDisabled };
}

test('渲染当前句、下一句与划词进度，原声/伴奏快捷设置伴唱混音开关与滑块', async (t) => {
  const { tree, calls } = setup(t);
  await flush();

  assert.match(textOf(tree), /你炸了我的山/);
  assert.match(textOf(tree), /推我过忘川/);
  const fill = flatten(tree).find((item) => hasClass(item, 'ktv-line-fill'));
  assert.equal(fill.style.props['--ktv-progress'], '83.33%');

  const original = findButton(tree, '原声');
  const accompaniment = findButton(tree, '伴奏');
  assert.ok(original && accompaniment);
  assert.equal(original.props['aria-pressed'], true);
  assert.equal(accompaniment.props['aria-pressed'], false);

  // 点击伴奏：打开伴唱混音开关并把滑块拨到伴奏
  accompaniment.props.onClick();
  await flush();
  assert.deepEqual(calls, [
    ['enabled', true],
    ['balance', 1],
  ]);
  assert.equal(fixture.settings.stemMixingEnabled, true);
  assert.equal(fixture.settings.stemBalance, 1);
  assert.equal(accompaniment.props['aria-pressed'], true);
  assert.equal(original.props['aria-pressed'], false);

  // 点击原声：混音保持开启，只把滑块拨回原声；不再重复打开开关
  original.props.onClick();
  await flush();
  assert.deepEqual(calls, [
    ['enabled', true],
    ['balance', 1],
    ['balance', 0],
  ]);
  assert.equal(fixture.settings.stemMixingEnabled, true);
  assert.equal(fixture.settings.stemBalance, 0);
  assert.equal(original.props['aria-pressed'], true);
  assert.equal(accompaniment.props['aria-pressed'], false);

  // 再次点击伴奏：混音已开启，仅滑块切到伴奏
  accompaniment.props.onClick();
  await flush();
  assert.deepEqual(calls.at(-1), ['balance', 1]);
  assert.equal(calls.length, 4);
});

test('纯文本歌词按整行匀速推进进度，切歌后更新两行内容', async (t) => {
  const { tree } = setup(t);
  fixture.lyric.displayLines = [
    {
      time: 0,
      text: '普通歌词一行',
      characters: [
        { text: '普', startTime: 0, endTime: 0 },
        { text: '通', startTime: 0, endTime: 0 },
      ],
      charactersEstimated: true,
    },
    {
      time: 4,
      text: '下一句歌词',
      characters: [{ text: '下', startTime: 4000, endTime: 8000 }],
      charactersEstimated: true,
    },
  ];
  fixture.timelineMs = 2000;
  await flush();
  const fill = flatten(tree).find((item) => hasClass(item, 'ktv-line-fill'));
  assert.equal(fill.style.props['--ktv-progress'], '50.00%');

  fixture.timelineMs = 4500;
  fixture.player.playbackClock = { positionMs: 4500 };
  await flush();
  assert.match(textOf(tree), /下一句歌词/);
});

test('壁纸等非交互模式不展示原声/伴奏切换', async (t) => {
  const { tree } = setup(t, { interactive: false });
  await flush();
  assert.equal(findButton(tree, '伴奏'), undefined);
});

test('左右对唱按句序奇偶交替靠边', async (t) => {
  const { tree } = setup(t);
  fixture.lyric.displayLines = [
    makeCharLine(0, '第一句左'),
    makeCharLine(3000, '第二句右'),
    makeCharLine(6000, '第三句左'),
  ];
  fixture.timelineMs = 500;
  fixture.player.playbackClock = { positionMs: 500 };
  await flush();

  const currentLineEl = () => flatten(tree).find((item) => hasClass(item, 'ktv-line-current'));
  const nextLineEl = () => flatten(tree).find((item) => hasClass(item, 'ktv-line-next'));
  assert.ok(hasClass(currentLineEl(), 'is-left'));
  assert.ok(hasClass(nextLineEl(), 'is-right'));

  fixture.timelineMs = 3500;
  fixture.player.playbackClock = { positionMs: 3500 };
  await flush();
  assert.ok(hasClass(currentLineEl(), 'is-right'));
  assert.ok(hasClass(nextLineEl(), 'is-left'));
});

test('前奏与长间奏期间展示三个等待点并预告下一句', async (t) => {
  const { tree } = setup(t);
  // 前奏 9 秒：视为等待区间，显示三点与第一句预告
  fixture.lyric.displayLines = [makeCharLine(9000, '第一句'), makeCharLine(14000, '第二句')];
  fixture.timelineMs = 3000;
  fixture.player.playbackClock = { positionMs: 3000 };
  await flush();
  const dots = flatten(tree).find((item) => hasClass(item, 'ktv-interlude'));
  assert.ok(dots);
  assert.equal(dots.children.filter((item) => item.type === 'span').length, 3);
  assert.ok(hasClass(dots, 'is-left'));
  assert.match(textOf(tree), /第一句/);
  assert.doesNotMatch(textOf(tree), /暂无歌词/);

  // 第一句结束到第二句开始存在 8 秒间奏：隐藏当前句，切换为对侧三点
  fixture.lyric.displayLines = [makeCharLine(0, '第一句'), makeCharLine(10000, '第二句')];
  fixture.timelineMs = 5000;
  fixture.player.playbackClock = { positionMs: 5000 };
  await flush();
  const gapDots = flatten(tree).find((item) => hasClass(item, 'ktv-interlude'));
  assert.ok(gapDots);
  assert.ok(hasClass(gapDots, 'is-right'));
  assert.doesNotMatch(textOf(tree), /第一句/);
  assert.match(textOf(tree), /第二句/);

  // 进入第二句后三点消失，当前句恢复
  fixture.timelineMs = 10500;
  fixture.player.playbackClock = { positionMs: 10500 };
  await flush();
  assert.equal(
    flatten(tree).find((item) => hasClass(item, 'ktv-interlude')),
    undefined,
  );
  assert.ok(
    hasClass(
      flatten(tree).find((item) => hasClass(item, 'ktv-line-current')),
      'is-right',
    ),
  );
});

test('短前奏不显示等待点，歌词加载中显示三点加载动画', async (t) => {
  const { tree } = setup(t);
  fixture.lyric.displayLines = [makeCharLine(2000, '第一句')];
  fixture.timelineMs = 500;
  fixture.player.playbackClock = { positionMs: 500 };
  await flush();
  assert.equal(
    flatten(tree).find((item) => hasClass(item, 'ktv-interlude')),
    undefined,
  );
  assert.match(textOf(tree), /第一句/);

  fixture.lyric.displayLines = [];
  fixture.lyric.isLoading = true;
  await flush();
  const loadingDots = flatten(tree).find((item) => hasClass(item, 'ktv-interlude'));
  assert.ok(loadingDots);
  assert.ok(hasClass(loadingDots, 'is-loading'));
  assert.equal(loadingDots.children.filter((item) => item.type === 'span').length, 3);

  fixture.lyric.isLoading = false;
  await flush();
  assert.equal(
    flatten(tree).find((item) => hasClass(item, 'ktv-interlude')),
    undefined,
  );
  assert.match(textOf(tree), /暂无歌词/);
});

test('音效切换被禁用时按钮不可点击', async (t) => {
  const { tree, calls, effectDisabled } = setup(t);
  effectDisabled.value = true;
  await flush();
  const btn = findButton(tree, '伴奏');
  assert.equal(btn.props.disabled, true);
  btn.props.onClick();
  await flush();
  assert.deepEqual(calls, []);
});

test('有其他歌曲音效时点击原声先退回原声，再点击才调整伴唱混音', async (t) => {
  const { tree, calls } = setup(t);
  fixture.player.audioEffect = 'piano';
  await flush();
  const original = findButton(tree, '原声');
  const accompaniment = findButton(tree, '伴奏');
  assert.equal(original.props['aria-pressed'], false);
  assert.equal(accompaniment.props['aria-pressed'], false);

  original.props.onClick();
  await flush();
  assert.deepEqual(calls, [['audio-effect', 'none']]);
  assert.equal(fixture.player.audioEffect, 'none');
  assert.equal(original.props['aria-pressed'], true);

  // 伴奏快捷项：打开混音并拨到伴奏
  accompaniment.props.onClick();
  await flush();
  assert.deepEqual(calls.slice(-2), [
    ['enabled', true],
    ['balance', 1],
  ]);
  assert.equal(accompaniment.props['aria-pressed'], true);
});
