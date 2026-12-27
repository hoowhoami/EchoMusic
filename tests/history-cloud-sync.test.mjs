import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as pinia from 'pinia';
import * as vue from 'vue';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const compileModule = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(read(path), { loader: 'ts', format: 'cjs' }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected import ${name} for ${path}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};

const historyStats = compileModule('../src/shared/historyStats.ts');
const userSession = compileModule('../src/renderer/utils/userSession.ts');
const cloudHistory = compileModule('../src/renderer/utils/cloudHistory.ts', {
  '../../shared/historyStats': historyStats,
});

const apiState = {
  getHistory: async () => {
    throw new Error('getHistory handler not configured');
  },
  getRank: async () => {
    throw new Error('getRank handler not configured');
  },
  getRankTotal: async () => {
    throw new Error('getRankTotal handler not configured');
  },
  removeHistory: async () => {
    throw new Error('removeHistory handler not configured');
  },
};
const api = {
  getYouthPlayHistory: (...args) => apiState.getHistory(...args),
  getYouthListenRank: (...args) => apiState.getRank(...args),
  getYouthListenRankTotal: () => apiState.getRankTotal(),
  removeYouthPlayHistory: (...args) => apiState.removeHistory(...args),
};

const historyState = {
  removeStoredEntries: async (keys) => {
    const keySet = new Set(keys);
    history.entries = history.entries.filter((entry) => !keySet.has(entry.historyKey));
    return { ok: true };
  },
};
const history = vue.reactive({
  entries: [],
  removeStoredEntries: (keys) => historyState.removeStoredEntries(keys),
});
const user = vue.reactive({
  isLoggedIn: true,
  accountRevision: 0,
  info: { userid: '101', token: 'token-101' },
});

const onlineModule = compileModule('../src/renderer/stores/historyOnlineStore.ts', {
  pinia,
  vue,
  '@/api/user': api,
  '@/stores/user': { useUserStore: () => user },
  '@/utils/cloudHistory': cloudHistory,
  '@/utils/userSession': userSession,
});
const recentModule = compileModule('../src/renderer/stores/historyRecentStore.ts', {
  pinia,
  vue,
  '@/api/user': api,
  '@/stores/historyStore': { useHistoryStore: () => history },
  '@/stores/historyOnlineStore': {
    useHistoryOnlineStore: () => onlineModule.useHistoryOnlineStore(),
  },
  '@/stores/user': { useUserStore: () => user },
  '@/utils/cloudHistory': cloudHistory,
  '@/utils/userSession': userSession,
  '../../shared/historyStats': historyStats,
});

const waitFor = async (predicate, timeout = 2000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};
const flushAsync = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const cloudRow = (id, playedAtMs, extra = {}) => ({
  mxid: String(id),
  ot: playedAtMs >= 0 ? Math.floor(playedAtMs / 1000) : undefined,
  pc: 1,
  op: 1,
  info: {
    name: `云端${id}`,
    singername: '歌手',
    hash: 'h'.repeat(32),
    timelen: 200000,
  },
  ...extra,
});
const cloudPage = (songs, { bp = '', has_more = false } = {}) => ({
  status: 1,
  error_code: 0,
  data: { songs, bp, has_more, userid: 101 },
});
const rankPage = (lists, extra = {}) => ({
  status: 1,
  error_code: 0,
  data: { lists, ...extra },
});
const uploadAck = (ids) => ({
  status: 1,
  error_code: 0,
  data: { bp: 'ack', uploaded_mix_ids: [...ids] },
});
const localEntry = (id, playedAt = 1000) => ({
  song: { id: String(id), mixSongId: Number(id), title: `本机${id}`, artist: '歌手' },
  historyKey: `${id}:${playedAt}`,
  lastPlayedAt: playedAt,
  playCount: 1,
});

const setup = () => {
  pinia.setActivePinia(pinia.createPinia());
  user.isLoggedIn = true;
  user.accountRevision = 0;
  user.info = { userid: '101', token: 'token-101' };
  history.entries = [];
  historyState.removeStoredEntries = async (keys) => {
    const keySet = new Set(keys);
    history.entries = history.entries.filter((entry) => !keySet.has(entry.historyKey));
    return { ok: true };
  };
  const online = onlineModule.useHistoryOnlineStore();
  const recent = recentModule.useHistoryRecentStore();
  return { online, recent };
};

