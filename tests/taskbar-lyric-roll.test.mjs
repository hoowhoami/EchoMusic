import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { parse, compileScript, compileTemplate } from 'vue/compiler-sfc';
import * as vue from 'vue';
import postcss from 'postcss';

// lyricWidth.test.mjs 只覆盖了纯函数的决策规则；这里补上被它漏掉的「管道」：
// 组件的换行钩子是否真的把 rolling 复位、以及复位后窗口是否真的收窄。
// 同时覆盖下一句节点复用与翻译分组，防止副行随旧主行切出后又重新进入。

const filename = 'src/renderer/taskbarPlayer/TaskbarPlayerView.vue';
const source = readFileSync(filename, 'utf8');
const { descriptor } = parse(source, { filename });
const compiled = compileScript(descriptor, { id: 'taskbar-roll-test' });
const code = transformSync(compiled.content, { loader: 'ts', format: 'cjs' }).code;

const widthCode = transformSync(readFileSync('src/renderer/taskbarPlayer/lyricWidth.ts', 'utf8'), {
  loader: 'ts',
  format: 'cjs',
}).code;
const widthMod = { exports: {} };
new Function('module', 'exports', widthCode)(widthMod, widthMod.exports);
const { resolveContentWidth, MIN_CONTENT_WIDTH } = widthMod.exports;

// 使用真实的共享设置模块，保证视图的生效字号/单行判定与持久化/滑杆口径一致。
const taskbarCode = transformSync(readFileSync('src/shared/taskbar.ts', 'utf8'), {
  loader: 'ts',
  format: 'cjs',
}).code;
const taskbarMod = { exports: {} };
new Function('module', 'exports', taskbarCode)(taskbarMod, taskbarMod.exports);
const sharedTaskbar = taskbarMod.exports;

