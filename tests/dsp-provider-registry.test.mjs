import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const source = readFileSync(
  new URL('../src/main/player/dspProviderRegistry.ts', import.meta.url),
  'utf8',
);
const { code } = transformSync(source, { loader: 'ts', format: 'cjs', target: 'node22' });
const module = { exports: {} };
new Function('require', 'module', 'exports', code)(require, module, module.exports);
const {
  DspProviderRegistry,
  getExclusiveDspProviderIds,
  hasDspProviderInstallation,
  installBundledActiveDspProvider,
  releasePluginDspProviders,
  setActiveDspProviderRegistry,
} = module.exports;

const inspection = async (filePath) => {
  const [providerId, providerVersion = '1'] = (await readFile(filePath, 'utf8')).trim().split('|');
  return {
    providerId,
    providerVersion,
    latencyFrames: 0,
    preferredBlockFrames: 512,
    maxChannels: 2,
    manifestJson: JSON.stringify({ schemaVersion: 1, displayName: providerId }),
    stateJson: '{}',
  };
};

const exists = (filePath) =>
  stat(filePath)
    .then(() => true)
    .catch(() => false);

const waitFor = async (predicate) => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('condition was not satisfied');
};

const fixture = async (inspectProvider = inspection, reportIssue) => {
  const workspace = await mkdtemp(join(tmpdir(), 'echo-dsp-registry-'));
  const root = join(workspace, 'dsp-providers');
  await mkdir(root, { recursive: true });
  return {
    workspace,
    root,
    registry: new DspProviderRegistry(root, inspectProvider, reportIssue),
  };
};

const sourceFile = async (workspace, directory, name, contents) => {
  const filePath = join(workspace, directory, name);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
  return filePath;
};

const providerDirectory = (root, providerId) =>
  join(root, createHash('sha256').update(providerId).digest('hex'));

const metadata = (providerId, contentHash, extension = '.dll') => ({
  schemaVersion: 1,
  providerId,
  current: {
    contentHash,
    extension,
    originalFileName: 'Provider.dll',
    importedAt: Date.now(),
    inspection: {
      providerId,
      providerVersion: '1',
      latencyFrames: 0,
      preferredBlockFrames: 512,
      maxChannels: 2,
      manifestJson: '{}',
      stateJson: '{}',
    },
  },
});

test('providerId is the identity and identical content is stored once', async () => {
  let inspectionCount = 0;
  const { workspace, root, registry } = await fixture(async (filePath) => {
    inspectionCount += 1;
    return await inspection(filePath);
  });
  const selected = await sourceFile(workspace, 'downloads', 'FriendlyName.dll', 'engine.alpha|1');
  const first = await registry.prepareImport(selected);
  await registry.commit(first);
  const repeated = await registry.prepareImport(selected);

  assert.equal(first.providerId, 'engine.alpha');
  assert.equal(first.path, repeated.path);
  assert.equal(inspectionCount, 1);
  assert.equal(
    first.contentHash,
    createHash('sha256')
      .update(await readFile(first.path))
      .digest('hex'),
  );
  assert.notEqual(first.originalFileName, first.path.split('/').at(-1));
  const installed = await registry.list();
  assert.equal(installed.length, 1);
  assert.equal(installed[0].providerId, 'engine.alpha');
  const versionFiles = (await readdir(dirname(first.path))).filter((name) => name.endsWith('.dll'));
  assert.deepEqual(versionFiles, [`${first.contentHash}.dll`]);
  assert.ok(first.path.startsWith(root));
});

test('different provider IDs with the same source filename do not collide', async () => {
  const { workspace, registry } = await fixture();
  const left = await sourceFile(workspace, 'left', 'Provider.dll', 'engine.left|1');
  const right = await sourceFile(workspace, 'right', 'Provider.dll', 'engine.right|1');
  await registry.commit(await registry.prepareImport(left));
  await registry.commit(await registry.prepareImport(right));

  const installed = await registry.list();
  assert.deepEqual(
    installed.map((provider) => provider.providerId),
    ['engine.left', 'engine.right'],
  );
  assert.notEqual(installed[0].path, installed[1].path);
});

