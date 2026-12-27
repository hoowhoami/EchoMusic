import { userSessionWatch } from './helpers/user-session.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const { parse, compileScript, compileTemplate } = createRequire(import.meta.url)(
  'vue/compiler-sfc',
);
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { descriptor } = parse(read('../src/renderer/views/History.vue'));
const code = transformSync(compileScript(descriptor, { id: 'history-metadata' }).content, {
  loader: 'ts',
  format: 'cjs',
}).code;
const sessionModule = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(read('../src/renderer/utils/userSession.ts'), {
    loader: 'ts',
    format: 'cjs',
  }).code,
)(sessionModule, sessionModule.exports);
// 统计快照计算为无外部依赖的纯函数模块，注入真实实现以响应页面 setup 的依赖。
const historyStatsModule = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(read('../src/shared/historyStats.ts'), { loader: 'ts', format: 'cjs' }).code,
)(historyStatsModule, historyStatsModule.exports);
// 合并历史纯函数：视图的 songs 计算依赖它
const cloudHistoryModule = { exports: {} };
new Function(
  'require',
  'module',
  'exports',
  transformSync(read('../src/renderer/utils/cloudHistory.ts'), { loader: 'ts', format: 'cjs' })
    .code,
)(
  (name) => {
    assert.equal(name, '../../shared/historyStats');
    return historyStatsModule.exports;
  },
  cloudHistoryModule,
  cloudHistoryModule.exports,
);

