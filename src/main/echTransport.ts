import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { app, net, type ClientRequest, type Session } from 'electron';
import log from './logger';
import {
  getDohLookup,
  isDohDisabled,
  lookupEchConfig,
  onDohRouteChange,
  setEchConfigValidator,
  type DohEchAnswer,
} from './dohResolver';
import {
  getManagedNetworkSession,
  attachProxyLoginHandler,
  resolveNativeProxyUrls,
} from './networkPolicy';

// 通用 ECH（Encrypted ClientHello）网络层：设计口径对齐参考实现（Next）。
// 普通 HTTPS 流量仍留在原 Chromium session 网络栈；只有符合策略与重放安全条件时才经
// DoH HTTPS 记录获取 ECH 配置，交由 rustls + aws-lc-rs 原生通道完成 ECH TLS 握手。

export const EchPolicy = {
  Disabled: 'disabled',
  Automatic: 'automatic',
  Required: 'required',
  OnConnectionFailure: 'on-connection-failure',
  OnConnectionFailureReadOnly: 'on-connection-failure-readonly',
} as const;

export type EchPolicy = (typeof EchPolicy)[keyof typeof EchPolicy];

/** 诊断摘要：不记录请求体、DNS 配置内容或自定义 DoH URL。 */
export interface EchDiagnostics {
  provider: string;
  plainStatus: number;
  plainError: string;
  attempts: number;
  lookup: boolean;
  cached: boolean;
  lookupFailed: boolean;
}

export type EchErrorKind = 'timeout' | 'cancelled' | 'lookup' | 'transport' | 'limit' | 'protocol';

export class EchRequestError extends Error {
  readonly kind: EchErrorKind;
  readonly lookupFailed: boolean;
  readonly diagnostics: EchDiagnostics;

  constructor(message: string, kind: EchErrorKind, diagnostics: EchDiagnostics) {
    super(message);
    this.name = 'EchRequestError';
    this.kind = kind;
    this.lookupFailed = kind === 'lookup';
    this.diagnostics = {
      ...diagnostics,
      lookupFailed: kind === 'lookup' || diagnostics.lookupFailed,
    };
  }
}

export type EchResponse = Response & { echDiagnostics?: EchDiagnostics };

export interface EchRequestInit {
  method?: string;
  headers?: Record<string, string> | Headers | Array<[string, string]>;
  body?: string | Uint8Array;
  timeoutMs?: number;
  signal?: AbortSignal;
  policy?: EchPolicy;
}

export type OrdinaryErrorKind =
  | 'connection-refused'
  | 'remote-host-closed'
  | 'timeout'
  | 'temporary-network'
  | 'ssl-handshake'
  | 'certificate'
  | 'limit'
  | 'cancelled'
  | 'other';

export interface OrdinaryPostResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  errorKind?: OrdinaryErrorKind;
  errorMessage?: string;
  bytesReceived: number;
}

export interface NativeEchPostInput {
  id: number;
  url: string;
  timeoutMs: number;
  configBase64: string;
  body: Buffer;
  headers: Record<string, string>;
  proxyUrls: string[];
  resolveIps: string[];
  directResolveFailed: boolean;
}

export interface NativeEchPostOutput {
  status: number;
  body: Buffer;
  headers: Record<string, string>;
  error?: string;
}

export interface EchNativeAddon {
  echConfigSupported(config: Buffer): boolean;
  echPost(input: NativeEchPostInput): Promise<NativeEchPostOutput>;
  cancelEchPost(id: number): boolean;
}

export interface EchTransportDeps {
  ordinaryPost: (
    url: string,
    options: {
      method: string;
      body: Buffer;
      headers: Record<string, string>;
      timeoutMs: number;
      signal: AbortSignal;
    },
  ) => Promise<OrdinaryPostResult>;
  lookupEch: (
    host: string,
    options: { refresh?: boolean; signal?: AbortSignal },
  ) => Promise<DohEchAnswer>;
  echPost: (input: NativeEchPostInput) => Promise<NativeEchPostOutput>;
  cancelEchPost: (id: number) => boolean;
  resolveProxies: (url: string) => Promise<string[]>;
  resolveDirectIps: (
    host: string,
    options?: { signal?: AbortSignal },
  ) => Promise<{ ips: string[]; failed: boolean }>;
  isDohOff: () => boolean;
  isNativeAvailable: () => boolean;
  maxConcurrentNative?: number;
  onDiagnostics?: (summary: {
    url: string;
    status: number;
    elapsedMs: number;
    diagnostics: EchDiagnostics;
  }) => void;
}

