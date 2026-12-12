import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 续播记录线：同一首曲目可以同时挂在专辑卡、歌单卡和自己的单曲播放上，
// 各条线互不覆盖。这里锁住「起播读哪条线」「什么长度才记」「桶之间怎么归属」。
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
const scope = (kind, id, trackId = '') => ({
  kind,
  id,
  name: id,
  cover: '',
  trackId,
  updatedAt: Date.now(),
});

test('只有详情页点播才认领桶，其它入口记单曲线', () => {
  const state = fresh();
  state.resumeScopes.push(scope('audiobook', '100'));
  assert.equal(
    resume.resolveResumeEntry(state, { albumId: 100, trackId: 1 }),
    'single',
    '没有认领标记时不能认领桶',
  );
  state.resumeClaim = { kind: 'audiobook', id: '100' };
  assert.equal(resume.resolveResumeEntry(state, { albumId: 100, trackId: 1 }), 'audiobook:100');
  assert.equal(
    resume.resolveResumeEntry(state, { albumId: 999, trackId: 1 }),
    'single',
    '曲目不属于这一页时退回单曲',
  );
});

test('随机播放不认领桶，其它入口播同一首也不迁移', () => {
  const state = fresh();
  state.resumeScopes.push(scope('playlist', 'p1', '7'));
  state.resumeClaim = { kind: 'playlist', id: 'p1' };
  assert.equal(
    resume.resolveResumeEntry(state, { playMode: 'random', trackId: 7 }),
    'single',
    '随机播放一律记单曲线',
  );
  state.resumeClaim = null;
  assert.equal(
    resume.resolveResumeEntry(state, { trackId: 7 }),
    'single',
    '没有认领时，哪怕是桶里记过的曲目也记单曲线',
  );
});

test('歌单桶只认自己那条队列，歌手桶只认歌手名下', () => {
  const state = fresh();
  state.resumeScopes.push(scope('playlist', 'p1', '7'));
  state.resumeScopes.push(scope('artist', 'a1', '8'));
  assert.equal(
    resume.resolveResumeEntry(state, {
      claim: { kind: 'playlist', id: 'p1' },
      queueId: 'queue:playlist:p1',
    }),
    'playlist:p1',
    '播放队列就是这张歌单时继续记歌单线',
  );
  assert.equal(
    resume.resolveResumeEntry(state, {
      claim: { kind: 'playlist', id: 'p1' },
      queueId: 'queue:playlist:p2',
    }),
    'single',
    '别的歌单队列不能写进这条线',
  );
  assert.equal(
    resume.resolveResumeEntry(state, {
      claim: { kind: 'artist', id: 'a1' },
      artistIds: ['a1', 9],
    }),
    'artist:a1',
    '曲目的歌手里有这一位就继续记歌手线',
  );
  assert.equal(
    resume.resolveResumeEntry(state, {
      claim: { kind: 'artist', id: 'a1' },
      artistIds: [null, 9],
    }),
    'single',
    '曲目不在这一位名下就退回单曲线',
  );
});

test('记录线解析：只认四种桶，single 与其它前缀都不算', () => {
  assert.deepEqual(resume.parseScopeEntry('album:9'), { kind: 'album', id: '9' });
  assert.equal(resume.parseScopeEntry('single'), null);
  assert.equal(resume.parseScopeEntry('queue:album:9'), null);
  assert.equal(resume.parseScopeEntry('album:'), null);
});

test('起播位置：不足 30 秒、或已经播到开头 3 秒内都不续播', () => {
  const state = fresh();
  resume.rememberResumePosition(state, '1', 60, 120, 'single');
  assert.equal(resume.resolveResumePosition(state, '1', 120, 'single'), 57);
  assert.equal(resume.resolveResumePosition(state, '1', 20, 'single'), 0);
  assert.equal(resume.resolveResumePosition(state, '1', 0, 'single'), 57, '时长缺省用记录里的');
  assert.equal(resume.resolveResumePosition(state, '2', 120, 'single'), 0);
});

test('不够长的曲目不记录，也不留下空记录线', () => {
  const state = fresh();
  resume.rememberResumePosition(state, '1', 5, 20, 'single');
  assert.deepEqual(state.resumePositions, {});
  resume.rememberResumePosition(state, '1', 0.5, 200, 'single');
  assert.deepEqual(state.resumePositions, {});
  resume.rememberResumePosition(state, '1', 30, 200, 'single');
  assert.equal(state.resumePositions['1'].single.position, 30);
});

test('同一首各条线各记各的，互不覆盖', () => {
  const state = fresh();
  resume.rememberResumePosition(state, '1', 30, 200, 'single');
  resume.rememberResumePosition(state, '1', 90, 200, 'album:9');
  assert.equal(resume.resolveResumePosition(state, '1', 200, 'single'), 27);
  assert.equal(resume.resolveResumePosition(state, '1', 200, 'album:9'), 87);
});

const scopeKeys = (state) => state.resumeScopes.map((item) => item.kind + ':' + item.id).sort();

test('有声桶建起来时清掉同 id 的专辑桶', () => {
  const state = fresh();
  resume.rememberResumePosition(state, '1', 30, 200, 'album:9');
  assert.deepEqual(scopeKeys(state), ['album:9']);
  resume.rememberResumePosition(state, '1', 60, 200, 'audiobook:9');
  assert.deepEqual(scopeKeys(state), ['audiobook:9']);
  assert.equal(state.resumeScopes[0].trackId, '1');
});

