import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isSameMarketplacePublisher,
  mergeMarketplaceOffers,
  normalizeMarketplacePublisher,
} from '../src/main/plugins/marketplaceCatalog.ts';
import {
  getMarketplacePluginSourceNames,
  resolveMarketplacePluginForSource,
} from '../src/shared/pluginSource.ts';

const OFFICIAL_URL = 'https://github.com/hoowhoami/EchoMusicPlugins';
const makeSource = (id, name, url, extra = {}) => ({
  id,
  name,
  url,
  enabled: true,
  official: false,
  indexUrl: `${url}/blob/HEAD/echo-plugins.json`,
  homepage: url,
  pluginCount: 0,
  addedAt: 1,
  updatedAt: 1,
  lastFetchedAt: 1,
  lastError: '',
  ...extra,
});

const official = makeSource(
  'github:hoowhoami/echomusicplugins',
  'EchoMusic 官方插件源',
  OFFICIAL_URL,
  { official: true },
);
const mirror = makeSource(
  'github:mirror/catalog',
  '共享插件源',
  'https://github.com/mirror/catalog',
);
const foreignSource = makeSource(
  'github:other/catalog',
  'Other catalog',
  'https://github.com/other/catalog',
);

const makeOffer = (pluginId, source, extra = {}) => ({
  id: pluginId,
  name: pluginId,
  version: '1.0.0',
  description: '',
  author: 'author',
  icon: '',
  iconUrl: '',
  tags: [],
  repo: OFFICIAL_URL,
  homepage: OFFICIAL_URL,
  downloadUrl: `https://example.invalid/${source.id}/${pluginId}.zip`,
  packagePath: '',
  checksum: '',
  sourceId: source.id,
  sourceName: source.name,
  sourceUrl: source.url,
  installed: false,
  installedVersion: '',
  updateAvailable: false,
  replacementAvailable: false,
  compatibility: { compatible: true },
  stats: {
    installCount: 0,
    updateCount: 0,
    failureCount: 0,
    score: 0,
    lastInstalledAt: '',
    lastUpdatedAt: '',
  },
  manifest: { id: pluginId, name: pluginId, version: '1.0.0' },
  ...extra,
});

const catalogFixture = () => {
  const officialOffer = makeOffer('test.grouped', official, { repo: OFFICIAL_URL });
  const newer = makeOffer('test.grouped', mirror, {
    version: '2.0.0',
    repo: OFFICIAL_URL,
    downloadUrl: 'https://example.invalid/newer.zip',
  });
  const foreign = makeOffer('test.grouped', foreignSource, {
    version: '99.0.0',
    repo: 'https://github.com/other/author',
  });
  const unique = makeOffer('test.unique', mirror, {
    downloadUrl: 'https://example.invalid/unique.zip',
  });
  return { officialOffer, newer, foreign, unique };
};

test('发布仓库归一化与已安装来源匹配', () => {
  assert.equal(normalizeMarketplacePublisher('https://github.com/Owner/Repo.git'), 'owner/repo');
  assert.equal(normalizeMarketplacePublisher('Owner/Repo'), 'owner/repo');
  assert.equal(normalizeMarketplacePublisher(''), '');
  assert.equal(
    isSameMarketplacePublisher(
      { kind: 'marketplace', id: 's', name: 'n', url: 'u', origin: 'Owner/Repo' },
      'https://github.com/owner/repo',
    ),
    true,
  );
  assert.equal(
    isSameMarketplacePublisher(
      { kind: 'marketplace', id: 's', name: 'n', url: 'u', origin: 'owner/repo' },
      'https://github.com/other/repo',
    ),
    false,
  );
  // 缺少原发布仓库的旧记录和本地安装都不视为同一发布来源
  assert.equal(
    isSameMarketplacePublisher({ kind: 'marketplace', id: 's', name: 'n', url: 'u' }, 'owner/repo'),
    false,
  );
  assert.equal(isSameMarketplacePublisher({ kind: 'local' }, 'owner/repo'), false);
  assert.equal(isSameMarketplacePublisher(undefined, 'owner/repo'), false);
});

