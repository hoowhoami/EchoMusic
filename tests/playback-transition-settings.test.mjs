import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { reactive, watch } from 'vue';
import { constants, createFmStore, queuePolicy } from './helpers/personal-fm.mjs';
import * as decisions from '../src/shared/playbackQueueDecision.ts';
import * as execution from '../src/shared/playbackQueueExecution.ts';
import * as transitions from '../src/shared/trackTransition.ts';
import {
  applyDomainAffinityFailure,
  createDomainAffinityFailureRecorder,
} from '../src/shared/domainAffinity.ts';
import * as stateMachine from '../src/renderer/stores/player/stateMachine.ts';
import * as embeddedMetadata from '../src/renderer/stores/player/embeddedMetadata.ts';
import * as xiaomiShared from '../src/shared/xiaomiCast.ts';
import { loadMvAudio } from './helpers/mv-audio.mjs';

const code = transformSync(
  readFileSync(new URL('../src/renderer/stores/player/playback.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const audioCode = transformSync(
  readFileSync(new URL('../src/renderer/stores/player/audio.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const noop = () => {};
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

function naturalEndHandler(e) {
  const source = readFileSync(new URL('../src/renderer/stores/player.ts', import.meta.url), 'utf8');
  const start = source.indexOf('    let handlingPlaybackEnd = false;');
  const end = source.indexOf('    const registerSettingWatchers =', start);
  const handlerCode = transformSync(source.slice(start, end), { loader: 'ts' }).code;
  return new Function(
    'state',
    'settingStore',
    'playbackManager',
    'playlistStore',
    'resolvePlaybackSourceQueueId',
    'PERSONAL_FM_QUEUE_ID',
    'DISCOVER_QUEUE_ID',
    'setPlaybackIntentPlayback',
    'setEnginePlaybackStatus',
    `${handlerCode}; return handlePlaybackEnded;`,
  )(
    e.state,
    e.settings,
    e.manager,
    e.playlist,
    decisions.resolvePlaybackSourceQueueId,
    constants.PERSONAL_FM_QUEUE_ID,
    constants.DISCOVER_QUEUE_ID,
    stateMachine.setPlaybackIntentPlayback,
    stateMachine.setEnginePlaybackStatus,
  );
}

function setup({
  prepare,
  begin,
  seek,
  load,
  resolve,
  resolveEffect,
  resolveStems,
  attach,
  resumePosition = () => 0,
  fm = false,
  discover = false,
  replenish,
  fetch,
  playable = () => true,
  timers = { setTimeout, clearTimeout },
  mvEnabled = false,
  resolveMv = async () => null,
  captureMvSession = () => () => true,
  metadata = async () => null,
  onDomainAffinityFailure,
  handleOutputDeviceError,
  outputProtocol,
  lyrics = { clear: noop, setLyric: noop, fetchLyrics: noop },
} = {}) {
  let currentOutputProtocol = outputProtocol ?? 'local';
  const calls = {
    infos: [],
    begins: 0,
    prepared: [],
    commits: [],
    cancelled: [],
    cleared: 0,
    adopted: [],
    notices: [],
    warnings: [],
    seeks: [],
    adoptedLoudness: [],
    appliedLoudness: [],
    loads: [],
    laneLoads: [],
    laneAttachments: [],
    laneCancels: 0,
    balances: [],
    loadOptions: [],
    stemResolves: [],
    audioResolves: [],
    playbackNotices: [],
    clearedNotices: [],
    events: [],
    history: [],
    loops: [],
    resets: 0,
    mvResolves: [],
    plays: 0,
    metadata: [],
  };
  const songs = ['a', 'b', 'c'].map((id) => ({ id, hash: id, duration: 100 }));
  const queue = reactive({
    id: fm ? constants.PERSONAL_FM_QUEUE_ID : discover ? constants.DISCOVER_QUEUE_ID : 'queue:test',
    songs: fm ? songs.slice(0, 1) : songs,
    playbackRevision: 0,
    queuedNextTrackIds: [],
    meta: {},
  });
  const state = reactive({
    currentTrackId: 'a',
    currentSourceQueueId: queue.id,
    currentPlaylist: songs,
    currentTrackSnapshot: songs[0],
    currentTime: 80,
    duration: 100,
    playbackRate: 1,
    playMode: 'list',
    playbackRequestSeq: 1,
    audioEffect: 'none',
    abLoop: { available: false, enabled: false, startMs: -1, endMs: -1 },
    stemMixStream: null,
    currentAudioQualityOverride: null,
    sleepTimer: { deadline: null },
    playbackIntent: { seq: 1, phase: 'ready', shouldPlay: true },
    enginePlayback: { status: 'playing' },
    autoNextTimer: null,
    nativeTrackSeq: 1,
    autoNextAttempts: 0,
    shuffleHistory: [],
    shufflePlayed: new Set(),
    seekTimestamp: 0,
    currentAudioCandidateSources: [],
    currentAudioCandidateUrls: [],
    currentAudioCandidateIndex: -1,
    currentResolvedSourceKind: 'catalog',
    climaxRequestSeq: 0,
    volume: 50,
  });
  const settings = {
    effectiveTrackTransitionMode: 'fade',
    fadeCrossSecs: 3,
    defaultAudioQuality: 'flac',
    compatibilityMode: false,
    playbackStallTimeout: 0,
    syncPreventSleep: noop,
    mvAudioFallbackEnabled: mvEnabled,
    stemMixingEnabled: false,
    stemBalance: 0,
  };
  let requestId = 0;
  const engine = {
    duration: 100,
    getEmbeddedMetadata: (seq, includeCover) => {
      calls.metadata.push([seq, includeCover]);
      return metadata(seq, includeCover);
    },
    beginSourceChange: noop,
    reset: () => calls.resets++,
    setPlaybackRate: noop,
    setVolume: noop,
    setSource: async (source, options) => {
      calls.loads.push(source);
      calls.loadOptions.push(options);
      calls.events.push('source');
      if (load) await load(source);
      stateMachine.bindNativeTrackLoad(state, 200 + calls.loads.length);
      void manager.completeEmbeddedMetadata();
    },
    setLanes: async (sources, options) => {
      calls.laneLoads.push({ sources, options });
      calls.loads.push(sources[0]?.url ?? sources[0]);
      stateMachine.bindNativeTrackLoad(state, 200 + calls.loads.length);
      void manager.completeEmbeddedMetadata();
    },
    attachLanes: async (sources, options) => {
      calls.laneAttachments.push({ sources, options });
      calls.events.push('attach');
      return attach ? attach(sources, options) : true;
    },
    cancelLaneAttachment: () => calls.laneCancels++,
    setStemBalance: async (balance) => calls.balances.push(balance),
    reloadSource: (source) => engine.setSource(source),
    play: async () => {
      calls.plays++;
      calls.events.push('play');
    },
    pause: async () => {},
    seek: (time) => {
      calls.seeks.push(time);
      return seek ? seek(time) : Promise.resolve();
    },
    beginNextSourcePreparation: () => {
      calls.begins++;
      return begin ? begin(++requestId) : Promise.resolve(++requestId);
    },
    prepareNextSource: (source, id, normalizationGainDb, auxSources, auxiliaryCandidateUrls) => {
      calls.prepared.push({
        source,
        id,
        normalizationGainDb,
        auxSources,
        auxiliaryCandidateUrls,
        mode: settings.effectiveTrackTransitionMode,
      });
      return prepare ? prepare(id) : Promise.resolve(100 + id);
    },
    clearPreparedNextSource: () => {
      calls.cleared++;
    },
    cancelNextSourcePreparation: (id) => calls.cancelled.push(id),
    commitPreparedNextSource: async (duration) => {
      calls.commits.push(duration);
      manager.activateGaplessPreparedTransition(100 + requestId);
      return true;
    },
    adoptPreparedSource: (source) => calls.adopted.push(source),
    applyTrackLoudness: (value) => calls.appliedLoudness.push(value),
    adoptPreparedTrackLoudness: (value) => calls.adoptedLoudness.push(value),
    setLoopFile: (loop) => calls.loops.push(loop),
    updateMediaPlaybackState: noop,
  };
  const fmStore = fm ? createFmStore({ queue, buffer: songs.slice(1), fetch, timers }) : null;
  const playlist = fmStore?.store ?? {
    activeQueue: queue,
    playbackQueues: [queue],
    syncQueuedNextTrackIds: noop,
    consumeQueuedNextTrackIds: noop,
    consumeQueuedNextTrackId: noop,
    updateQueueCurrentTrack: noop,
    getQueueById: (id) => (id === queue.id ? queue : null),
    replenishDiscoverQueue: async () => (replenish ? replenish(queue) : 0),
  };
  // 起播时会按账号记录队列使用；测试只关心播放决策，最小实现即可
  if (typeof playlist.recordPlaybackQueueUsage !== 'function')
    playlist.recordPlaybackQueueUsage = () => null;
  if (typeof playlist.persistQueueMetaToStorage !== 'function')
    playlist.persistQueueMetaToStorage = noop;
  const module = { exports: {} };
  const dependencies = {
    '@/utils/logger': {
      info: (...args) => calls.infos.push(args),
      warn: (...args) => calls.warnings.push(args),
      error: (...args) => calls.warnings.push(args),
    },
    '../../../shared/playbackQueueDecision': decisions,
    '../../../shared/playbackQueueExecution': execution,
    '../../../shared/trackTransition': transitions,
    '../../../shared/xiaomiCast': xiaomiShared,
    '@/utils/song': { isPlayableSong: playable },
    '@/utils/player': { normalizePlayerErrorPayload: (error) => error },
    '@/utils/historySource': {
      HISTORY_SOURCE_BIT: { personalFm: 128 },
      resolveHistorySourceBit: () => 0,
    },
    '../playlist': constants,
    '../playlist/helpers': {
      toRawSong: (song) => ({ ...song }),
      toRawSongList: (list) => [...list],
    },
    '../historyStore': {
      useHistoryStore: () => ({
        recordPlay: (song) => {
          calls.history.push(song.id);
          calls.events.push('history');
        },
      }),
    },
    '../toast': {
      useToastStore: () => ({
        show: (text) => calls.notices.push(text),
        info: (text) => calls.notices.push(text),
      }),
    },
    './utils': {
      buildMediaMeta: () => null,
      buildMediaState: () => ({}),
      buildStoppedPlaybackState: () => ({}),
      findTrackById: (id, list) => list.find((song) => String(song.id) === String(id)),
      normalizeEffect: (value) => value ?? 'none',
    },
    './queueAdvancePolicy': queuePolicy,
    './stateMachine': stateMachine,
    './embeddedMetadata': embeddedMetadata,
    './resume': {
      // 归属过滤：桩里没有静音卡，直接透传队列推断出的 claim。
      activeResumeClaim: (_state, fromQueues) => fromQueues ?? null,
      resolveResumeEntry: () => 'single',
      resolveResumePosition: resumePosition,
      resumeClaimFromQueues: () => null,
      resumeOwnership: () => ({ artistIds: [], queueId: null }),
      resumeRecordForScope: () => undefined,
    },
    '@/utils/resumeHint': {
      maybeShowResumeHint: () => false,
      resumeHintState: { open: false },
    },
    '@/router': { default: { currentRoute: { value: { name: '' } } } },
    './mvAudio': {
      ...loadMvAudio(),
      captureMvAudioSession: captureMvSession,
      resolveMvAudioSource: async (...args) => {
        calls.mvResolves.push(args[0].id);
        return resolveMv(...args);
      },
    },
  };
  new Function('require', 'module', 'exports', 'window', code)(
    (name) => {
      assert.ok(name in dependencies, `unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
    timers,
  );
  const manager = module.exports.createPlaybackManager(
    state,
    engine,
    playlist,
    settings,
    lyrics,
    {
      resolveAudioUrl: async (song, options) => {
        calls.audioResolves.push({ trackId: song.id, options });
        return resolve ? resolve(song, options) : { url: `https://audio.test/${song.id}.flac` };
      },
      resolveStemTracks: async (song, options) => {
        calls.stemResolves.push({ trackId: song.id, options });
        return resolveStems
          ? resolveStems(song, options)
          : {
              vocal: resolveEffect ? await resolveEffect(song, 'vocal') : null,
              accompaniment: resolveEffect ? await resolveEffect(song, 'accompaniment') : null,
            };
      },
      resolveEffectSource: resolveEffect ?? (async () => null),
      fetchClimaxMarks: noop,
    },
    { resetHistoryUploadState: noop },
    (code, track, error) => calls.playbackNotices.push({ code, trackId: track?.id, error }),
    (trackId) => calls.clearedNotices.push(trackId),
    handleOutputDeviceError,
    undefined,
    undefined,
    onDomainAffinityFailure,
    undefined,
    () => currentOutputProtocol,
  );
  const audioModule = { exports: {} };
  new Function('require', 'module', 'exports', audioCode)(
    (name) =>
      name === '../../../shared/playback' ? { DEFAULT_PLAYER_VOLUME: 75 } : dependencies[name],
    audioModule,
    audioModule.exports,
  );
  const audioManager = audioModule.exports.createAudioManager(state, engine, noop, settings);
  const changeSettings = () => {
    settings.effectiveTrackTransitionMode = 'gapless';
    manager.invalidateGaplessForSettings();
  };
  return {
    manager,
    audioManager,
    state,
    settings,
    queue,
    calls,
    changeSettings,
    setOutputProtocol: (protocol) => {
      currentOutputProtocol = protocol;
    },
    playlist,
    engine,
    fmStore,
  };
}

function affinitySource(urls = ['https://primary.test/audio']) {
  return {
    url: urls[0],
    urls,
    sourceKind: 'catalog',
    domainAffinity: { networkKey: 'network-a', urls },
  };
}

function affinityProbe() {
  const failures = [];
  return {
    failures,
    onDomainAffinityFailure: async (context, url, playbackKey, error) => {
      failures.push({ context, url, playbackKey, error });
    },
  };
}

const affinityFailureKeys = (probe) =>
  probe.failures.map(({ url, playbackKey }) => [url, playbackKey]);

test('首源及多个备用失败逐个记录，成功候选不记录且加载代次独立', async () => {
  const probe = affinityProbe();
  const urls = ['primary', 'backup-one', 'backup-two', 'working'].map(
    (domain) => `https://${domain}.test/audio`,
  );
  const error = { errorCode: 'decode', message: 'decode failed' };
  const e = setup({
    ...probe,
    resolve: async () => affinitySource(urls),
    load: async (source) => {
      if (source.url !== urls[3]) throw error;
    },
  });
  await e.manager.playTrack('a', e.queue.songs);
  assert.deepEqual(
    affinityFailureKeys(probe),
    urls.slice(0, 3).map((url, i) => [url, `load:${i + 1}`]),
  );
  assert.equal(probe.failures[0].context, e.state.currentDomainAffinity);
  assert.ok(probe.failures.every((failure) => failure.error === error));
  assert.equal(e.state.domainAffinityAttemptSeq, 4);
  assert.equal(e.state.currentAudioUrl, urls[3]);
  assert.equal(e.state.enginePlayback.status, 'playing');
});

test('主备回退使用真实扣分器，同域名两个失败首次豁免、第二次扣1分', async () => {
  let score = 5;
  let failures = 0;
  const urls = ['https://cdn.test/first', 'https://cdn.test/second', 'https://good.test/audio'];
  const recorder = createDomainAffinityFailureRecorder(
    async () => 'network-a',
    (_network, domain) => {
      assert.equal(domain, 'cdn.test');
      const next = applyDomainAffinityFailure(score, failures);
      score = next.score;
      failures = next.failures;
    },
  );
  const e = setup({
    onDomainAffinityFailure: recorder,
    resolve: async () => affinitySource(urls),
    load: async (source) => {
      if (source.url !== urls[2]) throw new Error('HTTP 403');
    },
  });
  await e.manager.playTrack('a', e.queue.songs);
  await flush();
  assert.equal(failures, 2);
  assert.equal(score, 4);
  assert.equal(e.state.currentAudioUrl, urls[2]);
});

test('原生 error 与首源 Promise 拒绝共享恢复，备用加载期间不把旧错记到新地址', async () => {
  const probe = affinityProbe();
  const primary = deferMv();
  const backup = deferMv();
  const urls = ['https://primary.test/audio', 'https://backup.test/audio'];
  const error = { errorCode: 'network', message: 'HTTP failed' };
  const e = setup({
    ...probe,
    resolve: async () => affinitySource(urls),
    load: (source) => (source.url === urls[0] ? primary.promise : backup.promise),
  });
  const playing = e.manager.playTrack('a', e.queue.songs);
  await flush();
  const recovery = e.manager.recoverAudioSource({ error });
  // 回调在换候选前同步捕获首源。
  assert.deepEqual(affinityFailureKeys(probe), [[urls[0], 'load:1']]);
  await flush();
  assert.equal(e.state.currentAudioUrl, urls[1]);
  assert.equal(e.manager.recoverAudioSource({ error }), recovery);
  primary.reject(error);
  await flush();
  assert.deepEqual(affinityFailureKeys(probe), [[urls[0], 'load:1']]);
  backup.resolve();
  assert.equal(await recovery, true);
  await playing;
  assert.equal(e.calls.loads.length, 2);
  assert.equal(e.state.enginePlayback.status, 'playing');
});

test('刷新未提交的新源错误不误扣当前旧源，真实备用失败仍独立记录', async () => {
  const probe = affinityProbe();
  const urls = ['https://old.test/audio', 'https://backup.test/audio'];
  const e = setup({
    ...probe,
    resolve: async () => affinitySource(urls),
    load: async (source) => {
      if (source.url === urls[1]) throw new Error('decode failed');
    },
  });
  await e.manager.playTrack('a', e.queue.songs);
  await e.manager.recoverAudioSource({
    error: new Error('decode failed'),
    skipDomainAffinityFailure: true,
  });
  assert.deepEqual(affinityFailureKeys(probe), [[urls[1], 'load:2']]);
});

test('取消、输出设备、DSP 与 seek 错误不触发域名失败回调', async () => {
  const probe = affinityProbe();
  const e = setup({ ...probe, resolve: async () => affinitySource() });
  await e.manager.playTrack('a', e.queue.songs);
  for (const error of [
    { errorCode: 'output-stream', message: 'decode failed' },
    { errorCode: 'dsp', message: 'decode failed' },
    { errorCode: 'seek', message: 'network failed' },
    new Error('load audio source cancelled'),
    new Error('load audio source superseded'),
    new Error('output device timed out'),
    new Error('DSP filter timed out'),
    new Error('failed to seek decoder: network failed'),
  ]) {
    await e.manager.recoverAudioSource({ error });
  }
  assert.deepEqual(probe.failures, []);
});

test('备用候选非媒体错误及已处理的输出错误不记录该候选失败', async () => {
  for (const handled of [false, true]) {
    const probe = affinityProbe();
    const urls = ['https://primary.test/audio', 'https://backup.test/audio'];
    const e = setup({
      ...probe,
      resolve: async () => affinitySource(urls),
      handleOutputDeviceError: handled ? async () => true : undefined,
      load: async (source) => {
        if (source.url === urls[1]) throw { errorCode: 'output-stream', message: 'output failed' };
      },
    });
    await e.manager.playTrack('a', e.queue.songs);
    await e.manager.recoverAudioSource({
      error: { errorCode: 'decode', message: 'decode failed' },
    });
    assert.deepEqual(affinityFailureKeys(probe), [[urls[0], 'load:1']]);
  }
});

test('云盘、插件、MV、缺失上下文及未获取音源均不参与失败记录', async () => {
  for (const sourceKind of ['cloud', 'plugin', 'mv', 'catalog']) {
    const probe = affinityProbe();
    const e = setup({ ...probe, resolve: async () => affinitySource() });
    await e.manager.playTrack('a', e.queue.songs);
    e.state.currentResolvedSourceKind = sourceKind;
    if (sourceKind === 'catalog') e.state.currentDomainAffinity = null;
    await e.manager.recoverAudioSource({
      error: { errorCode: 'decode', message: 'decode failed' },
    });
    assert.deepEqual(probe.failures, []);
  }
  const probe = affinityProbe();
  const e = setup({ ...probe, resolve: async () => affinitySource() });
  await e.manager.playTrack('a', e.queue.songs);
  await e.manager.recoverAudioSource({
    audioUrlUnavailable: true,
    error: { errorCode: 'network', message: 'API timed out' },
  });
  assert.deepEqual(probe.failures, []);
});

test('预解析完整兜底只记录实际 reload 失败，不记录解析 API 或非媒体失败', async () => {
  for (const failureStage of ['api', 'reload', 'seek']) {
    const probe = affinityProbe();
    const initial = affinitySource();
    const refreshed = affinitySource(['https://refreshed.test/audio']);
    const e = setup({
      ...probe,
      resolve: async () => {
        if (failureStage === 'api') throw new Error('network API timed out');
        return refreshed;
      },
      load: async (source) => {
        if (source.url === refreshed.url && failureStage === 'seek')
          throw new Error('failed to seek decoder: network timed out');
        throw new Error('decode failed');
      },
    });
    await e.manager.playTrack('a', e.queue.songs, {
      preResolved: initial,
      fallbackOnPreResolvedFailure: true,
    });
    assert.deepEqual(affinityFailureKeys(probe), [
      [initial.url, 'load:1'],
      ...(failureStage === 'reload' ? [[refreshed.url, 'load:2']] : []),
    ]);
    assert.equal(e.calls.loads.length, failureStage === 'api' ? 1 : 2);
    assert.equal(e.calls.audioResolves.length, 1);
  }
});

test('卡死重开同一地址开启独立加载代次，重复卡死及达到上限不再记录', async () => {
  const probe = affinityProbe();
  const source = affinitySource();
  const e = setup({ ...probe, resolve: async () => source });
  e.settings.playbackStallMaxAttempts = 2;
  await e.manager.playTrack('a', e.queue.songs);
  for (let i = 0; i < 2; i++) {
    await e.manager.recoverFromStall(60);
    await e.manager.recoverFromStall(60);
    assert.equal(probe.failures.length, i + 1);
    // 模拟原生进度恢复解除护栏；下一次真实卡死属于重新加载后的代次。
    e.state.stallRecovering = false;
  }
  await e.manager.recoverFromStall(60);
  assert.deepEqual(affinityFailureKeys(probe), [
    [source.url, 'load:1'],
    [source.url, 'load:2'],
  ]);
  assert.equal(e.state.domainAffinityAttemptSeq, 3);
  assert.equal(e.calls.loads.length, 3);
});

test('卡死刷新只在新源实际 reload 失败时额外记录，不误扣 API 或 seek 错误', async () => {
  for (const failureStage of ['api', 'reload', 'seek']) {
    const probe = affinityProbe();
    const initial = affinitySource();
    const refreshed = affinitySource(['https://refreshed.test/audio']);
    const e = setup({
      ...probe,
      resolve: async (_song, options) => {
        if (!options?.forceReload) return initial;
        if (failureStage === 'api') throw new Error('network API timed out');
        return refreshed;
      },
      load: async (source) => {
        if (source.url !== refreshed.url) return;
        throw new Error(
          failureStage === 'seek' ? 'failed to seek decoder: network timed out' : 'decode failed',
        );
      },
    });
    await e.manager.playTrack('a', e.queue.songs);
    await e.manager.recoverFromStall(60);
    assert.deepEqual(affinityFailureKeys(probe), [
      [initial.url, 'load:1'],
      ...(failureStage === 'reload' ? [[refreshed.url, 'load:2']] : []),
    ]);
    assert.equal(e.calls.loads.length, failureStage === 'api' ? 1 : 2);
  }
});

test('定位、音质刷新或暂停期间的卡死事件不记录域名失败', async () => {
  for (const pending of [
    { nativeSeekActive: true },
    { seekTargetTime: 60 },
    { audioSourceRefreshRequestSeq: 2 },
    {
      playbackIntent: { seq: 1, phase: 'ready', shouldPlay: false },
      enginePlayback: { status: 'paused' },
    },
  ]) {
    const probe = affinityProbe();
    const e = setup({ ...probe, resolve: async () => affinitySource() });
    await e.manager.playTrack('a', e.queue.songs);
    Object.assign(e.state, pending);
    await e.manager.recoverFromStall(60);
    assert.deepEqual(probe.failures, []);
    assert.equal(e.calls.loads.length, 1);
  }
});

test('失败记录悬而未决、拒绝或同步抛错均不阻塞备用起播', async () => {
  for (const mode of ['pending', 'reject', 'throw']) {
    const pending = deferMv();
    const urls = ['https://primary.test/audio', 'https://backup.test/audio'];
    let recorded = 0;
    const e = setup({
      resolve: async () => affinitySource(urls),
      load: async (source) => {
        if (source.url === urls[0]) throw new Error('decode failed');
      },
      onDomainAffinityFailure: () => {
        recorded++;
        if (mode === 'throw') throw new Error('record failed');
        return mode === 'pending' ? pending.promise : Promise.reject(new Error('record failed'));
      },
    });
    await e.manager.playTrack('a', e.queue.songs);
    assert.equal(recorded, 1);
    assert.equal(e.calls.loads.length, 2);
    assert.equal(e.state.enginePlayback.status, 'playing');
    pending.resolve();
  }
});

test('single repeat applies every transition mode to the same track across consecutive rounds', async () => {
  for (const mode of ['gapless', 'fade', 'automix-basic', 'automix-pro']) {
    const e = setup();
    e.state.playMode = 'single';
    e.settings.effectiveTrackTransitionMode = mode;
    const unwatch = watch(
      () => e.manager.getGaplessInvalidationKey(),
      () => e.manager.clearGaplessPreparedSource(),
      { flush: 'sync' },
    );
    for (let round = 1; round <= 3; round++) {
      e.state.currentTime = 80;
      await e.manager.prepareGaplessNext();
      await flush();
      assert.equal(e.calls.prepared.length, round, mode);
      assert.equal(e.calls.prepared.at(-1).source.url, 'https://audio.test/a.flac', mode);
      assert.equal(e.calls.prepared.at(-1).mode, mode);
      const position = mode.startsWith('automix') ? 2.5 : 0;
      assert.equal(
        e.manager.activateGaplessPreparedTransition(100 + round, position, {
          mode,
          overlapSecs: mode === 'gapless' ? 0 : 3,
        }),
        true,
      );
      assert.equal(e.state.currentTrackId, 'a');
      assert.equal(e.state.currentTime, position);
      assert.equal(e.state.nativeTrackSeq, 100 + round);
      assert.equal(e.manager.activateGaplessPreparedTransition(100 + round), true);
      assert.equal(e.calls.history.length, round);
    }
    assert.equal(e.calls.loads.length, 0);
    assert.deepEqual(e.calls.loops, [false, false, false]);
    unwatch();
  }
});

test('random playback prepares a stable next song without consuming the shuffle queue', async () => {
  for (const mode of ['gapless', 'fade', 'automix-basic', 'automix-pro']) {
    const e = setup();
    e.state.playMode = 'random';
    e.settings.effectiveTrackTransitionMode = mode;
    await e.manager.prepareGaplessNext();
    await flush();
    const targetId = e.calls.prepared[0]?.source.url.split('/').at(-1).split('.')[0];
    const targetIndex = ['a', 'b', 'c'].indexOf(targetId);
    const originalQueue = [...(e.state.shuffleQueue ?? [])];
    await e.manager.prepareGaplessNext();
    await flush();
    assert.equal(e.calls.prepared.length, 1, mode);
    assert.notEqual(targetId, 'a', mode);
    assert.deepEqual([...e.state.shuffleQueue], originalQueue, mode);
    assert.deepEqual([...e.state.shufflePlayed], [0], mode);
    assert.deepEqual([...e.state.shuffleHistory], [], mode);
    const attemptBefore = Number(e.state.domainAffinityAttemptSeq) || 0;
    assert.equal(e.manager.activateGaplessPreparedTransition(101), true, mode);
    assert.equal(e.state.domainAffinityAttemptSeq, attemptBefore + 1, '预加载转正开启独立失败代次');
    assert.equal(e.state.currentTrackId, targetId, mode);
    assert.deepEqual([...e.state.shuffleQueue], originalQueue.slice(1), mode);
    assert.deepEqual([...e.state.shufflePlayed], [0, targetIndex], mode);
    assert.deepEqual([...e.state.shuffleHistory], ['a'], mode);
    assert.equal(e.calls.loads.length, 0, mode);
    assert.equal(e.manager.activateGaplessPreparedTransition(101), true, mode);
    assert.equal(e.state.domainAffinityAttemptSeq, attemptBefore + 1, '重复转正事件不重复开启代次');
    assert.deepEqual([...e.state.shuffleHistory], ['a'], mode);
  }
});

test('single natural EOF repeats through the common prepared commit path', async () => {
  const e = setup();
  e.state.playMode = 'single';
  await e.manager.prepareGaplessNext();
  await flush();
  await naturalEndHandler(e)();
  assert.equal(e.state.currentTrackId, 'a');
  assert.deepEqual(e.calls.commits, [15]);
  assert.equal(e.calls.loads.length, 0);
  assert.deepEqual(e.calls.history, ['a']);
});

for (const playMode of ['single', 'list']) {
  test(`${playMode} natural EOF same-track repeat restarts from 0:00 instead of a stale tail resume position`, async () => {
    // #616：232s 的歌最后落盘在 230（未达到「已播完」守卫），续播位置会回退到 227。
    // 自然播完重播同一首（单曲循环，或列表循环仅剩一首可播而绕回自身）时不能沿用它，
    // 否则每轮只播结尾几秒。
    const e = setup({
      playable: (song) => playMode === 'single' || song.id === 'a',
      resumePosition: (_state, id) => {
        assert.equal(id, 'a');
        return 97;
      },
    });
    e.state.playMode = playMode;
    e.settings.effectiveTrackTransitionMode = 'none';
    await naturalEndHandler(e)();
    assert.equal(e.state.currentTrackId, 'a');
    assert.equal(e.calls.loads.length, 1);
    assert.equal(e.calls.loads[0].url, 'https://audio.test/a.flac');
    assert.deepEqual(e.calls.loadOptions, [{ force: true, startPosition: undefined }]);
    assert.equal(e.state.currentTime, 0);
  });
}

test('same-track natural EOF fallback restarts from 0:00 without a committed prepared source', async () => {
  // 过渡模式非 none，但预准备未就绪（未在窗口内 prepare）时回退到普通重载，也应从 0 起播。
  const e = setup({ resumePosition: () => 97 });
  e.state.playMode = 'single';
  e.settings.effectiveTrackTransitionMode = 'fade';
  await naturalEndHandler(e)();
  assert.equal(e.state.currentTrackId, 'a');
  assert.deepEqual(e.calls.commits, []);
  assert.deepEqual(e.calls.loadOptions, [{ force: true, startPosition: undefined }]);
  assert.equal(e.state.currentTime, 0);
});

test('natural EOF to a different track and manual next still use the resume position', async () => {
  const resumePosition = (_state, id) => (id === 'b' ? 41 : 97);
  const naturalList = setup({ resumePosition });
  naturalList.state.playMode = 'list';
  naturalList.settings.effectiveTrackTransitionMode = 'none';
  await naturalEndHandler(naturalList)();
  assert.equal(naturalList.state.currentTrackId, 'b');
  assert.deepEqual(naturalList.calls.loadOptions, [{ force: true, startPosition: 41 }]);
  assert.equal(naturalList.state.currentTime, 41);

  // #111：单曲循环下手动点下一曲仍切到列表下一首，不触发同曲从头重播
  const manualSingle = setup({ resumePosition });
  manualSingle.state.playMode = 'single';
  manualSingle.settings.effectiveTrackTransitionMode = 'none';
  await manualSingle.manager.next();
  assert.equal(manualSingle.state.currentTrackId, 'b');
  assert.deepEqual(manualSingle.calls.loadOptions, [{ force: true, startPosition: 41 }]);
  assert.equal(manualSingle.state.currentTime, 41);
});

test('invalidated gapless boundary fallback restarts a same-track repeat from 0:00', async () => {
  // 原生把已失效的预准备源推到边界后回退普通重载：若目标仍是当前曲目，不能沿用尾部续播位置。
  const e = setup({
    playable: (song) => song.id === 'a',
    resumePosition: () => 97,
  });
  e.state.playMode = 'list';
  await e.manager.prepareGaplessNext();
  await flush();
  e.manager.clearGaplessPreparedSource();
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  await flush();
  assert.ok(
    e.calls.warnings.some(
      (args) => args[1] === 'Invalidated gapless source reached playback boundary',
    ),
  );
  assert.equal(e.state.currentTrackId, 'a');
  assert.deepEqual(e.calls.adopted, []);
  assert.deepEqual(e.calls.loadOptions, [{ force: true, startPosition: undefined }]);
  assert.equal(e.state.currentTime, 0);

  // 对照：失效边界恢复目标是其它曲目时仍按续播位置起播
  const other = setup({ resumePosition: (_state, id) => (id === 'b' ? 41 : 97) });
  await other.manager.prepareGaplessNext();
  await flush();
  other.manager.clearGaplessPreparedSource();
  assert.equal(other.manager.activateGaplessPreparedTransition(101), true);
  await flush();
  assert.equal(other.state.currentTrackId, 'b');
  assert.deepEqual(other.calls.loadOptions, [{ force: true, startPosition: 41 }]);
  assert.equal(other.state.currentTime, 41);
});

test('stale gapless boundary fallback restarts a same-track repeat from 0:00', async () => {
  // 预准备目标与当前决策不一致（如队列/模式变化后目标又回到当前曲目），拒绝转正并回退重载。
  const e = setup({ resumePosition: () => 97 });
  e.state.playMode = 'list';
  await e.manager.prepareGaplessNext();
  await flush();
  e.state.playMode = 'single';
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  await flush();
  assert.ok(e.calls.warnings.some((args) => args[1] === 'Rejecting stale gapless transition'));
  assert.equal(e.state.currentTrackId, 'a');
  assert.deepEqual(e.calls.adopted, []);
  assert.deepEqual(e.calls.loadOptions, [{ force: true, startPosition: undefined }]);
  assert.equal(e.state.currentTime, 0);
});

test('switching playback mode keeps native auto-loop disabled and prepares the new target', async () => {
  const e = setup();
  const unwatch = watch(
    () => e.manager.getGaplessInvalidationKey(),
    () => e.manager.clearGaplessPreparedSource(),
    { flush: 'sync' },
  );
  for (const mode of ['single', 'list', 'single', 'sequential']) {
    e.audioManager.setPlayMode(mode);
    assert.equal(e.calls.loops.at(-1), false);
    await e.manager.prepareGaplessNext();
    await flush();
    assert.equal(
      e.calls.prepared.at(-1).source.url,
      `https://audio.test/${mode === 'single' ? 'a' : 'b'}.flac`,
    );
  }
  e.audioManager.setPlayMode('random');
  assert.equal(e.calls.loops.at(-1), false);
  await e.manager.prepareGaplessNext();
  await flush();
  assert.match(e.calls.prepared.at(-1).source.url, /\/(b|c)\.flac$/);
  unwatch();
});

test('single none and failed preparation both repeat A through ordinary playback', async () => {
  for (const mode of ['none', 'fade']) {
    const e = setup({ prepare: () => Promise.reject(new Error('decode failed')) });
    e.state.playMode = 'single';
    e.settings.effectiveTrackTransitionMode = mode;
    await e.manager.prepareGaplessNext();
    await flush();
    await naturalEndHandler(e)();
    assert.equal(e.state.currentTrackId, 'a', mode);
    assert.equal(e.calls.loads[0].url, 'https://audio.test/a.flac', mode);
    assert.equal(e.calls.loads.length, 1, mode);
    assert.deepEqual(e.calls.commits, []);
    assert.deepEqual(e.calls.loops, [false]);
  }
});

test('single manual next advances and consumes queued-next instead of adopting its repeat', async () => {
  for (const queued of [false, true]) {
    const e = setup();
    e.state.playMode = 'single';
    e.queue.queuedNextTrackIds = queued ? ['c'] : [];
    await e.manager.prepareGaplessNext();
    await flush();
    assert.equal(e.calls.prepared[0].source.url, 'https://audio.test/a.flac');
    assert.deepEqual([...e.queue.queuedNextTrackIds], queued ? ['c'] : []);
    await e.manager.next();
    assert.equal(e.state.currentTrackId, queued ? 'c' : 'b');
    assert.deepEqual(e.calls.commits, []);
    assert.deepEqual(e.calls.loops, [false]);
  }
});

test('single repeat preserves the current quality and source selection', async () => {
  const e = setup();
  e.state.playMode = 'single';
  e.state.currentAudioQualityOverride = '320';
  e.state.currentCatalogSourceOverrideTrackId = 'a';
  e.state.currentCloudSourceOverrideTrackId = 'a';
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.currentAudioQualityOverride, '320');
  assert.equal(e.state.currentCatalogSourceOverrideTrackId, 'a');
  assert.equal(e.state.currentCloudSourceOverrideTrackId, 'a');
});

test('single retained preparation cannot adopt a boundary from an earlier native occurrence', async () => {
  const e = setup();
  e.state.playMode = 'single';
  await e.manager.prepareGaplessNext();
  await flush();
  e.changeSettings();
  e.state.nativeTrackSeq = 77;
  e.state.awaitingTrackLoad = true;
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.nativeTrackSeq, 77);
  assert.deepEqual(e.calls.adopted, []);
});

test('single settings-only invalidation accepts a running repeat under its original mode', async () => {
  const e = setup();
  e.state.playMode = 'single';
  await e.manager.prepareGaplessNext();
  await flush();
  e.changeSettings();
  assert.equal(
    e.manager.activateGaplessPreparedTransition(101, 1.5, { mode: 'fade', overlapSecs: 3 }),
    true,
  );
  assert.equal(e.state.currentTrackId, 'a');
  assert.equal(e.state.currentTime, 1.5);
  assert.deepEqual(e.calls.loads, []);
  assert.deepEqual(e.calls.history, ['a']);
});

test('random EOF commits the exact prepared source and records history once', async () => {
  const e = setup();
  e.state.playMode = 'random';
  const unwatch = watch(
    () => e.manager.getGaplessInvalidationKey(),
    () => e.manager.clearGaplessPreparedSource(),
    { flush: 'sync' },
  );
  await e.manager.prepareGaplessNext();
  await flush();
  const targetIndex = e.state.shuffleQueue[0];
  await e.manager.next({ gaplessTransition: true });
  assert.equal(e.state.currentTrackId, ['a', 'b', 'c'][targetIndex]);
  assert.deepEqual(e.calls.commits, [15]);
  assert.equal(e.calls.loads.length, 0);
  assert.deepEqual([...e.state.shuffleHistory], ['a']);
  await e.manager.prev();
  await flush();
  assert.equal(e.state.currentTrackId, 'a');
  assert.deepEqual([...e.state.shuffleHistory], []);
  unwatch();
});

test('random failed preparation loads the same candidate using its resolved URL', async () => {
  let resolutions = 0;
  const e = setup({
    prepare: () => Promise.reject(new Error('decode failed')),
    resolve: async (song) => {
      resolutions++;
      return { url: `https://audio.test/${song.id}.flac` };
    },
  });
  e.state.playMode = 'random';
  await e.manager.prepareGaplessNext();
  await flush();
  const targetIndex = e.state.shuffleQueue[0];
  await e.manager.next({ gaplessTransition: true });
  assert.equal(e.state.currentTrackId, ['a', 'b', 'c'][targetIndex]);
  assert.equal(resolutions, 1);
  assert.equal(e.calls.loads.length, 1);
  assert.deepEqual(e.calls.commits, []);
  assert.deepEqual([...e.state.shuffleHistory], ['a']);
  assert.equal(e.state.shuffleQueue.length, 1);
});

test('random manual skips advance each click without waiting for native preparation', async () => {
  const e = setup();
  e.state.playMode = 'random';
  await e.manager.prepareGaplessNext();
  await flush();
  const firstId = ['a', 'b', 'c'][e.state.shuffleQueue[0]];
  const secondId = ['a', 'b', 'c'][e.state.shuffleQueue[1]];
  const first = e.manager.next();
  assert.equal(e.state.currentTrackId, firstId);
  const second = e.manager.next();
  assert.equal(e.state.currentTrackId, secondId);
  await Promise.all([first, second]);
  assert.deepEqual(e.calls.commits, []);
  assert.deepEqual([...e.state.shuffleHistory], ['a', firstId]);
  assert.equal(e.state.shuffleQueue.length, 0);
});

test('random queued-next wins during preparation and does not consume another random candidate', async () => {
  const e = setup();
  e.state.playMode = 'random';
  await e.manager.prepareGaplessNext();
  await flush();
  const originalQueue = [...e.state.shuffleQueue];
  const queuedId = ['a', 'b', 'c'][originalQueue[1]];
  e.queue.queuedNextTrackIds = [queuedId];
  e.queue.playbackRevision++;
  e.playlist.consumeQueuedNextTrackIds = (ids) => {
    e.queue.queuedNextTrackIds = e.queue.queuedNextTrackIds.filter((id) => !ids.includes(id));
  };
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.at(-1).source.url, `https://audio.test/${queuedId}.flac`);
  assert.deepEqual([...e.state.shuffleQueue], originalQueue);
  assert.deepEqual([...e.queue.queuedNextTrackIds], [queuedId]);
  assert.equal(e.manager.activateGaplessPreparedTransition(102), true);
  assert.equal(e.state.currentTrackId, queuedId);
  assert.deepEqual([...e.queue.queuedNextTrackIds], []);
  e.state.currentTime = 80;
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(
    e.calls.prepared.at(-1).source.url,
    `https://audio.test/${['a', 'b', 'c'][originalQueue[0]]}.flac`,
  );
  assert.equal(e.manager.activateGaplessPreparedTransition(103), true);
  assert.deepEqual([...e.state.shuffleHistory], ['a', queuedId]);
});

test('random settings invalidation retains the candidate without consuming the cycle', async () => {
  const e = setup();
  e.state.playMode = 'random';
  await e.manager.prepareGaplessNext();
  await flush();
  const originalQueue = [...e.state.shuffleQueue];
  e.changeSettings();
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared[0].source.url, e.calls.prepared[1].source.url);
  assert.deepEqual([...e.state.shuffleQueue], originalQueue);
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.deepEqual([...e.state.shuffleQueue], originalQueue.slice(1));
  assert.deepEqual([...e.state.shuffleHistory], ['a']);
});

test('random preparation after direct selection skips the song already selected', async () => {
  const e = setup();
  e.state.playMode = 'random';
  await e.manager.prepareGaplessNext();
  await flush();
  const originalQueue = [...e.state.shuffleQueue];
  const selectedId = ['a', 'b', 'c'][originalQueue[0]];
  await e.manager.playTrack(selectedId, e.queue.songs, { sourceQueueId: e.queue.id });
  e.state.duration = 100;
  e.state.currentTime = 80;
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(
    e.calls.prepared.at(-1).source.url,
    `https://audio.test/${['a', 'b', 'c'][originalQueue[1]]}.flac`,
  );
  assert.deepEqual([...e.state.shuffleQueue], originalQueue.slice(1));
});

test('random queue append preserves pending candidates and adds new tracks', async () => {
  const e = setup();
  e.state.playMode = 'random';
  await e.manager.prepareGaplessNext();
  await flush();
  const originalQueue = [...e.state.shuffleQueue];
  e.queue.songs = [...e.queue.songs, { id: 'd', hash: 'd', duration: 100 }];
  e.queue.playbackRevision++;
  await e.manager.prepareGaplessNext();
  await flush();
  assert.deepEqual([...e.state.shuffleQueue], [...originalQueue, 3]);
  assert.equal(e.calls.prepared[0].source.url, e.calls.prepared[1].source.url);
});

test('random queue replacement discards stale index mappings before preparing', async () => {
  const e = setup();
  e.state.playMode = 'random';
  await e.manager.prepareGaplessNext();
  await flush();
  e.queue.songs = ['a', 'd', 'e'].map((id) => ({ id, hash: id, duration: 100 }));
  e.queue.playbackRevision++;
  await e.manager.prepareGaplessNext();
  await flush();
  assert.match(e.calls.prepared.at(-1).source.url, /\/(d|e)\.flac$/);
  assert.equal(e.manager.activateGaplessPreparedTransition(102), true);
  assert.ok(['d', 'e'].includes(e.state.currentTrackId));
});

test('random preparation skips unplayable songs even when the current song is absent', async () => {
  const e = setup({ playable: (song) => !!song && song.id !== 'b' });
  e.state.playMode = 'random';
  e.state.currentTrackId = 'removed';
  e.queue.songs = e.queue.songs.slice(1);
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared[0].source.url, 'https://audio.test/c.flac');
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.currentTrackId, 'c');
});