// 编译并执行模板，直接检查渲染出的 VNode 结构、事件绑定与内联样式，而不是匹配源码文本。
const templateResult = compileTemplate({
  source: descriptor.template.content,
  filename,
  id: 'taskbar-roll-test',
  compilerOptions: { bindingMetadata: compiled.bindings },
});
assert.deepEqual(templateResult.errors, []);
const renderModule = { exports: {} };
runInNewContext(transformSync(templateResult.code, { loader: 'ts', format: 'cjs' }).code, {
  module: renderModule,
  exports: renderModule.exports,
  console,
  require: (name) => {
    if (name === 'vue') return vue;
    throw new Error(`Unexpected template dependency: ${name}`);
  },
});
const renderTemplate = renderModule.exports.render;
const renderView = (state) => {
  const setup = vue.proxyRefs(state);
  return renderTemplate(setup, [], setup, setup, {}, {});
};
const vnodeClass = (node) => (typeof node.props?.class === 'string' ? node.props.class : '');
const hasVNodeClass = (node, className) => vnodeClass(node).split(/\s+/).includes(className);
/** 深度遍历 VNode（包括组件插槽返回的节点），便于按结构断言。 */
function walkVNodes(node, visit) {
  if (Array.isArray(node)) {
    node.forEach((child) => walkVNodes(child, visit));
    return;
  }
  if (!node || typeof node !== 'object') return;
  visit(node);
  if (Array.isArray(node.children)) walkVNodes(node.children, visit);
  else if (node.children && typeof node.children === 'object') {
    if (typeof node.children.default === 'function') walkVNodes(node.children.default(), visit);
  }
}
const findVNodes = (tree, predicate) => {
  const found = [];
  walkVNodes(tree, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
};
const findRootSection = (tree) => findVNodes(tree, (node) => node.type === 'section')[0];

/** 编译并执行组件的 setup，返回可观察的宽度状态与已下发的窗口宽度。 */
function harness() {
  const widths = [];
  const module = { exports: {} };
  runInNewContext(code, {
    module,
    console,
    require: (name) => {
      if (name === 'vue')
        return { ...vue, onMounted() {}, onUnmounted() {}, watch: () => () => {} };
      if (name === './lyricWidth') return { resolveContentWidth, MIN_CONTENT_WIDTH };
      if (name === './useTaskbarLyrics')
        return {
          useTaskbarLyrics: () => ({
            snapshot: vue.ref(null),
            playback: vue.ref(null),
            lyric: vue.ref(null),
            line: vue.ref(null),
            nextLine: vue.ref(null),
            lineEndLine: vue.ref(null),
            timeMs: vue.ref(0),
            error: vue.ref(''),
          }),
        };
      if (name === './useTaskbarSeek')
        return {
          useTaskbarSeek: () => ({
            pendingSeekTime: vue.ref(null),
            progressValue: vue.ref(0),
            duration: vue.ref(0),
            isDragging: vue.ref(false),
            handleStart() {},
            handleKeydown() {},
            handleEnd() {},
            handleValueUpdate() {},
            handleCommit() {},
            handleCancel() {},
          }),
        };
      if (name === '@/utils/lyricFilter') return { isLyricLineFiltered: () => false };
      if (name === '@/utils/lyricSnap') return { resolveLyricSnapTargetMs: () => null };
      if (name === '@/composables/useSnappedSeek')
        return {
          useSnappedSeek: ({ progressValue }) => ({
            sliderValue: progressValue,
            commit() {},
            pointerUp() {},
          }),
        };
      if (name === '../../shared/taskbar') return sharedTaskbar;
      if (name === '../../shared/themePalette')
        return {
          neutralThemePalette: () => ({ text: '#000', secondary: '#555', main: '#fff' }),
          DEFAULT_THEME_ACCENT: '#000',
        };
      if (name === '../../shared/font') return { buildFontFamily: () => 'sans-serif' };
      if (name === '../../shared/accentPalette')
        return { createAccentPaletteFromPrimary: () => ({ primaryText: '#000' }) };
      if (name === '@/icons')
        return {
          iconHeart: {},
          iconHeartFilled: {},
          iconMusic: {},
          iconPause: {},
          iconPlay: {},
          iconSkipBack: {},
          iconSkipForward: {},
        };
      if (name === '@iconify/vue') return { Icon: {} };
      if (name === 'reka-ui') return { SliderTrack: {}, SliderRange: {}, SliderThumb: {} };
      if (name === '@/components/ui/SliderRoot.vue') return { default: {} };
      if (name === '@/components/player/AbLoopProgressOverlay.vue') return { default: {} };
      if (name === './TaskbarLyricLine.vue') return { default: {} };
      if (name === '@/theme/sliders.css') return {};
      throw new Error(`Unexpected dependency: ${name}`);
    },
    getComputedStyle: () => ({ paddingLeft: '0px', paddingRight: '0px', columnGap: '0px' }),
    // 形状同步是「逐帧把内容块的实测矩形喂给主进程」。这里同步跑一帧就够了：
    // step 会再排下一帧，rafBusy 直接掐掉，于是每次 reportWidth 恰好上报一条。
    requestAnimationFrame: (callback) => {
      if (rafBusy) return 0;
      rafBusy = true;
      try {
        callback();
      } finally {
        rafBusy = false;
      }
      return 0;
    },
    cancelAnimationFrame: () => {},
    window: {
      innerHeight: 48,
      innerWidth: 800,
      electron: {
        taskbarLyric: { setContentWidth: (value) => widths.push(value), showMain() {} },
        nowPlaying: { command() {} },
      },
    },
    setTimeout,
    clearTimeout,
  });
  let rafBusy = false;
  const state = module.exports.default.setup({}, { expose() {} });
  // 播放态只留歌词（不带封面），天然宽度就只取决于文本（natural = ceil(text + 8)）。
  state.settings.value.playingDisplay = 'lyrics';
  // 这三个用例只验换行动画的宽度冻结，不验「暂停收起」；保持播放态免得落进 idle。
  state.playback.value = { isPlaying: true };
  state.maxWidth.value = 800;
  // 上报的形状取内容块的实测矩形：这里让它返回当前算出来的宽度。
  state.root.value = {
    querySelector: () => null,
    getBoundingClientRect: () => ({ x: 0, width: state.width.value }),
  };
  return { state, widths };
}

const flush = () => new Promise((resolve) => setTimeout(resolve));

test('长行切短行：动画期间不收窄，after-enter 复位后才收窄', async () => {
  const h = harness();
  h.state.primaryWidth.value = 512;
  await h.state.reportWidth();
  assert.equal(h.state.width.value, 520, '长行按自然宽度显示');
  assert.deepEqual(h.widths, [520]);

  // 新短行已测量，但换行动画刚开始（before-enter → rolling = true）。
  h.state.rolling = true;
  h.state.primaryWidth.value = 212;
  await h.state.reportWidth();
  assert.equal(h.state.width.value, 520, '动画期间保持旧宽度，旧行尾巴不被裁');
  // 形状是逐帧贴的：动画期间上报的必须全是旧宽度，绝不能先把窗口收窄。
  assert.ok(
    h.widths.every((value) => value === 520),
    '动画期间不能把更小的形状报给主进程，否则旧行尾巴会被裁掉',
  );

  // after-enter → finishRoll：旧行已滑出，此时才收窄。
  h.state.finishRoll();
  await flush();
  assert.equal(h.state.width.value, 220, '动画结束后收窄到新行尺寸');
  assert.equal(h.widths.at(-1), 220, '动画结束后才把收窄后的形状报下去');
});

test('短行切长行：动画期间照常放行变宽，新行升入时不被裁', async () => {
  const h = harness();
  h.state.primaryWidth.value = 292;
  await h.state.reportWidth();
  h.state.rolling = true;
  h.state.primaryWidth.value = 612;
  await h.state.reportWidth();
  assert.equal(h.state.width.value, 620, '变宽不必等动画结束');
});

test('finishRoll 一定复位 rolling，否则窗口会只增不减', async () => {
  const h = harness();
  h.state.primaryWidth.value = 512;
  await h.state.reportWidth();
  h.state.rolling = true;
  h.state.finishRoll();
  assert.equal(h.state.rolling, false);
  // 复位后再量到更窄的行，必须能收窄（回归：rolling 卡住 → 永久 520）。
  h.state.primaryWidth.value = 212;
  await h.state.reportWidth();
  assert.equal(h.state.width.value, 220);
});

test('换行动画钩子已接线：进入、离开和取消均维护宽度保护', () => {
  const h = harness();
  const lines = sampleLines();
  setLyrics(h, lines);
  const tree = renderView(h.state);
  const groups = findVNodes(tree, (node) => node.type === vue.TransitionGroup);
  assert.equal(groups.length, 1, '使用按行身份复用的过渡组');
  const group = groups[0];
  assert.equal(group.props?.tag, 'div');
  assert.equal(group.props?.name, 'taskbar-lines');
  assert.equal(group.props?.onBeforeEnter, h.state.beginRoll, 'before-enter 必须冻结宽度');
  assert.equal(group.props?.onBeforeLeave, h.state.beginRoll, 'before-leave 必须冻结宽度');
  for (const hook of ['onAfterEnter', 'onAfterLeave', 'onEnterCancelled', 'onLeaveCancelled']) {
    assert.equal(group.props?.[hook], h.state.finishRoll, `${hook} 必须释放该节点的记录`);
  }
  const rows = findVNodes(
    group,
    (node) => typeof node.type === 'string' && hasVNodeClass(node, 'lyric-row'),
  );
  assert.equal(rows.length, h.state.lyricRows.value.length, '渲染行数应与 lyricRows 一致');
  rows.forEach((node, index) => {
    assert.equal(
      node.props?.key,
      h.state.lyricRows.value[index].key,
      '每行以 row.key 作为节点身份复用',
    );
  });
});

function setLyrics(h, lines, index = 0) {
  h.state.playback.value = { isPlaying: true, trackId: '歌曲甲', artist: '歌手' };
  h.state.lyric.value = { trackId: '歌曲甲', lines, wantRomanization: false };
  h.state.line.value = h.state.lyric.value.lines[index] ?? null;
  h.state.nextLine.value = h.state.lyric.value.lines[index + 1] ?? null;
}

const sampleLines = () => [
  { time: 1, text: '第一句' },
  { time: 3, text: '第二句' },
  { time: 5, text: '第三句' },
];

test('下一句升为主行时沿用原节点身份，只有旧主行离开', () => {
  const h = harness();
  const lines = sampleLines();
  setLyrics(h, lines);
  const before = h.state.lyricRows.value;
  assert.equal(before.length, 2);
  assert.equal(before[1].text, '第二句');
  assert.equal(before[1].preview, true);
  assert.equal(before[0].translation, '', '下一句不属于主行的附属翻译');

  setLyrics(h, lines, 1);
  const after = h.state.lyricRows.value;
  assert.equal(after[0].key, before[1].key, '已显示的第二句直接复用并上移，不重新进入');
  assert.equal(after[0].preview, false);
  assert.equal(after[0].line.text, '第二句');
  assert.equal(after[1].text, '第三句');
  assert.ok(!after.some((row) => row.key === before[0].key), '仅第一句退出');
});

test('翻译与当前歌词组成同一过渡节点，下一句不会被当成翻译', () => {
  const h = harness();
  const lines = sampleLines().map((line) => ({ ...line, translated: `翻译：${line.text}` }));
  setLyrics(h, lines);
  h.state.settings.value.showTranslation = true;
  const before = h.state.lyricRows.value;
  assert.equal(before.length, 1);
  assert.equal(before[0].translation, '翻译：第一句');
  setLyrics(h, lines, 1);
  const after = h.state.lyricRows.value;
  assert.equal(after.length, 1);
  assert.notEqual(after[0].key, before[0].key, '原文和翻译一起切出');
  assert.equal(after[0].translation, '翻译：第二句');

  h.state.settings.value.showTranslation = false;
  assert.equal(h.state.lyricRows.value[0].key, after[0].key, '切翻译开关不替换当前歌词');
  assert.equal(h.state.lyricRows.value[0].translation, '');
  assert.equal(h.state.lyricRows.value[1].text, '第三句');
});

test('无翻译时预览下一句，罗马音仍跟随所属原文切出', () => {
  const h = harness();
  const lines = sampleLines();
  lines[1].romanized = '第二句的罗马音';
  setLyrics(h, lines);
  h.state.settings.value.showTranslation = true;
  h.state.lyric.value.wantRomanization = true;
  const previewKey = h.state.lyricRows.value[1].key;
  h.state.line.value = h.state.lyric.value.lines[1];
  h.state.nextLine.value = h.state.lyric.value.lines[2];
  const rows = h.state.lyricRows.value;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, previewKey, '带罗马音的新主行也复用此前预览节点');
  assert.equal(rows[0].translation, '第二句的罗马音');
});

