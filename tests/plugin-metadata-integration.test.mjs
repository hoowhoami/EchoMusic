import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export * from './src/main/plugins/index'; export { getKvStorage } from './src/main/storage/kv'; export { getPlaybackQueueStorage } from './src/main/storage/playbackQueues';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  plugins: [
    {
      name: 'host-fixture',
      setup(builder) {
        builder.onResolve({ filter: /logger$/ }, () => ({
          path: 'logger',
          namespace: 'fixture',
        }));
        builder.onResolve({ filter: /storage\/native$|^\.\/native$/ }, () => ({
          path: 'native',
          namespace: 'fixture',
        }));
        builder.onResolve({ filter: /networkPolicy$/ }, () => ({
          path: 'policy',
          namespace: 'fixture',
        }));
        builder.onResolve({ filter: /media\/audioMetadata$/ }, () => ({
          path: 'audio',
          namespace: 'fixture',
        }));
        builder.onResolve({ filter: /^\.\/(windows|network)$/ }, (args) => {
          // Windows 下 importer 使用反斜杠，必须同时兼容两种分隔符
          if (/[\\/]plugins[\\/]index\.ts$/.test(args.importer))
            return { path: args.path.slice(2), namespace: 'fixture' };
        });
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents: {
            logger: `export default { info(){}, warn(){}, error(){}, debug(){} }; export const isDiagnosticModeActive = () => false;`,
            native: `export const getNativeStorage = () => harness.native;`,
            policy: `export const networkFetch = () => { throw new Error('Unexpected network request'); }; export const registerNetworkSession = async (session) => session; export const resolveNativeProxyUrls = async () => []; export const getManagedNetworkSession = async () => ({}); export const attachProxyLoginHandler = () => {};`,
            audio: `export const readAudioMetadata = async () => ({}); export const resolveAudioTitleAndArtist = () => ({});`,
            windows: `export const closePluginWindows = async (id) => { harness.closedWindows.push(id); };`,
            network: `export const requestPluginNetwork = async () => ({ status: 200, data: {} });`,
          }[args.path],
        }));
      },
    },
  ],
});

const allCapabilities = {
  tcp: true,
  unrestrictedNetwork: true,
  sqlite: true,
  localFiles: true,
  process: true,
  webServer: true,
  backups: true,
};
const writePlugin = async (directory, version = '1.0.0', capabilities = allCapabilities) => {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({ id: 'rgb', name: 'RGB', version, capabilities }),
  );
  await fs.writeFile(join(directory, 'index.js'), 'export function activate() {}');
};

