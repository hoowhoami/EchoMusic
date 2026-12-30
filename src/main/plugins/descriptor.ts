import { app } from 'electron';
import fs from 'fs/promises';
import { basename, extname, join } from 'path';
import { pathToFileURL } from 'url';
import {
  coerce as semverCoerce,
  satisfies as semverSatisfies,
  valid as semverValid,
  validRange as semverValidRange,
} from 'semver';
import type {
  EchoPluginCompatibility,
  EchoPluginDescriptor,
  EchoPluginManifest,
  PluginArch,
  PluginInstallSource,
  PluginPlatform,
  PluginWindowDescriptor,
  PluginWindowManifest,
} from '../../shared/plugins';
import {
  validatePluginFeaturesRequirement,
  PLUGIN_ARCH_LABELS,
  PLUGIN_PLATFORM_LABELS,
  getManifestPluginPlatforms,
  getPluginPlatformLabel,
  getPluginSupportLabel,
  isPluginArchSupported,
  isPluginDistributionActive,
  isPluginInstallTargetMismatch,
  normalizePluginArch,
  normalizePluginPlatform,
  pluginDistributionDeclaresArch,
  validatePluginDistribution,
  validatePluginPlatformsRequirement,
} from '../../shared/plugins';
import {
  BARE_SEMVER_PATTERN,
  PLUGIN_IMAGE_EXTENSIONS,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_WINDOW_MAX_HEIGHT,
  PLUGIN_WINDOW_MAX_WIDTH,
  PLUGIN_WINDOW_MIN_HEIGHT,
  PLUGIN_WINDOW_MIN_WIDTH,
  clamp,
  normalizePluginId,
} from './common';
import { isMarketplaceVersionGreater } from './marketplaceCatalog';
import { resolvePluginFile } from './path';

const isRemoteImageSource = (source: string) =>
  /^https?:\/\//i.test(source) || /^data:image\//i.test(source);

export const isSupportedPluginImage = (source: string) =>
  isRemoteImageSource(source) || PLUGIN_IMAGE_EXTENSIONS.has(extname(source).toLowerCase());

