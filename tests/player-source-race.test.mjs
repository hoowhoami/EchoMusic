import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as loudness from '../src/shared/loudness.ts';
import * as audio from '../src/shared/audio.ts';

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
function controllerFixture(proxy = async () => [], adoptCover = async () => undefined) {
  const { PlayerController } = compile('../src/main/player/controller.ts', {
    electron: { app: {} },
    '../logger': logger,
    './embeddedMetadata': {
      getEmbeddedCoverCache: () => ({ directory: '/cache/embedded-covers', adopt: adoptCover }),
    },
    '../native/logging': compile('../src/main/native/logging.ts', { '../logger': logger }),
    '../networkSettings': {},
    '../storage/persistedStores': {},
    '../networkPolicy': { resolveNativeProxyUrls: proxy },
    '../dohResolver': { getDohResolverUrls: () => [] },
    '../../shared/audioEffectSupport': {},
    '../../shared/audio': audio,
  });
  const controller = new PlayerController();
  const loads = [],
    calls = [];
  const addon = {
    beginSourceChange() {
      calls.push('invalidate');
    },
    setHttpProxies() {},
    loadFile(url, seq) {
      const pending = defer();
      loads.push({ url, seq, ...pending });
      return pending.promise;
    },
    loadMkvTrack(url, track, seq) {
      return this.loadFile(url, seq);
    },
    getState() {
      return { duration: 123 };
    },
    play() {
      calls.push('play');
    },
    playWithFade() {
      calls.push('fade');
      return Promise.resolve();
    },
    cancelFade() {},
    stop() {
      calls.push('stop');
    },
  };
  controller.addon = addon;
  return { controller, addon, loads, calls };
}

test('source switch IPC distinguishes EOF deferral from an unavailable player', async () => {
  const source = readFileSync(new URL('../src/main/ipc/player.ts', import.meta.url), 'utf8');
  const start = source.lastIndexOf(
    '  ipcRegistry.registerHandler(',
    source.indexOf("'player:switch-source'"),
  );
  const end = source.indexOf('  ipcRegistry.registerHandler(', start + 1);
  const code = transformSync(source.slice(start, end), { loader: 'ts' }).code;
  let handler;
  const ref = { current: null };
  new Function('ipcRegistry', 'ref', 'getOutputHost', code)(
    {
      registerHandler(_name, fn) {
        handler = fn;
      },
    },
    ref,
    () => null,
  );
  await assert.rejects(handler(null, 'new'), /播放器未初始化/);
  ref.current = { switchSource: async () => null };
  assert.equal(await handler(null, 'new'), null);
  ref.current = { switchSource: async () => [1, 120, 4] };
  assert.deepEqual(await handler(null, 'new'), [1, 120, 4]);
});

test('a slow native load does not block newer loads and only the latest completion binds', async () => {
  const { controller, loads, calls } = controllerFixture();
  const oldRequest = controller.beginSourceChange();
  const oldLoad = controller.loadFile('old', oldRequest);
  await flush();
  const request = controller.beginSourceChange();
  const newLoad = controller.loadMkvTrack('new', 2, request);
  await flush();
  assert.deepEqual(
    loads.map((x) => x.url),
    ['old', 'new'],
  );
  loads[1].resolve();
  const result = await newLoad;
  assert.equal(result.seq, loads[1].seq);
  loads[0].resolve();
  assert.equal(await oldLoad, null);
  await controller.play(oldRequest);
  await controller.play(request);
  assert.deepEqual(calls, ['invalidate', 'invalidate', 'play']);
  const events = [];
  controller.on('time-update', (x) => events.push(x.time));
  controller.handleAddonEvent({ event: 'time-update', time: 90, trackSeq: loads[0].seq });
  controller.handleAddonEvent({ event: 'time-update', time: 1, trackSeq: result.seq });
  assert.deepEqual(events, [1]);
});

test('慢三路原生装载被快速切歌取代，新歌成功后旧成功或失败都不能改会话', async () => {
  for (const oldFails of [false, true]) {
    const { controller, addon, loads, calls } = controllerFixture();
    addon.loadLanes = (urls, seq) => addon.loadFile(urls[0], seq);
    const oldId = controller.beginSourceChange();
    const old = controller.loadLanes(['old', 'old-vocals', 'old-backing'], oldId);
    const obsolete = oldFails ? assert.rejects(old, /old canceled/) : old;
    await flush();
    const currentId = controller.beginSourceChange();
    const current = controller.loadLanes(['new', 'new-vocals', 'new-backing'], currentId);
    await flush();
    assert.deepEqual(
      loads.map((load) => load.url),
      ['old', 'new'],
    );
    loads[1].resolve();
    const result = await current;
    await controller.play(currentId);
    if (oldFails) loads[0].reject(new Error('old canceled'));
    else loads[0].resolve();
    assert.equal(await obsolete, oldFails ? undefined : null);
    assert.equal(controller.pendingLoadSeq, null);
    assert.equal(controller.activeTrackSeq, result.seq);
    assert.equal(controller.getState().path, 'new');
    assert.deepEqual(controller.activeLanes, ['new', 'new-vocals', 'new-backing']);
    await controller.play(oldId);
    assert.deepEqual(calls, ['invalidate', 'invalidate', 'play']);
  }
});

test('12 rapid requests coalesce even when proxy resolution completes out of order', async () => {
  const proxies = new Map();
  const { controller, loads } = controllerFixture((url) => {
    const pending = defer();
    proxies.set(url, pending);
    return pending.promise;
  });
  const pending = [];
  for (let i = 0; i < 12; i++)
    pending.push(controller.loadFile(String(i), controller.beginSourceChange()));
  proxies.get('11').resolve([]);
  await flush();
  loads[0].resolve();
  assert.ok(await pending[11]);
  for (let i = 10; i >= 0; i--) proxies.get(String(i)).resolve([]);
  assert.deepEqual((await Promise.all(pending)).slice(0, 11), Array(11).fill(null));
  assert.deepEqual(
    loads.map((x) => x.url),
    ['11'],
  );
});

test('a queued old fade is dropped and native start failures reach the caller', async () => {
  const { controller, addon, calls } = controllerFixture();
  const blocker = defer();
  controller.commandQueue = blocker.promise;
  const oldFade = controller.playWithFade(50, 1000);
  controller.beginSourceChange();
  blocker.resolve();
  await oldFade;
  assert.deepEqual(calls, ['invalidate']);
  controller.pendingLoadSeq = null;
  addon.playWithFade = async () => {
    throw new Error('no audio source loaded');
  };
  await assert.rejects(controller.playWithFade(50, 1000), /no audio source loaded/);
});

test('stop supersedes an in-flight load instead of waiting behind it', async () => {
  const { controller, loads, calls } = controllerFixture();
  const pending = controller.loadFile('old', controller.beginSourceChange());
  await flush();
  await controller.stop();
  assert.equal(calls.at(-1), 'stop');
  loads[0].resolve();
  assert.equal(await pending, null);
});

