// 合并 Windows x64 与 ARM64 的自动更新清单。
//
// electron-builder 只为 Linux 的更新清单追加架构后缀（latest-linux-arm64.yml），
// Windows 的更新清单固定叫 latest.yml，因此 x64 与 ARM64 两个独立的构建任务会各自
// 产出一份只列单架构安装包的 latest.yml。若发布时只剩 x64 那份，electron-updater
// 在清单里找不到 URL 含 process.arch（arm64）的文件时会回退到第一个 .exe，
// 于是 ARM64 客户端会静默下载 x64 安装包。
//
// 这里把两份清单合并成一份同时列出双架构安装包的 latest.yml：electron-updater 的
// findFile 会优先挑选 URL 中包含 process.arch 的安装包，从而各架构各取所需。
//
// 发布任务是干净 runner，不会先安装项目依赖，所以脚本只使用 Node 内置模块，
// 并针对 electron-builder 生成的最小 YAML 结构做严格解析与校验。

import { createHash } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ARCH_LABELS = { x64: 'x64', arm64: 'ARM64' };

// 每个标量在来源清单里的原始写法（裸值或带引号），按对象身份记录，合并后按原文写回。
// 这样 electron-updater 用 js-yaml 读回时的类型与原清单完全一致（布尔仍是布尔、
// 带引号的 '10.0' 仍是字符串），脚本不必自己推断 YAML 的类型规则。
const rawScalars = new WeakMap();

const rememberRaw = (holder, key, rawValue) => {
  const raw = rawScalars.get(holder) ?? {};
  raw[key] = rawValue;
  rawScalars.set(holder, raw);
};

const scalarText = (value, raw) => (raw === undefined ? yamlScalar(value) : raw);

// 解析 electron-builder（js-yaml）写出的标量：支持裸值、单引号与双引号。
const parseScalar = (raw) => {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    // 双引号标量只认 JSON 兼容的转义（\" \\ \n \uXXXX 等）。YAML 专有的转义（\a \e \N \x…）
    // JSON.parse 解析不了，不能回退成「去掉引号的原样文本」——那会得到未解转义的错误值。
    try {
      return JSON.parse(value);
    } catch {
      throw new Error(`更新清单的双引号标量包含暂不支持的转义（只支持 JSON 兼容的转义）：${value}`);
    }
  }
  return value;
};

const assignFileField = (file, key, rawValue) => {
  file[key] = key === 'size' ? Number(rawValue.trim()) : parseScalar(rawValue);
  rememberRaw(file, key, rawValue.trim());
};

/**
 * 解析更新清单。只要求识别顶层标量与 files 列表；无法完整保留的内容
 * （块标量、files 之外或列表项内部的嵌套块、YAML 专有转义）直接抛错，
 * 避免清单格式变化时静默丢字段或改变结构。
 * @param {string} text
 */
export const parseWindowsUpdateMetadata = (text) => {
  const metadata = { files: [] };
  let currentFile = null;
  let inFiles = false;
  // files 列表项「-」所在的列；条目的字段固定在它右侧 2 格（紧跟「- 」之后）
  let filesIndent = null;

  for (const rawLine of String(text).replaceAll('\r\n', '\n').split('\n')) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const content = rawLine.trim();

    // 列表项先于缩进判断：js-yaml 目前对 files 输出 2 空格缩进，
    // 但缩进为 0 的列表项同样合法，不能因为 indent === 0 被当成顶层行丢掉。
    if (content.startsWith('- ')) {
      if (!inFiles) throw new Error(`更新清单在 files 之外出现列表项：${content}`);
      // 列表项必须与 files 的其它列表项对齐。缩进更深的是条目内部的嵌套列表，
      // 放行的话会被当成一个新的 files 条目，清单里凭空多出一个安装包。
      if (filesIndent !== null && indent !== filesIndent) {
        throw new Error(`更新清单的 files 列表项内出现暂不支持的嵌套列表项：${content}`);
      }
      filesIndent = indent;
      currentFile = {};
      metadata.files.push(currentFile);
      const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(content.slice(2));
      if (!match) throw new Error(`无法解析更新清单的 files 列表项：${content}`);
      assignFileField(currentFile, match[1], match[2]);
      continue;
    }

    if (indent === 0) {
      inFiles = false;
      currentFile = null;
      filesIndent = null;
      if (content === 'files:') {
        inFiles = true;
        continue;
      }
      const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(content);
      if (!match) throw new Error(`无法解析更新清单的顶层内容：${content}`);
      const rawValue = match[2].trim();
      // 块标量（如未来的 releaseNotes: |）会把后续缩进行当正文，当前解析器
      // 无法完整保留，直接报错让维护者扩展解析逻辑，避免静默丢字段。
      if (rawValue.startsWith('|') || rawValue.startsWith('>')) {
        throw new Error(`更新清单的 ${match[1]} 使用了暂不支持的块标量：${content}`);
      }
      metadata[match[1]] = parseScalar(match[2]);
      rememberRaw(metadata, match[1], match[2].trim());
      continue;
    }

    // 缩进行只允许出现在 files 列表内，其余嵌套内容说明清单格式已变化。
    if (!inFiles) throw new Error(`更新清单出现无法解析的嵌套内容：${content}`);
    if (!currentFile) throw new Error(`更新清单的 files 字段缺少列表项：${content}`);
    // 条目的字段必须与该条目的第一个字段（紧跟「- 」）对齐。更深的缩进是嵌套块（如 meta: 下的
    // k: v），更浅的缩进不是合法 YAML；此前两者都会被拍平成条目字段，悄悄改变清单结构。
    if (indent !== filesIndent + 2) {
      throw new Error(`更新清单的 files 列表项内出现暂不支持的嵌套内容：${content}`);
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(content);
    if (!match) throw new Error(`无法解析更新清单的 files 字段：${content}`);
    assignFileField(currentFile, match[1], match[2]);
  }

  return metadata;
};