test('a new content hash replaces one provider version and retires the old file', async () => {
  const { workspace, registry } = await fixture();
  const v1 = await sourceFile(workspace, 'v1', 'Provider.dll', 'engine.update|1');
  const old = await registry.commit(await registry.prepareImport(v1));
  const v2 = await sourceFile(workspace, 'v2', 'Renamed.dll', 'engine.update|2');
  const current = await registry.commit(await registry.prepareImport(v2));

  assert.notEqual(old.contentHash, current.contentHash);
  assert.equal((await registry.list())[0].providerVersion, '2');
  await waitFor(async () => !(await exists(old.path)));
  assert.equal(await exists(current.path), true);
});

test('failed activation can roll metadata and files back to the previous version', async () => {
  const { workspace, registry } = await fixture();
  const v1 = await sourceFile(workspace, 'v1', 'Provider.dll', 'engine.rollback|1');
  const previous = await registry.commit(await registry.prepareImport(v1));
  const v2 = await sourceFile(workspace, 'v2', 'Provider.dll', 'engine.rollback|2');
  const candidate = await registry.prepareImport(v2);
  await registry.commit(candidate, false);
  await registry.rollback(candidate, previous);

  const installed = await registry.list();
  assert.equal(installed[0].contentHash, previous.contentHash);
  assert.equal(installed[0].providerVersion, '1');
  await waitFor(async () => !(await exists(candidate.path)));
  assert.equal(await exists(previous.path), true);
});

test('failed first activation removes only its own valid candidate metadata and file', async () => {
  const { workspace, registry } = await fixture();
  const source = await sourceFile(workspace, 'first', 'Provider.dll', 'engine.first-failure|1');
  const candidate = await registry.prepareImport(source);
  await registry.commit(candidate, false);
  await registry.rollback(candidate, null);

  assert.equal(await registry.current(candidate.providerId), null);
  await waitFor(async () => !(await exists(candidate.path)));
});

test('rollback preserves a candidate if its metadata became unreadable', async () => {
  const { workspace, registry } = await fixture(inspection, () => undefined);
  const source = await sourceFile(workspace, 'first', 'Provider.dll', 'engine.rollback-corrupt|1');
  const candidate = await registry.prepareImport(source);
  await registry.commit(candidate, false);
  await writeFile(join(dirname(candidate.path), 'provider.json'), '{corrupt');
  await registry.rollback(candidate, null);

  assert.equal(await exists(candidate.path), true);
  assert.equal(await exists(join(dirname(candidate.path), 'provider.json')), true);
});

test('legacy flat files migrate and remain resolvable from their saved path', async () => {
  const { root, registry } = await fixture();
  const legacyPath = join(root, 'LegacyName.dll');
  await writeFile(legacyPath, 'engine.legacy|1');
  const [installed] = await registry.list();

  assert.equal(installed.providerId, 'engine.legacy');
  assert.notEqual(installed.path, legacyPath);
  assert.deepEqual(installed.legacyPaths, [legacyPath]);
  assert.equal(await exists(legacyPath), false);
  assert.equal(await exists(installed.path), true);
});

test('deleting by providerId removes the logical record and retires its version', async () => {
  const { workspace, registry } = await fixture();
  const source = await sourceFile(workspace, 'downloads', 'Provider.dll', 'engine.delete|1');
  const installed = await registry.commit(await registry.prepareImport(source));
  await registry.delete(installed.providerId);

  assert.deepEqual(await registry.list(), []);
  await waitFor(async () => !(await exists(installed.path)));
});

test('startup garbage collection retires an interrupted orphan version', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'echo-dsp-registry-'));
  const root = join(workspace, 'dsp-providers');
  const orphan = join(root, 'interrupted-provider', 'old-version.dll');
  await mkdir(dirname(orphan), { recursive: true });
  await writeFile(orphan, 'orphan');

  const registry = new DspProviderRegistry(root, inspection);
  await registry.current('missing-provider');
  await waitFor(async () => !(await exists(orphan)));
});