test('专辑桶不会反过来清掉有声桶：两边各留一条线', () => {
  const state = fresh();
  resume.rememberResumePosition(state, '2', 30, 200, 'audiobook:9');
  resume.rememberResumePosition(state, '2', 60, 200, 'album:9');
  assert.deepEqual(scopeKeys(state), ['album:9', 'audiobook:9']);
});

test('删掉正在播的那个桶时一并撤销认领，下一秒不会被写回来', () => {
  const state = fresh();
  state.resumeScopes.push(scope('audiobook', '100', '5'));
  state.resumeClaim = { kind: 'audiobook', id: '100' };
  resume.forgetResumeScope(state, 'audiobook', '100');
  assert.equal(state.resumeScopes.length, 0, '桶要被删掉');
  assert.equal(state.resumeClaim, null, '认领也要撤掉，否则定时写入会重建这个桶');
  assert.equal(
    resume.resolveResumeEntry(state, { albumId: 100, trackId: 5 }),
    'single',
    '撤销认领后，这一首回落到单曲线',
  );
  resume.rememberResumePosition(state, '5', 120, 600, 'single');
  assert.equal(state.resumeScopes.length, 0, '写进度不该把删掉的桶带回来');
});

test('队列带出来的归属能当认领兜底（重启恢复的队列没有起播认领）', () => {
  const queues = [
    { id: 'queue:album:100', resumeScope: { kind: 'audiobook', id: '100' } },
    { id: 'queue:history', resumeScope: null },
    { id: 'queue:album:200' },
  ];
  assert.deepEqual(resume.resumeClaimFromQueues(queues, 'queue:album:100'), {
    kind: 'audiobook',
    id: '100',
  });
  assert.equal(resume.resumeClaimFromQueues(queues, 'queue:history'), null);
  assert.equal(resume.resumeClaimFromQueues(queues, 'queue:album:200'), null);
  assert.equal(resume.resumeClaimFromQueues(queues, 'queue:album:999'), null);
  assert.equal(resume.resumeClaimFromQueues(queues, ''), null);
  assert.equal(resume.resumeClaimFromQueues(null, 'queue:album:100'), null);
});

test('删卡要连队列归属一起摘掉，下一首不会再被 queueResumeClaim 捞回来', () => {
  const queues = [
    { id: 'queue:audiobook:100', resumeScope: { kind: 'audiobook', id: '100' } },
    { id: 'queue:album:200', resumeScope: { kind: 'album', id: '100' } },
    { id: 'queue:audiobook:300', resumeScope: { kind: 'audiobook', id: '300' } },
    { id: 'queue:plain', resumeScope: null },
  ];
  const persisted = [];
  const cleared = resume.clearQueueResumeOwnership(
    queues,
    'audiobook',
    ' 100 ',
    (queue) => persisted.push(queue.id),
  );
  assert.equal(cleared, 1, '只摘 kind 与 id 都对上的队列');
  assert.equal(queues[0].resumeScope, null, '命中的队列归属要清成 null');
  assert.deepEqual(persisted, ['queue:audiobook:100'], '摘掉的队列要回调给调用方落库');
  assert.deepEqual(queues[1].resumeScope, { kind: 'album', id: '100' }, '别的 kind 不动');
  assert.deepEqual(queues[2].resumeScope, { kind: 'audiobook', id: '300' }, '别的 id 不动');
  assert.equal(resume.clearQueueResumeOwnership(queues, 'audiobook', ''), 0, '空 id 直接不处理');
  assert.equal(resume.clearQueueResumeOwnership([], 'audiobook', '100'), 0, '没有队列就无事发生');
});

test('删的是别的桶时不动当前认领', () => {
  const state = fresh();
  state.resumeScopes.push(scope('audiobook', '100', '5'), scope('album', '200', '6'));
  state.resumeClaim = { kind: 'audiobook', id: '100' };
  resume.forgetResumeScope(state, 'album', '200');
  assert.deepEqual(state.resumeClaim, { kind: 'audiobook', id: '100' });
  assert.equal(state.resumeScopes.length, 1);
  assert.equal(state.resumeScopes[0].kind, 'audiobook');
});

test('同 id 双桶按 updatedAt 留较新的，而不是插入顺序的第一条', () => {
  const line = (entry, updatedAt) => ({ position: 30, duration: 600, updatedAt, entry });
  const state = fresh();
  // 两条记录线各自对得上，但旧数据把较旧的 album 桶排在了前面
  state.resumePositions['5'] = { 'album:100': line('album:100', 100) };
  state.resumePositions['6'] = { 'audiobook:100': line('audiobook:100', 200) };
  state.resumeScopes.push(
    { ...scope('album', '100', '5'), updatedAt: 100 },
    { ...scope('audiobook', '100', '6'), updatedAt: 200 },
  );
  resume.dedupeAlbumAudiobookScopes(state);
  assert.deepEqual(
    state.resumeScopes.map((item) => item.kind + ':' + item.id),
    ['audiobook:100'],
    '要留较新的有声桶',
  );
  assert.equal(state.resumeScopes[0].trackId, '6');
  assert.equal(state.resumePositions['5'], undefined, '被清掉那条线一并丢弃');
  assert.ok(state.resumePositions['6']?.['audiobook:100']);
});

test('双桶都找不到记录线时，回退到按 updatedAt 留新的', () => {
  const state = fresh();
  state.resumeScopes.push(
    { ...scope('album', '100', '5'), updatedAt: 100 },
    { ...scope('audiobook', '100', '6'), updatedAt: 200 },
  );
  resume.dedupeAlbumAudiobookScopes(state);
  assert.deepEqual(
    state.resumeScopes.map((item) => item.kind + ':' + item.id),
    ['audiobook:100'],
  );
});