test('random none uses ordinary playback and does not repeat within a shuffle cycle', async () => {
  const e = setup();
  e.state.playMode = 'random';
  e.settings.effectiveTrackTransitionMode = 'none';
  await e.manager.prepareGaplessNext();
  assert.equal(e.calls.prepared.length, 0);
  await e.manager.next();
  const firstId = e.state.currentTrackId;
  await e.manager.next();
  assert.notEqual(e.state.currentTrackId, firstId);
  assert.notEqual(e.state.currentTrackId, 'a');
  await e.manager.next();
  assert.equal(e.state.shuffleQueue.length, 1, 'starts a new cycle excluding its current track');
});

test('random single-song queues can prepare and adopt the same song', async () => {
  const e = setup();
  e.state.playMode = 'random';
  e.queue.songs = e.queue.songs.slice(0, 1);
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared[0].source.url, 'https://audio.test/a.flac');
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.currentTrackId, 'a');
});

test('discover always advances forward under list, single and random playback modes', async () => {
  for (const mode of ['list', 'single', 'random']) {
    const e = setup({ discover: true });
    e.state.playMode = mode;
    await e.manager.next();
    assert.equal(e.state.currentTrackId, 'b', mode);
    assert.equal(e.calls.loops.at(-1), false, mode);
  }
});

