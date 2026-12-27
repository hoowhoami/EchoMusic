import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { computed, reactive } from 'vue';
import * as xiaomiShared from '../src/shared/xiaomiCast.ts';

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
    if (id === '../../../shared/xiaomiCast') return xiaomiShared;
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
    recordDomainAffinityFailure: async () => {},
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
      cancelStemMixPreparation() {},
      prepareStemMix() {
        assert.fail('普通音质/音效刷新不应附加分轨');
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
  assert.equal(state.domainAffinityAttemptSeq, 1, '无缝换源成功提交后开启独立失败计分代次');
  assert.equal(state.currentAudioUrl, 'new');
  assert.equal(state.currentTime, 20);
});
test('音质无缝切换逐个报告失败候选，各自使用独立扣分代次', async () => {
  const context = { networkKey: 'wifi-a', urls: ['new', 'backup'] };
  const failures = [];
  const { refresh } = refreshHarness(
    async () => {
      throw new Error('音源解码失败');
    },
    async () => ({ url: 'new', effect: 'vocal', sourceKind: 'catalog', domainAffinity: context }),
    {
      recordDomainAffinityFailure: async (source, url, key) => failures.push({ source, url, key }),
    },
  );
  await refresh({ seamless: true });
  assert.deepEqual(
    failures.map((item) => item.url),
    ['new', 'backup'],
  );
  assert.ok(failures.every((item) => item.source === context));
  assert.notEqual(failures[0].key, failures[1].key);
});

