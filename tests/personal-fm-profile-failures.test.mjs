import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { helpers as playlistHelpers } from './helpers/personal-fm.mjs';

/**
 * 画像刷新的失败路径：拉取失败不能被当成“账号没有歌单”，以新鲜缓存的形式覆盖掉可用的旧缓存。
 * 用真实的 personalFmProfile 模块，API 桩可以按需注入故障。
 */

const PROFILE_PATH = '../src/renderer/stores/playlist/personalFmProfile.ts';

function compile(path, dependencies = {}) {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', code)((id) => {
    assert.ok(id in dependencies, `unexpected dependency: ${id}`);
    return dependencies[id];
  }, module);
  return module.exports;
}

function setup() {
  // 模拟 IPC 的结构化克隆语义
  const kv = new Map();
  globalThis.window = {
    electron: {
      storage: {
        getKv: async (key) => (kv.has(key) ? structuredClone(kv.get(key)) : null),
        setKv: async (key, value) => {
          kv.set(key, structuredClone(value));
          return { ok: true };
        },
      },
    },
  };
  const warnings = [];
  const fault = { listResponse: null, failTracksFor: new Set(), errorTracksFor: new Set() };
  // 每次成功刷新递增，用来区分“重新拉到的新成员”和“沿用旧缓存的成员”
  const state = { revision: 0 };
  const playlists = [
    { listid: 2, name: '我喜欢', is_def: 2, count: 1, update_time: 100, source: 1 },
    { listid: 6, name: '常听', count: 1, update_time: 200, source: 1 },
  ];
  const api = {
    getUserPlaylists: async () => fault.listResponse ?? { status: 1, data: { info: playlists } },
    getPlaylistTracksNew: async (listid) => {
      if (fault.failTracksFor.has(listid)) throw new Error('模拟：限流 / 超时');
      if (fault.errorTracksFor.has(listid)) return { status: 0, error_code: 500 };
      return {
        status: 1,
        data: {
          info: [
            {
              hash: `H${state.revision}-${listid}`,
              mixsongid: listid,
              collecttime: 1514736000,
            },
          ],
          count: 1,
        },
      };
    },
  };
  const profile = compile(PROFILE_PATH, {
    '@/api/playlist': api,
    '@/utils/mappers/playlist': {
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
    },
    '@/utils/userSession': {
      captureUserSession: () => () => true,
      resolveAccountId: (user) => String(user.info.userid),
    },
    '@/stores/user': {
      useUserStore: () => ({
        isLoggedIn: true,
        accountRevision: 0,
        info: { userid: 42, token: 't' },
      }),
    },
    '@/utils/logger': { warn: (...args) => warnings.push(args) },
    './personalFmClientPlaylist': compile(
      '../src/renderer/stores/playlist/personalFmClientPlaylist.ts',
    ),
    './helpers': playlistHelpers,
  });
  return { profile, kv, warnings, fault, state };
}

const CACHE_KEY = 'personal-fm:profile:v2:42';
const snapshotOf = (profile) =>
  profile.playlists.map((playlist) => [
    playlist.listid,
    playlist.tracks.map((track) => track.hash),
  ]);
/** 先成功刷新一次，得到一份可用的旧缓存，再注入故障 */
const refreshHealthy = async (context) => {
  const cache = await context.profile.refreshPersonalFmProfile('42');
  assert.deepEqual(snapshotOf(cache), [
    [6, [`h${context.state.revision}-6`]],
    [2, [`h${context.state.revision}-2`]],
  ]);
  return cache;
};

test('歌单列表接口报错时保留旧缓存，不把空画像写成新鲜缓存', async () => {
  const context = setup();
  const healthy = await refreshHealthy(context);
  const kvBefore = context.kv.get(CACHE_KEY);
  const warningsBefore = context.warnings.length;

  context.fault.listResponse = { status: 0, error_code: 500 };
  const result = await context.profile.refreshPersonalFmProfile('42');

  assert.equal(result, healthy, '刷新失败应返回原来的缓存对象');
  assert.deepEqual(context.kv.get(CACHE_KEY), kvBefore, 'KV 里的缓存不应被改写');
  assert.ok(context.warnings.length > warningsBefore, '失败必须留下日志');
});

test('单个歌单成员拉取失败时沿用旧缓存里该歌单的成员，其余歌单照常更新', async () => {
  const context = setup();
  await refreshHealthy(context);
  // 第二次刷新：歌单 6 的接口失败，歌单 2 应拿到新成员，歌单 6 应保住上一次的成员
  context.state.revision = 1;
  context.fault.failTracksFor.add(6);

  const result = await context.profile.refreshPersonalFmProfile('42');

  assert.ok(result, '部分失败不应丢掉整份画像');
  assert.deepEqual(snapshotOf(result), [
    [6, ['h0-6']],
    [2, ['h1-2']],
  ]);
  assert.deepEqual(
    snapshotOf(JSON.parse(JSON.stringify(context.kv.get(CACHE_KEY)))),
    snapshotOf(result),
    '落 KV 的内容应与返回值一致',
  );
  assert.ok(context.warnings.length > 0, '单歌单失败必须留下日志');
});

test('歌单成员接口全部失败时保留旧缓存，不固化残缺画像', async () => {
  const context = setup();
  const healthy = await refreshHealthy(context);
  const kvBefore = context.kv.get(CACHE_KEY);

  context.fault.failTracksFor.add(2).add(6);
  const result = await context.profile.refreshPersonalFmProfile('42');

  assert.equal(result, healthy, '全部失败应返回原来的缓存对象');
  assert.deepEqual(context.kv.get(CACHE_KEY), kvBefore, 'KV 里的缓存不应被改写');
  assert.ok(context.warnings.length > 0, '全部失败必须留下日志');
});

test('歌单成员接口返回错误状态（而非抛错）同样视为失败', async () => {
  const context = setup();
  const healthy = await refreshHealthy(context);
  const kvBefore = context.kv.get(CACHE_KEY);

  context.fault.errorTracksFor.add(2).add(6);
  const result = await context.profile.refreshPersonalFmProfile('42');

  assert.equal(result, healthy, '接口报错状态应返回原来的缓存对象');
  assert.deepEqual(context.kv.get(CACHE_KEY), kvBefore, 'KV 里的缓存不应被改写');
});

test('没有旧缓存且列表接口报错时不写入空画像，后续刷新可以正常补上', async () => {
  const context = setup();

  context.fault.listResponse = { status: 0, error_code: 500 };
  const failed = await context.profile.refreshPersonalFmProfile('42');
  assert.equal(failed, null, '没有旧缓存时返回 null');
  assert.equal(context.kv.has(CACHE_KEY), false, '不应把空画像写进 KV');

  context.fault.listResponse = null;
  const recovered = await context.profile.refreshPersonalFmProfile('42');
  assert.deepEqual(snapshotOf(recovered), [
    [6, ['h0-6']],
    [2, ['h0-2']],
  ]);
});
