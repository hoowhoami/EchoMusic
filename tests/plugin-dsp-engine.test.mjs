import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import {
  PLUGIN_DSP_INSTALL_FEATURE,
  PLUGIN_DSP_REMOVE_ON_UNINSTALL_FEATURE,
  validatePluginFeaturesRequirement,
} from '../src/shared/plugins.ts';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../src/main/plugins/dspEngines.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'cjs', target: 'node22' });

const createMemoryKv = () => {
  const map = new Map();
  return {
    map,
    get(key) {
      const value = map.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    set(key, value) {
      map.set(key, structuredClone(value));
    },
    delete(key) {
      map.delete(key);
    },
  };
};

const loadModule = () => {
  const mod = { exports: {} };
  const localRequire = (id) => {
    if (id === 'fs/promises' || id === 'path') return require(id);
    if (id === '../../shared/plugins') {
      return { PLUGIN_DSP_REMOVE_ON_UNINSTALL_FEATURE: 'audio.dsp.removeOnUninstall' };
    }
    if (id === '../storage/kv') return { getKvStorage: () => ({}) };
    if (id === '../ipc/dialogHost') return { showMessageBoxSafely: async () => ({ response: 1 }) };
    if (id === '../logger') return { warn() {} };
    if (id === './common') {
      return {
        PLUGIN_DSP_INSTALL_CONSENTS_KEY: 'plugins:dsp-install-consents',
        PLUGIN_DSP_PENDING_RELEASES_KEY: 'plugins:pending-dsp-releases',
        normalizePluginId: (value) =>
          String(value ?? '')
            .trim()
            .replace(/[^a-zA-Z0-9._-]/g, ''),
      };
    }
    if (id === './path') {
      return {
        isPathInside: (parent, target) => {
          const diff = path.relative(parent, target);
          return diff === '' || (!!diff && !diff.startsWith('..') && !path.isAbsolute(diff));
        },
        resolvePluginFile: (dir, file) => path.resolve(dir, String(file ?? '').trim()),
      };
    }
    if (id === '../player/dspProviderRegistry') {
      return {
        getActiveDspProviderDisplayName: (record) => {
          const name = JSON.parse(record.manifestJson || '{}').displayName;
          return typeof name === 'string' && name.trim() ? name.trim() : record.providerId;
        },
        getExclusiveDspProviderIds: (records, pluginId) =>
          records
            .filter((record) => {
              const owners = record.pluginOwners ?? [];
              return owners.length === 1 && owners[0] === pluginId;
            })
            .map((record) => record.providerId),
        installBundledActiveDspProvider: async () => {
          throw new Error('测试必须注入 installBundled');
        },
        listActiveDspProviders: async () => [],
        releasePluginDspProviders: async () => [],
      };
    }
    return require(id);
  };
  new Function('require', 'module', 'exports', code)(localRequire, mod, mod.exports);
  return mod.exports;
};

const lib = loadModule();

const fixture = async (overrides = {}) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'echo-plugin-dsp-'));
  const libRelative = `engines/dsp.${process.platform === 'win32' ? 'dll' : process.platform === 'darwin' ? 'dylib' : 'so'}`;
  const libPath = path.join(directory, libRelative);
  await fs.mkdir(path.dirname(libPath), { recursive: true });
  await fs.writeFile(libPath, 'bundled-dsp-library');
  const digest = createHash('sha256').update('bundled-dsp-library').digest('hex');

  const plugin = {
    id: 'test.dsp',
    name: '测试音效插件',
    version: '1.2.0',
    directory,
    enabled: true,
    invalid: false,
    compatibility: { compatible: true },
    manifest: {
      id: 'test.dsp',
      name: '测试音效插件',
      version: '1.2.0',
      capabilities: { dspInstall: true },
      requires: {
        features: [
          PLUGIN_DSP_INSTALL_FEATURE,
          ...(overrides.removeOnUninstall ? [PLUGIN_DSP_REMOVE_ON_UNINSTALL_FEATURE] : []),
        ],
      },
    },
  };
  const kv = overrides.kv ?? createMemoryKv();
  const prompts = [];
  const installs = [];
  const releases = [];
  const deps = {
    findPlugin: (id) =>
      overrides.getPlugin ? overrides.getPlugin(id, plugin) : id === plugin.id ? plugin : null,
    getPluginSafeMode: () => overrides.safeMode?.() ?? false,
    getCompatibilityError: (item) => (item.compatibility.compatible ? '' : '版本不兼容'),
    kv: () => kv,
    platform: overrides.platform ?? process.platform,
    confirm:
      overrides.confirm ??
      (async (options) => {
        prompts.push(options);
        return { response: overrides.allow === false ? 1 : 0 };
      }),
    installBundled:
      overrides.installBundled ??
      (async (input) => {
        installs.push(input);
        return { id: 'dsp-one', name: 'One DSP', version: '0.9.0' };
      }),
    listProviders: async () => overrides.records ?? [],
    releaseProviders:
      overrides.releaseProviders ??
      (async (pluginId, remove) => {
        releases.push({ pluginId, remove });
        return [`removed-${pluginId}`];
      }),
  };
  return {
    plugin,
    kv,
    prompts,
    installs,
    releases,
    digest,
    libRelative,
    api: lib.createPluginDspEngineApi(deps),
    deps,
  };
};