test('quality switches retain the live timeline even if their renderer acknowledgement is superseded', async () => {
  const { controller, addon, loads } = controllerFixture();
  const loading = controller.loadFile('ordinary');
  await flush();
  loads[0].resolve();
  const { seq } = await loading;
  const switches = [];
  addon.switchSource = (url, _trackId, trackSeq) => {
    const pending = defer();
    switches.push({ url, trackSeq, ...pending });
    return pending.promise;
  };
  const times = [];
  controller.on('time-update', (event) => times.push(event));
  const vpt = controller.switchSource('vpt');
  await flush();
  const ordinary = controller.switchSource('ordinary');
  const obsolete = assert.rejects(vpt, /superseded/);
  await flush();
  switches[0].resolve([20, 120]);
  await obsolete;
  controller.handleAddonEvent({ event: 'time-update', time: 21, trackSeq: switches[0].trackSeq });
  switches[1].resolve([22, 120]);
  assert.equal((await ordinary)[2], seq);
  controller.handleAddonEvent({ event: 'time-update', time: 23, trackSeq: switches[1].trackSeq });
  assert.deepEqual(
    times.map((event) => [event.time, event.trackSeq]),
    [
      [21, seq],
      [23, seq],
    ],
  );
});

test('a delayed proxy lookup cannot launch an older quality switch after the latest choice', async () => {
  const proxies = new Map();
  const { controller, addon } = controllerFixture((url) => {
    const pending = defer();
    proxies.set(url, pending);
    return pending.promise;
  });
  const switched = [];
  addon.switchSource = async (url) => {
    switched.push(url);
    return [20, 120];
  };
  const old = controller.switchSource('vpt');
  const obsolete = assert.rejects(old, /superseded/);
  const current = controller.switchSource('ordinary');
  proxies.get('ordinary').resolve([]);
  await current;
  proxies.get('vpt').resolve([]);
  await obsolete;
  assert.deepEqual(switched, ['ordinary']);
});

test('a quality acknowledgement cannot roll back an automatic next-track boundary', async () => {
  const { controller, addon } = controllerFixture();
  controller.activeTrackSeq = 4;
  const pending = defer();
  addon.switchSource = () => pending.promise;
  const switched = controller.switchSource('vpt');
  const obsolete = assert.rejects(switched, /superseded/);
  await flush();
  controller.handleAddonEvent({ event: 'time-update', time: 1, trackSeq: 5 });
  pending.resolve([20, 120]);
  await obsolete;
  assert.equal(controller.activeTrackSeq, 5);
});

test('only a current-track EOF defers a source switch without mutating controller state', async () => {
  const { controller, addon } = controllerFixture();
  controller.activeTrackSeq = 4;
  controller.state.path = 'old';
  const before = { ...controller.state };
  addon.switchSource = async () => {
    throw new Error('source switch deferred: current track ended');
  };
  assert.equal(await controller.switchSource('new'), null);
  assert.deepEqual(controller.state, before);
  assert.equal(controller.activeTrackSeq, 4);
  for (const message of [
    'source switch preparation unavailable: command queue full',
    'source switch preparation unavailable: decoder disconnected',
    'source switch preparation timed out',
  ]) {
    addon.switchSource = async () => {
      throw new Error(message);
    };
    await assert.rejects(controller.switchSource('new'), { message });
  }
  const pending = defer();
  addon.switchSource = () => pending.promise;
  const old = controller.switchSource('new');
  const rejected = assert.rejects(old, /superseded/);
  await flush();
  controller.activeTrackSeq = 5;
  pending.reject(new Error('source switch deferred: current track ended'));
  await rejected;
  assert.equal(controller.activeTrackSeq, 5);
});

function engineFixture() {
  const handlers = {},
    loads = [],
    calls = [];
  let request = 0;
  const api = new Proxy(
    {
      beginSourceChange: async () => ++request,
      async loadLanes(urls, requestId, startPosition, options) {
        calls.push(['lanes', urls, requestId, startPosition, options]);
        return { seq: requestId, duration: 45 };
      },
      async setStemBalance(position) {
        calls.push(['balance', position]);
      },
      async prepareNextSource(...args) {
        calls.push(['prepare', ...args]);
        return 101;
      },
      load(url, requestId) {
        const pending = defer();
        loads.push({ url, requestId, ...pending });
        return pending.promise;
      },
      switchSource(url) {
        const pending = defer();
        loads.push({ url, ...pending });
        return pending.promise;
      },
      play: async (requestId) => calls.push(['play', requestId]),
      playWithFade: async (_volume, _duration, requestId) => calls.push(['fade', requestId]),
      stop: async () => {},
      setNormalizationGain: async (gain) => calls.push(['normalization', gain]),
    },
    {
      get(target, name) {
        if (String(name).startsWith('on'))
          return (fn) => {
            handlers[name] = fn;
            return () => {};
          };
        return target[name];
      },
    },
  );
  const { PlayerEngine } = compile(
    '../src/renderer/utils/player.ts',
    {
      './logger': logger,
      '../../shared/loudness': loudness,
      '../../shared/audio': audio,
      '../../shared/playback': { DEFAULT_PLAYER_VOLUME: 50 },
    },
    { electron: { player: api }, setTimeout, clearTimeout },
  );
  const engine = new PlayerEngine();
  return { engine, api, handlers, loads, calls };
}

test('prepared loudness adoption updates the cache without overwriting native overlap gains', () => {
  const { engine, calls } = engineFixture();
  const a = { lufs: -10, peak: null, gain: 0 };
  const b = { lufs: -8, peak: null, gain: 0 };
  engine.setVolumeNormalization(true);
  engine.applyTrackLoudness(a);
  assert.equal(calls.filter(([name]) => name === 'normalization').length, 1);
  engine.adoptPreparedTrackLoudness(b);
  assert.ok(Math.abs(engine.normalizationGainDb - -6) < 1e-6);
  assert.equal(calls.filter(([name]) => name === 'normalization').length, 1);
  engine.setReferenceLufs(-16);
  assert.deepEqual(calls.at(-1), ['normalization', -8], 'reference changes use B metadata');
  engine.adoptPreparedTrackLoudness(null);
  assert.equal(engine.normalizationGainDb, 0);
  assert.equal(calls.filter(([name]) => name === 'normalization').length, 2);
  engine.applyTrackLoudness(a);
  assert.deepEqual(calls.at(-1), ['normalization', -6], 'ordinary loads still issue a gain update');
});

test('adopting while normalization is disabled retains metadata for a later enable', () => {
  const { engine, calls } = engineFixture();
  engine.adoptPreparedTrackLoudness({ lufs: -8, peak: null, gain: 0 });
  assert.equal(engine.normalizationGainDb, 0);
  assert.equal(calls.filter(([name]) => name === 'normalization').length, 0);
  engine.setVolumeNormalization(true);
  assert.deepEqual(calls.at(-1), ['normalization', -6]);
});

