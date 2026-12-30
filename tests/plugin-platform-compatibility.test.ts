import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import {
  fillPluginTemplateUrl,
  getManifestPluginPlatforms,
  getPluginCompatibilityFailureLabel,
  getPluginPlatformLabel,
  getPluginSupportLabel,
  isPluginArchSupported,
  isPluginSupportFullCoverage,
  isPluginDistributionActive,
  isPluginInstallTargetMismatch,
  normalizePluginArch,
  normalizePluginPlatform,
  validatePluginDistribution,
  validatePluginPlatformsRequirement,
} from '../src/shared/plugins.ts';

// descriptor.ts 依赖 electron（app.getVersion），按 installer-stream 测试同款方式打包并 mock
const require = createRequire(import.meta.url);

const COMMON_MOCK = `
export const PLUGIN_IMAGE_EXTENSIONS = new Set(['.png', '.svg'])
export const PLUGIN_MANIFEST_FILE = 'manifest.json'
export const PLUGIN_WINDOW_MIN_WIDTH = 1
export const PLUGIN_WINDOW_MIN_HEIGHT = 1
export const PLUGIN_WINDOW_MAX_WIDTH = 100000
export const PLUGIN_WINDOW_MAX_HEIGHT = 100000
export const BARE_SEMVER_PATTERN = /^v?\\d+(?:\\.\\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$/
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
export const normalizePluginId = (value) => String(value ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '')
`;

const bundle = await build({
  stdin: {
    contents:
      "export { getEchoMusicCompatibility, validateManifest, isMarketplaceUpdateAvailable } from './src/main/plugins/descriptor';",
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  plugins: [
    {
      name: 'descriptor-fixture',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture' }));
        b.onResolve({ filter: /^\.\/(common|path)$/ }, (args) => ({
          path: args.path,
          namespace: 'fixture',
        }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => {
          if (args.path === 'electron') {
            return {
              // 版本可按用例调整，供主程序版本要求相关断言使用
              contents:
                "globalThis.__pluginDescriptorFixture = { version: '2.3.3' }\nexport const app = { getVersion: () => globalThis.__pluginDescriptorFixture.version }",
              loader: 'js',
            };
          }
          if (args.path === './path') {
            return { contents: 'export const resolvePluginFile = () => ""', loader: 'js' };
          }
          return { contents: COMMON_MOCK, loader: 'js' };
        });
      },
    },
  ],
});

const descriptorModule = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
  require,
  descriptorModule,
  descriptorModule.exports,
);
const { getEchoMusicCompatibility, validateManifest, isMarketplaceUpdateAvailable } =
  descriptorModule.exports;

// process.platform 在用例间切换，结束后恢复真实值
const withPlatform = (platform: string, run: () => void) => {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    run();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
};

// process.arch 同样在用例间切换，模拟不同构建架构的宿主
const withHost = (platform: string, arch: string, run: () => void) =>
  withPlatform(platform, () => {
    const original = process.arch;
    Object.defineProperty(process, 'arch', { value: arch, configurable: true });
    try {
      run();
    } finally {
      Object.defineProperty(process, 'arch', { value: original, configurable: true });
    }
  });

const DISTRIBUTION_MANIFEST = {
  id: 'demo',
  name: 'demo',
  version: '1.2.0',
  requires: { platforms: ['windows', 'macos'] },
  distribution: {
    templateUrl:
      'https://github.com/demo/demo/releases/latest/download/{$plugins.id}-{$plugins.version}-{$plugins.platform}-{$plugins.arch}.zip',
    targets: { windows: { x64: true, arm64: false }, macos: { arm64: true } },
  },
};

test('平台归一化只接受规范名，不解析别名', () => {
  assert.equal(normalizePluginPlatform('windows'), 'windows');
  assert.equal(normalizePluginPlatform('macos'), 'macos');
  assert.equal(normalizePluginPlatform('linux'), 'linux');
  assert.equal(normalizePluginPlatform('  linux  '), 'linux');
  assert.equal(normalizePluginPlatform('win32'), '');
  assert.equal(normalizePluginPlatform('darwin'), '');
  assert.equal(normalizePluginPlatform('android'), '');
  assert.equal(normalizePluginPlatform(''), '');
  assert.equal(normalizePluginPlatform(undefined), '');
});

