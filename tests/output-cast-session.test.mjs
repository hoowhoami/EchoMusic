import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundleDir = mkdtempSync(join(tmpdir(), 'echo-output-bundle-'));
const outfile = join(bundleDir, 'bundle.mjs');
await build({
  stdin: {
    contents: `
      export { OutputHost } from ${JSON.stringify(join(root, 'src/main/outputs/outputHost.ts'))};
      export { decideMediaDelivery } from ${JSON.stringify(join(root, 'src/main/mediaTransport/delivery.ts'))};
      export { CommandGate } from ${JSON.stringify(join(root, 'src/main/outputs/commandGate.ts'))};
      export { endpointAllowed } from ${JSON.stringify(join(root, 'src/main/mediaTransport/upnpClient.ts'))};
      export { MediaServer } from ${JSON.stringify(join(root, 'src/main/mediaTransport/mediaServer.ts'))};
    `,
    resolveDir: root,
    sourcefile: 'output-cast-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  external: ['electron'],
});
const { OutputHost, decideMediaDelivery, CommandGate, endpointAllowed, MediaServer } = await import(
  pathToFileURL(outfile).href
);

const tick = () => new Promise((resolve) => setImmediate(resolve));

const LOCATION = 'http://192.0.2.10/description.xml';
const SERVICES = [
  {
    serviceId: 'urn:upnp-org:serviceId:AVTransport',
    serviceType: 'urn:schemas-upnp-org:service:AVTransport:1',
    controlUrl: 'http://192.0.2.10/av',
    eventSubUrl: '',
  },
  {
    serviceId: 'urn:upnp-org:serviceId:RenderingControl',
    serviceType: 'urn:schemas-upnp-org:service:RenderingControl:1',
    controlUrl: 'http://192.0.2.10/rc',
    eventSubUrl: '',
  },
  {
    serviceId: 'urn:upnp-org:serviceId:ConnectionManager',
    serviceType: 'urn:schemas-upnp-org:service:ConnectionManager:1',
    controlUrl: 'http://192.0.2.10/cm',
    eventSubUrl: '',
  },
];

function harness(options = {}) {
  const calls = [];
  const player = [];
  const output = [];
  const logs = [];
  const local = {
    plays: 0,
    loads: 0,
    pauses: 0,
    beginSourceChange() {
      return 1;
    },
    async loadFile(url) {
      local.loads += 1;
      local.loaded = url;
      return { seq: 7, duration: 120 };
    },
    async pause() {
      local.pauses += 1;
    },
    async play() {
      local.plays += 1;
    },
    async stop() {},
    async seek(time) {
      local.seeked = time;
    },
    async setVolume() {},
    async setAirplayTap(port, enabled) {
      local.airplayTap = { port, enabled };
    },
    async setAirplayEpoch(epoch) {
      local.airplayEpoch = epoch;
    },
    getState() {
      return {
        playing: options.localPlaying ?? false,
        paused: !(options.localPlaying ?? false),
        volume: options.localVolume ?? 80,
        timePos: options.localTimePos ?? 0,
        duration: options.localDuration ?? 0,
        path: options.localPath ?? '',
        trackSeq: options.localTrackSeq ?? 0,
      };
    },
  };
  const transport = {
    state: 'PLAYING',
    rel: '00:00:01',
    dur: '00:02:00',
    uri: 'https://cdn.example/song.mp3',
  };
  let gate = null;
  const native = {
    async loadDevice(url) {
      return {
        descriptionUrl: url,
        deviceType: 'urn:schemas-upnp-org:device:MediaRenderer:1',
        friendlyName: 'Speaker',
        services: SERVICES,
      };
    },
    async action(_url, serviceId, name, args) {
      calls.push({ serviceId, name, args });
      if (gate && name === 'SetAVTransportURI') return gate;
      if (name === 'GetProtocolInfo') return { Sink: 'http-get:*:audio/mpeg:*' };
      if (name === 'GetVolume') return { CurrentVolume: '20' };
      if (name === 'GetTransportInfo') return { CurrentTransportState: transport.state };
      if (name === 'GetPositionInfo') {
        return { RelTime: transport.rel, TrackDuration: transport.dur, TrackURI: transport.uri };
      }
      return {};
    },
    async clearDeviceCache() {},
  };
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  let currentNow = 1_000;
  const host = new OutputHost({
    now: () => currentNow,
    local,
    native: options.native ?? native,
    airplay: options.airplay,
    media,
    allowLoopbackRelay: true,
    localNetworkIdentity: options.localNetworkIdentity,
    schedule: () => ({ cancel() {} }),
    emitPlayer: (event, ...args) => player.push([event, ...args]),
    emitOutput: (event) => output.push(event),
    log: (level, message) => logs.push([level, message]),
    runAirplayDiagnostics: options.runAirplayDiagnostics,
    gena: options.gena,
    subscribe: options.subscribe,
    unsubscribe: options.unsubscribe,
    renew: options.renew,
  });
  host.noteDlnaDevices([{ usn: 'uuid:renderer-1', location: LOCATION, server: 'Speaker' }]);
  return {
    host,
    calls,
    player,
    output,
    logs,
    local,
    transport,
    media,
    advanceNow(ms) {
      currentNow += ms;
    },
    holdUri() {
      let release;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      gate = pending.then(() => ({}));
      return () => release({});
    },
  };
}

test('delivery keeps direct URLs direct and relays private, signed, or local sources', () => {
  assert.equal(decideMediaDelivery({ url: 'https://cdn.example/song.mp3' }).mode, 'direct');
  assert.equal(
    decideMediaDelivery({ url: 'https://cdn.example/song.mp3?token=abc' }).mode,
    'relay',
  );
  assert.equal(decideMediaDelivery({ url: 'http://127.0.0.1:9/song.mp3' }).mode, 'relay');
  assert.equal(
    decideMediaDelivery({
      url: 'https://cdn.example/song.mp3',
      headers: { Authorization: 'Bearer secret' },
    }).mode,
    'relay',
  );
  assert.equal(decideMediaDelivery({ url: '/tmp/song.flac' }).mode, 'relay');
  const rejected = decideMediaDelivery({
    url: 'https://cdn.example/song.flac',
    sinkProtocolInfo: 'http-get:*:audio/mpeg:*',
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /不支持当前格式/);
  assert.equal(
    decideMediaDelivery({ url: 'https://cdn.example/song.bin', sinkProtocolInfo: 'audio/mpeg' }).ok,
    true,
  );
});

test('command gate drops a load superseded before it finishes', async () => {
  const gate = new CommandGate();
  const first = gate.bump();
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const running = gate.run(async (generation) => {
    await pending;
    if (generation !== gate.current) return null;
    return generation;
  });
  assert.equal(first, 1);
  gate.bump();
  release();
  assert.equal(await running, null);
});

test('device endpoints cannot leave the description host', () => {
  assert.equal(endpointAllowed('http://192.0.2.10/av', '192.0.2.10'), true);
  assert.equal(endpointAllowed('http://user:pass@192.0.2.10/av', '192.0.2.10'), false);
  assert.equal(endpointAllowed('http://evil.test/av', '192.0.2.10'), false);
  assert.equal(endpointAllowed('file:///tmp/song.mp3', '192.0.2.10'), false);
});

test('DLNA relays a local file and passes the token URL, not the filesystem path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echo-cast-'));
  const file = join(dir, 'song.mp3');
  writeFileSync(file, Buffer.alloc(32));
  const { host, calls, media } = harness();
  try {
    assert.deepEqual(await host.connect('uuid:renderer-1'), { ok: true });
    const requestId = host.beginSourceChange();
    const loaded = await host.load(`file://${file}`, requestId);
    assert.ok(loaded?.seq > 0);
    const uri = calls.filter((call) => call.name === 'SetAVTransportURI').at(-1).args.CurrentURI;
    assert.match(uri, /^http:\/\/127\.0\.0\.1:\d+\/res\/[a-f0-9]+$/);
    assert.doesNotMatch(uri, /song\.mp3/);
  } finally {
    await media.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DLNA direct delivery keeps the original URL and rejects an unsupported type', async () => {
  const { host, calls, media } = harness();
  try {
    await host.connect('uuid:renderer-1');
    const requestId = host.beginSourceChange();
    await host.load('https://cdn.example/song.mp3', requestId);
    const direct = calls.filter((call) => call.name === 'SetAVTransportURI').at(-1);
    assert.equal(direct.args.CurrentURI, 'https://cdn.example/song.mp3');
    assert.equal(direct.serviceId, 'urn:upnp-org:serviceId:AVTransport');
    const next = host.beginSourceChange();
    await assert.rejects(host.load('https://cdn.example/song.flac', next), /不支持当前格式/);
    assert.equal(calls.filter((call) => call.name === 'SetAVTransportURI').length, 1);
  } finally {
    await media.stop();
  }
});