test('云端历史按游标拉取分页、墓碑移除旧记录并按最近时间倒序', async () => {
  const { online } = setup();
  const calls = [];
  apiState.getHistory = async (bp) => {
    calls.push(bp);
    if (!bp) {
      return cloudPage([cloudRow(123, 1760000000000), { mxid: '456', op: 0, pc: 0 }], {
        bp: 'one',
        has_more: true,
      });
    }
    if (bp === 'one') {
      return cloudPage(
        [cloudRow(123, 1760000005000), cloudRow(456, -1), cloudRow(789, 1760000009000)],
        { bp: 'two', has_more: false },
      );
    }
    throw new Error('unexpected cursor');
  };
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.deepEqual(calls, [undefined, 'one']);
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['789', '123', '456'],
  );
  const record123 = online.cloud.records.find((record) => record.id === '123');
  assert.equal(record123.playedAt, 1760000005000);
  assert.equal(online.cloud.hasMore, false);
  assert.equal(online.cloud.errorMessage, '');

  // 账号切换立即清空云端与排行状态
  online.setRankActive(0, true);
  user.info = { userid: '202', token: 'token-202' };
  user.accountRevision += 1;
  await vue.nextTick();
  assert.equal(online.cloud.records.length, 0);
  assert.equal(online.cloud.loaded, false);
  assert.equal(online.cloud.active, false);
  assert.equal(online.week.items.length, 0);
});

test('刷新失败保留已提交记录并可重试；刷新仅影响云端来源', async () => {
  const { online } = setup();
  apiState.getHistory = async () => cloudPage([cloudRow(123, 1760000000000)]);
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.equal(online.cloud.records.length, 1);

  const pending = deferred();
  apiState.getHistory = async () => pending.promise;
  online.refreshCloud();
  assert.equal(online.cloud.loading, true);
  assert.equal(online.cloud.records.length, 1, '刷新期间旧记录保持可用');
  pending.reject({ response: { body: { status: 0, msg: '读取被拒绝' } } });
  await waitFor(() => !online.cloud.loading);
  assert.equal(online.cloud.records.length, 1);
  assert.equal(online.cloud.errorMessage, '读取被拒绝');

  apiState.getHistory = async () => cloudPage([cloudRow(456, 1760000002000)]);
  online.retryCloud();
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['456'],
  );
  assert.equal(online.cloud.errorMessage, '');
});

test('冷启动先发布第一页前缀，完整同步结束后整体替换', async () => {
  const { online } = setup();
  const second = deferred();
  apiState.getHistory = async (bp) => {
    if (!bp) return cloudPage([cloudRow(1, 1760000000000)], { bp: 'next', has_more: true });
    return second.promise;
  };
  online.setCloudActive(true);
  await waitFor(() => online.cloud.records.length === 1);
  assert.equal(online.cloud.loading, true);
  assert.equal(online.cloud.records[0].id, '1');
  second.resolve(cloudPage([cloudRow(2, 1760000005000)], { bp: 'end', has_more: false }));
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['2', '1'],
  );
});

test('分页游标不前进时报错并停止继续拉取', async () => {
  const { online } = setup();
  apiState.getHistory = async () =>
    cloudPage([cloudRow(1, 1760000000000)], { bp: '', has_more: true });
  online.setCloudActive(true);
  await waitFor(() => !online.cloud.loading);
  assert.equal(online.cloud.errorMessage, '云端历史分页未前进，请刷新后重试');
  assert.equal(online.cloud.hasMore, false);
  assert.equal(online.cloud.loaded, true);
});

