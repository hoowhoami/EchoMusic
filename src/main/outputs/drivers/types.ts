/**
 * OutputHost 与协议会话驱动共享的类型与上下文契约。
 *
 * 本文件只包含类型与接口（运行时会被完全擦除），不 import OutputHost 值，
 * 因此 drivers -> OutputHost 之间不存在运行时循环依赖。
 */
import type { CommandGate } from '../commandGate';
import type {
  OutputCapability,
  OutputInitialMedia,
  OutputTargetEntry,
  OutputTrackMeta,
} from '../../../shared/playbackOutput';
import type { MediaServer } from '../../mediaTransport/mediaServer';
import type { DlnaBackend, UpnpNativeLike } from '../../mediaTransport/dlnaAdapter';
import type { XiaomiBackend, XiaomiControlLike } from '../../mediaTransport/xiaomiAdapter';
import type { XiaomiAuthStatus, XiaomiDeliveryMode } from '../../../shared/xiaomiCast';
import type { subscribeEvent, renewEvent, unsubscribeEvent } from '../../mediaTransport/upnpClient';

export interface LocalTransport {
  multiSource?(): boolean;
  beginSourceChange(): number;
  loadFile(url: string, requestId?: number): Promise<{ seq: number; duration: number } | null>;
  pause(): Promise<void>;
  play(requestId?: number): Promise<void>;
  stop(): Promise<void>;
  seek(time: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  getState(): {
    playing?: boolean;
    paused?: boolean;
    timePos?: number;
    duration?: number;
    volume?: number;
    path?: string;
    trackSeq?: number;
  } | null;
  setAudioOutput?(deviceName: string, exclusive: boolean): Promise<void>;
  getAudioDevices?(): Promise<Array<{ name: string; description: string; isDefault?: boolean }>>;
  setAirplayTap?(port: number, enabled: boolean): Promise<void>;
  setAirplayEpoch?(epoch: number): Promise<void>;
  getAirplayTapStats?(): {
    enabled: boolean;
    epoch: number;
    queuedFrames: number;
    queuedBytes: number;
    writtenFrames: number;
    writtenBytes: number;
    overruns: number;
    writeErrors: number;
  } | null;
}

export interface AirplayDeviceInfo {
  id: string;
  name: string;
  model?: string;
  addresses?: string[];
  needsPin: boolean;
  supportsAirplay2?: boolean;
  supportsRaop?: boolean;
}

export interface AirplayStatus {
  connected: boolean;
  delaySec: number;
  format: string;
  inputBits: number;
  error?: string;
  feederReceivedFrames?: number;
  feederSentFrames?: number;
  feederSendErrors?: number;
}

/** 原生 AirPlay 发送。发现或 SETUP 成功不等于已经在送音频。 */
export interface AirplayControl {
  available: boolean;
  discoveryBackend?: () => string;
  discover(timeoutMs: number): Promise<AirplayDeviceInfo[]>;
  discoverEach?(
    timeoutMs: number,
    onDevice: (device: AirplayDeviceInfo) => void,
  ): Promise<AirplayDeviceInfo[]>;
  connect(
    id: string,
    pin?: string,
    initialVolume?: number,
  ): Promise<{ ok: boolean; error?: string; format?: string; pcmPort?: number }>;
  disconnect(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(seconds: number): Promise<number>;
  stop(): Promise<void>;
  setVolume(volume: number): Promise<void>;
  flushTrack(): Promise<number>;
  status(): AirplayStatus;
  clearRecords?(): Promise<void>;
}

export interface GenaPort {
  start(port?: number): Promise<number>;
  stop(): Promise<void>;
  callbackUrl(instance: string, token?: string): string;
  armToken(token: string): void;
  disarmToken(token: string): void;
  trackSubscription(sid: string): void;
  untrackSubscription(sid: string): void;
}

export interface HostTrackMeta extends OutputTrackMeta {
  mime?: string;
  headers?: Record<string, string>;
}

export interface OutputHostDeps {
  now?: () => number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  local: LocalTransport;
  emitPlayer?: (event: string, ...args: unknown[]) => void;
  emitOutput?: (event: { type: string; payload?: unknown }) => void;
  native?: UpnpNativeLike | null;
  airplay?: AirplayControl | null;
  xiaomi?: XiaomiControlLike | null;
  xiaomiAuthStatus?: () => XiaomiAuthStatus | null;
  xiaomiDeliveryMode?: () => XiaomiDeliveryMode;
  media?: MediaServer;
  /** 单测允许回环中转；正式环境设备访问不了 127.0.0.1。 */
  allowLoopbackRelay?: boolean;
  gena?: GenaPort | null;
  subscribe?: typeof subscribeEvent;
  renew?: typeof renewEvent;
  unsubscribe?: typeof unsubscribeEvent;
  localNetworkIdentity?: () => { addresses: string[]; macs: string[] };
  runAirplayDiagnostics?: () => void;
  schedule?: (fn: () => void, ms: number) => { cancel(): void };
}

export interface DlnaTarget {
  kind: 'dlna';
  targetId: string;
  location: string;
  displayName: string;
  server: string;
  manufacturer?: string;
  manufacturerUrl?: string;
  modelName?: string;
  modelDescription?: string;
  modelNumber?: string;
  modelUrl?: string;
  serialNumber?: string;
  udn?: string;
  upc?: string;
  presentationUrl?: string;
  st?: string;
  interface?: string;
  maxAgeSec?: number;
}

/** SSDP 已发现、但设备描述读取失败的设备。 */
export interface DlnaDescriptionFailure {
  usn: string;
  location: string;
  error: string;
}

export interface DlnaDeviceEntry {
  usn: string;
  location: string;
  server?: string;
  name?: string;
  manufacturer?: string;
  manufacturerUrl?: string;
  modelName?: string;
  modelDescription?: string;
  modelNumber?: string;
  modelUrl?: string;
  serialNumber?: string;
  udn?: string;
  upc?: string;
  presentationUrl?: string;
  st?: string;
  interface?: string;
  maxAgeSec?: number;
}

export interface AirplayTarget {
  kind: 'airplay';
  targetId: string;
  displayName: string;
  model?: string;
  addresses?: string[];
  needsPin: boolean;
  supportsAirplay2?: boolean;
  supportsRaop?: boolean;
}

export interface XiaomiTarget {
  kind: 'xiaomi';
  targetId: string;
  displayName: string;
  hardware: string;
  model: string;
  miotDid: string;
  /** 音箱物理 MAC（用于内网 ARP 匹配）。 */
  mac?: string;
}

export interface AirplayScanStats {
  found: number;
  accepted: number;
  filteredLocal: number;
}

export type RouteMode = 'local' | 'dlna' | 'airplay' | 'xiaomi';

export type RemoteBackend = DlnaBackend | XiaomiBackend;

export type CancelableTimer = { cancel(): void };

export interface DriverStatePayload {
  playing: boolean;
  paused: boolean;
  timePos: number;
  duration: number;
  volume?: number;
  speed: number;
  idle: boolean;
  path: string;
  audioDevice: string;
  trackSeq: number;
  generation: number;
}

/** 会话播放/音量字段的局部更新补丁：只写入显式传入且非 undefined 的字段。 */
export interface SessionPlaybackPatch {
  playing?: boolean;
  position?: number;
  duration?: number;
  trackSeq?: number;
  playerTrackSeq?: number;
  originalUrl?: string;
  activeToken?: string | null;
  takenOver?: boolean;
  sourceStale?: boolean;
  deviceVolume?: number | null;
  savedLocalVolume?: number | null;
  volumeGuardUntil?: number;
  offlineStreak?: number;
}

/** 新建协议会话时的初始化参数（纪元递增与公共会话标志重置统一在宿主侧完成）。 */
export interface BeginRouteSessionInput {
  mode: Exclude<RouteMode, 'local'>;
  targetId: string;
  targetName: string;
  volume: number | null;
  savedLocalVolume?: number | null;
  withMediaSession?: boolean;
  volumeGuard?: boolean;
}

/**
 * 协议会话驱动的统一生命周期与能力契约。
 * OutputHost 通过统一钩子（onShutdown/onLoseLink/onPublished 等）驱动生命周期，
 * 不再在 snapshot/publish/loseLinkBody/shutdown 中点名具体驱动类。
 */
export interface SessionProtocolDriver {
  readonly protocol: RouteMode;
  readonly scanningActive: boolean;
  readonly actualFormat: string | null;
  readonly seekCapability: OutputCapability['seek'];
  readonly relayedSupported: boolean;
  targetEntries(): OutputTargetEntry[];
  /** 目标不属于本协议驱动时返回 null；属于本驱动时执行连接并返回结果。 */
  connectTarget(
    targetId: string,
    options: { pin?: string; initialMedia?: OutputInitialMedia },
  ): Promise<{ ok: boolean; error?: string } | null>;
  pollOnce(): Promise<void>;
  stopTimers(): void;
  stopSession(): Promise<void>;
  onPublished(): void;
  onLoseLink(): Promise<void>;
  onShutdown(): void;
  /** 为指定发起协议的搜索提供空结果诊断；与自身无关时返回 null。 */
  diagnosticsOnEmptyScan(requester: RouteMode): string | null;
}

/**
 * 协议驱动访问宿主共享会话状态与路由原语的上下文端口。
 * 由 OutputHost 自身实现并在构造驱动时注入。
 * 封装约束：
 * - 所有会话状态字段均为 readonly，驱动不得直接赋值，也不能跨协议泄漏专有查询方法；
 * - 状态变更通过语义方法（beginRouteSession / applyPlaybackState / setDiagnostics 等）收口，
 *   宿主内部仍可在类内直接维护字段以兼容快照与测试读取。
 */
export interface SessionDriverContext {
  readonly deps: OutputHostDeps;
  readonly commands: CommandGate;
  readonly shuttingDown: boolean;
  readonly now: () => number;
  readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

