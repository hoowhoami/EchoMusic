import fs from 'fs/promises';
import path from 'path';
import type {
  EchoPluginDescriptor,
  PluginDspInstallErrorCode,
  PluginInstallDspEngineResult,
  PluginUninstallDspEngines,
} from '../../shared/plugins';
import { PLUGIN_DSP_REMOVE_ON_UNINSTALL_FEATURE } from '../../shared/plugins';
import type { DspProviderRecord } from '../../shared/audio';
import { getKvStorage } from '../storage/kv';
import { showMessageBoxSafely } from '../ipc/dialogHost';
import log from '../logger';
import {
  PLUGIN_DSP_INSTALL_CONSENTS_KEY,
  PLUGIN_DSP_PENDING_RELEASES_KEY,
  normalizePluginId,
} from './common';
import { isPathInside, resolvePluginFile } from './path';
import {
  getActiveDspProviderDisplayName,
  getExclusiveDspProviderIds,
  installBundledActiveDspProvider,
  listActiveDspProviders,
  releasePluginDspProviders,
} from '../player/dspProviderRegistry';

// ── 类型与纯校验函数 ──────────────────────────────────────────

interface KeyValueStoreLike {
  get<T>(key: string): T | null | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

type ConsentRecord = {
  pluginId: string;
  pluginVersion: string;
  relativePath: string;
  sha256: string;
  grantedAt: number;
};

type ConsentMap = Record<string, ConsentRecord>;
type PendingReleaseMap = Record<string, boolean>;

export interface PluginDspEngineApiDeps {
  findPlugin: (pluginId: string) => EchoPluginDescriptor | null | undefined;
  getPluginSafeMode: () => boolean;
  getCompatibilityError: (plugin: EchoPluginDescriptor) => string;
  kv?: () => KeyValueStoreLike;
  confirm?: typeof showMessageBoxSafely;
  platform?: NodeJS.Platform;
  installBundled?: (input: {
    sourcePath: string;
    sha256: string;
    ownerPluginId: string;
    isPermitted: () => boolean;
  }) => Promise<{ id: string; name: string; version: string }>;
  listProviders?: () => Promise<DspProviderRecord[]>;
  releaseProviders?: (pluginId: string, remove: boolean) => Promise<string[]>;
}

const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/u;
const UNSAFE_PATH_CHARS = /[:\p{Cc}\p{Cf}]/u;

export const getPlatformDspExtension = (platform: NodeJS.Platform = process.platform): string =>
  platform === 'win32' ? '.dll' : platform === 'darwin' ? '.dylib' : '.so';

/**
 * 包内相对路径与摘要校验（纯函数）：
 * - 长度 1..512，不含冒号/控制/格式字符，POSIX clean 后必须与原串完全一致；
 * - 后缀必须是当前宿主平台的动态库后缀；
 * - 解析结果必须严格落在插件目录内。
 */
export const validateBundledDspRequest = (input: {
  relativePath: unknown;
  sha256: unknown;
  packageRoot: string;
  platform?: NodeJS.Platform;
}):
  | { ok: true; relativePath: string; digest: string; filePath: string; extension: string }
  | { ok: false; code: 'InvalidArgument'; error: string } => {
  const { relativePath, sha256, packageRoot } = input;
  if (
    typeof relativePath !== 'string' ||
    relativePath.length === 0 ||
    relativePath.length > 512 ||
    UNSAFE_PATH_CHARS.test(relativePath) ||
    relativePath.includes('\\') ||
    path.posix.normalize(relativePath) !== relativePath ||
    path.posix.isAbsolute(relativePath) ||
    typeof sha256 !== 'string' ||
    !SHA256_PATTERN.test(sha256)
  ) {
    return {
      ok: false,
      code: 'InvalidArgument',
      error: '需要合法的插件包内相对路径与 64 位十六进制 SHA-256 摘要',
    };
  }
  const extension = getPlatformDspExtension(input.platform ?? process.platform);
  if (path.posix.extname(relativePath).toLowerCase() !== extension) {
    return {
      ok: false,
      code: 'InvalidArgument',
      error: `当前平台仅支持 ${extension} 音效引擎动态库`,
    };
  }
  const root = path.resolve(packageRoot);
  const filePath = path.resolve(root, relativePath);
  if (filePath === root || !isPathInside(root, filePath)) {
    return { ok: false, code: 'InvalidArgument', error: '音效引擎路径超出插件目录' };
  }
  return {
    ok: true,
    relativePath,
    digest: sha256.toLowerCase(),
    filePath,
    extension,
  };
};

const failResult = (
  error: string,
  code: PluginDspInstallErrorCode,
  canceled = false,
): PluginInstallDspEngineResult => ({
  ok: false,
  error,
  code,
  ...(canceled ? { canceled: true } : {}),
});

const readConsentMap = (kv: KeyValueStoreLike): ConsentMap => {
  const saved = kv.get<ConsentMap>(PLUGIN_DSP_INSTALL_CONSENTS_KEY);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  const result: ConsentMap = {};
  for (const [key, entry] of Object.entries(saved)) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Partial<ConsentRecord>;
    const pluginId = normalizePluginId(item.pluginId);
    const relativePath = typeof item.relativePath === 'string' ? item.relativePath : '';
    const sha256 = typeof item.sha256 === 'string' ? item.sha256.toLowerCase() : '';
    if (!pluginId || !relativePath || !SHA256_PATTERN.test(sha256)) continue;
    result[key] = {
      pluginId,
      pluginVersion: String(item.pluginVersion ?? ''),
      relativePath,
      sha256,
      grantedAt: Number(item.grantedAt) || Date.now(),
    };
  }
  return result;
};

