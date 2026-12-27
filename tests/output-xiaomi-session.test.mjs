import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundleDir = mkdtempSync(join(tmpdir(), 'echo-output-xiaomi-'));
const outfile = join(bundleDir, 'bundle.mjs');

await build({
  stdin: {
    contents: `
      export { OutputHost } from ${JSON.stringify(join(root, 'src/main/outputs/outputHost.ts'))};
      export { MediaServer } from ${JSON.stringify(join(root, 'src/main/mediaTransport/mediaServer.ts'))};
      export { detectRemoteLoopRestart } from ${JSON.stringify(join(root, 'src/main/outputs/sessionLogic.ts'))};
    `,
    resolveDir: root,
    sourcefile: 'output-xiaomi-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  external: ['electron'],
});
const { OutputHost, MediaServer, detectRemoteLoopRestart } = await import(
  pathToFileURL(outfile).href
);

const data = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
let origin = '';
let upstreamServer;
before(async () => {
  upstreamServer = http.createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': data.length });
    if (req.method !== 'HEAD') res.end(data);
    else res.end();
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${upstreamServer.address().port}`;
});
after(async () => {
  upstreamServer.closeAllConnections();
  await new Promise((resolve) => upstreamServer.close(resolve));
  try {
    rmSync(bundleDir, { recursive: true, force: true });
  } catch {
    // 忽略临时目录清理失败。
  }
});

const DEVICES = [
  {
    deviceId: 'mi-spk-1',
    miotDid: 'did-1',
    name: '客厅小爱音箱',
    hardware: 'L05B',
    model: '小米小爱音箱 Play',
  },
  {
    deviceId: 'mi-spk-2',
    miotDid: 'did-2',
    name: '卧室触屏音箱',
    hardware: 'X08C',
    model: '小爱触屏音箱',
  },
];

async function harness(t, options = {}) {
  let deliveryMode = options.deliveryMode ?? 'auto';
  const player = [];
  const outputEvents = [];
  const local = {
    loads: 0,
    pauses: 0,
    plays: 0,
    loadedUrl: '',
    seeked: 0,
    beginSourceChange() {
      return 1;
    },
    async loadFile(url) {
      this.loads += 1;
      this.loadedUrl = url;
      return { seq: 7, duration: 180 };
    },
    async pause() {
      this.pauses += 1;
    },
    async play() {
      this.plays += 1;
    },
    async stop() {},
    async seek(time) {
      this.seeked = time;
    },
    async setVolume() {},
    getState() {
      return {
        playing: options.localPlaying ?? false,
        paused: !(options.localPlaying ?? false),
        volume: options.localVolume ?? 80,
        timePos: options.localTimePos ?? 0,
        duration: 180,
        path: options.localPath ?? '',
        trackSeq: 3,
      };
    },
  };
  const xiaomi = {
    available: true,
    playUrlCalls: [],
    pauseCalls: 0,
    resumeCalls: 0,
    stopCalls: 0,
    stopFastCalls: 0,
    volumeCalls: [],
    failStatus: false,
    playOk: true,
    pauseOutcome: 'paused',
    status: { status: 1, volume: 32, positionSec: 0, durationSec: 180, positionReported: false },
    async listDevices() {
      return options.listError ? Promise.reject(new Error(options.listError)) : DEVICES;
    },
    async playUrl(deviceId, url) {
      this.playUrlCalls.push({ deviceId, url });
      return this.playOk ? { ok: true, method: 'url' } : { ok: false, error: '音箱拒绝播放该地址' };
    },
    async pause() {
      this.pauseCalls += 1;
      return { ok: true, outcome: this.pauseOutcome };
    },
    async resume() {
      this.resumeCalls += 1;
    },
    async stop() {
      this.stopCalls += 1;
    },
    async stopFast() {
      this.stopFastCalls += 1;
    },
    async setVolume(_id, volume) {
      this.volumeCalls.push(volume);
    },
    async getPlayStatus() {
      if (this.failStatus) {
        throw new Error(typeof this.failStatus === 'string' ? this.failStatus : 'network down');
      }
      return this.status;
    },
  };
  const auth = { loggedIn: options.loggedIn ?? true, lastError: null };
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  let clock = 1_000_000;
  const host = new OutputHost({
    now: () => clock,
    local,
    xiaomi,
    xiaomiAuthStatus: () => ({
      available: true,
      loggedIn: auth.loggedIn,
      userId: auth.loggedIn ? '12345' : null,
      authMode: 'qr',
      hasPassToken: true,
      obtainedAt: 1,
      lockRemainingSec: 0,
      persistentStorage: true,
      lastError: auth.lastError ?? null,
    }),
    media,
    allowLoopbackRelay: true,
    xiaomiDeliveryMode: () => deliveryMode,
    schedule: options.schedule ?? (() => ({ cancel() {} })),
    emitPlayer: (event, ...args) => player.push([event, ...args]),
    emitOutput: (event) => outputEvents.push(event),
    log: () => {},
  });
  host.setEnabled(true);
  t.after(async () => {
    await host.shutdown();
    await media.stop();
  });
  return {
    host,
    local,
    xiaomi,
    auth,
    media,
    player,
    outputEvents,
    advance: (ms) => {
      clock += ms;
    },
    setDeliveryMode: (mode) => {
      deliveryMode = mode;
    },
  };
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
      );
      res.on('error', reject);
    });
  });
}

test('小米音箱作为第三类投放目标进入 targets，未登录时清空云端设备', async (t) => {
  const box = await harness(t);
  const targets = await box.host.refresh();
  const xiaomi = targets.filter((item) => item.protocol === 'xiaomi');
  assert.equal(xiaomi.length, 2);
  assert.equal(xiaomi[0].manufacturer, '小米');
  assert.match(xiaomi[0].note, /L05B/);
  assert.equal(box.host.sessionView().xiaomiAuth.loggedIn, true);
  assert.equal(box.host.searching, false);

  box.auth.loggedIn = false;
  await box.host.refreshXiaomiDevices();
  assert.equal(box.host.targets().filter((item) => item.protocol === 'xiaomi').length, 0);
});

test('连接小米音箱接管当前曲目并交接路由，切回本机恢复原始 URL 与位置', async (t) => {
  const sourceUrl = `${origin}/current.mp3`;
  const box = await harness(t, {
    localPlaying: true,
    localPath: sourceUrl,
    localTimePos: 20,
  });
  await box.host.refresh();

  const connected = await box.host.connect('mi-spk-1');
  assert.deepEqual(connected, { ok: true });
  assert.equal(box.host.ownsTransport, true);
  assert.equal(box.host.suppressLocalPlaybackEvents, true);
  assert.equal(box.host.snapshot().protocol, 'xiaomi');
  assert.equal(box.host.snapshot().targetId, 'mi-spk-1');
  assert.ok(box.local.pauses >= 1);
  assert.ok(box.xiaomi.playUrlCalls.length >= 1);
  const lastPlayUrl = box.xiaomi.playUrlCalls.at(-1).url;
  assert.ok(lastPlayUrl.startsWith('http://127.0.0.1:'), '推给音箱的是局域网中转 URL');

  await box.host.pause();
  assert.equal(box.xiaomi.pauseCalls, 1);
  assert.equal((await box.host.getState()).playing, false);

  await box.host.play();
  assert.equal(box.xiaomi.resumeCalls, 1);
  assert.equal((await box.host.getState()).playing, true);

  await box.host.setVolume(26);
  assert.equal(box.xiaomi.volumeCalls.at(-1), 26);

  await box.host.activateLocal('user');
  assert.equal(box.host.ownsTransport, false);
  assert.equal(box.host.snapshot().protocol, 'local');
  assert.ok(box.xiaomi.stopCalls >= 1);
  assert.equal(box.local.loadedUrl, sourceUrl);
  assert.equal(box.local.seeked, 20);
  assert.equal(box.local.plays, 1);
});

test('小米曲末轮询触发 EOF playback-end 与 stopFast，且只推进一次', async (t) => {
  const box = await harness(t);
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-1'), { ok: true });

  box.host.setTrackMeta({ durationMs: 20_000 });
  const loaded = await box.host.load(`${origin}/short.mp3`);
  assert.ok(loaded);
  assert.ok(loaded.seq > 0);

  box.xiaomi.status = {
    status: 1,
    volume: 32,
    positionSec: 0,
    durationSec: 20,
    positionReported: false,
  };
  box.advance(20_000);
  await box.host.pollOnce();

  const eofEvents = box.player.filter(
    ([name, reason]) => name === 'playback-end' && reason === 'eof',
  );
  assert.equal(eofEvents.length, 1);
  assert.equal(box.xiaomi.stopFastCalls, 1);
  assert.equal(box.host.snapshot().state, 'paused');

  box.advance(2_000);
  await box.host.pollOnce();
  assert.equal(
    box.player.filter(([name, reason]) => name === 'playback-end' && reason === 'eof').length,
    1,
  );
});

test('小米云端状态连续失败达到阈值后按断链暂停处理，不自动回本机播放', async (t) => {
  const box = await harness(t, { localPlaying: true });
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-1'), { ok: true });
  box.local.plays = 0;

  box.xiaomi.failStatus = true;
  await box.host.pollOnce();
  await box.host.pollOnce();
  assert.equal(box.outputEvents.filter((event) => event.type === 'session-ended').length, 0);
  await box.host.pollOnce();

  assert.equal(box.host.snapshot().state, 'paused');
  assert.equal(box.local.plays, 0);
  assert.ok(
    box.outputEvents.some(
      (event) => event.type === 'session-ended' && event.payload?.reason === 'device-offline',
    ),
  );
});

test('小米接管当前音源失败时回滚到本机播放并返回错误', async (t) => {
  const sourceUrl = `${origin}/rollback.mp3`;
  const box = await harness(t, {
    localPlaying: true,
    localPath: sourceUrl,
    localTimePos: 15,
  });
  await box.host.refresh();
  box.xiaomi.playOk = false;

  const result = await box.host.connect('mi-spk-1');
  assert.equal(result.ok, false);
  assert.match(result.error, /音箱拒绝播放/);
  assert.equal(box.host.ownsTransport, false);
  assert.equal(box.host.snapshot().protocol, 'local');
  // 本机只是暂停未卸载，回滚走原位 seek + play（与 DLNA 回滚口径一致）。
  assert.equal(box.local.seeked, 15);
  assert.equal(box.local.plays, 1);
});

test('小米交接优先使用预解析 MP3 且只推一次偏移流；本机 OGG 无预解析时跳过交接不推流', async (t) => {
  const box = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/local-source.ogg`,
    localTimePos: 20,
  });
  await box.host.refresh();

  const handoffUrl = `${origin}/resolved-mp3.mp3`;
  const connected = await box.host.connect('mi-spk-1', undefined, {
    url: handoffUrl,
    mime: 'audio/mpeg',
    durationMs: 180_000,
  });
  assert.deepEqual(connected, { ok: true });
  assert.equal(box.xiaomi.playUrlCalls.length, 1, '交接只下发一次流，不先 0 起播再 seek 重推');

  const pushedProxyUrl = box.xiaomi.playUrlCalls[0].url;
  const fetched = await new Promise((resolve, reject) => {
    http.get(pushedProxyUrl, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
      );
      res.on('error', reject);
    });
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers['content-type'], 'audio/mpeg');
  // 20s / 180s * 4096B = 455 字节偏移。
  const expectedOffset = Math.floor((20 / 180) * data.length);
  assert.equal(fetched.body.length, data.length - expectedOffset);
  assert.deepEqual(
    fetched.body.subarray(0, 32),
    data.subarray(expectedOffset, expectedOffset + 32),
  );

  // 切回本机再连接：本机当前路径是 .ogg 且未给预解析 MP3 时，不应把 .ogg 推给音箱。
  await box.host.activateLocal('user');
  box.xiaomi.playUrlCalls.length = 0;
  const box2 = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/local-source.ogg`,
    localTimePos: 10,
  });
  await box2.host.refresh();
  const result2 = await box2.host.connect('mi-spk-1');
  assert.equal(result2.ok, true);
  assert.equal(box2.host.snapshot().protocol, 'xiaomi');
  assert.equal(box2.xiaomi.playUrlCalls.length, 0);
});

test('小米播放期间 270ms 本地插值定时器平滑推进 time-update，暂停后停止推进且断连清理定时器', async (t) => {
  const intervals = [];
  const box = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/local-cur.mp3`,
    localTimePos: 30,
    schedule: (fn, ms) => {
      const handle = { fn, ms, cancelled: false };
      intervals.push(handle);
      return {
        cancel() {
          handle.cancelled = true;
        },
      };
    },
  });
  await box.host.refresh();
  assert.deepEqual(
    await box.host.connect('mi-spk-1', undefined, {
      url: `${origin}/pos-track.mp3`,
      mime: 'audio/mpeg',
      durationMs: 180_000,
    }),
    { ok: true },
  );
  // connect 完成后处于播放态（playBody 置 playing=true）。
  box.xiaomi.status = {
    status: 1,
    volume: 30,
    positionSec: 32,
    durationSec: 180,
    positionReported: true,
  };
  await box.host.pollOnce();

  const positionTimers = intervals.filter((item) => item.ms === 270 && !item.cancelled);
  assert.equal(positionTimers.length, 1, '应注册一个 270ms 位置补帧定时器');

  const beforeTicks = box.player.filter(([name]) => name === 'time-update').length;
  box.advance(300);
  positionTimers[0].fn();
  box.advance(300);
  positionTimers[0].fn();
  const ticks = box.player
    .filter(([name]) => name === 'time-update')
    .slice(beforeTicks)
    .map(([, payload]) => payload.time);
  assert.equal(ticks.length, 2, '不跑 2s 云端轮询也应独立发出平滑 time-update');
  assert.ok(ticks[1] > ticks[0] + 0.2 && ticks[0] > 32, `时间应随墙钟递增: ${ticks}`);

  // 暂停后本地补帧不再推进。
  await box.host.pause();
  const afterPauseCount = box.player.filter(([name]) => name === 'time-update').length;
  box.advance(500);
  positionTimers[0].fn();
  assert.equal(
    box.player.filter(([name]) => name === 'time-update').length,
    afterPauseCount,
    '暂停时补帧定时器不得再推进进度',
  );

  // 切回本机后位置定时器被取消回收。
  await box.host.activateLocal('user');
  assert.equal(positionTimers[0].cancelled, true, '离开小米会话应取消位置定时器');
});

