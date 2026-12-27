import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundleDir = mkdtempSync(join(tmpdir(), 'echo-xiaomi-bundle-'));
const outfile = join(bundleDir, 'bundle.mjs');

const stubPlugin = {
  name: 'xiaomi-test-stubs',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({
      path: 'electron-stub',
      namespace: 'xiaomi-stub',
    }));
    builder.onResolve({ filter: /^\.\.\/logger$/ }, () => ({
      path: 'logger-stub',
      namespace: 'xiaomi-stub',
    }));
    builder.onResolve({ filter: /^\.\.\/storage\/kv$/ }, () => ({
      path: 'kv-stub',
      namespace: 'xiaomi-stub',
    }));
    builder.onLoad({ filter: /.*/, namespace: 'xiaomi-stub' }, (args) => {
      if (args.path === 'electron-stub') {
        return {
          contents:
            'export const app = { isPackaged: false }; export const safeStorage = { isEncryptionAvailable: () => false };',
          loader: 'js',
        };
      }
      if (args.path === 'logger-stub') {
        return {
          contents: 'export default { info() {}, warn() {}, error() {}, debug() {} };',
          loader: 'js',
        };
      }
      return {
        contents:
          'export function getKvStorage() { return { get: () => null, set() {}, delete() {} }; }',
        loader: 'js',
      };
    });
  },
};

await build({
  stdin: {
    contents: `
      export * as shared from ${JSON.stringify(join(root, 'src/shared/xiaomiCast.ts'))};
      export { XiaomiBackend } from ${JSON.stringify(join(root, 'src/main/mediaTransport/xiaomiAdapter.ts'))};
      export { MediaServer } from ${JSON.stringify(join(root, 'src/main/mediaTransport/mediaServer.ts'))};
      export { XiaomiAuthStore } from ${JSON.stringify(join(root, 'src/main/outputs/xiaomiAuthStore.ts'))};
      export { XiaomiRuntime } from ${JSON.stringify(join(root, 'src/main/outputs/xiaomiRuntime.ts'))};
    `,
    resolveDir: root,
    sourcefile: 'xiaomi-test-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  plugins: [stubPlugin],
});
process.on('exit', () => {
  try {
    rmSync(bundleDir, { recursive: true, force: true });
  } catch {
    // 临时目录清理失败不影响测试结果。
  }
});

const { shared, XiaomiBackend, MediaServer, XiaomiAuthStore, XiaomiRuntime } = await import(
  pathToFileURL(outfile).href
);

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function makeRangeUpstream(data, options = {}) {
  return http.createServer((req, res) => {
    if (options.head405 && req.method === 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (options.ignoreRange) {
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': data.length,
      });
      if (req.method !== 'HEAD') res.end(data);
      else res.end();
      return;
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
      });
      if (req.method !== 'HEAD') res.end(data.subarray(start, end + 1));
      else res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': data.length,
    });
    if (req.method !== 'HEAD') res.end(data);
    else res.end();
  });
}

