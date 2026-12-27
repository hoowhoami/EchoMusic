import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

// 直接加载真实上游模块；只替换 useAxios，不接触网络或已删除的覆盖模块。
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const modules = path.join(root, 'server/module');
const versionApi = require(path.join(modules, 'youth_classify_version.js'));
const songsApi = require(path.join(modules, 'youth_classify_songs.js'));
const extendApi = require(path.join(modules, 'youth_audio_extend.js'));
const coverApi = require(path.join(modules, 'youth_audio_cover.js'));
const account = {
  cookie: {
    userid: '12345',
    token: 'test-token-only',
    dfid: 'test-dfid',
    KUGOU_API_MID: 'test-mid',
  },
};
const response = (data, extra = {}) => ({
  status: 200,
  body: { status: 1, errcode: 0, data, ...extra },
});
const rejectBusiness = async (promise, message, code = 1) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.status, 502);
    assert.equal(error.body.status, 0);
    assert.match(error.body.error, message);
    assert.equal(error.body.error_code, code);
    return true;
  });

// 独立重算签名，避免拿生产签名函数作为自身正确性的判据。
const signature = (params, body = '') => {
  const salt = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
  const joined = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('');
  return createHash('md5')
    .update(salt + joined + body + salt)
    .digest('hex');
};
const assertGateway = (options, tag, hash, body) => {
  assert.equal(options.baseURL, 'https://gateway.kugou.com');
  assert.equal(options.url, `/recentcollect/classification_youth/v1/${tag}`);
  assert.equal(options.method, 'POST');
  assert.deepEqual(options.data, body);
  assert.equal(typeof options.data, 'object', '上游将对象交给请求层，签名才序列化');
  assert.deepEqual(Object.keys(options.data), Object.keys(body));
  const { signature: actual, clienttime, ...params } = options.params;
  assert.deepEqual(params, {
    appid: '3116',
    clientver: '11621',
    uuid: '-',
    dfid: 'test-dfid',
    mid: 'test-mid',
  });
  assert.ok(Number.isSafeInteger(clienttime) && clienttime > 0);
  assert.equal(actual, signature({ ...params, clienttime }, JSON.stringify(body)));
  assert.deepEqual(options.headers, {
    'User-Agent': `Android16-1070-11621-130-0-${tag}`,
    'KG-THash': hash,
    'KG-RC': '1',
    'KG-Rec': '1',
    'KG-RFB': '0',
    'KG-FAKE': '12345',
    'Content-Type': 'application/json;charset=utf-8',
  });
  assert.equal(options.clearDefaultParams, true);
  assert.equal(options.clearDefaultHeaders, true);
  assert.ok(!/token|userid/i.test(JSON.stringify(options.params)));
  assert.ok(!JSON.stringify(options.headers).includes(account.cookie.token));
  assert.equal(options.cookie, account.cookie);
};
const assertCdn = (options, tag, hash, extra = {}, loggedIn = true) => {
  const { clienttime, ...headers } = options.headers;
  assert.match(clienttime, /^\d+$/);
  assert.deepEqual(headers, {
    'User-Agent': `Android16-1070-11621-130-0-${tag}`,
    dfid: loggedIn ? 'test-dfid' : '-',
    mid: loggedIn ? 'test-mid' : '-',
    uuid: '-',
    'KG-THash': hash,
    'KG-Rec': '1',
    'KG-RC': '1',
    ...(loggedIn ? { 'KG-FAKE': '12345' } : {}),
    'KG-RFB': '0',
    ...extra,
  });
  assert.equal(options.method, 'GET');
  assert.equal(options.clearDefaultParams, true);
  assert.equal(options.clearDefaultHeaders, true);
  assert.ok(!/token|userid|clienttime|mid|dfid|uuid/i.test(JSON.stringify(options.params)));
  assert.ok(!JSON.stringify(options.headers).includes(account.cookie.token));
};

