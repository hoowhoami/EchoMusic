import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { effectScope, nextTick, reactive } from 'vue';
import * as contract from '../src/shared/playerSession.ts';

const require = createRequire(import.meta.url);
function compile(file, mocks = {}, window) {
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

const stateMachine = compile('../src/renderer/stores/player/stateMachine.ts');
const renderer = compile('../src/renderer/stores/player/session.ts', {
  '../../../shared/playerSession': contract,
  './stateMachine': stateMachine,
});
const host = compile('../src/main/player/session.ts', {
  '../../shared/playerSession': contract,
});
const defaults = compile('../src/renderer/stores/player/state.ts', {
  '../../../shared/playback': { DEFAULT_PLAYER_VOLUME: 50 },
  './sleepTimer': { createSleepTimerState: () => ({}) },
});
const song = {
  id: '312274678',
  name: 'Test track',
  artist: 'Test artist',
  hash: 'ABC',
  artists: [{ id: 123, name: 'Test artist' }],
  coverUrl: 'https://example.com/cover.jpg',
  duration: 240,
  album: 'Test album',
  qualities: ['high', 'hires', 'viper_tape'],
};
function fixture(queueId = 'queue:home-discover') {
  const state = defaults.createPlayerState();
  Object.assign(state, {
    currentTrackId: song.id,
    currentTrackSnapshot: structuredClone(song),
    currentSourceQueueId: queueId,
    nativeTrackSeq: 13,
    currentAudioUrl: 'https://example.com/audio.flac',
    currentPlaybackSource: { url: 'https://example.com/audio.flac', audioTrackId: null },
    currentPlaylist: [structuredClone(song), { ...song, id: 'next' }],
    currentResolvedAudioQuality: 'hires',
    historyLocalRecorded: true,
    historyUploadCommitted: true,
    historyUploadTrackId: song.id,
  });
  const queue = {
    id: queueId,
    title: '刷歌',
    subtitle: '',
    coverUrl: song.coverUrl,
    type: 'home-discover',
    songs: state.currentPlaylist,
    currentTrackId: song.id,
    queuedNextTrackIds: [],
    filteredInvalidCount: 0,
    createdAt: 1,
    updatedAt: 2,
    dynamic: true,
    meta: {},
  };
  const session = structuredClone(renderer.capturePlayerSession(state, queue));
  const transport = {
    playing: false,
    paused: true,
    duration: 240,
    timePos: 72,
    idle: false,
    trackSeq: 13,
    speed: 1.25,
  };
  return { state, session, transport, owner: {}, cache: host.createPlayerSessionCache() };
}

for (const queueId of ['queue:home-discover', 'queue:personal-fm', 'queue:playlist:123']) {
  test(`renderer reload restores live metadata and source queue: ${queueId}`, () => {
    const { session, transport, cache, owner } = fixture(queueId);
    cache.sync(session, owner, transport);
    const fresh = defaults.createPlayerState();
    const restored = cache.get(owner, transport);
    assert.ok(restored);
    assert.equal(renderer.restorePlayerSession(fresh, restored), true);
    assert.deepEqual(fresh.currentTrackSnapshot, song);
    assert.equal(fresh.currentSourceQueueId, queueId);
    assert.equal(restored.session.queue.songs[1].id, 'next');
    assert.equal(fresh.nativeTrackSeq, 13);
    assert.equal(fresh.currentTime, 72);
    assert.equal(fresh.duration, 240);
    assert.equal(fresh.playbackRate, 1.25);
    assert.equal(fresh.currentResolvedAudioQuality, 'hires');
    assert.equal(fresh.currentPlaybackSource.url, 'https://example.com/audio.flac');
    assert.equal(fresh.awaitingTrackLoad, false);
    assert.equal(fresh.historyLocalRecorded, true);
    assert.equal(fresh.historyUploadCommitted, true);
    assert.equal(stateMachine.getPlaybackIsPlaying(fresh), false);
    const resumed = cache.get(owner, { ...transport, playing: true, paused: false, timePos: 73 });
    renderer.restorePlayerSession(fresh, resumed);
    assert.equal(fresh.currentTrackId, song.id);
    assert.equal(fresh.currentTime, 73);
    assert.equal(stateMachine.getPlaybackIsPlaying(fresh), true);
  });
}

test('主窗口刷新恢复域名亲和性上下文，旧桥接快照缺失字段时清空', () => {
  const { state, session, transport } = fixture();
  state.currentDomainAffinity = {
    networkKey: 'wifi-a',
    urls: [state.currentAudioUrl],
    successfulPlaybackKeys: ['13'],
    failedPlaybackKeys: ['load:7'],
  };
  state.domainAffinityAttemptSeq = 7;
  const captured = renderer.capturePlayerSession(state, null);
  const fresh = defaults.createPlayerState();
  assert.equal(renderer.restorePlayerSession(fresh, { session: captured, transport }), true);
  assert.deepEqual(fresh.currentDomainAffinity, state.currentDomainAffinity);
  assert.equal(fresh.domainAffinityAttemptSeq, 7, '刷新主窗口保留失败去重的加载代次');
  delete session.player.currentDomainAffinity;
  delete session.player.domainAffinityAttemptSeq;
  assert.equal(renderer.restorePlayerSession(fresh, { session, transport }), true);
  assert.equal(fresh.currentDomainAffinity, null);
  assert.equal(fresh.domainAffinityAttemptSeq, 0, '旧快照缺少加载代次时安全归零');
});

test('加载代次初值为零，嵌套加载和取消后重开都继续递增，兼容缺失字段的测试桩', () => {
  const state = defaults.createPlayerState();
  assert.equal(state.domainAffinityAttemptSeq, 0);
  state.nativeTrackSeq = 13;
  stateMachine.beginNativeTrackLoad(state);
  stateMachine.beginNativeTrackLoad(state);
  assert.equal(state.domainAffinityAttemptSeq, 2);
  stateMachine.abortNativeTrackLoad(state);
  assert.equal(state.nativeTrackSeq, 13);
  stateMachine.beginNativeTrackLoad(state);
  assert.equal(state.domainAffinityAttemptSeq, 3);
  delete state.domainAffinityAttemptSeq;
  stateMachine.beginNativeTrackLoad(state);
  assert.equal(state.domainAffinityAttemptSeq, 1);
});

test('主窗口刷新恢复加载代次，旧快照缺失字段时归零而非继承旧曲目', () => {
  const { state, session, transport, cache, owner } = fixture();
  state.domainAffinityAttemptSeq = 7;
  const captured = structuredClone(renderer.capturePlayerSession(state, null));
  assert.ok(contract.PLAYER_SESSION_KEYS.includes('domainAffinityAttemptSeq'));
  assert.equal(captured.player.domainAffinityAttemptSeq, 7);
  cache.sync(captured, owner, transport);
  const fresh = defaults.createPlayerState();
  assert.equal(renderer.restorePlayerSession(fresh, cache.get(owner, transport)), true);
  assert.equal(fresh.domainAffinityAttemptSeq, 7);
  stateMachine.beginNativeTrackLoad(fresh);
  assert.equal(fresh.domainAffinityAttemptSeq, 8);
  delete session.player.domainAffinityAttemptSeq;
  assert.equal(renderer.restorePlayerSession(fresh, { session, transport }), true);
  assert.equal(fresh.domainAffinityAttemptSeq, 0);
});

test('cold startup, stopped playback and replacement engines do not restore transient sessions', () => {
  const { session, transport, cache, owner } = fixture();
  assert.equal(cache.get(owner, transport), null);
  cache.sync(session, owner, transport);
  assert.equal(cache.get({}, transport), null);
  assert.equal(cache.get(owner, { ...transport, idle: true }), null);
  assert.equal(cache.get(owner, { ...transport, trackSeq: 14 }), null);
  assert.equal(cache.get(owner, null), null);
  cache.clear();
  assert.equal(cache.get(owner, transport), null);
});

test('stale or unbound metadata cannot replace the live session', () => {
  const { session, transport, cache, owner } = fixture();
  cache.sync(session, owner, transport);
  const stale = structuredClone(session);
  stale.player.nativeTrackSeq = 12;
  stale.player.currentTrackSnapshot.name = 'Stale track';
  cache.sync(stale, owner, transport);
  assert.deepEqual(cache.get(owner, transport).session, session);
  const loading = structuredClone(session);
  loading.player.nativeTrackSeq = null;
  assert.equal(contract.matchesPlayerSession(loading, transport), false);
  const wrongSong = structuredClone(session);
  wrongSong.player.currentTrackSnapshot.id = 'other';
  const fresh = defaults.createPlayerState();
  assert.equal(renderer.restorePlayerSession(fresh, { session: wrongSong, transport }), false);
  assert.equal(fresh.currentTrackId, null);
});

function ipcFixture() {
  const { session, transport } = fixture();
  const handlers = new Map();
  const calls = [];
  const ref = {
    current: {
      getState: () => transport,
      clearPreparedNextSource: () => calls.push('clear-prepared'),
      stop: async () => {
        calls.push('stop');
        transport.idle = true;
      },
    },
  };
  const { registerPlayerIpc } = compile('../src/main/ipc/player.ts', {
    './dialogHost': {},
    './registry': { ipcRegistry: { registerHandler: (key, fn) => handlers.set(key, fn) } },
    electron: { app: { getPath: () => '/tmp' }, dialog: {} },
    '../player': { restartPlayer: async () => ref.current },
    '../outputs/outputHost': { getOutputHost: () => null },
    '../player/audioEffectCommand': {},
    '../player/dspProviderRegistry': { DspProviderRegistry: class {} },
    '../player/session': host,
    '../player/embeddedMetadata': { registerEmbeddedCoverProtocol() {} },
    '../logger': { warn() {} },
  });
  registerPlayerIpc(ref);
  const invoke = (channel, ...args) => handlers.get(channel)({}, ...args);
  return { session, transport, calls, ref, invoke };
}

test('IPC recovers live playback without loading or restarting audio and discards old prepared transitions', async () => {
  const { session, transport, calls, invoke } = ipcFixture();
  assert.equal(await invoke('player:get-runtime-session'), null);
  assert.deepEqual(calls, []);
  await invoke('player:sync-runtime-session', session);
  const restored = await invoke('player:get-runtime-session');
  assert.deepEqual(restored, { session, transport });
  assert.deepEqual(calls, ['clear-prepared']);
  await invoke('player:sync-runtime-session', null);
  assert.equal(await invoke('player:get-runtime-session'), null);
});

test('IPC stop and restart invalidate cached metadata even if the engine reuses its sequence', async () => {
  for (const channel of ['player:stop', 'player:restart']) {
    const { session, transport, invoke } = ipcFixture();
    await invoke('player:sync-runtime-session', session);
    await invoke(channel);
    transport.idle = false;
    assert.equal(await invoke('player:get-runtime-session'), null);
  }
});

test('IPC will not return the previous song if a native transition wins during recovery', async () => {
  const { session, transport, ref, invoke } = ipcFixture();
  await invoke('player:sync-runtime-session', session);
  ref.current.clearPreparedNextSource = () => {
    transport.trackSeq += 1;
  };
  assert.equal(await invoke('player:get-runtime-session'), null);
});

test('a delayed session update cannot undo an explicit stop or session clear', async () => {
  for (const channel of ['player:stop', 'player:sync-runtime-session']) {
    const { session, transport, ref, invoke } = ipcFixture();
    let finish;
    ref.current.getState = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = invoke('player:sync-runtime-session', session);
    await invoke(channel, null);
    finish({ ...transport, idle: false });
    await pending;
    ref.current.getState = () => ({ ...transport, idle: false });
    assert.equal(await invoke('player:get-runtime-session'), null);
  }
});

for (const stemState of ['attached', 'legacy', 'disabled', 'cold']) {
  test(`real player-store init restores ${stemState} session before publishing metadata and accepts wake events`, async () => {
    const { session, transport } = fixture();
    if (stemState === 'attached') session.player.stemMixStream = { trackId: song.id };
    else if (stemState === 'legacy') delete session.player.stemMixStream;
    const calls = [];
    const listenCalls = [];
    const published = [];
    const stemPreparations = [];
    let events;
    const noop = () => {};
    let finishStems;
    const pendingStems = new Promise((resolve) => (finishStems = resolve));
    const manager = new Proxy(
      {},
      {
        get: (_target, name) =>
          name === 'prepareStemMix'
            ? (track) => {
                stemPreparations.push(track);
                return pendingStems;
              }
            : noop,
      },
    );
    class Engine {
      setEvents(value) {
        events = value;
      }
      adoptPreparedSource(source) {
        this.source = source;
        calls.push('adopt-source');
      }
      updateMediaMetadata(meta) {
        calls.push(['metadata', meta.title]);
      }
      pause() {
        return Promise.resolve();
      }
      getAudioGraph() {
        return Promise.resolve(null);
      }
    }
    for (const name of [
      'setMediaSessionHandlers',
      'updateMediaPlaybackState',
      'updateMediaSkipIntervals',
      'adoptPreparedTrackLoudness',
      'setPlaybackRate',
      'setEqualizer',
      'setVolumeNormalization',
      'setReferenceLufs',
      'setOutputGainDb',
      'setLoopFile',
      'setStallTimeout',
      'setTransitionSettings',
    ])
      Engine.prototype[name] = noop;
    for (const name of ['setSource', 'reloadSource', 'play']) {
      Engine.prototype[name] = () => {
        throw new Error(`Unexpected audio command: ${name}`);
      };
    }
    const playlist = reactive({
      activeQueueId: 'queue:durable',
      activeQueue: { id: 'queue:durable', currentTrackId: 'old', songs: [{ ...song, id: 'old' }] },
      playbackQueues: [],
      getQueueById(id) {
        return this.playbackQueues.find((queue) => queue.id === id) ?? null;
      },
      upsertPlaybackQueueInMemory(queue) {
        this.playbackQueues.push(queue);
        this.activeQueue = queue;
      },
      updateQueueCurrentTrack(id) {
        this.activeQueue.currentTrackId = id;
      },
      replenishDiscoverQueue: noop,
    });
    const settings = {
      stemMixingEnabled: stemState !== 'disabled',
      dspProviderPresetJson: '',
      impulseResponseEnabled: false,
      artistAutoEffectOverrideId: null,
      getSelectedImpulseResponse: () => null,
      getEffectiveSelectedImpulseResponse: () => null,
      getEffectiveImpulseResponseEnabled: () => false,
      reconcileSpatialAudioEffects: async () => {},
      $subscribe: () => noop,
      syncPreventSleep: noop,
    };
    const lyric = { updateCurrentIndex: noop, fetchLyrics: async () => {} };
    const mocks = {
      pinia: { defineStore: (_name, setup) => setup },
      './playlist': {
        usePlaylistStore: () => playlist,
        DISCOVER_QUEUE_ID: session.queue.id,
        PERSONAL_FM_QUEUE_ID: 'queue:personal-fm',
      },
      './lyric': { useLyricStore: () => lyric },
      './setting': { useSettingStore: () => settings },
      './domainAffinity': {
        useDomainAffinityStore: () => ({ rankSource: async (source) => source }),
        createPlayerDomainAffinityRecorder: () => async () => {},
        createPlayerDomainAffinityFailureRecorder: () => async () => {},
      },
      './toast': { useToastStore: () => manager },
      './historyStore': { useHistoryStore: () => ({ addListenTime: async () => {} }) },
      './user': { useUserStore: () => ({}) },
      './output': { useOutputStore: () => ({ snapshot: null }) },
      '@/utils/windowSurface': { isWallpaperSurface: () => false },
      '@/utils/logger': { info: noop, warn: noop, error: noop },
      '@/utils/player': { PlayerEngine: Engine },
      '../../shared/playback': {
        createPlaybackClock: () => () => ({ positionMs: 0 }),
        matchesPendingSeekTarget: () => true,
        projectPlaybackClockPositionMs: () => 0,
      },
      '../../shared/abLoop': {
        isAbLoopSnapshotEqual: () => true,
        normalizeAbLoopSnapshot: () => ({
          available: false,
          enabled: false,
          startMs: -1,
          endMs: -1,
        }),
      },
      '../../shared/playerSession': contract,
      '../../shared/latestRequestQueue': { createLatestRequestQueue: () => ({ enqueue: noop }) },
      '../../shared/playbackQueueDecision': {},
      '../../shared/audioEffectSupport': { spatialAudioEffectOptions: () => null },
      '../../shared/dspProviderSettings': {},
      './player/state': defaults,
      './player/session': renderer,
      './player/stateMachine': stateMachine,
      './player/sleepTimer': { createSleepTimer: () => manager },
      './player/playback': { createPlaybackManager: () => manager },
      './player/abLoop': { createAbLoopController: () => manager },
      './player/audio': { createAudioManager: () => manager },
      './player/resolver': { createResolver: () => manager },
      './songQualityAccess': { useSongQualityAccessStore: () => ({}) },
      './player/history': { createHistoryManager: () => manager },
      './player/listeningTime': {
        createListeningTimeManager: () => ({
          tick: noop,
          flush: async () => {},
          resetPosition: noop,
        }),
      },
      './player/listenHistory': {
        createListenHistory: () => ({
          tick: noop,
          flush: () => listenCalls.push('flush'),
          resetPosition: noop,
          stop: noop,
          trackChanged: () => listenCalls.push('trackChanged'),
        }),
      },
      // 本地历史按账号隔离：计时/结算读取当前账号键
      '@/utils/userSession': { resolveAccountId: () => '0' },
      './player/device': { createDeviceManager: () => manager },
      './player/spatialAudioSupport': { createSpatialAudioSupport: () => manager },
      './player/progressStatus': { shouldShowPlaybackBuffering: () => false },
      './player/noticeToast': compile('../src/renderer/stores/player/noticeToast.ts', {
        './noticeDetails': compile('../src/renderer/stores/player/noticeDetails.ts'),
      }),
      './player/events': { createPlayerEventBus: () => manager },
      './player/utils': {
        findTrackById: (id, list) => list.find((track) => String(track.id) === String(id)),
        normalizeEffect: () => 'none',
        buildMediaState: () => ({}),
        buildMediaMeta: (track) => ({ title: track.name }),
      },
      './playlist/helpers': { toRawSong: (track) => track },
      // 续播只在这条链路上记账，恢复流程用不到，给最小空壳。
      './player/resume': {
        activeResumeClaim: (_state, fromQueues) => fromQueues ?? null,
        resolveResumeEntry: () => 'single',
        resolveResumePosition: () => 0,
        resumeClaimFromQueues: () => null,
        resumeOwnership: () => ({ artistIds: [], queueId: null }),
        resumeRecordForScope: () => undefined,
        resumeRecordOfTrack: () => undefined,
        rememberResumePosition: () => {},
        forgetResumeScope: () => {},
        clearQueueResumeOwnership: () => 0,
        swapResumeVaultOwner: () => {},
        registerResumeScope: () => {},
        adoptTrackIntoScope: () => {},
        dedupeAlbumAudiobookScopes: () => {},
        pruneEmptyScopes: () => {},
        pruneResumeAgainstHistory: () => {},
        pruneUnreferenced: () => {},
        dropTrack: () => {},
        upgradeLegacyPositions: () => {},
        lineOf: () => undefined,
        newestLineOf: () => undefined,
        RESUME_SCOPE_LABEL: {
          audiobook: '有声',
          album: '专辑',
          artist: '歌手',
          playlist: '歌单',
        },
      },
      '@/plugins/favorites': {
        favoriteExtensionsRevision: { value: 0 },
        resetPluginFavoriteExtensions: noop,
        buildFavoriteViewEventKey: (track, view) => JSON.stringify([track ? track.id : '', view]),
        resolveTrackFavoriteView: () => ({
          available: true,
          known: true,
          favorite: false,
          loading: false,
          busy: false,
          error: '',
        }),
        setPluginFavoriteCurrentTrack: noop,
        setPluginFavoriteNoticeHandler: noop,
      },
    };
    const { usePlayerStore } = compile('../src/renderer/stores/player.ts', mocks, {
      electron: {
        player: {
          getRuntimeSession: async () =>
            stemState === 'cold' ? null : structuredClone({ session, transport }),
          getState: async () =>
            structuredClone(stemState === 'cold' ? { ...transport, idle: true } : transport),
          syncRuntimeSession: async (snapshot) => published.push(structuredClone(snapshot)),
          setPauseOnDeviceDisconnect: noop,
        },
      },
    });
    const scope = effectScope();
    const store = scope.run(() => reactive(usePlayerStore()));
    try {
      let initialized = false;
      const ready = store.whenInitialized().then(() => {
        initialized = true;
      });
      await Promise.resolve();
      assert.equal(initialized, false);
      if (stemState === 'cold') store.stemMixStream = { trackId: 'previous-song' };
      assert.equal(await store.init(), stemState !== 'cold', '只有 live recovery 才跳过冷起播');
      await ready;
      assert.equal(initialized, true);
      await nextTick();
      if (stemState === 'cold') {
        assert.equal(store.currentTrackId, 'old');
        assert.equal(store.stemMixStream, null, '冷队列恢复不能沿用旧混音标记');
        assert.equal(store.currentAudioUrl, '');
        assert.equal(store.nativeTrackSeq, null);
        assert.equal(stemPreparations.length, 0);
        assert.equal(calls.includes('adopt-source'), false);
        return;
      }
      assert.equal(store.currentTrackId, song.id);
      assert.deepEqual(store.stemMixStream, stemState === 'attached' ? { trackId: song.id } : null);
      assert.equal(stemPreparations.length, stemState === 'legacy' ? 1 : 0);
      if (stemState === 'legacy') assert.equal(stemPreparations[0].id, song.id);
      assert.equal(store.nativeTrackSeq, 13);
      assert.equal(store.currentTime, 72);
      assert.equal(playlist.activeQueueId, session.queue.id);
      assert.equal(playlist.activeQueue.songs[1].id, 'next');
      assert.equal(published[0].queue.id, session.queue.id);
      assert.equal(published[0].player.currentTrackSnapshot.artists[0].id, 123);
      assert.deepEqual(
        published[0].player.stemMixStream,
        stemState === 'attached' ? { trackId: song.id } : null,
      );
      assert.ok(calls.includes('adopt-source'));
      assert.ok(calls.some((call) => call[0] === 'metadata' && call[1] === song.name));
      events.play({ trackSeq: 13, time: 73 });
      assert.equal(store.isPlaying, true);
      assert.equal(store.currentTrackId, song.id);
      assert.equal(store.currentTime, 73);
      events.pause({ trackSeq: 12, time: 0 });
      assert.equal(store.isPlaying, true);
      assert.equal(store.currentTime, 73);
      const count = published.length;
      store.playbackIntent.phase = 'loading';
      store.nativeTrackSeq = null;
      listenCalls.length = 0;
      store.currentTrackId = 'next';
      store.currentTrackSnapshot = { ...song, id: 'next' };
      await nextTick();
      assert.deepEqual(
        listenCalls,
        ['trackChanged'],
        '切歌事件只触发 trackChanged（结算并清空旧曲累计上下文），不单独调用 flush',
      );
      assert.equal(published.length, count, 'uncommitted song metadata must not be published');
      store.nativeTrackSeq = 14;
      store.playbackIntent.phase = 'ready';
      await nextTick();
      assert.equal(published.at(-1).player.nativeTrackSeq, 14);
      assert.equal(published.at(-1).player.currentTrackSnapshot.id, 'next');
    } finally {
      // 本文件的 pinia 是 defineStore: (_name, setup) => setup 的空壳，store 的 setup 直接在
      // 这个 effectScope 里跑，所以续播定时器的 onScopeDispose 归属此 scope，stop() 即可回收；
      // 生产端由 pinia 的 store scope 持有，store.$dispose() / 组件卸载时同样会执行到。
      finishStems(false);
      scope.stop();
    }
  });
}

test('capture 与恢复分轨状态绑定同一 live engine，不重新加载主轨', () => {
  const { state, transport, cache, owner } = fixture();
  state.stemMixStream = { trackId: song.id };
  const session = structuredClone(renderer.capturePlayerSession(state, null));
  assert.ok(contract.PLAYER_SESSION_KEYS.includes('stemMixStream'));
  assert.deepEqual(session.player.stemMixStream, { trackId: song.id });
  cache.sync(session, owner, transport);
  const fresh = defaults.createPlayerState();
  assert.equal(renderer.restorePlayerSession(fresh, cache.get(owner, transport)), true);
  assert.deepEqual(fresh.stemMixStream, { trackId: song.id });
  assert.equal(fresh.nativeTrackSeq, 13);
  assert.equal(fresh.currentTime, 72);
  assert.equal(fresh.currentPlaybackSource.url, 'https://example.com/audio.flac');
});

for (const kind of ['legacy', 'null']) {
  test(`${kind} 会话恢复将旧分轨标记归零`, () => {
    const { session, transport, cache, owner } = fixture();
    if (kind === 'legacy') delete session.player.stemMixStream;
    else session.player.stemMixStream = null;
    cache.sync(session, owner, transport);
    const fresh = defaults.createPlayerState();
    fresh.stemMixStream = { trackId: 'previous-song' };
    assert.equal(renderer.restorePlayerSession(fresh, cache.get(owner, transport)), true);
    assert.equal(fresh.stemMixStream, null);
    assert.equal(fresh.currentTrackId, song.id);
    assert.equal(fresh.nativeTrackSeq, 13);
  });
}

test('renderer reload restores the MV runtime source and badge state without changing song identity', () => {
  const { session, transport, cache, owner } = fixture();
  session.player.currentResolvedSourceKind = 'mv';
  session.player.currentResolvedAudioQuality = null;
  session.player.currentResolvedAudioLoudness = null;
  session.player.currentAudioUrl = 'https://mv.test/official.mp4';
  session.player.currentPlaybackSource = { url: session.player.currentAudioUrl };
  cache.sync(session, owner, transport);
  const fresh = defaults.createPlayerState();
  assert.equal(renderer.restorePlayerSession(fresh, cache.get(owner, transport)), true);
  assert.equal(fresh.currentResolvedSourceKind, 'mv');
  assert.equal(fresh.currentResolvedAudioQuality, null);
  assert.equal(fresh.currentTrackId, song.id);
  assert.equal(fresh.currentPlaybackSource.url, 'https://mv.test/official.mp4');
});

test('计分成功后真实会话监听自动同步去重标记，刷新主窗口恢复后同一次播放不再重复计分', async () => {
  const sharedDomainAffinity = await import('../src/shared/domainAffinity.ts');
  const { session, transport, cache, owner } = fixture();
  const audioUrl = 'https://first.cdn.test/song.flac?key=ABC';
  session.player.currentAudioUrl = audioUrl;
  session.player.currentPlaybackSource = { url: audioUrl, audioTrackId: null };
  session.player.currentResolvedSourceKind = 'catalog';
  session.player.domainAffinityAttemptSeq = 3;
  session.player.currentDomainAffinity = {
    networkKey: 'wifi-a',
    urls: [audioUrl],
  };
  transport.playing = true;
  transport.paused = false;

  const scores = { 'wifi-a': { 'first.cdn.test': 0 } };
  const noop = () => {};

  const mountPlayerStore = (initialSession) => {
    let events;
    const syncedSnapshots = [];
    const manager = new Proxy({}, { get: () => noop });
    class Engine {
      setEvents(value) {
        events = value;
      }
      adoptPreparedSource() {}
      updateMediaMetadata() {}
      pause() {
        return Promise.resolve();
      }
      getAudioGraph() {
        return Promise.resolve(null);
      }
    }
    for (const name of [
      'setMediaSessionHandlers',
      'updateMediaPlaybackState',
      'updateMediaSkipIntervals',
      'adoptPreparedTrackLoudness',
      'setPlaybackRate',
      'setEqualizer',
      'setVolumeNormalization',
      'setReferenceLufs',
      'setOutputGainDb',
      'setLoopFile',
      'setStallTimeout',
      'setTransitionSettings',
    ])
      Engine.prototype[name] = noop;

    const playlist = reactive({
      activeQueueId: 'queue:durable',
      activeQueue: { id: 'queue:durable', currentTrackId: 'old', songs: [{ ...song, id: 'old' }] },
      playbackQueues: [],
      getQueueById(id) {
        return this.playbackQueues.find((queue) => queue.id === id) ?? null;
      },
      upsertPlaybackQueueInMemory(queue) {
        this.playbackQueues.push(queue);
        this.activeQueue = queue;
      },
      updateQueueCurrentTrack(id) {
        this.activeQueue.currentTrackId = id;
      },
      replenishDiscoverQueue: noop,
    });
    const settings = {
      stemMixingEnabled: false,
      dspProviderPresetJson: '',
      impulseResponseEnabled: false,
      artistAutoEffectOverrideId: null,
      getSelectedImpulseResponse: () => null,
      getEffectiveSelectedImpulseResponse: () => null,
      getEffectiveImpulseResponseEnabled: () => false,
      reconcileSpatialAudioEffects: async () => {},
      $subscribe: () => noop,
      syncPreventSleep: noop,
    };
    const lyric = { updateCurrentIndex: noop, fetchLyrics: async () => {} };
    const mocks = {
      pinia: { defineStore: (_name, setup) => setup },
      './playlist': {
        usePlaylistStore: () => playlist,
        DISCOVER_QUEUE_ID: session.queue.id,
        PERSONAL_FM_QUEUE_ID: 'queue:personal-fm',
      },
      './lyric': { useLyricStore: () => lyric },
      './setting': { useSettingStore: () => settings },
      './domainAffinity': {
        useDomainAffinityStore: () => ({ rankSource: async (source) => source }),
        createPlayerDomainAffinityRecorder: (onContextChange) =>
          sharedDomainAffinity.createDomainAffinitySuccessRecorder(
            async () => 'wifi-a',
            (network, domain) => {
              scores[network][domain] = (scores[network][domain] ?? 0) + 1;
            },
            { onContextChange },
          ),
        createPlayerDomainAffinityFailureRecorder: (onContextChange) =>
          sharedDomainAffinity.createDomainAffinityFailureRecorder(async () => 'wifi-a', noop, {
            onContextChange,
          }),
      },
      './toast': { useToastStore: () => manager },
      './historyStore': { useHistoryStore: () => ({ addListenTime: async () => {} }) },
      './user': { useUserStore: () => ({}) },
      './output': { useOutputStore: () => ({ snapshot: null }) },
      '@/utils/windowSurface': { isWallpaperSurface: () => false },
      '@/utils/logger': { info: noop, warn: noop, error: noop },
      '@/utils/player': { PlayerEngine: Engine },
      '../../shared/playback': {
        createPlaybackClock: () => () => ({ positionMs: 0 }),
        matchesPendingSeekTarget: () => true,
        projectPlaybackClockPositionMs: () => 0,
      },
      '../../shared/abLoop': {
        isAbLoopSnapshotEqual: () => true,
        normalizeAbLoopSnapshot: () => ({
          available: false,
          enabled: false,
          startMs: -1,
          endMs: -1,
        }),
      },
      '../../shared/playerSession': contract,
      '../../shared/latestRequestQueue': { createLatestRequestQueue: () => ({ enqueue: noop }) },
      '../../shared/playbackQueueDecision': {},
      '../../shared/audioEffectSupport': { spatialAudioEffectOptions: () => null },
      '../../shared/dspProviderSettings': {},
      './player/state': defaults,
      './player/session': renderer,
      './player/stateMachine': stateMachine,
      './player/sleepTimer': { createSleepTimer: () => manager },
      './player/playback': { createPlaybackManager: () => manager },
      './player/abLoop': { createAbLoopController: () => manager },
      './player/audio': { createAudioManager: () => manager },
      './player/resolver': { createResolver: () => manager },
      './songQualityAccess': { useSongQualityAccessStore: () => ({}) },
      './player/history': { createHistoryManager: () => manager },
      './player/listeningTime': {
        createListeningTimeManager: () => ({
          tick: noop,
          flush: async () => {},
          resetPosition: noop,
        }),
      },
      './player/listenHistory': {
        createListenHistory: () => ({
          tick: noop,
          flush: noop,
          resetPosition: noop,
          stop: noop,
          trackChanged: noop,
        }),
      },
      '@/utils/userSession': { resolveAccountId: () => '0' },
      './player/device': { createDeviceManager: () => manager },
      './player/spatialAudioSupport': { createSpatialAudioSupport: () => manager },
      './player/progressStatus': { shouldShowPlaybackBuffering: () => false },
      './player/noticeToast': compile('../src/renderer/stores/player/noticeToast.ts', {
        './noticeDetails': compile('../src/renderer/stores/player/noticeDetails.ts'),
      }),
      './player/events': { createPlayerEventBus: () => manager },
      './player/utils': {
        findTrackById: (id, list) => list.find((track) => String(track.id) === String(id)),
        normalizeEffect: () => 'none',
        buildMediaState: () => ({}),
        buildMediaMeta: (track) => ({ title: track.name }),
      },
      './playlist/helpers': { toRawSong: (track) => track },
      './player/resume': {
        activeResumeClaim: (_state, fromQueues) => fromQueues ?? null,
        resolveResumeEntry: () => 'single',
        resolveResumePosition: () => 0,
        resumeClaimFromQueues: () => null,
        resumeOwnership: () => ({ artistIds: [], queueId: null }),
        resumeRecordForScope: () => undefined,
        resumeRecordOfTrack: () => undefined,
        rememberResumePosition: noop,
        forgetResumeScope: noop,
        clearQueueResumeOwnership: () => 0,
        swapResumeVaultOwner: noop,
        registerResumeScope: noop,
        adoptTrackIntoScope: noop,
        dedupeAlbumAudiobookScopes: noop,
        pruneEmptyScopes: noop,
        pruneResumeAgainstHistory: noop,
        pruneUnreferenced: noop,
        dropTrack: noop,
        upgradeLegacyPositions: noop,
        lineOf: () => undefined,
        newestLineOf: () => undefined,
        RESUME_SCOPE_LABEL: { audiobook: '有声', album: '专辑', artist: '歌手', playlist: '歌单' },
      },
      '@/plugins/favorites': {
        favoriteExtensionsRevision: { value: 0 },
        resetPluginFavoriteExtensions: noop,
        buildFavoriteViewEventKey: (track, view) => JSON.stringify([track ? track.id : '', view]),
        resolveTrackFavoriteView: () => ({
          available: true,
          known: true,
          favorite: false,
          loading: false,
          busy: false,
          error: '',
        }),
        setPluginFavoriteCurrentTrack: noop,
        setPluginFavoriteNoticeHandler: noop,
      },
    };
    const { usePlayerStore } = compile('../src/renderer/stores/player.ts', mocks, {
      electron: {
        player: {
          getRuntimeSession: async () => structuredClone(initialSession),
          getState: async () => structuredClone(transport),
          syncRuntimeSession: async (snapshot) => {
            syncedSnapshots.push(structuredClone(snapshot));
            if (snapshot) cache.sync(snapshot, owner, transport);
          },
          setPauseOnDeviceDisconnect: noop,
        },
      },
    });
    const scope = effectScope();
    const store = scope.run(() => reactive(usePlayerStore()));
    return { store, scope, getEvents: () => events, syncedSnapshots };
  };

  // 第一个窗口实例：初始化并推进原生时间触发计分
  const first = mountPlayerStore({ session, transport });
  try {
    assert.equal(await first.store.init(), true);
    await nextTick();
    const countBeforeScore = first.syncedSnapshots.length;
    first.getEvents().timeUpdate(73, { trackSeq: 13 });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    await nextTick();
    assert.equal(scores['wifi-a']['first.cdn.test'], 1);
    assert.ok(
      first.syncedSnapshots.length > countBeforeScore,
      '计分后真实会话监听必须重新同步快照到主进程缓存',
    );
    const cached = cache.get(owner, transport);
    assert.ok(cached);
    assert.equal(
      cached.session.player.currentDomainAffinity?.successfulPlaybackKeys?.length,
      1,
      '主进程缓存中的快照应已包含本次起播成功去重键',
    );

    // 模拟主窗口刷新：创建全新 store 并从主进程缓存恢复会话，再次收到原生 timeUpdate
    const second = mountPlayerStore(cached);
    try {
      assert.equal(await second.store.init(), true);
      await nextTick();
      second.getEvents().timeUpdate(74, { trackSeq: 13 });
      for (let i = 0; i < 8; i++) await Promise.resolve();
      await nextTick();
      assert.equal(
        scores['wifi-a']['first.cdn.test'],
        1,
        '主窗口刷新恢复后同一次播放分数必须保持为 1，不得重复计分',
      );
    } finally {
      second.scope.stop();
    }
  } finally {
    first.scope.stop();
  }
});