test('平台标签用顿号拼接展示名', () => {
  assert.equal(getPluginPlatformLabel(['windows', 'macos']), 'Windows、macOS');
  assert.equal(getPluginPlatformLabel(['linux']), 'Linux');
  assert.equal(getPluginPlatformLabel([]), '');
  assert.equal(getPluginPlatformLabel(['nope']), '');
});

test('requires.platforms 声明格式校验', () => {
  assert.equal(validatePluginPlatformsRequirement(undefined), '');
  assert.equal(validatePluginPlatformsRequirement(['windows']), '');
  assert.equal(validatePluginPlatformsRequirement(['windows', 'macos', 'linux']), '');
  assert.notEqual(validatePluginPlatformsRequirement([]), '');
  assert.notEqual(validatePluginPlatformsRequirement('windows'), '');
  assert.notEqual(validatePluginPlatformsRequirement(['win32']), '');
  assert.notEqual(validatePluginPlatformsRequirement(['windows', 'windows']), '');
  assert.notEqual(validatePluginPlatformsRequirement(['windows', 'macos', 'linux', 'windows']), '');
});

test('声明平台读取保持顺序并去重', () => {
  assert.deepEqual(getManifestPluginPlatforms(['macos', 'windows', 'macos']), ['macos', 'windows']);
  assert.deepEqual(getManifestPluginPlatforms(undefined), []);
  assert.deepEqual(getManifestPluginPlatforms(['android']), []);
});

test('未声明平台时全平台可用，兼容性字段完整', () => {
  withPlatform('win32', () => {
    const compatibility = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '1.0.0',
    });
    assert.equal(compatibility.compatible, true);
    assert.equal(compatibility.platformIncompatible, false);
    assert.equal(compatibility.currentPlatform, 'windows');
    assert.deepEqual(compatibility.platforms, []);
    assert.equal(compatibility.platformLabel, '');
    assert.equal(compatibility.message, '');
  });
});

test('声明平台包含当前平台时兼容', () => {
  withPlatform('win32', () => {
    const compatibility = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '1.0.0',
      requires: { platforms: ['windows', 'linux'] },
    });
    assert.equal(compatibility.compatible, true);
    assert.equal(compatibility.platformIncompatible, false);
    assert.deepEqual(compatibility.platforms, ['windows', 'linux']);
    assert.equal(compatibility.platformLabel, 'Windows、Linux');
  });
});

test('声明平台不含当前平台时不兼容并给出提示', () => {
  withPlatform('win32', () => {
    const compatibility = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '1.0.0',
      requires: { platforms: ['macos'] },
    });
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.platformIncompatible, true);
    assert.equal(compatibility.message, '此插件仅支持 macOS，当前平台为 Windows');
  });
});

test('未知平台视为不被任何声明支持', () => {
  withPlatform('freebsd', () => {
    const compatibility = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '1.0.0',
      requires: { platforms: ['linux'] },
    });
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.platformIncompatible, true);
    assert.equal(compatibility.currentPlatform, '');
    assert.equal(compatibility.message, '此插件仅支持 Linux，当前平台为 freebsd');
  });
});

test('平台原因优先于版本原因展示', () => {
  withPlatform('win32', () => {
    const compatibility = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '1.0.0',
      requires: { echoMusicVersion: '>=99', platforms: ['macos'] },
    });
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.message, '此插件仅支持 macOS，当前平台为 Windows');
  });
});

test('仅版本不满足时保持版本提示', () => {
  withPlatform('win32', () => {
    const compatibility = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '1.0.0',
      requires: { echoMusicVersion: '>=99' },
    });
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.platformIncompatible, false);
    assert.match(compatibility.message, /版本不兼容/);
    // semver 会把裸版本范围归一化为完整三段式
    assert.equal(compatibility.requiredEchoMusicVersion, '>=99.0.0');
  });
});

test('目录版本可更新判定叠加兼容门', () => {
  // 兼容 + 更高版本 → 可更新
  withPlatform('win32', () => {
    const compatibility = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '2.0.0',
    });
    assert.equal(isMarketplaceUpdateAvailable(compatibility, '2.0.0', '1.0.0'), true);
    assert.equal(isMarketplaceUpdateAvailable(compatibility, '1.0.0', '1.0.0'), false);
    assert.equal(isMarketplaceUpdateAvailable(compatibility, '0.9.0', '1.0.0'), false);

    // 平台不兼容 + 更高版本 → 不可更新
    const platformIncompatible = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '2.0.0',
      requires: { platforms: ['macos'] },
    });
    assert.equal(isMarketplaceUpdateAvailable(platformIncompatible, '2.0.0', '1.0.0'), false);

    // 主程序版本不兼容 + 更高版本 → 不可更新
    const versionIncompatible = getEchoMusicCompatibility({
      id: 'demo',
      name: 'demo',
      version: '2.0.0',
      requires: { echoMusicVersion: '>=99' },
    });
    assert.equal(isMarketplaceUpdateAvailable(versionIncompatible, '2.0.0', '1.0.0'), false);
  });
});

