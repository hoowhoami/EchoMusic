import assert from 'node:assert/strict';
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export * from './src/main/dohResolver.ts';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  plugins: [
    {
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
    },
  ],
});

// 每个测试重新求值 bundle，避免模块级 endpoint/cache 状态互相污染。
const loadResolver = () => {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  return module.exports;
};

const turn = () => new Promise((resolve) => setImmediate(resolve));

const readQuestion = (query) => {
  let offset = 12;
  const labels = [];
  for (;;) {
    const length = query[offset];
    if (length === 0) {
      offset += 1;
      break;
    }
    labels.push(query.subarray(offset + 1, offset + 1 + length).toString('ascii'));
    offset += 1 + length;
  }
  return { name: labels.join('.'), type: query.readUInt16BE(offset) };
};

// 构造与查询同 ID、问题为 name/type 的响应；rcode=3 表示 NXDOMAIN。
const buildResponse = (id, name, type, addresses, options = {}) => {
  const question = [];
  for (const label of name.split('.')) question.push(label.length, ...Buffer.from(label));
  question.push(0, (type >> 8) & 0xff, type & 0xff, 0, 1);
  const answers = [];
  for (const address of addresses) {
    answers.push(
      0xc0,
      0x0c,
      (type >> 8) & 0xff,
      type & 0xff,
      0,
      1,
      0,
      0,
      0,
      60,
      (address.length >> 8) & 0xff,
      address.length & 0xff,
      ...address,
    );
  }
  const flags = 0x8180 | (options.rcode ?? 0);
  return Buffer.from([
    (id >> 8) & 0xff,
    id & 0xff,
    (flags >> 8) & 0xff,
    flags & 0xff,
    0,
    1,
    0,
    addresses.length,
    0,
    0,
    0,
    0,
    ...question,
    ...answers,
  ]);
};

const createTransport = (handler) => {
  const calls = [];
  const transport = async (endpoint, body, signal) => {
    calls.push({ endpoint: endpoint.toString(), body, signal });
    return handler(endpoint, body, signal);
  };
  return { transport, calls };
};

const answeringHandler =
  (addressesByType = { 1: [[93, 184, 216, 34]], 28: [] }) =>
  async (_endpoint, body) => {
    const { name, type } = readQuestion(body);
    return {
      status: 200,
      body: buildResponse(body.readUInt16BE(0), name, type, addressesByType[type] ?? []),
    };
  };

const lookup = (resolver, hostname, options = {}) =>
  new Promise((resolve, reject) => {
    const fn = resolver.getDohLookup();
    assert.ok(fn, 'DoH lookup 应已启用');
    fn(hostname, options, (error, address, family) => {
      if (error) reject(error);
      else resolve({ address, family });
    });
  });

test('启动检测在 DoH 返回地址时通过', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  resolver.setDohHttpTransport(answeringHandler());
  assert.deepEqual(await resolver.checkDohConnectivity(), { ok: true });
});

test('启动检测在 DoH 失败时返回错误且不修改配置', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  resolver.setDohHttpTransport(async () => ({ status: 503, body: Buffer.alloc(0) }));
  const urlBefore = resolver.getDohResolverUrl();
  const result = await resolver.checkDohConnectivity();
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /HTTP 503/);
  assert.equal(resolver.getDohResolverUrl(), urlBefore);
});

test('首个 DoH 地址失败时按顺序回退到后续地址', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig([
    'https://dns.alidns.com/dns-query',
    'https://223.5.5.5/dns-query',
  ]);
  assert.deepEqual(resolver.getDohResolverUrls(), [
    'https://dns.alidns.com/dns-query',
    'https://223.5.5.5/dns-query',
  ]);
  const { transport, calls } = createTransport(async (endpoint, body) => {
    if (endpoint.hostname === 'dns.alidns.com') throw new Error('blocked');
    const { name, type } = readQuestion(body);
    return {
      status: 200,
      body: buildResponse(body.readUInt16BE(0), name, type, type === 1 ? [[93, 184, 216, 34]] : []),
    };
  });
  resolver.setDohHttpTransport(transport);
  assert.deepEqual(await resolver.checkDohConnectivity(), { ok: true });
  assert.deepEqual(
    calls.map(({ endpoint }) => endpoint),
    ['https://dns.alidns.com/dns-query', 'https://223.5.5.5/dns-query'],
  );
});

