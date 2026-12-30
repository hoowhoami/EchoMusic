/**
 * dlnaAdapter.ts —— 宿主 DLNA 远程媒体后端（design §5"宿主统一输出会话 + 内部协议适配器"）。
 *
 * 契约（实现本文件导出的 OutputBackendLike 后端接口，测试注入 mock，不依赖 .node）：
 * - 把宿主输出命令翻译成 AVTransport / RenderingControl SOAP action（经 echo-upnp
 *   原生 loadDevice / action / clearDeviceCache）；
 * - 以 didlLite.buildDidlLite 生成 CurrentURIMetaData，复用输出会话门（sessionLogic 的
 *   EpochGate + advanceGate + acceptsEvent）过滤旧纪元事件；
 * - LastChange（genaReceiver.parseLastChange）驱动的只是"上报分类"，命令面完全走 SOAP action；
 * - 命令失败走 sessionLogic.degradeCapability 降级，不改变会话门（routeEpoch/trackGeneration）。
 *
 * 本文件不触碰插件 API；renderer 的 player:* 契约不变。
 */
import { EventEmitter } from 'events';
import {
  type OutputBackendSemantics,
  type OutputCapability,
  type OutputProtocol,
  type OutputSessionSnapshot,
  type OutputTrackMeta,
} from '../../shared/playbackOutput';
import {
  REMOTE_EOF_TAIL_MARGIN_SEC,
  acceptsEvent,
  advanceGate,
  classifyRemoteStop,
  degradeCapability,
  detectRemoteLoopRestart,
  sameUpnpUri,
  shouldEmitPlaybackEnded,
  type CommandResult,
  type EpochGate,
  type RemoteStopContext,
  type StopClassification,
} from '../outputs/sessionLogic';
import { buildDidlLite, formatUpnpDuration } from './didlLite';
import { parseLastChange } from './genaReceiver';

/** echo-upnp 原生桥接面（测试注入 mock，不依赖 .node）。 */
export interface UpnpNativeLike {
  loadDevice(descriptionUrl: string): Promise<UpnpDeviceSnapshot>;
  action(
    descriptionUrl: string,
    serviceId: string,
    actionName: string,
    args: Record<string, string>,
  ): Promise<Record<string, string>>;
  clearDeviceCache(): Promise<void>;
}

export interface UpnpServiceEndpoint {
  serviceId: string;
  serviceType: string;
  controlUrl: string;
  eventSubUrl: string;
}

export interface UpnpDeviceSnapshot {
  descriptionUrl: string;
  deviceType: string;
  friendlyName: string;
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
  services: UpnpServiceEndpoint[];
}

export interface DlnaAdapterDeps {
  descriptionUrl: string;
  targetId: string;
  displayName: string;
  routeEpoch: number;
  trackGeneration: number;
  native: UpnpNativeLike;
  bus: EventEmitter;
  now?: () => number;
  /** 设备描述里的 serviceId。缺省保持旧的服务类型 URN，供既有单测使用。 */
  avTransportServiceId?: string;
  renderingControlServiceId?: string;
}

export interface DlnaCommand {
  instanceId?: string;
  speed?: string;
  unit?: string;
  target?: string;
  channel?: string;
  desiredVolume?: number;
  currentUri?: string;
  currentUriMetaData?: string;
}

export const AV_TRANSPORT_SERVICE = 'urn:schemas-upnp-org:service:AVTransport:1';
export const RENDERING_CONTROL_SERVICE = 'urn:schemas-upnp-org:service:RenderingControl:1';

const STOPPED_STATES = new Set(['STOPPED', 'NO_MEDIA_PRESENT', 'IDLE']);

/** 指令（load / play / pause / seek）下发后的观测保护窗：覆盖设备 TRANSITIONING 与缓冲切换抖动。 */
export const DLNA_COMMAND_WINDOW_MS = 2_500;

/** 观测来源：轮询（poll）是状态分类主依据；GENA 推送（event）不作接管与回绕采样依据。 */
export type TransportObserveSource = 'poll' | 'event';

export { formatUpnpDuration } from './didlLite';

