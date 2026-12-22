import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import {
  applyDomainAffinityFailure,
  createDomainAffinityFailureRecorder,
  createDomainAffinitySuccessRecorder,
  getDomainAffinityScoreEntries,
  isDomainAffinityPlaybackFailure,
  parseDomainAffinityUrl,
  rankDomainAffinityUrls,
} from '../src/shared/domainAffinity.ts';

const urls = [
  'https://first.cdn.test/song.mp3?key=ABC',
  'https://second.cdn.test/song.mp3?key=ABC',
  'https://third.cdn.test/song.mp3?key=ABC',
];

test('积分列表包含每个网络域名且始终高分在前，零分和即将扣分状态也展示', () => {
  const entries = getDomainAffinityScoreEntries(
    {
      'wifi-a': { 'low.test': 3, 'same.test': 8 },
      'wifi-b': { 'high.test': 20, 'same.test': 9, 'zero.test': 0, 'invalid.test': -1 },
    },
    {
      'wifi-a': { 'low.test': 1 },
      'wifi-b': { 'zero.test': 2 },
      'wifi-c': { 'failure-only.test': 1 },
    },
  );
  assert.deepEqual(
    entries.map((entry) => entry.score),
    [20, 9, 8, 3, 0, 0, 0],
  );
  assert.equal(
    entries.filter((entry) => entry.domain === 'same.test').length,
    2,
    '不同网络不能合并积分',
  );
  assert.deepEqual(entries[0], {
    networkKey: 'wifi-b',
    domain: 'high.test',
    score: 20,
    failures: 0,
    willDeduct: false,
  });
  assert.equal(entries.find((entry) => entry.domain === 'low.test').willDeduct, true);
  assert.deepEqual(
    entries.find((entry) => entry.domain === 'zero.test'),
    { networkKey: 'wifi-b', domain: 'zero.test', score: 0, failures: 2, willDeduct: true },
  );
  assert.equal(entries.find((entry) => entry.domain === 'failure-only.test').willDeduct, true);
  assert.deepEqual(getDomainAffinityScoreEntries({}, {}), []);
});

test('域名首次失败只记录，之后每次扣1分，最低0分且非法旧分数安全归零', () => {
  assert.deepEqual(applyDomainAffinityFailure(5, undefined), { score: 5, failures: 1 });
  assert.deepEqual(applyDomainAffinityFailure(5, 1), { score: 4, failures: 2 });
  assert.deepEqual(applyDomainAffinityFailure(1, 2), { score: 0, failures: 3 });
  assert.deepEqual(applyDomainAffinityFailure(0, 3), { score: 0, failures: 4 });
  assert.deepEqual(applyDomainAffinityFailure(-5, NaN), { score: 0, failures: 1 });
});

test('仅音源失败参与扣分，取消输出设备DSP定位和过期操作排除', () => {
  for (const error of [
    { errorCode: 'network', message: 'HTTP 403' },
    { errorCode: 'decode', message: '音频解码失败' },
    new Error('音源加载超时'),
  ])
    assert.equal(isDomainAffinityPlaybackFailure(error), true);
  for (const error of [
    undefined,
    '',
    new Error('AbortError'),
    new Error('load cancelled'),
    new Error('source switch preparation timed out'),
    new Error('stale source switch'),
    { errorCode: 'output-runtime', message: '发生错误' },
    { errorCode: 'dsp', message: '发生错误' },
    { errorCode: 'seek', message: '发生错误' },
    { errorCode: 'network', message: 'seek cancelled' },
  ])
    assert.equal(isDomainAffinityPlaybackFailure(error), false);
});

test('并发错误及Promise拒绝仅记一次失败，主窗口刷新不会再次扣分', async () => {
  let counts = 0;
  const context = { networkKey: 'wifi-a', urls };
  const recorder = createDomainAffinityFailureRecorder(
    async () => 'wifi-a',
    () => {
      counts += 1;
    },
  );
  await Promise.all([
    recorder(context, urls[0], 'load:1', new Error('HTTP 403')),
    recorder(context, urls[0], 'load:1', new Error('HTTP 403')),
  ]);
  assert.equal(counts, 1);
  const restored = createDomainAffinityFailureRecorder(
    async () => 'wifi-a',
    () => {
      counts += 1;
    },
  );
  await restored(structuredClone(context), urls[0], 'load:1', new Error('HTTP 403'));
  assert.equal(counts, 1);
  await recorder(context, urls[0], 'load:2', new Error('HTTP 403'));
  assert.equal(counts, 2);
});