export const appendUrlCacheKey = (source: string, cacheKey: string) => {
  const target = String(source || '').trim();
  const key = String(cacheKey || '').trim();
  if (!target || !key || /^data:image\//i.test(target)) return target;

  try {
    const url = new URL(target);
    url.searchParams.set('v', key);
    return url.toString();
  } catch {
    return target;
  }
};

export const getManifestIconSource = (manifest: EchoPluginManifest) => {
  const icon = manifest.icon;
  if (typeof icon === 'string' && isSupportedPluginImage(icon.trim())) return icon.trim();
  return '';
};

const normalizeWindowDimension = (value: unknown, fallback: number, min: number, max: number) => {
  const next = Math.round(Number(value));
  if (!Number.isFinite(next) || next <= 0) return fallback;
  return clamp(next, min, max);
};

const normalizePluginWindowDescriptors = (
  pluginId: string,
  directory: string,
  manifest: EchoPluginManifest,
): { windows: PluginWindowDescriptor[]; error: string } => {
  const rawWindows = manifest.contributes?.windows;
  if (!rawWindows) return { windows: [], error: '' };
  if (!Array.isArray(rawWindows)) return { windows: [], error: 'contributes.windows 必须是数组' };

  const windows: PluginWindowDescriptor[] = [];
  const seenWindowIds = new Set<string>();

  for (const rawWindow of rawWindows as PluginWindowManifest[]) {
    const windowId = normalizePluginId(rawWindow?.id);
    if (!windowId) return { windows, error: '插件窗口 id 不能为空' };
    if (seenWindowIds.has(windowId)) {
      return { windows, error: `插件窗口 id 重复: ${windowId}` };
    }
    seenWindowIds.add(windowId);

    const main = String(rawWindow?.main || '').trim();
    if (!main) return { windows, error: `插件窗口 ${windowId} 缺少 main 入口` };
    const mainFile = resolvePluginFile(directory, main);
    if (!mainFile) return { windows, error: `插件窗口 ${windowId} 入口路径非法` };

    const style = String(rawWindow?.style || '').trim();
    const styleFile = style ? resolvePluginFile(directory, style) : '';
    if (style && !styleFile) return { windows, error: `插件窗口 ${windowId} 样式路径非法` };

    const defaultWidth = normalizeWindowDimension(
      rawWindow.defaultWidth,
      420,
      PLUGIN_WINDOW_MIN_WIDTH,
      PLUGIN_WINDOW_MAX_WIDTH,
    );
    const defaultHeight = normalizeWindowDimension(
      rawWindow.defaultHeight,
      72,
      PLUGIN_WINDOW_MIN_HEIGHT,
      PLUGIN_WINDOW_MAX_HEIGHT,
    );
    const minWidth = normalizeWindowDimension(
      rawWindow.minWidth,
      Math.min(defaultWidth, PLUGIN_WINDOW_MIN_WIDTH),
      PLUGIN_WINDOW_MIN_WIDTH,
      PLUGIN_WINDOW_MAX_WIDTH,
    );
    const minHeight = normalizeWindowDimension(
      rawWindow.minHeight,
      Math.min(defaultHeight, PLUGIN_WINDOW_MIN_HEIGHT),
      PLUGIN_WINDOW_MIN_HEIGHT,
      PLUGIN_WINDOW_MAX_HEIGHT,
    );
    const maxWidth = normalizeWindowDimension(
      rawWindow.maxWidth,
      Math.max(defaultWidth, minWidth),
      minWidth,
      PLUGIN_WINDOW_MAX_WIDTH,
    );
    const maxHeight = normalizeWindowDimension(
      rawWindow.maxHeight,
      Math.max(defaultHeight, minHeight),
      minHeight,
      PLUGIN_WINDOW_MAX_HEIGHT,
    );

    windows.push({
      pluginId,
      id: windowId,
      type: 'floating',
      title: String(rawWindow.title || `${manifest.name || pluginId} - ${windowId}`),
      main,
      style,
      mainFile,
      styleFile,
      defaultWidth: clamp(defaultWidth, minWidth, maxWidth),
      defaultHeight: clamp(defaultHeight, minHeight, maxHeight),
      minWidth,
      minHeight,
      maxWidth,
      maxHeight,
      position: rawWindow.position === 'center' ? 'center' : 'top-center',
      transparent: rawWindow.transparent !== false,
      alwaysOnTop: rawWindow.alwaysOnTop !== false,
      skipTaskbar: rawWindow.skipTaskbar !== false,
      resizable: Boolean(rawWindow.resizable),
      movable: rawWindow.movable !== false,
      rememberBounds: rawWindow.rememberBounds !== false,
      allowOutsideWorkArea: Boolean(rawWindow.allowOutsideWorkArea),
      acceptFirstMouse: Boolean(rawWindow.acceptFirstMouse),
    });
  }

  return { windows, error: '' };
};

export const readManifest = async (
  manifestPath: string,
): Promise<{ manifest: EchoPluginManifest; error: string }> => {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as EchoPluginManifest;
    return { manifest: parsed, error: '' };
  } catch (error) {
    return {
      manifest: {
        id: basename(manifestPath),
        name: basename(manifestPath),
        version: '0.0.0',
      },
      error: error instanceof Error ? error.message : 'manifest 读取失败',
    };
  }
};

const getHostVersion = () =>
  semverValid(app.getVersion()) ?? semverCoerce(app.getVersion())?.version ?? '';

/** process.platform 到插件平台声明的映射（win32/darwin/linux 之外视为未知平台） */
const HOST_PLUGIN_PLATFORM_MAP: Record<string, PluginPlatform> = {
  win32: 'windows',
  darwin: 'macos',
  linux: 'linux',
};

export const getCurrentPluginPlatform = (): PluginPlatform | '' =>
  HOST_PLUGIN_PLATFORM_MAP[process.platform] ?? '';

/** 宿主架构取二进制的构建架构（模拟运行的进程仍按构建架构分包），非 x64/arm64 为空 */
export const getCurrentPluginArch = (): PluginArch | '' => normalizePluginArch(process.arch);

const normalizeEchoMusicVersionRequirement = (value: unknown) => {
  const text = String(value ?? '').trim();
  if (!text) return { range: '', error: '' };

  if (BARE_SEMVER_PATTERN.test(text)) {
    const version = semverValid(text) ?? semverCoerce(text)?.version;
    return version
      ? { range: `>=${version}`, error: '' }
      : { range: '', error: `requires.echoMusicVersion 主程序版本要求无效: ${text}` };
  }

  const range = semverValidRange(text);
  if (!range) return { range: '', error: `requires.echoMusicVersion 主程序版本范围无效: ${text}` };
  return { range, error: '' };
};

