import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

// 注册表使用 window.setTimeout 计时，测试环境下映射到全局计时器
Reflect.set(globalThis, 'window', globalThis);

const {
  getPluginLyricOfferKey,
  hasPluginLyricCandidateProviders,
  listPluginLyricCandidates,
  loadPluginLyricCandidate,
  loadPluginLyricSelection,
  onPluginLyricCandidateProvidersChanged,
  registerPluginLyricCandidateProvider,
  registerPluginLyricResolver,
  removeLyricResolversByPlugin,
  resolvePluginLyric,
} = await import('../src/renderer/plugins/lyrics.ts');

const context = {
  hash: 'online-hash',
  duration: 45000,
  force: false,
  preserveCurrent: true,
};

afterEach(() => {
  removeLyricResolversByPlugin('local');
  removeLyricResolversByPlugin('other');
});

test('候选提供方按注册顺序合并版本，key 带插件与提供方命名空间', async () => {
  registerPluginLyricCandidateProvider('other', 'archive', {
    source: 'Archive',
    order: 10,
    // 故意更快完成，验证结果仍按 order 排列
    list: () => [{ id: 'lrc', title: 'Archive version' }],
    load: () => '[00:01.00]Archive',
  });
  registerPluginLyricCandidateProvider('local', 'files', {
    source: 'Local files',
    order: 5,
    list: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return [
        { id: 'lrc', title: 'Artist - Song.lrc' },
        { id: 'yrc', title: 'Artist - Song.yrc', wordTimed: true },
      ];
    },
    load: () => '[00:01.00]Local',
  });

  const offers = await listPluginLyricCandidates(context);
  assert.deepEqual(
    offers.map((offer) => offer.key),
    ['plugin-list/local/files/lrc', 'plugin-list/local/files/yrc', 'plugin-list/other/archive/lrc'],
  );
  assert.equal(offers[0].source, 'Local files');
  assert.equal(offers[1].wordTimed, true);
  assert.equal(offers[0].scrollable, true);
  assert.equal(
    getPluginLyricOfferKey({ pluginId: 'local', providerId: 'files', candidateId: 'lrc' }),
    offers[0].key,
  );
});

test('list 返回重复 id、超量或携带正文时整份作废并上报', async () => {
  const errors: string[] = [];
  const report = (_source: string, error: unknown) => errors.push(String(error));
  registerPluginLyricCandidateProvider(
    'local',
    'dup',
    {
      source: 'Dup',
      list: () => [
        { id: 'a', title: 'One' },
        { id: 'a', title: 'Two' },
      ],
      load: () => {
        throw new Error('must not load');
      },
    },
    report,
  );
  registerPluginLyricCandidateProvider(
    'local',
    'content',
    {
      source: 'Content',
      list: () => [{ id: 'a', title: 'One', content: '[00:01]x' }] as never,
      load: () => '',
    },
    report,
  );
  registerPluginLyricCandidateProvider(
    'local',
    'many',
    {
      source: 'Many',
      list: () => Array.from({ length: 65 }, (_, index) => ({ id: `v${index}`, title: 'x' })),
      load: () => '',
    },
    report,
  );
  assert.deepEqual(await listPluginLyricCandidates(context), []);
  assert.equal(errors.length, 3);
});

test('注册参数校验：source 必填、未知字段、order 与 automatic 类型', () => {
  const base = { source: 'S', list: () => [], load: () => '' };
  assert.throws(() => registerPluginLyricCandidateProvider('local', 'bad id', base));
  assert.throws(() => registerPluginLyricCandidateProvider('local', 'x', { ...base, source: ' ' }));
  assert.throws(() =>
    registerPluginLyricCandidateProvider('local', 'x', { ...base, match: () => true } as never),
  );
  assert.throws(() => registerPluginLyricCandidateProvider('local', 'x', { ...base, order: 1.5 }));
  assert.throws(() =>
    registerPluginLyricCandidateProvider('local', 'x', { ...base, automatic: 1 } as never),
  );
  assert.throws(() =>
    registerPluginLyricCandidateProvider('local', 'x', { source: 'S', list: () => [] } as never),
  );
  assert.equal(hasPluginLyricCandidateProviders(), false);
});