test('多 DoH 地址全部失败时返回首个错误', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig([
    'https://first.example/dns-query',
    'https://second.example/dns-query',
  ]);
  resolver.setDohHttpTransport(async (endpoint) => {
    throw new Error(`blocked ${endpoint.hostname}`);
  });
  const result = await resolver.checkDohConnectivity();
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /blocked first\.example/);
});

// 模拟无响应的 DoH 地址：一直挂起，直到查询被取消
const hangUntilAborted = async (signal) =>
  new Promise((_resolve, reject) => {
    const cancel = () => reject(new Error('cancelled'));
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });

const singleAddressHandler = async (_endpoint, body) => {
  const { name, type } = readQuestion(body);
  return {
    status: 200,
    body: buildResponse(body.readUInt16BE(0), name, type, type === 1 ? [[93, 184, 216, 34]] : []),
  };
};

test('首地址无响应时后续地址提前加入竞争，并取消仍在途的首地址查询', async () => {
  const resolver = loadResolver();
  resolver.setDohTimeoutForTesting(600);
  resolver.setDohEndpointStaggerForTesting(50);
  resolver.setDohResolverConfig([
    'https://first.example/dns-query',
    'https://second.example/dns-query',
    'https://third.example/dns-query',
  ]);
  let firstSignal = null;
  const { transport, calls } = createTransport(async (endpoint, body, signal) => {
    if (endpoint.hostname === 'first.example') {
      firstSignal = signal;
      return hangUntilAborted(signal);
    }
    return singleAddressHandler(endpoint, body);
  });
  resolver.setDohHttpTransport(transport);

  assert.deepEqual(await resolver.checkDohConnectivity(), { ok: true });
  assert.deepEqual(
    calls.map(({ endpoint }) => new URL(endpoint).hostname),
    ['first.example', 'second.example'],
    '第二个地址得出结论后不应再查询第三个地址',
  );
  assert.equal(firstSignal?.aborted, true, '已有结论后应取消仍在途的首地址查询');
});

test('全部地址无响应时总耗时不超过单次超时', async () => {
  const resolver = loadResolver();
  resolver.setDohTimeoutForTesting(300);
  resolver.setDohEndpointStaggerForTesting(50);
  resolver.setDohResolverConfig([
    'https://first.example/dns-query',
    'https://second.example/dns-query',
    'https://third.example/dns-query',
  ]);
  const { transport, calls } = createTransport((_endpoint, _body, signal) =>
    hangUntilAborted(signal),
  );
  resolver.setDohHttpTransport(transport);

  const started = Date.now();
  const result = await resolver.checkDohConnectivity();
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /DoH 查询超时/);
  assert.equal(calls.length, 3, '三个地址都应被尝试');
  assert.ok(elapsed >= 280, `应等待到共享截止时间，实际 ${elapsed}ms`);
  assert.ok(
    elapsed < 800,
    `总耗时应接近单次超时 300ms，而不是逐个地址累加到 900ms，实际 ${elapsed}ms`,
  );
});

test('后续地址先失败时，全部失败后仍返回地址顺序最靠前的错误', async () => {
  const resolver = loadResolver();
  resolver.setDohTimeoutForTesting(200);
  resolver.setDohEndpointStaggerForTesting(20);
  resolver.setDohResolverConfig([
    'https://first.example/dns-query',
    'https://second.example/dns-query',
  ]);
  const { transport } = createTransport(async (endpoint, _body, signal) => {
    if (endpoint.hostname === 'first.example') return hangUntilAborted(signal);
    throw new Error('blocked second.example');
  });
  resolver.setDohHttpTransport(transport);

  const result = await resolver.checkDohConnectivity();
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /DoH 查询超时/);
  assert.doesNotMatch(result.error ?? '', /blocked second\.example/);
});