test('discover waits for a fresh batch at the tail, and never preloads the first song again', async () => {
  let complete;
  let requests = 0;
  const e = setup({
    discover: true,
    replenish: (queue) => {
      requests++;
      return new Promise((resolve) => {
        complete = () => {
          queue.songs = [...queue.songs, { id: 'd', hash: 'd', duration: 100 }];
          queue.playbackRevision++;
          resolve(1);
        };
      });
    },
  });
  e.state.currentTrackId = 'c';
  await e.manager.prepareGaplessNext();
  assert.equal(e.calls.prepared.length, 0);
  const pending = e.manager.next({ gaplessTransition: true });
  assert.equal(requests, 1);
  assert.equal(e.state.currentTrackId, 'c');
  complete();
  await pending;
  assert.equal(e.state.currentTrackId, 'd');
});

test('discover ends without wrapping when no new recommendations are available', async () => {
  const e = setup({ discover: true });
  e.state.currentTrackId = 'c';
  await e.manager.next();
  assert.equal(e.state.currentTrackId, 'c');
  assert.equal(e.state.enginePlayback.status, 'paused');
  assert.equal(e.calls.loads.length, 0);
  assert.equal(e.calls.notices.length, 1);
});

test('discover waiting for a tail batch yields to pause, seek and sleep', async () => {
  for (const interrupt of [
    (state) => {
      state.playbackIntent.shouldPlay = false;
    },
    (state) => {
      state.seekTimestamp++;
    },
    (state) => {
      state.autoNextSuppressed = true;
    },
  ]) {
    let complete;
    const e = setup({
      discover: true,
      replenish: () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    });
    e.state.currentTrackId = 'c';
    const pending = e.manager.next({ gaplessTransition: true });
    interrupt(e.state);
    complete(0);
    await pending;
    assert.equal(e.calls.loads.length, 0);
    assert.equal(e.calls.notices.length, 0);
  }
});