test('云端删除水位阻止过期快照复活已删除记录，墓碑之后的同秒新播放可重新出现', async () => {
  const { online } = setup();
  const operatedAt = 1700000000;
  const deletedAt = operatedAt * 1000;
  apiState.getHistory = async () => cloudPage([cloudRow(123, deletedAt - 10000)]);
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  online.removeAcknowledgedCloud([123], operatedAt);
  assert.equal(online.cloud.records.length, 0);

  // 过期快照（早于删除水位）不能复活
  apiState.getHistory = async () => cloudPage([cloudRow(123, deletedAt - 5000)]);
  online.refreshCloud();
  await waitFor(() => !online.cloud.loading);
  assert.equal(online.cloud.records.length, 0);

  // 日志顺序：墓碑到达后解除水位，同秒新增重新可见
  apiState.getHistory = async () =>
    cloudPage([{ mxid: '123', ot: operatedAt, op: 0, pc: 0 }, cloudRow(123, deletedAt)]);
  online.refreshCloud();
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['123'],
  );

  // 晚于删除水位的真实后续播放可重新出现
  online.removeAcknowledgedCloud([123], operatedAt);
  apiState.getHistory = async () => cloudPage([cloudRow(123, deletedAt + 10000)]);
  online.refreshCloud();
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['123'],
  );
});

test('听歌排行按周榜/总榜加载，总数封面与榜单解耦，停用取消在途请求', async () => {
  const { online } = setup();
  const rankCalls = [];
  let totalReject = false;
  apiState.getRank = async (type) => {
    rankCalls.push(type);
    return rankPage(
      [
        {
          album_audio_id: 50001,
          name: '云朵 Music - 我的楼兰',
          singername: '云朵 Music',
          album_name: '专辑',
          hash: 'r'.repeat(32),
          duration: 240000,
          listen_count: 127,
        },
      ],
      { listen_total: 100 },
    );
  };
  apiState.getRankTotal = async () => {
    if (totalReject) throw new Error('total failed');
    return { status: 1, data: { listen_total: 200, cover: 'a,b,c' } };
  };
  online.setRankActive(0, true);
  await waitFor(() => online.week.loaded && !online.week.loading);
  await flushAsync();
  assert.deepEqual(rankCalls, [0]);
  assert.equal(online.week.items.length, 1);
  assert.equal(online.week.items[0].listenCount, 127);
  assert.equal(online.week.items[0].song.title, '我的楼兰');
  assert.equal(online.week.summary.listen_total, 200);
  assert.equal(online.week.summary.cover, 'a,b,c');
  assert.equal(online.all.items.length, 0);

  // 总数失败不影响榜单本体，并保留上次已取到的总数汇总
  totalReject = true;
  online.refreshRank(0);
  await waitFor(() => online.week.loaded && !online.week.loading);
  await flushAsync();
  assert.equal(online.week.errorMessage, '');
  assert.equal(online.week.summary.listen_total, 200);
  assert.equal(online.week.items.length, 1);

  // 切换到总榜：周榜停用，总榜请求 type=1；首次加载即缺少总数也不影响榜单
  online.setRankActive(0, false);
  online.setRankActive(1, true);
  await waitFor(() => online.all.loaded && !online.all.loading);
  await flushAsync();
  assert.deepEqual(rankCalls, [0, 0, 1]);
  assert.equal(online.all.errorMessage, '');
  assert.equal(online.all.summary.listen_total, 100);
  assert.equal(online.all.items.length, 1);

  // 列表失败可重试
  const rankFailure = deferred();
  apiState.getRank = async () => rankFailure.promise;
  online.refreshRank(1);
  rankFailure.reject(new Error('读取排行失败'));
  await waitFor(() => !online.all.loading);
  assert.equal(online.all.errorMessage, '读取排行失败');
  apiState.getRank = async () => rankPage([], {});
  online.retryRank(1);
  await waitFor(() => online.all.loaded && !online.all.loading);
  assert.equal(online.all.errorMessage, '');

  // 停用后取消在途请求：迟到响应不得写入
  const late = deferred();
  apiState.getRank = async () => late.promise;
  online.refreshRank(1);
  online.setRankActive(1, false);
  assert.equal(online.all.loading, false);
  late.resolve(rankPage([{ album_audio_id: 999, name: '迟到', singername: 'X' }], {}));
  await flushAsync();
  assert.equal(online.all.items.length, 0);
});