test('空载连接小米后点播公网直链立即 publish seek=none，切中转模式后恢复 by-time 并同步诊断文案', async (t) => {
  const box = await harness(t, { deliveryMode: 'auto' });
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-2'), { ok: true });
  assert.equal(box.xiaomi.playUrlCalls.length, 0, '空载连接不应推流');

  box.outputEvents.length = 0;
  const loadedDirect = await box.host.load('https://cdn.example.com/public-a.mp3');
  assert.ok(loadedDirect);
  assert.equal(box.host.snapshot().capabilities.seek, 'none');
  assert.equal(box.host.snapshot().capabilities.relayed, false);
  const directEvents = box.outputEvents.filter((e) => e.type === 'session-changed');
  assert.ok(directEvents.length >= 1, 'loadBody 成功后必须 publish session-changed');
  assert.equal(directEvents.at(-1).payload.snapshot.capabilities.seek, 'none');
  assert.match(box.host.diagnostics, /公网直链/);

  // 改投递方式为局域网中转后再切歌：seek 能力立即恢复 by-time，无需等 2s 轮询。
  box.setDeliveryMode('relay');
  const loadedRelay = await box.host.load('https://cdn.example.com/public-b.mp3');
  assert.ok(loadedRelay);
  assert.equal(box.host.snapshot().capabilities.seek, 'by-time');
  const relayEvents = box.outputEvents.filter((e) => e.type === 'session-changed');
  assert.equal(relayEvents.at(-1).payload.snapshot.capabilities.seek, 'by-time');
  assert.match(box.host.diagnostics, /局域网中转/);
});