test('discover ignores a late tail response after switching playback source', async () => {
  let complete;
  const e = setup({
    discover: true,
    replenish: () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  });
  e.state.currentTrackId = 'c';
  const pending = e.manager.next();
  e.state.currentSourceQueueId = 'queue:other';
  e.state.playbackRequestSeq++;
  complete(0);
  await pending;
  assert.equal(e.calls.loads.length, 0);
  assert.equal(e.calls.notices.length, 0);
});

function manualTimers() {
  let now = 0;
  let nextId = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++nextId;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of pending) {
        if (timer.at <= now) {
          pending.delete(id);
          timer.fn();
        }
      }
    },
  };
}

test('next-track preloading yields to a quality switch and resumes after it finishes', async () => {
  const { state, manager, calls } = setup();
  state.audioSourceRefreshRequestSeq = state.playbackRequestSeq;
  await manager.prepareGaplessNext();
  assert.equal(calls.prepared.length, 0);
  state.audioSourceRefreshRequestSeq = null;
  await manager.prepareGaplessNext();
  await flush();
  assert.equal(calls.prepared.length, 1);
});

test('preloading also yields while a newer quality preference is waiting to refresh', async () => {
  const e = setup();
  e.state.pendingSettingRefresh = true;
  await e.manager.prepareGaplessNext();
  assert.equal(e.calls.prepared.length, 0);
  e.state.pendingSettingRefresh = false;
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 1);
});

test('persistent quality changes invalidate next-track preparation even under a per-track override', async () => {
  const e = setup();
  e.state.currentAudioQualityOverride = '320';
  const before = e.manager.getGaplessInvalidationKey();
  await e.manager.prepareGaplessNext();
  await flush();
  e.settings.defaultAudioQuality = 'high';
  assert.notEqual(e.manager.getGaplessInvalidationKey(), before);
  e.manager.clearGaplessPreparedSource();
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 2);
  assert.equal(e.manager.activateGaplessPreparedTransition(102, 0), true);
  assert.equal(e.state.currentAudioQualityOverride, null);
  assert.equal(e.settings.defaultAudioQuality, 'high');
});

test('user seek reaches native without waiting for a stuck transition registration', async () => {
  let register;
  const e = setup({
    timers: manualTimers(),
    begin: () =>
      new Promise((resolve) => {
        register = resolve;
      }),
  });
  const registration = e.manager.prepareGaplessNext();
  await e.manager.seek(100);
  assert.deepEqual(e.calls.seeks, [100]);
  assert.equal(e.state.seekTargetTime, null);
  assert.equal(e.state.recentSeekIgnoreEnd, false);
  register(1);
  await registration;
  await flush();
  assert.equal(e.calls.prepared.length, 0);
});

test('only the latest completed seek may reprepare a transition and clear seeking state', async () => {
  const pending = new Map();
  const e = setup({
    timers: manualTimers(),
    seek: (time) => new Promise((resolve) => pending.set(time, resolve)),
  });
  const first = e.manager.seek(75);
  const second = e.manager.seek(80);
  await e.manager.prepareGaplessNext();
  assert.equal(e.calls.prepared.length, 0);
  pending.get(75)();
  await first;
  assert.equal(e.state.seekTargetTime, 80);
  assert.equal(e.calls.prepared.length, 0);
  pending.get(80)();
  await second;
  await flush();
  assert.equal(e.state.seekTargetTime, null);
  assert.equal(e.calls.prepared.length, 1);
});

test('a rapid seek to EOF does not inherit the previous seek end-suppression flag', async () => {
  const e = setup({ timers: manualTimers() });
  await e.manager.seek(50);
  assert.equal(e.state.recentSeekIgnoreEnd, true);
  await e.manager.seek(100);
  assert.equal(e.state.recentSeekIgnoreEnd, false);
});

test('high playback rate scales remaining wall time so near-EOF seeks do not suppress ended', async () => {
  const e = setup({ timers: manualTimers() });
  e.state.playbackRate = 4;
  // 总时长 100s，seek 到 97.9s 仅剩 2.1s 曲目时长；4x 倍速下墙钟仅剩 0.525s，不可吞掉 EOF
  await e.manager.seek(97.9);
  assert.equal(e.state.recentSeekIgnoreEnd, false);
  // 4x 倍速下距结尾 10s（墙钟 2.5s >= 2s）仍保留防抖窗口
  await e.manager.seek(90);
  assert.equal(e.state.recentSeekIgnoreEnd, true);
});

test('seek rejection ends the UI lifecycle without launching background preparation', async () => {
  const e = setup({ timers: manualTimers(), seek: () => Promise.reject(new Error('seek failed')) });
  await assert.rejects(e.manager.seek(80), /seek failed/);
  assert.equal(e.state.seekTargetTime, null);
  assert.equal(e.state.nativeSeekActive, false);
  assert.equal(e.calls.prepared.length, 0);
});

