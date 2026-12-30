import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import os from 'node:os';

const compile = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};
const shared = compile('../src/shared/playbackOutput.ts');
const logic = compile('../src/main/outputs/sessionLogic.ts');
const didl = compile('../src/main/mediaTransport/didlLite.ts');
const gena = compile('../src/main/mediaTransport/genaReceiver.ts', {
  'node:http': http,
  'node:crypto': { randomBytes },
  'node:os': os,
  './mediaServer': { pickLanIpv4: () => '192.168.1.10' },
});
const { DlnaBackend } = compile('../src/main/mediaTransport/dlnaAdapter.ts', {
  events: { EventEmitter },
  '../../shared/playbackOutput': shared,
  '../outputs/sessionLogic': logic,
  './didlLite': didl,
  './genaReceiver': gena,
});
const event = (fields) =>
  `<Event><InstanceID val="0">${Object.entries(fields)
    .map(([key, value]) => `<${key} val="${value}"/>`)
    .join('')}</InstanceID></Event>`;
const setup = (action = async () => ({})) => {
  const bus = new EventEmitter();
  let nowMs = 1234;
  const backend = new DlnaBackend({
    descriptionUrl: 'http://192.168.1.10/description.xml',
    targetId: 'renderer-1',
    displayName: 'Speaker',
    routeEpoch: 1,
    trackGeneration: 1,
    native: { action },
    bus,
    now: () => nowMs,
  });
  return {
    backend,
    bus,
    advance(ms) {
      nowMs += ms;
    },
  };
};

/** 模拟曲目已进入正常播放并越过指令保护窗口，使后续 STOPPED 参与 EOF 分类。 */
const playPastGuard = (backend, advance, positionSec = 110) => {
  backend.observeTransport({ transportState: 'PLAYING', positionSec, durationSec: 120 });
  advance(3_000);
};

test('DLNA volume keeps device percentages in SOAP commands and snapshots', async () => {
  const commands = [];
  const { backend } = setup(async (_url, _service, action, args) => {
    if (action === 'SetVolume') commands.push(args);
    return {};
  });
  for (const volume of [0, 50, 80, 100]) {
    await backend.setVolume(volume);
    assert.equal((await backend.getState()).volume, volume);
  }
  assert.deepEqual(
    commands,
    [0, 50, 80, 100].map((volume) => ({
      InstanceID: '0',
      Channel: 'Master',
      DesiredVolume: String(volume),
    })),
  );
});

test('DLNA snapshots use shared state values and source switching returns position, duration, sequence', async () => {
  const calls = [];
  const { backend } = setup(async (...args) => {
    calls.push(args);
    return {};
  });
  await backend.setTrackMeta({ title: 'Song', durationMs: 120000 });
  await backend.load('http://example.test/song');
  await backend.seek(30);
  await backend.play();
  await backend.setVolume(35);
  const result = await backend.switchSource('http://example.test/high-quality');
  assert.equal(result[0], 30);
  assert.equal(result[1], 120);
  const snapshot = await backend.getState();
  assert.equal(snapshot.trackGeneration, result[2]);
  assert.equal(snapshot.state, 'playing');
  assert.equal(snapshot.targetId, 'renderer-1');
  assert.equal(snapshot.volume, 35);
  assert.equal(snapshot.positionSec, 30);
  assert.deepEqual(
    calls.slice(-4).map((call) => call[2]),
    ['SetAVTransportURI', 'SetPlayMode', 'Seek', 'Play'],
  );
});

test('DLNA EOF classification keeps the observed position and rejects duplicate/stale events', async () => {
  const { backend, bus, advance } = setup();
  let ended = 0;
  bus.on('playback-ended', () => ended++);
  await backend.load('http://example.test/song');
  playPastGuard(backend, advance);
  const stopped = event({
    CurrentTrackURI: 'http://example.test/song',
    CurrentTrackDuration: '00:02:00',
    RelativeTimePosition: '00:02:00',
    TransportState: 'STOPPED',
  });
  backend.handleLastChange(stopped, { routeEpoch: -1, trackGeneration: -1 });
  assert.equal(ended, 0);
  backend.handleLastChange(stopped);
  backend.handleLastChange(stopped);
  assert.equal(ended, 1);
  assert.equal((await backend.getState()).positionSec, 120);
});