test('小米直链交接携带 120s 起点后切中转文件从 0 起播；暂停态连接推流后立即暂停待命', async (t) => {
  // 1) 直链交接 startPosition=120 后切中转文件：不得残留 120s 起点。
  const box = await harness(t, {
    localPlaying: true,
    localPath: 'https://cdn.example.com/handoff.mp3',
    localTimePos: 120,
    deliveryMode: 'auto',
  });
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-2'), { ok: true });
  assert.equal(box.xiaomi.playUrlCalls.at(-1).url, 'https://cdn.example.com/handoff.mp3');
  assert.equal(box.host.snapshot().capabilities.seek, 'none');

  box.setDeliveryMode('relay');
  box.host.setTrackMeta({ durationMs: 180_000, mime: 'audio/mpeg' });
  assert.ok(await box.host.load(`${origin}/next-local.mp3`));
  const relayUrl = box.xiaomi.playUrlCalls.at(-1).url;
  assert.ok(relayUrl.startsWith('http://127.0.0.1:'), '中转模式下发局域网代理 URL');
  const fetched = await httpGet(relayUrl);
  assert.equal(fetched.status, 200);
  assert.deepEqual(
    fetched.body.subarray(0, 32),
    data.subarray(0, 32),
    '中转新歌首字节必须对应源文件第 0 字节（起始位置未被上一首直链残留污染）',
  );
  assert.ok(box.host.position < 2);

  // 2) 本机暂停态连接：推流后立刻 pause，即使轮询时音箱短暂仍报 status=1 也不把 UI 翻回播放。
  const pausedBox = await harness(t, {
    localPlaying: false,
    localPath: `${origin}/paused-handoff.mp3`,
    localTimePos: 0,
  });
  await pausedBox.host.refresh();
  assert.deepEqual(await pausedBox.host.connect('mi-spk-2'), { ok: true });
  assert.equal(pausedBox.xiaomi.playUrlCalls.length, 1);
  assert.ok(pausedBox.xiaomi.pauseCalls >= 1, '暂停交接推流后必须立即下发 pause');
  assert.equal(pausedBox.host.playing, false);
  assert.equal(pausedBox.host.snapshot().state, 'paused');

  // 模拟音箱云端滞后一轮仍报播放中，随后报已暂停（status=2）。
  pausedBox.xiaomi.status = { ...pausedBox.xiaomi.status, status: 1 };
  await pausedBox.host.pollOnce();
  assert.equal(pausedBox.host.playing, false, '轮询不得把已暂停待命的 UI 翻成播放中');
  assert.equal(pausedBox.host.snapshot().state, 'paused');
  pausedBox.xiaomi.status = { ...pausedBox.xiaomi.status, status: 2 };
  await pausedBox.host.pollOnce();
  assert.equal(pausedBox.host.snapshot().state, 'paused');
});