async function fixture(t) {
  const userData = await fs.mkdtemp(join(tmpdir(), 'echo-metadata-test-'));
  const pluginDirectory = join(userData, 'plugins', 'rgb');
  await writePlugin(pluginDirectory);
  const store = new Map([['plugins:enabled', JSON.stringify({ rgb: true })]]);
  const harness = {
    reads: 0,
    scans: 0,
    syncReads: 0,
    closedWindows: [],
    failCopy: false,
    failScan: false,
    confirm: async () => ({ response: 1 }),
  };
  harness.native = {
    kvGet(key) {
      harness.reads++;
      return store.get(key) ?? null;
    },
    kvSet(key, value) {
      store.set(key, value);
    },
    kvDelete(key) {
      store.delete(key);
    },
    kvApplyBatch(payload) {
      for (const item of JSON.parse(payload)) {
        if (item.valueJson === null) store.delete(item.key);
        else store.set(item.key, item.valueJson);
      }
    },
    resetAll() {
      store.clear();
    },
    pluginSqliteCloseByPrefix() {},
    pluginSqliteAll() {
      return JSON.stringify({ rows: [{ n: 1 }], rowCount: 1, truncated: false });
    },
  };
  const app = Object.assign(new EventEmitter(), {
    getPath: (name) => (name === 'temp' ? tmpdir() : userData),
    getVersion: () => '2.3.2',
    isPackaged: false,
  });
  const wrappedFs = { ...syncFs };
  for (const key of ['readdirSync', 'readFileSync', 'statSync', 'existsSync']) {
    wrappedFs[key] = (...args) => {
      harness.syncReads++;
      return syncFs[key](...args);
    };
  }
  const wrappedPromises = {
    ...fs,
    async readdir(path, ...args) {
      if (path === join(userData, 'plugins')) {
        harness.scans++;
        if (harness.failScan) throw new Error('scan failed');
        if (harness.failScanOnce) {
          harness.failScanOnce = false;
          throw new Error('one scan failed');
        }
      }
      return fs.readdir(path, ...args);
    },
    async cp(source, target, ...args) {
      // Windows 下 target 使用反斜杠，必须同时兼容两种分隔符
      if (harness.failCopy && /[\\/]staged$/.test(String(target))) throw new Error('copy failed');
      return fs.cp(source, target, ...args);
    },
  };
  const module = { exports: {} };
  const mockRequire = (id) => {
    if (id === 'electron')
      return {
        app,
        shell: {},
        // showMessageBoxSafely 会先用 BrowserWindow.getAllWindows() 找一个可见窗口
        // 置前；缺少该方法会抛错并被 launchPluginProcess 吞成「提前返回」，
        // 导致等待确认框的用例永久挂起。这里提供一个可见窗口使其立即放行。
        BrowserWindow: {
          getAllWindows: () => [
            { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false },
          ],
        },
        dialog: { showMessageBox: (...args) => harness.confirm(...args) },
      };
    if (id === 'fs') return wrappedFs;
    if (id === 'fs/promises') return wrappedPromises;
    return require(id);
  };
  new Function('require', 'module', 'exports', 'harness', bundle.outputFiles[0].text)(
    mockRequire,
    module,
    module.exports,
    harness,
  );
  const api = module.exports;
  t.after(async () => {
    await api.setPluginSafeMode(true);
    await fs.rm(userData, { recursive: true, force: true });
  });
  await api.refreshPluginMetadata();
  return { api, harness, pluginDirectory, userData };
}

test('HTTP, TCP, SQLite, filesystem and window metadata checks perform no metadata I/O after initialization', async (t) => {
  const { api, harness, pluginDirectory } = await fixture(t);
  const before = { reads: harness.reads, scans: harness.scans, syncReads: harness.syncReads };
  for (let i = 0; i < 100; i++) {
    api.assertPluginTcpAccess('rgb');
    assert.equal(
      (await api.requestPluginNetworkForPlugin('rgb', { url: 'http://localhost' })).status,
      200,
    );
    assert.equal(api.allPluginSqliteForPlugin('rgb', 'rgb:main', 'select 1').ok, true);
    assert.equal((await api.readPluginTextFile('rgb', join(pluginDirectory, 'index.js'))).ok, true);
    assert.equal(api.getPluginDescriptor('rgb').enabled, true);
    assert.equal(api.getPluginDescriptor('missing'), null);
    api.getPluginWindowDescriptor('rgb', 'missing');
    api.listPlugins();
    api.getPluginSafeMode();
  }
  assert.deepEqual(
    { reads: harness.reads, scans: harness.scans, syncReads: harness.syncReads },
    before,
  );
});

test('explicit refresh applies manual capability changes, while an unchanged refresh preserves access', async (t) => {
  const { api, pluginDirectory } = await fixture(t);
  const original = api.getPluginDescriptor('rgb');
  await api.refreshPluginMetadata();
  assert.equal(api.getPluginDescriptor('rgb'), original);
  await writePlugin(pluginDirectory, '2.0.0', {});
  api.assertPluginTcpAccess('rgb'); // Disk changes take effect at the documented refresh boundary.
  await api.refreshPluginMetadata();
  assert.equal(api.getPluginDescriptor('rgb').version, '2.0.0');
  assert.throws(() => api.assertPluginTcpAccess('rgb'), /未声明/);
  await assert.rejects(api.requestPluginNetworkForPlugin('rgb', {}), /未声明/);
  assert.equal(api.allPluginSqliteForPlugin('rgb', 'rgb:main', 'select 1').ok, false);
  assert.equal(api.isPluginAccessCurrent(original), false);
});