test('删除等待云端确认后才删本机，失败不乐观删除，重试复用同一批与同一时间戳', async () => {
  const { online, recent } = setup();
  history.entries = [localEntry(123, 1000)];
  apiState.getHistory = async () =>
    cloudPage([
      cloudRow(123, 1760000000000),
      cloudRow(456, 1760000001000),
      cloudRow(789, 1760000002000),
    ]);
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.equal(online.cloud.records.length, 3);
  online.setCloudActive(false);

  const removeCalls = [];
  const removeFirst = deferred();
  apiState.removeHistory = async (ids, operatedAt) => {
    removeCalls.push({ ids: [...ids], operatedAt });
    if (removeCalls.length === 1) return removeFirst.promise;
    return uploadAck(ids);
  };
  const promise = recent.removeMany([
    'catalog:123',
    'catalog:456',
    'catalog:789',
    'catalog:789',
    'missing',
  ]);
  await waitFor(() => removeCalls.length === 1);
  assert.deepEqual(removeCalls[0].ids, [123, 456, 789]);
  assert.equal(recent.deleting, true);
  assert.equal(recent.retryAvailable, false);
  // 云端未确认前不删本机、也不摘除云端视图
  assert.equal(history.entries.length, 1);
  assert.equal(online.cloud.records.length, 3);

  removeFirst.reject(new Error('删除被拒绝'));
  await promise;
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '删除被拒绝');
  assert.equal(recent.retryAvailable, true);
  assert.equal(recent.removedVersion, 0);
  assert.equal(history.entries.length, 1);
  assert.equal(online.cloud.records.length, 3);

  await recent.retryDeletion();
  assert.equal(removeCalls.length, 2);
  assert.deepEqual(removeCalls[1].ids, [123, 456, 789]);
  assert.equal(removeCalls[1].operatedAt, removeCalls[0].operatedAt);
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '');
  assert.equal(recent.retryAvailable, false);
  assert.equal(recent.removedVersion, 1);
  assert.equal(history.entries.length, 0);
  assert.equal(online.cloud.records.length, 0);

  // 删除成功后过期云端快照不得复活记录
  apiState.getHistory = async () => cloudPage([cloudRow(123, 1760000000000)]);
  online.refreshCloud();
  await waitFor(() => !online.cloud.loading);
  assert.equal(online.cloud.records.length, 0);
});

test('云端已确认但本机删除失败时，重试只补做本机删除', async () => {
  const { online, recent } = setup();
  history.entries = [localEntry(123, 1000)];
  apiState.getHistory = async () => cloudPage([cloudRow(123, 1760000000000)]);
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  online.setCloudActive(false);

  const removeCalls = [];
  apiState.removeHistory = async (ids) => {
    removeCalls.push([...ids]);
    return uploadAck(ids);
  };
  historyState.removeStoredEntries = async () => ({ ok: false, error: 'database locked' });
  await recent.removeMany(['catalog:123']);
  assert.equal(removeCalls.length, 1);
  assert.equal(recent.errorMessage, '云端已处理，本机记录删除失败：database locked');
  assert.equal(recent.retryAvailable, true);
  assert.equal(recent.removedVersion, 0);
  assert.equal(online.cloud.records.length, 0);
  assert.equal(history.entries.length, 1);

  historyState.removeStoredEntries = async (keys) => {
    const keySet = new Set(keys);
    history.entries = history.entries.filter((entry) => !keySet.has(entry.historyKey));
    return { ok: true };
  };
  await recent.retryDeletion();
  assert.equal(removeCalls.length, 1, '云端已确认的批次不再重放删除请求');
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '');
  assert.equal(recent.removedVersion, 1);
  assert.equal(history.entries.length, 0);
});

test('云端已确认本机失败后重试只补删旧本地记录，不重发云端删除也不影响新播放', async () => {
  const { online, recent } = setup();
  history.entries = [localEntry(123, 1000)];
  apiState.getHistory = async () => cloudPage([cloudRow(123, 1760000000000)]);
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  online.setCloudActive(false);

  const removeCalls = [];
  apiState.removeHistory = async (ids) => {
    removeCalls.push([...ids]);
    return uploadAck(ids);
  };
  historyState.removeStoredEntries = async () => ({ ok: false, error: 'database locked' });
  await recent.removeMany(['catalog:123']);
  assert.equal(removeCalls.length, 1);
  assert.equal(recent.errorMessage, '云端已处理，本机记录删除失败：database locked');
  assert.equal(recent.retryAvailable, true);
  assert.equal(history.entries.length, 1);

  // 本机删除失败后同一首歌再次播放，产生新的本地记录
  history.entries.push(localEntry(123, 5000));
  historyState.removeStoredEntries = async (keys) => {
    const keySet = new Set(keys);
    history.entries = history.entries.filter((entry) => !keySet.has(entry.historyKey));
    return { ok: true };
  };

  await recent.retryDeletion();
  assert.equal(removeCalls.length, 1, '点重试只补删旧的本地记录，不重发云端删除');
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '');
  assert.equal(recent.removedVersion, 1);
  assert.deepEqual(
    history.entries.map((entry) => entry.historyKey),
    ['123:5000'],
    '新播放产生的新 historyKey 不受旧批次重试影响',
  );
});

