import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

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
  proxyMode = 'direct',
  reachable = true,
  serviceReachable = false,
  provider = 'alidns',
  throwDoh = false,
} = {}) {
  const calls = { doh: 0, tcp: 0, service: 0 };
  const api = load({
    electron: { net: { isOnline: () => online } },
    './dohResolver': {
      checkDohConnectivity: async () => {
        calls.doh += 1;
        if (throwDoh) throw new Error('doh crashed');
        return dohResult;
      },
    },
    './networkSettings': { getNetworkSettings: () => ({ proxyMode, dohProvider: provider }) },
    './networkReachability': {
      probeTcpReachability: async () => {
        calls.tcp += 1;
        return reachable;
      },
    },
    './serviceReachability': {
      probeKugouServiceReachability: async () => {
        calls.service += 1;
        return serviceReachable;
      },
    },
  });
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

test('非直连模式不做 TCP 探测，DoH 失败直接判定服务故障', async () => {
  const { api, calls } = fixture({
    dohResult: { ok: false, error: 'doh down' },
    proxyMode: 'system',
  });
  assert.equal((await api.checkStartupNetwork()).status, 'doh-unreachable');
  assert.equal(calls.tcp, 0);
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