test('DLNA connect hands off the current local track', async () => {
  const { host, calls, local, player, transport, media } = harness({
    localPath: 'https://cdn.example/song.mp3',
    localPlaying: true,
    localTimePos: 12,
    localDuration: 120,
    localTrackSeq: 9,
  });
  try {
    assert.deepEqual(await host.connect('uuid:renderer-1'), { ok: true });
    const actions = calls.map((call) => call.name);
    assert.ok(actions.includes('SetAVTransportURI'));
    assert.ok(actions.includes('SetPlayMode'));
    assert.ok(actions.includes('Seek'));
    assert.ok(actions.includes('Play'));
    assert.ok(actions.indexOf('SetAVTransportURI') < actions.indexOf('Play'));
    assert.equal(
      calls.find((call) => call.name === 'SetAVTransportURI').args.CurrentURI,
      'https://cdn.example/song.mp3',
    );
    assert.equal(calls.find((call) => call.name === 'SetPlayMode').args.NewPlayMode, 'NORMAL');
    assert.equal(calls.find((call) => call.name === 'Seek').args.Target, '00:00:12');
    const timeUpdate = player.find((event) => event[0] === 'time-update');
    assert.equal(timeUpdate[1].trackSeq, 9);
    transport.rel = '00:00:42';
    await host.pollOnce();
    const latestTimeUpdate = player.filter((event) => event[0] === 'time-update').at(-1);
    assert.equal(latestTimeUpdate[1].time, 42);
    assert.equal(latestTimeUpdate[1].trackSeq, 9);
    assert.equal(local.pauses, 1);
    assert.equal(local.plays, 0);
  } finally {
    await media.stop();
  }
});

test('DLNA connect restores local playback when the current track is unsupported', async () => {
  const { host, calls, local, player, media } = harness({
    localPath: 'https://cdn.example/song.flac',
    localPlaying: true,
    localTimePos: 12,
    localDuration: 120,
  });
  try {
    const result = await host.connect('uuid:renderer-1');
    assert.equal(result.ok, false);
    assert.match(result.error, /不支持当前格式/);
    assert.equal(host.snapshot().protocol, 'local');
    assert.equal(host.ownsTransport, false);
    assert.equal(local.pauses, 1);
    assert.equal(local.seeked, 12);
    assert.equal(local.plays, 1);
    assert.equal(
      calls.some((call) => call.name === 'SetAVTransportURI'),
      false,
    );
    assert.equal(
      player.some(([event]) => event === 'error'),
      false,
    );
  } finally {
    await media.stop();
  }
});

test('DLNA list title does not expose raw SSDP server header', async () => {
  const { host, media } = harness();
  try {
    host.noteDlnaDevices([
      {
        usn: 'uuid:smartshare-1',
        location: LOCATION,
        server: 'Linux/4.19.116+, UPnP/1.0, SmartShare device/1.0',
      },
    ]);
    assert.equal(
      host.targets().find((target) => target.targetId === 'uuid:smartshare-1')?.displayName,
      'SmartShare',
    );
    await host.connect('uuid:smartshare-1');
    assert.equal(
      host.targets().find((target) => target.targetId === 'uuid:smartshare-1')?.displayName,
      'Speaker',
    );
  } finally {
    await media.stop();
  }
});

