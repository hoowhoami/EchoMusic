import dns from 'node:dns';
import https from 'node:https';
import log from './logger';
import {
  encodeDohQuery,
  NEGATIVE_CACHE_TTL_SECONDS,
  normalizeDohHost,
  parseDohResponse,
  type DohAddress,
} from './dohProtocol';

// 应用级 DoH 解析器：为 Chromium 之外的 Node 直连出口提供与 Chromium
// 一致的加密 DNS 行为。公共域名的每个请求都使用 RFC 8484 wire format，绝不回退明文 DNS；
// 只有公共 DoH 无法解析的私有/局域网名称交给系统解析。

const DOH_DEFAULT_TIMEOUT_MS = 5000;
// 多地址竞争时，当前地址超过该间隔仍没有结果，就让下一个地址提前加入
const DOH_DEFAULT_ENDPOINT_STAGGER_MS = 1000;
const DOH_MAX_RESPONSE_BYTES = 64 * 1024;
const CACHE_MIN_TTL_SECONDS = 30;
const CACHE_MAX_TTL_SECONDS = 3600;
const DOH_CACHE_MAX_ENTRIES = 512;
const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;

/**
 * 私有/局域网域名后缀；必须与原生 doh.rs 的 PRIVATE_HOSTNAME_SUFFIXES 保持一致。
 * 这类名称公共 DoH 无法解析，交给系统解析（hosts、mDNS、路由器域名、内网搜索域）。
 * 导出仅供两端一致性测试比对，业务代码请通过解析器使用。
 */
export const PRIVATE_HOSTNAME_SUFFIXES = [
  '.local',
  '.localdomain',
  '.lan',
  '.home.arpa',
  '.internal',
  '.home',
  '.corp',
  '.intranet',
  '.private',
];

/** 私有名称：不含点的单标签名，或以私有后缀结尾。 */
const isPrivateHostname = (name: string): boolean =>
  !name.includes('.') || PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => name.endsWith(suffix));

/** 使用系统解析私有名称；结果不进入 DoH 缓存，由系统自己的缓存负责。 */
const resolveWithSystem = (hostname: string): Promise<DohAddress[]> =>
  new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true }, (error, addresses) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(addresses.map((item) => ({ address: item.address, family: Number(item.family) })));
    });
  });

interface CacheEntry {
  addresses: DohAddress[];
  expiresAt: number;
  /** NXDOMAIN/NODATA 的占位缓存：命中后直接按 ENOTFOUND 处理，不再发起查询。 */
  negative: boolean;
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

let endpoints: DohEndpoint[] = [];
let endpointsKey = '';
/** 每次配置/缓存失效递增，用于丢弃切换前仍在途的查询结果。 */
let configGeneration = 0;
let httpTransport: DohHttpTransport | null = null;
let dohTimeoutMs = DOH_DEFAULT_TIMEOUT_MS;
let dohEndpointStaggerMs = DOH_DEFAULT_ENDPOINT_STAGGER_MS;
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<DohAddress[]>>();
const dohAgent = new https.Agent({ keepAlive: true, maxSockets: 6 });

/** 设置 DoH 查询的 HTTP 传输层；null 表示使用内置直连 https 实现。 */
export const setDohHttpTransport = (transport: DohHttpTransport | null): void => {
  httpTransport = transport;
};

/**
 * 流式读取 DoH 响应体，累计超过上限时立即中止读取。
 * 相比完整读入后再判断大小，异常大的响应不会先占用内存。
 */
export const readDohBodyWithLimit = async (
  response: Response,
  maxBytes = DOH_MAX_RESPONSE_BYTES,
): Promise<Buffer> => {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel(new Error('DoH 响应过大'));
      throw new Error('DoH 响应过大');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
};

/** 仅供测试注入超时时间；生产环境保持默认 5000ms。 */
export const setDohTimeoutForTesting = (timeoutMs: number): void => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('DoH 超时时间非法');
  dohTimeoutMs = timeoutMs;
};

/** 仅供测试缩短多地址交错间隔；生产环境保持默认 1000ms。 */
export const setDohEndpointStaggerForTesting = (staggerMs: number): void => {
  if (!Number.isFinite(staggerMs) || staggerMs < 0) throw new Error('DoH 交错间隔非法');
  dohEndpointStaggerMs = staggerMs;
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

/** 只保留 DoH 地址的 origin + pathname，避免自定义 URL 的 query 中可能包含的 token 落日志。 */
export const redactDohUrlForLog = (raw: string | null): string | null => {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '(invalid)';
  }
};

