import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  findLyricSnapIndexAtTimeMs,
  readLyricSingingStartMs,
  resolveLyricSnapTargetMs,
  type LyricSnapFilter,
  type LyricSnapLine,
} from '../src/renderer/utils/lyricSnap.ts';

const line = (
  timeStartMs: number,
  text: string,
  firstCharStartMs = timeStartMs,
): LyricSnapLine => ({
  time: timeStartMs / 1000,
  text,
  characters: [{ startTime: firstCharStartMs }],
});

// 与 Next LyricModel 测试相同的歌词结构：第一句 1s、过滤行 3s、第二句 5s
const lines: LyricSnapLine[] = [line(1000, '第一句'), line(3000, '广告'), line(5000, '第二句')];
const filterAd: LyricSnapFilter = {
  key: '广告',
  isFiltered: (item) => item.text.includes('广告'),
};

test('歌词吸附规则与 Next 一致：2.5 秒前瞻对齐下一句，否则回退当前句首最多 10 秒', () => {
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 0, 6000, filterAd), -1);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 100, 6000, filterAd), 0);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 2499, 6000, filterAd), 0);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 2500, 6000, filterAd), 2);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 3000, 6000, filterAd), 2);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 4000, 6000, filterAd), 2);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 5500, 5500, filterAd), -1);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 4900, 5000, filterAd), 0);
  assert.equal(readLyricSingingStartMs(lines[2]!), 5000);
  assert.deepEqual(resolveLyricSnapTargetMs(lines, 2500, 6000, filterAd), {
    row: 2,
    timeMs: 5000,
  });

  assert.equal(findLyricSnapIndexAtTimeMs(lines, 2600, 6000), 1);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 2000, 6000), 1);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 5000, 20000), 2);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 15000, 20000), 2);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 15001, 20000), -1);
});

test('无可滚动时间轴、过滤行与空白行不参与吸附', () => {
  assert.equal(findLyricSnapIndexAtTimeMs([], 1000, 6000), -1);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 3000, 0), -1);
  const withBlank: LyricSnapLine[] = [
    line(1000, '第一句'),
    line(1500, '   '),
    line(3000, '广告'),
    line(5000, '第二句'),
  ];
  // 空白行与过滤行都不能成为吸附目标
  assert.equal(findLyricSnapIndexAtTimeMs(withBlank, 2499, 6000, filterAd), 0);
  assert.equal(findLyricSnapIndexAtTimeMs(withBlank, 2500, 6000, filterAd), 3);
  // 过滤配置变化（缓存键变化）后重建 onset 表
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 2600, 6000), 1);
  assert.equal(findLyricSnapIndexAtTimeMs(lines, 3600, 6000, filterAd), 2);
});

test('起唱时间优先取首字时间，且 onset 表按时间而非展示顺序排列', () => {
  const wordTimed = line(1000, '第一句', 1700);
  assert.equal(readLyricSingingStartMs(wordTimed), 1700);
  assert.equal(readLyricSingingStartMs({ time: 2.5, text: '无逐字' }), 2500);
  assert.deepEqual(resolveLyricSnapTargetMs([wordTimed], 2650, 8000), {
    row: 0,
    timeMs: 1700,
  });

  const outOfOrder: LyricSnapLine[] = [line(6000, '晚一句'), line(2000, '早一句')];
  // 离 2s 的下一句 1s 内：吸附到按时间排在前面的「早一句」（行索引 1）
  assert.equal(findLyricSnapIndexAtTimeMs(outOfOrder, 1000, 30000), 1);
  // 最后一条 onset 是 6s：17s 时已回退超过 10 秒
  assert.equal(findLyricSnapIndexAtTimeMs(outOfOrder, 17000, 30000), -1);
});