test('DLNA discovery logs stable device identity fields', async () => {
  const { host, logs, media } = harness();
  try {
    host.noteDlnaDevices([
      {
        usn: 'uuid:smartshare-1',
        location: 'http://192.0.2.31:8200/root.xml',
        server: 'Linux/4.19.116+, UPnP/1.0, SmartShare device/1.0',
        st: 'urn:schemas-upnp-org:device:MediaRenderer:1',
        interface: '192.0.2.31',
        maxAgeSec: 1800,
      },
    ]);
    const line = logs.find(
      ([level, message]) =>
        level === 'info' &&
        message.includes('DLNA 发现设备') &&
        message.includes('uuid:smartshare-1'),
    )?.[1];
    assert.ok(line);
    assert.match(line, /SmartShare/);
    assert.match(line, /location=http:\/\/192\.0\.2\.31:8200\/root\.xml/);
    assert.match(line, /server=Linux\/4\.19\.116\+, UPnP\/1\.0, SmartShare device\/1\.0/);
    assert.match(line, /st=urn:schemas-upnp-org:device:MediaRenderer:1/);
    assert.match(line, /from=192\.0\.2\.31/);
  } finally {
    await media.stop();
  }
});

test('DLNA targets expose a stable note for same-name devices', async () => {
  const { host, media } = harness();
  try {
    host.noteDlnaDevices([
      {
        usn: 'uuid:gateway-a',
        location: 'http://192.168.1.1:52869/description.xml',
        server: 'Linux, UPnP/1.0',
        name: '天翼网关',
        manufacturer: 'CT',
        modelName: 'Gateway',
        modelNumber: 'A',
        serialNumber: 'SN-001',
      },
      {
        usn: 'uuid:gateway-b',
        location: 'http://192.168.1.100:52869/description.xml',
        server: 'Linux, UPnP/1.0',
        name: '天翼网关',
      },
    ]);
    const first = host.targets().find((target) => target.targetId === 'uuid:gateway-a');
    const second = host.targets().find((target) => target.targetId === 'uuid:gateway-b');
    assert.equal(first?.displayName, '天翼网关');
    // 副标题只显示主机名：端口对识别设备没有帮助，还会在窄面板里挤掉设备名。
    assert.match(first?.note ?? '', /CT · Gateway · A · SN-001 · 192\.168\.1\.1$/);
    assert.doesNotMatch(first?.note ?? '', /52869/);
    assert.equal(second?.displayName, '天翼网关');
    assert.match(second?.note ?? '', /192\.168\.1\.100$/);
    assert.doesNotMatch(second?.note ?? '', /52869/);
  } finally {
    await media.stop();
  }
});

test('natural STOPPED emits one EOF and a user stop or external URI does not', async () => {
  const { host, player, transport, media, advanceNow } = harness();
  try {
    await host.connect('uuid:renderer-1');
    await host.setTrackMeta({ durationMs: 120_000 });
    const requestId = host.beginSourceChange();
    await host.load('https://cdn.example/song.mp3', requestId);
    transport.state = 'PLAYING';
    transport.rel = '00:01:58';
    await host.pollOnce();
    advanceNow(3_000);
    transport.state = 'STOPPED';
    transport.rel = '00:02:00';
    transport.uri = 'https://cdn.example/song.mp3';
    await host.pollOnce();
    await host.pollOnce();
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 1);
    assert.equal(player.find((event) => event[0] === 'playback-end')[1], 'eof');

    const stopped = harness();
    await stopped.host.connect('uuid:renderer-1');
    const stopRequest = stopped.host.beginSourceChange();
    await stopped.host.load('https://cdn.example/song.mp3', stopRequest);
    await stopped.host.stop();
    stopped.transport.state = 'STOPPED';
    stopped.transport.rel = '00:02:00';
    stopped.transport.uri = 'https://cdn.example/song.mp3';
    // 用户 Stop 后设备停在 STOPPED 曲尾（位置未清零），连续多次轮询都不得误报 EOF。
    await stopped.host.pollOnce();
    await stopped.host.pollOnce();
    assert.equal(stopped.player.filter((event) => event[0] === 'playback-end').length, 0);
    await stopped.media.stop();

    const taken = harness();
    await taken.host.connect('uuid:renderer-1');
    const takenRequest = taken.host.beginSourceChange();
    await taken.host.load('https://cdn.example/song.mp3', takenRequest);
    taken.transport.state = 'PLAYING';
    taken.transport.rel = '00:01:58';
    await taken.host.pollOnce();
    taken.advanceNow(3_000);
    taken.transport.state = 'STOPPED';
    taken.transport.rel = '00:02:00';
    taken.transport.uri = 'http://other.example/song.mp3';
    await taken.host.pollOnce();
    assert.equal(taken.player.filter((event) => event[0] === 'playback-end').length, 0);
    assert.match(taken.host.diagnosticMessage, /接管/);
    // 即使曾提示接管，用户手动点播放仍能解除接管并下发 Play 恢复，不会卡死。
    await taken.host.play();
    assert.ok(taken.calls.some((call) => call.name === 'Play'));
    await taken.media.stop();
  } finally {
    await media.stop();
  }
});

test('DLNA renderer that loops in PLAYING without STOPPED still advances once on position rewind', async () => {
  const { host, player, transport, local, advanceNow, media } = harness();
  try {
    await host.connect('uuid:renderer-1');
    await host.setTrackMeta({ durationMs: 120_000 });
    const requestId = host.beginSourceChange();
    await host.load('https://cdn.example/song.mp3', requestId);

    // 模拟小爱音箱 S12 固件：底层 list_loop 单首循环，TransportState 一直是 PLAYING，永不 STOPPED。
    transport.state = 'PLAYING';
    transport.dur = '00:02:00';
    transport.uri = 'https://cdn.example/song.mp3';
    advanceNow(20_000);
    transport.rel = '00:01:50';
    await host.pollOnce();
    advanceNow(6_000);
    transport.rel = '00:01:56';
    await host.pollOnce();
    // 尚未重播时不得提前截断歌曲结尾。
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 0);

    // 越过曲尾后设备自行从头重播，位置回落到开头且时长上报一度归零。
    advanceNow(5_000);
    transport.rel = '00:00:02';
    transport.dur = '00:00:00';
    await host.pollOnce();
    const ended = player.filter((event) => event[0] === 'playback-end');
    assert.equal(ended.length, 1);
    assert.equal(ended[0][1], 'eof');
    assert.equal(local.plays, 0);

    // 重播后的后续播放中位置继续推进，不得重复触发 EOF。
    advanceNow(2_000);
    transport.dur = '00:02:00';
    transport.rel = '00:00:04';
    await host.pollOnce();
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 1);
  } finally {
    await media.stop();
  }
});