test('old file-loaded during URL resolution cannot bind; load acknowledgement restores progress without an event', async () => {
  const { engine, handlers, loads } = engineFixture();
  const files = [],
    times = [];
  engine.setEvents({ fileLoaded: (x) => files.push(x.seq), timeUpdate: (t) => times.push(t) });
  engine.beginSourceChange();
  handlers.onFileLoaded({ path: 'old', seq: 1 });
  handlers.onTimeUpdate({ time: 90, trackSeq: 1 });
  assert.deepEqual(files, []);
  assert.deepEqual(times, []);
  const pending = engine.setSource('new');
  await flush();
  handlers.onFileLoaded({ path: 'new', seq: 2 });
  assert.deepEqual(files, []);
  loads[0].resolve({ seq: 2, duration: 100 });
  await pending;
  assert.deepEqual(files, [2]);
  handlers.onTimeUpdate({ time: 0.25, trackSeq: 2 });
  assert.deepEqual(times, [0.25]);
  assert.equal(engine.duration, 100);
});

test('an obsolete load acknowledgement cannot clear the latest load guard', async () => {
  const { engine, handlers, loads, calls } = engineFixture();
  const files = [],
    times = [];
  engine.setEvents({ fileLoaded: (x) => files.push(x.seq), timeUpdate: (t) => times.push(t) });
  const old = engine.setSource('old');
  await flush();
  const current = engine.setSource('new');
  await flush();
  loads[0].resolve({ seq: 1, duration: 50 });
  await old;
  handlers.onTimeUpdate({ time: 91, trackSeq: 1 });
  assert.deepEqual(files, []);
  assert.deepEqual(times, []);
  loads[1].resolve({ seq: 2, duration: 123 });
  await current;
  await engine.play({ fadeIn: true });
  assert.deepEqual(files, [2]);
  assert.deepEqual(calls, [['fade', loads[1].requestId]]);
});

test('late quality switch acknowledgement cannot replace the latest engine source', async () => {
  const { engine, loads } = engineFixture();
  const old = engine.switchSource('vpt');
  const current = engine.switchSource('ordinary');
  loads[1].resolve([22, 120, 4]);
  assert.equal(await current, 4);
  loads[0].resolve([20, 120, 4]);
  assert.equal(await old, undefined);
  assert.equal(engine.source, 'ordinary');
});

test('EOF deferral leaves the engine source unchanged and missing acknowledgements still fail', async () => {
  const { engine, loads } = engineFixture();
  const before = engine.source;
  const deferred = engine.switchSource('new');
  loads[0].resolve(null);
  assert.equal(await deferred, null);
  assert.equal(engine.source, before);
  const missing = engine.switchSource('new');
  loads[1].resolve(undefined);
  await assert.rejects(missing, /did not complete/);
});

test('EOF carries native identity through controller and engine; old tracks and seek generations are rejected', () => {
  const { controller } = controllerFixture();
  const { engine, handlers } = engineFixture();
  const ends = [];
  engine.setEvents({ ended: (context) => ends.push(context) });
  controller.on('playback-end', (reason, context) => handlers.onPlaybackEnd(reason, context));
  controller.activeTrackSeq = 2;
  controller.activeGeneration = 3;
  controller.handleAddonEvent({ event: 'playback-end', reason: 'eof', trackSeq: 1, generation: 3 });
  controller.handleAddonEvent({ event: 'playback-end', reason: 'eof', trackSeq: 2, generation: 2 });
  assert.deepEqual(ends, []);
  controller.handleAddonEvent({ event: 'playback-end', reason: 'eof', trackSeq: 2, generation: 3 });
  assert.deepEqual(ends, [{ trackSeq: 2, generation: 3 }]);
});

test('renderer discards residual outgoing EOF and repeated EOF after an adopted FM boundary', () => {
  const source = readFileSync(new URL('../src/renderer/stores/player.ts', import.meta.url), 'utf8');
  const start = source.indexOf('        ended: (payload) => {');
  const end = source.indexOf('        play: (payload)', start);
  assert.ok(start >= 0 && end > start);
  const state = {
    currentTrackId: 'b',
    nativeTrackSeq: 2,
    awaitingTrackLoad: false,
    playbackEnded: false,
  };
  let advances = 0;
  let endings = 0;
  const events = new Function(
    'state',
    'isCurrentNativePlaybackContext',
    'setEnginePlaybackStatus',
    'sleepTimer',
    'emitPlayerEvent',
    'handlePlaybackEnded',
    'abLoopManager',
    `return ({${source.slice(start, end)}});`,
  )(
    state,
    (payload) => payload.trackSeq === state.nativeTrackSeq,
    () => {},
    {
      trackEnded: () => {
        endings++;
        return false;
      },
    },
    () => {},
    () => advances++,
    { restartAtEnd: () => false },
  );
  events.ended({ trackSeq: 1 });
  assert.equal(endings, 0);
  assert.equal(advances, 0);
  events.ended({ trackSeq: 2 });
  events.ended({ trackSeq: 2 });
  assert.equal(endings, 1);
  assert.equal(advances, 1);
  state.currentTrackId = null;
  state.playbackEnded = false;
  events.ended({ trackSeq: 2 });
  assert.equal(advances, 1, 'a residual EOF after stop cannot restart FM');
});

test('controller exports current native tags and caches only requested artwork', async () => {
  const puts = [];
  const { controller, addon } = controllerFixture(undefined, async (data) => {
    puts.push(data);
    return 'echo-player-cover://artwork/cover.png';
  });
  controller.activeTrackSeq = 71;
  controller.pendingLoadSeq = null;
  const coverFile = 'cached-cover.png';
  const reads = [];
  addon.getEmbeddedMetadata = (seq, cacheDir) => {
    reads.push([seq, cacheDir]);
    return { title: 'Title', artist: 'Singer', album: 'Album', lyric: '[00:01]Lyrics', coverFile };
  };
  const text = await controller.getEmbeddedMetadata(71, false);
  assert.equal(text.lyric, '[00:01]Lyrics');
  assert.equal(text.coverUrl, undefined);
  assert.equal(puts.length, 0);
  const all = await controller.getEmbeddedMetadata(71, true);
  assert.equal(all.coverUrl, 'echo-player-cover://artwork/cover.png');
  assert.deepEqual(puts, [coverFile]);
  assert.equal(await controller.getEmbeddedMetadata(70, true), null);
  assert.deepEqual(reads, [
    [71, undefined],
    [71, '/cache/embedded-covers'],
  ]);
});

test('cover persistence failure retains tags; source changes discard a pending export', async () => {
  const pending = defer();
  const { controller, addon } = controllerFixture(undefined, () => pending.promise);
  controller.activeTrackSeq = 71;
  controller.pendingLoadSeq = null;
  addon.getEmbeddedMetadata = () => ({ artist: 'Singer', coverFile: 'cached-cover.png' });
  const first = controller.getEmbeddedMetadata(71, true);
  await flush();
  pending.reject(new Error('disk unavailable'));
  assert.equal((await first).artist, 'Singer');
  const gate = defer();
  const next = controllerFixture(undefined, () => gate.promise);
  next.controller.activeTrackSeq = 72;
  next.controller.pendingLoadSeq = null;
  next.addon.getEmbeddedMetadata = addon.getEmbeddedMetadata;
  const stale = next.controller.getEmbeddedMetadata(72, true);
  await flush();
  next.controller.pendingLoadSeq = 73;
  gate.resolve('echo-player-cover://artwork/stale.png');
  assert.equal(await stale, null);
});

