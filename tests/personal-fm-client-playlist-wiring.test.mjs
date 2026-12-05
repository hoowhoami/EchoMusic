import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFmStore } from './helpers/personal-fm.mjs';

const item = (hash, mixSongId) => ({
  A: 1,
  T: 428,
  C: 1,
  f: 0,
  h: hash,
  m: mixSongId,
  s: 0,
});
const login = { action: 'login', mode: 'normal', song_pool_id: 0 };
const fmResponse = (list) => ({ status: 1, data: { list } });

test('fetchPersonalFmSongs 会附带构造好的 client_playlist', async () => {
  const clientPlaylist = [item('a', 1), item('b', 2)];
  const { store, requests } = createFmStore({
    clientPlaylist,
    fetch: () => Promise.resolve([]),
  });
  await store.fetchPersonalFmSongs({ action: 'login' });
  assert.deepEqual(requests[0], { action: 'login', client_playlist: clientPlaylist });
});

test('调用方显式传入的 client_playlist 优先', async () => {
  const explicit = [item('x', 9)];
  const { store, requests } = createFmStore({
    clientPlaylist: [item('a', 1)],
    fetch: () => Promise.resolve([]),
  });
  await store.fetchPersonalFmSongs({ action: 'login', client_playlist: explicit });
  assert.deepEqual(requests[0].client_playlist, explicit);
});

test('非会话启动动作不附带 client_playlist', async () => {
  const { store, requests } = createFmStore({
    clientPlaylist: [item('a', 1)],
    fetch: () => Promise.resolve([]),
  });
  await store.fetchPersonalFmSongs({ action: 'play' });
  assert.deepEqual(requests[0], { action: 'play' });
});

// 会话启动时构造 client_playlist 的数据来自四个模块：账号画像、收藏、播放历史、FM 垃圾桶。
// 它们都按账号隔离，接缝上只要有一处拿错账号，上一个账号的听歌数据就会随请求上传。
// 这些接缝被桩替换时测不到，所以用真实的画像模块，并让构造器桩记录入参逐项核对。

const BASE = 1514736000000;
const historyEntry = (hash, mixSongId, extra = {}) => ({
  song: { id: hash, hash, mixSongId, duration: 100 },
  lastPlayedAt: BASE + 1000,
  listenedMs: 200000,
  playCount: 1,
  source: 128,
  ...extra,
});
const favorite = (hash, mixSongId) => ({ id: hash, hash, mixSongId, collectTime: BASE / 1000 });
const profileOf = (accountId, prefix) => ({
  version: 2,
  accountId,
  fetchedAt: Date.now(),
  playlists: [
    {
      listid: 1,
      name: '我喜欢',
      isLiked: true,
      count: 1,
      updateTime: 2,
      tracks: [{ hash: `${prefix}-liked`, mixSongId: 1, collectTime: BASE / 1000 }],
    },
    {
      listid: 2,
      name: '常听',
      isLiked: false,
      count: 1,
      updateTime: 1,
      tracks: [{ hash: `${prefix}-plain`, mixSongId: 2, collectTime: BASE / 1000 }],
    },
  ],
});
/** 把一个账号的画像与垃圾桶缓存预载进内存（应用里由启动预热完成）；哈希都带账号前缀 */
const seedAccount = async ({ kv, profile }, accountId, prefix) => {
  kv.set(`personal-fm:profile:v2:${accountId}`, profileOf(accountId, prefix));
  kv.set(`personal-fm:garbage:v1:${accountId}`, [
    { hash: `${prefix}-garbage`, mixSongId: 3, removedAt: BASE },
  ]);
  await profile.loadPersonalFmProfile(accountId);
  await profile.loadPersonalFmGarbage(accountId);
};
const switchAccount = (user, userid) => {
  user.info = { userid, token: `token-${userid}` };
  user.accountRevision++;
};

