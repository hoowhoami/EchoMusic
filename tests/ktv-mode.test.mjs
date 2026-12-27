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
  '@/stores/lyric': `
    export const LYRIC_COVER_COLOR_VALUE = '__cover__';
    export const useLyricStore = () => fixture.lyric;
  `,
  '@/stores/player': 'export const usePlayerStore = () => fixture.player;',
  '@/stores/setting': `
    export const LYRIC_PAGE_INK = '#111111';
    export const resolveLyricPageIsDark = (_mode, isDark) => isDark;
    export const useSettingStore = () => fixture.settings;
  `,
  '@/stores/theme': 'export const useThemeStore = () => ({ isDark: true, coverColor: "#123456" });',
  '@/utils/color': `
    export const DEFAULT_ACCENT = '#2442ff';
    export const getNormalizedAccent = (color) => color;
  `,
  '@/composables/usePlayerControls': 'export const usePlayerControls = () => fixture.controls;',
  '@/utils/pageFreeze': `
    export const isPageFrozen = () => fixture.frozen;
    export const onPageFreezeChange = (callback) => {
      fixture.freezeCallback = callback;
      return () => { fixture.freezeCallback = null; };
    };
  `,
  '@/utils/frameBudget': `
    export const scheduleDrawFrame = (_key, callback) => {
      const handle = {};
      fixture.frames.set(handle, callback);
      return handle;
    };
    export const cancelScheduledFrame = (handle) => fixture.frames.delete(handle);
  `,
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
  querySelectorAll(selector) {
    return flatten(this).filter((item) => hasClass(item, selector.slice(1)));
  },
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  },
  getBoundingClientRect() {
    fixture.measurements += 1;
    const width = fixture.glyphWidths[textOf(this)] ?? 10;
    if (hasClass(this, 'ktv-fragment')) {
      // 模拟行内排版：盒左缘 = 前面所有 fragment 宽度之和 + 间距数 × letterSpacing
      let stack = this.parent;
      while (stack && !hasClass(stack, 'ktv-line-stack')) stack = stack.parent;
      let left = 0;
      for (const sibling of stack ? stack.querySelectorAll('.ktv-fragment') : []) {
        if (sibling === this) break;
        left += (fixture.glyphWidths[textOf(sibling)] ?? 10) + fixture.letterSpacing;
      }
      return { width, left, right: left + width, top: 0 };
    }
    return { width, left: 0, right: width, top: 0 };
  },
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
    fixture.patches += 1;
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
const textOf = (tree) => {
  if (tree.type === '#comment' || tree.props['aria-hidden']) return '';
  return (tree.text || '') + tree.children.map(textOf).join('');
};
const fillsOf = (tree) => flatten(tree).filter((item) => hasClass(item, 'ktv-line-fill'));
const edgeOf = (tree) => fillsOf(tree).map((fill) => fill.style.props['--ktv-mask-edge']);
const maskOf = (tree) =>
  fillsOf(tree).map((fill) => ({
    edge: fill.style.props['--ktv-mask-edge'],
    half: fill.style.props['--ktv-mask-half'],
  }));
const hasClass = (item, name) =>
  String(item.props.class ?? '')
    .split(/\s+/)
    .includes(name);
const findButton = (tree, label) =>
  flatten(tree).find((item) => item.type === 'button' && textOf(item).trim() === label);
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await nextTick();
};

const seek = async (ms) => {
  fixture.timelineMs = ms;
  fixture.player.playbackClock = { positionMs: ms };
  await flush();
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
  const oldResizeObserver = globalThis.ResizeObserver;
  const listeners = new Map();
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name) => listeners.delete(name),
  };
  fixture.frames = new Map();
  fixture.frozen = false;
  fixture.glyphWidths = {};
  fixture.letterSpacing = 0;
  fixture.measurements = 0;
  fixture.patches = 0;
  fixture.resizeObservers = [];
  globalThis.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      fixture.resizeObservers.push(this);
    }
    observe(target) {
      this.targets.add(target);
    }
    disconnect() {
      this.targets.clear();
    }
  };
  fixture.skinSettings = reactive({
    backgroundVideo: true,
    videoQuality: 2,
    videoFit: false,
    fontScale: 1,
    fontWeightIndex: 8,
    playedColor: '',
    unplayedColor: '',
    secondaryTextColor: '',
    secondaryUseCoverColor: false,
    lineSpacingScale: 1,
    secondarySpacingScale: 1,
    highRefreshRate: false,
    wordFadeWidth: 0.05,
  });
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
    globalThis.ResizeObserver = oldResizeObserver;
  });
  return { tree, calls, effectDisabled, app, listeners };
}