test('late native artwork is still counted in the disk budget without updating another track', async () => {
  const gate = defer();
  const adopted = [];
  const { controller, addon } = controllerFixture(undefined, async (name) => {
    adopted.push(name);
    return 'echo-player-cover://artwork/late.png';
  });
  controller.activeTrackSeq = 71;
  controller.pendingLoadSeq = null;
  addon.getEmbeddedMetadata = () => gate.promise;
  const pending = controller.getEmbeddedMetadata(71, true);
  controller.pendingLoadSeq = 72;
  gate.resolve({ artist: 'Old singer', coverFile: 'late.png' });
  assert.equal(await pending, null);
  assert.deepEqual(adopted, ['late.png']);
});

test('multi-source loads keep the main sequence and volume writes bypass pending opens', async () => {
  const { controller, addon, calls } = controllerFixture();
  const pending = defer();
  addon.loadLanes = async (urls, seq, position) => {
    calls.push([urls, seq, position]);
    await pending.promise;
  };
  addon.getLaneState = () => ({ paused: true });
  addon.replaceLane = async (...args) => calls.push(args);
  addon.setLaneVolume = (...args) => calls.push(args);
  const load = controller.loadLanes(['a', 'b', 'c'], undefined, 1.25);
  await flush();
  controller.setLaneVolume(2, 125);
  assert.deepEqual(calls.at(-1), [2, 125]);
  pending.resolve();
  const loaded = await load;
  assert.deepEqual(calls[1], [['a', 'b', 'c'], loaded.seq, 1.25]);
  await controller.replaceLane(1, 'd');
  assert.deepEqual(calls.at(-1), [1, 'd', loaded.seq]);
  assert.throws(() => controller.setLaneVolume(3, 1));
  await assert.rejects(controller.loadLanes(['a']));
});

test('a superseded multi-source request cannot adopt a stale proxy result', async () => {
  const resolving = defer();
  const { controller, addon } = controllerFixture(() => resolving.promise);
  addon.loadLanes = () => assert.fail('stale load was submitted');
  const pending = controller.loadLanes(['https://audio.invalid/a', 'b']);
  controller.beginSourceChange();
  resolving.resolve(['']);
  assert.equal(await pending, null);
});

test('the stem slider moves without reloading a shared MKV or advancing the source sequence', async () => {
  const { engine, calls } = engineFixture();
  await engine.loadStems(
    'original',
    { url: 'stems.mkv', audioTrackId: 2 },
    { url: 'stems.mkv', audioTrackId: 1 },
    0,
    12.5,
  );
  for (const position of [-1, -0.25, 0, 0.375, 1]) await engine.setStemBalance(position);
  assert.deepEqual(calls, [
    ['lanes', ['original', 'stems.mkv', 'stems.mkv'], 1, 12.5, { trackIds: [0, 2, 1], balance: 0 }],
    ...[-1, -0.25, 0, 0.375, 1].map((value) => ['balance', value]),
  ]);
});

test('过渡预加载从渲染引擎到原生保留同地址分轨及音轨编号', async () => {
  const { engine, calls } = engineFixture();
  const auxSources = [
    { url: 'stems.mkv', audioTrackId: 2 },
    { url: 'stems.mkv', audioTrackId: 1 },
  ];
  assert.equal(
    await engine.prepareNextSource({ url: 'original.flac', audioTrackId: 3 }, 7, -2, auxSources),
    101,
  );
  assert.deepEqual(calls, [
    ['prepare', 'original.flac', 7, 3, -2, ['stems.mkv', 'stems.mkv'], [2, 1]],
  ]);

  const { controller, addon } = controllerFixture();
  const prepared = [];
  addon.prepareNextSource = async (...args) => {
    prepared.push(args);
    return true;
  };
  const seq = await controller.prepareNextSource(
    'original.flac',
    7,
    3,
    -2,
    ['stems.mkv', 'stems.mkv'],
    [2, 1],
  );
  assert.deepEqual(prepared, [
    ['original.flac', 3, seq, 7, -2, ['stems.mkv', 'stems.mkv'], [2, 1]],
  ]);
});

test('独立分轨与单路过渡继续使用默认音轨', async () => {
  const { engine, calls } = engineFixture();
  await engine.prepareNextSource({ url: 'original.flac' }, 7, 0, [
    { url: 'vocal.flac' },
    { url: 'accompaniment.flac' },
  ]);
  await engine.prepareNextSource({ url: 'original.flac' }, 8);
  assert.deepEqual(calls, [
    ['prepare', 'original.flac', 7, null, 0, ['vocal.flac', 'accompaniment.flac'], [0, 0]],
    ['prepare', 'original.flac', 8, null, 0, null, null],
  ]);
  const { controller, addon } = controllerFixture();
  addon.prepareNextSource = async (...args) => {
    assert.deepEqual(args.slice(-2), [
      ['vocal.flac', 'accompaniment.flac'],
      [0, 0],
    ]);
    return true;
  };
  assert.equal(
    typeof (await controller.prepareNextSource('original.flac', 7, null, 0, [
      'vocal.flac',
      'accompaniment.flac',
    ])),
    'number',
  );
});

test('过渡分轨映射不完整时拒绝准备而不静默选错音轨', async () => {
  const { controller, addon } = controllerFixture();
  addon.prepareNextSource = () => assert.fail('无效映射不能进入原生准备');
  for (const [urls, ids] of [
    [['stems.mkv', 'stems.mkv'], [2]],
    [
      ['', 'stems.mkv'],
      [2, 1],
    ],
    [
      ['stems.mkv', 'stems.mkv'],
      [257, 1],
    ],
    [
      ['stems.mkv', 'stems.mkv'],
      [2, -1],
    ],
  ])
    await assert.rejects(controller.prepareNextSource('original.flac', 7, null, 0, urls, ids));
});