test('enabled preferences, raw KV mutations, batches and reset revoke immediately without scans', async (t) => {
  const { api, harness } = await fixture(t);
  const scans = harness.scans;
  const revoked = [];
  api.onPluginAccessRevoked((ids) => revoked.push(...ids));
  assert.equal((await api.setPluginEnabled('rgb', false)).ok, true);
  assert.throws(() => api.assertPluginTcpAccess('rgb'), /未启用/);
  api.replacePluginEnabledPreference('rgb', true);
  api.assertPluginTcpAccess('rgb');
  api.getKvStorage().set('plugins:safe-mode', true);
  assert.throws(() => api.assertPluginTcpAccess('rgb'), /安全模式/);
  api.getKvStorage().delete('plugins:safe-mode');
  api.getKvStorage().applyBatch([{ key: 'plugins:enabled', value: { rgb: false } }]);
  assert.throws(() => api.assertPluginTcpAccess('rgb'), /未启用/);
  api.replacePluginEnabledPreference('rgb', true);
  api.getPlaybackQueueStorage().resetAll();
  assert.throws(() => api.assertPluginTcpAccess('rgb'), /未启用/);
  assert.equal(harness.scans, scans);
  assert(revoked.length >= 4);
});

test('real local install/update and uninstall publish current metadata before returning', async (t) => {
  const { api, userData } = await fixture(t);
  const source = join(userData, 'source');
  await writePlugin(source, '2.0.0', { localFiles: true });
  const result = await api.installPluginsFromLocal([source], { enableAfterInstall: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(api.getPluginDescriptor('rgb').version, '2.0.0');
  assert.throws(() => api.assertPluginTcpAccess('rgb'), /未声明/);
  assert.equal((await api.uninstallPlugin('rgb')).ok, true);
  assert.equal(api.getPluginDescriptor('rgb'), null);
  await api.refreshPluginMetadata();
  assert.equal(api.getPluginDescriptor('rgb'), null);
});

test('distribution install records host platform/arch and blocks loading after arch switch until reinstall', async (t) => {
  const originalPlatform = process.platform;
  const originalArch = process.arch;
  const setHost = (platform, arch) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  };
  try {
    setHost('win32', 'x64');
    const { api, userData } = await fixture(t);
    const source = join(userData, 'dist-source');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(
      join(source, 'manifest.json'),
      JSON.stringify({
        id: 'rgb',
        name: 'RGB',
        version: '2.0.0',
        requires: { platforms: ['windows', 'macos'] },
        distribution: {
          templateUrl: 'https://example.com/{$plugins.id}-{$plugins.platform}-{$plugins.arch}.zip',
          targets: { windows: { x64: true, arm64: true }, macos: { arm64: true } },
        },
      }),
    );
    await fs.writeFile(join(source, 'index.js'), 'export function activate() {}');

    const installed = await api.installPluginsFromLocal([source], { enableAfterInstall: true });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    const x64Descriptor = api.getPluginDescriptor('rgb');
    assert.equal(x64Descriptor.installSource.platform, 'windows');
    assert.equal(x64Descriptor.installSource.arch, 'x64');
    assert.equal(x64Descriptor.compatibility.installedPackageMismatch, false);
    assert.equal(x64Descriptor.enabled, true);

    // 宿主换成 arm64 构建：manifest 支持 arm64，但已装的是 x64 包，必须停用并提示重新安装
    setHost('win32', 'arm64');
    await api.refreshPluginMetadata();
    const arm64Descriptor = api.getPluginDescriptor('rgb');
    assert.equal(arm64Descriptor.compatibility.archIncompatible, false);
    assert.equal(arm64Descriptor.compatibility.installedPackageMismatch, true);
    assert.equal(arm64Descriptor.compatibility.compatible, false);
    assert.equal(arm64Descriptor.enabled, false);
    assert.match(arm64Descriptor.compatibility.message, /重新安装/);
    assert.doesNotMatch(arm64Descriptor.compatibility.message, /插件市场/);
    assert.equal((await api.setPluginEnabled('rgb', true)).ok, false);
    assert.throws(() => api.assertPluginTcpAccess('rgb'), /重新安装|不匹配/);
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    Object.defineProperty(process, 'arch', { value: originalArch, configurable: true });
  }
});

test('targets without templateUrl shares default package across arches and is not disabled after arch switch', async (t) => {
  const originalPlatform = process.platform;
  const originalArch = process.arch;
  const setHost = (platform, arch) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  };
  try {
    setHost('win32', 'x64');
    const { api, userData } = await fixture(t);
    const source = join(userData, 'targets-only-source');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(
      join(source, 'manifest.json'),
      JSON.stringify({
        id: 'rgb',
        name: 'RGB',
        version: '2.0.0',
        requires: { platforms: ['windows'] },
        distribution: {
          targets: { windows: { x64: true, arm64: true } },
        },
      }),
    );
    await fs.writeFile(join(source, 'index.js'), 'export function activate() {}');

    const installed = await api.installPluginsFromLocal([source], { enableAfterInstall: true });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    assert.equal(api.getPluginDescriptor('rgb').installSource.arch, 'x64');

    // 无模板时各架构使用同一默认下载地址，换到 arm64 后已装包继续兼容并保持启用
    setHost('win32', 'arm64');
    await api.refreshPluginMetadata();
    const descriptor = api.getPluginDescriptor('rgb');
    assert.equal(descriptor.compatibility.installedPackageMismatch, false);
    assert.equal(descriptor.compatibility.compatible, true);
    assert.equal(descriptor.enabled, true);
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    Object.defineProperty(process, 'arch', { value: originalArch, configurable: true });
  }
});

