import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import type {
  AudioEffectPlaybackOptions,
  DspProviderInspection,
  DspProviderRecord,
} from '../../shared/audio';

const METADATA_FILE = 'provider.json';
const PROVIDER_EXTENSIONS = new Set(['.dll', '.dylib', '.so']);
const RETIRE_DELAYS_MS = [50, 150, 500, 1_500, 5_000, 15_000, 60_000] as const;
const CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/u;
const MAX_BUNDLED_PROVIDER_BYTES = 256 * 1024 * 1024;

const isValidOwnerId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 256 &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/u.test(value);

const normalizeOwners = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const owners: string[] = [];
  for (const item of value) {
    if (isValidOwnerId(item) && !owners.includes(item)) owners.push(item);
  }
  return owners;
};

/** 独占引擎：归属数组精确等于仅包含当前插件安装标识。 */
export const getExclusiveDspProviderIds = (
  records: Array<{ providerId: string; pluginOwners?: string[] }>,
  installation: string,
): string[] =>
  records
    .filter((record) => {
      const owners = record.pluginOwners ?? [];
      return owners.length === 1 && owners[0] === installation;
    })
    .map((record) => record.providerId);

export const hasDspProviderInstallation = (
  records: Array<{ pluginOwners?: string[] }>,
  installation: string,
): boolean => records.some((record) => (record.pluginOwners ?? []).includes(installation));

interface ProviderMetadata {
  schemaVersion: 1;
  providerId: string;
  current: {
    contentHash: string;
    extension: string;
    originalFileName: string;
    importedAt: number;
    inspection: DspProviderInspection;
  };
  legacyPaths?: string[];
  /** 安装过当前引擎的插件 id 列表；手动导入或无插件归属时省略。 */
  pluginOwners?: string[];
}

type InspectProvider = (providerPath: string) => Promise<DspProviderInspection>;
type ReportIssue = (message: string, error?: unknown) => void;
type MetadataReadResult =
  | { status: 'missing' }
  | { status: 'valid'; metadata: ProviderMetadata }
  | { status: 'invalid'; error: Error };

const hashText = (value: string): string => createHash('sha256').update(value).digest('hex');

const hashFile = (filePath: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const input = fs.createReadStream(filePath);
    input.on('error', reject);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('end', () => resolve(hash.digest('hex')));
  });

const copyFileAndHash = async (sourcePath: string, targetPath: string): Promise<string> => {
  const hash = createHash('sha256');
  const input = fs.createReadStream(sourcePath);
  input.on('data', (chunk) => hash.update(chunk));
  await pipeline(input, fs.createWriteStream(targetPath, { flags: 'wx' }));
  return hash.digest('hex');
};

const normalizeProviderId = (value: unknown): string => {
  const providerId = typeof value === 'string' ? value.trim() : '';
  if (!providerId || providerId.length > 256 || /[\u0000-\u001f\u007f]/u.test(providerId)) {
    throw new Error('Provider ID 无效');
  }
  return providerId;
};

const normalizeInspection = (value: DspProviderInspection): DspProviderInspection => {
  const providerId = normalizeProviderId(value?.providerId);
  return {
    providerId,
    providerVersion: String(value.providerVersion ?? '').trim(),
    latencyFrames: Number(value.latencyFrames) || 0,
    preferredBlockFrames: Number(value.preferredBlockFrames) || 0,
    maxChannels: Number(value.maxChannels) || 0,
    manifestJson: String(value.manifestJson ?? ''),
    stateJson: String(value.stateJson ?? ''),
  };
};

const metadataPath = (providerDirectory: string): string =>
  path.join(providerDirectory, METADATA_FILE);

const versionPath = (providerDirectory: string, metadata: ProviderMetadata): string =>
  path.join(providerDirectory, `${metadata.current.contentHash}${metadata.current.extension}`);