  readonly wantsScan: boolean;
  readonly airplayActive: boolean;
  readonly mode: RouteMode;
  readonly browsing: boolean;
  readonly link: 'up' | 'lost';
  readonly targetId: string | null;
  readonly targetName: string;
  readonly playing: boolean;
  readonly position: number;
  readonly duration: number;
  readonly trackSeq: number;
  readonly playerTrackSeq: number;
  readonly deviceVolume: number | null;
  readonly savedLocalVolume: number | null;
  readonly volumeGuardUntil: number;
  readonly takenOver: boolean;
  readonly offlineStreak: number;
  readonly activeToken: string | null;
  readonly mediaSessionId: string;
  readonly routeEpoch: number;
  readonly sessionToken: number;
  readonly originalUrl: string;
  readonly diagnostics: string;
  readonly sourceStale: boolean;
  readonly trackMeta: Readonly<HostTrackMeta>;

  schedule(fn: () => void, ms: number): CancelableTimer;
  runRoute<T>(task: () => Promise<T>): Promise<T>;
  stopTimers(): void;
  stopRemote(clearUrl: boolean): Promise<void>;
  canceledConnection(): { ok: false; error: string };
  loseLink(reason: string): Promise<void>;
  pollOnce(): Promise<void>;
  statePayload(): DriverStatePayload;
  playerEventTrackSeq(fallback?: number): number;
  emitPlayer(event: string, ...args: unknown[]): void;
  emitOutput(event: { type: string; payload?: unknown }): void;
  publish(): void;