function parseUpnpDuration(value: string | undefined): number | null {
  const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value ?? '');
  if (!match) return null;
  const [hours, minutes, seconds] = match.slice(1).map(Number);
  return minutes < 60 && seconds < 60 ? hours * 3600 + minutes * 60 + seconds : null;
}

/** 输出媒体后端的最小控制契约（原 sessionManager 中的类型，随未接线会话模型移除下沉到适配器）。 */
export interface OutputBackendLike {
  readonly protocol: OutputProtocol;
  readonly semantics: OutputBackendSemantics;
  beginSourceChange(): number;
  load(url: string, requestId?: number): Promise<{ seq: number; duration: number } | null>;
  loadMkv(
    url: string,
    trackId: number,
    requestId?: number,
  ): Promise<{ seq: number; duration: number } | null>;
  switchSource(url: string, trackId?: number | null): Promise<[number, number, number] | null>;
  play(requestId?: number): Promise<void>;
  pause(): Promise<void>;
  stop(): Promise<void>;
  seek(time: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  getState(): unknown;
  isBusy(): Promise<boolean>;
  setTrackMeta?(meta: OutputTrackMeta): Promise<void>;
}

export class DlnaBackend implements OutputBackendLike {
  readonly protocol = 'dlna' as const;
  readonly semantics = 'remote-media' as const;
  private readonly deps: DlnaAdapterDeps;
  private readonly bus: EventEmitter;
  private readonly now: () => number;
  private gate: EpochGate;
  private currentCapabilities: OutputCapability = {
    pause: true,
    seek: 'by-time',
    volume: true,
    mute: false,
    rate: false,
    position: 'approximate',
    nextUri: false,
    gapless: false,
    dsp: false,
    spectrum: false,
  };
  private currentUri = '';
  private durationSec: number | null = null;
  private volume: number | null = null;
  private trackMeta: OutputTrackMeta = {};
  private pendingCommand: RemoteStopContext['pendingCommand'] = 'none';
  private lastKnownState = 'STOPPED';
  private lastKnownPositionSec = 0;
  private positionUpdatedAt = 0;
  private lastLoadedAt = 0;
  private lastSeekAt = 0;
  private lastCommandAt = 0;
  private seenPlaying = false;
  private endedLatched = false;
  private lastPlayingPositionSec: number | null = null;
  private lastClassification: StopClassification = {
    kind: 'user-stop',
    proceed: false,
  };
  private readonly avTransportId: string;
  private readonly renderingId: string;
  private sourceMime = 'audio/*';

  constructor(deps: DlnaAdapterDeps) {
    this.deps = deps;
    this.bus = deps.bus;
    this.now = deps.now ?? (() => Date.now());
    this.gate = { routeEpoch: deps.routeEpoch, trackGeneration: deps.trackGeneration };
    this.avTransportId = deps.avTransportServiceId || AV_TRANSPORT_SERVICE;
    this.renderingId = deps.renderingControlServiceId || RENDERING_CONTROL_SERVICE;
  }

  /** 宿主在 load 前声明探测到的 MIME。不改变音源内容。 */
  setSourceHint(hint: { mime?: string | null; relayed?: boolean }): void {
    if (hint.mime?.trim()) this.sourceMime = hint.mime.trim();
    if (hint.relayed != null)
      this.currentCapabilities = { ...this.currentCapabilities, relayed: hint.relayed };
  }

  private didlFor(url: string, title?: string): string {
    return buildDidlLite({
      title: this.trackMeta.title || title || url,
      artist: this.trackMeta.artist,
      album: this.trackMeta.album,
      coverUrl: this.trackMeta.artwork,
      url,
      mime: this.sourceMime,
      durationSec: this.trackMeta.durationMs != null ? this.trackMeta.durationMs / 1000 : undefined,
    });
  }

  beginSourceChange(): number {
    return this.gate.routeEpoch;
  }

  async load(url: string): Promise<{ seq: number; duration: number } | null> {
    const meta = this.didlFor(url);
    await this.soap(this.avTransportId, 'SetAVTransportURI', {
      InstanceID: '0',
      CurrentURI: url,
      CurrentURIMetaData: meta,
    });
    await this.setNormalPlayMode();
    this.gate = advanceGate(this.gate, true);
    this.recordLoadedSource(url);
    return { seq: this.gate.trackGeneration, duration: this.durationSec ?? 0 };
  }