test('STOPPED with an empty reported URI is classified by position rather than external takeover', async () => {
  const { backend, bus, advance } = setup();
  let ended = 0;
  let takenOver = 0;
  bus.on('playback-ended', () => ended++);
  bus.on('taken-over', () => takenOver++);
  await backend.load('http://example.test/song');
  playPastGuard(backend, advance);
  backend.handleLastChange(
    event({
      CurrentTrackURI: '',
      CurrentTrackDuration: '00:02:00',
      RelativeTimePosition: '00:02:00',
      TransportState: 'STOPPED',
    }),
  );
  assert.equal(ended, 1);
  assert.equal(takenOver, 0);
});

test('user stop and an external URI near the end are not EOF', async () => {
  const { backend, bus, advance } = setup();
  let ended = 0;
  bus.on('playback-ended', () => ended++);
  await backend.load('http://example.test/song');
  playPastGuard(backend, advance);
  backend.handleLastChange(
    event({
      CurrentTrackURI: 'http://example.test/other',
      CurrentTrackDuration: '00:02:00',
      RelativeTimePosition: '00:02:00',
      TransportState: 'STOPPED',
    }),
  );
  await backend.stop();
  backend.handleLastChange(
    event({
      CurrentTrackURI: 'http://example.test/song',
      CurrentTrackDuration: '00:02:00',
      RelativeTimePosition: '00:02:00',
      TransportState: 'STOPPED',
    }),
  );
  assert.equal(ended, 0);
});

test('WiiM 风格 STOPPED 位置归零时保留近尾位置判 EOF，且真 seek 到 0 不被误保留', async () => {
  const { backend, bus, advance } = setup();
  let ended = 0;
  let takenOver = 0;
  bus.on('playback-ended', () => ended++);
  bus.on('taken-over', () => takenOver++);
  await backend.setTrackMeta({ title: 'Song', durationMs: 120_000 });
  await backend.load('https://cdn.example/song.mp3');
  playPastGuard(backend, advance, 118.5);

  // WiiM / LinkPlay 常见行为：自然播完进入 STOPPED 时 RelTime 直接清成 00:00:00，URI 为空。
  backend.observeTransport(
    { transportState: 'STOPPED', positionSec: 0, durationSec: 120, trackUri: '' },
    undefined,
    'poll',
  );
  assert.equal(ended, 1);
  assert.equal((await backend.getState()).positionSec, 118.5);

  // 下一曲装载后用户在曲尾附近 seek 回 0：seek 会先把基线置 0，随后 STOPPED 位置为 0 不得误报 EOF。
  await backend.load('https://cdn.example/next.mp3');
  playPastGuard(backend, advance, 119);
  await backend.seek(0);
  advance(3_000);
  backend.observeTransport(
    { transportState: 'STOPPED', positionSec: 0, durationSec: 120, trackUri: '' },
    undefined,
    'poll',
  );
  assert.equal(ended, 1);
  assert.equal((await backend.getState()).positionSec, 0);
  assert.equal(takenOver, 0);
});

test('classifyRemoteStop 与 DLNA STOPPED 位置清零保留共用曲尾余量常量', async () => {
  const margin = logic.REMOTE_EOF_TAIL_MARGIN_SEC;
  assert.equal(typeof margin, 'number');
  const baseCtx = {
    currentUri: 'http://example.test/song',
    eventUri: 'http://example.test/song',
    durationSec: 120,
    reportedState: 'STOPPED',
    pendingCommand: 'none',
    sessionEpoch: 1,
    activeEpoch: 1,
    trackGeneration: 1,
    activeGeneration: 1,
    ceassedLastPoll: false,
    nearEnd: false,
  };
  assert.equal(logic.classifyRemoteStop({ ...baseCtx, positionSec: 120 - margin }).kind, 'eof');
  assert.equal(
    logic.classifyRemoteStop({ ...baseCtx, positionSec: 120 - margin - 0.01 }).kind,
    'user-stop',
  );

  for (const [lastPosition, expectedEnded] of [
    [120 - margin, 1],
    [120 - margin - 0.01, 0],
  ]) {
    const { backend, bus, advance } = setup();
    let ended = 0;
    bus.on('playback-ended', () => ended++);
    await backend.setTrackMeta({ title: 'Song', durationMs: 120_000 });
    await backend.load('https://cdn.example/song.mp3');
    playPastGuard(backend, advance, lastPosition);
    backend.observeTransport(
      { transportState: 'STOPPED', positionSec: 0, durationSec: 120, trackUri: '' },
      undefined,
      'poll',
    );
    assert.equal(ended, expectedEnded);
  }
});