const recordFromMetadata = (
  providerDirectory: string,
  metadata: ProviderMetadata,
): DspProviderRecord => ({
  ...metadata.current.inspection,
  providerId: metadata.providerId,
  path: versionPath(providerDirectory, metadata),
  contentHash: metadata.current.contentHash,
  originalFileName: metadata.current.originalFileName,
  importedAt: metadata.current.importedAt,
  legacyPaths: metadata.legacyPaths,
  pluginOwners: metadata.pluginOwners?.length ? [...metadata.pluginOwners] : undefined,
});

const readMetadata = async (providerDirectory: string): Promise<MetadataReadResult> => {
  let serialized: string;
  try {
    serialized = await fs.promises.readFile(metadataPath(providerDirectory), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return {
      status: 'invalid',
      error: new Error('Provider 元数据无法读取', { cause: error }),
    };
  }
  try {
    const value = JSON.parse(serialized) as ProviderMetadata;
    const providerId = normalizeProviderId(value?.providerId);
    if (
      value?.schemaVersion !== 1 ||
      !CONTENT_HASH_PATTERN.test(value.current?.contentHash ?? '') ||
      !PROVIDER_EXTENSIONS.has(value.current?.extension) ||
      path.basename(providerDirectory) !== hashText(providerId) ||
      normalizeProviderId(value.current?.inspection?.providerId) !== providerId ||
      (value.pluginOwners !== undefined &&
        (!Array.isArray(value.pluginOwners) ||
          value.pluginOwners.some((item) => !isValidOwnerId(item))))
    )
      throw new Error('Provider 元数据格式或目录身份无效');
    const pluginOwners = normalizeOwners(value.pluginOwners);
    return {
      status: 'valid',
      metadata: {
        ...value,
        ...(pluginOwners.length ? { pluginOwners } : { pluginOwners: undefined }),
      },
    };
  } catch (error) {
    return {
      status: 'invalid',
      error: new Error('Provider 元数据无法解析或版本不受支持', { cause: error }),
    };
  }
};

const writeMetadata = async (
  providerDirectory: string,
  metadata: ProviderMetadata,
): Promise<void> => {
  const temporaryPath = path.join(providerDirectory, `.provider-${randomUUID()}.json.tmp`);
  await fs.promises.writeFile(temporaryPath, JSON.stringify(metadata, null, 2), {
    encoding: 'utf8',
    flag: 'wx',
  });
  try {
    await fs.promises.rename(temporaryPath, metadataPath(providerDirectory));
  } catch (error) {
    await fs.promises.unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
};

const scheduleRetire = (
  filePath: string,
  reportIssue: ReportIssue,
  retiring: Set<string>,
  attempt = 0,
  removeParent = true,
): void => {
  if (attempt === 0) {
    if (retiring.has(filePath)) return;
    retiring.add(filePath);
  }
  void fs.promises
    .unlink(filePath)
    .then(() => {
      retiring.delete(filePath);
      if (removeParent) void fs.promises.rmdir(path.dirname(filePath)).catch(() => undefined);
    })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        retiring.delete(filePath);
        return;
      }
      if (
        (error.code !== 'EPERM' && error.code !== 'EBUSY') ||
        attempt >= RETIRE_DELAYS_MS.length
      ) {
        retiring.delete(filePath);
        reportIssue(`Provider 文件回收失败: ${filePath}`, error);
        return;
      }
      const delay = RETIRE_DELAYS_MS[attempt];
      const timer = setTimeout(
        () => scheduleRetire(filePath, reportIssue, retiring, attempt + 1, removeParent),
        delay,
      );
      timer.unref();
    });
};

const collectOldVersions = async (
  providerDirectory: string,
  reportIssue: ReportIssue,
  retiring: Set<string>,
  keepFileName?: string,
): Promise<void> => {
  const entries = await fs.promises
    .readdir(providerDirectory, { withFileTypes: true })
    .catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || entry.name === METADATA_FILE || entry.name === keepFileName) continue;
    if (entry.name.startsWith('.provider-') || entry.name.startsWith('.import-')) {
      const stat = await fs.promises
        .stat(path.join(providerDirectory, entry.name))
        .catch(() => null);
      if (stat && Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1_000) continue;
    }
    scheduleRetire(path.join(providerDirectory, entry.name), reportIssue, retiring);
  }
};