test('切网、云盘、插件地址和取消不记失败，网络匹配后正常记录', async () => {
  let network = 'wifi-b';
  let counts = 0;
  const record = createDomainAffinityFailureRecorder(
    async () => network,
    () => {
      counts += 1;
    },
  );
  const context = { networkKey: 'wifi-a', urls };
  await record(context, urls[0], 'load:1', new Error('HTTP 403'));
  network = 'wifi-a';
  await record(null, urls[0], 'load:2', new Error('HTTP 403'));
  await record(context, 'https://plugin.cdn.test/song.mp3', 'load:3', new Error('HTTP 403'));
  await record(context, urls[0], 'load:4', new Error('load cancelled'));
  assert.equal(counts, 0);
  await record(context, urls[0], 'load:5', new Error('HTTP 403'));
  assert.equal(counts, 1);
});

test('总分严格超过100才启用，高分优先，同分保留API顺序', () => {
  for (const score of [0, 99, 100]) {
    assert.deepEqual(rankDomainAffinityUrls(urls, { 'second.cdn.test': score }), urls);
  }
  assert.deepEqual(rankDomainAffinityUrls(urls, { 'second.cdn.test': 101 }), [
    urls[1],
    urls[0],
    urls[2],
  ]);
  assert.deepEqual(
    rankDomainAffinityUrls(urls, {
      'first.cdn.test': 51,
      'second.cdn.test': 52,
      'third.cdn.test': 51,
    }),
    [urls[1], urls[0], urls[2]],
  );
  assert.deepEqual(rankDomainAffinityUrls(urls, { 'unused.cdn.test': 101 }), urls);
});

test('域名之后完整后缀必须完全一致，不同路径参数签名不改序', () => {
  const scores = { 'second.cdn.test': 101 };
  for (const suffix of [
    '/other.mp3?key=ABC',
    '/song.flac?key=ABC',
    '/song.mp3?key=abc',
    '/song.mp3?key=ABC&x=1',
    '/song.mp3?key=ABC#part',
  ]) {
    const candidates = [urls[0], `https://second.cdn.test${suffix}`];
    assert.deepEqual(rankDomainAffinityUrls(candidates, scores), candidates);
  }
  assert.deepEqual(rankDomainAffinityUrls(['invalid', urls[1]], scores), ['invalid', urls[1]]);
  assert.deepEqual(rankDomainAffinityUrls(urls, { 'second.cdn.test': NaN }), urls);
  assert.equal(parseDomainAffinityUrl('file:///song.mp3'), null);
  assert.equal(parseDomainAffinityUrl('https://127.0.0.1/song.mp3'), null);
  assert.deepEqual(parseDomainAffinityUrl('https://SECOND.cdn.test/song.mp3?x=%2f'), {
    domain: 'second.cdn.test',
    suffix: '/song.mp3?x=%2f',
  });
});

test('每次起播成功加一分，重复进度暂停恢复不重复，备用源仅为实际成功域名加分', async () => {
  const scores = {};
  const record = createDomainAffinitySuccessRecorder(
    async () => 'wifi-a',
    (network, domain) => {
      scores[network] ??= {};
      scores[network][domain] = (scores[network][domain] ?? 0) + 1;
    },
  );
  const context = { networkKey: 'wifi-a', urls };
  await record(context, urls[1], '1');
  await record(context, urls[1], '1');
  await record(context, urls[1], '2');
  assert.deepEqual(scores, { 'wifi-a': { 'second.cdn.test': 2 } });
  const restored = createDomainAffinitySuccessRecorder(
    async () => 'wifi-a',
    (network, domain) => {
      scores[network][domain] += 1;
    },
  );
  await restored(structuredClone(context), urls[1], '2');
  assert.equal(scores['wifi-a']['second.cdn.test'], 2, '主窗口刷新不重复计分');
});

test('不同Wi-Fi分开记分，切网期间的旧源、云盘和插件地址均不记分', async () => {
  let network = 'wifi-b';
  const scores = {};
  const record = createDomainAffinitySuccessRecorder(
    async () => network,
    (key, domain) => {
      scores[key] ??= {};
      scores[key][domain] = (scores[key][domain] ?? 0) + 1;
    },
  );
  await record({ networkKey: 'wifi-a', urls }, urls[0], '1');
  await record(null, urls[0], '2');
  await record({ networkKey: network, urls }, 'https://plugin.cdn.test/other.mp3', '3');
  assert.deepEqual(scores, {});
  await record({ networkKey: network, urls }, urls[0], '5');
  network = 'wifi-a';
  await record({ networkKey: network, urls }, urls[0], '6');
  assert.deepEqual(scores, {
    'wifi-b': { 'first.cdn.test': 1 },
    'wifi-a': { 'first.cdn.test': 1 },
  });
  const pending = record({ networkKey: network, urls }, urls[0], '7');
  network = 'wifi-b';
  await pending;
  assert.equal(
    scores['wifi-a']['first.cdn.test'],
    2,
    '已确认的成功归属不会因异步续体切网而改记到其他网络',
  );
  assert.equal(scores['wifi-b']['first.cdn.test'], 1);
});

