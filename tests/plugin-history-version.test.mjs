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

const historyStats = compile('../src/shared/historyStats.ts');
// favorites.ts 现在运行时依赖 shared/historyStats 的 positiveDecimalText，不能再被 Node 直接 ESM 加载（无扩展名导入）
const { stampPluginSongs } = compile('../src/renderer/plugins/favorites.ts', {
  vue,
  '../../shared/historyStats': historyStats,
});
const embeddedMetadata = compile('../src/shared/embeddedMetadata.ts');
const searchHighlight = compile('../src/shared/searchHighlight.ts');
const historyLimits = compile('../src/renderer/utils/historyLimits.ts');
const userSession = compile('../src/renderer/utils/userSession.ts');
const cloudHistory = compile('../src/renderer/utils/cloudHistory.ts', {
  '../../shared/historyStats': historyStats,
});
const logger = { debug() {}, info() {}, warn() {}, error() {} };

const decimalText = (value) => {
  const text = String(value ?? '').trim();
  return /^\d+$/.test(text) && text.replace(/^0+/, '') ? text.replace(/^0+/, '') : '';
};

/** 与 lib.rs normalize_song_key / history_key_for_song / history_group_key 相同口径的内存 SQLite 桩 */
const createSqliteLikeStorage = (seedRows = [], options = {}) => {
  const rows = new Map();
  const removedBatches = [];
  const groupKeyQueries = [];
  let getHistoryEntriesCalls = 0;
  const songKeyOf = (song) => {
    const path = String(song.local_path || song.localPath || '').trim();
    if (path) return `path:${path}`;
    // 私有插件源（pluginSource / metadata.plugin_source）与本地文件不进 mx: 曲库版本主键。
    const catalog = historyStats.catalogCompletionId(song);
    if (catalog) return `mx:${catalog}`;
    if (song.hash) return `hash:${String(song.hash).trim().toLowerCase()}`;
    if (song.fileId) return `file:${song.fileId}`;
    return `id:${song.id ?? ''}`;
  };
  const historyKeyOf = (song, playedAt) => {
    const explicit = decimalText(song.song_id);
    const prefix =
      explicit ||
      String(song.mixSongId ?? '') ||
      String(song.fileId ?? '') ||
      String(song.id ?? '0');
    return `${prefix}:${playedAt}`;
  };
  const project = (row) => ({
    song: {
      ...structuredClone(row.song),
      historyKey: row.historyKey,
      lastPlayedAt: row.lastPlayedAt,
      playCount: row.playCount,
      listenedMs: row.listenedMs,
    },
    lastPlayedAt: row.lastPlayedAt,
    playCount: row.playCount,
    listenedMs: row.listenedMs,
    source: row.source,
    historyKey: row.historyKey,
  });
  for (const seed of seedRows) {
    rows.set(`${seed.accountId}|${seed.songKey}`, structuredClone(seed));
  }

  return {
    rows,
    removedBatches,
    groupKeyQueries,
    get getHistoryEntriesCalls() {
      return getHistoryEntriesCalls;
    },
    async adoptHistoryLegacy() {
      return { ok: true };
    },
    async getHistoryEntries({ accountId, offset = 0, limit = 1000 }) {
      getHistoryEntriesCalls += 1;
      return [...rows.values()]
        .filter((row) => row.accountId === accountId)
        .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
        .slice(offset, offset + limit)
        .map(project);
    },
    async getHistoryGroupKeys({ accountId, groups }) {
      groupKeyQueries.push({ accountId, groups: [...groups] });
      if (options.beforeGroupKeys) await options.beforeGroupKeys();
      const wanted = new Set(groups);
      return [...rows.values()]
        .filter((row) => row.accountId === accountId)
        .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
        .map((row) => ({
          group: cloudHistory.historyGroupKey(row.song, `local:${row.historyKey}`),
          historyKey: row.historyKey,
        }))
        .filter((item) => wanted.has(item.group));
    },
    async getHistoryListenTotal() {
      return { ok: true, listenedMs: 0 };
    },
    async recordHistoryPlay({ accountId, song, playedAt, source }) {
      const key = `${accountId}|${songKeyOf(song)}`;
      const old = rows.get(key);
      const next = {
        accountId,
        songKey: songKeyOf(song),
        song: structuredClone(song),
        lastPlayedAt: playedAt,
        playCount: (old?.playCount ?? 0) + 1,
        listenedMs: old?.listenedMs ?? 0,
        source: source || old?.source || 0,
        historyKey: historyKeyOf(song, playedAt),
      };
      rows.set(key, next);
      return project(next);
    },
    async addHistoryListenTime({ accountId, song, listenedMs }) {
      const row = rows.get(`${accountId}|${songKeyOf(song)}`);
      if (!row) return { ok: true, updated: 0, listenedMs: 0, totalListenedMs: 0 };
      row.listenedMs += listenedMs;
      return { ok: true, updated: 1, listenedMs: row.listenedMs, totalListenedMs: row.listenedMs };
    },
    async removeHistoryEntries({ accountId, historyKeys }) {
      const wanted = new Set(historyKeys);
      removedBatches.push([...historyKeys]);
      for (const [key, row] of rows) {
        if (row.accountId === accountId && wanted.has(row.historyKey)) rows.delete(key);
      }
      return { ok: true };
    },
    async clearHistory({ accountId }) {
      for (const [key, row] of rows) if (row.accountId === accountId) rows.delete(key);
      return { ok: true };
    },
  };
};

