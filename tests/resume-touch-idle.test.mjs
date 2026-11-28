import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 续播快照的写盘频率：updatedAt 是时间轴不是心跳。每秒一次的定时记录必须在
// 「位置没动」时保持安静，否则持久化的 deep watch 会跟着每秒写一次整份快照。
function load(file, mocks = {}) {
  const module = { exports: {} };
  const source = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    if (!(id in mocks)) throw new Error('Unexpected dependency: ' + id);
    return mocks[id];
  });
  return module.exports;
}

const resume = load('../src/renderer/stores/player/resume.ts', {
  '@/utils/historyLimits': { HISTORY_MAX_ENTRIES: 3 },
});

const fresh = () => ({ resumePositions: {}, resumeScopes: [] });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lineOf = (state, trackId, entry = 'single') => state.resumePositions[trackId][entry];

test('位置没动时定时记录不刷新时间轴，也不换记录对象', async () => {
  const state = fresh();
  resume.rememberResumePosition(state, '7', 40, 200, 'single', { title: '歌名' });
  const line = lineOf(state, '7');
  const stamp = line.updatedAt;
  await wait(5);
  resume.rememberResumePosition(state, '7', 40.4, 200, 'single', { title: '歌名' });
  resume.rememberResumePosition(state, '7', 41.2, 200, 'single', { title: '歌名' });
  resume.rememberResumePosition(state, '7', 42.6, 200, 'single', { title: '歌名' });
  assert.equal(lineOf(state, '7').updatedAt, stamp, '3 秒内的小抖动不算进度变化');
  assert.equal(lineOf(state, '7'), line, '没有变化时连对象都不该换');
  assert.equal(lineOf(state, '7').position, 40);
});

test('位置真的动了才更新时间轴', async () => {
  const state = fresh();
  resume.rememberResumePosition(state, '7', 40, 200, 'single');
  const before = lineOf(state, '7');
  await wait(5);
  resume.rememberResumePosition(state, '7', 46, 200, 'single');
  const after = lineOf(state, '7');
  assert.notEqual(after, before, '位置变了要写新记录');
  assert.equal(after.position, 46);
  assert.ok(after.updatedAt >= before.updatedAt, '时间轴只能前进');
});

test('桶进度没动时既不刷新时间轴也不抢回「最近在听」的第一位', async () => {
  const state = fresh();
  resume.rememberResumePosition(state, '7', 40, 200, 'album:100', { title: '专辑一' });
  const bucket = state.resumeScopes.find((item) => item.kind === 'album' && item.id === '100');
  assert.ok(bucket, '首次写入要建桶');
  await wait(5);
  resume.rememberResumePosition(state, '8', 30, 200, 'album:200', { title: '专辑二' });
  assert.deepEqual(
    state.resumeScopes.map((item) => item.id),
    ['200', '100'],
    '新动过的桶排在最前',
  );
  const stamp = bucket.updatedAt;
  await wait(5);
  resume.rememberResumePosition(state, '7', 40.5, 200, 'album:100', { title: '专辑一' });
  assert.equal(bucket.updatedAt, stamp, '没换歌、没补信息、位置没动，桶的时间轴不动');
  assert.deepEqual(
    state.resumeScopes.map((item) => item.id),
    ['200', '100'],
    '不该把没变化的桶插回最前面',
  );
});

test('换歌时桶照样更新并前移', async () => {
  const state = fresh();
  resume.rememberResumePosition(state, '7', 40, 200, 'album:100', { title: '专辑' });
  const bucket = state.resumeScopes[0];
  const stamp = bucket.updatedAt;
  const other = {
    kind: 'audiobook',
    id: '9',
    name: '',
    cover: '',
    trackId: '9',
    updatedAt: stamp + 1,
  };
  state.resumeScopes.unshift(other);
  await wait(5);
  resume.rememberResumePosition(state, '8', 10, 200, 'album:100', { title: '专辑' });
  assert.equal(state.resumeScopes[0], bucket, '换了曲目就是这张卡又动了');
  assert.equal(bucket.trackId, '8');
  assert.ok(bucket.updatedAt >= stamp);
});