const compile = (path, mocks = {}, window = {}) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', 'window', code)(
    (name) => {
      assert.ok(name in mocks, name);
      return mocks[name];
    },
    module,
    module.exports,
    window,
  );
  return module.exports;
};

const flushScoreTasks = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const scoreResetFixture = async ({
  clear = async () => {},
  network = async () => 'wifi-a',
} = {}) => {
  let options;
  let store;
  let clearCalls = 0;
  const api = compile(
    '../src/renderer/stores/domainAffinity.ts',
    {
      pinia: {
        defineStore: (_id, value) => {
          options = value;
          return () => store;
        },
      },
      './setting': { useSettingStore: () => ({ domainAffinityEnabled: true }) },
      './sqlitePersist': { waitForSqlitePersistHydration: async () => {} },
      '../../shared/domainAffinity': await import('../src/shared/domainAffinity.ts'),
    },
    { electron: { network: { getIdentity: network } } },
  );
  store = {
    ...options.state(),
    ...options.actions,
    $clearPersistedState: async () => {
      clearCalls += 1;
      await clear();
    },
  };
  return { api, options, store, clearCalls: () => clearCalls };
};

test('重置全部网络分数及失败记录，列表立即清空并显式删除持久化数据', async () => {
  const e = await scoreResetFixture();
  e.store.networks = { 'wifi-a': { 'a.test': 120 }, 'wifi-b': { 'b.test': 30 } };
  e.store.failureCounts = { 'wifi-a': { 'a.test': 1 }, 'wifi-b': { 'b.test': 3 } };
  assert.equal(e.options.getters.scoreEntries(e.store).length, 2);
  await e.store.resetScores();
  assert.deepEqual(e.store.networks, {});
  assert.deepEqual(e.store.failureCounts, {});
  assert.deepEqual(e.options.getters.scoreEntries(e.store), []);
  assert.equal(e.clearCalls(), 1);
  e.store.addSuccess('wifi-a', 'a.test');
  e.store.recordFailure('wifi-a', 'a.test');
  assert.equal(e.store.networks['wifi-a']['a.test'], 1, '重置后继续计分且首次失败重新豁免');
});

test('重置持久化失败时恢复原记录并允许再次重试', async () => {
  let rejectClear = true;
  const e = await scoreResetFixture({
    clear: async () => {
      if (rejectClear) throw new Error('SQLite 不可用');
    },
  });
  e.store.networks = { 'wifi-a': { 'a.test': 120 } };
  e.store.failureCounts = { 'wifi-a': { 'a.test': 1 } };
  await assert.rejects(e.store.resetScores(), /SQLite/);
  assert.deepEqual(e.store.networks, { 'wifi-a': { 'a.test': 120 } });
  assert.deepEqual(e.store.failureCounts, { 'wifi-a': { 'a.test': 1 } });
  rejectClear = false;
  await e.store.resetScores();
  assert.deepEqual(e.store.networks, {});
  assert.deepEqual(e.store.failureCounts, {});
  assert.equal(e.clearCalls(), 2);
});

test('重置期间重复调用只删除一次，期间新计分等待删除完成后正常累计', async () => {
  let finishClear;
  const e = await scoreResetFixture({
    clear: () =>
      new Promise((resolve) => {
        finishClear = resolve;
      }),
  });
  e.store.networks = { 'wifi-a': { 'first.cdn.test': 120 } };
  const first = e.store.resetScores();
  const second = e.store.resetScores();
  await flushScoreTasks();
  assert.equal(e.clearCalls(), 1);
  const success = e.api.createPlayerDomainAffinityRecorder();
  const freshScore = success({ networkKey: 'wifi-a', urls }, urls[0], 'fresh');
  await flushScoreTasks();
  assert.deepEqual(e.store.networks, {});
  finishClear();
  await Promise.all([first, second, freshScore]);
  assert.equal(e.store.networks['wifi-a']['first.cdn.test'], 1);
  assert.equal(e.clearCalls(), 1);
});

