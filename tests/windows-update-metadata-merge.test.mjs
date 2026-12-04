import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  loadAndMergeWindowsUpdateMetadata,
  mergeWindowsUpdateMetadata,
  parseWindowsUpdateMetadata,
  serializeWindowsUpdateMetadata,
} from '../scripts/merge-windows-update-metadata.mjs';

const sha512Of = (buffer) => createHash('sha512').update(buffer).digest('base64');

const buildMetadataText = ({
  version,
  url,
  sha512,
  size,
  releaseDate = '2026-12-04T07:30:59.832Z',
}) => `version: ${version}
files:
  - url: ${url}
    sha512: ${sha512}
    size: ${size}
path: ${url}
sha512: ${sha512}
releaseDate: '${releaseDate}'
`;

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

  const reparsed = parseWindowsUpdateMetadata(serializeWindowsUpdateMetadata(merged));
  assert.deepEqual(reparsed.files, merged.files);
  assert.equal(reparsed.version, merged.version);
  assert.equal(reparsed.releaseDate, merged.releaseDate);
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
