import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import {
  isMarketplaceVersionGreater,
  isSameMarketplacePublisher,
  mergeMarketplaceOffers,
} from '../src/main/plugins/marketplaceCatalog.ts';
import { resolveMarketplacePluginForSource } from '../src/shared/pluginSource.ts';
import {
  fillPluginTemplateUrl,
  getPluginCompatibilityFailureLabel,
  isPluginArchSupported,
  isPluginDistributionActive,
} from '../src/shared/plugins.ts';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const compile = (source) =>
  transformSync(source.replaceAll('export const ', 'const '), { loader: 'ts' }).code;
const policy = compile(read('../src/main/plugins/marketplaceCache.ts'));
const shouldRefreshMarketplace = new Function(`${policy}; return shouldRefreshMarketplace;`)();
const source = read('../src/main/plugins/index.ts');
const slice = (start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return compile(source.slice(from, to));
};
const listCode = slice('const marketplaceRefreshes =', 'const downloadMarketplacePackage =');
const fallbackCode = slice(
  'const fetchMarketplaceSourceCatalog =',
  'const hydrateMarketplacePlugins =',
);
const textCode = slice('const fetchMarketplaceText =', 'const fetchMarketplaceIndex =');
const create = (code, name, deps) =>
  new Function(...Object.keys(deps), `${code}; return ${name};`)(...Object.values(deps));
const now = Date.now();
const sources = [{ id: 'official', enabled: true, lastFetchedAt: now, lastError: '' }];

test('catalog expires after five minutes; failures retry after one minute', () => {
  assert.equal(shouldRefreshMarketplace(now, sources, false, now + 299_999), false);
  assert.equal(shouldRefreshMarketplace(now, sources, false, now + 300_000), true);
  const failed = [{ ...sources[0], lastError: 'offline' }];
  assert.equal(shouldRefreshMarketplace(now, failed, false, now + 59_999), false);
  assert.equal(shouldRefreshMarketplace(now, failed, false, now + 60_000), true);
  assert.equal(shouldRefreshMarketplace(now, sources, true, now), true);
  assert.equal(shouldRefreshMarketplace(0, sources, false, now), true);
  assert.equal(shouldRefreshMarketplace(now + 100, sources, false, now), true);
  assert.equal(shouldRefreshMarketplace(0, [], true, now), false);
});

function setup(fetchedAt = now) {
  let cache = { fetchedAt, plugins: [{ id: 'old' }] };
  const calls = [];
  const hydrations = [];
  let finish;
  const list = create(listCode, 'listPluginMarketplace', {
    getSavedMarketplaceSources: () => sources,
    getMarketplaceCache: () => cache,
    shouldRefreshMarketplace,
    hydrateMarketplacePlugins: async (...args) => {
      hydrations.push(args);
      return args[0];
    },
    refreshMarketplaceCatalog: (...args) => {
      calls.push(args);
      return new Promise((resolve) => {
        finish = () => {
          cache = { fetchedAt: Date.now(), plugins: [{ id: 'new' }] };
          resolve({ sources, cache });
        };
      });
    },
  });
  return { list, calls, hydrations, finish: () => finish() };
}

test('cached-only reads return stale content without waiting for network', async () => {
  const t = setup(1);
  assert.equal((await t.list({ cachedOnly: true })).plugins[0].id, 'old');
  assert.equal(t.calls.length, 0);
});

test('fresh catalog is reused; explicit refresh bypasses it', async () => {
  const t = setup();
  await t.list();
  assert.equal(t.calls.length, 0);
  assert.equal(t.hydrations.at(-1)[4], false);
  const pending = t.list({ refresh: true });
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0][3], true);
  t.finish();
  assert.equal((await pending).plugins[0].id, 'new');
  assert.equal(t.hydrations.at(-1)[4], true);
});