function fixture(t) {
  const callbacks = [],
    hooks = {};
  let hydrations = 0;
  let clears = 0;
  const selectCalls = [];
  const playCalls = [];
  const route = vue.reactive({ name: 'history' });
  const user = vue.reactive({
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: 1, token: 'one' },
  });
  const history = vue.reactive({
    entries: [],
    playRecordVersion: 0,
    loadState: 'ready',
    clear: () => {
      clears++;
      history.entries = [];
    },
    hydrate: async () => {
      hydrations++;
    },
    completeMetadata: async (isCurrent) => {
      callbacks.push(isCurrent);
    },
    removeStoredEntries: async () => ({ ok: true }),
  });
  const onlineCalls = [];
  const online = vue.reactive({
    cloud: {
      active: false,
      loading: false,
      loaded: true,
      hasMore: false,
      errorMessage: '',
      summary: {},
      records: [],
    },
    week: {
      active: false,
      loading: false,
      loaded: false,
      errorMessage: '',
      summary: {},
      items: [],
    },
    all: { active: false, loading: false, loaded: false, errorMessage: '', summary: {}, items: [] },
    isAuthenticated: () => true,
    setCloudActive(active) {
      onlineCalls.push(['cloudActive', active]);
      online.cloud.active = active;
    },
    refreshCloud() {
      onlineCalls.push(['cloudRefresh']);
    },
    retryCloud() {
      onlineCalls.push(['cloudRetry']);
    },
    loadMoreCloud() {},
    removeAcknowledgedCloud() {},
    setRankActive(kind, active) {
      onlineCalls.push(['rankActive', kind, active]);
      (kind === 0 ? online.week : online.all).active = active;
    },
    refreshRank(kind) {
      onlineCalls.push(['rankRefresh', kind]);
    },
    retryRank(kind) {
      onlineCalls.push(['rankRetry', kind]);
    },
    resetAll() {},
  });
  const recentCalls = [];
  const recent = vue.reactive({
    deleting: false,
    errorMessage: '',
    retryAvailable: false,
    removedVersion: 0,
    removeMany: async (ids) => {
      recentCalls.push(['removeMany', [...ids]]);
    },
    retryDeletion: async () => {
      recentCalls.push(['retryDeletion']);
    },
  });
  const dependencies = {
    '../../shared/historyStats': historyStatsModule.exports,
    '@/utils/cloudHistory': cloudHistoryModule.exports,
    '@/stores/historyOnlineStore': { useHistoryOnlineStore: () => online },
    '@/stores/historyRecentStore': { useHistoryRecentStore: () => recent },
    vue: {
      ...vue,
      ...Object.fromEntries(
        ['onMounted', 'onUnmounted', 'onActivated', 'onDeactivated'].map((name) => [
          name,
          (fn) => (hooks[name] ??= []).push(fn),
        ]),
      ),
    },
    'vue-router': { useRoute: () => route },
    // 列表页多了「双击 tab 回顶」，测试里不需要真实的滚动容器。
    '@/composables/useTabDoubleClickTop': {
      useTabDoubleClickTop: () => ({ onTabPointerDown() {}, onTabDoubleClick() {} }),
    },
    // 历史页读续播记录，这里只给一个空记录源。
    '@/stores/player/resume': {
      // 归属过滤：真实实现会静音刚删掉的续播卡，这里给等价的最小实现。
      activeResumeClaim: (state, fromQueues) => state?.resumeClaim ?? fromQueues ?? null,
      RESUME_SCOPE_LABEL: {
        audiobook: '有声',
        album: '专辑',
        artist: '歌手',
        playlist: '歌单',
      },
      resumeRecordForScope: () => undefined,
      resumeRecordOfTrack: () => undefined,
      resumeTrackRecords: () => [],
    },

    '@/stores/historyStore': { useHistoryStore: () => history },
    '@/stores/user': { useUserStore: () => user },
    ...Object.fromEntries(
      ['playlist', 'player', 'setting', 'theme', 'toast'].map((name) => [
        `@/stores/${name}`,
        { [`use${name[0].toUpperCase()}${name.slice(1)}Store`]: () => ({}) },
      ]),
    ),
    '@/utils/watchUserSession': userSessionWatch,
    '@/utils/userSession': sessionModule.exports,
    '@/utils/cover': { createThemedIconCoverUrl: () => '' },
    '@/components/music/songContextMenuExtensions': {
      registerSongContextMenuExtension: () => () => {},
    },
    '@/utils/playback': {
      replaceQueueAndPlay: async (...args) => {
        playCalls.push(args);
      },
    },
    '@/utils/songList': { sortSongs: (songs) => songs, filterSongsByQuery: (songs) => songs },
    '@/utils/share': {},
    '@/utils/historyStatsShare': {},
    '@/composables/useHistoryStatsShare': {
      createHistoryStatsShare: () => ({
        sharingStats: vue.ref(false),
        handleShareStats: async () => {},
      }),
    },
    '@/composables/useStickyTabsLayout': { useStickyTabsLayout: () => ({}) },
    '@/composables/useRouteTabs': {
      useRouteTabs: () => ({
        state: { tab: vue.ref('songs'), period: vue.ref('week') },
        select: async (patch) => {
          selectCalls.push(patch);
        },
      }),
    },
    '@/icons': {},
    '@/stores/toast': { useToastStore: () => ({ success() {} }) },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (name) => {
      if (name.endsWith('.vue')) return {};
      assert.ok(name in dependencies, `Unexpected import ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  const scope = vue.effectScope();
  const view = scope.run(() => module.exports.default.setup({}, { expose() {} }));
  let stopped = false;
  const invoke = (name) => (hooks[name] ?? []).forEach((fn) => fn());
  const stop = () => {
    if (stopped) return;
    stopped = true;
    invoke('onUnmounted');
    scope.stop();
  };
  t.after(stop);
  return {
    callbacks,
    route,
    user,
    history,
    online,
    recent,
    onlineCalls,
    recentCalls,
    selectCalls,
    playCalls,
    view,
    invoke,
    stop,
    clears: () => clears,
    hydrations: () => hydrations,
  };
}

const addHistory = (f) => {
  f.history.entries = [
    {
      song: { id: '1', name: '歌曲', artist: '歌手' },
      historyKey: '1:9',
      lastPlayedAt: 9,
      playCount: 1,
    },
  ];
};

test('single removal confirms in dialog and goes through merged removal store', async (t) => {
  const f = fixture(t);
  addHistory(f);
  f.view.openSingleRemove({ id: '1', mixSongId: 1 });
  assert.equal(f.view.showSingleRemoveDialog.value, true);
  assert.match(f.view.singleRemoveDescription.value, /云端/);
  await f.view.confirmSingleRemove();
  assert.deepEqual(f.recentCalls, [['removeMany', ['catalog:1']]]);
});

test('single removal failure shows error in dialog and retries the pending batch', async (t) => {
  const f = fixture(t);
  addHistory(f);
  f.view.openSingleRemove({ id: '1', mixSongId: 1 });
  f.recent.errorMessage = '删除被拒绝';
  f.recent.retryAvailable = true;
  await f.view.confirmSingleRemove();
  assert.equal(f.view.singleRemoveDescription.value, '删除被拒绝');
  await f.view.confirmSingleRemove();
  assert.deepEqual(f.recentCalls, [['removeMany', ['catalog:1']], ['retryDeletion']]);
});

test('single removal copy only mentions cloud when cloud sync will actually happen', async (t) => {
  const f = fixture(t);
  addHistory(f);
  f.online.isAuthenticated = () => false;
  f.view.openSingleRemove({ id: '1', mixSongId: 1 });
  assert.match(f.view.singleRemoveDescription.value, /本机/);
  assert.doesNotMatch(f.view.singleRemoveDescription.value, /云端/);

  f.online.isAuthenticated = () => true;
  f.view.openSingleRemove({ id: 'local:track' });
  assert.match(f.view.singleRemoveDescription.value, /本机/);
  assert.doesNotMatch(f.view.singleRemoveDescription.value, /云端/);

  f.view.openSingleRemove({ id: '1', mixSongId: 1 });
  assert.match(f.view.singleRemoveDescription.value, /云端/);
});

test('stats play locates entry by historyKey instead of colliding resolveSongId', async (t) => {
  const f = fixture(t);
  // 私有源条目排在前面，与曲库条目 resolveSongId 相同但 historyKey 不同。
  const privateSong = {
    id: 'priv-1',
    mixSongId: 123,
    name: '私有源同号曲',
    artist: '歌手A',
    pluginSource: 'demo-plugin',
  };
  const catalogSong = { id: 'cat-1', mixSongId: 123, name: '曲库同号曲', artist: '歌手B' };
  f.history.entries = [
    {
      song: privateSong,
      historyKey: 'priv-key:200',
      lastPlayedAt: 200,
      playCount: 5,
    },
    {
      song: catalogSong,
      historyKey: 'catalog-key:100',
      lastPlayedAt: 100,
      playCount: 2,
    },
  ];

  const stats = historyStatsModule.exports.buildHistoryStats(f.history.entries);
  const catalogTile = stats.topSongs.find((item) => item.title === '曲库同号曲');
  assert.ok(catalogTile, '统计 Top 歌曲包含曲库条目');

  await f.view.playStatSong(catalogTile.key);
  assert.equal(f.playCalls.length, 1);
  assert.equal(f.playCalls[0][2].length, 1);
  assert.equal(f.playCalls[0][2][0].name, '曲库同号曲');
  assert.equal(f.playCalls[0][2][0].id, 'cat-1', '播放的是曲库条目而不是同号的私有源条目');

  await f.view.playStatSong('missing-key');
  assert.equal(f.playCalls.length, 1, '找不到对应 historyKey 时不触发播放');
});

test('stats overview and rankings emit historyKey (song.key) on play', () => {
  const loadSfc = (componentName, imports) => {
    const filePath = `../src/renderer/components/history/stats/${componentName}`;
    const filename = `src/renderer/components/history/stats/${componentName}`;
    const { descriptor } = parse(read(filePath), { filename });
    const script = compileScript(descriptor, { id: 'stats-play-key' });
    const compiledTemplate = compileTemplate({
      source: descriptor.template.content,
      filename,
      id: 'stats-play-key',
      compilerOptions: { bindingMetadata: script.bindings },
    });
    assert.deepEqual(compiledTemplate.errors, []);
    const run = (source, requireFn) => {
      const mod = { exports: {} };
      new Function(
        'require',
        'module',
        'exports',
        transformSync(source, { loader: 'ts', format: 'cjs' }).code,
      )(requireFn, mod, mod.exports);
      return mod.exports;
    };
    const requireFn = (id) => {
      if (id.endsWith('.css')) return {};
      assert.ok(id in imports, `Unexpected import ${id} in ${componentName}`);
      return imports[id];
    };
    return {
      setupExports: run(script.content, requireFn).default.setup,
      render: run(compiledTemplate.code, requireFn).render,
    };
  };

  // Rankings：handlePlay 直接 emit song.key
  const rankingsEmitted = [];
  const rankingsSfc = loadSfc('HistoryStatsRankings.vue', {
    vue,
    '@iconify/vue': { Icon: {} },
    '@/components/ui/Cover.vue': { default: {} },
    '@/icons': { iconPlay: {} },
    './HistoryStatsPanel.vue': { default: {} },
    './useContainerWidth': { useContainerWidth: () => vue.ref(600) },
  });
  const rankingsCtx = rankingsSfc.setupExports(
    { stats: { topSongs: [] }, interactive: true },
    { expose() {}, emit: (event, value) => rankingsEmitted.push([event, value]) },
  );
  rankingsCtx.handlePlay({ key: 'catalog-key:100', id: '123', title: '曲库同号曲' });
  assert.deepEqual(rankingsEmitted, [['play', 'catalog-key:100']]);

  // Overview：hero「再听一次」按钮 emit favorite.key
  const overviewEmitted = [];
  const overviewSfc = loadSfc('HistoryStatsOverview.vue', {
    vue,
    '@iconify/vue': { Icon: {} },
    '@/stores/theme': { useThemeStore: () => ({ isDark: false }) },
    '@/components/ui/RollingNumber.vue': { default: {} },
    '@/components/ui/Cover.vue': { default: {} },
    '@/components/ui/Button.vue': { default: {} },
    '@/icons': { iconPlay: {}, iconRepeat: {} },
    './useContainerWidth': { useContainerWidth: () => vue.ref(1200) },
  });
  const overviewProps = {
    stats: {
      totalSongs: 1,
      totalPlaysLabel: '2',
      dateRangeLabel: '',
      topAlbum: { name: '专辑', cover: '', songs: 1, plays: 1 },
      statCards: [],
      topSongs: [
        { key: 'catalog-key:100', id: '123', title: '曲库同号曲', artist: '歌手B', plays: 2 },
      ],
    },
    interactive: true,
  };
  const overviewCtx = overviewSfc.setupExports(overviewProps, {
    expose() {},
    emit: (event, value) => overviewEmitted.push([event, value]),
  });
  const overviewBindings = vue.proxyRefs({ ...overviewProps, ...overviewCtx });
  const tree = overviewSfc.render(overviewBindings, [], overviewBindings, overviewBindings, {}, {});
  const findHeroButton = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findHeroButton(item);
        if (found) return found;
      }
      return null;
    }
    if (!node || typeof node !== 'object') return null;
    if (node.props?.class === 'hero-play') return node;
    const children = node.children;
    return (
      findHeroButton(children) ??
      (typeof children?.default === 'function' ? findHeroButton(children.default()) : null)
    );
  };
  const heroButton = findHeroButton(tree);
  assert.ok(heroButton, '渲染出 hero 再听一次按钮');
  heroButton.props.onClick();
  assert.deepEqual(overviewEmitted, [['play', 'catalog-key:100']]);
});

test('rank period filter updates route query and toggles week/all sources', async (t) => {
  const f = fixture(t);
  f.view.activeTab.value = 'rank';
  await vue.nextTick();
  assert.ok(
    f.onlineCalls.some((call) => call[0] === 'rankActive' && call[1] === 0 && call[2] === true),
  );
  f.view.handlePeriodChange('all');
  assert.deepEqual(f.selectCalls, [{ period: 'all' }]);
  f.view.rankPeriod.value = 'all';
  await vue.nextTick();
  assert.ok(
    f.onlineCalls.some((call) => call[0] === 'rankActive' && call[1] === 1 && call[2] === true),
  );
  assert.equal(f.view.activePlayableCount.value, 0);
});

test('history page merges local and cloud records sorted by latest play time and maps rank songs', async (t) => {
  const f = fixture(t);
  addHistory(f);
  f.online.cloud.records = [
    {
      id: '2',
      song: {
        id: '2',
        mixSongId: 2,
        title: '云端歌曲',
        artist: '歌手',
        duration: 200,
        coverUrl: '',
      },
      playedAt: 100,
      sequence: 1,
    },
  ];
  await vue.nextTick();
  assert.deepEqual(
    f.view.songs.value.map((song) => song.id),
    ['2', '1'],
  );
  assert.equal(f.view.songs.value[0].historyKey, 'cloud:2');

  f.view.activeTab.value = 'rank';
  f.online.week.items = [
    {
      id: '50001',
      song: {
        id: '50001',
        mixSongId: 50001,
        title: '排行歌曲',
        artist: '歌手',
        duration: 200,
        coverUrl: '',
      },
      listenCount: 18,
    },
  ];
  f.online.week.summary = { listen_total: 1077 };
  await vue.nextTick();
  assert.equal(f.view.rankSongsAll.value[0].listenCount, 18);
  assert.match(f.view.headerDescription.value, /云端累计听歌 1077 次/);
});

test('history page requests completion when local rows load without recording another play', async (t) => {
  const f = fixture(t);
  f.invoke('onMounted');
  assert.equal(f.hydrations(), 1);
  f.history.entries = [
    { song: { id: '1', coverUrl: 'cover' }, historyKey: '1:9', lastPlayedAt: 9, playCount: 3 },
  ];
  await vue.nextTick();
  assert.equal(f.callbacks.length, 2);
  assert.equal(f.callbacks[0](), false);
  assert.equal(f.callbacks[1](), true);
  assert.equal(f.view.songs.value[0].coverUrl, 'cover');
  assert.equal(f.view.songs.value[0].playCount, 3);
  assert.equal(f.history.playRecordVersion, 0);
});

for (const kind of ['route', 'deactivate', 'unmount', 'token', 'revision', 'logout']) {
  test(`history page drops old completion scope after ${kind}`, async (t) => {
    const f = fixture(t),
      old = f.callbacks[0];
    if (kind === 'route') f.route.name = 'cloud';
    if (kind === 'deactivate') f.invoke('onDeactivated');
    if (kind === 'unmount') f.stop();
    if (kind === 'token') f.user.info.token = 'two';
    if (kind === 'revision') f.user.accountRevision++;
    if (kind === 'logout') f.user.isLoggedIn = false;
    assert.equal(old(), false, 'scope must be invalid even before the next Vue flush');
    await vue.nextTick();
    if (['route', 'deactivate', 'unmount'].includes(kind)) assert.equal(f.callbacks.length, 1);
    if (kind === 'deactivate') {
      f.invoke('onActivated');
      await vue.nextTick();
      assert.equal(f.callbacks.length, 2);
      assert.equal(f.callbacks[1](), true);
      assert.equal(old(), false);
    }
  });
}