test('音质换源同步域名亲和性上下文，失败保留旧上下文，云盘清空', async () => {
  const oldContext = { networkKey: 'old-wifi', urls: ['old'] };
  const context = { networkKey: 'wifi-a', urls: ['new', 'backup'] };
  for (const sourceKind of ['catalog', 'cloud']) {
    const { state, refresh } = refreshHarness(
      async () => 11,
      async () => ({
        url: 'new',
        effect: 'vocal',
        sourceKind,
        domainAffinity: context,
      }),
    );
    state.currentDomainAffinity = oldContext;
    await refresh({ seamless: true });
    assert.deepEqual(state.currentDomainAffinity, sourceKind === 'catalog' ? context : null);
  }
  const { state, refresh } = refreshHarness(
    async () => {
      throw new Error('加载失败');
    },
    async () => ({
      url: 'new',
      effect: 'vocal',
      sourceKind: 'catalog',
      domainAffinity: context,
    }),
  );
  state.currentDomainAffinity = oldContext;
  await refresh({ seamless: true });
  assert.deepEqual(state.currentDomainAffinity, oldContext);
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

test('伴唱刷新先恢复原声再调用后台附加 helper，解析与附加挂起均不阻塞 ready', async () => {
  const stems = deferred();
  const attachment = deferred();
  const h = fullRefreshHarness({
    resolveStems: () => stems.promise,
    prepareStemMix: () => attachment.promise,
  });
  let finished = false;
  const refresh = h.refresh({ seamless: true }).then(() => (finished = true));
  await flushRefresh();
  assert.equal(finished, true, 'refresh 不能等待分轨解析或附加');
  await refresh;
  assert.deepEqual(h.calls, [
    ['source', { url: 'new' }, { force: true, startPosition: 20 }],
    ['play'],
  ]);
  assert.deepEqual(h.order, [
    'cancel-stems',
    'resolve-stems',
    'resolve-original',
    'source',
    'play',
    'prepare-stems',
  ]);
  assert.deepEqual(h.resolutions[0], { forceReload: true, reuseRelateGoods: true, effect: 'none' });
  assert.equal(h.stemRequests.length, 1);
  assert.deepEqual(h.stemRequests[0].options, { reuseRelateGoods: true });
  assert.equal(h.preparations.length, 1);
  assert.equal(h.preparations[0].track, h.track);
  assert.equal(h.preparations[0].seq, 1);
  assert.equal(h.preparations[0].ready, true);
  assert.equal(h.state.playbackIntent.phase, 'ready');
  assert.equal(h.state.enginePlayback.status, 'playing');
  assert.equal(h.state.audioSourceRefreshRequestSeq, null);
  assert.equal(h.state.currentTime, 20);
  assert.equal(h.state.stemMixStream, null, '只有真实 helper 附加成功后才能标记');
  stems.resolve({
    vocal: { url: 'stems.mkv', audioTrackId: 2 },
    accompaniment: { url: 'stems.mkv', audioTrackId: 1 },
  });
  assert.deepEqual(await h.preparations[0].prepared, await stems.promise);
  attachment.resolve(true);
  await flushRefresh();
  assert.equal(h.calls.length, 2, '后台任务结束也不能重载或 seek 主轨');
  assert.deepEqual(h.notices, []);
});

const stateMachine = { exports: {} };
new Function(
  'module',
  transformSync(
    readFileSync(new URL('../src/renderer/stores/player/stateMachine.ts', import.meta.url), 'utf8'),
    { loader: 'ts', format: 'cjs' },
  ).code,
)(stateMachine);

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};
const flushRefresh = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

// 使用真实播放状态机，加载和定位由可控 promise 模拟，避免依赖原生或真实网络。
function fullRefreshHarness(options = {}) {
  const calls = [];
  const order = [];
  const resolutions = [];
  const stemRequests = [];
  const preparations = [];
  const timers = [];
  const track = { id: '1', duration: options.trackDuration ?? 120, audioUrl: 'old' };
  const state = {
    currentTrackId: '1',
    playbackRequestSeq: 0,
    currentAudioUrl: 'old',
    currentPlaybackSource: { url: 'old' },
    audioEffect: 'none',
    currentResolvedAudioEffect: 'none',
    currentAudioQualityOverride: null,
    currentResolvedAudioQuality: '128',
    currentTime: options.previousTime ?? 20,
    currentTimeUpdatedAt: 100,
    duration: options.duration ?? 120,
    nativeTrackSeq: 10,
    stemMixStream: options.stem === false ? null : { trackId: '1' },
    playbackIntent: { seq: 0, phase: 'ready', shouldPlay: options.playing !== false },
    enginePlayback: { status: options.playing === false ? 'paused' : 'playing' },
  };
  const original = { url: 'new', effect: 'none', quality: 'flac' };
  const engine = {
    duration: options.actualDuration ?? 120,
    async setLanes() {
      assert.fail('刷新不能用 setLanes 替换主轨');
    },
    async setSource(source, loadOptions) {
      order.push('source');
      calls.push(['source', source, loadOptions]);
      await options.loadSource?.(source, loadOptions);
    },
    async seek(time) {
      calls.push(['seek', time]);
      await options.seek?.(time);
    },
    async play() {
      order.push('play');
      calls.push(['play']);
    },
    switchSource() {
      assert.fail('完整刷新不能走 seamless 切源');
    },
    applyTrackLoudness() {},
    setPlaybackRate() {},
    setVolume() {},
  };
  const optionsForStems = () =>
    options.resolveStems?.(track) ??
    Promise.resolve({
      vocal: { url: 'vocal', effect: 'vocal' },
      accompaniment: { url: 'accompaniment', effect: 'accompaniment' },
    });
  const h = refreshHarness(
    engine.switchSource,
    async (_track, resolveOptions) => {
      order.push('resolve-original');
      resolutions.push(resolveOptions);
      return original;
    },
    {
      state,
      engine,
      ...stateMachine.exports,
      findTrackById: () => track,
      settingStore: {
        defaultAudioQuality: '128',
        stemMixingEnabled: options.stem !== false,
        stemBalance: -0.5,
      },
      getResolvedPlaybackSources: (resolved) => [{ url: resolved.url }],
      playbackManager: {
        clearGaplessPreparedSource() {},
        prepareGaplessNext() {},
        cancelStemMixPreparation() {
          order.push('cancel-stems');
        },
        shouldLoadStemMix: () => options.stem !== false,
        resolveStemTracksCached(track, options) {
          order.push('resolve-stems');
          stemRequests.push({ track, options });
          return optionsForStems();
        },
        prepareStemMix(track, seq, prepared) {
          order.push('prepare-stems');
          preparations.push({
            track,
            seq,
            prepared,
            ready: state.playbackIntent.phase === 'ready',
          });
          return options.prepareStemMix?.(track, seq, prepared) ?? Promise.resolve(false);
        },
        resolveStemMixSources() {
          assert.fail('刷新不能等待原声与分轨组合解析');
        },
      },
      window: {
        setTimeout(callback, delay) {
          if (delay === 50) {
            queueMicrotask(() => {
              options.onDurationWait?.(engine);
              callback();
            });
          } else timers.push(callback);
          return 0;
        },
      },
    },
  );
  return {
    ...h,
    state,
    engine,
    track,
    calls,
    timers,
    order,
    resolutions,
    stemRequests,
    preparations,
  };
}

for (const stem of [true, false]) {
  test(`${stem ? '伴唱' : '单路'}完整刷新在原声加载时恢复位置，不独立 seek 或提前 play`, async () => {
    const load = deferred();
    const h = fullRefreshHarness({
      stem,
      loadSource: () => load.promise,
    });
    const pending = h.refresh({ seamless: stem });
    await flushRefresh();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0][0], 'source');
    assert.equal(h.calls[0][2].startPosition, 20);
    assert.equal(h.state.currentTime, 20);
    assert.equal(h.state.currentTimeUpdatedAt, 100);
    assert.equal(h.state.playbackIntent.phase, 'loading');
    assert.equal(h.state.audioSourceRefreshRequestSeq, 1);
    load.resolve();
    await pending;
    assert.deepEqual(
      h.calls.map(([name]) => name),
      ['source', 'play'],
    );
    assert.equal(h.state.currentTime, 20);
    assert.equal(h.state.playbackIntent.phase, 'ready');
    assert.equal(h.state.enginePlayback.status, 'playing');
    assert.equal(h.state.audioSourceRefreshRequestSeq, null);
  });
}

