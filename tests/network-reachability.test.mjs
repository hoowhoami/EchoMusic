import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';
import {
  areProxyEndpointsIpLiteral,
  probeProxyEndpointReachability,
  probeTcpReachability,
  toProxyProbeTarget,
} from '../src/main/networkReachability.ts';

test('任意一个 TCP 目标可连接时判定外部网络可达', async (t) => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(await probeTcpReachability([{ host: '127.0.0.1', port: address.port }], 500), true);
});

test('全部 TCP 目标失败时判定外部网络不可达', async () => {
  // 本机未监听的高位端口，连接应立即被拒绝。
  assert.equal(await probeTcpReachability([{ host: '127.0.0.1', port: 1 }], 500), false);
  assert.equal(await probeTcpReachability([], 500), false);
});

test('代理候选的端点探测目标全部为 IP 字面量时才不依赖域名解析', () => {
  assert.equal(areProxyEndpointsIpLiteral(['http://127.0.0.1:7890']), true);
  assert.equal(areProxyEndpointsIpLiteral(['http://127.0.0.1:7890', 'https://[::1]:8443']), true);
  assert.equal(areProxyEndpointsIpLiteral(['http://proxy.example:7890']), false);
  assert.equal(
    areProxyEndpointsIpLiteral(['http://127.0.0.1:7890', 'http://proxy.example:7890']),
    false,
  );
  assert.equal(areProxyEndpointsIpLiteral(['not a url']), false);
  assert.equal(areProxyEndpointsIpLiteral([]), false);
});

test('代理候选地址转换为 TCP 探测目标并按协议补全默认端口', () => {
  assert.deepEqual(toProxyProbeTarget('http://127.0.0.1:7890'), { host: '127.0.0.1', port: 7890 });
  assert.deepEqual(toProxyProbeTarget('https://proxy.example:8443'), {
    host: 'proxy.example',
    port: 8443,
  });
  assert.deepEqual(toProxyProbeTarget('socks5h://proxy.example'), {
    host: 'proxy.example',
    port: 1080,
  });
  assert.deepEqual(toProxyProbeTarget('http://proxy.example'), { host: 'proxy.example', port: 80 });
  assert.deepEqual(toProxyProbeTarget('http://[::1]:8080'), { host: '::1', port: 8080 });
  assert.equal(toProxyProbeTarget('not a url'), null);
  assert.equal(toProxyProbeTarget('http://proxy.example:99999'), null);
});

test('任一代理端点可连接即判定代理服务器可达', async (t) => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const lookups = [];
  assert.equal(
    await probeProxyEndpointReachability(
      [`http://localhost:${address.port}`, 'http://localhost:1'],
      500,
      (hostname, options, callback) => {
        lookups.push(hostname);
        // 同时兼容 Node 的单地址与 autoSelectFamily（all: true）两种回调形式
        if (options && options.all) callback(null, [{ address: address.address, family: 4 }]);
        else callback(null, address.address, 4);
      },
    ),
    true,
  );
  // 两个候选的代理主机都会经过注入的解析器
  assert.deepEqual(lookups, ['localhost', 'localhost']);
  assert.equal(await probeProxyEndpointReachability(['http://127.0.0.1:1'], 500), false);
  assert.equal(await probeProxyEndpointReachability(['not a url'], 500), false);
  assert.equal(await probeProxyEndpointReachability([], 500), false);
});
