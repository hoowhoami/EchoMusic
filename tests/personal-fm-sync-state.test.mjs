import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFmStore } from './helpers/personal-fm.mjs';

const song = (id) => ({
  id: String(id),
  hash: String(id),
  name: String(id),
  duration: 100,
  curMark: `mark-${id}`,
});
const fmResponse = (list, extra = {}) => ({ status: 1, data: { list, ...extra } });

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

test('FM sync: account switch clears the state and the next login starts fresh', async () => {
  const { store, user, requests } = createFmStore({
    fetch: async () => fmResponse([song('x')], { mark_list: 'mark-old', sync_point: 500 }),
  });

  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  await store.reportPersonalFmFeedback('click_red', store.activeQueue.songs[0]);
  assert.equal(store.personalFmSync.syncPoint, 500);
  assert.deepEqual(store.personalFmSync.likedHashes, ['a']);

  // 应用层账号会话变化会走 resetUserCollections，这里直接校验其清空入口
  user.accountRevision++;
  store.resetPersonalFmSyncState();
  assert.equal(store.personalFmSync.markList, '');
  assert.equal(store.personalFmSync.syncPoint, 0);
  assert.deepEqual(store.personalFmSync.likedHashes, []);

  await store.fetchPersonalFmSongs({ action: 'login', remain_songcnt: 0 });
  const login = requests.at(-1);
  assert.equal(login.mark_list, undefined);
  assert.equal(login.new_sync_point, undefined);
  assert.equal(login.hash_like_list, undefined);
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