test('a seek completing after a track change cannot clear the new track seek state', async () => {
  let finish;
  const e = setup({
    timers: manualTimers(),
    seek: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const pending = e.manager.seek(80);
  e.state.currentTrackId = 'c';
  e.state.playbackRequestSeq++;
  e.state.seekTargetTime = 10;
  e.state.nativeSeekActive = true;
  finish();
  await pending;
  assert.equal(e.state.seekTargetTime, 10);
  assert.equal(e.state.nativeSeekActive, true);
  assert.equal(e.calls.prepared.length, 0);
});

test('smart preparation can take longer than the playback stall timeout', async () => {
  const timers = manualTimers();
  let finish;
  const e = setup({
    timers,
    prepare: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  e.settings.effectiveTrackTransitionMode = 'automix-pro';
  e.settings.playbackStallTimeout = 8;
  e.state.currentTime = 25;
  await e.manager.prepareGaplessNext();
  await flush();
  timers.advance(20_000);
  assert.equal(e.calls.cleared, 0, 'a healthy analysis must not be cancelled at 8 seconds');
  finish(101);
  await flush();
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.deepEqual(e.calls.warnings, []);
});

test('preparation timeout is bounded even when playback stall recovery is disabled', async () => {
  const timers = manualTimers();
  let finish;
  const e = setup({
    timers,
    prepare: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  e.settings.effectiveTrackTransitionMode = 'automix-pro';
  e.state.currentTime = 25;
  await e.manager.prepareGaplessNext();
  await flush();
  timers.advance(60_000);
  assert.equal(e.calls.cleared, 1);
  assert.equal(e.calls.warnings.length, 1);
  for (let i = 0; i < 50; i++) await e.manager.prepareGaplessNext();
  assert.equal(e.calls.prepared.length, 1, 'a timed-out pair must not enter a retry loop');
  finish(null);
  await flush();
  await e.manager.prepareGaplessNext();
  assert.equal(e.calls.prepared.length, 1, 'late cleanup must not reset timeout suppression');
  e.changeSettings();
  e.state.currentTime = 80;
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 2, 'a settings change allows a fresh attempt');
  finish(null);
  await flush();
});

test('late preparation releases the EOF wait before the song ends and does not restart there', async () => {
  const timers = manualTimers();
  let finish;
  const e = setup({
    timers,
    prepare: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  e.state.currentTime = 95;
  await e.manager.prepareGaplessNext();
  await flush();
  timers.advance(3_000);
  assert.equal(e.calls.cleared, 1);
  e.state.currentTime = 100;
  await e.manager.prepareGaplessNext({ allowAtEnd: true });
  assert.equal(e.calls.prepared.length, 1);
  finish(null);
  await flush();
});

test('the preparation deadline also covers a stalled request registration', async () => {
  const timers = manualTimers();
  let register;
  const e = setup({
    timers,
    begin: () =>
      new Promise((resolve) => {
        register = resolve;
      }),
  });
  const registration = e.manager.prepareGaplessNext();
  timers.advance(18_000);
  assert.equal(e.calls.cleared, 1);
  register(1);
  await registration;
  await flush();
  assert.deepEqual(e.calls.cancelled, [1]);
  assert.equal(e.calls.prepared.length, 0);
});

test('seeking to EOF cancels an existing long preparation instead of waiting for its deadline', async () => {
  const timers = manualTimers();
  let finish;
  const e = setup({
    timers,
    prepare: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  e.settings.effectiveTrackTransitionMode = 'automix-pro';
  e.state.currentTime = 25;
  await e.manager.prepareGaplessNext();
  await flush();
  await e.manager.prepareGaplessNext({ position: 100, allowAtEnd: true, requirePlaying: false });
  assert.equal(e.calls.cleared, 1);
  finish(null);
  await flush();
  assert.deepEqual(e.calls.cancelled, [1]);
});

test('a settings change accepts an already-started old transition without reloading', async () => {
  const e = setup();
  await e.manager.prepareGaplessNext();
  await flush();
  e.changeSettings();
  assert.equal(e.state.currentTrackId, 'a');
  assert.equal(e.state.currentTime, 80);
  assert.equal(
    e.manager.activateGaplessPreparedTransition(101, 1.3, { mode: 'fade', overlapSecs: 3 }),
    true,
  );
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.state.currentTime, 1.3);
  assert.equal(e.calls.adopted.length, 1);
  assert.equal(e.calls.prepared.length, 1);
  assert.equal(e.calls.adoptedLoudness.length, 1);
  assert.deepEqual(e.calls.appliedLoudness, [], 'native retains ownership of overlap gain');
  assert.deepEqual(e.calls.warnings, []);
  assert.match(e.calls.notices[0], /淡入淡出/);
  assert.equal(
    e.manager.activateGaplessPreparedTransition(101),
    true,
    'duplicate boundary is handled without falling through to ordinary file-loaded',
  );
  assert.equal(e.calls.adopted.length, 1, 'boundary is committed once');
});

test('a pending transition is prepared again with the new settings', async () => {
  const e = setup();
  await e.manager.prepareGaplessNext();
  await flush();
  e.changeSettings();
  await e.manager.prepareGaplessNext();
  await flush();
  assert.deepEqual(
    e.calls.prepared.map((call) => call.mode),
    ['fade', 'gapless'],
  );
  assert.equal(e.manager.activateGaplessPreparedTransition(102, 0), true);
  assert.equal(e.state.nativeTrackSeq, 102);
  assert.equal(e.calls.adopted.length, 1);
});

test('late preparation only cancels its own request and retains a started boundary', async () => {
  let finishOld;
  const e = setup({
    prepare: (id) =>
      id === 1
        ? new Promise((resolve) => {
            finishOld = resolve;
          })
        : Promise.resolve(100 + id),
  });
  await e.manager.prepareGaplessNext();
  await flush();
  e.changeSettings();
  await e.manager.prepareGaplessNext();
  await flush();
  const clears = e.calls.cleared;
  finishOld(101);
  await flush();
  assert.equal(e.calls.cleared, clears, 'old completion must not clear the newer preparation');
  assert.deepEqual(e.calls.cancelled, [1]);
  assert.equal(e.manager.activateGaplessPreparedTransition(101, 2), true);
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.state.currentTime, 2);
  assert.deepEqual(e.calls.warnings, []);
});

test('late registration cannot replace a newer preparation with the same decision key', async () => {
  let finishOld;
  const e = setup({
    begin: (id) =>
      id === 1
        ? new Promise((resolve) => {
            finishOld = resolve;
          })
        : Promise.resolve(id),
  });
  const oldRegistration = e.manager.prepareGaplessNext();
  e.changeSettings();
  await e.manager.prepareGaplessNext();
  await flush();
  finishOld(1);
  await oldRegistration;
  await flush();
  assert.deepEqual(
    e.calls.prepared.map((call) => call.id),
    [2],
  );
  assert.equal(e.manager.activateGaplessPreparedTransition(102), true);
});

test('clearing a replacement preparation does not reject a running old transition', async () => {
  const e = setup();
  await e.manager.prepareGaplessNext();
  await flush();
  e.changeSettings();
  await e.manager.prepareGaplessNext();
  await flush();
  e.manager.clearGaplessPreparedSource();
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.calls.adopted.length, 1);
  assert.deepEqual(e.calls.warnings, []);
});

for (const invalidation of ['queue', 'request']) {
  test(`settings-retained transitions still respect ${invalidation} invalidation`, async () => {
    const e = setup();
    await e.manager.prepareGaplessNext();
    await flush();
    e.changeSettings();
    if (invalidation === 'queue') e.queue.playbackRevision++;
    if (invalidation === 'request') e.state.playbackRequestSeq++;
    e.state.awaitingTrackLoad = true;
    assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
    assert.equal(e.state.currentTrackId, 'a');
    assert.equal(e.calls.adopted.length, 0);
    assert.equal(e.calls.warnings.length, 1);
  });
}

for (const mode of ['automix-pro', 'automix-basic', 'fade', 'gapless']) {
  test(`FM ${mode} adopts B exactly once with native position and loudness`, async () => {
    const e = setup({ fm: true });
    e.settings.effectiveTrackTransitionMode = mode;
    const unwatch = watch(
      () => e.manager.getGaplessInvalidationKey(),
      () => e.manager.clearGaplessPreparedSource(),
      { flush: 'sync' },
    );
    await e.manager.prepareGaplessNext();
    await flush();
    assert.deepEqual(
      e.queue.songs.map((s) => s.id),
      ['a'],
    );
    assert.deepEqual(
      e.playlist.personalFmBuffer.map((s) => s.id),
      ['b', 'c'],
    );
    assert.deepEqual(e.calls.history, []);
    assert.equal(
      e.manager.activateGaplessPreparedTransition(101, 1.3, { mode, overlapSecs: 3 }),
      true,
    );
    assert.equal(
      e.manager.activateGaplessPreparedTransition(101, 1.3, { mode, overlapSecs: 3 }),
      true,
    );
    assert.equal(e.state.currentTrackId, 'b');
    assert.equal(e.state.currentTime, 1.3);
    assert.deepEqual(
      e.queue.songs.map((s) => s.id),
      ['a', 'b'],
    );
    assert.deepEqual(
      e.playlist.personalFmBuffer.map((s) => s.id),
      ['c'],
    );
    assert.deepEqual(e.calls.history, ['b']);
    assert.equal(e.calls.loads.length, 0);
    assert.equal(e.calls.adopted.length, 1);
    assert.equal(e.calls.adoptedLoudness.length, 1);
    assert.equal(e.calls.notices.length, 1);
    const feedback = e.fmStore.requests.filter((params) => params.action);
    assert.equal(feedback.length, 1);
    assert.equal(feedback[0].playtime, 80, 'smart hand-off reports actual listening position');
    assert.equal(feedback[0].is_overplay, 0);
    unwatch();
  });
}

for (const playMode of ['single', 'random']) {
  test(`FM ignores saved ${playMode} for next selection and native looping`, async () => {
    const e = setup({ fm: true });
    e.state.playMode = playMode;
    await e.manager.prepareGaplessNext();
    await flush();
    assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
    assert.equal(e.state.currentTrackId, 'b');
    assert.deepEqual(e.calls.loops, [false]);
    assert.equal(e.state.playMode, playMode);
  });
}

test('FM none uses ordinary advance and commits B only after load acceptance', async () => {
  let finish;
  const e = setup({
    fm: true,
    load: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  e.settings.effectiveTrackTransitionMode = 'none';
  await e.manager.prepareGaplessNext();
  assert.equal(e.calls.prepared.length, 0);
  const playback = e.manager.advancePersonalFm(true);
  await flush();
  assert.equal(e.calls.loads.length, 1);
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['b', 'c'],
  );
  assert.deepEqual(e.calls.history, []);
  finish();
  await playback;
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['c'],
  );
  assert.deepEqual(e.calls.history, ['b']);
  assert.deepEqual(
    e.queue.songs.map((s) => s.id),
    ['a', 'b'],
  );
});

test('FM failed preparation falls back to the same B without consuming C', async () => {
  const e = setup({ fm: true, prepare: () => Promise.reject(new Error('decode failed')) });
  await e.manager.prepareGaplessNext();
  await flush();
  await e.manager.advancePersonalFm(true);
  assert.equal(e.state.currentTrackId, 'b');
  assert.deepEqual(e.calls.history, ['b']);
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['c'],
  );
  assert.equal(e.calls.loads.length, 1);
});

test('FM prepared URL is reused for immediate manual next, without another analysis', async () => {
  let resolutions = 0;
  const e = setup({
    fm: true,
    resolve: async (song) => {
      resolutions++;
      return { url: `https://audio.test/${song.id}.flac` };
    },
  });
  await e.manager.prepareGaplessNext();
  await flush();
  await e.manager.next();
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(resolutions, 1);
  assert.equal(e.calls.loads.length, 1);
  assert.equal(e.calls.adopted.length, 0);
});

test('FM dislike does not await feedback or mix the disliked track', async () => {
  const callbacks = [];
  const e = setup({ fm: true, fetch: () => new Promise((resolve) => callbacks.push(resolve)) });
  assert.equal(await e.manager.dislikePersonalFm(), true);
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.calls.prepared.length, 0);
  assert.deepEqual(
    e.queue.songs.map((s) => s.id),
    ['b'],
  );
  assert.equal(e.fmStore.requests.filter((params) => params.action === 'garbage').length, 1);
  assert.equal(e.fmStore.requests.filter((params) => params.action === 'play').length, 0);
  for (const finish of callbacks) finish([]);
  await flush();
});

test('FM session replacement discards an in-flight ordinary load without consuming its candidate', async () => {
  let finish;
  const e = setup({
    fm: true,
    load: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const playback = e.manager.next();
  await flush();
  e.playlist.personalFmSessionEpoch++;
  e.playlist.personalFmBuffer = [{ id: 'new' }];
  finish();
  await playback;
  assert.deepEqual(e.calls.history, []);
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['new'],
  );
  assert.equal(e.state.awaitingTrackLoad, false);
  assert.equal(e.state.enginePlayback.status, 'stopped');
});

test('late FM boundary cannot replace a newer direct selection', async () => {
  const e = setup({ fm: true });
  await e.manager.prepareGaplessNext();
  await flush();
  await e.manager.playPersonalFmTrack({ id: 'c', hash: 'c', duration: 100 });
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.currentTrackId, 'c');
  assert.deepEqual(e.calls.history, ['c']);
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['b'],
  );
});

test('settings-only FM invalidation adopts an already-audible B without reloading', async () => {
  const e = setup({ fm: true });
  await e.manager.prepareGaplessNext();
  await flush();
  e.changeSettings();
  assert.equal(e.manager.activateGaplessPreparedTransition(101, 3), true);
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.state.currentTime, 3);
  assert.equal(e.calls.loads.length, 0);
});

test('FM foreign queued-next takes priority over buffer and forward history', async () => {
  const e = setup({ fm: true });
  e.queue.songs.push({ id: 'history', hash: 'history', duration: 100 });
  e.playlist.playbackQueues.push({
    id: 'foreign',
    songs: [{ id: 'inserted', duration: 100 }],
    playbackRevision: 0,
    queuedNextTrackIds: ['inserted'],
  });
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.currentTrackId, 'inserted');
  assert.equal(e.state.currentSourceQueueId, 'foreign');
  assert.equal(e.playlist.activeQueueId, 'foreign');
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['b', 'c'],
  );
  assert.deepEqual(e.playlist.getQueueById('foreign').queuedNextTrackIds, []);
});

test('FM expired prepared URL can fully resolve again and still commit B once', async () => {
  let resolutions = 0;
  const e = setup({
    fm: true,
    resolve: async () => ({ url: ++resolutions === 1 ? 'expired' : 'fresh' }),
    load: async (source) => {
      if (source.url === 'expired') throw new Error('expired');
    },
  });
  await e.manager.prepareGaplessNext();
  await flush();
  await e.manager.next();
  assert.equal(resolutions, 2);
  assert.deepEqual(
    e.calls.loads.map((s) => s.url),
    ['expired', 'fresh'],
  );
  assert.equal(e.state.currentTrackId, 'b');
  assert.deepEqual(e.calls.history, ['b']);
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['c'],
  );
  assert.equal(e.state.enginePlayback.status, 'playing');
});

for (const action of ['seek', 'stop', 'pause', 'quality', 'sleep']) {
  test(`FM waiting for recommendations yields to ${action}`, async () => {
    let finish;
    const e = setup({
      fm: true,
      timers: manualTimers(),
      fetch: (params) =>
        params.action
          ? Promise.resolve([])
          : new Promise((resolve) => {
              finish = resolve;
            }),
    });
    e.playlist.personalFmBuffer = [];
    const advance = e.manager.advancePersonalFm(true);
    await flush();
    assert.equal(typeof finish, 'function');
    if (action === 'seek') await e.manager.seek(50);
    if (action === 'stop') e.manager.stop();
    if (action === 'pause') await e.manager.togglePlay();
    if (action === 'quality') e.state.playbackRequestSeq++;
    if (action === 'sleep') e.state.autoNextSuppressed = true;
    finish([{ id: 'new', hash: 'new', duration: 100 }]);
    await advance;
    assert.equal(e.calls.loads.length, 0);
    assert.deepEqual(e.calls.history, []);
  });
}

test('FM empty/offline recommendations finish in a stopped state', async () => {
  const e = setup({
    fm: true,
    fetch: async () => {
      throw new Error('offline');
    },
  });
  e.playlist.personalFmBuffer = [];
  await e.manager.advancePersonalFm(true);
  assert.equal(e.state.enginePlayback.status, 'stopped');
  assert.equal(e.state.awaitingTrackLoad, false);
  assert.equal(e.calls.loads.length, 0);
});

test('FM preparation completed after replaying A retains its original request identity', async () => {
  let finish;
  const e = setup({
    fm: true,
    prepare: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  await e.manager.prepareGaplessNext();
  await flush();
  e.changeSettings();
  await e.manager.playPersonalFmTrack(e.queue.songs[0]);
  finish(101);
  await flush();
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.currentTrackId, 'a');
  assert.deepEqual(e.calls.history, ['a']);
  assert.equal(e.calls.loads.length, 1);
});

test('FM rejected old-session boundary falls back to a fresh candidate only once', async () => {
  const e = setup({ fm: true });
  await e.manager.prepareGaplessNext();
  await flush();
  e.playlist.personalFmSessionEpoch++;
  e.playlist.personalFmBuffer = [{ id: 'new', hash: 'new', duration: 100 }];
  e.manager.clearGaplessPreparedSource();
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  await flush();
  assert.equal(e.state.currentTrackId, 'new');
  assert.deepEqual(e.calls.history, ['new']);
  assert.equal(e.calls.loads.length, 1);
});

test('a queued-next insertion arriving during FM refill still wins', async () => {
  let finish;
  const e = setup({
    fm: true,
    fetch: (params) =>
      params.action
        ? Promise.resolve([])
        : new Promise((resolve) => {
            finish = resolve;
          }),
  });
  e.playlist.personalFmBuffer = [];
  const advance = e.manager.advancePersonalFm(true);
  await flush();
  e.playlist.playbackQueues.push({
    id: 'foreign',
    songs: [{ id: 'inserted', hash: 'inserted', duration: 100 }],
    queuedNextTrackIds: ['inserted'],
  });
  finish([{ id: 'fm-new', hash: 'fm-new', duration: 100 }]);
  await advance;
  assert.equal(e.state.currentTrackId, 'inserted');
  assert.deepEqual(e.calls.history, ['inserted']);
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['fm-new'],
  );
});

test('FM preview selection creates a missing queue and commits only the selected song', async () => {
  const e = setup({ fm: true });
  e.playlist.playbackQueues = [];
  await e.manager.playPersonalFmTrack({ id: 'c', hash: 'c', duration: 100 });
  assert.equal(e.state.currentTrackId, 'c');
  assert.deepEqual(e.calls.history, ['c']);
  assert.deepEqual(
    e.playlist.activeQueue.songs.map((s) => s.id),
    ['c'],
  );
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['b'],
  );
});

test('FM previous ignores shuffle history and never wraps past the first song', async () => {
  const e = setup({ fm: true });
  e.state.playMode = 'random';
  e.state.shuffleHistory = ['c'];
  await e.manager.playPersonalFmTrack({ id: 'b', hash: 'b', duration: 100 });
  await e.manager.prev();
  assert.equal(e.state.currentTrackId, 'a');
  await e.manager.prev();
  assert.equal(e.state.currentTrackId, 'a');
  assert.deepEqual(e.calls.history, ['b', 'a']);
});

test('FM exhausted failure retry budget leaves an error state rather than a busy loop', async () => {
  const timers = manualTimers();
  const e = setup({
    fm: true,
    timers,
    resolve: async () => {
      throw new Error('offline');
    },
  });
  e.settings.autoNext = true;
  e.settings.autoNextMaxAttempts = 1;
  await e.manager.next();
  assert.equal(e.state.currentTrackId, 'b');
  timers.advance(1);
  await flush();
  assert.equal(e.state.currentTrackId, 'c');
  assert.equal(e.state.autoNextAttempts, 1);
  assert.equal(e.state.enginePlayback.status, 'error');
  assert.equal(e.state.autoNextTimer, null);
  assert.deepEqual(e.calls.history, []);
  assert.deepEqual(
    e.queue.songs.map((s) => s.id),
    ['a'],
  );
  assert.deepEqual(
    e.playlist.personalFmBuffer.map((s) => s.id),
    ['c'],
  );
});