test('hydration forwards manual statistics refresh and preserves cached-only priority', async () => {
  const hydrate = create(
    slice('const hydrateMarketplacePlugins =', 'const refreshMarketplaceCatalog ='),
    'hydrateMarketplacePlugins',
    {
      listPlugins: () => ({ plugins: [] }),
      fetchMarketplacePluginStats: async (plugins, cachedOnly, refresh) => {
        assert.deepEqual(plugins, []);
        assert.equal(cachedOnly, true);
        assert.equal(refresh, true);
        return new Map();
      },
      // 空目录不会触达每源条目计算，只需合并入口返回原列表
      mergeMarketplaceOffers: (offers) => offers,
      isSameMarketplacePublisher: () => false,
      applyGithubProxyUrl: (url) => url,
      getEchoMusicCompatibility: () => ({ compatible: true }),
      resolveMarketplaceDistribution: () => null,
      getEmptyMarketplaceStats: () => ({}),
      getMarketplaceStatsKey: (sourceId, pluginId) => `${sourceId}:${pluginId}`,
      isMarketplaceUpdateAvailable: () => false,
    },
  );
  await hydrate([], [], undefined, true, true);
});

test('hydration merges cross-source IDs and only marks updates from the installed publisher', async () => {
  const hydrate = create(
    slice('const hydrateMarketplacePlugins =', 'const refreshMarketplaceCatalog ='),
    'hydrateMarketplacePlugins',
    {
      listPlugins: () => ({
        plugins: [
          {
            id: 'demo',
            version: '1.0.0',
            installSource: {
              kind: 'marketplace',
              id: 'official',
              name: '官方源',
              url: 'https://github.com/hoowhoami/EchoMusicPlugins',
              origin: 'https://github.com/author/demo',
            },
          },
        ],
      }),
      fetchMarketplacePluginStats: async (plugins) =>
        new Map(
          plugins.map((plugin) => [
            `${plugin.sourceId}:${plugin.id}`,
            {
              installCount: 0,
              updateCount: 0,
              failureCount: 0,
              score: plugin.sourceId === 'mirror' ? 10 : 1,
              lastInstalledAt: '',
              lastUpdatedAt: '',
            },
          ]),
        ),
      mergeMarketplaceOffers,
      isSameMarketplacePublisher,
      isMarketplaceVersionGreater,
      isMarketplaceUpdateAvailable: (compatibility, candidate, installed) =>
        compatibility.compatible && isMarketplaceVersionGreater(candidate, installed),
      applyGithubProxyUrl: (url) => url,
      getEchoMusicCompatibility: () => ({ compatible: true }),
      resolveMarketplaceDistribution: () => null,
      getEmptyMarketplaceStats: () => ({
        installCount: 0,
        updateCount: 0,
        failureCount: 0,
        score: 0,
        lastInstalledAt: '',
        lastUpdatedAt: '',
      }),
      getMarketplaceStatsKey: (sourceId, pluginId) => `${sourceId}:${pluginId}`,
    },
  );
  const sources = [
    {
      id: 'mirror',
      name: '镜像源',
      url: 'https://github.com/mirror/catalog',
      enabled: true,
      official: false,
    },
    {
      id: 'official',
      name: '官方源',
      url: 'https://github.com/hoowhoami/EchoMusicPlugins',
      enabled: true,
      official: true,
    },
  ];
  const base = {
    name: 'demo',
    description: '',
    author: 'author',
    icon: '',
    iconUrl: '',
    tags: [],
    homepage: '',
    downloadUrl: '',
    packagePath: '',
    checksum: '',
    manifest: { id: 'demo', name: 'demo', version: '2.0.0' },
  };
  const plugins = [
    {
      ...base,
      id: 'demo',
      version: '2.0.0',
      repo: 'https://github.com/author/demo',
      sourceId: 'mirror',
      sourceName: '镜像源',
      sourceUrl: 'https://github.com/mirror/catalog',
    },
    {
      ...base,
      id: 'demo',
      version: '3.0.0',
      repo: 'https://github.com/other/demo',
      sourceId: 'official',
      sourceName: '官方源',
      sourceUrl: 'https://github.com/hoowhoami/EchoMusicPlugins',
    },
  ];
  const rows = await hydrate(plugins, sources, undefined, false, true);
  assert.equal(rows.length, 1);
  const [row] = rows;
  // 已安装来源为 author/demo：即使官方源优先级更高且有 3.0.0，主发布仍沿原来源
  assert.equal(row.sourceId, 'mirror');
  assert.equal(row.version, '2.0.0');
  assert.equal(row.updateAvailable, true);
  assert.equal(row.sourceConflict, true);
  assert.deepEqual(row.catalogSourceIds, ['official', 'mirror']);
  assert.equal(row.catalogOffers.length, 2);
  const officialOffer = row.catalogOffers.find((offer) => offer.sourceId === 'official');
  // 其它发布仓库的更高版本不视为可更新，但允许覆盖安装切换来源
  assert.equal(officialOffer.updateAvailable, false);
  assert.equal(officialOffer.replacementAvailable, true);
});