test('云端已确认本机失败后重新选中同一首歌删除，应重新提交云端删除并清理新记录', async () => {
  const { online, recent } = setup();
  history.entries = [localEntry(123, 1000)];
  apiState.getHistory = async () => cloudPage([cloudRow(123, 1760000000000)]);
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  online.setCloudActive(false);

  const removeCalls = [];
  apiState.removeHistory = async (ids, operatedAt) => {
    removeCalls.push({ ids: [...ids], operatedAt });
    return uploadAck(ids);
  };
  historyState.removeStoredEntries = async () => ({ ok: false, error: 'database locked' });
  await recent.removeMany(['catalog:123']);
  assert.equal(removeCalls.length, 1);
  assert.equal(recent.errorMessage, '云端已处理，本机记录删除失败：database locked');
  assert.equal(recent.retryAvailable, true);

  // 随后再次播放同一首歌：本机多出新记录，云端也产生了晚于删除水位的新播放记录
  history.entries.push(localEntry(123, 5000));
  apiState.getHistory = async () =>
    cloudPage([cloudRow(123, (removeCalls[0].operatedAt + 60) * 1000)]);
  online.refreshCloud();
  await waitFor(() => online.cloud.records.length === 1 && !online.cloud.loading);
  historyState.removeStoredEntries = async (keys) => {
    const keySet = new Set(keys);
    history.entries = history.entries.filter((entry) => !keySet.has(entry.historyKey));
    return { ok: true };
  };

  // 关闭弹窗后重新选中同一首歌删除：属于新的删除意图，必须重新提交云端删除
  await recent.removeMany(['catalog:123']);
  assert.equal(removeCalls.length, 2, '重新选中删除必须重新提交云端删除请求');
  assert.deepEqual(removeCalls[1].ids, [123]);
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '');
  assert.equal(recent.retryAvailable, false);
  assert.equal(recent.removedVersion, 1);
  assert.equal(history.entries.length, 0);
  assert.equal(online.cloud.records.length, 0);
});

test('批量删除按 100 首分批，失败后保留剩余批次并显示进度错误', async () => {
  const { online, recent } = setup();
  const rows = [];
  for (let id = 1; id <= 205; id += 1) rows.push(cloudRow(id, 1760000000000 + id * 1000));
  apiState.getHistory = async () => cloudPage(rows);
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.equal(online.cloud.records.length, 205);
  online.setCloudActive(false);

  const removeCalls = [];
  apiState.removeHistory = async (ids, operatedAt) => {
    removeCalls.push({ ids: [...ids], operatedAt });
    if (removeCalls.length === 2) throw new Error('批次失败');
    return uploadAck(ids);
  };
  const groups = rows.map((row) => `catalog:${row.mxid}`);
  await recent.removeMany(groups);
  assert.equal(removeCalls.length, 2);
  assert.deepEqual(
    removeCalls.map((call) => call.ids.length),
    [100, 100],
  );
  assert.equal(removeCalls[0].operatedAt, removeCalls[1].operatedAt);
  assert.match(recent.errorMessage, /已处理 100 首，剩余 105 首未完成：批次失败/);
  assert.equal(recent.retryAvailable, true);
  assert.equal(recent.removedVersion, 0);
  assert.equal(online.cloud.records.length, 105);

  await recent.retryDeletion();
  assert.equal(removeCalls.length, 4);
  assert.deepEqual(removeCalls[2].ids, removeCalls[1].ids);
  assert.equal(removeCalls[3].ids.length, 5);
  assert.equal(removeCalls[3].operatedAt, removeCalls[0].operatedAt);
  const sent = removeCalls.flatMap((call) => call.ids);
  assert.equal(new Set(sent).size, 205);
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '');
  assert.equal(recent.removedVersion, 1);
  assert.equal(online.cloud.records.length, 0);
});