test('重置前已经在途的成功和失败不能在重置完成后重新填回积分', async () => {
  let holdNetwork = false;
  const pendingNetworks = [];
  const e = await scoreResetFixture({
    network: () =>
      holdNetwork
        ? new Promise((resolve) => pendingNetworks.push(resolve))
        : Promise.resolve('wifi-a'),
  });
  const success = e.api.createPlayerDomainAffinityRecorder();
  const failure = e.api.createPlayerDomainAffinityFailureRecorder();
  await flushScoreTasks();
  e.store.networks = { 'wifi-a': { 'first.cdn.test': 120 } };
  e.store.failureCounts = { 'wifi-a': { 'first.cdn.test': 1 } };
  holdNetwork = true;
  const context = { networkKey: 'wifi-a', urls };
  const oldSuccess = success(context, urls[0], 'old');
  const oldFailure = failure(context, urls[0], 'load:old', new Error('HTTP 403'));
  await flushScoreTasks();
  assert.equal(pendingNetworks.length, 2);
  await e.store.resetScores();
  pendingNetworks.forEach((resolve) => resolve('wifi-a'));
  await Promise.all([oldSuccess, oldFailure]);
  assert.deepEqual(e.store.networks, {});
  assert.deepEqual(e.store.failureCounts, {});
  holdNetwork = false;
  await success(context, urls[0], 'new');
  assert.equal(e.store.networks['wifi-a']['first.cdn.test'], 1);
  assert.equal(e.store.failureCounts['wifi-a']['first.cdn.test'], 0);
});

test('关闭排序或总分不足时真实计分入口仍加扣分、重置失败标记并持久化', async () => {
  const shared = await import('../src/shared/domainAffinity.ts');
  for (const [initialEnabled, total] of [
    [false, 104],
    [false, 3],
    [true, 3],
    [true, 99],
    [true, 100],
  ]) {
    let enabled = initialEnabled;
    let options;
    let store;
    const api = compile(
      '../src/renderer/stores/domainAffinity.ts',
      {
        pinia: {
          defineStore: (_id, value) => {
            options = value;
            return () => store;
          },
        },
        './setting': { useSettingStore: () => ({ domainAffinityEnabled: enabled }) },
        './sqlitePersist': { waitForSqlitePersistHydration: async () => {} },
        '../../shared/domainAffinity': shared,
      },
      { electron: { network: { getIdentity: async () => 'wifi-a' } } },
    );
    store = { ...options.state(), ...options.actions };
    const domain = 'first.cdn.test';
    store.networks['wifi-a'] = { [domain]: 3, 'second.cdn.test': total - 3 };
    const source = await store.rankSource({
      url: urls[0],
      urls,
      sourceKind: 'catalog',
      quality: '128',
      effect: 'none',
      loudness: null,
    });
    assert.deepEqual(source.urls, urls, `开关 ${enabled}、总分 ${total} 时不重排`);
    assert.equal(source.domainAffinity.networkKey, 'wifi-a');
    const success = api.createPlayerDomainAffinityRecorder();
    const failure = api.createPlayerDomainAffinityFailureRecorder();
    await success(source.domainAffinity, urls[0], '1');
    assert.equal(store.networks['wifi-a'][domain], 4, '关闭排序或低分仍成功加1');
    await failure(source.domainAffinity, urls[0], 'load:1', new Error('HTTP 403'));
    assert.equal(store.failureCounts['wifi-a'][domain], 1);
    assert.equal(store.networks['wifi-a'][domain], 4, '首次失败不扣分');
    await failure(source.domainAffinity, urls[0], 'load:2', new Error('HTTP 403'));
    assert.equal(store.networks['wifi-a'][domain], 3, '第二次失败扣1，与排序条件无关');
    const pendingSuccess = success(source.domainAffinity, urls[0], '2');
    enabled = !enabled;
    await pendingSuccess;
    assert.equal(store.networks['wifi-a'][domain], 4, '计分途中切换排序开关也正常加分');
    assert.equal(store.failureCounts['wifi-a'][domain], 0, '成功后正常重置失败标记');
    await failure(source.domainAffinity, urls[0], 'load:3', new Error('HTTP 403'));
    assert.equal(store.networks['wifi-a'][domain], 4);
    const pendingFailure = failure(source.domainAffinity, urls[0], 'load:4', new Error('HTTP 403'));
    enabled = !enabled;
    await pendingFailure;
    assert.equal(store.networks['wifi-a'][domain], 3, '计分途中切换排序开关也正常扣分');
    const saved = JSON.parse(
      JSON.stringify({ networks: store.networks, failureCounts: store.failureCounts }),
    );
    assert.equal(saved.networks['wifi-a'][domain], 3);
    assert.equal(saved.failureCounts['wifi-a'][domain], 2);
    assert.equal(options.persist, true);
  }
});

