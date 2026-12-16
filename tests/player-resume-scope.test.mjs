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

test('详情页点播的认领不受播放模式影响，随机播放也记桶线', () => {
  const state = fresh();
  state.resumeScopes.push(scope('playlist', 'p1', '7'));
  state.resumeClaim = { kind: 'playlist', id: 'p1' };
  assert.equal(
    resume.resolveResumeEntry(state, {
      playMode: 'random',
      queueId: 'queue:playlist:p1',
      trackId: 7,
    }),
    'playlist:p1',
    '随机播放不能阻断详情页点播的桶归属',
  );
  assert.equal(
    resume.resolveResumeEntry(state, {
      playMode: 'random',
      queueId: 'queue:playlist:p2',
      trackId: 7,
    }),
    'single',
    '归属对不上时仍退回单曲线',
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
  const cleared = resume.clearQueueResumeOwnership(queues, 'audiobook', ' 100 ', (queue) =>
    persisted.push(queue.id),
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

test('双桶一边缺 updatedAt：缺失按 0 算，留有较新时间的那条', () => {
  const state = fresh();
  state.resumeScopes.push(
    { ...scope('album', '100', '5'), updatedAt: undefined },
    { ...scope('audiobook', '100', '6'), updatedAt: 200 },
  );
  resume.dedupeAlbumAudiobookScopes(state);
  assert.deepEqual(
    state.resumeScopes.map((item) => item.kind + ':' + item.id),
    ['audiobook:100'],
    '缺失的 updatedAt 不能靠 >= 恒 false 赢过有值的',
  );
});

test('双桶 updatedAt 相等：留数组靠前那条（unshift 插入、最新在前）', () => {
  const state = fresh();
  state.resumeScopes.push(
    { ...scope('album', '100', '5'), updatedAt: 100 },
    { ...scope('audiobook', '100', '6'), updatedAt: 100 },
  );
  resume.dedupeAlbumAudiobookScopes(state);
  assert.deepEqual(
    state.resumeScopes.map((item) => item.kind + ':' + item.id),
    ['album:100'],
    '相等时严格大于不成立，保住靠前的',
  );
});

test('换账号时续播桶整体换装，旧账号数据进 vault', () => {
  const state = fresh();
  state.resumeVault = {};
  state.resumeVaultOwner = '';
  state.resumeScopes.push(scope('audiobook', '100', '5'));
  resume.rememberResumePosition(state, '5', 120, 600, 'audiobook:100');

  // 老数据第一次遇到账号键：就地收编，不清空（升级用户的续播卡不能在升级那一刻消失）
  resume.swapResumeVaultOwner(state, '1001');
  assert.equal(state.resumeVaultOwner, '1001');
  assert.equal(state.resumeScopes.length, 1, '收编不换内容');

  // 换到另一个账号：旧账号的归档进 vault，新账号空桶起步
  resume.swapResumeVaultOwner(state, '2002');
  assert.equal(state.resumeVaultOwner, '2002');
  assert.deepEqual(state.resumeScopes, [], '新账号没有归档就空桶起步');
  const archived = state.resumeVault['1001'];
  assert.equal(archived.scopes.length, 1, '旧账号的桶归档保留');
  assert.ok(archived.positions['5'], '旧账号的进度线归档保留');

  // 换回旧账号：从 vault 恢复，认领一并摘掉
  state.resumeClaim = { kind: 'audiobook', id: '999' };
  resume.swapResumeVaultOwner(state, '1001');
  assert.equal(state.resumeVaultOwner, '1001');
  assert.equal(state.resumeScopes.length, 1);
  assert.equal(state.resumeVault['2002'].scopes.length, 0, '空桶也归档，往返不丢形状');
  assert.equal(state.resumeClaim, null, '换装时摘掉旧账号的认领');
});

test('换装前先回调结算，vault 容量超限按 savedAt 淘汰最旧', () => {
  const settled = [];
  const state = fresh();
  state.resumeVault = {};
  state.resumeVaultOwner = '1001';
  resume.swapResumeVaultOwner(state, '2002', () => settled.push('settle'));
  assert.deepEqual(settled, ['settle'], '归档前给调用方结算最后一段的机会');
  assert.equal(state.resumeVault['1001'].savedAt > 0, true);

  // 预置 6 个更早的归档 + live 归档 = 7 个，超过上限要淘汰 savedAt 最小的
  const stale = Number(new Date('2026-01-01T00:00:00Z'));
  for (let index = 0; index < 6; index += 1) {
    state.resumeVault['old' + index] = { positions: {}, scopes: [], savedAt: stale + index };
  }
  resume.swapResumeVaultOwner(state, '3003');
  assert.equal(Object.keys(state.resumeVault).length, 6, '超过上限要淘汰到上限以内');
  assert.equal('old0' in state.resumeVault, false, 'savedAt 最小的先走');
  assert.equal('old5' in state.resumeVault, true, '较新的归档保留');
  assert.ok(state.resumeVault['2002'], '刚归档的这份不能被误淘汰');
});