// 编译真实渲染 API；手工桩只实现它实际依赖的 request.get。
const rendererCode = transformSync(
  readFileSync(path.join(root, 'src/renderer/api/favoriteClassifications.ts'), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const loadRenderer = (get) => {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', rendererCode)(
    (name) => {
      assert.equal(name, '@/utils/request');
      return { get };
    },
    module,
    module.exports,
  );
  return module.exports;
};
const upstreamByUrl = {
  '/youth/classify/version': versionApi,
  '/youth/classify/songs': songsApi,
  '/youth/audio/extend': extendApi,
  '/youth/audio/cover': coverApi,
};
const bridge = (mockUseAxios) => {
  const requests = [];
  const transports = [];
  const api = loadRenderer(async (url, options) => {
    requests.push([url, options]);
    assert.ok(Object.hasOwn(upstreamByUrl, url), `未知接口 ${url}`);
    // 统一请求层在真实运行时向渲染 API 返回原始 body；这里不做任何业务规范化。
    const result = await upstreamByUrl[url](
      { ...options.params, ...account },
      async (transport) => {
        transports.push(transport);
        return mockUseAxios(transport, transports.length, url);
      },
    );
    return result.body;
  });
  return { api, requests, transports };
};
const rendererCases = [
  ['version', '/youth/classify/version', 'getFavoriteClassificationVersion', [7], {}],
  [
    'songs',
    '/youth/classify/songs',
    'getFavoriteClassificationSongs',
    [14, '中文'],
    { songs: [], has_more: 0 },
  ],
  ['extend', '/youth/audio/extend', 'getFavoriteAudioExtend', [['42']], []],
  ['cover', '/youth/audio/cover', 'getFavoriteAudioCover', ['42'], {}],
];
const rejectRenderer = async (api, promise, message, body) => {
  // 成功回调始终不能拿到半张卡片；失败体也不能携带已累积的前缀。
  let published;
  await assert.rejects(
    promise.then((data) => {
      published = data;
      return data;
    }),
    (error) => {
      assert.match(error.message, message);
      assert.match(api.extractClassificationErrorMessage(error, '兜底'), message);
      if (body) {
        for (const [key, value] of Object.entries(body))
          assert.deepEqual(error.response.body[key], value);
      }
      assert.ok(!JSON.stringify(error.response ?? {}).includes('prefix-only-id'));
      return true;
    },
  );
  assert.equal(published, undefined);
};

test('上游版本接口精确 POST 身份、对象请求体、签名和 headers，原始返回不改写', async () => {
  let options;
  const raw = response({ total_ver: 10, next_sync_time: 30 });
  const result = await versionApi({ ...account, total_ver: 9 }, async (input) => {
    options = input;
    return raw;
  });
  assertGateway(options, 'get_version', '1cd1f27', {
    userid: 12345,
    token: account.cookie.token,
    total_ver: 9,
  });
  assert.equal(result, raw);
  await versionApi(account, async (input) => {
    assert.equal(input.data.total_ver, 0);
    return raw;
  });
});

test('上游歌曲默认只请求一页，保留原始 songs 与下一页游标', async () => {
  const calls = [];
  const raw = response({
    has_more: 1,
    offset: 87,
    list_ver: 7,
    songs: [{ mixsongid: '9007199254740993', scid: 8 }],
  });
  const result = await songsApi({ ...account, cid: 14, name: '歌手 / 中文' }, async (options) => {
    calls.push(options);
    return raw;
  });
  assert.equal(calls.length, 1);
  assertGateway(calls[0], 'get_songs', '4d254e0', {
    userId: 12345,
    token: account.cookie.token,
    cid: 14,
    name: '歌手 / 中文',
    offset: 0,
    pagesize: 100,
  });
  assert.equal(result, raw);
});

test('上游版本和歌曲拒绝缺少登录态及非法参数，不发网络请求', async () => {
  const network = async () => assert.fail('非法参数不应发请求');
  for (const input of [{}, { cookie: { userid: 1 } }, { cookie: { userid: 0, token: 'x' } }]) {
    await rejectBusiness(versionApi(input, network), /登录态/);
    await rejectBusiness(songsApi({ ...input, cid: 14, name: '歌手' }, network), /登录态/);
  }
  for (const total_ver of [-1, 'bad', Infinity, '01'])
    await rejectBusiness(versionApi({ ...account, total_ver }, network), /total_ver/);
  for (const [input, message] of [
    [{ cid: 0, name: '歌手' }, /cid/],
    [{ cid: 'bad', name: '歌手' }, /cid/],
    [{ cid: 14, name: '' }, /name/],
    [{ cid: 14, name: '歌手', offset: -1 }, /offset/],
    [{ cid: 14, name: '歌手', pagesize: 0 }, /pagesize/],
  ])
    await rejectBusiness(songsApi({ ...account, ...input }, network), message);
});

test('上游 extend 已编码 query 匹配已知签名及协议头，不二次编码', async () => {
  const encoded =
    '%5B%7B%22entity_id%22%3A%2232155307%22%7D%2C%7B%22entity_id%22%3A%22302362878%22%7D%5D';
  let options;
  const raw = response([]);
  const result = await extendApi({ ...account, ids: '32155307,302362878' }, async (input) => {
    options = input;
    return raw;
  });
  assert.equal(options.baseURL, 'https://openapicdn.kugou.com');
  assert.equal(options.url, '/v1/audio/client_bg');
  assert.deepEqual(options.params, {
    appid: '3116',
    clientver: '11621',
    data: encoded,
    fields: 'base,tagmap,extra,ipmap,authors.base',
    show_privilege: 1,
    source: 6,
    signature: '0ca8c9f721d1380306c1ec881e01e1a8',
  });
  const { signature: actual, ...query } = options.params;
  assert.equal(actual, signature(query));
  assert.ok(!JSON.stringify(options.params).includes('%255B'));
  assertCdn(options, 'multitrack_hash_completion', '588a841', { 'KG-TID': '700' });
  assert.equal(options.cookie, account.cookie);
  assert.deepEqual(result, raw);
});

test('上游 extend 输入只允许安全正整数，非法项不部分请求，50 个仍为单批', async () => {
  const network = async () => assert.fail('非法输入不应发请求');
  for (const ids of [
    undefined,
    '',
    [],
    ['0'],
    ['1', '-2'],
    '1,bad',
    '1.5',
    '1e3',
    '00032155307',
    '9007199254740993',
  ])
    await rejectBusiness(extendApi({ ids }, network), /ids/);
  let calls = 0;
  const ids = Array.from({ length: 50 }, (_, i) => String(i + 1));
  await extendApi({ ids }, async (options) => {
    calls++;
    assert.deepEqual(
      JSON.parse(decodeURIComponent(options.params.data)),
      ids.map((entity_id) => ({ entity_id })),
    );
    return response([]);
  });
  assert.equal(calls, 1);
});

test('上游 cover 使用 album_audio_id 和原生 query 对象，顺序及已知签名正确', async () => {
  let options;
  const raw = response({ album: { cover: '专辑/{size}/cover.jpg' } });
  const result = await coverApi({ ...account, album_audio_id: '32155307' }, async (input) => {
    options = input;
    return raw;
  });
  assert.equal(options.baseURL, 'https://expendablekmrcdn.kugou.com');
  assert.equal(options.url, '/v3/album_audio/cover');
  assert.deepEqual(options.params, {
    album_audio_id: 32155307,
    appid: '3116',
    clientver: '11621',
    isCdn: 1,
    signature: '04f903862ac3b8b968d3d152de3ad070',
  });
  assert.equal(
    Object.entries(options.params)
      .map(([key, value]) => `${key}=${value}`)
      .join('&'),
    'album_audio_id=32155307&appid=3116&clientver=11621&isCdn=1&signature=04f903862ac3b8b968d3d152de3ad070',
  );
  const { signature: actual, ...query } = options.params;
  assert.equal(actual, signature(query));
  assertCdn(options, 'album_audio_cover', '20afee4');
  assert.equal(options.cookie, account.cookie);
  assert.equal(result, raw);
  for (const album_audio_id of ['0', '-1', 'hash', '', '1.5', '00032155307', '9007199254740993'])
    await rejectBusiness(
      coverApi({ album_audio_id }, async () => assert.fail('非法 ID 不应请求')),
      /album_audio_id/,
    );
});

test('上游 CDN 未登录可读取公开原始数据，不带 KG-FAKE', async () => {
  for (const [api, input, tag, hash, extra, data] of [
    [extendApi, { ids: '42' }, 'multitrack_hash_completion', '588a841', { 'KG-TID': '700' }, []],
    [coverApi, { album_audio_id: '42' }, 'album_audio_cover', '20afee4', {}, {}],
  ]) {
    let options;
    const raw = response(data);
    const result = await api(input, async (transport) => {
      options = transport;
      return raw;
    });
    assertCdn(options, tag, hash, extra, false);
    assert.deepEqual(result, raw);
  }
});

test('真实上游到渲染桥规范化全部 card 字段、groups、visible、minimum、version 和 sync', async () => {
  const rawData = {
    downgrade: 0,
    list: [
      {
        cid: '14',
        name: '歌手',
        sid: '9007199254740993',
        count: '94',
        condition: { count: '10' },
        list_ver: '8',
        first_song: { mixsongid: '9007199254740995', scid: 8 },
      },
    ],
    list2: [{ name: '歌手组', cids: [14, '15'], max_card_count: '4' }],
    total_ver: '9',
    next_sync_time: '100',
    is_show_catagory: '1',
    min_card_count: '2',
  };
  const original = structuredClone(rawData);
  const { api, requests, transports } = bridge(async () => response(rawData));
  assert.deepEqual(await api.getFavoriteClassificationVersion(7), {
    cards: [
      {
        type: 14,
        name: '歌手',
        artist_id: '9007199254740993',
        count: 94,
        minimum: 10,
        version: 8,
        first_id: '9007199254740995',
        first_scid: '8',
      },
    ],
    groups: [{ title: '歌手组', types: [14, 15], limit: 4 }],
    version: 9,
    sync_seconds: 100,
    visible: true,
    minimum: 2,
  });
  assert.deepEqual(requests[0][1].params, { total_ver: 7 });
  assertGateway(transports[0], 'get_version', '1cd1f27', {
    userid: 12345,
    token: account.cookie.token,
    total_ver: 7,
  });
  assert.deepEqual(rawData, original, '渲染投影不能修改原始协议包');
});

test('渲染版本同版本无列表不伪造 cards/groups，空列表和隐藏标志精确保留', async () => {
  const bodies = [
    response({ total_ver: 9 }),
    response({ list: [], list2: [], total_ver: 9, is_show_catagory: '0' }),
  ];
  const { api } = bridge(async () => bodies.shift());
  assert.deepEqual(await api.getFavoriteClassificationVersion(9), {
    cards: undefined,
    groups: undefined,
    version: 9,
    sync_seconds: 0,
    visible: undefined,
    minimum: 0,
  });
  assert.deepEqual(await api.getFavoriteClassificationVersion(9), {
    cards: [],
    groups: [],
    version: 9,
    sync_seconds: 0,
    visible: false,
    minimum: 0,
  });
});

test('真实上游到渲染桥跨页汇总歌曲，响应游标与版本校验由渲染负责，不传 all=true', async () => {
  let releaseSecond;
  const secondReady = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  const { api, requests, transports } = bridge(async (_options, index) => {
    if (index === 1)
      return response({
        downgrade: 0,
        has_more: 1,
        offset: 87,
        list_ver: '7',
        songs: [{ mixsongid: '9007199254740993', scid: 8 }],
      });
    await secondReady;
    return response({
      downgrade: 0,
      has_more: '0',
      list_ver: 7,
      name: '完整名字',
      name2: '副标题',
      songs: [{ mixsongid: 42, scid: '9' }],
    });
  });
  let published;
  const pending = api.getFavoriteClassificationSongs(14, '歌手 / 中文').then((data) => {
    published = data;
    return data;
  });
  assert.equal(published, undefined);
  releaseSecond();
  assert.deepEqual(await pending, {
    version: 7,
    name: '完整名字',
    subtitle: '副标题',
    items: [
      { id: '9007199254740993', scid: '8' },
      { id: '42', scid: '9' },
    ],
  });
  assert.equal(requests.length, 2);
  assert.equal(transports.length, 2);
  for (const [index, options] of transports.entries()) {
    assert.deepEqual(requests[index][1].params, {
      cid: 14,
      name: '歌手 / 中文',
      offset: index ? 87 : 0,
      pagesize: 100,
    });
    assert.ok(!Object.hasOwn(requests[index][1].params, 'all'));
    assertGateway(options, 'get_songs', '4d254e0', {
      userId: 12345,
      token: account.cookie.token,
      cid: 14,
      name: '歌手 / 中文',
      offset: index ? 87 : 0,
      pagesize: 100,
    });
  }
});

test('真实上游到渲染桥 extend 清洗字段，保留响应大整数字符串、年代和单曲失败状态', async () => {
  // 请求 ID 在上游安全整数范围内；响应 ID、作者与位图允许是超安全整数的字符串。
  const raw = [
    {
      base: {
        album_audio_id: '9007199254740993',
        is_publish: '3',
        language: '粤语',
        publish_date: '1993-05-01',
      },
      tagmap: { genre0: '1152921504607436800' },
      ipmap: { attr0: '2305845484188872704' },
      extra: { bpm: '76' },
      authors: [{ base: { author_id: '9007199254740995', author_name: 'BEYOND' } }],
      __status: '1',
      token: '不应输出',
      unrelated: '不应输出',
    },
    {
      base: { album_audio_id: 42, is_publish: 'bad', language: 3, publish_date: '未知' },
      tagmap: { genre0: {} },
      ipmap: { attr0: -1 },
      extra: { bpm: '1.5' },
      authors: [{ base: { author_id: -1, author_name: 3 } }],
      __status: 0,
    },
  ];
  const { api, requests } = bridge(async () => response(raw));
  assert.deepEqual(await api.getFavoriteAudioExtend(['32155307', '42']), {
    items: [
      {
        id: '9007199254740993',
        published: 3,
        language: '粤语',
        year: 1993,
        genre: '1152921504607436800',
        attributes: '2305845484188872704',
        bpm: 76,
        artists: [{ id: '9007199254740995', name: 'BEYOND' }],
        status: 1,
      },
      {
        id: '42',
        published: 0,
        language: '',
        year: 0,
        genre: '0',
        attributes: '0',
        bpm: 1.5,
        artists: [{ id: '', name: '' }],
        status: 0,
      },
    ],
  });
  assert.deepEqual(requests[0][1].params, { ids: '32155307,42' });
});

for (const [label, data, expected] of [
  ['专辑优先', { album: { cover: 'album' }, authors: [{ avatar: 'artist' }] }, 'album'],
  [
    '首个非空作者',
    { album: { cover: '' }, authors: [{ avatar: '' }, { avatar: 'artist' }, { avatar: 'later' }] },
    'artist',
  ],
  ['忽略非字符串头像', { authors: [{ avatar: 42 }, { avatar: 'artist' }] }, 'artist'],
  ['无封面', {}, ''],
]) {
  test(`真实上游到渲染桥 cover ${label}`, async () => {
    const { api, requests } = bridge(async () => response(data));
    assert.deepEqual(await api.getFavoriteAudioCover('42'), { cover_url: expected });
    assert.deepEqual(requests[0][1].params, { album_audio_id: '42' });
  });
}

test('渲染 request.get 精确路径、参数、版本截断及四接口 signal 透传', async () => {
  const calls = [];
  const api = loadRenderer(async (url, options) => {
    calls.push([url, options]);
    return response(url === '/youth/audio/extend' ? [] : { songs: [], has_more: 0 }).body;
  });
  const signal = new AbortController().signal;
  await api.getFavoriteClassificationVersion(-2, signal);
  await api.getFavoriteClassificationSongs(14.9, '中文', signal);
  await api.getFavoriteAudioExtend(['1', '42'], signal);
  await api.getFavoriteAudioCover('42', signal);
  await api.getFavoriteClassificationVersion(7.9, signal);
  assert.deepEqual(
    calls.map(([url, options]) => [url, options.params]),
    [
      ['/youth/classify/version', { total_ver: 0 }],
      ['/youth/classify/songs', { cid: 14, name: '中文', offset: 0, pagesize: 100 }],
      ['/youth/audio/extend', { ids: '1,42' }],
      ['/youth/audio/cover', { album_audio_id: '42' }],
      ['/youth/classify/version', { total_ver: 7 }],
    ],
  );
  for (const [, options] of calls) assert.equal(options.signal, signal);
});

test('渲染 extend 拒绝空或超过 50 个 ID，不借助上游分批发布部分结果', async () => {
  const api = loadRenderer(async () => assert.fail('非法批次不应发请求'));
  for (const ids of [[], Array.from({ length: 51 }, (_, i) => String(i + 1))])
    await rejectRenderer(api, api.getFavoriteAudioExtend(ids), /1 至 50/);
});

for (const [label, _url, method, args, data] of rendererCases) {
  for (const [failure, extra] of [
    ['status=1 但 errcode 非零', { status: 1, errcode: 20017, errmsg: '业务拒绝' }],
    ['status=1 但 errcode 为负数', { status: 1, errcode: -1, errmsg: '业务拒绝' }],
    [
      'status=1 但 error_code 非零',
      { status: 1, errcode: undefined, error_code: 20017, msg: '业务拒绝' },
    ],
    ['status=0', { status: 0, errcode: 0, error: '业务拒绝' }],
  ]) {
    test(`渲染 ${label} 拒绝${failure}，保留可读错误体`, async () => {
      const body = response(data, extra).body;
      const { api, requests } = bridge(async () => ({ status: 200, body }));
      await rejectRenderer(api, api[method](...args), /业务拒绝/, body);
      assert.equal(requests.length, 1);
    });
  }
  test(`渲染 ${label} 拒绝缺少 status 的旧解包响应`, async () => {
    const api = loadRenderer(async () => ({ errcode: 0, data }));
    await rejectRenderer(api, api[method](...args), /请求失败/);
  });
}

for (const [label, method, args] of [
  ['version', 'getFavoriteClassificationVersion', [7]],
  ['songs', 'getFavoriteClassificationSongs', [14, '中文']],
]) {
  test(`渲染 ${label} 拒绝 downgrade=1`, async () => {
    const { api, requests } = bridge(async () => response({ downgrade: 1, songs: [] }));
    await rejectRenderer(api, api[method](...args), /暂不可用/);
    assert.equal(requests.length, 1);
  });
}

for (const [label, second, message] of [
  ['业务失败', { status: 0, errcode: 20017, errmsg: '第二页失败', data: {} }, /第二页失败/],
  [
    '成功状态但业务错误',
    { status: 1, errcode: 20017, errmsg: '第二页失败', data: {} },
    /第二页失败/,
  ],
  ['error_code 非零', { status: 1, error_code: 20017, msg: '第二页失败', data: {} }, /第二页失败/],
  [
    '游标不前进',
    { status: 1, errcode: 0, data: { has_more: 1, offset: 87, list_ver: 7 } },
    /分页未前进/,
  ],
  [
    '游标后退',
    { status: 1, errcode: 0, data: { has_more: 1, offset: 10, list_ver: 7 } },
    /分页未前进/,
  ],
  ['游标缺失', { status: 1, errcode: 0, data: { has_more: 1, list_ver: 7 } }, /分页未前进/],
  [
    '版本变化',
    { status: 1, errcode: 0, data: { has_more: 0, list_ver: 8, songs: [{ mixsongid: 2 }] } },
    /已更新/,
  ],
  ['降级', { status: 1, errcode: 0, data: { downgrade: 1 } }, /暂不可用/],
]) {
  test(`渲染跨页${label}原子拒绝，不发布成功前缀或请求第三页`, async () => {
    const { api, requests } = bridge(async (_options, index) =>
      index === 1
        ? response({
            has_more: 1,
            offset: 87,
            list_ver: 7,
            songs: [{ mixsongid: 'prefix-only-id' }],
          })
        : { status: 200, body: second },
    );
    await rejectRenderer(api, api.getFavoriteClassificationSongs(14, '歌手'), message);
    assert.equal(requests.length, 2);
    assert.deepEqual(
      requests.map(([, options]) => options.params.offset),
      [0, 87],
    );
  });
}

test('渲染跨页网络异常透传原始异常，不返回已累积前缀', async () => {
  const networkError = new Error('断网');
  const { api, requests } = bridge(async (_options, index) => {
    if (index === 1)
      return response({
        has_more: 1,
        offset: 100,
        list_ver: 7,
        songs: [{ mixsongid: 'prefix-only-id' }],
      });
    throw networkError;
  });
  let published;
  await assert.rejects(
    api.getFavoriteClassificationSongs(14, '歌手').then((data) => {
      published = data;
    }),
    (error) => error === networkError,
  );
  assert.equal(published, undefined);
  assert.equal(requests.length, 2);
  assert.equal(api.extractClassificationErrorMessage(networkError, '兜底'), '断网');
});

test('渲染最大 199 页，仍有下一页时拒绝而非截断成功', async () => {
  const { api, requests, transports } = bridge(async (_options, index) =>
    response({
      has_more: 1,
      offset: index * 100,
      list_ver: 1,
      songs: [{ mixsongid: String(index) }],
    }),
  );
  await rejectRenderer(api, api.getFavoriteClassificationSongs(14, '歌手'), /分页上限/);
  assert.equal(requests.length, 199);
  assert.equal(transports.length, 199);
  assert.equal(requests.at(-1)[1].params.offset, 19800);
});

test('渲染第 199 页正常结束可原子发布完整歌曲，不提前截断', async () => {
  const { api, requests } = bridge(async (_options, index) =>
    response({
      has_more: index < 199 ? 1 : 0,
      offset: index * 100,
      list_ver: 1,
      songs: [{ mixsongid: String(index), scid: index }],
    }),
  );
  const result = await api.getFavoriteClassificationSongs(14, '歌手');
  assert.deepEqual(result, {
    items: Array.from({ length: 199 }, (_, i) => ({ id: String(i + 1), scid: String(i + 1) })),
    version: 1,
    name: '',
    subtitle: '',
  });
  assert.equal(requests.length, 199);
});

for (const [label, url, method, args, data] of rendererCases) {
  test(`渲染 ${label} 开始前取消不发 request.get`, async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const api = loadRenderer(async () => {
      calls++;
      return response(data).body;
    });
    await assert.rejects(
      api[method](...args, controller.signal),
      (error) => error.name === 'CanceledError' && error.code === 'ERR_CANCELED',
    );
    assert.equal(calls, 0);
  });
  test(`渲染 ${label} 请求结束时取消不发布结果，signal 仅验证 request.get 契约`, async () => {
    const controller = new AbortController();
    let calls = 0;
    let published;
    const api = loadRenderer(async (actualUrl, options) => {
      calls++;
      assert.equal(actualUrl, url);
      assert.equal(options.signal, controller.signal);
      controller.abort();
      return response(data).body;
    });
    await assert.rejects(
      api[method](...args, controller.signal).then((result) => {
        published = result;
      }),
      (error) => error.name === 'CanceledError' && error.code === 'ERR_CANCELED',
    );
    assert.equal(calls, 1);
    assert.equal(published, undefined);
  });
}

