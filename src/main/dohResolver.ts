import dns from 'node:dns';
import https from 'node:https';
import log from './logger';
import { encodeDohQuery, normalizeDohHost, parseDohResponse, type DohAddress } from './dohProtocol';

// 应用级 DoH 解析器：为 Chromium 之外的 Node 直连出口提供与 Chromium
// 一致的加密 DNS 行为。每个请求都使用 RFC 8484 wire format，绝不回退明文 DNS。

const DOH_TIMEOUT_MS = 5000;
const DOH_MAX_RESPONSE_BYTES = 64 * 1024;
const CACHE_MIN_TTL_SECONDS = 30;
const CACHE_MAX_TTL_SECONDS = 3600;
const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;

interface CacheEntry {
  addresses: DohAddress[];
  expiresAt: number;
}

interface DohEndpoint {
  url: URL;
}

/** 可注入的 DoH 传输层：生产环境走 Chromium session，以复用代理与系统网络配置。 */
export type DohHttpTransport = (
  endpoint: URL,
  body: Buffer,
  signal: AbortSignal,
) => Promise<{ status: number; body: Buffer }>;

let endpoint: DohEndpoint | null = null;
let endpointKey = '';
/** 每次配置/缓存失效递增，用于丢弃切换前仍在途的查询结果。 */
let configGeneration = 0;
let httpTransport: DohHttpTransport | null = null;
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<DohAddress[]>>();
const dohAgent = new https.Agent({ keepAlive: true, maxSockets: 6 });

/** 设置 DoH 查询的 HTTP 传输层；null 表示使用内置直连 https 实现。 */
export const setDohHttpTransport = (transport: DohHttpTransport | null): void => {
  httpTransport = transport;
};

const createLookupError = (
  code: string,
  hostname: string,
  message = `DoH 解析失败：${hostname}`,
): NodeJS.ErrnoException & { hostname: string } => {
  const error = new Error(message) as NodeJS.ErrnoException & { hostname: string };
  error.code = code;
  error.hostname = hostname;
  return error;
};

/** 只记录 DoH 地址的 origin + pathname，避免自定义 URL 的 query 中可能包含的 token 落日志。 */
const safeLogDohUrl = (raw: string): string => {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '(invalid)';
  }
};

/** 设置当前 DoH 地址；null 表示关闭自定义 DoH（跟随系统）。切换时清空解析缓存。 */
export const setDohResolverConfig = (url: string | null): void => {
  configGeneration += 1;
  inflight.clear();
  if (!url) {
    endpoint = null;
    endpointKey = '';
    cache.clear();
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    log.warn('[DoH] Ignoring invalid resolver URL', { host: safeLogDohUrl(url) });
    return;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    log.warn('[DoH] Ignoring non-HTTPS resolver URL', { host: safeLogDohUrl(url) });
    return;
  }
  const nextKey = parsed.toString();
  if (nextKey !== endpointKey) {
    endpoint = { url: parsed };
    endpointKey = nextKey;
    cache.clear();
    log.info('[DoH] Resolver configured', { host: safeLogDohUrl(nextKey) });
  }
};

export const getDohResolverUrl = (): string | null => endpoint?.url.toString() ?? null;

/** 清空 Node 侧 DoH 地址缓存（系统唤醒或网络切换后调用）。 */
export const clearDohResolverCache = (): void => {
  configGeneration += 1;
  inflight.clear();
  cache.clear();
};