test('expired catalog auto-refreshes and simultaneous calls share the request', async () => {
  const t = setup(1);
  const first = t.list();
  const second = t.list();
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0][3], true);
  t.finish();
  const results = await Promise.all([first, second]);
  assert.ok(results.every((result) => result.plugins[0].id === 'new'));
  await t.list();
  assert.equal(t.calls.length, 1);
});

test('source fetch failure preserves previous plugins and successful timestamp', async () => {
  const fetchCatalog = create(fallbackCode, 'fetchMarketplaceSourceCatalog', {
    fetchMarketplaceIndex: async () => {
      throw new Error('offline');
    },
    classifyNetworkError: () => ({
      category: 'offline',
      categoryLabel: '网络未连接',
      title: 'offline',
      hint: '',
      rawMessage: 'offline',
      failedAt: now,
    }),
  });
  const previous = [
    { id: 'old', sourceId: 'official' },
    { id: 'other', sourceId: 'other' },
  ];
  const result = await fetchCatalog(sources[0], undefined, previous, true);
  assert.equal(result.source.lastFetchedAt, now);
  assert.equal(result.source.lastError, 'offline');
  assert.deepEqual(
    result.plugins.map((plugin) => plugin.id),
    ['old'],
  );
});

test('index and manifest requests bypass caches on accelerator and direct fallback', async () => {
  const requests = [];
  const fetchText = create(textCode, 'fetchMarketplaceText', {
    appendUrlCacheKey: (url, key) => `${url}?v=${key}`,
    applyGithubProxyUrl: (url) => `https://proxy.test/${url}`,
    fetchWithTimeout: async (url, options) => {
      requests.push({ url, options });
      if (url.startsWith('https://proxy.test/')) throw new Error('proxy down');
      return { ok: true, text: async () => '{}' };
    },
    PLUGIN_MARKETPLACE_FETCH_TIMEOUT_MS: 100,
    runGithubAcceleratorFallback: async ({ accelerated, github }) => {
      try {
        return await accelerated();
      } catch {
        return github();
      }
    },
    log: { warn() {} },
  });
  for (const file of ['echo-plugins.json', 'manifest.json']) {
    await fetchText(`https://raw.githubusercontent.com/test/main/${file}`, 'proxy', true);
  }
  assert.equal(requests.length, 4);
  assert.ok(
    requests.every(
      ({ url, options }) =>
        url.includes('?v=cb-') && options.headers['Cache-Control'] === 'no-cache',
    ),
  );
});

