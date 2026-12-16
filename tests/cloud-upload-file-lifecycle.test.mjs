import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

function compile(file, deps) {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in deps, `unexpected dependency: ${name}`);
      return deps[name];
    },
    module,
    module.exports,
  );
  return module.exports;
}

const nodeRequire = createRequire(import.meta.url);
const local = compile('../src/shared/localMusic.ts', {});
const cloud = compile('../src/shared/cloud.ts', { './localMusic': local });

const md5 = (buffer) => createHash('md5').update(buffer).digest('hex');

function fixture(t, overrides = {}) {
  const handlers = new Map();
  const dialogCalls = [];
  const metadataCalls = [];
  let dialogImpl = async () => ({ canceled: false, filePaths: [] });
  let metadataImpl = async () => ({});
  const filesystem = {
    realpath: (...args) => fs.realpath(...args),
    stat: (...args) => fs.stat(...args),
    open: (...args) => fs.open(...args),
    readdir: (...args) => fs.readdir(...args),
    ...overrides.fs,
  };
  const api = compile('../src/main/ipc/cloud.ts', {
    crypto: nodeRequire('crypto'),
    'fs/promises': filesystem,
    path: nodeRequire('path'),
    './dialogHost': {
      showOpenDialogSafely: async (options) => {
        dialogCalls.push(options);
        return dialogImpl(options);
      },
    },
    './registry': {
      ipcRegistry: { registerHandler: (name, handler) => handlers.set(name, handler) },
    },
    '../logger': { debug() {}, info() {}, warn() {} },
    '../../shared/cloud': cloud,
    '../media/audioMetadata': {
      readAudioMetadata: (...args) => {
        metadataCalls.push(args[0]);
        return metadataImpl(...args);
      },
    },
  });
  api.registerCloudHandlers();
  const sender = { isDestroyed: () => false, once: () => {} };
  const invoke = (name, ...args) => handlers.get(`cloud:${name}`)({ sender }, ...args);
  return {
    dialogCalls,
    metadataCalls,
    setDialog: (fn) => {
      dialogImpl = fn;
    },
    setMetadata: (fn) => {
      metadataImpl = fn;
    },
    pick: (mode = 'file', multi = true) => invoke('pick-upload-files', mode, multi),
    scan: (paths, folder = false, manual = false, jobId = 'job') =>
      invoke('scan-upload-files', paths, folder, manual, jobId),
    cancelScan: (jobId) => invoke('cancel-upload-scan', jobId),
    readPart: (request) => invoke('read-upload-part', request),
    checkFile: (request) => invoke('check-upload-file', request),
  };
}

/** 模拟原生对话框完成一次选择，后续扫描/读取只认这次选择与被扫描出的文件 */
const pickPaths = async (f, paths, mode = 'file') => {
  f.setDialog(async () => ({ canceled: false, filePaths: paths }));
  const picked = await f.pick(mode, mode === 'file');
  assert.equal(picked.canceled, false, `pick ${paths.join(', ')} should succeed`);
};

const tempDir = async (t, prefix = 'echo-cloud-scan-') => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
};

test('pickUploadFiles only returns selected paths with Next dialog options', async (t) => {
  const f = fixture(t);
  f.setDialog(async () => ({ canceled: false, filePaths: ['/uploads/a.mp3', '/uploads/b.flac'] }));
  const picked = await f.pick('file', true);
  assert.deepEqual(picked, { canceled: false, paths: ['/uploads/a.mp3', '/uploads/b.flac'] });
  assert.equal(f.dialogCalls[0].title, '选择上传的音频');
  assert.deepEqual(f.dialogCalls[0].properties, ['openFile', 'multiSelections']);
  assert.deepEqual(f.dialogCalls[0].filters, [
    { name: '音频文件', extensions: cloud.CLOUD_UPLOAD_EXTENSIONS },
  ]);

  f.setDialog(async () => ({ canceled: false, filePaths: ['/uploads/a.mp3'] }));
  await f.pick('file', false);
  assert.equal(f.dialogCalls[1].title, '选择匹配上传的音频');
  assert.deepEqual(f.dialogCalls[1].properties, ['openFile']);

  f.setDialog(async () => ({ canceled: false, filePaths: ['/uploads/folder'] }));
  await f.pick('folder');
  assert.equal(f.dialogCalls[2].title, '选择上传的音乐文件夹');
  assert.deepEqual(f.dialogCalls[2].properties, ['openDirectory']);

  assert.deepEqual(await f.pick('bad'), { canceled: true, paths: [] });
  f.setDialog(async () => ({ canceled: true, filePaths: [] }));
  assert.deepEqual(await f.pick('file'), { canceled: true, paths: [] });
});