test('staging failure preserves the running old version; later mutation revokes its context', async (t) => {
  const { api, harness, pluginDirectory, userData } = await fixture(t);
  const source = join(userData, 'source');
  const old = api.getPluginDescriptor('rgb');
  await writePlugin(source, '2.0.0');
  harness.failCopy = true;
  const failed = await api.installPluginsFromLocal([source], { enableAfterInstall: true });
  assert.equal(failed.ok, false);
  api.assertPluginTcpAccess('rgb');
  assert.equal(api.getPluginDescriptor('rgb').version, '1.0.0');
  assert.equal(api.isPluginAccessCurrent(old), true);
  harness.failCopy = false;
  await api.withPluginMetadataMutation('rgb', async () => {
    await writePlugin(pluginDirectory);
    api.replacePluginEnabledPreference('rgb', true);
  });
  api.assertPluginTcpAccess('rgb');
  assert.equal(api.getPluginDescriptor('rgb').version, '1.0.0');
  assert.equal(api.isPluginAccessCurrent(old), false);
});

test('refresh failure rolls back files, metadata and the previous disabled preference', async (t) => {
  const { api, harness, userData } = await fixture(t);
  api.replacePluginEnabledPreference('rgb', false);
  const old = api.getPluginDescriptor('rgb');
  const source = join(userData, 'source');
  await writePlugin(source, '2.0.0');
  harness.failScanOnce = true;
  const result = await api.installPluginsFromLocal([source], { enableAfterInstall: true });
  assert.equal(result.ok, false);
  assert.equal(api.getPluginDescriptor('rgb').version, '1.0.0');
  assert.equal(api.getPluginDescriptor('rgb').enabled, false);
  assert.equal(api.isPluginAccessCurrent(old), false);
  assert.throws(() => api.assertPluginTcpAccess('rgb'), /未启用/);
});

