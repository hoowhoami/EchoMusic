import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 任务栏歌词的位置档位。用户看到的是「自动 / 左 / 中间 / 右」，
// 「中间」落到某一块空闲区之后按中央对齐；auto 则跟着落在的那块走。
function load(file) {
  const module = { exports: {} };
  const source = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    throw new Error('Unexpected dependency: ' + id);
  });
  return module.exports;
}

const taskbar = load('../src/shared/taskbar.ts');
const layout = (overrides = {}) => ({
  left: { x: 0, y: 1048, width: 900, height: 48 },
  right: { x: 1000, y: 1048, width: 400, height: 48 },
  scaleFactor: 1,
  centered: true,
  isDark: false,
  available: true,
  ...overrides,
});
const settings = (position) => taskbar.normalizeTaskbarLyricSettings({ position, maxWidth: 800 });

test('「中间」存的是 middle，读回来还是 middle', () => {
  assert.equal(taskbar.normalizeTaskbarLyricSettings({ position: 'middle' }).position, 'middle');
  assert.equal(settings('left').position, 'left');
  assert.equal(settings('right').position, 'right');
  assert.equal(settings('auto').position, 'auto');
});

test('旧的 center 不再兼容，直接回落默认档', () => {
  const defaults = taskbar.DEFAULT_TASKBAR_LYRIC_SETTINGS;
  assert.equal(
    taskbar.normalizeTaskbarLyricSettings({ position: 'center' }).position,
    defaults.position,
  );
  assert.equal(
    taskbar.normalizeTaskbarLyricSettings({ position: '随便' }).position,
    defaults.position,
  );
});

test('「中间」先在空闲区里选中一侧，再在那一侧居中', () => {
  const region = taskbar.resolveTaskbarLyricRegion(layout(), settings('middle'));
  assert.ok(region, '内容放得下就该有结果');
  assert.equal(region.anchor, 'center');
  assert.deepEqual(region.bounds, { x: 50, y: 1048, width: 800, height: 48 });
});

test('auto 跟着落到的空闲区对齐，左/右按边距贴边', () => {
  assert.equal(taskbar.resolveTaskbarLyricRegion(layout(), settings('auto')).anchor, 'left');
  assert.equal(taskbar.resolveTaskbarLyricRegion(layout(), settings('left')).anchor, 'left');
  assert.equal(taskbar.resolveTaskbarLyricRegion(layout(), settings('left')).bounds.x, 8);
  assert.equal(taskbar.resolveTaskbarLyricRegion(layout(), settings('right')).anchor, 'right');
  assert.equal(taskbar.resolveTaskbarLyricRegion(layout(), settings('right')).bounds.x, 1008);
});

test('布局不可用时不出区域', () => {
  assert.equal(
    taskbar.resolveTaskbarLyricRegion(layout({ available: false }), settings('middle')),
    null,
  );
  assert.equal(
    taskbar.resolveTaskbarLyricRegion(layout({ scaleFactor: 0 }), settings('middle')),
    null,
  );
});