test('scan computes md5, reads metadata and keeps pending/failed rows', async (t) => {
  const directory = await tempDir(t);
  const filePath = path.join(directory, 'a.mp3');
  const content = Buffer.from('abc');
  await fs.writeFile(filePath, content);
  const stat = await fs.stat(filePath);
  const f = fixture(t);
  await pickPaths(f, [filePath]);
  f.setMetadata(async () => ({
    title: 'tag-title',
    artist: 'tag-artist',
    album: 'Tag Album',
    duration: 30.25,
  }));
  const result = await f.scan([filePath], false, false, 'job-1');
  assert.equal(result.canceled, false);
  assert.equal(result.truncated, false);
  assert.equal(result.files.length, 1);
  const row = result.files[0];
  assert.equal(row.path, await fs.realpath(filePath));
  assert.equal(row.name, 'a.mp3');
  assert.equal(row.ext, 'mp3');
  assert.equal(row.title, 'tag-title');
  assert.equal(row.artist, 'tag-artist');
  assert.equal(row.album, 'Tag Album');
  assert.equal(row.duration, 30250);
  assert.equal(row.size, 3);
  assert.equal(row.modified, Math.trunc(stat.mtimeMs));
  assert.equal(row.hash, md5(content));
  assert.equal(row.state, 'pending');
  assert.equal(row.error, '');
});

test('metadata fallback splits filename only when tag title and artist are both missing', async (t) => {
  const directory = await tempDir(t);
  const splitPath = path.join(directory, 'Artist - Song.mp3');
  const titleOnlyPath = path.join(directory, 'TitleOnly.mp3');
  const artistOnlyPath = path.join(directory, 'ArtistOnly.mp3');
  const plainPath = path.join(directory, 'plain.mp3');
  await Promise.all(
    [splitPath, titleOnlyPath, artistOnlyPath, plainPath].map((file) =>
      fs.writeFile(file, Buffer.from(file)),
    ),
  );
  const f = fixture(t);
  await pickPaths(f, [splitPath, titleOnlyPath, artistOnlyPath, plainPath]);
  f.setMetadata(async (file) => {
    if (file === titleOnlyPath) return { title: 'Tag Title' };
    if (file === artistOnlyPath) return { artist: 'Tag Artist' };
    if (file === plainPath) throw new Error('bad tag');
    return {};
  });
  const result = await f.scan([splitPath, titleOnlyPath, artistOnlyPath, plainPath]);
  const byName = Object.fromEntries(result.files.map((row) => [row.name, row]));
  assert.equal(byName['Artist - Song.mp3'].artist, 'Artist');
  assert.equal(byName['Artist - Song.mp3'].title, 'Song');
  assert.equal(byName['TitleOnly.mp3'].title, 'Tag Title');
  assert.equal(byName['TitleOnly.mp3'].artist, '');
  assert.equal(byName['ArtistOnly.mp3'].title, 'ArtistOnly');
  assert.equal(byName['ArtistOnly.mp3'].artist, 'Tag Artist');
  assert.equal(byName['plain.mp3'].title, 'plain');
  assert.equal(byName['plain.mp3'].artist, '');
  assert.equal(byName['plain.mp3'].state, 'pending');
});

test('scan ignores unsupported extensions, dedupes canonical paths and truncates manual to one', async (t) => {
  const directory = await tempDir(t);
  const audioA = path.join(directory, 'a.mp3');
  const audioB = path.join(directory, 'b.flac');
  const text = path.join(directory, 'skip.txt');
  await Promise.all([
    fs.writeFile(audioA, Buffer.from('aaa')),
    fs.writeFile(audioB, Buffer.from('bbb')),
    fs.writeFile(text, Buffer.from('txt')),
  ]);
  const f = fixture(t);
  await pickPaths(f, [audioA, text, audioB]);
  const auto = await f.scan([audioA, text, audioA, audioB]);
  assert.deepEqual(auto.files.map((row) => row.name).sort(), ['a.mp3', 'b.flac']);
  const manual = await f.scan([audioA, audioB], false, true);
  assert.equal(manual.files.length, 1);
});