test('连续失败次数按网络和域名持久化，成功重置失败标记，扣分跌至100停止排序', async () => {
  let options;
  compile('../src/renderer/stores/domainAffinity.ts', {
    pinia: {
      defineStore: (_id, value) => {
        options = value;
        return () => ({});
      },
    },
    './setting': { useSettingStore: () => ({ domainAffinityEnabled: true }) },
    './sqlitePersist': { waitForSqlitePersistHydration: async () => {} },
    '../../shared/domainAffinity': await import('../src/shared/domainAffinity.ts'),
  });
  const store = { ...options.state(), ...options.actions };
  const domain = 'second.cdn.test';
  store.networks['wifi-a'] = { [domain]: 101 };
  store.recordFailure('wifi-a', domain);
  assert.equal(store.networks['wifi-a'][domain], 101);
  assert.equal(store.failureCounts['wifi-a'][domain], 1);
  store.recordFailure('wifi-a', domain);
  assert.equal(store.networks['wifi-a'][domain], 100);
  assert.deepEqual(rankDomainAffinityUrls(urls, store.networks['wifi-a']), urls);
  store.addSuccess('wifi-a', domain);
  assert.equal(store.networks['wifi-a'][domain], 101);
  assert.equal(store.failureCounts['wifi-a'][domain], 0, '成功后重置连续失败标记');
  store.recordFailure('wifi-a', domain);
  assert.equal(store.networks['wifi-a'][domain], 101, '成功后的首次失败重新豁免扣分');
  assert.equal(store.failureCounts['wifi-a'][domain], 1);
  store.recordFailure('wifi-a', domain);
  assert.equal(store.networks['wifi-a'][domain], 100, '第二次连续失败才扣分');
  assert.equal(store.failureCounts['wifi-a'][domain], 2);
  store.networks['wifi-b'] = { [domain]: 5 };
  store.recordFailure('wifi-b', domain);
  assert.equal(store.networks['wifi-b'][domain], 5, '另一个Wi-Fi首次失败不扣分');
  store.recordFailure('wifi-a', 'third.cdn.test');
  assert.equal(store.networks['wifi-a']['third.cdn.test'], 0);
  const restored = {
    ...options.state(),
    ...JSON.parse(JSON.stringify({ networks: store.networks, failureCounts: store.failureCounts })),
    ...options.actions,
  };
  restored.recordFailure('wifi-b', domain);
  assert.equal(restored.networks['wifi-b'][domain], 4, '重启后不再次豁免首次失败');
  restored.recordFailure('wifi-a', 'third.cdn.test');
  assert.equal(restored.networks['wifi-a']['third.cdn.test'], 0, '零分仍记录失败但不扣成负数');
  restored.addSuccess('wifi-a', domain);
  assert.equal(restored.failureCounts['wifi-a'][domain], 0);
  assert.equal(restored.failureCounts['wifi-b'][domain], 2, '不重置其他网络的失败标记');
  assert.equal(restored.failureCounts['wifi-a']['third.cdn.test'], 2, '不重置其他域名的失败标记');
  const afterSuccess = {
    ...options.state(),
    ...JSON.parse(
      JSON.stringify({ networks: restored.networks, failureCounts: restored.failureCounts }),
    ),
    ...options.actions,
  };
  const scoreAfterSuccess = afterSuccess.networks['wifi-a'][domain];
  afterSuccess.recordFailure('wifi-a', domain);
  assert.equal(
    afterSuccess.networks['wifi-a'][domain],
    scoreAfterSuccess,
    '成功后的重置状态重启后仍然生效',
  );
  assert.equal(afterSuccess.failureCounts['wifi-a'][domain], 1);
  assert.equal(options.persist, true);
});

