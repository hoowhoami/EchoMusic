import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { computed, effectScope, reactive, ref } from 'vue';
import * as vue from 'vue';
import * as xiaomiShared from '../src/shared/xiaomiCast.ts';

const compile = (path, dependencies = {}, extraGlobals = {}) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
    supported: { 'dynamic-import': false },
  }).code;
  new Function('require', 'module', 'exports', ...Object.keys(extraGlobals), code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
    ...Object.values(extraGlobals),
  );
  return module.exports;
};

test('L05B / L05C / LX05 / LX06 / L16A 被识别为不支持 FLAC，其他型号（如 LX04）不误判', () => {
  for (const hw of ['L05B', 'L05C', 'LX05', 'LX06', 'L16A', 'lx05', ' lx06 ']) {
    assert.equal(xiaomiShared.isXiaomiNoFlacHardware(hw), true, `expected block for ${hw}`);
  }
  for (const hw of ['LX04', 'L05D', 'S12', '', null, undefined]) {
    assert.equal(xiaomiShared.isXiaomiNoFlacHardware(hw), false, `unexpected block for ${hw}`);
  }
  for (const q of ['flac', 'high', 'viper_clear', 'viper_tape', 'viper_atmos']) {
    assert.equal(xiaomiShared.isXiaomiQualityAboveHigh(q), true);
  }
  for (const q of ['128', '320']) {
    assert.equal(xiaomiShared.isXiaomiQualityAboveHigh(q), false);
  }
  assert.equal(xiaomiShared.XIAOMI_UNSUPPORTED_QUALITY_TEXT, '当前设备不支持该音质');
});

test('output store 根据当前连接的小米音箱 hardware 计算是否封顶高品质', () => {
  const settings = reactive({ networkPlaybackEnabled: true });
  const { useOutputStore } = compile('../src/renderer/stores/output.ts', {
    vue,
    pinia: { defineStore: (_id, setup) => setup },
    './setting': { useSettingStore: () => settings },
    '../../shared/xiaomiCast': xiaomiShared,
  });
  const scope = effectScope(true);
  const store = scope.run(() => useOutputStore());
  try {
    store.targets.value = [
      {
        targetId: 'spk-1',
        protocol: 'xiaomi',
        displayName: '音箱',
        modelName: 'LX05',
        hardware: 'LX06',
      },
    ];
    store.snapshot.value = { protocol: 'xiaomi', targetId: 'spk-1' };
    assert.equal(store.xiaomiNoFlacLocked.value, true, 'hardware LX06 优先于 modelName');

    for (const hw of ['L05B', 'L05C', 'LX05', 'LX06', 'L16A']) {
      store.targets.value = [{ targetId: 'spk-1', protocol: 'xiaomi', hardware: hw }];
      assert.equal(store.xiaomiNoFlacLocked.value, true, `${hw} 应封锁无损以上`);
    }
    store.targets.value = [{ targetId: 'spk-1', protocol: 'xiaomi', hardware: 'LX04' }];
    assert.equal(store.xiaomiNoFlacLocked.value, false, 'LX04 不应被封锁');

    store.targets.value = [{ targetId: 'spk-1', protocol: 'xiaomi', hardware: 'L05B' }];
    store.snapshot.value = { protocol: 'local', targetId: null };
    assert.equal(store.xiaomiNoFlacLocked.value, false, '非小米投放不封锁');
  } finally {
    scope.stop();
  }
});

