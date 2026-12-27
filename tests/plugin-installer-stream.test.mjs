import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { deflateRawSync } from 'node:zlib';
import { build } from 'esbuild';
const require = createRequire(import.meta.url);
// CI 的 pnpm install 跳过 electron 安装脚本、无二进制；拦截 electron 避免测试加载时同步联网下载超时
const testRequire = (id) =>
  id === 'electron'
    ? { app: { getVersion: () => '0.0.0-test', getPath: () => os.tmpdir() } }
    : require(id);
const bundle = await build({
  stdin: {
    contents: "export {extractZipWithStreamZip} from './src/main/plugins/installer';",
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
      name: 'extract-fixture',
      setup(b) {
        // Windows 下 esbuild 的 onLoad 回调会收到反斜杠路径，
        // 过滤正则必须同时兼容两种分隔符，否则追加的导出不会生效。
        b.onLoad({ filter: /plugins[\\/]installer\.ts$/ }, async (args) => ({
          loader: 'ts',
          contents: (await fs.readFile(args.path, 'utf8')) + '\nexport {extractZipWithStreamZip};',
        }));
        b.onResolve({ filter: /logger$/ }, () => ({ path: 'logger', namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: 'export default {info(){},warn(){},error(){}};',
        }));
      },
    },
  ],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
  testRequire,
  module,
  module.exports,
);
const { extractZipWithStreamZip } = module.exports;
const table = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (bytes) => {
  let crc = 0xffffffff;
  for (const b of bytes) crc = table[(crc ^ b) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};
function zip(entries) {
  const files = [],
    central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data ?? 'contents');
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const reported = entry.reportedSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(reported, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(0x0314, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(entry.flags ?? 0, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(reported, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((entry.attr ?? 0) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    files.push(local, name, compressed);
    central.push(header, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, directory, end]);
}
async function fixture(t, entries) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-extract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'package.zip'),
    output = path.join(root, 'output');
  await fs.mkdir(output);
  await fs.writeFile(file, zip(entries));
  return { root, file, output };
}
test(
  'ZIP extraction streams a 10 MiB entry and closes all handles',
  { timeout: 15000 },
  async (t) => {
    const bytes = Buffer.alloc(10 * 1024 * 1024, 27);
    const f = await fixture(t, [{ name: 'plugin/assets/program.bin', data: bytes }]);
    await extractZipWithStreamZip(f.file, f.output);
    assert.deepEqual(await fs.readFile(path.join(f.output, 'plugin/assets/program.bin')), bytes);
    await fs.rm(f.file);
    await fs.rm(f.output, { recursive: true });
  },
);
// 前三个用例断言压缩包里的 Unix 权限位被还原；Windows 文件系统不支持
// 这些位（chmod 只影响只读标记），只在 POSIX 平台运行。
for (const [name, archiveMode, expectedMode, posixOnly] of [
  ['executable permissions', 0o100755, 0o755, true],
  ['ordinary file permissions', 0o100644, 0o644, true],
  ['only ordinary permissions from special mode bits', 0o107755, 0o755, true],
  ['default permissions when Unix attributes are absent', 0, 0o666 & ~process.umask(), false],
  [
    'default permissions when permission bits are absent',
    0o100000,
    0o666 & ~process.umask(),
    false,
  ],
]) {
  test(
    `ZIP extraction preserves ${name}`,
    {
      skip: posixOnly && process.platform === 'win32' ? 'Windows 不支持 Unix 权限位' : false,
    },
    async (t) => {
      const f = await fixture(t, [{ name: 'plugin/bin/helper', attr: (archiveMode << 16) >>> 0 }]);
      await extractZipWithStreamZip(f.file, f.output);
      const mode = (await fs.stat(path.join(f.output, 'plugin/bin/helper'))).mode & 0o7777;
      assert.equal(mode, expectedMode);
    },
  );
}
for (const [name, entries] of [
  ['traversal', [{ name: '../outside.txt' }]],
  ['absolute path', [{ name: '/outside.txt' }]],
  ['case collision', [{ name: 'Dir/a' }, { name: 'dir/b' }]],
  ['symlink', [{ name: 'link', attr: 0xa1ff0000 }]],
  ['encrypted entry', [{ name: 'secret', flags: 1 }]],
  ['reported decompression budget', [{ name: 'large', reportedSize: 81 * 1024 * 1024 }]],
])
  test(`ZIP extraction rejects ${name} before writing files`, async (t) => {
    const f = await fixture(t, entries);
    await assert.rejects(extractZipWithStreamZip(f.file, f.output));
    assert.equal(await fs.stat(path.join(f.root, 'outside.txt')).catch(() => null), null);
    await fs.rm(f.file);
    await fs.rm(f.output, { recursive: true });
  });
test('lying decompressed size cannot install an unchecked entry', async (t) => {
  const f = await fixture(t, [{ name: 'wrong', data: Buffer.alloc(1024 * 1024), reportedSize: 1 }]);
  await assert.rejects(extractZipWithStreamZip(f.file, f.output));
  await fs.rm(f.file);
  await fs.rm(f.output, { recursive: true });
});
