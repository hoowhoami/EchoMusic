import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as pinia from 'pinia';
import * as vue from 'vue';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const compile = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(read(path), { loader: 'ts', format: 'cjs' }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name} for ${path}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const resolveAccountId = (user) => String(user.info?.userid ?? user.info?.userId ?? 0);
const historyStats = compile('../src/shared/historyStats.ts');
const embeddedMetadata = compile('../src/shared/embeddedMetadata.ts');
const searchHighlight = compile('../src/shared/searchHighlight.ts');
const historyLimits = compile('../src/renderer/utils/historyLimits.ts');

const loadHistoryStore = (user) =>
  compile('../src/renderer/stores/historyStore.ts', {
    pinia,
    vue,
    '@/stores/user': { useUserStore: () => user },
    '@/utils/userSession': { resolveAccountId },
    '@/utils/logger': logger,
    '@/services/songMetadata': { completeSongMetadata: async (songs) => songs },
    '@/utils/mappers/songMetadata': { needsSongMetadata: () => false },
    '@/utils/historyLimits': historyLimits,
    '../../shared/historyStats': historyStats,
    '../../shared/embeddedMetadata': embeddedMetadata,
    '../../shared/searchHighlight': searchHighlight,
  });

const entry = (id) => ({
  song: { id: String(id), mixSongId: id, name: `Song ${id}` },
  lastPlayedAt: 1,
  playCount: 1,
  listenedMs: 0,
  historyKey: `${id}:1`,
});

const createStorage = ({ entriesByAccount = {}, totalsByAccount = {} } = {}) => {
  const calls = [];
  return {
    calls,
    async adoptHistoryLegacy(payload) {
      calls.push(['adopt', payload]);
      return { ok: true };
    },
    async getHistoryEntries(payload) {
      calls.push(['entries', payload]);
      return entriesByAccount[payload.accountId] ?? [];
    },
    async getHistoryListenTotal(payload) {
      calls.push(['total', payload]);
      return { ok: true, listenedMs: totalsByAccount[payload.accountId] ?? 0 };
    },
    async recordHistoryPlay(payload) {
      calls.push(['record', payload]);
      return {
        song: payload.song,
        lastPlayedAt: payload.playedAt,
        playCount: 1,
        historyKey: `${payload.song.id}:${payload.playedAt}`,
        listenedMs: 0,
        source: payload.source ?? 0,
      };
    },
    async addHistoryListenTime(payload) {
      calls.push(['listen', payload]);
      return {
        ok: true,
        updated: 1,
        listenedMs: payload.listenedMs,
        totalListenedMs: payload.listenedMs,
      };
    },
    async removeHistoryEntries(payload) {
      calls.push(['remove', payload]);
      return { ok: true };
    },
    async clearHistory(payload) {
      calls.push(['clear', payload]);
      return { ok: true };
    },
  };
};

const setup = (storage, user) => {
  globalThis.window = { electron: { storage } };
  const module = loadHistoryStore(user);
  pinia.setActivePinia(pinia.createPinia());
  return module.useHistoryStore();
};

const userSession = (userid, revision) => ({
  isLoggedIn: userid !== 0,
  accountRevision: revision,
  info: userid === 0 ? null : { userid, token: `token-${userid}` },
});

test('history store reloads per account, clears the previous view and adopts legacy once', async () => {
  const user = vue.reactive(userSession(101, 1));
  const storage = createStorage({
    entriesByAccount: { 101: [entry(1)], 202: [entry(2)] },
    totalsByAccount: { 101: 1_200, 202: 3_400 },
  });
  const store = setup(storage, user);

  await store.hydrate();
  assert.deepEqual(
    store.entries.map((item) => item.song.id),
    ['1'],
  );
  assert.equal(store.listenedTotalMs, 1_200);
  // 先接管升级前的未归属数据，再读取当前账号
  assert.equal(storage.calls[0][0], 'adopt');
  assert.deepEqual(storage.calls[0][1], { accountId: '101' });

  Object.assign(user, userSession(202, 2));
  await store.hydrate();
  assert.deepEqual(
    store.entries.map((item) => item.song.id),
    ['2'],
  );
  assert.equal(store.listenedTotalMs, 3_400);

  // 退出登录切到匿名账号：看不到任何登录账号的数据
  Object.assign(user, userSession(0, 3));
  await store.hydrate();
  assert.deepEqual(store.entries, []);
  assert.equal(store.listenedTotalMs, 0);
});

