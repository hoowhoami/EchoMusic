import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const source = transformSync(
  readFileSync(new URL('../src/renderer/desktopLyric/toolbarLayout.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const module = { exports: {} };
new Function('module', 'exports', source)(module, module.exports);
const { computeDesktopLyricToolbarLayout } = module.exports;

const layoutAt = (width, extra = {}) =>
  computeDesktopLyricToolbarLayout(width, {
    vertical: false,
    hasLyrics: true,
    hasSecondary: true,
    hasTrackName: true,
    ...extra,
  });

// 根据布局结果还原实际渲染的按钮总宽度，用于验证不会超出计算预算
const rightWidth = (layout) => {
  const { buttonSize: btn, gap } = layout;
  const items = [];
  if (layout.source) items.push(btn);
  if (layout.texts) items.push(btn * 2);
  if (layout.settings) items.push(btn);
  if (layout.more) items.push(btn);
  if (layout.lock) items.push(btn);
  if (layout.close) items.push(btn);
  return items.reduce((sum, item) => sum + item, 0) + Math.max(0, items.length - 1) * gap;
};

test('桌面歌词工具栏在任意合法宽度下都不会让左右按钮越界覆盖播放控制', () => {
  for (let width = 80; width <= 1400; width += 1) {
    for (const hasSecondary of [false, true]) {
      const layout = layoutAt(width, { hasSecondary });
      const extent = width - layout.inset * 2;
      const visibleCenterButtons = layout.skips ? 3 : 1;
      const centerWidth = visibleCenterButtons * layout.buttonSize + (visibleCenterButtons - 1) * 6;
      assert.ok(layout.centerWidth >= centerWidth, `${width}: 中间控制组预算不足`);

      if (layout.split) {
        // 极窄时改为两端排布：左侧隐藏，只保留播放按钮与右侧按钮组
        assert.equal(layout.showTitle, false);
        assert.equal(layout.offsets, false);
        assert.ok(layout.buttonSize * 2 <= extent, `${width}: 极窄排布放不下播放与更多按钮`);
        assert.ok(layout.more, `${width}: 极窄排布应保留更多入口`);
        assert.equal(layout.close, false);
        assert.equal(layout.lock, false);
        continue;
      }

      assert.ok(
        rightWidth(layout) <= layout.sideSize,
        `${width}: 右侧按钮组宽度 ${rightWidth(layout)} 超出可用 ${layout.sideSize}`,
      );
      if (layout.offsets) {
        const leftWidth = 64 + (layout.buttonSize * 3 + layout.gap * 2) + layout.gap;
        assert.ok(leftWidth <= layout.sideSize, `${width}: 左侧歌名与偏移按钮超出可用宽度`);
        assert.ok(layout.showTitle);
      }
    }
  }
});

test('桌面歌词工具栏越窄越收敛：依次隐藏偏移、选择歌词与设置、上一首/下一首', () => {
  const wide = layoutAt(800);
  assert.equal(wide.more, false);
  assert.equal(wide.skips, true);
  assert.equal(wide.source, true);
  assert.equal(wide.settings, true);
  assert.equal(wide.offsets, true);

  const narrow = layoutAt(242);
  assert.equal(narrow.more, true);
  assert.equal(narrow.source, false);
  assert.equal(narrow.settings, false);
  assert.equal(narrow.offsets, false);
  assert.equal(narrow.skips, false);
  assert.equal(narrow.texts, false);
  // 242px 时右侧只保留「更多」，全部隐藏项都从更多菜单进入
  assert.equal(narrow.close, true);
  assert.equal(narrow.lock, false);

  const tiny = layoutAt(80);
  assert.equal(tiny.split, true);
  assert.equal(tiny.more, true);
  assert.equal(tiny.menuIconGrid, true);
});

test('竖排布局保持完整工具栏按钮，不进入横向紧凑收缩', () => {
  const layout = layoutAt(80, { vertical: true });
  assert.equal(layout.compact, false);
  assert.equal(layout.more, false);
  assert.equal(layout.source, true);
  assert.equal(layout.settings, true);
  assert.equal(layout.offsets, true);
  assert.equal(layout.texts, true);
});