const waitFor = async (predicate, timeout = 2000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const setup = (t, { storage, cloudPages = [] }) => {
  const clockRef = { value: 1_760_000_001_000 };
  t.mock.method(Date, 'now', () => clockRef.value);

  pinia.setActivePinia(pinia.createPinia());
  const user = vue.reactive({
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: '900001', token: 'token-900001' },
  });
  globalThis.window = { electron: { storage } };
  t.after(() => {
    delete globalThis.window;
  });

  const historyModule = compile('../src/renderer/stores/historyStore.ts', {
    pinia,
    vue,
    '@/stores/user': { useUserStore: () => user },
    '@/utils/userSession': { resolveAccountId: userSession.resolveAccountId },
    '@/utils/logger': logger,
    '@/services/songMetadata': { completeSongMetadata: async (songs) => songs },
    '@/utils/mappers/songMetadata': { needsSongMetadata: () => false },
    '@/utils/historyLimits': historyLimits,
    '../../shared/historyStats': historyStats,
    '../../shared/embeddedMetadata': embeddedMetadata,
    '../../shared/searchHighlight': searchHighlight,
  });

  const removeCalls = [];
  const api = {
    getYouthPlayHistory: async () => {
      const page = cloudPages.length ? cloudPages[0] : { songs: [], bp: '', has_more: false };
      return {
        status: 1,
        error_code: 0,
        data: { userid: 900001, ...page, songs: page.songs ?? [] },
      };
    },
    getYouthListenRank: async () => ({ status: 1, data: { lists: [] } }),
    getYouthListenRankTotal: async () => ({ status: 1, data: {} }),
    removeYouthPlayHistory: async (ids, operatedAt) => {
      removeCalls.push({ ids: [...ids], operatedAt });
      return {
        status: 1,
        error_code: 0,
        data: { bp: 'ack', uploaded_mix_ids: [...ids] },
      };
    },
  };

  const onlineModule = compile('../src/renderer/stores/historyOnlineStore.ts', {
    pinia,
    vue,
    '@/api/user': api,
    '@/stores/user': { useUserStore: () => user },
    '@/utils/cloudHistory': cloudHistory,
    '@/utils/userSession': userSession,
  });
  const recentModule = compile('../src/renderer/stores/historyRecentStore.ts', {
    pinia,
    vue,
    '@/api/user': api,
    '@/stores/historyStore': { useHistoryStore: () => history },
    '@/stores/historyOnlineStore': { useHistoryOnlineStore: () => online },
    '@/stores/user': { useUserStore: () => user },
    '@/utils/cloudHistory': cloudHistory,
    '@/utils/userSession': userSession,
  });

  const history = historyModule.useHistoryStore();
  const online = onlineModule.useHistoryOnlineStore();
  const recent = recentModule.useHistoryRecentStore();
  return { clockRef, history, online, recent, removeCalls };
};