test('过渡预加载 IPC 与 preload 透传分轨音轨编号', async () => {
  const source = readFileSync(new URL('../src/main/ipc/player.ts', import.meta.url), 'utf8');
  const start = source.lastIndexOf(
    '  ipcRegistry.registerHandler(',
    source.indexOf("'player:prepare-next-source'"),
  );
  const end = source.indexOf('  ipcRegistry.registerHandler(', start + 1);
  const code = transformSync(source.slice(start, end), { loader: 'ts' }).code;
  let handler;
  const calls = [];
  const ref = { current: { prepareNextSource: async (...args) => (calls.push(args), 101) } };
  new Function('ipcRegistry', 'ref', 'getOutputHost', code)(
    { registerHandler: (_name, fn) => (handler = fn) },
    ref,
    () => null,
  );
  const args = [
    'original.flac',
    7,
    null,
    0,
    ['stems.mkv', 'stems.mkv'],
    [2, 1],
    [
      ['stems.mkv', 'backup.mkv'],
      ['stems.mkv', 'backup.mkv'],
    ],
  ];
  assert.equal(await handler(null, ...args), 101);
  assert.deepEqual(calls, [args]);

  const preload = readFileSync(new URL('../src/preload/index.ts', import.meta.url), 'utf8');
  const preloadStart = preload.indexOf('    prepareNextSource: (');
  const preloadEnd = preload.indexOf('    clearPreparedNextSource:', preloadStart);
  const bridge = transformSync(`({${preload.slice(preloadStart, preloadEnd)}})`, {
    loader: 'ts',
  }).code;
  const invokeCalls = [];
  const api = new Function('ipcRenderer', `return ${bridge}`)({
    invoke: async (...args) => (invokeCalls.push(args), 101),
  });
  assert.equal(await api.prepareNextSource(...args), 101);
  assert.deepEqual(invokeCalls, [['player:prepare-next-source', ...args]]);
  // Omitting the new parameter preserves the legacy bridge call shape.
  await handler(null, ...args.slice(0, 6));
  await api.prepareNextSource(...args.slice(0, 6));
  assert.deepEqual(calls.at(-1), args.slice(0, 6));
  assert.deepEqual(invokeCalls.at(-1), ['player:prepare-next-source', ...args.slice(0, 6)]);

  const { controller, addon } = controllerFixture();
  const nativeCalls = [];
  addon.prepareNextSource = async (...nativeArgs) => (nativeCalls.push(nativeArgs), true);
  ref.current = controller;
  const nativeBridge = new Function('ipcRenderer', `return ${bridge}`)({
    invoke: async (_channel, ...request) => handler(null, ...request),
  });
  const { engine, api: engineApi } = engineFixture();
  engineApi.prepareNextSource = nativeBridge.prepareNextSource;
  const seq = await engine.prepareNextSource(
    { url: args[0] },
    args[1],
    args[3],
    [
      { url: args[4][0], audioTrackId: 2 },
      { url: args[4][1], audioTrackId: 1 },
    ],
    args[6],
  );
  assert.deepEqual(nativeCalls, [
    [args[0], null, seq, args[1], args[3], args[4], args[5], args[6]],
  ]);
});

test('initial stem balance is published before the native load, including coincident URLs', async () => {
  const { controller, addon, calls } = controllerFixture();
  addon.loadLanes = async (...args) => calls.push(['lanes', ...args]);
  addon.setStemBalance = (value) => calls.push(['balance', value]);
  const urls = ['a', 'b', 'b'];
  const loaded = await controller.loadLanes(urls, undefined, 2, {
    trackIds: [0, 2, 1],
    balance: -0.125,
  });
  assert.deepEqual(calls, [
    'invalidate',
    ['balance', -0.125],
    ['lanes', urls, loaded.seq, 2, [0, 2, 1]],
  ]);
  assert.throws(() => controller.setStemBalance(Number.NaN));
});

test('moving the slider during proxy resolution supersedes the initial balance', async () => {
  const resolving = defer();
  const { controller, addon, calls } = controllerFixture(() => resolving.promise);
  addon.setStemBalance = (value) => calls.push(['balance', value]);
  addon.loadLanes = async () => calls.push('loaded');
  const pending = controller.loadLanes(['https://audio.invalid/a', 'v', 'i'], undefined, 0, {
    balance: 0,
  });
  controller.setStemBalance(0.625);
  resolving.resolve(['']);
  await pending;
  assert.deepEqual(calls, ['invalidate', ['balance', 0], ['balance', 0.625], 'loaded']);
  await assert.rejects(controller.loadLanes(['a', 'b'], undefined, 0, { trackIds: [2] }));
});

test('engine setLanes loads track ids together', async () => {
  const { engine, calls } = engineFixture();
  await engine.setLanes([{ url: 'original.flac' }, { url: 'stems.mkv', audioTrackId: 1 }], {
    force: true,
    startPosition: 3.5,
  });
  assert.deepEqual(calls.at(-1), [
    'lanes',
    ['original.flac', 'stems.mkv'],
    1,
    3.5,
    { trackIds: [0, 1] },
  ]);
});

test('engine setLanes forwards the initial stem balance for three lanes', async () => {
  const { engine, calls } = engineFixture();
  await engine.setLanes(
    ['original.flac', { url: 'stems.mkv', audioTrackId: 2 }, { url: 'stems.mkv', audioTrackId: 1 }],
    { force: true, balance: -0.25 },
  );
  assert.deepEqual(calls.at(-1), [
    'lanes',
    ['original.flac', 'stems.mkv', 'stems.mkv'],
    1,
    undefined,
    { trackIds: [0, 2, 1], balance: -0.25 },
  ]);
  await assert.rejects(
    engine.setLanes(['original.flac', 'stems.mkv'], { force: true, balance: 0 }),
    /伴唱/,
  );
});

test('过渡和多路加载完整候选去重仅限槽内，同 MKV 的音轨不合并', async () => {
  const sources = [
    { url: 'stems.mkv', audioTrackId: 2 },
    { url: 'stems.mkv', audioTrackId: 1 },
  ];
  const candidates = [
    ['stems.mkv', 'backup.mkv', 'backup.mkv'],
    ['backup.mkv', 'stems.mkv'],
  ];
  const expected = [
    ['stems.mkv', 'backup.mkv'],
    ['stems.mkv', 'backup.mkv'],
  ];
  const { engine, api } = engineFixture();
  const { controller, addon } = controllerFixture();
  const prepared = [];
  addon.prepareNextSource = async (...args) => (prepared.push(args), true);
  api.prepareNextSource = (...args) => controller.prepareNextSource(...args);
  const seq = await engine.prepareNextSource({ url: 'original.flac' }, 7, -2, sources, candidates);
  assert.deepEqual(prepared, [
    ['original.flac', null, seq, 7, -2, ['stems.mkv', 'stems.mkv'], [2, 1], expected],
  ]);
  const lanes = [];
  addon.loadLanes = async (...args) => lanes.push(args);
  const loaded = await controller.loadLanes(
    ['original.flac', 'stems.mkv', 'stems.mkv'],
    undefined,
    12,
    {
      trackIds: [0, 2, 1],
      candidateUrls: [['original.flac'], ...candidates],
    },
  );
  assert.deepEqual(lanes, [
    [
      ['original.flac', 'stems.mkv', 'stems.mkv'],
      loaded.seq,
      12,
      [0, 2, 1],
      [['original.flac'], ...expected],
    ],
  ]);
  assert.deepEqual(candidates, [
    ['stems.mkv', 'backup.mkv', 'backup.mkv'],
    ['backup.mkv', 'stems.mkv'],
  ]);
});