export class DspProviderRegistry {
  private readonly ready: Promise<void>;
  private legacyMigration: Promise<void> | null = null;
  private operationQueue: Promise<void> = Promise.resolve();
  private readonly reportedMetadataErrors = new Set<string>();
  private readonly retiring = new Set<string>();

  constructor(
    private readonly root: string,
    private readonly inspect: InspectProvider,
    private readonly reportIssue: ReportIssue = (message, error) => console.warn(message, error),
  ) {
    this.ready = this.collectStartupGarbage().catch((error) => {
      this.reportIssue('Provider 启动回收失败', error);
    });
  }

  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.operationQueue;
    let release!: () => void;
    this.operationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async prepareImport(
    sourcePath: string,
    expectedContentHash?: string,
  ): Promise<DspProviderRecord> {
    await this.ready;
    const expectedHash = expectedContentHash?.trim().toLowerCase() ?? '';
    if (expectedContentHash !== undefined && !CONTENT_HASH_PATTERN.test(expectedHash)) {
      throw new Error('音效引擎 SHA-256 校验值无效');
    }
    const extension = path.extname(sourcePath).toLowerCase();
    if (!PROVIDER_EXTENSIONS.has(extension)) throw new Error('不支持的 Provider 文件格式');
    if (expectedHash) {
      const stat = await fs.promises.stat(sourcePath).catch(() => null);
      if (!stat?.isFile() || stat.size <= 0 || stat.size > MAX_BUNDLED_PROVIDER_BYTES) {
        throw new Error('请选择当前平台的音效引擎动态库（最大256 MiB）');
      }
    }
    await fs.promises.mkdir(this.root, { recursive: true });
    const sourceHash = await hashFile(sourcePath);
    if (expectedHash && sourceHash !== expectedHash) {
      throw new Error('音效引擎文件与授权时的校验值不一致');
    }
    const installed = await this.findCurrentByContentHash(sourceHash);
    if (installed) return installed;
    const stagingPath = path.join(this.root, `.import-${randomUUID()}${extension}`);
    try {
      // Preserve zero-write duplicate imports, but hash the actual copied byte stream again so
      // replacing the selected source during import can never mismatch the installed filename.
      const contentHash = await copyFileAndHash(sourcePath, stagingPath);
      if (expectedHash && contentHash !== expectedHash) {
        throw new Error('音效引擎文件与授权时的校验值不一致');
      }
      const installedAfterCopy = await this.findCurrentByContentHash(contentHash);
      if (installedAfterCopy) {
        await fs.promises.unlink(stagingPath);
        return installedAfterCopy;
      }
      const inspection = normalizeInspection(await this.inspect(stagingPath));
      const providerDirectory = path.join(this.root, hashText(inspection.providerId));
      const targetPath = path.join(providerDirectory, `${contentHash}${extension}`);
      await fs.promises.mkdir(providerDirectory, { recursive: true });
      if (
        await fs.promises
          .stat(targetPath)
          .then(() => true)
          .catch(() => false)
      ) {
        await fs.promises.unlink(stagingPath);
      } else {
        await fs.promises.rename(stagingPath, targetPath);
      }
      return {
        ...inspection,
        path: targetPath,
        contentHash,
        originalFileName: path.basename(sourcePath),
        importedAt: Date.now(),
      };
    } catch (error) {
      await fs.promises.unlink(stagingPath).catch(() => undefined);
      throw error;
    }
  }