test('usePlayerControls 对封锁档位禁用并给出「当前设备不支持该音质」，高品质 320 与标准 128 不受设备封锁', () => {
  const qualityAccessStore = {
    sessionRevision: 1,
    entries: new Map([
      [
        'k1',
        {
          status: 'loaded',
          qualities: [
            { quality: '128', exists: true, obtainable: true, sizeText: '3MB' },
            { quality: '320', exists: true, obtainable: true, sizeText: '9MB' },
            { quality: 'flac', exists: true, obtainable: true, sizeText: '40MB' },
          ],
        },
      ],
    ]),
    membershipStatus: 'ready',
    membership: { concept: true, superVip: true },
  };
  const { usePlayerControls } = compile('../src/renderer/composables/usePlayerControls.ts', {
    vue: { ...vue, reactive, computed, ref },
    'vue-router': {
      useRouter: () => ({ push() {} }),
      useRoute: () => ({ fullPath: '/' }),
      isNavigationFailure: () => false,
      NavigationFailureType: {},
    },
    '@/stores/player': { usePlayerStore: () => player },
    '@/stores/playlist': {
      usePlaylistStore: () => ({
        defaultList: [],
        favorites: [],
        isFavoriteSong: () => false,
        favoritesLoaded: false,
      }),
    },
    '@/stores/setting': { useSettingStore: () => ({ viperQualityEnabled: true }) },
    '@/desktopLyric/store': { useDesktopLyricStore: () => ({}) },
    '@/stores/user': { useUserStore: () => ({}) },
    '@/stores/toast': { useToastStore: () => ({}) },
    '@/stores/songQualityAccess': {
      useSongQualityAccessStore: () => qualityAccessStore,
      songQualityResourceKey: () => 'k1',
    },
    '@/utils/songQualityAccess': {
      getQualityAccessReason: (item) => (item?.obtainable ? '' : '需VIP权限兜底'),
    },
    '@/utils/song': {
      hasSongQuality: () => true,
      isViperAudioQuality: () => false,
      resolveEffectiveSongQuality: (_t, q) => q,
    },
    '../../shared/xiaomiCast': xiaomiShared,
    '@/utils/share': {},
    '@/utils/format': { formatCompactBytes: () => '' },
    '@/services/cloudAudioIndex': { getCloudAudioSourceForSong: async () => null },
    '@/icons': {},
    '@/plugins/favorites': { resolveTrackFavoriteView: () => ({}) },
  });

  const player = reactive({
    currentTrackId: 't1',
    currentTrackSnapshot: { id: 't1', hash: 'abc', hashStd: 'abc' },
    audioSourceRefreshRequestSeq: null,
    playbackRequestSeq: 1,
    currentResolvedAudioQuality: '320',
    xiaomiNoFlacLocked: true,
    getEffectiveAudioQuality: () => '320',
  });
  const controls = usePlayerControls();

  for (const q of ['flac', 'high', 'viper_clear', 'viper_tape', 'viper_atmos']) {
    assert.equal(controls.getAudioQualityAccessReason(q), '当前设备不支持该音质');
    assert.equal(controls.isAudioQualityDisabled(q), true);
    assert.equal(controls.isAudioQualityDeviceBlocked(q), true);
  }
  assert.equal(controls.getAudioQualityAccessReason('320'), '');
  assert.equal(controls.getAudioQualityAccessReason('128'), '');
  assert.equal(controls.isAudioQualityDisabled('320'), false);
  assert.equal(controls.isAudioQualityDisabled('128'), false);

  player.xiaomiNoFlacLocked = false;
  assert.equal(controls.isAudioQualityDeviceBlocked('flac'), false);
  assert.equal(controls.getAudioQualityAccessReason('flac'), '');
});