const LIMIT = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_NATIVE = 32;
// Response 构造器只接受 200..599；101 属协议切换中间状态，不能作为最终 Fetch 响应构造。
const BODYLESS_STATUS_CODES = new Set([204, 205, 304]);

const isOrdinaryFirst = (policy: EchPolicy): boolean =>
  policy === EchPolicy.OnConnectionFailure || policy === EchPolicy.OnConnectionFailureReadOnly;

const cloneDiagnostics = (value: EchDiagnostics): EchDiagnostics => ({ ...value });

const createEmptyDiagnostics = (): EchDiagnostics => ({
  provider: '',
  plainStatus: 0,
  plainError: '',
  attempts: 0,
  lookup: false,
  cached: false,
  lookupFailed: false,
});

const normalizeHeaders = (input?: EchRequestInit['headers']): Record<string, string> => {
  const result: Record<string, string> = {};
  if (!input) return result;
  if (typeof Headers !== 'undefined' && input instanceof Headers) {
    input.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) result[key] = String(value);
    return result;
  }
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) result[key] = String(value);
  }
  return result;
};

const toBodyBuffer = (body?: string | Uint8Array): Buffer => {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  return Buffer.from(body);
};

const toPublicErrorMessage = (result: OrdinaryPostResult): string => {
  if (result.errorMessage) return result.errorMessage;
  return `HTTP ${result.status}`;
};

const createHttpResponse = (
  status: number,
  body: Buffer,
  headers: Record<string, string>,
): EchResponse => {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new Error(`Invalid HTTP status: ${status}`);
  }
  return new Response(BODYLESS_STATUS_CODES.has(status) ? null : new Uint8Array(body), {
    status,
    headers,
  }) as EchResponse;
};

