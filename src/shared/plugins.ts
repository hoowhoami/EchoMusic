import type { LocalAudioMetadata } from './localMusic';
import type { MarketplaceErrorDetail } from './networkErrorClassifier';

export type PluginWindowType = 'floating';
export type PluginWindowPosition = 'center' | 'top-center';
export type PluginWindowResizeDirection = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';

export interface PluginWindowManifest {
  id: string;
  type?: PluginWindowType;
  title?: string;
  main: string;
  style?: string;
  defaultWidth?: number;
  defaultHeight?: number;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  position?: PluginWindowPosition;
  transparent?: boolean;
  alwaysOnTop?: boolean;
  skipTaskbar?: boolean;
  resizable?: boolean;
  movable?: boolean;
  rememberBounds?: boolean;
  allowOutsideWorkArea?: boolean;
  acceptFirstMouse?: boolean;
}

export interface PluginWindowDescriptor extends Required<
  Pick<
    PluginWindowManifest,
    | 'id'
    | 'type'
    | 'title'
    | 'main'
    | 'defaultWidth'
    | 'defaultHeight'
    | 'minWidth'
    | 'minHeight'
    | 'maxWidth'
    | 'maxHeight'
    | 'position'
    | 'transparent'
    | 'alwaysOnTop'
    | 'skipTaskbar'
    | 'resizable'
    | 'movable'
    | 'rememberBounds'
    | 'allowOutsideWorkArea'
    | 'acceptFirstMouse'
  >
> {
  pluginId: string;
  style: string;
  mainFile: string;
  styleFile: string;
}