test('DLNA position rewind guard ignores user seeks and non-tail position changes', async () => {
  const { host, player, transport, advanceNow, media } = harness();
  try {
    await host.connect('uuid:renderer-1');
    await host.setTrackMeta({ durationMs: 120_000 });
    const requestId = host.beginSourceChange();
    await host.load('https://cdn.example/song.mp3', requestId);

    transport.state = 'PLAYING';
    transport.dur = '00:02:00';
    transport.uri = 'https://cdn.example/song.mp3';

    // load 后 10 秒保护期内的位置跳变（旧轮询残留）不触发 EOF。
    transport.rel = '00:01:58';
    await host.pollOnce();
    advanceNow(4_000);
    transport.rel = '00:00:01';
    await host.pollOnce();
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 0);

    // 正常播放中的小幅位置抖动（不在曲尾回绕窗口）不触发 EOF。
    advanceNow(20_000);
    transport.rel = '00:01:00';
    await host.pollOnce();
    advanceNow(2_000);
    transport.rel = '00:00:55';
    await host.pollOnce();
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 0);

    // 用户在曲尾附近手动 seek 回开头，seek 保护期内不误判为自然结束。
    advanceNow(30_000);
    transport.rel = '00:01:58';
    await host.pollOnce();
    await host.seek(2);
    advanceNow(3_000);
    transport.rel = '00:00:02';
    await host.pollOnce();
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 0);

    // 跳过 seek 保护期后正常播放到曲尾并自行重播，仍能识别 EOF。
    advanceNow(20_000);
    transport.rel = '00:00:20';
    await host.pollOnce();
    advanceNow(80_000);
    transport.rel = '00:01:40';
    await host.pollOnce();
    advanceNow(15_000);
    transport.rel = '00:01:57';
    await host.pollOnce();
    advanceNow(3_000);
    transport.rel = '00:00:00';
    await host.pollOnce();
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 1);
  } finally {
    await media.stop();
  }
});

test('a superseded load does not publish the old track', async () => {
  const box = harness();
  const release = box.holdUri();
  try {
    await box.host.connect('uuid:renderer-1');
    const requestId = box.host.beginSourceChange();
    const loading = box.host.load('https://cdn.example/song.mp3', requestId);
    box.host.beginSourceChange();
    release();
    assert.equal(await loading, null);
    assert.equal(box.player.filter((event) => event[0] === 'playback-end').length, 0);
  } finally {
    await box.media.stop();
  }
});

test('device loss pauses without EOF and without starting local playback', async () => {
  const box = harness();
  const original = box.calls;
  try {
    await box.host.connect('uuid:renderer-1');
    const requestId = box.host.beginSourceChange();
    await box.host.load('https://cdn.example/song.mp3', requestId);
    box.host['deps'].native.action = async () => {
      throw new Error('timed out');
    };
    await box.host.pollOnce();
    await box.host.pollOnce();
    await box.host.pollOnce();
    assert.equal(box.local.plays, 0);
    assert.equal(box.player.filter((event) => event[0] === 'playback-end').length, 0);
    assert.equal(
      box.player.some((event) => event[0] === 'state-change' && event[1].paused),
      true,
    );
    await assert.rejects(box.host.play(), /已暂停/);
    assert.equal(original.length > 0, true);
  } finally {
    await box.media.stop();
  }
});

test('entering a device does not stamp the local volume onto it', async () => {
  const box = harness({ localVolume: 80 });
  try {
    await box.host.connect('uuid:renderer-1');
    await box.host.setVolume(80);
    assert.equal(
      box.calls.some((call) => call.name === 'SetVolume'),
      false,
    );
    await box.host.setVolume(15);
    assert.equal(
      box.calls.filter((call) => call.name === 'SetVolume').at(-1).args.DesiredVolume,
      '15',
    );
  } finally {
    await box.media.stop();
  }
});

test('explicit return to local resumes from the last position and an unavailable AirPlay target is not success', async () => {
  const box = harness();
  try {
    await box.host.connect('uuid:renderer-1');
    const requestId = box.host.beginSourceChange();
    await box.host.load('https://cdn.example/song.mp3', requestId);
    await box.host.play();
    await box.host.activateLocal('user');
    assert.equal(box.local.loads, 1);
    assert.equal(box.local.loaded, 'https://cdn.example/song.mp3');
    assert.equal(box.local.plays, 1);
    box.host.noteAirplayDevices([{ id: 'aa:bb:cc:dd:ee:ff', name: 'Room', needsPin: false }]);
    const missing = await box.host.connect('aa:bb:cc:dd:ee:ff');
    assert.equal(missing.ok, false);
    assert.match(missing.error, /尚未构建/);
  } finally {
    await box.media.stop();
  }
});

test('local AirPlay receiver is hidden from discovered targets', async () => {
  const box = harness({
    localNetworkIdentity: () => ({
      addresses: ['192.0.2.44', 'fe80::abcd'],
      macs: ['aa:bb:cc:dd:ee:ff'],
    }),
  });
  try {
    box.host.noteAirplayDevices([
      {
        id: 'aa:bb:cc:dd:ee:ff',
        name: 'This Mac',
        model: 'MacBookPro',
        addresses: ['192.0.2.44'],
        needsPin: false,
      },
      {
        id: '11:22:33:44:55:66',
        name: 'Living Room',
        model: 'AppleTV',
        addresses: ['192.0.2.55'],
        needsPin: false,
      },
    ]);
    const airplayTargets = box.host.targets().filter((target) => target.protocol === 'airplay');
    assert.deepEqual(
      airplayTargets.map((target) => target.displayName),
      ['Living Room'],
    );
    assert.equal(
      box.logs.some(([level, message]) => level === 'info' && message.includes('忽略本机 AirPlay')),
      true,
    );
  } finally {
    await box.media.stop();
  }
});