test('后台附加 helper 返回失败也不触发原声 fallback 或播放错误', async () => {
  const attachment = deferred();
  const h = fullRefreshHarness({ prepareStemMix: () => attachment.promise });
  await h.refresh({ seamless: true });
  assert.deepEqual(
    h.calls.map(([name]) => name),
    ['source', 'play'],
  );
  assert.deepEqual(h.calls[0][2], { force: true, startPosition: 20 });
  assert.equal(h.preparations.length, 1);
  attachment.resolve(false);
  await flushRefresh();
  assert.deepEqual(
    h.calls.map(([name]) => name),
    ['source', 'play'],
  );
  assert.equal(h.state.currentTime, 20);
  assert.equal(h.state.stemMixStream, null);
  assert.equal(h.state.playbackIntent.phase, 'ready');
  assert.equal(h.state.enginePlayback.status, 'playing');
  assert.deepEqual(h.notices, []);
});

for (const stems of [
  { vocal: null, accompaniment: null },
  { vocal: { url: '' }, accompaniment: { url: 'accompaniment' } },
]) {
  test(`分轨${stems.vocal ? '候选源缺失' : '未解析成功'}仍先原声起播，再交由 helper 处理`, async () => {
    const h = fullRefreshHarness({ resolveStems: () => Promise.resolve(stems) });
    await h.refresh({ seamless: true });
    assert.deepEqual(
      h.calls.map(([name]) => name),
      ['source', 'play'],
    );
    assert.deepEqual(h.calls[0][2], { force: true, startPosition: 20 });
    assert.equal(h.state.currentTime, 20);
    assert.equal(h.state.stemMixStream, null);
    assert.equal(h.preparations.length, 1);
    assert.deepEqual(await h.preparations[0].prepared, stems);
  });
}

for (const stem of [true, false]) {
  test(`${stem ? '伴唱原声' : '单路'}恢复位置加载错误不播放且反馈原始错误`, async () => {
    const failure = new Error('恢复位置加载失败');
    const fail = async () => {
      throw failure;
    };
    const h = fullRefreshHarness({ stem, loadSource: fail });
    await h.refresh({ seamless: false });
    assert.deepEqual(
      h.calls.map(([name]) => name),
      ['source'],
    );
    assert.equal(h.state.currentTime, 20);
    assert.equal(h.state.currentTimeUpdatedAt, 100);
    assert.equal(h.state.currentResolvedAudioQuality, '128');
    assert.equal(h.state.lastError, 'playback-failed');
    assert.equal(h.state.enginePlayback.status, 'error');
    assert.equal(h.state.playbackIntent.shouldPlay, false);
    assert.deepEqual(h.notices, ['playback-failed']);
    assert.equal(h.noticeDetails[0].error, failure);
    assert.equal(h.state.audioSourceRefreshRequestSeq, null);
  });
}