function makeMemoryStore(encryptionAvailable = true) {
  const map = new Map();
  const xor = (buf) => {
    const out = Buffer.from(buf);
    for (let i = 0; i < out.length; i += 1) out[i] ^= 0x5a;
    return out;
  };
  const store = new XiaomiAuthStore({
    kvGet: (key) => map.get(key) ?? null,
    kvSet: (key, value) => map.set(key, value),
    kvDelete: (key) => map.delete(key),
    isEncryptionAvailable: () => encryptionAvailable,
    encrypt: (plain) => xor(Buffer.from(plain, 'utf8')).toString('base64'),
    decrypt: (base64) => xor(Buffer.from(base64, 'base64')).toString('utf8'),
  });
  return { store, map };
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('passToken 输入支持独立字段与 Cookie 粘贴解析', () => {
  const direct = shared.parsePassTokenInput({ userId: ' 123456 ', passToken: ' ptk-abc ' });
  assert.deepEqual(direct, { ok: true, userId: '123456', passToken: 'ptk-abc' });

  const cookiePaste = shared.parsePassTokenInput({
    passToken: 'deviceId=ABCD; userId=778899; passToken="cookie-pass-token"; cUserId=zz',
  });
  assert.deepEqual(cookiePaste, { ok: true, userId: '778899', passToken: 'cookie-pass-token' });

  const override = shared.parsePassTokenInput({
    userId: '999',
    passToken: 'userId=111; passToken=ptk1',
  });
  assert.deepEqual(override, { ok: true, userId: '999', passToken: 'ptk1' });

  assert.equal(shared.parsePassTokenInput({ passToken: 'only-token' }).ok, false);
  assert.equal(shared.parsePassTokenInput({ userId: 'abc', passToken: 'token' }).ok, false);
  assert.equal(shared.parsePassTokenInput({ passToken: '' }).ok, false);
});

test('登录限速窗口与字节偏移估算边界', () => {
  const now = 1_000_000;
  assert.equal(
    shared.remainingLoginLockSeconds([now - 1000, now - 900, now - 800, now - 700], now),
    0,
  );
  const lock = shared.remainingLoginLockSeconds(
    [now - 1000, now - 900, now - 800, now - 700, now - 600],
    now,
  );
  assert.ok(lock > 290 && lock <= 300);
  assert.equal(
    shared.remainingLoginLockSeconds([now - 301_000, now - 1, now - 2, now - 3, now - 4], now),
    0,
  );

  assert.deepEqual(shared.computeByteOffsetForSeek(60, 180, 900_000), {
    offsetBytes: 300_000,
    streamOffsetSec: 60,
  });
  // 靠近曲尾时夹到安全区间并保证偏移不越界。
  const nearEnd = shared.computeByteOffsetForSeek(999, 180, 900_000);
  assert.ok(nearEnd.offsetBytes < 900_000);
  assert.ok(nearEnd.streamOffsetSec <= 179.5);
  assert.equal(shared.computeByteOffsetForSeek(10, 0, 900_000), null);
  assert.equal(shared.computeByteOffsetForSeek(10, 180, null), null);
  assert.equal(shared.isM3u8Url('https://example.com/live.m3u8?x=1'), true);
  assert.equal(shared.isM3u8Url('https://example.com/a.mp3'), false);
});

// ---------------------------------------------------------------------------
// 加密凭据存储与运行时
// ---------------------------------------------------------------------------

test('凭据仅在 safeStorage 可用时加密落盘，KV 原文不含明文凭据', () => {
  const { store, map } = makeMemoryStore(true);
  const creds = {
    userId: '12345',
    serviceToken: 'service-token-secret-123',
    ssecurity: 'ssec-secret',
    passToken: 'pass-token-secret-456',
    cUserId: '',
    deviceId: 'DEV1',
    obtainedAtMs: 1234,
  };
  assert.equal(store.saveCredentials(creds), true);
  for (const value of map.values()) {
    assert.ok(!String(value).includes('pass-token-secret-456'));
    assert.ok(!String(value).includes('service-token-secret-123'));
  }
  assert.deepEqual(store.loadCredentials(), creds);

  const { store: plainStore, map: plainMap } = makeMemoryStore(false);
  assert.equal(plainStore.saveCredentials(creds), false);
  assert.equal(plainMap.size, 0);
});

test('XiaomiRuntime 扫码登录只向调用方返回脱敏状态，并持久化凭据', async () => {
  const { store, map } = makeMemoryStore(true);
  const credentials = {
    userId: '24680',
    serviceToken: 'svc-secret-token',
    ssecurity: 'ssec',
    passToken: 'ptk-secret-token',
    cUserId: 'cuser',
    deviceId: 'devqr',
    obtainedAtMs: 5000,
  };
  const events = [];
  let setCreds = null;
  const native = {
    async startQrLogin() {
      return {
        sessionId: 'qr-1',
        qrImageUrl: 'https://account.xiaomi.com/qr.png',
        loginUrl: 'https://account.xiaomi.com/qrLogin?x=1',
      };
    },
    async pollQrLogin() {
      return { state: 'confirmed', message: '登录成功', credentials };
    },
    async cancelQrLogin() {},
    setSessionCredentials(value) {
      setCreds = value;
    },
    getSessionCredentials() {
      return setCreds;
    },
    credentialsVersion() {
      return 1;
    },
  };
  const runtime = new XiaomiRuntime({
    native,
    store,
    now: () => 10_000,
    onAuthChanged: () => events.push('auth-changed'),
  });

  assert.equal(runtime.authStatus().loggedIn, false);
  const result = await runtime.pollQrLogin('qr-1');
  assert.equal(result.state, 'confirmed');
  assert.equal(result.authStatus.loggedIn, true);
  assert.equal(result.authStatus.userId, '24680');
  assert.ok(!JSON.stringify(result).includes('svc-secret-token'));
  assert.ok(!JSON.stringify(result).includes('ptk-secret-token'));
  assert.deepEqual(store.loadCredentials(), credentials);
  assert.deepEqual(events, ['auth-changed']);

  // 构造新的 runtime 实例（模拟重启）能从加密存储恢复 serviceToken 到原生模块。
  const runtime2 = new XiaomiRuntime({ native, store });
  assert.equal(runtime2.authStatus().loggedIn, true);
  assert.equal(setCreds.serviceToken, 'svc-secret-token');
  assert.ok(map.size > 0);

  await runtime2.logout();
  assert.equal(runtime2.authStatus().loggedIn, false);
  assert.equal(store.loadCredentials(), null);
});

test('passToken 登录失败 5 次触发限速，AUTH_EXPIRED 时标记未登录', async () => {
  const { store } = makeMemoryStore(true);
  let calls = 0;
  const native = {
    async loginWithPassToken() {
      calls += 1;
      return { ok: false, error: 'passToken 已过期', lockRemainingSec: 0 };
    },
    setSessionCredentials() {},
    getSessionCredentials() {
      return null;
    },
    credentialsVersion() {
      return 0;
    },
    async listDevices() {
      throw new Error('AUTH_EXPIRED: token expired');
    },
  };
  let clock = 100_000;
  const runtime = new XiaomiRuntime({ native, store, now: () => clock });
  for (let i = 0; i < 5; i += 1) {
    const result = await runtime.loginWithPassToken({
      passToken: 'userId=12345; passToken=bad-token',
    });
    assert.equal(result.ok, false);
    if (i < 4) assert.equal(calls, i + 1);
  }
  assert.equal(calls, 5);
  const locked = await runtime.loginWithPassToken({
    passToken: 'userId=12345; passToken=bad-token',
  });
  assert.equal(locked.ok, false);
  assert.ok(locked.lockRemainingSec > 0);
  assert.equal(calls, 5, '限速期间不得再调用原生登录接口');
  clock += 301_000;
  assert.equal(runtime.authStatus().lockRemainingSec, 0);
});

test('listDevices 遇到 AUTH_EXPIRED 时把已登录态回落为未登录', async () => {
  const { store } = makeMemoryStore(true);
  const credentials = {
    userId: '111',
    serviceToken: 'svc',
    ssecurity: '',
    passToken: 'ptk',
    cUserId: '',
    deviceId: 'D',
    obtainedAtMs: 1,
  };
  let authChanges = 0;
  const native = {
    setSessionCredentials() {},
    credentialsVersion() {
      return 0;
    },
    async listDevices() {
      throw new Error('AUTH_EXPIRED: serviceToken expired');
    },
  };
  const runtime = new XiaomiRuntime({
    native,
    store,
    onAuthChanged: () => {
      authChanges += 1;
    },
  });
  // 直接放入已登录内存态以模拟运行中 token 被吊销。
  runtime.loggedIn = true;
  runtime.userId = credentials.userId;
  await assert.rejects(() => runtime.listDevices(), /小米登录态已失效/);
  assert.equal(runtime.authStatus().loggedIn, false);
  assert.equal(authChanges, 1);
});

// ---------------------------------------------------------------------------
// MediaServer 虚拟字节偏移中转与长度探测
// ---------------------------------------------------------------------------

test('MediaServer startOffset 将虚拟字节 0 映射到源偏移并正确响应 Range/HEAD', async (t) => {
  const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => 65 + (i % 26)));
  for (const ignoreRange of [false, true]) {
    const upstream = makeRangeUpstream(data, { ignoreRange });
    const origin = await listen(upstream);
    const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
    await media.start(0);
    t.after(async () => {
      await media.stop();
      await closeServer(upstream);
    });
    const resource = media.registerResource(
      {
        source: { kind: 'http', url: `${origin}/song.mp3` },
        mime: 'audio/mpeg',
        length: data.length,
        startOffset: 400,
      },
      'seek-session',
    );
    assert.ok(resource);

    const full = await request(resource.url);
    assert.equal(full.status, 200);
    assert.equal(Number(full.headers['content-length']), 600);
    assert.equal(full.headers['content-range'], undefined);
    assert.deepEqual(full.body, data.subarray(400));

    const ranged = await request(resource.url, { headers: { Range: 'bytes=10-19' } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers['content-range'], 'bytes 10-19/600');
    assert.deepEqual(ranged.body, data.subarray(410, 420));

    const head = await request(resource.url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers['content-length']), 600);
    assert.equal(head.body.length, 0);
  }
});

