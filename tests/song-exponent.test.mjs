import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const evaluate = (source, dependencies = {}) => {
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
  )(
    (id) => {
      assert.ok(id in dependencies, `未提供依赖：${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
  );
  return module.exports;
};
const utils = evaluate(read('src/renderer/utils/songExponent.ts'));
const composableSource = read('src/renderer/composables/useSongExponent.ts');
const {
  songExponentDate,
  parseSongExponentBase,
  parseSongExponentRanks,
  parseSongExponentTrend,
  createSongExponentChart,
  formatSongExponentNumber,
  formatSongListenerCount,
} = utils;

// 保留实测公开字段，避免用测试构造的简化响应掩盖协议差异。
const baseResponse = {
  status: 1,
  errcode: 0,
  data: {
    mixsongid: 312274678,
    date: '2026-12-18',
    rank: 156,
    rank_diff: 32,
    exponent: 25454.05,
    exponent_diff: '1702.59',
    listener_num: 55747109,
    listener_num_incr: 14572,
  },
};
const ranksResponse = {
  status: 1,
  errcode: 0,
  data: {
    normal_list: [
      {
        rank_id: 8888,
        rank_name: '酷狗TOP500',
        highest_rank: 9,
        rank_times: 1330,
        rank_sort_list: [
          { cid: 230739, publish_date: '2026-12-19 09:22:26', sort: 320 },
          { cid: 229793, publish_date: '2026-12-18 08:30:00', sort: 330 },
        ],
      },
    ],
    custom_list: [{ aggregation: null, stats_list: [], stats_key: 'song_kg_rank_cn_style' }],
  },
};
const trendResponse = {
  status: 1,
  data: {
    lists: [
      { date: 1797004800, exponent: 27184.75 },
      { date: 1797523200, exponent: 25454.05 },
    ],
    count: 2,
  },
};
const expectedBase = {
  date: '2026-12-18',
  rank: 156,
  rankDiff: 32,
  exponent: 25454.05,
  exponentDiff: 1702.59,
  listenerNum: 55747109,
  listenerNumIncr: 14572,
};
const expectedRanks = [
  {
    key: '8888:酷狗TOP500',
    name: '酷狗TOP500',
    highestRank: 9,
    rankTimes: 1330,
    history: [
      { key: '230739:2026-12-19:320', date: '2026-12-19', rank: 320 },
      { key: '229793:2026-12-18:330', date: '2026-12-18', rank: 330 },
    ],
  },
];
const expectedTrend = [
  { date: '2026-12-12', exponent: 27184.75 },
  { date: '2026-12-18', exponent: 25454.05 },
];
const success = (data) => ({ status: 1, errcode: 0, data });
const trendWith = (exponent) => success({ lists: [{ date: '2026-12-18', exponent }] });
const kinds = ['base', 'ranks', 'trend'];
const names = { base: '基础指数', ranks: '榜单', trend: '趋势' };
const responses = { base: baseResponse, ranks: ranksResponse, trend: trendResponse };
const expected = { base: expectedBase, ranks: expectedRanks, trend: expectedTrend };
const empties = { base: null, ranks: [], trend: [] };
const flags = {
  base: ['loadingBase', 'errorBase'],
  ranks: ['loadingRanks', 'errorRanks'],
  trend: ['loadingTrend', 'errorTrend'],
};
const retries = { base: 'retryBase', ranks: 'retryRanks', trend: 'retryTrend' };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// 只推进确定数量的微任务，不使用计时器、轮询或真实网络。
async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function fixture(t, { id = '312274678', enabled = true } = {}) {
  const scope = vue.effectScope();
  const unmounts = [];
  const songId = vue.ref(id);
  const active = vue.ref(enabled);
  const calls = { base: [], ranks: [], trend: [] };
  const request =
    (kind) =>
    (...args) => {
      const pending = { args, ...deferred() };
      calls[kind].push(pending);
      return pending.promise;
    };
  const { useSongExponent } = evaluate(composableSource, {
    vue: { ...vue, onBeforeUnmount: (fn) => unmounts.push(fn) },
    '@/api/music': {
      getSongExponent: request('base'),
      getSongExponentRank: request('ranks'),
      getSongExponentTrend: request('trend'),
    },
    '@/utils/songExponent': utils,
  });
  const view = scope.run(() =>
    useSongExponent({ songId: () => songId.value, enabled: () => active.value }),
  );
  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    unmounts.forEach((fn) => fn());
    scope.stop();
  };
  t.after(unmount);
  return { view, songId, enabled: active, calls, unmount };
}

function assertCounts(f, base, ranks, trend) {
  assert.deepEqual(
    kinds.map((kind) => f.calls[kind].length),
    [base, ranks, trend],
  );
}

function assertValues(f, values = expected) {
  for (const kind of kinds) assert.deepEqual(f.view[kind].value, values[kind], names[kind]);
}

function assertFlags(f, loading = false, error = false) {
  for (const kind of kinds) {
    const [loadingKey, errorKey] = flags[kind];
    assert.equal(f.view[loadingKey].value, loading, `${names[kind]}加载状态`);
    assert.equal(f.view[errorKey].value, error, `${names[kind]}错误状态`);
  }
}

function resolveAll(f, index = 0, payloads = responses) {
  for (const kind of kinds) f.calls[kind][index].resolve(payloads[kind]);
}

test('解析实测基础指数，数字字符串转为数字且不泄露原始字段', () => {
  assert.deepEqual(parseSongExponentBase(baseResponse), expectedBase);
  const data = Object.fromEntries(
    Object.entries(baseResponse.data).map(([key, value]) => [key, String(value)]),
  );
  assert.deepEqual(parseSongExponentBase({ status: '1', errcode: '0', data }), expectedBase);
});

test('缺失字段保持空值，不能根据差值或日期伪造基础指数', () => {
  assert.equal(parseSongExponentBase(success({ date: '2026-12-18', exponent_diff: 15 })), null);
  assert.deepEqual(parseSongExponentBase(success({ exponent: 1 })), {
    date: '',
    rank: null,
    rankDiff: null,
    exponent: 1,
    exponentDiff: null,
    listenerNum: null,
    listenerNumIncr: null,
  });
});

test('零指数与零听众是真实数据，零排名不伪装成有效名次，负差值保留', () => {
  assert.deepEqual(
    parseSongExponentBase(
      success({
        rank: '0',
        rank_diff: '-32',
        exponent: '0',
        exponent_diff: '-1702.59',
        listener_num: 0,
        listener_num_incr: '-14572',
      }),
    ),
    {
      date: '',
      rank: null,
      rankDiff: -32,
      exponent: 0,
      exponentDiff: -1702.59,
      listenerNum: 0,
      listenerNumIncr: -14572,
    },
  );
  const zeroDiffs = parseSongExponentBase(
    success({ rank: 1, rank_diff: 0, exponent_diff: '0', listener_num_incr: 0 }),
  );
  assert.equal(zeroDiffs.rankDiff, 0);
  assert.equal(zeroDiffs.exponentDiff, 0);
  assert.equal(zeroDiffs.listenerNumIncr, 0);
});

test('无效数字不转成零，负排名与负累计值不生成数据', () => {
  for (const value of [
    undefined,
    null,
    '',
    ' ',
    '无效',
    'NaN',
    'Infinity',
    NaN,
    Infinity,
    -Infinity,
    true,
    false,
    {},
    [],
  ]) {
    assert.equal(
      parseSongExponentBase(success({ rank: value, exponent: value, listener_num: value })),
      null,
    );
    const parsed = parseSongExponentBase(
      success({ rank: 1, rank_diff: value, exponent_diff: value, listener_num_incr: value }),
    );
    assert.equal(parsed.rankDiff, null);
    assert.equal(parsed.exponentDiff, null);
    assert.equal(parsed.listenerNumIncr, null);
  }
  assert.equal(parseSongExponentBase(success({ rank: -1, exponent: -1, listener_num: -1 })), null);
});

for (const [name, parse] of [
  ['基础指数', parseSongExponentBase],
  ['榜单', parseSongExponentRanks],
  ['趋势', parseSongExponentTrend],
]) {
  test(`${name}业务错误抛出异常，不当成有效空数据`, () => {
    for (const payload of [
      undefined,
      null,
      [],
      {},
      { status: 0, data: {} },
      { status: 2, data: {} },
      { status: 1, errcode: 20010, data: {} },
      { status: 1, error_code: '20010', data: {} },
      { status: 1, err_code: 20010, data: {} },
    ]) {
      assert.throws(() => parse(payload), /歌曲指数数据加载失败/);
    }
  });

  test(`${name}有效空响应返回空值而非伪造项目`, () => {
    for (const data of [undefined, null, {}, [], '无效']) {
      assert.deepEqual(parse(success(data)), name === '基础指数' ? null : []);
    }
  });
}

test('实测榜单按日期倒序，空自定义统计组不生成空卡片', () => {
  assert.deepEqual(parseSongExponentRanks(ranksResponse), expectedRanks);
});

test('榜单解析数字字符串、排序去重，并忽略无效榜单与历史', () => {
  const first = { cid: '2', publish_date: '2026-12-18 08:30:00', sort: '330' };
  const second = { cid: 3, publish_date: '2026-12-19', sort: '320' };
  const rank = {
    rank_id: '8888',
    rank_name: ' 酷狗TOP500 ',
    highest_rank: '9',
    rank_times: '0',
    rank_sort_list: [
      first,
      second,
      first,
      null,
      {},
      { publish_date: '2026-02-30', sort: 1 },
      { publish_date: '2026-12-17', sort: 0 },
      { publish_date: '2026-12-17', sort: -1 },
      { publish_date: '2026-12-17', sort: '无效' },
    ],
  };
  assert.deepEqual(
    parseSongExponentRanks(success({ normal_list: [null, {}, { rank_name: ' ' }, rank, rank] })),
    [
      {
        key: '8888:酷狗TOP500',
        name: '酷狗TOP500',
        highestRank: 9,
        rankTimes: 0,
        history: [
          { key: '3:2026-12-19:320', date: '2026-12-19', rank: 320 },
          { key: '2:2026-12-18:330', date: '2026-12-18', rank: 330 },
        ],
      },
    ],
  );
});

test('自定义榜单只读取公开榜单字段，缺失统计不补零', () => {
  const parsed = parseSongExponentRanks(
    success({
      custom_list: [
        { aggregation: null, stats_list: [], stats_key: 'song_kg_rank_cn_style' },
        { rank_id: 1, rank_name: '直接榜单', highest_rank: 0, rank_times: '无效' },
        { stats_list: [{ rank_id: 2, rank_name: '统计榜单' }, null, {}] },
      ],
    }),
  );
  assert.deepEqual(parsed, [
    { key: '1:直接榜单', name: '直接榜单', highestRank: null, rankTimes: null, history: [] },
    { key: '2:统计榜单', name: '统计榜单', highestRank: null, rankTimes: null, history: [] },
  ]);
});

test('实测趋势时间戳转换成北京时间十二月十二日和十八日', () => {
  assert.deepEqual(parseSongExponentTrend(trendResponse), expectedTrend);
});

test('趋势按日期升序且同日取最后一个有效值，无效日期与指数被丢弃', () => {
  assert.deepEqual(
    parseSongExponentTrend(
      success({
        lists: [
          { date: '2026-12-18', exponent: '20' },
          { date: '2026-12-12', exponent: '0' },
          { date: '2026-12-18 10:00:00', exponent: '25.5' },
          { date: '2026-12-18', exponent: '无效' },
          null,
          {},
          { date: '2026-02-30', exponent: 1 },
          { date: '2026-12-19', exponent: -1 },
          { date: '2026-12-19', exponent: null },
          { date: '2026-12-19', exponent: '' },
          { date: '2026-12-19', exponent: true },
          { date: '2026-12-19', exponent: Infinity },
        ],
      }),
    ),
    [
      { date: '2026-12-12', exponent: 0 },
      { date: '2026-12-18', exponent: 25.5 },
    ],
  );
  assert.deepEqual(parseSongExponentTrend(success({ lists: {} })), []);
});

test('秒、毫秒与数字字符串时间戳跨日统一按北京日期，独立于客户端时区', () => {
  const previous = process.env.TZ;
  const timestamp = Date.parse('2026-12-17T16:30:00Z');
  try {
    for (const timezone of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai']) {
      process.env.TZ = timezone;
      for (const value of [
        timestamp,
        String(timestamp),
        timestamp / 1000,
        String(timestamp / 1000),
      ]) {
        assert.equal(songExponentDate(value), '2026-12-18');
      }
      assert.equal(songExponentDate(Date.parse('2026-12-17T15:59:59Z') / 1000), '2026-12-17');
      assert.equal(songExponentDate('2026-12-18 08:30:00'), '2026-12-18');
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('无效日期与占位日期返回空字符串，闰日按自然日校验', () => {
  for (const value of [
    undefined,
    null,
    '',
    ' ',
    '无效',
    '2026-02-29',
    '2026-02-30',
    '2026-13-01',
    '2026-12-32',
    '0000-00-00',
    0,
    -1,
    NaN,
    Infinity,
    1e20,
    true,
    {},
    [],
  ]) {
    assert.equal(songExponentDate(value), '');
  }
  assert.equal(songExponentDate('2024-02-29'), '2024-02-29');
});

function assertFiniteChart(points) {
  const chart = createSongExponentChart(points);
  assert.equal(chart.dots.length, points.length);
  for (const dot of chart.dots) {
    assert.ok(Number.isFinite(dot.x));
    assert.ok(Number.isFinite(dot.y));
    assert.ok(dot.x >= 8 && dot.x <= 792);
    assert.ok(dot.y >= 20 && dot.y <= 240);
  }
  for (const tick of chart.ticks) {
    assert.ok(Number.isFinite(tick.value));
    assert.ok(Number.isFinite(tick.y));
  }
  assert.doesNotMatch(`${chart.line} ${chart.area}`, /NaN|Infinity/);
  assert.ok(chart.labels.length <= 7);
  return chart;
}

test('空图表没有路径和标签，刻度仍保持有限数值', () => {
  const chart = assertFiniteChart([]);
  assert.equal(chart.line, '');
  assert.equal(chart.area, '');
  assert.deepEqual(chart.labels, []);
});

for (const [name, exponents] of [
  ['单点', [25454.05]],
  ['零单点', [0]],
  ['全零', [0, 0, 0]],
  ['等值', [25454.05, 25454.05, 25454.05]],
]) {
  test(`${name}图表坐标有限且标签保留端点`, () => {
    const points = exponents.map((exponent, index) => ({
      date: `2026-12-${12 + index}`,
      exponent,
    }));
    const chart = assertFiniteChart(points);
    assert.deepEqual(chart.labels, chart.dots);
    assert.match(chart.line, /^M /);
    assert.match(chart.area, / Z$/);
    if (exponents.every((value) => value === exponents[0])) {
      assert.equal(new Set(chart.dots.map((dot) => dot.y)).size, 1);
    }
  });
}

test('图表横坐标反映真实日期间隔，不将缺失日期伪造成等距数据', () => {
  const chart = assertFiniteChart([
    { date: '2026-12-12', exponent: 0 },
    { date: '2026-12-13', exponent: 20 },
    { date: '2026-12-18', exponent: 10 },
  ]);
  const [first, middle, last] = chart.dots;
  assert.ok(Math.abs((middle.x - first.x) / (last.x - first.x) - 1 / 6) < 1e-12);
  assert.ok(first.y > last.y && last.y > middle.y);
});

test('长趋势采样最多七个日期标签，并保留首尾数据点', () => {
  for (const count of [8, 9, 13, 29, 30, 31, 61, 90, 366]) {
    const points = Array.from({ length: count }, (_, index) => ({
      date: new Date(Date.UTC(2026, 10, 1 + index)).toISOString().slice(0, 10),
      exponent: index,
    }));
    const chart = assertFiniteChart(points);
    assert.deepEqual(chart.labels[0], chart.dots[0]);
    assert.deepEqual(chart.labels.at(-1), chart.dots.at(-1));
    assert.equal(new Set(chart.labels.map((point) => point.date)).size, chart.labels.length);
  }
});

test('听众数使用万亿单位，缺失值显示占位而零值正常显示', () => {
  assert.equal(formatSongListenerCount(55747109), '5574.7 万');
  assert.equal(formatSongListenerCount(100000000), '1.0 亿');
  assert.equal(formatSongListenerCount(10000), '1.0 万');
  assert.equal(formatSongListenerCount(9999), '9,999');
  assert.equal(formatSongListenerCount(0), '0');
  assert.equal(formatSongListenerCount(null), '—');
  assert.equal(formatSongExponentNumber(null), '—');
  assert.equal(formatSongExponentNumber(0), '0');
  assert.equal(formatSongExponentNumber(25454.05, 2), '25,454.05');
});

test('只有启用且有效数字歌曲编号时才调用三个接口，首次使用三十天窗口', async (t) => {
  const f = fixture(t, { enabled: false });
  assertCounts(f, 0, 0, 0);
  assertValues(f, empties);
  assertFlags(f);
  await f.view.reload();
  await Promise.all(kinds.map((kind) => f.view[retries[kind]]()));
  assertCounts(f, 0, 0, 0);
  f.enabled.value = true;
  assertCounts(f, 1, 1, 1);
  assert.deepEqual(f.calls.base[0].args, ['312274678']);
  assert.deepEqual(f.calls.ranks[0].args, ['312274678']);
  assert.deepEqual(f.calls.trend[0].args, ['312274678', 30]);
  assert.equal(f.view.days.value, 30);
  assertValues(f, empties);
  assertFlags(f, true);
  resolveAll(f);
  await flush();
  assertValues(f);
  assertFlags(f);
});

test('空值、零值、哈希及非规范数字编号不触发请求', async (t) => {
  for (const id of ['', '0', '00', '0123', '-1', '1.5', '1e3', ' 123', '123 ', 'A'.repeat(32)]) {
    const f = fixture(t, { id });
    f.view.selectDays(90);
    await f.view.reload();
    await Promise.all(kinds.map((kind) => f.view[retries[kind]]()));
    assertCounts(f, 0, 0, 0);
    assertValues(f, empties);
    assertFlags(f);
  }
});

for (const failed of kinds) {
  test(`${names[failed]}请求失败不阻塞其他数据，独立重试只请求失败区块`, async (t) => {
    const f = fixture(t);
    for (const kind of kinds.filter((kind) => kind !== failed)) {
      f.calls[kind][0].resolve(responses[kind]);
    }
    await flush();
    assertValues(f, { ...expected, [failed]: empties[failed] });
    assert.equal(f.view[flags[failed][0]].value, true);
    f.calls[failed][0].reject(new Error('模拟网络失败'));
    await flush();
    for (const kind of kinds) {
      assert.equal(f.view[flags[kind][0]].value, false);
      assert.equal(f.view[flags[kind][1]].value, kind === failed);
    }
    const pending = f.view[retries[failed]]();
    assert.equal(f.view[flags[failed][0]].value, true);
    assert.equal(f.view[flags[failed][1]].value, false);
    for (const kind of kinds) assert.equal(f.calls[kind].length, kind === failed ? 2 : 1);
    f.calls[failed][1].resolve(responses[failed]);
    await pending;
    assertValues(f);
    assertFlags(f);
  });

  test(`${names[failed]}业务错误进入错误状态，不误标成成功缓存`, async (t) => {
    const f = fixture(t);
    resolveAll(f, 0, { ...responses, [failed]: { status: 1, errcode: 20010, data: {} } });
    await flush();
    assertValues(f, { ...expected, [failed]: empties[failed] });
    assert.equal(f.view[flags[failed][1]].value, true);
    f.enabled.value = false;
    f.enabled.value = true;
    for (const kind of kinds) assert.equal(f.calls[kind].length, kind === failed ? 2 : 1);
    f.calls[failed][1].resolve(responses[failed]);
    await flush();
    assertValues(f);
    assertFlags(f);
  });

  test(`${names[failed]}重试失败不清空已加载数据，后续成功可恢复`, async (t) => {
    const f = fixture(t);
    resolveAll(f);
    await flush();
    const previous = f.view[failed].value;
    const retry = f.view[retries[failed]]();
    assert.equal(f.view[failed].value, previous);
    f.calls[failed][1].reject(new Error('模拟重试失败'));
    await retry;
    assert.equal(f.view[failed].value, previous);
    assertValues(f);
    assert.equal(f.view[flags[failed][0]].value, false);
    assert.equal(f.view[flags[failed][1]].value, true);
    const recovery = f.view[retries[failed]]();
    assert.equal(f.view[flags[failed][1]].value, false);
    f.calls[failed][2].resolve(responses[failed]);
    await recovery;
    assertValues(f);
    assertFlags(f);
  });
}

test('整体重载部分失败仍保留已加载数据，等待全部区块完成后返回', async (t) => {
  const f = fixture(t);
  resolveAll(f);
  await flush();
  const reload = f.view.reload();
  assertCounts(f, 2, 2, 2);
  assertFlags(f, true);
  assertValues(f);
  f.calls.base[1].reject(new Error('模拟网络失败'));
  f.calls.ranks[1].resolve({ status: 0, data: {} });
  f.calls.trend[1].resolve(trendWith(999));
  await reload;
  assertValues(f, { ...expected, trend: [{ date: '2026-12-18', exponent: 999 }] });
  assert.equal(f.view.errorBase.value, true);
  assert.equal(f.view.errorRanks.value, true);
  assert.equal(f.view.errorTrend.value, false);
  for (const kind of kinds) assert.equal(f.view[flags[kind][0]].value, false);
});

test('有效空结果也算成功，重新启用与切换已缓存窗口不重复请求', async (t) => {
  const f = fixture(t);
  resolveAll(f, 0, { base: success({}), ranks: success({}), trend: success({ lists: [] }) });
  await flush();
  assertValues(f, empties);
  assertFlags(f);
  f.enabled.value = false;
  f.enabled.value = true;
  assertCounts(f, 1, 1, 1);
  f.view.selectDays(90);
  assertCounts(f, 1, 1, 2);
  assert.deepEqual(f.calls.trend[1].args, ['312274678', 90]);
  f.calls.trend[1].resolve(success({ lists: [] }));
  await flush();
  f.view.selectDays(30);
  f.view.selectDays(90);
  f.view.selectDays(90);
  assertCounts(f, 1, 1, 2);
  assertValues(f, empties);
  assertFlags(f);
});

test('三十天与九十天分别成功缓存，窗口切换只更新趋势不重载其他数据', async (t) => {
  const f = fixture(t);
  resolveAll(f);
  await flush();
  f.view.selectDays(90);
  assertCounts(f, 1, 1, 2);
  assert.deepEqual(f.view.trend.value, []);
  assert.equal(f.view.loadingTrend.value, true);
  assert.equal(f.view.loadingBase.value, false);
  assert.equal(f.view.loadingRanks.value, false);
  f.calls.trend[1].resolve(trendWith(30));
  await flush();
  f.view.selectDays(30);
  assert.deepEqual(f.view.trend.value, expectedTrend);
  assert.equal(f.view.loadingTrend.value, false);
  f.view.selectDays(90);
  assert.deepEqual(f.view.trend.value, [{ date: '2026-12-18', exponent: 30 }]);
  assertCounts(f, 1, 1, 2);
});

for (const days of [366]) {
  test(`近一年（${days}天）窗口支持独立缓存，快速切换后的旧响应不能覆盖当前数据`, async (t) => {
    const f = fixture(t);
    resolveAll(f);
    await flush();
    f.view.selectDays(days);
    assert.deepEqual(f.calls.trend[1].args, ['312274678', days]);
    assertCounts(f, 1, 1, 2);
    f.calls.trend[1].resolve(trendWith(days));
    await flush();
    f.view.selectDays(90);
    assertCounts(f, 1, 1, 3);
    f.view.selectDays(days);
    assert.deepEqual(f.view.trend.value, [{ date: '2026-12-18', exponent: days }]);
    f.calls.trend[2].resolve(trendWith(30));
    await flush();
    assert.deepEqual(f.view.trend.value, [{ date: '2026-12-18', exponent: days }]);
    f.view.selectDays(30);
    assert.deepEqual(f.view.trend.value, expectedTrend);
    f.view.selectDays(days);
    assertCounts(f, 1, 1, 3);
    assert.equal(f.view.loadingTrend.value, false);
  });
}

test('切换到九十天后迟到的三十天成功响应不覆盖当前趋势或加载状态', async (t) => {
  const f = fixture(t);
  f.view.selectDays(90);
  f.calls.trend[0].resolve(trendWith(7));
  await flush();
  assert.equal(f.view.days.value, 90);
  assert.deepEqual(f.view.trend.value, []);
  assert.equal(f.view.loadingTrend.value, true);
  assert.equal(f.view.errorTrend.value, false);
  f.calls.trend[1].resolve(trendWith(30));
  f.calls.base[0].resolve(baseResponse);
  f.calls.ranks[0].resolve(ranksResponse);
  await flush();
  assertValues(f, { ...expected, trend: [{ date: '2026-12-18', exponent: 30 }] });
  assertFlags(f);
  f.view.selectDays(30);
  f.calls.trend.at(-1).resolve(trendWith(70));
  await flush();
  const count = f.calls.trend.length;
  f.view.selectDays(90);
  assert.deepEqual(f.view.trend.value, [{ date: '2026-12-18', exponent: 30 }]);
  f.view.selectDays(30);
  assert.deepEqual(f.view.trend.value, [{ date: '2026-12-18', exponent: 70 }]);
  assert.equal(f.calls.trend.length, count);
});

test('三十天九十天快速往返后旧成功与旧失败均不能污染当前三十天请求', async (t) => {
  const f = fixture(t);
  f.view.selectDays(90);
  f.view.selectDays(30);
  assertCounts(f, 1, 1, 3);
  f.calls.trend[0].resolve(trendWith(1));
  f.calls.trend[1].reject(new Error('模拟迟到失败'));
  await flush();
  assert.deepEqual(f.view.trend.value, []);
  assert.equal(f.view.loadingTrend.value, true);
  assert.equal(f.view.errorTrend.value, false);
  f.calls.trend[2].resolve(trendWith(7));
  await flush();
  assert.deepEqual(f.view.trend.value, [{ date: '2026-12-18', exponent: 7 }]);
  assert.equal(f.view.loadingTrend.value, false);
  assert.equal(f.view.errorTrend.value, false);
  f.view.selectDays(90);
  assert.equal(f.calls.trend.length, 4);
  f.calls.trend[3].resolve(trendWith(30));
  await flush();
  f.view.selectDays(30);
  f.view.selectDays(90);
  assert.equal(f.calls.trend.length, 4);
});

test('切回已缓存三十天后，迟到九十天响应不改变缓存值和加载状态', async (t) => {
  const f = fixture(t);
  resolveAll(f);
  await flush();
  f.view.selectDays(90);
  f.view.selectDays(30);
  assert.deepEqual(f.view.trend.value, expectedTrend);
  assert.equal(f.view.loadingTrend.value, false);
  f.calls.trend[1].resolve(trendWith(30));
  await flush();
  assert.deepEqual(f.view.trend.value, expectedTrend);
  assertFlags(f);
});

test('歌曲编号切换后旧响应不回写，也不能提前结束新歌曲加载', async (t) => {
  const f = fixture(t);
  f.songId.value = '123';
  assertCounts(f, 2, 2, 2);
  assertValues(f, empties);
  assertFlags(f, true);
  assert.deepEqual(f.calls.base[1].args, ['123']);
  assert.deepEqual(f.calls.ranks[1].args, ['123']);
  assert.deepEqual(f.calls.trend[1].args, ['123', 30]);
  f.calls.base[0].resolve(baseResponse);
  f.calls.ranks[0].reject(new Error('模拟旧歌曲失败'));
  f.calls.trend[0].resolve(trendResponse);
  await flush();
  assertValues(f, empties);
  assertFlags(f, true);
  resolveAll(f, 1, {
    base: success({ rank: 1, exponent: 123 }),
    ranks: success({ normal_list: [] }),
    trend: trendWith(123),
  });
  await flush();
  assert.equal(f.view.base.value.exponent, 123);
  assert.deepEqual(f.view.ranks.value, []);
  assert.deepEqual(f.view.trend.value, [{ date: '2026-12-18', exponent: 123 }]);
  assertFlags(f);
});

test('歌曲编号切换清除旧数据、错误与窗口缓存，返回旧编号也重新请求', async (t) => {
  const f = fixture(t);
  resolveAll(f);
  await flush();
  const retry = f.view.retryBase();
  f.calls.base[1].reject(new Error('模拟重试失败'));
  await retry;
  assert.equal(f.view.errorBase.value, true);
  f.songId.value = '123';
  assertCounts(f, 3, 2, 2);
  assertValues(f, empties);
  assertFlags(f, true);
  f.songId.value = '312274678';
  assertCounts(f, 4, 3, 3);
  assertValues(f, empties);
  assertFlags(f, true);
});

test('切换成无效编号停止加载并拒绝旧响应，恢复有效编号才重新请求', async (t) => {
  const f = fixture(t);
  f.songId.value = '0';
  assertCounts(f, 1, 1, 1);
  assertValues(f, empties);
  assertFlags(f);
  resolveAll(f);
  await flush();
  assertValues(f, empties);
  assertFlags(f);
  f.enabled.value = false;
  f.enabled.value = true;
  assertCounts(f, 1, 1, 1);
  f.songId.value = '123';
  assertCounts(f, 2, 2, 2);
  resolveAll(f, 1);
  await flush();
  assertValues(f);
  assertFlags(f);
});

test('禁用后迟到成功与失败不回写，禁用期间重试和切换窗口不请求', async (t) => {
  const f = fixture(t);
  f.enabled.value = false;
  assertFlags(f);
  f.calls.base[0].resolve(baseResponse);
  f.calls.ranks[0].reject(new Error('模拟禁用后失败'));
  f.calls.trend[0].resolve(trendResponse);
  await flush();
  assertValues(f, empties);
  assertFlags(f);
  f.view.selectDays(90);
  await f.view.reload();
  await Promise.all(kinds.map((kind) => f.view[retries[kind]]()));
  assertCounts(f, 1, 1, 1);
  f.enabled.value = true;
  assertCounts(f, 2, 2, 2);
  assert.deepEqual(f.calls.trend[1].args, ['312274678', 90]);
  resolveAll(f, 1);
  await flush();
  assertValues(f);
  assertFlags(f);
});

test('禁用再启用恢复未完成区块，成功区块不重复请求且旧响应不干扰新加载', async (t) => {
  const f = fixture(t);
  f.calls.base[0].resolve(baseResponse);
  await flush();
  f.enabled.value = false;
  assertFlags(f);
  assert.equal(f.view.base.value.exponent, expectedBase.exponent);
  f.enabled.value = true;
  assertCounts(f, 1, 2, 2);
  assert.equal(f.view.loadingBase.value, false);
  assert.equal(f.view.loadingRanks.value, true);
  assert.equal(f.view.loadingTrend.value, true);
  f.calls.ranks[0].resolve(ranksResponse);
  f.calls.trend[0].reject(new Error('模拟旧会话失败'));
  await flush();
  assert.deepEqual(f.view.ranks.value, []);
  assert.deepEqual(f.view.trend.value, []);
  assert.equal(f.view.loadingRanks.value, true);
  assert.equal(f.view.loadingTrend.value, true);
  assert.equal(f.view.errorRanks.value, false);
  assert.equal(f.view.errorTrend.value, false);
  f.calls.ranks[1].resolve(ranksResponse);
  f.calls.trend[1].resolve(trendResponse);
  await flush();
  assertValues(f);
  assertFlags(f);
  f.enabled.value = false;
  f.enabled.value = true;
  assertCounts(f, 1, 2, 2);
  assertValues(f);
  assertFlags(f);
});

test('禁用期间更换歌曲清除旧成功缓存，重新启用仅请求新编号', async (t) => {
  const f = fixture(t);
  resolveAll(f);
  await flush();
  f.enabled.value = false;
  f.songId.value = '123';
  assertCounts(f, 1, 1, 1);
  assertValues(f, empties);
  f.enabled.value = true;
  assertCounts(f, 2, 2, 2);
  assert.deepEqual(f.calls.trend[1].args, ['123', 30]);
  resolveAll(f, 1);
  await flush();
  assertValues(f);
  assertFlags(f);
});

test('卸载后迟到响应与错误不能回写，显式重试及响应式切换也不再请求', async (t) => {
  const f = fixture(t);
  const snapshot = Object.fromEntries(
    Object.entries(f.view)
      .filter(([, value]) => vue.isRef(value))
      .map(([key, value]) => [key, value.value]),
  );
  f.unmount();
  f.calls.base[0].resolve(baseResponse);
  f.calls.ranks[0].reject(new Error('模拟卸载后失败'));
  f.calls.trend[0].resolve(trendResponse);
  await flush();
  for (const [key, value] of Object.entries(snapshot))
    assert.deepEqual(f.view[key].value, value, key);
  await f.view.reload();
  await Promise.all(kinds.map((kind) => f.view[retries[kind]]()));
  f.view.selectDays(90);
  f.songId.value = '123';
  f.enabled.value = false;
  f.enabled.value = true;
  await flush();
  assertCounts(f, 1, 1, 1);
  assertValues(f, empties);
});
