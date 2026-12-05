import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
// “我喜欢”的名称兜底复用收藏 store 的 findLikedPlaylist，画像因此依赖真实的 playlist/helpers
import { helpers as playlistHelpers } from './helpers/personal-fm.mjs';

/**
 * personalFmProfile.ts 依赖 window.electron.storage 的 KV 与用户会话。
 * 这里用最小的内存 KV + 固定账号模拟渲染层环境。
 */
const kv = new Map();
globalThis.window = {
  electron: {
    storage: {
      getKv: async (key) => {
        const value = kv.get(key);
        return value === undefined ? null : JSON.parse(value);
      },
      setKv: async (key, value) => {
        kv.set(key, JSON.stringify(value));
        return { ok: true };
      },
    },
  },
};

const user = { isLoggedIn: true, accountRevision: 0, info: { userid: 42, token: 'token' } };
const playlists = [
  { listid: 2, name: '我喜欢', is_def: 2, count: 302, update_time: 100, source: 1 },
  { listid: 6, name: '收藏歌单', count: 2, update_time: 200, source: 1 },
  { listid: 9, name: '每日歌曲推荐 2026-12-05', count: 1, update_time: 300, source: 1 },
  { listid: 10, name: '收藏的专辑', count: 1, update_time: 400, source: 2 },
];

const trackPage = (listid, page) => {
  if (listid === 2 && page === 1) {
    return Array.from({ length: 300 }, (_, index) => ({
      hash: `LIKED${index}`,
      mixsongid: 1000 + index,
      collecttime: 1514736000 + index,
    }));
  }
  if (listid === 2 && page === 2) {
    return [
      { hash: 'LIKED300', mixsongid: 1300, collecttime: 1514736300 },
      { hash: 'LIKED301', mixsongid: 1301, collecttime: 1514736301 },
    ];
  }
  if (listid === 6 && page === 1) {
    return [
      { hash: 'AAA', mixsongid: 1, collecttime: 1514736000 },
      { hash: 'BBB', mixsongid: 2, collecttime: 1514736000 },
    ];
  }
  return [];
};

const calls = { playlists: [], tracks: [] };
const api = {
  getUserPlaylists: async (page, pagesize) => {
    calls.playlists.push({ page, pagesize });
    const info = page === 1 ? playlists : [];
    return { status: 1, data: { info } };
  },
  getPlaylistTracksNew: async (listid, page, pagesize) => {
    calls.tracks.push({ listid, page, pagesize });
    const info = trackPage(listid, page);
    const count = listid === 2 ? 302 : 2;
    return { status: 1, data: { info, count } };
  },
};

const mappers = {
  mapPlaylistMeta: (item) => ({
    listid: Number(item.listid),
    name: String(item.name),
    count: Number(item.count),
    updateTime: Number(item.update_time),
    source: Number(item.source ?? 1),
  }),
  parsePlaylistTracks: (response) => ({
    songs: (response?.data?.info ?? []).map((item) => ({
      hash: item.hash,
      mixSongId: item.mixsongid,
      collectTime: item.collecttime,
    })),
    filteredCount: 0,
  }),
};

const session = {
  captureUserSession: () => () => true,
  resolveAccountId: (target) => String(target.info.userid),
};

/** personalFmClientPlaylist.ts 没有运行时依赖，直接编译真实源码 */
const clientPlaylistModule = (() => {
  const code = transformSync(
    readFileSync(
      new URL('../src/renderer/stores/playlist/personalFmClientPlaylist.ts', import.meta.url),
      'utf8',
    ),
    { loader: 'ts', format: 'cjs' },
  ).code;
  const module = { exports: {} };
  new Function('require', 'module', code)(() => {
    throw new Error('unexpected require');
  }, module);
  return module.exports;
})();

function loadProfileModule() {
  const code = transformSync(
    readFileSync(
      new URL('../src/renderer/stores/playlist/personalFmProfile.ts', import.meta.url),
      'utf8',
    ),
    { loader: 'ts', format: 'cjs' },
  ).code;
  const module = { exports: {} };
  new Function('require', 'module', code)((id) => {
    const dependencies = {
      '@/api/playlist': api,
      '@/utils/mappers/playlist': mappers,
      '@/utils/userSession': session,
      '@/stores/user': { useUserStore: () => user },
      '@/utils/logger': { warn: () => {} },
      './personalFmClientPlaylist': clientPlaylistModule,
      './helpers': playlistHelpers,
    };
    assert.ok(id in dependencies, `unexpected dependency: ${id}`);
    return dependencies[id];
  }, module);
  return module.exports;
}

const profileModule = loadProfileModule();

const cache = await profileModule.refreshPersonalFmProfile('42');
assert.ok(cache, 'profile cache');
assert.equal(cache.accountId, '42');
// “每日歌曲推荐”和收藏专辑被排除
assert.deepEqual(
  cache.playlists.map((item) => [item.listid, item.isLiked, item.tracks.length]),
  [
    [6, false, 2],
    [2, true, 302],
  ],
);
assert.equal(cache.playlists[1].tracks[0].hash, 'liked0');
assert.equal(cache.playlists[1].tracks[0].mixSongId, 1000);
assert.equal(cache.playlists[1].tracks[0].collectTime, 1514736000);
// 分页：302 首需要 page 1（300 首）+ page 2（2 首）
assert.deepEqual(
  calls.tracks.filter((call) => call.listid === 2).map((call) => call.page),
  [1, 2],
);
assert.deepEqual(calls.playlists[0], { page: 1, pagesize: 200 });
// 缓存已落 KV
assert.ok(kv.has('personal-fm:profile:v2:42'));

// 第二个渲染进程（模块实例）从 KV 读取同一份缓存
const secondModule = loadProfileModule();
const fromKv = await secondModule.loadPersonalFmProfile('42');
assert.ok(fromKv);
assert.deepEqual(
  fromKv.playlists.map((item) => item.listid),
  [6, 2],
);
assert.deepEqual(
  secondModule.getPersonalFmCollectPlaylists(fromKv).map((item) => [item.listid, item.isLiked]),
  [
    [6, false],
    [2, true],
  ],
);

// 垃圾桶：写入、读取、移除
await profileModule.updatePersonalFmGarbage({ hash: 'ABC', mixSongId: 9 }, false);
const garbage = profileModule.getPersonalFmGarbageSnapshot('42');
assert.equal(garbage.length, 1);
assert.equal(garbage[0].hash, 'abc');
assert.equal(garbage[0].mixSongId, 9);
assert.ok(garbage[0].removedAt > 0);
await profileModule.updatePersonalFmGarbage({ hash: 'abc' }, true);
assert.deepEqual(profileModule.getPersonalFmGarbageSnapshot('42'), []);

// 垃圾桶上限 100 条
for (let index = 0; index < 105; index += 1) {
  await profileModule.updatePersonalFmGarbage({ hash: `G${index}`, mixSongId: index + 1 }, false);
}
assert.equal(profileModule.getPersonalFmGarbageSnapshot('42').length, 100);
assert.equal(profileModule.getPersonalFmGarbageSnapshot('42')[0].hash, 'g104');

console.log('personal fm profile ok');
