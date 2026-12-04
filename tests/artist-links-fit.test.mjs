import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const compile = (path) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    () => {
      throw new Error('artistLinks 不应有运行时依赖');
    },
    module,
    module.exports,
  );
  return module.exports;
};

const { buildArtistLinks, fitArtistLinks, splitArtistNames } = compile(
  '../src/renderer/utils/artistLinks.ts',
);

const baseMetrics = (overrides = {}) => ({
  // 三个歌手依次宽 30 / 40 / 20，分隔符 8 + 两侧各 4 留白 = 16
  nameWidths: [30, 40, 20],
  separatorWidth: 8,
  spacing: 4,
  availableWidth: 200,
  counterWidths: [12, 12, 12],
  ellipsisWidth: 10,
  firstCharWidth: 10,
  ...overrides,
});

test('完整歌手名能放下时全部展示', () => {
  const fit = fitArtistLinks(baseMetrics());
  assert.equal(fit.visibleCount, 3);
  assert.equal(fit.hiddenCount, 0);
  assert.equal(fit.firstWidth, 30);
  assert.equal(fit.overflowWidth, 0);
  assert.equal(fit.naturalWidth, 122);
  assert.equal(fit.displayedWidth, 122);
});

test('放不下时保留完整名字前缀并折叠为 +N', () => {
  const fit = fitArtistLinks(baseMetrics({ availableWidth: 100 }));
  // 第二位完整放下后连 +1 都超出，只能保留第一位歌手 +2
  assert.equal(fit.visibleCount, 1);
  assert.equal(fit.hiddenCount, 2);
  assert.equal(fit.firstWidth, 30);
  assert.equal(fit.overflowWidth, 12);
  assert.equal(fit.displayedWidth, 46);
});

test('边界宽度允许时优先展示更多完整名字', () => {
  const fit = fitArtistLinks(
    baseMetrics({
      nameWidths: [30, 20, 20],
      availableWidth: 82,
    }),
  );
  // 30 + 16 + 20 + 4 + 12 = 82，刚好容纳前两位与 +1
  assert.equal(fit.visibleCount, 2);
  assert.equal(fit.hiddenCount, 1);
  assert.equal(fit.overflowWidth, 12);
  assert.equal(fit.displayedWidth, 82);
});

test('不同隐藏数量使用各自的 +N 宽度', () => {
  const fit = fitArtistLinks({
    nameWidths: [10, 10, 10],
    separatorWidth: 0,
    spacing: 0,
    availableWidth: 20,
    counterWidths: [50, 5, 5],
    ellipsisWidth: 1,
    firstCharWidth: 1,
  });
  // 放三位需要 +1（宽 50）放不下；放一位只需 +2（宽 5）
  assert.equal(fit.visibleCount, 1);
  assert.equal(fit.hiddenCount, 2);
  assert.equal(fit.overflowWidth, 5);
  assert.equal(fit.firstWidth, 10);
  assert.equal(fit.displayedWidth, 15);
});

test('第一位歌手在折叠时按剩余宽度截断', () => {
  const fit = fitArtistLinks(baseMetrics({ availableWidth: 40 }));
  assert.equal(fit.visibleCount, 1);
  assert.equal(fit.hiddenCount, 2);
  assert.equal(fit.firstWidth, 24);
  assert.equal(fit.overflowWidth, 12);
  assert.equal(fit.displayedWidth, 40);
});

test('第一位歌手连一个字都放不下时放弃 +N，保住可读名字', () => {
  const fit = fitArtistLinks(baseMetrics({ availableWidth: 25 }));
  assert.equal(fit.visibleCount, 1);
  assert.equal(fit.hiddenCount, 2);
  // 25 - 4 - 12 = 9 < 省略号 10 + 首字符 10，计数器让位
  assert.equal(fit.firstWidth, 25);
  assert.equal(fit.overflowWidth, 0);
  assert.equal(fit.displayedWidth, 25);
});

test('单个歌手只截断自身，不产生计数器', () => {
  const longName = fitArtistLinks(baseMetrics({ nameWidths: [200], availableWidth: 100 }));
  assert.equal(longName.visibleCount, 1);
  assert.equal(longName.hiddenCount, 0);
  assert.equal(longName.firstWidth, 100);
  assert.equal(longName.overflowWidth, 0);
  assert.equal(longName.naturalWidth, 200);
  assert.equal(longName.displayedWidth, 100);

  const shortName = fitArtistLinks(baseMetrics({ nameWidths: [50], availableWidth: 100 }));
  assert.equal(shortName.firstWidth, 50);
  assert.equal(shortName.displayedWidth, 50);
});

test('没有歌手或宽度无限时不折叠', () => {
  const empty = fitArtistLinks(baseMetrics({ nameWidths: [] }));
  assert.equal(empty.visibleCount, 0);
  assert.equal(empty.hiddenCount, 0);
  assert.equal(empty.naturalWidth, 0);
  assert.equal(empty.displayedWidth, 0);

  const unbounded = fitArtistLinks(baseMetrics({ availableWidth: Number.POSITIVE_INFINITY }));
  assert.equal(unbounded.visibleCount, 3);
  assert.equal(unbounded.hiddenCount, 0);
  assert.equal(unbounded.displayedWidth, unbounded.naturalWidth);
});

test('结构化歌手优先，文本歌手仅在缺失时按分隔符拆分', () => {
  const structured = [{ id: '1', name: '周杰伦' }];
  assert.equal(buildArtistLinks(structured, '周杰伦/费玉清', '9'), structured);

  assert.deepEqual(buildArtistLinks([], 'Simon & Garfunkel', '33351'), [
    { id: '33351', name: 'Simon & Garfunkel' },
  ]);
  assert.deepEqual(buildArtistLinks(undefined, '周杰伦/费玉清，陈奕迅', '9'), [
    { name: '周杰伦' },
    { name: '费玉清' },
    { name: '陈奕迅' },
  ]);
  assert.deepEqual(buildArtistLinks(undefined, '  ', '9'), []);
  assert.deepEqual(splitArtistNames(' A / B ，C '), ['A', 'B', 'C']);
});