  /**
   * ownerPluginId 三态：
   * - undefined（默认/回滚）：保留既有 pluginOwners，不在回滚时丢归属；
   * - null（手动导入）：清除 pluginOwners，使引擎成为独立引擎；
   * - 非空字符串（插件安装）：新记录或已有插件归属时追加；已存在的手动/历史独立引擎不被认领。
   */
  async commit(
    record: DspProviderRecord,
    options: boolean | { collect?: boolean; ownerPluginId?: string | null } = true,
  ): Promise<DspProviderRecord> {
    await this.ready;
    this.assertManagedRecordPath(record);
    const collect = typeof options === 'boolean' ? options : (options.collect ?? true);
    const ownerPluginId = typeof options === 'boolean' ? undefined : options.ownerPluginId;
    const providerDirectory = path.join(this.root, hashText(record.providerId));
    const existing = await this.readProviderMetadata(providerDirectory);
    if (existing.status === 'invalid') throw existing.error;
    const existingOwners =
      existing.status === 'valid' ? normalizeOwners(existing.metadata.pluginOwners) : [];
    let pluginOwners: string[] = existingOwners;
    if (ownerPluginId === null) {
      pluginOwners = [];
    } else if (typeof ownerPluginId === 'string' && isValidOwnerId(ownerPluginId.trim())) {
      const normalizedOwner = ownerPluginId.trim();
      if (existing.status !== 'valid' || existingOwners.length > 0) {
        pluginOwners = existingOwners.includes(normalizedOwner)
          ? [...existingOwners]
          : [...existingOwners, normalizedOwner];
      } else {
        pluginOwners = [];
      }
    }
    const extension = path.extname(record.path).toLowerCase();
    const metadata: ProviderMetadata = {
      schemaVersion: 1,
      providerId: record.providerId,
      current: {
        contentHash: record.contentHash,
        extension,
        originalFileName: record.originalFileName,
        importedAt: record.importedAt,
        inspection: normalizeInspection(record),
      },
      legacyPaths: existing.status === 'valid' ? existing.metadata.legacyPaths : undefined,
      ...(pluginOwners.length ? { pluginOwners } : { pluginOwners: undefined }),
    };
    // 旧版本异步回收的 rmdir 可能刚移除空目录，提交元数据前确保目录存在。
    await fs.promises.mkdir(providerDirectory, { recursive: true });
    await writeMetadata(providerDirectory, metadata);
    if (collect)
      await collectOldVersions(
        providerDirectory,
        this.reportIssue,
        this.retiring,
        path.basename(record.path),
      );
    return recordFromMetadata(providerDirectory, metadata);
  }

  async current(providerId: string): Promise<DspProviderRecord | null> {
    await this.ready;
    const normalizedId = normalizeProviderId(providerId);
    const providerDirectory = path.join(this.root, hashText(normalizedId));
    const result = await this.readProviderMetadata(providerDirectory);
    if (result.status !== 'valid' || result.metadata.providerId !== normalizedId) return null;
    const record = recordFromMetadata(providerDirectory, result.metadata);
    return (await fs.promises
      .stat(record.path)
      .then(() => true)
      .catch(() => false))
      ? record
      : null;
  }

  async rollback(candidate: DspProviderRecord, previous: DspProviderRecord | null): Promise<void> {
    await this.ready;
    this.assertManagedRecordPath(candidate);
    const providerDirectory = path.join(this.root, hashText(candidate.providerId));
    if (previous) {
      await this.commit(previous, false);
    } else {
      const installed = await this.readProviderMetadata(providerDirectory);
      if (
        installed.status === 'valid' &&
        installed.metadata.current.contentHash === candidate.contentHash
      ) {
        await fs.promises.unlink(metadataPath(providerDirectory)).catch(() => undefined);
      }
    }
    await this.discard(candidate);
  }

  async collect(providerId: string): Promise<void> {
    await this.ready;
    const normalizedId = normalizeProviderId(providerId);
    const providerDirectory = path.join(this.root, hashText(normalizedId));
    const result = await this.readProviderMetadata(providerDirectory);
    if (result.status !== 'valid') return;
    await collectOldVersions(
      providerDirectory,
      this.reportIssue,
      this.retiring,
      path.basename(versionPath(providerDirectory, result.metadata)),
    );
  }