test('无效候选映射在 renderer/controller 拒绝，不过滤空项也不改变音轨槽位', async () => {
  const box = await loadedController();
  const { engine, api } = engineFixture();
  engine.adoptPreparedSource('original.flac');
  api.attachLanes = () => assert.fail('invalid attachment reached bridge');
  api.cancelLaneAttachment = async () => {};
  api.prepareNextSource = () => assert.fail('invalid transition reached bridge');
  box.addon.prepareNextSource = () => assert.fail('invalid transition reached native');
  box.addon.loadLanes = () => assert.fail('invalid load reached native');
  const sources = [
    { url: 'stems.mkv', audioTrackId: 2 },
    { url: 'stems.mkv', audioTrackId: 1 },
  ];
  for (const candidates of [
    null,
    [],
    [['stems.mkv']],
    [['stems.mkv'], []],
    [['stems.mkv'], ['']],
    [['stems.mkv'], [42]],
    [['stems.mkv'], ['   ']],
    [['stems.mkv'], 'backup.mkv'],
    new Array(2),
    [['stems.mkv'], new Array(1)],
  ]) {
    await assert.rejects(engine.attachLanes(sources, { candidateUrls: candidates }), /备用候选/);
    await assert.rejects(
      engine.prepareNextSource({ url: 'original.flac' }, 7, 0, sources, candidates),
      /备用候选/,
    );
    await assert.rejects(
      box.controller.attachLanes(['stems.mkv', 'stems.mkv'], box.requestId, {
        candidateUrls: candidates,
      }),
      /备用候选/,
    );
    await assert.rejects(
      box.controller.prepareNextSource(
        'original.flac',
        7,
        null,
        0,
        ['stems.mkv', 'stems.mkv'],
        [2, 1],
        candidates,
      ),
      /备用候选/,
    );
    await assert.rejects(
      box.controller.loadLanes(['stems.mkv', 'stems.mkv'], undefined, 0, {
        candidateUrls: candidates,
      }),
      /备用候选/,
    );
  }
  await assert.rejects(
    engine.prepareNextSource({ url: 'original.flac' }, 7, 0, [{ url: '' }, sources[1]]),
    /无效/,
  );
  assert.deepEqual(box.attachments, []);
  assert.equal(box.loads.length, 1);
});

test('附加/过渡代理校验覆盖所有备用和原声，备用代理不一致不能回退绕过校验', async () => {
  for (const mode of ['attach', 'prepare', 'load']) {
    const checked = [];
    const box = await loadedController((url) => {
      checked.push(url);
      return Promise.resolve(url.includes('backup') ? ['different-proxy'] : ['main-proxy']);
    });
    const original = 'https://audio.test/original.flac';
    const stem = 'https://audio.test/stems.mkv';
    const backup = 'https://backup.test/stems.mkv';
    const candidates = [
      [stem, backup],
      [stem, backup],
    ];
    box.controller.state.path = original;
    checked.length = 0;
    box.addon.prepareNextSource = () => assert.fail('inconsistent proxy reached native');
    box.addon.loadLanes = () => assert.fail('inconsistent proxy reached native');
    const task =
      mode === 'attach'
        ? box.controller.attachLanes([stem, stem], box.requestId, {
            trackIds: [2, 1],
            candidateUrls: candidates,
          })
        : mode === 'prepare'
          ? box.controller.prepareNextSource(original, 7, null, 0, [stem, stem], [2, 1], candidates)
          : box.controller.loadLanes([original, stem, stem], undefined, 0, {
              trackIds: [0, 2, 1],
              candidateUrls: [[original], ...candidates],
            });
    await assert.rejects(task, /一致的代理/);
    assert.deepEqual(checked, [original, stem, backup, stem, backup]);
    assert.deepEqual(box.attachments, []);
    assert.equal(box.loads.length, 1);
  }
});

test('有备用候选时保留当前原生错误，旧取消和迟到代理失败不能覆盖新过渡', async () => {
  const proxy = defer();
  const { controller, addon } = controllerFixture((url) =>
    url.includes('old-backup') ? proxy.promise : Promise.resolve(['']),
  );
  let request = 6;
  addon.beginNextSourcePreparation = () => ++request;
  addon.cancelNextSourcePreparation = () => true;
  const submitted = [];
  addon.prepareNextSource = async (...args) => (submitted.push(args), true);
  const oldId = controller.beginNextSourcePreparation();
  const old = controller.prepareNextSource(
    'original.flac',
    oldId,
    null,
    0,
    ['stems.mkv', 'stems.mkv'],
    [2, 1],
    [['stems.mkv', 'https://old-backup.test/stems.mkv'], ['stems.mkv']],
  );
  const newId = controller.beginNextSourcePreparation();
  controller.cancelNextSourcePreparation(oldId);
  const current = await controller.prepareNextSource(
    'new.flac',
    newId,
    null,
    0,
    ['stems.mkv', 'stems.mkv'],
    [2, 1],
    [
      ['stems.mkv', 'backup.mkv'],
      ['stems.mkv', 'backup.mkv'],
    ],
  );
  assert.equal(typeof current, 'number');
  proxy.reject(new Error('obsolete proxy lookup failed'));
  assert.equal(await old, null);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0][3], newId);
  const failure = new Error('auxiliary decoder unavailable');
  addon.prepareNextSource = async () => {
    throw failure;
  };
  await assert.rejects(
    controller.prepareNextSource(
      'new.flac',
      newId,
      null,
      0,
      ['stems.mkv', 'stems.mkv'],
      [2, 1],
      [
        ['stems.mkv', 'backup.mkv'],
        ['stems.mkv', 'backup.mkv'],
      ],
    ),
    (error) => error === failure,
  );
});

test('备用代理等待和原生过渡完成后保留取消/换源/seek/switch 代次门禁', async () => {
  for (const stage of ['proxy', 'native-success', 'native-error']) {
    for (const action of ['cancel', 'clear', 'source', 'seek', 'switch', 'newer']) {
      const proxy = defer();
      const native = defer();
      const box = await loadedController((url) =>
        url.includes('backup') ? proxy.promise : Promise.resolve(['']),
      );
      const submitted = [];
      let nextId = 6;
      box.addon.beginNextSourcePreparation = () => ++nextId;
      box.addon.cancelNextSourcePreparation = () => true;
      box.addon.clearPreparedNextSource = () => {};
      box.addon.prepareNextSource = (...args) => (submitted.push(args), native.promise);
      const id = box.controller.beginNextSourcePreparation();
      const pending = box.controller.prepareNextSource(
        'original.flac',
        id,
        null,
        0,
        ['stems.mkv', 'stems.mkv'],
        [2, 1],
        [['stems.mkv', 'https://backup.test/stems.mkv'], ['stems.mkv']],
      );
      if (stage !== 'proxy') {
        proxy.resolve(['']);
        await flush();
      }
      if (action === 'cancel') box.controller.cancelNextSourcePreparation(id);
      else if (action === 'clear') box.controller.clearPreparedNextSource();
      else if (action === 'source') box.controller.beginSourceChange();
      else if (action === 'seek') await box.controller.seek(20);
      else if (action === 'switch') {
        box.addon.switchSource = async () => [20, 123];
        await box.controller.switchSource('quality.flac');
      } else {
        box.controller.beginNextSourcePreparation();
        box.controller.cancelNextSourcePreparation(id);
      }
      proxy.resolve(['']);
      if (stage === 'native-error') native.reject(new Error('obsolete auxiliary decode failed'));
      else native.resolve(true);
      assert.equal(await pending, null, `${stage}/${action}`);
      assert.equal(submitted.length, stage === 'proxy' ? 0 : 1);
    }
  }
});

