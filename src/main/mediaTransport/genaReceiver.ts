/**
 * EchoMusic DLNA GENA 事件接收（design §5）。
 *
 * - 直接消费 AVTransport / RenderingControl 的 LastChange NOTIFY（UPnP-arch 事件订阅）。
 * - 只解析发送给宿主的受确订阅 SID，忽略无关事件与非法 XML。
 * - 暴露可订阅的本地 HOST:<port>/gena 入口，绑定选定网卡。
 * - 解析 LastChange 中的 TransportState / CurrentTrackDuration / AVTransportURI /
 *   Volume / Mute 等关键字段，落到单调时钟与 gate 模型（宿主消费）；解析失败不伪装成功。
 * - 对外部控制器“接管”远端 URI 的探测依赖 AVTransportURI 字段。
 *
 * 无 XML 依赖：用少而严谨的属性扫描，仅读取已知标签；结构未知假装没读到，不抛错。
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import { pickLanIpv4 } from './mediaServer';

const MAX_EVENT_BYTES = 1024 * 1024;

function localNetworkSignature(): string {
  try {
    const parts: string[] = [];
    for (const [name, ifaces] of Object.entries(os.networkInterfaces() ?? {})) {
      for (const iface of ifaces ?? []) {
        if (iface.family === 'IPv4') parts.push(`${name}:${iface.address}`);
      }
    }
    parts.sort();
    return parts.join(',');
  } catch {
    return '';
  }
}

function localIpv4Addresses(): string[] {
  try {
    const addresses = new Set<string>();
    for (const ifaces of Object.values(os.networkInterfaces() ?? {})) {
      for (const iface of ifaces ?? []) {
        if (iface.family === 'IPv4' && iface.address) addresses.add(iface.address);
      }
    }
    return [...addresses];
  } catch {
    return [];
  }
}

/**
 * EADDRNOTAVAIL 兜底：优先采用最新解析出的不同地址（由 resolveBindHost 提供）；
 * 否则与 MediaServer 同一策略复用 pickLanIpv4（私网段过滤 + 物理网卡优先），
 * 不再回退任意 VPN/虚拟网卡或 0.0.0.0 通配监听。pickLanIpv4 无可用局域网地址时返回
 * 127.0.0.1，若与 targetHost 相同则由调用方抛原始错误；若为不同回环地址，startNow
 * 会以 GENA_LOOPBACK_FALLBACK 拒绝绑定，避免设备无法回调导致事件静默丢失。
 */
function resolveFallbackBindHost(targetHost: string, freshResolvedHost: string): string {
  if (freshResolvedHost && freshResolvedHost !== targetHost) return freshResolvedHost;
  return pickLanIpv4();
}

/** 判断兜底地址是否为回环地址（局域网设备无法回调回环监听）。 */
function isLoopbackBindHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  return normalized === 'localhost' || normalized === '::1' || normalized.startsWith('127.');
}
interface SubscriptionGrant {
  sid: string;
}

export interface GenaLastChange {
  instanceId: string;
  /** 已识别的属性（键：LastChange XML 属性名） */
  fields: Record<string, string | undefined>;
  raw: string;
  receivedAt: number;
}

export interface GenaReceiverOptions {
  /** 固定绑定地址；不传时配合 resolveBindHost 动态选择局域网地址。 */
  bindHost?: string;
  /** 动态解析绑定地址（网卡切换后重选），优先级高于 bindHost。 */
  resolveBindHost?: () => string;
  /** 令牌参与回调路径，降低被无关请求撞中的概率。 */
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  now?: () => number;
  /** 事件回调：sid + LastChange 字段。 */
  onLastChange?: (sid: string, change: GenaLastChange) => void;
  /** 订阅超时/过期通知（设备侧），宿主据此转为轮询或降级。 */
  onSubscriptionTimeout?: (sid: string) => void;
}