test('corrupt and unsupported metadata preserve every provider binary and report once', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'echo-dsp-registry-'));
  const root = join(workspace, 'dsp-providers');
  const corruptDirectory = providerDirectory(root, 'engine.corrupt');
  const futureDirectory = providerDirectory(root, 'engine.future');
  const corruptBinary = join(corruptDirectory, `${'a'.repeat(64)}.dll`);
  const futureBinary = join(futureDirectory, `${'b'.repeat(64)}.dll`);
  await mkdir(corruptDirectory, { recursive: true });
  await mkdir(futureDirectory, { recursive: true });
  await writeFile(corruptBinary, 'corrupt-binary');
  await writeFile(futureBinary, 'future-binary');
  await writeFile(join(corruptDirectory, 'provider.json'), '{truncated');
  await writeFile(
    join(futureDirectory, 'provider.json'),
    JSON.stringify({ ...metadata('engine.future', 'b'.repeat(64)), schemaVersion: 2 }),
  );
  const reports = [];
  const registry = new DspProviderRegistry(root, inspection, (message) => reports.push(message));

  assert.deepEqual(await registry.list(), []);
  assert.deepEqual(await registry.list(), []);
  assert.equal(await exists(corruptBinary), true);
  assert.equal(await exists(futureBinary), true);
  assert.equal(reports.filter((message) => message.includes('已保留目录')).length, 2);
});

test('malicious content hashes and non-string provider IDs cannot escape the registry root', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'echo-dsp-registry-'));
  const root = join(workspace, 'dsp-providers');
  const providerId = 'engine.malicious';
  const directory = providerDirectory(root, providerId);
  const victim = join(workspace, 'victim.dll');
  await mkdir(directory, { recursive: true });
  await writeFile(victim, 'keep-me');
  await writeFile(
    join(directory, 'provider.json'),
    JSON.stringify(metadata(providerId, '../../../../victim')),
  );
  const registry = new DspProviderRegistry(root, inspection, () => undefined);

  assert.deepEqual(await registry.list(), []);
  assert.equal(await exists(victim), true);
  await assert.rejects(
    registry.discard({
      ...metadata(providerId, '../../../../victim').current.inspection,
      path: victim,
      contentHash: '../../../../victim',
      originalFileName: 'Provider.dll',
      importedAt: Date.now(),
    }),
    /身份或内容哈希无效/u,
  );
  await assert.rejects(registry.current(42), /Provider ID 无效/u);
  assert.equal(await exists(victim), true);
});

test('import transactions are serialized across every await boundary', async () => {
  const { registry } = await fixture();
  const events = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const first = registry.runExclusive(async () => {
    events.push('first:start');
    await firstGate;
    events.push('first:end');
  });
  const second = registry.runExclusive(async () => {
    events.push('second:start');
    events.push('second:end');
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['first:start']);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start', 'second:end']);
});

test('an invalid legacy binary is inspected only once per process', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'echo-dsp-registry-'));
  const root = join(workspace, 'dsp-providers');
  const legacyPath = join(root, 'Unknown.dll');
  await mkdir(root, { recursive: true });
  await writeFile(legacyPath, 'not-a-provider');
  let inspectionCount = 0;
  const registry = new DspProviderRegistry(
    root,
    async () => {
      inspectionCount += 1;
      throw new Error('invalid binary');
    },
    () => undefined,
  );

  await registry.list();
  await registry.list();
  assert.equal(inspectionCount, 1);
  assert.equal(await exists(legacyPath), true);
});