/** 读取缓存并按 LRU 刷新顺序；过期条目即时移除。 */
const readCacheEntry = (name: string): CacheEntry | null => {
  const entry = cache.get(name);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(name);
    return null;
  }
  // Map 以插入顺序迭代：删除后重新插入即可把最近命中的条目移到队尾。
  cache.delete(name);
  cache.set(name, entry);
  return entry;
};

/** 写入缓存并淘汰最久未使用的条目，避免长期运行后无限增长。 */
const writeCacheEntry = (name: string, entry: CacheEntry): void => {
  cache.delete(name);
  cache.set(name, entry);
  while (cache.size > DOH_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

/**
 * 设置当前 DoH 地址列表；空数组表示关闭自定义 DoH（跟随系统）。
 * 列表按顺序作为回退链，单个地址非法时跳过；切换时清空解析缓存。
 */
export const setDohResolverConfig = (urls: string | string[] | null): void => {
  configGeneration += 1;
  inflight.clear();
  const candidates = urls == null ? [] : Array.isArray(urls) ? urls : [urls];
  const nextEndpoints: DohEndpoint[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      log.warn('[DoH] Ignoring invalid resolver URL', { host: redactDohUrlForLog(raw) });
      continue;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      log.warn('[DoH] Ignoring non-HTTPS resolver URL', { host: redactDohUrlForLog(raw) });
      continue;
    }
    const key = parsed.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    nextEndpoints.push({ url: parsed });
  }
  const nextKey = nextEndpoints.map((item) => item.url.toString()).join('\0');
  if (nextKey !== endpointsKey) {
    endpoints = nextEndpoints;
    endpointsKey = nextKey;
    cache.clear();
    if (nextEndpoints.length > 0) {
      log.info('[DoH] Resolver configured', {
        hosts: nextEndpoints.map((item) => redactDohUrlForLog(item.url.toString())),
      });
    }
  }
};

export const getDohResolverUrls = (): string[] =>
  endpoints.map((endpoint) => endpoint.url.toString());

/** 当前是否启用了 DoH；关闭或跟随系统时为 false，此时域名解析全部交给系统。 */
export const isDohEnabled = (): boolean => endpoints.length > 0;

/** 兼容旧调用：返回首个 DoH 地址；完整回退列表请使用 getDohResolverUrls。 */
export const getDohResolverUrl = (): string | null => getDohResolverUrls()[0] ?? null;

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
  expected: { id: number; name: string; type: number },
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
            resolve(parseDohResponse(Buffer.concat(chunks), expected));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });

interface DohQueryOptions {
  /** 本次查询的超时时间；多地址竞争时取共享截止时间的剩余部分。 */
  timeoutMs: number;
  /** 多地址竞争中已有地址率先得出结论时，用于取消本次查询。 */
  signal?: AbortSignal;
}

const queryDohOnce = async (
  endpointUrl: URL,
  name: string,
  type: number,
  { timeoutMs, signal }: DohQueryOptions,
): Promise<ReturnType<typeof parseDohResponse>> => {
  const body = encodeDohQuery(name, type);
  const expected = { id: body.readUInt16BE(0), name, type };
  const controller = new AbortController();
  const cancelForExternalSignal = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', cancelForExternalSignal);
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const requestPromise = httpTransport
    ? (async () => {
        const response = await httpTransport(endpointUrl, body, controller.signal);
        if (response.status !== 200) {
          throw new Error(`DoH 服务器返回 HTTP ${response.status}`);
        }
        if (response.body.length > DOH_MAX_RESPONSE_BYTES) {
          throw new Error('DoH 响应过大');
        }
        return parseDohResponse(response.body, expected);
      })()
    : queryDohOverHttps(endpointUrl, body, controller.signal, expected);
  // 用 Promise.race 实现真正的总超时：即使注入的传输层忽略 AbortSignal，
  // 查询也会在截止时间失败，避免连接卡死拖住整个解析流程。
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const error = new Error('DoH 查询超时');
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([requestPromise, timeoutPromise]);
  } catch (error) {
    if (timedOut) throw new Error('DoH 查询超时');
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', cancelForExternalSignal);
  }
};