const requireString = (value, label) => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} 缺失或为空`);
  }
  return value;
};

// 从单架构清单中挑出唯一安装包，并确认文件名确实属于该架构。
const pickInstaller = (metadata, arch) => {
  const label = ARCH_LABELS[arch];
  const files = Array.isArray(metadata.files) ? metadata.files : [];
  const installers = files.filter(
    (file) => typeof file.url === 'string' && file.url.toLowerCase().endsWith('.exe'),
  );
  if (installers.length !== 1) {
    throw new Error(`${label} 清单必须且只能包含一个 .exe 安装包，实际为 ${installers.length} 个`);
  }

  // 带回条目上的全部字段：electron-builder 会把 isAdminRightsRequired 这类逐文件信息写在条目上，
  // electron-updater 再按 fileInfo.info 读取；只保留 url/sha512/size 会把它们悄悄丢掉。
  const source = installers[0];
  const installer = { ...source };
  if (rawScalars.has(source)) rawScalars.set(installer, { ...rawScalars.get(source) });
  const url = requireString(installer.url, `${label} 安装包 url`);
  requireString(installer.sha512, `${label} 安装包 sha512`);
  if (!Number.isInteger(installer.size) || installer.size <= 0) {
    throw new Error(`${label} 安装包 size 必须为正整数，实际为 ${installer.size}`);
  }

  // 架构标识必须是文件名里的小写架构名：electron-updater 的 findFile 用大小写
  // 敏感的 includes(process.arch) 匹配，写成大写会让 ARM64 客户端匹配失败并回退
  // 到第一个 .exe（正是本脚本要防的「误选 x64 安装包」）。
  if (!url.includes(arch)) {
    throw new Error(`${label} 安装包文件名不包含架构标识 ${arch}：${url}`);
  }
  // 反向校验，避免两份清单被互换或误标（arm64 不包含 x64 子串，反之亦然）。
  const opposite = arch === 'x64' ? 'arm64' : 'x64';
  if (url.includes(opposite)) {
    throw new Error(`${label} 安装包文件名混入了 ${opposite} 标识：${url}`);
  }

  return installer;
};

/**
 * 合并两份单架构更新清单，得到一份 electron-updater 可按 process.arch 选择的双架构清单。
 * @param {{ x64: object, arm64: object }} inputs
 */
export const mergeWindowsUpdateMetadata = ({ x64, arm64 }) => {
  const x64Version = requireString(x64?.version, 'x64 清单 version');
  const arm64Version = requireString(arm64?.version, 'ARM64 清单 version');
  if (x64Version !== arm64Version) {
    throw new Error(`两份清单版本不一致：x64=${x64Version}，ARM64=${arm64Version}`);
  }

  const x64Installer = pickInstaller(x64, 'x64');
  const arm64Installer = pickInstaller(arm64, 'arm64');

  // releaseDate 是 ISO 字符串，但不能直接按字典序比较（两侧时区偏移不同会排错），
  // 按时间戳取较晚的一份；无法解析的值会被忽略，全部无效时不写 releaseDate。
  const releaseDate = [
    { value: x64.releaseDate, raw: rawScalars.get(x64)?.releaseDate },
    { value: arm64.releaseDate, raw: rawScalars.get(arm64)?.releaseDate },
  ]
    .filter((entry) => typeof entry.value === 'string' && entry.value.trim() !== '')
    .map((entry) => ({ ...entry, time: Date.parse(entry.value) }))
    .filter((entry) => Number.isFinite(entry.time))
    .sort((a, b) => a.time - b.time)
    .at(-1);

  const merged = {
    // 保留 x64 清单的其余顶层字段（如未来新增的兼容字段），再覆盖合并结果。
    ...x64,
    version: x64Version,
    files: [x64Installer, arm64Installer],
    path: x64Installer.url,
    sha512: x64Installer.sha512,
  };
  if (releaseDate) merged.releaseDate = releaseDate.value;
  else delete merged.releaseDate;
  // path / sha512 取自 x64 安装包条目，原始写法也跟着它走
  rawScalars.set(merged, {
    ...rawScalars.get(x64),
    version: rawScalars.get(x64)?.version,
    path: rawScalars.get(x64Installer)?.url,
    sha512: rawScalars.get(x64Installer)?.sha512,
    releaseDate: releaseDate ? releaseDate.raw : undefined,
  });
  return merged;
};

// 裸值会被 js-yaml（electron-updater 用来读清单的解析器）按 YAML 的类型规则解析：'10.0' 读成数字、
// 'null' 读成 null、'2026-12-04' 读成 Date，'@foo' 这种以保留字符开头的值甚至直接解析失败。
// 所以没有来源原文的字符串只对确定能原样读回的写法裸写，其余一律加引号。
// 首字符限定为字母或数字（不以 - + . 等符号开头），其余字符只允许字母、数字与 - _ . +。
const BARE_STRING = /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/;
// 像数字：十进制整数 / 浮点 / 科学计数、下划线分隔，以及 0x / 0o / 0b 前缀。判定故意比 js-yaml 宽，
// 多排除几个只会多加一对引号，不会读错类型。
const NUMBER_LIKE = /^(?:0[xXoObB][0-9a-fA-F_]+|[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?)$/;
// 像布尔 / null：js-yaml 只认 true / false / null / ~，这里连同 YAML 1.1 的 yes / no / on / off 一起排除
const BOOL_OR_NULL_LIKE = /^(?:y|yes|true|on|n|no|false|off|null|~)$/i;
// 像 ISO 日期时间：js-yaml 的时间戳一律以「四位年份-」开头
const DATE_LIKE = /^[0-9]{4}-/;

const yamlScalar = (value) => {
  // 布尔与数字按字面写出即可读回相同的值，NaN / Infinity 对应 YAML 字面量 .nan / .inf
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '.nan';
    if (value === Infinity) return '.inf';
    if (value === -Infinity) return '-.inf';
    return String(value);
  }

  const text = String(value);
  if (
    BARE_STRING.test(text) &&
    !NUMBER_LIKE.test(text) &&
    !BOOL_OR_NULL_LIKE.test(text) &&
    !DATE_LIKE.test(text)
  ) {
    return text;
  }
  // 单引号内除 ''（表示一个单引号）外都是字面量，但换行会被折成空格、除制表符外的控制字符会让
  // js-yaml 直接报错；这类字符串改用双引号，JSON 的转义写法是 YAML 1.2 双引号转义的子集。
  if (/[\u0000-\u0008\u000A-\u001F]/.test(text)) return JSON.stringify(text);
  return `'${text.replaceAll("'", "''")}'`;
};