test('AirPlay target note distinguishes same-name devices', async () => {
  const box = harness({
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
  });
  try {
    box.host.noteAirplayDevices([
      {
        id: '11:22:33:44:55:66',
        name: 'MacBook Pro',
        model: 'MacBookPro18,1',
        addresses: ['fe80::1', '192.0.2.55'],
        needsPin: false,
      },
      {
        id: '22:33:44:55:66:77',
        name: 'MacBook Pro',
        model: 'MacBookPro17,1',
        addresses: ['192.0.2.56'],
        needsPin: true,
      },
    ]);
    const airplayTargets = box.host.targets().filter((target) => target.protocol === 'airplay');
    assert.deepEqual(
      airplayTargets.map((target) => target.displayName),
      ['MacBook Pro', 'MacBook Pro'],
    );
    assert.deepEqual(
      airplayTargets.map((target) => target.note),
      ['MacBookPro18,1 · 192.0.2.55', '需要 PIN · MacBookPro17,1 · 192.0.2.56'],
    );
  } finally {
    await box.media.stop();
  }
});

test('RAOP-only AirPlay targets are visible and connectable', async () => {
  let connectCalls = 0;
  const box = harness({
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
    airplay: {
      available: true,
      async discover() {
        return [];
      },
      async connect() {
        connectCalls += 1;
        return { ok: true, pcmPort: 49152, format: 'ALAC 44100 Hz 16-bit stereo' };
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 1;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 1;
      },
      status() {
        return { connected: false, delaySec: 0, format: '', inputBits: 16 };
      },
    },
  });
  try {
    box.host.noteAirplayDevices([
      {
        id: '33:44:55:66:77:88',
        name: 'XiaoAi Speaker',
        model: 'RAOP',
        addresses: ['192.0.2.88'],
        needsPin: false,
        supportsAirplay2: false,
        supportsRaop: true,
      },
    ]);
    const target = box.host
      .targets()
      .find((item) => item.protocol === 'airplay' && item.targetId === '33:44:55:66:77:88');
    assert.equal(target?.connection.available, true);
    assert.match(target?.note ?? '', /AirPlay 1/);
    const result = await box.host.connect('33:44:55:66:77:88');
    assert.equal(result.ok, true);
    assert.equal(connectCalls, 1);
  } finally {
    await box.media.stop();
  }
});

test('explicit DLNA removal clears the last visible remote target', async () => {
  const box = harness();
  try {
    assert.equal(
      box.host.targets().some((target) => target.protocol === 'dlna'),
      true,
    );
    box.host.removeDlnaDevice('uuid:renderer-1');
    assert.equal(
      box.host.targets().some((target) => target.protocol === 'dlna'),
      false,
    );
  } finally {
    await box.media.stop();
  }
});

test('AirPlay connection failure is logged for diagnostics', async () => {
  const box = harness({
    airplay: {
      available: true,
      async discover() {
        return [];
      },
      async connect() {
        return { ok: false, error: 'pair verify failed' };
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 0;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 0;
      },
      status() {
        return { connected: false, delaySec: 0, format: '', inputBits: 16 };
      },
    },
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
  });
  try {
    box.host.noteAirplayDevices([
      { id: '11:22:33:44:55:66', name: 'Living Room', needsPin: false },
    ]);
    const result = await box.host.connect('11:22:33:44:55:66');
    assert.equal(result.ok, false);
    assert.match(result.error, /pair verify failed/);
    assert.equal(
      box.logs.some(
        ([level, message]) =>
          level === 'warn' &&
          message.includes('AirPlay 连接失败') &&
          message.includes('pair verify failed'),
      ),
      true,
    );
  } finally {
    await box.media.stop();
  }
});

test('AirPlay PIN requirement keeps the machine-readable code and logs a readable message', async () => {
  const box = harness({
    airplay: {
      available: true,
      async discover() {
        return [];
      },
      async connect() {
        return { ok: false, error: 'pin-required' };
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 0;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 0;
      },
      status() {
        return { connected: false, delaySec: 0, format: '', inputBits: 16 };
      },
    },
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
  });
  try {
    box.host.noteAirplayDevices([
      { id: '11:22:33:44:55:66', name: 'Living Room', needsPin: false },
    ]);
    const result = await box.host.connect('11:22:33:44:55:66');
    assert.deepEqual(result, { ok: false, error: 'pin-required' });
    assert.equal(
      box.logs.some(
        ([level, message]) =>
          level === 'warn' &&
          message.includes('AirPlay 连接失败') &&
          message.includes('请输入 AirPlay 密码或设备屏幕上显示的验证码'),
      ),
      true,
    );
  } finally {
    await box.media.stop();
  }
});

test('AirPlay refresh does not start discovery while a connection is pending', async () => {
  let discoverCalls = 0;
  let releaseConnect;
  const box = harness({
    airplay: {
      available: true,
      async discover() {
        discoverCalls += 1;
        return [];
      },
      connect() {
        return new Promise((resolve) => {
          releaseConnect = () => resolve({ ok: false, error: 'AirPlay 命令超时' });
        });
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 0;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 0;
      },
      status() {
        return {
          connected: false,
          delaySec: 0,
          format: '',
          inputBits: 16,
          error: 'AirPlay 1 CONNECT 中',
        };
      },
    },
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
  });
  try {
    box.host.noteAirplayDevices([
      { id: '11:22:33:44:55:66', name: 'Living Room', needsPin: false },
    ]);
    const pending = box.host.connect('11:22:33:44:55:66');
    await tick();
    box.host.setEnabled(true);
    await box.host.refresh();
    await tick();
    assert.equal(discoverCalls, 0);
    releaseConnect();
    const result = await pending;
    assert.equal(result.ok, false);
  } finally {
    await box.media.stop();
  }
});