const cloudRow = (mxid, playedAtMs) => ({
  mxid: String(mxid),
  ot: Math.floor(playedAtMs / 1000),
  pc: 90,
  op: 1,
  info: { name: `云端${mxid}`, singername: '歌手', hash: 'h'.repeat(32), timelen: 200000 },
});

test('插件显式 song_id：按版本区分本地行、合并云端，删除按 group 精确命中且不强并真实升级前旧行', async (t) => {
  const HASH = 'abcdef0123456789abcdef0123456789';
  const HASH_UPPER = HASH.toUpperCase();
  const legacyHashGroup = `audio:${HASH}`;
  const cloudPlayedAt = 1_760_000_002_000;

  // 真实的升级前遗留行：c76ddf0d 之前不写入 song_id，mixSongId 为 0，使用 hash song_key，
  // 不会与新写入的 catalog:123 合并（用户已确认不做仅凭 id 的旧行强并，避免误并不同版本）。
  const storage = createSqliteLikeStorage([
    {
      accountId: '900001',
      songKey: `hash:${HASH}`,
      song: { id: `cloud:${HASH}`, mixSongId: 0, title: '升级前无版本旧行', hash: HASH },
      lastPlayedAt: 1_760_000_000_000,
      playCount: 1,
      listenedMs: 0,
      source: 0,
      historyKey: '0:1760000000000',
    },
  ]);
  const { clockRef, history, online, recent, removeCalls } = setup(t, {
    storage,
    cloudPages: [
      {
        songs: [cloudRow(123, cloudPlayedAt), cloudRow(789, cloudPlayedAt + 1000)],
        bp: '',
        has_more: false,
      },
    ],
  });
  await history.hydrate();

  // 插件传自定义字符串 id + 显式 song_id（MixSongID）+ hash，并在 plugin_data 放干扰编号。
  const rawA = {
    id: `kugou:${HASH}`,
    song_id: '123',
    songId: '999888',
    mixSongId: 0,
    title: '版本123',
    artist: '歌手',
    duration: 200,
    coverUrl: '',
    audioUrl: '',
    hash: HASH_UPPER,
    plugin_data: { song_id: '999' },
  };
  const [stampedA] = stampPluginSongs('music-plugin', [rawA]);
  assert.equal(stampedA.song_id, '123');
  assert.equal(stampedA.songId, '999888', '宿主 songId 原样保留，不被当作 MixSongID 转写');

  await history.recordPlay(stampedA, { source: 1 });
  clockRef.value += 2_000;
  const rawB = {
    ...rawA,
    id: `other:${HASH}`,
    song_id: '456',
    songId: '777666',
    title: '版本456',
    hash: HASH,
  };
  const [stampedB] = stampPluginSongs('music-plugin', [rawB]);
  assert.equal(stampedB.song_id, '456');
  await history.recordPlay(stampedB, { source: 1 });

  // 本地存储 3 行：真实旧行（hash: 主键、无 song_id）+ 新行 mx:123 + mx:456。
  await history.addListenTime(stampedA, 1_000);
  await history.addListenTime(stampedB, 2_000);
  const versionRows = [...storage.rows.values()];
  assert.equal(versionRows.length, 3);
  assert.equal(
    versionRows.filter((row) => row.songKey === 'mx:123').length,
    1,
    '真实旧行没有 song_id，不会被误当作同版本 mx:123 行',
  );
  assert.equal(versionRows.find((row) => row.songKey === 'mx:123')?.listenedMs, 1_000);
  assert.equal(
    versionRows.find((row) => row.songKey === 'mx:456')?.listenedMs,
    2_000,
    '实听时长只累加到对应版本行，不串到同 hash 另一版本',
  );

  // 拉取云端历史（云端只有 mxid=123 与 789）。
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  online.setCloudActive(false);
  assert.equal(online.cloud.records.length, 2);

  await history.hydrate();
  const mergedBefore = cloudHistory.mergeRecentHistory(history.entries, online.cloud.records);
  assert.equal(
    mergedBefore.length,
    4,
    '真实旧行单独成 audio:<hash> 组，不与 catalog:123 合并；另含 catalog:123、456、789',
  );
  assert.ok(mergedBefore.some((entry) => entry.group === legacyHashGroup));
  const target123 = mergedBefore.find((entry) => entry.group === 'catalog:123');
  assert.ok(target123);
  assert.equal(target123.song.playCount, 1, '本机最新行 playCount 不被云端 pc=90 覆盖');
  assert.ok(
    !target123.localKeys.includes('0:1760000000000'),
    '旧行 historyKey 不属于 catalog:123 组',
  );

  const readsBeforeRemove = storage.getHistoryEntriesCalls;
  await recent.removeMany([target123.group]);
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '');
  assert.deepEqual(removeCalls, [{ ids: [123], operatedAt: Math.floor(clockRef.value / 1000) }]);
  assert.equal(
    storage.getHistoryEntriesCalls,
    readsBeforeRemove,
    '删除走按分组定向查询，不再全量拉取历史 payload',
  );
  assert.equal(storage.groupKeyQueries.length, 1);
  assert.deepEqual(storage.groupKeyQueries[0].groups, ['catalog:123']);
  assert.equal(storage.removedBatches.length, 1);
  assert.deepEqual(storage.removedBatches[0], target123.localKeys);
  assert.ok(!storage.removedBatches[0].includes('0:1760000000000'), '旧行 historyKey 不被连带删除');

  // 存储里旧行与 456 行保留；hydrate 后旧行仍以独立分组存在。
  assert.ok(storage.rows.has(`900001|hash:${HASH}`), '真实旧行未被误删');
  assert.ok(!storage.rows.has('900001|mx:123'), '目标 mx:123 行已删除');
  await history.hydrate();
  const afterDeleteMerged = cloudHistory.mergeRecentHistory(history.entries, online.cloud.records);
  assert.ok(afterDeleteMerged.some((entry) => entry.group === legacyHashGroup));
  assert.ok(afterDeleteMerged.some((entry) => entry.group === 'catalog:456'));
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['789'],
  );

  // 删除旧行所在 audio: 分组只删本地，不向云端发送墓碑。
  const legacyGroupEntry = afterDeleteMerged.find((entry) => entry.group === legacyHashGroup);
  assert.equal(legacyGroupEntry.songId, 0);
  await recent.removeMany([legacyHashGroup]);
  assert.equal(removeCalls.length, 1, '删除无曲库版本号的旧行分组不发云端墓碑');
  assert.ok(!storage.rows.has(`900001|hash:${HASH}`));
});