const validateEchoMusicVersionRequirement = (manifest: EchoPluginManifest) => {
  const requirement = manifest.requires?.echoMusicVersion;
  if (!requirement) return '';

  return normalizeEchoMusicVersionRequirement(requirement).error;
};

const validateManifestCapabilities = (manifest: EchoPluginManifest) => {
  const capabilities = manifest.capabilities;
  if (capabilities === undefined) return '';
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return 'manifest.capabilities 必须是对象';
  }
  if (capabilities.theme !== undefined && typeof capabilities.theme !== 'boolean')
    return 'manifest.capabilities.theme 必须是布尔值';
  if (capabilities.audioSource !== undefined && typeof capabilities.audioSource !== 'boolean') {
    return 'manifest.capabilities.audioSource 必须是布尔值';
  }
  if (capabilities.audioSpectrum !== undefined && typeof capabilities.audioSpectrum !== 'boolean') {
    return 'manifest.capabilities.audioSpectrum 必须是布尔值';
  }
  if (capabilities.backups !== undefined && typeof capabilities.backups !== 'boolean') {
    return 'manifest.capabilities.backups 必须是布尔值';
  }
  if (capabilities.kugouApi !== undefined && typeof capabilities.kugouApi !== 'boolean') {
    return 'manifest.capabilities.kugouApi 必须是布尔值';
  }
  if (
    capabilities.kugouVerification !== undefined &&
    typeof capabilities.kugouVerification !== 'boolean'
  ) {
    return 'manifest.capabilities.kugouVerification 必须是布尔值';
  }
  if (capabilities.localFiles !== undefined && typeof capabilities.localFiles !== 'boolean') {
    return 'manifest.capabilities.localFiles 必须是布尔值';
  }
  if (capabilities.downloads !== undefined && typeof capabilities.downloads !== 'boolean') {
    return 'manifest.capabilities.downloads 必须是布尔值';
  }
  if (capabilities.favorites !== undefined && typeof capabilities.favorites !== 'boolean') {
    return 'manifest.capabilities.favorites 必须是布尔值';
  }
  if (capabilities.lyricEffects !== undefined && typeof capabilities.lyricEffects !== 'boolean') {
    return 'manifest.capabilities.lyricEffects 必须是布尔值';
  }
  if (capabilities.lyrics !== undefined && typeof capabilities.lyrics !== 'boolean') {
    return 'manifest.capabilities.lyrics 必须是布尔值';
  }
  if (
    capabilities.nativeTouchpad !== undefined &&
    typeof capabilities.nativeTouchpad !== 'boolean'
  ) {
    return 'manifest.capabilities.nativeTouchpad 必须是布尔值';
  }
  if (capabilities.process !== undefined && typeof capabilities.process !== 'boolean') {
    return 'manifest.capabilities.process 必须是布尔值';
  }
  if (capabilities.dspInstall !== undefined && typeof capabilities.dspInstall !== 'boolean') {
    return 'manifest.capabilities.dspInstall 必须是布尔值';
  }
  if (capabilities.sqlite !== undefined && typeof capabilities.sqlite !== 'boolean') {
    return 'manifest.capabilities.sqlite 必须是布尔值';
  }
  if (capabilities.tcp !== undefined && typeof capabilities.tcp !== 'boolean') {
    return 'manifest.capabilities.tcp 必须是布尔值';
  }
  if (
    capabilities.unrestrictedNetwork !== undefined &&
    typeof capabilities.unrestrictedNetwork !== 'boolean'
  ) {
    return 'manifest.capabilities.unrestrictedNetwork 必须是布尔值';
  }
  if (capabilities.webServer !== undefined && typeof capabilities.webServer !== 'boolean') {
    return 'manifest.capabilities.webServer 必须是布尔值';
  }
  if (
    capabilities.serverIntercept !== undefined &&
    typeof capabilities.serverIntercept !== 'boolean'
  ) {
    return 'manifest.capabilities.serverIntercept 必须是布尔值';
  }
  return '';
};