test('未登录时仅删除本机记录，不发起云端删除请求', async () => {
  const { online, recent } = setup();
  history.entries = [localEntry(123, 1000)];
  user.isLoggedIn = false;
  user.info = null;
  await vue.nextTick();
  let cloudCalls = 0;
  apiState.removeHistory = async () => {
    cloudCalls += 1;
    return { status: 1, data: {} };
  };
  assert.equal(online.isAuthenticated(), false);
  await recent.removeMany(['catalog:123']);
  assert.equal(cloudCalls, 0);
  assert.equal(history.entries.length, 0);
  assert.equal(recent.removedVersion, 1);
});

test('删除期间切号：迟到确认被忽略且不污染新账号视图', async () => {
  const { online, recent } = setup();
  history.entries = [localEntry(123, 1000)];
  const pending = deferred();
  apiState.removeHistory = async () => pending.promise;
  const promise = recent.removeMany(['catalog:123']);
  await waitFor(() => recent.deleting);
  user.info = { userid: '202', token: 'token-202' };
  user.accountRevision += 1;
  await vue.nextTick();
  assert.equal(recent.deleting, false);
  pending.resolve({ status: 1, data: {} });
  await promise;
  assert.equal(recent.removedVersion, 0);
  assert.equal(recent.errorMessage, '');
  assert.equal(history.entries.length, 1);
  assert.equal(online.cloud.records.length, 0);
});

test('历史上传逐条校验：未在 uploaded_mix_ids 或逐条失败时不得删除本机记录', async () => {
  const { online, recent } = setup();
  history.entries = [localEntry(123, 1000), localEntry(456, 2000)];
  online.setCloudActive(false);
  const removeCalls = [];
  apiState.removeHistory = async (ids) => {
    removeCalls.push([...ids]);
    if (removeCalls.length === 1) {
      return {
        status: 1,
        data: {
          uploaded_mix_ids: [123],
          upload_result: [{ mxid: 456, result: 0, error_message: '逐条删除被拒绝' }],
        },
      };
    }
    return uploadAck(ids);
  };

  await recent.removeMany(['catalog:123', 'catalog:456']);
  assert.equal(removeCalls.length, 1);
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '逐条删除被拒绝');
  assert.equal(recent.retryAvailable, true);
  assert.equal(recent.removedVersion, 0);
  // 部分接受也不得删除任何本机记录，云端视图不摘除已接受项（等同整批失败处理）
  assert.equal(history.entries.length, 2);
  assert.equal(online.cloud.records.length, 0);

  await recent.retryDeletion();
  assert.equal(removeCalls.length, 2);
  assert.deepEqual(removeCalls[1], [123, 456]);
  assert.equal(recent.errorMessage, '');
  assert.equal(recent.removedVersion, 1);
  assert.equal(history.entries.length, 0);
});

test('历史上传响应缺少逐条结果时视为未确认，保留本机记录等待重试', async () => {
  const { recent } = setup();
  history.entries = [localEntry(123, 1000)];
  apiState.removeHistory = async () => ({ status: 1, data: {} });
  await recent.removeMany(['catalog:123']);
  assert.equal(recent.errorMessage, '删除云端播放历史失败');
  assert.equal(recent.retryAvailable, true);
  assert.equal(recent.removedVersion, 0);
  assert.equal(history.entries.length, 1);
});