test('manifest 平台声明格式错误按无效清单拒绝', () => {
  assert.equal(
    validateManifest(
      { id: 'demo', name: 'demo', version: '1.0.0', requires: { platforms: ['windows'] } },
      '',
    ),
    '',
  );
  assert.notEqual(
    validateManifest(
      { id: 'demo', name: 'demo', version: '1.0.0', requires: { platforms: [] } },
      '',
    ),
    '',
  );
  assert.notEqual(
    validateManifest(
      { id: 'demo', name: 'demo', version: '1.0.0', requires: { platforms: ['win32'] } },
      '',
    ),
    '',
  );
  assert.notEqual(
    validateManifest(
      { id: 'demo', name: 'demo', version: '1.0.0', requires: { platforms: ['linux', 'linux'] } },
      '',
    ),
    '',
  );
});

test('架构归一化只接受 x64 与 arm64', () => {
  assert.equal(normalizePluginArch('x64'), 'x64');
  assert.equal(normalizePluginArch('arm64'), 'arm64');
  assert.equal(normalizePluginArch('ia32'), '');
  assert.equal(normalizePluginArch('arm'), '');
  assert.equal(normalizePluginArch('x86_64'), '');
  assert.equal(normalizePluginArch(undefined), '');
});

test('distribution 在未声明平台时整体不激活也不校验', () => {
  const manifest = {
    id: 'demo',
    name: 'demo',
    version: '1.0.0',
    distribution: { targets: { win32: { x64: 'yes' } } },
  };
  assert.equal(validatePluginDistribution(manifest), '');
  assert.equal(isPluginDistributionActive(manifest), false);
  assert.equal(validateManifest(manifest, ''), '');
  withHost('win32', 'arm64', () => {
    const compatibility = getEchoMusicCompatibility(manifest);
    assert.equal(compatibility.compatible, true);
    assert.equal(compatibility.archDeclared, false);
    assert.equal(compatibility.platformLabel, '');
  });
});

test('distribution 结构校验', () => {
  const base = {
    id: 'demo',
    name: 'demo',
    version: '1.0.0',
    requires: { platforms: ['windows'] },
  };
  const withDistribution = (distribution: unknown) => ({ ...base, distribution });

  // 合法：只写 false 的架构与省略等价；requires 之外的平台键忽略而不报错；未知字段与未知架构忽略；不含 templateUrl 时只做兼容约束
  for (const distribution of [
    { targets: { windows: { x64: true } } },
    { targets: { windows: { x64: true, arm64: false } } },
    { targets: { windows: { x64: true }, linux: { x64: true } } },
    { targets: { windows: { x64: true } }, templateUrl: 'https://example.com/{$plugins.id}.zip' },
    { targets: { windows: { x64: true } }, extra: 1, checksums: { windows: { x64: 'abc' } } },
    { targets: { windows: { x64: true, ia32: true, arm: 'future' } } },
    { targets: { windows: { x86: true } } }, // 仅启用未知架构：清单合法，本宿主视为该平台无适配包
    { targets: { windows: { ia32: true } } },
    { targets: { windows: { x64: false, riscv64: true } } },
    {
      targets: { windows: { x64: true, arm64: true } },
      templateUrl: 'https://example.com/{$plugins.id}-{$plugins.arch}.zip',
    },
  ]) {
    assert.equal(validatePluginDistribution(withDistribution(distribution)), '');
    assert.equal(validateManifest(withDistribution(distribution), ''), '');
  }

  const invalid: unknown[] = [
    'windows',
    [],
    {},
    { targets: [] },
    { targets: {} },
    { targets: { win32: { x64: true } } },
    { targets: { windows: [] } },
    { targets: { windows: {} } },
    { targets: { windows: { x64: 'true' } } },
    { targets: { windows: { x64: false, arm64: false } } },
    { targets: { windows: { riscv64: false } } }, // 已知与未知架构全为 false 才是矛盾声明
    { targets: { windows: { x64: true } }, templateUrl: 'ftp://example.com/a.zip' },
    { targets: { windows: { x64: true } }, templateUrl: 1 },
    { targets: { windows: { x64: true } }, templateUrl: 'https://' },
    { targets: { windows: { x64: true } }, templateUrl: 'http://' },
    { targets: { windows: { x64: true } }, templateUrl: 'https://example.com/{$plugins.name}.zip' },
    { targets: { windows: { x64: true } }, templateUrl: 'https://example.com/{$plugins.id.zip' },
    {
      targets: { windows: { x64: true, arm64: true } },
      templateUrl: 'https://example.com/{$plugins.id}.zip', // 多架构共用模板必须带架构占位符
    },
  ];
  for (const distribution of invalid) {
    assert.notEqual(
      validatePluginDistribution(withDistribution(distribution)),
      '',
      JSON.stringify(distribution),
    );
    assert.notEqual(validateManifest(withDistribution(distribution), ''), '');
  }
});

