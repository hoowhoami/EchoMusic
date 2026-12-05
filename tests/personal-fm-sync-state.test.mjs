import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFmStore, personalFmSync } from './helpers/personal-fm.mjs';

const song = (id) => ({
  id: String(id),
  hash: String(id),
  name: String(id),
  duration: 100,
  curMark: `mark-${id}`,
});
const fmResponse = (list, extra = {}) => ({ status: 1, data: { list, ...extra } });
/** 请求由用例手动放行，用来构造“后发的先回、先发的后回” */
const deferredFetch = () => {
  const requests = [];
  return {
    requests,
    fetch: (params) => new Promise((resolve, reject) => requests.push({ params, resolve, reject })),
  };
};

test('FM sync: login response stores sync_point and the next login sends new_sync_point', async () => {
  let calls = 0;
  const { store, requests } = createFmStore({
    fetch: async () => {
      calls++;
      return fmResponse([song(`t${calls}`)], {
        mark_list: `mark-${calls}`,
        sync_point: 100 * calls,
      });
    },
  });

  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  assert.equal(requests[0].new_sync_point, undefined);
  assert.equal(store.personalFmSync.syncPoint, 100);

  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  assert.equal(requests[1].new_sync_point, 100);
  assert.equal(store.personalFmSync.syncPoint, 200);
});

test('FM sync: mark_list is saved from the response and replayed on later requests', async () => {
  let calls = 0;
  const { store, requests } = createFmStore({
    fetch: async () => {
      calls++;
      return fmResponse([song('x')], { mark_list: `mark-${calls}`, sync_point: calls });
    },
  });

  await store.fetchPersonalFmSongs({ action: 'play' });
  assert.equal(requests[0].mark_list, undefined);
  assert.equal(store.personalFmSync.markList, 'mark-1');

  await store.fetchPersonalFmSongs({ action: 'play' });
  assert.equal(requests[1].mark_list, 'mark-1');
  // new_sync_point 只在 login 请求上出现
  assert.equal(requests[1].new_sync_point, undefined);
  assert.equal(store.personalFmSync.markList, 'mark-2');
});

test('FM sync: click_red adds the hash and cancel_red removes it from hash_like_list', async () => {
  const { store, requests } = createFmStore({ fetch: async () => fmResponse([]) });
  const current = store.activeQueue.songs[0];

  await store.reportPersonalFmFeedback('click_red', current);
  assert.deepEqual(store.personalFmSync.likedHashes, ['a']);
  assert.equal(requests[0].hash_like_list, 'a');

  await store.reportPersonalFmFeedback('cancel_red', current);
  assert.deepEqual(store.personalFmSync.likedHashes, []);
  assert.equal(requests[1].hash_like_list, undefined);
});

test('FM sync: hearts for songs outside the current FM track are ignored', async () => {
  const { store, requests } = createFmStore({ fetch: async () => fmResponse([]) });

  assert.equal(await store.reportPersonalFmFeedback('click_red', song('other')), 0);
  assert.deepEqual(store.personalFmSync.likedHashes, []);
  assert.equal(requests.length, 0);
});

test('FM sync: hash_like_list normalizes hash case so one song is only recorded once', async () => {
  const { store, requests } = createFmStore({ fetch: async () => fmResponse([]) });
  const current = store.activeQueue.songs[0];
  const upperCased = { ...current, hash: String(current.hash).toUpperCase() };

  await store.reportPersonalFmFeedback('click_red', current);
  // 与 client_playlist 的 h 同一口径（小写去空白）：大小写不同不重复计数
  await store.reportPersonalFmFeedback('click_red', upperCased);
  assert.deepEqual(store.personalFmSync.likedHashes, [current.hash]);
  assert.equal(requests.at(-1).hash_like_list, current.hash);

  // 取消红心时大小写不同也要能移除同一条
  await store.reportPersonalFmFeedback('cancel_red', upperCased);
  assert.deepEqual(store.personalFmSync.likedHashes, []);
  assert.equal(requests.at(-1).hash_like_list, undefined);
});

test('FM sync: account switch discards the state and the next login starts fresh', async () => {
  let calls = 0;
  const { store, user, requests } = createFmStore({
    fetch: async () => {
      calls++;
      return fmResponse([song('x')], { mark_list: `mark-${calls}`, sync_point: 100 * calls });
    },
  });

  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  await store.reportPersonalFmFeedback('click_red', store.activeQueue.songs[0]);
  // login 与红心各一次请求：syncPoint 已是第 2 次响应的值
  assert.equal(store.personalFmSync.syncPoint, 200);
  assert.deepEqual(store.personalFmSync.likedHashes, ['a']);
  const stale = store.personalFmSync;

  // 账号会话变化没有显式 reset：下一次请求按新的 scope 丢弃旧状态（应用层切号走同一条路径）
  user.accountRevision++;
  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  const login = requests.at(-1);
  assert.equal(login.mark_list, undefined);
  assert.equal(login.new_sync_point, undefined);
  assert.equal(login.hash_like_list, undefined);
  // 是整份作废后新建的状态，而不是沿用旧对象
  assert.notEqual(store.personalFmSync, stale);
  assert.deepEqual(store.personalFmSync.likedHashes, []);
  assert.equal(store.personalFmSync.syncPoint, 300);
});