test('manifest features 与 dspInstall 交叉校验及未知 feature 容忍', () => {
  assert.equal(validatePluginFeaturesRequirement(undefined, false), '');
  assert.equal(validatePluginFeaturesRequirement(['ui.surfaces'], false), '');
  assert.match(validatePluginFeaturesRequirement(undefined, true), /audio\.dsp\.install/);
  assert.match(validatePluginFeaturesRequirement([PLUGIN_DSP_INSTALL_FEATURE], true), /^$/);
  assert.match(
    validatePluginFeaturesRequirement(['audio.dsp.install', 'audio.dsp.install'], false),
    /重复/,
  );
  assert.match(
    validatePluginFeaturesRequirement(
      ['audio.dsp.removeOnUninstall', PLUGIN_DSP_INSTALL_FEATURE],
      false,
    ),
    /audio\.dsp\.removeOnUninstall/,
  );
});

test('包内路径、摘要与平台后缀纯校验拒绝逃逸和非本平台库', () => {
  const root = path.resolve('/tmp/plugin');
  const sha = 'a'.repeat(64);
  for (const bad of [
    '../engine.dll',
    './engine.dll',
    'engines/../engine.dll',
    'C:/engine.dll',
    '/abs/engine.dll',
    'engines\\engine.dll',
    'engines//engine.dll',
    'engine\u200b.dll',
    '',
  ]) {
    const result = lib.validateBundledDspRequest({
      relativePath: bad,
      sha256: sha,
      packageRoot: root,
      platform: 'win32',
    });
    assert.equal(result.ok, false, bad);
  }
  assert.equal(
    lib.validateBundledDspRequest({
      relativePath: 'engines/a.dll',
      sha256: 'xyz',
      packageRoot: root,
      platform: 'win32',
    }).code,
    'InvalidArgument',
  );
  assert.equal(
    lib.validateBundledDspRequest({
      relativePath: 'engines/a.dll',
      sha256: sha,
      packageRoot: root,
      platform: 'darwin',
    }).code,
    'InvalidArgument',
  );
  assert.equal(
    lib.validateBundledDspRequest({
      relativePath: 'engines/a.dll',
      sha256: sha.toUpperCase(),
      packageRoot: root,
      platform: 'win32',
    }).digest,
    sha,
  );
});

test('installDspEngine 能力优先门禁、参数校验与成功返回固定三键', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.plugin.directory, { recursive: true, force: true }));

  // 未声明能力时即使参数完全非法也报 CapabilityDenied，不弹窗。
  f.plugin.manifest.capabilities.dspInstall = false;
  const denied = await f.api.installDspEngine(f.plugin.id, 'x', '');
  assert.equal(denied.code, 'CapabilityDenied');
  assert.equal(f.prompts.length, 0);

  f.plugin.manifest.capabilities.dspInstall = true;
  assert.equal(
    (await f.api.installDspEngine(f.plugin.id, '../a.dll', f.digest)).code,
    'InvalidArgument',
  );
  assert.equal(
    (await f.api.installDspEngine(f.plugin.id, f.libRelative, 'bad')).code,
    'InvalidArgument',
  );
  assert.equal(f.prompts.length, 0);

  // 用户拒绝 -> PermissionDenied，不进入安装器。
  const denyApi = lib.createPluginDspEngineApi({
    ...f.deps,
    confirm: async (options) => {
      f.prompts.push(options);
      return { response: 1 };
    },
  });
  const rejected = await denyApi.installDspEngine(f.plugin.id, f.libRelative, f.digest);
  assert.equal(rejected.code, 'PermissionDenied');
  assert.equal(rejected.canceled, true);
  assert.equal(f.installs.length, 0);

  const result = await f.api.installDspEngine(f.plugin.id, f.libRelative, f.digest.toUpperCase());
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result.engine).sort(), ['id', 'name', 'version']);
  assert.deepEqual(result.engine, { id: 'dsp-one', name: 'One DSP', version: '0.9.0' });
  assert.equal(f.prompts.length, 2); // 前一次拒绝一次，本次一次
  assert.equal(f.installs.length, 1);
  assert.equal(f.installs[0].ownerPluginId, f.plugin.id);
  assert.equal(f.installs[0].sha256, f.digest);

  // 同版本同路径同摘要重复安装不再弹授权；摘要变化重新授权。
  assert.equal((await f.api.installDspEngine(f.plugin.id, f.libRelative, f.digest)).ok, true);
  assert.equal(f.prompts.length, 2);
  assert.equal((await f.api.installDspEngine(f.plugin.id, f.libRelative, 'b'.repeat(64))).ok, true);
  assert.equal(f.prompts.length, 3);

  // 弹窗文本包含 SHA-256 与独占卸载提示。
  assert.match(f.prompts[0].detail, /SHA-256/);
  assert.match(f.prompts[0].detail, /独占的引擎/);
  assert.deepEqual(f.prompts[0].buttons, ['允许并记住', '取消']);
});