test('渲染当前句、下一句与划词进度，原声/伴奏快捷设置伴唱混音开关与滑块', async (t) => {
  const { tree, calls } = setup(t);
  await flush();

  assert.match(textOf(tree), /你炸了我的山/);
  assert.match(textOf(tree), /推我过忘川/);
  // 连续前沿推进到第 6 字左缘（第 5 字刚唱完），同时不再写入死变量 --ktv-progress
  assert.deepEqual(edgeOf(tree), ['500.00%', '400.00%', '300.00%', '200.00%', '100.00%', '0.00%']);
  assert.ok(fillsOf(tree).every((fill) => !('--ktv-progress' in fill.style.props)));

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
  assert.deepEqual(edgeOf(tree), [
    '300.00%',
    '200.00%',
    '100.00%',
    '0.00%',
    '-100.00%',
    '-200.00%',
  ]);

  fixture.timelineMs = 4500;
  fixture.player.playbackClock = { positionMs: 4500 };
  await flush();
  assert.match(textOf(tree), /下一句歌词/);
});

test('不同宽度的真实时间片独立填色，空格与换行不被整行 50% 裁剪', async (t) => {
  const { tree } = setup(t);
  fixture.glyphWidths = { I: 2, ' ': 5, w: 20, l: 2, W: 20 };
  fixture.lyric.displayLines = [
    {
      time: 0,
      text: 'I wonderful\nW',
      characters: [
        { text: 'I ', startTime: 0, endTime: 1000 },
        { text: 'wonderful', startTime: 1000, endTime: 3000 },
        { text: '\nW', startTime: 3000, endTime: 4000 },
      ],
    },
  ];
  await seek(1000);
  const segments = flatten(tree).filter((item) => hasClass(item, 'ktv-segment'));
  assert.equal(segments.length, 3, '模板必须按真实时间片分组，而不是一层整行覆盖');
  assert.equal(textOf(segments[0]), 'I ', '保留带时长的尾随空格');
  assert.equal(textOf(segments[1]), 'wonderful');
  assert.equal(flatten(segments[2]).filter((item) => item.type === 'br').length, 1);
  assert.deepEqual(edgeOf(segments[0]), ['350.00%', '100.00%']);
  assert.equal(edgeOf(segments[1])[0], '0.00%');
  assert.ok(
    edgeOf(segments[1])
      .slice(1)
      .every((value) => Number.parseFloat(value) < 0),
  );

  await seek(2000);
  assert.deepEqual(
    edgeOf(segments[1]),
    [
      '230.00%',
      '260.00%',
      '160.00%',
      '60.00%',
      '-40.00%',
      '-140.00%',
      '-240.00%',
      '-340.00%',
      '-2200.00%',
    ],
    '连续前沿按字素真实宽度推进：wonderful 半程时前沿落在第 4 字 60% 处而非按字数均分',
  );
  await seek(3500);
  assert.deepEqual(edgeOf(segments[2]), ['51.25%'], '换行后的片段拥有独立覆盖盒并按连续前沿推进');
  await seek(500);
  assert.deepEqual(edgeOf(segments[1])[0], '-18.75%');
  assert.ok(
    edgeOf(segments[1]).every((value) => Number.parseFloat(value) < 0),
    '暂停向后 seek 清除已唱样式',
  );
});