export const getEchoMusicCompatibility = (
  manifest: EchoPluginManifest,
  installSource?: PluginInstallSource,
): EchoPluginCompatibility => {
  const requirement = String(manifest.requires?.echoMusicVersion ?? '').trim();
  const hostVersion = getHostVersion();
  const currentPlatform = getCurrentPluginPlatform();
  const currentArch = getCurrentPluginArch();
  const platforms = getManifestPluginPlatforms(manifest.requires?.platforms);
  const archDeclared = isPluginDistributionActive(manifest);
  const rawPlatformLabel = getPluginPlatformLabel(platforms);
  const supportLabel = archDeclared ? getPluginSupportLabel(platforms, manifest) : rawPlatformLabel;
  const platformLabel = supportLabel || rawPlatformLabel;
  const platformIncompatible =
    platforms.length > 0 && (!currentPlatform || !platforms.includes(currentPlatform));
  // 平台被支持且 distribution 列出了该平台的架构包时，还要求提供当前架构的包
  const archIncompatible =
    !platformIncompatible &&
    archDeclared &&
    !isPluginArchSupported(manifest, currentPlatform, currentArch);
  const currentArchListed =
    Boolean(currentArch) && pluginDistributionDeclaresArch(manifest, currentPlatform);
  const currentLabel = currentPlatform
    ? PLUGIN_PLATFORM_LABELS[currentPlatform] +
      (currentArchListed && currentArch ? ` ${PLUGIN_ARCH_LABELS[currentArch]}` : '')
    : process.platform;

  let versionCompatible = true;
  let versionMessage = '';
  let requiredEchoMusicVersion = '';
  if (requirement) {
    const { range, error } = normalizeEchoMusicVersionRequirement(requirement);
    if (error || !range || !hostVersion) {
      versionCompatible = false;
      requiredEchoMusicVersion = requirement;
      versionMessage = error || '无法确认当前 EchoMusic 版本';
    } else {
      requiredEchoMusicVersion = range;
      versionCompatible = semverSatisfies(hostVersion, range, { includePrerelease: true });
      if (!versionCompatible) {
        versionMessage = `版本不兼容：需要 EchoMusic 主程序 ${range}，当前版本 ${hostVersion}`;
      }
    }
  }

  const installedPackageMismatch = isPluginInstallTargetMismatch(
    manifest,
    installSource,
    currentPlatform,
    currentArch,
  );
  const installedPlatform = installSource ? normalizePluginPlatform(installSource.platform) : '';
  const installedArch = installSource ? normalizePluginArch(installSource.arch) : '';
  const installedTargetLabel = installedPlatform
    ? `${PLUGIN_PLATFORM_LABELS[installedPlatform]}${installedArch ? ` ${PLUGIN_ARCH_LABELS[installedArch]}` : ''}`
    : installedArch
      ? PLUGIN_ARCH_LABELS[installedArch]
      : '';
  const compatible =
    versionCompatible && !platformIncompatible && !archIncompatible && !installedPackageMismatch;
  const message =
    platformIncompatible || archIncompatible
      ? supportLabel
        ? `此插件仅支持 ${supportLabel}，当前平台为 ${currentLabel}`
        : `此插件未提供适配当前平台架构的安装包，当前平台为 ${currentLabel}`
      : installedPackageMismatch
        ? `已安装包为 ${installedTargetLabel || '其他平台版本'}，与当前平台 ${currentLabel} 不匹配，${
            installSource?.kind === 'marketplace'
              ? '请在插件市场重新安装'
              : '请重新安装适配当前平台的插件包'
          }`
        : versionMessage;

  return {
    compatible,
    currentEchoMusicVersion: hostVersion,
    requiredEchoMusicVersion,
    message,
    currentPlatform,
    currentArch,
    platforms,
    platformLabel,
    platformIncompatible,
    archDeclared,
    archIncompatible,
    installedPackageMismatch,
  };
};

/** 目录版本是否视为可更新：版本需更高，且清单与当前环境（主程序版本/平台）兼容 */
export const isMarketplaceUpdateAvailable = (
  compatibility: EchoPluginCompatibility,
  candidateVersion: string,
  installedVersion: string,
) => compatibility.compatible && isMarketplaceVersionGreater(candidateVersion, installedVersion);

export const validateManifest = (manifest: EchoPluginManifest, manifestError: string) => {
  if (manifestError) return manifestError;
  if (!normalizePluginId(manifest.id)) return 'manifest.id 不能为空';
  if (!String(manifest.name ?? '').trim()) return 'manifest.name 不能为空';
  if (!String(manifest.version ?? '').trim()) return 'manifest.version 不能为空';
  const capabilitiesError = validateManifestCapabilities(manifest);
  if (capabilitiesError) return capabilitiesError;
  const versionRequirementError = validateEchoMusicVersionRequirement(manifest);
  if (versionRequirementError) return versionRequirementError;
  const platformsRequirementError = validatePluginPlatformsRequirement(
    manifest.requires?.platforms,
  );
  if (platformsRequirementError) return platformsRequirementError;
  const featuresRequirementError = validatePluginFeaturesRequirement(
    manifest.requires?.features,
    manifest.capabilities?.dspInstall === true,
  );
  if (featuresRequirementError) return featuresRequirementError;
  return validatePluginDistribution(manifest);
};