export class GenaReceiver {
  private readonly options: Required<Pick<GenaReceiverOptions, 'now'>> &
    Pick<
      GenaReceiverOptions,
      'bindHost' | 'resolveBindHost' | 'log' | 'onLastChange' | 'onSubscriptionTimeout'
    >;
  private bindHost: string;
  /** 已触发 EADDRNOTAVAIL 的地址，回退成功后不再反复重试它导致健康监听被重启。 */
  private unavailableBindHost: string | null = null;
  /** 标记 unavailableBindHost 时的网卡地址快照；网卡变化或旧 IP 恢复后历史标记失效。 */
  private unavailableNetworkSignature: string | null = null;
  private server: http.Server | null = null;
  private boundPort = 0;
  private startFlight: Promise<number> | null = null;
  private stopFlight: Promise<void> | null = null;
  /** SID 的授权对象用于区分同名但已被替换的订阅。 */
  private activeSubscriptions = new Map<string, SubscriptionGrant>();

  constructor(options: GenaReceiverOptions) {
    this.options = { ...options, now: options.now ?? Date.now };
    this.options.log = options.log ?? (() => {});
    this.bindHost = this.resolveTargetHost();
  }

  private resolveTargetHost(): string {
    if (this.options.resolveBindHost) {
      try {
        const host = this.options.resolveBindHost();
        if (host) return host;
      } catch {
        // 地址提供者异常时退回固定配置或当前已选地址。
      }
    }
    return this.options.bindHost || '127.0.0.1';
  }

  get port(): number {
    return this.boundPort;
  }

  private armedTokens = new Map<string, SubscriptionGrant>();

  /** 在 SID 返回前允许带该 token 的首个 NOTIFY，避免订阅响应和初始事件竞争。 */
  armToken(token: string): void {
    if (token) this.armedTokens.set(token, { sid: '' });
  }

  /** 临时授权只用于 SUBSCRIBE 响应前的首个 SID，响应结束后必须撤销。 */
  disarmToken(token: string): void {
    this.armedTokens.delete(token);
  }

  /** 生成回调 URL。传入稳定 token 时，宿主可在订阅完成前 arm 它。 */
  callbackUrl(instance: string, token = this.randToken()): string {
    return `http://${this.callbackHost()}:${this.boundPort}/gena/${instance}/${encodeURIComponent(token)}`;
  }

  private callbackHost(): string {
    if (this.bindHost !== '0.0.0.0') return this.bindHost;
    // 通配监听地址不能作为设备回调主机，改用当前可用本机 IPv4/回环地址。
    const addresses = localIpv4Addresses();
    return addresses.find((address) => !address.startsWith('127.')) || addresses[0] || '127.0.0.1';
  }

  private randToken(): string {
    return randomBytes(8).toString('hex');
  }

  /** 登记宿主已成功订阅的 sid（供校验）。 */
  trackSubscription(sid: string): void {
    if (!sid || this.activeSubscriptions.has(sid)) return;
    const provisional = [...this.armedTokens.values()].find((grant) => grant.sid === sid);
    this.activeSubscriptions.set(sid, provisional ?? { sid });
    if (provisional) {
      for (const [token, grant] of this.armedTokens) {
        if (grant === provisional) this.armedTokens.delete(token);
      }
    }
  }

  untrackSubscription(sid: string): void {
    this.activeSubscriptions.delete(sid);
    for (const [token, grant] of this.armedTokens) {
      if (grant.sid === sid) this.armedTokens.delete(token);
    }
  }

  start(port = 0): Promise<number> {
    if (this.stopFlight) return this.stopFlight.then(() => this.start(port));
    if (this.startFlight) return this.startFlight;
    const flight = this.startNow(port).finally(() => {
      if (this.startFlight === flight) this.startFlight = null;
    });
    this.startFlight = flight;
    return flight;
  }