for (const duration of [120, 0]) {
  test(`已知${duration ? '播放' : '曲目'}时长近尾使用零起点，加载期间保持 UI 位置`, async () => {
    const load = deferred();
    const h = fullRefreshHarness({ duration, previousTime: 119.5, loadSource: () => load.promise });
    const pending = h.refresh({ seamless: false });
    await flushRefresh();
    assert.equal(h.calls[0][2].startPosition, 0);
    assert.equal(h.state.currentTime, 119.5);
    load.resolve();
    await pending;
    assert.equal(h.state.currentTime, 0);
    assert.deepEqual(
      h.calls.map(([name]) => name),
      ['source', 'play'],
    );
  });
}

test('距末尾超过半秒仍直接恢复，暂停刷新不会自动播放', async () => {
  const h = fullRefreshHarness({ previousTime: 119.49, playing: false });
  await h.refresh({ seamless: false });
  assert.equal(h.calls[0][2].startPosition, 119.49);
  assert.deepEqual(
    h.calls.map(([name]) => name),
    ['source'],
  );
  assert.equal(h.state.currentTime, 119.49);
  assert.equal(h.state.enginePlayback.status, 'paused');
});

test('未知曲目时长仍携带恢复位置，真实时长迟到不产生第二次定位', async () => {
  for (const reportDuration of [false, true]) {
    const h = fullRefreshHarness({
      duration: 0,
      trackDuration: 0,
      actualDuration: 0,
      onDurationWait: (engine) => {
        if (reportDuration) engine.duration = 120;
      },
    });
    await h.refresh({ seamless: false });
    assert.equal(h.calls[0][2].startPosition, 20);
    assert.deepEqual(
      h.calls.map(([name]) => name),
      ['source', 'play'],
    );
    assert.equal(h.state.currentTime, 20);
  }
});

test('迟到的真实短曲时长触发必要的零点纠正', async () => {
  const h = fullRefreshHarness({
    actualDuration: 0,
    onDurationWait: (engine) => {
      engine.duration = 10;
    },
  });
  await h.refresh({ seamless: false });
  assert.equal(h.calls[0][2].startPosition, 20);
  assert.deepEqual(h.calls.slice(1), [['seek', 0], ['play']]);
  assert.equal(h.state.currentTime, 0);
});

test('音效刷新定位失败反馈音效应用错误，不播放或宣称已应用', async () => {
  const failure = new Error('音效源恢复位置不可用');
  const h = fullRefreshHarness({
    stem: false,
    loadSource: async () => {
      throw failure;
    },
  });
  h.state.audioEffect = 'vocal';
  await h.refresh({ seamless: false });
  assert.deepEqual(
    h.calls.map(([name]) => name),
    ['source'],
  );
  assert.deepEqual(h.notices, ['audio-effect-apply-failed']);
  assert.equal(h.noticeDetails[0].error, failure);
  assert.equal(h.state.currentResolvedAudioEffect, 'none');
  assert.equal(h.state.enginePlayback.status, 'error');
});

test('实际短曲越界时 await seek(0)，定位完成前不提交源信息或播放', async () => {
  const seek = deferred();
  const h = fullRefreshHarness({ actualDuration: 20.5, seek: () => seek.promise });
  const pending = h.refresh({ seamless: false });
  await flushRefresh();
  assert.equal(h.calls[0][2].startPosition, 20);
  assert.deepEqual(h.calls.slice(1), [['seek', 0]]);
  assert.equal(h.state.currentTime, 20);
  assert.equal(h.state.currentTimeUpdatedAt, 100);
  assert.equal(h.state.currentResolvedAudioQuality, '128');
  assert.equal(h.track.audioUrl, 'old');
  assert.equal(h.state.playbackIntent.phase, 'loading');
  assert.equal(h.state.audioSourceRefreshRequestSeq, 1);
  seek.resolve();
  await pending;
  assert.deepEqual(h.calls.slice(1), [['seek', 0], ['play']]);
  assert.equal(h.state.currentTime, 0);
  assert.equal(h.state.currentResolvedAudioQuality, 'flac');
  assert.equal(h.track.audioUrl, 'new');
  assert.equal(h.state.playbackIntent.phase, 'ready');
});

