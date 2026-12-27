import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);

const bundle = await build({
  stdin: {
    contents: `export * from './src/main/echTransport.ts';`,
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
      name: 'host-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({
          path: 'electron',
          namespace: 'fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => {
          if (args.path === 'electron') {
            return {
              contents: `export const app = { isPackaged: false }; export const net = { request() { throw new Error('no electron net in unit test'); } };`,
              loader: 'js',
            };
          }
          return { contents: 'export default {};', loader: 'js' };
        });
        builder.onResolve({ filter: /logger$/ }, () => ({
          path: 'logger',
          namespace: 'logger-fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'logger-fixture' }, () => ({
          contents: `export default { info(){}, warn(){}, debug(){}, error(){} };`,
          loader: 'js',
        }));
        builder.onResolve({ filter: /^\.\/networkPolicy$/ }, () => ({
          path: 'networkPolicy',
          namespace: 'np-fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'np-fixture' }, () => ({
          contents: `export const getManagedNetworkSession = async () => ({}); export const attachProxyLoginHandler = () => {}; export const resolveNativeProxyUrls = async () => [''];`,
          loader: 'js',
        }));
        builder.onResolve({ filter: /^\.\/dohResolver$/ }, () => ({
          path: 'dohResolver',
          namespace: 'doh-fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'doh-fixture' }, () => ({
          contents: `export const getDohLookup = () => undefined; export const isDohDisabled = () => false; export const lookupEchConfig = async () => ({ echConfig: null, echProvider: '', fromCache: false }); export const onDohRouteChange = () => () => {}; export const setEchConfigValidator = () => {};`,
          loader: 'js',
        }));
      },
    },
  ],
});

const loadBundle = () => {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  return module.exports;
};

const { EchPolicy, createEchTransport, classifyElectronNetError } = loadBundle();

const okBody = Buffer.from('{"plugins":[]}');

const setup = (overrides = {}) => {
  const calls = { ordinary: [], ech: [], lookup: [], cancel: [] };
  let behavior = {
    ordinary: async () => ({
      status: 200,
      headers: {},
      body: okBody,
      bytesReceived: okBody.length,
    }),
    lookup: async () => ({
      echConfig: Buffer.from('ech-config-list'),
      echProvider: 'alidns',
      fromCache: false,
    }),
    ech: async () => ({
      status: 200,
      body: okBody,
      headers: { 'content-type': 'application/json' },
    }),
    ...overrides,
  };
  const transport = createEchTransport({
    ordinaryPost: async (url, options) => {
      calls.ordinary.push({ url, ...options });
      return behavior.ordinary(url, options, calls);
    },
    lookupEch: async (host, options) => {
      calls.lookup.push({ host, ...options });
      return behavior.lookup(host, options, calls);
    },
    echPost: async (input) => {
      calls.ech.push(input);
      return behavior.ech(input, calls);
    },
    cancelEchPost: (id) => {
      calls.cancel.push(id);
      return true;
    },
    resolveProxies: async () => [''],
    resolveDirectIps: async () => ({ ips: ['203.0.113.1'], failed: false }),
    isDohOff: () => Boolean(overrides.isDohOff),
    isNativeAvailable: () => overrides.isNativeAvailable ?? true,
  });
  return {
    transport,
    calls,
    set: (next) => {
      behavior = { ...behavior, ...next };
    },
  };
};

const plainFail = (errorKind, errorMessage = `err:${errorKind}`, extra = {}) => ({
  status: 0,
  headers: {},
  body: Buffer.alloc(0),
  bytesReceived: 0,
  errorKind,
  errorMessage,
  ...extra,
});

const URL_STATS = 'https://stats.example/v1/plugins/stats';
const URL_EVENTS = 'https://stats.example/v1/plugins/events';

test('ordinary HTTPS success never touches DoH ECH lookup', async () => {
  for (const policy of [EchPolicy.OnConnectionFailureReadOnly, EchPolicy.OnConnectionFailure]) {
    const t = setup();
    const response = await t.transport.request(URL_STATS, { policy, body: '{}' });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), okBody.toString());
    assert.equal(t.calls.ordinary.length, 1);
    assert.equal(t.calls.lookup.length, 0);
    assert.equal(t.calls.ech.length, 0);
    assert.equal(response.echDiagnostics.lookup, false);
    assert.equal(response.echDiagnostics.plainStatus, 200);
  }
});