  private async startNow(port: number): Promise<number> {
    const targetHost = this.resolveTargetHost();
    if (
      this.unavailableBindHost &&
      (this.unavailableBindHost !== targetHost ||
        this.unavailableNetworkSignature !== localNetworkSignature())
    ) {
      this.unavailableBindHost = null;
      this.unavailableNetworkSignature = null;
    }
    if (
      this.server &&
      this.boundPort &&
      (this.bindHost === targetHost || this.unavailableBindHost === targetHost)
    ) {
      return this.boundPort;
    }
    // 网卡切换后原绑定地址可能已不属于本机，换绑当前地址并保留订阅授权表。
    if (this.server) await this.closeListener();

    this.bindHost = targetHost;
    try {
      return await this.listenOnce(port, targetHost);
    } catch (error) {
      // 固定 bindHost 或动态解析结果失效（EADDRNOTAVAIL）时不能原样重试同一地址：
      // 优先用最新解析出的不同地址，否则经 pickLanIpv4 重选局域网地址（不通配监听 0.0.0.0）。
      if ((error as NodeJS.ErrnoException)?.code !== 'EADDRNOTAVAIL') throw error;
      this.unavailableBindHost = targetHost;
      this.unavailableNetworkSignature = localNetworkSignature();
      let freshHost = '';
      try {
        freshHost = this.options.resolveBindHost?.() || this.options.bindHost || '';
      } catch {
        freshHost = '';
      }
      const fallbackHost = resolveFallbackBindHost(targetHost, freshHost);
      if (!fallbackHost || fallbackHost === targetHost) throw error;
      if (isLoopbackBindHost(fallbackHost)) {
        // 回环地址对局域网设备不可达：不能让 start() 假装成功导致事件订阅静默丢失，
        // 抛明确错误让上层禁用 GENA 并回退轮询；同时不产生回环监听占用。
        this.options.log?.(
          'warn',
          `GENA 绑定地址 ${targetHost} 已不可用（EADDRNOTAVAIL），且无可用局域网地址，拒绝回退到回环地址 ${fallbackHost}`,
        );
        const fallbackError = new Error(
          `GENA 无可用局域网监听地址（${targetHost} 已不可用，回退地址 ${fallbackHost} 为回环地址，设备无法回调）`,
        ) as NodeJS.ErrnoException & { cause?: unknown };
        fallbackError.code = 'GENA_LOOPBACK_FALLBACK';
        fallbackError.cause = error;
        throw fallbackError;
      }
      this.options.log?.(
        'warn',
        `GENA 绑定地址 ${targetHost} 已不可用（EADDRNOTAVAIL），改用 ${fallbackHost}`,
      );
      this.bindHost = fallbackHost;
      return await this.listenOnce(port, fallbackHost);
    }
  }

  private listenOnce(port: number, host: string): Promise<number> {
    const server = http.createServer((req, res) => {
      if ((req.method ?? '') !== 'POST' && (req.method ?? '') !== 'NOTIFY') {
        res.statusCode = 405;
        res.end();
        return;
      }
      const sid = (req.headers['sid'] as string | undefined)?.trim() ?? '';
      const token = tokenFromPath(req.url);
      const grant = this.authorize(sid, token);
      if (!grant) {
        // 忽略未知订阅，同时避免对无关请求暴露信息。
        res.statusCode = 412;
        res.end();
        return;
      }
      this.consume(req, res, sid, token, grant, server);
    });
    this.server = server;
    server.on('clientError', (_err, socket) => {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch {
        // 尽力
      }
    });
    return new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        if (this.server === server) {
          this.server = null;
          this.boundPort = 0;
        }
        server.close(() => {});
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        this.boundPort = typeof address === 'object' && address ? address.port : 0;
        resolve(this.boundPort);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen(port, host);
      } catch (error) {
        onError(error as Error);
      }
    });
  }

  stop(): Promise<void> {
    if (this.stopFlight) return this.stopFlight;
    this.activeSubscriptions.clear();
    this.armedTokens.clear();
    const flight = this.stopNow().finally(() => {
      if (this.stopFlight === flight) this.stopFlight = null;
    });
    this.stopFlight = flight;
    return flight;
  }

  private async closeListener(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundPort = 0;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async stopNow(): Promise<void> {
    await this.startFlight?.catch(() => undefined);
    this.unavailableBindHost = null;
    this.unavailableNetworkSignature = null;
    await this.closeListener();
  }

  private authorize(sid: string, token: string): SubscriptionGrant | null {
    if (!sid) return null;
    const known = this.activeSubscriptions.get(sid);
    if (known) return known;
    const provisional = this.armedTokens.get(token);
    if (!provisional || (provisional.sid && provisional.sid !== sid)) return null;
    provisional.sid = sid;
    return provisional;
  }

  private isCurrentGrant(sid: string, token: string, grant: SubscriptionGrant): boolean {
    return this.activeSubscriptions.get(sid) === grant || this.armedTokens.get(token) === grant;
  }

  private consume(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sid: string,
    token: string,
    grant: SubscriptionGrant,
    server: http.Server,
  ): void {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let rejected = false;
    const tooLarge = () => {
      rejected = true;
      chunks.length = 0;
      res.statusCode = 413;
      res.setHeader('Connection', 'close');
      res.end();
      req.resume();
    };
    if (Number(req.headers['content-length']) > MAX_EVENT_BYTES) {
      tooLarge();
      return;
    }
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      bytes += chunk.length;
      if (bytes > MAX_EVENT_BYTES) tooLarge();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected || res.destroyed) return;
      // 授权在上传期间可能被退订或替换，SID 文本相同也不是同一会话。
      if (server !== this.server || !this.isCurrentGrant(sid, token, grant)) {
        chunks.length = 0;
        res.statusCode = 412;
        res.end();
        return;
      }
      const body = Buffer.concat(chunks).toString('utf8');
      chunks.length = 0;
      res.statusCode = 200;
      res.end();
      // 仅接受本 min/core 可识别的 XML。
      const fields = parseLastChange(body);
      if (!fields) return;
      const change: GenaLastChange = {
        instanceId: fields.instanceId,
        fields: fields.values,
        raw: body,
        receivedAt: this.options.now(),
      };
      this.options.onLastChange?.(sid, change);
      // 会话结束（TransportState=STOPPED 常伴随事件流空闲），暂不在此处直接判定。
    });
    req.on('error', () => {
      try {
        res.end();
      } catch {
        // 忽略
      }
    });
  }
}