test('FM sync: lazy scope guard discards state left over by another account', async () => {
  const { store, user, requests } = createFmStore({
    fetch: async () => fmResponse([song('x')], { mark_list: 'mark-old', sync_point: 9 }),
  });

  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  user.info.token = 'two';
  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });

  const login = requests.at(-1);
  assert.equal(login.mark_list, undefined);
  assert.equal(login.new_sync_point, undefined);
});

test('FM sync: resetting the FM session clears mark_list / sync_point / liked hashes', async () => {
  const { store, requests } = createFmStore({
    fetch: async () => fmResponse([song('x')], { mark_list: 'mark-1', sync_point: 42 }),
  });

  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  await store.reportPersonalFmFeedback('click_red', store.activeQueue.songs[0]);
  assert.equal(store.personalFmSync.markList, 'mark-1');
  assert.equal(store.personalFmSync.syncPoint, 42);
  assert.deepEqual(store.personalFmSync.likedHashes, ['a']);

  const pending = store.resetPersonalFmPreview({ mode: 'radio' });
  // 会话重置在发请求前同步清空旧会话状态
  assert.equal(store.personalFmSync.markList, '');
  assert.equal(store.personalFmSync.syncPoint, 0);
  assert.deepEqual(store.personalFmSync.likedHashes, []);

  await pending;
  const resetLogin = requests.at(-1);
  assert.equal(resetLogin.action, 'login');
  assert.equal(resetLogin.mark_list, undefined);
  assert.equal(resetLogin.new_sync_point, undefined);
  assert.equal(resetLogin.hash_like_list, undefined);
});

test('FM sync: fresh FM start clears the previous session state', async () => {
  const { store } = createFmStore({
    fetch: async () => fmResponse([song('x')], { mark_list: 'mark-1', sync_point: 7 }),
  });

  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  await store.reportPersonalFmFeedback('click_red', store.activeQueue.songs[0]);
  assert.equal(store.personalFmSync.syncPoint, 7);

  const pending = store.startPersonalFm({ fresh: true });
  assert.equal(store.personalFmSync.markList, '');
  assert.equal(store.personalFmSync.syncPoint, 0);
  assert.deepEqual(store.personalFmSync.likedHashes, []);
  await pending;
});

// 同一会话内并发请求的响应可能乱序返回：同步态只能跟着“最后发出的请求”走

test('FM sync: 并发请求乱序返回时，先发出而后返回的旧响应不覆盖较新的同步态', async () => {
  const net = deferredFetch();
  const { store } = createFmStore({ fetch: net.fetch });

  const login = store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  const play = store.fetchPersonalFmSongs({ action: 'play' });
  assert.deepEqual(
    net.requests.map((request) => request.params.action),
    ['login', 'play'],
  );

  // 后发出的 play 先返回，先发出的 login 后返回
  net.requests[1].resolve(fmResponse([song('new')], { mark_list: 'NEWER', sync_point: 200 }));
  await play;
  assert.equal(store.personalFmSync.markList, 'NEWER');

  net.requests[0].resolve(fmResponse([song('old')], { mark_list: 'OLDER', sync_point: 100 }));
  const songs = await login;

  // login 的响应照常交给调用方，只是不再回写同步态
  assert.deepEqual(
    songs.map((entry) => entry.id),
    ['old'],
  );
  assert.equal(store.personalFmSync.markList, 'NEWER');
  assert.equal(store.personalFmSync.syncPoint, 200);
});

test('FM sync: 并发请求按发出顺序返回时两个响应都照常应用', async () => {
  const net = deferredFetch();
  const { store } = createFmStore({ fetch: net.fetch });

  const login = store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  const play = store.fetchPersonalFmSongs({ action: 'play' });

  net.requests[0].resolve(fmResponse([song('a')], { mark_list: 'LOGIN', sync_point: 100 }));
  await login;
  assert.equal(store.personalFmSync.markList, 'LOGIN');
  assert.equal(store.personalFmSync.syncPoint, 100);

  net.requests[1].resolve(fmResponse([song('b')], { mark_list: 'PLAY', sync_point: 200 }));
  await play;
  assert.equal(store.personalFmSync.markList, 'PLAY');
  assert.equal(store.personalFmSync.syncPoint, 200);
});