test('load 按版本 ID 读取并传入 candidateId；外部中止会同步中止插件 request.signal', async () => {
  let pluginSignal: AbortSignal | undefined;
  registerPluginLyricCandidateProvider('local', 'files', {
    source: 'Local files',
    list: () => [{ id: 'lrc', title: 'Song.lrc' }],
    load: ({ candidateId, request }) => {
      if (candidateId === 'lrc') return { content: '[00:01.00]Local LRC' };
      pluginSignal = request.signal;
      return new Promise(() => undefined);
    },
  });

  const loaded = await loadPluginLyricCandidate(context, {
    pluginId: 'local',
    providerId: 'files',
    candidateId: 'lrc',
    title: 'Song.lrc',
  });
  assert.equal(loaded?.decodeContent, '[00:01.00]Local LRC');
  assert.equal(loaded?.source, 'Local files');
  assert.equal(loaded?.candidateKey, 'plugin-list/local/files/lrc');

  const controller = new AbortController();
  const pending = loadPluginLyricCandidate(
    context,
    { pluginId: 'local', providerId: 'files', candidateId: 'slow' },
    controller.signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(pluginSignal?.aborted, true);
});

test('默认不参与自动匹配；automatic: true 时首个版本按 order 与解析器统一排队', async () => {
  registerPluginLyricCandidateProvider('local', 'passive', {
    source: 'Passive',
    order: 0,
    list: () => [{ id: 'one', title: 'One' }],
    load: () => '[00:01.00]Passive',
  });
  registerPluginLyricResolver('other', {
    id: 'resolver',
    order: 10,
    resolve: () => '[00:01.00]Resolver',
  });
  assert.equal((await resolvePluginLyric(context))?.decodeContent, '[00:01.00]Resolver');

  registerPluginLyricCandidateProvider('local', 'auto', {
    source: 'Automatic',
    order: 1,
    automatic: true,
    list: () => [
      { id: 'preferred', title: 'Preferred' },
      { id: 'second', title: 'Second' },
    ],
    load: ({ candidateId }) => `[00:01.00]${candidateId}`,
  });
  const result = await resolvePluginLyric(context);
  assert.equal(result?.decodeContent, '[00:01.00]preferred');
  assert.equal(result?.candidateKey, 'plugin-list/local/auto/preferred');
  assert.equal(result?.source, 'Automatic');
});

test('恢复记住的版本需重新 list 确认仍存在；提供方注销后不可用', async () => {
  let files = ['lrc', 'yrc'];
  registerPluginLyricCandidateProvider('local', 'files', {
    source: 'Local files',
    list: () => files.map((id) => ({ id, title: `Song.${id}` })),
    load: ({ candidateId }) => `[00:01.00]${candidateId}`,
  });
  const ref = { pluginId: 'local', providerId: 'files', candidateId: 'yrc' };
  assert.equal((await loadPluginLyricSelection(context, ref))?.decodeContent, '[00:01.00]yrc');
  files = ['lrc'];
  assert.equal(await loadPluginLyricSelection(context, ref), null);
  removeLyricResolversByPlugin('local');
  assert.equal(await loadPluginLyricSelection(context, { ...ref, candidateId: 'lrc' }), null);
});

test('提供方注册、替换与注销会通知监听方，dispose 不会误删同 id 的新注册', () => {
  let count = 0;
  const off = onPluginLyricCandidateProvidersChanged(() => {
    count += 1;
  });
  const definition = { source: 'S', list: () => [], load: () => '' };
  const disposeOld = registerPluginLyricCandidateProvider('local', 'files', definition);
  registerPluginLyricCandidateProvider('local', 'files', definition);
  disposeOld();
  assert.equal(hasPluginLyricCandidateProviders(), true);
  removeLyricResolversByPlugin('local');
  assert.equal(hasPluginLyricCandidateProviders(), false);
  off();
  registerPluginLyricCandidateProvider('local', 'files', definition);
  assert.equal(count, 3);
});

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

test('恢复已选版本时外部中止会同步中止插件 list/load 的 request.signal', async () => {
  const signals: AbortSignal[] = [];
  let listDone = false;
  registerPluginLyricCandidateProvider('local', 'files', {
    source: 'Local files',
    list: ({ request }) => {
      signals.push(request.signal);
      if (!listDone) return new Promise(() => undefined);
      return [{ id: 'lrc', title: 'Song.lrc' }];
    },
    load: ({ request }) => {
      signals.push(request.signal);
      return new Promise(() => undefined);
    },
  });
  const ref = { pluginId: 'local', providerId: 'files', candidateId: 'lrc' };

  // list 阶段被中止
  const listing = new AbortController();
  const first = loadPluginLyricSelection(context, ref, listing.signal);
  await tick();
  listing.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(signals[0].aborted, true);

  // load 阶段被中止
  listDone = true;
  const loading = new AbortController();
  const second = loadPluginLyricSelection(context, ref, loading.signal);
  await tick();
  assert.equal(signals.length, 3);
  loading.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal(signals[2].aborted, true);
});

test('自动匹配接收外部 signal，中止后插件 request.signal 同步中止且结果为 null', async () => {
  let pluginSignal: AbortSignal | undefined;
  registerPluginLyricCandidateProvider('local', 'auto', {
    source: 'Automatic',
    automatic: true,
    list: ({ request }) => {
      pluginSignal = request.signal;
      return new Promise(() => undefined);
    },
    load: () => '',
  });
  const controller = new AbortController();
  const pending = resolvePluginLyric(context, controller.signal);
  await tick();
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(pluginSignal?.aborted, true);
});

test('插件停用或同 id 重新注册会中止该提供方在途回调的 request.signal', async () => {
  const signals: AbortSignal[] = [];
  const definition = {
    source: 'Local files',
    list: ({ request }: { request: { signal: AbortSignal } }) => {
      signals.push(request.signal);
      return new Promise<never>(() => undefined);
    },
    load: () => '',
  };
  registerPluginLyricCandidateProvider('local', 'files', definition);
  const listing = listPluginLyricCandidates(context);
  await tick();
  removeLyricResolversByPlugin('local');
  assert.equal(signals[0].aborted, true);
  assert.deepEqual(await listing, []);

  registerPluginLyricCandidateProvider('local', 'files', definition);
  const replaced = loadPluginLyricSelection(context, {
    pluginId: 'local',
    providerId: 'files',
    candidateId: 'lrc',
  });
  await tick();
  registerPluginLyricCandidateProvider('local', 'files', definition);
  assert.equal(signals[1].aborted, true);
  // 提供方注销引起的中止按不可用处理，不向调用方抛 AbortError
  assert.equal(await replaced, null);
});

test('自动匹配并发读取各提供方，按 order 取结果并中止其余在途读取', async () => {
  const started: string[] = [];
  let slowSignal: AbortSignal | undefined;
  registerPluginLyricCandidateProvider('local', 'first', {
    source: 'First',
    order: 1,
    automatic: true,
    list: async () => {
      started.push('first');
      await tick(40);
      return [{ id: 'a', title: 'A' }];
    },
    load: async () => {
      await tick(40);
      return '[00:01.00]first';
    },
  });
  registerPluginLyricCandidateProvider('other', 'second', {
    source: 'Second',
    order: 2,
    automatic: true,
    list: ({ request }) => {
      started.push('second');
      slowSignal = request.signal;
      return new Promise(() => undefined);
    },
    load: () => '',
  });
  const result = resolvePluginLyric(context);
  await tick();
  // 第一家尚未完成时第二家已开始，不再逐家串行
  assert.deepEqual(started, ['first', 'second']);
  assert.equal((await result)?.decodeContent, '[00:01.00]first');
  assert.equal(slowSignal?.aborted, true);
});

test('自动匹配中排在前面的提供方失败时，取后一家已并发完成的结果', async () => {
  const startedAt: number[] = [];
  registerPluginLyricCandidateProvider('local', 'empty', {
    source: 'Empty',
    order: 1,
    automatic: true,
    list: async () => {
      startedAt.push(Date.now());
      await tick(60);
      return [];
    },
    load: () => '',
  });
  registerPluginLyricCandidateProvider('other', 'hit', {
    source: 'Hit',
    order: 2,
    automatic: true,
    list: async () => {
      startedAt.push(Date.now());
      await tick(60);
      return [{ id: 'b', title: 'B' }];
    },
    load: () => '[00:01.00]hit',
  });
  const begin = Date.now();
  assert.equal((await resolvePluginLyric(context))?.decodeContent, '[00:01.00]hit');
  // 两家并发：总耗时接近单家耗时而非两家之和
  assert.ok(Date.now() - begin < 110, `耗时 ${Date.now() - begin}ms`);
  assert.equal(startedAt.length, 2);
});

test('自动匹配单个提供方的 list 与 load 共用 2.5 秒预算', async () => {
  let loadSignal: AbortSignal | undefined;
  registerPluginLyricCandidateProvider('local', 'slow', {
    source: 'Slow',
    automatic: true,
    list: async () => {
      await tick(2000);
      return [{ id: 'a', title: 'A' }];
    },
    load: ({ request }) => {
      loadSignal = request.signal;
      return new Promise(() => undefined);
    },
  });
  const begin = Date.now();
  assert.equal(await resolvePluginLyric(context), null);
  const elapsed = Date.now() - begin;
  // 旧实现 list 与 load 各自 2.5 秒，最坏约 4.5 秒；现在合计不超过一次超时
  assert.ok(elapsed < 2800, `耗时 ${elapsed}ms`);
  assert.equal(loadSignal?.aborted, true);
});
