import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const desktop = readFileSync(
  new URL('../src/renderer/desktopLyric/DesktopLyricView.vue', import.meta.url),
  'utf8',
);

// 执行桌面歌词窗口实际计算副行的 computed，不另写一份渲染判断。
const slice = (from, to) => {
  const start = desktop.indexOf(from);
  const end = desktop.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `找不到桌面歌词的 ${from}`);
  return desktop.slice(start, end);
};
const code = transformSync(
  [
    slice('const lyricFilterConfig =', 'const coverLyricColor ='),
    slice('const renderLyricLines =', 'const buildLyricEffectSnapshot ='),
  ].join('\n'),
  { loader: 'ts' },
).code;
const makeView = new Function(
  'settings',
  'lyrics',
  `
  const computed = (get) => ({ get value() { return get(); } });
  const snapshot = { value: {} };
  const currentIndex = { value: 0 };
  const resolveVisibleLyricIndex = (_lines, index) => index;
  const renderScopeKey = { value: 'test-track' };
  const showNextLinePreview = { value: true };
  const findNextVisibleLyricIndex = () => 1;
  const isRubyLine = () => false;
  ${code}
  return { lyricsMode, renderLyricLines };
  `,
);

const createView = (secondary, settings) => {
  const createLine = (text, time) => ({
    text,
    time,
    characters: [{ text, startTime: time * 1000, endTime: time * 1000 + 1000 }],
  });
  return makeView(
    { value: settings },
    { value: [{ ...createLine('测试原词', 1), ...secondary }, createLine('下一行', 2)] },
  );
};

const displayed = (view) => view.renderLyricLines.value.map(({ kind, line }) => [kind, line.text]);

test('desktop lyrics never borrow disabled romanization when the requested translation is missing', () => {
  const settings = { wantTranslation: true, wantRomanization: false };
  const view = createView({ romanized: 'cak si' }, settings);
  assert.equal(view.lyricsMode.value, 'none');
  assert.deepEqual(displayed(view), [
    ['primary', '测试原词'],
    ['next', '下一行'],
  ]);
  settings.wantRomanization = true;
  assert.deepEqual(displayed(view), [
    ['primary', '测试原词'],
    ['secondary', 'cak si'],
  ]);
});

test('desktop lyrics never borrow disabled translation when the requested romanization is missing', () => {
  const settings = { wantTranslation: false, wantRomanization: true };
  const view = createView({ translated: 'Example translation' }, settings);
  assert.deepEqual(displayed(view), [
    ['primary', '测试原词'],
    ['next', '下一行'],
  ]);
  settings.wantTranslation = true;
  assert.deepEqual(displayed(view), [
    ['primary', '测试原词'],
    ['secondary', 'Example translation'],
  ]);
});

test('desktop lyrics show only the requested tracks when both are available', () => {
  const settings = { wantTranslation: true, wantRomanization: false };
  const view = createView({ translated: 'Example translation', romanized: 'cak si' }, settings);
  assert.deepEqual(displayed(view), [
    ['primary', '测试原词'],
    ['secondary', 'Example translation'],
  ]);
  settings.wantRomanization = true;
  assert.deepEqual(displayed(view), [
    ['primary', '测试原词'],
    ['secondary', 'cak si'],
    ['secondary', 'Example translation'],
  ]);
  settings.wantTranslation = false;
  settings.wantRomanization = false;
  assert.deepEqual(displayed(view), [
    ['primary', '测试原词'],
    ['next', '下一行'],
  ]);
});

test('toggling secondary tracks immediately hides departing secondary lines without touching primary transitions', () => {
  const normalized = desktop.replace(/\r\n/g, '\n');
  assert.ok(normalized.includes('watch(lyricsMode,'));
  assert.ok(normalized.includes("{ 'clear-departing-secondary': clearDepartingSecondary }"));
  assert.ok(normalized.includes(':data-lyric-kind="line.kind"'));
  assert.ok(
    normalized.includes(
      ".lyric-container.clear-departing-secondary .lyric-slide-leave-active[data-lyric-kind='secondary']",
    ),
  );
  assert.ok(normalized.includes(".lyric-slide-vertical-leave-active[data-lyric-kind='secondary']"));
});