test('同一个时间片跨行时按实际宽度顺序填充，字体布局变化后重新测量', async (t) => {
  const { tree } = setup(t);
  fixture.glyphWidths = { I: 2, W: 20 };
  fixture.lyric.displayLines = [
    {
      time: 0,
      text: 'I\nW',
      characters: [{ text: 'I\nW', startTime: 0, endTime: 1000 }],
    },
  ];
  await seek(500);
  assert.deepEqual(edgeOf(tree), ['550.00%', '45.00%']);
  fixture.glyphWidths.I = 20;
  fixture.resizeObservers[0].callback();
  assert.deepEqual(edgeOf(tree), ['100.00%', '0.00%']);
});

test('估算 LRC 忽略固定三秒句尾，长句间隔不是间奏，末句回落为四秒', async (t) => {
  const { tree } = setup(t);
  const estimated = (time, text) => ({
    time: time / 1000,
    text,
    charactersEstimated: true,
    characters: [{ text, startTime: time, endTime: time + 3000 }],
  });
  fixture.lyric.displayLines = [estimated(0, '长句歌词'), estimated(20000, '末句')];
  await seek(5000);
  assert.equal(
    flatten(tree).find((item) => hasClass(item, 'ktv-interlude')),
    undefined,
  );
  assert.deepEqual(edgeOf(tree), ['97.50%', '-2.50%', '-102.50%', '-202.50%']);
  await seek(10000);
  assert.deepEqual(edgeOf(tree), ['200.00%', '100.00%', '0.00%', '-100.00%']);
  await seek(22000);
  assert.deepEqual(edgeOf(tree), ['100.00%', '0.00%']);
  await seek(24000);
  assert.deepEqual(edgeOf(tree), ['205.00%', '105.00%']);
});

test('60fps 上限刷新仅写 DOM，暂停 seek 与 visibility/freeze 恢复刷新且卸载清理', async (t) => {
  const { tree, app, listeners } = setup(t);
  await flush();
  fixture.player.isPlaying = true;
  await flush();
  assert.equal(fixture.frames.size, 1);
  const patches = fixture.patches;
  const measurements = fixture.measurements;
  const [handle, frame] = fixture.frames.entries().next().value;
  fixture.frames.delete(handle);
  fixture.timelineMs = 1100;
  frame(performance.now() + 40);
  await flush();
  assert.deepEqual(edgeOf(tree).slice(-1), ['52.50%']);
  assert.equal(fixture.patches, patches, '同一句不触发 Vue 模板逐帧更新');
  assert.equal(fixture.measurements, measurements, '逐帧不读布局尺寸');

  globalThis.document.visibilityState = 'hidden';
  listeners.get('visibilitychange')();
  assert.equal(fixture.frames.size, 0);
  fixture.timelineMs = 500;
  globalThis.document.visibilityState = 'visible';
  listeners.get('visibilitychange')();
  assert.equal(fixture.frames.size, 1);
  assert.deepEqual(edgeOf(tree).slice(0, 3), ['250.00%', '150.00%', '50.00%']);
  fixture.frozen = true;
  fixture.freezeCallback(true);
  assert.equal(fixture.frames.size, 0);
  fixture.frozen = false;
  fixture.freezeCallback(false);
  assert.equal(fixture.frames.size, 1);
  fixture.player.isPlaying = false;
  await seek(100);
  assert.equal(fixture.frames.size, 0);
  assert.equal(edgeOf(tree)[0], '47.50%');
  app.unmount();
  assert.equal(listeners.size, 0);
  assert.equal(fixture.freezeCallback, null);
  assert.equal(fixture.resizeObservers[0].targets.size, 0);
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

test('KTV 渐变蒙版按整句连续前沿计算，单字对称无死区且字间平滑衔接', async (t) => {
  const originalWindow = globalThis.window;
  globalThis.window = {
    getComputedStyle: () => ({ fontSize: '50px' }),
  };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });

  const { tree } = setup(t);
  fixture.glyphWidths = { 测: 50, 试: 50 };

  // 1. 单字句：wordFadeWidth = 0.5（fade = 30px）与 1.0（fade = 60px）在 filled=0 / 0.5 / 1 时完全对称无死区
  fixture.lyric.displayLines = [
    {
      time: 0,
      text: '测',
      characters: [{ text: '测', startTime: 0, endTime: 1000 }],
    },
  ];
  for (const [fadeWidth, expectedHalf, expectedStart, expectedMid, expectedEnd] of [
    [0.5, '30.00%', '-30.00%', '50.00%', '130.00%'],
    [1.0, '60.00%', '-60.00%', '50.00%', '160.00%'],
  ]) {
    fixture.skinSettings.wordFadeWidth = fadeWidth;
    await seek(0);
    assert.deepEqual(maskOf(tree), [{ edge: expectedStart, half: expectedHalf }]);
    await seek(500);
    assert.deepEqual(maskOf(tree), [{ edge: expectedMid, half: expectedHalf }]);
    await seek(1000);
    assert.deepEqual(maskOf(tree), [{ edge: expectedEnd, half: expectedHalf }]);
  }

  // 2. 多字句：第 0 字刚结束时，两字共享同一连续前沿（第 0 字 100%，第 1 字 0%），无断层
  fixture.skinSettings.wordFadeWidth = 0.5;
  fixture.lyric.displayLines = [
    {
      time: 0,
      text: '测试',
      characters: [
        { text: '测', startTime: 0, endTime: 1000 },
        { text: '试', startTime: 1000, endTime: 2000 },
      ],
    },
  ];
  await seek(1000);
  assert.deepEqual(maskOf(tree), [
    { edge: '100.00%', half: '30.00%' },
    { edge: '0.00%', half: '30.00%' },
  ]);
  await seek(2000);
  assert.deepEqual(maskOf(tree), [
    { edge: '230.00%', half: '30.00%' },
    { edge: '130.00%', half: '30.00%' },
  ]);

  // 3. 验证真实 skins/config 的 KTV 字色解析已接入组件样式
  fixture.skinSettings.playedColor = '__cover__';
  await flush();
  const rootEl = flatten(tree).find((item) => hasClass(item, 'ktv-mode'));
  assert.equal(rootEl.props.style['--ktv-played-color'], '#123456');
});