test('folder scan recurses, skips hidden entries and ignores non-audio files', async (t) => {
  const directory = await tempDir(t);
  await fs.mkdir(path.join(directory, 'nested'));
  await fs.mkdir(path.join(directory, '.hidden-dir'));
  await fs.writeFile(path.join(directory, 'a.mp3'), Buffer.from('abc'));
  await fs.writeFile(path.join(directory, 'nested', 'b.flac'), Buffer.from('defg'));
  await fs.writeFile(path.join(directory, 'skip.txt'), Buffer.from('text'));
  await fs.writeFile(path.join(directory, '.hidden.mp3'), Buffer.from('hidden'));
  await fs.writeFile(path.join(directory, '.hidden-dir', 'c.mp3'), Buffer.from('c'));
  const f = fixture(t);
  await pickPaths(f, [directory], 'folder');
  const result = await f.scan([directory], true, false, 'folder-job');
  assert.equal(result.canceled, false);
  assert.deepEqual(result.files.map((row) => row.name).sort(), ['a.mp3', 'b.flac']);
});

test('empty and oversized files become failed rows without being hashed', async (t) => {
  const directory = await tempDir(t);
  const emptyPath = path.join(directory, 'empty.mp3');
  const bigPath = path.join(directory, 'big.mp3');
  await fs.writeFile(emptyPath, Buffer.alloc(0));
  const handle = await fs.open(bigPath, 'w');
  await handle.truncate(cloud.CLOUD_UPLOAD_MAX_SIZE + 1);
  await handle.close();
  const f = fixture(t);
  await pickPaths(f, [emptyPath, bigPath]);
  const result = await f.scan([emptyPath, bigPath]);
  assert.equal(result.files.length, 2);
  for (const row of result.files) {
    assert.equal(row.state, 'failed');
    assert.equal(row.error, '文件为空或超过 100 MB');
    assert.equal(row.hash, '');
  }
  assert.equal(f.metadataCalls.length, 0);
});

test('cancel scan interrupts an in-flight scan and requires a matching job id', async (t) => {
  const directory = await tempDir(t);
  const files = Array.from({ length: 10 }, (_, index) => path.join(directory, `${index}.mp3`));
  await Promise.all(files.map((file) => fs.writeFile(file, Buffer.from('abc'))));
  const f = fixture(t);
  await pickPaths(f, [directory], 'folder');
  const pending = f.scan([directory], true, false, 'job-cancel');
  assert.deepEqual(await f.cancelScan('other-job'), { ok: false });
  assert.deepEqual(await f.cancelScan('job-cancel'), { ok: true });
  const result = await pending;
  assert.equal(result.canceled, true);
  assert.deepEqual(result.files, []);
});

test('scan reports truncation when folder audio files exceed the 10000 limit', async (t) => {
  const directory = await tempDir(t);
  const entries = [];
  for (let i = 0; i < 10005; i += 1) entries.push(`f${i}.mp3`);
  // 用 mock fs 控制真实目录遍历量，只验证截断标记
  const virtualFiles = entries.map((name) => ({
    name,
    isDirectory: () => false,
    isFile: () => true,
    isSymbolicLink: () => false,
  }));
  const f = fixture(t, {
    fs: {
      readdir: async () => virtualFiles,
      realpath: async (value) => value,
      stat: async () => ({ size: 3, mtimeMs: 1, isFile: () => true }),
      open: async () => ({
        read: async () => ({ bytesRead: 0 }),
        close: async () => {},
      }),
    },
  });
  await pickPaths(f, [directory], 'folder');
  const result = await f.scan([directory], true, false, 'limit-job');
  assert.equal(result.truncated, true);
  assert.equal(result.files.length, 10000);
});