test('会话启动时画像、实时红心、播放历史、垃圾桶都交给构造器，且都来自当前账号', async () => {
  const { store, clientPlaylistCalls, kv, profile } = createFmStore({
    realProfile: true,
    // 插件自定义曲目没有酷狗 hash 语义，不进入 client_playlist
    history: [
      historyEntry('h1', 11),
      historyEntry('h2', 12),
      historyEntry('x1', 13, {
        song: { id: 'x1', hash: 'x1', mixSongId: 13, pluginSource: 'demo' },
      }),
    ],
    favorites: [favorite('f1', 21), { ...favorite('p1', 31), pluginSource: 'demo' }],
    favoritesLoaded: true,
    fetch: async () => fmResponse([]),
  });
  await seedAccount({ kv, profile }, '7', 'a7');

  await store.fetchPersonalFmSongs(login);

  assert.equal(clientPlaylistCalls.length, 1);
  const [options] = clientPlaylistCalls;
  assert.deepEqual(
    options.playlists.map((list) => [list.listid, list.isLiked, list.tracks.map((t) => t.hash)]),
    [
      [1, true, ['a7-liked']],
      [2, false, ['a7-plain']],
    ],
  );
  assert.deepEqual(
    options.likedTracks.map((track) => track.hash),
    ['f1'],
  );
  assert.deepEqual(
    options.history.map((track) => track.hash),
    ['h1', 'h2'],
  );
  assert.deepEqual(options.garbage, [{ hash: 'a7-garbage', mixSongId: 3, removedAt: BASE }]);
});

test('收藏未全量加载时不传实时红心，沿用画像缓存里的“我喜欢”', async () => {
  const { store, clientPlaylistCalls, kv, profile } = createFmStore({
    realProfile: true,
    favorites: [favorite('f1', 21)],
    favoritesLoaded: false,
    fetch: async () => fmResponse([]),
  });
  await seedAccount({ kv, profile }, '7', 'a7');

  await store.fetchPersonalFmSongs(login);

  const [options] = clientPlaylistCalls;
  assert.equal(options.likedTracks, undefined);
  assert.deepEqual(
    options.playlists.map((list) => [list.listid, list.isLiked]),
    [
      [1, true],
      [2, false],
    ],
  );
});

test('切换账号后再启动会话：新账号没有缓存时四个来源都是空的，不带上一个账号的数据', async () => {
  const history = [historyEntry('h7', 71)];
  const { store, user, clientPlaylistCalls, kv, profile } = createFmStore({
    realProfile: true,
    history,
    favorites: [favorite('f7', 7)],
    favoritesLoaded: true,
    fetch: async () => fmResponse([]),
  });
  await seedAccount({ kv, profile }, '7', 'a7');
  await store.fetchPersonalFmSongs(login);
  assert.deepEqual(
    clientPlaylistCalls[0].garbage.map((entry) => entry.hash),
    ['a7-garbage'],
  );

  // 切到账号 8：应用层此时已把收藏与播放历史换成新账号的，收藏尚未加载
  switchAccount(user, 8);
  history.length = 0;
  store.favorites = [];
  store.favoritesLoaded = false;
  await store.fetchPersonalFmSongs(login);

  const options = clientPlaylistCalls.at(-1);
  assert.deepEqual(options.playlists, []);
  assert.equal(options.likedTracks, undefined);
  assert.deepEqual(options.history, []);
  assert.deepEqual(options.garbage, []);
});

test('切换账号后再启动会话：四个来源都换成新账号自己的数据', async () => {
  const history = [historyEntry('h7', 71)];
  const { store, user, clientPlaylistCalls, kv, profile } = createFmStore({
    realProfile: true,
    history,
    favorites: [favorite('f7', 7)],
    favoritesLoaded: true,
    fetch: async () => fmResponse([]),
  });
  await seedAccount({ kv, profile }, '7', 'a7');
  await store.fetchPersonalFmSongs(login);

  switchAccount(user, 8);
  history.splice(0, history.length, historyEntry('h8', 81));
  store.favorites = [favorite('f8', 8)];
  await seedAccount({ kv, profile }, '8', 'a8');
  await store.fetchPersonalFmSongs(login);

  const options = clientPlaylistCalls.at(-1);
  assert.deepEqual(
    options.playlists.flatMap((list) => list.tracks.map((track) => track.hash)),
    ['a8-liked', 'a8-plain'],
  );
  assert.deepEqual(
    options.likedTracks.map((track) => track.hash),
    ['f8'],
  );
  assert.deepEqual(
    options.history.map((track) => track.hash),
    ['h8'],
  );
  assert.deepEqual(
    options.garbage.map((entry) => entry.hash),
    ['a8-garbage'],
  );
  assert.equal(JSON.stringify(options).includes('a7'), false, '不能残留上一个账号的数据');
});