test('distribution 声明矛盾与模板平台覆盖校验', () => {
  // P2-2：requires.platforms 中的平台在 targets 里全为 false 属于矛盾声明，直接拒绝
  const contradictory = {
    id: 'demo',
    name: 'demo',
    version: '1.0.0',
    requires: { platforms: ['windows', 'macos'] },
    distribution: {
      targets: { windows: { x64: true }, macos: { x64: false, arm64: false } },
    },
  };
  assert.match(validatePluginDistribution(contradictory), /targets\.macos 至少需要一个架构为 true/);
  assert.notEqual(validateManifest(contradictory, ''), '');

  // P2-3：提供 templateUrl 时 targets 必须覆盖所有 requires.platforms 声明的平台
  const missingTargetPlatform = {
    id: 'demo',
    name: 'demo',
    version: '1.0.0',
    requires: { platforms: ['windows', 'macos'] },
    distribution: {
      templateUrl: 'https://example.com/{$plugins.id}-{$plugins.platform}-{$plugins.arch}.zip',
      targets: { windows: { x64: true } },
    },
  };
  assert.match(validatePluginDistribution(missingTargetPlatform), /缺少平台 macos/);
  assert.notEqual(validateManifest(missingTargetPlatform, ''), '');
});

test('未知架构不参与架构支持列表与支持范围标签', () => {
  const manifest = {
    id: 'demo',
    name: 'demo',
    version: '1.0.0',
    requires: { platforms: ['windows'] },
    distribution: {
      targets: { windows: { x64: true, ia32: true } },
    },
  };
  assert.equal(validatePluginDistribution(manifest), '');
  assert.equal(isPluginArchSupported(manifest, 'windows', 'x64'), true);
  assert.equal(
    getPluginSupportLabel(['windows'], manifest),
    'Windows x64',
    'ia32 等未知架构不应出现在支持范围标签里',
  );
});

test('平台只启用未知架构时清单有效，仅表现为该平台无适配包', () => {
  const linuxOnly = {
    id: 'demo',
    name: 'demo',
    version: '1.0.0',
    requires: { platforms: ['linux'] },
    distribution: { targets: { linux: { riscv64: true } } },
  };
  assert.equal(validatePluginDistribution(linuxOnly), '');
  assert.equal(validateManifest(linuxOnly, ''), '');
  assert.equal(isPluginArchSupported(linuxOnly, 'linux', 'x64'), false);
  assert.equal(isPluginArchSupported(linuxOnly, 'linux', 'arm64'), false);
  withHost('linux', 'x64', () => {
    const compatibility = getEchoMusicCompatibility(linuxOnly);
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.platformIncompatible, false);
    assert.equal(compatibility.archIncompatible, true);
    assert.equal(compatibility.installedPackageMismatch, false);
    assert.equal(
      compatibility.message,
      '此插件未提供适配当前平台架构的安装包，当前平台为 Linux x64',
    );
  });

  // 混合声明：windows 有已知包、linux 只有未知架构包；linux 不出现在支持标签中，但不拖垮整份清单
  const mixed = {
    id: 'demo',
    name: 'demo',
    version: '1.0.0',
    requires: { platforms: ['windows', 'linux'] },
    distribution: {
      templateUrl: 'https://example.com/{$plugins.id}-{$plugins.platform}-{$plugins.arch}.zip',
      targets: { windows: { x64: true }, linux: { riscv64: true } },
    },
  };
  assert.equal(validatePluginDistribution(mixed), '');
  assert.equal(validateManifest(mixed, ''), '');
  withHost('win32', 'x64', () => {
    const compatibility = getEchoMusicCompatibility(mixed);
    assert.equal(compatibility.compatible, true);
    assert.equal(compatibility.platformLabel, 'Windows x64');
  });
  withHost('linux', 'x64', () => {
    const compatibility = getEchoMusicCompatibility(mixed);
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.platformIncompatible, false);
    assert.equal(compatibility.archIncompatible, true);
    assert.equal(compatibility.message, '此插件仅支持 Windows x64，当前平台为 Linux x64');
  });
});

