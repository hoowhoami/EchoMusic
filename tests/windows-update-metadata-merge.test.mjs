import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import {
  loadAndMergeWindowsUpdateMetadata,
  mergeWindowsUpdateMetadata,
  parseWindowsUpdateMetadata,
  serializeWindowsUpdateMetadata,
} from '../scripts/merge-windows-update-metadata.mjs';

const scriptPath = fileURLToPath(
  new URL('../scripts/merge-windows-update-metadata.mjs', import.meta.url),
);

const sha512Of = (buffer) => createHash('sha512').update(buffer).digest('base64');

const buildMetadataText = ({
  version,
  url,
  sha512,
  size,
  releaseDate = '2026-12-04T07:30:59.832Z',
  // files 条目上的附加字段：electron-builder 把逐文件信息（如 isAdminRightsRequired）写在条目上
  fileFields = [],
  // 顶层附加标量
  topFields = [],
}) =>
  [
    `version: ${version}`,
    'files:',
    `  - url: ${url}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    ...fileFields.map((line) => `    ${line}`),
    `path: ${url}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    ...topFields,
    '',
  ].join('\n');

const x64InstallerName = 'EchoMusic-1.2.3-Windows-Setup-x64.exe';
const arm64InstallerName = 'EchoMusic-1.2.3-Windows-Setup-arm64.exe';

const createTempDir = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-update-metadata-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

test('解析 electron-builder 生成的更新清单', () => {
  const metadata = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '2.3.3-beta.7',
      url: x64InstallerName,
      sha512:
        'gIfEJZxz4n02hDHhCK5/vOtAD+gDrxUA2GGbo0829RiBxIOKeZ2wyWcO0VMwnEW8MQ2MSlca5e6y+we9a+aFxQ==',
      size: 124195626,
    }),
  );

  assert.equal(metadata.version, '2.3.3-beta.7');
  assert.equal(metadata.path, x64InstallerName);
  // 单引号包裹的 ISO 时间应去掉引号
  assert.equal(metadata.releaseDate, '2026-12-04T07:30:59.832Z');
  assert.equal(metadata.files.length, 1);
  assert.equal(metadata.files[0].url, x64InstallerName);
  assert.equal(metadata.files[0].size, 124195626);
});

test('合并两份清单后同时包含双架构安装包', () => {
  const x64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.3',
      url: x64InstallerName,
      sha512: sha512Of(Buffer.from('x64')),
      size: 3,
      releaseDate: '2026-11-30T08:41:31.000Z',
    }),
  );
  const arm64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(Buffer.from('arm64')),
      size: 5,
      releaseDate: '2026-12-04T07:39:59.000Z',
    }),
  );

  const merged = mergeWindowsUpdateMetadata({ x64, arm64 });
  assert.equal(merged.version, '1.2.3');
  assert.deepEqual(
    merged.files.map((file) => file.url),
    [x64InstallerName, arm64InstallerName],
  );
  // 兼容字段沿用 electron-builder 的多产物语义：path/sha512 指向第一个文件
  assert.equal(merged.path, x64InstallerName);
  assert.equal(merged.sha512, sha512Of(Buffer.from('x64')));
  // releaseDate 取较晚的一份
  assert.equal(merged.releaseDate, '2026-12-04T07:39:59.000Z');

  const serialized = serializeWindowsUpdateMetadata(merged);
  const reparsed = parseWindowsUpdateMetadata(serialized);
  assert.deepEqual(reparsed.files, merged.files);
  assert.equal(reparsed.version, merged.version);
  assert.equal(reparsed.releaseDate, merged.releaseDate);

  // 更新器实际用 js-yaml 解析清单，序列化结果必须能被它原样读回（含 base64 的 +/=）
  const parsedByUpdater = yaml.load(serialized);
  assert.deepEqual(parsedByUpdater.files, merged.files);
  assert.equal(parsedByUpdater.version, merged.version);
  assert.equal(parsedByUpdater.releaseDate, merged.releaseDate);
});

test('拒绝版本不一致的清单', () => {
  const x64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.3',
      url: x64InstallerName,
      sha512: sha512Of(Buffer.from('x64')),
      size: 3,
    }),
  );
  const arm64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.4',
      url: arm64InstallerName,
      sha512: sha512Of(Buffer.from('arm64')),
      size: 5,
    }),
  );

  assert.throws(() => mergeWindowsUpdateMetadata({ x64, arm64 }), /版本不一致/);
});