test('授权等待期间插件停用/会话失效不写授权记录也不安装', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.plugin.directory, { recursive: true, force: true }));
  const api = lib.createPluginDspEngineApi({
    ...f.deps,
    confirm: async () => {
      f.plugin.enabled = false;
      return { response: 0 };
    },
  });
  const result = await api.installDspEngine(f.plugin.id, f.libRelative, f.digest);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PermissionDenied');
  assert.equal(result.canceled, true);
  assert.equal(f.installs.length, 0);
  const consents = f.kv.get('plugins:dsp-install-consents');
  assert.deepEqual(consents ?? {}, {});
});

test('安装中插件被停用导致守卫拒绝时不写入引擎，活动异哈希 Busy 码透传', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.plugin.directory, { recursive: true, force: true }));
  const api = lib.createPluginDspEngineApi({
    ...f.deps,
    installBundled: async (input) => {
      // 模拟复制/检查期间用户停用插件，宿主守卫在提交前返回 false。
      f.plugin.enabled = false;
      assert.equal(input.isPermitted(), false);
      throw Object.assign(new Error('音效引擎安装已取消或引擎正在使用'), { code: 'InstallFailed' });
    },
  });
  const result = await api.installDspEngine(f.plugin.id, f.libRelative, f.digest);
  assert.equal(result.code, 'InstallFailed');

  f.plugin.enabled = true;
  const busyApi = lib.createPluginDspEngineApi({
    ...f.deps,
    installBundled: async () => {
      throw Object.assign(new Error('正在使用的音效引擎不能替换为不同版本'), { code: 'Busy' });
    },
  });
  const busy = await busyApi.installDspEngine(f.plugin.id, f.libRelative, f.digest);
  assert.equal(busy.code, 'Busy');
});

test('取消标志只认结构化 canceled 字段而不匹配错误文案', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.plugin.directory, { recursive: true, force: true }));

  // message 不含「取消/失效」但带 canceled: true -> 识别为取消。
  const markedApi = lib.createPluginDspEngineApi({
    ...f.deps,
    installBundled: async () => {
      throw Object.assign(new Error('Operation aborted by host'), {
        code: 'PermissionDenied',
        canceled: true,
      });
    },
  });
  const marked = await markedApi.installDspEngine(f.plugin.id, f.libRelative, f.digest);
  assert.equal(marked.code, 'PermissionDenied');
  assert.equal(marked.canceled, true);

  // message 含「取消」但无 canceled 字段 -> 不凭文案判为取消。
  const unmarkedApi = lib.createPluginDspEngineApi({
    ...f.deps,
    installBundled: async () => {
      throw Object.assign(new Error('权限校验未通过：用户未取消但服务端拒绝'), {
        code: 'PermissionDenied',
      });
    },
  });
  const unmarked = await unmarkedApi.installDspEngine(f.plugin.id, f.libRelative, f.digest);
  assert.equal(unmarked.code, 'PermissionDenied');
  assert.notEqual(unmarked.canceled, true);
});

