import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);

// serviceReachability 依赖的纯函数模块，直接加载真实实现
const sharedNetworkCode = transformSync(
  readFileSync(new URL('../src/shared/network.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const sharedNetworkModule = { exports: {} };
new Function('require', 'module', 'exports', sharedNetworkCode)(
  require,
  sharedNetworkModule,
  sharedNetworkModule.exports,
);
const sharedNetwork = sharedNetworkModule.exports;

function load(mocks) {
  const code = transformSync(
    readFileSync(new URL('../src/main/serviceReachability.ts', import.meta.url), 'utf8'),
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

test('通过酷狗 API 会话以 HEAD 探测业务网关，任意 HTTP 响应都算可达', async () => {
  let captured = null;
  const api = load({
    electron: {
      session: {
        fromPartition: (partition) => {
          assert.equal(partition, 'echo-kugou-api');
          return {
            fetch: async (url, init) => {
              captured = { url, init };
              return { status: 403 };
            },
          };
        },
      },
    },
    './networkPolicy': { KUGOU_API_SESSION_PARTITION: 'echo-kugou-api' },
    '../shared/network': sharedNetwork,
  });
  assert.deepEqual(await api.probeKugouServiceReachability(1000), { reachable: true });
  assert.equal(captured.url, 'https://gateway.kugou.com/');
  assert.equal(captured.init.method, 'HEAD');
});

test('业务网关请求异常时返回不可达及原始错误', async () => {
  const api = load({
    electron: {
      session: {
        fromPartition: () => ({
          fetch: async () => {
            throw new Error('blocked');
          },
        }),
      },
    },
    './networkPolicy': { KUGOU_API_SESSION_PARTITION: 'echo-kugou-api' },
    '../shared/network': sharedNetwork,
  });
  assert.deepEqual(await api.probeKugouServiceReachability(1000), {
    reachable: false,
    error: 'blocked',
  });
});

test('业务探测超时时主动中止并返回明确的超时原因', async () => {
  const api = load({
    electron: {
      session: {
        fromPartition: () => ({
          fetch: (_url, init) =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(init.signal.reason), {
                once: true,
              });
            }),
        }),
      },
    },
    './networkPolicy': { KUGOU_API_SESSION_PARTITION: 'echo-kugou-api' },
    '../shared/network': sharedNetwork,
  });
  assert.deepEqual(await api.probeKugouServiceReachability(20), {
    reachable: false,
    error: '业务链路连接超时',
  });
});

test('解析网关地址的代理候选：保持 Chromium 顺序，直连保留为空串', async () => {
  let captured = null;
  const api = load({
    electron: {
      session: {
        fromPartition: (partition) => {
          assert.equal(partition, 'echo-kugou-api');
          return {
            resolveProxy: async (url) => {
              captured = url;
              return 'PROXY 127.0.0.1:7890; SOCKS5 127.0.0.1:1080; DIRECT';
            },
          };
        },
      },
    },
    './networkPolicy': { KUGOU_API_SESSION_PARTITION: 'echo-kugou-api' },
    '../shared/network': sharedNetwork,
  });
  assert.deepEqual(await api.resolveKugouServiceProxyRoute(), [
    'http://127.0.0.1:7890',
    'socks5h://127.0.0.1:1080',
    '',
  ]);
  assert.equal(captured, 'https://gateway.kugou.com/');
});

test('代理规则解析长时间不返回时按超时报错，不拖住启动检测', async () => {
  const api = load({
    electron: {
      session: {
        fromPartition: () => ({
          resolveProxy: () => new Promise(() => {}),
        }),
      },
    },
    './networkPolicy': { KUGOU_API_SESSION_PARTITION: 'echo-kugou-api' },
    '../shared/network': sharedNetwork,
  });
  await assert.rejects(api.resolveKugouServiceProxyRoute(20), /获取代理规则超时/);
});