test('拒绝架构标识错误的清单', () => {
  const arm64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(Buffer.from('arm64')),
      size: 5,
    }),
  );
  // x64 槽位却拿到 ARM64 清单（例如两个构建任务上传时被互换）
  assert.throws(() => mergeWindowsUpdateMetadata({ x64: arm64, arm64 }), /不包含架构标识 x64/);
});

test('拒绝缺失 sha512 或 size 的清单', () => {
  const valid = {
    version: '1.2.3',
    files: [{ url: arm64InstallerName, sha512: 'hash', size: 5 }],
  };
  assert.throws(
    () =>
      mergeWindowsUpdateMetadata({
        x64: { version: '1.2.3', files: [{ url: x64InstallerName, sha512: '', size: 3 }] },
        arm64: valid,
      }),
    /sha512/,
  );
  assert.throws(
    () =>
      mergeWindowsUpdateMetadata({
        x64: { version: '1.2.3', files: [{ url: x64InstallerName, sha512: 'hash' }] },
        arm64: valid,
      }),
    /size/,
  );
});

test('读取清单时校验安装包存在、大小与 sha512', async (t) => {
  const dir = await createTempDir(t);
  const x64Bytes = Buffer.from('x64-installer');
  const arm64Bytes = Buffer.from('arm64-installer');
  await fs.writeFile(path.join(dir, x64InstallerName), x64Bytes);
  await fs.writeFile(path.join(dir, arm64InstallerName), arm64Bytes);

  const x64Path = path.join(dir, 'latest.yml');
  const arm64Path = path.join(dir, 'latest-win-arm64.yml');
  await fs.writeFile(
    x64Path,
    buildMetadataText({
      version: '1.2.3',
      url: x64InstallerName,
      sha512: sha512Of(x64Bytes),
      size: x64Bytes.length,
    }),
  );
  await fs.writeFile(
    arm64Path,
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(arm64Bytes),
      size: arm64Bytes.length,
    }),
  );

  const merged = await loadAndMergeWindowsUpdateMetadata(x64Path, arm64Path);
  assert.deepEqual(
    merged.files.map((file) => file.url),
    [x64InstallerName, arm64InstallerName],
  );

  // 清单大小与实际文件不一致时应失败
  await fs.writeFile(
    arm64Path,
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(arm64Bytes),
      size: arm64Bytes.length + 1,
    }),
  );
  await assert.rejects(
    () => loadAndMergeWindowsUpdateMetadata(x64Path, arm64Path),
    /大小与清单不一致/,
  );

  // 哈希不一致时应失败
  await fs.writeFile(
    arm64Path,
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(Buffer.from('other')),
      size: arm64Bytes.length,
    }),
  );
  await assert.rejects(
    () => loadAndMergeWindowsUpdateMetadata(x64Path, arm64Path),
    /sha512 与清单不一致/,
  );

  // 安装包缺失时应失败
  await fs.rm(path.join(dir, arm64InstallerName));
  await fs.writeFile(
    arm64Path,
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(arm64Bytes),
      size: arm64Bytes.length,
    }),
  );
  await assert.rejects(() => loadAndMergeWindowsUpdateMetadata(x64Path, arm64Path), /安装包不存在/);
});

test('拒绝大写架构标识的清单（electron-updater 的匹配区分大小写）', () => {
  const upperX64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.3',
      url: 'EchoMusic-1.2.3-Windows-Setup-X64.exe',
      sha512: sha512Of(Buffer.from('x64')),
      size: 3,
    }),
  );
  const arm64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(Buffer.from('arm64')),
      size: 5,
    }),
  );
  assert.throws(() => mergeWindowsUpdateMetadata({ x64: upperX64, arm64 }), /不包含架构标识 x64/);
});

test('releaseDate 按时间取较晚而非字典序', () => {
  const build = (url, sha, size, releaseDate) =>
    parseWindowsUpdateMetadata(
      buildMetadataText({ version: '1.2.3', url, sha512: sha, size, releaseDate }),
    );
  const x64 = build(
    x64InstallerName,
    sha512Of(Buffer.from('x64')),
    3,
    '2026-12-04T15:39:59.000+08:00',
  );
  const arm64 = build(
    arm64InstallerName,
    sha512Of(Buffer.from('arm64')),
    5,
    '2026-12-04T08:00:00.000Z',
  );
  const merged = mergeWindowsUpdateMetadata({ x64, arm64 });
  // 15:39+08:00 实际是 07:39Z，早于 08:00Z；按字典序会误选带时区偏移的那份
  assert.equal(merged.releaseDate, '2026-12-04T08:00:00.000Z');
});