test('probeHttpResource 在 HEAD 被拒时退回 Range 0-0 解析总长度', async (t) => {
  const data = Buffer.from('hello-xiaomi-cast');
  const upstream = makeRangeUpstream(data, { head405: true });
  const origin = await listen(upstream);
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  t.after(async () => {
    await closeServer(upstream);
  });
  const result = await media.probeHttpResource({ kind: 'http', url: `${origin}/a.flac` });
  assert.equal(result.length, data.length);
  assert.equal(result.mime, 'audio/mpeg');
});

// ---------------------------------------------------------------------------
// XiaomiBackend 状态机：起播、补发、暂停/硬停续播、字节 seek、EOF
// ---------------------------------------------------------------------------

function createBackendFixture(t, options = {}) {
  const data = options.data ?? Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
  let clock = 1_000_000;
  const playCalls = [];
  const control = {
    available: true,
    pauseOutcome: 'paused',
    resumeCalls: 0,
    stopCalls: 0,
    stopFastCalls: 0,
    volumeCalls: [],
    async listDevices() {
      return [];
    },
    async playUrl(deviceId, url, opts) {
      playCalls.push({ deviceId, url, opts });
      return { ok: true, method: options.forceMethod ?? 'url' };
    },
    async pause() {
      return { ok: true, outcome: control.pauseOutcome };
    },
    async resume() {
      control.resumeCalls += 1;
    },
    async stop() {
      control.stopCalls += 1;
    },
    async stopFast() {
      control.stopFastCalls += 1;
    },
    async setVolume(_id, volume) {
      control.volumeCalls.push(volume);
    },
    async getPlayStatus() {
      return { status: 1, volume: 30, positionSec: 0, durationSec: 180, positionReported: false };
    },
  };
  return {
    data,
    control,
    playCalls,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
  };
}

async function setupBackend(t, overrides = {}) {
  const fx = createBackendFixture(t, overrides);
  const upstream = makeRangeUpstream(fx.data, overrides.upstreamOptions);
  const origin = await listen(upstream);
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  await media.start(0);
  const { EventEmitter } = await import('node:events');
  const bus = new EventEmitter();
  const ended = [];
  bus.on('playback-ended', (payload) => ended.push(payload));
  const backend = new XiaomiBackend({
    targetId: 'speaker-1',
    hardware: 'L05B',
    displayName: '客厅音箱',
    routeEpoch: 1,
    trackGeneration: 1,
    control: fx.control,
    media,
    mediaSessionId: 'xiaomi:test',
    bus,
    now: fx.now,
    allowLoopbackRelay: true,
    getDeliveryMode: overrides.getDeliveryMode,
  });
  t.after(async () => {
    await media.stop();
    await closeServer(upstream);
  });
  const sourceUrl = `${origin}/track.mp3`;
  return { ...fx, backend, bus, ended, sourceUrl, media };
}