test('同 ID 跨源合并成一张卡，源优先级决定顺序与默认发布者，版本只取同一发布仓库', () => {
  const { officialOffer, newer, foreign, unique } = catalogFixture();
  // 输入顺序故意打乱；sources 把官方源放在最后验证优先级不看数组顺序
  const merged = mergeMarketplaceOffers(
    [foreign, newer, unique, officialOffer],
    [mirror, foreignSource, official],
    new Map(),
  );
  assert.equal(merged.length, 2);
  const grouped = merged.find((plugin) => plugin.id === 'test.grouped');
  // 官方源优先级最高作为默认发布者；同一发布仓库中镜像源的更高版本被选中
  assert.equal(grouped.sourceId, mirror.id);
  assert.equal(grouped.version, '2.0.0');
  assert.equal(grouped.downloadUrl, 'https://example.invalid/newer.zip');
  // 不同发布仓库的 99.0.0 不会跨作者选中，但会标记来源冲突
  assert.equal(grouped.sourceConflict, true);
  assert.match(grouped.sourceConflictMessage, /发布仓库存在差异/);
  assert.deepEqual(grouped.catalogSourceIds, [official.id, mirror.id, foreignSource.id]);
  assert.deepEqual(grouped.catalogSourceNames, [official.name, mirror.name, foreignSource.name]);
  assert.deepEqual(
    grouped.catalogOffers.map((offer) => [offer.sourceId, offer.version]),
    [
      [official.id, '1.0.0'],
      [mirror.id, '2.0.0'],
      [foreignSource.id, '99.0.0'],
    ],
  );
  // 卡片首次出现的顺序按源优先级的最早出现位置
  assert.deepEqual(
    merged.map((plugin) => plugin.id),
    ['test.grouped', 'test.unique'],
  );

  // 输入顺序变化不影响合并结果
  const reordered = mergeMarketplaceOffers(
    [officialOffer, unique, foreign, newer],
    [mirror, foreignSource, official],
    new Map(),
  );
  assert.deepEqual(
    reordered.map((plugin) => [plugin.id, plugin.sourceId, plugin.version]),
    merged.map((plugin) => [plugin.id, plugin.sourceId, plugin.version]),
  );
});

test('同发布仓库优先选择兼容版本，不兼容更高版本不会顶替', () => {
  const { officialOffer, newer, foreign, unique } = catalogFixture();
  const incompatible = { ...newer, compatibility: { compatible: false, message: '版本要求' } };
  const merged = mergeMarketplaceOffers(
    [officialOffer, incompatible, unique, foreign],
    [mirror, foreignSource, official],
    new Map(),
  );
  const grouped = merged.find((plugin) => plugin.id === 'test.grouped');
  assert.equal(grouped.sourceId, official.id);
  assert.equal(grouped.version, '1.0.0');
});

test('已安装插件默认沿原发布仓库选择版本，源未提供该仓库时回退主发布者', () => {
  const { officialOffer, newer, foreign, unique } = catalogFixture();
  const installed = new Map([
    [
      'test.grouped',
      {
        installSource: {
          kind: 'marketplace',
          id: foreignSource.id,
          name: foreignSource.name,
          url: foreignSource.url,
          origin: 'https://github.com/other/author',
        },
      },
    ],
  ]);
  const merged = mergeMarketplaceOffers(
    [foreign, newer, unique, officialOffer],
    [mirror, foreignSource, official],
    installed,
  );
  const grouped = merged.find((plugin) => plugin.id === 'test.grouped');
  // 已安装来源为其它发布仓库时，优先从原仓库选版本
  assert.equal(grouped.sourceId, foreignSource.id);
  assert.equal(grouped.version, '99.0.0');
  assert.equal(grouped.sourceConflict, true);

  const missingOrigin = new Map([
    [
      'test.unique',
      {
        installSource: {
          kind: 'marketplace',
          id: 'ghost',
          name: 'Ghost',
          url: 'https://github.com/ghost/catalog',
          origin: 'https://github.com/ghost/removed',
        },
      },
    ],
  ]);
  const fallback = mergeMarketplaceOffers([unique], [mirror], missingOrigin);
  assert.equal(fallback[0].sourceId, mirror.id);
  // 已安装原仓库不在当前发布仓库集合中同样视为来源冲突
  assert.equal(fallback[0].sourceConflict, true);
});