test('history writes and removals carry the current account id', async () => {
  const user = vue.reactive(userSession(101, 1));
  const storage = createStorage({ entriesByAccount: { 101: [] }, totalsByAccount: { 101: 0 } });
  const store = setup(storage, user);
  await store.hydrate();

  await store.recordPlay({ id: '7', mixSongId: 7, name: 'Song 7' });
  await store.addListenTime({ id: '7', mixSongId: 7, name: 'Song 7' }, 500);
  store.removeEntries(['7:1']);
  store.clear();

  const record = storage.calls.find(([type]) => type === 'record')?.[1];
  const listen = storage.calls.find(([type]) => type === 'listen')?.[1];
  const remove = storage.calls.find(([type]) => type === 'remove')?.[1];
  const clear = storage.calls.find(([type]) => type === 'clear')?.[1];
  assert.equal(record?.accountId, '101');
  assert.equal(listen?.accountId, '101');
  assert.deepEqual(remove, { accountId: '101', historyKeys: ['7:1'] });
  assert.deepEqual(clear, { accountId: '101' });

  // 切号后写入必须落到新账号
  Object.assign(user, userSession(202, 2));
  await store.hydrate();
  await store.recordPlay({ id: '8', mixSongId: 8, name: 'Song 8' });
  const nextRecord = storage.calls.filter(([type]) => type === 'record')[1];
  assert.equal(nextRecord[1].accountId, '202');
});

test('first hydrate in flight when switching accounts never exposes the old account data', async () => {
  const user = vue.reactive(userSession(101, 1));
  const storage = createStorage({
    entriesByAccount: { 101: [entry(1)], 202: [entry(2)] },
    totalsByAccount: { 101: 1_200, 202: 3_400 },
  });
  // 让两个账号的条目读取各自等到测试放行，模拟“在途加载期间切号”
  const gates = new Map();
  const readEntries = storage.getHistoryEntries;
  storage.getHistoryEntries = async (payload) => {
    await new Promise((resolve) => gates.set(payload.accountId, resolve));
    return readEntries(payload);
  };
  const store = setup(storage, user);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  const firstLoad = store.hydrate();
  await tick();
  assert.equal(typeof gates.get('101'), 'function');

  Object.assign(user, userSession(202, 2));
  const secondLoad = store.hydrate();
  gates.get('101')?.();
  await tick();
  // 旧账号的加载结果必须被丢弃，不能在新账号加载完成前短暂展示
  assert.deepEqual(store.entries, []);

  gates.get('202')?.();
  await Promise.all([firstLoad, secondLoad]);
  assert.deepEqual(
    store.entries.map((item) => item.song.id),
    ['2'],
  );
  assert.equal(store.listenedTotalMs, 3_400);
});

test('recordPlay forwards the playback source bit and keeps it on the local entry', async () => {
  const user = vue.reactive(userSession(101, 1));
  const storage = createStorage({ entriesByAccount: { 101: [] }, totalsByAccount: { 101: 0 } });
  const store = setup(storage, user);
  await store.hydrate();

  await store.recordPlay({ id: '9', mixSongId: 9, name: 'Song 9' }, { source: 128 });

  const record = storage.calls.find(([type]) => type === 'record')?.[1];
  assert.equal(record?.source, 128);
  assert.equal(store.entries[0]?.source, 128);
});