/**
 * 序列化为 electron-builder 风格的更新清单。
 * @param {object} metadata
 */
export const serializeWindowsUpdateMetadata = (metadata) => {
  const topRaw = rawScalars.get(metadata) ?? {};
  const lines = [`version: ${scalarText(metadata.version, topRaw.version)}`, 'files:'];
  for (const file of metadata.files) {
    const fileRaw = rawScalars.get(file) ?? {};
    lines.push(`  - url: ${scalarText(file.url, fileRaw.url)}`);
    lines.push(`    sha512: ${scalarText(file.sha512, fileRaw.sha512)}`);
    lines.push(`    size: ${file.size}`);
    // 条目上的其余字段（如 isAdminRightsRequired）原样保留，顺序与 electron-builder 的输出一致
    for (const [key, value] of Object.entries(file)) {
      if (key === 'url' || key === 'sha512' || key === 'size') continue;
      if (value == null || typeof value === 'object') continue;
      lines.push(`    ${key}: ${scalarText(value, fileRaw[key])}`);
    }
  }
  lines.push(`path: ${scalarText(metadata.path, topRaw.path)}`);
  lines.push(`sha512: ${scalarText(metadata.sha512, topRaw.sha512)}`);
  if (metadata.releaseDate) {
    lines.push(`releaseDate: ${scalarText(metadata.releaseDate, topRaw.releaseDate)}`);
  }

  const knownKeys = new Set(['version', 'files', 'path', 'sha512', 'releaseDate']);
  for (const [key, value] of Object.entries(metadata)) {
    if (knownKeys.has(key) || typeof value === 'object' || value == null) continue;
    lines.push(`${key}: ${scalarText(value, topRaw[key])}`);
  }

  return `${lines.join('\n')}\n`;
};