test('FM sync: 降级重试是新请求，它的响应用自己的序号参与先后比较', async () => {
  // 第一次（带 client_playlist）挂起，等并发的 play 返回之后再失败，触发回退重试
  const gate = deferredFetch();
  let calls = 0;
  const { store, requests } = createFmStore({
    clientPlaylist: [{ A: 1, T: 1, C: 1, f: 0, h: 'a', s: 0 }],
    fetch: (params) => {
      calls += 1;
      if (calls === 1) return gate.fetch(params);
      if (calls === 2) {
        return Promise.resolve(fmResponse([song('play')], { mark_list: 'PLAY', sync_point: 20 }));
      }
      return Promise.resolve(fmResponse([song('retry')], { mark_list: 'RETRY', sync_point: 30 }));
    },
  });

  const login = store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  await store.fetchPersonalFmSongs({ action: 'play' });
  assert.equal(store.personalFmSync.markList, 'PLAY');

  gate.requests[0].reject(new Error('API Error: 502'));
  const songs = await login;
  assert.deepEqual(
    requests.map((params) => 'client_playlist' in params),
    [true, false, false],
  );
  assert.deepEqual(
    songs.map((entry) => entry.id),
    ['retry'],
  );
  // 重试比 play 发出得晚，它的响应才是最新的，不能沿用第一次 login 的先后位置
  assert.equal(store.personalFmSync.markList, 'RETRY');
  assert.equal(store.personalFmSync.syncPoint, 30);
});

test('FM sync: applyPersonalFmSyncResponse 带序号时只应用不小于已应用序号的响应', () => {
  const state = personalFmSync.createPersonalFmSyncState();
  personalFmSync.applyPersonalFmSyncResponse(state, { mark_list: 'second', sync_point: 2 }, 2);
  personalFmSync.applyPersonalFmSyncResponse(state, { mark_list: 'first', sync_point: 1 }, 1);
  assert.equal(state.markList, 'second', '序号更小的旧响应不应用');
  assert.equal(state.syncPoint, 2);

  // 不小于（含相等）都应用
  personalFmSync.applyPersonalFmSyncResponse(
    state,
    { mark_list: 'second-again', sync_point: 2 },
    2,
  );
  assert.equal(state.markList, 'second-again');

  // 序号记录不挂在同步态对象上，对外的形状不变
  assert.deepEqual(Object.keys(state), ['scope', 'markList', 'syncPoint', 'likedHashes']);
});

test('FM sync: 不带序号的调用方保持原行为，新的同步态不被上一会话的序号挡住', () => {
  const state = personalFmSync.createPersonalFmSyncState();
  personalFmSync.applyPersonalFmSyncResponse(state, { mark_list: 'seq-5' }, 5);

  // 没有序号的调用方不做先后校验
  personalFmSync.applyPersonalFmSyncResponse(state, { mark_list: 'legacy', sync_point: 9 });
  assert.equal(state.markList, 'legacy');
  assert.equal(state.syncPoint, 9);

  // 会话切换后同步态整个被替换，已应用序号随之作废
  const next = personalFmSync.createPersonalFmSyncState();
  personalFmSync.applyPersonalFmSyncResponse(next, { mark_list: 'fresh' }, 1);
  assert.equal(next.markList, 'fresh');
});

test('FM sync: 在途请求遇到切号后，迟到的响应不写入当前账号的同步态', async () => {
  const net = deferredFetch();
  // 账号会话用真实的 captureUserSession 判定，不桩成恒真
  const { store, user } = createFmStore({ fetch: net.fetch });

  // 账号 7 的 login 在途时切到账号 8，账号 8 发出自己的 login
  const stale = store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  user.info = { userid: 8, token: 'two' };
  user.accountRevision++;
  const current = store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  const currentState = store.personalFmSync;

  // 账号 7 的响应后到：此时账号 8 还没有任何响应被应用，请求序号挡不住它，只能靠会话校验挡下
  net.requests[0].resolve(fmResponse([song('stale')], { mark_list: 'STALE', sync_point: 999 }));
  assert.deepEqual(await stale, []);
  assert.equal(store.personalFmSync, currentState);
  assert.equal(store.personalFmSync.markList, '');
  assert.equal(store.personalFmSync.syncPoint, 0);

  net.requests[1].resolve(fmResponse([song('fresh')], { mark_list: 'FRESH', sync_point: 1 }));
  await current;
  assert.equal(store.personalFmSync.markList, 'FRESH');
  assert.equal(store.personalFmSync.syncPoint, 1);
});