test('音箱端暂停后再在音箱端恢复播放，宿主与播放器状态同步回到播放中', async (t) => {
  const box = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/ext-pause.mp3`,
    localTimePos: 0,
  });
  await box.host.refresh();
  assert.deepEqual(
    await box.host.connect('mi-spk-1', undefined, {
      url: `${origin}/ext-pause.mp3`,
      mime: 'audio/mpeg',
      durationMs: 180_000,
    }),
    { ok: true },
  );
  assert.equal(box.host.playing, true);

  // 起播确认并越过 2s 指令保护窗。
  box.advance(5_000);
  box.xiaomi.status = {
    status: 1,
    volume: 30,
    positionSec: 5,
    durationSec: 180,
    positionReported: true,
  };
  await box.host.pollOnce();
  assert.equal(box.host.playing, true);

  // 音箱端暂停（status=2）。
  box.advance(3_000);
  box.xiaomi.status = { ...box.xiaomi.status, status: 2, positionSec: 8 };
  await box.host.pollOnce();
  assert.equal(box.host.playing, false);
  assert.equal(box.host.snapshot().state, 'paused');

  // 音箱端恢复播放（status=1）：此前会卡在 PAUSED_PLAYBACK，修复后应同步回 playing。
  box.advance(10_000);
  box.xiaomi.status = { ...box.xiaomi.status, status: 1, positionSec: 15, positionReported: true };
  await box.host.pollOnce();
  assert.equal(box.host.playing, true);
  assert.equal(box.host.snapshot().state, 'playing');
  assert.ok(
    box.host.position >= 15 && box.host.position < 16,
    `恢复后进度应跟随音箱，实际 ${box.host.position}`,
  );
  const lastStateEvent = box.player.filter(([name]) => name === 'state-change').at(-1);
  assert.ok(
    lastStateEvent && lastStateEvent[1].playing === true,
    '应广播 playing=true 的 state-change',
  );
});

test('音箱端调节音量经轮询同步到会话快照；软件设音量带防滞后守卫并在守卫后恢复跟随', async (t) => {
  const box = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/vol-sync.mp3`,
  });
  await box.host.refresh();
  assert.deepEqual(
    await box.host.connect('mi-spk-1', undefined, {
      url: `${origin}/vol-sync.mp3`,
      mime: 'audio/mpeg',
      durationMs: 180_000,
    }),
    { ok: true },
  );

  // 越过连接初始音量守卫（VOLUME_GUARD_MS = 1000ms）。
  box.advance(2_000);
  box.xiaomi.status = { ...box.xiaomi.status, status: 1, volume: 32 };
  await box.host.pollOnce();
  assert.equal(box.host.snapshot().volume, 32);

  // 音箱端把音量从 32 调到 58：轮询应更新 deviceVolume 并推送带新音量的快照。
  box.advance(2_000);
  box.xiaomi.status = { ...box.xiaomi.status, volume: 58 };
  await box.host.pollOnce();
  assert.equal(box.host.deviceVolume, 58);
  assert.equal(box.host.snapshot().volume, 58);
  const published = box.outputEvents.filter((event) => event.type === 'session-changed').at(-1);
  assert.equal(published?.payload?.snapshot?.volume, 58);

  // 软件端设置音量为 75：立即更新 deviceVolume 并推送快照，守卫期内不被云端滞后旧值 58 打回。
  await box.host.setVolume(75);
  assert.equal(box.xiaomi.volumeCalls.at(-1), 75);
  assert.equal(box.host.deviceVolume, 75);
  assert.equal(box.host.snapshot().volume, 75);
  box.advance(2_000);
  await box.host.pollOnce();
  assert.equal(box.host.deviceVolume, 75, '守卫期内云端滞后旧音量不得覆盖软件刚设的值');

  // 守卫结束后音箱端又改成 62：恢复跟随音箱实际音量。
  box.advance(2_000);
  box.xiaomi.status = { ...box.xiaomi.status, volume: 62 };
  await box.host.pollOnce();
  assert.equal(box.host.deviceVolume, 62);
  assert.equal(box.host.snapshot().volume, 62);
});

