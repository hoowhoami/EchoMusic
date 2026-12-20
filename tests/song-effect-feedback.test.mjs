import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { computed, reactive } from 'vue';

test('song effect selection stays on the requested effect while switching and after failure', () => {
  const popover = readFileSync(
    new URL('../src/renderer/components/player/EffectPopover.vue', import.meta.url),
    'utf8',
  );
  const code = transformSync(
    popover.slice(
      popover.indexOf('const isAudioEffectOptionActive ='),
      popover.indexOf('// 节流 EQ 更新'),
    ),
    { loader: 'ts' },
  ).code;
  const player = reactive({ audioEffect: 'vocal', audioEffectError: '' });
  const status = reactive({ cloud: false, switching: false });
  const selected = new Function(
    'computed',
    'player',
    'isResolvedCloudSource',
    'isAudioEffectPresetSelectionDisabled',
    `${code}; return isAudioEffectOptionActive;`,
  )(
    computed,
    player,
    computed(() => status.cloud),
    computed(() => status.cloud || status.switching),
  );
  for (const switching of [false, true, false]) {
    status.switching = switching;
    if (!switching) player.audioEffectError = '切换失败';
    assert.equal(selected('vocal'), true);
    assert.equal(selected('none'), false);
  }
  status.cloud = true;
  assert.equal(selected('none'), true);
  assert.equal(selected('vocal'), false);
});

const source = readFileSync(
  new URL('../src/renderer/stores/player/audio.ts', import.meta.url),
  'utf8',
);
const module = { exports: {} };
new Function('require', 'module', transformSync(source, { loader: 'ts', format: 'cjs' }).code)(
  (id) => {
    if (id === './utils')
      return { normalizeEffect: (value) => value, normalizeQuality: (value) => value };
    if (id === './stateMachine') return { getPlaybackIsLoading: (state) => state.loading };
    if (id === '../../../shared/playback') return { DEFAULT_PLAYER_VOLUME: 75 };
    if (id === '../playlist/constants') return { PERSONAL_FM_QUEUE_ID: 'fm' };
    throw new Error(id);
  },
  module,
);

test('failed song effect can be retried; an already applied effect does not reload', async () => {
  const state = {
    audioEffect: 'vocal',
    currentResolvedAudioEffect: 'none',
    currentTrackId: '1',
    loading: false,
  };
  let refreshes = 0;
  const manager = module.exports.createAudioManager(state, {}, async () => {
    refreshes++;
  });
  manager.setAudioEffect('vocal');
  assert.equal(refreshes, 1);
  assert.equal(state.currentResolvedAudioEffect, 'none');
  await Promise.resolve();
  state.currentResolvedAudioEffect = 'vocal';
  manager.setAudioEffect('vocal');
  assert.equal(refreshes, 1);
  state.loading = true;
  manager.setAudioEffect('accompaniment');
  assert.equal(state.pendingSettingRefresh, true);
  assert.equal(refreshes, 1);
});

const resolver = readFileSync(
  new URL('../src/renderer/stores/player/resolver.ts', import.meta.url),
  'utf8',
);
const start = resolver.indexOf('    const finalizeResolvedSource =');
const end = resolver.indexOf('    const resolvePluginAt', start);
const finalizeCode = transformSync(resolver.slice(start, end), { loader: 'ts' }).code;
const finalize = new Function(
  'transformAudioSource',
  'audioEffect',
  'track',
  'options',
  'audioQuality',
  'qualityFailureReason',
  `${finalizeCode}; return finalizeResolvedSource;`,
)(async (_track, result) => result, 'vocal', {}, {}, '128', undefined);
test('ordinary fallback reports an unavailable effect, successful effects and existing notices are retained', async () => {
  assert.equal(
    (await finalize({ effect: 'none', url: 'ordinary' }, 'catalog')).noticeCode,
    'audio-effect-unavailable',
  );
  assert.equal(
    (await finalize({ effect: 'vocal', url: 'effect' }, 'catalog')).noticeCode,
    undefined,
  );
  assert.equal(
    (
      await finalize(
        { effect: 'none', url: 'cloud', noticeCode: 'audio-effect-cloud-fallback' },
        'cloud',
      )
    ).noticeCode,
    'audio-effect-cloud-fallback',
  );
  assert.equal(await finalize(null, 'catalog'), null);
});