  async discard(record: DspProviderRecord): Promise<void> {
    await this.ready;
    this.assertManagedRecordPath(record);
    const providerDirectory = path.join(this.root, hashText(record.providerId));
    const existing = await this.readProviderMetadata(providerDirectory);
    if (existing.status === 'invalid') return;
    if (existing.status === 'valid' && existing.metadata.current.contentHash === record.contentHash)
      return;
    scheduleRetire(record.path, this.reportIssue, this.retiring);
  }

  async list(): Promise<DspProviderRecord[]> {
    await this.ready;
    await fs.promises.mkdir(this.root, { recursive: true });
    await this.collectRootOrphans();
    await this.ensureLegacyMigration();
    const entries = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    const providers: DspProviderRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const providerDirectory = path.join(this.root, entry.name);
      const result = await this.readProviderMetadata(providerDirectory);
      if (result.status === 'missing') {
        await collectOldVersions(providerDirectory, this.reportIssue, this.retiring);
        continue;
      }
      if (result.status === 'invalid') continue;
      const record = recordFromMetadata(providerDirectory, result.metadata);
      if (
        !(await fs.promises
          .stat(record.path)
          .then(() => true)
          .catch(() => false))
      )
        continue;
      providers.push(record);
      await collectOldVersions(
        providerDirectory,
        this.reportIssue,
        this.retiring,
        path.basename(record.path),
      );
    }
    return providers.sort((left, right) => left.providerId.localeCompare(right.providerId));
  }

  async delete(providerId: string): Promise<void> {
    await this.ready;
    const normalizedId = normalizeProviderId(providerId);
    const providerDirectory = path.join(this.root, hashText(normalizedId));
    const result = await this.readProviderMetadata(providerDirectory);
    if (result.status === 'invalid') throw result.error;
    if (result.status === 'missing' || result.metadata.providerId !== normalizedId) return;
    await this.retireMetadata(providerDirectory);
  }

  /**
   * 从所有包含 installation 的引擎移除该归属；仅当 remove 为 true 且移除后无其他归属时才退役引擎。
   * 可重复执行：中断后重放会跳过已处理项并完成剩余项，返回本次退役的 providerId 列表。
   */
  async releaseInstallation(installation: string, remove: boolean): Promise<string[]> {
    await this.ready;
    const normalizedInstallation = installation.trim();
    if (!isValidOwnerId(normalizedInstallation)) throw new Error('插件归属标识无效');
    const entries = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    const changes: Array<{ directory: string; metadata: ProviderMetadata; nextOwners?: string[] }> =
      [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const providerDirectory = path.join(this.root, entry.name);
      const result = await this.readProviderMetadata(providerDirectory);
      if (result.status !== 'valid') continue;
      const owners = result.metadata.pluginOwners ?? [];
      if (!owners.includes(normalizedInstallation)) continue;
      const remaining = owners.filter((owner) => owner !== normalizedInstallation);
      changes.push({
        directory: providerDirectory,
        metadata: result.metadata,
        nextOwners: remaining.length ? remaining : undefined,
      });
    }
    const retiredIds: string[] = [];
    for (const change of changes) {
      if (remove && !change.nextOwners) {
        await this.retireMetadata(change.directory);
        retiredIds.push(change.metadata.providerId);
      } else {
        await fs.promises.mkdir(change.directory, { recursive: true });
        await writeMetadata(change.directory, {
          ...change.metadata,
          ...(change.nextOwners
            ? { pluginOwners: change.nextOwners }
            : { pluginOwners: undefined }),
        });
      }
    }
    return retiredIds;
  }

  private async retireMetadata(providerDirectory: string): Promise<void> {
    await fs.promises
      .unlink(metadataPath(providerDirectory))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    await collectOldVersions(providerDirectory, this.reportIssue, this.retiring);
  }

  private async findCurrentByContentHash(contentHash: string): Promise<DspProviderRecord | null> {
    const entries = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const providerDirectory = path.join(this.root, entry.name);
      const result = await this.readProviderMetadata(providerDirectory);
      if (result.status !== 'valid' || result.metadata.current.contentHash !== contentHash)
        continue;
      const record = recordFromMetadata(providerDirectory, result.metadata);
      if (
        await fs.promises
          .stat(record.path)
          .then(() => true)
          .catch(() => false)
      )
        return record;
    }
    return null;
  }

  private async collectStartupGarbage(): Promise<void> {
    await fs.promises.mkdir(this.root, { recursive: true });
    await this.collectRootOrphans();
    const entries = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const providerDirectory = path.join(this.root, entry.name);
      const result = await this.readProviderMetadata(providerDirectory);
      if (result.status === 'invalid') continue;
      await collectOldVersions(
        providerDirectory,
        this.reportIssue,
        this.retiring,
        result.status === 'valid'
          ? path.basename(versionPath(providerDirectory, result.metadata))
          : undefined,
      );
    }
  }

  private async ensureLegacyMigration(): Promise<void> {
    this.legacyMigration ??= this.migrateLegacyFiles();
    await this.legacyMigration;
  }

  private async readProviderMetadata(providerDirectory: string): Promise<MetadataReadResult> {
    const result = await readMetadata(providerDirectory);
    if (result.status === 'invalid' && !this.reportedMetadataErrors.has(providerDirectory)) {
      this.reportedMetadataErrors.add(providerDirectory);
      this.reportIssue(
        `Provider 元数据无效或版本不兼容，已保留目录: ${providerDirectory}`,
        result.error,
      );
    }
    return result;
  }

  private assertManagedRecordPath(record: DspProviderRecord): void {
    const providerId = normalizeProviderId(record.providerId);
    if (providerId !== record.providerId || !CONTENT_HASH_PATTERN.test(record.contentHash)) {
      throw new Error('Provider 记录身份或内容哈希无效');
    }
    const extension = path.extname(record.path).toLowerCase();
    if (!PROVIDER_EXTENSIONS.has(extension)) throw new Error('Provider 记录扩展名无效');
    const providerDirectory = path.resolve(this.root, hashText(providerId));
    const expectedPath = path.join(providerDirectory, `${record.contentHash}${extension}`);
    if (path.resolve(record.path) !== expectedPath) throw new Error('Provider 记录路径越界');
  }

  private async migrateLegacyFiles(): Promise<void> {
    const entries = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    const legacy = await Promise.all(
      entries
        .filter(
          (entry) =>
            entry.isFile() && PROVIDER_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
        )
        .map(async (entry) => {
          const filePath = path.join(this.root, entry.name);
          const stat = await fs.promises.stat(filePath);
          return { filePath, entry, stat };
        }),
    );
    legacy.sort((left, right) => left.stat.mtimeMs - right.stat.mtimeMs);
    for (const { filePath, entry, stat } of legacy) {
      try {
        const inspection = normalizeInspection(await this.inspect(filePath));
        const contentHash = await hashFile(filePath);
        const extension = path.extname(entry.name).toLowerCase();
        const providerDirectory = path.join(this.root, hashText(inspection.providerId));
        const targetPath = path.join(providerDirectory, `${contentHash}${extension}`);
        await fs.promises.mkdir(providerDirectory, { recursive: true });
        const existing = await this.readProviderMetadata(providerDirectory);
        if (existing.status === 'invalid') throw existing.error;
        if (
          await fs.promises
            .stat(targetPath)
            .then(() => true)
            .catch(() => false)
        ) {
          await fs.promises.unlink(filePath);
        } else {
          await fs.promises.rename(filePath, targetPath);
        }
        const legacyPaths = Array.from(
          new Set([
            ...(existing.status === 'valid' ? (existing.metadata.legacyPaths ?? []) : []),
            filePath,
          ]),
        );
        await writeMetadata(providerDirectory, {
          schemaVersion: 1,
          providerId: inspection.providerId,
          current: {
            contentHash,
            extension,
            originalFileName: entry.name,
            importedAt: stat.mtimeMs || Date.now(),
            inspection,
          },
          legacyPaths,
        });
        await collectOldVersions(
          providerDirectory,
          this.reportIssue,
          this.retiring,
          path.basename(targetPath),
        );
      } catch (error) {
        this.reportIssue(`旧版 Provider 迁移失败，已保留原文件: ${filePath}`, error);
        // Leave an invalid legacy file untouched so the user can inspect or remove it manually.
      }
    }
  }

  private async collectRootOrphans(): Promise<void> {
    const entries = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const filePath = path.join(this.root, entry.name);
      if (entry.name.endsWith('.echo-loaded')) {
        scheduleRetire(filePath, this.reportIssue, this.retiring, 0, false);
        continue;
      }
      if (!entry.name.startsWith('.import-')) continue;
      const stat = await fs.promises.stat(filePath).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs >= 24 * 60 * 60 * 1_000)
        scheduleRetire(filePath, this.reportIssue, this.retiring, 0, false);
    }
  }
}