/** 通用 ECH 请求工厂：依赖全部可注入，生产与单测共用同一状态机。 */
export const createEchTransport = (deps: EchTransportDeps) => {
  const maxConcurrent = deps.maxConcurrentNative ?? MAX_CONCURRENT_NATIVE;
  const activeNativeIds = new Set<number>();
  let nextNativeId = 1;
  const activeControllers = new Set<AbortController>();

  const allocateId = (): number => {
    const id = nextNativeId;
    nextNativeId = nextNativeId >= 0x7fffffff ? 1 : nextNativeId + 1;
    return id;
  };

  const requestInternal = async (
    rawUrl: string,
    init: EchRequestInit,
    policy: EchPolicy,
  ): Promise<EchResponse> => {
    const diagnostics = createEmptyDiagnostics();
    const timeoutMs = Math.max(
      1,
      Math.min(
        MAX_TIMEOUT_MS,
        Math.trunc(init.timeoutMs ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
      ),
    );
    const deadlineAt = Date.now() + timeoutMs;
    const remaining = () => deadlineAt - Date.now();

    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new EchRequestError('Invalid ECH URL', 'protocol', diagnostics);
    }

    const method = (init.method ?? 'POST').toUpperCase();
    const body = toBodyBuffer(init.body);
    const headers = normalizeHeaders(init.headers);
    const rootController = new AbortController();
    activeControllers.add(rootController);

    let settled = false;
    let expiredByDeadline = false;
    let stage: 'ordinary' | 'lookup' | 'ech' = 'ordinary';
    let currentNativeId = 0;
    let rejectOuter: ((error: unknown) => void) | null = null;

    const cancelNative = () => {
      if (currentNativeId) {
        const id = currentNativeId;
        currentNativeId = 0;
        activeNativeIds.delete(id);
        deps.cancelEchPost(id);
      }
    };

    const buildAbortError = (): EchRequestError => {
      if (expiredByDeadline) {
        if (stage === 'lookup') diagnostics.lookupFailed = true;
        return new EchRequestError(
          stage === 'lookup' ? 'ECH 配置查询超时' : 'ECH request timeout',
          'timeout',
          diagnostics,
        );
      }
      return new EchRequestError('ECH request cancelled', 'cancelled', diagnostics);
    };

    const onRootAbort = () => {
      cancelNative();
      rejectOuter?.(buildAbortError());
    };

    const onExternalAbort = () => {
      rootController.abort();
    };

    const cleanup = () => {
      settled = true;
      clearTimeout(deadlineTimer);
      init.signal?.removeEventListener('abort', onExternalAbort);
      rootController.signal.removeEventListener('abort', onRootAbort);
      activeControllers.delete(rootController);
      cancelNative();
    };

    const deadlineTimer = setTimeout(() => {
      if (settled) return;
      expiredByDeadline = true;
      rootController.abort();
    }, timeoutMs);

    const runPromise = new Promise<EchResponse>((resolve, reject) => {
      rejectOuter = reject;
      // 统一由 rootController 的 abort 事件取消原生任务并拒绝外层 Promise，
      // 覆盖外部取消、路由切换 cancelAll、请求超时及预中止 signal。
      rootController.signal.addEventListener('abort', onRootAbort, { once: true });
      if (init.signal?.aborted) {
        onExternalAbort();
        return;
      }
      init.signal?.addEventListener('abort', onExternalAbort, { once: true });

      void (async () => {
        // 直通普通请求：Disabled、DoH 已关闭、非 POST 方法或原生通道不可用（Required 除外）。
        if (
          policy === EchPolicy.Disabled ||
          deps.isDohOff() ||
          method !== 'POST' ||
          (!deps.isNativeAvailable() && policy !== EchPolicy.Required)
        ) {
          return runOrdinary(remaining(), false);
        }
        if (isOrdinaryFirst(policy)) {
          return runOrdinary(Math.max(1, Math.floor(remaining() / 2)), true);
        }
        return lookup(false);
      })().then(resolve, reject);

      async function runOrdinary(
        ordinaryTimeoutMs: number,
        mayFallback: boolean,
      ): Promise<EchResponse> {
        stage = 'ordinary';
        const outcome = await deps.ordinaryPost(rawUrl, {
          method,
          body,
          headers,
          timeoutMs: Math.max(1, ordinaryTimeoutMs),
          signal: rootController.signal,
        });
        if (settled) throw new EchRequestError('ECH request cancelled', 'cancelled', diagnostics);
        if (expiredByDeadline || rootController.signal.aborted) {
          throw new EchRequestError(
            expiredByDeadline ? 'ECH request timeout' : 'ECH request cancelled',
            expiredByDeadline ? 'timeout' : 'cancelled',
            diagnostics,
          );
        }
        diagnostics.plainStatus = outcome.status || 0;
        diagnostics.plainError = outcome.errorKind ? outcome.errorMessage || outcome.errorKind : '';
        if (outcome.status) {
          if (!outcome.errorKind) {
            const responseHeaders: Record<string, string> = {};
            for (const [key, value] of Object.entries(outcome.headers)) {
              if (!/[\r\n]/.test(value)) responseHeaders[key] = value;
            }
            let response: EchResponse;
            try {
              response = createHttpResponse(outcome.status, outcome.body, responseHeaders);
            } catch (error) {
              throw new EchRequestError(
                error instanceof Error ? error.message : String(error),
                'protocol',
                diagnostics,
              );
            }
            response.echDiagnostics = cloneDiagnostics(diagnostics);
            return response;
          }
          throw new EchRequestError(
            outcome.errorMessage || 'Response too large',
            outcome.errorKind === 'limit' ? 'limit' : 'protocol',
            diagnostics,
          );
        }
        if (mayFallback && canRetryWithEch(outcome)) {
          return lookup(false);
        }
        throw new EchRequestError(
          toPublicErrorMessage(outcome),
          outcome.errorKind === 'timeout'
            ? 'timeout'
            : outcome.errorKind === 'cancelled'
              ? 'cancelled'
              : 'transport',
          diagnostics,
        );
      }

      function canRetryWithEch(outcome: OrdinaryPostResult): boolean {
        if (!isOrdinaryFirst(policy) || remaining() <= 0) return false;
        if (outcome.errorKind === 'certificate') return false;
        if (outcome.status || outcome.bytesReceived > 0) return false;
        switch (outcome.errorKind) {
          case 'connection-refused':
          case 'timeout':
          case 'temporary-network':
          case 'ssl-handshake':
            break;
          case 'remote-host-closed':
            // 歧义断开可能发生在请求已交付之后：只读查询允许重试，写请求绝不重放。
            return policy === EchPolicy.OnConnectionFailureReadOnly;
          default:
            return false;
        }
        return true;
      }

      async function lookup(refresh: boolean): Promise<EchResponse> {
        if (settled) throw new EchRequestError('ECH request cancelled', 'cancelled', diagnostics);
        stage = 'lookup';
        if (
          url.protocol !== 'https:' ||
          (url.port !== '' && url.port !== '443') ||
          url.username ||
          url.password ||
          url.hash ||
          method !== 'POST'
        ) {
          throw new EchRequestError('Invalid ECH transport', 'protocol', diagnostics);
        }
        diagnostics.lookup = true;
        diagnostics.cached = false;
        diagnostics.provider = '';
        const answer = await deps.lookupEch(url.hostname, {
          refresh,
          signal: rootController.signal,
        });
        if (settled || rootController.signal.aborted) {
          if (expiredByDeadline) {
            diagnostics.lookupFailed = true;
            throw new EchRequestError('ECH 配置查询超时', 'timeout', diagnostics);
          }
          throw new EchRequestError('ECH request cancelled', 'cancelled', diagnostics);
        }
        diagnostics.provider = answer.echProvider || '';
        diagnostics.cached = Boolean(answer.fromCache);

        if (answer.error) {
          throw new EchRequestError(answer.error, 'lookup', diagnostics);
        }
        if (!answer.echConfig || answer.echConfig.length === 0) {
          if (policy === EchPolicy.Automatic && !refresh) {
            return runOrdinary(remaining(), false);
          }
          throw new EchRequestError('DNS 未返回可用的 ECH 配置', 'lookup', diagnostics);
        }
        if (remaining() <= 0) {
          throw new EchRequestError('ECH 配置查询超时', 'lookup', diagnostics);
        }

        stage = 'ech';
        const throwIfStopped = (): void => {
          if (expiredByDeadline || remaining() <= 0) {
            throw new EchRequestError('ECH request timeout', 'timeout', diagnostics);
          }
          if (settled || rootController.signal.aborted) {
            throw new EchRequestError('ECH request cancelled', 'cancelled', diagnostics);
          }
        };
        let proxyUrls: string[] = [];
        try {
          proxyUrls = (await deps.resolveProxies(rawUrl)).filter(
            (item): item is string => typeof item === 'string',
          );
        } catch (error) {
          throwIfStopped();
          throw new EchRequestError(
            error instanceof Error ? error.message : String(error),
            'transport',
            diagnostics,
          );
        }
        throwIfStopped();
        const proxies = proxyUrls.length > 0 ? proxyUrls : [''];
        let directResolve = { ips: [] as string[], failed: false };
        if (proxies.includes('')) {
          try {
            directResolve = await deps.resolveDirectIps(url.hostname, {
              signal: rootController.signal,
            });
          } catch (error) {
            throwIfStopped();
            throw new EchRequestError(
              error instanceof Error ? error.message : String(error),
              'transport',
              diagnostics,
            );
          }
        }
        // 直连 IP 解析与代理解析同样消耗总预算，耗尽时不得再以 timeoutMs=1 发起原生请求。
        throwIfStopped();

        if (activeNativeIds.size >= maxConcurrent) {
          throw new EchRequestError('ECH transport unavailable', 'transport', diagnostics);
        }
        const id = allocateId();
        activeNativeIds.add(id);
        currentNativeId = id;
        diagnostics.attempts += 1;
        let output: NativeEchPostOutput;
        try {
          output = await deps.echPost({
            id,
            url: url.toString(),
            timeoutMs: Math.max(1, Math.min(MAX_TIMEOUT_MS, remaining())),
            configBase64: answer.echConfig.toString('base64'),
            body,
            headers,
            proxyUrls: proxies,
            resolveIps: directResolve.ips,
            directResolveFailed: directResolve.failed,
          });
        } catch (error) {
          if (outputSettledOrStopped()) throw buildAbortError();
          throw new EchRequestError(
            error instanceof Error ? error.message : String(error),
            'transport',
            diagnostics,
          );
        } finally {
          activeNativeIds.delete(id);
          if (currentNativeId === id) currentNativeId = 0;
        }

        function outputSettledOrStopped(): boolean {
          return settled || rootController.signal.aborted || expiredByDeadline;
        }

        if (outputSettledOrStopped()) {
          throw buildAbortError();
        }
        if (output.status) {
          const responseHeaders: Record<string, string> = {};
          for (const [key, value] of Object.entries(output.headers || {})) {
            if (!/[\r\n]/.test(value)) responseHeaders[key] = value;
          }
          let response: EchResponse;
          try {
            response = createHttpResponse(output.status, output.body, responseHeaders);
          } catch (error) {
            throw new EchRequestError(
              error instanceof Error ? error.message : String(error),
              'protocol',
              diagnostics,
            );
          }
          response.echDiagnostics = cloneDiagnostics(diagnostics);
          return response;
        }

        const code = output.error || 'transport';
        if (code === 'cancelled') {
          if (expiredByDeadline) {
            throw new EchRequestError('ECH request timeout', 'timeout', diagnostics);
          }
          throw new EchRequestError('ECH request cancelled', 'cancelled', diagnostics);
        }
        if (code === 'rejected' && !refresh) {
          return lookup(true);
        }
        throw new EchRequestError(
          `ECH: ${code}`,
          code === 'limit' ? 'limit' : code === 'timeout' ? 'timeout' : 'transport',
          diagnostics,
        );
      }
    });

    try {
      return await runPromise;
    } finally {
      cleanup();
    }
  };

  return {
    request: (url: string, init: EchRequestInit = {}): Promise<EchResponse> =>
      requestInternal(String(url), init, init.policy ?? EchPolicy.Automatic),
    cancelAll: (): void => {
      for (const controller of [...activeControllers]) controller.abort();
    },
  };
};

