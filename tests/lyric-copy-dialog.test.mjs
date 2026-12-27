import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import * as lyricCopy from '../src/renderer/utils/lyricCopy.ts';

const require = createRequire(import.meta.url);
const { parse, compileScript } = require('vue/compiler-sfc');
const { descriptor } = parse(
  readFileSync(new URL('../src/renderer/views/lyric/LyricCopyDialog.vue', import.meta.url), 'utf8'),
);
const compiled = transformSync(compileScript(descriptor, { id: 'lyric-copy-dialog' }).content, {
  loader: 'ts',
  format: 'cjs',
}).code;

const flush = () => new Promise((resolve) => setImmediate(resolve));

const lyricLines = [
  { text: 'line one', translated: '第一行', romanized: 'l1' },
  { text: 'line two', translated: '第二行' },
  { text: '   ' },
  { text: 'line three', romanized: 'l3' },
];

function mountCopyDialog(t, overrides = {}) {
  const props = vue.reactive({ open: false });
  const store = vue.reactive({
    displayLines: lyricLines,
    currentIndex: -1,
    hasTranslation: false,
    hasRomanization: false,
    wantTranslation: false,
    wantRomanization: false,
    displayRevision: 0,
    ...overrides,
  });
  const toasts = [];
  const writes = [];
  const clipboard = {
    writeText: async (text) => {
      writes.push(text);
    },
  };
  const deps = {
    vue,
    '@vueuse/core': {
      useVModel: (target, key, emit) =>
        vue.computed({
          get: () => target[key],
          set: (value) => emit(`update:${key}`, value),
        }),
    },
    '@/components/ui/Dialog.vue': {},
    '@/components/ui/Button.vue': {},
    '@/stores/lyric': { useLyricStore: () => store },
    '@/stores/toast': {
      useToastStore: () => ({
        success: (message) => toasts.push(['success', message]),
        actionFailed: (message) => toasts.push(['failed', message]),
      }),
    },
    '@/icons': { iconCheckMark: {}, iconCopy: {}, iconCurrentLocation: {}, iconMinus: {} },
    '@/utils/lyricCopy': lyricCopy,
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(
    (name) => {
      assert.ok(name in deps, name);
      return deps[name];
    },
    module,
    module.exports,
  );
  const scope = vue.effectScope();
  const emit = (event, value) => {
    if (event === 'update:open') props.open = Boolean(value);
  };
  const view = scope.run(() => module.exports.default.setup(props, { expose() {}, emit }));
  t.after(() => scope.stop());
  return { view, props, store, toasts, writes, clipboard };
}

const stubClipboard = (t, clipboard) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  });
};

test('lyric copy dialog snapshots the current line on open and can relocate to it', async (t) => {
  const f = mountCopyDialog(t, { currentIndex: 1 });
  f.props.open = true;
  await flush();
  assert.deepEqual([...f.view.selectedIndices.value], [1]);
  assert.equal(f.view.copyText.value, 'line two');

  // 打开后的播放进度变化不改写已快照的选区。
  f.store.currentIndex = 3;
  await flush();
  assert.deepEqual([...f.view.selectedIndices.value], [1]);
  assert.equal(f.view.copyText.value, 'line two');

  f.view.locateCurrentLine();
  assert.deepEqual([...f.view.selectedIndices.value], [3]);
  assert.equal(f.view.copyText.value, 'line three');
});

test('lyric copy dialog selects nothing during the intro and toggles select-all states', async (t) => {
  const f = mountCopyDialog(t);
  f.props.open = true;
  await flush();
  assert.equal(f.view.selectedCount.value, 0);
  assert.equal(f.view.hasCurrentLine.value, false);
  assert.equal(f.view.allSelected.value, false);
  assert.equal(f.view.someSelected.value, false);

  f.view.toggleSelectAll();
  assert.deepEqual(
    [...f.view.selectedIndices.value].sort((a, b) => a - b),
    [0, 1, 3],
  );
  assert.equal(f.view.allSelected.value, true);
  assert.equal(f.view.copyText.value, 'line one\nline two\nline three');

  f.view.toggleLine(1);
  assert.equal(f.view.allSelected.value, false);
  assert.equal(f.view.someSelected.value, true);
  assert.equal(f.view.selectedCount.value, 2);

  f.view.toggleSelectAll();
  assert.equal(f.view.allSelected.value, true);
  f.view.toggleSelectAll();
  assert.equal(f.view.selectedCount.value, 0);
});