test('read-only retries ambiguous disconnect via ECH while write requests never replay it', async () => {
  const readOnly = setup({
    ordinary: async () => plainFail('remote-host-closed', 'net::ERR_CONNECTION_RESET'),
  });
  const readResponse = await readOnly.transport.request(URL_STATS, {
    policy: EchPolicy.OnConnectionFailureReadOnly,
  });
  assert.equal(readResponse.status, 200);
  assert.equal(readOnly.calls.ech.length, 1);
  assert.equal(readOnly.calls.ech[0].resolveIps[0], '203.0.113.1');
  assert.equal(readOnly.calls.ech[0].proxyUrls[0], '');

  const write = setup({
    ordinary: async () => plainFail('remote-host-closed', 'net::ERR_CONNECTION_RESET'),
  });
  await assert.rejects(
    write.transport.request(URL_EVENTS, { policy: EchPolicy.OnConnectionFailure }),
    (error) => error.message === 'net::ERR_CONNECTION_RESET',
  );
  assert.equal(write.calls.lookup.length, 0);
  assert.equal(write.calls.ech.length, 0);
});

test('write requests only fail over before delivery and never after HTTP status or bytes', async () => {
  for (const outcome of [
    plainFail('connection-refused', 'net::ERR_CONNECTION_REFUSED'),
    plainFail('ssl-handshake', 'net::ERR_SSL_PROTOCOL_ERROR'),
  ]) {
    const ok = setup({ ordinary: async () => outcome });
    const response = await ok.transport.request(URL_EVENTS, {
      policy: EchPolicy.OnConnectionFailure,
    });
    assert.equal(response.status, 200);
    assert.equal(ok.calls.ech.length, 1);
  }

  for (const outcome of [
    plainFail('certificate', 'net::ERR_CERT_AUTHORITY_INVALID'),
    { status: 500, headers: {}, body: Buffer.from('no'), bytesReceived: 2 },
    plainFail('connection-refused', 'net::ERR_CONNECTION_REFUSED', { bytesReceived: 12 }),
  ]) {
    const blocked = setup({ ordinary: async () => outcome });
    if (outcome.status) {
      const response = await blocked.transport.request(URL_EVENTS, {
        policy: EchPolicy.OnConnectionFailure,
      });
      assert.equal(response.status, 500);
    } else {
      await assert.rejects(
        blocked.transport.request(URL_EVENTS, { policy: EchPolicy.OnConnectionFailure }),
      );
    }
    assert.equal(blocked.calls.ech.length, 0);
  }
});

test('ordinary first-half timeout reserves budget for ECH lookup and retry', async () => {
  let ordinaryTimeout = 0;
  const started = Date.now();
  const t = setup({
    ordinary: async (_url, options) => {
      ordinaryTimeout = options.timeoutMs;
      await new Promise((resolve) => setTimeout(resolve, options.timeoutMs));
      return plainFail('timeout', 'Request timeout');
    },
  });
  const response = await t.transport.request(URL_STATS, {
    policy: EchPolicy.OnConnectionFailureReadOnly,
    timeoutMs: 600,
  });
  assert.equal(response.status, 200);
  assert.ok(ordinaryTimeout >= 290 && ordinaryTimeout <= 305, `ordinaryTimeout=${ordinaryTimeout}`);
  assert.ok(Date.now() - started < 580, 'ECH retry must finish within the total deadline');
  assert.equal(t.calls.lookup.length, 1);
});

test('Automatic falls back to plain HTTPS only on an empty ECH record, not on DNS errors', async () => {
  const empty = setup({
    lookup: async () => ({ echConfig: null, echProvider: 'dnspod', fromCache: false }),
  });
  const response = await empty.transport.request(URL_STATS, { policy: EchPolicy.Automatic });
  assert.equal(response.status, 200);
  assert.equal(empty.calls.ech.length, 0);
  assert.equal(empty.calls.ordinary.length, 1);

  const failedLookup = setup({
    lookup: async () => ({
      echConfig: null,
      echProvider: '',
      fromCache: false,
      error: 'DoH 查询超时',
    }),
  });
  await assert.rejects(
    failedLookup.transport.request(URL_STATS, { policy: EchPolicy.Automatic }),
    (error) => {
      assert.equal(error.lookupFailed, true);
      assert.equal(error.message, 'DoH 查询超时');
      assert.equal(error.diagnostics.lookupFailed, true);
      return true;
    },
  );
  assert.equal(failedLookup.calls.ordinary.length, 0);
});