test('私有插件源与曲库同号曲目 song_key 隔离，删除私有源分组绝不误删或墓碑化同号云端记录', async (t) => {
  const HASH_PRIVATE = '11111111111111111111111111111111';
  const HASH_CATALOG = '22222222222222222222222222222222';
  const storage = createSqliteLikeStorage();
  // 云端 mxid=321 的播放时间故意晚于本地私有源：宽松按 id 匹配会优先命中云端 catalog:321。
  const { clockRef, history, online, recent, removeCalls } = setup(t, {
    storage,
    cloudPages: [{ songs: [cloudRow(321, 1_760_000_099_000)], bp: '', has_more: false }],
  });
  await history.hydrate();

  const [privateTrack] = stampPluginSongs('music-plugin', [
    {
      id: 'fm-1',
      sourceId: 'fm-1',
      song_id: '321',
      songId: '888777',
      mixSongId: 0,
      title: '私有源曲目',
      artist: '私有歌手',
      duration: 180,
      coverUrl: '',
      audioUrl: '',
      hash: HASH_PRIVATE,
    },
  ]);
  assert.equal(privateTrack.pluginSource, 'music-plugin/fm-1');
  assert.equal(privateTrack.song_id, '321');

  // 先播同号曲库曲目，再播私有源：内存 entries 按历史分组键各自保留（catalog:321 与私有源分组互不顶掉），
  // SQLite 中两行因 song_key 不同也各自独立存在。
  await history.recordPlay(
    {
      id: '321',
      mixSongId: 321,
      song_id: '321',
      title: '曲库同号曲目',
      artist: '官方歌手',
      duration: 200,
      coverUrl: '',
      audioUrl: '',
      hash: HASH_CATALOG,
    },
    { source: 1 },
  );
  clockRef.value += 1_000;
  await history.recordPlay(privateTrack, { source: 1 });
  assert.equal(history.entries.length, 2, '私有源与同号曲库曲目在内存条目中并存');
  assert.ok(
    history.entries.some((entry) => entry.song.pluginSource === 'music-plugin/fm-1'),
    '私有源条目保留',
  );
  assert.ok(
    history.entries.some(
      (entry) => entry.song.pluginSource === undefined && entry.song.title === '曲库同号曲目',
    ),
    '同号曲库条目未被私有源顶掉',
  );

  const privateRow = [...storage.rows.values()].find(
    (row) => row.song.pluginSource === 'music-plugin/fm-1',
  );
  const catalogRow = [...storage.rows.values()].find((row) => row.song.pluginSource === undefined);
  assert.ok(privateRow && catalogRow, '私有源与曲库同号曲目各有独立存储行');
  assert.notEqual(
    privateRow.songKey,
    catalogRow.songKey,
    'song_key 不相同，不会互相覆盖 payload_json',
  );
  assert.notEqual(privateRow.songKey, 'mx:321', '私有源不进 mx: 曲库主键');
  assert.equal(privateRow.song.title, '私有源曲目');
  assert.equal(catalogRow.song.title, '曲库同号曲目');

  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  online.setCloudActive(false);

  const merged = cloudHistory.mergeRecentHistory(history.entries, online.cloud.records);
  const privateGroup = merged.find(
    (entry) => entry.hasLocal && entry.song?.pluginSource === 'music-plugin/fm-1',
  );
  assert.ok(privateGroup, '合并列表存在独立的私有源分组');
  assert.notEqual(privateGroup.group, 'catalog:321');
  assert.equal(privateGroup.songId, 0);
  assert.equal(historyStats.resolveSongId(privateGroup.song), '321');
  assert.equal(merged[0].group, 'catalog:321', '云端记录更新，catalog:321 排在私有源分组前面');

  const hasSongKey = (songKey) => [...storage.rows.values()].some((row) => row.songKey === songKey);

  // 传旧式 id（'321'）不会匹配任何分组，直接无事发生。
  await recent.removeMany(['321']);
  assert.equal(removeCalls.length, 0);
  assert.equal(storage.removedBatches.length, 0);
  assert.ok(hasSongKey(privateRow.songKey));

  // 传私有源分组 group：只删私有源本地行，不触碰 catalog:321 本地行、云端记录与云端墓碑。
  await recent.removeMany([privateGroup.group]);
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '');
  assert.equal(removeCalls.length, 0, '私有插件源绝不触发云端删除请求');
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['321'],
    '云端 mxid=321 未被移除',
  );
  assert.ok(!hasSongKey(privateRow.songKey), '私有源本地行已删除');
  assert.ok(hasSongKey(catalogRow.songKey), '同号曲库本地行保留');
  assert.equal(catalogRow.song.title, '曲库同号曲目');
});

