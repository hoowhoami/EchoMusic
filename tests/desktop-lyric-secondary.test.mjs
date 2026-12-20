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