test('兼容缩进为 0 的 files 列表项', () => {
  const metadata = parseWindowsUpdateMetadata(`version: 1.2.3
files:
- url: ${x64InstallerName}
  sha512: hash
  size: 3
path: ${x64InstallerName}
sha512: hash
`);
  assert.equal(metadata.files.length, 1);
  assert.equal(metadata.files[0].url, x64InstallerName);
  assert.equal(metadata.files[0].size, 3);
});

test('拒绝无法完整保留的清单格式，而不是静默丢字段', () => {
  // 块标量（如未来加入 releaseNotes: |）无法完整保留
  assert.throws(
    () => parseWindowsUpdateMetadata('version: 1.2.3\nreleaseNotes: |\n  hello\n'),
    /块标量/,
  );
  // files 之外出现缩进内容
  assert.throws(() => parseWindowsUpdateMetadata('version: 1.2.3\n  nested: value\n'), /嵌套内容/);
  // 顶层无法识别的行
  assert.throws(() => parseWindowsUpdateMetadata('version: 1.2.3\nnot a mapping\n'), /顶层内容/);
});

test('保留 files 条目上的额外字段（electron-builder 把 isAdminRightsRequired 写在条目上）', () => {
  // perMachine 且 oneClick / packElevateHelper 时，updateInfoBuilder 会把
  // isAdminRightsRequired 合并进 files[0]，electron-updater 再按 fileInfo.info 读取
  const build = (url, sha512, size) =>
    parseWindowsUpdateMetadata(
      buildMetadataText({
        version: '1.2.3',
        url,
        sha512,
        size,
        fileFields: ['isAdminRightsRequired: true'],
      }),
    );
  const x64 = build(x64InstallerName, sha512Of(Buffer.from('x64')), 3);
  const arm64 = build(arm64InstallerName, sha512Of(Buffer.from('arm64')), 5);

  const serialized = serializeWindowsUpdateMetadata(mergeWindowsUpdateMetadata({ x64, arm64 }));
  const loaded = yaml.load(serialized);

  // 更新器按 fileInfo.info.isAdminRightsRequired === true 判断，必须保持布尔值且留在条目上
  assert.deepEqual(
    loaded.files.map((file) => file.isAdminRightsRequired),
    [true, true],
  );
  assert.equal('isAdminRightsRequired' in loaded, false);
});

test('保留 x64 清单的额外顶层标量，并按原文写回', () => {
  const x64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.3',
      url: x64InstallerName,
      sha512: sha512Of(Buffer.from('x64')),
      size: 3,
      topFields: ['stagingPercentage: 100', "note: '10.0'", 'releaseName: Echo Music'],
    }),
  );
  const arm64 = parseWindowsUpdateMetadata(
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(Buffer.from('arm64')),
      size: 5,
    }),
  );

  const serialized = serializeWindowsUpdateMetadata(mergeWindowsUpdateMetadata({ x64, arm64 }));
  const loaded = yaml.load(serialized);

  assert.equal(loaded.stagingPercentage, 100);
  // 原文带引号、长得像数字的字符串不能被写成裸值，否则更新器会读成数字
  assert.equal(loaded.note, '10.0');
  assert.equal(loaded.releaseName, 'Echo Music');
  assert.match(serialized, /^note: '10\.0'$/m);
});

test('两份清单的 releaseDate 都无法解析时不写 releaseDate', () => {
  const build = (url, releaseDate) =>
    parseWindowsUpdateMetadata(
      buildMetadataText({
        version: '1.2.3',
        url,
        sha512: sha512Of(Buffer.from(url)),
        size: 3,
        releaseDate,
      }),
    );

  const merged = mergeWindowsUpdateMetadata({
    x64: build(x64InstallerName, 'not-a-date'),
    arm64: build(arm64InstallerName, 'yesterday'),
  });

  assert.equal('releaseDate' in merged, false);
  assert.doesNotMatch(serializeWindowsUpdateMetadata(merged), /releaseDate/);
});