// ── 跨插件系统共享的注册表单例入口 ─────────────────────────────
// 主进程 player IPC 与插件卸载/安装共用同一份注册表实例，避免两份 operationQueue 竞争同一目录。

interface ActiveDspPlayerController {
  getAudioGraph(): Promise<{ providerId?: string | null; providerPath?: string | null } | null>;
  setAudioEffect(options: AudioEffectPlaybackOptions | null): Promise<void>;
}

type ReportHostIssue = (message: string, error?: unknown) => void;

let activeDspProviderRegistry: DspProviderRegistry | null = null;
let activeDspControllerGetter: (() => ActiveDspPlayerController | null) | null = null;
let reportActiveDspIssue: ReportHostIssue = (message, error) => console.warn(message, error);

export const setActiveDspProviderRegistry = (
  registry: DspProviderRegistry,
  getController: () => ActiveDspPlayerController | null,
  reportIssue?: ReportHostIssue,
): void => {
  activeDspProviderRegistry = registry;
  activeDspControllerGetter = getController;
  if (reportIssue) reportActiveDspIssue = reportIssue;
};

const requireActiveDspRegistry = (): DspProviderRegistry => {
  if (!activeDspProviderRegistry) throw new Error('音效引擎注册表未初始化');
  return activeDspProviderRegistry;
};