test('越界纠正 seek reject 被捕获，不播放且反馈定位错误', async () => {
  const failure = new Error('零点定位失败');
  const h = fullRefreshHarness({
    actualDuration: 10,
    seek: async () => {
      throw failure;
    },
  });
  await h.refresh({ seamless: false });
  assert.deepEqual(
    h.calls.map(([name]) => name),
    ['source', 'seek'],
  );
  assert.equal(h.state.currentTime, 20);
  assert.equal(h.state.currentResolvedAudioQuality, '128');
  assert.equal(h.state.enginePlayback.status, 'error');
  assert.equal(h.state.playbackIntent.shouldPlay, false);
  assert.equal(h.state.lastError, 'playback-failed');
  assert.equal(h.noticeDetails[0].error, failure);
  assert.equal(h.state.audioSourceRefreshRequestSeq, null);
});

for (const outcome of ['resolve', 'reject']) {
  for (const invalidation of ['requestSeq', 'trackId']) {
    test(`越界 seek ${outcome} 后旧请求因 ${invalidation} 失效，不覆盖新会话`, async () => {
      const seek = deferred();
      const h = fullRefreshHarness({ actualDuration: 10, seek: () => seek.promise });
      const pending = h.refresh({ seamless: false });
      await flushRefresh();
      assert.deepEqual(h.calls.slice(1), [['seek', 0]]);
      if (invalidation === 'requestSeq') h.state.playbackRequestSeq++;
      else h.state.currentTrackId = '2';
      Object.assign(h.state, {
        currentAudioUrl: 'next-song',
        currentPlaybackSource: { url: 'next-song' },
        currentTime: 7,
        currentTimeUpdatedAt: 200,
        currentResolvedAudioQuality: '128',
        stemMixStream: { trackId: '2' },
        nativeTrackSeq: 12,
        recentSeekIgnoreEnd: true,
        playbackIntent: { seq: 2, phase: 'ready', shouldPlay: true },
        enginePlayback: { status: 'playing' },
        audioSourceRefreshRequestSeq: 2,
        audioSourceRefreshQuality: 'high',
      });
      const snapshot = structuredClone(h.state);
      if (outcome === 'resolve') seek.resolve();
      else seek.reject(new Error('旧定位取消'));
      await pending;
      h.timers.forEach((callback) => callback());
      assert.deepEqual(h.state, snapshot);
      assert.equal(h.track.audioUrl, 'old');
      assert.deepEqual(h.notices, []);
      assert.deepEqual(
        h.calls.map(([name]) => name),
        ['source', 'seek'],
      );
    });
  }
}

for (const outcome of ['resolve', 'reject']) {
  test(`伴唱原声加载 ${outcome} 时请求已被替换，不附加或播放`, async () => {
    const load = deferred();
    const h = fullRefreshHarness({ loadSource: () => load.promise });
    const pending = h.refresh({ seamless: false });
    await flushRefresh();
    h.state.playbackRequestSeq++;
    h.state.currentTrackId = '2';
    h.state.currentAudioUrl = 'next-song';
    h.state.currentTime = 7;
    const snapshot = structuredClone(h.state);
    if (outcome === 'resolve') load.resolve();
    else load.reject(new Error('旧加载取消'));
    await pending;
    // 旧请求仅能释放自己的加载指示，不得改写新曲目的时间或音源。
    assert.equal(h.state.currentAudioUrl, snapshot.currentAudioUrl);
    assert.equal(h.state.currentTime, snapshot.currentTime);
    assert.deepEqual(
      h.calls.map(([name]) => name),
      ['source'],
    );
    assert.deepEqual(h.notices, []);
  });
}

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
    currentPlaylist: [{ id: '1', hash: 'hash' }],
    currentTime: 41,
    nativeTrackSeq: 10,
    audioEffect: 'none',
    currentResolvedAudioEffect: 'none',
    currentResolvedSourceKind: 'catalog',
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
  let cancellations = 0;
  const preparations = [];
  const playbackManager = {
    cancelStemMixPreparation() {
      cancellations++;
    },
    prepareStemMix(track) {
      preparations.push(track);
      return overrides.prepareStemMix?.(track) ?? Promise.resolve(true);
    },
  };
  const api = new Function(
    'state',
    'settingStore',
    'engine',
    'refreshCurrentTrack',
    'getPlaybackIsLoading',
    'logger',
    'playbackManager',
    'findTrackById',
    'playlistStore',
    `${code}; return { setStemMixingEnabled, setStemBalance, previewStemBalance };`,
  )(
    state,
    settings,
    engine,
    async () => {
      refreshes++;
    },
    () => Boolean(overrides.loading),
    { info() {}, warn() {}, error() {} },
    playbackManager,
    (id, list) => list.find((track) => String(track.id) === String(id)),
    {},
  );
  return {
    api,
    state,
    settings,
    calls,
    preparations,
    refreshes: () => refreshes,
    cancellations: () => cancellations,
  };
}

