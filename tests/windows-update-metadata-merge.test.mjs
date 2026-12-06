import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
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

test('拒绝 files 条目内的嵌套结构，而不是拍平成条目字段或多出一个条目', () => {
  const parse = (entryLines) =>
    parseWindowsUpdateMetadata(['version: 1.2.3', 'files:', ...entryLines, ''].join('\n'));

  // 条目内的嵌套映射：此前 meta: 被读成空字符串，k: v 被拍平成条目字段
  assert.throws(
    () =>
      parse([
        `  - url: ${x64InstallerName}`,
        '    meta:',
        '      k: v',
        '    sha512: hash',
        '    size: 3',
      ]),
    /嵌套/,
  );
  // 嵌套块里是列表、或是块标量的正文，同样落在条目字段所在的缩进之外
  assert.throws(() => parse([`  - url: ${x64InstallerName}`, '    meta:', '      - a']), /嵌套/);
  assert.throws(
    () => parse([`  - url: ${x64InstallerName}`, '    note: |', '      hello']),
    /嵌套/,
  );
  // 条目内再出现列表项：此前会被当成一个新的 files 条目
  assert.throws(
    () => parse([`  - url: ${x64InstallerName}`, '    sha512: hash', '    size: 3', '    - a: 1']),
    /嵌套/,
  );
  // 列表项缩进为 0 的形态同理
  assert.throws(
    () => parse([`- url: ${x64InstallerName}`, '  sha512: hash', '  size: 3', '  - a: 1']),
    /嵌套/,
  );
});

test('拒绝带 YAML 专有转义的双引号标量，而不是返回未解转义的原文', () => {
  // \a \e \N 是 YAML 专有转义（JSON 没有）：js-yaml 读回的是 a\x07b\x1bc\x85d
  assert.throws(
    () =>
      parseWindowsUpdateMetadata(
        `version: 1.2.3\nfiles:\n  - url: ${x64InstallerName}\n    sha512: ${String.raw`"a\ab\ec\Nd"`}\n    size: 3\npath: ${x64InstallerName}\nsha512: hash\n`,
      ),
    /转义/,
  );
  // 顶层标量走同一个解析函数
  assert.throws(
    () => parseWindowsUpdateMetadata('version: 1.2.3\nreleaseName: "a\\x41b"\n'),
    /转义/,
  );
});