function tokenFromPath(url: string | undefined): string {
  const match = /\/gena\/[^/]+\/([^/?#]+)/.exec(url ?? '');
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** 解析 LastChange XML 中的已知属性；返回 null 视为不可识别（不伪装）。 */
export function parseLastChange(
  raw: string,
): { instanceId: string; values: Record<string, string | undefined> } | null {
  const match = /<LastChange(?=\s|>)[^>]*>([\s\S]*?)<\/LastChange>/.exec(raw);
  const payload = match ? match[1] : raw;
  const body = match && /^\s*&lt;/.test(payload) ? decodeAmp(payload) : payload;
  if (!body) return null;

  // 单实例最简单：<InstanceID val="0"> ... </InstanceID>，多层属性嵌套。
  const instanceMatch = /<InstanceID\s+val="(\d+)"[\s\S]*?>([\s\S]*?)<\/InstanceID>/.exec(body);
  const instanceId = instanceMatch ? instanceMatch[1] : '0';
  const inner = instanceMatch ? instanceMatch[2] : body;

  const knownKeys = [
    'TransportState',
    'TransportStatus',
    'PlaybackStorageMedium',
    'RecordStorageMedium',
    'CurrentPlayMode',
    'TransportPlaySpeed',
    'AVTransportURI',
    'AVTransportURIMetaData',
    'NextAVTransportURI',
    'CurrentTrackURI',
    'CurrentTrackDuration',
    'CurrentTrackMetaData',
    'TrackNumber',
    'RelativeTimePosition',
    'AbsoluteTimePosition',
    'RelativeCounterPosition',
    'AbsoluteCounterPosition',
    'Volume',
    'Mute',
  ];
  const values: Record<string, string | undefined> = {};
  let found = false;
  for (const key of knownKeys) {
    const tagMatch = new RegExp(`<${key}(?=\\s|/?>)[^>]*\\sval="([^"]*)"`).exec(inner);
    if (tagMatch) {
      values[key] = decodeAmp(tagMatch[1]);
      found = true;
    } else if (new RegExp(`<${key}(?=\\s|/?>)[^>]*>`).test(inner)) {
      values[key] = undefined;
      found = true;
    }
  }
  if (!found) return null;
  return { instanceId, values };
}

function decodeAmp(value: string): string {
  const entities: Record<string, string> = { amp: '&', quot: '"', lt: '<', gt: '>', apos: "'" };
  return value.replace(/&(amp|quot|lt|gt|apos);/g, (_, entity: string) => entities[entity]);
}