test('下载地址模板按当前宿主填充并做 URL 编码', () => {
  const template =
    'https://example.com/{$plugins.id}/{$plugins.version}/{$plugins.platform}-{$plugins.arch}.zip?v={$plugins.version}';
  assert.equal(
    fillPluginTemplateUrl(template, {
      'plugins.id': 'demo plugin',
      'plugins.version': '1.2.0',
      'plugins.platform': 'windows',
      'plugins.arch': 'arm64',
    }),
    'https://example.com/demo%20plugin/1.2.0/windows-arm64.zip?v=1.2.0',
  );
  assert.equal(fillPluginTemplateUrl('https://example.com/a.zip', {}), 'https://example.com/a.zip');
});

test('架构兼容判定只在平台列出了架构包时检查', () => {
  const manifest = DISTRIBUTION_MANIFEST;
  // 列出架构的平台：当前架构必须为 true，未列出即 false
  assert.equal(isPluginArchSupported(manifest, 'windows', 'x64'), true);
  assert.equal(isPluginArchSupported(manifest, 'windows', 'arm64'), false);
  assert.equal(isPluginArchSupported(manifest, 'windows', ''), false);
  // 无模板且未列出架构的平台不检查；有模板时未列出平台不允许拼地址
  assert.equal(
    isPluginArchSupported(
      { ...manifest, distribution: { targets: { windows: { x64: true } } } },
      'macos',
      'x64',
    ),
    true,
  );
  assert.equal(
    isPluginArchSupported(
      {
        ...manifest,
        distribution: { ...manifest.distribution, targets: { windows: { x64: true } } },
      },
      'macos',
      'arm64',
    ),
    false,
  );
  // 列出了该平台但架构全为 false 时该平台不可用
  assert.equal(
    isPluginArchSupported(
      { ...manifest, distribution: { targets: { macos: { arm64: false } } } },
      'macos',
      'arm64',
    ),
    false,
  );
  // 未知平台或不激活时一律通过
  assert.equal(isPluginArchSupported(manifest, '', 'x64'), true);
  assert.equal(
    isPluginArchSupported({ id: 'demo', name: 'demo', version: '1.0.0' }, 'windows', 'x64'),
    true,
  );
});

test('支持范围标签对列出架构的平台追加架构后缀', () => {
  const platforms = getManifestPluginPlatforms(DISTRIBUTION_MANIFEST.requires.platforms);
  assert.equal(getPluginSupportLabel(platforms, DISTRIBUTION_MANIFEST), 'Windows x64、macOS ARM64');
  assert.equal(
    getPluginSupportLabel(platforms, {
      ...DISTRIBUTION_MANIFEST,
      distribution: { targets: { windows: { x64: true, arm64: true } } },
    }),
    'Windows x64、Windows ARM64、macOS',
  );
  // 平台列出但架构全为 false 时该校验声明本身无效，标签也不宣称支持该平台
  const invalidLabelManifest = {
    ...DISTRIBUTION_MANIFEST,
    requires: { platforms: ['windows', 'macos'] },
    distribution: {
      targets: { windows: { x64: true }, macos: { x64: false, arm64: false } },
    },
  };
  assert.notEqual(validatePluginDistribution(invalidLabelManifest), '');
  assert.equal(getPluginSupportLabel(['windows', 'macos'], invalidLabelManifest), 'Windows x64');
  assert.equal(getPluginSupportLabel(['macos'], invalidLabelManifest), '');
});