const rendererSource = read('../src/renderer/views/plugins/usePluginMarketplace.ts');
const rendererCode = compile(
  rendererSource.slice(rendererSource.indexOf('export const getMarketplacePluginKey')),
);
function setupView() {
  const calls = [];
  const events = new Map();
  const mounts = [];
  const unmounts = [];
  const watchers = [];
  const pending = [];
  const document = {
    visibilityState: 'visible',
    addEventListener: (name, handler) => events.set(name, handler),
    removeEventListener: (name) => events.delete(name),
  };
  const window = {
    ...document,
    electron: {
      plugins: {
        marketplace: {
          list: (options) => {
            calls.push(options);
            if (options.cachedOnly)
              return Promise.resolve({ plugins: [{ id: 'old' }], sources: [], fetchedAt: 1 });
            return new Promise((resolve) => pending.push(resolve));
          },
        },
      },
    },
  };
  const route = { name: 'plugin-management', query: {}, fullPath: '/plugins' };
  const activeView = { value: 'marketplace' };
  const catalog = { value: [] };
  const use = create(rendererCode, 'usePluginMarketplace', {
    getMarketplaceRevision: () => 0,
    marketplacePlugins: catalog,
    acceptMarketplaceCatalog: (plugins) => {
      catalog.value = plugins;
    },
    busyMarketplacePluginKeys: { value: new Set() },
    isUpdatingAllMarketplace: { value: false },
    updateAllProgress: { value: 0 },
    updateAllTotal: { value: 0 },
    ref: (value) => ({ value }),
    computed: (get) => ({
      get value() {
        return get();
      },
    }),
    onMounted: (fn) => mounts.push(fn),
    onUnmounted: (fn) => unmounts.push(fn),
    watch: (_get, fn) => watchers.push(fn),
    useToastStore: () => ({
      warning() {
        assert.fail('automatic checks should be quiet');
      },
      actionCompleted() {},
    }),
    useSettingStore: () => ({}),
    resolveMarketplacePluginForSource,
    getPluginCompatibilityFailureLabel,
    window,
    document,
    navigator: { onLine: true },
    setInterval: (fn, interval) => {
      assert.equal(interval, 5 * 60_000);
      events.set('interval', fn);
      return 1;
    },
    clearInterval: () => events.delete('interval'),
  });
  const view = use({ route, activeView, isActive: { value: true } });
  return { view, calls, events, mounts, unmounts, pending, route, document, activeView, watchers };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('page shows cached list before background response and rechecks when reopened', async () => {
  const t = setupView();
  t.view.switchView('marketplace');
  await settle();
  assert.equal(t.view.marketplacePlugins.value[0].id, 'old');
  assert.equal(t.view.isMarketplaceLoading.value, false);
  assert.deepEqual(
    t.calls.map((call) => !!call.cachedOnly),
    [true, false],
  );
  t.pending.shift()({ ok: true, plugins: [{ id: 'new' }], sources: [], fetchedAt: now });
  await settle();
  assert.equal(t.view.marketplacePlugins.value[0].id, 'new');
  t.view.switchView('marketplace');
  assert.equal(t.calls.length, 3);
  t.pending.shift()({ ok: true, plugins: [{ id: 'new' }], sources: [], fetchedAt: now });
  await settle();
});

test('source filter picks that source offer and keeps aggregated conflict metadata', () => {
  const t = setupView();
  const makeEntry = (extra) => ({
    id: 'demo',
    name: 'Demo',
    version: '1.0.0',
    description: '',
    author: 'author',
    tags: [],
    installed: false,
    installedVersion: '',
    updateAvailable: false,
    replacementAvailable: false,
    compatibility: { compatible: true },
    stats: {},
    ...extra,
  });
  const main = makeEntry({
    sourceId: 'official',
    sourceName: '官方源',
    sourceUrl: 'https://github.com/official/catalog',
    catalogSourceIds: ['official', 'mirror'],
    catalogSourceNames: ['官方源', '镜像源'],
    sourceConflict: true,
    sourceConflictMessage: '冲突提示',
    catalogOffers: [
      makeEntry({
        sourceId: 'official',
        sourceName: '官方源',
        sourceUrl: 'https://github.com/official/catalog',
      }),
      makeEntry({
        sourceId: 'mirror',
        sourceName: '镜像源',
        sourceUrl: 'https://github.com/mirror/catalog',
        version: '2.0.0',
        installed: true,
        installedVersion: '1.0.0',
        updateAvailable: true,
      }),
    ],
  });
  t.view.marketplacePlugins.value = [main];
  assert.equal(t.view.filteredMarketplacePlugins.value.length, 1);
  assert.equal(t.view.filteredMarketplacePlugins.value[0].sourceId, 'official');

  t.view.marketplaceSourceFilter.value = 'mirror';
  const filtered = t.view.filteredMarketplacePlugins.value;
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].sourceId, 'mirror');
  assert.equal(filtered[0].version, '2.0.0');
  assert.equal(filtered[0].installed, true);
  assert.deepEqual(filtered[0].catalogSourceIds, ['official', 'mirror']);
  assert.deepEqual(filtered[0].catalogSourceNames, ['官方源', '镜像源']);
  assert.equal(filtered[0].sourceConflict, true);
  assert.equal(filtered[0].sourceConflictMessage, '冲突提示');

  // 搜索可命中聚合的其它源名
  t.view.marketplaceSearch.value = '镜像源';
  assert.equal(t.view.filteredMarketplacePlugins.value.length, 1);

  // 未发布该插件的源不显示该卡片
  t.view.marketplaceSourceFilter.value = 'other';
  assert.equal(t.view.filteredMarketplacePlugins.value.length, 0);
});

