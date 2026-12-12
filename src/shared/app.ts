export type ThemeMode = 'light' | 'dark' | 'system';

// 持久化设置可能被写坏（例如把设置键名当成值存进来），这里统一兜回 'system'，
// 否则 nativeTheme.themeSource 赋值会抛错并让主窗口永远停在未加载状态。
export const normalizeThemeMode = (value: unknown): ThemeMode =>
  value === 'light' || value === 'dark' ? value : 'system';

export type CloseBehavior = 'tray' | 'exit';

export type ClosePreferences = {
  closeBehavior: CloseBehavior;
  hideDockInBackground: boolean;
  hideMenuBarInBackground: boolean;
};

export const normalizeCloseBehavior = (value: unknown): CloseBehavior => {
  if (value === 'exit') return 'exit';
  return 'tray';
};

export const normalizeClosePreferences = (input: {
  closeBehavior?: unknown;
  hideDockInBackground?: unknown;
  hideMenuBarInBackground?: unknown;
}): ClosePreferences => ({
  closeBehavior: normalizeCloseBehavior(input.closeBehavior),
  hideDockInBackground: input.hideDockInBackground === true,
  hideMenuBarInBackground: input.hideMenuBarInBackground === true,
});

export type UpdateCheckStatus = 'available' | 'latest' | 'error';

export type UpdateCheckResult = {
  status: UpdateCheckStatus;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseUrl?: string;
  downloadUrl?: string;
  downloadLabel?: string;
  manualDownload?: boolean;
  body?: string;
  notesStatus?: 'loading' | 'ready' | 'unavailable';
  message?: string;
  silent?: boolean;
};

export type UpdateDownloadProgress = {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
};

export type UpdateDownloadStatus = 'idle' | 'downloading' | 'downloaded' | 'installing' | 'error';

export type UpdateDownloadResult = {
  status: UpdateDownloadStatus;
  progress?: UpdateDownloadProgress;
  error?: string;
};

export type UpdateState = {
  checkResult: UpdateCheckResult | null;
  download: UpdateDownloadResult;
};

export type UpdateInstallResult = {
  ok: boolean;
  error?: string;
};

export type AppInfoResult = {
  version: string;
  isPrerelease: boolean;
  isPackaged: boolean;
};
