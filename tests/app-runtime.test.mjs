import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

function load(file, mocks = {}, globals = {}) {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
    target: 'es2019',
    supported: { 'dynamic-import': false },
  }).code;
  new Function('require', 'module', 'exports', ...Object.keys(globals), code)(
    (name) => {
      assert.ok(name in mocks, name);
      return mocks[name];
    },
    module,
    module.exports,
    ...Object.values(globals),
  );
  return module.exports;
}
const { createAppLifetime } = load('../src/renderer/app/lifetime.ts');
// 启动流程用真实实现的曲目 ID 口径（与 src/shared/historyStats 一致，避免桩逻辑漂移）。
const { resolveSongId } = load('../src/shared/historyStats.ts');
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

function setup(
  t,
  {
    mini = false,
    hydration,
    desktopSync,
    autoPlay = false,
    historyEntries = [],
    historyHydrated = false,
  } = {},
) {
  const events = [],
    disposals = [],
    timers = new Map(),
    unmounts = [],
    trayPayloads = [],
    prunedTrackIds = [];
  let mount;
  const record = (name) => () => {
    events.push(name);
  };
  const subscribe = (name) => () => {
    events.push(name);
    return () => disposals.push(name);
  };
  const settings = Object.assign(
    { autoPlayOnLaunch: autoPlay, autoCheckUpdate: true },
    Object.fromEntries(
      [
        'ensureShortcutDefaults',
        'hydrateLogSettings',
        'syncTheme',
        'syncCloseBehavior',
        'syncRememberWindowSize',
        'syncTaskbarCoverPreview',
        'syncTaskbarProgress',
        'syncPreventSleep',
        'syncLogSettings',
      ].map((name) => [name, record(name)]),
    ),
  );
  const activePlayer = vue.reactive({
    currentTrackId: 'song',
    isPlaying: false,
    playMode: 'list',
    // 启动时会按历史裁剪续播记录，这里同时记录下传进去的曲目 id 集合。
    pruneResumeAgainstHistory: (trackIds) => {
      events.push('resume.prune');
      prunedTrackIds.push(trackIds);
    },
    dedupeAlbumAudiobookScopes: () => {},
    volume: 50,
    init: async () => {
      events.push('player.init');
      return false;
    },
    togglePlay: record('player.play'),
    setPlayMode() {},
    refreshOutputDevices() {},
  });
  // 登录态保持为同一个对象，便于用例在定时器触发前模拟退出登录
  const user = { isLoggedIn: true, fetchUserInfoOnce: record('user.fetch') };
  // 私人 FM 画像的调用记录：区分启动时的 KV 预读与 2s 定时器里的网络预热
  const fmProfile = { ensure: [], loadGarbage: [] };
  const mocks = {
    vue: {
      ...vue,
      onMounted: (fn) => {
        mount = fn;
      },
      onUnmounted: (fn) => unmounts.push(fn),
    },
    'vue-router': { useRouter: () => ({ isReady: async () => {}, push() {} }) },
    '@/stores/setting': { useSettingStore: () => settings },
    // 续播提示的配置写入口，本测试只验证启动流程，给最小桩。
    '@/utils/resumeHint': {
      RESUME_HINT_MAX_SECS: 60,
      RESUME_HINT_MIN_SECS: 3,
      setResumeHintConfig: () => {},
    },
    '@/stores/output': { useOutputStore: () => ({ bind: record('output.bind') }) },
    '@/stores/update': {
      useUpdateStore: () => ({
        init: record('update.init'),
        dispose: () => disposals.push('update'),
        check: record('update.check'),
      }),
    },
    '@/stores/playlist': {
      usePlaylistStore: () => ({
        hydratePlaybackStateFromStorage: record('queue.hydrate'),
        hydratePersonalFmPreferences: record('fm.hydrate'),
      }),
    },
    '@/stores/historyStore': {
      useHistoryStore: () => ({
        hydrate: record('history.hydrate'),
        // 启动时要按历史裁剪续播记录，默认给空历史。
        entries: historyEntries,
        hydrated: historyHydrated,
        playRecordVersion: 0,
      }),
    },
    '../../shared/historyStats': { resolveSongId },
    '@/stores/playlist/personalFmProfile': {
      ensurePersonalFmProfile: (accountId) => {
        fmProfile.ensure.push(accountId);
        return Promise.resolve(null);
      },
      loadPersonalFmProfile: async () => null,
      loadPersonalFmGarbage: (accountId) => {
        fmProfile.loadGarbage.push(accountId);
        return Promise.resolve([]);
      },
    },
    '@/utils/userSession': { resolveAccountId: () => '0' },
    '@/stores/user': { useUserStore: () => user },
    '@/stores/sqlitePersist': {
      waitForSqlitePersistHydration: async () => {
        events.push('hydrate');
        await hydration?.promise;
      },
    },
    '@/stores/player/utils': { normalizeQuality: (v) => v },
    '@/stores/pluginUpdates': { setupStartupPluginUpdateCheck: subscribe('plugin.updates') },
    '@/services/contentBlacklistIntegration': {
      registerContentBlacklistIntegration: subscribe('blacklist'),
    },
    '@/services/artistEffectAutoSwitch': {
      startArtistEffectAutoSwitch: () => subscribe('artist.auto.effect')(),
    },
    '@/utils/windowFrame': { installWindowFrame: subscribe('frame') },
    '@/theme/registry': { setOpenThemesHandler() {} },
    '@/composables/useSettingsDialog': { settingsDialogOpen: vue.ref(false) },
    './lifetime': { createAppLifetime },
    './useAppAppearance': {
      useAppAppearance: () => ({
        start: record('appearance.start'),
        apply: record('appearance.apply'),
        initWindowBackground: async () => {
          events.push('background');
        },
      }),
    },
    './useAppShare': {
      useAppShare: () => ({
        start: record('share.start'),
        scheduleClipboardShareCheck: record('clipboard.schedule'),
      }),
    },
    './useAppUserSession': { useAppUserSession() {} },
    '@/plugins/runtime': {
      onPluginRuntimeReloadRequested: subscribe('plugin.reload'),
      refreshPlugins: (options) =>
        events.push(options?.miniPlayer ? 'plugins.mini' : 'plugins.main'),
    },
    '@/stores/player': { usePlayerStore: () => activePlayer },
    '@/utils/shortcuts': { initShortcutSync: subscribe('shortcuts'), syncGlobalShortcuts() {} },
    '@/desktopLyric/sync': {
      initDesktopLyricSync: async () => {
        events.push('desktop.sync');
        if (desktopSync) await desktopSync.promise;
        return () => disposals.push('desktop.sync');
      },
    },
    '@/miniPlayer/sync': { initMiniPlayerSync: async () => subscribe('mini.sync')() },
    '@/nowPlaying/sync': { initNowPlayingSync: async () => subscribe('nowPlaying.sync')() },
    '@/tasks/taskBridges': { setupTaskBridges: subscribe('tasks') },
  };
  const window = {
    setTimeout: (fn, delay) => {
      const id = timers.size + 1;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    electron: {
      tray: {
        syncPlayback: (payload) => {
          events.push('tray.sync');
          trayPayloads.push(payload);
        },
        onSetPlayMode: subscribe('tray.mode'),
      },
      power: { onResume: subscribe('power.resume') },
    },
  };
  const { useAppRuntime } = load('../src/renderer/app/useAppRuntime.ts', mocks, { window });
  const scope = vue.effectScope();
  const player = scope.run(() => useAppRuntime(vue.ref(mini)));
  const stop = () => {
    scope.stop();
    unmounts.forEach((fn) => fn());
  };
  t.after(stop);
  return {
    mount: () => mount(),
    stop,
    player,
    activePlayer,
    user,
    fmProfile,
    events,
    disposals,
    timers,
    trayPayloads,
    prunedTrackIds,
  };
}

test('tray refreshes asynchronously completed metadata without a playback or track ID change', async (t) => {
  const f = setup(t);
  f.activePlayer.currentTrackSnapshot = {
    id: 'song',
    hash: 'hash',
    name: '未知歌曲',
    title: '未知歌曲',
    artist: '未知歌手',
  };
  f.activePlayer.isPlaying = true;
  await f.mount();
  await vue.nextTick();
  const before = f.trayPayloads.length;
  const metadata = deferred();
  const { createEmbeddedMetadataCompleter } = load(
    '../src/renderer/stores/player/embeddedMetadata.ts',
  );
  const complete = createEmbeddedMetadataCompleter({
    read: () => metadata.promise,
    lyrics: { fetchLyrics: async () => {} },
    current: () => ({ seq: 1, requestSeq: 1, song: f.activePlayer.currentTrackSnapshot }),
    captureSession: () => () => true,
    commit: (_previous, next) => {
      f.activePlayer.currentTrackSnapshot = next;
    },
    onError: (error) => {
      throw error;
    },
  });
  const completion = complete();
  metadata.resolve({ title: '标签歌名', artist: '标签歌手' });
  await completion;
  await vue.nextTick();
  assert.equal(f.activePlayer.currentTrackId, 'song');
  assert.equal(f.activePlayer.isPlaying, true);
  assert.equal(f.trayPayloads.length, before + 1);
  assert.equal(f.trayPayloads.at(-1).trackTitle, '标签歌名');
  assert.equal(f.trayPayloads.at(-1).trackArtist, '标签歌手');
});

test('tray follows display fields and clearing the snapshot without resending cover changes', async (t) => {
  const f = setup(t);
  f.activePlayer.currentTrackSnapshot = {
    title: '标题',
    artist: '',
    artists: [{ name: '歌手甲' }, { name: '歌手乙' }],
  };
  await f.mount();
  await vue.nextTick();
  assert.equal(f.trayPayloads.at(-1).trackTitle, '标题');
  assert.equal(f.trayPayloads.at(-1).trackArtist, '歌手甲 / 歌手乙');
  const before = f.trayPayloads.length;
  f.activePlayer.currentTrackSnapshot = {
    ...f.activePlayer.currentTrackSnapshot,
    coverUrl: 'updated-cover',
  };
  await vue.nextTick();
  assert.equal(f.trayPayloads.length, before);
  f.activePlayer.currentTrackSnapshot.artists = [{ name: '歌手丙' }];
  await vue.nextTick();
  assert.equal(f.trayPayloads.at(-1).trackArtist, '歌手丙');
  f.activePlayer.currentTrackSnapshot = null;
  await vue.nextTick();
  assert.equal(f.trayPayloads.at(-1).trackTitle, '');
  assert.equal(f.trayPayloads.at(-1).trackArtist, '');
});

test('main startup preserves hydration order and owns each auxiliary-window publisher once', async (t) => {
  const f = setup(t);
  await f.mount();
  assert.equal(f.player.value, f.activePlayer);
  for (const name of ['desktop.sync', 'mini.sync', 'nowPlaying.sync']) {
    assert.equal(f.events.filter((event) => event === name).length, 1);
  }
  assert.ok(f.events.indexOf('user.fetch') > f.events.indexOf('hydrate'));
  assert.ok(f.events.indexOf('player.init') > f.events.indexOf('queue.hydrate'));
  assert.ok(f.events.indexOf('artist.auto.effect') > f.events.indexOf('player.init'));
  assert.ok(f.events.indexOf('appearance.apply') > f.events.indexOf('player.init'));
  assert.ok(f.events.indexOf('plugins.main') > f.events.indexOf('plugin.updates'));
  f.stop();
  assert.equal(f.timers.size, 0);
  for (const name of [
    'frame',
    'desktop.sync',
    'mini.sync',
    'nowPlaying.sync',
    'tasks',
    'plugin.updates',
    'shortcuts',
    'tray.mode',
    'power.resume',
    'plugin.reload',
    'blacklist',
    'artist.auto.effect',
    'update',
  ]) {
    assert.equal(f.disposals.filter((event) => event === name).length, 1, name);
  }
});

test('按历史裁剪续播时同时认曲目 id 与历史身份，避免标识不一致误删进度', async (t) => {
  const f = setup(t, {
    historyHydrated: true,
    historyEntries: [
      {
        // 续播进度按 song.id 记，历史身份按 mixSongId 优先，两者在这类曲目上并不相等
        song: { id: '32080845', mixSongId: '54432036', title: '黄昏' },
        historyKey: '54432036:1',
        lastPlayedAt: 1,
        playCount: 1,
        listenedMs: 0,
        source: 0,
      },
    ],
  });
  await f.mount();
  const ids = f.prunedTrackIds[0] ?? [];
  assert.ok(ids.includes('32080845'), '要保留续播实际使用的曲目 id');
  assert.ok(ids.includes('54432036'), '也要认历史侧身份 mixSongId');
});

test('Mini route loads its plugins without initializing a second player or sync publishers', async (t) => {
  const f = setup(t, { mini: true });
  await f.mount();
  assert.deepEqual(f.events, ['output.bind', 'share.start', 'plugin.reload', 'plugins.mini']);
  assert.equal(f.player.value, null);
  f.stop();
  assert.deepEqual(f.disposals, ['plugin.reload']);
});

test('unmount during hydration prevents player startup and late bridge registration', async (t) => {
  const hydration = deferred();
  const f = setup(t, { hydration });
  const mounted = f.mount();
  for (let i = 0; i < 20 && !f.events.includes('hydrate'); i++) await new Promise(setImmediate);
  assert.ok(f.events.includes('hydrate'));
  f.stop();
  hydration.resolve();
  await mounted;
  assert.equal(f.events.includes('player.init'), false);
  assert.equal(f.events.includes('nowPlaying.sync'), false);
  assert.equal(f.events.includes('user.fetch'), false);
});

test('late lyric initializer is disposed after unmount and delayed autoplay is canceled', async (t) => {
  const desktopSync = deferred();
  const f = setup(t, { desktopSync, autoPlay: true });
  await f.mount();
  assert.deepEqual(
    [...f.timers.values()].map(({ delay }) => delay),
    [300, 4000, 2000],
  );
  f.stop();
  desktopSync.resolve();
  await new Promise(setImmediate);
  assert.equal(f.disposals.filter((name) => name === 'desktop.sync').length, 1);
  assert.equal(f.timers.size, 0);
  assert.equal(f.events.includes('player.play'), false);
});

test('FM profile warm-up is skipped when the user logs out before the timer fires', async (t) => {
  const f = setup(t);
  await f.mount();
  // 启动阶段只读一次 KV；拉歌单列表的预热在 2s 定时器里
  assert.deepEqual(f.fmProfile.ensure, []);
  assert.deepEqual(f.fmProfile.loadGarbage, ['0']);

  // 定时器触发前退出登录
  f.user.isLoggedIn = false;
  for (const timer of f.timers.values()) timer.fn();

  // 不能用未登录状态去拉歌单列表，并把画像写到匿名账号（"0"）的键下
  assert.deepEqual(f.fmProfile.ensure, []);
  assert.deepEqual(f.fmProfile.loadGarbage, ['0']);
});

test('FM profile warm-up runs after startup while the user stays logged in', async (t) => {
  const f = setup(t);
  await f.mount();
  [...f.timers.values()].find(({ delay }) => delay === 2000).fn();

  assert.deepEqual(f.fmProfile.ensure, ['0']);
  assert.deepEqual(f.fmProfile.loadGarbage, ['0', '0']);
});

test('cleanup continues after a disposer fails and remains idempotent', () => {
  const lifetime = createAppLifetime();
  let count = 0;
  lifetime.add(() => {
    throw Error('broken subscription');
  });
  lifetime.add(() => {
    count++;
  });
  assert.throws(lifetime.dispose, AggregateError);
  lifetime.dispose();
  assert.equal(count, 1);
  lifetime.add(() => {
    count++;
  });
  assert.equal(count, 2);
});