test('Required demands usable ECH config and native transport availability differs from fallback policies', async () => {
  const required = setup({
    lookup: async () => ({ echConfig: null, echProvider: '', fromCache: false }),
  });
  await assert.rejects(
    required.transport.request(URL_STATS, { policy: EchPolicy.Required }),
    (error) => {
      assert.equal(error.lookupFailed, true);
      assert.equal(error.message, 'DNS 未返回可用的 ECH 配置');
      return true;
    },
  );
  assert.equal(required.calls.ordinary.length, 0);

  const noNativeAuto = setup({
    isNativeAvailable: false,
    ordinary: async () => plainFail('connection-refused'),
  });
  await assert.rejects(noNativeAuto.transport.request(URL_STATS, { policy: EchPolicy.Automatic }));
  assert.equal(noNativeAuto.calls.ordinary.length, 1);
  assert.equal(noNativeAuto.calls.lookup.length, 0);

  const noNativeReq = setup({
    isNativeAvailable: false,
    ech: async () => ({ status: 0, body: Buffer.alloc(0), headers: {}, error: 'transport' }),
  });
  await assert.rejects(
    noNativeReq.transport.request(URL_STATS, { policy: EchPolicy.Required }),
    /ECH: transport/,
  );
  assert.equal(noNativeReq.calls.ech.length, 1);
});

test('explicit ECH rejection refreshes DNS config once and never loops on a second rejection', async () => {
  let calls = 0;
  const t = setup({
    ech: async () => {
      calls += 1;
      return calls === 1
        ? { status: 0, body: Buffer.alloc(0), headers: {}, error: 'rejected' }
        : { status: 200, body: okBody, headers: {} };
    },
  });
  const response = await t.transport.request(URL_STATS, { policy: EchPolicy.Automatic });
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
  assert.equal(t.calls.lookup.length, 2);
  assert.equal(t.calls.lookup[0].refresh, false);
  assert.equal(t.calls.lookup[1].refresh, true);
  assert.equal(response.echDiagnostics.attempts, 2);

  const alwaysRejected = setup({
    ech: async () => ({ status: 0, body: Buffer.alloc(0), headers: {}, error: 'rejected' }),
  });
  await assert.rejects(
    alwaysRejected.transport.request(URL_STATS, { policy: EchPolicy.Automatic }),
    (error) => {
      assert.equal(error.message, 'ECH: rejected');
      assert.equal(error.lookupFailed, false);
      return true;
    },
  );
  assert.equal(alwaysRejected.calls.ech.length, 2);
});

test('ECH lookup enforces https default port and rejects fragments or credentials', async () => {
  for (const url of [
    'https://stats.example:8443/x',
    'http://stats.example/x',
    'https://stats.example/x#frag',
    'https://user:pass@stats.example/x',
  ]) {
    const t = setup();
    await assert.rejects(t.transport.request(url, { policy: EchPolicy.Automatic }), (error) => {
      assert.equal(error.message, 'Invalid ECH transport');
      return true;
    });
    assert.equal(t.calls.ech.length, 0);
  }
});

test('Disabled or DoH off bypasses ECH and sends plain HTTPS directly', async () => {
  for (const overrides of [{ isDohOff: () => true }, {}]) {
    const t = setup(overrides);
    const policy = overrides.isDohOff ? EchPolicy.Automatic : EchPolicy.Disabled;
    const response = await t.transport.request(URL_STATS, { policy });
    assert.equal(response.status, 200);
    assert.equal(t.calls.lookup.length, 0);
    assert.equal(t.calls.ech.length, 0);
  }
});