export const toDescriptor = async (
  directory: string,
  directoryName: string,
  enabledState: Record<string, boolean>,
  installSource?: PluginInstallSource,
): Promise<EchoPluginDescriptor> => {
  const manifestPath = join(directory, PLUGIN_MANIFEST_FILE);
  const { manifest, error: manifestError } = await readManifest(manifestPath);
  const id = normalizePluginId(manifest.id) || normalizePluginId(directoryName) || directoryName;
  const mainFile = resolvePluginFile(directory, manifest.main || 'index.js');
  const styleFile = manifest.style ? resolvePluginFile(directory, manifest.style) : '';
  const { windows, error: windowError } = normalizePluginWindowDescriptors(id, directory, manifest);
  const iconSource = getManifestIconSource(manifest);
  const iconFile =
    iconSource && !isRemoteImageSource(iconSource) ? resolvePluginFile(directory, iconSource) : '';
  const paths = new Set(
    [
      iconFile,
      mainFile,
      styleFile,
      ...windows.flatMap((item) => [item.mainFile, item.styleFile]),
    ].filter(Boolean),
  );
  const stats = new Map(
    await Promise.all(
      [...paths].map(async (path) => [path, await fs.stat(path).catch(() => null)] as const),
    ),
  );
  const exists = (path: string) => Boolean(stats.get(path)?.isFile());
  const iconFileExists = Boolean(iconFile && exists(iconFile));
  const iconVersion = String(manifest.version || '0.0.0');
  const iconCacheKey = iconFileExists
    ? `${iconVersion}-${Math.round(stats.get(iconFile)!.mtimeMs)}`
    : iconVersion;
  const validationError = validateManifest(manifest, manifestError);
  const compatibility = getEchoMusicCompatibility(manifest, installSource);
  const mainError = !validationError && mainFile && !exists(mainFile) ? '插件入口不存在' : '';
  const styleError =
    !validationError && styleFile && !exists(styleFile) ? '插件样式文件不存在' : '';
  const missingMainWindow = windows.find((item) => !exists(item.mainFile));
  const missingStyleWindow = windows.find((item) => item.styleFile && !exists(item.styleFile));
  const invalidMainExtensionWindow = windows.find(
    (item) => !['.js', '.mjs'].includes(extname(item.mainFile).toLowerCase()),
  );
  const invalidStyleExtensionWindow = windows.find(
    (item) => item.styleFile && extname(item.styleFile).toLowerCase() !== '.css',
  );
  const missingWindowError =
    !validationError && !windowError
      ? (missingMainWindow && `插件窗口 ${missingMainWindow.id} 入口不存在`) ||
        (missingStyleWindow && `插件窗口 ${missingStyleWindow.id} 样式文件不存在`) ||
        ''
      : '';
  const windowExtensionError =
    !validationError && !windowError && !missingWindowError
      ? (invalidMainExtensionWindow &&
          `插件窗口 ${invalidMainExtensionWindow.id} 入口必须是 .js 或 .mjs`) ||
        (invalidStyleExtensionWindow &&
          `插件窗口 ${invalidStyleExtensionWindow.id} 样式必须是 .css`) ||
        ''
      : '';
  const error =
    validationError ||
    mainError ||
    styleError ||
    windowError ||
    missingWindowError ||
    windowExtensionError;
  const invalid = Boolean(error);

  return {
    id,
    name: String(manifest.name || id),
    version: String(manifest.version || '0.0.0'),
    description: String(manifest.description || ''),
    author: String(manifest.author || ''),
    directoryName,
    directory,
    manifestPath,
    mainFile,
    styleFile,
    iconUrl: iconFileExists
      ? appendUrlCacheKey(pathToFileURL(iconFile).toString(), iconCacheKey)
      : isRemoteImageSource(iconSource)
        ? appendUrlCacheKey(iconSource, iconCacheKey)
        : '',
    windows,
    ...(installSource ? { installSource } : {}),
    enabled: !invalid && compatibility.compatible && Boolean(enabledState[id]),
    invalid,
    error,
    compatibility,
    manifest: {
      ...manifest,
      id,
      name: String(manifest.name || id),
      version: String(manifest.version || '0.0.0'),
    },
  };
};