test('按架构分包：当前架构有包时兼容并显示架构标签', () => {
  withHost('win32', 'x64', () => {
    const compatibility = getEchoMusicCompatibility(DISTRIBUTION_MANIFEST);
    assert.equal(compatibility.compatible, true);
    assert.equal(compatibility.platformIncompatible, false);
    assert.equal(compatibility.archIncompatible, false);
    assert.equal(compatibility.archDeclared, true);
    assert.equal(compatibility.currentArch, 'x64');
    assert.equal(compatibility.platformLabel, 'Windows x64、macOS ARM64');
    assert.equal(compatibility.message, '');
  });
  withHost('darwin', 'arm64', () => {
    assert.equal(getEchoMusicCompatibility(DISTRIBUTION_MANIFEST).compatible, true);
  });
});

test('按架构分包：当前架构没有包时不兼容并提示架构', () => {
  withHost('win32', 'arm64', () => {
    const compatibility = getEchoMusicCompatibility(DISTRIBUTION_MANIFEST);
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.platformIncompatible, false);
    assert.equal(compatibility.archIncompatible, true);
    assert.equal(
      compatibility.message,
      '此插件仅支持 Windows x64、macOS ARM64，当前平台为 Windows ARM64',
    );
    // 架构不兼容的更新保留现有版本
    assert.equal(isMarketplaceUpdateAvailable(compatibility, '2.0.0', '1.0.0'), false);
  });
  // 未知架构宿主同样视为未提供
  withHost('win32', 'ia32', () => {
    const compatibility = getEchoMusicCompatibility(DISTRIBUTION_MANIFEST);
    assert.equal(compatibility.archIncompatible, true);
    assert.equal(compatibility.currentArch, '');
    // 未知架构时无法显示架构后缀
    assert.equal(
      compatibility.message,
      '此插件仅支持 Windows x64、macOS ARM64，当前平台为 Windows',
    );
  });
});

test('按架构分包：无模板时平台未列出架构不检查架构，有模板时按未提供处理', () => {
  withHost('darwin', 'x64', () => {
    const withoutTemplate = getEchoMusicCompatibility({
      ...DISTRIBUTION_MANIFEST,
      distribution: { targets: { windows: { x64: true } } },
    });
    assert.equal(withoutTemplate.compatible, true);
    assert.equal(withoutTemplate.archDeclared, true);
    assert.equal(withoutTemplate.platformLabel, 'Windows x64、macOS');

    // P2-3：带模板但平台未列入 targets（例如旧缓存中的非法声明）不得拼出缺少架构的地址
    const withTemplate = getEchoMusicCompatibility({
      ...DISTRIBUTION_MANIFEST,
      distribution: {
        ...DISTRIBUTION_MANIFEST.distribution,
        targets: { windows: { x64: true } },
      },
    });
    assert.equal(withTemplate.compatible, false);
    assert.equal(withTemplate.platformIncompatible, false);
    assert.equal(withTemplate.archIncompatible, true);
    assert.equal(withTemplate.archDeclared, true);
  });
});

test('按架构分包：平台不支持时沿用平台提示且不带架构后缀', () => {
  withHost('linux', 'x64', () => {
    const compatibility = getEchoMusicCompatibility(DISTRIBUTION_MANIFEST);
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.platformIncompatible, true);
    assert.equal(compatibility.archIncompatible, false);
    assert.equal(compatibility.message, '此插件仅支持 Windows x64、macOS ARM64，当前平台为 Linux');
  });
});

test('按架构分包：版本不满足时平台原因仍优先展示', () => {
  withHost('win32', 'arm64', () => {
    const compatibility = getEchoMusicCompatibility({
      ...DISTRIBUTION_MANIFEST,
      requires: { ...DISTRIBUTION_MANIFEST.requires, echoMusicVersion: '>=99' },
    });
    assert.equal(
      compatibility.message,
      '此插件仅支持 Windows x64、macOS ARM64，当前平台为 Windows ARM64',
    );
  });
});