test('AirPlay connection suppresses an older discovery timeout', async () => {
  let rejectDiscover;
  let releaseConnect;
  const box = harness({
    airplay: {
      available: true,
      discover() {
        return new Promise((_, reject) => {
          rejectDiscover = () => reject(new Error('AirPlay 命令超时'));
        });
      },
      connect() {
        return new Promise((resolve) => {
          releaseConnect = () => resolve({ ok: false, error: 'AirPlay 命令超时' });
        });
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 0;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 0;
      },
      status() {
        return {
          connected: false,
          delaySec: 0,
          format: '',
          inputBits: 16,
          error: '',
        };
      },
    },
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
  });
  try {
    box.host.noteAirplayDevices([
      { id: '11:22:33:44:55:66', name: 'Living Room', needsPin: false },
    ]);
    box.host.setEnabled(true);
    await box.host.refresh();
    await tick();
    const pending = box.host.connect('11:22:33:44:55:66');
    await tick();
    rejectDiscover();
    await tick();
    assert.equal(
      box.logs.some(([, message]) => message.includes('AirPlay 发现未在本轮刷新内完成')),
      false,
    );
    releaseConnect();
    const result = await pending;
    assert.equal(result.ok, false);
  } finally {
    await box.media.stop();
  }
});

test('DLNA auth failures show a concise authorization hint', async () => {
  const box = harness({
    native: {
      async loadDevice() {
        throw new Error(
          'device description failed: The control point responded with status code 401',
        );
      },
      async action() {
        return {};
      },
      async clearDeviceCache() {},
    },
  });
  try {
    const result = await box.host.connect('uuid:renderer-1');
    assert.equal(result.ok, false);
    assert.equal(result.error, '设备要求授权，请在设备端允许当前网络后重试');
  } finally {
    await box.media.stop();
  }
});

test('empty AirPlay discovery updates diagnostics for troubleshooting', async () => {
  let diagnosticsCalls = 0;
  const box = harness({
    airplay: {
      available: true,
      async discover() {
        return [];
      },
      async connect() {
        return { ok: false };
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 0;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 0;
      },
      status() {
        return { connected: false, delaySec: 0, format: '', inputBits: 16 };
      },
    },
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
    runAirplayDiagnostics: () => {
      diagnosticsCalls += 1;
    },
  });
  try {
    box.host.setEnabled(true);
    await box.host.refresh();
    await tick();
    assert.match(box.host.diagnosticMessage, /未发现 AirPlay/);
    assert.equal(diagnosticsCalls, 1);
    assert.equal(
      box.logs.some(([level, message]) => level === 'info' && message.includes('AirPlay 发现完成')),
      true,
    );
  } finally {
    await box.media.stop();
  }
});

test('hidden local AirPlay receiver does not expand Bonjour diagnostics', async () => {
  let diagnosticsCalls = 0;
  const box = harness({
    airplay: {
      available: true,
      async discover() {
        return [
          {
            id: '62:98:33:E3:BB:50',
            name: 'whoami的MacBook Pro',
            addresses: ['127.0.0.1'],
            needsPin: false,
          },
        ];
      },
      async connect() {
        return { ok: false };
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 0;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 0;
      },
      status() {
        return { connected: false, delaySec: 0, format: '', inputBits: 16 };
      },
    },
    localNetworkIdentity: () => ({
      addresses: ['127.0.0.1'],
      macs: ['62:98:33:E3:BB:50'],
    }),
    runAirplayDiagnostics: () => {
      diagnosticsCalls += 1;
    },
  });
  try {
    box.host.setEnabled(true);
    await box.host.refresh();
    await tick();
    assert.equal(diagnosticsCalls, 0);
    assert.equal(box.host.diagnosticMessage, '仅发现本机 AirPlay，已隐藏');
  } finally {
    await box.media.stop();
  }
});

test('concurrent output refresh reuses the active AirPlay discovery', async () => {
  let discoverCalls = 0;
  let releaseDiscover;
  const box = harness({
    airplay: {
      available: true,
      discover() {
        discoverCalls += 1;
        return new Promise((resolve) => {
          releaseDiscover = () =>
            resolve([{ id: '11:22:33:44:55:66', name: 'Office Mac', needsPin: false }]);
        });
      },
      async connect() {
        return { ok: false };
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 0;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 0;
      },
      status() {
        return { connected: false, delaySec: 0, format: '', inputBits: 16 };
      },
    },
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
  });
  try {
    box.host.setEnabled(true);
    const first = box.host.refresh();
    const second = box.host.refresh();
    assert.equal(discoverCalls, 1);
    await Promise.all([first, second]);
    releaseDiscover();
    await tick();
    assert.equal(discoverCalls, 1);
    assert.equal(box.host.targets().filter((target) => target.protocol === 'airplay').length, 1);
  } finally {
    await box.media.stop();
  }
});

test('AirPlay discovery publishes devices while the scan is still running', async () => {
  let releaseDiscover;
  const firstDevice = { id: '11:22:33:44:55:66', name: 'Office Mac', needsPin: false };
  const secondDevice = { id: '22:33:44:55:66:77', name: 'Studio Mac', needsPin: false };
  const box = harness({
    airplay: {
      available: true,
      async discover() {
        return [];
      },
      discoverEach(_timeoutMs, onDevice) {
        onDevice(firstDevice);
        return new Promise((resolve) => {
          releaseDiscover = () => resolve([firstDevice, secondDevice]);
        });
      },
      async connect() {
        return { ok: false };
      },
      async disconnect() {},
      async pause() {},
      async resume() {},
      async seek() {
        return 0;
      },
      async stop() {},
      async setVolume() {},
      async flushTrack() {
        return 0;
      },
      status() {
        return { connected: false, delaySec: 0, format: '', inputBits: 16 };
      },
    },
    localNetworkIdentity: () => ({ addresses: [], macs: [] }),
  });
  try {
    box.host.setEnabled(true);
    await box.host.refresh();
    await tick();
    assert.deepEqual(
      box.host
        .targets()
        .filter((target) => target.protocol === 'airplay')
        .map((target) => target.displayName),
      ['Office Mac'],
    );
    assert.match(box.host.diagnosticMessage, /仍在搜索/);
    releaseDiscover();
    await tick();
    assert.deepEqual(
      box.host
        .targets()
        .filter((target) => target.protocol === 'airplay')
        .map((target) => target.displayName)
        .sort(),
      ['Office Mac', 'Studio Mac'],
    );
  } finally {
    await box.media.stop();
  }
});