test('私有源与曲库同号曲目的内存条目独立：重播只更新置顶曲库条目，实听时长互不串写', async (t) => {
  const HASH_PRIVATE = '33333333333333333333333333333333';
  const HASH_CATALOG = '44444444444444444444444444444444';
  const storage = createSqliteLikeStorage();
  const { clockRef, history } = setup(t, { storage });
  await history.hydrate();

  const [privateTrack] = stampPluginSongs('music-plugin', [
    {
      id: 'fm-2',
      sourceId: 'fm-2',
      song_id: '321',
      songId: '888777',
      mixSongId: 0,
      title: '私有源曲目',
      artist: '私有歌手',
      duration: 180,
      coverUrl: '',
      audioUrl: '',
      hash: HASH_PRIVATE,
    },
  ]);
  const catalogSong = {
    id: '321',
    mixSongId: 321,
    song_id: '321',
    title: '曲库同号曲目',
    artist: '官方歌手',
    duration: 200,
    coverUrl: '',
    audioUrl: '',
    hash: HASH_CATALOG,
  };

  await history.recordPlay(catalogSong, { source: 1 });
  clockRef.value += 1_000;
  await history.recordPlay(privateTrack, { source: 1 });
  assert.deepEqual(
    history.entries.map((entry) => entry.song.title),
    ['私有源曲目', '曲库同号曲目'],
  );

  // 同号曲目各加各的实听时长：按分组键命中各自内存条目。
  await history.addListenTime(catalogSong, 1_000);
  await history.addListenTime(privateTrack, 2_500);
  const findCatalog = () => history.entries.find((entry) => entry.song.pluginSource === undefined);
  const findPrivate = () =>
    history.entries.find((entry) => entry.song.pluginSource === 'music-plugin/fm-2');
  assert.equal(findCatalog()?.listenedMs, 1_000);
  assert.equal(findPrivate()?.listenedMs, 2_500);

  // 重播曲库曲目：退场动画后仅曲库条目置顶并累加播放次数，私有源条目保持原位与时长。
  clockRef.value += 1_000;
  await history.recordPlay(catalogSong, { source: 1 });
  await waitFor(
    () =>
      history.entries[0]?.song.title === '曲库同号曲目' &&
      history.entries[0]?.playCount === 2 &&
      history.entries.length === 2,
  );
  assert.equal(history.entries[0].song.pluginSource, undefined);
  assert.equal(history.entries[0].listenedMs, 1_000, '曲库条目实听时长独立累计');
  assert.equal(history.entries[1].song.title, '私有源曲目', '私有源条目未被曲库重播顶掉');
  assert.equal(history.entries[1].listenedMs, 2_500, '私有源条目实听时长未被串写');
  assert.equal(history.entries[1].playCount, 1);
});