test('已安装分包平台/架构与当前宿主不一致时标记需重装且不视为包本身架构不支持', () => {
  const installSource = {
    kind: 'marketplace' as const,
    id: 'official',
    name: '官方源',
    url: 'https://github.com/author/catalog',
    platform: 'windows' as const,
    arch: 'x64' as const,
  };
  // 换到同平台 arm64 宿主：manifest 本身支持 arm64，但已装的 x64 包需重装
  const dualArchWindowsManifest = {
    ...DISTRIBUTION_MANIFEST,
    distribution: {
      ...DISTRIBUTION_MANIFEST.distribution,
      targets: {
        ...DISTRIBUTION_MANIFEST.distribution.targets,
        windows: { x64: true, arm64: true },
      },
    },
  };
  withHost('win32', 'arm64', () => {
    const compatibility = getEchoMusicCompatibility(dualArchWindowsManifest, installSource);
    assert.equal(compatibility.installedPackageMismatch, true);
    assert.equal(compatibility.compatible, false);
    assert.equal(compatibility.platformIncompatible, false);
    assert.equal(compatibility.archIncompatible, false);
    assert.match(compatibility.message, /已安装包为 Windows x64/);
    assert.match(compatibility.message, /重新安装/);
    assert.equal(isMarketplaceUpdateAvailable(compatibility, '2.0.0', '1.2.0'), false);
  });

  // 换回记录的 x64 架构后恢复兼容
  withHost('win32', 'x64', () => {
    const compatibility = getEchoMusicCompatibility(DISTRIBUTION_MANIFEST, installSource);
    assert.equal(compatibility.installedPackageMismatch, false);
    assert.equal(compatibility.compatible, true);
  });

  // 跨平台迁移安装目录同样按记录平台识别不匹配
  withHost('darwin', 'arm64', () => {
    const compatibility = getEchoMusicCompatibility(DISTRIBUTION_MANIFEST, installSource);
    assert.equal(compatibility.installedPackageMismatch, true);
    assert.equal(compatibility.compatible, false);
    assert.match(compatibility.message, /当前平台 macOS ARM64/);
  });
});

test('安装目标不匹配判定只针对分包插件并容错旧记录与脏数据', () => {
  const recorded = { kind: 'local' as const, platform: 'windows' as const, arch: 'x64' as const };
  assert.equal(
    isPluginInstallTargetMismatch(DISTRIBUTION_MANIFEST, recorded, 'windows', 'arm64'),
    true,
  );
  assert.equal(
    isPluginInstallTargetMismatch(DISTRIBUTION_MANIFEST, undefined, 'windows', 'arm64'),
    false,
  );
  assert.equal(
    isPluginInstallTargetMismatch(DISTRIBUTION_MANIFEST, { kind: 'local' }, 'windows', 'arm64'),
    false,
  );
  assert.equal(
    isPluginInstallTargetMismatch(
      { id: 'demo', name: 'demo', version: '1.0.0' },
      recorded,
      'windows',
      'arm64',
    ),
    false,
    '未激活分包的插件不因记录架构不同而判不匹配',
  );
  assert.equal(
    isPluginInstallTargetMismatch(
      DISTRIBUTION_MANIFEST,
      { kind: 'local', platform: 'win32' as never, arch: 'ia32' as never },
      'windows',
      'arm64',
    ),
    false,
  );
  assert.equal(isPluginInstallTargetMismatch(DISTRIBUTION_MANIFEST, recorded, '', ''), false);
});

test('只有 targets 没有 templateUrl 时各架构共用默认包，换架构不误判已装包不匹配', () => {
  const targetsOnlyManifest = {
    id: 'demo',
    name: 'demo',
    version: '1.0.0',
    requires: { platforms: ['windows', 'macos'] },
    distribution: {
      targets: { windows: { x64: true }, macos: { arm64: true } },
    },
  };
  const installSource = {
    kind: 'marketplace' as const,
    id: 'official',
    name: '官方源',
    url: 'https://github.com/author/catalog',
    platform: 'windows' as const,
    arch: 'x64' as const,
  };
  // 记录平台为 windows，与宿主 macos 不同也不判 mismatch：无模板时各平台架构都用同一个默认地址
  assert.equal(
    isPluginInstallTargetMismatch(targetsOnlyManifest, installSource, 'macos', 'arm64'),
    false,
  );
  withHost('darwin', 'arm64', () => {
    const compatibility = getEchoMusicCompatibility(targetsOnlyManifest, installSource);
    assert.equal(compatibility.installedPackageMismatch, false);
    assert.equal(compatibility.compatible, true);
    assert.equal(compatibility.message, '');
  });
});