  async loadMkv(url: string, trackId: number): Promise<{ seq: number; duration: number } | null> {
    const meta = this.didlFor(url, `track-${trackId}`);
    await this.soap(this.avTransportId, 'SetAVTransportURI', {
      InstanceID: '0',
      CurrentURI: url,
      CurrentURIMetaData: meta,
    });
    await this.setNormalPlayMode();
    this.gate = advanceGate(this.gate, true);
    this.recordLoadedSource(url);
    return { seq: this.gate.trackGeneration, duration: this.durationSec ?? 0 };
  }

  private async setNormalPlayMode(): Promise<void> {
    try {
      await this.soap(this.avTransportId, 'SetPlayMode', {
        InstanceID: '0',
        NewPlayMode: 'NORMAL',
      });
    } catch {
      // SetPlayMode 是可选能力；失败不应阻断投放。
    }
  }

  private recordLoadedSource(url: string): void {
    this.currentUri = url;
    this.durationSec = this.trackMeta.durationMs != null ? this.trackMeta.durationMs / 1000 : null;
    this.lastKnownPositionSec = 0;
    this.positionUpdatedAt = this.now();
    this.lastLoadedAt = this.now();
    this.lastCommandAt = this.now();
    this.lastSeekAt = 0;
    this.lastPlayingPositionSec = null;
    this.lastKnownState = 'STOPPED';
    this.pendingCommand = 'none';
    this.seenPlaying = false;
    this.endedLatched = false;
    this.lastClassification = { kind: 'user-stop', proceed: false };
  }

  /** 是否处于指令下发后的观测保护窗口内（供驱动抑制过渡态覆盖播放标志）。 */
  isInCommandWindow(): boolean {
    return this.lastCommandAt > 0 && this.now() - this.lastCommandAt < DLNA_COMMAND_WINDOW_MS;
  }

  private emitPlaybackEnded(): void {
    this.endedLatched = true;
    this.lastClassification = { kind: 'eof', proceed: true };
    this.bus.emit('playback-ended', {
      targetId: this.deps.targetId,
      trackGeneration: this.gate.trackGeneration,
      routeEpoch: this.gate.routeEpoch,
    });
  }

  async setTrackMeta(meta: OutputTrackMeta): Promise<void> {
    this.trackMeta = { ...meta };
  }

  async switchSource(
    url: string,
    trackId?: number | null,
  ): Promise<[number, number, number] | null> {
    const position = this.lastKnownPositionSec;
    const wasPlaying = this.lastKnownState === 'PLAYING';
    const loaded = trackId == null ? await this.load(url) : await this.loadMkv(url, trackId);
    if (!loaded) return null;
    if (position > 0) await this.seek(position);
    if (wasPlaying) await this.play();
    return [position, loaded.duration, loaded.seq];
  }

  async play(): Promise<void> {
    this.lastCommandAt = this.now();
    await this.soap(this.avTransportId, 'Play', { InstanceID: '0', Speed: '1' });
    this.pendingCommand = 'none';
    this.lastKnownState = 'PLAYING';
    this.lastPlayingPositionSec = null;
    this.seenPlaying = true;
    // 重新下发 Play（含 EOF 后恢复或外部接管后用户手动重播）时重置结束闩锁与分类基准。
    this.endedLatched = false;
    this.lastClassification = { kind: 'user-stop', proceed: false };
  }

  async pause(): Promise<void> {
    this.lastCommandAt = this.now();
    await this.soap(this.avTransportId, 'Pause', { InstanceID: '0' });
    this.lastKnownState = 'PAUSED_PLAYBACK';
  }

  async stop(): Promise<void> {
    this.pendingCommand = 'stop';
    try {
      await this.soap(this.avTransportId, 'Stop', { InstanceID: '0' });
    } catch (error) {
      this.pendingCommand = 'none';
      throw error;
    }
    this.lastKnownState = 'STOPPED';
    this.lastKnownPositionSec = 0;
    this.seenPlaying = false;
    this.endedLatched = false;
  }