test('replacement install label stays actionable only when the publisher differs', () => {
  const t = setupView();
  const base = { compatibility: { compatible: true }, installed: true, updateAvailable: false };
  assert.equal(
    t.view.getMarketplaceInstallLabel({ ...base, replacementAvailable: true }),
    '覆盖安装',
  );
  assert.equal(
    t.view.getMarketplaceInstallLabel({ ...base, replacementAvailable: false }),
    '已安装',
  );
  assert.match(
    t.view.getMarketplaceInstallTitle({ ...base, replacementAvailable: true }),
    /切换来源/,
  );
  assert.equal(t.view.canInstallMarketplacePlugin({ ...base, replacementAvailable: true }), true);
  assert.equal(t.view.canInstallMarketplacePlugin({ ...base, replacementAvailable: false }), false);
  assert.equal(
    t.view.canInstallMarketplacePlugin({ ...base, installed: false, replacementAvailable: false }),
    true,
  );
  assert.equal(
    t.view.canInstallMarketplacePlugin({
      ...base,
      compatibility: { compatible: false },
      replacementAvailable: true,
    }),
    false,
  );
});

test('installed package mismatch offers reinstall on same version and explains reason', async () => {
  const manifest = distributionManifest({
    targets: { windows: { x64: true, arm64: true } },
  });
  const host = { compatible: true, currentPlatform: 'windows', currentArch: 'arm64' };
  const hydrate = createHydrate(manifest, host, {
    listPlugins: () => ({
      plugins: [
        {
          id: 'demo',
          version: '1.2.0',
          compatibility: {
            installedPackageMismatch: true,
            message: '已安装包为 Windows x64，请在插件市场重新安装',
          },
        },
      ],
    }),
    isMarketplaceUpdateAvailable: () => false,
  });
  const [row] = await hydrate(
    [
      {
        id: 'demo',
        sourceId: 'official',
        version: '1.2.0',
        manifest,
        downloadUrl: 'https://index.example.com/demo.zip',
      },
    ],
    sources,
    undefined,
    true,
    false,
  );
  assert.equal(row.updateAvailable, false);
  assert.equal(row.reinstallAvailable, true);
  assert.equal(row.reinstallMessage, '已安装包为 Windows x64，请在插件市场重新安装');

  const t = setupView();
  assert.equal(t.view.getMarketplaceInstallLabel(row), '重新安装');
  assert.equal(t.view.getMarketplaceStatusLabel(row), '需重新安装');
  assert.equal(t.view.getMarketplaceCompatibilityMessage(row), row.reinstallMessage);
  assert.equal(t.view.canInstallMarketplacePlugin(row), true);

  // 候选包本身也不兼容时不提供重装入口
  const incompatibleRow = {
    ...row,
    compatibility: { compatible: false },
    reinstallAvailable: false,
  };
  assert.equal(t.view.canInstallMarketplacePlugin(incompatibleRow), false);

  // 平台/架构不支持与版本要求的标签统一走共享判定
  assert.equal(
    t.view.getMarketplaceStatusLabel({
      ...incompatibleRow,
      compatibility: { compatible: false, platformIncompatible: true, archIncompatible: false },
    }),
    '平台不支持',
  );
  assert.equal(
    t.view.getMarketplaceStatusLabel({
      ...incompatibleRow,
      compatibility: { compatible: false, platformIncompatible: false, archIncompatible: true },
    }),
    '平台不支持',
  );
  assert.equal(
    t.view.getMarketplaceStatusLabel({
      ...incompatibleRow,
      compatibility: { compatible: false, platformIncompatible: false, archIncompatible: false },
    }),
    '版本要求',
  );
});

test('automatic checks only run on visible marketplace and clean up on unmount', async () => {
  const t = setupView();
  t.mounts.forEach((fn) => fn());
  t.document.visibilityState = 'hidden';
  t.events.get('interval')();
  assert.equal(t.calls.length, 0);
  t.document.visibilityState = 'visible';
  t.route.name = 'home';
  t.events.get('focus')();
  assert.equal(t.calls.length, 0);
  t.route.name = 'plugin-management';
  t.events.get('online')();
  await settle();
  t.events.get('focus')();
  assert.equal(t.calls.length, 2); // local + one background request, focus is coalesced
  t.pending.shift()({ ok: true, plugins: [], sources: [], fetchedAt: now });
  await settle();
  t.unmounts.forEach((fn) => fn());
  assert.equal(t.events.size, 0);
});