const queryDohOverHttps = (
  endpointUrl: URL,
  body: Buffer,
  signal: AbortSignal,
): Promise<ReturnType<typeof parseDohResponse>> =>
  new Promise((resolve, reject) => {
    const request = https.request(
      {
        protocol: 'https:',
        hostname: endpointUrl.hostname,
        port: endpointUrl.port || 443,
        path: `${endpointUrl.pathname || '/'}${endpointUrl.search}`,
        method: 'POST',
        agent: dohAgent,
        signal,
        headers: {
          Accept: 'application/dns-message',
          'Content-Type': 'application/dns-message',
          'Content-Length': body.length,
        },
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`DoH 服务器返回 HTTP ${response.statusCode ?? 0}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > DOH_MAX_RESPONSE_BYTES) {
            response.destroy(new Error('DoH 响应过大'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            resolve(parseDohResponse(Buffer.concat(chunks)));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });

const queryDoh = async (
  endpointUrl: URL,
  name: string,
  type: number,
): Promise<ReturnType<typeof parseDohResponse>> => {
  const body = encodeDohQuery(name, type);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('DoH 查询超时')), DOH_TIMEOUT_MS);
  try {
    if (httpTransport) {
      const response = await httpTransport(endpointUrl, body, controller.signal);
      if (response.status !== 200) {
        throw new Error(`DoH 服务器返回 HTTP ${response.status}`);
      }
      if (response.body.length > DOH_MAX_RESPONSE_BYTES) {
        throw new Error('DoH 响应过大');
      }
      return parseDohResponse(response.body);
    }
    return await queryDohOverHttps(endpointUrl, body, controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new Error('DoH 查询超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

const resolveHostWithDoh = async (hostname: string): Promise<DohAddress[]> => {
  const normalized = normalizeDohHost(hostname);
  if (!normalized.name) throw createLookupError('EINVAL', hostname, 'DNS 域名为空');
  if (normalized.literalFamily) {
    return [{ address: normalized.name, family: normalized.literalFamily }];
  }
  const name = normalized.name;
  if (name === 'localhost' || name.endsWith('.localhost')) {
    return [
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ];
  }
  if (!endpoint) throw createLookupError('ENOTFOUND', hostname, 'DoH 未启用');
  const cached = cache.get(name);
  if (cached && cached.expiresAt > Date.now()) return cached.addresses;
  const generation = configGeneration;
  const inflightKey = `${generation}\0${name}`;
  const pending = inflight.get(inflightKey);
  if (pending) return pending;

  const endpointUrl = endpoint.url;
  const task = (async () => {
    const results = await Promise.allSettled([
      queryDoh(endpointUrl, name, DNS_TYPE_A),
      queryDoh(endpointUrl, name, DNS_TYPE_AAAA),
    ]);
    const addresses: DohAddress[] = [];
    let ttlSeconds = CACHE_MAX_TTL_SECONDS;
    let firstError: unknown = null;
    for (const result of results) {
      if (result.status === 'rejected') {
        firstError ??= result.reason;
        continue;
      }
      for (const address of result.value.addresses) {
        if (!addresses.some((item) => item.address === address.address)) {
          addresses.push(address);
        }
      }
      ttlSeconds = Math.min(ttlSeconds, result.value.ttlSeconds);
    }
    if (addresses.length === 0) {
      if (firstError) throw firstError;
      throw createLookupError('ENOTFOUND', hostname);
    }
    // 配置在查询期间变化时，旧 provider 的结果不得写入新缓存。
    if (generation !== configGeneration) {
      throw createLookupError('EAI_AGAIN', hostname, 'DoH 配置已变更，请重试');
    }
    const ttl = Math.min(
      CACHE_MAX_TTL_SECONDS,
      Math.max(CACHE_MIN_TTL_SECONDS, Number.isFinite(ttlSeconds) ? ttlSeconds : 300),
    );
    cache.set(name, { addresses, expiresAt: Date.now() + ttl * 1000 });
    return addresses;
  })().finally(() => {
    inflight.delete(inflightKey);
  });
  inflight.set(inflightKey, task);
  return task;
};

/** 启动时探测当前 DoH 配置是否可用；不修改配置、不降级。 */
export const checkDohConnectivity = async (): Promise<{ ok: boolean; error?: string }> => {
  const current = endpoint;
  if (!current) return { ok: true };
  try {
    const answer = await queryDoh(current.url, 'www.kugou.com', DNS_TYPE_A);
    if (answer.addresses.length === 0) throw new Error('DoH 未返回可用地址');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address?: string | dns.LookupAddress[],
  family?: number,
) => void;

const dohLookupImpl = (
  hostname: string,
  options: dns.LookupOptions | number | LookupCallback,
  callback?: LookupCallback,
): void => {
  const lookupCallback = (typeof options === 'function' ? options : callback) as LookupCallback;
  const lookupOptions = typeof options === 'function' || typeof options === 'number' ? {} : options;
  const family = typeof options === 'number' ? options : lookupOptions.family;
  const wantsAll = typeof lookupOptions === 'object' && lookupOptions.all === true;
  if (!lookupCallback) return;
  resolveHostWithDoh(hostname)
    .then((addresses) => {
      const filtered =
        family === 4 || family === 6
          ? addresses.filter((item) => item.family === family)
          : addresses;
      if (filtered.length === 0) {
        lookupCallback(createLookupError('ENOTFOUND', hostname));
        return;
      }
      if (wantsAll) lookupCallback(null, filtered);
      else lookupCallback(null, filtered[0].address, filtered[0].family);
    })
    .catch((error: unknown) => {
      const normalized =
        error instanceof Error
          ? (error as NodeJS.ErrnoException)
          : createLookupError('EAI_FAIL', hostname, String(error));
      if (!normalized.code) normalized.code = 'EAI_FAIL';
      lookupCallback(normalized);
    });
};

/** 供 http/https Agent 使用的 lookup 函数；未启用 DoH 时返回 undefined。 */
export const getDohLookup = (): typeof dns.lookup | undefined =>
  endpoint ? (dohLookupImpl as unknown as typeof dns.lookup) : undefined;