test('a device note never repeats the same value twice', () => {
  // 设备常把型号同时填进 modelName 和 modelNumber。副标题去重前会显示成
  // `S12 · S12`，在窄面板里既占地方又没有信息量。
  const { host, media } = harness();
  try {
    host.noteDlnaDevices([
      {
        usn: 'uuid:speaker',
        location: 'http://192.168.6.184:9999/desc.xml',
        manufacturer: 'Mi, Inc.',
        modelName: 'S12',
        modelNumber: 'S12',
      },
    ]);
    const note = host.targets().find((t) => t.targetId === 'uuid:speaker')?.note ?? '';
    assert.match(note, /Mi, Inc\. · S12 · 192\.168\.6\.184$/);
    assert.doesNotMatch(note, /S12 · S12/);
  } finally {
    void media;
  }
});

test('DLNA switchSource 先装载再补一次原位 seek（保持非偏移设备换源进度）', async () => {
  const { host, calls, transport, media } = harness({
    localPath: 'https://cdn.example/first.mp3',
    localPlaying: true,
    localTimePos: 45,
    localDuration: 120,
  });
  try {
    assert.deepEqual(await host.connect('uuid:renderer-1'), { ok: true });
    transport.rel = '00:00:45';
    await host.pollOnce();
    assert.equal(host.position, 45);

    calls.length = 0;
    const result = await host.switchSource('https://cdn.example/second.mp3');
    assert.ok(Array.isArray(result));
    const names = calls.map((call) => call.name);
    const uriIdx = names.indexOf('SetAVTransportURI');
    const seekIdx = names.lastIndexOf('Seek');
    assert.ok(uriIdx >= 0, '换源应下发新的 SetAVTransportURI');
    assert.equal(calls[uriIdx].args.CurrentURI, 'https://cdn.example/second.mp3');
    assert.ok(seekIdx > uriIdx, '换源后应在 SetAVTransportURI 之后执行 Seek 恢复位置');
    assert.equal(calls[seekIdx].args.Target, '00:00:45');
    assert.equal(host.position, 45);
  } finally {
    await media.stop();
  }
});

