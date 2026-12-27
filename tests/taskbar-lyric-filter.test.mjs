import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { parse, compileScript } from 'vue/compiler-sfc';
import * as vue from 'vue';

// 任务栏歌词按本端规则消费 nowPlaying 快照的 filterEnabled/filterPattern：
// 主行跳过被过滤行（命中过滤行时回溯最近可见行）、下一句预览找下一条可见行，
// 溢出滚动结束时间按原始紧邻下一行界定，不把被过滤行时长并入当前行。

const loadTsModule = (filename, mocks = {}) => {
  const code = transformSync(readFileSync(filename, 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  const module = { exports: {} };
  runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    require: (name) => {
      if (name in mocks) return mocks[name];
      throw new Error(`Unexpected dependency in ${filename}: ${name}`);
    },
  });
  return module.exports;
};

// 与 stores/lyric.ts 相同的默认正则字面量与 testLyricFilter 语义（含缓存与非法正则兜底）
const storeSource = readFileSync('src/renderer/stores/lyric.ts', 'utf8');
const defaultPatternMatch = storeSource.match(
  /export const DEFAULT_LYRIC_FILTER_PATTERN =\s*'([^']+)'/,
);
assert.ok(defaultPatternMatch, '应能从 lyric store 提取默认过滤正则');
const DEFAULT_LYRIC_FILTER_PATTERN = defaultPatternMatch[1];

const testLyricFilter = (text, enabled, pattern) => {
  if (!enabled || !text) return false;
  const effectivePattern = pattern.trim() || DEFAULT_LYRIC_FILTER_PATTERN;
  try {
    return new RegExp(effectivePattern).test(text);
  } catch {
    return false;
  }
};

const sharedTaskbar = loadTsModule('src/shared/taskbar.ts');
const timelineMod = loadTsModule('src/renderer/composables/useLyricTimeline.ts');
const lyricFilterMod = loadTsModule('src/renderer/utils/lyricFilter.ts', {
  '@/stores/lyric': { testLyricFilter },
});
const { resolveTaskbarLyricRows } = loadTsModule('src/renderer/taskbarPlayer/useTaskbarLyrics.ts', {
  vue,
  '@/composables/useLyricTimeline': timelineMod,
  '@/utils/lyricFilter': lyricFilterMod,
});

const LINES = [
  { time: 0, text: '作词：张三' },
  { time: 2, text: '作曲：李四' },
  { time: 5, text: '第一句正文' },
  { time: 9, text: '编曲：王五' },
  { time: 10, text: 'OP：某某公司' },
  { time: 14, text: '第二句正文' },
  { time: 18, text: '未经著作权人许可不得翻唱' },
  { time: 20, text: '第三句正文' },
  { time: 24, text: '混音：赵六' },
];
const defaultFilter = { enabled: true, pattern: '' };

test('开头处于被过滤的制作信息行时主行为空（由视图兜底歌名），下一句指向首条可见行', () => {
  const rows = resolveTaskbarLyricRows(LINES, 3000, defaultFilter);
  assert.equal(rows.line, null);
  assert.equal(rows.nextLine, LINES[2]);
  assert.equal(rows.lineEndLine, null);
});

test('当前句正常播放时，下一句预览跳过连续被过滤行，结束参照取原始紧邻下一行', () => {
  const rows = resolveTaskbarLyricRows(LINES, 6000, defaultFilter);
  assert.equal(rows.line, LINES[2]);
  assert.equal(rows.nextLine, LINES[5], '下一句预览应跳过编曲与 OP 行直达第二句正文');
  assert.equal(rows.lineEndLine, LINES[3], '结束参照应是原始紧邻下一行（9s）而非下一可见行（14s）');
});

test('播放时间落在被过滤行区间内时主行保持上一条可见行，不闪出被过滤文本', () => {
  const rows = resolveTaskbarLyricRows(LINES, 11000, defaultFilter);
  assert.equal(rows.line, LINES[2]);
  assert.equal(rows.nextLine, LINES[5]);
  // 可见行索引为 2，原始紧邻下一行是 9s 的编曲行，当前行在其结束点（9s）后即已完成滚动
  assert.equal(rows.lineEndLine, LINES[3]);
});

test('末尾被过滤行期间 nextLine 为 null，末条可见行 lineEndLine 回退为 null', () => {
  const rows = resolveTaskbarLyricRows(LINES, 25000, defaultFilter);
  assert.equal(rows.line, LINES[7]);
  assert.equal(rows.nextLine, null);
  assert.equal(rows.lineEndLine, LINES[8]);
});

test('关闭过滤或自定义正则时严格按当前配置过滤', () => {
  const disabled = resolveTaskbarLyricRows(LINES, 1000, { enabled: false, pattern: '' });
  assert.equal(disabled.line, LINES[0]);
  assert.equal(disabled.nextLine, LINES[1]);
  assert.equal(disabled.lineEndLine, LINES[1]);

  const custom = resolveTaskbarLyricRows(LINES, 1000, { enabled: true, pattern: '^作曲' });
  assert.equal(custom.line, LINES[0], '自定义正则只过滤作曲，作词行应保留显示');
  assert.equal(custom.nextLine, LINES[2], '下一句跳过作曲行');

  const invalidRegex = resolveTaskbarLyricRows(LINES, 1000, { enabled: true, pattern: '[' });
  assert.equal(invalidRegex.line, LINES[0], '非法正则回退为不过滤，不崩溃');
  assert.equal(invalidRegex.nextLine, LINES[1]);
});