// canceled 通过结构化字段传递，调用方不得依赖 message 文案判断取消语义。
const codedError = (message: string, code: string, canceled = false): Error =>
  Object.assign(new Error(message), { code, ...(canceled ? { canceled: true } : {}) });

export const getActiveDspProviderDisplayName = (record: DspProviderRecord): string => {
  try {
    const manifest = JSON.parse(record.manifestJson || '{}') as { displayName?: unknown };
    const displayName =
      typeof manifest?.displayName === 'string' ? manifest.displayName.trim() : '';
    if (displayName) return displayName;
  } catch {
    // 回退到 providerId，与既有 UI 展示口径一致。
  }
  return record.providerId;
};

export const listActiveDspProviders = async (): Promise<DspProviderRecord[]> => {
  const registry = requireActiveDspRegistry();
  return await registry.runExclusive(() => registry.list());
};

/** 删除已安装引擎；若正在运行先切回内置音频图，再移除逻辑记录并异步回收二进制。 */
export const deleteActiveDspProvider = async (providerId: string): Promise<void> => {
  const registry = requireActiveDspRegistry();
  await registry.runExclusive(async () => {
    const normalizedId = typeof providerId === 'string' ? providerId.trim() : '';
    if (!normalizedId) throw new Error('Provider ID 无效');
    const installed = await registry.current(normalizedId);
    const controller = activeDspControllerGetter?.() ?? null;
    if (controller) {
      let graph = null;
      try {
        graph = await controller.getAudioGraph();
      } catch (error) {
        reportActiveDspIssue('无法读取当前音频图，继续删除逻辑记录', error);
      }
      if (
        graph &&
        (graph.providerId === normalizedId || (installed && graph.providerPath === installed.path))
      ) {
        await controller.setAudioEffect(null);
      }
    }
    await registry.delete(normalizedId);
  });
};