test('非白名单小米机型允许本地 FLAC 交接，白名单 L05B 跳过 FLAC 且所有机型跳过 OGG', async (t) => {
  const flacBox = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/local-source.flac`,
    localTimePos: 10,
  });
  await flacBox.host.refresh();
  assert.deepEqual(await flacBox.host.connect('mi-spk-2'), { ok: true });
  assert.equal(flacBox.xiaomi.playUrlCalls.length, 1, '非白名单机型支持 FLAC 本地中转交接');

  const l05Box = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/local-source.flac`,
    localTimePos: 10,
  });
  await l05Box.host.refresh();
  assert.deepEqual(await l05Box.host.connect('mi-spk-1'), { ok: true });
  assert.equal(l05Box.xiaomi.playUrlCalls.length, 0, '白名单无 FLAC 机型仍跳过本地 FLAC 直推');
});

test('detectRemoteLoopRestart 兼容短音频（<10s）归零循环且不误伤正常进度推进', () => {
  const baseCtx = {
    durationSec: 6,
    pendingCommand: 'none',
    msSinceLoad: 20_000,
    msSinceSeek: Number.POSITIVE_INFINITY,
  };
  assert.equal(
    detectRemoteLoopRestart({ ...baseCtx, previousPositionSec: 5.5, positionSec: 0.2 }),
    true,
    '6 秒短音频播完回绕到 0.2s 应被识别为循环重启',
  );
  assert.equal(
    detectRemoteLoopRestart({ ...baseCtx, previousPositionSec: 2.0, positionSec: 3.2 }),
    false,
    '正常进度前进不得误判为循环',
  );
  assert.equal(
    detectRemoteLoopRestart({
      ...baseCtx,
      durationSec: 180,
      previousPositionSec: 179,
      positionSec: 0.5,
    }),
    true,
    '长音频既有判定口径保持有效',
  );
});