test('空歌词数组安全返回 null', () => {
  const rows = resolveTaskbarLyricRows([], 1000, defaultFilter);
  assert.equal(rows.line, null);
  assert.equal(rows.nextLine, null);
  assert.equal(rows.lineEndLine, null);
});

/** 编译并执行 TaskbarPlayerView setup，返回响应式绑定供直接断言。 */
function mountView(hookState) {
  const filename = 'src/renderer/taskbarPlayer/TaskbarPlayerView.vue';
  const source = readFileSync(filename, 'utf8');
  const { descriptor } = parse(source, { filename });
  const compiled = compileScript(descriptor, { id: 'taskbar-filter-test' });
  const code = transformSync(compiled.content, { loader: 'ts', format: 'cjs' }).code;
  const module = { exports: {} };
  runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    require: (name) => {
      if (name === 'vue')
        return { ...vue, onMounted() {}, onUnmounted() {}, watch: () => () => {} };
      if (name === './lyricWidth') return { resolveContentWidth: () => 100, MIN_CONTENT_WIDTH: 40 };
      if (name === './useTaskbarLyrics') return { useTaskbarLyrics: () => hookState };
      if (name === './useTaskbarSeek')
        return {
          useTaskbarSeek: () => ({
            pendingSeekTime: vue.ref(null),
            progressValue: vue.ref(0),
            duration: vue.ref(30),
            isDragging: vue.ref(false),
            handleStart() {},
            handleKeydown() {},
            handleEnd() {},
            handleValueUpdate() {},
            handleCommit() {},
            handleCancel() {},
          }),
        };
      if (name === '@/composables/useSnappedSeek')
        return {
          useSnappedSeek: ({ progressValue }) => ({
            sliderValue: progressValue,
            commit() {},
            pointerUp() {},
          }),
        };
      if (name === '@/utils/lyricFilter')
        return {
          isLyricLineFiltered: (line, cfg) => testLyricFilter(line?.text, cfg.enabled, cfg.pattern),
        };
      if (name === '@/utils/lyricSnap') return { resolveLyricSnapTargetMs: () => null };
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
    window: { innerHeight: 48, innerWidth: 800 },
    setTimeout,
    clearTimeout,
  });
  return module.exports.default.setup({}, { expose() {} });
}

const createHookState = () => {
  const lyric = vue.ref({
    trackId: 'track-1',
    lines: LINES,
    timeOffset: 100,
    wantTranslation: false,
    filterEnabled: true,
    filterPattern: '',
  });
  const playback = vue.ref({
    trackId: 'track-1',
    lyricHash: 'track-1',
    title: '测试歌曲',
    artist: '测试歌手',
    duration: 30,
    isPlaying: true,
  });
  const snapshot = vue.computed(() =>
    lyric.value ? { playback: playback.value, lyric: lyric.value } : null,
  );
  return {
    snapshot,
    playback,
    lyric,
    line: vue.ref(null),
    nextLine: vue.ref(null),
    lineEndLine: vue.ref(null),
    timeMs: vue.ref(0),
    error: vue.ref(''),
  };
};

test('任务栏视图：主行、下一句预览与 lineEndTimeMs 均消费过滤后的行与原始结束参照', () => {
  const hookState = createHookState();
  hookState.line.value = LINES[2];
  hookState.nextLine.value = LINES[5];
  hookState.lineEndLine.value = LINES[3];
  const state = mountView(hookState);

  assert.equal(state.primary.value, '第一句正文');
  assert.equal(state.secondary.value, '第二句正文', '副行预览展示下一条可见行');
  assert.equal(
    state.lineEndTimeMs.value,
    9000,
    '结束时间用原始紧邻下一行（9s）而非下一条可见行（14s）',
  );

  // 开启翻译时副行仍优先展示当前可见行翻译
  hookState.lyric.value = { ...hookState.lyric.value, wantTranslation: true };
  hookState.line.value = { ...LINES[2], translated: '译文第一句' };
  state.settings.value.showTranslation = true;
  assert.equal(state.secondary.value, '译文第一句');

  // 末句无下一条可见行时回退到时长
  hookState.nextLine.value = null;
  hookState.lineEndLine.value = null;
  assert.equal(state.lineEndTimeMs.value, 30 * 1000 + 100);
});

test('任务栏视图：开头被过滤区间主行为空时兜底歌名，副行显示歌手而不显示被过滤文本', () => {
  const hookState = createHookState();
  hookState.line.value = null;
  hookState.nextLine.value = LINES[2];
  hookState.lineEndLine.value = null;
  hookState.timeMs.value = 1000;
  const state = mountView(hookState);

  assert.equal(state.primary.value, '测试歌曲');
  assert.equal(state.secondary.value, '测试歌手');
  assert.equal(state.lineEndTimeMs.value, undefined);
  assert.ok(!state.lyricRows.value.some((row) => row.text === LINES[0].text));
  assert.ok(!state.lyricRows.value.some((row) => row.text === LINES[2].text));
});