test('计分store持久化，排序同步更新主备源和MKV音轨，关闭排序仍建立网络上下文', async () => {
  let enabled = true;
  let networkKey = 'wifi-a';
  let requests = 0;
  let hydration = 0;
  let options;
  const shared = await import('../src/shared/domainAffinity.ts');
  compile(
    '../src/renderer/stores/domainAffinity.ts',
    {
      pinia: {
        defineStore: (_id, value) => {
          options = value;
          return () => ({});
        },
      },
      './setting': { useSettingStore: () => ({ domainAffinityEnabled: enabled }) },
      './sqlitePersist': {
        waitForSqlitePersistHydration: async () => {
          hydration += 1;
        },
      },
      '../../shared/domainAffinity': shared,
    },
    {
      electron: {
        network: {
          getIdentity: async () => {
            requests += 1;
            return networkKey;
          },
        },
      },
    },
  );
  assert.equal(options.persist, true);
  const store = { ...options.state(), ...options.actions };
  for (let i = 0; i < 101; i++) store.addSuccess('wifi-a', 'second.cdn.test');
  const source = {
    url: urls[0],
    urls,
    source: { url: urls[0], audioTrackId: 2 },
    sources: urls.map((url) => ({ url, audioTrackId: 2 })),
    quality: '128',
    effect: 'vocal',
    loudness: null,
  };
  const ranked = await store.rankSource(source);
  assert.equal(ranked.url, urls[1]);
  assert.equal(ranked.source.url, urls[1]);
  assert.equal(ranked.source.audioTrackId, 2);
  assert.equal(ranked.audioTrackId, 2);
  assert.deepEqual(
    ranked.sources.map((item) => item.url),
    ranked.urls,
  );
  assert.equal(ranked.domainAffinity.networkKey, 'wifi-a');
  assert.deepEqual(source.urls, urls);
  enabled = false;
  const unranked = await store.rankSource(source);
  assert.equal(unranked.url, urls[0]);
  assert.deepEqual(unranked.urls, urls);
  assert.deepEqual(
    unranked.sources.map((item) => item.url),
    urls,
  );
  assert.equal(unranked.domainAffinity.networkKey, 'wifi-a', '关闭开关仍提供加扣分所需网络上下文');
  assert.equal(requests, 2);
  assert.equal(hydration, 2);
  enabled = true;
  networkKey = 'wifi-b';
  const anotherWifi = await store.rankSource(source);
  assert.equal(anotherWifi.url, urls[0], '新Wi-Fi不能沿用旧Wi-Fi的高分域名');
  assert.equal(anotherWifi.domainAffinity.networkKey, 'wifi-b');
  networkKey = null;
  assert.equal(
    await store.rankSource(source),
    source,
    '无法识别网络时保持API顺序且不绑定计分上下文',
  );
});

test('执行真实播放进度回调：加载暂停失败seek和云盘不加分，实际播放只加一次', async () => {
  const source = readFileSync(new URL('../src/renderer/stores/player.ts', import.meta.url), 'utf8');
  const block = source.slice(
    source.indexOf('timeUpdate: (currentTime, payload)'),
    source.indexOf('durationChange:'),
  );
  const state = {
    currentTime: 0,
    nativeTrackSeq: 1,
    awaitingTrackLoad: true,
    nativeSeekActive: false,
    seekTargetTime: null,
    currentResolvedSourceKind: 'catalog',
    currentDomainAffinity: { networkKey: 'wifi-a', urls },
    currentAudioUrl: urls[0],
    nativePlaybackEventRevision: 0,
  };
  let failed = false;
  let playing = true;
  const scores = [];
  const mocks = {
    state,
    getPlaybackHasFailed: () => failed,
    getPlaybackIsPlaying: () => playing,
    isCurrentNativePlaybackContext: (payload) => payload?.trackSeq === state.nativeTrackSeq,
    matchesPendingSeekTarget: () => true,
    recordDomainAffinitySuccess: createDomainAffinitySuccessRecorder(
      async () => 'wifi-a',
      (network, domain) => scores.push([network, domain]),
    ),
    settingStore: { domainAffinityEnabled: false },
    listeningTimeManager: { tick() {} },
    localListenHistory: { tick() {} },
    playbackManager: { prepareGaplessNext() {} },
    emitPlayerEvent() {},
    engine: { updateMediaPlaybackState() {} },
    buildMediaState: () => ({}),
  };
  const code = transformSync(
    `
    let lastEventTimeUpdate = 0, lastMediaSessionSync = 0;
    const EVENT_TIMEUPDATE_MS = 1000, MEDIA_SESSION_SYNC_MS = 2000;
    return { ${block} };
  `,
    { loader: 'ts' },
  ).code;
  const events = new Function(...Object.keys(mocks), code)(...Object.values(mocks));
  const tick = async (time, payload = { trackSeq: 1 }) => {
    events.timeUpdate(time, payload);
    await Promise.resolve();
    await Promise.resolve();
  };
  await tick(1);
  state.awaitingTrackLoad = false;
  playing = false;
  await tick(2);
  playing = true;
  failed = true;
  await tick(3);
  failed = false;
  state.nativeSeekActive = true;
  await tick(4);
  state.nativeSeekActive = false;
  state.currentResolvedSourceKind = 'cloud';
  await tick(5);
  state.currentResolvedSourceKind = 'catalog';
  await tick(6, {});
  await tick(7, { trackSeq: 2 });
  assert.deepEqual(scores, []);
  await tick(8);
  await tick(9);
  assert.deepEqual(scores, [['wifi-a', 'first.cdn.test']]);
});