test('detectRemoteLoopRestart 短曲 10s~29s 结尾窗口不超过后半段，中段回跳不误判 EOF', () => {
  const baseCtx = {
    durationSec: 25,
    pendingCommand: 'none',
    msSinceLoad: 30_000,
    msSinceSeek: Number.POSITIVE_INFINITY,
  };
  // 旧公式在 duration=25 时 tailWindow=24.5，使 12s -> 2s 的中段位置回跳被误判成 EOF。
  assert.equal(
    detectRemoteLoopRestart({ ...baseCtx, previousPositionSec: 12, positionSec: 2 }),
    false,
    '25s 短曲第 12s 回跳到 2s 属于中段位置抖动，不得触发 EOF',
  );
  assert.equal(
    detectRemoteLoopRestart({ ...baseCtx, previousPositionSec: 6, positionSec: 0.2 }),
    false,
    '25s 短曲前段小跳不得触发 EOF',
  );
  assert.equal(
    detectRemoteLoopRestart({
      ...baseCtx,
      durationSec: 20,
      previousPositionSec: 8,
      positionSec: 2,
    }),
    false,
    '20s 短曲第 8s 回跳不在结尾窗口内，不得触发 EOF',
  );
  assert.equal(
    detectRemoteLoopRestart({
      ...baseCtx,
      durationSec: 20,
      previousPositionSec: 13,
      positionSec: 8,
    }),
    false,
    '20s 短曲位置回落幅度不足且未落回开头区间，不得触发 EOF',
  );
  assert.equal(
    detectRemoteLoopRestart({ ...baseCtx, previousPositionSec: 24, positionSec: 0.2 }),
    true,
    '短曲结尾贴近曲尾后大幅回落到开头仍应识别为循环 EOF',
  );
});