const sha512File = async (filePath) => {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('base64');
};

// 校验清单引用的安装包确实存在，且大小/哈希与清单一致。
const verifyInstaller = async (metadataPath, installer, arch) => {
  const label = ARCH_LABELS[arch];
  // Release 资产是扁平上传的，清单里的 url 只能是裸文件名。只判断「解析后是否落在清单目录内」
  // 并不够：子目录（sub/x.exe）与目录内的绝对路径都能通过，原样写进清单后客户端只会拿到 404。
  // 反斜杠在 Windows 上是目录分隔符，与 / 同样拒绝，不依赖运行平台的路径语义。
  if (/[\\/]/.test(installer.url) || path.isAbsolute(installer.url)) {
    throw new Error(`${label} 安装包 url 必须是裸文件名（不含目录或绝对路径）：${installer.url}`);
  }

  const baseDir = path.dirname(path.resolve(metadataPath));
  const installerPath = path.resolve(baseDir, installer.url);

  let stat;
  try {
    stat = await fs.stat(installerPath);
  } catch {
    throw new Error(`${label} 安装包不存在：${installerPath}`);
  }
  if (!stat.isFile()) throw new Error(`${label} 安装包不是文件：${installerPath}`);
  if (stat.size !== installer.size) {
    throw new Error(`${label} 安装包大小与清单不一致：清单 ${installer.size}，实际 ${stat.size}`);
  }

  const actualSha512 = await sha512File(installerPath);
  if (actualSha512 !== installer.sha512) {
    throw new Error(`${label} 安装包 sha512 与清单不一致：${installer.url}`);
  }
};

/**
 * 读取两份清单文件、合并，并校验各自引用的安装包。
 * @param {string} x64MetadataPath
 * @param {string} arm64MetadataPath
 */
export const loadAndMergeWindowsUpdateMetadata = async (x64MetadataPath, arm64MetadataPath) => {
  const [x64Text, arm64Text] = await Promise.all([
    fs.readFile(x64MetadataPath, 'utf8'),
    fs.readFile(arm64MetadataPath, 'utf8'),
  ]);

  const merged = mergeWindowsUpdateMetadata({
    x64: parseWindowsUpdateMetadata(x64Text),
    arm64: parseWindowsUpdateMetadata(arm64Text),
  });

  await verifyInstaller(x64MetadataPath, merged.files[0], 'x64');
  await verifyInstaller(arm64MetadataPath, merged.files[1], 'arm64');
  return merged;
};

const main = async () => {
  const [x64MetadataPath, arm64MetadataPath, outputPath] = process.argv.slice(2);
  if (!x64MetadataPath || !arm64MetadataPath || !outputPath) {
    throw new Error(
      '用法: node scripts/merge-windows-update-metadata.mjs <x64 latest.yml> <arm64 latest.yml> <输出 latest.yml>',
    );
  }

  const merged = await loadAndMergeWindowsUpdateMetadata(x64MetadataPath, arm64MetadataPath);
  await fs.writeFile(outputPath, serializeWindowsUpdateMetadata(merged), 'utf8');

  console.log(`[merge-windows-update-metadata] 已合并 Windows 更新清单 v${merged.version}`);
  for (const file of merged.files) {
    console.log(`  - ${file.url} (${file.size} bytes)`);
  }
};

// 经符号链接调用时 import.meta.url 是解析后的真实路径，与 argv[1] 不相等。
// 入口判定必须按真实路径比较，否则会静默跳过 main、以退出码 0 结束而不产出任何文件。
const isEntryPoint = () => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isEntryPoint()) {
  try {
    await main();
  } catch (error) {
    console.error(`[merge-windows-update-metadata] ${error.message}`);
    process.exitCode = 1;
  }
}
