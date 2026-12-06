import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFmStore } from './helpers/personal-fm.mjs';

// client_playlist 只是推荐画像：构造失败或上游不买账时必须降级，
// 不能让 FM 会话启动请求发不出去，也不能让 FM 起不来。

const item = (hash) => ({ A: 1, T: 1, C: 1, f: 0, h: hash, s: 0 });
const song = (id) => ({ id, hash: id, name: id, duration: 100 });
const fmResponse = (list) => ({ status: 1, data: { list } });
const login = { action: 'login', mode: 'normal', song_pool_id: 0 };
const hasPlaylist = (params) => 'client_playlist' in params;

test('构造 client_playlist 抛错时降级为不带，请求照常发出', async () => {
  const { store, requests, kv, profile } = createFmStore({
    realProfile: true,
    realClientPlaylist: true,
    fetch: async () => fmResponse([song('x')]),
  });
  // 内存里放一份形状异常的画像缓存（顶层合法，但 tracks 不是数组）
  kv.set('personal-fm:profile:v2:7', {
    version: 2,
    accountId: '7',
    fetchedAt: Date.now(),
    playlists: [
      { listid: 2, name: '我喜欢', isLiked: true, count: 1, updateTime: 1, tracks: null },
    ],
  });
  await profile.loadPersonalFmProfile('7');

  const songs = await store.fetchPersonalFmSongs(login);

  assert.deepEqual(
    songs.map((entry) => entry.id),
    ['x'],
  );
  assert.equal(requests.length, 1);
  assert.equal(hasPlaylist(requests[0]), false);
});

test('携带 client_playlist 的会话启动请求失败时回退一次不带画像的重试', async () => {
  const playlist = [item('a')];
  const { store, requests } = createFmStore({
    clientPlaylist: playlist,
    fetch: async (params) => {
      if (hasPlaylist(params)) throw new Error('API Error: 502');
      return fmResponse([song('x')]);
    },
  });

  const songs = await store.fetchPersonalFmSongs(login);

  assert.deepEqual(
    requests.map((params) => params.action),
    ['login', 'login'],
  );
  assert.deepEqual(requests[0].client_playlist, playlist);
  assert.equal(hasPlaylist(requests[1]), false);
  assert.deepEqual(
    songs.map((entry) => entry.id),
    ['x'],
  );
});

test('携带 client_playlist 换不来任何推荐时回退重试一次并采用重试结果', async () => {
  const { store, requests } = createFmStore({
    clientPlaylist: [item('a')],
    fetch: async (params) => (hasPlaylist(params) ? fmResponse([]) : fmResponse([song('y')])),
  });

  const songs = await store.fetchPersonalFmSongs(login);

  assert.equal(requests.length, 2);
  assert.deepEqual(
    songs.map((entry) => entry.id),
    ['y'],
  );
});

test('回退重试也失败时把最后一次的错误抛给调用方', async () => {
  const { store, requests } = createFmStore({
    clientPlaylist: [item('a')],
    fetch: async (params) => {
      throw new Error(hasPlaylist(params) ? 'API Error: 502' : 'API Error: 503');
    },
  });

  await assert.rejects(store.fetchPersonalFmSongs(login), /API Error: 503/);
  assert.equal(requests.length, 2);
});

test('回退重试前会话已失效时不再补发请求', async () => {
  const { store, requests } = createFmStore({
    clientPlaylist: [item('a')],
    fetch: async (params) => {
      if (hasPlaylist(params)) {
        store.personalFmSessionEpoch++;
        throw new Error('API Error: 502');
      }
      return fmResponse([song('x')]);
    },
  });

  assert.deepEqual(await store.fetchPersonalFmSongs(login), []);
  assert.equal(requests.length, 1);
});

test('请求超时不触发回退重试（不是画像导致的问题）', async () => {
  const timers = [];
  const { store, requests } = createFmStore({
    clientPlaylist: [item('a')],
    // 永不返回，等超时定时器触发
    fetch: () => new Promise(() => {}),
    timers: {
      setTimeout: (fn, delay) => {
        timers.push({ fn, delay });
        return timers.length;
      },
      clearTimeout: (id) => {
        delete timers[id - 1];
      },
    },
  });

  const pending = store.fetchPersonalFmSongs(login);
  await new Promise((resolve) => setImmediate(resolve));
  const timer = timers.find(Boolean);
  assert.equal(timer.delay, 10_000);
  timer.fn();

  await assert.rejects(pending, /Personal FM request timed out/);
  assert.equal(requests.length, 1);
});

test('调用方显式传入的 client_playlist 失败时不回退', async () => {
  const { store, requests } = createFmStore({
    clientPlaylist: [item('a')],
    fetch: async () => {
      throw new Error('API Error: 502');
    },
  });

  await assert.rejects(
    store.fetchPersonalFmSongs({ ...login, client_playlist: [item('x')] }),
    /API Error: 502/,
  );
  assert.equal(requests.length, 1);
});

test('非会话启动动作失败时不回退', async () => {
  const { store, requests } = createFmStore({
    clientPlaylist: [item('a')],
    fetch: async () => {
      throw new Error('API Error: 502');
    },
  });

  await assert.rejects(
    store.fetchPersonalFmSongs({ action: 'play', mode: 'normal', song_pool_id: 0 }),
    /API Error: 502/,
  );
  assert.equal(requests.length, 1);
});