test('startup checks only installed manifests and preserves full catalog freshness and entries', async () => {
  const cached = {
    fetchedAt: 123,
    plugins: [
      { id: 'installed', sourceId: 'official', version: '1' },
      { id: 'other', sourceId: 'official', version: '1' },
    ],
  };
  let saved;
  let skipStats;
  const list = create(listCode, 'listPluginMarketplace', {
    getSavedMarketplaceSources: () => sources,
    getMarketplaceCache: () => cached,
    setMarketplaceCache: (cache) => {
      saved = cache;
    },
    listPlugins: () => ({ plugins: [{ id: 'installed' }] }),
    fetchMarketplaceSourceCatalog: async (_source, _proxy, _previous, force, ids) => {
      assert.equal(force, true);
      assert.deepEqual([...ids], ['installed']);
      return {
        source: sources[0],
        plugins: [{ id: 'installed', sourceId: 'official', version: '2' }],
      };
    },
    hydrateMarketplacePlugins: async (plugins, _sources, _proxy, cachedOnly) => {
      skipStats = cachedOnly;
      return plugins;
    },
    log: { info() {} },
  });
  const result = await list({ installedOnly: true });
  assert.equal(skipStats, true);
  assert.equal(saved.fetchedAt, 123);
  assert.equal(result.plugins.find((p) => p.id === 'installed').version, '2');
  assert.equal(result.plugins.find((p) => p.id === 'other').version, '1');
});

test('index filtering skips uninstalled entries but resolves legacy entries without ids', async () => {
  const indexCode = slice('const fetchMarketplaceIndex =', 'const fetchMarketplaceSourceCatalog =');
  const fetchIndex = create(indexCode, 'fetchMarketplaceIndex', {
    parseGithubRepository: () => ({}),
    toRawGithubUrl: () => 'index',
    toGithubBlobUrl: () => 'index',
    PLUGIN_MARKETPLACE_INDEX_FILE: 'echo-plugins.json',
    normalizePluginId: (id) => id || '',
    fetchMarketplaceText: async () =>
      JSON.stringify({ plugins: [{ id: 'installed' }, { id: 'other' }, { path: 'legacy' }] }),
    normalizeMarketplaceIndexPlugins: async (_source, index) => {
      assert.deepEqual(index.plugins, [{ id: 'installed' }, { path: 'legacy' }]);
      return { plugins: [], failedCount: 0, recoveredCount: 0 };
    },
    log: { info() {} },
  });
  await fetchIndex(sources[0], undefined, [], true, new Set(['installed']));
});

