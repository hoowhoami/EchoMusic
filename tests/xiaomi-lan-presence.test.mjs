import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const code = transformSync(
  readFileSync(new URL('../src/main/outputs/xiaomiLanPresence.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const mod = { exports: {} };
new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
const {
  createSpeakerLanDetector,
  isIpv4OnLocalNets,
  isPrivateIpv4,
  normalizeSpeakerMac,
  sendLanSsdpProbe,
} = mod.exports;

const originalNetworkInterfaces = os.networkInterfaces;
const originalCreateSocket = dgram.createSocket;

function createFakeUdpSocket(behavior = {}) {
  const socket = new EventEmitter();
  // 模拟真实 UDP 套接字在打开期间持有事件循环句柄（close 时释放）：
  // 生产代码将探测超时 timer unref，若假套接字不托底，事件循环可能在超时前提前排空。
  const keepAlive = setInterval(() => {}, 60_000);
  socket.bindCalls = [];
  socket.multicastCalls = [];
  socket.sendCalls = [];
  socket.closeCount = 0;
  socket.bind = (port, address, callback) => {
    if (typeof address === 'function') {
      callback = address;
      address = undefined;
    }
    socket.boundAddress = address;
    socket.bindCalls.push({ port, address });
    const result = behavior.bind ? behavior.bind({ port, address }) : { ok: true };
    if (!result.ok) {
      process.nextTick(() => socket.emit('error', result.error ?? new Error('bind failed')));
      return;
    }
    if (callback) process.nextTick(callback);
  };
  socket.setMulticastInterface = (address) => {
    socket.multicastCalls.push(address);
    const failed =
      typeof behavior.multicastError === 'function'
        ? behavior.multicastError(address)
        : behavior.multicastError;
    if (failed) throw new Error('setMulticastInterface failed');
  };
  socket.send = (packet, port, host, callback) => {
    socket.sendCalls.push({ packet: packet.toString(), port, host });
    if (callback) process.nextTick(() => callback(null));
    if (behavior.respondWith) {
      const response =
        typeof behavior.respondWith === 'function'
          ? behavior.respondWith(socket.boundAddress)
          : behavior.respondWith;
      if (response) {
        process.nextTick(() =>
          socket.emit('message', Buffer.from('HTTP/1.1 200 OK'), {
            address: response,
            port: 1900,
          }),
        );
      }
    }
  };
  socket.close = () => {
    socket.closeCount += 1;
    clearInterval(keepAlive);
  };
  return socket;
}

function installNetworkFakes(t, { interfaces, socketFactory }) {
  os.networkInterfaces = () => interfaces;
  dgram.createSocket = () => socketFactory();
  t.after(() => {
    os.networkInterfaces = originalNetworkInterfaces;
    dgram.createSocket = originalCreateSocket;
  });
}

test('normalizeSpeakerMac 归一化分隔符与大小写并拒绝非法 MAC', () => {
  assert.equal(normalizeSpeakerMac('a4:39:b3:37:9e:ab'), 'A439B3379EAB');
  assert.equal(normalizeSpeakerMac('A4-39-B3-37-9E-AB'), 'A439B3379EAB');
  assert.equal(normalizeSpeakerMac('a439b3379eab'), 'A439B3379EAB');
  assert.equal(normalizeSpeakerMac('00:00:00:00:00:00'), '');
  assert.equal(normalizeSpeakerMac('FF:FF:FF:FF:FF:FF'), '');
  assert.equal(normalizeSpeakerMac(''), '');
  assert.equal(normalizeSpeakerMac(undefined), '');
});

test('内网 IP 判定排除多播/公网并严格按子网匹配（防同网段异网误判）', () => {
  const nets = [{ address: '192.168.1.9', netmask: '255.255.255.0', name: 'WLAN' }];
  assert.equal(isPrivateIpv4('224.0.0.22'), false);
  assert.equal(isPrivateIpv4('59.152.39.168'), false);
  assert.equal(isIpv4OnLocalNets('224.0.0.22', nets), false);
  assert.equal(isIpv4OnLocalNets('192.168.1.50', nets), true);
  // 手机热点/小米路由常用 192.168.31.x：不在本机 192.168.1.x 子网内不算当前内网。
  assert.equal(isIpv4OnLocalNets('192.168.31.50', nets), false);
});

test('内网检测：音箱 MAC 命中本机局域网 ARP 才算在内网，优先选 SSDP 有响应的 IP', async () => {
  const speakerMac = 'A4:39:B3:37:9E:AB';
  const arp = [
    { ip: '224.0.0.22', mac: '01:00:5E:00:00:16' },
    { ip: '192.168.1.50', mac: speakerMac },
  ];
  let probeCalls = 0;
  let clock = 1_000_000;
  const detector = createSpeakerLanDetector({
    getArpEntries: () => arp,
    sendSsdpProbe: async () => {
      probeCalls += 1;
      return ['192.168.1.50'];
    },
    getLocalIpv4Nets: () => [{ address: '192.168.1.9', netmask: '255.255.255.0', name: 'WLAN' }],
    now: () => clock,
  });

  const [first, second] = await Promise.all([
    detector({ deviceId: 'spk-1', mac: speakerMac }),
    detector({ deviceId: 'spk-1', mac: speakerMac.toLowerCase() }),
  ]);
  assert.equal(first.onLan, true);
  assert.equal(first.ip, '192.168.1.50');
  assert.equal(second.onLan, true);
  assert.equal(probeCalls, 1, '并发请求应共用同一次探测 flight');

  // TTL 内复用缓存不再发包，过期后重新探测。
  clock += 5_000;
  await detector({ deviceId: 'spk-1', mac: speakerMac });
  assert.equal(probeCalls, 1);
  clock += 6_000;
  await detector({ deviceId: 'spk-1', mac: speakerMac });
  assert.equal(probeCalls, 2);
});

test('内网检测：音箱不在本机子网 ARP、无 MAC 或 ARP 为空时判为不在内网（回退直链）', async () => {
  const speakerMac = 'A4:39:B3:37:9E:AB';
  const nets = [{ address: '192.168.31.9', netmask: '255.255.255.0', name: 'Hotspot' }];
  const run = (arp, mac = speakerMac, ssdp = []) =>
    createSpeakerLanDetector({
      getArpEntries: () => arp,
      sendSsdpProbe: async () => ssdp,
      getLocalIpv4Nets: () => nets,
      cacheTtlMs: 0,
    })({ deviceId: 'spk', mac });

  assert.equal((await run([])).onLan, false);
  assert.equal(
    (await run([{ ip: '192.168.31.20', mac: 'AA:BB:CC:DD:EE:FF' }], speakerMac)).onLan,
    false,
  );
  // 同子网但 MAC 属于别的设备：绝不相误配。
  assert.equal((await run([{ ip: '192.168.31.20', mac: 'AA:BB:CC:DD:EE:FF' }])).onLan, false);

  // 缺少 MAC 时直接返回 false，不发组播探测。
  let probed = false;
  const noMac = createSpeakerLanDetector({
    getArpEntries: () => [{ ip: '192.168.31.20', mac: speakerMac }],
    sendSsdpProbe: async () => {
      probed = true;
      return ['192.168.31.20'];
    },
    getLocalIpv4Nets: () => nets,
  });
  assert.equal((await noMac({ deviceId: 'spk', mac: '' })).onLan, false);
  assert.equal(probed, false);
});

test('sendLanSsdpProbe 遍历本地物理网卡并逐个设置组播出口发送 M-SEARCH', async (t) => {
  const created = [];
  installNetworkFakes(t, {
    interfaces: {
      'vEthernet (Default Switch)': [
        { family: 'IPv4', address: '172.26.192.1', netmask: '255.255.255.0', internal: false },
      ],
      WLAN: [{ family: 'IPv4', address: '192.168.1.9', netmask: '255.255.255.0', internal: false }],
      Ethernet: [
        { family: 'IPv4', address: '10.0.0.5', netmask: '255.255.255.0', internal: false },
      ],
      'Loopback Pseudo-Interface 1': [
        { family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true },
      ],
    },
    socketFactory: () => {
      const socket = createFakeUdpSocket({
        respondWith: (address) => (address === '192.168.1.9' ? '192.168.1.50' : '10.0.0.50'),
      });
      created.push(socket);
      return socket;
    },
  });

  const sources = await sendLanSsdpProbe(100);
  assert.deepEqual(created.map((socket) => socket.bindCalls[0].address).sort(), [
    '10.0.0.5',
    '192.168.1.9',
  ]);
  for (const socket of created) {
    const address = socket.bindCalls[0].address;
    assert.deepEqual(socket.multicastCalls, [address], '每个网卡应设置对应的组播出口');
    assert.equal(socket.sendCalls.length, 2);
    assert.ok(
      socket.sendCalls.every((call) => call.port === 1900 && call.host === '239.255.255.250'),
    );
    const targets = socket.sendCalls.map(
      (call) => /(?:^|\r\n)ST: ([^\r\n]+)/.exec(call.packet)?.[1],
    );
    assert.deepEqual(targets, ['upnp:rootdevice', 'ssdp:all']);
    assert.ok(socket.closeCount >= 1, '探测结束后应关闭套接字');
  }
  assert.deepEqual([...sources].sort(), ['10.0.0.50', '192.168.1.50']);
});

test('sendLanSsdpProbe 单个网卡 bind/组播设置失败不影响其他网卡发送', async (t) => {
  const created = [];
  installNetworkFakes(t, {
    interfaces: {
      WLAN: [{ family: 'IPv4', address: '192.168.1.9', netmask: '255.255.255.0', internal: false }],
      Ethernet: [
        { family: 'IPv4', address: '10.0.0.5', netmask: '255.255.255.0', internal: false },
      ],
      Bad: [{ family: 'IPv4', address: '172.16.0.7', netmask: '255.255.255.0', internal: false }],
    },
    socketFactory: () => {
      const socket = createFakeUdpSocket({
        bind: ({ address }) => ({ ok: address !== '172.16.0.7' }),
        multicastError: (address) => address === '10.0.0.5',
        respondWith: '192.168.1.50',
      });
      created.push(socket);
      return socket;
    },
  });

  const sources = await sendLanSsdpProbe(100);
  const wlan = created.find((socket) => socket.bindCalls[0]?.address === '192.168.1.9');
  const ethernet = created.find((socket) => socket.bindCalls[0]?.address === '10.0.0.5');
  const bad = created.find((socket) => socket.bindCalls[0]?.address === '172.16.0.7');
  assert.equal(wlan.sendCalls.length, 2);
  assert.equal(ethernet.sendCalls.length, 0);
  assert.deepEqual(ethernet.multicastCalls, ['10.0.0.5']);
  assert.equal(bad.sendCalls.length, 0);
  assert.deepEqual(bad.multicastCalls, []);
  assert.ok(ethernet.closeCount >= 1 && bad.closeCount >= 1);
  assert.deepEqual(sources, ['192.168.1.50']);
});

test('sendLanSsdpProbe 指定网卡全部失败时退回默认路由发送兜底', async (t) => {
  const created = [];
  installNetworkFakes(t, {
    interfaces: {
      WLAN: [{ family: 'IPv4', address: '192.168.1.9', netmask: '255.255.255.0', internal: false }],
    },
    socketFactory: () => {
      const socket = createFakeUdpSocket({
        bind: ({ address }) => ({ ok: address !== '192.168.1.9' }),
        respondWith: '192.168.1.88',
      });
      created.push(socket);
      return socket;
    },
  });

  const sources = await sendLanSsdpProbe(100);
  assert.equal(created.length, 2);
  assert.deepEqual(created[0].bindCalls, [{ port: 0, address: '192.168.1.9' }]);
  assert.deepEqual(created[1].bindCalls, [{ port: 0, address: undefined }]);
  assert.deepEqual(created[1].multicastCalls, [], '默认兜底不指定组播出口');
  assert.equal(created[1].sendCalls.length, 2);
  assert.ok(created[0].closeCount >= 1 && created[1].closeCount >= 1);
  assert.deepEqual(sources, ['192.168.1.88']);
});

test('sendLanSsdpProbe 无可用局域网网卡时使用默认发送兜底', async (t) => {
  const created = [];
  installNetworkFakes(t, {
    interfaces: {
      'Loopback Pseudo-Interface 1': [
        { family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true },
      ],
    },
    socketFactory: () => {
      const socket = createFakeUdpSocket({ respondWith: '192.168.1.66' });
      created.push(socket);
      return socket;
    },
  });

  const sources = await sendLanSsdpProbe(100);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].bindCalls, [{ port: 0, address: undefined }]);
  assert.equal(created[0].sendCalls.length, 2);
  assert.deepEqual(sources, ['192.168.1.66']);
});
