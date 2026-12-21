import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as loudness from '../src/shared/loudness.ts';
import * as playback from '../src/shared/playback.ts';

const require = createRequire(import.meta.url);
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const defer = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function compile(file, mocks, window) {
  const code = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', code)(
    (name) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith('.')) throw new Error(`Unmocked dependency: ${name}`);
      return require(name);
    },
    module,
    module.exports,
    window,
  );
  return module.exports;
}
function engineFixture() {
  const bridge = {
    beginSourceChange: () => Promise.resolve(1001),
    onTimeUpdate: () => () => {},
    onDurationChange: () => () => {},
    onStateChange: () => () => {},
    onPlaybackEnd: () => () => {},
    onError: () => () => {},
  };
  const calls = [];
  const loads = [];
  const plays = [];
  bridge.load = (url, seq) => {
    const pending = defer();
    loads.push({ url, seq, ...pending });
    return pending.promise;
  };
  bridge.play = (seq) => {
    calls.push('play');
    plays.push(seq);
  };
  const mediaCalls = {
    states: [],
    timelines: [],
  };
  const { PlayerEngine } = compile(
    '../src/renderer/utils/player.ts',
    {
      './logger': logger,
      '../../shared/loudness': loudness,
      '../../shared/playback': playback,
    },
    {
      electron: {
        player: bridge,
        mediaControls: {
          updateState: (payload) => mediaCalls.states.push(payload),
          updateTimeline: (payload) => mediaCalls.timelines.push(payload),
        },
      },
      setTimeout,
      clearTimeout,
    },
  );
  const engine = new PlayerEngine();
  return { engine, bridge, calls, loads, plays, mediaCalls };
}

test('旧三路超时不能取消已成功加载并播放的新歌曲', async () => {
  const { engine, bridge, loads, plays } = engineFixture();
  const oldLoad = defer();
  let changes = 0;
  bridge.beginSourceChange = async () => ++changes;
  bridge.loadLanes = () => oldLoad.promise;
  const files = [];
  engine.setEvents({ fileLoaded: (event) => files.push(event.seq) });
  const obsolete = assert.rejects(
    engine.setLanes(['old', 'vocals', 'backing'], { timeoutMs: 30 }),
    /多路音源加载超时/,
  );
  await flush();
  const current = engine.setSource('new');
  await flush();
  loads[0].resolve({ duration: 90, seq: 2 });
  await current;
  await engine.play();
  await obsolete;
  assert.equal(changes, 2);
  assert.equal(engine.source, 'new');
  assert.equal(engine.duration, 90);
  assert.deepEqual(files, [2]);
  oldLoad.resolve({ duration: 100, seq: 1 });
  await flush();
  await engine.play();
  assert.deepEqual(plays, [2, 2], '旧超时不应开启新歌加载护栏');
  assert.deepEqual(files, [2], '旧装载迟到响应不能重新绑定');
});

test('当前三路超时会即时取消且允许单路回退', async () => {
  const { engine, bridge, loads } = engineFixture();
  const pending = defer();
  let changes = 0;
  bridge.beginSourceChange = async () => ++changes;
  bridge.loadLanes = () => pending.promise;
  await assert.rejects(
    engine.setLanes(['old', 'vocals', 'backing'], { timeoutMs: 10 }),
    /多路音源加载超时/,
  );
  assert.equal(changes, 2);
  assert.equal(engine.source, '');
  const fallback = engine.setSource('original');
  await flush();
  loads[0].resolve({ duration: 90, seq: 3 });
  await fallback;
  pending.reject(new Error('旧装载已取消'));
  await flush();
  assert.equal(engine.source, 'original');
  await engine.play();
});

test('an adopted live source resumes without issuing another audio load', async () => {
  const { engine, calls, loads, plays } = engineFixture();
  engine.adoptPreparedSource({ url: 'http://cdn/live.flac', audioTrackId: null });
  await engine.play();
  assert.equal(engine.source, 'http://cdn/live.flac');
  assert.deepEqual(loads, []);
  assert.deepEqual(calls, ['play']);
  assert.deepEqual(plays, [undefined]);
});