// 按系统和架构分包：模板下载地址的选择、兼容门禁与缓存重选
const distributionCode = slice(
  'const resolveMarketplaceDistribution =',
  'const normalizeMarketplaceIndexPlugins =',
);
const distributionManifest = (distribution, requires = { platforms: ['windows'] }) => ({
  id: 'demo',
  name: 'demo',
  version: '1.2.0',
  downloadUrl: 'https://legacy.example.com/manifest.zip',
  requires,
  ...(distribution ? { distribution } : {}),
});
const distributionDeps = (host, manifest) => ({
  isPluginDistributionActive,
  isPluginArchSupported,
  fillPluginTemplateUrl,
  getEchoMusicCompatibility: () => host,
  normalizeMarketplaceDownloadUrl: (value) => {
    const text = String(value ?? '').trim();
    if (!/^https?:\/\//i.test(text)) return '';
    try {
      const url = new URL(text);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
    } catch {
      return '';
    }
  },
  normalizeMarketplaceChecksum: (value) => String(value ?? '').trim(),
  getMarketplaceEntryDownloadUrl: (_repo, entry, manifest_) =>
    entry.downloadUrl || manifest_.downloadUrl || 'https://archive.example.com/repo.zip',
  getManifestIconSource: () => '',
  appendUrlCacheKey: (url) => url,
  normalizeMarketplaceTags: () => [],
  normalizeMarketplacePackagePath: (value) => String(value ?? ''),
  isSafeMarketplacePackagePath: () => true,
  getMarketplaceEntryRepository: (sourceRepo) => sourceRepo,
  toRawGithubUrl: () => 'manifest',
  PLUGIN_MANIFEST_FILE: 'manifest.json',
  fetchMarketplaceText: async () => JSON.stringify(manifest),
  validateManifest: () => '',
  normalizePluginId: (value) => String(value ?? '').trim(),
});
const TEMPLATE =
  'https://github.com/demo/demo/releases/download/{$plugins.version}/{$plugins.id}-{$plugins.platform}-{$plugins.arch}.zip';
const distributionSource = {
  id: 'official',
  name: '官方源',
  url: 'https://github.com/hoowhoami/EchoMusicPlugins',
};
const createHydrate = (manifest, host, overrides = {}) => {
  const deps = distributionDeps(host, manifest);
  return create(
    slice('const hydrateMarketplacePlugins =', 'const refreshMarketplaceCatalog ='),
    'hydrateMarketplacePlugins',
    {
      listPlugins: () => ({ plugins: [] }),
      fetchMarketplacePluginStats: async () => new Map(),
      mergeMarketplaceOffers: (offers) => offers,
      isSameMarketplacePublisher: () => false,
      applyGithubProxyUrl: (url) => url,
      getEchoMusicCompatibility: () => host,
      resolveMarketplaceDistribution: create(
        distributionCode,
        'resolveMarketplaceDistribution',
        deps,
      ),
      getEmptyMarketplaceStats: () => ({}),
      getMarketplaceStatsKey: (sourceId, pluginId) => `${sourceId}:${pluginId}`,
      isMarketplaceUpdateAvailable: () => false,
      ...overrides,
    },
  );
};

test('directory cache stays host-independent and hydrate fills template once with normalized id', async () => {
  const manifest = {
    ...distributionManifest({
      templateUrl: TEMPLATE,
      targets: { windows: { x64: true, arm64: true } },
    }),
    id: ' demo ',
  };
  const host = { compatible: true, currentPlatform: 'windows', currentArch: 'x64' };
  let compatCallsDuringNormalize = 0;
  const normalize = create(distributionCode, 'normalizeMarketplaceIndexPlugin', {
    ...distributionDeps(host, manifest),
    getEchoMusicCompatibility: () => {
      compatCallsDuringNormalize += 1;
      return host;
    },
  });
  const entry = { id: 'demo', downloadUrl: 'https://index.example.com/index.zip', checksum: 'abc' };
  const cached = await normalize(distributionSource, {}, entry, undefined, false);
  assert.equal(compatCallsDuringNormalize, 0);
  assert.equal(cached.downloadUrl, 'https://index.example.com/index.zip');
  assert.equal(cached.checksum, 'abc');
  assert.equal(cached.manifest.id, 'demo');

  const resolvedArgs = [];
  const baseDeps = distributionDeps(host, cached.manifest);
  const resolveDistribution = create(distributionCode, 'resolveMarketplaceDistribution', baseDeps);
  let compatCallsDuringHydrate = 0;
  const compatibility = { ...host, marker: true };
  const hydrate = createHydrate(cached.manifest, compatibility, {
    getEchoMusicCompatibility: () => {
      compatCallsDuringHydrate += 1;
      return compatibility;
    },
    resolveMarketplaceDistribution: (...args) => {
      resolvedArgs.push(args);
      return resolveDistribution(...args);
    },
  });
  const [plugin] = await hydrate([cached], sources, undefined, true, false);
  assert.equal(compatCallsDuringHydrate, 1);
  assert.equal(resolvedArgs.length, 1);
  assert.equal(resolvedArgs[0][1], compatibility);
  assert.equal(
    plugin.downloadUrl,
    'https://github.com/demo/demo/releases/download/1.2.0/demo-windows-x64.zip',
  );
  assert.equal(plugin.checksum, '');
  // hydrate 返回新对象，不反向污染目录缓存中的条目
  assert.equal(cached.downloadUrl, 'https://index.example.com/index.zip');
  assert.equal(cached.checksum, 'abc');
});

test('per-arch distribution without a matching package clears the download url', async () => {
  const manifest = distributionManifest({
    templateUrl: TEMPLATE,
    targets: { windows: { x64: true } },
  });
  const host = { compatible: false, currentPlatform: 'windows', currentArch: 'arm64' };
  const hydrate = createHydrate(manifest, host);
  const [plugin] = await hydrate(
    [
      {
        id: 'demo',
        sourceId: 'official',
        downloadUrl: 'https://index.example.com/index.zip',
        checksum: 'abc',
        manifest,
      },
    ],
    sources,
    undefined,
    true,
    false,
  );
  assert.equal(plugin.downloadUrl, '');
  assert.equal(plugin.checksum, '');
});

test('per-arch distribution never fills template for undeclared platform or empty arch', () => {
  const manifest = distributionManifest({
    templateUrl: TEMPLATE,
    targets: { windows: { x64: true } },
  });
  const resolve = create(
    distributionCode,
    'resolveMarketplaceDistribution',
    distributionDeps({ compatible: true, currentPlatform: 'macos', currentArch: 'x64' }, manifest),
  );
  assert.deepEqual(
    resolve(manifest, { compatible: true, currentPlatform: 'macos', currentArch: 'x64' }),
    { downloadUrl: '', checksum: '' },
  );
  assert.deepEqual(
    resolve(manifest, { compatible: true, currentPlatform: 'windows', currentArch: '' }),
    { downloadUrl: '', checksum: '' },
  );
  const badTemplateManifest = {
    ...manifest,
    distribution: { ...manifest.distribution, templateUrl: 'https://' },
  };
  assert.deepEqual(
    resolve(badTemplateManifest, {
      compatible: true,
      currentPlatform: 'windows',
      currentArch: 'x64',
    }),
    { downloadUrl: '', checksum: '' },
  );
});

test('distribution without templateUrl or inactive keeps the legacy download sources', async () => {
  // 有 targets 但无模板：只做兼容约束，沿用索引条目的下载地址与校验值
  const constrained = distributionManifest({ targets: { windows: { x64: true } } });
  const normalize = create(
    distributionCode,
    'normalizeMarketplaceIndexPlugin',
    distributionDeps(
      { compatible: true, currentPlatform: 'windows', currentArch: 'x64' },
      constrained,
    ),
  );
  const entry = { id: 'demo', downloadUrl: 'https://index.example.com/index.zip', checksum: 'abc' };
  const cached = await normalize(distributionSource, {}, entry, undefined, false);
  assert.equal(cached.downloadUrl, 'https://index.example.com/index.zip');
  assert.equal(cached.checksum, 'abc');

  const hydrate = createHydrate(constrained, {
    compatible: true,
    currentPlatform: 'windows',
    currentArch: 'x64',
  });
  const [hydrated] = await hydrate([cached], sources, undefined, true, false);
  assert.equal(hydrated.downloadUrl, 'https://index.example.com/index.zip');
  assert.equal(hydrated.checksum, 'abc');

  // 未声明平台时 distribution 不激活：忽略模板，回退到清单 downloadUrl
  const inactive = distributionManifest(
    { templateUrl: TEMPLATE, targets: { windows: { x64: true } } },
    {},
  );
  const normalizeInactive = create(
    distributionCode,
    'normalizeMarketplaceIndexPlugin',
    distributionDeps(
      { compatible: true, currentPlatform: 'windows', currentArch: 'x64' },
      inactive,
    ),
  );
  const legacy = await normalizeInactive(distributionSource, {}, { id: 'demo' }, undefined, false);
  assert.equal(legacy.downloadUrl, 'https://legacy.example.com/manifest.zip');
});

test('hydration reselects the per-arch download url for the current host', async () => {
  const manifest = distributionManifest({
    templateUrl: TEMPLATE,
    targets: { windows: { x64: true, arm64: true } },
  });
  const host = { compatible: true, currentPlatform: 'windows', currentArch: 'x64' };
  const hydrate = createHydrate(manifest, host);
  // 旧缓存由其他架构宿主写入时地址已过期，按当前宿主重选
  const [plugin] = await hydrate(
    [
      {
        id: 'demo',
        sourceId: 'official',
        downloadUrl: 'https://github.com/demo/demo/releases/download/1.2.0/demo-windows-arm64.zip',
        checksum: 'stale',
        manifest,
      },
    ],
    sources,
    undefined,
    true,
    false,
  );
  assert.equal(
    plugin.downloadUrl,
    'https://github.com/demo/demo/releases/download/1.2.0/demo-windows-x64.zip',
  );
  assert.equal(plugin.checksum, '');
});