  async seek(timeSec: number): Promise<void> {
    this.lastCommandAt = this.now();
    this.lastSeekAt = this.now();
    this.lastPlayingPositionSec = null;
    await this.soap(this.avTransportId, 'Seek', {
      InstanceID: '0',
      Unit: 'REL_TIME',
      Target: formatUpnpDuration(timeSec) ?? '00:00:00',
    });
    this.lastKnownPositionSec = timeSec;
  }

  async setVolume(volume: number): Promise<void> {
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    await this.soap(this.renderingId, 'SetVolume', {
      InstanceID: '0',
      Channel: 'Master',
      DesiredVolume: String(clamped),
    });
    this.volume = clamped;
  }

  async getState(): Promise<OutputSessionSnapshot> {
    const state: OutputSessionSnapshot['state'] =
      this.lastKnownState === 'PLAYING'
        ? 'playing'
        : this.lastKnownState === 'PAUSED_PLAYBACK'
          ? 'paused'
          : STOPPED_STATES.has(this.lastKnownState)
            ? 'stopped'
            : 'unknown';
    return {
      sessionId: `${this.protocol}:${this.gate.routeEpoch}`,
      routeEpoch: this.gate.routeEpoch,
      trackGeneration: this.gate.trackGeneration,
      protocol: this.protocol,
      targetId: this.deps.targetId,
      displayName: this.deps.displayName,
      state,
      positionSec: this.lastKnownPositionSec,
      observedAt: this.positionUpdatedAt,
      clockAccuracy: this.positionUpdatedAt > 0 ? 'approximate' : 'unknown',
      durationSec: this.durationSec,
      actualFormat: null,
      volume: this.volume,
      capabilities: { ...this.currentCapabilities },
    };
  }

  async isBusy(): Promise<boolean> {
    return this.lastKnownState !== 'STOPPED';
  }

  /** LastChange 上报：只做事件分类与纪元过滤，不在此重放命令。 */
  private async soap(
    serviceId: string,
    actionName: string,
    args: Record<string, string>,
  ): Promise<Record<string, string>> {
    try {
      return await this.deps.native.action(this.deps.descriptionUrl, serviceId, actionName, args);
    } catch (e) {
      const rejectedAction: CommandResult['rejectedAction'] =
        actionName === 'Pause'
          ? 'pause'
          : actionName === 'Seek'
            ? 'seek'
            : actionName === 'SetVolume'
              ? 'volume'
              : undefined;
      this.currentCapabilities = degradeCapability(this.currentCapabilities, {
        ok: false,
        rejectedAction,
      });
      throw e;
    }
  }