test('拒绝引用清单目录之外的安装包路径', async (t) => {
  const dir = await createTempDir(t);
  const arm64Bytes = Buffer.from('arm64-installer');
  await fs.writeFile(path.join(dir, arm64InstallerName), arm64Bytes);

  const arm64Path = path.join(dir, 'latest-win-arm64.yml');
  await fs.writeFile(
    arm64Path,
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(arm64Bytes),
      size: arm64Bytes.length,
    }),
  );

  const x64Path = path.join(dir, 'latest.yml');
  await fs.writeFile(
    x64Path,
    buildMetadataText({
      version: '1.2.3',
      // 文件名含 x64 可通过架构校验，但路径指向清单目录之外
      url: `../${x64InstallerName}`,
      sha512: sha512Of(Buffer.from('x64')),
      size: 3,
    }),
  );

  await assert.rejects(() => loadAndMergeWindowsUpdateMetadata(x64Path, arm64Path), /路径越界/);
});

test('命令行入口：缺参数报用法，成功时写出可解析的合并清单', async (t) => {
  const usage = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8' });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /用法/);

  const dir = await createTempDir(t);
  const x64Bytes = Buffer.from('x64-installer');
  const arm64Bytes = Buffer.from('arm64-installer');
  await fs.writeFile(path.join(dir, x64InstallerName), x64Bytes);
  await fs.writeFile(path.join(dir, arm64InstallerName), arm64Bytes);

  const x64Path = path.join(dir, 'latest.yml');
  const arm64Path = path.join(dir, 'latest-win-arm64.yml');
  await fs.writeFile(
    x64Path,
    buildMetadataText({
      version: '1.2.3',
      url: x64InstallerName,
      sha512: sha512Of(x64Bytes),
      size: x64Bytes.length,
    }),
  );
  await fs.writeFile(
    arm64Path,
    buildMetadataText({
      version: '1.2.3',
      url: arm64InstallerName,
      sha512: sha512Of(arm64Bytes),
      size: arm64Bytes.length,
    }),
  );

  const outputPath = path.join(dir, 'latest-merged.yml');
  const result = spawnSync(process.execPath, [scriptPath, x64Path, arm64Path, outputPath], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);

  const merged = yaml.load(await fs.readFile(outputPath, 'utf8'));
  assert.deepEqual(
    merged.files.map((file) => file.url),
    [x64InstallerName, arm64InstallerName],
  );
  assert.equal(merged.version, '1.2.3');
});

/** 准备一份可直接合并的发布目录：两个安装包 + x64 / arm64 两份清单 */
const setupReleaseDir = async (t) => {
  const dir = await createTempDir(t);
  const x64Bytes = Buffer.from('x64-installer');
  const arm64Bytes = Buffer.from('arm64-installer');
  await fs.writeFile(path.join(dir, x64InstallerName), x64Bytes);
  await fs.writeFile(path.join(dir, arm64InstallerName), arm64Bytes);
  const writeMetadata = (name, url, bytes) =>
    fs.writeFile(
      path.join(dir, name),
      buildMetadataText({
        version: '1.2.3',
        url,
        sha512: sha512Of(bytes),
        size: bytes.length,
      }),
    );
  await writeMetadata('latest.yml', x64InstallerName, x64Bytes);
  await writeMetadata('latest-win-arm64.yml', arm64InstallerName, arm64Bytes);
  return {
    dir,
    x64Path: path.join(dir, 'latest.yml'),
    arm64Path: path.join(dir, 'latest-win-arm64.yml'),
  };
};

test('命令行入口：输出路径与 x64 输入相同时原地覆盖（发布任务的调用方式）', async (t) => {
  const { x64Path, arm64Path } = await setupReleaseDir(t);

  const result = spawnSync(process.execPath, [scriptPath, x64Path, arm64Path, x64Path], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);

  const merged = yaml.load(await fs.readFile(x64Path, 'utf8'));
  assert.deepEqual(
    merged.files.map((file) => file.url),
    [x64InstallerName, arm64InstallerName],
  );
});

test('命令行入口：经符号链接调用时同样执行合并，而不是静默退出', async (t) => {
  const { dir, x64Path, arm64Path } = await setupReleaseDir(t);
  // 入口判定若直接比较 argv[1] 与 import.meta.url，符号链接会让它不成立：
  // 脚本以 0 退出却不产出文件，发布会带着单架构清单
  const linkPath = path.join(dir, 'merge-link.mjs');
  await fs.symlink(scriptPath, linkPath);
  const outputPath = path.join(dir, 'latest-merged.yml');

  const result = spawnSync(process.execPath, [linkPath, x64Path, arm64Path, outputPath], {
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已合并 Windows 更新清单/);
  const merged = yaml.load(await fs.readFile(outputPath, 'utf8'));
  assert.deepEqual(
    merged.files.map((file) => file.url),
    [x64InstallerName, arm64InstallerName],
  );
});