test('重复句按时间与索引区分，跨歌曲不复用同文歌词', () => {
  const h = harness();
  const lines = [
    { time: 1, text: '相同歌词' },
    { time: 1, text: '相同歌词' },
    { time: 5, text: '相同歌词' },
  ];
  setLyrics(h, lines);
  const before = h.state.lyricRows.value;
  assert.notEqual(before[0].key, before[1].key, '同时间同文本的两行也不冲突');
  setLyrics(h, lines, 1);
  assert.equal(h.state.lyricRows.value[0].key, before[1].key);
  const key = h.state.lyricRows.value[0].key;
  h.state.lyric.value.trackId = '歌曲乙';
  h.state.playback.value.trackId = '歌曲乙';
  assert.notEqual(h.state.lyricRows.value[0].key, key);
});

test('单行模式只显示当前主行，禁止翻译、音译、下一句预览与歌手副行且不破坏翻译偏好', () => {
  const h = harness();
  const lines = sampleLines().map((item, index) => ({
    ...item,
    translated: `译文${index + 1}`,
    romanized: `音译${index + 1}`,
  }));
  setLyrics(h, lines, 0);
  h.state.settings.value.showTranslation = true;
  h.state.lyric.value.wantRomanization = true;

  // 未开单行：有翻译时显示翻译副行。
  assert.equal(h.state.lyricRows.value.length, 1);
  assert.equal(h.state.lyricRows.value[0].translation, '译文1');

  h.state.settings.value.singleLine = true;
  assert.equal(h.state.lyricRows.value.length, 1, '单行模式只保留一个节点');
  assert.equal(h.state.lyricRows.value[0].text, '第一句');
  assert.equal(h.state.lyricRows.value[0].translation, '');
  assert.equal(h.state.lyricRows.value[0].preview, false);
  assert.equal(h.state.secondary.value, '', '副行文本为空，宽度缓存随之清零');

  // 没有翻译时音译同样被禁止。
  h.state.line.value = { ...lines[0], translated: undefined };
  assert.equal(h.state.secondary.value, '', '单行模式下不显示音译');
  assert.equal(h.state.lyricRows.value.length, 1);

  // 关闭翻译与音译后，下一句预览和歌手信息也不能在单行模式出现。
  h.state.settings.value.showTranslation = false;
  h.state.lyric.value.wantRomanization = false;
  h.state.line.value = lines[0];
  assert.equal(h.state.lyricRows.value.length, 1, '下一句预览在单行模式下隐藏');
  h.state.line.value = lines[2];
  h.state.nextLine.value = null;
  assert.equal(h.state.lyricRows.value.length, 1, '末句歌手信息在单行模式下隐藏');
  h.state.line.value = null;
  assert.equal(h.state.lyricRows.value.length, 1, '无当前行时兜底主行仍只有一行');

  // 关闭单行后恢复原翻译偏好并重新显示副行。
  h.state.line.value = lines[0];
  h.state.settings.value.showTranslation = true;
  h.state.settings.value.singleLine = false;
  assert.equal(h.state.lyricRows.value.length, 1);
  assert.equal(h.state.lyricRows.value[0].translation, '译文1', '关闭单行后恢复原翻译开关');
});