export interface PluginWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Options for binding a plugin window resize handle to an element. */
export interface PluginWindowResizeOptions {
  direction?: PluginWindowResizeDirection;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export interface PluginWindowShowOptions {
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  alwaysOnTop?: boolean;
  allowOutsideWorkArea?: boolean;
}

/** 将窗口抬到最前的选项，不改变置顶状态 */
export interface PluginShowOnTopOptions {
  /** 是否抢占焦点并激活窗口，默认 true；为 false 时仅抬升层级、不打断当前输入 */
  focus?: boolean;
}

/** 宿主窗口目标：主窗口或 mini 播放器 */
export type PluginHostWindowTarget = 'main' | 'mini-player';

export type PluginHostWindowResult =
  | {
      ok: true;
      target: PluginHostWindowTarget;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginWindowResult =
  | {
      ok: true;
      window: PluginWindowDescriptor;
      bounds?: PluginWindowBounds;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginWindowContextResult =
  | {
      ok: true;
      plugin: EchoPluginDescriptor;
      window: PluginWindowDescriptor;
    }
  | {
      ok: false;
      error: string;
    };

export interface PluginFileDialogFilter {
  name: string;
  extensions: string[];
}

export interface PluginOpenDialogOptions {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: PluginFileDialogFilter[];
  multiple?: boolean;
}

export interface PluginDialogResult {
  canceled: boolean;
  paths: string[];
}

export interface PluginImageFileEntry {
  name: string;
  path: string;
  url: string;
  size: number;
  modifiedAt: number;
}

export interface PluginListImageFilesOptions {
  recursive?: boolean;
  limit?: number;
}

export type PluginListImageFilesResult =
  | {
      ok: true;
      files: PluginImageFileEntry[];
    }
  | {
      ok: false;
      error: string;
    };

export type PluginFileKind = 'audio' | 'video' | 'image' | 'lyric' | 'playlist' | 'cue' | 'other';

export interface PluginFileEntry extends PluginImageFileEntry {
  kind: PluginFileKind;
  extension: string;
  relativePath: string;
}

export interface PluginListFilesOptions {
  recursive?: boolean;
  limit?: number;
  kinds?: PluginFileKind[];
  extensions?: string[];
  includeHidden?: boolean;
  maxDepth?: number;
}

export type PluginListFilesResult =
  | {
      ok: true;
      root: string;
      files: PluginFileEntry[];
      limitReached: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginFileUrlResult =
  | {
      ok: true;
      url: string;
    }
  | {
      ok: false;
      error: string;
    };

export interface PluginReadTextFileOptions {
  encoding?: 'utf8' | 'utf-8' | 'utf16le' | 'ucs2' | 'ucs-2' | 'latin1' | 'ascii';
  offset?: number;
  length?: number;
  maxBytes?: number;
}

export type PluginReadTextFileResult =
  | {
      ok: true;
      name: string;
      path: string;
      url: string;
      size: number;
      modifiedAt: number;
      content: string;
      bytesRead: number;
      truncated: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export interface PluginReadFileBytesOptions {
  offset?: number;
  length?: number;
  maxBytes?: number;
}

export type PluginReadFileBytesResult =
  | {
      ok: true;
      name: string;
      path: string;
      url: string;
      size: number;
      modifiedAt: number;
      data: ArrayBuffer;
      bytesRead: number;
      truncated: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginReadAudioMetadataResult =
  | ({
      ok: true;
      title: string;
      metadataParsed: boolean;
      metadataError?: string;
    } & PluginFileEntry &
      LocalAudioMetadata)
  | {
      ok: false;
      error: string;
    };

export interface PluginWriteFileOptions {
  encoding?: 'utf8' | 'utf-8' | 'utf16le' | 'ucs2' | 'ucs-2' | 'latin1' | 'ascii' | 'base64';
  overwrite?: boolean;
  createDirectories?: boolean;
}

export type PluginWriteFileData =
  | string
  | ArrayBuffer
  | Uint8Array
  | {
      type: 'base64';
      data: string;
    };

export type PluginWriteFileResult =
  | {
      ok: true;
      name: string;
      path: string;
      url: string;
      size: number;
      modifiedAt: number;
      bytesWritten: number;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginDeleteFileResult =
  | {
      ok: true;
      name: string;
      path: string;
      existed: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginRestoreIconResult =
  | {
      ok: true;
      applied: boolean;
      message: string;
    }
  | {
      ok: false;
      error: string;
    };

export interface PluginProcessLaunchOptions {
  executable: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | number | boolean | null | undefined>;
}

export type PluginProcessLaunchResult =
  | {
      ok: true;
      pid: number;
      executable: string;
      cwd: string;
      startedAt: number;
    }
  | {
      ok: false;
      error: string;
      canceled?: boolean;
    };

export type PluginProcessTerminateResult =
  | {
      ok: true;
      pid: number;
      terminated: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginNetworkHeader = [name: string, value: string];

export type PluginNetworkHeaders = PluginNetworkHeader[] | Record<string, string | string[]>;

export type PluginNetworkJsonValue =
  | null
  | string
  | number
  | boolean
  | PluginNetworkJsonValue[]
  | { [key: string]: PluginNetworkJsonValue };

export type PluginNetworkRequestBody =
  | string
  | PluginNetworkJsonValue[]
  | { [key: string]: PluginNetworkJsonValue }
  | ArrayBuffer
  | ArrayBufferView
  | {
      type: 'base64';
      data: string;
    };

export type PluginNetworkResponseType = 'json' | 'text' | 'arrayBuffer';

export interface PluginNetworkTlsOptions {
  /** Defaults to true, matching Node's TLS behavior. */
  rejectUnauthorized?: boolean;
  /** Overrides the TLS SNI server name without changing the HTTP Host header. */
  servername?: string;
}

/** Main-process request options backed by Axios' Node.js adapter. */
export interface PluginNetworkRequestOptions {
  url: string;
  method?: string;
  headers?: PluginNetworkHeaders;
  body?: PluginNetworkRequestBody;
  /** Response decoding mode. Defaults to json. */
  responseType?: PluginNetworkResponseType;
  /** Request timeout. Defaults to 30 seconds; 0 disables it. */
  timeoutMs?: number;
  /** Maximum buffered response size. Defaults to 32 MiB; 0 disables the limit. */
  maxResponseBytes?: number;
  /** Maximum redirects to follow. Defaults to 5; 0 disables redirects. */
  maxRedirects?: number;
  /** Whether to decompress gzip/deflate/br responses. Defaults to true. */
  decompress?: boolean;
  tls?: PluginNetworkTlsOptions;
}

export type PluginNetworkResponseData = PluginNetworkJsonValue | string | ArrayBuffer;

export interface PluginNetworkResponse<T = PluginNetworkResponseData> {
  url: string;
  status: number;
  statusText: string;
  /** Axios-normalized response headers. Header names are lowercase. */
  headers: Record<string, string | string[]>;
  data: T;
}

export type PluginNetworkIpcResult =
  | {
      ok: true;
      response: PluginNetworkResponse;
    }
  | {
      ok: false;
      error: {
        name: string;
        message: string;
        code?: string;
      };
    };

// --- 服务请求拦截器（ctx.server.intercept） ---

/**
 * 可拦截的服务请求（Authorization 注入完成、发往主进程 server 之前的形态）。
 * 修改 params/data/headers/url 后，主进程 server 会基于新值重新计算签名。
 */
export interface PluginServerRequest {
  /** HTTP 方法，'GET' | 'POST' */
  method: string;
  /** 路由路径，如 '/song/url'，对应 server/module 下的模块 */
  url: string;
  params: Record<string, any>;
  data?: any;
  headers: Record<string, string>;
  /** 请求来源：host=主程序业务代码（拦截器只处理此类）；plugin=插件经 ctx.kugou 发起 */
  origin: { type: 'host' } | { type: 'plugin'; pluginId: string };
}

export interface PluginServerResponse {
  status: number;
  body: any;
  cookie?: string[];
  headers?: Record<string, string>;
  /** 未真实出网（被某层拦截器短路 Mock/转发）时为 true；插件也可显式设置 */
  mocked?: boolean;
  /** 短路该请求的插件 id；响应来自真实 server 时不存在，外层插件据此感知内层已接管 */
  handledBy?: string;
}

export type PluginServerNext = (
  requestPatch?: Partial<Omit<PluginServerRequest, 'origin'>>,
) => Promise<PluginServerResponse>;

export type PluginServerInterceptor = (
  request: PluginServerRequest,
  next: PluginServerNext,
) => Promise<PluginServerResponse> | PluginServerResponse;

/**
 * 匹配条件（决定本拦截器是否应用于本次请求）：
 * - string：按路由路径前缀匹配（如 '/song/' 匹配 '/song/url'）
 * - RegExp：对 request.url 执行 test
 * - 函数：拿到完整请求自行判断，可读 method/params/data/headers/origin
 */
export type PluginServerMatcher = string | RegExp | ((request: PluginServerRequest) => boolean);

export interface PluginServerInterceptOptions {
  /**
   * 优先级，默认 0。数值越大越靠外层（请求阶段越早执行、响应阶段越晚执行）。
   * 同优先级按注册先后稳定排序。建议档位：100 观测/日志、0 数据转换、-100 Mock/转发。
   */
  priority?: number;
  /** 预过滤条件；不匹配的请求不会调用 handler（透明跳过）。默认匹配全部 */
  match?: PluginServerMatcher;
  /** 仅用于日志与排查的标签（如 'traffic-logger'），不参与排序 */
  name?: string;
}

export interface PluginWebServerListenOptions {
  port?: number;
  host?: '127.0.0.1' | 'localhost';
  /** Concurrent WebSocket connections. Default 16, max 64. */
  maxConnections?: number;
  /** Max WebSocket message size in bytes. Default 1 MiB, max 8 MiB. */
  maxMessageBytes?: number;
  /** Max queued outbound WebSocket bytes. Default 4× message size, max 32 MiB. */
  maxBufferedBytes?: number;
  /**
   * Allow WebSocket clients whose `Origin` is not this server (`http://127.0.0.1:<port>` /
   * `http://localhost:<port>`). Default false: browsers on other origins are rejected.
   * Non-browser clients that omit `Origin` are still accepted.
   */
  allowCrossOrigin?: boolean;
}

export interface PluginWebServerRequest {
  requestId: string;
  pluginId: string;
  method: string;
  url: string;
  path: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string | string[]>;
  body: ArrayBuffer;
  remoteAddress: string;
}

export type PluginWebSocketData =
  | string
  | ArrayBuffer
  | ArrayBufferView<ArrayBufferLike>
  | {
      type: 'base64';
      data: string;
    };

export interface PluginWebSocketUpgradeRequest {
  connectionId: string;
  pluginId: string;
  url: string;
  path: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string | string[]>;
  protocols: string[];
  remoteAddress: string;
}

export interface PluginWebSocketUpgradeDecision {
  accept?: boolean;
  protocol?: string;
}

export type PluginWebSocketUpgradeHandlerResult =
  | PluginWebSocketUpgradeDecision
  | boolean
  | void
  | Promise<PluginWebSocketUpgradeDecision | boolean | void>;

export interface PluginWebSocketOpenEvent {
  connectionId: string;
  pluginId: string;
  protocol: string;
  url: string;
  path: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string | string[]>;
  remoteAddress: string;
}

export interface PluginWebSocketMessageEvent {
  data: ArrayBuffer | string;
}

export interface PluginWebSocketCloseEvent {
  code: number;
  reason: string;
}

export interface PluginWebSocketNativeMessageEvent {
  connectionId: string;
  pluginId: string;
  data: ArrayBuffer | string;
  binary: boolean;
}

export interface PluginWebSocketNativeCloseEvent {
  connectionId: string;
  pluginId: string;
  code: number;
  reason: string;
}

export interface PluginWebSocketNativeErrorEvent {
  connectionId: string;
  pluginId: string;
  error: string;
}

export interface PluginWebSocketConnection {
  readonly connectionId: string;
  readonly protocol: string;
  readonly url: string;
  readonly path: string;
  readonly query: Record<string, string | string[]>;
  readonly headers: Record<string, string | string[]>;
  readonly remoteAddress: string;
  readonly readyState: number;
  send(data: PluginWebSocketData): Promise<{ ok: boolean; error?: string }>;
  ping(data?: PluginWebSocketData): Promise<{ ok: boolean; error?: string }>;
  close(code?: number, reason?: string): Promise<{ ok: boolean; error?: string }>;
  onMessage(handler: (event: PluginWebSocketMessageEvent) => void): () => void;
  onClose(handler: (event: PluginWebSocketCloseEvent) => void): () => void;
  onError(handler: (error: Error) => void): () => void;
}

export type PluginWebSocketConnectionHandler = (
  socket: PluginWebSocketConnection,
) => void | (() => void);

export interface PluginWebSocketListenOptions {
  path?: string;
  onUpgrade?: (request: PluginWebSocketUpgradeRequest) => PluginWebSocketUpgradeHandlerResult;
}

export interface PluginWebServerListenConfig
  extends PluginWebServerListenOptions, PluginWebSocketListenOptions {
  onRequest?: (request: PluginWebServerRequest) => PluginWebServerHandlerResult;
  onConnection?: PluginWebSocketConnectionHandler;
}

export interface PluginWebSocketSendPayload {
  connectionId: string;
  data?: PluginWebSocketData;
}

export interface PluginWebSocketClosePayload {
  connectionId: string;
  code?: number;
  reason?: string;
}

export interface PluginWebSocketUpgradeResponse {
  connectionId: string;
  accept: boolean;
  protocol?: string;
}

export type PluginWebServerJsonBody =
  | null
  | string
  | number
  | boolean
  | PluginWebServerJsonBody[]
  | { [key: string]: PluginWebServerJsonBody };

export type PluginWebServerResponseBody =
  | string
  | ArrayBuffer
  | ArrayBufferView<ArrayBufferLike>
  | {
      type: 'base64';
      data: string;
    }
  | PluginWebServerJsonBody;

export interface PluginWebServerResponse {
  status?: number;
  headers?: Record<string, string | number | boolean | string[]>;
  body?: PluginWebServerResponseBody;
}

export interface PluginWebServerResponsePayload extends PluginWebServerResponse {
  requestId: string;
}

export type PluginWebServerHandlerResult =
  | PluginWebServerResponse
  | PluginWebServerResponseBody
  | void
  | Promise<PluginWebServerResponse | PluginWebServerResponseBody | void>;

export type PluginWebServerListenResult =
  | {
      ok: true;
      pluginId: string;
      host: string;
      port: number;
      origin: string;
      url: string;
      startedAt: number;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginWebServerStatusResult =
  | {
      ok: true;
      pluginId: string;
      running: boolean;
      host: string;
      port: number;
      origin: string;
      url: string;
      startedAt: number;
      pendingRequests: number;
      connections: number;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginWebServerCloseResult =
  | {
      ok: true;
      pluginId: string;
      closed: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginSqliteBlobValue = { type: 'hex' | 'base64'; data: string };
export type PluginSqliteValue = string | number | boolean | null | { type: 'hex'; data: string };
export type PluginSqliteParam = string | number | boolean | null | PluginSqliteBlobValue;
export type PluginSqliteParams = PluginSqliteParam[];

export interface PluginSqliteMigration {
  version: number;
  sql: string | string[];
}

export interface PluginSqliteOpenOptions {
  name?: string;
  migrations?: PluginSqliteMigration[];
  readOnly?: boolean;
  busyTimeoutMs?: number;
}

export interface PluginSqliteQueryOptions {
  limit?: number;
}

export interface PluginSqliteStatement {
  sql: string;
  params?: PluginSqliteParams;
}

export type PluginSqliteRow = Record<string, PluginSqliteValue>;

export type PluginSqliteOpenResult =
  | {
      ok: true;
      pluginId: string;
      databaseId: string;
      name: string;
      version: number;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginSqliteExecResult =
  | {
      ok: true;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginSqliteRunResult =
  | {
      ok: true;
      changes: number;
      lastInsertRowid: number;
    }
  | {
      ok: false;
      error: string;
    };

// 插件数据库写入后由宿主广播的变更通知：插件据此在自己打开的多个窗口之间同步状态。
export type PluginSqliteChangedEvent = {
  pluginId: string;
  databaseId: string;
};

export type PluginSqliteQueryResult =
  | {
      ok: true;
      rows: PluginSqliteRow[];
      rowCount: number;
      truncated: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginSqliteCloseResult =
  | {
      ok: true;
      closed: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export interface PluginSqliteDatabaseInfo {
  name: string;
  size: number;
  modifiedAt: number;
}

export type PluginSqliteListResult =
  | {
      ok: true;
      databases: PluginSqliteDatabaseInfo[];
    }
  | {
      ok: false;
      error: string;
    };

export type PluginSqliteDeleteResult =
  | {
      ok: true;
      deleted: boolean;
    }
  | {
      ok: false;
      error: string;
    };

/** 插件平台声明的合法取值，与主程序运行平台一一对应 */
export type PluginPlatform = 'windows' | 'macos' | 'linux';

export const PLUGIN_PLATFORMS: readonly PluginPlatform[] = ['windows', 'macos', 'linux'];

export const PLUGIN_PLATFORM_LABELS: Record<PluginPlatform, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
};

/** 分发包可区分的处理器架构，与 process.arch 的取值一致 */
export type PluginArch = 'x64' | 'arm64';

export const PLUGIN_ARCHES: readonly PluginArch[] = ['x64', 'arm64'];

export const PLUGIN_ARCH_LABELS: Record<PluginArch, string> = {
  x64: 'x64',
  arm64: 'ARM64',
};

/** 归一化 manifest 中声明的架构标识，非合法取值返回空串 */
export const normalizePluginArch = (value: unknown): PluginArch | '' => {
  const text = String(value ?? '').trim();
  return PLUGIN_ARCHES.includes(text as PluginArch) ? (text as PluginArch) : '';
};

/** 归一化 manifest 中声明的平台标识，非合法取值返回空串 */
export const normalizePluginPlatform = (value: unknown): PluginPlatform | '' => {
  const text = String(value ?? '').trim();
  return PLUGIN_PLATFORMS.includes(text as PluginPlatform) ? (text as PluginPlatform) : '';
};

/** 将平台数组展示为 "Windows、macOS" 文本 */
export const getPluginPlatformLabel = (platforms: readonly unknown[]): string =>
  platforms
    .map((platform) => {
      const normalized = normalizePluginPlatform(platform);
      return normalized ? PLUGIN_PLATFORM_LABELS[normalized] : '';
    })
    .filter(Boolean)
    .join('、');

/** 校验 manifest.requires.platforms 声明格式，返回错误文案；未声明时为空 */
export const validatePluginPlatformsRequirement = (value: unknown): string => {
  if (value === undefined) return '';
  if (!Array.isArray(value) || value.length === 0 || value.length > PLUGIN_PLATFORMS.length) {
    return 'requires.platforms 必须是非空且不超过 3 项的平台数组';
  }
  const seen = new Set<PluginPlatform>();
  for (const item of value) {
    const platform = normalizePluginPlatform(item);
    if (!platform) return `requires.platforms 包含不支持的平台: ${String(item)}`;
    if (seen.has(platform)) return `requires.platforms 存在重复平台: ${platform}`;
    seen.add(platform);
  }
  return '';
};

/** 插件包内原生音效引擎安装与卸载默认勾选特性名，与 Next 的 requires.features 对齐 */
export const PLUGIN_DSP_INSTALL_FEATURE = 'audio.dsp.install';
export const PLUGIN_DSP_REMOVE_ON_UNINSTALL_FEATURE = 'audio.dsp.removeOnUninstall';

/**
 * 校验 manifest.requires.features 格式及音效引擎交叉依赖。
 * 未知 feature 名不判无效，避免跨 Next/Electron 共用的插件包因声明其他宿主特性而被拒。
 */
export const validatePluginFeaturesRequirement = (
  value: unknown,
  dspInstallDeclared: boolean,
): string => {
  if (value !== undefined) {
    if (!Array.isArray(value) || value.length > 128) {
      return 'requires.features 必须是不重复的非空字符串数组';
    }
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim() || item.length > 128 || seen.has(item)) {
        return 'requires.features 必须是不重复的非空字符串数组';
      }
      seen.add(item);
    }
    const features = value as string[];
    if (features.includes(PLUGIN_DSP_REMOVE_ON_UNINSTALL_FEATURE) && !dspInstallDeclared) {
      return `${PLUGIN_DSP_REMOVE_ON_UNINSTALL_FEATURE} 需要声明 capabilities.dspInstall`;
    }
    if (dspInstallDeclared && !features.includes(PLUGIN_DSP_INSTALL_FEATURE)) {
      return `dspInstall 需要在 requires.features 中声明 ${PLUGIN_DSP_INSTALL_FEATURE}`;
    }
  } else if (dspInstallDeclared) {
    return `dspInstall 需要在 requires.features 中声明 ${PLUGIN_DSP_INSTALL_FEATURE}`;
  }
  return '';
};

/** 读取 manifest 声明的支持平台（保持声明顺序并去重）；未声明或全为非法项时为空数组 */
export const getManifestPluginPlatforms = (value: unknown): PluginPlatform[] => {
  if (!Array.isArray(value)) return [];
  const platforms: PluginPlatform[] = [];
  for (const item of value) {
    const platform = normalizePluginPlatform(item);
    if (platform && !platforms.includes(platform)) platforms.push(platform);
  }
  return platforms;
};

/** 单个平台下各架构的开关；未列出的架构视为不提供 */
export type PluginDistributionArchTargets = Partial<Record<PluginArch, boolean>>;

/** 各平台下的架构开关；仅包含 PLUGIN_PLATFORMS 中的平台键 */
export type PluginDistributionTargets = Partial<
  Record<PluginPlatform, PluginDistributionArchTargets>
>;

/** 按系统和架构分包的下载描述；仅在 requires.platforms 非空时生效 */
export interface EchoPluginDistribution {
  /** 下载地址模板，占位符限定见 PLUGIN_TEMPLATE_VARIABLES，可重复出现、不支持嵌套 */
  templateUrl?: string;
  /** 各平台提供的架构包；值为 false 或未列出的架构表示不提供，未知架构键忽略 */
  targets: PluginDistributionTargets;
}

/** templateUrl 允许使用的占位符（不含花括号与美元符） */
export const PLUGIN_TEMPLATE_VARIABLES: readonly string[] = [
  'plugins.id',
  'plugins.version',
  'plugins.platform',
  'plugins.arch',
];

const PLUGIN_TEMPLATE_PATTERN = /\{\$([^{}]*)\}/g;

const validatePluginTemplateUrl = (template: string): string => {
  let match: RegExpExecArray | null;
  PLUGIN_TEMPLATE_PATTERN.lastIndex = 0;
  while ((match = PLUGIN_TEMPLATE_PATTERN.exec(template))) {
    if (!PLUGIN_TEMPLATE_VARIABLES.includes(match[1]))
      return `manifest.distribution.templateUrl 包含不支持的占位符: {$${match[1]}}`;
  }
  // 未闭合或嵌套的 "{$" 不是合法占位符
  if (template.replace(PLUGIN_TEMPLATE_PATTERN, '').includes('{$'))
    return 'manifest.distribution.templateUrl 占位符格式无效';
  try {
    // 用占位符替换值解析，避免花括号影响主机名等位置的 URL 结构判断
    const url = new URL(template.replace(PLUGIN_TEMPLATE_PATTERN, 'placeholder'));
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname)
      return 'manifest.distribution.templateUrl 必须是有效的 http(s) 地址';
  } catch {
    return 'manifest.distribution.templateUrl 必须是有效的 http(s) 地址';
  }
  return '';
};

/** 用给定值填充下载地址模板，填入值做 URL 编码 */
export const fillPluginTemplateUrl = (template: string, values: Record<string, string>): string => {
  PLUGIN_TEMPLATE_PATTERN.lastIndex = 0;
  return template.replace(PLUGIN_TEMPLATE_PATTERN, (_match, name: string) =>
    encodeURIComponent(values[name] ?? ''),
  );
};

/**
 * 校验 manifest.distribution 声明格式，返回错误文案。
 * requires.platforms 省略时 distribution 整体不激活，直接视为合法。
 * 未知的 distribution 字段与 targets 内的未知架构键忽略，便于旧宿主兼容新结构；
 * 平台只启用未知架构时不判无效，由 isPluginArchSupported 判该平台无本宿主适配包。
 */
export const validatePluginDistribution = (manifest: EchoPluginManifest): string => {
  const distribution = manifest.distribution;
  if (distribution === undefined) return '';
  const platforms = getManifestPluginPlatforms(manifest.requires?.platforms);
  if (!platforms.length) return '';
  if (!distribution || typeof distribution !== 'object' || Array.isArray(distribution))
    return 'manifest.distribution 必须是对象';
  const targets = distribution.targets;
  if (!targets || typeof targets !== 'object' || Array.isArray(targets))
    return 'manifest.distribution.targets 必须是对象';
  const platformEntries = Object.entries(targets);
  if (!platformEntries.length) return 'manifest.distribution.targets 不能为空';
  const listedPlatforms = new Set<PluginPlatform>();
  const allEnabledArches = new Set<PluginArch>();
  for (const [platform, arches] of platformEntries) {
    const normalizedPlatform = normalizePluginPlatform(platform);
    if (!normalizedPlatform) return `manifest.distribution.targets 包含不支持的平台: ${platform}`;
    if (!arches || typeof arches !== 'object' || Array.isArray(arches))
      return `manifest.distribution.targets.${platform} 必须是对象`;
    const archEntries = Object.entries(arches);
    if (!archEntries.length) return `manifest.distribution.targets.${platform} 至少声明一个架构`;
    listedPlatforms.add(normalizedPlatform);
    let platformHasTrue = false;
    for (const [arch, enabled] of archEntries) {
      const normalizedArch = normalizePluginArch(arch);
      if (!normalizedArch) {
        // 未知架构的值类型忽略；若为 true 说明作者声明了该平台的新架构包，不应让整份清单失效
        if (enabled === true) platformHasTrue = true;
        continue;
      }
      if (typeof enabled !== 'boolean')
        return `manifest.distribution.targets.${platform}.${arch} 必须是布尔值`;
      if (enabled) {
        platformHasTrue = true;
        allEnabledArches.add(normalizedArch);
      }
    }
    // 平台列出但所有已知/未知架构全为 false 才是自相矛盾的声明
    if (!platformHasTrue)
      return `manifest.distribution.targets.${platform} 至少需要一个架构为 true`;
  }
  if (distribution.templateUrl !== undefined) {
    // 模板按平台填地址，声明支持的平台必须在 targets 中有对应条目
    for (const platform of platforms) {
      if (!listedPlatforms.has(platform))
        return `manifest.distribution.targets 缺少平台 ${platform} 的架构声明`;
    }
    if (typeof distribution.templateUrl !== 'string')
      return 'manifest.distribution.templateUrl 必须是字符串';
    const templateError = validatePluginTemplateUrl(distribution.templateUrl);
    if (templateError) return templateError;
    if (allEnabledArches.size > 1 && !distribution.templateUrl.includes('{$plugins.arch}'))
      return 'manifest.distribution.templateUrl 提供多个架构包时必须包含 {$plugins.arch} 占位符';
  }
  return '';
};

/** distribution 是否参与兼容判定与下载：要求声明了平台且提供了 targets */
export const isPluginDistributionActive = (manifest: EchoPluginManifest): boolean =>
  getManifestPluginPlatforms(manifest.requires?.platforms).length > 0 &&
  Boolean(manifest.distribution?.targets);

/** 当前平台是否在 distribution.targets 中列出了架构包 */
export const pluginDistributionDeclaresArch = (
  manifest: EchoPluginManifest,
  platform: PluginPlatform | '',
): boolean =>
  isPluginDistributionActive(manifest) &&
  Boolean(platform && manifest.distribution?.targets?.[platform]);

/** 指定平台在 distribution.targets 中声明提供的架构（按 PLUGIN_ARCHES 顺序） */
export const getPluginDistributionArchs = (
  manifest: EchoPluginManifest,
  platform: PluginPlatform,
): PluginArch[] => {
  const arches = manifest.distribution?.targets?.[platform];
  if (!isPluginDistributionActive(manifest) || !arches) return [];
  return PLUGIN_ARCHES.filter((arch) => arches[arch] === true);
};

/**
 * 声明是否覆盖宿主支持的全部平台与架构（windows/macos/linux × x64/arm64）。
 * 未声明 requires.platforms 表示不限平台；distribution 未激活时只要声明平台齐全即为全覆盖。
 */
export const isPluginSupportFullCoverage = (manifest: EchoPluginManifest): boolean => {
  const platforms = getManifestPluginPlatforms(manifest.requires?.platforms);
  if (!platforms.length || platforms.length < PLUGIN_PLATFORMS.length) return false;
  return PLUGIN_PLATFORMS.every((platform) =>
    PLUGIN_ARCHES.every((arch) => isPluginArchSupported(manifest, platform, arch)),
  );
};

/**
 * 当前架构能否运行插件：distribution 激活时，列出了架构包的平台要求对应架构为 true；
 * 有 templateUrl 时未列出平台也不拼模板地址（返回 false）；无模板且未列出平台时不限制架构。
 */
export const isPluginArchSupported = (
  manifest: EchoPluginManifest,
  platform: PluginPlatform | '',
  arch: PluginArch | '',
): boolean => {
  if (!platform || !isPluginDistributionActive(manifest)) return true;
  const declared = manifest.distribution?.targets?.[platform];
  if (!declared) return !manifest.distribution?.templateUrl;
  return Boolean(arch && declared[arch] === true);
};

/**
 * 已安装分包的平台/架构是否与当前宿主不一致。
 * 仅针对带 templateUrl 的分包插件判定：只有 targets 没有模板时各架构下载同一个默认包，
 * 换架构不需要重装；纯 JS 插件及未记录平台/架构的旧安装记录同样返回 false。
 */
export const isPluginInstallTargetMismatch = (
  manifest: EchoPluginManifest,
  installSource: PluginInstallSource | undefined,
  currentPlatform: PluginPlatform | '',
  currentArch: PluginArch | '',
): boolean => {
  if (
    !installSource ||
    !isPluginDistributionActive(manifest) ||
    !manifest.distribution?.templateUrl
  )
    return false;
  const installedPlatform = normalizePluginPlatform(installSource.platform);
  const installedArch = normalizePluginArch(installSource.arch);
  if (installedPlatform && currentPlatform && installedPlatform !== currentPlatform) return true;
  return Boolean(installedArch && currentArch && installedArch !== currentArch);
};

/** 支持范围的展示文本：列出了架构包的平台追加架构后缀，如 "Windows x64、Windows ARM64、macOS" */
export const getPluginSupportLabel = (
  platforms: readonly PluginPlatform[],
  manifest: EchoPluginManifest,
): string =>
  platforms
    .flatMap((platform) => {
      const label = PLUGIN_PLATFORM_LABELS[platform];
      if (
        !isPluginDistributionActive(manifest) ||
        !pluginDistributionDeclaresArch(manifest, platform)
      )
        return [label];
      // 架构全为 false 的平台属于无效声明，展示时也不应宣称支持该平台
      return getPluginDistributionArchs(manifest, platform).map(
        (arch) => `${label} ${PLUGIN_ARCH_LABELS[arch]}`,
      );
    })
    .join('、');

export interface EchoPluginManifest {
  tags?: string[];
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  icon?: string;
  downloadUrl?: string;
  main?: string;
  style?: string;
  runtime?: {
    miniPlayer?: boolean;
    desktopLyric?: boolean;
  };
  capabilities?: {
    audioSource?: boolean;
    audioSpectrum?: boolean;
    backups?: boolean;
    kugouApi?: boolean;
    kugouVerification?: boolean;
    localFiles?: boolean;
    downloads?: boolean;
    /** 自定义曲目收藏：接入宿主红心状态与操作（同时需要 audioSource） */
    favorites?: boolean;
    lyricEffects?: boolean;
    lyrics?: boolean;
    lyricsPage?: boolean;
    /** Windows 精确式触控板原始触点（绕过系统轴向锁定，仅 EchoMusic 在前台时推送） */
    nativeTouchpad?: boolean;
    theme?: boolean;
    process?: boolean;
    sqlite?: boolean;
    tcp?: boolean;
    unrestrictedNetwork?: boolean;
    webServer?: boolean;
    /** 拦截主程序发往 server 的 API 请求（读取凭证与数据、修改、Mock、转发） */
    serverIntercept?: boolean;
    /** 安装包内原生音效引擎（同时需要在 requires.features 声明 audio.dsp.install） */
    dspInstall?: boolean;
  };
  contributes?: {
    windows?: PluginWindowManifest[];
  };
  requires?: {
    echoMusicVersion?: string;
    /** 声明插件支持的平台（windows/macos/linux），省略表示全部平台 */
    platforms?: PluginPlatform[];
    /** 声明依赖的特性名（含音效引擎 audio.dsp.install / audio.dsp.removeOnUninstall） */
    features?: string[];
  };
  /** 按系统和架构分包下载；仅在 requires.platforms 非空时生效 */
  distribution?: EchoPluginDistribution;
}

export interface EchoPluginCompatibility {
  compatible: boolean;
  currentEchoMusicVersion: string;
  requiredEchoMusicVersion: string;
  message: string;
  /** 当前宿主平台（windows/macos/linux），未知平台为空 */
  currentPlatform: PluginPlatform | '';
  /** 当前宿主架构（x64/arm64），取自二进制的构建架构；其他架构为空 */
  currentArch: PluginArch | '';
  /** manifest 声明的支持平台，空数组表示不限平台 */
  platforms: PluginPlatform[];
  /** 支持范围的展示文本，如 "Windows、macOS" 或 "Windows x64、Windows ARM64"；未声明时为空 */
  platformLabel: string;
  /** 当前平台不被 manifest 声明支持时为 true */
  platformIncompatible: boolean;
  /** distribution 激活并参与架构判定时为 true */
  archDeclared: boolean;
  /** 当前平台被支持但未提供当前架构的安装包时为 true */
  archIncompatible: boolean;
  /** 已安装分包记录的平台/架构与当前宿主不一致，需要重新安装适配当前环境的包时为 true */
  installedPackageMismatch: boolean;
}

/** 兼容性不满足时的原因标签：已装包需重装、平台/架构不支持或主程序版本要求 */
export const getPluginCompatibilityFailureLabel = (
  compatibility: Pick<
    EchoPluginCompatibility,
    'platformIncompatible' | 'archIncompatible' | 'installedPackageMismatch'
  >,
): string => {
  if (compatibility.installedPackageMismatch) return '需重新安装';
  return compatibility.platformIncompatible || compatibility.archIncompatible
    ? '平台不支持'
    : '版本要求';
};

export type PluginInstallSource =
  | {
      kind: 'local';
      /** 安装时宿主平台（分包插件用于检测跨平台/架构更换） */
      platform?: PluginPlatform;
      /** 安装时宿主架构 */
      arch?: PluginArch;
    }
  | {
      kind: 'marketplace';
      id: string;
      name: string;
      url: string;
      origin?: string;
      /** 安装时宿主平台（分包插件用于检测跨平台/架构更换） */
      platform?: PluginPlatform;
      /** 安装时宿主架构 */
      arch?: PluginArch;
    };

export interface EchoPluginDescriptor {
  tags?: string[];
  installSource?: PluginInstallSource;
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  directoryName: string;
  directory: string;
  manifestPath: string;
  mainFile: string;
  styleFile: string;
  iconUrl: string;
  windows: PluginWindowDescriptor[];
  enabled: boolean;
  invalid: boolean;
  error: string;
  compatibility: EchoPluginCompatibility;
  manifest: EchoPluginManifest;
}

export interface PluginMarketplaceSource {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  official: boolean;
  indexUrl: string;
  homepage: string;
  pluginCount: number;
  addedAt: number;
  updatedAt: number;
  lastFetchedAt: number;
  lastError: string;
  /** 网络错误的分类详情（仅抓取失败时存在），供「显示详情」弹窗展示。 */
  lastErrorDetail?: MarketplaceErrorDetail | null;
}

export interface PluginMarketplaceSourceInput {
  url: string;
  name?: string;
  enabled?: boolean;
}

export interface PluginMarketplaceSourcePatch {
  name?: string;
  enabled?: boolean;
}

export interface PluginMarketplaceRequestOptions {
  /** Refresh installed plugin manifests only; omit marketplace statistics. */
  installedOnly?: boolean;
  /** 仅读取本地目录，供页面先展示缓存。 */
  cachedOnly?: boolean;
  githubProxyUrl?: string;
  refresh?: boolean;
}

export interface PluginMarketplaceInstallOptions {
  githubProxyUrl?: string;
  enableAfterInstall?: boolean;
}

export interface PluginMarketplaceStats {
  installCount: number;
  updateCount: number;
  failureCount: number;
  score: number;
  lastInstalledAt: string;
  lastUpdatedAt: string;
}

export interface PluginLocalInstallOptions {
  enableAfterInstall?: boolean;
  expectedPluginId?: string;
}

export interface PluginMarketplacePlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  icon: string;
  iconUrl: string;
  tags: string[];
  repo: string;
  homepage: string;
  downloadUrl: string;
  packagePath: string;
  checksum: string;
  sourceId: string;
  sourceName: string;
  sourceUrl: string;
  installed: boolean;
  installedVersion: string;
  updateAvailable: boolean;
  /** 已安装但当前发布仓库不同于已安装来源，可手动覆盖安装切换来源 */
  replacementAvailable?: boolean;
  /** 已安装分包与当前宿主平台/架构不匹配且当前发布条目可安装时为 true，提示重新安装 */
  reinstallAvailable?: boolean;
  /** 需要重新安装的原因说明，仅 reinstallAvailable 为 true 时填充 */
  reinstallMessage?: string;
  compatibility: EchoPluginCompatibility;
  stats: PluginMarketplaceStats;
  manifest: EchoPluginManifest;
  /** 提供该插件的全部启用源发布条目（按源优先级排序），仅多源合并结果填充 */
  catalogOffers?: PluginMarketplacePlugin[];
  /** 提供该插件的源 ID 列表（按源优先级去重），仅多源合并结果填充 */
  catalogSourceIds?: string[];
  /** 与 catalogSourceIds 对应的源名称列表，仅多源合并结果填充 */
  catalogSourceNames?: string[];
  /** 多个源发布了不同发布仓库，或已安装来源不在当前仓库集合中 */
  sourceConflict?: boolean;
  /** 来源冲突提示文案，无冲突时为空 */
  sourceConflictMessage?: string;
}

export type PluginMarketplaceListResult =
  | {
      ok: true;
      sources: PluginMarketplaceSource[];
      plugins: PluginMarketplacePlugin[];
      fetchedAt: number;
    }
  | {
      ok: false;
      error: string;
      sources: PluginMarketplaceSource[];
      plugins: PluginMarketplacePlugin[];
      fetchedAt: number;
    };

export type PluginMarketplaceSourceListResult = {
  sources: PluginMarketplaceSource[];
};

export type PluginMarketplaceSourceMutationResult =
  | {
      ok: true;
      source: PluginMarketplaceSource;
      sources: PluginMarketplaceSource[];
    }
  | {
      ok: false;
      error: string;
      sources: PluginMarketplaceSource[];
    };

export type PluginMarketplaceRemoveSourceResult =
  | {
      ok: true;
      sourceId: string;
      sources: PluginMarketplaceSource[];
    }
  | {
      ok: false;
      error: string;
      sources: PluginMarketplaceSource[];
    };

export type PluginMarketplaceInstallResult =
  | {
      ok: true;
      plugin: EchoPluginDescriptor;
      updated: boolean;
      enabled: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginLocalInstallSourceKind = 'zip' | 'directory';

export type PluginLocalInstallItemResult =
  | {
      ok: true;
      sourcePath: string;
      kind: PluginLocalInstallSourceKind;
      plugin: EchoPluginDescriptor;
      updated: boolean;
      enabled: boolean;
    }
  | {
      ok: false;
      sourcePath: string;
      kind: PluginLocalInstallSourceKind | 'unknown';
      error: string;
    };

export interface PluginLocalInstallResult {
  ok: boolean;
  results: PluginLocalInstallItemResult[];
  installed: number;
  failed: number;
}

export interface PluginFailureRecord {
  pluginId?: string;
  pluginIds?: string[];
  reason: 'activation-error' | 'runtime-error' | 'render-process-gone' | 'unresponsive';
  message: string;
  createdAt: number;
}

export type PluginListResult = {
  plugins: EchoPluginDescriptor[];
  directory: string;
  safeMode: boolean;
  lastFailure: PluginFailureRecord | null;
};

export type PluginSetEnabledResult =
  | {
      ok: true;
      plugin: EchoPluginDescriptor;
    }
  | {
      ok: false;
      error: string;
    };

export type PluginSetSafeModeResult =
  | {
      ok: true;
      safeMode: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export interface PluginUninstallOptions {
  removeData?: boolean;
  removeEngines?: boolean;
}

/** 卸载确认框中展示的可删除独占引擎信息。 */
export interface PluginUninstallDspEngines {
  names: string[];
  checked: boolean;
}

/** 插件安装包内音效引擎成功后的返回对象（键集合固定为 id/name/version）。 */
export interface PluginInstalledDspEngine {
  id: string;
  name: string;
  version: string;
}

export type PluginDspInstallErrorCode =
  | 'CapabilityDenied'
  | 'Unavailable'
  | 'InvalidArgument'
  | 'PermissionDenied'
  | 'Busy'
  | 'InstallFailed';

export type PluginInstallDspEngineResult =
  | { ok: true; engine: PluginInstalledDspEngine }
  | {
      ok: false;
      error: string;
      code?: PluginDspInstallErrorCode;
      canceled?: boolean;
    };

export type PluginUninstallResult =
  | {
      ok: true;
      pluginId: string;
      /** 本次卸载随独占归属一并退役的音效引擎 providerId，供渲染层同步本地引擎选择。 */
      removedDspProviderIds?: string[];
    }
  | {
      ok: false;
      error: string;
    };

export type PluginReportFailureResult = {
  ok: boolean;
};

export type PluginAppIconRefreshResult = {
  ok: true;
  trayIconPath: string | null;
  taskbarIconPath: string | null;
  windowIconPath: string | null;
  desktopIconPath: string | null;
  trayPluginId: string | null;
  taskbarPluginId: string | null;
  windowPluginId: string | null;
  desktopPluginId: string | null;
  desktopApplied: boolean;
  desktopError: string | null;
  taskbarShortcutApplied: boolean;
  taskbarShortcutError: string | null;
};

export type PluginAssetSourceResult =
  | {
      ok: true;
      source: string;
    }
  | {
      ok: false;
      error: string;
    };