/**
 * 安装插件包内引擎：仅导入、校验 ABI/manifest 并记录归属，绝不自动切换当前播放音效。
 * 若正在运行的同 providerId 引擎二进制与目标摘要不一致，拒绝在背后替换运行库。
 */
export const installBundledActiveDspProvider = async (input: {
  sourcePath: string;
  sha256: string;
  ownerPluginId: string;
  isPermitted: (providerId?: string) => boolean | Promise<boolean>;
}): Promise<{ id: string; name: string; version: string }> => {
  const registry = requireActiveDspRegistry();
  return await registry.runExclusive(async () => {
    const digest = input.sha256.trim().toLowerCase();
    if (!(await input.isPermitted())) {
      throw codedError('音效引擎安装已取消', 'PermissionDenied', true);
    }
    let candidate: DspProviderRecord | null = null;
    try {
      candidate = await registry.prepareImport(input.sourcePath, digest);
      if (!(await input.isPermitted(candidate.providerId))) {
        throw codedError('音效引擎安装已取消或引擎正在使用', 'InstallFailed');
      }
      const controller = activeDspControllerGetter?.() ?? null;
      if (controller) {
        const activeInstalled = await registry.current(candidate.providerId);
        const graph = await controller.getAudioGraph().catch(() => null);
        if (
          graph?.providerPath &&
          (graph.providerId === candidate.providerId ||
            graph.providerPath === activeInstalled?.path)
        ) {
          const activeHash = path
            .basename(graph.providerPath, path.extname(graph.providerPath))
            .toLowerCase();
          if (CONTENT_HASH_PATTERN.test(activeHash) && activeHash !== candidate.contentHash) {
            throw codedError('正在使用的音效引擎不能替换为不同版本', 'Busy');
          }
        }
      }
      const committed = await registry.commit(candidate, {
        collect: true,
        ownerPluginId: input.ownerPluginId,
      });
      return {
        id: committed.providerId,
        name: getActiveDspProviderDisplayName(committed),
        version: committed.providerVersion,
      };
    } catch (error) {
      // commit 前任何失败只回收候选文件；commit 后没有可抛错的后续步骤。
      if (candidate) {
        const installed = await registry.current(candidate.providerId).catch(() => null);
        if (!installed || installed.contentHash !== candidate.contentHash) {
          await registry.discard(candidate).catch(() => undefined);
        }
      }
      throw error;
    }
  });
};

/**
 * 释放插件对引擎的归属；remove 为 true 时先停用仍由该插件独占的活动引擎再退役记录与文件。
 * 失败向上抛出，由调用方保留持久化 pending 记录供稍后/下次启动重放。
 */
export const releasePluginDspProviders = async (
  pluginId: string,
  remove: boolean,
): Promise<string[]> => {
  const registry = requireActiveDspRegistry();
  return await registry.runExclusive(async () => {
    const records = await registry.list();
    const retiringExclusiveIds = remove
      ? new Set(getExclusiveDspProviderIds(records, pluginId))
      : new Set<string>();
    if (retiringExclusiveIds.size > 0) {
      const controller = activeDspControllerGetter?.() ?? null;
      if (controller) {
        let graph = null;
        try {
          graph = await controller.getAudioGraph();
        } catch (error) {
          reportActiveDspIssue('释放插件音效引擎前读取音频图失败', error);
        }
        const activeExclusive = records.find(
          (record) =>
            retiringExclusiveIds.has(record.providerId) &&
            graph &&
            (graph.providerId === record.providerId || graph.providerPath === record.path),
        );
        if (activeExclusive) {
          try {
            await controller.setAudioEffect(null);
          } catch (error) {
            throw new Error('未能停用音效引擎，将在下次启动时重试移除', { cause: error });
          }
        }
      }
    }
    return await registry.releaseInstallation(pluginId, remove);
  });
};