const consentKey = (pluginId: string, relativePath: string) => `${pluginId}:${relativePath}`;

export const clearPluginDspInstallConsents = (
  pluginIdRaw: string,
  kv: KeyValueStoreLike = getKvStorage(),
): void => {
  const pluginId = normalizePluginId(pluginIdRaw);
  if (!pluginId) return;
  const consents = readConsentMap(kv);
  let changed = false;
  for (const [key, entry] of Object.entries(consents)) {
    if (entry.pluginId !== pluginId) continue;
    delete consents[key];
    changed = true;
  }
  if (changed) kv.set(PLUGIN_DSP_INSTALL_CONSENTS_KEY, consents);
};

const readPendingReleases = (kv: KeyValueStoreLike): PendingReleaseMap => {
  const saved = kv.get<PendingReleaseMap>(PLUGIN_DSP_PENDING_RELEASES_KEY);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  const result: PendingReleaseMap = {};
  for (const [key, value] of Object.entries(saved)) {
    const pluginId = normalizePluginId(key);
    if (pluginId && typeof value === 'boolean') result[pluginId] = value;
  }
  return result;
};

/** 在插件卸载提交前写入持久化释放决定；返回旧值供失败回滚。 */
export const writePendingPluginDspRelease = (
  pluginIdRaw: string,
  removeEngines: boolean,
  kv: KeyValueStoreLike = getKvStorage(),
): { hadPrevious: boolean; previous?: boolean } => {
  const pluginId = normalizePluginId(pluginIdRaw);
  if (!pluginId) throw new Error('插件 ID 无效');
  const releases = readPendingReleases(kv);
  const hadPrevious = Object.hasOwn(releases, pluginId);
  const previous = releases[pluginId];
  releases[pluginId] = Boolean(removeEngines);
  kv.set(PLUGIN_DSP_PENDING_RELEASES_KEY, releases);
  return { hadPrevious, previous };
};

export const restorePendingPluginDspRelease = (
  pluginIdRaw: string,
  snapshot: { hadPrevious: boolean; previous?: boolean },
  kv: KeyValueStoreLike = getKvStorage(),
): void => {
  const pluginId = normalizePluginId(pluginIdRaw);
  if (!pluginId) return;
  const releases = readPendingReleases(kv);
  if (snapshot.hadPrevious) releases[pluginId] = snapshot.previous === true;
  else delete releases[pluginId];
  kv.set(PLUGIN_DSP_PENDING_RELEASES_KEY, releases);
};

export const clearPendingPluginDspRelease = (
  pluginIdRaw: string,
  kv: KeyValueStoreLike = getKvStorage(),
): void => {
  const pluginId = normalizePluginId(pluginIdRaw);
  if (!pluginId) return;
  const releases = readPendingReleases(kv);
  if (!Object.hasOwn(releases, pluginId)) return;
  delete releases[pluginId];
  kv.set(PLUGIN_DSP_PENDING_RELEASES_KEY, releases);
};

// ── 插件授权安装与卸载归属 API ────────────────────────────────