test('pluginOwners 归属规则：手动独立不被认领、共享多主、手动重导独立、回滚保留归属', async () => {
  const { registry, workspace } = await fixture();
  const lib = await sourceFile(workspace, 'plugin-a', 'engine.dll', 'plugin-dsp|1');
  const candidate = await registry.prepareImport(lib);

  // 首次手动导入为独立引擎，插件安装不能认领已有独立记录。
  await registry.commit(candidate, { collect: false, ownerPluginId: null });
  assert.equal((await registry.current('plugin-dsp')).pluginOwners, undefined);
  const byPluginAfterManual = await registry.commit(candidate, {
    collect: false,
    ownerPluginId: 'plugin.a',
  });
  assert.equal(byPluginAfterManual.pluginOwners, undefined);

  // 删除后由插件首次安装则记录归属。
  await registry.delete('plugin-dsp');
  await registry.releaseInstallation('plugin.a', false);
  await waitFor(async () => !(await exists(candidate.path)));
  const freshAfterDelete = await registry.prepareImport(lib);
  const firstOwner = await registry.commit(freshAfterDelete, {
    collect: false,
    ownerPluginId: 'plugin.a',
  });
  assert.deepEqual(firstOwner.pluginOwners, ['plugin.a']);
  // 模拟已有其他插件归属记录，再提交一次保留（rollback 默认保留）不应清归属。
  await registry.commit(candidate, false);
  assert.deepEqual((await registry.current('plugin-dsp')).pluginOwners, ['plugin.a']);

  // 手动重导同一文件清除插件归属，恢复独立。
  const freshCandidate = await registry.prepareImport(lib);
  await registry.commit(freshCandidate, { collect: false, ownerPluginId: null });
  assert.equal((await registry.current('plugin-dsp')).pluginOwners, undefined);

  // 手动移除后重新安装：两插件共享 -> 一方释放不删，另一方释放删。
  await registry.delete('plugin-dsp');
  await waitFor(async () => !(await exists(firstOwner.path)));
  const sharedCandidate = await registry.prepareImport(lib);
  await registry.commit(sharedCandidate, { collect: false, ownerPluginId: 'plugin.a' });
  await registry.commit(sharedCandidate, { collect: false, ownerPluginId: 'plugin.b' });
  const installed = await registry.list();
  assert.equal(installed.length, 1);
  assert.deepEqual(installed[0].pluginOwners, ['plugin.a', 'plugin.b']);
  assert.equal(hasDspProviderInstallation(installed, 'plugin.a'), true);
  assert.deepEqual(getExclusiveDspProviderIds(installed, 'plugin.a'), []);

  const retiredA = await registry.releaseInstallation('plugin.a', true);
  assert.deepEqual(retiredA, []);
  assert.deepEqual((await registry.current('plugin-dsp')).pluginOwners, ['plugin.b']);
  assert.deepEqual(getExclusiveDspProviderIds(await registry.list(), 'plugin.b'), ['plugin-dsp']);
  // 重启注册表后归属仍持久存在。
  const reopened = new DspProviderRegistry(registry.root, inspection, () => undefined);
  assert.deepEqual((await reopened.current('plugin-dsp')).pluginOwners, ['plugin.b']);

  const retiredB = await reopened.releaseInstallation('plugin.b', true);
  assert.deepEqual(retiredB, ['plugin-dsp']);
  assert.equal(await reopened.current('plugin-dsp'), null);
  await waitFor(async () => !(await exists(sharedCandidate.path)));
});

test('releaseInstallation(remove=false) 只解除归属保留引擎', async () => {
  const { registry, workspace } = await fixture();
  const lib = await sourceFile(workspace, 'plugin-a', 'engine.dll', 'keep-dsp|1');
  const candidate = await registry.prepareImport(lib);
  await registry.commit(candidate, { collect: false, ownerPluginId: 'plugin.keep' });
  assert.deepEqual(await registry.releaseInstallation('plugin.keep', false), []);
  const current = await registry.current('keep-dsp');
  assert.ok(current);
  assert.equal(current.pluginOwners, undefined);
  assert.equal(await exists(current.path), true);
});