test('permission revoked while the process consent dialog is open prevents a late launch', async (t) => {
  const { api, harness, pluginDirectory } = await fixture(t);
  // 用 .exe 扩展名让用例同时适用于 Windows（白名单 .exe/.com）与 POSIX
  // （只检查执行位）。用例在确认框阶段就会被权限撤销拦截，不会真的 spawn。
  const helper = join(pluginDirectory, 'helper.exe');
  await fs.writeFile(helper, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  let confirm;
  let opened;
  const waiting = new Promise((resolve) => {
    opened = resolve;
  });
  harness.confirm = () => {
    opened();
    return new Promise((resolve) => {
      confirm = resolve;
    });
  };
  const launch = api.launchPluginProcess('rgb', { executable: 'helper.exe' });
  // 若 launch 在弹框前就提前返回（例如可执行文件校验失败），await waiting 会永久
  // 挂起且没有诊断信息；这里让提前返回立即变成可读错误。
  await Promise.race([
    waiting,
    launch.then((early) => {
      throw new Error(`launch finished before the consent dialog: ${JSON.stringify(early)}`);
    }),
  ]);
  await api.setPluginEnabled('rgb', false);
  confirm({ response: 0 });
  const result = await launch;
  assert.equal(result.ok, false);
  assert.match(result.error, /权限已失效/);
});

const failureRecord = (extra = {}) => ({
  reason: 'activation-error',
  message: '主题类型无效',
  createdAt: 123456,
  ...extra,
});

test('refresh removes uninstalled failure IDs and persists only remaining installed IDs', async (t) => {
  const { api } = await fixture(t);
  api.reportPluginFailure(failureRecord({ pluginId: 'removed-theme', pluginIds: ['rgb'] }));
  const result = await api.refreshPluginMetadata();
  assert.deepEqual(result.lastFailure, failureRecord({ pluginIds: ['rgb'] }));
  assert.deepEqual(api.getKvStorage().get('plugins:last-failure'), result.lastFailure);
  api.reportPluginFailure(failureRecord({ pluginId: 'removed-theme' }));
  assert.equal((await api.refreshPluginMetadata()).lastFailure, null);
  assert.equal(api.getKvStorage().get('plugins:last-failure'), null);
});

test('uninstall preserves diagnostics belonging to other installed plugins', async (t) => {
  const { api, userData } = await fixture(t);
  const other = join(userData, 'plugins', 'other');
  await writePlugin(other);
  await fs.writeFile(
    join(other, 'manifest.json'),
    JSON.stringify({ id: 'other', name: 'Other', version: '1.0.0' }),
  );
  await api.refreshPluginMetadata();
  api.reportPluginFailure(failureRecord({ pluginIds: ['rgb', 'other'] }));
  assert.equal((await api.uninstallPlugin('rgb')).ok, true);
  assert.deepEqual(api.getPluginLastFailure(), failureRecord({ pluginIds: ['other'] }));
});

test('failed scans preserve diagnostics and anonymous errors remain manually clearable', async (t) => {
  const { api, harness } = await fixture(t);
  const failure = failureRecord({ pluginId: 'removed-theme' });
  api.reportPluginFailure(failure);
  harness.failScan = true;
  await assert.rejects(api.refreshPluginMetadata(), /scan failed/);
  assert.deepEqual(api.getPluginLastFailure(), failure);
  harness.failScan = false;
  api.reportPluginFailure(failureRecord());
  assert.deepEqual((await api.refreshPluginMetadata()).lastFailure, failureRecord());
  assert.equal(api.clearPluginFailureRecord().ok, true);
  assert.equal(api.getPluginLastFailure(), null);
});

test('a refresh during plugin replacement keeps its failure until the mutation completes', async (t) => {
  const { api, pluginDirectory } = await fixture(t);
  api.reportPluginFailure(failureRecord({ pluginId: 'rgb' }));
  await api.withPluginMetadataMutation('rgb', async () => {
    await fs.rm(pluginDirectory, { recursive: true });
    await api.refreshPluginMetadata();
    assert.equal(api.getPluginLastFailure()?.pluginId, 'rgb');
    await writePlugin(pluginDirectory);
  });
  assert.equal(api.getPluginLastFailure()?.pluginId, 'rgb');
});