test('小米投放经局域网中转下发 URL，且 seek 用字节偏移代理精确对齐源字节', async (t) => {
  const { backend, playCalls, sourceUrl, data } = await setupBackend(t);
  await backend.setTrackMeta({ title: '测试曲', durationMs: 180_000 });
  const loaded = await backend.load(sourceUrl);
  assert.ok(loaded && loaded.seq > 0);
  assert.equal(playCalls.length, 1);
  assert.ok(playCalls[0].url.startsWith('http://127.0.0.1:'));
  assert.notEqual(playCalls[0].url, sourceUrl);
  assert.equal(playCalls[0].opts.hardware, 'L05B');

  // 音箱拉到的代理流首字节与源文件一致。
  const firstStream = await request(playCalls[0].url);
  assert.equal(firstStream.status, 200);
  assert.deepEqual(firstStream.body, data);

  // seek 到 60s（总 180s，源长 1000B）→ 字节偏移 floor(60/180*1000)=333。
  await backend.seek(60);
  assert.equal(playCalls.length, 2);
  assert.notEqual(playCalls[1].url, playCalls[0].url);
  const state = await backend.getState();
  assert.equal(state.trackGeneration, loaded.seq, 'seek 不应改变 trackGeneration');

  const ranged = await request(playCalls[1].url, { headers: { Range: 'bytes=10-19' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-range'], 'bytes 10-19/667');
  assert.deepEqual(ranged.body, data.subarray(343, 353));

  // 流内位置 5s 加上 seek 偏移 60s = 曲内约 65s。
  backend.observeStatus({
    status: 1,
    positionSec: 5,
    durationSec: 120,
    volume: 25,
    positionReported: true,
  });
  const pos = backend.currentPositionSec();
  assert.ok(pos >= 65 && pos < 65.2, `expected ~65s, got ${pos}`);
});

test('起播确认：超宽限期音箱仍报停止才补发，补发后重新计时且恢复播放即停补', async (t) => {
  const { backend, playCalls, sourceUrl, advance } = await setupBackend(t);
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(sourceUrl);
  assert.equal(playCalls.length, 1);

  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  await backend.flushBackground();
  assert.equal(playCalls.length, 1, '宽限期内不得补发');

  advance(6_000);
  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  await backend.flushBackground();
  assert.equal(playCalls.length, 2);

  // 刚补发完马上又收到停止（模拟旧轮询状态延迟），不能立刻连发第 2 次补发。
  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  await backend.flushBackground();
  assert.equal(playCalls.length, 2, '补发后宽限计时必须重置');

  backend.observeStatus({ status: 1, positionSec: 1, durationSec: 180, positionReported: true });
  advance(10_000);
  backend.observeStatus({ status: 1, positionSec: 11, durationSec: 180, positionReported: true });
  assert.equal(playCalls.length, 2);
});

test('暂停软生效用 resume 恢复；硬停后从原位置重推 URL 续播；暂停态 seek 后保持暂停', async (t) => {
  const { backend, playCalls, control, sourceUrl } = await setupBackend(t);
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(sourceUrl);
  assert.equal(playCalls.length, 1);

  control.pauseOutcome = 'paused';
  await backend.pause();
  assert.equal((await backend.getState()).state, 'paused');
  await backend.play();
  assert.equal(control.resumeCalls, 1);
  assert.equal(playCalls.length, 1, '软暂停恢复不应重推 URL');

  // 推进位置后硬停。
  control.pauseOutcome = 'stopped';
  await backend.pause();
  await backend.play();
  assert.equal(playCalls.length, 2, '硬停恢复需按位置重推偏移 URL');
  assert.equal(control.resumeCalls, 1);

  // 暂停态 seek 会先把新 URL 推给音箱，再补发 pause 让音箱停住。
  await backend.pause();
  await backend.seek(30);
  const state = await backend.getState();
  assert.equal(state.state, 'paused');
  assert.ok(Math.abs(state.positionSec - 30) < 0.5);
});

test('音箱端外部暂停后再次在音箱端恢复播放，本地状态、进度锚点与 seek 意图同步恢复', async (t) => {
  const { backend, sourceUrl, advance, playCalls } = await setupBackend(t);
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(sourceUrl);

  // 起播确认并推进到 3s。
  advance(3_000);
  backend.observeStatus({ status: 1, positionSec: 3, durationSec: 180, positionReported: true });
  assert.equal((await backend.getState()).state, 'playing');

  // 音箱端暂停（status=2）再经过 5s，位置基线停在约 8s。
  advance(5_000);
  backend.observeStatus({ status: 2, positionSec: 8, durationSec: 180, positionReported: true });
  const paused = await backend.getState();
  assert.equal(paused.state, 'paused');
  assert.ok(
    Math.abs(paused.positionSec - 8) < 0.5,
    `暂停位置应在 8s 附近，实际 ${paused.positionSec}`,
  );

  // 暂停 10s 后在音箱端恢复播放（status=1）：应回到 PLAYING 并采用音箱上报的 15s 作为锚点。
  advance(10_000);
  backend.observeStatus({ status: 1, positionSec: 15, durationSec: 180, positionReported: true });
  const resumed = await backend.getState();
  assert.equal(resumed.state, 'playing');
  assert.ok(
    resumed.positionSec >= 15 && resumed.positionSec < 15.2,
    `恢复后进度应锚定 15s，实际 ${resumed.positionSec}`,
  );

  // intentPlaying 同步恢复后，软件端 seek 重推 URL 不得再把音箱按回暂停。
  await backend.seek(40);
  const afterSeek = await backend.getState();
  assert.equal(afterSeek.state, 'playing');
  assert.ok(Math.abs(afterSeek.positionSec - 40) < 0.5);
  assert.equal(playCalls.length, 2);

  // 连续在音箱端暂停/恢复第二轮（恒报 0 位置固件退回暂停前基线插值）也能恢复。
  // seek 重推后先由音箱回报一次 status=1 清除起播确认态，再模拟音箱端暂停。
  advance(1_000);
  backend.observeStatus({ status: 1, positionSec: 1, durationSec: 180, positionReported: false });
  advance(4_000);
  backend.observeStatus({ status: 2, positionSec: 0, durationSec: 180, positionReported: false });
  assert.equal((await backend.getState()).state, 'paused');
  advance(6_000);
  backend.observeStatus({ status: 1, positionSec: 0, durationSec: 180, positionReported: false });
  const resumedNoPos = await backend.getState();
  assert.equal(resumedNoPos.state, 'playing');
  assert.ok(
    Math.abs(resumedNoPos.positionSec - 45) < 0.5,
    `无位置上报时应从暂停位置续推，实际 ${resumedNoPos.positionSec}`,
  );
});

test('曲末位置回绕只触发一次 EOF 并先下发 stopFast；用户主动停止不触发 EOF', async (t) => {
  const { backend, control, ended, sourceUrl, advance } = await setupBackend(t);
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(sourceUrl);

  advance(12_000);
  backend.observeStatus({
    status: 1,
    positionSec: 178,
    durationSec: 180,
    volume: 30,
    positionReported: true,
  });
  backend.observeStatus({
    status: 1,
    positionSec: 1,
    durationSec: 180,
    volume: 30,
    positionReported: true,
  });
  assert.equal(ended.length, 1);
  assert.equal(control.stopFastCalls, 1);

  advance(5_000);
  backend.observeStatus({
    status: 1,
    positionSec: 6,
    durationSec: 180,
    volume: 30,
    positionReported: true,
  });
  assert.equal(ended.length, 1, '同一首曲末只能推进一次');

  // 重新 load 后用户主动 stop：之后的停止状态不得判为 EOF。
  await backend.load(`${sourceUrl}?v=2`);
  await backend.stop();
  advance(20_000);
  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  assert.equal(ended.length, 1);
});

test('扫码轮询的过期、取消与真实失败状态区分，扫码结果不再透传已废弃的 qrTips', async (t) => {
  const { store } = makeMemoryStore(true);
  let nextPoll = { state: 'waiting', message: '等待扫码' };
  const native = {
    async startQrLogin() {
      return {
        sessionId: 'qr-x',
        qrImageUrl: 'https://account.xiaomi.com/qr.png',
        loginUrl: 'https://c3.account.xiaomi.com/longPolling/login?ticket=test',
        qrTips: '官方扫码提示',
      };
    },
    async pollQrLogin() {
      return nextPoll;
    },
    async cancelQrLogin() {},
  };
  const runtime = new XiaomiRuntime({ native, store });
  const started = await runtime.startQrLogin();
  assert.equal(started.ok, true, started.error);
  assert.equal(
    Object.hasOwn(started, 'qrTips'),
    false,
    '扫码结果不再携带已废弃的 qrTips，界面展示由渲染层自行提供米家 App 扫码提示',
  );
  assert.ok(started.qrDataUrl?.startsWith('data:image/png;base64,') || started.qrDataUrl);

  nextPoll = { state: 'expired', message: '二维码已过期' };
  const expired = await runtime.pollQrLogin('qr-x');
  assert.equal(expired.state, 'expired');
  assert.equal(expired.authStatus.lastError, null);

  nextPoll = { state: 'failed', message: '二维码登录已取消' };
  const cancelled = await runtime.pollQrLogin('qr-x');
  assert.equal(cancelled.state, 'failed');
  assert.equal(cancelled.authStatus.lastError, null, '用户主动取消不应写入 lastError');

  nextPoll = { state: 'failed', message: '小米返回了登录页 HTML' };
  const failed = await runtime.pollQrLogin('qr-x');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.authStatus.lastError, '小米返回了登录页 HTML');
  void t;
});

test('上游返回 application/octet-stream 时仍保持 audio/mpeg 中转类型，字节偏移起点单次下发', async (t) => {
  const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7) % 251));
  const upstream = http.createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    const ct = 'application/octet-stream';
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      res.writeHead(206, {
        'Content-Type': ct,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
      });
      if (req.method !== 'HEAD') res.end(data.subarray(start, end + 1));
      else res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': ct, 'Content-Length': data.length });
    if (req.method !== 'HEAD') res.end(data);
    else res.end();
  });
  const origin = await listen(upstream);
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  await media.start(0);
  t.after(async () => {
    await media.stop();
    await closeServer(upstream);
  });
  const { EventEmitter } = await import('node:events');
  const playCalls = [];
  const backend = new XiaomiBackend({
    targetId: 'speaker-1',
    hardware: 'L05B',
    displayName: '小米音箱',
    routeEpoch: 1,
    trackGeneration: 1,
    media,
    mediaSessionId: 'xiaomi:mime-test',
    bus: new EventEmitter(),
    now: () => 1_000_000,
    allowLoopbackRelay: true,
    control: {
      available: true,
      async listDevices() {
        return [];
      },
      async playUrl(_id, url) {
        playCalls.push(url);
        return { ok: true, method: 'music' };
      },
      async pause() {
        return { ok: true, outcome: 'paused' };
      },
      async resume() {},
      async stop() {},
      async stopFast() {},
      async setVolume() {},
      async getPlayStatus() {
        return { status: 1, positionSec: 0, durationSec: 180, positionReported: false };
      },
    },
  });

  await backend.setTrackMeta({ durationMs: 180_000 });
  backend.prepareStartPosition(60);
  await backend.load(`${origin}/track.mp3`);
  assert.equal(playCalls.length, 1, '预置起始位置后只应下发一次流');

  const full = await request(playCalls[0]);
  assert.equal(full.headers['content-type'], 'audio/mpeg');
  assert.equal(full.body.length, 1000 - 333);
  assert.deepEqual(full.body.subarray(0, 16), data.subarray(333, 349));
  assert.ok(Math.abs(backend.currentPositionSec() - 60) < 1);
});