test('OutputHost 切换投放目标等待旧会话清理并容忍旧清理异常', async () => {
  let releaseOldStop;
  const oldStopGate = new Promise((resolve) => {
    releaseOldStop = resolve;
  });
  let rejectStop = false;
  let oldStopCalls = 0;
  const box = harness({
    native: {
      async loadDevice(url) {
        return {
          descriptionUrl: url,
          deviceType: 'urn:schemas-upnp-org:device:MediaRenderer:1',
          friendlyName: url.includes('two') ? 'Speaker Two' : 'Speaker One',
          services: SERVICES,
        };
      },
      async action(url, _serviceId, name) {
        if (name === 'GetProtocolInfo') return { Sink: 'http-get:*:audio/mpeg:*' };
        if (name === 'GetVolume') return { CurrentVolume: '20' };
        if (name === 'GetTransportInfo') return { CurrentTransportState: 'STOPPED' };
        if (name === 'GetPositionInfo') {
          return { RelTime: '00:00:00', TrackDuration: '00:02:00', TrackURI: '' };
        }
        if (name === 'Stop' && url.includes('one')) {
          oldStopCalls += 1;
          if (rejectStop) throw new Error('旧音箱离线拒绝 Stop');
          return oldStopGate;
        }
        return {};
      },
      async clearDeviceCache() {},
    },
  });
  try {
    box.host.noteDlnaDevices([
      { usn: 'uuid:one', location: 'http://192.0.2.10/one.xml', server: 'One' },
      { usn: 'uuid:two', location: 'http://192.0.2.11/two.xml', server: 'Two' },
    ]);
    assert.deepEqual(await box.host.connect('uuid:one'), { ok: true });

    // 1) 旧设备 Stop 挂起时切换任务串行等待旧清理完成。
    let switched = false;
    const switching = box.host.connect('uuid:two').then((result) => {
      switched = true;
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(oldStopCalls, 1, '切换前已开始清理旧设备会话');
    assert.equal(switched, false, '旧会话清理未完成前不得提前完成切换');
    releaseOldStop({});
    assert.deepEqual(await switching, { ok: true });
    assert.equal(switched, true);
    assert.equal(box.host.targetId, 'uuid:two');
    assert.equal(box.host.link, 'up');

    // 2) 旧会话清理抛异常（Stop 被拒）被收敛，不会阻断切回旧设备的新连接。
    rejectStop = true;
    assert.deepEqual(await box.host.connect('uuid:one'), { ok: true });
    assert.equal(box.host.targetId, 'uuid:one');
    assert.equal(box.host.link, 'up');
    assert.deepEqual(await box.host.connect('uuid:two'), { ok: true });
    assert.equal(box.host.targetId, 'uuid:two');
    assert.equal(box.host.link, 'up');
  } finally {
    releaseOldStop({});
    await box.media.stop();
  }
});

test('WiiM Pro 首曲 STOPPED 位置归零可自动上报 EOF，随后装载下一首可再次连播推进', async () => {
  const { host, player, transport, advanceNow, media } = harness();
  try {
    await host.connect('uuid:renderer-1');
    await host.setTrackMeta({ durationMs: 120_000 });
    const requestId = host.beginSourceChange();
    await host.load('https://cdn.example/first.mp3?x=1', requestId);
    await host.play();

    // 播放中：进度接近曲尾（1 秒轮询间隔）。
    advanceNow(3_000);
    transport.state = 'PLAYING';
    transport.rel = '00:01:58';
    transport.uri = 'https://cdn.example/first.mp3?x=1';
    await host.pollOnce();
    advanceNow(1_000);

    // WiiM 自然播完进入 STOPPED：RelTime 清为 00:00:00，TrackURI 变空串。
    transport.state = 'STOPPED';
    transport.rel = '00:00:00';
    transport.uri = '';
    await host.pollOnce();
    // 后续轮询设备仍停在 STOPPED 归零状态，不得重复上报 EOF。
    advanceNow(1_000);
    await host.pollOnce();

    const firstEnds = player.filter((event) => event[0] === 'playback-end');
    assert.equal(firstEnds.length, 1);
    assert.equal(firstEnds[0][1], 'eof');
    // trackSeq 必须是渲染层当前绑定的 nativeTrackSeq，否则渲染层 isCurrentNativePlaybackContext 会丢弃。
    assert.equal(firstEnds[0][2].trackSeq, host.playerTrackSeq);

    // 模拟渲染层 EOF 后切下一首：重新 beginSourceChange -> load -> play。
    await host.setTrackMeta({ durationMs: 180_000 });
    const nextRequest = host.beginSourceChange();
    const loaded = await host.load('https://cdn.example/second.mp3?x=2', nextRequest);
    assert.ok(loaded);
    await host.play();
    advanceNow(3_000);
    transport.state = 'PLAYING';
    transport.rel = '00:00:02';
    transport.uri = 'https://cdn.example/second.mp3?x=2';
    await host.pollOnce();

    // 第二首播完同样归零 STOPPED，仍能再次推进（不被第一首的闩锁卡住）。
    advanceNow(178_000);
    transport.state = 'PLAYING';
    transport.rel = '00:02:59';
    await host.pollOnce();
    advanceNow(1_000);
    transport.state = 'STOPPED';
    transport.rel = '00:00:00';
    transport.uri = '';
    await host.pollOnce();
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 2);
  } finally {
    await media.stop();
  }
});

test('DLNA 轮询防重入且跨装载迟到的旧轮询结果被丢弃', async () => {
  const { host, calls, player, advanceNow, media } = harness();
  try {
    await host.connect('uuid:renderer-1');
    await host.setTrackMeta({ durationMs: 120_000 });
    const requestId = host.beginSourceChange();
    await host.load('https://cdn.example/old.mp3', requestId);
    await host.play();
    advanceNow(3_000);

    // 挂起下一次 GetPositionInfo，模拟慢响应。
    const native = host['deps'].native;
    const originalAction = native.action.bind(native);
    let releasePosition;
    let holdNext = true;
    const positionGate = new Promise((resolve) => {
      releasePosition = resolve;
    });
    native.action = async (url, serviceId, name, args) => {
      if (holdNext && name === 'GetPositionInfo') {
        holdNext = false;
        await positionGate;
        return {
          RelTime: '00:02:00',
          TrackDuration: '00:02:00',
          TrackURI: 'https://cdn.example/old.mp3',
        };
      }
      return originalAction(url, serviceId, name, args);
    };

    const firstPoll = host.pollOnce();
    await tick();
    // 在途期间再次触发轮询：不得发出新的 GetPositionInfo 请求。
    const positionCallsBefore = calls.filter((call) => call.name === 'GetPositionInfo').length;
    await host.pollOnce();
    const positionCallsAfter = calls.filter((call) => call.name === 'GetPositionInfo').length;
    assert.equal(positionCallsBefore, positionCallsAfter);

    // 旧轮询挂起期间切到新曲并起播（后续非挂起的 GetPositionInfo 走原逻辑）。
    const nextRequest = host.beginSourceChange();
    await host.load('https://cdn.example/new.mp3', nextRequest);
    await host.play();

    // 释放旧轮询：返回的是旧曲目的曲尾 STOPPED 状态，必须被整体丢弃。
    releasePosition({});
    await firstPoll;
    assert.equal(player.filter((event) => event[0] === 'playback-end').length, 0);
    assert.equal(host.originalUrl, 'https://cdn.example/new.mp3');
    assert.equal(host.position, 0);
  } finally {
    await media.stop();
  }
});

test('DLNA load 支持 startPositionSec 补 seek 且 GENA 校验当前订阅 SID', async () => {
  const gena = {
    start: async () => 8080,
    stop: async () => {},
    armToken() {},
    disarmToken() {},
    callbackUrl: (_instance, token) => `http://192.0.2.20/gena/avt/${token}`,
    trackSubscription() {},
    untrackSubscription() {},
  };
  const box = harness({
    gena,
    subscribe: async () => ({ sid: 'uuid:sub-current', timeoutSec: 300 }),
    unsubscribe: async () => {},
    native: {
      async loadDevice(url) {
        return {
          descriptionUrl: url,
          deviceType: 'urn:schemas-upnp-org:device:MediaRenderer:1',
          friendlyName: 'WiiM Pro',
          services: SERVICES.map((service) =>
            service.serviceType.includes('AVTransport')
              ? { ...service, eventSubUrl: 'http://192.0.2.10/events' }
              : service,
          ),
        };
      },
      async action(_url, _serviceId, name, args) {
        box.calls.push({ name, args });
        if (name === 'GetProtocolInfo') return { Sink: 'http-get:*:audio/mpeg:*' };
        if (name === 'GetVolume') return { CurrentVolume: '20' };
        return {};
      },
      async clearDeviceCache() {},
    },
  });
  const { host, calls, media } = box;
  try {
    await host.connect('uuid:renderer-1');
    const requestId = host.beginSourceChange();
    await host.load('https://cdn.example/song.mp3', requestId, undefined, 45);
    assert.ok(
      calls.some((call) => call.name === 'Seek' && call.args.Target === '00:00:45'),
      'load 带 startPositionSec 应下发对应 Seek',
    );

    // 旧 SID 推送的位置不采纳，当前 SID 推送的位置正常更新。
    const lastChange = (seconds) =>
      `<Event><InstanceID val="0"><TransportState val="PLAYING"/><RelativeTimePosition val="00:00:${seconds}"/></InstanceID></Event>`;
    host.ingestLastChange(lastChange('33'), 'uuid:sub-old');
    await tick();
    assert.notEqual(host.position, 33);
    host.ingestLastChange(lastChange('22'), 'uuid:sub-current');
    await tick();
    assert.equal(host.position, 22);
  } finally {
    await host.shutdown();
    await media.stop();
  }
});