// Chromium net::ERR_* 与常见 Node 网络错误到策略错误类别的映射。
export const classifyElectronNetError = (message: string): OrdinaryErrorKind => {
  const text = String(message || '');
  const codeMatch = text.match(/(?:net::)?(ERR_[A-Z0-9_]+)/);
  const code = codeMatch ? codeMatch[1] : text;
  if (code.includes('ERR_ABORTED') || code === 'AbortError') return 'cancelled';
  if (
    code.includes('ERR_CERT_') ||
    code.includes('ERR_SSL_PINNED_KEY') ||
    code.includes('ERR_SSL_CLIENT_AUTH_CERT') ||
    code.includes('SELF_SIGNED') ||
    code.includes('UNABLE_TO_VERIFY')
  ) {
    return 'certificate';
  }
  if (code.includes('ERR_CONNECTION_REFUSED') || code.includes('ECONNREFUSED')) {
    return 'connection-refused';
  }
  if (
    code.includes('ERR_CONNECTION_TIMED_OUT') ||
    code === 'ERR_TIMED_OUT' ||
    code.includes('ETIMEDOUT')
  ) {
    return 'timeout';
  }
  if (
    code.includes('ERR_SSL_PROTOCOL_ERROR') ||
    code.includes('ERR_SSL_VERSION_OR_CIPHER_MISMATCH')
  ) {
    return 'ssl-handshake';
  }
  if (code.includes('ERR_CONNECTION_CLOSED')) return 'remote-host-closed';
  if (code.includes('ERR_CONNECTION_RESET') || code.includes('ECONNRESET')) {
    return 'remote-host-closed';
  }
  if (
    code.includes('ERR_PROXY_CONNECTION_FAILED') ||
    code.includes('ERR_TUNNEL_CONNECTION_FAILED') ||
    code.includes('ERR_NETWORK_CHANGED') ||
    code.includes('ERR_INTERNET_DISCONNECTED') ||
    code.includes('ERR_ADDRESS_UNREACHABLE') ||
    code.includes('ERR_NETWORK_UNREACHABLE')
  ) {
    return 'temporary-network';
  }
  return 'other';
};

