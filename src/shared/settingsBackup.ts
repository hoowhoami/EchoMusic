import { isBlockedObjectKey } from './objectSafety';
import { sanitizePortableNetworkSettings } from './portableNetworkSettings';

export const SETTINGS_BACKUP_FORMAT = 'echomusic-settings-backup' as const;
export const SETTINGS_BACKUP_VERSION = 1 as const;
export const SETTINGS_BACKUP_EXTENSION = 'echomusic-backup';

export interface SettingsBackupScope {
  settings: boolean;
  plugins: boolean;
}

export interface SettingsBackupExportRequest extends SettingsBackupScope {
  settingsData?: Record<string, unknown>;
}

export interface SettingsBackupSummary {
  createdAt: string;
  appVersion: string;
  includes: SettingsBackupScope;
  settingCount: number;
  pluginCount: number;
  pluginNames: string[];
}

export type SettingsBackupExportResult =
  | {
      ok: true;
      canceled: false;
      filePath: string;
      summary: SettingsBackupSummary;
    }
  | { ok: false; canceled: boolean; error?: string };

export type SettingsBackupInspectResult =
  | {
      ok: true;
      canceled: false;
      token: string;
      summary: SettingsBackupSummary;
    }
  | { ok: false; canceled: boolean; error?: string };

export interface SettingsBackupImportRequest extends SettingsBackupScope {
  token: string;
}

export type SettingsBackupImportResult =
  | {
      ok: true;
      settingsImported: boolean;
      pluginsImported: number;
      summary: SettingsBackupSummary;
    }
  | {
      ok: false;
      error: string;
      settingsImported?: boolean;
      pluginsImported?: number;
    };

export interface PluginBackupScopeOptions {
  /** Include portable EchoMusic settings. Defaults to true. */
  settings?: boolean;
  /** Include installed plugins and their persisted data. Defaults to true. */
  plugins?: boolean;
}

export interface PluginBackupCreateRequest extends PluginBackupScopeOptions {
  pluginId: string;
  /** @internal Current renderer settings supplied by the host settings UI. */
  settingsData?: Record<string, unknown>;
}

export type PluginBackupCreateResult =
  | {
      ok: true;
      canceled: false;
      data: ArrayBuffer;
      fileName: string;
      summary: SettingsBackupSummary;
    }
  | { ok: false; canceled: boolean; error?: string };

export interface PluginBackupInspectRequest {
  pluginId: string;
  data: ArrayBuffer | ArrayBufferView;
}

export type PluginBackupInspectResult =
  | {
      ok: true;
      token: string;
      summary: SettingsBackupSummary;
    }
  | { ok: false; error: string };

export interface PluginBackupRestoreRequest extends PluginBackupScopeOptions {
  pluginId: string;
  token: string;
}

export type PluginBackupRestoreResult =
  | (Extract<SettingsBackupImportResult, { ok: true }> & {
      canceled: false;
      restartScheduled: true;
    })
  | {
      ok: false;
      canceled: boolean;
      error?: string;
      settingsImported?: boolean;
      pluginsImported?: number;
    };

export interface PluginBackupProviderSaveRequest {
  fileName: string;
  data: ArrayBuffer;
  summary: SettingsBackupSummary;
  signal: AbortSignal;
}

export interface PluginBackupProviderEntry {
  id: string;
  name: string;
  createdAt?: string;
  size?: number;
  description?: string;
}

export interface PluginBackupProviderListRequest {
  signal: AbortSignal;
}

export interface PluginBackupProviderLoadRequest {
  id: string;
  signal: AbortSignal;
}

export type PluginBackupProviderRemoveRequest = PluginBackupProviderLoadRequest;

export interface PluginBackupProvider {
  id: string;
  name: string;
  description?: string;
  save: (request: PluginBackupProviderSaveRequest) => unknown | Promise<unknown>;
  list: (
    request: PluginBackupProviderListRequest,
  ) => PluginBackupProviderEntry[] | Promise<PluginBackupProviderEntry[]>;
  load: (
    request: PluginBackupProviderLoadRequest,
  ) => ArrayBuffer | ArrayBufferView | Promise<ArrayBuffer | ArrayBufferView>;
  remove?: (request: PluginBackupProviderRemoveRequest) => unknown | Promise<unknown>;
}

/**
 * These fields are runtime-only, tied to local hardware/files, or should be
 * confirmed independently on every installation. They are intentionally not
 * portable even though some of them live in the persisted settings store.
 */
export const NON_PORTABLE_APP_SETTING_KEYS = new Set([
  'appVersion',
  'isPrerelease',
  'appIsPackaged',
  'outputDevice',
  'outputDevices',
  'outputDeviceType',
  'exclusiveAudioDevice',
  'outputDeviceStatus',
  'outputDeviceStatusMessage',
  'inputDevice',
  'dspProviderId',
  'dspProviderPath',
  'dspProviderPresetJson',
  'dspProviderPresetBank',
  'impulseResponseEnabled',
  'selectedImpulseResponseId',
  'impulseResponseFiles',
  'impulseResponseMixById',
  'artistAutoEffectOverrideId',
  'artistAutoEffectManualRevision',
  'artistAutoEffectCooldownIds',
  'searchHistory',
  'userAgreementAccepted',
  'logDiagnosticUntil',
  // 开发者模式会开放本机 CDP 调试端口，必须在每台设备上经风险确认后单独开启
  'devToolsEnabled',
  'devToolsDebugPort',
  // 快捷键默认值随平台求值（Windows 为裸 Space，其余平台为 ⌘Space），迁移到其他平台
  // 会带入源平台默认值；由启动时的 ensureShortcutDefaults 按本机平台重新生成
  'defaultShortcutLabels',
  'defaultGlobalShortcutLabels',
]);

const cloneJsonObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  try {
    const cloned = JSON.parse(JSON.stringify(value)) as unknown;
    return cloned && typeof cloned === 'object' && !Array.isArray(cloned)
      ? (cloned as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

export const sanitizePortableAppSettings = (value: unknown): Record<string, unknown> => {
  const source = cloneJsonObject(value);
  const portable = Object.fromEntries(
    Object.entries(source).filter(
      ([key]) =>
        key.length > 0 &&
        key.length <= 100 &&
        !isBlockedObjectKey(key) &&
        !NON_PORTABLE_APP_SETTING_KEYS.has(key),
    ),
  );
  return sanitizePortableNetworkSettings(portable);
};