/**
 * 多地址以竞争方式查询：首个地址立即发起，它失败后下一个地址立即加入；
 * 它迟迟没有结果时，后续地址按固定间隔提前加入。任一地址成功即返回，其余在途查询被取消。
 * 所有地址共用同一个截止时间，因此总耗时不超过单次超时，不会随地址数量成倍增加。
 */
const queryDoh = (name: string, type: number): Promise<ReturnType<typeof parseDohResponse>> =>
  new Promise((resolve, reject) => {
    if (endpoints.length === 0) {
      reject(new Error('DoH 未配置'));
      return;
    }
    const controller = new AbortController();
    const deadline = Date.now() + dohTimeoutMs;
    let nextIndex = 0;
    // 尚未结束的查询数；成功、失败与被取消都算结束
    let inflightCount = 0;
    let firstError: { index: number; error: unknown } | null = null;
    let staggerTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(staggerTimer);
      // 已有结论，取消其余仍在途的查询，避免它们继续占用连接
      controller.abort();
      settle();
    };
    const onFailed = (index: number, error: unknown) => {
      if (settled) return;
      // 全部失败时报告地址顺序最靠前的错误，与逐个回退时的行为一致
      if (!firstError || index < firstError.index) firstError = { index, error };
      inflightCount -= 1;
      if (inflightCount === 0 && nextIndex >= endpoints.length) {
        finish(() => reject(firstError?.error ?? new Error('DoH 查询失败')));
        return;
      }
      // 当前地址已失败：下一个地址立即加入，不再等待交错间隔
      startNext();
    };
    const startNext = () => {
      if (nextIndex >= endpoints.length) return;
      clearTimeout(staggerTimer);
      const index = nextIndex;
      nextIndex += 1;
      inflightCount += 1;
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) {
        onFailed(index, new Error('DoH 查询超时'));
        return;
      }
      queryDohOnce(endpoints[index].url, name, type, {
        timeoutMs,
        signal: controller.signal,
      }).then(
        (value) => finish(() => resolve(value)),
        (error) => onFailed(index, error),
      );
      // 当前地址迟迟没有结果时，让下一个地址提前加入竞争
      if (nextIndex < endpoints.length) {
        staggerTimer = setTimeout(startNext, dohEndpointStaggerMs);
      }
    };
    startNext();
  });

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
  if (isPrivateHostname(name)) return resolveWithSystem(name);
  if (endpoints.length === 0) throw createLookupError('ENOTFOUND', hostname, 'DoH 未启用');
  const cached = readCacheEntry(name);
  if (cached) {
    if (cached.negative) throw createLookupError('ENOTFOUND', hostname);
    return cached.addresses;
  }
  const generation = configGeneration;
  const inflightKey = `${generation}\0${name}`;
  const pending = inflight.get(inflightKey);
  if (pending) return pending;

  const task = (async () => {
    const results = await Promise.allSettled([
      queryDoh(name, DNS_TYPE_A),
      queryDoh(name, DNS_TYPE_AAAA),
    ]);
    // 配置在查询期间变化时，旧 provider 的结果（包括负缓存）都不得生效。
    if (generation !== configGeneration) {
      throw createLookupError('EAI_AGAIN', hostname, 'DoH 配置已变更，请重试');
    }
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
      // NXDOMAIN/NODATA：写入短 TTL 负缓存，重复查询不再请求 DoH。
      writeCacheEntry(name, {
        addresses: [],
        expiresAt: Date.now() + NEGATIVE_CACHE_TTL_SECONDS * 1000,
        negative: true,
      });
      throw createLookupError('ENOTFOUND', hostname);
    }
    const ttl = Math.min(
      CACHE_MAX_TTL_SECONDS,
      Math.max(CACHE_MIN_TTL_SECONDS, Number.isFinite(ttlSeconds) ? ttlSeconds : 300),
    );
    writeCacheEntry(name, { addresses, expiresAt: Date.now() + ttl * 1000, negative: false });
    return addresses;
  })().finally(() => {
    inflight.delete(inflightKey);
  });
  inflight.set(inflightKey, task);
  return task;
};

/** 启动时探测当前 DoH 配置是否可用；不修改配置、不降级。 */
export const checkDohConnectivity = async (): Promise<{ ok: boolean; error?: string }> => {
  if (endpoints.length === 0) return { ok: true };
  try {
    const answer = await queryDoh('www.kugou.com', DNS_TYPE_A);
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
  endpoints.length > 0 ? (dohLookupImpl as unknown as typeof dns.lookup) : undefined;