test('投递方式决策：公网链接直投公网 URL，内网回环/鉴权头/本地文件走中转', () => {
  const pub = 'http://fs.youthandroid2.kugou.com/2026/track.mp3?sign=abc';
  assert.equal(shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'auto' }).kind, 'direct');
  assert.equal(shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'direct' }).kind, 'direct');
  assert.equal(shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'relay' }).kind, 'relay');
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'http://192.168.1.20/a.mp3', mode: 'auto' }).kind,
    'direct',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'http://127.0.0.1:3000/a.mp3', mode: 'direct' }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({
      url: 'https://cdn.example/a.mp3',
      headers: { Cookie: 'foo=bar' },
      mode: 'auto',
    }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'file:///D:/a.mp3', mode: 'direct' }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'C:/music/a.mp3', mode: 'auto' }).kind,
    'relay',
  );
});

test('投递方式决策 auto：内网音箱优先局域网中转，不在内网或未确认才转公网直链', () => {
  const pub = 'https://cdn.example.com/track.mp3?sign=abc';
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'auto', speakerOnLan: true }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'auto', speakerOnLan: false }).kind,
    'direct',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'auto' }).kind,
    'direct',
    '未提供内网判定结果时保守转公网直链',
  );
  // 内网标记只影响公网直链可用时的 auto 分流：强制模式与必中转源不受影响。
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'direct', speakerOnLan: true }).kind,
    'direct',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'relay', speakerOnLan: false }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({
      url: pub,
      headers: { Cookie: 'foo=bar' },
      mode: 'auto',
      speakerOnLan: true,
    }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'file:///D:/a.mp3', mode: 'auto', speakerOnLan: false })
      .kind,
    'relay',
  );
});

