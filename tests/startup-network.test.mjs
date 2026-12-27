import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { areProxyEndpointsIpLiteral } from '../src/main/networkReachability.ts';

function load(mocks) {
  const code = transformSync(
    readFileSync(new URL('../src/main/startupNetwork.ts', import.meta.url), 'utf8'),
    { loader: 'ts', format: 'cjs' },
  ).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (id) => {
      if (id in mocks) return mocks[id];
      throw new Error(`Unexpected dependency ${id}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function fixture({
  online = true,
  dohResult = { ok: true },
  // 依次作为每次 DoH 检测的结果返回，用于「重测一次」的场景
  dohResults = null,
  proxyMode = 'direct',
  reachable = true,
  serviceReachable = false,
  // 业务链路不可达时的底层错误；未启用 DoH 时它替代 DoH 探测错误参与归类
  serviceError = undefined,
  // 依次作为每次业务探测的结果返回；'hang' 表示探测一直不结束
  serviceResults = null,
  dohEnabled = true,
  provider = 'alidns',
  throwDoh = false,
  // resolveKugouServiceProxyRoute 的返回值；'throw' 表示获取代理规则失败
  proxyRoute = null,
  proxyEndpointReachable = false,
  dohFallback = null,
  // 本次运行实际生效的 DoH 服务商；启动时配置被临时回退的情况下与 provider 不同
  effectiveProvider = provider,
} = {}) {
  const calls = { doh: 0, tcp: 0, service: 0, route: 0, proxyEndpoint: 0, proxyEndpointArgs: [] };
  const api = load({
    electron: { net: { isOnline: () => online } },
    './dohResolver': {
      checkDohConnectivity: async () => {
        calls.doh += 1;
        if (throwDoh) throw new Error('doh crashed');
        if (dohResults) return dohResults[Math.min(calls.doh, dohResults.length) - 1];
        return dohResult;
      },
      getDohLookup: () => undefined,
      isDohEnabled: () => dohEnabled,
    },
    './networkSettings': {
      getEffectiveNetworkSettings: () => ({ proxyMode, dohProvider: effectiveProvider }),
      getStartupDohFallback: () => dohFallback,
    },
    './networkReachability': {
      // 判断代理地址是否为 IP 的辅助函数用真实实现，探测本身才替换为桩
      areProxyEndpointsIpLiteral,
      probeTcpReachability: async () => {
        calls.tcp += 1;
        return reachable;
      },
      probeProxyEndpointReachability: async (...args) => {
        calls.proxyEndpoint += 1;
        calls.proxyEndpointArgs.push(args);
        return proxyEndpointReachable;
      },
    },
    './serviceReachability': {
      probeKugouServiceReachability: async () => {
        calls.service += 1;
        const result = serviceResults
          ? serviceResults[Math.min(calls.service, serviceResults.length) - 1]
          : { reachable: serviceReachable, error: serviceError };
        return result === 'hang' ? new Promise(() => {}) : result;
      },
      resolveKugouServiceProxyRoute: async () => {
        calls.route += 1;
        if (proxyRoute === 'throw') throw new Error('pac failed');
        return proxyRoute ?? [];
      },
    },
  });
  api.setStartupNetworkRetryDelayForTesting(0);
  return { api, calls };
}

test('系统离线时直接返回 offline，不发起 DoH 检测', async () => {
  const { api, calls } = fixture({ online: false });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'offline' });
  assert.equal(calls.doh, 0);
});

test('DoH 可用时返回 ok', async () => {
  const { api } = fixture();
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
});

test('DoH 可用时直接判定正常，不等待业务链路探测结束', async () => {
  const { api } = fixture({ serviceResults: ['hang'] });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
});

test('未启用 DoH 时不发起 DoH 探测，业务链路可达即判定正常', async () => {
  const { api, calls } = fixture({ dohEnabled: false, serviceReachable: true });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
  assert.equal(calls.doh, 0, '未启用 DoH 时不应发起 DoH 探测');
  assert.equal(calls.service, 1);
});

test('未启用 DoH 且业务不可达时，按业务链路的错误判定为网络异常', async () => {
  const { api, calls } = fixture({
    dohEnabled: false,
    serviceReachable: false,
    serviceError: 'net::ERR_CONNECTION_TIMED_OUT',
    reachable: true,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'network-unreachable',
    error: 'net::ERR_CONNECTION_TIMED_OUT',
  });
  assert.equal(calls.doh, 0);
  assert.equal(calls.tcp, 1, '直连模式下仍通过公网 TCP 探测区分整机断网');
});

test('未启用 DoH 且代理服务器连不上时提示代理不可用', async () => {
  const { api, calls } = fixture({
    dohEnabled: false,
    serviceReachable: false,
    serviceError: 'net::ERR_PROXY_CONNECTION_FAILED',
    proxyMode: 'fixed_servers',
    proxyRoute: ['http://127.0.0.1:7890'],
    proxyEndpointReachable: false,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'proxy-unreachable',
    detail: 'endpoint',
    error: 'net::ERR_PROXY_CONNECTION_FAILED',
  });
  assert.equal(calls.tcp, 0);
});

test('未启用 DoH 时业务链路的网络变化类错误同样先重测一次', async () => {
  const { api, calls } = fixture({
    dohEnabled: false,
    serviceResults: [{ reachable: false, error: 'net::ERR_NETWORK_CHANGED' }, { reachable: true }],
  });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
  assert.equal(calls.service, 2, '应重测一次');
});

test('DoH 失败但真实酷狗业务链路可达时判定网络正常', async () => {
  const { api, calls } = fixture({
    dohResult: { ok: false, error: 'net::ERR_CONNECTION_CLOSED' },
    serviceReachable: true,
  });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
  assert.equal(calls.service, 1, '应通过真实业务会话探测可达性');
  assert.equal(calls.tcp, 0, '业务可达时不需要 TCP 兜底探测');
});

test('DoH 失败且真实业务链路不可达时判定整机网络异常', async () => {
  const { api, calls } = fixture({
    dohResult: { ok: false, error: 'net::ERR_CONNECTION_REFUSED' },
    reachable: false,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'network-unreachable',
    error: 'net::ERR_CONNECTION_REFUSED',
  });
  assert.equal(calls.tcp, 1);
});

test('DoH 失败但公网 TCP 可达时判定为 DoH 服务故障', async () => {
  const { api } = fixture({ dohResult: { ok: false, error: 'doh down' }, provider: 'custom' });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'doh-unreachable',
    provider: 'custom',
    error: 'doh down',
  });
});

test('启动时 DoH 配置被临时回退后，故障提示使用实际生效的服务商', async () => {
  const { api } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    provider: 'custom',
    effectiveProvider: 'alidns',
    reachable: true,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'doh-unreachable',
    provider: 'alidns',
    error: 'doh down',
  });
});

test('非直连模式连不上代理服务器时判定为代理不可用', async () => {
  const { api, calls } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    proxyMode: 'fixed_servers',
    proxyRoute: ['http://127.0.0.1:7890'],
    proxyEndpointReachable: false,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'proxy-unreachable',
    detail: 'endpoint',
    error: 'doh down',
  });
  assert.equal(calls.tcp, 0, '代理模式下不做公网 TCP 探测');
  assert.deepEqual(
    calls.proxyEndpointArgs.map(([proxies]) => proxies),
    [['http://127.0.0.1:7890']],
  );
});

test('代理地址为域名且 DoH 不可用时判定为安全 DNS 故障，不探测代理端点', async () => {
  const { api, calls } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    proxyMode: 'fixed_servers',
    proxyRoute: ['http://proxy.example:7890'],
    reachable: true,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'doh-unreachable',
    provider: 'alidns',
    error: 'doh down',
  });
  assert.equal(
    calls.proxyEndpoint,
    0,
    'DoH 已不可用时，域名形式的代理地址无法解析，不应据此判断代理未启动',
  );
  assert.equal(calls.tcp, 1, '仍通过公网 TCP 探测区分整机断网');
});

test('代理地址为域名且公网不可达时判定为网络异常', async () => {
  const { api, calls } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    proxyMode: 'system',
    proxyRoute: ['http://127.0.0.1:7890', 'http://proxy.example:7890'],
    reachable: false,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'network-unreachable',
    error: 'doh down',
  });
  assert.equal(calls.proxyEndpoint, 0, '候选中只要含有域名地址就按域名处理');
});

test('未启用 DoH 时代理地址为域名仍正常探测代理端点', async () => {
  const { api, calls } = fixture({
    dohEnabled: false,
    serviceReachable: false,
    proxyMode: 'fixed_servers',
    proxyRoute: ['http://proxy.example:7890'],
    proxyEndpointReachable: true,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'proxy-unreachable',
    detail: 'upstream',
    error: undefined,
  });
  assert.equal(calls.proxyEndpoint, 1, '未启用 DoH 时代理域名由系统解析，端点探测不受影响');
});

test('代理服务器可连接但业务不通时提示节点或规则问题', async () => {
  const { api } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    proxyMode: 'system',
    proxyRoute: ['socks5h://127.0.0.1:1080', ''],
    proxyEndpointReachable: true,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'proxy-unreachable',
    detail: 'upstream',
    error: 'doh down',
  });
});

test('无法获取代理规则时提示检查代理配置', async () => {
  const { api, calls } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    proxyMode: 'pac_script',
    proxyRoute: 'throw',
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'proxy-unreachable',
    detail: 'config',
    error: 'doh down',
  });
  assert.equal(calls.proxyEndpoint, 0, '没有代理地址时不做端点探测');
});

test('网关地址被代理规则绕行为直连时仍按直连判断', async () => {
  const { api, calls } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    proxyMode: 'system',
    proxyRoute: [''],
    reachable: true,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'doh-unreachable',
    provider: 'alidns',
    error: 'doh down',
  });
  assert.equal(calls.tcp, 1);
  assert.equal(calls.proxyEndpoint, 0);
});

test('网络变化类瞬时错误先重测一次，重测可用即判定正常', async () => {
  const { api, calls } = fixture({
    dohResults: [{ ok: false, error: 'net::ERR_NETWORK_CHANGED' }, { ok: true }],
  });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
  assert.equal(calls.doh, 2, '应重测一次');
  assert.equal(calls.tcp, 0);
});

test('网络变化类错误重测后仍出现时判定网络不可达', async () => {
  const { api, calls } = fixture({
    dohResults: [
      { ok: false, error: 'net::ERR_NETWORK_CHANGED' },
      { ok: false, error: 'net::ERR_NETWORK_CHANGED' },
    ],
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'network-unreachable',
    error: 'net::ERR_NETWORK_CHANGED',
  });
  assert.equal(calls.doh, 2);
  assert.equal(calls.tcp, 0, '网络变化错误不做公网 TCP 探测');
});

test('冷启动业务探测首次超时中止、重测恢复时判定网络正常', async () => {
  const { api, calls } = fixture({
    dohEnabled: false,
    serviceResults: [{ reachable: false, error: '业务链路连接超时' }, { reachable: true }],
  });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
  assert.equal(calls.service, 2, '超时应重测一次');
  assert.equal(calls.tcp, 0, '重测成功后不需要公网 TCP 兜底探测');
});

test('默认中止文案的超时错误同样视为冷启动瞬时错误并重测', async () => {
  const { api, calls } = fixture({
    dohEnabled: false,
    serviceResults: [
      { reachable: false, error: 'This operation was aborted' },
      { reachable: true },
    ],
  });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
  assert.equal(calls.service, 2);
});

test('DoH 查询超时先重测一次，重测可用即判定正常', async () => {
  const { api, calls } = fixture({
    dohResults: [{ ok: false, error: 'DoH 查询超时' }, { ok: true }],
  });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
  assert.equal(calls.doh, 2, 'DoH 超时应重测一次');
  assert.equal(calls.tcp, 0);
});

test('冷启动业务链路连续超时才判定网络不可达', async () => {
  const { api, calls } = fixture({
    dohEnabled: false,
    serviceError: '业务链路连接超时',
    serviceReachable: false,
    reachable: false,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'network-unreachable',
    error: '业务链路连接超时',
  });
  assert.equal(calls.service, 2, '连续超时最多重测一次，不无限重试');
  assert.equal(calls.tcp, 1);
});

test('非瞬时的业务错误不触发额外重测', async () => {
  const { api, calls } = fixture({
    dohEnabled: false,
    serviceError: 'net::ERR_CERT_AUTHORITY_INVALID',
    serviceReachable: false,
  });
  assert.deepEqual(await api.checkStartupNetwork(), {
    status: 'network-unreachable',
    error: 'net::ERR_CERT_AUTHORITY_INVALID',
  });
  assert.equal(calls.service, 1, '证书错误等非瞬时故障不应重测拖延报错');
});

test('DoH 可用时不因业务探测结果触发重测', async () => {
  const { api, calls } = fixture({ dohResult: { ok: true } });
  assert.deepEqual(await api.checkStartupNetwork(), { status: 'ok' });
  assert.equal(calls.doh, 1);
});

test('检测本身异常时按网络不可达兜底', async () => {
  const { api } = fixture({ throwDoh: true });
  const result = await api.checkStartupNetwork();
  assert.equal(result.status, 'network-unreachable');
  assert.equal(result.error, 'doh crashed');
});

test('首次读取复用启动流程登记的在途检测，重试时重新检测', async () => {
  const { api, calls } = fixture();
  const tracked = Promise.resolve({ status: 'doh-unreachable', provider: 'alidns' });
  api.trackStartupNetworkCheck(tracked);
  assert.deepEqual(await api.getStartupNetworkStatus(), {
    status: 'doh-unreachable',
    provider: 'alidns',
  });
  assert.equal(calls.doh, 0, '首次读取不应重复发起检测');
  assert.deepEqual(await api.getStartupNetworkStatus(), { status: 'ok' });
  assert.equal(calls.doh, 1, '重试时应重新检测');
});

test('登记的检测刚结束不久时仍直接复用', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { api, calls } = fixture();
  api.trackStartupNetworkCheck(Promise.resolve({ status: 'network-unreachable' }));
  // 等待登记的检测结束并记下完成时间
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3_000);
  assert.deepEqual(await api.getStartupNetworkStatus(), { status: 'network-unreachable' });
  assert.equal(calls.doh, 0, '刚结束的检测结果仍应复用');
});

test('登记的检测结束较久后才被读取时重新检测，不沿用过时的结论', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { api, calls } = fixture();
  api.trackStartupNetworkCheck(Promise.resolve({ status: 'network-unreachable' }));
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  assert.deepEqual(await api.getStartupNetworkStatus(), { status: 'ok' });
  assert.equal(calls.doh, 1, '过时的检测结果不应被复用');
});

test('网络正常但启动时发生过 DoH 回退，返回回退提示', async () => {
  const { api } = fixture({
    dohFallback: { provider: 'custom', appliedProvider: 'alidns', error: 'invalid custom url' },
  });
  assert.deepEqual(await api.getStartupNetworkStatus(), {
    status: 'doh-fallback',
    provider: 'custom',
    appliedProvider: 'alidns',
    error: 'invalid custom url',
  });
  // 在途检测结果同样会带上回退提示
  api.trackStartupNetworkCheck(Promise.resolve({ status: 'ok' }));
  assert.equal((await api.getStartupNetworkStatus()).status, 'doh-fallback');
});

test('网络问题优先于 DoH 回退提示展示', async () => {
  const { api } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    reachable: false,
    dohFallback: { provider: 'custom', appliedProvider: 'alidns', error: 'invalid custom url' },
  });
  assert.deepEqual(await api.getStartupNetworkStatus(), {
    status: 'network-unreachable',
    error: 'doh down',
  });
});