export const createPluginDspEngineApi = (deps: PluginDspEngineApiDeps) => {
  const kv = () => (deps.kv ? deps.kv() : getKvStorage());
  const confirm = deps.confirm ?? showMessageBoxSafely;
  const listProviders = deps.listProviders ?? listActiveDspProviders;
  const installBundled = deps.installBundled ?? installBundledActiveDspProvider;
  const releaseProviders = deps.releaseProviders ?? releasePluginDspProviders;

  const assertPluginCanInstall = (pluginIdRaw: string): EchoPluginDescriptor => {
    if (deps.getPluginSafeMode()) throw new Error('插件安全模式已开启');
    const plugin = deps.findPlugin(normalizePluginId(pluginIdRaw));
    if (!plugin) throw new Error('插件不存在');
    if (plugin.invalid) throw new Error(plugin.error || '插件无效');
    const compatibilityError = deps.getCompatibilityError(plugin);
    if (compatibilityError) throw new Error(compatibilityError);
    if (!plugin.enabled) throw new Error('插件未启用');
    if (plugin.manifest.capabilities?.dspInstall !== true) {
      const error = new Error('插件未声明音效引擎安装能力');
      Object.assign(error, { code: 'CapabilityDenied' as PluginDspInstallErrorCode });
      throw error;
    }
    return plugin;
  };

  const hasConsent = (plugin: EchoPluginDescriptor, relativePath: string, digest: string) => {
    const entry = readConsentMap(kv())[consentKey(plugin.id, relativePath)];
    return (
      entry?.pluginId === plugin.id &&
      entry.pluginVersion === plugin.version &&
      entry.relativePath === relativePath &&
      entry.sha256 === digest
    );
  };

  const rememberConsent = (plugin: EchoPluginDescriptor, relativePath: string, digest: string) => {
    const consents = readConsentMap(kv());
    consents[consentKey(plugin.id, relativePath)] = {
      pluginId: plugin.id,
      pluginVersion: plugin.version,
      relativePath,
      sha256: digest,
      grantedAt: Date.now(),
    };
    kv().set(PLUGIN_DSP_INSTALL_CONSENTS_KEY, consents);
  };

  const installDspEngine = async (
    pluginIdRaw: string,
    relativePathRaw: unknown,
    sha256Raw: unknown,
  ): Promise<PluginInstallDspEngineResult> => {
    let plugin: EchoPluginDescriptor;
    try {
      plugin = assertPluginCanInstall(pluginIdRaw);
    } catch (error) {
      const code = (error as { code?: PluginDspInstallErrorCode }).code ?? 'Unavailable';
      return failResult(error instanceof Error ? error.message : '插件当前不可安装音效引擎', code);
    }

    const validated = validateBundledDspRequest({
      relativePath: relativePathRaw,
      sha256: sha256Raw,
      packageRoot: plugin.directory,
      platform: deps.platform,
    });
    if (!validated.ok) return failResult(validated.error, validated.code);

    // 校验真实文件存在、非目录链接逃逸且仍在包目录内。
    const packageRealRoot = await fs.realpath(plugin.directory).catch(() => null);
    const libraryRealPath = await fs.realpath(validated.filePath).catch(() => null);
    const stat = libraryRealPath ? await fs.stat(libraryRealPath).catch(() => null) : null;
    if (
      !packageRealRoot ||
      !libraryRealPath ||
      !stat?.isFile() ||
      !isPathInside(packageRealRoot, libraryRealPath) ||
      path.extname(libraryRealPath).toLowerCase() !== validated.extension
    ) {
      return failResult('包内音效引擎文件不存在或不可读取', 'InvalidArgument');
    }
    const resolvedInsidePackage = resolvePluginFile(plugin.directory, validated.relativePath);
    if (!resolvedInsidePackage || resolvedInsidePackage !== validated.filePath) {
      return failResult('音效引擎路径非法', 'InvalidArgument');
    }

    // 会话/停用/卸载/换包后重新确认：基于包与版本字段比对，避免普通列表刷新误判失效。
    const assertCurrent = () => {
      const current = deps.findPlugin(plugin.id);
      if (
        deps.getPluginSafeMode() ||
        !current ||
        current.directory !== plugin.directory ||
        current.version !== plugin.version ||
        !current.enabled ||
        current.invalid ||
        !current.compatibility.compatible ||
        current.manifest.capabilities?.dspInstall !== true
      ) {
        throw Object.assign(new Error('插件权限已失效'), {
          code: 'PermissionDenied' as const,
          canceled: true,
        });
      }
    };

    try {
      assertCurrent();
      if (!hasConsent(plugin, validated.relativePath, validated.digest)) {
        const dialogResult = await confirm({
          type: 'warning',
          title: '允许插件安装音效引擎？',
          message: `${plugin.name} 想安装插件目录内的音效引擎`,
          detail: [
            `插件: ${plugin.name} (${plugin.id})`,
            `引擎文件: ${validated.relativePath}`,
            `SHA-256: ${validated.digest}`,
            '只允许可信来源。安装后可在音效面板切换。卸载插件时可选择删除独占的引擎。',
            '音效引擎原生代码会在播放器进程中运行，可在设置 → 音效管理中移除。',
            '插件版本、引擎文件或校验值变化后会重新请求确认。',
          ].join('\n'),
          buttons: ['允许并记住', '取消'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          normalizeAccessKeys: true,
        });
        if (dialogResult.response !== 0) {
          return failResult('用户已取消安装音效引擎', 'PermissionDenied', true);
        }
        // 等待弹窗期间插件被停用/卸载/刷新会话时，不写持久授权也不继续安装。
        assertCurrent();
        rememberConsent(plugin, validated.relativePath, validated.digest);
      }

      assertCurrent();
      const engine = await installBundled({
        sourcePath: validated.filePath,
        sha256: validated.digest,
        ownerPluginId: plugin.id,
        isPermitted: () => {
          try {
            assertCurrent();
            return true;
          } catch {
            return false;
          }
        },
      });
      assertCurrent();
      // 严格只返回 id/name/version 三个字段，与 Next 契约一致。
      return {
        ok: true,
        engine: { id: engine.id, name: engine.name, version: engine.version },
      };
    } catch (error) {
      const rawCode = (error as { code?: string } | null)?.code;
      const code: PluginDspInstallErrorCode =
        rawCode === 'Busy' || rawCode === 'PermissionDenied' || rawCode === 'InstallFailed'
          ? rawCode
          : 'InstallFailed';
      // 只认结构化 canceled 标记，不与上游错误文案正则耦合。
      const canceled = (error as { canceled?: unknown } | null)?.canceled === true;
      return failResult(
        error instanceof Error ? error.message : '音效引擎安装失败',
        code,
        canceled,
      );
    }
  };

  const getUninstallEngines = async (pluginIdRaw: string): Promise<PluginUninstallDspEngines> => {
    const plugin = deps.findPlugin(normalizePluginId(pluginIdRaw));
    if (!plugin) return { names: [], checked: false };
    const records = await listProviders();
    const exclusiveIds = new Set(getExclusiveDspProviderIds(records, plugin.id));
    const names = records
      .filter((record) => exclusiveIds.has(record.providerId))
      .map((record) => getActiveDspProviderDisplayName(record).trim() || record.providerId);
    const checked =
      plugin.manifest.capabilities?.dspInstall === true &&
      Array.isArray(plugin.manifest.requires?.features) &&
      plugin.manifest.requires.features.includes(PLUGIN_DSP_REMOVE_ON_UNINSTALL_FEATURE);
    return { names, checked };
  };

  /** 卸载提交后的归属释放；成功才清除 pending，失败保留供启动重放。 */
  const releaseAfterUninstall = async (
    pluginIdRaw: string,
    removeEngines: boolean,
  ): Promise<string[]> => {
    const pluginId = normalizePluginId(pluginIdRaw);
    if (!pluginId) return [];
    // 若同名插件仍已安装（例如极速重装），不重放旧卸载的释放决定。
    if (deps.findPlugin(pluginId)) {
      clearPendingPluginDspRelease(pluginId, kv());
      return [];
    }
    const removed = await releaseProviders(pluginId, removeEngines);
    clearPendingPluginDspRelease(pluginId, kv());
    return removed;
  };

  /** 启动恢复：只处理当前未安装插件的 pending 项；仍在已安装列表中的项按 Next records() 口径清除。 */
  const replayPendingReleases = async (): Promise<void> => {
    const releases = readPendingReleases(kv());
    for (const [pluginId, remove] of Object.entries(releases)) {
      if (deps.findPlugin(pluginId)) {
        clearPendingPluginDspRelease(pluginId, kv());
        continue;
      }
      try {
        await releaseAfterUninstall(pluginId, remove);
      } catch (error) {
        log.warn('[PluginDspEngine] 重放卸载音效引擎释放失败，将在后续重试', { pluginId, error });
      }
    }
  };

  return {
    installDspEngine,
    getUninstallEngines,
    releaseAfterUninstall,
    replayPendingReleases,
  };
};