test('播放确认点仅接受实际原生时间推进，云盘插件MV无计分入口', () => {
  const source = readFileSync(new URL('../src/renderer/stores/player.ts', import.meta.url), 'utf8');
  const block = source.slice(
    source.indexOf('timeUpdate: (currentTime, payload)'),
    source.indexOf('durationChange:'),
  );
  assert.match(block, /contextualTrackSeq > 0/);
  assert.match(block, /currentTime > previousTime \+ 0\.001/);
  assert.match(block, /getPlaybackIsPlaying\(state\)/);
  assert.match(block, /state\.currentResolvedSourceKind === 'catalog'/);
  assert.match(block, /recordDomainAffinitySuccess\(/);
  const resolver = readFileSync(
    new URL('../src/renderer/stores/player/resolver.ts', import.meta.url),
    'utf8',
  );
  assert.match(resolver, /stage === 'catalog'\s*&&\s*candidate\.sourceKind === 'catalog'/);
  assert.match(resolver, /track\.source !== 'cloud'\s*&&\s*rankCatalogSource/);
});

test('关闭排序或预算超时不阻塞起播，保持API顺序且后台继续异步核验网络计分', async () => {
  const shared = await import('../src/shared/domainAffinity.ts');
  let enabled = false;
  let currentNetwork = 'wifi-a';
  let holdFirst = true;
  let finishSlowNetwork;
  let options;
  let store;
  const api = compile(
    '../src/renderer/stores/domainAffinity.ts',
    {
      pinia: {
        defineStore: (_id, value) => {
          options = value;
          return () => store;
        },
      },
      './setting': { useSettingStore: () => ({ domainAffinityEnabled: enabled }) },
      './sqlitePersist': { waitForSqlitePersistHydration: async () => {} },
      '../../shared/domainAffinity': shared,
    },
    {
      electron: {
        network: {
          getIdentity: () => {
            if (holdFirst) {
              holdFirst = false;
              return new Promise((resolve) => {
                finishSlowNetwork = resolve;
              });
            }
            return Promise.resolve(currentNetwork);
          },
        },
      },
    },
  );
  store = { ...options.state(), ...options.actions };
  for (let i = 0; i < 101; i++) store.addSuccess('wifi-a', 'second.cdn.test');

  const rawSource = {
    url: urls[0],
    urls,
    sourceKind: 'catalog',
    quality: '128',
    effect: 'none',
    loudness: null,
  };

  // 1) 关闭排序时慢网络查询绝不等待，直接返回 API 原顺序并挂起 pendingNetworkId
  const startedDisabled = performance.now();
  const unranked = await store.rankSource(rawSource);
  assert.ok(performance.now() - startedDisabled < 80, '关闭排序不得阻塞等待慢网络查询');
  assert.equal(unranked.url, urls[0]);
  assert.deepEqual(unranked.urls, urls);
  assert.equal(unranked.domainAffinity.networkKey, null);
  assert.equal(typeof unranked.domainAffinity.pendingNetworkId, 'number');

  // 挂起期间触发计分，待后台网络识别完成后自动核验当前网络并计分
  const contextUpdates = [];
  const success = api.createPlayerDomainAffinityRecorder((_prev, next) =>
    contextUpdates.push(next),
  );
  const failure = api.createPlayerDomainAffinityFailureRecorder((_prev, next) =>
    contextUpdates.push(next),
  );
  const pendingScore = success(unranked.domainAffinity, urls[0], '1:1');
  finishSlowNetwork('wifi-a');
  await pendingScore;
  assert.equal(store.networks['wifi-a']['first.cdn.test'], 1);
  assert.equal(contextUpdates.at(-1).networkKey, 'wifi-a');
  assert.equal(contextUpdates.at(-1).pendingNetworkId, undefined);

  // 2) 开启排序且存在高分网络时，超过短预算同样保留 API 原顺序不阻塞，且切网时不误计
  enabled = true;
  holdFirst = true;
  const startedEnabled = performance.now();
  const timedOut = await store.rankSource(rawSource, { rankTimeoutMs: 15 });
  assert.ok(performance.now() - startedEnabled < 120, '开启排序超时后应立即按预算返回');
  assert.equal(timedOut.url, urls[0], '超时保留 API 原顺序');
  assert.equal(timedOut.domainAffinity.networkKey, null);
  currentNetwork = 'wifi-b';
  const pendingFail = failure(timedOut.domainAffinity, urls[0], 'load:9', new Error('HTTP 403'));
  finishSlowNetwork('wifi-a');
  await pendingFail;
  assert.equal(store.failureCounts['wifi-a']?.['first.cdn.test'] ?? 0, 0, '切网后不误扣分');

  // 3) 并行预取在 rankSource 之前就绪时，直接命中高分排序
  currentNetwork = 'wifi-a';
  const prefetched = store.prefetchNetworkIdentity();
  await prefetched;
  const ranked = await store.rankSource(rawSource, {
    networkKeyPromise: prefetched,
    rankTimeoutMs: 15,
  });
  assert.equal(ranked.url, urls[1], '并行预取完成时直接按高分域名排序');
  assert.equal(ranked.domainAffinity.networkKey, 'wifi-a');
});

test('相同 trackSeq 与 URL 在无缝换源开启新加载代次时正常加分并重置连续失败，暂停恢复仍去重', async () => {
  const source = readFileSync(new URL('../src/renderer/stores/player.ts', import.meta.url), 'utf8');
  const block = source.slice(
    source.indexOf('timeUpdate: (currentTime, payload)'),
    source.indexOf('durationChange:'),
  );
  const state = {
    currentTime: 0,
    nativeTrackSeq: 10,
    domainAffinityAttemptSeq: 1,
    awaitingTrackLoad: false,
    nativeSeekActive: false,
    seekTargetTime: null,
    currentResolvedSourceKind: 'catalog',
    currentDomainAffinity: { networkKey: 'wifi-a', urls },
    currentAudioUrl: urls[0],
    nativePlaybackEventRevision: 0,
  };
  const scores = { 'wifi-a': { 'first.cdn.test': 0 } };
  const failures = { 'wifi-a': { 'first.cdn.test': 0 } };
  let playing = true;
  const mocks = {
    state,
    getPlaybackHasFailed: () => false,
    getPlaybackIsPlaying: () => playing,
    isCurrentNativePlaybackContext: (payload) => payload?.trackSeq === state.nativeTrackSeq,
    matchesPendingSeekTarget: () => true,
    recordDomainAffinitySuccess: createDomainAffinitySuccessRecorder(
      async () => 'wifi-a',
      (network, domain) => {
        scores[network][domain] = (scores[network][domain] ?? 0) + 1;
        failures[network][domain] = 0;
      },
    ),
    settingStore: { domainAffinityEnabled: true },
    listeningTimeManager: { tick() {} },
    localListenHistory: { tick() {} },
    playbackManager: { prepareGaplessNext() {} },
    emitPlayerEvent() {},
    engine: { updateMediaPlaybackState() {} },
    buildMediaState: () => ({}),
  };
  const code = transformSync(
    `
    let lastEventTimeUpdate = 0, lastMediaSessionSync = 0;
    const EVENT_TIMEUPDATE_MS = 1000, MEDIA_SESSION_SYNC_MS = 2000;
    return { ${block} };
  `,
    { loader: 'ts' },
  ).code;
  const events = new Function(...Object.keys(mocks), code)(...Object.values(mocks));
  const tick = async (time) => {
    events.timeUpdate(time, { trackSeq: 10 });
    await flushScoreTasks();
  };

  // 第 1 次播放成功加 1 分
  await tick(1);
  assert.equal(scores['wifi-a']['first.cdn.test'], 1);

  // 暂停再恢复（相同 trackSeq 与 domainAffinityAttemptSeq）不得重复计分
  playing = false;
  await tick(2);
  playing = true;
  await tick(3);
  assert.equal(scores['wifi-a']['first.cdn.test'], 1, '暂停恢复保持去重不刷分');

  // 模拟中间该域名出现连续失败，随后同曲无缝换源切回同一 URL（trackSeq 仍为 10，attemptSeq 递增）
  failures['wifi-a']['first.cdn.test'] = 2;
  state.domainAffinityAttemptSeq = 2;
  await tick(4);
  assert.equal(scores['wifi-a']['first.cdn.test'], 2, '无缝换源切回同地址应计入新加载尝试');
  assert.equal(failures['wifi-a']['first.cdn.test'], 0, '新加载尝试成功应清空连续失败标记');
});