test('歌手信息不附着在当前句，低任务栏只渲染当前歌词', () => {
  const h = harness();
  const lines = sampleLines();
  setLyrics(h, lines, 2);
  const rows = h.state.lyricRows.value;
  assert.equal(rows[0].translation, '');
  assert.equal(rows[1].text, '歌手');
  h.state.twoLinesVisible.value = false;
  assert.equal(h.state.lyricRows.value.length, 1, '隐藏的下一句不参与节点复用和移位');
  assert.equal(h.state.lyricRows.value[0].text, '第三句');
});

test('连续切行或取消单个过渡时，其他节点仍在保护窗口宽度', async () => {
  const h = harness();
  h.state.primaryWidth.value = 512;
  await h.state.reportWidth();
  const oldLine = {};
  const entering = {};
  h.state.beginRoll(oldLine);
  h.state.beginRoll(entering);
  h.state.primaryWidth.value = 212;
  h.state.finishRoll(entering);
  await flush();
  assert.equal(h.state.rolling, true, '进入完成或被取消，旧行尚未离开仍不能收窄');
  assert.equal(h.state.width.value, 520);
  h.state.finishRoll(oldLine);
  await flush();
  assert.equal(h.state.rolling, false);
  assert.equal(h.state.width.value, 220);
});

test('最后一句复用上移、没有新节点进入时，离开收尾也能解除宽度保护', async () => {
  const h = harness();
  const lines = sampleLines();
  setLyrics(h, lines, 1);
  const previewKey = h.state.lyricRows.value[1].key;
  setLyrics(h, lines, 2);
  h.state.playback.value.artist = '';
  assert.equal(h.state.lyricRows.value.length, 1);
  assert.equal(h.state.lyricRows.value[0].key, previewKey, '末句复用此前预览，没有新节点进入');
  h.state.primaryWidth.value = 512;
  await h.state.reportWidth();
  const leaving = {};
  h.state.beginRoll(leaving);
  h.state.primaryWidth.value = 212;
  await h.state.reportWidth();
  assert.equal(h.state.width.value, 520);
  h.state.finishRoll(leaving);
  await flush();
  assert.equal(h.state.rolling, false);
  assert.equal(h.state.width.value, 220);
});