test('round14: pending FM queue creation receives playback ownership and cancels on stop', async () => {
  const e = setup({ fm: true });
  e.playlist.playbackQueues = [];
  e.playlist.personalFmBuffer = [];
  let finish, options;
  e.playlist.startPersonalFm = (value) => {
    options = value;
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const operation = e.manager.playPersonalFmTrack();
  assert.equal(typeof options?.isCurrent, 'function');
  assert.equal(options.isCurrent(), true);
  e.manager.stop();
  assert.equal(options.isCurrent(), false);
  finish(true);
  await operation;
  assert.deepEqual(e.calls.history, []);
});

const resolvedMv = (urls = ['https://mv.test/official.mp4']) => ({
  url: urls[0],
  urls,
  sources: urls.map((url) => ({ url })),
  sourceKind: 'mv',
  quality: null,
  effect: 'none',
  loudness: null,
});
const deferMv = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

test('MV fallback is off by default and URL unavailability keeps the existing failure state', async () => {
  const e = setup({ resolve: async () => ({ url: '' }), resolveMv: async () => resolvedMv() });
  await e.manager.playTrack('a', e.queue.songs);
  assert.equal(e.calls.mvResolves.length, 0);
  assert.equal(e.state.playbackIntent.phase, 'failed');
});

test('URL resolution failure starts MV audio at zero and retains song identity without caching its URL', async () => {
  const e = setup({
    mvEnabled: true,
    resolve: async () => ({ url: '' }),
    resolveMv: async () => resolvedMv(),
  });
  await e.manager.playTrack('a', e.queue.songs);
  assert.deepEqual(e.calls.mvResolves, ['a']);
  assert.equal(e.state.currentTrackId, 'a');
  assert.equal(e.state.currentTime, 0);
  assert.equal(e.state.currentResolvedSourceKind, 'mv');
  assert.equal(e.state.currentResolvedAudioQuality, null);
  assert.equal(e.state.currentResolvedAudioLoudness, null);
  assert.equal(e.state.playbackIntent.phase, 'ready');
  assert.equal(e.queue.songs[0].audioUrl, undefined);
  assert.equal(e.state.currentTrackSnapshot.audioUrl, undefined);
  assert.deepEqual(e.calls.history, ['a']);
});

test('thrown URL request falls back while preserving an initial paused intent', async () => {
  const e = setup({
    mvEnabled: true,
    resolve: async () => {
      throw new Error('request failed');
    },
    resolveMv: async () => resolvedMv(),
  });
  await e.manager.playTrack('a', e.queue.songs, { autoPlay: false });
  assert.equal(e.state.currentResolvedSourceKind, 'mv');
  assert.equal(e.state.enginePlayback.status, 'paused');
  assert.equal(e.calls.plays, 0);
});

test('synchronous ordinary decoder failure falls back to the native MV source', async () => {
  const e = setup({
    mvEnabled: true,
    load: async (source) => {
      if (typeof source === 'string' || !source.url.includes('mv.test'))
        throw new Error('failed to create audio decoder');
    },
    resolveMv: async () => resolvedMv(),
  });
  await e.manager.playTrack('a', e.queue.songs);
  assert.equal(e.state.currentResolvedSourceKind, 'mv');
  assert.equal(e.calls.loads.length, 2);
  assert.equal(e.state.enginePlayback.status, 'playing');
});

test('ordinary candidates are exhausted before runtime decode failure switches to MV at zero', async () => {
  let fail = false;
  const e = setup({
    mvEnabled: true,
    resolve: async () => ({
      url: 'https://audio.test/primary',
      urls: ['https://audio.test/primary', 'https://audio.test/backup'],
      quality: 'flac',
    }),
    load: async (source) => {
      if (fail && source.url.includes('audio.test')) throw new Error('decode failed');
    },
    resolveMv: async () => resolvedMv(),
  });
  await e.manager.playTrack('a', e.queue.songs);
  e.state.currentTime = 60;
  e.state.climaxMarks = [{ start: 50, end: 70 }];
  fail = true;
  assert.equal(
    await e.manager.recoverAudioSource({
      error: { errorCode: 'decode', message: 'failed' },
      position: 60,
    }),
    true,
  );
  assert.equal(e.calls.loads[1].url, 'https://audio.test/backup');
  assert.equal(e.calls.loads[2].url, 'https://mv.test/official.mp4');
  assert.equal(e.state.currentTime, 0);
  assert.deepEqual(e.calls.seeks, []);
  assert.deepEqual(e.state.climaxMarks, []);
  assert.deepEqual(e.calls.history, ['a']);
});

test('DSP, output and seek errors do not trigger MV recovery', async () => {
  const e = setup({ mvEnabled: true, resolveMv: async () => resolvedMv() });
  await e.manager.playTrack('a', e.queue.songs);
  for (const errorCode of ['dsp', 'cache', 'output-stream', 'seek']) {
    assert.equal(
      await e.manager.recoverAudioSource({ error: { errorCode, message: 'decode failed' } }),
      false,
    );
  }
  assert.deepEqual(e.calls.mvResolves, []);
});

test('concurrent native errors share one MV request and honor pause during resolution', async () => {
  const pending = deferMv();
  const e = setup({ mvEnabled: true, resolveMv: () => pending.promise });
  await e.manager.playTrack('a', e.queue.songs);
  const first = e.manager.recoverAudioSource({ error: { errorCode: 'decode', message: 'failed' } });
  const second = e.manager.recoverAudioSource({
    error: { errorCode: 'decode', message: 'failed' },
  });
  assert.equal(first, second);
  await flush();
  assert.deepEqual(e.calls.mvResolves, ['a']);
  await e.manager.togglePlay();
  pending.resolve(resolvedMv());
  assert.equal(await first, true);
  assert.equal(e.calls.plays, 1); // original audio only
  assert.equal(e.state.enginePlayback.status, 'paused');
});

test('switching songs discards late MV results without failing the new song', async () => {
  const pending = deferMv();
  const e = setup({ mvEnabled: true, resolveMv: () => pending.promise });
  await e.manager.playTrack('a', e.queue.songs);
  const recovery = e.manager.recoverAudioSource({
    error: { errorCode: 'decode', message: 'failed' },
  });
  await flush();
  await e.manager.playTrack('b', e.queue.songs);
  pending.resolve(resolvedMv());
  assert.equal(await recovery, true);
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.state.currentResolvedSourceKind, 'catalog');
  assert.equal(e.calls.loads.length, 2);
  assert.equal(e.state.enginePlayback.status, 'playing');
});

test('account invalidation or disabling the setting prevents a pending MV from loading', async () => {
  for (const reason of ['account', 'setting']) {
    const pending = deferMv();
    let sessionCurrent = true;
    const e = setup({
      mvEnabled: true,
      resolveMv: () => pending.promise,
      captureMvSession: () => () => sessionCurrent,
    });
    await e.manager.playTrack('a', e.queue.songs);
    const recovery = e.manager.recoverAudioSource({
      error: { errorCode: 'decode', message: 'failed' },
    });
    await flush();
    if (reason === 'account') sessionCurrent = false;
    else e.settings.mvAudioFallbackEnabled = false;
    pending.resolve(resolvedMv());
    assert.equal(await recovery, reason === 'account');
    assert.equal(e.calls.loads.length, 1);
    assert.equal(e.state.currentResolvedSourceKind, 'catalog');
  }
});

test('MV candidate exhaustion falls back to the existing failure state without resolving another MV', async () => {
  const e = setup({
    mvEnabled: true,
    resolve: async () => ({ url: '' }),
    resolveMv: async () => resolvedMv(['https://mv.test/one', 'https://mv.test/two']),
    load: async () => {
      throw new Error('decode failed');
    },
  });
  await e.manager.playTrack('a', e.queue.songs);
  assert.equal(e.state.enginePlayback.status, 'error');
  assert.equal(e.calls.loads.length, 2);
  assert.deepEqual(e.calls.mvResolves, ['a']);
  assert.equal(
    await e.manager.recoverAudioSource({ error: { errorCode: 'decode', message: 'failed' } }),
    false,
  );
  assert.deepEqual(e.calls.mvResolves, ['a']);
});

test('asynchronous MV decode failure tries its backup from zero without seeking the old position', async () => {
  const e = setup({
    mvEnabled: true,
    resolve: async () => ({ url: '' }),
    resolveMv: async () => resolvedMv(['https://mv.test/one', 'https://mv.test/two']),
  });
  await e.manager.playTrack('a', e.queue.songs);
  e.state.currentTime = 60;
  assert.equal(
    await e.manager.recoverAudioSource({
      error: { errorCode: 'decode', message: 'failed' },
      position: 60,
    }),
    true,
  );
  assert.equal(e.state.currentPlaybackSource.url, 'https://mv.test/two');
  assert.equal(e.state.currentTime, 0);
  assert.deepEqual(e.calls.seeks, []);
  assert.equal(e.queue.songs[0].audioUrl, undefined);
});

test('a non-media error in a backup candidate stops recovery before MV resolution', async () => {
  let fail = false;
  const e = setup({
    mvEnabled: true,
    resolve: async () => ({
      url: 'https://audio.test/one',
      urls: ['https://audio.test/one', 'https://audio.test/two'],
    }),
    load: async () => {
      if (fail) throw { errorCode: 'dsp', message: 'DSP failed' };
    },
    resolveMv: async () => resolvedMv(),
  });
  await e.manager.playTrack('a', e.queue.songs);
  fail = true;
  assert.equal(
    await e.manager.recoverAudioSource({ error: { errorCode: 'decode', message: 'failed' } }),
    false,
  );
  assert.equal(e.calls.mvResolves.length, 0);
});

test('MV stall recovery refreshes MV addresses rather than reopening ordinary audio', async () => {
  let regularCalls = 0;
  const e = setup({
    mvEnabled: true,
    resolve: async () => {
      regularCalls++;
      return { url: '' };
    },
    resolveMv: async () => resolvedMv(),
  });
  await e.manager.playTrack('a', e.queue.songs);
  e.state.currentTime = 60;
  await e.manager.recoverFromStall(60);
  assert.equal(regularCalls, 1);
  assert.equal(e.calls.mvResolves.length, 2);
  assert.equal(e.state.currentResolvedSourceKind, 'mv');
  assert.equal(e.state.currentTime, 0);
  assert.deepEqual(e.calls.seeks, []);
});

test('MV unavailability feedback belongs to this song and is cleared when another song starts', async () => {
  const reason = '关联视频均被平台标记为短视频，未找到可用 MV';
  const e = setup({
    mvEnabled: true,
    resolve: async (song) => ({ url: song.id === 'a' ? '' : 'https://audio.test/b' }),
    resolveMv: async (_track, _current, unavailable) => {
      unavailable(reason);
      return null;
    },
  });
  await e.manager.playTrack('a', e.queue.songs);
  assert.equal(e.state.mvAudioFallbackFailureReason, reason);
  assert.equal(e.state.enginePlayback.status, 'error');
  await e.manager.playTrack('b', e.queue.songs);
  assert.equal(e.state.mvAudioFallbackFailureReason, '');
  assert.equal(e.state.enginePlayback.status, 'playing');
});

test('optional metadata does not hold playback and changes only the active queue song', async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const e = setup({ metadata: () => pending });
  await e.manager.playTrack('b', e.queue.songs);
  assert.equal(e.calls.plays, 1, 'play must complete while metadata remains pending');
  assert.equal(e.calls.metadata.length, 1);
  assert.equal(e.state.currentTrackSnapshot.artist, undefined);
  finish({
    artist: 'Embedded singer',
    album: 'Embedded album',
    coverUrl: 'echo-player-cover://artwork/test.png',
  });
  await flush();
  assert.equal(e.state.currentTrackSnapshot.artist, 'Embedded singer');
  assert.equal(e.queue.songs[1].albumName, 'Embedded album');
  assert.equal(e.queue.songs[0].artist, undefined);
  assert.equal(e.queue.songs[2].artist, undefined);
});

test('prepared songs receive metadata only after the real playback boundary', async () => {
  const e = setup({ metadata: async () => ({ artist: 'Embedded singer' }) });
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.metadata.length, 0);
  assert.equal(e.queue.songs[1].artist, undefined);
  e.manager.activateGaplessPreparedTransition(101);
  await flush();
  assert.deepEqual(e.calls.metadata, [[101, true]]);
  assert.equal(e.state.currentTrackSnapshot.artist, 'Embedded singer');
});

test('playing and replaying songs keeps native lyric text only on the current snapshot', async () => {
  const lyric = '内嵌歌词'.repeat(10000);
  const e = setup({
    metadata: async (seq) => ({ artist: 'Embedded singer', lyric: `${seq}:${lyric}` }),
  });
  for (const id of ['a', 'b', 'c', 'a']) {
    await e.manager.playTrack(id, e.queue.songs);
    await flush();
    assert.ok(e.state.currentTrackSnapshot.embeddedMetadata.lyric.endsWith(lyric));
    assert.equal(e.state.currentTrackSnapshot.id, id);
    for (const song of [...e.queue.songs, ...e.state.currentPlaylist]) {
      assert.equal(song.embeddedMetadata, undefined);
      assert.equal(song.lyric, undefined);
    }
    const readCount = e.calls.metadata.length;
    await e.manager.completeEmbeddedMetadata();
    assert.equal(e.calls.metadata.length, readCount);
  }
  assert.equal(e.calls.metadata.length, 4);
});

test('metadata containing only reader tags does not replace queue arrays', async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const e = setup({ metadata: () => pending });
  e.queue.songs[1].title = 'Catalog title';
  e.queue.songs[1].name = 'Catalog title';
  e.queue.songs[1].artist = 'Catalog artist';
  e.queue.songs[1].album = 'Catalog album';
  e.queue.songs[1].coverUrl = 'Catalog cover';
  await e.manager.playTrack('b', e.queue.songs);
  const queueSongs = e.queue.songs,
    playlist = e.state.currentPlaylist;
  finish({ title: 'Tag title', artist: 'Tag singer', lyric: 'Native lyrics' });
  await flush();
  assert.equal(e.state.currentTrackSnapshot.embeddedMetadata.lyric, 'Native lyrics');
  assert.equal(e.queue.songs, queueSongs);
  assert.equal(e.state.currentPlaylist, playlist);
  assert.equal(e.queue.songs[1].embeddedMetadata, undefined);
});

test('stop releases the displayed embedded lyric along with the active snapshot', () => {
  let clears = 0;
  const e = setup({
    lyrics: { currentCandidateKey: 'embedded', clear: () => clears++, fetchLyrics: noop },
  });
  e.state.currentTrackSnapshot = { id: 'a', embeddedMetadata: { lyric: 'Native lyrics' } };
  e.manager.stop();
  assert.equal(e.state.currentTrackSnapshot, null);
  assert.equal(clears, 1);
});

const ktvOriginalSource = (song) => ({
  url: `https://audio.test/${song.id}.flac`,
  effect: 'none',
  quality: 'flac',
  loudness: null,
  sourceKind: 'catalog',
});
const ktvAccompanimentSource = (song) => ({
  url: `https://audio.test/${song.id}-acc.mp3`,
  effect: 'accompaniment',
  quality: 'flac',
  loudness: null,
  sourceKind: 'catalog',
});

const ktvStems = (song) => ({
  vocal: {
    url: `https://audio.test/${song.id}-stems.mkv`,
    audioTrackId: 2,
    effect: 'vocal',
    sourceKind: 'catalog',
  },
  accompaniment: {
    url: `https://audio.test/${song.id}-stems.mkv`,
    audioTrackId: 1,
    effect: 'accompaniment',
    sourceKind: 'catalog',
  },
});
const deferredStem = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