test('XiaomiBackend auto 模式按 isSpeakerOnLan 在局域网中转与公网直链间切换，检测异常回退直链', async (t) => {
  const publicUrl = 'http://fs.youthandroid2.kugou.com/20261225/abc/v3/hash/auto-lan.mp3?token=xyz';
  const scenarios = [
    { name: '内网音箱优先中转', onLan: async () => true, expectKind: 'relay' },
    { name: '异地音箱转直链', onLan: async () => false, expectKind: 'direct' },
    {
      name: '检测异常回退直链',
      onLan: async () => Promise.reject(new Error('probe failed')),
      expectKind: 'direct',
    },
  ];

  for (const scenario of scenarios) {
    const { EventEmitter } = await import('node:events');
    const pushedUrls = [];
    const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
    const backend = new XiaomiBackend({
      targetId: 'spk-auto-lan',
      hardware: 'LX04',
      displayName: scenario.name,
      routeEpoch: 1,
      trackGeneration: 1,
      media,
      mediaSessionId: `xiaomi:auto-${scenario.expectKind}-${Math.random()}`,
      bus: new EventEmitter(),
      allowLoopbackRelay: true,
      getDeliveryMode: () => 'auto',
      isSpeakerOnLan: scenario.onLan,
      control: {
        available: true,
        async listDevices() {
          return [];
        },
        async playUrl(_id, url) {
          pushedUrls.push(url);
          return { ok: true, method: 'music' };
        },
        async pause() {
          return { ok: true, outcome: 'paused' };
        },
        async resume() {},
        async stop() {},
        async stopFast() {},
        async setVolume() {},
        async getPlayStatus() {
          return { status: 1, positionSec: 0, durationSec: 180, positionReported: false };
        },
      },
    });
    t.after(async () => {
      await media.stop();
    });

    await backend.setTrackMeta({ durationMs: 180_000 });
    await backend.load(publicUrl);
    assert.equal(backend.deliveryKind, scenario.expectKind, `${scenario.name} 的投递方式不符`);
    assert.equal(backend.seekCapability, scenario.expectKind === 'relay' ? 'by-time' : 'none');
    assert.equal(pushedUrls.length, 1);
    if (scenario.expectKind === 'direct') {
      assert.equal(pushedUrls[0], publicUrl, '不在内网应直接下发原始公网 URL');
    } else {
      assert.ok(pushedUrls[0].startsWith('http://127.0.0.1:'), '在内网应下发本机中转 URL');
      assert.notEqual(pushedUrls[0], publicUrl);
    }
  }
});

test('公网直链模式直接推原始公网 URL 给音箱（不经本机中转），并拒绝无偏移入口的 seek', async (t) => {
  const { EventEmitter } = await import('node:events');
  const playCalls = [];
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  // 故意不启动 media 且 allowLoopbackRelay=false：若误走局域网中转必然抛错。
  const backend = new XiaomiBackend({
    targetId: 'remote-spk',
    hardware: 'L05B',
    displayName: '异地音箱',
    routeEpoch: 1,
    trackGeneration: 1,
    media,
    mediaSessionId: 'xiaomi:direct-test',
    bus: new EventEmitter(),
    allowLoopbackRelay: false,
    getDeliveryMode: () => 'auto',
    control: {
      available: true,
      async listDevices() {
        return [];
      },
      async playUrl(_id, url) {
        playCalls.push(url);
        return { ok: true, method: 'music' };
      },
      async pause() {
        return { ok: true, outcome: 'paused' };
      },
      async resume() {},
      async stop() {},
      async stopFast() {},
      async setVolume() {},
      async getPlayStatus() {
        return { status: 1, positionSec: 0, durationSec: 180, positionReported: false };
      },
    },
  });
  t.after(async () => {
    await media.stop();
  });

  const publicUrl = 'http://fs.youthandroid2.kugou.com/20261225/abc/v3/hash/track.mp3?token=xyz';
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(publicUrl);
  assert.deepEqual(playCalls, [publicUrl], '推给音箱的应是完整原始公网 URL');
  assert.equal(backend.activeToken, null);
  assert.equal(media.port, 0, '公网直链不应启动本机局域网中转服务');
  const state = await backend.getState();
  assert.equal(state.capabilities.relayed, false);
  assert.equal(state.capabilities.seek, 'none');

  await assert.rejects(() => backend.seek(30), /公网直链/);
  assert.equal(playCalls.length, 1, '直链模式 seek 失败不得向音箱推送任何坏 URL');
});

test('passToken 解析拒绝携带换行或控制字符的输入', () => {
  const crlf = shared.parsePassTokenInput({
    userId: '12345',
    passToken: 'token-abc\r\nX-Inject: 1',
  });
  assert.equal(crlf.ok, false);
  assert.match(crlf.error, /控制字符/);
  const nul = shared.parsePassTokenInput({ userId: '12345', passToken: 'token\u0000abc' });
  assert.equal(nul.ok, false);
  // 分号可拼接 Cookie 属性（如 "; userId=999"），独立 passToken 分支必须拒绝；
  // 整串 Cookie 粘贴分支则提取其中的 passToken 值，值本身不含分号仍可正常登录。
  const semicolon = shared.parsePassTokenInput({
    userId: '12345',
    passToken: 'token-abc; userId=999',
  });
  assert.equal(semicolon.ok, false);
  const semicolonTail = shared.parsePassTokenInput({
    userId: '12345',
    passToken: 'token-abc;',
  });
  assert.equal(semicolonTail.ok, false);
});

test('XiaomiRuntime 换号后旧请求的 AUTH_EXPIRED（账号已切换）不误登出新账号', async () => {
  const { store } = makeMemoryStore(true);
  const accountB = {
    userId: '22222',
    serviceToken: 'svc-b',
    ssecurity: 'sec-b',
    passToken: 'ptk-b',
    cUserId: '',
    deviceId: 'D-B',
    obtainedAtMs: 2000,
  };
  assert.equal(store.saveCredentials(accountB), true);

  let currentCreds = { ...accountB };
  let clearCount = 0;
  let authChanges = 0;
  const native = {
    setSessionCredentials(creds) {
      currentCreds = { ...creds };
    },
    getSessionCredentials() {
      return currentCreds;
    },
    credentialsVersion() {
      return 2;
    },
    async clearSession() {
      clearCount += 1;
    },
    async playUrl() {
      return { ok: false, method: 'url', error: 'AUTH_EXPIRED: 登录账号已切换，请重新操作' };
    },
  };
  const runtime = new XiaomiRuntime({
    native,
    store,
    onAuthChanged: () => {
      authChanges += 1;
    },
  });
  assert.equal(runtime.authStatus().loggedIn, true);
  assert.equal(runtime.authStatus().userId, '22222');

  await assert.rejects(
    () => runtime.playUrl('dev-1', 'https://cdn.example.com/a.mp3'),
    /登录账号已切换/,
  );
  assert.equal(runtime.authStatus().loggedIn, true, '旧账号请求换号失败不得把新账号标记为未登录');
  assert.equal(runtime.authStatus().userId, '22222');
  assert.deepEqual(store.loadCredentials(), accountB, '新账号已落盘凭据不得被旧请求清除');
  assert.equal(clearCount, 0, '不得清空新账号的原生会话');
  assert.equal(authChanges, 0, '非真实登录失效不触发退出广播');
});