test('play during an in-flight source load is deferred and delivered after the load settles', async () => {
  const { engine, calls, loads, plays } = engineFixture();
  const loading = engine.setSource('http://cdn/a.mp3');
  await flush();
  assert.equal(engine.source, 'http://cdn/a.mp3');
  assert.equal(loads[0].url, 'http://cdn/a.mp3');

  // 恢复播放撞上仍在下发的换源加载：必须先等加载落地，禁止静默成功
  const playPromise = engine.play();
  await flush();
  assert.equal(calls.includes('play'), false);
  assert.equal(calls.includes('fade'), false);

  loads[0].resolve({ duration: 100, seq: 500 });
  await loading;
  await playPromise;

  assert.equal(calls.includes('play'), true);
  assert.deepEqual(plays, [1001]);
});

test('play rejects instead of silently succeeding when the pending load failed', async () => {
  const { engine, calls, loads } = engineFixture();
  const loading = engine.setSource('http://cdn/a.mp3');
  await flush();
  loads[0].reject(new Error('network down'));
  await assert.rejects(loading, /network down/);

  await assert.rejects(engine.play(), /Play deferred/);
  assert.equal(calls.includes('play'), false);
});

test('play targeted at a stale source revision is cancelled, not played', async () => {
  const { engine, calls, loads } = engineFixture();
  const loading = engine.setSource('http://cdn/a.mp3');
  await flush();
  const playPromise = engine.play();
  await flush();
  const superseding = engine.setSource('http://cdn/b.mp3');
  await flush();
  assert.equal(calls.includes('play'), false);

  loads[0].resolve({ duration: 100, seq: 500 });
  await loading;
  loads[1].resolve({ duration: 90, seq: 600 });
  await superseding;
  await playPromise;
  assert.equal(calls.includes('play'), false);
});

test('media playback state sends actual rate and pauses timeline advancement', () => {
  const { engine, mediaCalls } = engineFixture();

  engine.updateMediaPlaybackState({
    isPlaying: true,
    duration: 120,
    currentTime: 10,
    playbackRate: 1.5,
  });

  assert.deepEqual(mediaCalls.states.at(-1), { status: 'Playing', playbackRate: 1.5 });
  assert.deepEqual(mediaCalls.timelines.at(-1), {
    currentTimeMs: 10000,
    totalTimeMs: 120000,
    isPlaying: true,
    playbackRate: 1.5,
  });

  engine.updateMediaPlaybackState({
    isPlaying: false,
    duration: 120,
    currentTime: 20,
    playbackRate: 1.5,
  });

  assert.deepEqual(mediaCalls.states.at(-1), { status: 'Paused', playbackRate: 1.5 });
  assert.deepEqual(mediaCalls.timelines.at(-1), {
    currentTimeMs: 20000,
    totalTimeMs: 120000,
    isPlaying: false,
    playbackRate: 1.5,
  });
});

test('media playback state can force a timeline refresh for rate and seek changes', () => {
  const { engine, mediaCalls } = engineFixture();

  engine.updateMediaPlaybackState({
    isPlaying: true,
    duration: 120,
    currentTime: 10,
    playbackRate: 1,
  });
  engine.updateMediaPlaybackState(
    {
      isPlaying: true,
      duration: 120,
      currentTime: 10,
      playbackRate: 2,
    },
    { forceTimeline: true },
  );

  assert.equal(mediaCalls.states.length, 1);
  assert.deepEqual(mediaCalls.timelines.at(-1), {
    currentTimeMs: 10000,
    totalTimeMs: 120000,
    isPlaying: true,
    playbackRate: 2,
  });
});

test('engine forwards metadata IPC for the active reader and rejects a late response after source invalidation', async () => {
  const { engine, bridge } = engineFixture();
  engine.adoptPreparedSource('http://cdn/current.flac');
  const pending = defer();
  const calls = [];
  bridge.getEmbeddedMetadata = (request) => {
    calls.push(request);
    return pending.promise;
  };
  const result = engine.getEmbeddedMetadata(10, false);
  engine.beginSourceChange();
  pending.resolve({ artist: 'Old artist' });
  assert.equal(await result, null);
  assert.deepEqual(calls, [{ seq: 10, includeCover: false }]);
  assert.equal(await engine.getEmbeddedMetadata(10, true), null);
  assert.equal(calls.length, 1);
});