test('IPv6 字面量不经过 DoH 查询', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  const { transport, calls } = createTransport(answeringHandler());
  resolver.setDohHttpTransport(transport);
  const result = await lookup(resolver, '[::1]');
  assert.deepEqual(result, { address: '::1', family: 6 });
  assert.equal(calls.length, 0);
});

test('缓存命中：同一域名第二次查询不再访问 DoH 传输层', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  const { transport, calls } = createTransport(answeringHandler());
  resolver.setDohHttpTransport(transport);

  const first = await lookup(resolver, 'cache.example');
  assert.deepEqual(first, { address: '93.184.216.34', family: 4 });
  assert.equal(calls.length, 2, '首次查询应发出 A 与 AAAA 两个请求');

  const second = await lookup(resolver, 'cache.example');
  assert.deepEqual(second, first);
  assert.equal(calls.length, 2, '缓存命中不应再发出请求');
});

test('NXDOMAIN 负缓存：重复查询直接 ENOTFOUND 且不再请求 DoH', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  const { transport, calls } = createTransport(async (_endpoint, body) => {
    const { name, type } = readQuestion(body);
    return {
      status: 200,
      body: buildResponse(body.readUInt16BE(0), name, type, [], { rcode: 3 }),
    };
  });
  resolver.setDohHttpTransport(transport);

  await assert.rejects(
    lookup(resolver, 'missing.example'),
    (error) => error.code === 'ENOTFOUND',
    'NXDOMAIN 应转换为 ENOTFOUND',
  );
  assert.equal(calls.length, 2, '首次 NXDOMAIN 应发出 A 与 AAAA 两个请求');

  await assert.rejects(
    lookup(resolver, 'missing.example'),
    (error) => error.code === 'ENOTFOUND',
    '负缓存命中仍应返回 ENOTFOUND',
  );
  assert.equal(calls.length, 2, '负缓存命中不应再发出请求');
});

test('NOERROR 但无地址的响应同样写入负缓存', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  const { transport, calls } = createTransport(async (_endpoint, body) => {
    const { name, type } = readQuestion(body);
    return {
      status: 200,
      body: buildResponse(body.readUInt16BE(0), name, type, []),
    };
  });
  resolver.setDohHttpTransport(transport);

  await assert.rejects(
    lookup(resolver, 'nodata.example'),
    (error) => error.code === 'ENOTFOUND',
    '无地址结果应转换为 ENOTFOUND',
  );
  assert.equal(calls.length, 2);

  await assert.rejects(lookup(resolver, 'nodata.example'), (error) => error.code === 'ENOTFOUND');
  assert.equal(calls.length, 2, '无地址负缓存命中不应再发出请求');
});

test('并发 inflight 去重：同一域名的并发查询只发一轮请求', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  const pending = [];
  const { transport, calls } = createTransport(
    (_endpoint, body) =>
      new Promise((resolve) => {
        pending.push({ body, resolve });
      }),
  );
  resolver.setDohHttpTransport(transport);

  const first = lookup(resolver, 'dedupe.example');
  const second = lookup(resolver, 'dedupe.example');
  await turn();
  assert.equal(calls.length, 2, '并发查询应共享同一组 A/AAAA 请求');

  for (const item of pending) {
    const { name, type } = readQuestion(item.body);
    const addresses =
      type === 1 ? [[1, 2, 3, 4]] : [[0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]];
    item.resolve({
      status: 200,
      body: buildResponse(item.body.readUInt16BE(0), name, type, addresses),
    });
  }
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(firstResult, { address: '1.2.3.4', family: 4 });
  assert.deepEqual(secondResult, firstResult);
  assert.equal(calls.length, 2);
});