test('XiaomiRuntime 各控制接口在原生自动续期后均回写新凭据，hasPassToken 反映真实 passToken', async () => {
  const { store } = makeMemoryStore(true);
  const initial = {
    userId: '12345',
    serviceToken: 'svc-initial',
    ssecurity: 'sec-1',
    passToken: 'ptk-real',
    cUserId: '',
    deviceId: 'D-1',
    obtainedAtMs: 1000,
  };
  assert.equal(store.saveCredentials(initial), true);

  let currentCreds = { ...initial };
  let version = 1;
  let clearCount = 0;
  const refreshOnce = () => {
    version += 1;
    currentCreds = { ...currentCreds, serviceToken: `svc-renewed-${version}` };
  };
  const native = {
    setSessionCredentials(creds) {
      currentCreds = { ...creds };
    },
    getSessionCredentials() {
      return currentCreds;
    },
    credentialsVersion() {
      return version;
    },
    async clearSession() {
      clearCount += 1;
      currentCreds = { ...currentCreds, serviceToken: '' };
    },
    async getPlayStatus() {
      refreshOnce();
      return { status: 1, volume: 30, positionSec: 12, durationSec: 180, positionReported: true };
    },
    async pause() {
      refreshOnce();
      return { ok: true, outcome: 'paused', positionSec: 12 };
    },
    async resume() {
      refreshOnce();
    },
    async stop() {
      refreshOnce();
    },
    async stopFast() {
      refreshOnce();
    },
    async setVolume() {
      refreshOnce();
    },
  };
  const runtime = new XiaomiRuntime({ native, store });
  assert.equal(runtime.authStatus().loggedIn, true);
  assert.equal(runtime.authStatus().hasPassToken, true);

  await runtime.getPlayStatus('dev-1');
  assert.equal(store.loadCredentials().serviceToken, currentCreds.serviceToken);
  await runtime.pause('dev-1');
  assert.equal(store.loadCredentials().serviceToken, currentCreds.serviceToken);
  await runtime.setVolume('dev-1', 40);
  assert.equal(store.loadCredentials().serviceToken, currentCreds.serviceToken);
  await runtime.resume('dev-1');
  assert.equal(store.loadCredentials().serviceToken, currentCreds.serviceToken);
  await runtime.stop('dev-1');
  assert.equal(store.loadCredentials().serviceToken, currentCreds.serviceToken);
  await runtime.stopFast('dev-1');
  assert.equal(store.loadCredentials().serviceToken, currentCreds.serviceToken);

  currentCreds = { ...currentCreds, passToken: '' };
  assert.equal(
    runtime.authStatus().hasPassToken,
    false,
    '原生凭据缺少 passToken 时 hasPassToken 应为 false',
  );
  assert.equal(clearCount, 0);
});

test('XiaomiRuntime 在 playUrl 返回对象携带 AUTH_EXPIRED 时登出清理存储且不复活凭据', async () => {
  const { store } = makeMemoryStore(true);
  const initial = {
    userId: '12345',
    serviceToken: 'svc-expired',
    ssecurity: 'sec-1',
    passToken: 'ptk-real',
    cUserId: '',
    deviceId: 'D-1',
    obtainedAtMs: 1000,
  };
  assert.equal(store.saveCredentials(initial), true);

  let currentCreds = { ...initial };
  let version = 1;
  let clearCount = 0;
  let authChanges = 0;
  const native = {
    setSessionCredentials(creds) {
      currentCreds = { ...creds };
    },
    getSessionCredentials() {
      return currentCreds;
    },
    credentialsVersion() {
      return version;
    },
    async clearSession() {
      clearCount += 1;
      currentCreds = { ...currentCreds, serviceToken: '' };
    },
    async playUrl() {
      // 模拟返回失效前原生刚完成一次续期回写版本号：失效后 finally 不得把它重新落盘。
      version += 1;
      currentCreds = { ...currentCreds, serviceToken: 'svc-mid-flight' };
      return { ok: false, method: 'url', error: 'AUTH_EXPIRED: serviceToken expired' };
    },
    async getPlayStatus() {
      throw new Error('AUTH_EXPIRED: serviceToken expired');
    },
  };
  const runtime = new XiaomiRuntime({
    native,
    store,
    onAuthChanged: () => {
      authChanges += 1;
    },
  });
  assert.equal(runtime.authStatus().loggedIn, true);

  await assert.rejects(
    () => runtime.playUrl('dev-1', 'https://cdn.example.com/a.mp3'),
    /小米登录态已失效/,
  );
  assert.equal(runtime.authStatus().loggedIn, false);
  assert.equal(store.loadCredentials(), null, '鉴权失效后必须清除本地持久化凭据');
  assert.equal(authChanges, 1);
  assert.equal(clearCount, 1, '应尽力清理原生会话');

  // 再次构造已登录态，验证抛异常路径同样清理本地持久化凭据。
  runtime.loggedIn = true;
  store.saveCredentials(initial);
  await assert.rejects(() => runtime.getPlayStatus('dev-1'), /小米登录态已失效/);
  assert.equal(runtime.authStatus().loggedIn, false);
  assert.equal(store.loadCredentials(), null);
});