test('resolver.getEffectiveAudioQuality 按输出上限封顶到 320，上限解除后恢复原偏好', () => {
  const source = readFileSync(
    new URL('../src/renderer/stores/player/resolver.ts', import.meta.url),
    'utf8',
  );
  const start = source.indexOf('  const getEffectiveAudioQuality =');
  const end = source.indexOf('  const transformAudioSource =', start);
  const code = transformSync(source.slice(start, end), { loader: 'ts' }).code;
  let ceiling = '320';
  const build = new Function(
    'state',
    'settingStore',
    'normalizeQuality',
    'normalizeEffect',
    'clampPreferredAudioQuality',
    'resolveEffectiveSongQuality',
    'isXiaomiQualityAboveHigh',
    'getOutputQualityCeiling',
    `${code}; return { getEffectiveAudioQuality };`,
  );
  const state = {
    currentTrackId: 't1',
    currentAudioQualityOverride: 'flac',
    audioEffect: 'none',
  };
  const resolver = build(
    state,
    { defaultAudioQuality: 'flac', compatibilityMode: true, viperQualityEnabled: true },
    (v) => v,
    (v) => v,
    (v) => v,
    (_t, q) => q,
    xiaomiShared.isXiaomiQualityAboveHigh,
    () => ceiling,
  );
  assert.equal(resolver.getEffectiveAudioQuality(), '320');
  ceiling = null;
  assert.equal(resolver.getEffectiveAudioQuality(), 'flac');

  // 无回调时（例如仅切片测试环境）也不会抛 ReferenceError。
  const bare = new Function(
    'state',
    'settingStore',
    'normalizeQuality',
    'normalizeEffect',
    'clampPreferredAudioQuality',
    'resolveEffectiveSongQuality',
    'isXiaomiQualityAboveHigh',
    `${code}; return { getEffectiveAudioQuality };`,
  )(
    state,
    { defaultAudioQuality: 'flac' },
    (v) => v,
    (v) => v,
    (v) => v,
    (_t, q) => q,
    xiaomiShared.isXiaomiQualityAboveHigh,
  );
  assert.equal(bare.getEffectiveAudioQuality(), 'flac');
});

test('output connect 预解析按封锁机型、音质偏好与单曲覆盖选择 FLAC 或 MP3 并回写已解析音质', async () => {
  const makeFixture = (
    target,
    { defaultAudioQuality = 'flac', currentAudioQualityOverride = null, getSongMp3Url },
  ) => {
    const calls = { mp3: [], connect: [] };
    const settings = reactive({ networkPlaybackEnabled: true, defaultAudioQuality });
    const playerStore = reactive({
      currentTrackSnapshot: {
        hash: 'ABCDEF1234567890ABCDEF1234567890',
        albumId: 'a1',
        albumAudioId: '2002',
        duration: 200,
      },
      currentAudioQualityOverride,
      currentResolvedAudioQuality: null,
    });
    const api = {
      connect: async (...args) => {
        calls.connect.push(args);
        return { ok: true };
      },
      getSession: async () => ({}),
    };
    const { useOutputStore } = compile(
      '../src/renderer/stores/output.ts',
      {
        vue,
        pinia: { defineStore: (_id, setup) => setup },
        './setting': { useSettingStore: () => settings },
        '../../shared/xiaomiCast': xiaomiShared,
        './listenTogether': { useListenTogetherStore: () => ({ joined: false }) },
        './player': { usePlayerStore: () => playerStore },
        '@/api/music': {
          getSongMp3Url: async (hash, quality, options) => {
            calls.mp3.push({ hash, quality, options });
            return getSongMp3Url(hash, quality, options);
          },
        },
      },
      { window: { electron: { output: api } } },
    );
    const scope = effectScope(true);
    const store = scope.run(() => useOutputStore());
    store.targets.value = [target];
    return { store, calls, playerStore, cleanup: () => scope.stop() };
  };

  const flac = makeFixture(
    { targetId: 'xiaomi:1', protocol: 'xiaomi', displayName: '卧室音箱', hardware: 'LX04' },
    { getSongMp3Url: async () => ({ status: 1, url: ['https://cdn.example/a.flac'] }) },
  );
  try {
    assert.deepEqual(await flac.store.connect('xiaomi:1'), { ok: true });
    assert.deepEqual(
      flac.calls.mp3.map((call) => call.quality),
      ['flac'],
    );
    assert.equal(flac.calls.mp3[0].hash, flac.playerStore.currentTrackSnapshot.hash);
    assert.deepEqual(flac.calls.connect[0], [
      'xiaomi:1',
      undefined,
      { url: 'https://cdn.example/a.flac', mime: 'audio/flac', durationMs: 200000 },
    ]);
    assert.equal(flac.playerStore.currentResolvedAudioQuality, 'flac');
  } finally {
    flac.cleanup();
  }

  const override = makeFixture(
    { targetId: 'xiaomi:1', protocol: 'xiaomi', displayName: '卧室音箱', modelName: 'LX04' },
    {
      currentAudioQualityOverride: '320',
      getSongMp3Url: async (_hash, quality) => ({
        status: 1,
        url: [`https://cdn.example/a-${quality}.mp3`],
      }),
    },
  );
  try {
    await override.store.connect('xiaomi:1');
    assert.deepEqual(
      override.calls.mp3.map((call) => call.quality),
      ['320'],
    );
    assert.equal(override.calls.connect[0][2].url, 'https://cdn.example/a-320.mp3');
    assert.equal(override.calls.connect[0][2].mime, 'audio/mpeg');
    assert.equal(override.playerStore.currentResolvedAudioQuality, '320');
  } finally {
    override.cleanup();
  }

  const locked = makeFixture(
    { targetId: 'xiaomi:1', protocol: 'xiaomi', displayName: '小爱音箱', hardware: 'L05B' },
    {
      getSongMp3Url: async (_hash, quality) => ({
        status: 1,
        url: [`https://cdn.example/a-${quality}.mp3`],
      }),
    },
  );
  try {
    await locked.store.connect('xiaomi:1');
    assert.deepEqual(
      locked.calls.mp3.map((call) => call.quality),
      ['320'],
    );
    assert.equal(locked.calls.connect[0][2].url, 'https://cdn.example/a-320.mp3');
    assert.equal(locked.calls.connect[0][2].mime, 'audio/mpeg');
    assert.equal(locked.playerStore.currentResolvedAudioQuality, '320');
  } finally {
    locked.cleanup();
  }

  const oggFallback = makeFixture(
    { targetId: 'xiaomi:1', protocol: 'xiaomi', displayName: '小爱音箱', modelName: 'LX04' },
    {
      getSongMp3Url: async (_hash, quality) => ({
        status: 1,
        url: [quality === 'flac' ? 'https://cdn.example/a.ogg' : 'https://cdn.example/a-320.mp3'],
      }),
    },
  );
  try {
    await oggFallback.store.connect('xiaomi:1');
    assert.deepEqual(
      oggFallback.calls.mp3.map((call) => call.quality),
      ['flac', '320'],
    );
    assert.equal(oggFallback.calls.connect[0][2].url, 'https://cdn.example/a-320.mp3');
    assert.equal(oggFallback.calls.connect[0][2].mime, 'audio/mpeg');
    assert.equal(oggFallback.playerStore.currentResolvedAudioQuality, '320');
  } finally {
    oggFallback.cleanup();
  }
});