test('墓碑删除返回仅含 bp 游标的真实成功响应时确认云端删除并移除本机记录', async () => {
  const { recent } = setup();
  history.entries = [localEntry(32055925, 1000)];
  let cursor = '1798116923:1798116922:32043945';
  const removeCalls = [];
  apiState.removeHistory = async (ids) => {
    removeCalls.push(ids);
    const next =
      cursor === '1798116923:1798116922:32043945'
        ? '1798117567:1798117567:32055925'
        : '1798117583:1798117583:32055925';
    const body = {
      status: 1,
      error_code: 0,
      data: { userid: 658993676, pre_bp: cursor, bp: next },
    };
    cursor = next;
    return body;
  };

  await recent.removeMany(['catalog:32055925']);
  assert.deepEqual(removeCalls, [[32055925]]);
  assert.equal(recent.errorMessage, '');
  assert.equal(recent.deleting, false);
  assert.equal(recent.retryAvailable, false);
  assert.equal(recent.removedVersion, 1);
  assert.equal(history.entries.length, 0);

  // 业务失败（status=0 / error_code 非 0）即使带 bp 也仍视为失败，不删本机
  history.entries = [localEntry(32055925, 2000)];
  apiState.removeHistory = async () => ({
    status: 0,
    error_code: 20017,
    msg: '操作频繁',
    data: { bp: 'cursor-should-not-matter' },
  });
  await recent.removeMany(['catalog:32055925']);
  assert.equal(recent.removedVersion, 1);
  assert.equal(history.entries.length, 1);
  assert.ok(recent.errorMessage);
});

test('新的删除与上次失败待重试批次合并，不静默覆盖 pending', async () => {
  const { online, recent } = setup();
  history.entries = [localEntry(1, 1000), localEntry(2, 2000)];
  const removeCalls = [];
  apiState.removeHistory = async (ids) => {
    removeCalls.push([...ids]);
    if (removeCalls.length === 1) throw new Error('首次失败');
    return uploadAck(ids);
  };
  await recent.removeMany(['catalog:1', 'catalog:2']);
  assert.equal(recent.retryAvailable, true);
  assert.equal(history.entries.length, 2);

  history.entries.push(localEntry(3, 3000));
  await recent.removeMany(['catalog:3']);
  assert.equal(removeCalls.length, 2);
  assert.deepEqual(
    [...removeCalls[1]].sort((a, b) => a - b),
    [1, 2, 3],
  );
  assert.equal(history.entries.length, 0);
  assert.equal(recent.removedVersion, 1);
  assert.equal(recent.errorMessage, '');
  assert.equal(online.cloud.records.length, 0);
});

test('刷新时重复非空游标同样拦截，避免无限分页', async () => {
  const { online } = setup();
  let calls = 0;
  apiState.getHistory = async (bp) => {
    calls += 1;
    if (!bp) return cloudPage([cloudRow(1, 1760000000000)], { bp: 'same', has_more: true });
    return cloudPage([cloudRow(2, 1760000001000)], { bp: 'same', has_more: true });
  };
  online.setCloudActive(true);
  await waitFor(() => !online.cloud.loading);
  assert.equal(calls, 2);
  assert.equal(online.cloud.errorMessage, '云端历史分页未前进，请刷新后重试');
  assert.equal(online.cloud.hasMore, false);
});

test('全量分页达到页数上限后停止并报错', async () => {
  const { online } = setup();
  let calls = 0;
  apiState.getHistory = async () => {
    calls += 1;
    return cloudPage([], { bp: `cursor-${calls}`, has_more: true });
  };
  online.setCloudActive(true);
  await waitFor(() => !online.cloud.loading);
  assert.equal(calls, onlineModule.MAX_CLOUD_HISTORY_PAGES);
  assert.equal(online.cloud.errorMessage, '云端历史分页过多，请稍后重试');
  assert.equal(online.cloud.hasMore, false);
  assert.equal(online.cloud.loaded, true);
});

test('旧记录不能覆盖较新的播放时间；缺 ot 的墓碑也能解除删除水位', async () => {
  const { online } = setup();
  apiState.getHistory = async (bp) => {
    if (!bp) {
      return cloudPage([cloudRow(123, 1760000005000)], { bp: 'next', has_more: true });
    }
    return cloudPage([cloudRow(123, 1760000001000)], { bp: 'end', has_more: false });
  };
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.equal(online.cloud.records[0].playedAt, 1760000005000);

  const operatedAt = 1700000000;
  const deletedAt = operatedAt * 1000;
  online.removeAcknowledgedCloud([123], operatedAt);
  assert.equal(online.cloud.records.length, 0);
  // 墓碑缺 ot（playedAt=-1）时也要清理删除水位，后续同秒新增可以重新出现
  apiState.getHistory = async () =>
    cloudPage([{ mxid: '123', op: 0, pc: 0 }, cloudRow(123, deletedAt)]);
  online.refreshCloud();
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['123'],
  );
  assert.equal(online.cloud.records[0].playedAt, deletedAt);
});