test('切换 DoH 配置会丢弃旧 endpoint 的并发结果并使用新地址', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://old.example/dns-query');
  const pending = [];
  let handler = (_endpoint, body) =>
    new Promise((resolve) => {
      pending.push({ body, resolve });
    });
  const { transport, calls } = createTransport((endpoint, body, signal) =>
    handler(endpoint, body, signal),
  );
  resolver.setDohHttpTransport(transport);

  const oldLookup = lookup(resolver, 'switch.example');
  await turn();
  assert.equal(pending.length, 2);
  resolver.setDohResolverConfig('https://new.example/dns-query');
  for (const item of pending) {
    const { name, type } = readQuestion(item.body);
    item.resolve({
      status: 200,
      body: buildResponse(item.body.readUInt16BE(0), name, type, [[5, 6, 7, 8]]),
    });
  }
  await assert.rejects(
    oldLookup,
    (error) => error.code === 'EAI_AGAIN',
    '切换配置后旧结果必须被丢弃',
  );
  assert.ok(calls.every((call) => call.endpoint === 'https://old.example/dns-query'));

  handler = answeringHandler();
  const result = await lookup(resolver, 'switch.example');
  assert.deepEqual(result, { address: '93.184.216.34', family: 4 });
  assert.equal(calls.at(-1).endpoint, 'https://new.example/dns-query');
});

test('DoH 总超时：即使传输层忽略 AbortSignal 也会在截止时间失败', async () => {
  const resolver = loadResolver();
  resolver.setDohTimeoutForTesting(40);
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  resolver.setDohHttpTransport(() => new Promise(() => {}));

  const started = Date.now();
  await assert.rejects(lookup(resolver, 'hang.example'), /DoH 查询超时/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 20, `超时应至少等待注入的 40ms，实际 ${elapsed}ms`);
  assert.ok(elapsed < 2000, `超时不应依赖默认 5000ms，实际 ${elapsed}ms`);
});

test('响应事务 ID 与查询不一致时拒绝', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  resolver.setDohHttpTransport(async (_endpoint, body) => {
    const { name, type } = readQuestion(body);
    return {
      status: 200,
      body: buildResponse((body.readUInt16BE(0) + 1) & 0xffff, name, type, [[9, 9, 9, 9]]),
    };
  });
  await assert.rejects(lookup(resolver, 'wrong-id.example'), /事务 ID 不匹配/);
});

test('解析缓存有最大条目数并淘汰最久未使用的条目', async () => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  const { transport, calls } = createTransport(answeringHandler());
  resolver.setDohHttpTransport(transport);

  for (let index = 0; index < 520; index += 1) {
    await lookup(resolver, `host-${index}.example`);
  }
  assert.equal(calls.length, 520 * 2);

  await lookup(resolver, 'host-0.example');
  assert.equal(calls.length, 520 * 2 + 2, '最早的条目应已被 LRU 淘汰');
  await lookup(resolver, 'host-519.example');
  assert.equal(calls.length, 520 * 2 + 2, '最近的条目应仍在缓存中');
});

// 临时替换系统解析（dns.lookup）；解析器 bundle 通过 require('node:dns') 拿到的是同一个模块对象。
const stubSystemLookup = (t, handler) => {
  const original = dns.lookup;
  dns.lookup = handler;
  t.after(() => {
    dns.lookup = original;
  });
};

