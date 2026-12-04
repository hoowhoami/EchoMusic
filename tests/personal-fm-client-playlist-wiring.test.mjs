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
