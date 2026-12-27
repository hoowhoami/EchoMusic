import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);

const bundleSource = async (entry, mockLogger = false) => {
  const plugins = [];
  if (mockLogger) {
    plugins.push({
      name: 'logger-fixture',
      setup(builder) {
        builder.onResolve({ filter: /logger$/ }, () => ({
          path: 'logger',
          namespace: 'fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: `export default { info(){}, warn(){}, debug(){}, error(){} };`,
          loader: 'js',
        }));
      },
    });
  }
  return build({
    stdin: { contents: `export * from '${entry}';`, resolveDir: root, loader: 'ts' },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    plugins,
  });
};

const protoBundle = await bundleSource('./src/main/dohProtocol.ts');
const resolverBundle = await bundleSource('./src/main/dohResolver.ts', true);

const loadModule = (bundle) => {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  return module.exports;
};

const proto = loadModule(protoBundle);
const loadResolver = () => loadModule(resolverBundle);

const dnsName = (name) => {
  if (!name) return Buffer.from([0]);
  const parts = [];
  for (const label of name.split('.')) {
    const bytes = Buffer.from(label, 'ascii');
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
};

const u16 = (value) => {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16BE(value);
  return buffer;
};

const param = (key, value) => Buffer.concat([u16(key), u16(value.length), value]);

const alpnParam = (...values) => {
  const items = values.map((value) => {
    const bytes = Buffer.from(value, 'ascii');
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  return param(1, Buffer.concat(items));
};

const echList = (configs) => {
  const entries = configs.map((config) =>
    Buffer.concat([Buffer.from([0xfe, 0x0d]), u16(config.length), config]),
  );
  const list = Buffer.concat(entries);
  return Buffer.concat([u16(list.length), list]);
};

const echParam = (configs) => param(5, echList(configs));

const listOf = (config) => echList([config]);

const serviceRdata = ({ priority = 1, target = '', params = [] }) =>
  Buffer.concat([u16(priority), dnsName(target), ...params]);

const readQuestion = (query) => {
  let offset = 12;
  const labels = [];
  for (;;) {
    const length = query[offset];
    offset += 1;
    if (length === 0) break;
    labels.push(query.subarray(offset, offset + length).toString('ascii'));
    offset += length;
  }
  return {
    name: labels.join('.').toLowerCase(),
    type: query.readUInt16BE(offset),
    qname: query.subarray(12, offset),
  };
};

const makeResponse = (query, records, rcode = 0) => {
  const question = readQuestion(query);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(query.readUInt16BE(0), 0);
  header.writeUInt16BE(0x8180 | rcode, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(records.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  const questionSection = Buffer.concat([question.qname, u16(question.type), u16(1)]);
  const answers = records.map((record) => {
    const fixed = Buffer.alloc(10);
    fixed.writeUInt16BE(record.type ?? 65, 0);
    fixed.writeUInt16BE(1, 2);
    fixed.writeUInt32BE(record.ttl ?? 120, 4);
    fixed.writeUInt16BE(record.rdata.length, 8);
    return Buffer.concat([dnsName(record.owner ?? question.name), fixed, record.rdata]);
  });
  return Buffer.concat([header, questionSection, ...answers]);
};

const makeEchConfig = (seed) => Buffer.from(`ech-${seed}`, 'utf8');
const configAnswer = (config, owner = 'stats.example') => ({
  owner,
  rdata: serviceRdata({ params: [echParam([config])] }),
});
const emptyAnswer = () => ({
  owner: 'stats.example',
  rdata: serviceRdata({ params: [] }),
});

const createFixture = () => {
  const resolver = loadResolver();
  const calls = [];
  let handler = async () => {
    throw new Error('unexpected query');
  };
  resolver.setDohHttpTransport(async (endpoint, body, signal) => {
    const call = {
      url: endpoint.toString(),
      host: endpoint.hostname,
      type: readQuestion(body).type,
      signal,
    };
    calls.push(call);
    const response = await handler(call, body);
    return { status: 200, body: response };
  });
  resolver.setEchConfigValidator((config) => config.includes(Buffer.from('ech-')));
  return {
    resolver,
    calls,
    respond: (fn) => {
      handler = fn;
    },
  };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('HTTPS SvcParams parser picks lowest usable priority on the origin and validates RFC rules', () => {
  const query = proto.encodeDohQuery('stats.example', 65);
  const cfgLow = makeEchConfig('low');
  const cfgHigh = makeEchConfig('high');
  const rdataA = serviceRdata({
    priority: 10,
    target: '',
    params: [alpnParam('http/1.1', 'h2'), param(3, u16(443)), echParam([cfgHigh])],
  });
  const rdataB = serviceRdata({
    priority: 1,
    target: '',
    params: [alpnParam('http/1.1'), param(3, u16(443)), echParam([cfgLow])],
  });
  const parsed = proto.parseDohResponse(
    makeResponse(query, [
      { owner: 'stats.example', rdata: rdataA },
      { owner: 'stats.example', rdata: rdataB },
    ]),
    { id: query.readUInt16BE(0), name: 'stats.example', type: 65 },
  );
  assert.deepEqual(parsed.echConfig, listOf(cfgLow));
  assert.equal(parsed.ttlSeconds, 120);

  // port 非 443、priority=0（AliasMode）、mandatory 包含未知必需键均视为不可用
  const badPort = serviceRdata({
    priority: 1,
    target: '',
    params: [param(3, u16(8443)), echParam([cfgHigh])],
  });
  const aliasMode = serviceRdata({
    priority: 0,
    target: 'other.example',
    params: [echParam([cfgHigh])],
  });
  // mandatory 声明了未提供的 key 属于报文非法
  const missingMandatoryKey = serviceRdata({
    priority: 1,
    target: '',
    params: [param(0, u16(4)), echParam([cfgHigh])],
  });
  assert.throws(() =>
    proto.parseDohResponse(
      makeResponse(query, [{ owner: 'stats.example', rdata: missingMandatoryKey }]),
    ),
  );

  const unsupportedMandatory = serviceRdata({
    priority: 1,
    target: '',
    params: [param(0, u16(4)), param(4, Buffer.from([1, 2, 3, 4])), echParam([cfgHigh])],
  });
  for (const rdata of [badPort, aliasMode, unsupportedMandatory]) {
    const result = proto.parseDohResponse(makeResponse(query, [{ owner: 'stats.example', rdata }]));
    assert.equal(result.echConfig, undefined);
    assert.equal(result.ttlSeconds, 15);
  }

  const noHttp11 = serviceRdata({
    priority: 1,
    target: '',
    params: [alpnParam('h2'), param(2, Buffer.alloc(0)), echParam([cfgHigh])],
  });
  assert.equal(
    proto.parseDohResponse(makeResponse(query, [{ owner: 'stats.example', rdata: noHttp11 }]))
      .echConfig,
    undefined,
  );

  const unrelated = proto.parseDohResponse(
    makeResponse(query, [{ owner: 'other.example', rdata: rdataB }]),
  );
  assert.equal(unrelated.echConfig, undefined);

  // target name 禁止压缩指针；SvcParams key 必须严格递增
  const compressedTarget = Buffer.concat([u16(1), Buffer.from([0xc0, 0x0c]), echParam([cfgHigh])]);
  assert.throws(() =>
    proto.parseDohResponse(
      makeResponse(query, [{ owner: 'stats.example', rdata: compressedTarget }]),
    ),
  );
  const unsorted = serviceRdata({
    priority: 1,
    target: '',
    params: [param(3, u16(443)), alpnParam('http/1.1'), echParam([cfgHigh])],
  });
  assert.throws(() =>
    proto.parseDohResponse(makeResponse(query, [{ owner: 'stats.example', rdata: unsorted }])),
  );
});

test('HTTPS parser follows CNAME chain ownership and ignores off-chain records', () => {
  const query = proto.encodeDohQuery('stats.example', 65);
  const cfg = makeEchConfig('cname');
  const parsed = proto.parseDohResponse(
    makeResponse(query, [
      { owner: 'stats.example', type: 5, rdata: dnsName('edge.stats.example') },
      { owner: 'evil.example', rdata: serviceRdata({ params: [echParam([cfg])] }) },
      {
        owner: 'edge.stats.example',
        rdata: serviceRdata({ params: [echParam([cfg])] }),
      },
    ]),
    { type: 65 },
  );
  assert.deepEqual(parsed.echConfig, listOf(cfg));
});

test('lookupEchConfig races three public DoH providers in system mode and caches result', async () => {
  const f = createFixture();
  f.resolver.setDohResolverConfig([], 'system');
  const cfg = makeEchConfig('winner');
  f.resolver.setDohHttpTransport(async (endpoint, body) => {
    f.calls.push({ url: endpoint.toString(), type: readQuestion(body).type });
    assert.equal(readQuestion(body).type, 65);
    if (endpoint.hostname === 'cloudflare-dns.com') {
      await sleep(15);
      return { status: 200, body: makeResponse(body, [configAnswer(cfg)]) };
    }
    return { status: 200, body: makeResponse(body, [emptyAnswer()]) };
  });

  const first = await f.resolver.lookupEchConfig('STATS.example.');
  assert.deepEqual(first.echConfig, listOf(cfg));
  assert.equal(first.echProvider, 'cloudflare');
  assert.equal(first.fromCache, false);
  assert.equal(f.calls.length, 3);
  const hosts = f.calls.map((call) => new URL(call.url).hostname).sort();
  assert.deepEqual(hosts, ['cloudflare-dns.com', 'dns.alidns.com', 'doh.pub']);

  const second = await f.resolver.lookupEchConfig('stats.example');
  assert.equal(second.fromCache, true);
  assert.equal(second.echProvider, 'cloudflare');
  assert.deepEqual(second.echConfig, listOf(cfg));
  assert.equal(f.calls.length, 3);
});

test('lookupEchConfig rejects private or literal targets and disabled DoH', async () => {
  const f = createFixture();
  f.resolver.setDohResolverConfig([], 'system');
  for (const host of [
    '127.0.0.1',
    'printer.local',
    'localhost',
    'foo.localhost',
    'router',
    '[::1]',
  ]) {
    const answer = await f.resolver.lookupEchConfig(host);
    assert.equal(answer.error, 'ECH 仅支持公共域名', host);
  }
  f.resolver.setDohResolverConfig([], 'off');
  const off = await f.resolver.lookupEchConfig('stats.example');
  assert.equal(off.error, 'DoH 未就绪或已关闭');
  assert.equal(f.calls.length, 0);
});

test('unusable ECH candidates cannot win and mixed error plus empty is not cached', async () => {
  const f = createFixture();
  f.resolver.setDohResolverConfig(
    ['https://one.example/dns-query', 'https://two.example/dns-query'],
    'custom',
  );
  f.resolver.setEchEndpointStaggerForTesting(500);
  const good = makeEchConfig('good');
  const unsupported = Buffer.from('unsupported-cfg', 'utf8');
  f.resolver.setEchConfigValidator((config) => config.includes(good));

  // 第一家先返回底层不支持的有效编码配置，应立即让位给第二家而不是直接获胜
  f.resolver.setDohHttpTransport(async (endpoint, body) => {
    f.calls.push({ url: endpoint.toString() });
    if (endpoint.hostname === 'one.example') {
      return {
        status: 200,
        body: makeResponse(body, [configAnswer(unsupported)]),
      };
    }
    await sleep(20);
    return { status: 200, body: makeResponse(body, [configAnswer(good)]) };
  });
  const answer = await f.resolver.lookupEchConfig('stats.example');
  assert.deepEqual(answer.echConfig, listOf(good));
  assert.equal(answer.echProvider, 'custom');
  assert.deepEqual(
    f.calls.map((c) => c.url),
    ['https://one.example/dns-query', 'https://two.example/dns-query'],
  );

  // 混合合法空结果与查询错误：返回 error 且不写缓存，下一次仍然发起查询
  f.resolver.clearDohResolverCache();
  let round = 0;
  f.resolver.setDohHttpTransport(async (endpoint, body) => {
    if (endpoint.hostname === 'one.example') {
      round += 1;
      return { status: 200, body: makeResponse(body, [emptyAnswer()]) };
    }
    throw new Error('DoH network down');
  });
  const mixed = await f.resolver.lookupEchConfig('stats.example');
  assert.equal(mixed.echConfig, null);
  assert.ok(mixed.error);
  const again = await f.resolver.lookupEchConfig('stats.example');
  assert.ok(again.error);
  assert.ok(round >= 2, 'errors must not be cached as a negative result');
});

test('all-empty HTTPS replies produce a short negative cache, refresh bypasses and coalesces', async () => {
  const f = createFixture();
  f.resolver.setDohResolverConfig('https://doh.example/dns-query', 'dnspod');
  let count = 0;
  f.resolver.setDohHttpTransport(async (_endpoint, body) => {
    count += 1;
    return { status: 200, body: makeResponse(body, [emptyAnswer()]) };
  });
  const empty = await f.resolver.lookupEchConfig('stats.example');
  assert.equal(empty.echConfig, null);
  assert.equal(empty.error, undefined);
  const cached = await f.resolver.lookupEchConfig('stats.example');
  assert.equal(cached.fromCache, true);
  assert.equal(count, 1);

  f.resolver.setDohHttpTransport(async (_endpoint, body) => {
    count += 1;
    await sleep(20);
    return { status: 200, body: makeResponse(body, [emptyAnswer()]) };
  });
  await Promise.all([
    f.resolver.lookupEchConfig('stats.example', { refresh: true }),
    f.resolver.lookupEchConfig('stats.example', { refresh: true }),
  ]);
  assert.equal(count, 2);
});

test('HTTPS parser skips Answer-section RRSIG and lookup falls back across priority candidates', async () => {
  const query = proto.encodeDohQuery('stats.example', 65);
  const unsupported = Buffer.from('unsupported-ech', 'utf8');
  const good = makeEchConfig('second-priority');
  const rdataFirst = serviceRdata({ priority: 5, params: [echParam([unsupported])] });
  const rdataSecond = serviceRdata({ priority: 20, params: [echParam([good])] });
  const parsed = proto.parseDohResponse(
    makeResponse(query, [
      { type: 46, owner: 'stats.example', ttl: 300, rdata: Buffer.from([0x01, 0x02, 0x03]) },
      { owner: 'stats.example', rdata: rdataFirst },
      { owner: 'stats.example', rdata: rdataSecond },
    ]),
    { type: 65 },
  );
  assert.deepEqual(parsed.echConfigs, [listOf(unsupported), listOf(good)]);
  assert.deepEqual(parsed.echConfig, listOf(unsupported));

  const f = createFixture();
  f.resolver.setDohResolverConfig('https://doh.example/dns-query', 'custom');
  f.resolver.setEchConfigValidator((config) => config.equals(listOf(good)));
  let httpCalls = 0;
  f.resolver.setDohHttpTransport(async (_endpoint, body) => {
    httpCalls += 1;
    return {
      status: 200,
      body: makeResponse(body, [
        { type: 46, owner: 'stats.example', rdata: Buffer.from([0x09, 0x08]) },
        { owner: 'stats.example', rdata: rdataFirst },
        { owner: 'stats.example', rdata: rdataSecond },
      ]),
    };
  });
  const answer = await f.resolver.lookupEchConfig('stats.example');
  assert.deepEqual(answer.echConfig, listOf(good), '首条 ECH 配置不受支持时应回退到次优记录');
  assert.equal(httpCalls, 1, '同一 DoH 响应内回退不应再查询下一端点');
});

test('coalesced lookupEchConfig isolates caller abort signals and only aborts underlying query after all leave', async () => {
  const f = createFixture();
  f.resolver.setDohResolverConfig('https://doh.example/dns-query', 'custom');
  const cfg = makeEchConfig('shared-signal');
  let httpSignal;
  let releaseHttp;
  const gate = new Promise((resolve) => {
    releaseHttp = resolve;
  });
  f.resolver.setDohHttpTransport(async (_endpoint, body, signal) => {
    httpSignal = signal;
    await gate;
    return { status: 200, body: makeResponse(body, [configAnswer(cfg)]) };
  });

  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = f.resolver.lookupEchConfig('stats.example', { signal: firstController.signal });
  const second = f.resolver.lookupEchConfig('stats.example', { signal: secondController.signal });
  while (!httpSignal) await sleep(1);

  firstController.abort();
  await assert.rejects(first, (error) => error.name === 'AbortError');
  assert.equal(httpSignal.aborted, false, '其他订阅方仍在等待时不得中止底层共享查询');

  releaseHttp();
  const secondAnswer = await second;
  assert.deepEqual(secondAnswer.echConfig, listOf(cfg));

  // 反向验证：后到的订阅方先取消也不影响先到订阅方拿到结果。
  let releaseSecond;
  const gate2 = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  f.resolver.setDohHttpTransport(async (_endpoint, body) => {
    await gate2;
    return { status: 200, body: makeResponse(body, [configAnswer(cfg, 'cache-b.example')]) };
  });
  const aController = new AbortController();
  const bController = new AbortController();
  const a = f.resolver.lookupEchConfig('cache-b.example', { signal: aController.signal });
  const b = f.resolver.lookupEchConfig('cache-b.example', { signal: bController.signal });
  await sleep(10);
  bController.abort();
  await assert.rejects(b, (error) => error.name === 'AbortError');
  releaseSecond();
  const aAnswer = await a;
  assert.deepEqual(
    aAnswer.echConfig,
    listOf(cfg),
    JSON.stringify({ error: aAnswer.error, provider: aAnswer.echProvider }),
  );

  // 全部订阅方取消时，底层共享查询收到 abort。
  let lastSignal;
  f.resolver.setDohHttpTransport(async (_endpoint, _body, signal) => {
    lastSignal = signal;
    await new Promise((resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        { once: true },
      );
    });
    return { status: 200, body: Buffer.alloc(0) };
  });
  const allA = new AbortController();
  const allB = new AbortController();
  const allPendingA = f.resolver
    .lookupEchConfig('all-cancel.example', { signal: allA.signal })
    .catch((error) => error);
  const allPendingB = f.resolver
    .lookupEchConfig('all-cancel.example', { signal: allB.signal })
    .catch((error) => error);
  while (!lastSignal) await sleep(1);
  allA.abort();
  assert.equal(lastSignal.aborted, false);
  allB.abort();
  const [errA, errB] = await Promise.all([allPendingA, allPendingB]);
  assert.equal(errA.name, 'AbortError');
  assert.equal(errB.name, 'AbortError');
  assert.equal(lastSignal.aborted, true, '最后一个订阅方取消后应中止底层共享查询');
});

test('selected provider scope restricts ECH lookups to that resolver and cache is independent', async () => {
  const f = createFixture();
  f.resolver.setDohResolverConfig(['https://cloudflare-dns.com/dns-query'], 'cloudflare');
  f.resolver.setDohHttpTransport(async (endpoint, body) => {
    f.calls.push({ url: endpoint.toString(), type: readQuestion(body).type });
    return { status: 200, body: makeResponse(body, [configAnswer(makeEchConfig('cf'))]) };
  });
  const ech = await f.resolver.lookupEchConfig('stats.example');
  assert.equal(ech.echProvider, 'cloudflare');
  assert.deepEqual(
    f.calls.map((c) => c.type),
    [65],
  );
  assert.equal(f.calls.length, 1);
});