test('output connect 仅在交接成功后回写预解析音质，失败或异常时不污染音质角标', async () => {
  const HASH = 'ABCDEF1234567890ABCDEF1234567890';
  const makeFixture = ({
    defaultAudioQuality = 'high',
    connectResult = { ok: true },
    connectError = null,
  } = {}) => {
    const calls = { mp3: [], connect: [] };
    const settings = reactive({ networkPlaybackEnabled: true, defaultAudioQuality });
    const playerStore = reactive({
      currentTrackSnapshot: {
        hash: HASH,
        albumId: 'a1',
        albumAudioId: '2002',
        duration: 200,
      },
      currentAudioQualityOverride: null,
      currentResolvedAudioQuality: null,
    });
    const api = {
      connect: async (...args) => {
        calls.connect.push(args);
        if (connectError) throw connectError;
        return connectResult;
      },
      getSession: async () => ({}),
    };
    const { useOutputStore } = compile(
      '../src/renderer/stores/output.ts',
      {
        vue,
        pinia: { defineStore: (_id, setup) => setup },
        './setting': { useSettingStore: () => settings },
        '../../shared/xiaomiCast': xiaomiShared,
        './listenTogether': { useListenTogetherStore: () => ({ joined: false }) },
        './player': { usePlayerStore: () => playerStore },
        '@/api/music': {
          getSongMp3Url: async (hash, quality, options) => {
            calls.mp3.push({ hash, quality, options });
            return {
              status: 1,
              url: [
                quality === 'flac'
                  ? `https://cdn.example/${hash}.flac`
                  : `https://cdn.example/${hash}-${quality}.mp3`,
              ],
            };
          },
        },
      },
      { window: { electron: { output: api } } },
    );
    const scope = effectScope(true);
    const store = scope.run(() => useOutputStore());
    store.targets.value = [
      { targetId: 'xiaomi:1', protocol: 'xiaomi', displayName: '卧室音箱', hardware: 'LX04' },
    ];
    return { store, calls, playerStore, cleanup: () => scope.stop() };
  };

  // 偏好高于 320（high）时同样先尝试 FLAC，成功后写入已解析音质。
  const success = makeFixture();
  try {
    assert.deepEqual(await success.store.connect('xiaomi:1'), { ok: true });
    assert.deepEqual(
      success.calls.mp3.map((call) => call.quality),
      ['flac'],
    );
    assert.equal(success.calls.connect[0][2].url, `https://cdn.example/${HASH}.flac`);
    assert.equal(success.calls.connect[0][2].mime, 'audio/flac');
    assert.equal(success.playerStore.currentResolvedAudioQuality, 'flac');
  } finally {
    success.cleanup();
  }

  // 交接返回 ok:false：预解析命中也不得提前写入音质角标。
  const refused = makeFixture({ connectResult: { ok: false, error: 'pin-invalid' } });
  try {
    const result = await refused.store.connect('xiaomi:1');
    assert.deepEqual(result, { ok: false, error: 'pin-invalid' });
    assert.equal(refused.calls.mp3.length, 1);
    assert.equal(refused.playerStore.currentResolvedAudioQuality, null);
    assert.match(refused.store.error.value, /密码或验证码不正确/);
  } finally {
    refused.cleanup();
  }

  // 交接抛错：同样不写入音质角标，并保留错误文案。
  const thrown = makeFixture({ connectError: new Error('socket closed') });
  try {
    const result = await thrown.store.connect('xiaomi:1');
    assert.deepEqual(result, { ok: false, error: 'socket closed' });
    assert.equal(thrown.playerStore.currentResolvedAudioQuality, null);
    assert.equal(thrown.store.error.value, 'socket closed');
  } finally {
    thrown.cleanup();
  }
});