test('prepareImport 按期望 SHA-256 拒绝篡改与非法大小，接受大小写十六进制', async () => {
  const { registry, workspace } = await fixture();
  const lib = await sourceFile(workspace, 'pkg', 'engine.dll', 'hash-dsp|1');
  const digest = createHash('sha256').update('hash-dsp|1').digest('hex');
  await assert.rejects(registry.prepareImport(lib, '0'.repeat(64)), /校验值不一致/u);
  assert.equal((await registry.list()).length, 0);
  const ok = await registry.prepareImport(lib, digest.toUpperCase());
  assert.equal(ok.contentHash, digest);
});

test('插件安装助手不自动激活、拒绝替换运行中异哈希库，卸载释放先停用再删', async () => {
  const { registry, workspace } = await fixture();
  const calls = [];
  let graph = { providerId: null, providerPath: null };
  const controller = {
    getAudioGraph: async () => graph,
    setAudioEffect: async (options) => {
      calls.push(options);
      if (options === null) graph = { providerId: null, providerPath: null };
    },
  };
  setActiveDspProviderRegistry(
    registry,
    () => controller,
    () => undefined,
  );

  const libV1 = await sourceFile(workspace, 'one', 'dsp.dll', 'engine-x|1');
  const sha1 = createHash('sha256').update('engine-x|1').digest('hex');
  const result = await installBundledActiveDspProvider({
    sourcePath: libV1,
    sha256: sha1,
    ownerPluginId: 'plugin.one',
    isPermitted: () => true,
  });
  assert.deepEqual(Object.keys(result).sort(), ['id', 'name', 'version']);
  assert.equal(result.id, 'engine-x');
  assert.deepEqual(calls, []);
  const firstPath = (await registry.current('engine-x')).path;

  // 另一个插件安装同字节文件 -> 共享归属，不重复占文件。
  const libSame = await sourceFile(workspace, 'two', 'dsp.dll', 'engine-x|1');
  await installBundledActiveDspProvider({
    sourcePath: libSame,
    sha256: sha1,
    ownerPluginId: 'plugin.two',
    isPermitted: () => true,
  });
  assert.deepEqual((await registry.current('engine-x')).pluginOwners, ['plugin.one', 'plugin.two']);

  // 权限守卫拒绝时通过结构化 canceled 字段标识取消，与错误文案解耦。
  await assert.rejects(
    installBundledActiveDspProvider({
      sourcePath: libV1,
      sha256: sha1,
      ownerPluginId: 'plugin.one',
      isPermitted: () => false,
    }),
    (error) => error?.code === 'PermissionDenied' && error?.canceled === true,
  );

  // 激活该引擎后，尝试安装同 providerId 的新哈希库被拒绝且不替换元数据。
  graph = { providerId: 'engine-x', providerPath: firstPath };
  const libV2 = await sourceFile(workspace, 'one-v2', 'dsp.dll', 'engine-x|2');
  const sha2 = createHash('sha256').update('engine-x|2').digest('hex');
  await assert.rejects(
    installBundledActiveDspProvider({
      sourcePath: libV2,
      sha256: sha2,
      ownerPluginId: 'plugin.one',
      isPermitted: () => true,
    }),
    (error) => error?.code === 'Busy',
  );
  assert.equal((await registry.current('engine-x')).contentHash, sha1);
  assert.deepEqual(calls, []);

  // 共享引擎即使 plugin.one 请求删除也不退役、不停用活动图，归属只剩 plugin.two。
  assert.deepEqual(await releasePluginDspProviders('plugin.one', true), []);
  graph = { providerId: 'engine-x', providerPath: firstPath };
  assert.deepEqual((await registry.current('engine-x')).pluginOwners, ['plugin.two']);
  assert.deepEqual(calls, []);
  assert.equal(await exists(firstPath), true);

  // 现在 plugin.two 独占且正在使用：卸载删除先 setAudioEffect(null) 再退役。
  const retired = await releasePluginDspProviders('plugin.two', true);
  assert.deepEqual(retired, ['engine-x']);
  assert.deepEqual(calls, [null]);
  assert.equal(await registry.current('engine-x'), null);
  await waitFor(async () => !(await exists(firstPath)));
});