test('单行生效判定同时驱动类名、副行渲染与根节点字号变量，并与两行上限一致', () => {
  const h = harness();
  setLyrics(h, sampleLines(), 0);
  h.state.settings.value = {
    ...h.state.settings.value,
    showTranslation: false,
    wordByWord: false,
    singleLine: true,
    playingDisplay: 'both',
    fontSize: 36,
  };

  let tree = renderView(h.state);
  let section = findRootSection(tree);
  let copy = findVNodes(tree, (node) => hasVNodeClass(node, 'copy'))[0];
  assert.equal(section.props?.style?.['--font-size'], '36px', '单行生效时按单行字号渲染');
  assert.ok(hasVNodeClass(copy, 'single-line'), '单行生效时歌词容器绑定 single-line 类名');
  assert.equal(h.state.lyricRows.value.length, 1, '单行生效时只保留当前句一行');
  assert.equal(
    findVNodes(tree, (node) => typeof node.type === 'object' && vnodeClass(node) === 'secondary')
      .length,
    0,
    '单行生效时副行节点不渲染',
  );

  // 两行模式即使偏好里存了 36，滑杆/渲染也按两行上限 22 生效。
  h.state.settings.value = {
    ...h.state.settings.value,
    singleLine: false,
    playingDisplay: 'both',
    fontSize: 36,
  };
  tree = renderView(h.state);
  section = findRootSection(tree);
  copy = findVNodes(tree, (node) => hasVNodeClass(node, 'copy'))[0];
  assert.equal(section.props?.style?.['--font-size'], '22px', '两行模式高字号按两行上限渲染');
  assert.equal(h.state.settings.value.fontSize, 36, '组件只读取生效字号，不就地改写外部偏好对象');
  assert.equal(copy && hasVNodeClass(copy, 'single-line'), false, '两行模式不绑定单行类名');
  assert.equal(h.state.lyricRows.value.length, 2, '两行模式恢复当前句与下一句预览');
  assert.ok(
    findVNodes(tree, (node) => typeof node.type === 'object' && vnodeClass(node) === 'secondary')
      .length > 0,
    '两行模式仍渲染副行节点',
  );

  // 封面态会隐藏单行开关，因此即使持久化 singleLine=true，也按两行上限与两行渲染。
  h.state.settings.value = {
    ...h.state.settings.value,
    singleLine: true,
    playingDisplay: 'cover',
    fontSize: 36,
  };
  tree = renderView(h.state);
  section = findRootSection(tree);
  copy = findVNodes(tree, (node) => hasVNodeClass(node, 'copy'))[0];
  assert.equal(section.props?.style?.['--font-size'], '22px', '封面态按两行上限渲染');
  assert.equal(copy && hasVNodeClass(copy, 'single-line'), false, '封面态不绑定单行类名');
});
test('单行模式主行字号按整条任务栏高度计算，且不破坏两行高度公式', () => {
  const styleRoot = postcss.parse(descriptor.styles.map((style) => style.content).join('\n'));
  const compactCssValue = (value) => value.replace(/\s+/g, '');
  const topLevelRulesForSelector = (selector) =>
    styleRoot.nodes.filter((node) => node.type === 'rule' && node.selectors.includes(selector));
  const declarationValue = (rule, prop) =>
    rule.nodes.find((node) => node.type === 'decl' && node.prop === prop)?.value;

  const basePrimary = topLevelRulesForSelector('.primary');
  assert.equal(basePrimary.length, 1, '.primary 的基础字号规则保持唯一，避免覆盖关系漂移');
  assert.equal(
    compactCssValue(declarationValue(basePrimary[0], 'font-size')),
    compactCssValue('min(var(--font-size), max(11px, calc((100vh - 10px) / 2.3)))'),
    '两行模式主行仍按两行高度公式计算',
  );

  const singleLinePrimary = topLevelRulesForSelector('.copy.single-line .primary');
  assert.equal(singleLinePrimary.length, 1, '单行模式存在专门的 .copy.single-line .primary 规则');
  assert.equal(
    compactCssValue(declarationValue(singleLinePrimary[0], 'font-size')),
    compactCssValue('min(var(--font-size), max(11px, calc(100vh - 16px)))'),
    '单行模式按整条任务栏高度计算主行字号',
  );
});
test('移位动画与进出动画同速，且减少动态效果时关闭移位', () => {
  const styleRoot = postcss.parse(descriptor.styles.map((style) => style.content).join('\n'));
  const compactCssValue = (value) => value.replace(/\s+/g, '');
  const transitionRule = styleRoot.nodes.filter(
    (rule) =>
      rule.type === 'rule' &&
      rule.selectors.includes('.taskbar-lines-move') &&
      rule.selectors.includes('.taskbar-lines-enter-active') &&
      rule.selectors.includes('.taskbar-lines-leave-active'),
  );
  assert.equal(transitionRule.length, 1, '移位与进出动画共用同一顶层过渡规则');
  const transitionValue = compactCssValue(
    transitionRule[0].nodes.find((node) => node.type === 'decl' && node.prop === 'transition')
      ?.value ?? '',
  );
  assert.ok(transitionValue.includes('transform0.5s'), '移位使用 0.5s 过渡');
  assert.ok(transitionValue.includes('opacity0.5s'), '进出淡入淡出与移位同速');

  let reducedMotionRule = null;
  styleRoot.walkAtRules('media', (atRule) => {
    if (compactCssValue(atRule.params) !== '(prefers-reduced-motion:reduce)') return;
    atRule.walkRules((rule) => {
      if (
        !reducedMotionRule &&
        rule.selectors.includes('.taskbar-lines-move') &&
        rule.selectors.includes('.taskbar-lines-enter-active') &&
        rule.selectors.includes('.taskbar-lines-leave-active')
      ) {
        reducedMotionRule = rule;
      }
    });
  });
  assert.ok(reducedMotionRule, '减少动态效果媒体查询覆盖移位与进出动画');
  const reducedTransition = reducedMotionRule.nodes.find(
    (node) => node.type === 'decl' && node.prop === 'transition',
  );
  assert.equal(compactCssValue(reducedTransition?.value ?? ''), 'none', '减少动态效果时关闭过渡');
});