test('MediaServer 起始偏移越过源长度时返回 416 空响应而非非法 Range', async (t) => {
  const data = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 251));
  const seenRanges = [];
  const upstream = http.createServer((req, res) => {
    const range = req.headers.range;
    seenRanges.push(String(range ?? '-'));
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(range ?? ''));
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
      if (start > end || start >= data.length) {
        res.writeHead(416);
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': data.length });
    res.end(data);
  });
  const origin = await listen(upstream);
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  await media.start(0);
  t.after(async () => {
    await media.stop();
    await closeServer(upstream);
  });

  for (const startOffset of [512, 999]) {
    const resource = media.registerResource(
      {
        source: { kind: 'http', url: `${origin}/song.mp3` },
        mime: 'audio/mpeg',
        length: data.length,
        startOffset,
      },
      'oob-session',
    );
    assert.ok(resource);
    for (const headers of [{}, { Range: 'bytes=0-' }]) {
      const res = await request(resource.url, { headers });
      assert.equal(res.status, 416);
      assert.equal(res.body.length, 0);
      assert.equal(res.headers['content-length'], '0');
    }
    const head = await request(resource.url, { method: 'HEAD' });
    assert.equal(head.status, 416);
  }
  assert.equal(seenRanges.includes('-'), false, '越界偏移不应再向源站拉取流');
});

test('XiaomiBackend 直链消费起始位置不残留到下一首中转；直链与中转 switchSource 均单次推流不抛错', async (t) => {
  let deliveryMode = 'auto';
  const { backend, playCalls, data, advance, sourceUrl } = await setupBackend(t, {
    getDeliveryMode: () => deliveryMode,
  });
  await backend.setTrackMeta({ durationMs: 180_000 });

  // 公网直链交接：起始位置在入口被消费，直链本身从流头起播。
  backend.prepareStartPosition(120);
  const publicA = 'https://cdn.example.com/direct-a.mp3';
  await backend.load(publicA);
  assert.equal(backend.deliveryKind, 'direct');
  assert.equal(playCalls.at(-1).url, publicA);

  // 切回局域网中转播放另一首：不得继承上一首残留的 120s 起点。
  deliveryMode = 'relay';
  await backend.load(sourceUrl);
  assert.equal(backend.deliveryKind, 'relay');
  assert.ok(
    backend.currentPositionSec() < 2,
    `中转新歌应从 0 起播，实际 ${backend.currentPositionSec()}`,
  );
  const proxyFetch = await request(playCalls.at(-1).url);
  assert.equal(proxyFetch.status, 200);
  assert.deepEqual(proxyFetch.body.subarray(0, 32), data.subarray(0, 32));

  // 中转播放中途 switchSource：直接按当前位置单次推偏移流，不先 0 起播再 seek 重推。
  advance(30_000);
  const beforeRelaySwitch = playCalls.length;
  const relaySwitch = await backend.switchSource(`${new URL(sourceUrl).origin}/relay-c.mp3`);
  assert.ok(relaySwitch);
  assert.equal(playCalls.length - beforeRelaySwitch, 1, '中转 switchSource 只推一次流');
  assert.ok(
    Math.abs(backend.streamOffsetSec - 30) < 2,
    `中转偏移应接近 30s，实际 ${backend.streamOffsetSec}`,
  );

  // 公网直链播放中途 switchSource：跳过 seek，不应抛错也不重推额外 URL。
  deliveryMode = 'direct';
  advance(45_000);
  const beforeDirectSwitch = playCalls.length;
  const directSwitch = await backend.switchSource('https://cdn.example.com/direct-d.mp3');
  assert.ok(directSwitch);
  assert.equal(backend.seekCapability, 'none');
  assert.equal(
    playCalls.length - beforeDirectSwitch,
    1,
    '直链 switchSource 只推一次原始 URL，不做二次 seek',
  );
  assert.equal(playCalls.at(-1).url, 'https://cdn.example.com/direct-d.mp3');
});

test('XiaomiBackend 外部停止保留当前进度基线；在途指令期间墙钟曲末不误触发 EOF', async (t) => {
  const first = await setupBackend(t);
  await first.backend.setTrackMeta({ durationMs: 180_000 });
  await first.backend.load(first.sourceUrl);
  // 先确认音箱已正常起播以清除 confirmPending，再进入外部停止流程。
  first.backend.observeStatus({
    status: 1,
    positionSec: 0.5,
    durationSec: 180,
    positionReported: true,
  });
  first.advance(20_000);

  // 连续 2 次上报 status=0 且远离曲尾 -> 外部停止，基线应更新为当前位置而非保留 0。
  first.backend.observeStatus({
    status: 0,
    positionSec: 20,
    durationSec: 180,
    positionReported: true,
  });
  first.advance(1_000);
  first.backend.observeStatus({
    status: 0,
    positionSec: 21,
    durationSec: 180,
    positionReported: true,
  });
  assert.equal(first.ended.length, 0);
  assert.ok(
    first.backend.currentPositionSec() > 18,
    `外部停止后进度基线应保留在当前位置，实际 ${first.backend.currentPositionSec()}`,
  );

  // 在途 seek/play 指令（pendingCommand !== 'none'）时即使墙钟越过曲末也不触发 EOF。
  const second = await setupBackend(t);
  await second.backend.setTrackMeta({ durationMs: 10_000 });
  await second.backend.load(second.sourceUrl);
  second.advance(20_000);
  second.backend.pendingCommand = 'seek';
  second.backend.observeStatus({
    status: 1,
    positionSec: 0,
    durationSec: 10,
    positionReported: false,
  });
  assert.equal(second.ended.length, 0, '指令在途期间不得触发墙钟曲末 EOF');

  second.backend.pendingCommand = 'none';
  second.backend.observeStatus({
    status: 1,
    positionSec: 0,
    durationSec: 10,
    positionReported: false,
  });
  assert.equal(second.ended.length, 1, '指令完成后墙钟越过曲末正常触发 EOF');
});