  /**
   * 轮询或 GENA 共用的观测入口。
   * - 指令保护窗内不判 EOF/接管；用户 Stop 或刚装载未见 PLAYING 时不判 EOF。
   * - STOPPED 位置被设备清零时，若上一次有效位置贴近曲尾则保留该位置判自然结束（对齐 Next reset 语义）。
   * - GENA（source = event）不触发 taken-over 与回绕检测；回绕只比较相邻轮询样本，避免推送乱序污染样本。
   */
  observeTransport(
    update: {
      transportState?: string;
      positionSec?: number | null;
      durationSec?: number | null;
      trackUri?: string | null;
    },
    eventGate: EpochGate = this.gate,
    source: TransportObserveSource = 'poll',
  ): void {
    if (!acceptsEvent(this.gate, eventGate)) return;
    // 设备在切歌/停止边界可能上报 00:00:00 时长，不能覆盖已知的真实时长。
    if (
      update.durationSec != null &&
      Number.isFinite(update.durationSec) &&
      update.durationSec > 0
    ) {
      this.durationSec = update.durationSec;
    }
    const state = update.transportState;
    const positionSec =
      update.positionSec != null && Number.isFinite(update.positionSec) ? update.positionSec : null;
    const stoppedResetPosition =
      state != null &&
      STOPPED_STATES.has(state) &&
      positionSec === 0 &&
      this.durationSec != null &&
      this.durationSec > 0 &&
      this.lastKnownPositionSec >= this.durationSec - REMOTE_EOF_TAIL_MARGIN_SEC;
    if (positionSec !== null && !stoppedResetPosition) {
      this.lastKnownPositionSec = positionSec;
      this.positionUpdatedAt = this.now();
    }
    if (!state) return;
    const prev = this.lastClassification;
    if (!STOPPED_STATES.has(state)) {
      this.lastKnownState = state;
      if (state === 'PLAYING') {
        this.seenPlaying = true;
        if (source === 'poll') {
          const restarted =
            this.lastPlayingPositionSec !== null &&
            detectRemoteLoopRestart({
              durationSec: this.durationSec,
              previousPositionSec: this.lastPlayingPositionSec,
              positionSec,
              msSinceLoad: this.now() - this.lastLoadedAt,
              msSinceSeek:
                this.lastSeekAt > 0 ? this.now() - this.lastSeekAt : Number.POSITIVE_INFINITY,
              pendingCommand: this.pendingCommand,
            });
          if (positionSec !== null) {
            this.lastPlayingPositionSec = positionSec;
          }
          if (restarted && !this.endedLatched) {
            this.emitPlaybackEnded();
          }
        }
      } else {
        // 暂停/过渡等非连续播放状态后重新积累位置样本，避免跨状态比较误判回绕。
        this.lastPlayingPositionSec = null;
      }
      return;
    }
    this.lastPlayingPositionSec = null;
    this.lastKnownState = state;
    const next = classifyRemoteStop({
      currentUri: this.currentUri,
      eventUri: update.trackUri ?? null,
      durationSec: this.durationSec,
      positionSec: this.lastKnownPositionSec,
      reportedState: state,
      pendingCommand: this.pendingCommand,
      commandWindowActive: this.isInCommandWindow(),
      seenPlaying: this.seenPlaying,
      sessionEpoch: eventGate.routeEpoch,
      activeEpoch: this.gate.routeEpoch,
      trackGeneration: eventGate.trackGeneration,
      activeGeneration: this.gate.trackGeneration,
      ceassedLastPoll: true,
      nearEnd: false,
    });
    if (this.pendingCommand !== 'none') this.pendingCommand = 'none';
    // GENA 的 CurrentTrackURI 在切歌/停止边界可能是设备内部 URI 或旧值：
    // 推送侧 URI 不一致只跳过本次分类，不发 taken-over，也不污染后续轮询的分类基准。
    if (next.kind === 'other-controller' && source !== 'poll') return;
    if (next.kind === 'other-controller' && prev.kind !== 'other-controller') {
      this.bus.emit('taken-over', { targetId: this.deps.targetId });
    }
    if (shouldEmitPlaybackEnded(prev, next) && !this.endedLatched) {
      this.emitPlaybackEnded();
    } else {
      this.lastClassification = next;
    }
  }

  /** LastChange 上报：更新进度展示并做受保护的分类，不在此重放命令。 */
  handleLastChange(payload: string, eventGate: EpochGate = this.gate): void {
    const parsed = parseLastChange(payload);
    if (!parsed) return;
    const avUri = parsed.values.AVTransportURI || undefined;
    const trackUri = parsed.values.CurrentTrackURI || undefined;
    // SetAVTransportURI 对应的是 AVTransportURI；若其中一个与当前下发 URI 匹配则优先采用，
    // 都不匹配时优先 AVTransportURI（CurrentTrackURI 可能是渲染器内部队列 URI）。
    let uri: string | null = avUri ?? trackUri ?? null;
    if (this.currentUri) {
      if (avUri && sameUpnpUri(avUri, this.currentUri)) uri = avUri;
      else if (trackUri && sameUpnpUri(trackUri, this.currentUri)) uri = trackUri;
    }
    this.observeTransport(
      {
        transportState: parsed.values.TransportState,
        positionSec: parseUpnpDuration(parsed.values.RelativeTimePosition),
        durationSec: parseUpnpDuration(parsed.values.CurrentTrackDuration),
        trackUri: uri,
      },
      eventGate,
      'event',
    );
  }
}
