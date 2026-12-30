import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { parse, compileScript } from 'vue/compiler-sfc';
import { defineComponent, h, createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';

const require = createRequire(import.meta.url);
const cache = new Map();

// 极简 UI 桩：只保留标签文本与按钮结构，便于 SSR 字符串断言
const TagStub = defineComponent({
  setup:
    (_, { slots }) =>
    () =>
      h('span', { class: 'tag-stub' }, slots.default?.()),
});
const ButtonStub = defineComponent({
  props: ['disabled'],
  setup:
    (props, { slots }) =>
    () =>
      h('button', { class: 'btn-stub', disabled: props.disabled }, slots.default?.()),
});
const BoxStub = defineComponent({
  setup:
    (_, { slots }) =>
    () =>
      h('div', { class: 'box-stub' }, slots.default?.()),
});
const EmptyStub = defineComponent({
  setup: () => () => h('span'),
});
const IconStub = defineComponent({
  setup: () => () => h('i'),
});

function load(path, overrides = {}) {
  path = resolve(path);
  if (cache.has(path)) return cache.get(path);
  let source = readFileSync(path, 'utf8');
  if (path.endsWith('.vue')) {
    const { descriptor } = parse(source);
    source = compileScript(descriptor, { id: path, inlineTemplate: true }).content;
  }
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
  )(
    (id) => {
      if (id in overrides) return overrides[id];
      if (id.startsWith('@/')) {
        const relative = `src/renderer/${id.slice(2)}`;
        return load(
          relative.endsWith('.vue') || relative.endsWith('.ts') ? relative : `${relative}.ts`,
          overrides,
        );
      }
      if (id.startsWith('.')) {
        const relative = resolve(dirname(path), id);
        return load(
          relative.endsWith('.vue') || relative.endsWith('.ts') ? relative : `${relative}.ts`,
          overrides,
        );
      }
      return require(id);
    },
    module,
    module.exports,
  );
  cache.set(path, module.exports);
  return module.exports;
}

const overrides = {
  '@/components/ui/Tooltip.vue': { __esModule: true, default: BoxStub },
  '@/components/ui/tooltip': { __esModule: true, vTooltip: {} },
  '@/components/ui/Button.vue': { __esModule: true, default: ButtonStub },
  '@/components/ui/Tag.vue': { __esModule: true, default: TagStub },
  '@iconify/vue': { __esModule: true, Icon: IconStub },
  './PluginCardOrigin.vue': { __esModule: true, default: EmptyStub },
  '@/icons': {
    iconArrowBarToDown: 'icon-arrow-down',
    iconCheck: 'icon-check',
    iconExternalLink: 'icon-external',
    iconPulse: 'icon-pulse',
    iconRefreshCw: 'icon-refresh',
    iconShare: 'icon-share',
    iconTriangleAlert: 'icon-alert',
  },
};

const MarketplacePluginCard = load(
  'src/renderer/views/plugins/MarketplacePluginCard.vue',
  overrides,
).default;

const ALL_PLATFORMS = ['windows', 'macos', 'linux'];
const ALL_TARGETS = Object.fromEntries(
  ALL_PLATFORMS.map((platform) => [platform, { x64: true, arm64: true }]),
);

const makePlugin = (extra = {}, compatibilityExtra = {}) => ({
  id: 'demo',
  name: 'Demo',
  version: '1.2.0',
  description: 'demo',
  author: 'author',
  icon: '',
  iconUrl: '',
  tags: [],
  repo: 'https://github.com/author/demo',
  homepage: '',
  downloadUrl: 'https://example.com/demo.zip',
  packagePath: '',
  checksum: '',
  sourceId: 'official',
  sourceName: '官方源',
  sourceUrl: 'https://github.com/hoowhoami/EchoMusicPlugins',
  installed: false,
  installedVersion: '',
  updateAvailable: false,
  compatibility: {
    compatible: true,
    currentEchoMusicVersion: '2.3.4',
    requiredEchoMusicVersion: '',
    message: '',
    currentPlatform: 'windows',
    currentArch: 'x64',
    platforms: [],
    platformLabel: '',
    platformIncompatible: false,
    archDeclared: false,
    archIncompatible: false,
    installedPackageMismatch: false,
    ...compatibilityExtra,
  },
  stats: {
    installCount: 0,
    updateCount: 0,
    failureCount: 0,
    score: 0,
    lastInstalledAt: '',
    lastUpdatedAt: '',
  },
  manifest: { id: 'demo', name: 'Demo', version: '1.2.0' },
  ...extra,
});

