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

// shared/historyStats.ts 必须保持零运行时导入，空依赖表编译通过即验证
const historyStats = compile('../src/shared/historyStats.ts');
const embeddedMetadata = compile('../src/shared/embeddedMetadata.ts');
const searchHighlight = compile('../src/shared/searchHighlight.ts');
const historyLimits = compile('../src/renderer/utils/historyLimits.ts');
const userSession = compile('../src/renderer/utils/userSession.ts');
const logger = { debug() {}, info() {}, warn() {}, error() {} };

const fixture = JSON.parse(read('./fixtures/song-identity-cases.json'));

test('共享身份夹具：TS 端 songVersionId / catalogCompletionId / historyGroupKey 与夹具逐条一致', () => {
  assert.ok(Array.isArray(fixture.cases) && fixture.cases.length > 0);
  for (const item of fixture.cases) {
    const fallback = item.fallbackGroupId ?? fixture.fallbackGroupId;
    assert.equal(
      historyStats.songVersionId(item.song),
      item.songVersionId,
      `${item.name}：songVersionId 不一致`,
    );
    assert.equal(
      historyStats.catalogCompletionId(item.song),
      item.catalogCompletionId,
      `${item.name}：catalogCompletionId 不一致`,
    );
    assert.equal(
      historyStats.historyGroupKey(item.song, fallback),
      item.historyGroupKey,
      `${item.name}：historyGroupKey 不一致`,
    );
  }
});

test('positiveDecimalText 边界：非字符串/非正整数/科学计数法数字一律拒绝', () => {
  assert.equal(historyStats.positiveDecimalText('  000123  '), '123');
  assert.equal(historyStats.positiveDecimalText(42), '42');
  assert.equal(historyStats.positiveDecimalText('9007199254740993'), '9007199254740993');
  assert.equal(historyStats.positiveDecimalText('0'), '');
  assert.equal(historyStats.positiveDecimalText('000'), '');
  assert.equal(historyStats.positiveDecimalText(0), '');
  assert.equal(historyStats.positiveDecimalText(-5), '');
  assert.equal(historyStats.positiveDecimalText(1.5), '');
  assert.equal(historyStats.positiveDecimalText(Number.NaN), '');
  assert.equal(historyStats.positiveDecimalText(Number.POSITIVE_INFINITY), '');
  assert.equal(historyStats.positiveDecimalText(1e21), '');
  assert.equal(historyStats.positiveDecimalText('1e5'), '');
  assert.equal(historyStats.positiveDecimalText(true), '');
  assert.equal(historyStats.positiveDecimalText(null), '');
  assert.equal(historyStats.positiveDecimalText({}), '');
});

test('historyStore 内存去重键等于 historyGroupKey：同 resolveSongId 不同分组各自保留且重播只置顶本组', async (t) => {
  const catalogCase = fixture.cases.find((item) => item.historyGroupKey === 'catalog:555');
  const privateCase = fixture.cases.find((item) => item.historyGroupKey === 'audio:abcd1234');
  assert.ok(catalogCase && privateCase, '夹具必须包含 catalog:555 与 audio:abcd1234 用例');
  assert.equal(
    historyStats.resolveSongId(catalogCase.song),
    historyStats.resolveSongId(privateCase.song),
    '两用例 resolveSongId 相同，用于验证内存去重不再只看 resolveSongId',
  );

  let now = 1_760_000_000_000;
  let sequence = 0;
  t.mock.method(Date, 'now', () => now);
  const storage = {
    async adoptHistoryLegacy() {
      return { ok: true };
    },
    async getHistoryEntries() {
      return [];
    },
    async getHistoryListenTotal() {
      return { ok: true, listenedMs: 0 };
    },
    async recordHistoryPlay({ song, playedAt }) {
      sequence += 1;
      const historyKey = `row-${sequence}:${playedAt}`;
      const playCount = 1;
      return {
        song: { ...structuredClone(song), historyKey, lastPlayedAt: playedAt, playCount },
        lastPlayedAt: playedAt,
        playCount,
        listenedMs: 0,
        source: 0,
        historyKey,
      };
    },
  };
  globalThis.window = { electron: { storage } };
  t.after(() => {
    delete globalThis.window;
  });
  pinia.setActivePinia(pinia.createPinia());
  const historyModule = compile('../src/renderer/stores/historyStore.ts', {
    pinia,
    vue,
    '@/stores/user': {
      useUserStore: () => ({
        isLoggedIn: true,
        accountRevision: 0,
        info: { userid: '900001', token: 'token-900001' },
      }),
    },
    '@/utils/userSession': userSession,
    '@/utils/logger': logger,
    '@/services/songMetadata': { completeSongMetadata: async (songs) => songs },
    '@/utils/mappers/songMetadata': { needsSongMetadata: () => false },
    '@/utils/historyLimits': historyLimits,
    '../../shared/historyStats': historyStats,
    '../../shared/embeddedMetadata': embeddedMetadata,
    '../../shared/searchHighlight': searchHighlight,
  });
  const store = historyModule.useHistoryStore();
  await store.hydrate();

  const catalogSong = structuredClone(catalogCase.song);
  const privateSong = structuredClone(privateCase.song);
  await store.recordPlay(catalogSong, { source: 1 });
  now += 1_000;
  await store.recordPlay(privateSong, { source: 1 });
  assert.equal(store.entries.length, 2, '同 resolveSongId 不同分组在内存条目中各自保留');
  const groupsOf = () =>
    store.entries.map((entry) =>
      historyStats.historyGroupKey(entry.song, `local:${entry.historyKey}`),
    );
  assert.deepEqual(groupsOf(), ['audio:abcd1234', 'catalog:555']);

  // 重播曲库同号曲目：只更新 catalog:555 条目并走退场动画置顶，不生成重复条目、不顶掉私有源条目。
  now += 1_000;
  await store.recordPlay(catalogSong, { source: 1 });
  for (let attempt = 0; attempt < 200 && groupsOf()[0] !== 'catalog:555'; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(groupsOf(), ['catalog:555', 'audio:abcd1234']);
  assert.equal(store.entries.length, 2, '重播只更新本组条目，不新增重复条目');
});