test('after-leave checks remaining departing secondary lines via container ref instead of parentElement', () => {
  const normalized = desktop.replace(/\r\n/g, '\n');
  const start = normalized.indexOf('const resolveLyricTransitionContainer =');
  const end = normalized.indexOf('watch(lyricsMode,', start);
  assert.ok(start >= 0 && end > start, '应能定位离场容器解析与 after-leave 处理代码');
  const code = transformSync(normalized.slice(start, end), { loader: 'ts' }).code;
  assert.ok(!code.includes('parentElement'), 'after-leave 不得再依赖已移除节点的 parentElement');

  const buildHandler = (refValue) => {
    const lyricEffectScrollerRef = { value: refValue };
    const clearDepartingSecondary = { value: true };
    let resets = 0;
    const resetClearDepartingSecondary = () => {
      resets += 1;
      clearDepartingSecondary.value = false;
    };
    const handler = new Function(
      'lyricEffectScrollerRef',
      'clearDepartingSecondary',
      'resetClearDepartingSecondary',
      `${code}\nreturn handleLyricAfterLeave;`,
    )(lyricEffectScrollerRef, clearDepartingSecondary, resetClearDepartingSecondary);
    return {
      handler,
      resets: () => resets,
      resetFlag: (v) => {
        clearDepartingSecondary.value = v;
      },
    };
  };

  // 模拟 Vue after-leave 真实时序：回调触发时当前离场节点已被 hostRemove 移出 DOM（parentElement 为 null）
  const leavingSecondary = {
    parentElement: null,
    getAttribute: (name) => (name === 'data-lyric-kind' ? 'secondary' : null),
    querySelector: () => null,
  };

  // 1. TransitionGroup 组件实例 ref（$el 为根容器），容器内仍有另一批离场副歌词 → 不提前清理
  const containerWithOthers = {
    querySelector: (selector) => {
      assert.ok(selector.includes("data-lyric-kind='secondary'"));
      return { fake: 'another-leaving-node' };
    },
  };
  const stillLeaving = buildHandler({ $el: containerWithOthers });
  stillLeaving.handler(leavingSecondary);
  assert.equal(stillLeaving.resets(), 0, '容器内仍有离场副歌词时必须保留隐藏规则');

  // 2. 最后一批副歌词离场结束（容器查询不到 leave-active 副歌词）→ 重置标记
  const containerEmpty = { querySelector: () => null };
  const lastToLeave = buildHandler({ $el: containerEmpty });
  lastToLeave.handler(leavingSecondary);
  assert.equal(lastToLeave.resets(), 1, '所有副歌词离场完成后应清理隐藏标记');

  // 3. ref 直接指向 DOM 元素（无 $el）时同样按容器处理
  const directElement = { querySelector: () => ({}) };
  const elementRef = buildHandler(directElement);
  elementRef.handler(leavingSecondary);
  assert.equal(elementRef.resets(), 0);

  // 4. 非副歌词离场 / 标记未开启 / 容器缺失时均不误重置、不抛错
  const primaryEl = { getAttribute: () => 'primary' };
  const primaryCase = buildHandler({ $el: containerEmpty });
  primaryCase.handler(primaryEl);
  assert.equal(primaryCase.resets(), 0);

  const inactiveCase = buildHandler({ $el: containerEmpty });
  inactiveCase.resetFlag(false);
  inactiveCase.handler(leavingSecondary);
  assert.equal(inactiveCase.resets(), 0);

  const nullRefCase = buildHandler(null);
  nullRefCase.handler(leavingSecondary);
  assert.equal(nullRefCase.resets(), 0);
});