test('external abort cancels pending native ECH task and frees concurrency slots', async () => {
  const cancelled = [];
  let resolveEch;
  const transport = createEchTransport({
    ordinaryPost: async () => plainFail('timeout'),
    lookupEch: async () => ({
      echConfig: Buffer.from('ech-config'),
      echProvider: 'alidns',
      fromCache: false,
    }),
    echPost: () =>
      new Promise((resolve) => {
        resolveEch = resolve;
      }),
    cancelEchPost: (id) => {
      cancelled.push(id);
      resolveEch?.({ status: 0, body: Buffer.alloc(0), headers: {}, error: 'cancelled' });
      return true;
    },
    resolveProxies: async () => [''],
    resolveDirectIps: async () => ({ ips: [], failed: false }),
    isDohOff: () => false,
    isNativeAvailable: () => true,
  });
  const controller = new AbortController();
  const pending = transport.request(URL_STATS, {
    policy: EchPolicy.Required,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(pending, (error) => {
    assert.equal(error.kind, 'cancelled');
    return true;
  });
  assert.ok(cancelled.length > 0, 'cancelEchPost must be invoked for in-flight native task');
});

test('native ECH concurrency is capped at 32', async () => {
  const pendingResolvers = [];
  const t = createEchTransport({
    ordinaryPost: async () => plainFail('timeout'),
    lookupEch: async () => ({
      echConfig: Buffer.from('ech-config'),
      echProvider: 'alidns',
      fromCache: false,
    }),
    echPost: () =>
      new Promise((resolve) => {
        pendingResolvers.push(resolve);
      }),
    cancelEchPost: () => true,
    resolveProxies: async () => [''],
    resolveDirectIps: async () => ({ ips: [], failed: false }),
    isDohOff: () => false,
    isNativeAvailable: () => true,
  });
  const batch = Array.from({ length: 32 }, () =>
    t.request(URL_STATS, { policy: EchPolicy.Required }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(
    t.request(URL_STATS, { policy: EchPolicy.Required }),
    /ECH transport unavailable/,
  );
  for (const resolve of pendingResolvers.splice(0)) {
    resolve({ status: 0, body: Buffer.alloc(0), headers: {}, error: 'cancelled' });
  }
  await Promise.allSettled(batch);
});

test('non-POST methods pass through ordinary transport with original method', async () => {
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const t = setup();
    const response = await t.transport.request(URL_STATS, {
      method,
      policy: EchPolicy.Automatic,
      body: method === 'GET' ? undefined : 'payload',
    });
    assert.equal(response.status, 200);
    assert.equal(t.calls.ordinary.length, 1);
    assert.equal(t.calls.ordinary[0].method, method);
    assert.equal(t.calls.lookup.length, 0);
    assert.equal(t.calls.ech.length, 0);
  }
});

test('pre-aborted signal rejects immediately without starting ordinary or native work', async () => {
  const controller = new AbortController();
  controller.abort();
  const t = setup();
  await assert.rejects(
    t.transport.request(URL_STATS, { policy: EchPolicy.Required, signal: controller.signal }),
    (error) => error.kind === 'cancelled',
  );
  assert.equal(t.calls.ordinary.length, 0);
  assert.equal(t.calls.lookup.length, 0);
  assert.equal(t.calls.ech.length, 0);
});

test('cancelAll cancels in-flight native ECH and ignores a late native success response', async () => {
  let releaseEch;
  let echStarted = false;
  const cancelled = [];
  const transport = createEchTransport({
    ordinaryPost: async () => plainFail('timeout'),
    lookupEch: async () => ({
      echConfig: Buffer.from('ech-config'),
      echProvider: 'alidns',
      fromCache: false,
    }),
    echPost: () =>
      new Promise((resolve) => {
        echStarted = true;
        releaseEch = resolve;
      }),
    cancelEchPost: (id) => {
      cancelled.push(id);
      return true;
    },
    resolveProxies: async () => [''],
    resolveDirectIps: async () => ({ ips: [], failed: false }),
    isDohOff: () => false,
    isNativeAvailable: () => true,
  });
  const pending = transport.request(URL_STATS, { policy: EchPolicy.Required });
  while (!echStarted) await new Promise((resolve) => setImmediate(resolve));
  transport.cancelAll();
  await assert.rejects(pending, (error) => error.kind === 'cancelled');
  assert.equal(cancelled.length, 1);

  // 模拟忽略取消、稍后仍返回 200 的原生实现：结果不得再交给调用方，也不得产生未处理拒绝。
  releaseEch({ status: 200, body: okBody, headers: {} });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(cancelled.length, 1, 'cancelAll 后原生任务收尾不得重复取消或泄漏并发槽');
});

test('resolveProxies failure is wrapped with diagnostics and direct IP budget exhaustion skips echPost', async () => {
  const proxyTransport = createEchTransport({
    ordinaryPost: async () => plainFail('timeout'),
    lookupEch: async () => ({
      echConfig: Buffer.from('ech-config'),
      echProvider: 'alidns',
      fromCache: false,
    }),
    echPost: async () => ({ status: 200, body: okBody, headers: {} }),
    cancelEchPost: () => true,
    resolveProxies: async () => {
      throw new Error('PAC 代理解析失败');
    },
    resolveDirectIps: async () => ({ ips: [], failed: false }),
    isDohOff: () => false,
    isNativeAvailable: () => true,
  });
  await assert.rejects(
    proxyTransport.request(URL_STATS, { policy: EchPolicy.Required }),
    (error) => {
      assert.equal(error.name, 'EchRequestError');
      assert.equal(error.kind, 'transport');
      assert.equal(error.message, 'PAC 代理解析失败');
      assert.equal(error.diagnostics.provider, 'alidns');
      return true;
    },
  );

  let directSignal;
  let nativeCalls = 0;
  const budgetTransport = createEchTransport({
    ordinaryPost: async () => plainFail('timeout'),
    lookupEch: async () => ({
      echConfig: Buffer.from('ech-config'),
      echProvider: 'alidns',
      fromCache: false,
    }),
    echPost: async () => {
      nativeCalls += 1;
      return { status: 200, body: okBody, headers: {} };
    },
    cancelEchPost: () => true,
    resolveProxies: async () => [''],
    resolveDirectIps: async (_host, options) => {
      directSignal = options?.signal;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { ips: ['203.0.113.1'], failed: false };
    },
    isDohOff: () => false,
    isNativeAvailable: () => true,
  });
  await assert.rejects(
    budgetTransport.request(URL_STATS, { policy: EchPolicy.Required, timeoutMs: 50 }),
    (error) => error.kind === 'timeout',
  );
  assert.ok(directSignal, 'resolveDirectIps 应收到请求根 signal');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(nativeCalls, 0, '直连 IP 返回时已超预算不得发起原生 ECH');
});

test('HTTP 101 is reported as protocol EchRequestError instead of throwing RangeError from Response', async () => {
  const ordinary101 = setup({
    ordinary: async () => ({ status: 101, headers: {}, body: Buffer.alloc(0), bytesReceived: 0 }),
  });
  await assert.rejects(
    ordinary101.transport.request(URL_STATS, { policy: EchPolicy.Disabled }),
    (error) => error.name === 'EchRequestError' && error.kind === 'protocol',
  );

  const native101 = setup({
    ech: async () => ({ status: 101, headers: {}, body: Buffer.alloc(0) }),
  });
  await assert.rejects(
    native101.transport.request(URL_STATS, { policy: EchPolicy.Required }),
    (error) => error.name === 'EchRequestError' && error.kind === 'protocol',
  );
});

test('Chromium network error classifier matches Next policy categories', () => {
  assert.equal(classifyElectronNetError('net::ERR_CONNECTION_REFUSED'), 'connection-refused');
  assert.equal(classifyElectronNetError('net::ERR_TIMED_OUT'), 'timeout');
  assert.equal(classifyElectronNetError('net::ERR_PROXY_CONNECTION_FAILED'), 'temporary-network');
  assert.equal(classifyElectronNetError('net::ERR_SSL_PROTOCOL_ERROR'), 'ssl-handshake');
  assert.equal(classifyElectronNetError('net::ERR_CONNECTION_RESET'), 'remote-host-closed');
  assert.equal(classifyElectronNetError('net::ERR_CERT_AUTHORITY_INVALID'), 'certificate');
  assert.equal(classifyElectronNetError('net::ERR_NAME_NOT_RESOLVED'), 'other');
  assert.equal(classifyElectronNetError('net::ERR_ABORTED'), 'cancelled');
});
