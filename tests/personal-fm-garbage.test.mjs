import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFmStore } from './helpers/personal-fm.mjs';

// 本地 FM 垃圾桶是官方 client_playlist 的 A=5 来源。播放器的「不喜欢」走
// dislikePersonalFm → reportFmAdvance('garbage') → reportPersonalFmAdvance，
// 所以记录必须落在这条真实路径上，用真实模块验证而不是桩。

// 垃圾桶是“先内存、后异步落 KV”，用例按条件等待而不是依赖固定的 tick 时序
const waitFor = async (predicate) => {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), '等待条件在 1 秒内成立');
};
const fmResponse = (list) => ({ status: 1, data: { list } });

const dislike = (store, occurrence = 'req:0:a') => {
  const current = store.playbackQueues[0].songs[0];
  return store.reportPersonalFmAdvance(occurrence, {
    track: current,
    playtime: 0,
    action: 'garbage',
    isOverplay: false,
  });
};

test('dislike 经 reportPersonalFmAdvance(garbage) 写入本地 FM 垃圾桶并落 KV', async () => {
  const { store, profile, kv } = createFmStore({ realProfile: true });

  await dislike(store);
  await waitFor(() => kv.has('personal-fm:garbage:v1:7'));

  const garbage = profile.getPersonalFmGarbageSnapshot('7');
  assert.deepEqual(
    garbage.map((item) => item.hash),
    ['a'],
  );
  assert.ok(garbage[0].removedAt > 0);
  assert.deepEqual([...kv.keys()], ['personal-fm:garbage:v1:7']);
});

test('下一次 FM 会话启动上传的 client_playlist 带上垃圾桶条目（A=5）', async () => {
  const { store, requests, profile } = createFmStore({
    realProfile: true,
    realClientPlaylist: true,
    fetch: async () => fmResponse([{ id: 'x', hash: 'x', name: 'x', duration: 100 }]),
  });

  await dislike(store);
  await waitFor(() => profile.getPersonalFmGarbageSnapshot('7').length === 1);
  await store.fetchPersonalFmSongs({ action: 'login', mode: 'normal', song_pool_id: 0 });

  const uploaded = requests.at(-1).client_playlist;
  assert.deepEqual(
    uploaded.map((item) => [item.A, item.h]),
    [[5, 'a']],
  );
});

test('普通播放入口不写垃圾桶', async () => {
  const { store, profile, requests } = createFmStore({ realProfile: true });
  const current = store.playbackQueues[0].songs[0];

  await store.reportPersonalFmAdvance('req:0:a', {
    track: current,
    playtime: 10,
    action: 'play',
    isOverplay: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(requests[0].action, 'play');
  assert.deepEqual(profile.getPersonalFmGarbageSnapshot('7'), []);
});