test('read-upload-part returns base64 chunks and detects changed or missing files', async (t) => {
  const directory = await tempDir(t);
  const filePath = path.join(directory, 'part.mp3');
  const content = Buffer.alloc(1024 * 1024 + 10, 7);
  for (let i = 0; i < content.length; i += 1) content[i] = (i * 31) % 251;
  await fs.writeFile(filePath, content);
  const stat = await fs.stat(filePath);
  const snapshot = { path: filePath, size: content.length, modified: Math.trunc(stat.mtimeMs) };
  const f = fixture(t);
  await pickPaths(f, [filePath]);
  await f.scan([filePath]);

  const first = await f.readPart({ ...snapshot, part: 1 });
  assert.equal(first.ok, true);
  assert.deepEqual(Buffer.from(first.data, 'base64'), content.subarray(0, 1024 * 1024));
  const second = await f.readPart({ ...snapshot, part: 2 });
  assert.equal(second.ok, true);
  assert.deepEqual(Buffer.from(second.data, 'base64'), content.subarray(1024 * 1024));

  assert.deepEqual(await f.readPart({ ...snapshot, part: 3 }), {
    ok: false,
    error: '无效的上传分片',
  });
  assert.deepEqual(await f.readPart({ ...snapshot, part: 0 }), {
    ok: false,
    error: '上传文件大小或分片无效',
  });
  assert.deepEqual(await f.readPart({ ...snapshot, part: 101 }), {
    ok: false,
    error: '上传文件大小或分片无效',
  });
  assert.deepEqual(await f.readPart({ ...snapshot, size: 0, part: 1 }), {
    ok: false,
    error: '上传文件大小或分片无效',
  });
  assert.deepEqual(
    await f.readPart({ ...snapshot, path: path.join(directory, 'missing.mp3'), part: 1 }),
    { ok: false, error: '文件不在本次上传选择范围内' },
  );

  const later = new Date(stat.mtimeMs + 2000);
  await fs.utimes(filePath, later, later);
  assert.deepEqual(await f.readPart({ ...snapshot, part: 1 }), {
    ok: false,
    error: '上传文件已变化，请重新选择',
  });

  // 已扫描过的文件被删除后，白名单仍认得路径，但读取会明确失败
  await fs.rm(filePath);
  assert.deepEqual(await f.readPart({ ...snapshot, part: 1 }), {
    ok: false,
    error: '无法读取上传文件',
  });
});

test('check-upload-file validates size and modification time snapshots', async (t) => {
  const directory = await tempDir(t);
  const filePath = path.join(directory, 'check.mp3');
  await fs.writeFile(filePath, Buffer.from('abc'));
  const stat = await fs.stat(filePath);
  const snapshot = { path: filePath, size: 3, modified: Math.trunc(stat.mtimeMs) };
  const f = fixture(t);
  await pickPaths(f, [filePath]);
  await f.scan([filePath]);
  assert.deepEqual(await f.checkFile(snapshot), { ok: true });
  const later = new Date(stat.mtimeMs + 2000);
  await fs.utimes(filePath, later, later);
  assert.deepEqual(await f.checkFile(snapshot), { ok: false });
  assert.deepEqual(await f.checkFile({ ...snapshot, path: path.join(directory, 'gone.mp3') }), {
    ok: false,
  });
});

test('real filesystem scan and part reads reconstruct exact bytes', async (t) => {
  const directory = await tempDir(t);
  const filePath = path.join(directory, 'song.mp3');
  const content = Buffer.alloc(1024 * 1024 + 12345);
  for (let i = 0; i < content.length; i += 1) content[i] = (i * 17) % 253;
  await fs.writeFile(filePath, content);
  const f = fixture(t);
  await pickPaths(f, [filePath]);
  const scan = await f.scan([filePath]);
  assert.equal(scan.files.length, 1);
  assert.equal(scan.files[0].hash, md5(content));
  const snapshot = {
    path: scan.files[0].path,
    size: scan.files[0].size,
    modified: scan.files[0].modified,
  };
  const part1 = await f.readPart({ ...snapshot, part: 1 });
  const part2 = await f.readPart({ ...snapshot, part: 2 });
  assert.equal(part1.ok, true);
  assert.equal(part2.ok, true);
  const joined = Buffer.concat([
    Buffer.from(part1.data, 'base64'),
    Buffer.from(part2.data, 'base64'),
  ]);
  assert.deepEqual(joined, content);
});