test('过渡先发布本次 file-loaded 再完成准备时可以认领，用户取消或 seek 仍拒绝迟到结果', async () => {
  for (const action of ['none', 'cancel', 'seek']) {
    const box = await loadedController();
    const native = defer();
    let submittedSeq;
    box.addon.beginNextSourcePreparation = () => 7;
    box.addon.cancelNextSourcePreparation = () => true;
    box.addon.prepareNextSource = (...args) => {
      submittedSeq = args[2];
      return native.promise;
    };
    const requestId = box.controller.beginNextSourcePreparation();
    const pending = box.controller.prepareNextSource('next.flac', requestId);
    await flush();
    box.controller.handleAddonEvent({
      event: 'file-loaded',
      seq: submittedSeq,
      trackSeq: submittedSeq,
      generation: box.controller.activeGeneration,
      path: 'next.flac',
    });
    assert.equal(box.controller.activeTrackSeq, submittedSeq);
    if (action === 'cancel') box.controller.cancelNextSourcePreparation(requestId);
    if (action === 'seek') await box.controller.seek(20);
    native.resolve(true);
    assert.equal(await pending, action === 'none' ? submittedSeq : null, action);
  }
});

async function loadedController(proxy) {
  const box = controllerFixture(proxy);
  const requestId = box.controller.beginSourceChange();
  const loading = box.controller.loadFile('original.flac', requestId);
  await flush();
  box.loads[0].resolve();
  const loaded = await loading;
  const attachments = [];
  const cancellations = [];
  box.addon.attachLanes = (...args) => {
    const pending = defer();
    attachments.push({ args, ...pending });
    return pending.promise;
  };
  box.addon.cancelLaneAttachment = (seq) => cancellations.push(seq);
  box.addon.setStemBalance = (value) => box.calls.push(['balance', value]);
  box.addon.seek = async () => {};
  return { ...box, requestId, loaded, attachments, cancellations };
}

test('后台附加保留主轨身份/时长/事件，同 MKV 的两个音轨不合并且慢附加不阻塞 play', async () => {
  const box = await loadedController();
  const { controller, loaded, requestId, attachments, calls } = box;
  const before = {
    load: controller.loadSeq,
    request: controller.sourceRequestSeq,
    generation: controller.activeGeneration,
    queue: controller.commandQueue,
    state: controller.getState(),
  };
  const files = [];
  controller.on('file-loaded', (event) => files.push(event));
  const attaching = controller.attachLanes(['stems.mkv', 'stems.mkv'], requestId, {
    trackIds: [2, 1],
    balance: -0.25,
  });
  await flush();
  assert.deepEqual(attachments[0].args, [['stems.mkv', 'stems.mkv'], loaded.seq, [2, 1], -0.25]);
  assert.equal(controller.commandQueue, before.queue);
  assert.equal(controller.pendingLoadSeq, null);
  assert.deepEqual(controller.activeLanes, []);
  assert.equal(
    calls.some((call) => Array.isArray(call) && call[0] === 'balance'),
    false,
  );
  await controller.play(requestId);
  assert.equal(calls.at(-1), 'play');
  attachments[0].resolve(true);
  assert.equal(await attaching, true);
  assert.deepEqual(controller.activeLanes, ['original.flac', 'stems.mkv', 'stems.mkv']);
  assert.equal(controller.activeTrackSeq, loaded.seq);
  assert.equal(controller.activeGeneration, before.generation);
  assert.equal(controller.loadSeq, before.load);
  assert.equal(controller.sourceRequestSeq, before.request);
  assert.deepEqual(controller.getState(), before.state);
  assert.deepEqual(files, []);
  assert.equal(box.loads.length, 1);
});

test('附加前校验 loaded/request/参数，旧请求取消不能触碰当前 native job', async () => {
  const box = await loadedController();
  const { controller, requestId, attachments, cancellations, loaded } = box;
  assert.equal(await controller.attachLanes(['v', 'i'], requestId - 1), false);
  controller.pendingLoadSeq = loaded.seq + 1;
  assert.equal(await controller.attachLanes(['v', 'i'], requestId), false);
  controller.pendingLoadSeq = null;
  for (const [urls, options] of [
    [['v'], {}],
    [['v', 'i', 'x'], {}],
    [['', 'i'], {}],
    [['v', 'i'], { trackIds: [2] }],
    [['v', 'i'], { trackIds: [2, 257] }],
    [['v', 'i'], { balance: NaN }],
    [['v', 'i'], { balance: Infinity }],
    [['v', 'i'], { balance: 1.1 }],
  ])
    await assert.rejects(controller.attachLanes(urls, requestId, options));
  assert.deepEqual(attachments, []);
  const attaching = controller.attachLanes(['v', 'i'], requestId);
  await flush();
  controller.cancelLaneAttachment(requestId - 1);
  assert.deepEqual(cancellations, []);
  controller.cancelLaneAttachment(requestId);
  assert.deepEqual(cancellations, [loaded.seq]);
  attachments[0].resolve(true);
  assert.equal(await attaching, false);
  assert.deepEqual(controller.activeLanes, []);
});

test('附加整组代理包含当前原声，代理乱序和准备期 slider 不会启动旧附加', async () => {
  const proxies = [];
  const box = await loadedController((url) => {
    if (url === 'original.flac') return Promise.resolve(['']);
    const pending = defer();
    proxies.push({ url, ...pending });
    return pending.promise;
  });
  const { controller, requestId, attachments, calls } = box;
  // 换成网络原声，以验证它也参与代理一致性检查。
  controller.state.path = 'https://audio.invalid/main';
  const old = controller.attachLanes(
    ['https://audio.invalid/old-v', 'https://audio.invalid/old-i'],
    requestId,
  );
  const current = controller.attachLanes(
    ['https://audio.invalid/v', 'https://audio.invalid/i'],
    requestId,
    { balance: 0 },
  );
  controller.setStemBalance(0.75);
  proxies.slice(3).forEach((proxy) => proxy.resolve(['proxy']));
  await flush();
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].args[3], 0.75);
  proxies
    .slice(0, 3)
    .reverse()
    .forEach((proxy) => proxy.resolve(['proxy']));
  assert.equal(await old, false);
  attachments[0].resolve(true);
  assert.equal(await current, true);
  assert.deepEqual(
    calls.filter((call) => Array.isArray(call)),
    [['balance', 0.75]],
  );
  assert.equal(proxies.filter((proxy) => proxy.url.endsWith('/main')).length, 2);
  const inconsistent = controller.attachLanes(
    ['https://audio.invalid/v2', 'https://audio.invalid/i2'],
    requestId,
  );
  const rejected = assert.rejects(inconsistent, /一致的代理/);
  proxies
    .slice(6)
    .forEach((proxy, index) => proxy.resolve(index === 0 ? ['main-proxy'] : ['aux-proxy']));
  await rejected;
  assert.equal(attachments.length, 1);
  await controller.play();
});