const flushRoute = async () => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

test('OutputHost.switchSource 小米公网直链中途换源单次推流且不触发禁用 seek', async (t) => {
  const box = await harness(t, { deliveryMode: 'auto' });
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-2'), { ok: true });
  assert.ok(await box.host.load('https://cdn.example.com/switch-a.mp3'));
  assert.equal(box.host.snapshot().capabilities.seek, 'none');

  // 模拟播放推进到 40s 后切音质/换源（公网直链不支持字节偏移 seek）。
  box.host.applyPlaybackState({ position: 40, playing: true });
  box.advance(40_000);
  const beforeCount = box.xiaomi.playUrlCalls.length;
  box.player.length = 0;
  const result = await box.host.switchSource('https://cdn.example.com/switch-b.mp3');

  assert.ok(Array.isArray(result), '直链 switchSource 不得失败返回 null');
  assert.equal(
    box.xiaomi.playUrlCalls.length - beforeCount,
    1,
    '直链换源只推一次流、无二次 seek 重推',
  );
  assert.equal(box.xiaomi.playUrlCalls.at(-1).url, 'https://cdn.example.com/switch-b.mp3');
  assert.equal(box.host.ownsTransport, true);
  assert.equal(box.host.link, 'up');
  assert.equal(box.host.snapshot().capabilities.seek, 'none');
  assert.ok(!box.player.some((event) => event[0] === 'error'), '换源过程不得抛出播放错误事件');
});