test('effect feedback stays inline without setting player or lyric error state', () => {
  const player = readFileSync(new URL('../src/renderer/stores/player.ts', import.meta.url), 'utf8');
  const code = transformSync(
    player.slice(
      player.indexOf('    const showPlaybackNotice ='),
      player.indexOf('    const clearPlaybackNotice ='),
    ),
    { loader: 'ts' },
  ).code;
  const state = { playbackNotice: null };
  const toasts = [];
  const notify = new Function(
    'state',
    'toastStore',
    'useUserStore',
    'settingStore',
    'resolvePlaybackNotice',
    `${code}; return showPlaybackNotice;`,
  )(
    state,
    { warning: (message) => toasts.push(message) },
    () => ({ isLoggedIn: false }),
    {},
    ({ code }) => ({ code, title: '提示', reason: '原因' }),
  );
  for (const code of [
    'audio-effect-unavailable',
    'audio-effect-apply-failed',
    'audio-effect-cloud-fallback',
  ]) {
    notify(code);
    assert.equal(state.playbackNotice, null);
  }
  assert.equal(toasts.length, 0);
  assert.equal(state.audioEffectError, '原因');
  notify('playback-failed');
  assert.equal(state.playbackNotice.code, 'playback-failed');
  notify('audio-effect-unavailable');
  assert.equal(state.playbackNotice.code, 'playback-failed');
});

const playerSource = readFileSync(
  new URL('../src/renderer/stores/player.ts', import.meta.url),
  'utf8',
);
function refreshHarness(
  switchSource,
  resolveAudioUrl = async () => ({ url: 'new', effect: 'vocal' }),
  overrides = {},
) {
  const state = {
    currentTrackId: '1',
    playbackRequestSeq: 0,
    currentAudioUrl: 'old',
    audioEffect: 'vocal',
    currentResolvedAudioEffect: 'none',
    currentAudioQualityOverride: null,
    currentResolvedAudioQuality: '128',
    nativeTrackSeq: 10,
    currentTime: 20,
    duration: 120,
  };
  const code = transformSync(
    playerSource.slice(
      playerSource.indexOf('    const refreshCurrentTrack ='),
      playerSource.indexOf('    const audioManager ='),
    ),
    { loader: 'ts' },
  ).code;
  const preloads = [];
  const notices = [];
  const noticeDetails = [];
  const settings = { defaultAudioQuality: '128' };
  const dependencies = {
    state,
    historyManager: { observeCloudHistory() {} },
    getPlaybackIsLoading: () => false,
    getPlaybackIsPlaying: () => true,
    findTrackById: (id) => ({ id }),
    playlistStore: {},
    resolver: { resolveAudioUrl, fetchClimaxMarks() {} },
    settingStore: settings,
    playbackManager: {
      clearGaplessPreparedSource() {},
      prepareGaplessNext() {
        preloads.push(settings.defaultAudioQuality);
      },
    },
    audioManager: { setVolume() {} },
    engine: { switchSource, applyTrackLoudness() {}, setPlaybackRate() {}, setVolume() {} },
    getResolvedPlaybackSources: () => [{ url: 'new' }, { url: 'backup' }],
    clearPlaybackNotice() {},
    showPlaybackNotice(code, _track, error) {
      notices.push(code);
      noticeDetails.push({ code, error });
    },
    logger: { info() {}, warn() {}, error() {} },
    ...overrides,
  };
  const refresh = new Function(
    ...Object.keys(dependencies),
    `${code}; return refreshCurrentTrack;`,
  )(...Object.values(dependencies));
  return { state, refresh, settings, preloads, notices, noticeDetails };
}

test('EOF defers the selected effect without retries, false success, or an error notice', async () => {
  let switches = 0;
  const { state, refresh, preloads, notices } = refreshHarness(async () => {
    switches++;
    return null;
  });
  await refresh({ seamless: true });
  assert.equal(switches, 1);
  assert.equal(state.audioEffect, 'vocal');
  assert.equal(state.currentResolvedAudioEffect, 'none');
  assert.equal(state.currentAudioUrl, 'old');
  assert.equal(state.currentResolvedAudioQuality, '128');
  assert.equal(state.nativeTrackSeq, 10);
  assert.equal(state.currentTime, 20);
  assert.equal(state.audioSourceRefreshRequestSeq, null);
  assert.equal(state.pendingSettingRefresh, false);
  assert.equal(state.audioEffectError, '');
  assert.deepEqual(notices, []);
  assert.equal(preloads.length, 1);
});

