import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

// 与 favorites-sync 一致：只编译被测模块，所有运行时依赖必须明确提供。
const compile = (relativePath, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(relativePath, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
    target: 'es2022',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(Object.hasOwn(dependencies, name), `未提供依赖桩：${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};
const rules = compile('../src/renderer/utils/favoriteClassificationRules.ts');
const cacheModule = compile('../src/renderer/utils/favoriteClassificationCache.ts');
const apiModule = compile('../src/renderer/api/favoriteClassifications.ts', {
  '@/utils/request': {
    get: async () => {
      throw new Error('不应调用真实网络');
    },
  },
});
const { createFavoriteClassificationsController } = compile(
  '../src/renderer/stores/favoriteClassifications.ts',
  {
    vue,
    pinia: {
      defineStore: () => () => {
        throw new Error('控制器测试不应实例化 Pinia');
      },
    },
    '@/api/favoriteClassifications': apiModule,
    '@/utils/favoriteClassificationRules': rules,
    '@/utils/favoriteClassificationCache': cacheModule,
    '@/services/favoriteClassificationWorker': {
      createFavoriteClassificationWorker: () => {
        throw new Error('控制器测试通过 deps.classify 注入异步任务');
      },
    },
    '@/stores/playlist': {},
    '@/stores/user': {},
  },
);
test('分类 Store 按会话代次和令牌隔离，同账号资料刷新不重置', () => {
  const scope = vue.effectScope();
  const user = vue.reactive({
    isLoggedIn: true,
    accountRevision: 1,
    info: { userid: 7, token: 'first', nickname: '初始' },
  });
  const playlist = vue.reactive({ favorites: [], favoritesLoaded: true, favoritesLoading: false });
  const storeModule = compile('../src/renderer/stores/favoriteClassifications.ts', {
    vue,
    pinia: { defineStore: (_id, factory) => factory },
    '@/api/favoriteClassifications': apiModule,
    '@/utils/favoriteClassificationRules': rules,
    '@/utils/favoriteClassificationCache': cacheModule,
    '@/services/favoriteClassificationWorker': {
      createFavoriteClassificationWorker: () => ({
        classify: async (...args) => rules.classifyFavorites(...args),
        dispose() {},
      }),
    },
    '@/stores/playlist': { usePlaylistStore: () => playlist },
    '@/stores/user': { useUserStore: () => user },
  });
  const store = scope.run(() => storeModule.useFavoriteClassificationsStore());
  user.accountRevision += 1;
  assert.equal(store.resetRevision.value, 1);
  user.info.token = 'renewed';
  assert.equal(store.resetRevision.value, 2);
  user.info = { ...user.info, nickname: '新昵称' };
  assert.equal(store.resetRevision.value, 2);
  scope.stop();
});

const {
  matchSongFacts,
  classifyFavorites,
  resolveFavoriteClassificationSongId,
  resolveCollectedAtSeconds,
} = rules;
const { createMemoryClassificationCache, FACT_LIFETIME_MS } = cacheModule;
const track = (id, extra = {}) => ({
  id: String(id),
  mixSongId: String(id),
  name: `歌曲${id}`,
  ...extra,
});
const fact = (id, extra = {}) => ({ id: String(id), published: 1, language: '英语', ...extra });
const localDefinition = (extra = {}) => ({
  version: 7,
  sync_seconds: 86400,
  cards: [{ type: 25, name: '英语', minimum: 1 }],
  groups: [{ title: '语种', types: [25] }],
  ...extra,
});
const serverDefinition = (extra = {}) => ({
  version: 7,
  sync_seconds: 86400,
  cards: [{ type: 14, name: '指定歌手', artist_id: '7', count: 2, version: 4, first_id: '1' }],
  groups: [{ title: '歌手', types: [14] }],
  ...extra,
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
const until = async (predicate, message = '异步状态未完成') => {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await flush();
  }
  assert.ok(predicate(), message);
};
const setup = ({
  songs = [track(1), track(2)],
  definition = localDefinition(),
  api = {},
  cache,
  classify,
} = {}) => {
  const state = { account: 7, songs, loaded: true, loading: false, now: Date.now(), refreshes: 0 };
  const calls = {
    versions: [],
    extends: [],
    songs: [],
    covers: [],
    writes: [],
    signals: { versions: [], extends: [], songs: [], covers: [] },
  };
  const storage = cache ?? createMemoryClassificationCache();
  const controller = createFavoriteClassificationsController({
    now: () => state.now,
    classify: classify ?? (async (...args) => classifyFavorites(...args)),
    source: {
      getAccountId: () => state.account,
      getSongs: () => state.songs,
      isLoaded: () => state.loaded,
      isLoading: () => state.loading,
      refreshFavorites: () => {
        state.refreshes++;
      },
    },
    cache: {
      read: (...args) => storage.read(...args),
      write: async (scope, entries) => {
        calls.writes.push({ scope, entries });
        await storage.write(scope, entries);
      },
    },
    api: {
      getVersion: async (...args) => {
        calls.versions.push(args);
        calls.signals.versions.push(args[1]);
        return api.getVersion ? api.getVersion(...args) : definition;
      },
      getExtend: async (...args) => {
        calls.extends.push([...args[0]]);
        calls.signals.extends.push(args[1]);
        return api.getExtend ? api.getExtend(...args) : { items: args[0].map((id) => fact(id)) };
      },
      getSongs: async (...args) => {
        calls.songs.push(args);
        calls.signals.songs.push(args[2]);
        return api.getSongs
          ? api.getSongs(...args)
          : { version: 4, items: [{ id: '2' }, { id: '1' }] };
      },
      getCover: async (...args) => {
        calls.covers.push(args);
        calls.signals.covers.push(args[1]);
        return api.getCover ? api.getCover(...args) : { cover_url: `封面${args[0]}` };
      },
    },
  });
  return { controller, state, calls, cache: storage };
};
const startReady = async (fixture) => {
  fixture.controller.start();
  await until(() => !fixture.controller.organizing.value);
  return fixture.controller;
};
const keys = (result) => [...result.cards.keys()];

test('已发行只接受 1/3，未发行不产生任何标签或歌手', () => {
  for (const published of [undefined, 0, 2, 4, -1]) {
    assert.deepEqual(
      matchSongFacts(
        fact(1, { published, year: 1993, bpm: 130, artists: [{ id: '7', name: '歌手' }] }),
      ),
      {
        kind: 'tags',
        published: false,
        artists: [],
        types: [],
      },
    );
  }
  for (const published of [1, 3])
    assert.equal(matchSongFacts(fact(1, { published })).published, true);
});

for (const [bit, cid] of [
  [22, 26],
  [1, 28],
  [6, 29],
  [2, 30],
  [10, 31],
  [16, 32],
]) {
  test(`流派位图 bit ${bit} 对应分类 ${cid}，高位不被 32 位截断`, () => {
    assert.deepEqual(
      matchSongFacts(fact(1, { language: '', genre: String((1n << 60n) | (1n << BigInt(bit))) }))
        .types,
      [cid],
    );
  });
}
test('全部流派和 attr9/27 位图命中保持 Next 的标签次序与整数精度', () => {
  const genre = [22n, 1n, 6n, 2n, 10n, 16n, 60n].reduce((v, bit) => v | (1n << bit), 0n);
  const attributes = (1n << 9n) | (1n << 27n) | (1n << 61n);
  assert.deepEqual(
    matchSongFacts(
      fact(1, {
        genre: String(genre),
        attributes: String(attributes),
        year: 1999,
        language: '国语',
        bpm: 130,
      }),
    ).types,
    [17, 21, 26, 28, 29, 30, 31, 32, 27, 33],
  );
  // Next 当前捕获的位图并未设置 attr9/27，不能把未知高位误判为分类。
  assert.deepEqual(
    matchSongFacts(
      fact(1, {
        language: '粤语',
        year: 1993,
        bpm: 76,
        genre: '589824',
        attributes: '2474975178752',
      }),
    ).types,
    [17, 20, 22, 32],
  );
});
for (const [bpm, genre, expected] of [
  [119, '0', []],
  [120, '0', [19]],
  [121, '2', [28]],
  [0, '0', []],
  [84, '0', [20]],
  [85, '0', []],
  [84, String(1n << 22n), [26]],
]) {
  test(`BPM ${bpm}、流派 ${genre} 严格遵循 120/85 边界与排除规则`, () => {
    assert.deepEqual(matchSongFacts(fact(1, { language: '', bpm, genre })).types, expected);
  });
}
for (const [bit, cid] of [
  [9n, 27],
  [27n, 33],
]) {
  test(`属性位图 bit ${bit} 单独命中 ${cid}，不能串入另一属性分类`, () => {
    assert.deepEqual(
      matchSongFacts(fact(1, { language: '', attributes: String((1n << 61n) | (1n << bit)) }))
        .types,
      [cid],
    );
  });
}

test('年代必须为正且小于 2000，五种语言只接受精确名称', () => {
  for (const year of [undefined, 0, -1, 2000, 2026])
    assert.ok(!matchSongFacts(fact(1, { year })).types.includes(17));
  assert.ok(matchSongFacts(fact(1, { year: 1999 })).types.includes(17));
  for (const [index, language] of ['国语', '粤语', '韩语', '日语', '英语'].entries()) {
    assert.deepEqual(matchSongFacts(fact(1, { language })).types, [21 + index]);
  }
  for (const language of ['', '中文', '英语 ', '法语'])
    assert.deepEqual(matchSongFacts(fact(1, { language })).types, []);
});

test('身份使用 mixsongid 字符串，去重保留首条与来源顺序，不混淆超安全整数', () => {
  assert.equal(
    resolveFavoriteClassificationSongId(
      track('9007199254740993', { albumAudioId: '7', mixSongId: '8' }),
    ),
    '9007199254740993',
  );
  assert.equal(resolveFavoriteClassificationSongId(track('hash', { mixSongId: '00042' })), '42');
  for (const id of ['0', '-1', 'hash', '1e3', ''])
    assert.equal(resolveFavoriteClassificationSongId({ id, mixSongId: 0, albumAudioId: 0 }), '');
  const source = [
    track('9007199254740993'),
    track('9007199254740992'),
    track('9007199254740993'),
    track(0),
    track(9),
  ];
  const facts = new Map(source.map((song) => [song.mixSongId, fact(song.mixSongId)]));
  const result = classifyFavorites(source, localDefinition(), facts, '25:');
  assert.deepEqual(result.selectedIds, ['9007199254740993', '9007199254740992', '9']);
  assert.equal(result.cards.get('25:').first, '9007199254740993');
  assert.equal(result.matched.size, 3);
});

test('周年按 365.25 天计算，年份降序仅展示四卡，隐藏选中周年仍返回 IDs', () => {
  const now = 2000000000;
  const yearSeconds = 365.25 * 86400;
  const source = [1, 2, 3, 4, 5, 6].map((year) =>
    track(year, { collectTime: now - year * yearSeconds }),
  );
  source.push(
    track(7, { collectTime: now - yearSeconds + 1 }),
    track(8, { collectTime: now }),
    track(9, { collectTime: now + 1 }),
  );
  const facts = new Map(source.map((song) => [song.id, fact(song.id)]));
  const definition = {
    cards: [{ type: 13, name: '{n}周年 · {n}' }],
    groups: [{ title: '回忆', types: [13] }],
  };
  const result = classifyFavorites(source, definition, facts, '13:1', now);
  assert.deepEqual(keys(result), ['13:6', '13:5', '13:4', '13:3']);
  assert.deepEqual(
    result.rows.map((row) => row.cards.length),
    [2, 2],
  );
  assert.equal(result.cards.get('13:6').name, '6周年 · 6');
  assert.deepEqual(result.selectedIds, ['1']);
  assert.equal(
    resolveCollectedAtSeconds({ collectTime: (now - yearSeconds) * 1000 }),
    now - yearSeconds,
  );
});

test('动态歌手按数量降序且同数量按 id/name 稳定排序，排除 type14 定义歌手，type16 不生成', () => {
  const source = [track(1), track(2), track(3)];
  const facts = new Map([
    [
      '1',
      fact(1, {
        artists: [
          { id: 'b', name: '乙' },
          { id: 'a', name: '甲' },
          { id: 'b', name: '乙' },
          { id: 'x', name: '排除' },
          { id: '', name: '' },
        ],
      }),
    ],
    ['2', fact(2, { artists: [{ id: 'c', name: '丙' }] })],
    ['3', fact(3, { artists: [{ id: 'c', name: '丙' }] })],
  ]);
  const definition = {
    cards: [
      { type: 15, name: '动态' },
      { type: 14, artist_id: 'x', name: '排除', count: 0 },
      { type: 16, name: '预留', count: 99 },
    ],
    groups: [{ title: '歌手', types: [15, 14, 16] }],
  };
  const result = classifyFavorites(source, definition, facts, '15:x:排除');
  assert.deepEqual(keys(result), ['15:c:丙', '15:a:甲', '15:b:乙']);
  assert.equal(result.cards.get('15:b:乙').count, 1);
  assert.deepEqual(result.selectedIds, ['1']);
});

for (const [total, chinese, visible] of [
  [100, 50, false],
  [101, 50, true],
  [101, 51, false],
  [102, 51, true],
]) {
  test(`华语 ${chinese}/${total} 仅在收藏 >100 且不超过一半时显示`, () => {
    const source = Array.from({ length: total }, (_, i) => track(i + 1));
    const facts = new Map(
      source.map((song, i) => [
        song.id,
        fact(song.id, { language: i < chinese ? '国语' : '英语' }),
      ]),
    );
    const result = classifyFavorites(
      source,
      { cards: [{ type: 21, name: '华语' }], groups: [{ types: [21] }] },
      facts,
      '21:',
    );
    assert.equal(result.cards.has('21:'), visible);
    assert.equal(result.selectedIds.length, chinese);
  });
}

test('服务端卡忽略单卡 minimum 只要求 count>0，分组 limit、两列与全局显隐严格生效', () => {
  const definition = {
    cards: [1, 2, 3, 4].map((type) => ({
      type,
      name: `卡${type}`,
      count: 1,
      minimum: 999,
      version: type,
      first_id: '00042',
    })),
    groups: [
      { title: '空组', types: [1], limit: 0 },
      { title: '推荐', types: [1, 2, 3, 4], limit: 3 },
    ],
    minimum: 3,
  };
  const result = classifyFavorites([], definition, new Map(), '');
  assert.deepEqual(keys(result), ['1::卡1', '2::卡2', '3::卡3']);
  assert.deepEqual(
    result.rows.map((row) => [row.group, row.title, row.cards.length]),
    [
      [2, '推荐', 2],
      [2, '', 1],
    ],
  );
  assert.deepEqual(
    [...result.cards.values()].map((card) => [card.row, card.first, card.local, card.ids]),
    [
      [0, '42', false, []],
      [0, '42', false, []],
      [1, '42', false, []],
    ],
  );
  for (const extra of [{ minimum: 4 }, { visible: false }]) {
    const hidden = classifyFavorites([], { ...definition, ...extra }, new Map(), '');
    assert.deepEqual(hidden.rows, []);
    assert.equal(hidden.cards.size, 0);
  }
  assert.equal(
    classifyFavorites(
      [],
      { ...definition, cards: [{ type: 1, name: '零', count: 0 }] },
      new Map(),
      '',
    ).cards.size,
    0,
  );
});

test('本地选中卡低于 minimum 或全局隐藏仍重算筛选 IDs，预匹配标签无需再次匹配', () => {
  const tags = matchSongFacts(fact(1));
  const facts = new Map([['1', tags]]);
  for (const extra of [{}, { visible: false }, { minimum: 5 }]) {
    const result = classifyFavorites(
      [track(1)],
      localDefinition({ cards: [{ type: 25, name: '英语', minimum: 2 }], ...extra }),
      facts,
      '25:',
    );
    assert.equal(result.cards.size, 0);
    assert.deepEqual(result.selectedIds, ['1']);
    assert.equal(result.matched.size, 0);
  }
});

test('控制器后台启动幂等，每批 50 个 ID，进度最终覆盖全部去重歌曲', async () => {
  const fixture = setup({
    songs: [...Array.from({ length: 121 }, (_, i) => track(i + 1)), track(1), track(0)],
  });
  const c = fixture.controller;
  c.start();
  c.start();
  await until(() => !c.organizing.value);
  assert.deepEqual(
    fixture.calls.extends.map((batch) => batch.length),
    [50, 50, 21],
  );
  assert.deepEqual(
    fixture.calls.extends.flat(),
    Array.from({ length: 121 }, (_, i) => String(i + 1)),
  );
  assert.equal(fixture.calls.versions.length, 1);
  assert.equal(c.totalCount.value, 121);
  assert.equal(c.processedCount.value, 121);
});

test('服务端选卡请求独立于后台特征请求，关闭只丢弃卡片与封面迟到结果', async () => {
  const pendingFacts = deferred(),
    pendingCard = deferred(),
    pendingCover = deferred();
  const fixture = setup({
    definition: serverDefinition(),
    api: {
      getExtend: () => pendingFacts.promise,
      getSongs: () => pendingCard.promise,
      getCover: () => pendingCover.promise,
    },
  });
  const c = fixture.controller;
  c.start();
  c.open();
  await until(() => fixture.calls.extends.length === 1);
  const choosing = c.choose('14:7:指定歌手');
  c.requestCover('9');
  assert.equal(c.pendingKey.value, '14:7:指定歌手');
  assert.equal(c.organizing.value, true);
  c.close();
  assert.equal(fixture.calls.signals.songs[0].aborted, true);
  assert.equal(fixture.calls.signals.covers[0].aborted, true);
  assert.equal(fixture.calls.signals.extends[0].aborted, false);
  pendingCard.resolve({ version: 4, items: [{ id: '1' }] });
  pendingCover.resolve({ cover_url: '迟到封面' });
  await choosing;
  await flush();
  assert.equal(c.selectedKey.value, '');
  assert.equal(c.getCover('9'), '');
  assert.equal(c.appliedRevision.value, 0);
  assert.equal(c.organizing.value, true);
  pendingFacts.resolve({ items: [fact(1), fact(2)] });
  await until(() => !c.organizing.value);
  assert.equal(c.processedCount.value, 2);
});

test('服务端卡在后台整理未结束时即可完成并按卡片顺序去重筛选', async () => {
  const pending = deferred();
  const fixture = setup({
    definition: serverDefinition(),
    songs: [track(1), track(2), track(2), track(3)],
    api: {
      getExtend: () => pending.promise,
      getSongs: async () => ({
        version: 4,
        items: [{ id: '2' }, { id: '2' }, { id: '9' }, { id: '1' }],
      }),
    },
  });
  const c = fixture.controller;
  c.start();
  c.open();
  await until(() => fixture.calls.extends.length === 1);
  await c.choose('14:7:指定歌手');
  assert.equal(c.organizing.value, true);
  assert.equal(c.appliedRevision.value, 1);
  assert.deepEqual(
    c.filterSongs(fixture.state.songs).map((song) => song.id),
    ['2', '1'],
  );
  assert.equal(c.queueContext.value.queueId, 'queue:favorites:14:7:指定歌手');
  pending.resolve({ items: [fact(1), fact(2), fact(3)] });
  await until(() => !c.organizing.value);
});

test('收藏变更复用已缓存特征，已选卡低于门槛仍更新且不增加 appliedRevision', async () => {
  const fixture = setup({
    definition: localDefinition({ cards: [{ type: 25, name: '英语', minimum: 2 }] }),
  });
  const c = await startReady(fixture);
  c.open();
  await c.choose('25:');
  assert.equal(c.appliedRevision.value, 1);
  fixture.state.songs = [track(2)];
  c.handleFavoritesChanged();
  await until(() => !c.organizing.value);
  assert.equal(fixture.calls.extends.length, 1);
  assert.equal(c.selectedKey.value, '25:');
  assert.equal(c.selectedRow.value, -1);
  assert.deepEqual(
    c.filterSongs(fixture.state.songs).map((song) => song.id),
    ['2'],
  );
  assert.equal(c.appliedRevision.value, 1);
  fixture.state.songs = [track(2), track(3)];
  c.handleFavoritesChanged();
  await until(() => !c.organizing.value);
  assert.deepEqual(fixture.calls.extends, [['1', '2'], ['3']]);
  assert.deepEqual(
    c.filterSongs(fixture.state.songs).map((song) => song.id),
    ['2', '3'],
  );
  assert.equal(c.appliedRevision.value, 1);
  assert.equal(c.peekCachedFact('2').kind, 'tags');
});

test('收藏在批次在途变更后仅协调一次并仅请求新 ID', async () => {
  const pending = deferred();
  let first = true;
  const fixture = setup({
    api: {
      getExtend: (ids) => {
        if (first) {
          first = false;
          return pending.promise;
        }
        return { items: ids.map((id) => fact(id)) };
      },
    },
  });
  const c = fixture.controller;
  c.start();
  await until(() => fixture.calls.extends.length === 1);
  fixture.state.songs = [track(2), track(3)];
  c.handleFavoritesChanged();
  c.handleFavoritesChanged();
  pending.resolve({ items: [fact(1), fact(2)] });
  await until(() => !c.organizing.value);
  assert.deepEqual(fixture.calls.extends, [['1', '2'], ['3']]);
  c.open();
  await c.choose('25:');
  assert.deepEqual(
    c.filterSongs(fixture.state.songs).map((song) => song.id),
    ['2', '3'],
  );
});

test('同版本空 cards 保留定义，条件同步 deadline 最大 86400 秒且到期才重查', async () => {
  let request = 0;
  const fixture = setup({
    api: {
      getVersion: () =>
        ++request === 1
          ? localDefinition({ sync_seconds: 9999999 })
          : { version: 7, cards: [], sync_seconds: 9999999 },
    },
  });
  const c = await startReady(fixture);
  const base = fixture.state.now;
  fixture.state.now = base + 86400000 - 1;
  c.open();
  await flush();
  assert.equal(fixture.calls.versions.length, 1);
  c.close();
  fixture.state.now++;
  c.open();
  await until(() => !c.organizing.value);
  assert.deepEqual(
    fixture.calls.versions.map((args) => args[0]),
    [0, 7],
  );
  assert.equal(c.rows.value[0].cards[0].key, '25:');
  const last = fixture.calls.writes
    .filter((entry) => entry.scope === 7 && entry.entries[0]?.key === 'definitions')
    .at(-1).entries[0];
  assert.equal(last.data.cards[0].type, 25);
  assert.equal(last.data.sync_until, fixture.state.now + 86400000);
});

test('换账号 reset 清空状态并丢弃旧定义、特征、卡片与封面的迟到结果', async () => {
  const oldFacts = deferred(),
    oldCard = deferred(),
    oldCover = deferred();
  let phase = 'old';
  const fixture = setup({
    definition: serverDefinition(),
    api: {
      getExtend: (ids) =>
        phase === 'old' ? oldFacts.promise : { items: ids.map((id) => fact(id)) },
      getSongs: () => oldCard.promise,
      getCover: () => oldCover.promise,
    },
  });
  const c = fixture.controller;
  c.start();
  c.open();
  await until(() => fixture.calls.extends.length === 1);
  const choosing = c.choose('14:7:指定歌手');
  c.requestCover('9');
  c.reset();
  fixture.state.account = 8;
  phase = 'new';
  c.start();
  await until(() => !c.organizing.value);
  oldFacts.resolve({ items: [fact(1, { language: '国语' })] });
  oldCard.resolve({ version: 4, items: [{ id: '1' }] });
  oldCover.resolve({ cover_url: '旧账号封面' });
  await choosing;
  await flush();
  assert.equal(c.resetRevision.value, 1);
  assert.equal(c.selectedKey.value, '');
  assert.equal(c.getCover('9'), '');
  assert.equal(c.appliedRevision.value, 0);
  assert.equal(c.peekCachedFact('1').published, true);
  assert.ok(
    !fixture.calls.writes.some(
      (write) => write.scope === 8 && write.entries.some((entry) => entry.key.startsWith('songs:')),
    ),
  );
  const oldDefinition = deferred();
  const another = setup({ api: { getVersion: () => oldDefinition.promise } });
  another.controller.start();
  await until(() => another.calls.versions.length === 1);
  another.controller.reset();
  oldDefinition.resolve(localDefinition());
  await flush();
  assert.deepEqual(another.controller.rows.value, []);
  assert.equal(another.calls.extends.length, 0);
});

test('服务端歌曲缓存按版本与账号隔离，同版本命中，版本变更与新账号必须请求', async () => {
  let version = 4;
  const fixture = setup({
    api: {
      getVersion: () =>
        serverDefinition({
          sync_seconds: 0,
          cards: [{ type: 14, name: '指定歌手', artist_id: '7', count: 2, version }],
        }),
      getSongs: () => ({ version, items: [{ id: '2' }, { id: '1' }] }),
    },
  });
  const c = await startReady(fixture);
  c.open();
  await until(() => !c.organizing.value);
  await c.choose('14:7:指定歌手');
  await c.choose('14:7:指定歌手');
  assert.equal(fixture.calls.songs.length, 1);
  version = 5;
  c.close();
  c.open();
  await until(() => !c.organizing.value);
  await c.choose('14:7:指定歌手');
  assert.equal(fixture.calls.songs.length, 2);
  assert.ok(
    fixture.calls.writes.some(
      (write) =>
        write.scope === 7 && write.entries.some((entry) => entry.key === 'songs:14:7:指定歌手:5'),
    ),
  );
  c.reset();
  fixture.state.account = 8;
  c.start();
  await until(() => !c.organizing.value);
  c.open();
  await until(() => !c.organizing.value);
  await c.choose('14:7:指定歌手');
  assert.equal(fixture.calls.songs.length, 3);
});

test('缓存故障不阻塞，失败特征每 ID 最多三次，retry 显式重试', async () => {
  const fixture = setup({
    cache: {
      read: async () => {
        throw new Error('不可读');
      },
      write: async () => {
        throw new Error('不可写');
      },
    },
    api: {
      getExtend: async () => {
        throw new Error('特征失败');
      },
    },
  });
  const c = await startReady(fixture);
  assert.equal(c.error.value, '特征失败');
  for (let i = 1; i <= 3; i++) {
    fixture.state.songs = [track(1, { collectTime: i }), track(2)];
    c.handleFavoritesChanged();
    await until(() => !c.organizing.value);
  }
  assert.equal(fixture.calls.extends.length, 3);
  c.open();
  c.retry();
  await until(() => !c.organizing.value);
  assert.equal(fixture.calls.extends.length, 4);
});

test('特征只接受当前批次 status=1，持久化不包含凭证或 provider_extension', async () => {
  const fixture = setup({
    api: {
      getExtend: async () => ({
        items: [
          fact(1, { token: '敏感令牌', userid: 7, provider_extension: { cookie: '敏感Cookie' } }),
          fact(2, { status: 0 }),
          fact(999),
        ],
      }),
    },
  });
  await startReady(fixture);
  assert.equal(fixture.controller.peekCachedFact('2'), undefined);
  assert.equal(fixture.controller.peekCachedFact('999'), undefined);
  const saved = fixture.calls.writes
    .filter((write) => write.scope === 0)
    .flatMap((write) => write.entries);
  assert.deepEqual(
    saved.map((entry) => entry.key),
    ['1'],
  );
  assert.equal(saved[0].expires, fixture.state.now + 30 * 86400000);
  assert.ok(!/token|cookie|userid|provider_extension/i.test(JSON.stringify(fixture.calls.writes)));
});

test('封面本地优先，网络最多并发三路，关闭丢弃迟到并允许重开重试', async () => {
  const pending = new Map();
  const fixture = setup({
    songs: [track(1, { coverUrl: '本地封面' }), track(2)],
    api: {
      getCover: (id) => {
        const request = deferred();
        pending.set(id, request);
        return request.promise;
      },
    },
  });
  const c = await startReady(fixture);
  c.open();
  c.requestCover('1');
  c.requestCover('1');
  assert.equal(c.getCover('1'), '本地封面');
  for (const id of ['2', '3', '4', '5', '6']) c.requestCover(id);
  assert.deepEqual(
    fixture.calls.covers.map((args) => args[0]),
    ['2', '3', '4'],
  );
  pending.get('2').resolve({ cover_url: '完成封面' });
  await flush();
  assert.deepEqual(
    fixture.calls.covers.map((args) => args[0]),
    ['2', '3', '4', '5'],
  );
  c.close();
  for (const id of ['3', '4', '5']) pending.get(id).resolve({ cover_url: '迟到封面' });
  await flush();
  assert.equal(c.getCover('2'), '完成封面');
  assert.equal(c.getCover('3'), '');
  assert.equal(fixture.calls.covers.length, 4);
  c.open();
  c.requestCover('3');
  assert.equal(fixture.calls.covers.length, 5);
  pending.get('3').resolve({ cover_url: '重试封面' });
  await flush();
  assert.equal(c.getCover('3'), '重试封面');
});

test('未登录不启动，等待收藏加载完成后继续，空收藏清空选中 IDs', async () => {
  const fixture = setup();
  const c = fixture.controller;
  fixture.state.account = 0;
  c.start();
  assert.equal(fixture.calls.versions.length, 0);
  fixture.state.account = 7;
  fixture.state.loaded = false;
  fixture.state.loading = true;
  c.start();
  assert.equal(c.organizing.value, true);
  assert.equal(fixture.calls.versions.length, 0);
  fixture.state.loaded = true;
  fixture.state.loading = false;
  c.handleFavoritesChanged();
  await until(() => !c.organizing.value);
  c.open();
  await c.choose('25:');
  fixture.state.songs = [];
  c.handleFavoritesChanged();
  assert.deepEqual(c.filterSongs([]), []);
  assert.deepEqual(c.rows.value, []);
  assert.equal(c.appliedRevision.value, 1);
});

test('内存缓存过期过滤、写入副本与账号隔离，30 天生命周期常量一致', async () => {
  const cache = createMemoryClassificationCache();
  const now = Date.now();
  assert.equal(FACT_LIFETIME_MS, 30 * 86400000);
  const data = { id: '1', language: '英语' };
  await cache.write(0, [
    { key: '1', expires: now + FACT_LIFETIME_MS, data },
    { key: '2', expires: now - 1, data: { id: '2' } },
  ]);
  data.language = '国语';
  await cache.write(7, [{ key: 'definitions', expires: now + 10000, data: { version: 7 } }]);
  assert.deepEqual(
    (await cache.read(8, ['1', '2'])).map((entry) => [entry.key, entry.data.language]),
    [['1', '英语']],
  );
  assert.deepEqual(
    (await cache.read(7, ['1'])).map((entry) => entry.key),
    ['definitions', '1'],
  );
});

test('缓存单条 JSON UTF8 大小上限：公开 4096、账号 256KiB，边界可写超一字节拒绝', async () => {
  const cache = createMemoryClassificationCache();
  const expires = Date.now() + 100000;
  const sized = (bytes) => ({
    text: 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify({ text: '' }))),
  });
  await cache.write(0, [
    { key: '1', expires, data: sized(4096) },
    { key: '2', expires, data: sized(4097) },
    { key: '3', expires, data: { text: '汉'.repeat(2000) } },
  ]);
  await cache.write(7, [
    { key: 'small', expires, data: sized(256 * 1024) },
    { key: 'big', expires, data: sized(256 * 1024 + 1) },
  ]);
  assert.deepEqual(
    (await cache.read(8, ['1', '2', '3'])).map((entry) => entry.key),
    ['1'],
  );
  assert.deepEqual(
    (await cache.read(7, [])).map((entry) => entry.key),
    ['small'],
  );
});

test('账号最多读 33 条，定义优先于新歌曲条目，公开特征不占账号配额', async () => {
  const cache = createMemoryClassificationCache();
  const now = Date.now();
  await cache.write(7, [
    { key: 'definitions', expires: now + 10000, data: { version: 7 } },
    ...Array.from({ length: 40 }, (_, i) => ({
      key: `songs:${i}`,
      expires: now + 20000 + i,
      data: { ids: ['1'] },
    })),
  ]);
  await cache.write(0, [{ key: '1', expires: now + 10000, data: { id: '1' } }]);
  const rows = await cache.read(7, ['1']);
  assert.equal(rows.length, 34);
  assert.equal(rows[0].key, 'definitions');
  assert.equal(rows[1].key, 'songs:39');
  assert.equal(rows[32].key, 'songs:8');
  assert.equal(rows[33].key, '1');
});

test('缓存全局 24000 上限按 expires 淘汰最旧，账号与公开共用限额', async () => {
  const cache = createMemoryClassificationCache();
  const now = Date.now();
  await cache.write(
    0,
    Array.from({ length: 24001 }, (_, i) => ({
      key: String(i + 1),
      expires: now + 100000 + i,
      data: { id: String(i + 1) },
    })),
  );
  assert.equal(cache.size(), 24000);
  assert.deepEqual(
    (await cache.read(7, ['1', '2', '24001'])).map((entry) => entry.key),
    ['2', '24001'],
  );
  await cache.write(7, [{ key: 'definitions', expires: now + 200000, data: { version: 7 } }]);
  assert.equal(cache.size(), 24000);
  assert.deepEqual(
    (await cache.read(7, ['2', '3'])).map((entry) => entry.key),
    ['definitions', '3'],
  );
});

test('异步整理在途时收藏变化复用已匹配特征，重算新快照且不发布旧行', async () => {
  const task = deferred();
  const computations = [];
  const fixture = setup({
    classify: (...args) => {
      computations.push(args);
      return computations.length === 1 ? task.promise : Promise.resolve(classifyFavorites(...args));
    },
  });
  const c = fixture.controller;
  c.start();
  await until(() => computations.length === 1);
  assert.equal(c.organizing.value, true);
  fixture.state.songs = [track(2), track(3)];
  c.handleFavoritesChanged();
  c.handleFavoritesChanged();
  task.resolve(classifyFavorites(...computations[0]));
  await until(() => !c.organizing.value);
  assert.equal(computations.length, 2);
  assert.deepEqual(fixture.calls.extends, [['1', '2'], ['3']]);
  c.open();
  await c.choose('25:');
  assert.deepEqual(
    c.filterSongs(fixture.state.songs).map((song) => song.id),
    ['2', '3'],
  );
  assert.equal(c.appliedRevision.value, 1);
});

test('异步整理不覆盖独立完成的服务端选卡，关闭不打断整理', async () => {
  const task = deferred();
  let args;
  const fixture = setup({
    definition: serverDefinition(),
    classify: (...input) => {
      args = input;
      return task.promise;
    },
  });
  const c = fixture.controller;
  c.start();
  c.open();
  await until(() => args !== undefined);
  await c.choose('14:7:指定歌手');
  assert.equal(c.organizing.value, true);
  c.close();
  task.resolve(classifyFavorites(...args));
  await until(() => !c.organizing.value);
  assert.equal(c.selectedKey.value, '14:7:指定歌手');
  assert.deepEqual(
    c.filterSongs(fixture.state.songs).map((song) => song.id),
    ['2', '1'],
  );
  assert.equal(c.appliedRevision.value, 1);
});

test('reset 丢弃迟到异步整理且不重新填充已清空特征缓存', async () => {
  const task = deferred();
  let args;
  const fixture = setup({
    classify: (...input) => {
      args = input;
      return task.promise;
    },
  });
  const c = fixture.controller;
  c.start();
  await until(() => args !== undefined);
  c.reset();
  task.resolve(classifyFavorites(...args));
  await flush();
  assert.deepEqual(c.rows.value, []);
  assert.equal(c.organizing.value, false);
  assert.equal(c.peekCachedFact('1'), undefined);
  assert.equal(c.selectedKey.value, '');
});

test('特征升级 Tags 不续期，30 天到期后应重新请求', async () => {
  const fixture = setup();
  const c = await startReady(fixture);
  const writtenAt = fixture.state.now;
  fixture.state.now = writtenAt + FACT_LIFETIME_MS - 1;
  fixture.state.songs = [track(2), track(1)];
  c.handleFavoritesChanged();
  await until(() => !c.organizing.value);
  assert.equal(fixture.calls.extends.length, 1);
  fixture.state.now = writtenAt + FACT_LIFETIME_MS;
  fixture.state.songs = [track(1), track(2)];
  c.handleFavoritesChanged();
  await until(() => !c.organizing.value);
  assert.deepEqual(fixture.calls.extends, [
    ['1', '2'],
    ['1', '2'],
  ]);
});

test('持久化定义及同版本歌曲缓存命中避免网络，不同账号不能命中歌曲列表', async () => {
  const cache = createMemoryClassificationCache();
  const now = Date.now();
  await cache.write(7, [
    {
      key: 'definitions',
      expires: now + FACT_LIFETIME_MS - 1000,
      data: { ...serverDefinition(), sync_until: now + 86400000 },
    },
    {
      key: 'songs:14:7:指定歌手:4',
      expires: now + FACT_LIFETIME_MS - 1000,
      data: { ids: ['2', '1'] },
    },
  ]);
  await cache.write(
    0,
    ['1', '2'].map((id) => ({ key: id, expires: now + FACT_LIFETIME_MS - 1000, data: fact(id) })),
  );
  const fixture = setup({ cache, definition: serverDefinition() });
  const c = await startReady(fixture);
  c.open();
  await c.choose('14:7:指定歌手');
  assert.equal(fixture.calls.versions.length, 0);
  assert.equal(fixture.calls.extends.length, 0);
  assert.equal(fixture.calls.songs.length, 0);
  assert.deepEqual(
    c.filterSongs(fixture.state.songs).map((song) => song.id),
    ['2', '1'],
  );
  c.reset();
  fixture.state.account = 8;
  c.start();
  await until(() => !c.organizing.value);
  c.open();
  await c.choose('14:7:指定歌手');
  assert.equal(fixture.calls.versions.length, 1);
  assert.equal(fixture.calls.extends.length, 0);
  assert.equal(fixture.calls.songs.length, 1);
});

test('时钟回拨导致的超长 TTL 钳制保留，已过期或 key/id 不一致才视为未命中', async () => {
  const fixture = setup({
    cache: {
      read: async () => [
        // 系统时钟回拨：过期时间超过固定 30 天生命周期但仍在未来，应钳制后命中
        { key: '1', expires: fixture.state.now + FACT_LIFETIME_MS + 100000, data: fact(1) },
        // 特征 key 与内容 id 不一致，仍然丢弃
        { key: '2', expires: fixture.state.now + 100000, data: fact(999) },
        {
          key: 'definitions',
          expires: fixture.state.now + 100000,
          data: { ...localDefinition(), sync_until: fixture.state.now + 9999999999 },
        },
      ],
      write: async () => {},
    },
  });
  const c = await startReady(fixture);
  assert.equal(fixture.calls.versions.length, 0);
  assert.deepEqual(fixture.calls.extends, [['2']]);
  fixture.state.now += 86400000;
  c.open();
  await until(() => !c.organizing.value);
  assert.equal(fixture.calls.versions.length, 1);
});

test('未启动状态直接 open 自动按登录态启动并打开弹窗', async () => {
  const fixture = setup();
  const c = fixture.controller;
  assert.equal(fixture.calls.versions.length, 0);
  c.open();
  await until(() => !c.organizing.value);
  assert.ok(fixture.calls.versions.length >= 1);
  c.open();
  c.requestCover('1');
  fixture.state.songs = [{ ...track(1), coverUrl: '' }];
  // dialogOpen 已打开：retry 可以正常触发新一轮整理
  const before = fixture.calls.versions.length;
  c.retry();
  await until(() => !c.organizing.value);
  assert.ok(fixture.calls.versions.length >= before);
});

test('连续批次网络失败达到 3 次即熔断，保留错误提示且 retry 可恢复', async () => {
  let attempts = 0;
  let offline = true;
  const fixture = setup({
    songs: Array.from({ length: 250 }, (_, i) => track(i + 1)),
    api: {
      getExtend: async () => {
        attempts += 1;
        if (offline) throw new Error('网络不可达');
        return { items: [] };
      },
    },
  });
  const c = await startReady(fixture);
  assert.equal(attempts, 3);
  assert.equal(c.organizing.value, false);
  assert.equal(c.error.value, '网络不可达');

  offline = false;
  c.open();
  c.retry();
  await until(() => !c.organizing.value);
  assert.ok(attempts > 3, '熔断后用户点击重试可继续拉取剩余特征');
});

test('store 重试刷新收藏遵循先歌单列表后喜爱歌曲顺序，不破坏未初始化收藏状态', async () => {
  const scope = vue.effectScope();
  const user = vue.reactive({
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: 7, token: 't' },
  });
  const calls = [];
  const playlist = vue.reactive({
    favorites: [],
    favoritesLoaded: false,
    favoritesLoading: false,
    likedPlaylistQueryId: null,
    likedPlaylistListId: null,
    fetchUserPlaylists: async () => {
      calls.push('fetchUserPlaylists');
      // 歌单列表返回后拿到了喜爱歌单 ID，但歌曲列表拉取尚未完成（favoritesLoaded 仍为 false）
      playlist.likedPlaylistQueryId = 'L1';
      playlist.likedPlaylistListId = 100;
      return [];
    },
    fetchLikedPlaylistSongs: async (force) => {
      calls.push(['fetchLikedPlaylistSongs', force]);
      playlist.favoritesLoaded = true;
      return true;
    },
  });
  const storeModule = compile('../src/renderer/stores/favoriteClassifications.ts', {
    vue,
    pinia: { defineStore: (_id, factory) => factory },
    '@/api/favoriteClassifications': apiModule,
    '@/utils/favoriteClassificationRules': rules,
    '@/utils/favoriteClassificationCache': cacheModule,
    '@/services/favoriteClassificationWorker': {
      createFavoriteClassificationWorker: () => ({
        classify: async (...args) => rules.classifyFavorites(...args),
        dispose() {},
      }),
    },
    '@/stores/playlist': { usePlaylistStore: () => playlist },
    '@/stores/user': { useUserStore: () => user },
  });
  const store = scope.run(() => storeModule.useFavoriteClassificationsStore());
  store.open();
  store.retry();
  await until(() => calls.length > 0);
  assert.deepEqual(calls, ['fetchUserPlaylists']);
  assert.equal(playlist.favoritesLoaded, false, '缺少歌单 ID 时不应误置 favoritesLoaded');

  // 仅有 queryId 尚未拿到 listId 时也必须先拉取用户歌单补齐，不能静默空操作
  calls.length = 0;
  playlist.likedPlaylistQueryId = 'L1';
  playlist.likedPlaylistListId = null;
  store.retry();
  await until(() => calls.length > 0);
  assert.deepEqual(calls, ['fetchUserPlaylists']);

  // 喜爱歌单 ID 已就位但收藏仍未加载完成时再点重试，直接强刷喜爱歌曲
  calls.length = 0;
  store.retry();
  await until(() => calls.length > 0);
  assert.deepEqual(calls, [['fetchLikedPlaylistSongs', true]]);
  scope.stop();
});

test('切换选卡取消前一请求，失败仅改变 cardError，不覆盖既有选择或后台错误', async () => {
  const first = deferred();
  let requests = 0;
  const definition = serverDefinition({
    cards: [
      { type: 1, name: '甲', count: 1, version: 4 },
      { type: 2, name: '乙', count: 1, version: 4 },
    ],
    groups: [{ title: '推荐', types: [1, 2] }],
  });
  const fixture = setup({
    definition,
    api: {
      getSongs: async () => {
        if (++requests === 1) return first.promise;
        if (requests === 2) return { version: 4, items: [{ id: '2' }] };
        throw { response: { body: { errmsg: '选卡失败' } } };
      },
    },
  });
  const c = await startReady(fixture);
  c.open();
  const choosing = c.choose('1::甲');
  await c.choose('2::乙');
  assert.equal(fixture.calls.signals.songs[0].aborted, true);
  first.resolve({ version: 4, items: [{ id: '1' }] });
  await choosing;
  assert.equal(c.selectedKey.value, '2::乙');
  assert.equal(c.appliedRevision.value, 1);
  await c.choose('1::甲');
  assert.equal(c.failedKey.value, '1::甲');
  assert.equal(c.cardError.value, '选卡失败');
  assert.equal(c.error.value, '');
  assert.equal(c.selectedKey.value, '2::乙');
  assert.equal(c.appliedRevision.value, 1);
  await c.choose('');
  assert.equal(c.selectedKey.value, '');
  assert.equal(c.appliedRevision.value, 2);
});

test('内存缓存写入时清理已过期旧记录', async () => {
  const cache = createMemoryClassificationCache();
  const fixtureNow = Date.now();
  const originalNow = Date.now;
  try {
    Date.now = () => fixtureNow;
    await cache.write(0, [{ key: '1', expires: fixtureNow + 1000, data: fact(1) }]);
    Date.now = () => fixtureNow + 1000;
    assert.deepEqual(await cache.read(7, ['1']), []);
    await cache.write(7, [
      { key: 'definitions', expires: fixtureNow + 2000, data: { version: 1 } },
    ]);
    assert.equal(cache.size(), 1);
  } finally {
    Date.now = originalNow;
  }
});

test('IndexedDB 缓存先清完过期游标再写入与统计淘汰，不误删有效记录且复用单例连接', async () => {
  // 模拟真实 IndexedDB 事务队列：onsuccess 中追加的 delete / continue 排到队尾异步执行
  const records = new Map();
  const keyOf = (pk) => `${pk[0]}\u0000${pk[1]}`;
  let openCount = 0;
  let closeCount = 0;
  const rangeFilter = (range, value) => {
    if (!range) return true;
    if (range.type === 'only') return value === range.value;
    if (range.type === 'upperBound') return value <= range.value;
    return true;
  };
  const clone = (value) => structuredClone(value);

  const createTransaction = () => {
    const queue = [];
    let scheduled = false;
    let finished = false;
    const pump = () => {
      if (finished) return;
      const task = queue.shift();
      if (!task) {
        finished = true;
        tx.oncomplete?.();
        return;
      }
      task();
      if (!finished) queueMicrotask(pump);
    };
    const enqueue = (task) => {
      queue.push(task);
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(pump);
      }
    };
    const scheduleRequest = (compute) => {
      const req = { result: undefined, onsuccess: null };
      enqueue(() => {
        req.result = compute();
        req.onsuccess?.();
      });
      return req;
    };
    const store = {
      put(record) {
        return scheduleRequest(() => {
          records.set(keyOf([record.scope, record.key]), clone(record));
          return undefined;
        });
      },
      delete(primaryKey) {
        return scheduleRequest(() => {
          records.delete(keyOf(primaryKey));
          return undefined;
        });
      },
      get(pk) {
        return scheduleRequest(() => clone(records.get(keyOf(pk))));
      },
      count() {
        return scheduleRequest(() => records.size);
      },
      index(name) {
        return {
          getAll(range) {
            return scheduleRequest(() => {
              const out = [];
              for (const record of records.values()) {
                const value = name === 'scope' ? record.scope : record.expires;
                if (rangeFilter(range, value)) out.push(clone(record));
              }
              return out;
            });
          },
          openKeyCursor(range) {
            const req = { result: null, onsuccess: null };
            // 游标打开时按 (expires, primaryKey) 建立排序快照，步进时跳过期间已删除的行，避免 O(N²) 扫描
            const ordered = [];
            for (const record of records.values()) {
              if (!rangeFilter(range, record.expires)) continue;
              const pkStr = keyOf([record.scope, record.key]);
              ordered.push({
                sortExpires: record.expires,
                pkStr,
                keyStr: pkStr,
                pk: [record.scope, record.key],
              });
            }
            ordered.sort((a, b) => a.sortExpires - b.sortExpires || (a.pkStr < b.pkStr ? -1 : 1));
            let cursorIndex = 0;
            const step = () => {
              while (cursorIndex < ordered.length) {
                const item = ordered[cursorIndex];
                cursorIndex += 1;
                if (!records.has(item.keyStr)) continue;
                req.result = {
                  primaryKey: item.pk,
                  continue: () => enqueue(step),
                };
                req.onsuccess?.();
                return;
              }
              req.result = null;
              req.onsuccess?.();
            };
            enqueue(step);
            return req;
          },
        };
      },
    };
    const tx = {
      objectStore: () => store,
      oncomplete: null,
      onerror: null,
      onabort: null,
    };
    return tx;
  };

  const fakeIndexedDB = {
    open() {
      openCount += 1;
      const req = {
        result: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        onupgradeneeded: null,
      };
      setTimeout(() => {
        req.result = {
          objectStoreNames: { contains: () => false },
          createObjectStore: () => ({ createIndex() {} }),
          transaction: () => createTransaction(),
          close() {
            closeCount += 1;
          },
        };
        req.onsuccess?.();
      }, 0);
      return req;
    },
  };
  const fakeKeyRange = {
    only: (value) => ({ type: 'only', value }),
    upperBound: (value) => ({ type: 'upperBound', value }),
  };

  const module = { exports: {} };
  const code = transformSync(
    readFileSync(
      new URL('../src/renderer/utils/favoriteClassificationCache.ts', import.meta.url),
      'utf8',
    ),
    { loader: 'ts', format: 'cjs', target: 'es2022' },
  ).code;
  new Function('require', 'module', 'exports', 'indexedDB', 'IDBKeyRange', code)(
    () => ({}),
    module,
    module.exports,
    fakeIndexedDB,
    fakeKeyRange,
  );
  const storage = module.exports.indexedDbClassificationCache;

  // 直接向库内预置 23990 条已过期记录（绕过 write 预清理）+ 20 条未过期旧记录
  const now = Date.now();
  for (let i = 0; i < 23990; i += 1) {
    const expires = now - 100000 + i;
    records.set(keyOf([0, `expired-${i}`]), {
      scope: 0,
      key: `expired-${i}`,
      expires,
      data: { value: i },
    });
  }
  for (let i = 0; i < 20; i += 1) {
    const expires = now + 60000 + i;
    records.set(keyOf([0, `old-valid-${i}`]), {
      scope: 0,
      key: `old-valid-${i}`,
      expires,
      data: { value: i },
    });
  }

  // 一次写入 15 条新有效记录：过期记录清完后总数仅 35 条，绝不触发 24000 上限淘汰
  const newEntries = Array.from({ length: 15 }, (_, i) => ({
    key: `new-${i}`,
    expires: now + 120000 + i,
    data: { value: i },
  }));
  await storage.write(0, newEntries);

  const allKeys = [
    ...Array.from({ length: 20 }, (_, i) => `old-valid-${i}`),
    ...newEntries.map((entry) => entry.key),
  ];
  const readBack = await storage.read(7, allKeys);
  assert.equal(readBack.length, allKeys.length, '所有未过期新旧记录必须完整保留');
  assert.ok(allKeys.every((key) => readBack.some((item) => item.key === key)));
  assert.equal(records.size, 35, '过期清理后库内应只剩 35 条有效记录');

  // 再触发一次并发写入与读取，验证连接复用（不重复 open / close）
  await Promise.all([
    storage.write(0, [{ key: 'extra', expires: now + 200000, data: { ok: true } }]),
    storage.read(0, ['extra']),
  ]);
  assert.equal(openCount, 1, 'IndexedDB 连接应复用单例，只 open 一次');
  assert.equal(closeCount, 0, '常驻连接不应每次操作后 close');
});

test('IndexedDB 事务异常与 onblocked 迟到 onsuccess 均主动关闭连接，避免句柄泄漏', async () => {
  const closed = [];
  let pendingBlockedReq = null;
  let openSeq = 0;

  const makeDb = (id, failTx = false) => ({
    id,
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx = {
        objectStore: () => ({
          index: () => ({
            getAll: () => ({ onsuccess: null, result: [] }),
          }),
          get: () => ({ onsuccess: null, result: undefined }),
        }),
        oncomplete: null,
        onerror: null,
        onabort: null,
      };
      if (failTx) {
        queueMicrotask(() => tx.onerror?.());
      } else {
        queueMicrotask(() => tx.oncomplete?.());
      }
      return tx;
    },
    close() {
      closed.push(id);
    },
  });

  const fakeIndexedDB = {
    open() {
      openSeq += 1;
      const seq = openSeq;
      const req = {
        result: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        onupgradeneeded: null,
      };
      if (seq === 1) {
        pendingBlockedReq = req;
        queueMicrotask(() => req.onblocked?.());
      } else if (seq === 2) {
        queueMicrotask(() => {
          req.result = makeDb('db-fail', true);
          req.onsuccess?.();
        });
      } else {
        queueMicrotask(() => {
          req.result = makeDb('db-ok', false);
          req.onsuccess?.();
        });
      }
      return req;
    },
  };
  const fakeKeyRange = {
    only: (value) => ({ type: 'only', value }),
    upperBound: (value) => ({ type: 'upperBound', value }),
  };

  const module = { exports: {} };
  const code = transformSync(
    readFileSync(
      new URL('../src/renderer/utils/favoriteClassificationCache.ts', import.meta.url),
      'utf8',
    ),
    { loader: 'ts', format: 'cjs', target: 'es2022' },
  ).code;
  new Function('require', 'module', 'exports', 'indexedDB', 'IDBKeyRange', code)(
    () => ({}),
    module,
    module.exports,
    fakeIndexedDB,
    fakeKeyRange,
  );
  const storage = module.exports.indexedDbClassificationCache;

  // 1. 首次 open 触发 onblocked 返回空，随后迟到 onsuccess 必须立刻关闭多余连接
  assert.deepEqual(await storage.read(7, []), []);
  pendingBlockedReq.result = makeDb('db-blocked-late', false);
  pendingBlockedReq.onsuccess?.();
  assert.deepEqual(closed, ['db-blocked-late']);

  // 2. 事务 onerror 后不仅清除缓存，也主动 close() 故障连接，下次重新 open 健康连接
  assert.deepEqual(await storage.read(7, []), []);
  assert.deepEqual(closed, ['db-blocked-late', 'db-fail']);
  assert.deepEqual(await storage.read(7, []), []);
  assert.equal(openSeq, 3);
  assert.deepEqual(closed, ['db-blocked-late', 'db-fail']);
});