test('GENA 携带内部或旧 CurrentTrackURI 时不触发接管锁死，也不改变后续轮询 EOF 判定', async () => {
  const { backend, bus, advance } = setup();
  let ended = 0;
  let takenOver = 0;
  bus.on('playback-ended', () => ended++);
  bus.on('taken-over', () => takenOver++);
  await backend.setTrackMeta({ title: 'Song', durationMs: 120_000 });
  await backend.load('https://cdn.example/song.mp3');
  playPastGuard(backend, advance, 118);

  // GENA 推送 STOPPED，但 CurrentTrackURI 是渲染器内部 URI（或切歌边界的旧值），AVTransportURI 未上报。
  backend.handleLastChange(
    event({
      CurrentTrackURI: 'linkplay://queue/track-1',
      CurrentTrackDuration: '00:02:00',
      TransportState: 'STOPPED',
    }),
  );
  assert.equal(ended, 0);
  assert.equal(takenOver, 0);

  // 紧随其后的轮询里 TrackURI 因百分号编码/大小写归一化略有差异，不应误判接管，正常判 EOF。
  backend.observeTransport(
    {
      transportState: 'STOPPED',
      positionSec: 0,
      durationSec: 120,
      trackUri: 'https://cdn.example/song.mp3',
    },
    undefined,
    'poll',
  );
  assert.equal(ended, 1);
  assert.equal(takenOver, 0);

  // 指令窗口内（load 后立即 STOPPED 残留旧近尾位置）不得误判提前 EOF。
  await backend.load('https://cdn.example/next.mp3');
  backend.observeTransport(
    { transportState: 'STOPPED', positionSec: 119, durationSec: 120, trackUri: '' },
    undefined,
    'poll',
  );
  assert.equal(ended, 1);
});

test('URI 百分号编码差异经 sameUpnpUri 归一化后不误判外部接管', async () => {
  const { backend, bus, advance } = setup();
  let ended = 0;
  let takenOver = 0;
  bus.on('playback-ended', () => ended++);
  bus.on('taken-over', () => takenOver++);
  const rawUrl = 'https://cdn.example/%E6%AD%8C%E6%9B%B2.mp3?a=1%202';
  await backend.setTrackMeta({ title: 'Song', durationMs: 120_000 });
  await backend.load(rawUrl);
  playPastGuard(backend, advance, 119);

  backend.observeTransport(
    {
      transportState: 'STOPPED',
      positionSec: 0,
      durationSec: 120,
      // 空格未编码且 %E6 等 hex 大小写不同：设备端常见归一化差异。
      trackUri: decodeURIComponent('https://cdn.example/%E6%AD%8C%E6%9B%B2.mp3?a=1%202'),
    },
    undefined,
    'poll',
  );
  assert.equal(ended, 1);
  assert.equal(takenOver, 0);
});

test('failed SOAP commands reject without changing the session gate', async () => {
  const error = new Error('Action rejected');
  const { backend } = setup(async () => {
    throw error;
  });
  const before = await backend.getState();
  await assert.rejects(backend.seek(10), (caught) => caught === error);
  const after = await backend.getState();
  assert.equal(after.routeEpoch, before.routeEpoch);
  assert.equal(after.trackGeneration, before.trackGeneration);
  assert.equal(after.capabilities.seek, 'none');
});