test('本地安装与市场安装的重装提示文案区分来源', () => {
  const manifest = {
    ...DISTRIBUTION_MANIFEST,
    distribution: {
      ...DISTRIBUTION_MANIFEST.distribution,
      targets: { windows: { x64: true, arm64: true }, macos: { arm64: true } },
    },
  };
  withHost('win32', 'arm64', () => {
    const localCompat = getEchoMusicCompatibility(manifest, {
      kind: 'local',
      platform: 'windows',
      arch: 'x64',
    });
    assert.equal(localCompat.installedPackageMismatch, true);
    assert.match(localCompat.message, /请重新安装适配当前平台的插件包/);
    assert.doesNotMatch(localCompat.message, /插件市场/);

    const marketCompat = getEchoMusicCompatibility(manifest, {
      kind: 'marketplace',
      id: 'official',
      name: '官方源',
      url: 'https://github.com/author/catalog',
      platform: 'windows',
      arch: 'x64',
    });
    assert.equal(marketCompat.installedPackageMismatch, true);
    assert.match(marketCompat.message, /请在插件市场重新安装/);
  });
});

test('全覆盖平台与架构判定与兼容性失败标签', () => {
  const allPlatforms = ['windows', 'macos', 'linux'];
  // 未声明平台或只声明部分平台
  assert.equal(isPluginSupportFullCoverage({ id: 'demo', name: 'demo', version: '1' }), false);
  assert.equal(
    isPluginSupportFullCoverage({
      id: 'demo',
      name: 'demo',
      version: '1',
      requires: { platforms: ['windows', 'macos'] },
    }),
    false,
  );
  // 声明全部平台但未启用分包：全覆盖
  assert.equal(
    isPluginSupportFullCoverage({
      id: 'demo',
      name: 'demo',
      version: '1',
      requires: { platforms: allPlatforms },
    }),
    true,
  );
  // 声明全部平台且每个平台都提供 x64 与 arm64：全覆盖
  const fullTargets = Object.fromEntries(
    allPlatforms.map((platform) => [platform, { x64: true, arm64: true }]),
  );
  assert.equal(
    isPluginSupportFullCoverage({
      id: 'demo',
      name: 'demo',
      version: '1',
      requires: { platforms: allPlatforms },
      distribution: { targets: fullTargets },
    }),
    true,
  );
  // 任一平台缺少一种架构时不算全覆盖
  assert.equal(
    isPluginSupportFullCoverage({
      id: 'demo',
      name: 'demo',
      version: '1',
      requires: { platforms: allPlatforms },
      distribution: { targets: { ...fullTargets, linux: { x64: true, arm64: false } } },
    }),
    false,
  );

  assert.equal(
    getPluginCompatibilityFailureLabel({
      platformIncompatible: false,
      archIncompatible: true,
      installedPackageMismatch: false,
    }),
    '平台不支持',
  );
  assert.equal(
    getPluginCompatibilityFailureLabel({
      platformIncompatible: false,
      archIncompatible: false,
      installedPackageMismatch: true,
    }),
    '需重新安装',
  );
  assert.equal(
    getPluginCompatibilityFailureLabel({
      platformIncompatible: false,
      archIncompatible: false,
      installedPackageMismatch: false,
    }),
    '版本要求',
  );
});

test('manifest dspInstall 布尔类型与 requires.features 交叉依赖校验', () => {
  const base = { id: 'test.dsp', name: 'DSP', version: '1.0.0' };
  assert.equal(validateManifest({ ...base }, ''), '');
  assert.match(
    validateManifest({ ...base, capabilities: { dspInstall: 'yes' } as never }, ''),
    /dspInstall 必须是布尔值/,
  );
  assert.match(
    validateManifest(
      {
        ...base,
        capabilities: { dspInstall: true },
        requires: { features: ['ui.surfaces'] },
      },
      '',
    ),
    /audio\.dsp\.install/,
  );
  assert.equal(
    validateManifest(
      {
        ...base,
        capabilities: { dspInstall: true },
        requires: { features: ['audio.dsp.install'] },
      },
      '',
    ),
    '',
  );
  assert.match(
    validateManifest(
      {
        ...base,
        requires: {
          features: ['audio.dsp.install', 'audio.dsp.removeOnUninstall'],
        },
      },
      '',
    ),
    /audio\.dsp\.removeOnUninstall/,
  );
  // 未知 feature 不判无效，避免跨 Next 插件声明其他特性被拒绝。
  assert.equal(
    validateManifest(
      {
        ...base,
        capabilities: { dspInstall: true },
        requires: { features: ['audio.dsp.install', 'navigation'] },
      },
      '',
    ),
    '',
  );
});