test('lyric copy dialog shift-click selects the visible range across skipped blank lines', async (t) => {
  const f = mountCopyDialog(t);
  f.props.open = true;
  await flush();

  f.view.handleLineClick(0, { shiftKey: false });
  assert.deepEqual([...f.view.selectedIndices.value], [0]);

  // 空行（下标 2）不可选，区间按可见行位置映射到 [0, 1, 3]。
  f.view.handleLineClick(3, { shiftKey: true });
  assert.deepEqual(
    [...f.view.selectedIndices.value].sort((a, b) => a - b),
    [0, 1, 3],
  );

  f.view.handleLineClick(1, { shiftKey: false });
  assert.deepEqual(
    [...f.view.selectedIndices.value].sort((a, b) => a - b),
    [0, 3],
  );

  // Shift 点击已选中的端点时取消整段。
  f.view.handleLineClick(3, { shiftKey: true });
  assert.deepEqual([...f.view.selectedIndices.value], [0]);
});

test('lyric copy dialog toggles translation and romanization without writing back page settings', async (t) => {
  const f = mountCopyDialog(t, {
    currentIndex: 0,
    hasTranslation: true,
    hasRomanization: true,
  });
  f.props.open = true;
  await flush();
  assert.equal(f.view.copyText.value, 'line one');

  f.view.includeTranslation.value = true;
  assert.equal(f.view.copyText.value, 'line one\n第一行');
  f.view.toggleSelectAll();
  assert.equal(f.view.copyText.value, 'line one\n第一行\nline two\n第二行\nline three\nl3');

  f.view.includeRomanization.value = true;
  assert.equal(f.view.copyText.value, 'line one\n第一行\nl1\nline two\n第二行\nline three\nl3');
  assert.equal(f.store.wantTranslation, false);
  assert.equal(f.store.wantRomanization, false);
});

test('lyric copy dialog copies selected lines, closes on success, and reports clipboard failure', async (t) => {
  const f = mountCopyDialog(t, { currentIndex: 0, hasTranslation: true });
  stubClipboard(t, f.clipboard);
  f.props.open = true;
  await flush();

  f.view.includeTranslation.value = true;
  await f.view.handleCopy();
  assert.deepEqual(f.writes, ['line one\n第一行']);
  assert.deepEqual(f.toasts, [['success', '已复制 1 行歌词']]);
  assert.equal(f.props.open, false);

  f.props.open = true;
  await flush();
  f.clipboard.writeText = async () => {
    throw new Error('denied');
  };
  await f.view.handleCopy();
  assert.deepEqual(f.toasts.at(-1), ['failed', '复制歌词']);
  assert.equal(f.props.open, true);
});

test('lyric copy dialog copies all lines regardless of selection and follows copy mode switches', async (t) => {
  const f = mountCopyDialog(t, {
    currentIndex: 1,
    hasTranslation: true,
    hasRomanization: true,
  });
  stubClipboard(t, f.clipboard);
  f.props.open = true;
  await flush();

  // 取消全部选择后仍能复制全部，且不改动原选区。
  f.view.clearSelection();
  await f.view.handleCopyAll();
  assert.deepEqual(f.writes, ['line one\nline two\nline three']);
  assert.deepEqual(f.toasts.at(-1), ['success', '已复制 3 行歌词']);
  assert.equal(f.props.open, false);
  assert.equal(f.view.selectedCount.value, 0);

  // 开启译文与音译后按当前开关拼接全部行。
  f.props.open = true;
  await flush();
  f.view.includeTranslation.value = true;
  f.view.includeRomanization.value = true;
  f.view.selectAll();
  f.view.toggleLine(1);
  await f.view.handleCopyAll();
  assert.equal(f.writes.at(-1), 'line one\n第一行\nl1\nline two\n第二行\nline three\nl3');
  assert.equal(f.view.selectedCount.value, 2);

  // 剪贴板失败时不关闭弹窗并提示失败。
  f.props.open = true;
  await flush();
  f.clipboard.writeText = async () => {
    throw new Error('denied');
  };
  await f.view.handleCopyAll();
  assert.deepEqual(f.toasts.at(-1), ['failed', '复制歌词']);
  assert.equal(f.props.open, true);

  // 无歌词时禁用且不写入剪贴板。
  f.store.displayLines = [{ text: '   ' }];
  f.props.open = true;
  await flush();
  assert.equal(f.view.hasLines.value, false);
  const before = f.writes.length;
  await f.view.handleCopyAll();
  assert.equal(f.writes.length, before);
});
