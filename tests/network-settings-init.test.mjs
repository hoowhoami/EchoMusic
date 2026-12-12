import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);

// 每个用例重新求值模块，避免 startupDohFallback / initialized 等模块级状态互相污染。
function load(path, mocks) {
  const code = transformSync(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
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

const DOH_INVALID_ERROR = '自定义 DoH 地址无效：仅支持 HTTPS 的 RFC 8484 地址，不支持明文 DNS';

function fixture({ persisted = {}, policyFailures = [] } = {}) {
  const policyCalls = [];
  const persistedWrites = [];
  const logs = [];
  const shared = load('src/shared/network.ts', {});
  const api = load('src/main/networkSettings.ts', {
    path: require('node:path'),
    axios: { defaults: {} },
    electron: { safeStorage: { isEncryptionAvailable: () => false } },
    './logger': {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
    './storage/kv': {
      getKvStorage: () => ({
        get: () => null,
        applyBatch: (batch) => persistedWrites.push(batch),
      }),
    },
    './storage/persistedStores': { getPersistedRendererSettings: () => persisted },
    '../shared/network': shared,
    '../shared/storePersistence': { getStorePersistenceKey: (key) => key },
    './electronAxiosAdapter': { createElectronAxiosAdapter: () => 'chromium-adapter' },
    './networkPolicy': {
      APP_NETWORK_SESSION_PARTITION: 'echo-app-network',
      KUGOU_API_SESSION_PARTITION: 'echo-kugou-api',
      hasProxyPassword: () => false,
      initializeNetworkPolicy: async (settings) => {
        policyCalls.push(settings);
        if (policyFailures.length > 0) throw policyFailures.shift();
      },
      updateNetworkPolicy: async (settings) => {
        policyCalls.push(settings);
      },
    },
  });
  return { api, policyCalls, persistedWrites, logs };
}

test('自定义 DoH 地址无效时不阻止启动：临时改用默认服务商并记录回退', async () => {
  const s = fixture({
    persisted: { dohProvider: 'custom', dohCustomUrl: 'http://insecure.example/dns-query' },
  });
  await s.api.initializeNetworkSettings();
  assert.equal(s.policyCalls.length, 1);
  assert.equal(s.policyCalls[0].dohProvider, 'alidns', '实际生效的是默认服务商');
  assert.equal(s.policyCalls[0].dohCustomUrl, '');
  assert.deepEqual(s.api.getStartupDohFallback(), {
    provider: 'custom',
    appliedProvider: 'alidns',
    error: DOH_INVALID_ERROR,
  });
  // 已保存的设置不被改写
  assert.equal(s.persistedWrites.length, 0);
  assert.equal(s.api.getNetworkSettings().dohProvider, 'custom');
  assert.equal(
    s.api.getEffectiveNetworkSettings().dohProvider,
    'alidns',
    '实际生效的设置应记录为默认服务商，供启动检测的提示使用',
  );
});

test('代理配置无效时仍然抛出，不做任何回退', async () => {
  const s = fixture({ persisted: { proxyMode: 'pac_script' } });
  await assert.rejects(s.api.initializeNetworkSettings(), /PAC 脚本地址无效/);
  assert.equal(s.policyCalls.length, 0);
  assert.equal(s.api.getStartupDohFallback(), null);
});

test('Chromium 拒绝 DoH 配置时回退到默认服务商', async () => {
  const s = fixture({
    persisted: { dohProvider: 'cloudflare' },
    policyFailures: [new Error('not a valid DoH template')],
  });
  await s.api.initializeNetworkSettings();
  assert.deepEqual(
    s.policyCalls.map((settings) => settings.dohProvider),
    ['cloudflare', 'alidns'],
  );
  assert.deepEqual(s.api.getStartupDohFallback(), {
    provider: 'cloudflare',
    appliedProvider: 'alidns',
    error: 'not a valid DoH template',
  });
});

test('代理应用失败时原样抛出，不误记为 DoH 回退', async () => {
  const s = fixture({
    persisted: { dohProvider: 'custom', dohCustomUrl: 'https://dns.example/dns-query' },
    policyFailures: [new Error('proxy failed'), new Error('proxy failed')],
  });
  await assert.rejects(s.api.initializeNetworkSettings(), /proxy failed/);
  assert.equal(s.api.getStartupDohFallback(), null);
});

test('配置有效时不记录回退', async () => {
  const s = fixture({
    persisted: { dohProvider: 'custom', dohCustomUrl: 'https://dns.example/dns-query' },
  });
  await s.api.initializeNetworkSettings();
  assert.equal(s.policyCalls.length, 1);
  assert.equal(s.policyCalls[0].dohProvider, 'custom');
  assert.equal(s.api.getStartupDohFallback(), null);
});

test('回退后设置仍无效时无法保存其他网络设置，修正后清除回退提示', async () => {
  const s = fixture({ persisted: { dohProvider: 'custom' } });
  await s.api.initializeNetworkSettings();
  assert.ok(s.api.getStartupDohFallback());

  await assert.rejects(
    s.api.updateNetworkSettings({ settings: { userAgent: 'EchoTest/1.0' } }),
    /自定义 DoH 地址无效/,
  );
  assert.ok(s.api.getStartupDohFallback(), '设置尚未修正时应继续提示');

  const state = await s.api.updateNetworkSettings({ settings: { dohProvider: 'alidns' } });
  assert.equal(state.settings.dohProvider, 'alidns');
  assert.equal(s.policyCalls.at(-1).dohProvider, 'alidns');
  assert.equal(s.api.getStartupDohFallback(), null, '修正设置后不再提示');
});
