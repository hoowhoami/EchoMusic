import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { computeLyricCharProgress } from '../src/renderer/composables/useLyricTimeline.ts';

const source = readFileSync(
  new URL('../src/renderer/desktopLyric/DesktopLyricView.vue', import.meta.url),
  'utf8',
);

const start = source.indexOf('const SCROLL_END_SAFE_GAP_PX');
const end = source.indexOf('const syncManualDomAfterRender', start);
assert.ok(start >= 0 && end > start, '找不到桌面歌词 updateScrollManual');

const code = transformSync(source.slice(start, end), { loader: 'ts' }).code;

// 直接执行组件内的滚动实现，用 mock 布局几何验证最大位移是否覆盖左侧/顶部 padding。
const createRunner = ({ vertical = false, containerClient, contentSize, contentOffset }) => {
  const container = vertical ? { clientHeight: containerClient } : { clientWidth: containerClient };
  const content = {
    style: { transform: '' },
    ...(vertical
      ? { scrollHeight: contentSize, offsetTop: contentOffset }
      : { scrollWidth: contentSize, offsetLeft: contentOffset }),
  };
  const lineRefs = new Map([['line-1', container]]);
  const contentRefs = new Map([['line-1', content]]);
  const renderLyricLines = {
    value: [
      {
        key: 'line-1',
        line: {
          text: 'a long lyric line',
          characters: [
            { text: 'a', startTime: 1000, endTime: 10000 },
            { text: 'e', startTime: 9000, endTime: 12000 },
          ],
        },
      },
    ],
  };
  const updateScrollManual = new Function(
    'lyricLayout',
    'renderLyricLines',
    'lineRefs',
    'contentRefs',
    'computeLyricCharProgress',
    `${code}; return updateScrollManual;`,
  )(
    { value: vertical ? 'vertical' : 'horizontal' },
    renderLyricLines,
    lineRefs,
    contentRefs,
    computeLyricCharProgress,
  );
  return { updateScrollManual, content };
};

test('横向长行滚动到底时在末尾额外预留 12px 余量，避免字形边缘与阴影被裁切', () => {
  // 容器宽 500，padding 4px，内容宽 800、左偏移 4：最大位移为 -(4 + 800 - 500 + 12) = -316
  const { updateScrollManual, content } = createRunner({
    containerClient: 500,
    contentSize: 800,
    contentOffset: 4,
  });
  // end = endRaw(12000) - 2000 = 10000，timelineMs >= 10000 时 progress = 1
  updateScrollManual(10500);
  assert.equal(content.style.transform, 'translateX(-316px)');
  // 平移后内容排版右边缘 = 初始左偏移 + 内容宽 + tx，应停在距 clientWidth 右边缘 12px 处
  assert.equal(4 + 800 - 316, 500 - 12);
});

test('横向长行未到滚动进度时不位移，未溢出行归零', () => {
  const short = createRunner({ containerClient: 500, contentSize: 400, contentOffset: 4 });
  short.updateScrollManual(10500);
  assert.equal(short.content.style.transform, 'translateX(0px)');

  const long = createRunner({ containerClient: 500, contentSize: 800, contentOffset: 4 });
  long.updateScrollManual(1000);
  assert.equal(long.content.style.transform, 'translateX(0px)');
});

test('纵向长行滚动到底时计入顶部 padding 并预留 12px 尾部余量', () => {
  // 容器高 400，顶部 padding 4px，内容高 600、上偏移 4：最大位移为 -(4 + 600 - 400 + 12) = -216
  const { updateScrollManual, content } = createRunner({
    vertical: true,
    containerClient: 400,
    contentSize: 600,
    contentOffset: 4,
  });
  updateScrollManual(10500);
  assert.equal(content.style.transform, 'translateY(-216px)');
  assert.equal(4 + 600 - 216, 400 - 12);
});