  /** 跨协议空扫描诊断（由宿主聚合各驱动的 diagnosticsOnEmptyScan 钩子）。 */
  emptyScanDiagnostics(requester: RouteMode): string;
  setDiagnostics(message: string): void;
  updateTrackMeta(patch: Partial<HostTrackMeta>): void;
  rememberVolume(targetId: string, volume: number): void;
  beginRouteSession(input: BeginRouteSessionInput): void;
  rollbackRouteToLocal(input: { deviceVolume?: number | null; diagnostics: string }): void;
  applyPlaybackState(patch: SessionPlaybackPatch): void;
  notePollFailure(): number;
  /** 将链路标记为断开（AirPlay 自管理 loseBody 时使用），返回前不触发事件广播。 */
  setLinkLost(message: string): void;
}

/**
 * 远端媒体驱动（DLNA / 小米云端投放）的公共控制契约。
 * 宿主只通过该接口下发 load/play/seek 等命令并读取 seek 能力，不再判断 backend 具体类型。
 */
export interface RemoteMediaDriver extends SessionProtocolDriver {
  readonly backend: RemoteBackend | null;
  readonly seekDisabled: boolean;
  loadBody(
    url: string,
    generation: number,
    requestId?: number,
    trackId?: number | null,
    playerTrackSeqOverride?: number | null,
    startPositionSec?: number,
  ): Promise<{ seq: number; duration: number } | null>;
  playBody(generation: number): Promise<void>;
  pauseBody(generation: number): Promise<void>;
  stopBody(generation: number): Promise<void>;
  seekBody(time: number, generation: number): Promise<void>;
  volumeBody(volume: number, generation: number): Promise<void>;
  pollOnce(): Promise<void>;
}