test('手动筛选源时以该源的发布为准，且仍汇总全部源名', () => {
  const { officialOffer, newer, foreign, unique } = catalogFixture();
  const merged = mergeMarketplaceOffers(
    [foreign, newer, unique, officialOffer],
    [mirror, foreignSource, official],
    new Map(),
    foreignSource.id,
  );
  const grouped = merged.find((plugin) => plugin.id === 'test.grouped');
  assert.equal(grouped.sourceId, foreignSource.id);
  assert.equal(grouped.version, '99.0.0');
  assert.deepEqual(grouped.catalogSourceIds, [official.id, mirror.id, foreignSource.id]);
  assert.equal(grouped.sourceConflict, true);
});

test('未启用源不参与合并，也不出现在来源聚合中', () => {
  const { officialOffer, newer, foreign, unique } = catalogFixture();
  const disabledMirror = { ...mirror, enabled: false };
  const merged = mergeMarketplaceOffers(
    [officialOffer, newer, unique, foreign],
    [disabledMirror, foreignSource, official],
    new Map(),
  );
  assert.deepEqual(
    merged.map((plugin) => plugin.id),
    ['test.grouped'],
  );
  const grouped = merged[0];
  assert.deepEqual(grouped.catalogSourceIds, [official.id, foreignSource.id]);
  assert.equal(grouped.sourceConflict, true);
});

test('单发布仓库且已安装来源一致时不标记来源冲突', () => {
  const unique = makeOffer('test.unique', mirror, { repo: 'https://github.com/author/plugin' });
  const installed = new Map([
    [
      'test.unique',
      {
        installSource: {
          kind: 'marketplace',
          id: mirror.id,
          name: mirror.name,
          url: mirror.url,
          origin: 'author/plugin',
        },
      },
    ],
  ]);
  const merged = mergeMarketplaceOffers([unique], [mirror], installed);
  assert.equal(merged[0].sourceConflict, false);
  assert.equal(merged[0].sourceConflictMessage, '');
  assert.deepEqual(
    merged.map((plugin) => plugin.sourceId),
    [mirror.id],
  );
});

test('源筛选解析取该源发布条目并保留聚合字段，未发布的源返回空', () => {
  const { officialOffer, newer, foreign, unique } = catalogFixture();
  const merged = mergeMarketplaceOffers(
    [foreign, newer, unique, officialOffer],
    [mirror, foreignSource, official],
    new Map(),
  );
  const grouped = merged.find((plugin) => plugin.id === 'test.grouped');
  assert.deepEqual(getMarketplacePluginSourceNames(grouped), [
    official.name,
    mirror.name,
    foreignSource.name,
  ]);
  assert.equal(resolveMarketplacePluginForSource(grouped, ''), grouped);
  const resolved = resolveMarketplacePluginForSource(grouped, foreignSource.id);
  assert.equal(resolved.sourceId, foreignSource.id);
  assert.equal(resolved.version, '99.0.0');
  assert.equal(resolved.sourceName, foreignSource.name);
  assert.deepEqual(resolved.catalogSourceNames, grouped.catalogSourceNames);
  assert.equal(resolved.sourceConflict, true);
  assert.equal(resolved.sourceConflictMessage, grouped.sourceConflictMessage);

  const onlyUnique = merged.find((plugin) => plugin.id === 'test.unique');
  assert.equal(resolveMarketplacePluginForSource(onlyUnique, foreignSource.id), null);
  assert.equal(resolveMarketplacePluginForSource(onlyUnique, mirror.id).version, '1.0.0');
});