test('scan-upload-files rejects any path not picked in the current selection', async (t) => {
  const directory = await tempDir(t);
  const pickedPath = path.join(directory, 'picked.mp3');
  const arbitraryPath = path.join(directory, 'arbitrary.mp3');
  await fs.writeFile(pickedPath, Buffer.from('aaa'));
  await fs.writeFile(arbitraryPath, Buffer.from('bbb'));

  // 没有经过文件选择时，任意路径扫描一律拒绝
  const fresh = fixture(t);
  assert.deepEqual(await fresh.scan([arbitraryPath]), {
    canceled: true,
    files: [],
    truncated: false,
  });

  // 只选择了 picked，扫描未选择的同级文件仍被拒绝
  const f = fixture(t);
  await pickPaths(f, [pickedPath]);
  const rejectedSibling = await f.scan([arbitraryPath]);
  assert.equal(rejectedSibling.canceled, true);
  assert.deepEqual(rejectedSibling.files, []);
  // 同一批里混入未选择路径也整批拒绝
  const rejectedMixed = await f.scan([pickedPath, arbitraryPath]);
  assert.equal(rejectedMixed.canceled, true);
  assert.deepEqual(rejectedMixed.files, []);
  // 本次选择本身仍可正常扫描
  const accepted = await f.scan([pickedPath]);
  assert.equal(accepted.canceled, false);
  assert.equal(accepted.files.length, 1);

  // 文件夹模式只能扫描所选目录，不能换成其他目录
  const otherDir = await tempDir(t, 'echo-cloud-other-');
  const folderFixture = fixture(t);
  await pickPaths(folderFixture, [directory], 'folder');
  const rejectedFolder = await folderFixture.scan([otherDir], true, false, 'folder-other');
  assert.equal(rejectedFolder.canceled, true);
  assert.deepEqual(rejectedFolder.files, []);
  // 用已选目录配合文件夹模式之外的文件路径也拒绝
  const rejectedOutside = await folderFixture.scan([pickedPath], false, false, 'folder-file');
  assert.equal(rejectedOutside.canceled, true);
});

test('read-upload-part and check-upload-file reject arbitrary paths outside the scanned selection', async (t) => {
  const directory = await tempDir(t);
  const pickedPath = path.join(directory, 'picked.mp3');
  const arbitraryPath = path.join(directory, 'arbitrary.mp3');
  const content = Buffer.from('abc');
  await fs.writeFile(pickedPath, content);
  await fs.writeFile(arbitraryPath, content);
  const arbitraryStat = await fs.stat(arbitraryPath);
  const arbitrarySnapshot = {
    path: arbitraryPath,
    size: 3,
    modified: Math.trunc(arbitraryStat.mtimeMs),
  };
  const pickedStat = await fs.stat(pickedPath);
  const pickedSnapshot = {
    path: pickedPath,
    size: 3,
    modified: Math.trunc(pickedStat.mtimeMs),
  };

  const f = fixture(t);
  // 未经过选择与扫描时，任意路径的读取与校验一律拒绝
  assert.deepEqual(await f.readPart({ ...arbitrarySnapshot, part: 1 }), {
    ok: false,
    error: '文件不在本次上传选择范围内',
  });
  assert.deepEqual(await f.checkFile(arbitrarySnapshot), { ok: false });

  // 只选了 picked 时，picked 可读，但同级任意文件仍被拒绝
  await pickPaths(f, [pickedPath]);
  assert.deepEqual(await f.readPart({ ...arbitrarySnapshot, part: 1 }), {
    ok: false,
    error: '文件不在本次上传选择范围内',
  });
  assert.deepEqual(await f.checkFile(arbitrarySnapshot), { ok: false });
  // 仅选择但尚未扫描时同样不允许读取
  assert.deepEqual(await f.readPart({ ...pickedSnapshot, part: 1 }), {
    ok: false,
    error: '文件不在本次上传选择范围内',
  });
  await f.scan([pickedPath]);
  const allowed = await f.readPart({ ...pickedSnapshot, part: 1 });
  assert.equal(allowed.ok, true);
  assert.deepEqual(await f.checkFile(pickedSnapshot), { ok: true });

  // 重新选择后旧选择的白名单立即失效
  const secondPath = path.join(directory, 'second.mp3');
  await fs.writeFile(secondPath, content);
  await pickPaths(f, [secondPath]);
  assert.deepEqual(await f.readPart({ ...pickedSnapshot, part: 1 }), {
    ok: false,
    error: '文件不在本次上传选择范围内',
  });
  assert.deepEqual(await f.checkFile(pickedSnapshot), { ok: false });
});
