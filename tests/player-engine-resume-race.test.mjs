import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as loudness from '../src/shared/loudness.ts';
import * as audio from '../src/shared/audio.ts';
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
function engineFixture(windowTimers = {}) {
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
      '../../shared/audio': audio,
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
      ...windowTimers,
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

async function attachmentFixture() {
  const timers = [];
  const box = engineFixture({
    setTimeout(callback) {
      timers.push({ callback, cleared: false });
      return timers.length;
    },
    clearTimeout(id) {
      timers[id - 1].cleared = true;
    },
  });
  const attachments = [];
  const cancels = [];
  const balances = [];
  let changes = 0;
  box.bridge.beginSourceChange = async () => ++changes;
  box.bridge.attachLanes = (...args) => {
    const pending = defer();
    attachments.push({ args, ...pending });
    return pending.promise;
  };
  box.bridge.cancelLaneAttachment = async (requestId) => cancels.push(requestId);
  box.bridge.setStemBalance = async (position) => balances.push(position);
  const events = [];
  box.engine.setEvents({
    fileLoaded: (event) => events.push(['file', event.seq]),
    durationChange: (duration) => events.push(['duration', duration]),
    play: (event) => events.push(['play', event]),
  });
  const loading = box.engine.setSource('original.flac');
  await flush();
  box.loads[0].resolve({ seq: 41, duration: 123 });
  await loading;
  return { ...box, timers, attachments, cancels, balances, events, changes: () => changes };
}

test('慢附加保持主轨属性与媒体状态，resume/slider 不等待分轨完成', async () => {
  const box = await attachmentFixture();
  const { engine, attachments, balances, events, timers } = box;
  const before = {
    revision: engine.sourceRevision,
    request: engine.sourceRequest,
    load: engine.sourceLoadPromise,
    identity: engine.loadedSourceIdentity,
    events: [...events],
  };
  const attached = engine.attachLanes(
    [
      { url: 'stems.mkv', audioTrackId: 2 },
      { url: 'stems.mkv', audioTrackId: 1 },
    ],
    { balance: -0.25, timeoutMs: 100 },
  );
  await flush();
  assert.deepEqual(attachments[0].args, [
    ['stems.mkv', 'stems.mkv'],
    1,
    { trackIds: [2, 1], balance: -0.25 },
  ]);
  assert.deepEqual(balances, [], '附加准备不能提前下发初始比例');
  await engine.play();
  await engine.setStemBalance(0.7);
  assert.deepEqual(box.plays, [1]);
  assert.deepEqual(balances, [0.7]);
  assert.equal(engine.sourcePending, false);
  attachments[0].resolve(true);
  assert.equal(await attached, true);
  assert.equal(timers[0].cleared, true);
  assert.equal(engine.source, 'original.flac');
  assert.equal(engine.duration, 123);
  assert.equal(engine.sourceRevision, before.revision);
  assert.equal(engine.sourceRequest, before.request);
  assert.equal(engine.sourceLoadPromise, before.load);
  assert.equal(engine.loadedSourceIdentity, before.identity);
  assert.deepEqual(events, before.events);
  assert.deepEqual(box.mediaCalls, { states: [], timelines: [] });
  assert.equal(box.loads.length, 1);
  assert.equal(box.changes(), 1);
});

test('接管存活或原生预准备会话后可直接附加，不产生换源或重复加载', async () => {
  for (const fromLoaded of [false, true]) {
    const box = fromLoaded ? await attachmentFixture() : engineFixture();
    const attachments = [];
    const cancels = [];
    box.bridge.attachLanes = async (...args) => {
      attachments.push(args);
      return true;
    };
    box.bridge.cancelLaneAttachment = async (id) => cancels.push(id);
    let changes = 0;
    box.bridge.beginSourceChange = async () => ++changes;
    box.engine.adoptPreparedSource('live-original.flac');
    assert.equal(await box.engine.attachLanes(['vocal', 'backing'], { balance: 0.25 }), true);
    assert.deepEqual(attachments, [
      [['vocal', 'backing'], undefined, { trackIds: [0, 0], balance: 0.25 }],
    ]);
    assert.equal(changes, 0);
    assert.equal(box.loads.length, fromLoaded ? 1 : 0);
    assert.equal(box.engine.source, 'live-original.flac');
    await box.engine.play();
    assert.deepEqual(box.plays, [undefined]);
    const delayed = defer();
    box.bridge.attachLanes = () => delayed.promise;
    const stale = box.engine.attachLanes(['old-vocal', 'old-backing']);
    await flush();
    box.engine.adoptPreparedSource('next-live.flac');
    assert.equal(await stale, false);
    assert.deepEqual(cancels, [undefined]);
    delayed.resolve(true);
    await flush();
    assert.equal(box.engine.source, 'next-live.flac');
  }
});

test('附加超时只取消自身，迟到成功不改主轨且仍可 play', async () => {
  const box = await attachmentFixture();
  const attaching = box.engine.attachLanes(['v', 'i'], { timeoutMs: 100 });
  await flush();
  box.timers[0].callback();
  assert.equal(await attaching, false);
  assert.deepEqual(box.cancels, [1]);
  assert.equal(box.engine.sourcePending, false);
  box.attachments[0].resolve(true);
  await flush();
  await box.engine.play();
  assert.deepEqual(box.plays, [1]);
  assert.equal(box.engine.source, 'original.flac');
  assert.equal(box.engine.duration, 123);
  assert.equal(box.changes(), 1);
  assert.equal(box.loads.length, 1);
});

test('同曲旧 timeout 已排入队列也不能取消新附加，旧成功/失败都不认领', async () => {
  for (const fails of [false, true]) {
    const box = await attachmentFixture();
    const old = box.engine.attachLanes(['old-v', 'old-i'], { timeoutMs: 100 });
    await flush();
    const fresh = box.engine.attachLanes(['new-v', 'new-i'], { timeoutMs: 100 });
    await flush();
    assert.equal(await old, false);
    assert.deepEqual(box.cancels, [1], '只取消被替代的旧 job');
    box.timers[0].callback();
    assert.deepEqual(box.cancels, [1], '已失效的 timer 不得取消同 requestId 的新 job');
    if (fails) box.attachments[0].reject(new Error('old canceled'));
    else box.attachments[0].resolve(true);
    await flush();
    box.attachments[1].resolve(true);
    assert.equal(await fresh, true);
    assert.equal(box.engine.sourcePending, false);
    assert.equal(box.changes(), 1);
    await box.engine.play();
  }
});

test('切歌主动取消附加而不额外 begin，旧 timeout 不能取消新歌曲的 job', async () => {
  const box = await attachmentFixture();
  const old = box.engine.attachLanes(['old-v', 'old-i'], { timeoutMs: 100 });
  await flush();
  const load = box.engine.setSource('new.flac');
  await flush();
  assert.equal(await old, false);
  assert.deepEqual(box.cancels, [1]);
  box.loads[1].resolve({ seq: 42, duration: 90 });
  await load;
  const fresh = box.engine.attachLanes(['new-v', 'new-i'], { timeoutMs: 100 });
  await flush();
  box.timers[0].callback();
  assert.deepEqual(box.cancels, [1]);
  assert.equal(box.changes(), 2);
  assert.deepEqual(box.attachments[1].args, [['new-v', 'new-i'], 2, { trackIds: [0, 0] }]);
  box.attachments[1].resolve(true);
  assert.equal(await fresh, true);
  box.attachments[0].resolve(true);
  await flush();
  await box.engine.play();
  assert.equal(box.engine.source, 'new.flac');
  assert.equal(box.engine.duration, 90);
  assert.equal(box.engine.sourcePending, false);
  assert.deepEqual(box.plays, [2]);
});

test('等待 sourceRequest 和 bridge 响应时身份变化都不允许附加认领', async () => {
  const box = await attachmentFixture();
  const request = defer();
  box.engine.sourceRequest = request.promise;
  const waiting = box.engine.attachLanes(['v', 'i']);
  box.engine.beginSourceChange();
  request.resolve(1);
  assert.equal(await waiting, false);
  await flush();
  assert.deepEqual(box.attachments, []);
  assert.deepEqual(box.cancels, []);

  const current = await attachmentFixture();
  const pending = current.engine.attachLanes(['v', 'i']);
  await flush();
  current.engine.loadedSourceIdentity = { seq: 42 };
  current.attachments[0].resolve(true);
  assert.equal(await pending, false);
});

test('seek/换质/关闭/stop 取消独立 job，失败和旧 bridge 都能继续原声播放', async () => {
  for (const action of ['seek', 'switch', 'cancel', 'reset']) {
    const box = await attachmentFixture();
    const pending = box.engine.attachLanes(['v', 'i']);
    await flush();
    if (action === 'seek') {
      box.bridge.seek = async () => {};
      await box.engine.seek(20);
    } else if (action === 'switch') {
      box.bridge.switchSource = async () => [20, 123, 41];
      await box.engine.switchSource('quality.flac');
    } else if (action === 'reset') {
      box.bridge.stop = async () => {};
      box.engine.reset();
    } else box.engine.cancelLaneAttachment();
    assert.equal(await pending, false);
    assert.deepEqual(box.cancels, [1]);
    box.attachments[0].resolve(true);
    await flush();
    if (action !== 'reset') await box.engine.play();
  }
  const box = await attachmentFixture();
  const failed = box.engine.attachLanes(['v', 'i']);
  const rejected = assert.rejects(failed, /network failure/);
  await flush();
  box.attachments[0].reject(new Error('network failure'));
  await rejected;
  const unavailable = box.engine.attachLanes(['v', 'i']);
  await flush();
  box.attachments[1].resolve(false);
  assert.equal(await unavailable, false);
  delete box.bridge.attachLanes;
  await assert.rejects(box.engine.attachLanes(['v', 'i']), /保留原声/);
  await box.engine.play();
  assert.equal(box.engine.sourcePending, false);
  assert.equal(box.loads.length, 1);
  assert.equal(box.engine.duration, 123);
});

test('附加只接受完整两路和有限比例，未 load 主轨不能假成功或自动重载', async () => {
  const box = await attachmentFixture();
  for (const [sources, options] of [
    [['v'], {}],
    [['v', 'i', 'main'], {}],
    [['v', ''], {}],
    [['v', 'i'], { balance: NaN }],
    [['v', 'i'], { balance: Infinity }],
    [['v', 'i'], { balance: -1.01 }],
    [[{ url: 's', audioTrackId: -1 }, 'i'], {}],
  ])
    await assert.rejects(box.engine.attachLanes(sources, options));
  box.engine.beginSourceChange();
  assert.equal(await box.engine.attachLanes(['v', 'i']), false);
  assert.deepEqual(box.attachments, []);
  assert.equal(box.loads.length, 1);
});

test('等待 bridge 前移动 slider 保留最新比例，原声桥照常写入而附加不提前 mute', async () => {
  const box = await attachmentFixture();
  const request = defer();
  box.engine.sourceRequest = request.promise;
  const pending = box.engine.attachLanes(['v', 'i'], { balance: -1 });
  await box.engine.setStemBalance(0.375);
  assert.deepEqual(box.balances, [0.375]);
  assert.deepEqual(box.attachments, []);
  request.resolve(1);
  await flush();
  assert.equal(box.attachments[0].args[2].balance, 0.375);
  box.attachments[0].resolve(true);
  assert.equal(await pending, true);
});
