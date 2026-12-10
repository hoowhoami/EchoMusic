import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { domainToASCII } from 'node:url';
import log from './logger';
import { encodeDohQuery, parseDohResponse, type DohAddress } from './dohProtocol';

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

let endpoint: DohEndpoint | null = null;
let endpointKey = '';
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<DohAddress[]>>();
const dohAgent = new https.Agent({ keepAlive: true, maxSockets: 6 });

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

/** 设置当前 DoH 地址；null 表示关闭自定义 DoH（跟随系统）。切换时清空解析缓存。 */
export const setDohResolverConfig = (url: string | null): void => {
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
    log.warn('[DoH] Ignoring invalid resolver URL', { url });
    return;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    log.warn('[DoH] Ignoring non-HTTPS resolver URL', { url });
    return;
  }
  const nextKey = parsed.toString();
  if (nextKey !== endpointKey) {
    endpoint = { url: parsed };
    endpointKey = nextKey;
    cache.clear();
    log.info('[DoH] Resolver configured', { url: nextKey });
  }
};

export const getDohResolverUrl = (): string | null => endpoint?.url.toString() ?? null;

/** 清空 Node 侧 DoH 地址缓存（系统唤醒或网络切换后调用）。 */
export const clearDohResolverCache = (): void => {
  cache.clear();
};

const queryDoh = (
  endpointUrl: URL,
  name: string,
  type: number,
): Promise<ReturnType<typeof parseDohResponse>> =>
  new Promise((resolve, reject) => {
    let body: Buffer;
    try {
      body = encodeDohQuery(name, type);
    } catch (error) {
      reject(error);
      return;
    }
    const request = https.request(
      {
        protocol: 'https:',
        hostname: endpointUrl.hostname,
        port: endpointUrl.port || 443,
        path: `${endpointUrl.pathname || '/'}${endpointUrl.search}`,
        method: 'POST',
        agent: dohAgent,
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
    request.setTimeout(DOH_TIMEOUT_MS, () => {
      request.destroy(new Error('DoH 查询超时'));
    });
    request.on('error', reject);
    request.end(body);
  });

const normalizeHost = (hostname: string): string =>
  domainToASCII(
    String(hostname ?? '')
      .trim()
      .replace(/\.$/, ''),
  ).toLowerCase();

const resolveHostWithDoh = async (hostname: string): Promise<DohAddress[]> => {
  const name = normalizeHost(hostname);
  if (!name) throw createLookupError('EINVAL', hostname, 'DNS 域名为空');
  const literalFamily = net.isIP(name);
  if (literalFamily) return [{ address: name, family: literalFamily }];
  if (name === 'localhost' || name.endsWith('.localhost')) {
    return [
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ];
  }
  const cached = cache.get(name);
  if (cached && cached.expiresAt > Date.now()) return cached.addresses;
  const pending = inflight.get(name);
  if (pending) return pending;

  const task = (async () => {
    if (!endpoint) throw createLookupError('ENOTFOUND', hostname, 'DoH 未启用');
    const results = await Promise.allSettled([
      queryDoh(endpoint.url, name, DNS_TYPE_A),
      queryDoh(endpoint.url, name, DNS_TYPE_AAAA),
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
    const ttl = Math.min(
      CACHE_MAX_TTL_SECONDS,
      Math.max(CACHE_MIN_TTL_SECONDS, Number.isFinite(ttlSeconds) ? ttlSeconds : 300),
    );
    cache.set(name, { addresses, expiresAt: Date.now() + ttl * 1000 });
    return addresses;
  })().finally(() => {
    inflight.delete(name);
  });
  inflight.set(name, task);
  return task;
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