test('unavailable workers and queue saturation still report switch failures', async () => {
  for (const message of [
    'source switch preparation unavailable: command queue full',
    'source switch preparation unavailable: decoder disconnected',
  ]) {
    let switches = 0;
    const { refresh, notices } = refreshHarness(async () => {
      switches++;
      throw new Error(message);
    });
    await refresh({ seamless: true });
    assert.equal(switches, 1);
    assert.deepEqual(notices, ['audio-effect-apply-failed']);
  }
});
test('seamless switch binds the new native sequence so progress ticks are accepted', async () => {
  const { state, refresh } = refreshHarness(async () => 11);
  await refresh({ seamless: true });
  assert.equal(state.nativeTrackSeq, 11);
  assert.equal(state.currentAudioUrl, 'new');
  assert.equal(state.currentTime, 20);
});
test('superseded failed switch does not retry backup sources or overwrite the new track', async () => {
  let rejectSwitch;
  let calls = 0;
  const { state, refresh } = refreshHarness(() => {
    calls++;
    return new Promise((_, reject) => {
      rejectSwitch = reject;
    });
  });
  const pending = refresh({ seamless: true });
  await Promise.resolve();
  state.playbackRequestSeq++;
  state.nativeTrackSeq = 12;
  rejectSwitch(new Error('cancelled'));
  await pending;
  assert.equal(calls, 1);
  assert.equal(state.nativeTrackSeq, 12);
});
test('repeated clicks while an effect is applying do not start another switch', async () => {
  const state = { audioEffect: 'none', currentResolvedAudioEffect: 'none', currentTrackId: '1' };
  let finish;
  let calls = 0;
  const manager = module.exports.createAudioManager(state, {}, () => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  manager.setAudioEffect('vocal');
  manager.setAudioEffect('vocal');
  manager.setAudioEffect('accompaniment');
  assert.equal(calls, 1);
  assert.equal(state.audioEffect, 'vocal');
  assert.equal(state.audioEffectApplying, true);
  finish();
  await Promise.resolve();
  assert.equal(state.audioEffectApplying, false);
  manager.setAudioEffect('vocal');
  assert.equal(calls, 2);
  finish();
});

test('automatic track change during URL resolution cancels the old quality refresh', async () => {
  let resolve;
  let calls = 0;
  const { state, refresh } = refreshHarness(
    async () => {
      calls++;
      return 10;
    },
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = refresh({ seamless: true });
  state.currentTrackId = '2';
  state.currentAudioUrl = 'next-song';
  resolve({ url: 'old-song-high-quality' });
  await pending;
  assert.equal(calls, 0);
  assert.equal(state.currentAudioUrl, 'next-song');
  assert.equal(state.audioSourceRefreshRequestSeq, null);
});

test('transport cancellation does not retry another quality URL', async () => {
  for (const message of [
    'source switch cancelled: track changed',
    'source switch cancelled: insufficient prepared audio at hand-off; old source kept',
    'source switch preparation timed out',
    'Source switch was superseded',
  ]) {
    let calls = 0;
    const { state, refresh } = refreshHarness(async () => {
      calls++;
      throw new Error(message);
    });
    await refresh({ seamless: true });
    assert.equal(calls, 1);
    assert.equal(state.currentAudioUrl, 'old');
    assert.equal(state.audioSourceRefreshRequestSeq, null);
  }
});

test('a failed audio source still tries its backup URL', async () => {
  let calls = 0;
  const { state, refresh } = refreshHarness(async () => {
    if (++calls === 1) throw new Error('failed to decode audio source');
    return 10;
  });
  await refresh({ seamless: true });
  assert.equal(calls, 2);
  assert.equal(state.currentAudioUrl, 'backup');
});

test('quality refresh reports loading immediately and a stale completion cannot clear the latest indicator', async () => {
  const pending = [];
  const { state, refresh } = refreshHarness(
    async () => 10,
    (_track, options) => {
      assert.equal(options.forceReload, true);
      assert.equal(options.reuseRelateGoods, true);
      return new Promise((resolve) => pending.push(resolve));
    },
  );
  const old = refresh({ seamless: true });
  assert.equal(state.audioSourceRefreshRequestSeq, 1);
  const current = refresh({ seamless: true });
  pending[0]({ url: 'vpt', quality: 'viper_tape' });
  await old;
  assert.equal(state.audioSourceRefreshRequestSeq, 2);
  pending[1]({ url: '' });
  await current;
  assert.equal(state.audioSourceRefreshRequestSeq, null);
  assert.equal(state.currentAudioUrl, 'old');
});

test('quality refresh waits for a user seek before resolving another source', async () => {
  let resolutions = 0;
  const { state, refresh } = refreshHarness(
    async () => 10,
    async () => {
      resolutions++;
      return { url: 'new', quality: '320' };
    },
  );
  state.nativeSeekActive = true;
  state.seekTargetTime = 45;
  await refresh({ seamless: true });
  assert.equal(resolutions, 0);
  assert.equal(state.pendingSettingRefresh, true);
  state.nativeSeekActive = false;
  await refresh({ seamless: true });
  assert.equal(resolutions, 0);
  state.seekTargetTime = null;
  await refresh({ seamless: true });
  assert.equal(resolutions, 1);
  assert.equal(state.pendingSettingRefresh, false);
});

test('quality URL failures release the loading indicator and keep the audible source', async () => {
  const { state, refresh } = refreshHarness(
    async () => 10,
    async () => {
      throw new Error('offline');
    },
  );
  await refresh({ seamless: true });
  assert.equal(state.audioSourceRefreshRequestSeq, null);
  assert.equal(state.currentAudioUrl, 'old');
  assert.equal(state.nativeTrackSeq, 10);
});

test('quality resolution and decoder failures report only a failed switch while retaining playback', async () => {
  for (const [resolve, switchSource, expected] of [
    [
      async () => {
        throw new Error('offline');
      },
      async () => 10,
      'audio-quality-unavailable',
    ],
    [async () => ({ url: '' }), async () => 10, 'audio-quality-unavailable'],
    [
      async () => ({ url: 'new' }),
      async () => {
        throw new Error('decode failed');
      },
      'audio-quality-switch-failed',
    ],
  ]) {
    const { state, refresh, notices } = refreshHarness(switchSource, resolve);
    state.audioEffect = state.currentResolvedAudioEffect = 'none';
    state.enginePlayback = { status: 'playing' };
    state.playbackIntent = { shouldPlay: true };
    state.playbackNotice = null;
    state.lastError = null;
    state.autoNextTimer = null;
    await refresh({ seamless: true });
    assert.deepEqual(notices, [expected]);
    assert.equal(state.currentAudioUrl, 'old');
    assert.equal(state.currentResolvedAudioQuality, '128');
    assert.equal(state.nativeTrackSeq, 10);
    assert.equal(state.currentTime, 20);
    assert.equal(state.enginePlayback.status, 'playing');
    assert.equal(state.playbackIntent.shouldPlay, true);
    assert.equal(state.playbackNotice, null);
    assert.equal(state.lastError, null);
    assert.equal(state.autoNextTimer, null);
    assert.equal(state.audioSourceRefreshRequestSeq, null);
  }
});

test('cloud-source switch failures describe the source instead of a quality or playback failure', async () => {
  const { state, refresh, notices } = refreshHarness(
    async () => 10,
    async () => ({ url: '' }),
  );
  state.audioEffect = state.currentResolvedAudioEffect = 'none';
  state.currentCloudSourceOverrideTrackId = '1';
  await refresh({ seamless: true });
  assert.deepEqual(notices, ['audio-source-unavailable']);
  assert.equal(state.currentAudioUrl, 'old');
});

test('rejected VIP quality with an available standard fallback keeps the old source and original cause', async () => {
  let switches = 0;
  const { state, refresh, notices, noticeDetails, settings } = refreshHarness(
    async () => {
      switches++;
      return 10;
    },
    async () => ({
      url: 'standard-fallback',
      quality: '128',
      effect: 'none',
      qualityFailureReason: '所选音质需要 VIP 权限',
    }),
  );
  state.audioEffect = state.currentResolvedAudioEffect = 'none';
  settings.defaultAudioQuality = 'flac';
  await refresh({ seamless: true });
  assert.equal(switches, 0, 'a rejected quality must not reopen the fallback source');
  assert.deepEqual(notices, ['audio-quality-unavailable']);
  assert.equal(noticeDetails[0].error, '所选音质需要 VIP 权限');
  assert.equal(state.currentAudioUrl, 'old');
  assert.equal(state.currentResolvedAudioQuality, '128');
  assert.equal(state.currentTime, 20);
  assert.equal(state.audioSourceRefreshRequestSeq, null);
  assert.equal(settings.defaultAudioQuality, 'flac', 'the selection remains available for retry');
});

test('native source-switch failures pass the player cause through to the toast', async () => {
  const failure = new Error(
    'source switch cancelled: insufficient prepared audio at hand-off; old source kept',
  );
  const { state, refresh, noticeDetails } = refreshHarness(async () => {
    throw failure;
  });
  state.audioEffect = state.currentResolvedAudioEffect = 'none';
  await refresh({ seamless: true });
  assert.equal(noticeDetails[0].error, failure);
});

test('a rejected quality lookup for the previous song does not notify the current song', async () => {
  let reject;
  const { state, refresh, notices } = refreshHarness(
    async () => 10,
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  state.audioEffect = state.currentResolvedAudioEffect = 'none';
  const pending = refresh({ seamless: true });
  state.currentTrackId = '2';
  state.currentAudioUrl = 'next-song';
  reject(new Error('old song unavailable'));
  await pending;
  assert.deepEqual(notices, []);
  assert.equal(state.currentAudioUrl, 'next-song');
});

test('a source reload that cannot retain playback still sets a fatal playback failure', async () => {
  const { state, refresh, notices } = refreshHarness(
    async () => 10,
    async () => ({ url: '' }),
    {
      beginPlaybackIntent() {},
      beginNativeTrackLoad() {},
      abortNativeTrackLoad() {},
      completePlaybackIntent() {},
      setEnginePlaybackStatus(state, status) {
        state.enginePlayback = { status };
      },
    },
  );
  state.audioEffect = state.currentResolvedAudioEffect = 'none';
  await refresh({ seamless: false });
  assert.deepEqual(notices, ['audio-url-unavailable']);
  assert.equal(state.lastError, 'audio-url-unavailable');
  assert.equal(state.enginePlayback.status, 'error');
});

test('quality selection stays locked until completion and a failed selection can be retried', () => {
  const state = {
    currentTrackId: '1',
    currentAudioQualityOverride: null,
    currentResolvedAudioQuality: '128',
    audioSourceRefreshRequestSeq: null,
    playbackRequestSeq: 1,
  };
  let calls = 0;
  const manager = module.exports.createAudioManager(state, {}, async () => {
    calls++;
    state.audioSourceRefreshRequestSeq = ++state.playbackRequestSeq;
  });
  manager.setCurrentAudioQualityOverride('viper_tape');
  manager.setCurrentAudioQualityOverride('viper_tape');
  assert.equal(calls, 1);
  manager.setCurrentAudioQualityOverride('128');
  manager.preferCurrentTrackCatalogQuality('320');
  manager.preferCurrentTrackCloudSource();
  manager.setAudioEffect('vocal');
  assert.equal(calls, 1);
  assert.equal(state.currentAudioQualityOverride, 'viper_tape');
  assert.equal(state.currentCloudSourceOverrideTrackId, undefined);
  assert.equal(state.currentCatalogSourceOverrideTrackId, undefined);
  assert.equal(state.audioEffect, undefined);
  manager.setCurrentAudioQualityOverride('viper_tape');
  assert.equal(calls, 1);
  state.audioSourceRefreshRequestSeq = null;
  manager.setCurrentAudioQualityOverride('viper_tape');
  assert.equal(calls, 2);
  state.audioSourceRefreshRequestSeq = null;
  manager.setCurrentAudioQualityOverride('128');
  assert.equal(calls, 3);
  assert.equal(state.currentAudioQualityOverride, '128');
});

test('a queued old-quality B boundary receives the persistent preference without restarting the song', async () => {
  const resolutions = [];
  const switches = [];
  const e = refreshHarness(
    async (source) => {
      switches.push(source);
      return 12;
    },
    (track) => new Promise((resolve) => resolutions.push({ id: track.id, resolve })),
  );
  e.settings.defaultAudioQuality = 'high';
  const old = e.refresh({ seamless: true });
  e.state.currentTrackId = '2';
  e.state.currentTime = 3.2;
  e.state.currentResolvedAudioQuality = '320';
  resolutions[0].resolve({ url: 'old-song-high', quality: 'high' });
  await old;
  assert.deepEqual(
    resolutions.map((item) => item.id),
    ['1', '2'],
  );
  assert.equal(switches.length, 0);
  assert.equal(e.preloads.length, 0);
  resolutions[1].resolve({ url: 'new-song-high', quality: 'high' });
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(switches.length, 1);
  assert.equal(e.state.currentTime, 3.2);
  assert.equal(e.state.currentResolvedAudioQuality, 'high');
  assert.equal(e.state.audioSourceRefreshRequestSeq, null);
  assert.deepEqual(e.preloads, ['high']);
});

test('a newer queued preference is applied even if the first source resolution fails', async () => {
  const resolutions = [];
  const e = refreshHarness(
    async () => 10,
    () => new Promise((resolve, reject) => resolutions.push({ resolve, reject })),
  );
  e.settings.defaultAudioQuality = 'high';
  const old = e.refresh({ seamless: true });
  e.settings.defaultAudioQuality = 'flac';
  e.state.pendingSettingRefresh = true;
  resolutions[0].reject(new Error('first resolution failed'));
  await old;
  assert.equal(resolutions.length, 2);
  assert.equal(e.state.audioSourceRefreshQuality, 'flac');
  assert.deepEqual(e.preloads, []);
  resolutions[1].resolve({ url: 'flac', quality: 'flac' });
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(e.state.currentResolvedAudioQuality, 'flac');
  assert.equal(e.state.audioSourceRefreshQuality, null);
  assert.deepEqual(e.preloads, ['flac']);
});

test('an old track refresh cannot lock the new track quality controls', () => {
  const state = {
    currentTrackId: '2',
    currentAudioQualityOverride: null,
    currentResolvedAudioQuality: '128',
    audioSourceRefreshRequestSeq: 1,
    playbackRequestSeq: 2,
  };
  let calls = 0;
  const manager = module.exports.createAudioManager(state, {}, async () => {
    calls++;
  });
  manager.setCurrentAudioQualityOverride('320');
  assert.equal(calls, 1);
  assert.equal(state.currentAudioQualityOverride, '320');
});

test('伴唱三路混音刷新重载三路分轨并保留混音比例', async () => {
  const calls = [];
  const state = {
    currentTrackId: '1',
    playbackRequestSeq: 0,
    currentAudioUrl: 'https://audio.test/old-original.flac',
    currentPlaybackSource: { url: 'https://audio.test/old-original.flac' },
    currentAudioCandidateSources: [],
    currentAudioCandidateUrls: [],
    currentAudioCandidateIndex: 0,
    audioEffect: 'none',
    currentResolvedAudioEffect: 'none',
    currentAudioQualityOverride: null,
    currentResolvedAudioQuality: '128',
    nativeTrackSeq: 10,
    currentTime: 0,
    duration: 120,
    stemMixStream: { trackId: '1' },
  };
  const { refresh } = refreshHarness(
    async () => {
      throw new Error('switchSource must not be used for stem mixing');
    },
    undefined,
    {
      state,
      settingStore: { defaultAudioQuality: '128', stemMixingEnabled: true, stemBalance: -0.5 },
      playbackManager: {
        clearGaplessPreparedSource() {},
        prepareGaplessNext() {},
        shouldLoadStemMix: () => true,
        resolveStemMixSources: async () => ({
          original: {
            url: 'https://audio.test/original.flac',
            effect: 'none',
            quality: 'flac',
            loudness: null,
            sourceKind: 'catalog',
          },
          vocal: {
            url: 'https://audio.test/stems.mkv',
            audioTrackId: 2,
            effect: 'vocal',
            quality: 'flac',
            loudness: null,
            sourceKind: 'catalog',
          },
          accompaniment: {
            url: 'https://audio.test/stems.mkv',
            audioTrackId: 1,
            effect: 'accompaniment',
            quality: 'flac',
            loudness: null,
            sourceKind: 'catalog',
          },
        }),
      },
      getResolvedPlaybackSources: (resolved) => [
        { url: resolved.url, audioTrackId: resolved.audioTrackId ?? null },
      ],
      engine: {
        duration: 120,
        setLanes: async (sources, options) =>
          calls.push([
            'lanes',
            sources.map((source) => [source.url, source.audioTrackId ?? null]),
            options,
          ]),
        setSource: async () => {
          throw new Error('single setSource must not be called');
        },
        play: async () => calls.push(['play']),
        seek: (time) => calls.push(['seek', time]),
        applyTrackLoudness: () => {},
        setPlaybackRate: () => {},
        setVolume: () => {},
      },
      beginPlaybackIntent: () => {},
      beginNativeTrackLoad: () => {},
      abortNativeTrackLoad: () => {},
      completePlaybackIntent: () => {},
      setEnginePlaybackStatus: () => {},
      window: { setTimeout: () => 0 },
    },
  );
  await refresh({ seamless: true });
  assert.deepEqual(calls[0], [
    'lanes',
    [
      ['https://audio.test/original.flac', null],
      ['https://audio.test/stems.mkv', 2],
      ['https://audio.test/stems.mkv', 1],
    ],
    { force: true, balance: -0.5, timeoutMs: 4000 },
  ]);
  assert.equal(state.stemMixStream?.trackId, '1');
  assert.equal(state.currentResolvedAudioEffect, 'none');
  assert.equal(state.currentAudioUrl, 'https://audio.test/original.flac');
});

const flushStemToggle = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

function stemToggleHarness(overrides = {}) {
  const source = readFileSync(new URL('../src/renderer/stores/player.ts', import.meta.url), 'utf8');
  const start = source.indexOf('    // ── 伴唱混音');
  const end = source.indexOf('    let audioDeviceListListenerRegistered =', start);
  const code = transformSync(source.slice(start, end), { loader: 'ts' }).code;
  const calls = [];
  const state = {
    currentTrackId: '1',
    currentAudioUrl: 'https://audio.test/a.flac',
    audioEffect: 'none',
    currentResolvedAudioEffect: 'none',
    stemMixStream: { trackId: '1' },
    nativeSeekActive: false,
    seekTargetTime: null,
    pendingSettingRefresh: false,
    audioEffectError: '',
    ...overrides.state,
  };
  const settings = {
    stemMixingEnabled: true,
    stemBalance: 0.5,
    ...overrides.settings,
  };
  const engine = {
    setStemBalance: async (value) => calls.push(['balance', value]),
    ...overrides.engine,
  };
  let refreshes = 0;
  const api = new Function(
    'state',
    'settingStore',
    'engine',
    'refreshCurrentTrack',
    'getPlaybackIsLoading',
    'logger',
    `${code}; return { setStemMixingEnabled, setStemBalance, previewStemBalance };`,
  )(
    state,
    settings,
    engine,
    async () => {
      refreshes++;
    },
    () => false,
    { info() {}, warn() {}, error() {} },
  );
  return { api, state, settings, calls, refreshes: () => refreshes };
}

test('关闭伴唱混音不重载音频只切回原声，本歌内重新开启也无需加载', async () => {
  const h = stemToggleHarness();
  h.api.setStemMixingEnabled(false);
  await flushStemToggle();
  assert.equal(h.settings.stemMixingEnabled, false);
  assert.equal(h.refreshes(), 0);
  assert.deepEqual(h.calls, [['balance', 0]]);
  assert.equal(h.state.stemMixStream?.trackId, '1');

  h.api.setStemMixingEnabled(true);
  await flushStemToggle();
  assert.equal(h.settings.stemMixingEnabled, true);
  assert.equal(h.refreshes(), 0);
  assert.deepEqual(h.calls.at(-1), ['balance', 0.5]);
  assert.equal(h.state.stemMixStream?.trackId, '1');
});

test('下一首没有三路会话时开启伴唱混音才加载分轨；无会话时关闭不触发重载', async () => {
  const enable = stemToggleHarness({
    state: { stemMixStream: null },
    settings: { stemMixingEnabled: false },
  });
  enable.api.setStemMixingEnabled(true);
  await flushStemToggle();
  assert.equal(enable.refreshes(), 1);
  assert.equal(enable.calls.length, 0);

  const disable = stemToggleHarness({ state: { stemMixStream: null } });
  disable.api.setStemMixingEnabled(false);
  await flushStemToggle();
  assert.equal(disable.settings.stemMixingEnabled, false);
  assert.equal(disable.refreshes(), 0);
  assert.equal(disable.calls.length, 0);
});