let cachedNative: EchNativeAddon | null | undefined;

/** 懒加载原生 ECH 模块；首次加载成功时把 rustls 配置校验器注入 DoH ECH 解析器。 */
export const loadEchNative = (): EchNativeAddon | null => {
  if (cachedNative !== undefined) return cachedNative;
  const name = 'echo-ech';
  const moduleDir = typeof __dirname === 'string' ? __dirname : process.cwd();
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'native', `${name}.node`)]
    : [
        path.join(moduleDir, `../../native/${name}/${name}.node`),
        path.join(process.cwd(), `native/${name}/${name}.node`),
      ];
  const candidate = candidates.find((item) => fs.existsSync(item));
  if (!candidate) {
    cachedNative = null;
    return null;
  }
  try {
    const nativeRequire = createRequire(path.join(process.cwd(), 'package.json'));
    const addon = nativeRequire(candidate) as EchNativeAddon;
    if (
      typeof addon.echConfigSupported !== 'function' ||
      typeof addon.echPost !== 'function' ||
      typeof addon.cancelEchPost !== 'function'
    ) {
      cachedNative = null;
      return null;
    }
    setEchConfigValidator((config) => addon.echConfigSupported(config));
    cachedNative = addon;
    return addon;
  } catch (error) {
    log.warn(
      `[ECH] Failed to load ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
    cachedNative = null;
    return null;
  }
};

/** 仅供测试重置原生模块缓存。 */
export const resetEchNativeForTesting = (): void => {
  cachedNative = undefined;
};

const createOrdinarySessionPost = () => {
  let cachedSession: Session | undefined;
  return async (
    url: string,
    options: {
      method: string;
      body: Buffer;
      headers: Record<string, string>;
      timeoutMs: number;
      signal: AbortSignal;
    },
  ): Promise<OrdinaryPostResult> => {
    if (!cachedSession) cachedSession = await getManagedNetworkSession();
    const session = cachedSession;
    if (options.signal.aborted) {
      return {
        status: 0,
        headers: {},
        body: Buffer.alloc(0),
        bytesReceived: 0,
        errorKind: 'cancelled',
        errorMessage: 'Request aborted',
      };
    }

    return new Promise<OrdinaryPostResult>((resolve) => {
      let settled = false;
      let bytesReceived = 0;
      let timer: NodeJS.Timeout | undefined = undefined;
      const chunks: Buffer[] = [];
      let request: ClientRequest | undefined;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        options.signal.removeEventListener('abort', onAbort);
      };
      const finishOnce = (result: OrdinaryPostResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const failOnce = (error: unknown, fallbackKind?: OrdinaryErrorKind) => {
        const message = error instanceof Error ? error.message : String(error ?? '');
        finishOnce({
          status: 0,
          headers: {},
          body: Buffer.alloc(0),
          bytesReceived,
          errorKind: fallbackKind ?? classifyElectronNetError(message),
          errorMessage: message || 'Request failed',
        });
      };
      const onAbort = () => {
        try {
          request?.abort();
        } catch {
          // 已结束的请求重复 abort 安全忽略
        }
        finishOnce({
          status: 0,
          headers: {},
          body: Buffer.concat(chunks),
          bytesReceived,
          errorKind: 'cancelled',
          errorMessage: 'Request aborted',
        });
      };

      try {
        request = net.request({
          url,
          method: options.method || 'POST',
          headers: options.headers,
          session,
          redirect: 'manual',
        });
      } catch (error) {
        failOnce(error, 'other');
        return;
      }

      options.signal.addEventListener('abort', onAbort, { once: true });
      attachProxyLoginHandler(request);

      timer = setTimeout(
        () => {
          try {
            request?.abort();
          } catch {
            // ignore
          }
          finishOnce({
            status: 0,
            headers: {},
            body: Buffer.concat(chunks),
            bytesReceived,
            errorKind: 'timeout',
            errorMessage: 'Request timeout',
          });
        },
        Math.max(1, options.timeoutMs),
      );

      request.on('redirect', (status, _method, _redirectUrl, responseHeaders) => {
        if (settled) return;
        const headers: Record<string, string> = {};
        for (const [key, values] of Object.entries(responseHeaders)) {
          headers[key] = Array.isArray(values) ? values.join(', ') : String(values);
        }
        request?.abort();
        finishOnce({ status, headers, body: Buffer.alloc(0), bytesReceived: 0 });
      });

      request.on('response', (response) => {
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers)) {
          if (value === undefined) continue;
          headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
        }
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          bytesReceived += chunk.length;
          if (bytesReceived > LIMIT) {
            // 已收到 HTTP 状态或响应字节后绝不重试 ECH。
            request?.abort();
            finishOnce({
              status: response.statusCode,
              headers,
              body: Buffer.alloc(0),
              bytesReceived,
              errorKind: 'limit',
              errorMessage: 'Response too large',
            });
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        response.on('error', (error: Error) => {
          if (settled) return;
          // 一旦拿到 HTTP 状态码就不再触发 ECH 重试，保留 status 交由上层处理
          finishOnce({
            status: response.statusCode,
            headers,
            body: Buffer.alloc(0),
            bytesReceived,
            errorKind: 'other',
            errorMessage: error.message,
          });
        });
        response.on('end', () => {
          finishOnce({
            status: response.statusCode,
            headers,
            body: Buffer.concat(chunks),
            bytesReceived,
          });
        });
      });

      request.on('error', (error) => failOnce(error));
      request.on('abort', () => {
        if (!settled) {
          failOnce(new Error('Request aborted'), 'cancelled');
        }
      });

      try {
        if (options.body.length > 0) request.write(options.body);
        request.end();
      } catch (error) {
        failOnce(error, 'other');
      }
    });
  };
};

const lookupDirectIps = (
  host: string,
  options: { signal?: AbortSignal } = {},
): Promise<{ ips: string[]; failed: boolean }> =>
  new Promise((resolve, reject) => {
    const signal = options.signal;
    const lookupFn = getDohLookup();
    if (signal?.aborted) {
      reject(new Error('Direct IP lookup aborted'));
      return;
    }
    if (!lookupFn) {
      resolve({ ips: [], failed: false });
      return;
    }
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Direct IP lookup aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    lookupFn(host, { all: true }, (error, address) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      if (error || !Array.isArray(address)) {
        resolve({ ips: [], failed: true });
        return;
      }
      const ips = address.map((item) => item.address).filter(Boolean);
      resolve({ ips, failed: ips.length === 0 });
    });
  });

const defaultOrdinaryPost = createOrdinarySessionPost();

const routeAwareTransport = createEchTransport({
  ordinaryPost: defaultOrdinaryPost,
  lookupEch: (host, options) => lookupEchConfig(host, options),
  echPost: async (input) => {
    const addon = loadEchNative();
    if (!addon) return { status: 0, body: Buffer.alloc(0), headers: {}, error: 'transport' };
    return addon.echPost(input);
  },
  cancelEchPost: (id) => loadEchNative()?.cancelEchPost(id) ?? false,
  resolveProxies: (url) => resolveNativeProxyUrls(url),
  resolveDirectIps: lookupDirectIps,
  isDohOff: () => isDohDisabled(),
  isNativeAvailable: () => loadEchNative() !== null,
});

onDohRouteChange(() => {
  routeAwareTransport.cancelAll();
});

/** 通用请求入口：POST 按 policy 执行普通首跳与 ECH 回退/强制逻辑，其他方法按原 method 直通普通网络栈。 */
export const requestWithEch = (url: string, init: EchRequestInit = {}): Promise<EchResponse> =>
  routeAwareTransport.request(url, init);
