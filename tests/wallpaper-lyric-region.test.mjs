import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 歌词区域上报：页面负责测量，这里只判定「这次要不要告诉主进程」。
// 冻结时不再测量，但冻结启停与窗口 resize 必须强制重报 —— 主进程手里的
// 矩形可能已经属于旧窗口或旧状态。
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

const region = load('../src/renderer/wallpaper/lyricRegion.ts');
const rect = (left, top, width, height, dpr = 1) => ({ left, top, width, height, dpr });

test('去重键只认位置与尺寸，亚像素差异归到同一个键', () => {
  assert.equal(region.lyricRegionKey(rect(10, 20, 300, 80)), '10,20,300,80');
  assert.equal(region.lyricRegionKey(rect(10.4, 20.2, 300.3, 79.6)), '10,20,300,80');
  assert.equal(region.lyricRegionKey(rect(10, 20, 300, 80, 2)), '10,20,300,80');
});

test('同一个键默认不重报，force 时无条件重报', () => {
  const key = region.lyricRegionKey(rect(10, 20, 300, 80));
  assert.equal(region.shouldReportLyricRegion(key, key), false);
  assert.equal(region.shouldReportLyricRegion(key, key, true), true);
  assert.equal(region.shouldReportLyricRegion('', key), true);
});

test('布局真的变了就重报', () => {
  const previous = region.lyricRegionKey(rect(10, 20, 300, 80));
  assert.equal(
    region.shouldReportLyricRegion(previous, region.lyricRegionKey(rect(12, 20, 300, 80))),
    true,
  );
  assert.equal(
    region.shouldReportLyricRegion(previous, region.lyricRegionKey(rect(10, 20, 320, 80))),
    true,
  );
});
