export type ThemeMode = 'light' | 'dark' | 'system';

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

/** 主进程启动阶段网络联通检测结果，供启动页决定是否展示启动异常强提示。 */
export type StartupNetworkStatus =
  | { status: 'ok' }
  | { status: 'offline' }
  | { status: 'network-unreachable'; error?: string }
  | {
      status: 'doh-unreachable';
      /** 当前 DoH 服务商标识；custom 表示自定义地址。 */
      provider: string;
      /** 底层失败原因，供日志/详情使用。 */
      error?: string;
    }
  | {
      /** 非直连模式下无法通过代理访问网络。 */
      status: 'proxy-unreachable';
      /** endpoint：连不上代理服务器；upstream：代理可连接但无法经它访问网络；config：无法获取代理规则。 */
      detail: 'endpoint' | 'upstream' | 'config';
      /** 底层失败原因，供日志/详情使用。 */
      error?: string;
    }
  | {
      /** 用户保存的 DoH 配置无效，本次运行已临时改用默认服务商。 */
      status: 'doh-fallback';
      /** 用户保存的 DoH 服务商标识。 */
      provider: string;
      /** 本次运行实际使用的 DoH 服务商标识。 */
      appliedProvider: string;
      /** 配置无效的原因，供日志/详情使用。 */
      error?: string;
    };