test('audioManager 各音质设置入口在封顶期间阻止写入高于 320 的音质', async () => {
  const { createAudioManager } = compile('../src/renderer/stores/player/audio.ts', {
    './utils': {
      buildMediaState: () => ({}),
      clampNumber: (v, min, max) => Math.min(max, Math.max(min, v)),
      normalizeEffect: (v) => v || 'none',
      normalizeQuality: (v) => v,
    },
    '../../../shared/playback': { DEFAULT_PLAYER_VOLUME: 80 },
    '../../../shared/xiaomiCast': xiaomiShared,
    './stateMachine': { getPlaybackIsLoading: () => false },
  });
  let ceiling = '320';
  let refreshCount = 0;
  const settings = { defaultAudioQuality: 'flac', stemMixingEnabled: false };
  const state = {
    currentTrackId: 't1',
    currentAudioQualityOverride: null,
    currentResolvedAudioQuality: 'flac',
    currentResolvedSourceKind: 'catalog',
    pendingSettingRefresh: false,
    audioSourceRefreshRequestSeq: null,
    playbackRequestSeq: 1,
    volume: 50,
    lastNonZeroVolume: 50,
  };
  const manager = createAudioManager(
    state,
    {},
    async () => {
      refreshCount += 1;
    },
    settings,
    () => ceiling,
  );
  manager.setPreferredAudioQuality('flac');
  assert.equal(settings.defaultAudioQuality, '320');

  manager.setCurrentAudioQualityOverride('viper_atmos');
  assert.equal(state.currentAudioQualityOverride, '320');

  manager.preferCurrentTrackCatalogQuality('high');
  assert.equal(state.currentAudioQualityOverride, '320');

  manager.setPreferredAudioQuality('128');
  assert.equal(settings.defaultAudioQuality, '128');

  ceiling = null;
  manager.setPreferredAudioQuality('flac');
  assert.equal(settings.defaultAudioQuality, 'flac');
  assert.ok(refreshCount >= 2);
});