test('切歌/seek/质量切换取消旧附加且迟到成功不能绑定，取消使用捕获而非当前 native seq', async () => {
  for (const action of ['source', 'seek', 'switch', 'boundary']) {
    const box = await loadedController();
    const { controller, attachments, cancellations, loaded, addon } = box;
    const attaching = controller.attachLanes(['v', 'i'], box.requestId);
    await flush();
    if (action === 'source') controller.beginSourceChange();
    else if (action === 'seek') await controller.seek(20);
    else if (action === 'switch') {
      addon.switchSource = async () => [20, 123];
      await controller.switchSource('quality.flac');
    } else {
      controller.activeTrackSeq = loaded.seq + 5;
      controller.cancelLaneAttachment(box.requestId);
    }
    assert.deepEqual(cancellations, [loaded.seq]);
    attachments[0].resolve(true);
    assert.equal(await attaching, false);
    assert.deepEqual(controller.activeLanes, []);
  }
});

test('代理等待期间切歌或 seek 不下发附加/取消，不污染主轨加载门禁', async () => {
  for (const action of ['source', 'seek']) {
    const proxy = defer();
    const box = await loadedController((url) => (url === 'original.flac' ? [''] : proxy.promise));
    const attaching = box.controller.attachLanes(['v', 'i'], box.requestId, {
      trackIds: [2, 1],
      candidateUrls: [['v', 'https://backup.test/stems.mkv'], ['i']],
    });
    if (action === 'source') box.controller.beginSourceChange();
    else await box.controller.seek(20);
    proxy.resolve(['']);
    assert.equal(await attaching, false);
    assert.deepEqual(box.attachments, []);
    assert.deepEqual(box.cancellations, []);
    if (action === 'seek') await box.controller.play();
  }
});

test('附加 false/失败/旧模块都保留原声，仍可 play 且不会自动 load', async () => {
  const box = await loadedController();
  const first = box.controller.attachLanes(['v', 'i'], box.requestId);
  await flush();
  box.attachments[0].resolve(false);
  assert.equal(await first, false);
  const second = box.controller.attachLanes(['v', 'i'], box.requestId);
  const rejected = assert.rejects(second, /aux unavailable/);
  await flush();
  box.attachments[1].reject(new Error('aux unavailable'));
  await rejected;
  delete box.addon.attachLanes;
  await assert.rejects(box.controller.attachLanes(['v', 'i']), /保留原声/);
  await box.controller.play(box.requestId);
  assert.equal(box.loads.length, 1);
  assert.equal(box.controller.getState().path, 'original.flac');
  assert.equal(box.controller.pendingLoadSeq, null);
});

function laneIpc(ref, getOutputHost = () => null) {
  const source = readFileSync(new URL('../src/main/ipc/player.ts', import.meta.url), 'utf8');
  const start = source.indexOf('  const laneAttachments =');
  const end = source.indexOf("  ipcRegistry.registerHandler('player:replace-lane'", start);
  const code = transformSync(source.slice(start, end), { loader: 'ts' }).code;
  const handlers = new Map();
  new Function('ipcRegistry', 'ref', 'getOutputHost', code)(
    { registerHandler: (name, handler) => handlers.set(name, handler) },
    ref,
    getOutputHost,
  );
  return handlers;
}

test('engine → preload → IPC → controller 实执行附加和取消，主轨没有额外加载/事件', async () => {
  const box = await loadedController();
  const { engine, api } = engineFixture();
  const handlers = laneIpc({ current: box.controller });
  const preload = readFileSync(new URL('../src/preload/index.ts', import.meta.url), 'utf8');
  const start = preload.indexOf('    attachLanes:');
  const end = preload.indexOf('    setStemBalance:', start);
  const code = transformSync(`({${preload.slice(start, end)}})`, { loader: 'ts' }).code;
  const bridge = new Function('ipcRenderer', `return ${code}`)({
    invoke: async (channel, ...args) => handlers.get(channel)(null, ...args),
  });
  api.attachLanes = bridge.attachLanes;
  api.cancelLaneAttachment = bridge.cancelLaneAttachment;
  api.beginSourceChange = async () => box.requestId;
  api.load = async () => box.loaded;
  api.play = (requestId) => box.controller.play(requestId);
  const files = [];
  engine.setEvents({ fileLoaded: (event) => files.push(event.seq) });
  await engine.setSource('original.flac');
  const before = [engine.sourceRevision, engine.sourceRequest, engine.sourceLoadPromise];
  const attached = engine.attachLanes(
    [
      { url: 'stems.mkv', audioTrackId: 2 },
      { url: 'stems.mkv', audioTrackId: 1 },
    ],
    {
      balance: 0.3,
      candidateUrls: [
        ['stems.mkv', 'backup.mkv', 'backup.mkv'],
        ['stems.mkv', 'backup.mkv'],
      ],
    },
  );
  await flush();
  await engine.play();
  assert.deepEqual(box.attachments[0].args, [
    ['stems.mkv', 'stems.mkv'],
    box.loaded.seq,
    [2, 1],
    0.3,
    [
      ['stems.mkv', 'backup.mkv'],
      ['stems.mkv', 'backup.mkv'],
    ],
  ]);
  box.attachments[0].resolve(true);
  assert.equal(await attached, true);
  const canceled = engine.attachLanes(['v2', 'i2']);
  await flush();
  engine.cancelLaneAttachment();
  assert.equal(await canceled, false);
  assert.deepEqual(box.cancellations, [box.loaded.seq]);
  box.attachments[1].resolve(true);
  await flush();
  assert.deepEqual([engine.sourceRevision, engine.sourceRequest, engine.sourceLoadPromise], before);
  assert.equal(engine.duration, 123);
  assert.equal(engine.source, 'original.flac');
  assert.equal(box.loads.length, 1);
  assert.deepEqual(files, [box.loaded.seq]);
  assert.deepEqual(box.controller.activeLanes, ['original.flac', 'stems.mkv', 'stems.mkv']);
});

test('原生 seek generation 和自动切歌事件使附加失效，新附加使用实际原声地址', async () => {
  for (const event of ['seek', 'generation', 'boundary']) {
    const box = await loadedController();
    box.controller.activeGeneration = 2;
    const pending = box.controller.attachLanes(['v', 'i']);
    await flush();
    if (event === 'seek')
      box.controller.handleAddonEvent({ event: 'seek', trackSeq: box.loaded.seq, generation: 2 });
    else if (event === 'generation')
      box.controller.handleAddonEvent({
        event: 'time-update',
        trackSeq: box.loaded.seq,
        generation: 3,
        time: 20,
      });
    else
      box.controller.handleAddonEvent({
        event: 'file-loaded',
        trackSeq: box.loaded.seq + 1,
        path: 'incoming.flac',
      });
    assert.deepEqual(box.cancellations, [box.loaded.seq]);
    box.attachments[0].resolve(true);
    assert.equal(await pending, false);
    assert.deepEqual(box.controller.activeLanes, []);
    if (event === 'boundary') {
      const next = box.controller.attachLanes(['next-v', 'next-i']);
      await flush();
      box.attachments[1].resolve(true);
      assert.equal(await next, true);
      assert.deepEqual(box.controller.activeLanes, ['incoming.flac', 'next-v', 'next-i']);
    }
  }
});