test('OutputHost.switchSource 小米局域网中转直接单次推带偏移流并恢复播放', async (t) => {
  const box = await harness(t, { deliveryMode: 'relay' });
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-2'), { ok: true });
  box.host.setTrackMeta({ durationMs: 180_000, mime: 'audio/mpeg' });
  assert.ok(await box.host.load(`${origin}/relay-switch-a.mp3`));

  // 推进到约 30s：中转 loadBody 应直接按偏移注册代理流，不再先 0 起播再 seek 重推两条流。
  box.advance(30_000);
  box.host.applyPlaybackState({ position: 30, playing: true });
  await box.host.pollOnce();
  box.host.applyPlaybackState({ position: 30, playing: true });

  const beforeCount = box.xiaomi.playUrlCalls.length;
  const result = await box.host.switchSource(`${origin}/relay-switch-b.mp3`);

  assert.ok(Array.isArray(result), '中转 switchSource 应成功返回');
  assert.equal(box.xiaomi.playUrlCalls.length - beforeCount, 1, '中转换源只下发一条偏移流');
  const relayUrl = box.xiaomi.playUrlCalls.at(-1).url;
  assert.ok(relayUrl.startsWith('http://127.0.0.1:'), '中转换源下发局域网代理 URL');
  const expectedOffset = Math.floor((30 / 180) * data.length);
  const fetched = await httpGet(relayUrl);
  assert.equal(fetched.status, 200);
  assert.deepEqual(
    fetched.body.subarray(0, 16),
    data.subarray(expectedOffset, expectedOffset + 16),
    '中转换源首段字节应直接对应约 30s 偏移处',
  );
  assert.ok(
    Math.abs(box.host.position - 30) < 2,
    `换源后进度应保持在约 30s，实际 ${box.host.position}`,
  );
  assert.equal(box.host.playing, true, '换源前在播放则换源后继续播放');
});

test('小米投放中 notifyAuthChanged 登录失效立即断链并提示登录失效而非设备离线', async (t) => {
  const box = await harness(t, { localPlaying: true, localPath: `${origin}/keep.mp3` });
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-2'), { ok: true });
  assert.equal(box.host.link, 'up');
  box.local.plays = 0;
  box.outputEvents.length = 0;

  box.auth.loggedIn = false;
  box.auth.lastError = '小米登录态已失效，请重新扫码登录';
  box.host.notifyXiaomiAuthChanged();
  await flushRoute();

  const ended = box.outputEvents.filter((event) => event.type === 'session-ended');
  assert.equal(ended.length, 1, '登录失效应立即断链一次，无需等待 3 次轮询超时');
  assert.equal(ended[0].payload.reason, 'auth-expired');
  assert.match(ended[0].payload.message, /登录.*失效/);
  assert.match(box.host.diagnostics, /登录.*失效/);
  assert.equal(box.host.link, 'lost');
  assert.equal(box.host.snapshot().state, 'paused');
  assert.equal(box.local.plays, 0, '断链不自动改回本机外放');
  assert.equal(box.host.targets().filter((item) => item.protocol === 'xiaomi').length, 0);
});

test('小米轮询直接抛登录态失效错误时首次失败即按 auth-expired 断链', async (t) => {
  const box = await harness(t);
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-2'), { ok: true });
  box.outputEvents.length = 0;

  box.xiaomi.failStatus = 'AUTH_EXPIRED: serviceToken expired';
  await box.host.pollOnce();
  await flushRoute();

  const ended = box.outputEvents.filter((event) => event.type === 'session-ended');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].payload.reason, 'auth-expired');
  assert.match(box.host.diagnostics, /登录已失效|登录态已失效/);
  assert.equal(box.host.link, 'lost');
});

test('小米切换设备后旧 backend 的异步回调不能污染新会话', async (t) => {
  const box = await harness(t);
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-1'), { ok: true });
  const oldBackend = box.host.backend;
  assert.ok(oldBackend);

  assert.deepEqual(await box.host.connect('mi-spk-2'), { ok: true });
  box.host.applyPlaybackState({ activeToken: 'token-of-new-session' });
  const diagnosticsBefore = box.host.diagnostics;
  box.player.length = 0;

  oldBackend.deps.onPlaybackError?.('旧小米设备迟到的播放失败');
  oldBackend.deps.onActiveTokenChange?.('stale-token-from-old-device');

  assert.equal(box.host.diagnostics, diagnosticsBefore, '旧 backend 错误不得覆盖新会话诊断文案');
  assert.equal(
    box.host.activeToken,
    'token-of-new-session',
    '旧 backend token 回调不得覆盖新会话 token',
  );
  assert.ok(
    !box.player.some((event) => event[0] === 'error'),
    '旧 backend 错误不得向渲染层发播放错误',
  );
});