test('私有/局域网名称改用系统解析，不经过 DoH 传输层', async (t) => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  const { transport, calls } = createTransport(answeringHandler());
  resolver.setDohHttpTransport(transport);
  const systemCalls = [];
  stubSystemLookup(t, (hostname, options, callback) => {
    systemCalls.push({ hostname, options });
    callback(null, [{ address: '192.168.1.20', family: 4 }]);
  });

  // 与原生 doh.rs 的 classifies_private_hostnames_for_system_resolution 使用同一份清单
  const privateHosts = [
    'nas',
    'printer.local',
    'router.lan',
    'host.home.arpa',
    'db.internal',
    'portal.corp',
    'box.intranet',
    'disk.private',
    'media.home',
    'gateway.localdomain',
  ];
  for (const host of privateHosts) {
    assert.deepEqual(await lookup(resolver, host), { address: '192.168.1.20', family: 4 });
  }
  assert.equal(calls.length, 0, '私有名称不得发往公共 DoH');
  assert.equal(systemCalls.length, privateHosts.length);
  assert.ok(systemCalls.every((item) => item.options.all === true));

  // 公共域名仍然只走 DoH
  assert.deepEqual(await lookup(resolver, 'www.kugou.com'), {
    address: '93.184.216.34',
    family: 4,
  });
  assert.equal(systemCalls.length, privateHosts.length, '公共域名不得使用系统解析');
});

test('系统解析私有名称失败时返回原始错误码且不做负缓存', async (t) => {
  const resolver = loadResolver();
  resolver.setDohResolverConfig('https://dns.example/dns-query');
  const { transport, calls } = createTransport(answeringHandler());
  resolver.setDohHttpTransport(transport);
  let attempts = 0;
  stubSystemLookup(t, (_hostname, _options, callback) => {
    attempts += 1;
    const error = new Error('getaddrinfo ENOTFOUND missing.local');
    error.code = 'ENOTFOUND';
    callback(error);
  });

  for (let index = 0; index < 2; index += 1) {
    await assert.rejects(lookup(resolver, 'missing.local'), (error) => error.code === 'ENOTFOUND');
  }
  assert.equal(attempts, 2, '系统解析失败不做负缓存，每次都重新交给系统');
  assert.equal(calls.length, 0, '私有名称不得发往公共 DoH');
});

test('私有域名后缀清单与原生 doh.rs 保持一致', () => {
  const resolver = loadResolver();
  const rust = readFileSync(
    new URL(
      '../native/echo-audio-player/vendor/ffmpeg-audio/crates/ffmpeg_audio/src/core/doh.rs',
      import.meta.url,
    ),
    'utf8',
  );
  const block = /const PRIVATE_HOSTNAME_SUFFIXES:\s*\[&str; \d+\] = \[([\s\S]*?)\];/.exec(rust);
  assert.ok(block, '应能在 doh.rs 中找到私有域名后缀清单');
  const rustSuffixes = [...block[1].matchAll(/"(\.[a-z.]+)"/g)].map(([, suffix]) => suffix);
  assert.ok(rustSuffixes.length > 0, '应能从 doh.rs 中提取到私有域名后缀');
  assert.deepEqual(
    [...resolver.PRIVATE_HOSTNAME_SUFFIXES],
    rustSuffixes,
    'Node 与原生解析器的私有域名后缀清单必须一致',
  );
});

test('DoH 响应体超过上限时流式读取会提前中止', async () => {
  const resolver = loadResolver();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      // 恰好等于上限的内容允许通过，这里多出一个字节以触发截断
      controller.enqueue(new Uint8Array(64 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(resolver.readDohBodyWithLimit(new Response(stream)), /DoH 响应过大/);
  assert.equal(cancelled, true, '超过上限后应中止读取，不继续接收数据');
});

test('未超过上限的 DoH 响应体按顺序拼接，空响应体返回空内容', async () => {
  const resolver = loadResolver();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]));
      controller.enqueue(new Uint8Array([3]));
      controller.close();
    },
  });
  assert.deepEqual(
    await resolver.readDohBodyWithLimit(new Response(stream)),
    Buffer.from([1, 2, 3]),
  );
  assert.deepEqual(await resolver.readDohBodyWithLimit(new Response(null)), Buffer.alloc(0));
});
