import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { helpers as playlistHelpers } from './helpers/personal-fm.mjs';

/**
 * personalFmProfile.ts 的 FM 垃圾桶：依赖 window.electron.storage 的 KV 与当前账号。
 * 这里用内存 KV 模拟渲染层环境；KV 往返带一次异步让步，贴近真实 IPC 的时序。
 */
function setup() {
  const kv = new Map();
  globalThis.window = {
    electron: {
      storage: {
        getKv: async (key) => {
          await new Promise(setImmediate);
          const value = kv.get(key);
          return value === undefined ? null : JSON.parse(value);
        },
        setKv: async (key, value) => {
          await new Promise(setImmediate);
          kv.set(key, JSON.stringify(value));
          return { ok: true };
        },
      },
    },
  };
  const user = { isLoggedIn: true, accountRevision: 0, info: { userid: 7, token: 'token' } };
  // personalFmClientPlaylist.ts 没有运行时依赖，直接编译真实源码（normalizeHash 由它导出）
  const clientPlaylistModule = { exports: {} };
  new Function(
    'require',
    'module',
    transformSync(
      readFileSync(
        new URL('../src/renderer/stores/playlist/personalFmClientPlaylist.ts', import.meta.url),
        'utf8',
      ),
      { loader: 'ts', format: 'cjs' },
    ).code,
  )(() => {
    throw new Error('unexpected require');
  }, clientPlaylistModule);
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
      '@/api/playlist': {},
      '@/utils/mappers/playlist': {},
      '@/utils/userSession': {
        captureUserSession: () => () => true,
        resolveAccountId: (target) => String(target.info.userid),
      },
      '@/stores/user': { useUserStore: () => user },
      '@/utils/logger': { warn: () => {} },
      './personalFmClientPlaylist': clientPlaylistModule.exports,
      './helpers': playlistHelpers,
    };
    assert.ok(id in dependencies, `unexpected dependency: ${id}`);
    return dependencies[id];
  }, module);
  const key = 'personal-fm:garbage:v1:7';
  const hashesOf = (items) => items.map((item) => item.hash).sort();
  return {
    profile: module.exports,
    key,
    hashesOf,
    stored: () => hashesOf(JSON.parse(kv.get(key) ?? '[]')),
    snapshot: () => hashesOf(module.exports.getPersonalFmGarbageSnapshot('7')),
  };
}

test('FM garbage: two concurrent removals are both kept in the snapshot and the KV', async () => {
  const f = setup();

  await Promise.all([
    f.profile.updatePersonalFmGarbage({ hash: 'AAA', mixSongId: 1 }, false),
    f.profile.updatePersonalFmGarbage({ hash: 'bbb', mixSongId: 2 }, false),
  ]);

  // 后写不能覆盖前写：内存快照（构造 client_playlist 时读取）与 KV 里都是两条
  assert.deepEqual(f.snapshot(), ['aaa', 'bbb']);
  assert.deepEqual(f.stored(), ['aaa', 'bbb']);
});

test('FM garbage: a concurrent add and remove against an existing entry keep both effects', async () => {
  const f = setup();
  await f.profile.updatePersonalFmGarbage({ hash: 'ccc', mixSongId: 3 }, false);
  assert.deepEqual(f.snapshot(), ['ccc']);

  // 同一 tick 并发：移除已有条目 + 加入新条目，两个结果都要保留
  await Promise.all([
    f.profile.updatePersonalFmGarbage({ hash: 'aaa', mixSongId: 1 }, false),
    f.profile.updatePersonalFmGarbage({ hash: 'ccc', mixSongId: 3 }, true),
  ]);

  assert.deepEqual(f.snapshot(), ['aaa']);
  assert.deepEqual(f.stored(), ['aaa']);
});