test('卸载预览只列独占引擎并按 feature 默认勾选；释放 pending 可重放且跳过仍安装插件', async (t) => {
  const f = await fixture({ removeOnUninstall: true });
  t.after(() => fs.rm(f.plugin.directory, { recursive: true, force: true }));
  const records = [
    {
      providerId: 'solo',
      pluginOwners: [f.plugin.id],
      manifestJson: JSON.stringify({ displayName: '独占音效' }),
    },
    {
      providerId: 'shared',
      pluginOwners: [f.plugin.id, 'other'],
      manifestJson: JSON.stringify({ displayName: '共享音效' }),
    },
    { providerId: 'manual', manifestJson: JSON.stringify({ displayName: '手动音效' }) },
  ];
  const api = lib.createPluginDspEngineApi({ ...f.deps, listProviders: async () => records });
  assert.deepEqual(await api.getUninstallEngines(f.plugin.id), {
    names: ['独占音效'],
    checked: true,
  });

  // 释放失败 -> pending 保留，重放时完成。
  let failOnce = true;
  const flakyApi = lib.createPluginDspEngineApi({
    ...f.deps,
    findPlugin: () => null, // 模拟插件目录已删除（卸载已提交）
    releaseProviders: async (pluginId, remove) => {
      f.releases.push({ pluginId, remove });
      if (failOnce) throw new Error('未能停用音效引擎');
      return ['solo'];
    },
  });
  lib.writePendingPluginDspRelease(f.plugin.id, true, f.kv);
  await assert.rejects(flakyApi.releaseAfterUninstall(f.plugin.id, true));
  assert.equal(f.kv.get('plugins:pending-dsp-releases')[f.plugin.id], true);

  // 插件若仍处于已安装状态，重放直接清除 pending 而不释放引擎。
  const stillInstalledApi = lib.createPluginDspEngineApi({
    ...f.deps,
    findPlugin: (_id, p = f.plugin) => p,
  });
  await stillInstalledApi.replayPendingReleases();
  assert.deepEqual(f.kv.get('plugins:pending-dsp-releases') ?? {}, {});
  assert.equal(f.releases.length, 1);

  // 插件已卸载 -> 重放执行并清除 pending。
  f.plugin.enabled = false;
  lib.writePendingPluginDspRelease(f.plugin.id, false, f.kv);
  const realUninstalledApi = lib.createPluginDspEngineApi({
    ...f.deps,
    findPlugin: () => null,
    releaseProviders: async (pluginId, remove) => {
      f.releases.push({ pluginId, remove });
      return [];
    },
  });
  await realUninstalledApi.replayPendingReleases();
  assert.deepEqual(f.kv.get('plugins:pending-dsp-releases') ?? {}, {});
  assert.deepEqual(f.releases.at(-1), { pluginId: f.plugin.id, remove: false });

  // 未声明默认勾选 feature 时 checked=false。
  f.plugin.manifest.requires.features = [PLUGIN_DSP_INSTALL_FEATURE];
  const uncheckedApi = lib.createPluginDspEngineApi({
    ...f.deps,
    listProviders: async () => records,
  });
  assert.deepEqual(await uncheckedApi.getUninstallEngines(f.plugin.id), {
    names: ['独占音效'],
    checked: false,
  });
});

test('前端 ctx.audio.installDspEngine 未声明能力同步抛错且不触达桥接 IPC', async () => {
  const ctxSource = readFileSync(
    new URL('../src/renderer/plugins/runtime/contextApis.ts', import.meta.url),
    'utf8',
  );
  const { code: ctxCode } = transformSync(ctxSource, {
    loader: 'ts',
    format: 'cjs',
    target: 'node22',
  });
  const calls = [];
  const fakeWindow = {
    electron: {
      plugins: {
        installDspEngine: async (pluginId, path, sha) => {
          calls.push([pluginId, path, sha]);
          return { id: 'p', name: 'DSP', version: '1' };
        },
      },
    },
  };
  const mod2 = { exports: {} };
  new Function('require', 'module', 'exports', 'window', ctxCode)(
    () => ({}),
    mod2,
    mod2.exports,
    fakeWindow,
  );
  const createAudioApi = mod2.exports.createAudioApi;
  const plainDescriptor = {
    id: 'plain',
    manifest: { capabilities: { audioSpectrum: true } },
  };
  const plainApi = createAudioApi(plainDescriptor, { addDisposable: () => {} });
  assert.throws(() => plainApi.installDspEngine('x', ''), /音效引擎安装能力/);
  assert.equal(calls.length, 0);

  const dspDescriptor = {
    id: 'dsp-plugin',
    manifest: { capabilities: { dspInstall: true } },
  };
  const dspApi = createAudioApi(dspDescriptor, { addDisposable: () => {} });
  const result = await dspApi.installDspEngine('engines/a.dll', 'ab'.repeat(32));
  assert.deepEqual(result, { id: 'p', name: 'DSP', version: '1' });
  assert.deepEqual(calls, [['dsp-plugin', 'engines/a.dll', 'ab'.repeat(32)]]);
});