test('关闭伴唱混音不重载音频只切回原声，本歌内重新开启也无需加载', async () => {
  const h = stemToggleHarness();
  h.api.setStemMixingEnabled(false);
  await flushStemToggle();
  assert.equal(h.settings.stemMixingEnabled, false);
  assert.equal(h.refreshes(), 0);
  assert.deepEqual(h.calls, [['balance', 0]]);
  assert.equal(h.cancellations(), 1);
  assert.equal(h.preparations.length, 0);
  assert.equal(h.state.stemMixStream?.trackId, '1');

  h.api.setStemMixingEnabled(true);
  await flushStemToggle();
  assert.equal(h.settings.stemMixingEnabled, true);
  assert.equal(h.refreshes(), 0);
  assert.deepEqual(h.calls.at(-1), ['balance', 0.5]);
  assert.equal(h.state.stemMixStream?.trackId, '1');
});

test('已有原声无三路会话时开启伴唱直接后台附加；关闭取消准备且不重载', async () => {
  const attachment = deferred();
  const enable = stemToggleHarness({
    state: { stemMixStream: null },
    settings: { stemMixingEnabled: false },
    prepareStemMix: () => attachment.promise,
  });
  enable.api.setStemMixingEnabled(true);
  await flushStemToggle();
  assert.equal(enable.refreshes(), 0);
  assert.deepEqual(enable.preparations, [{ id: '1', hash: 'hash' }]);
  assert.equal(enable.calls.length, 0);
  assert.equal(enable.state.currentTime, 41);
  assert.equal(enable.state.nativeTrackSeq, 10);
  assert.equal(enable.state.stemMixStream, null);
  enable.api.setStemMixingEnabled(true);
  assert.equal(enable.preparations.length, 1);
  enable.api.setStemMixingEnabled(false);
  assert.equal(enable.cancellations(), 1);
  assert.equal(enable.refreshes(), 0);
  attachment.resolve(false);

  const disable = stemToggleHarness({ state: { stemMixStream: null } });
  disable.api.setStemMixingEnabled(false);
  await flushStemToggle();
  assert.equal(disable.settings.stemMixingEnabled, false);
  assert.equal(disable.refreshes(), 0);
  assert.deepEqual(disable.calls, [['balance', 0]]);
  assert.equal(disable.cancellations(), 1);
});

for (const effect of ['vocal', 'accompaniment']) {
  test(`已有 ${effect} 音效时开启伴唱仍完整刷新，不误认成原声直附加`, async () => {
    const h = stemToggleHarness({
      state: { stemMixStream: null, audioEffect: effect, currentResolvedAudioEffect: effect },
      settings: { stemMixingEnabled: false },
    });
    h.api.setStemMixingEnabled(true);
    await flushStemToggle();
    assert.equal(h.state.audioEffect, 'none');
    assert.equal(h.refreshes(), 1);
    assert.equal(h.preparations.length, 0);
    assert.equal(h.state.currentTime, 41);
  });
}

for (const pending of [{ nativeSeekActive: true }, { seekTargetTime: 50 }, { loading: true }]) {
  test(`开启伴唱遇到 ${Object.keys(pending)[0]} 时只排队刷新，不提前附加`, async () => {
    const h = stemToggleHarness({
      state: { stemMixStream: null, ...pending },
      loading: pending.loading,
      settings: { stemMixingEnabled: false },
    });
    h.api.setStemMixingEnabled(true);
    await flushStemToggle();
    assert.equal(h.state.pendingSettingRefresh, true);
    assert.equal(h.preparations.length, 0);
    assert.equal(h.refreshes(), 0);
  });
}
