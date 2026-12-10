import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';
import { probeTcpReachability } from '../src/main/networkReachability.ts';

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
