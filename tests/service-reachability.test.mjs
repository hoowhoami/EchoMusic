import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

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
  });
  assert.equal(await api.probeKugouServiceReachability(1000), true);
  assert.equal(captured.url, 'https://gateway.kugou.com/');
  assert.equal(captured.init.method, 'HEAD');
});

test('业务网关请求异常时返回不可达', async () => {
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
  });
  assert.equal(await api.probeKugouServiceReachability(1000), false);
});