const renderCard = (plugin, props = {}) =>
  renderToString(
    createSSRApp({
      render: () =>
        h(MarketplacePluginCard, {
          plugin,
          pluginKey: `${plugin.sourceId}:${plugin.id}`,
          highlighted: false,
          busy: false,
          updatingAll: false,
          accentStyle: {},
          statusLabel: '未安装',
          statusTitle: '',
          installLabel: '安装',
          installTitle: '',
          compatibilityMessage: '',
          canInstall: true,
          featureTags: [],
          ...props,
        }),
    }),
  );

test('平台标签覆盖全部平台与架构时隐藏，部分覆盖时展示具体范围', async () => {
  // 未声明平台：不显示
  const unrestricted = await renderCard(makePlugin());
  assert.doesNotMatch(unrestricted, /仅 /);

  // 三平台双架构全覆盖：不显示“仅 …”
  const fullManifest = {
    id: 'demo',
    name: 'Demo',
    version: '1.2.0',
    requires: { platforms: ALL_PLATFORMS },
    distribution: { targets: ALL_TARGETS },
  };
  const full = await renderCard(
    makePlugin(
      { manifest: fullManifest },
      { platforms: ALL_PLATFORMS, platformLabel: 'Windows x64', archDeclared: true },
    ),
  );
  assert.doesNotMatch(full, /仅 /);
  assert.doesNotMatch(full, /plugin-feature-tags/);

  // 声明全部平台但缺少部分架构：仍显示具体支持范围
  const partialArchManifest = {
    ...fullManifest,
    distribution: { targets: { ...ALL_TARGETS, macos: { arm64: true } } },
  };
  const partialArchLabel = 'Windows x64、Windows ARM64、macOS ARM64、Linux x64、Linux ARM64';
  const partialArch = await renderCard(
    makePlugin(
      { manifest: partialArchManifest },
      { platforms: ALL_PLATFORMS, platformLabel: partialArchLabel, archDeclared: true },
    ),
  );
  assert.match(partialArch, new RegExp(`仅 ${partialArchLabel}`));

  // 仅声明部分平台：保留原有标签
  const partialPlatform = await renderCard(
    makePlugin(
      {
        manifest: {
          id: 'demo',
          name: 'Demo',
          version: '1.2.0',
          requires: { platforms: ['windows', 'macos'] },
        },
      },
      { platforms: ['windows', 'macos'], platformLabel: 'Windows、macOS' },
    ),
  );
  assert.match(partialPlatform, /仅 Windows、macOS/);
});

test('市场卡片渲染重新安装徽标、原因提示与操作按钮', async () => {
  const plugin = makePlugin(
    {
      installed: true,
      installedVersion: '1.2.0',
      reinstallAvailable: true,
      reinstallMessage:
        '已安装包为 Windows x64，与当前平台 Windows ARM64 不匹配，请在插件市场重新安装',
    },
    { currentArch: 'arm64', archDeclared: true },
  );
  const html = await renderCard(plugin, {
    statusLabel: '需重新安装',
    installLabel: '重新安装',
    compatibilityMessage: plugin.reinstallMessage,
    canInstall: true,
  });
  assert.match(html, /需重新安装/);
  assert.match(html, /已安装包为 Windows x64/);
  assert.match(html, /重新安装<\/button>/);
  // 同版本重装不显示 "1.2.0 → v1.2.0" 的假版本升级箭头
  assert.doesNotMatch(html, /→/);
});