test('files 列表内的注释、空行与引号标量照常解析（收紧嵌套判定不误伤合法形态）', () => {
  const metadata = parseWindowsUpdateMetadata(String.raw`version: 1.2.3
files:
  # 合并结果就是这个形态：列表项缩进 2 空格，条目字段缩进 4 空格
  - url: ${x64InstallerName}
    sha512: 'gIfE+abc/=='
    size: 3
    isAdminRightsRequired: true
    releaseName: "Echo \"Music\" 1.2.3"

  # 条目之间可以有注释与空行
  - url: ${arm64InstallerName}
    sha512: "a\"b\\c\nd\u4e2d"
    size: 5
path: ${x64InstallerName}
sha512: 'gIfE+abc/=='
`);

  assert.equal(metadata.files.length, 2);
  assert.equal(metadata.files[0].sha512, 'gIfE+abc/==');
  assert.equal(metadata.files[0].size, 3);
  // 解析结果是标量文本，按原文写回后 js-yaml 读到的仍是布尔
  assert.equal(metadata.files[0].isAdminRightsRequired, 'true');
  assert.equal(metadata.files[0].releaseName, 'Echo "Music" 1.2.3');
  // JSON 兼容的转义（\" \\ \n \uXXXX）照常解出
  assert.equal(metadata.files[1].sha512, 'a"b\\c\nd中');
  const loaded = yaml.load(serializeWindowsUpdateMetadata(metadata));
  assert.equal(loaded.files[0].isAdminRightsRequired, true);
  assert.deepEqual(
    loaded.files.map((file) => file.url),
    [x64InstallerName, arm64InstallerName],
  );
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

/** 把一个手写值（没有来源原文）同时写到顶层字段与 files 条目字段上，序列化后用 js-yaml 读回 */
const roundTripScalar = (value) => {
  const serialized = serializeWindowsUpdateMetadata({
    version: '1.2.3',
    files: [{ url: x64InstallerName, sha512: 'hash', size: 3, extra: value }],
    path: x64InstallerName,
    sha512: 'hash',
    note: value,
  });
  return { serialized, loaded: yaml.load(serialized) };
};

test('没有来源原文的标量：只有确定能被 js-yaml 读回为相同字符串的写法才裸写', () => {
  // 评审实测：裸写时 '10.0' 被读成数字、'null' 读成 null、'true' 读成布尔、'2026-12-04' 读成 Date，
  // 以指示符 @ 开头的值甚至让 js-yaml（electron-updater 用的解析器）直接报错
  const cases = [
    // 像数字：整数、浮点、科学计数、十六进制 / 八进制 / 二进制、下划线分隔
    '10.0',
    '1.0',
    '2026',
    '1e3',
    '1E5',
    '1e+3',
    '1.2e3',
    '0x10',
    '0o17',
    '0b101',
    '1_000',
    '08',
    '1.',
    // 像布尔 / null
    'null',
    'NULL',
    'true',
    'False',
    'yes',
    'off',
    '~',
    // 像 ISO 日期时间
    '2026-12-04',
    '2026-12-04T07:30:59.832Z',
    // 以 YAML 指示符或保留字符开头
    '@foo',
    '`foo',
    '-foo',
    '+foo',
    '.foo',
    '#foo',
    '*foo',
    '&foo',
    '!foo',
    '%foo',
    '|foo',
    '>foo',
    '?foo',
    // 空串与空白；含引号 / 冒号 / 井号 / 方括号 / 反斜杠
    '',
    ' ',
    "it's",
    'say "hi"',
    'a:b',
    'a #b',
    'foo: bar',
    '[foo]',
    '{foo}',
    'a\\b',
    // 单引号写不下的形态：换行（会被折成空格）与控制字符（js-yaml 直接报错）
    'line1\nline2',
    ' line1\nline2 ',
    'line1\r\nline2',
    'a\tb',
    '\x01ctrl',
    '\x00',
  ];

  const problems = [];
  for (const value of cases) {
    try {
      const { loaded } = roundTripScalar(value);
      for (const [label, actual] of [
        ['顶层', loaded.note],
        ['files 条目', loaded.files[0].extra],
      ]) {
        if (typeof actual !== 'string' || actual !== value) {
          const type = actual instanceof Date ? 'Date' : typeof actual;
          problems.push(
            `${JSON.stringify(value)}（${label}）读回为 ${type} ${JSON.stringify(actual)}`,
          );
        }
      }
    } catch (error) {
      problems.push(`${JSON.stringify(value)} 解析失败：${error.reason ?? error.message}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('没有来源原文的标量：安全值继续裸写，其余加引号，布尔与数字保持原类型', () => {
  // 版本号、文件名这类安全值保持裸写，输出格式不变
  for (const version of ['2.3.3-beta.8', '1.0.0-rc.4', '1.0.0+build.1', '1.2.3']) {
    const serialized = serializeWindowsUpdateMetadata({
      version,
      files: [{ url: x64InstallerName, sha512: 'hash', size: 3 }],
      path: x64InstallerName,
      sha512: 'hash',
    });
    assert.equal(serialized.split('\n')[0], `version: ${version}`);
    assert.ok(serialized.includes(`  - url: ${x64InstallerName}\n`));
    assert.equal(yaml.load(serialized).version, version);
  }

  // 长得像数字 / 布尔 / 日期的字符串、以指示符开头的字符串：写成单引号，读回仍是相同的字符串
  for (const value of ['10.0', 'null', 'true', '2026-12-04', '@foo']) {
    const { serialized } = roundTripScalar(value);
    assert.equal(serialized.split('\n').at(-2), `note: '${value}'`);
  }

  // 手写的布尔与数字必须裸写并保持原类型：electron-updater 按 === true 判断 isAdminRightsRequired；
  // NaN / Infinity 写成 YAML 字面量 .nan / .inf，读回仍是相同的数字
  for (const [value, text] of [
    [true, 'true'],
    [false, 'false'],
    [100, '100'],
    [0.5, '0.5'],
    [-1, '-1'],
    [1e21, '1e+21'],
    [NaN, '.nan'],
    [Infinity, '.inf'],
    [-Infinity, '-.inf'],
  ]) {
    const { serialized, loaded } = roundTripScalar(value);
    assert.equal(serialized.split('\n').at(-2), `note: ${text}`);
    assert.equal(typeof loaded.note, typeof value, `${text} 顶层字段类型`);
    assert.ok(Object.is(loaded.note, value), `${text} 顶层字段的值`);
    assert.ok(Object.is(loaded.files[0].extra, value), `${text} files 条目字段的值`);
  }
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

test('拒绝不是裸文件名的安装包 url：发布资产扁平上传，带目录的地址发出去只会 404', async (t) => {
  const dir = await createTempDir(t);
  const x64Bytes = Buffer.from('x64-installer');
  const arm64Bytes = Buffer.from('arm64-installer');
  // 子目录里也放一份大小与 sha512 都对得上的 x64 安装包：
  // 只判断「解析后是否落在清单目录内」拦不住它，本地校验会全部通过
  await fs.mkdir(path.join(dir, 'sub'));
  await fs.writeFile(path.join(dir, 'sub', x64InstallerName), x64Bytes);
  await fs.writeFile(path.join(dir, x64InstallerName), x64Bytes);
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
  const cases = [
    ['清单目录内的子目录', `sub/${x64InstallerName}`],
    ['清单目录内的绝对路径', path.join(dir, x64InstallerName)],
    // 反斜杠在 Windows 上是目录分隔符，在类 Unix 上只是文件名里的普通字符，两种平台都要拒绝
    ['Windows 风格的目录分隔符', `sub\\${x64InstallerName}`],
    ['清单目录之外', `../${x64InstallerName}`],
    ['清单目录之外的绝对路径', path.join(dir, '..', x64InstallerName)],
  ];
  for (const [name, url] of cases) {
    await t.test(name, async () => {
      await fs.writeFile(
        x64Path,
        buildMetadataText({
          version: '1.2.3',
          url,
          sha512: sha512Of(x64Bytes),
          size: x64Bytes.length,
        }),
      );
      await assert.rejects(() => loadAndMergeWindowsUpdateMetadata(x64Path, arm64Path), /裸文件名/);
    });
  }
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

// 合并清单能否按架构选包，完全取决于 electron-updater 的 findFile / resolveFiles 的真实行为，
// 所以契约测试直接加载 node_modules 里的真实实现，升级 electron-updater 后语义变了会被发现。
// 它是 electron-updater 的 CommonJS 内部模块，按文件路径加载，不经过包入口。
const require = createRequire(import.meta.url);
const { findFile, parseUpdateInfo, resolveFiles } = require(
  fileURLToPath(
    new URL('../node_modules/electron-updater/out/providers/Provider.js', import.meta.url),
  ),
);

/** 临时切换 process.arch（findFile 直接读它），结束后恢复成原来的属性描述 */
const withArch = (arch, run) => {
  const original = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  try {
    return run();
  } finally {
    Object.defineProperty(process, 'arch', original);
  }
};

test('契约：electron-updater 的 findFile 在合并清单上按架构选包，匹配区分大小写', async (t) => {
  const { x64Path, arm64Path } = await setupReleaseDir(t);
  const merged = await loadAndMergeWindowsUpdateMetadata(x64Path, arm64Path);
  const serialized = serializeWindowsUpdateMetadata(merged);

  // 与更新器的调用链一致：parseUpdateInfo 用 js-yaml 读清单，resolveFiles 解析出下载地址，
  // NsisUpdater 再按 findFile(files, 'exe') 挑选安装包
  const baseUrl = new URL('https://github.com/owner/repo/releases/download/v1.2.3/');
  const manifestUrl = new URL('latest.yml', baseUrl);
  const resolve = (text) => resolveFiles(parseUpdateInfo(text, 'latest.yml', manifestUrl), baseUrl);
  const pick = (files, arch) => withArch(arch, () => findFile(files, 'exe').info.url);

  const files = resolve(serialized);
  // 各架构选到各自的安装包；清单里没有 ia32 安装包，回退到列表第一个 exe（x64）
  assert.equal(pick(files, 'arm64'), arm64InstallerName);
  assert.equal(pick(files, 'x64'), x64InstallerName);
  assert.equal(pick(files, 'ia32'), x64InstallerName);

  // 反例：arm64 条目的文件名改成大写后，arm64 客户端匹配不到，回退到 x64。
  // 匹配区分大小写，正是脚本拒绝大写架构标识的原因。脚本的架构校验会拦下这种清单，
  // 所以这里在合并产物上手工改写。
  const upperFiles = resolve(
    serialized.replaceAll(arm64InstallerName, arm64InstallerName.replace('arm64', 'ARM64')),
  );
  assert.equal(pick(upperFiles, 'arm64'), x64InstallerName);

  // withArch 结束后 process.arch 恢复原值，不影响后续用例
  const originalArch = process.arch;
  assert.equal(
    withArch('ia32', () => process.arch),
    'ia32',
  );
  assert.equal(process.arch, originalArch);
});