test('KTV 连续前沿测量计入 inline-block 之间的 letter-spacing 间距且整句首尾闭环', async (t) => {
  const originalWindow = globalThis.window;
  globalThis.window = {
    getComputedStyle: () => ({ fontSize: '50px' }),
  };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });

  const { tree } = setup(t);
  fixture.glyphWidths = { 甲: 50, 乙: 50, 丙: 50 };
  fixture.letterSpacing = 2; // 模拟 50px 字号下 0.04em 盒间距
  fixture.skinSettings.wordFadeWidth = 0.2; // fade = 12px, half = 6px (12%)
  fixture.lyric.displayLines = [
    {
      time: 0,
      text: '甲乙丙',
      characters: [
        { text: '甲', startTime: 0, endTime: 1000 },
        { text: '乙', startTime: 1000, endTime: 2000 },
        { text: '丙', startTime: 2000, endTime: 3000 },
      ],
    },
  ];

  // 第 1 字刚结束：前沿中心恰好落在第 2 字左缘（offset 含前置盒间距 2px，即 offset=52）。
  // 若 offset 漏算 letter-spacing（乙 offset 错算为 50），乙的 edge 会变成 4% 造成段间断层。
  await seek(1000);
  assert.deepEqual(maskOf(tree), [
    { edge: '104.00%', half: '12.00%' },
    { edge: '0.00%', half: '12.00%' },
    { edge: '-104.00%', half: '12.00%' },
  ]);

  // 整句唱完：末字 edge = 112%，edge - half = 100%，末字刚好 100% 点亮无半亮残留（坐标系闭环）。
  await seek(3000);
  assert.deepEqual(maskOf(tree), [
    { edge: '320.00%', half: '12.00%' },
    { edge: '216.00%', half: '12.00%' },
    { edge: '112.00%', half: '12.00%' },
  ]);
});