for (const stage of ['resolve', 'attach']) {
  test(`冷起播从 41 秒恢复，分轨 ${stage} 挂起不阻塞原声播放、ready 或历史`, async () => {
    const stems = deferredStem();
    const attachment = deferredStem();
    const e = setup({
      resumePosition: (_state, id) => {
        assert.equal(id, 'a');
        return 41;
      },
      resolve: ktvOriginalSource,
      resolveStems: (song) => (stage === 'resolve' ? stems.promise : ktvStems(song)),
      attach: () => attachment.promise,
    });
    e.settings.stemMixingEnabled = true;
    e.settings.stemBalance = -0.25;
    e.state.currentTrackId = null;
    e.state.currentTrackSnapshot = null;
    e.state.currentTime = 0;
    let committed = false;
    const playback = e.manager.playTrack('a', e.queue.songs).then(() => (committed = true));
    await flush();
    assert.equal(committed, true, '原声起播不应等待分轨');
    await playback;
    assert.deepEqual(e.calls.loadOptions, [{ force: true, startPosition: 41 }]);
    assert.equal(e.calls.loads.length, 1);
    assert.equal(e.calls.loads[0].url, 'https://audio.test/a.flac');
    assert.equal(e.calls.plays, 1);
    assert.equal(e.state.currentTime, 41);
    assert.equal(e.state.playbackIntent.phase, 'ready');
    assert.equal(e.state.enginePlayback.status, 'playing');
    assert.deepEqual(e.calls.history, ['a']);
    assert.equal(e.state.stemMixStream, null);
    assert.deepEqual(e.calls.seeks, []);
    assert.equal(e.calls.stemResolves.length, 1);
    const nativeSeq = e.state.nativeTrackSeq;
    await e.manager.prepareGaplessNext();
    assert.equal(e.calls.prepared.length, 0, '附加挂起期间不准备下一首过渡');
    e.settings.stemBalance = 0.4;
    stems.resolve(ktvStems(e.queue.songs[0]));
    await flush();
    assert.equal(e.calls.laneAttachments.length, 1);
    assert.equal(e.calls.laneAttachments[0].options.balance, stage === 'resolve' ? 0.4 : -0.25);
    e.settings.stemBalance = -0.8;
    attachment.resolve(true);
    await flush();
    assert.equal(e.state.stemMixStream?.trackId, 'a');
    assert.deepEqual(e.calls.balances, [-0.8]);
    assert.equal(e.state.nativeTrackSeq, nativeSeq);
    assert.equal(e.state.currentTime, 41);
    assert.equal(e.calls.loads.length, 1);
    assert.equal(e.calls.plays, 1);
    assert.equal(e.calls.laneLoads.length, 0);
    assert.deepEqual(e.calls.history, ['a']);
  });
}

for (const failure of ['解析拒绝', '缺少分轨', '附加失败', '附加拒绝', '附加超时']) {
  test(`伴唱${failure}只反馈不可用，原声不重载、不进入失败状态`, async () => {
    const e = setup({
      resolve: ktvOriginalSource,
      resolveStems: async (song) => {
        if (failure === '解析拒绝') throw new Error('stem lookup failed');
        return failure === '缺少分轨' ? { vocal: null, accompaniment: null } : ktvStems(song);
      },
      attach: async (_sources, options) => {
        assert.equal(options.timeoutMs, 15000);
        if (failure === '附加拒绝') throw new Error('decode failed');
        if (failure === '附加超时') throw new Error('lane attachment timed out');
        return false;
      },
    });
    e.settings.stemMixingEnabled = true;
    e.settings.autoNext = true;
    await e.manager.playTrack('a', e.queue.songs);
    await flush();
    assert.equal(e.calls.loads.length, 1);
    assert.equal(e.calls.laneLoads.length, 0);
    assert.equal(e.calls.plays, 1);
    assert.equal(e.state.nativeTrackSeq, 201);
    assert.equal(e.state.stemMixStream, null);
    assert.equal(e.state.playbackIntent.phase, 'ready');
    assert.equal(e.state.playbackIntent.shouldPlay, true);
    assert.equal(e.state.enginePlayback.status, 'playing');
    assert.equal(e.state.lastError, null);
    assert.equal(e.state.autoNextTimer, null);
    assert.deepEqual(e.calls.history, ['a']);
    assert.deepEqual(e.calls.balances, []);
    assert.deepEqual(
      e.calls.playbackNotices.map(({ code }) => code),
      ['stem-mix-unavailable'],
    );
  });
}

for (const stage of ['resolve', 'attach']) {
  for (const action of ['切歌', '关闭', 'stop', 'seek']) {
    test(`分轨 ${stage} 挂起后${action}，迟到结果不能附加或标记旧请求`, async () => {
      const stems = deferredStem();
      const attachments = [];
      const seeking = deferredStem();
      const e = setup({
        resolve: ktvOriginalSource,
        resolveStems: (song) =>
          song.id === 'a' && stage === 'resolve' ? stems.promise : ktvStems(song),
        attach: () => {
          const pending = deferredStem();
          attachments.push(pending);
          return pending.promise;
        },
        seek: () => seeking.promise,
        timers: manualTimers(),
      });
      e.settings.stemMixingEnabled = true;
      await e.manager.playTrack('a', e.queue.songs);
      await flush();
      const old = e.manager.prepareStemMix(e.queue.songs[0]);
      const cancelled = e.calls.laneCancels;
      let seek;
      if (action === '切歌') await e.manager.playTrack('b', e.queue.songs);
      if (action === '关闭') {
        e.settings.stemMixingEnabled = false;
        e.manager.cancelStemMixPreparation();
      }
      if (action === 'stop') e.manager.stop();
      if (action === 'seek') seek = e.manager.seek(50);
      await flush();
      assert.ok(e.calls.laneCancels > cancelled);
      stems.resolve(ktvStems(e.queue.songs[0]));
      if (stage === 'attach') attachments[0].resolve(true);
      assert.equal(await old, false);
      await flush();
      assert.equal(e.state.stemMixStream, null);
      assert.deepEqual(e.calls.balances, []);
      assert.deepEqual(e.calls.playbackNotices, []);
      const oldAttachments = e.calls.laneAttachments.filter(({ sources }) =>
        sources[0].url.includes('/a-stems'),
      );
      assert.equal(oldAttachments.length, stage === 'attach' ? 1 : 0);
      if (action === 'seek') {
        assert.equal(e.state.seekTargetTime, 50);
        assert.deepEqual(e.calls.seeks, [50]);
        seeking.resolve();
        await seek;
        await flush();
        assert.equal(e.calls.laneAttachments.length, stage === 'attach' ? 2 : 1);
        attachments.at(-1).resolve(true);
        await flush();
        assert.equal(e.state.stemMixStream?.trackId, 'a', 'seek 完成后独立重试附加');
        assert.equal(e.state.currentTime, 50);
        assert.equal(e.calls.loads.length, 1);
        assert.equal(e.state.nativeTrackSeq, 201);
      } else if (action === '切歌') {
        attachments.at(-1).resolve(true);
        await flush();
        assert.equal(e.state.stemMixStream?.trackId, 'b');
        assert.equal(e.state.currentTrackId, 'b');
        assert.equal(e.calls.loads.length, 2);
        assert.equal(e.state.nativeTrackSeq, 202);
      } else {
        assert.equal(e.calls.loads.length, 1);
        if (action === 'stop') assert.equal(e.state.enginePlayback.status, 'stopped');
        else assert.equal(e.state.enginePlayback.status, 'playing');
      }
    });
  }
}

for (const stage of ['resolve', 'attach']) {
  test(`重复 ensure 在分轨 ${stage} 阶段 singleflight，成功后不重复附加`, async () => {
    const stems = deferredStem();
    const attachment = deferredStem();
    const e = setup({
      resolve: ktvOriginalSource,
      resolveStems: (song) => (stage === 'resolve' ? stems.promise : ktvStems(song)),
      attach: () => attachment.promise,
    });
    e.settings.stemMixingEnabled = true;
    await e.manager.playTrack('a', e.queue.songs);
    await flush();
    const first = e.manager.prepareStemMix(e.queue.songs[0]);
    const second = e.manager.prepareStemMix(e.queue.songs[0]);
    assert.equal(first, second);
    stems.resolve(ktvStems(e.queue.songs[0]));
    await flush();
    assert.equal(e.calls.stemResolves.length, 1);
    assert.equal(e.calls.laneAttachments.length, 1);
    attachment.resolve(true);
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(await e.manager.prepareStemMix(e.queue.songs[0]), true);
    assert.equal(e.calls.laneAttachments.length, 1);
    assert.equal(e.calls.loads.length, 1);
  });
}

for (const kind of ['cloud', 'preResolved']) {
  test(`${kind} 起播保持单路，不解析或附加分轨`, async () => {
    const e = setup({ resolve: ktvOriginalSource, resolveStems: ktvStems });
    e.settings.stemMixingEnabled = true;
    if (kind === 'cloud') e.queue.songs[0].source = 'cloud';
    await e.manager.playTrack('a', e.queue.songs, {
      ...(kind === 'preResolved' ? { preResolved: ktvOriginalSource(e.queue.songs[0]) } : {}),
    });
    await flush();
    assert.equal(e.calls.loads.length, 1);
    assert.equal(e.calls.plays, 1);
    assert.equal(e.calls.stemResolves.length, 0);
    assert.equal(e.calls.laneAttachments.length, 0);
    assert.equal(e.state.stemMixStream, null);
  });
}

for (const invalidation of [
  { playbackRequestSeq: 99 },
  { currentTrackId: 'b' },
  { audioEffect: 'vocal' },
  { currentResolvedAudioEffect: 'vocal' },
  { currentResolvedSourceKind: 'cloud' },
  { awaitingTrackLoad: true },
  { nativeSeekActive: true },
  { seekTargetTime: 50 },
]) {
  test(`ensure 门禁拒绝 ${Object.keys(invalidation)[0]} 不匹配的会话`, async () => {
    const e = setup({ resolve: ktvOriginalSource, resolveStems: ktvStems });
    await e.manager.playTrack('a', e.queue.songs);
    const requestSeq = e.state.playbackRequestSeq;
    e.settings.stemMixingEnabled = true;
    Object.assign(e.state, invalidation);
    assert.equal(await e.manager.prepareStemMix(e.queue.songs[0], requestSeq), false);
    assert.equal(e.calls.stemResolves.length, 0);
    assert.equal(e.calls.laneAttachments.length, 0);
    assert.equal(e.calls.loads.length, 1);
  });
}

test('伴唱附加和下一首过渡从 resolver 保留每槽全部主备候选及各自音轨', async () => {
  const candidatesFor = (id) => [
    `https://audio.test/${id}-stems.mkv`,
    `https://backup.test/${id}-stems.mkv`,
    `https://backup2.test/${id}-stems.mkv`,
  ];
  const e = setup({
    resolve: async (song) => ktvOriginalSource(song),
    resolveStems: async (song) =>
      Object.fromEntries(
        ['vocal', 'accompaniment'].map((effect) => {
          const urls = candidatesFor(song.id);
          const sources = urls.map((url) => ({ url, audioTrackId: effect === 'vocal' ? 2 : 1 }));
          return [
            effect,
            {
              url: urls[0],
              urls: [...urls, urls[1]],
              source: sources[0],
              sources,
              effect,
              sourceKind: 'catalog',
            },
          ];
        }),
      ),
  });
  e.settings.stemMixingEnabled = true;
  await e.manager.playTrack('a', e.queue.songs);
  await flush();
  assert.deepEqual(e.calls.laneAttachments[0].options.candidateUrls, [
    candidatesFor('a'),
    candidatesFor('a'),
  ]);
  assert.equal(e.calls.laneAttachments[0].options.timeoutMs, 28000, '每个备用地址都有下载预算');
  assert.deepEqual(
    e.calls.laneAttachments[0].sources.map((source) => source.audioTrackId),
    [2, 1],
  );
  e.state.currentTime = 80;
  e.state.duration = 100;
  await e.manager.prepareGaplessNext();
  await flush();
  assert.deepEqual(e.calls.prepared[0].auxiliaryCandidateUrls, [
    candidatesFor('b'),
    candidatesFor('b'),
  ]);
  assert.deepEqual(e.calls.prepared[0].auxSources, [
    { url: candidatesFor('b')[0], audioTrackId: 2 },
    { url: candidatesFor('b')[0], audioTrackId: 1 },
  ]);
  assert.equal(e.calls.loads.length, 1);
  assert.equal(e.calls.laneLoads.length, 0);
});

test('伴唱先加载原声并提交播放，再附加同一 MKV 的人声和伴奏且不增加主轨序号', async () => {
  const e = setup({
    resolve: async (song) => ktvOriginalSource(song),
    resolveEffect: async (song, effect) =>
      effect === 'vocal' || effect === 'accompaniment'
        ? {
            url: `https://audio.test/${song.id}-stems.mkv`,
            audioTrackId: effect === 'vocal' ? 2 : 1,
            effect,
            quality: 'flac',
            loudness: null,
            sourceKind: 'catalog',
          }
        : null,
  });
  e.settings.stemMixingEnabled = true;
  e.settings.stemBalance = 0.25;
  await e.manager.playTrack('a', e.queue.songs);
  await flush();
  assert.equal(e.calls.loads.length, 1);
  assert.equal(e.calls.loads[0].url, 'https://audio.test/a.flac');
  assert.equal(e.calls.laneLoads.length, 0);
  assert.equal(e.calls.laneAttachments.length, 1);
  assert.deepEqual(
    e.calls.laneAttachments[0].sources.map((source) => [source.url, source.audioTrackId ?? null]),
    [
      ['https://audio.test/a-stems.mkv', 2],
      ['https://audio.test/a-stems.mkv', 1],
    ],
  );
  assert.deepEqual(e.calls.laneAttachments[0].options, {
    balance: 0.25,
    timeoutMs: 15000,
    candidateUrls: [['https://audio.test/a-stems.mkv'], ['https://audio.test/a-stems.mkv']],
  });
  assert.deepEqual(e.calls.balances, [0.25]);
  assert.deepEqual(e.calls.events, ['source', 'play', 'history', 'attach']);
  assert.equal(e.state.nativeTrackSeq, 201);
  assert.equal(e.calls.audioResolves.length, 1);
  assert.deepEqual(e.calls.audioResolves[0].options, { effect: 'none' });
  assert.equal(e.state.stemMixStream?.trackId, 'a');
  assert.equal(e.state.currentResolvedAudioEffect, 'none');
});

test('伴唱混音缺少分轨时回退原声单路且不开启混音状态', async () => {
  const e = setup({
    resolve: async (song) => ktvOriginalSource(song),
    resolveEffect: async (song, effect) =>
      effect === 'accompaniment' ? ktvAccompanimentSource(song) : null,
  });
  e.settings.stemMixingEnabled = true;
  await e.manager.playTrack('a', e.queue.songs);
  await flush();
  assert.equal(e.calls.laneLoads.length, 0);
  assert.equal(e.calls.loads.length, 1);
  assert.equal(e.state.stemMixStream, null);
  assert.equal(e.state.currentResolvedAudioEffect, 'none');
  assert.equal(e.calls.loads[0].url, 'https://audio.test/a.flac');
});

test('三路过渡候选全部失败后不重复下载，准备上下文变化时允许重试', async () => {
  const e = setup({
    resolve: async (song) => ktvOriginalSource(song),
    resolveStems: async (song) => ktvStems(song),
    prepare: async () => null,
  });
  e.settings.stemMixingEnabled = true;
  e.state.stemMixStream = { trackId: 'a' };
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 1);
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 1, '同一失败上下文不能逐帧重试所有候选');
  e.state.playbackRequestSeq++;
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 2, '新的播放代次不沿用旧失败标记');
});