test('渲染歌曲中途取消不再发后续分页请求，不发布已成功前缀', async () => {
  const controller = new AbortController();
  const { api, requests } = bridge(async (_options, index) => {
    if (index === 2) controller.abort();
    return response({
      has_more: 1,
      offset: index * 100,
      list_ver: 7,
      songs: [{ mixsongid: String(index) }],
    });
  });
  let published;
  await assert.rejects(
    api.getFavoriteClassificationSongs(14, '中文', controller.signal).then((result) => {
      published = result;
    }),
    (error) => error.code === 'ERR_CANCELED',
  );
  assert.equal(requests.length, 2);
  for (const [, options] of requests) assert.equal(options.signal, controller.signal);
  assert.equal(published, undefined);
});

test('渲染负数 downgrade 与负数单曲 __status 不折叠为成功，BPM 支持小数', async () => {
  const { api: versionApi } = bridge(async () => ({
    status: 200,
    body: { status: 1, errcode: 0, data: { downgrade: -1, list: [] } },
  }));
  await assert.rejects(versionApi.getFavoriteClassificationVersion(0), /暂不可用/);

  const { api: extendApi } = bridge(async () => ({
    status: 200,
    body: {
      status: 1,
      errcode: 0,
      data: [
        {
          base: { album_audio_id: '11', publish_date: '2000-01-01' },
          extra: { bpm: '128.5' },
          __status: -1,
        },
      ],
    },
  }));
  const extended = await extendApi.getFavoriteAudioExtend(['11']);
  assert.equal(extended.items[0].status, -1);
  assert.equal(extended.items[0].bpm, 128.5);
});

test('extractClassificationErrorMessage 读取错误体、普通异常和兜底，不暴露空泛 HTTP 错误', () => {
  const api = loadRenderer(async () => assert.fail('错误提取不应请求'));
  for (const [error, expected] of [
    [{ response: { body: { errmsg: ' 服务端错误 ' } } }, '服务端错误'],
    [{ response: { body: { error: ' 优先错误 ', errmsg: '次要错误' } } }, '优先错误'],
    [{ response: { body: { error: ' ', errmsg: '', msg: ' 可读消息 ' } } }, '可读消息'],
    [{ message: ' 断网 ' }, '断网'],
    [{ message: 'API Error: 502' }, '兜底'],
    [{ response: { body: {} }, message: ' ' }, '兜底'],
    [null, '兜底'],
  ])
    assert.equal(api.extractClassificationErrorMessage(error, '兜底'), expected);
});