test('removeMany 进入即置忙：定向查询等待期间第二次删除请求被忽略且不覆盖第一次', async (t) => {
  const HASH_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const HASH_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  let releaseQuery;
  let signalQueryStarted;
  const queryStarted = new Promise((resolve) => {
    signalQueryStarted = resolve;
  });
  const storage = createSqliteLikeStorage([], {
    beforeGroupKeys: async () => {
      signalQueryStarted();
      await new Promise((resolve) => {
        releaseQuery = resolve;
      });
    },
  });
  const { history, recent, removeCalls } = setup(t, {
    storage,
    cloudPages: [
      {
        songs: [cloudRow(123, 1_760_000_000_000), cloudRow(456, 1_760_000_000_000)],
        bp: '',
        has_more: false,
      },
    ],
  });
  await history.hydrate();
  await history.recordPlay(
    { id: '123', mixSongId: 123, hash: HASH_A, title: '曲库123' },
    { source: 1 },
  );
  await history.recordPlay(
    { id: '456', mixSongId: 456, hash: HASH_B, title: '曲库456' },
    { source: 1 },
  );

  const first = recent.removeMany(['catalog:123']);
  assert.equal(recent.deleting, true, 'buildTargets 异步等待前 deleting 已立即为 true');
  await queryStarted;

  await recent.removeMany(['catalog:456']);
  releaseQuery();
  await first;

  assert.equal(recent.deleting, false);
  assert.deepEqual(
    removeCalls.map((call) => call.ids),
    [[123]],
    '第二次调用未删除 456，也未覆盖第一次目标',
  );
  assert.equal(storage.groupKeyQueries.length, 1, '第二次调用未发起新的分组查询');
  assert.deepEqual(
    [...storage.rows.values()].map((row) => row.song.mixSongId),
    [456],
  );
});