test('伴唱混音会话下准备过渡会携带下一首分轨并在边界激活时恢复混音标记', async () => {
  const e = setup({
    resolve: async (song) => ktvOriginalSource(song),
    resolveEffect: async (song, effect) =>
      effect === 'vocal' || effect === 'accompaniment'
        ? {
            url: `https://audio.test/${song.id}-stems.mkv`,
            audioTrackId: effect === 'vocal' ? 2 : 1,
            effect,
            quality: 'flac',
            loudness: null,
            sourceKind: 'catalog',
          }
        : null,
  });
  e.settings.stemMixingEnabled = true;
  e.state.stemMixStream = { trackId: 'a' };
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 1);
  assert.deepEqual(e.calls.prepared[0].auxSources, [
    { url: 'https://audio.test/b-stems.mkv', audioTrackId: 2 },
    { url: 'https://audio.test/b-stems.mkv', audioTrackId: 1 },
  ]);
  assert.equal(e.manager.activateGaplessPreparedTransition(101), true);
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.state.stemMixStream?.trackId, 'b');
  // 过渡由原生接管三路分轨，不再触发渲染层完整重载
  assert.equal(e.calls.laneLoads.length, 0);
  assert.equal(e.calls.loads.length, 0);
});

for (const mode of ['gapless', 'fade', 'automix-basic', 'automix-pro']) {
  test(`连续 ${mode} 自然过渡保留同一 MKV 中的人声和伴奏音轨映射`, async () => {
    const e = setup({
      resolve: async (song) => ktvOriginalSource(song),
      resolveEffect: async (song, effect) =>
        effect === 'vocal' || effect === 'accompaniment'
          ? {
              url: `https://audio.test/${song.id}-stems.mkv`,
              audioTrackId: effect === 'vocal' ? 2 : 1,
              effect,
              quality: 'flac',
              loudness: null,
              sourceKind: 'catalog',
            }
          : null,
    });
    e.settings.stemMixingEnabled = true;
    e.settings.effectiveTrackTransitionMode = mode;
    e.state.stemMixStream = { trackId: 'a' };
    for (const [index, target] of ['b', 'c', 'a'].entries()) {
      e.state.currentTime = 80;
      await e.manager.prepareGaplessNext();
      await flush();
      assert.equal(e.calls.prepared.length, index + 1);
      assert.deepEqual(e.calls.prepared.at(-1).auxSources, [
        { url: `https://audio.test/${target}-stems.mkv`, audioTrackId: 2 },
        { url: `https://audio.test/${target}-stems.mkv`, audioTrackId: 1 },
      ]);
      assert.equal(e.manager.activateGaplessPreparedTransition(101 + index), true);
      assert.equal(e.state.stemMixStream?.trackId, target);
    }
    assert.equal(e.calls.laneLoads.length, 0);
    assert.equal(e.calls.loads.length, 0);
  });
}

test('混音会话下下一首不支持混音或分轨缺失时不准备过渡', async () => {
  const e = setup({
    resolve: async (song) => ktvOriginalSource(song),
    resolveEffect: async (song, effect) =>
      effect === 'vocal' || effect === 'accompaniment'
        ? {
            url: `https://audio.test/${song.id}-stems.mkv`,
            effect,
            quality: 'flac',
            loudness: null,
            sourceKind: 'catalog',
          }
        : null,
  });
  e.settings.stemMixingEnabled = true;
  e.state.stemMixStream = { trackId: 'a' };
  // 下一首是云盘曲：不走三路混音，与当前三路会话形态不一致，不做过渡准备
  e.queue.songs[1].source = 'cloud';
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 0);
});

test('三路混音过渡提交失败时先原声起播再后台附加，不额外重载主轨', async () => {
  const e = setup({
    resolve: async (song) => ktvOriginalSource(song),
    resolveEffect: async (song, effect) =>
      effect === 'vocal' || effect === 'accompaniment'
        ? {
            url: `https://audio.test/${song.id}-stems.mkv`,
            audioTrackId: effect === 'vocal' ? 2 : 1,
            effect,
            quality: 'flac',
            loudness: null,
            sourceKind: 'catalog',
          }
        : null,
  });
  e.settings.stemMixingEnabled = true;
  e.state.stemMixStream = { trackId: 'a' };
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.prepared.length, 1);
  e.engine.commitPreparedNextSource = async () => false;
  await e.manager.next({ gaplessTransition: true });
  await flush();
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.calls.laneLoads.length, 0);
  assert.equal(e.calls.loads.length, 1);
  assert.equal(e.calls.loads[0].url, 'https://audio.test/b.flac');
  assert.equal(e.calls.laneAttachments.length, 1);
  assert.deepEqual(e.calls.laneAttachments[0].sources, [
    { url: 'https://audio.test/b-stems.mkv', audioTrackId: 2 },
    { url: 'https://audio.test/b-stems.mkv', audioTrackId: 1 },
  ]);
  assert.equal(e.state.nativeTrackSeq, 201);
  assert.equal(e.state.stemMixStream?.trackId, 'b');
});

test('音质刷新或定位未完成时不启动卡死恢复', async () => {
  for (const pending of [
    { audioSourceRefreshRequestSeq: 2 },
    { nativeSeekActive: true },
    { seekTargetTime: 103 },
  ]) {
    const e = setup();
    Object.assign(e.state, pending);
    await e.manager.recoverFromStall(103);
    assert.equal(e.calls.loads.length, 0);
    assert.equal(e.calls.plays, 0);
    assert.equal(e.state.stallRecoverAttempts, undefined);
  }
});

test('卡死恢复从断点加载且定位完成前不播放或发起第二次 seek', async () => {
  const e = setup();
  let finish;
  const pending = new Promise((resolve) => (finish = resolve));
  const reload = e.engine.reloadSource;
  const requests = [];
  e.engine.reloadSource = async (source, options) => {
    requests.push({ source, options });
    await pending;
    await reload(source);
  };
  const recovery = e.manager.recoverFromStall(60);
  await flush();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].options, { startPosition: 60 });
  assert.equal(e.calls.plays, 0);
  assert.equal(e.state.stallRecovering, true);
  finish();
  await recovery;
  assert.equal(e.calls.plays, 1);
  assert.deepEqual(e.calls.seeks, []);
  assert.equal(e.state.enginePlayback.status, 'playing');
});

test('卡死恢复定位失败后退出加载并进入明确错误状态', async () => {
  const e = setup();
  e.engine.reloadSource = async () => {
    throw new Error('failed to seek decoder: network budget exhausted');
  };
  await e.manager.recoverFromStall(60);
  assert.equal(e.calls.plays, 0);
  assert.deepEqual(e.calls.seeks, []);
  assert.equal(e.state.stallRecovering, false);
  assert.equal(e.state.lastError, 'playback-failed');
  assert.equal(e.state.enginePlayback.status, 'error');
  assert.equal(e.state.playbackIntent.shouldPlay, false);
});

test('卡死恢复等待加载时用户暂停不能被完成后的播放覆盖', async () => {
  const e = setup();
  let finish;
  e.engine.reloadSource = () => new Promise((resolve) => (finish = resolve));
  const recovery = e.manager.recoverFromStall(60);
  await flush();
  e.state.playbackIntent.shouldPlay = false;
  finish();
  await recovery;
  assert.equal(e.calls.plays, 0);
  assert.equal(e.state.enginePlayback.status, 'paused');
});

test('旧卡死恢复完成不能播放或覆盖新曲目的状态', async () => {
  const e = setup();
  let finish;
  e.engine.reloadSource = () => new Promise((resolve) => (finish = resolve));
  const recovery = e.manager.recoverFromStall(60);
  await flush();
  e.state.playbackRequestSeq++;
  e.state.currentTrackId = 'b';
  e.state.enginePlayback.status = 'loading';
  finish();
  await recovery;
  assert.equal(e.calls.plays, 0);
  assert.deepEqual(e.calls.seeks, []);
  assert.equal(e.state.enginePlayback.status, 'loading');
  assert.equal(e.state.currentTrackId, 'b');
});

test('DLNA / 小米投放期间禁用本地无缝预准备并清理残留，切回本地后恢复', async () => {
  for (const protocol of ['dlna', 'xiaomi']) {
    const e = setup();
    e.settings.effectiveTrackTransitionMode = 'gapless';
    await e.manager.prepareGaplessNext();
    await flush();
    assert.equal(e.calls.begins, 1, protocol);
    assert.equal(e.calls.prepared.length, 1, protocol);

    e.setOutputProtocol(protocol);
    // 模拟 timeupdate 驱动的预取 tick，并验证切入投放前已准备好的源不会残留
    for (let tick = 0; tick < 20; tick++) {
      e.state.currentTime = 80 + tick * 0.28;
      await e.manager.prepareGaplessNext();
      await flush();
    }
    assert.equal(e.calls.begins, 1, `${protocol} 不应再发起本地预准备`);
    assert.equal(e.calls.prepared.length, 1, `${protocol} 不应再提交原生预准备`);
    assert.equal(
      e.calls.infos.filter((args) => args[1] === 'Gapless prepare requested').length,
      1,
      `${protocol} 不应刷 Gapless prepare requested`,
    );
    assert.equal(e.manager.activateGaplessPreparedTransition(101), false, protocol);

    // 手动下一首走完整加载，不提交本地预准备源
    await e.manager.next();
    await flush();
    assert.equal(e.state.currentTrackId, 'b', protocol);
    assert.deepEqual(e.calls.commits, [], protocol);
    assert.equal(e.calls.loads.at(-1).url, 'https://audio.test/b.flac', protocol);

    // 切回本地输出后恢复无缝预准备
    e.state.playbackIntent.phase = 'ready';
    e.state.enginePlayback.status = 'playing';
    e.state.awaitingTrackLoad = false;
    e.state.duration = 100;
    e.setOutputProtocol('local');
    e.state.currentTime = e.state.duration - 15;
    await e.manager.prepareGaplessNext();
    await flush();
    assert.equal(e.calls.begins, 2, `${protocol} 切回本地后应恢复预准备`);
    assert.equal(e.calls.prepared.length, 2, protocol);
  }
});

test('beginNextSourcePreparation 返回 null 时不逐 tick 重试刷屏，EOF 仍走普通切歌', async () => {
  const e = setup({ begin: () => Promise.resolve(null) });
  e.settings.effectiveTrackTransitionMode = 'gapless';
  for (let tick = 0; tick < 30; tick++) {
    e.state.currentTime = 80 + tick * 0.28;
    await e.manager.prepareGaplessNext();
    await flush();
  }
  assert.equal(e.calls.begins, 1, '原生拒绝登记后同一上下文只尝试一次');
  assert.equal(e.calls.prepared.length, 0);
  assert.equal(e.calls.infos.filter((args) => args[1] === 'Gapless prepare requested').length, 1);

  await naturalEndHandler(e)();
  await flush();
  assert.equal(e.state.currentTrackId, 'b');
  assert.equal(e.calls.loads.length, 1);
});

test('下一首解析空地址或抛异常时不逐 tick 重试刷屏', async () => {
  const empty = setup({ resolve: async () => ({ url: '' }) });
  for (let tick = 0; tick < 15; tick++) {
    empty.state.currentTime = 80 + tick * 0.28;
    await empty.manager.prepareGaplessNext();
    await flush();
  }
  assert.equal(empty.calls.audioResolves.filter((item) => item.trackId === 'b').length, 1);
  assert.equal(
    empty.calls.warnings.filter((args) => args[1] === 'Gapless prepare skipped: empty resolved url')
      .length,
    1,
  );

  const failing = setup({
    resolve: async (song) => {
      if (song.id === 'b') throw new Error('network down');
      return { url: `https://audio.test/${song.id}.flac` };
    },
  });
  for (let tick = 0; tick < 15; tick++) {
    failing.state.currentTime = 80 + tick * 0.28;
    await failing.manager.prepareGaplessNext();
    await flush();
  }
  assert.equal(failing.calls.audioResolves.filter((item) => item.trackId === 'b').length, 1);
  assert.equal(
    failing.calls.warnings.filter((args) => args[1] === 'Prepare gapless next source failed:')
      .length,
    1,
  );
});

test('输出协议纳入无缝预准备失效键，协议切换后超时抑制键失效并允许重试', async () => {
  const e = setup({ resolve: async () => ({ url: '' }) });
  const localKey = e.manager.getGaplessInvalidationKey();
  assert.match(localKey, /\|local$/);
  e.setOutputProtocol('airplay');
  const airplayKey = e.manager.getGaplessInvalidationKey();
  assert.notEqual(airplayKey, localKey);
  assert.match(airplayKey, /\|airplay$/);
  e.setOutputProtocol('local');
  assert.equal(e.manager.getGaplessInvalidationKey(), localKey);

  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(e.calls.audioResolves.filter((item) => item.trackId === 'b').length, 1);

  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(
    e.calls.audioResolves.filter((item) => item.trackId === 'b').length,
    1,
    '同协议同一上下文不重复解析',
  );

  // 协议变化使 attemptKey 改变，旧的 timedOutGaplessPrepareKey 不再拦截。
  e.setOutputProtocol('airplay');
  await e.manager.prepareGaplessNext();
  await flush();
  assert.equal(
    e.calls.audioResolves.filter((item) => item.trackId === 'b').length,
    2,
    '协议切换后应允许重新预准备',
  );
});

test('player store 在输出协议切换时主动清理本地无缝预准备', () => {
  const source = readFileSync(
    new URL('../src/renderer/stores/player.ts', import.meta.url),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const start = source.indexOf('      const unsubscribeGaplessQueueDecision =');
  const end = source.indexOf('      const unsubscribePendingSourceRefresh =', start);
  assert.ok(start >= 0 && end > start);
  const sliceCode = transformSync(source.slice(start, end), { loader: 'ts' }).code;
  let cleared = 0;
  const playbackManager = {
    getGaplessInvalidationKey: () => 'stable-key',
    clearGaplessPreparedSource: () => {
      cleared++;
    },
  };
  const outputStore = reactive({ snapshot: { protocol: 'local' } });
  const stop = new Function(
    'watch',
    'playbackManager',
    'outputStore',
    `${sliceCode}; return () => { unsubscribeGaplessQueueDecision(); unsubscribeGaplessOutputProtocol(); };`,
  )(watch, playbackManager, outputStore);
  try {
    assert.equal(cleared, 0);
    outputStore.snapshot = { protocol: 'local' };
    assert.equal(cleared, 0, '协议值未变化不重复清理');
    outputStore.snapshot = { protocol: 'xiaomi' };
    assert.equal(cleared, 1);
    outputStore.snapshot = { protocol: 'dlna' };
    assert.equal(cleared, 2);
    outputStore.snapshot = null;
    assert.equal(cleared, 3);
    outputStore.snapshot = { protocol: 'local' };
    assert.equal(cleared, 3, '回到 local 视为默认协议');
  } finally {
    stop();
  }
});
