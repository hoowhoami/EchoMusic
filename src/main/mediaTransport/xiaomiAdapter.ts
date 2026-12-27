/**
 * 小米音箱云端投放适配器（remote-media 语义，对齐 DlnaBackend 接口）。
 *
 * 复刻 XiaoaiCast-Pro / songloft-plugin-miot 的核心经验：
 * - 音频由音箱自己去拉 URL：默认经宿主 `MediaServer` 的局域网 HTTP 中转下发给音箱，
 *   中转支持 Range / Content-Length / 请求头透传，避免音箱直连 CDN 的 TLS/防盗链/重定向问题。
 * - 音箱不支持对 URL 直接 seek：seek 时按「秒数 / 曲长 × 总字节数」估算源字节偏移，
 *   在中转上登记一个 `startOffset` 虚拟起点的新 URL 重推；对音箱而言这是一条从 0 开始的新流，
 *   因此位置换算要加回 `streamOffsetSec`（与 songloft 的流内偏移模型一致）。
 * - 播放确认：下发 URL 后若音箱明确报「已停止」且超过宽限期，自动补发播放（最多 3 次），
 *   补发间隔重新计时，防止连续重试刷屏。
 * - 暂停核验：由原生层负责 pause → 回读 → 必要时升级 stop；硬停后恢复播放需按原位置重推 URL。
 * - 曲末：以可信音箱位置为锚点 + 本机时钟补间；连续停止（贴近曲尾）、位置回绕或时钟到达曲长
 *   判定自然结束；触发时先下发并发 pause+stop（防部分固件同 URL 循环重播），再发出 playback-ended。
 */

import fs from 'node:fs';
import type { EventEmitter } from 'node:events';
import type {
  OutputCapability,
  OutputSessionSnapshot,
  OutputTrackMeta,
} from '../../shared/playbackOutput';
import {
  computeByteOffsetForSeek,
  isM3u8Url,
  chooseXiaomiDeliveryMode,
  type XiaomiDeliveryMode,
  type XiaomiDeviceInfo,
} from '../../shared/xiaomiCast';
import { decideMediaDelivery, type RelaySource } from './delivery';
import type { MediaServer } from './mediaServer';
import {
  advanceGate,
  classifyRemoteStop,
  detectRemoteLoopRestart,
  shouldEmitPlaybackEnded,
  type EpochGate,
  type StopClassification,
} from '../outputs/sessionLogic';

export interface XiaomiPlayStatusSample {
  /** 0=停止，1=播放中，2=暂停，-1=未知。 */
  status: number;
  volume?: number | null;
  positionSec: number;
  durationSec: number;
  positionReported: boolean;
}

/** 宿主小米云控制桥（由 xiaomiRuntime 包装原生模块后注入，便于单测 mock）。 */
export interface XiaomiControlLike {
  available: boolean;
  listDevices(): Promise<XiaomiDeviceInfo[]>;
  playUrl(
    deviceId: string,
    url: string,
    options?: { hardware?: string },
  ): Promise<{ ok: boolean; method?: string; error?: string }>;
  pause(
    deviceId: string,
  ): Promise<{ ok: boolean; outcome: 'paused' | 'stopped'; positionSec?: number }>;
  resume(deviceId: string): Promise<void>;
  stop(deviceId: string): Promise<void>;
  stopFast(deviceId: string): Promise<void>;
  setVolume(deviceId: string, volume: number): Promise<void>;
  getPlayStatus(deviceId: string): Promise<XiaomiPlayStatusSample>;
  getLanArpEntries?(): Array<{ ip: string; mac: string }>;
}

export interface XiaomiBackendDeps {
  targetId: string;
  hardware?: string;
  displayName: string;
  routeEpoch: number;
  trackGeneration: number;
  control: XiaomiControlLike;
  media: MediaServer;
  mediaSessionId: string;
  bus: EventEmitter;
  now?: () => number;
  allowLoopbackRelay?: boolean;
  onActiveTokenChange?: (token: string | null) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  getDeliveryMode?: () => XiaomiDeliveryMode;
  /** 检测当前目标音箱是否在本机局域网内（auto 投递模式先查内网再决定中转/直链）。 */
  isSpeakerOnLan?: () => Promise<boolean>;
  onPlaybackError?: (message: string) => void;
}

const CONFIRM_GRACE_MS = 5_000;
const REISSUE_MAX = 3;
const SPEAKER_POS_TTL_MS = 15_000;
const POS_MISS_MAX = 3;
const STOP_STREAK_MAX = 2;
const END_GRACE_SEC = 0.6;

export class XiaomiBackend {
  readonly protocol = 'xiaomi' as const;
  readonly semantics = 'remote-media' as const;

  private readonly deps: XiaomiBackendDeps;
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
    relayed: true,
  };

  private trackMeta: OutputTrackMeta & { mime?: string; headers?: Record<string, string> } = {};
  private mime = 'audio/mpeg';
  private durationSec: number | null = null;
  private deviceDurationSec: number | null = null;
  private source: RelaySource | null = null;
  private sourceUrl = '';
  private contentLength: number | null = null;
  private deliveryUrl = '';
  private activeRelayToken: string | null = null;
  private volume: number | null = null;

  private lastKnownState = 'STOPPED';
  private intentPlaying = false;
  private streamOffsetSec = 0;
  private basePositionSec = 0;
  private playStartedAt = 0;
  private lastStateCommandAt = 0;
  private speakerPos = 0;
  private speakerPosAt = 0;
  private speakerPosTrusted = false;
  private posMissStreak = 0;
  private lastStreamPosSec: number | null = null;
  private lastKnownPositionSec = 0;
  private positionUpdatedAt = 0;
  private lastLoadedAt = 0;
  private lastSeekAt = 0;

  private confirmPending = false;
  private confirmRetries = 0;
  private stoppedStreak = 0;
  private endingHandled = false;
  private pausedHardStop = false;
  private pendingStartPositionSec = 0;
  private currentDeliveryKind: 'direct' | 'relay' = 'relay';
  private pendingCommand: 'play' | 'pause' | 'seek' | 'next' | 'stop' | 'none' = 'none';
  private commandSeq = 0;
  private lastClassification: StopClassification = { kind: 'user-stop', proceed: false };
  private readonly backgroundTasks = new Set<Promise<void>>();

  constructor(deps: XiaomiBackendDeps) {
    this.deps = deps;
    this.bus = deps.bus;
    this.now = deps.now ?? (() => Date.now());
    this.gate = { routeEpoch: deps.routeEpoch, trackGeneration: deps.trackGeneration };
  }

  get activeToken(): string | null {
    return this.activeRelayToken;
  }

  private get deviceId(): string {
    return this.deps.targetId;
  }

  /** 下次 load 直接从指定曲内秒数对应的字节偏移起播（交接/断点恢复单次下发）。 */
  prepareStartPosition(positionSec: number): void {
    this.pendingStartPositionSec = Number.isFinite(positionSec) ? Math.max(0, positionSec) : 0;
  }

  private consumeStartPosition(): number {
    const value = this.pendingStartPositionSec;
    this.pendingStartPositionSec = 0;
    return value;
  }

  get seekCapability(): OutputCapability['seek'] {
    return this.currentCapabilities.seek;
  }

  /** 当前实际投递方式：供宿主展示动态诊断文案（公网直链 vs 局域网中转）。 */
  get deliveryKind(): 'direct' | 'relay' {
    return this.currentDeliveryKind;
  }

  private clearActiveProxyToken(): void {
    const previous = this.activeRelayToken;
    this.activeRelayToken = null;
    this.deps.onActiveTokenChange?.(null);
    if (previous) this.deps.media.revokeToken(previous);
  }

  beginSourceChange(): number {
    return this.gate.routeEpoch;
  }

  async setTrackMeta(meta: OutputTrackMeta): Promise<void> {
    this.trackMeta = { ...meta };
    if (meta.durationMs != null && Number.isFinite(meta.durationMs) && meta.durationMs > 0) {
      this.durationSec = meta.durationMs / 1000;
    }
  }

  setSourceHint(hint: { mime?: string | null; relayed?: boolean }): void {
    if (hint.mime?.trim()) this.mime = hint.mime.trim();
  }

  async load(url: string): Promise<{ seq: number; duration: number } | null> {
    return this.loadAt(url, 0);
  }

  async loadMkv(url: string): Promise<{ seq: number; duration: number } | null> {
    return this.loadAt(url, 0);
  }

  private async loadAt(
    url: string,
    offsetSec: number,
  ): Promise<{ seq: number; duration: number } | null> {
    this.gate = advanceGate(this.gate, true);
    const seq = this.commandSeq + 1;
    this.commandSeq = seq;
    this.pendingCommand = 'play';
    try {
      const plan = decideMediaDelivery({
        url,
        headers: this.trackMeta.headers,
        mime: this.trackMeta.mime ?? undefined,
      });
      if (!plan.ok) throw new Error(plan.reason);
      const source: RelaySource =
        plan.mode === 'relay' ? plan.source : { kind: 'http', url: plan.url };
      this.source = source;
      this.sourceUrl = url;
      this.mime = plan.mime || this.mime;
      this.contentLength = null;
      if (plan.mode === 'direct' && this.trackMeta.mime) this.mime = this.trackMeta.mime;

      const deliveryMode = this.deps.getDeliveryMode?.() ?? 'auto';
      // auto 且音源可直投时先检测音箱是否在本机内网：内网优先局域网中转，不在内网才转公网直链。
      // 本地文件/回环/鉴权头源本来就只能走中转，无需为它们发组播探测。
      const canDirect =
        chooseXiaomiDeliveryMode({
          url,
          headers: this.trackMeta.headers,
          mode: deliveryMode,
        }).kind === 'direct';
      let speakerOnLan: boolean | undefined;
      if (deliveryMode === 'auto' && canDirect && this.deps.isSpeakerOnLan) {
        try {
          speakerOnLan = await this.deps.isSpeakerOnLan();
        } catch {
          speakerOnLan = false;
        }
        if (seq !== this.commandSeq) return null;
      }
      const choice = chooseXiaomiDeliveryMode({
        url,
        headers: this.trackMeta.headers,
        mode: deliveryMode,
        speakerOnLan,
      });
      this.currentDeliveryKind = choice.kind;
      this.currentCapabilities = {
        ...this.currentCapabilities,
        relayed: choice.kind === 'relay',
        seek: choice.kind === 'direct' ? 'none' : 'by-time',
      };

      // 在入口统一消费起始位置：公网直链无法按偏移起播，也不能让它残留到下一首中转曲目串扰。
      const pendingStartPositionSec = this.consumeStartPosition();
      let deliveryUrl = '';
      let appliedOffsetSec = 0;
      if (choice.kind === 'direct') {
        // 公网直链：音箱直接从互联网拉原始 URL，局域网与异地（非局域网）均可到达。
        this.clearActiveProxyToken();
        deliveryUrl = choice.url!;
        this.deliveryUrl = deliveryUrl;
        this.streamOffsetSec = 0;
      } else {
        const requestedOffsetSec = Math.max(0, offsetSec > 0 ? offsetSec : pendingStartPositionSec);
        deliveryUrl = await this.registerProxyUrl(requestedOffsetSec);
        appliedOffsetSec = this.streamOffsetSec;
      }
      await this.pushUrl(deliveryUrl);
      this.deps.log?.(
        'info',
        `小米音箱下发音源(${choice.kind === 'direct' ? '公网直链' : '局域网中转'}，${choice.reason}): url=${choice.kind === 'direct' ? redactUrlForLog(deliveryUrl) : deliveryUrl} mime=${this.mime} length=${this.contentLength ?? '-'} startOffsetSec=${this.streamOffsetSec.toFixed(2)}`,
      );
      this.basePositionSec = appliedOffsetSec;
      this.lastKnownPositionSec = appliedOffsetSec;
      this.positionUpdatedAt = this.now();
      this.lastLoadedAt = this.now();
      this.lastSeekAt = appliedOffsetSec > 0 ? this.now() : 0;
      this.playStartedAt = this.now();
      this.lastStateCommandAt = this.now();
      this.speakerPos = appliedOffsetSec;
      this.speakerPosAt = 0;
      this.speakerPosTrusted = false;
      this.posMissStreak = 0;
      this.lastStreamPosSec = null;
      this.confirmPending = true;
      this.confirmRetries = 0;
      this.stoppedStreak = 0;
      this.endingHandled = false;
      this.pausedHardStop = false;
      this.intentPlaying = true;
      this.lastKnownState = 'PLAYING';
      this.lastClassification = { kind: 'user-stop', proceed: false };
      return { seq: this.gate.trackGeneration, duration: this.durationSec ?? 0 };
    } finally {
      if (this.commandSeq === seq) this.pendingCommand = 'none';
    }
  }

  private async ensureContentLength(): Promise<void> {
    if (this.contentLength != null && this.contentLength > 0) return;
    if (!this.source) return;
    if (this.source.kind === 'file') {
      try {
        const stat = await fs.promises.stat(this.source.path);
        if (stat.size > 0) this.contentLength = stat.size;
      } catch {
        // stat 失败时保持未知长度，后续 seek 会给出明确提示。
      }
      return;
    }
    const probed = await this.deps.media.probeHttpResource(this.source);
    if (probed.length != null && probed.length > 0) this.contentLength = probed.length;
    // 上游常返回 application/octet-stream：绝不能覆盖按扩展名识别出的 audio/* 类型。
    if (
      !this.trackMeta.mime &&
      probed.mime?.startsWith('audio/') &&
      !probed.mime.toLowerCase().includes('octet-stream')
    ) {
      this.mime = probed.mime;
    }
  }

  private async registerProxyUrl(streamOffsetSec: number): Promise<string> {
    if (!this.source) throw new Error('音箱尚未设置音源');
    const media = this.deps.media;
    // 每次都先确认中转监听在当前网卡地址上（网卡切换时自动换绑），再校验回环门禁。
    await media.start(0);
    if (!this.deps.allowLoopbackRelay && media.host === '127.0.0.1') {
      throw new Error('没有可用的局域网地址，无法把音源中转给音箱');
    }

    let startOffset = 0;
    if (streamOffsetSec > 0.5) {
      if (isM3u8Url(this.sourceUrl, this.mime)) {
        throw new Error('播放列表/直播流不支持字节偏移跳转');
      }
      await this.ensureContentLength();
      const computed = computeByteOffsetForSeek(
        streamOffsetSec,
        this.durationSec ?? this.deviceDurationSec,
        this.contentLength,
      );
      if (!computed) throw new Error('无法估算音源字节位置，暂不支持拖动进度');
      startOffset = computed.offsetBytes;
    } else {
      streamOffsetSec = 0;
    }

    const registered = media.registerResource(
      {
        source: this.source,
        mime: this.mime || null,
        length: this.contentLength,
        startOffset,
        sessionId: this.deps.mediaSessionId,
        title: this.trackMeta.title,
        artist: this.trackMeta.artist,
        album: this.trackMeta.album,
      },
      this.deps.mediaSessionId,
    );
    if (!registered) throw new Error('媒体中转没有启动');

    // 先注册新 token，成功后再撤销旧 token，避免失败时把可恢复的旧流也杀掉。
    const previous = this.activeRelayToken;
    this.activeRelayToken = registered.token;
    this.deliveryUrl = registered.url;
    this.streamOffsetSec = streamOffsetSec;
    this.deps.onActiveTokenChange?.(this.activeRelayToken);
    if (previous && previous !== registered.token) {
      media.revokeToken(previous);
    }
    return registered.url;
  }

  private async pushUrl(url: string): Promise<void> {
    const result = await this.deps.control.playUrl(this.deviceId, url, {
      hardware: this.deps.hardware,
    });
    if (!result.ok) {
      this.deps.log?.('error', `小米音箱拒绝播放指令: ${result.error || '未知原因'}`);
      throw new Error(result.error || '音箱拒绝播放该音频地址');
    }
  }

  async switchSource(
    url: string,
    trackId?: number | null,
  ): Promise<[number, number, number] | null> {
    const position = this.currentPositionSec();
    const wasPlaying = this.intentPlaying;
    // 局域网中转模式直接通过 load 单次推带偏移流，避免先 0 起播再 seek 重推两次；
    // 直链模式不能 seek，prepare 的位置也会由 loadAt 入口消费而不残留。
    if (position > 0.5) this.prepareStartPosition(position);
    const loaded = trackId == null ? await this.load(url) : await this.loadMkv(url);
    if (!loaded) return null;
    if (
      position > 0 &&
      this.currentDeliveryKind === 'relay' &&
      this.seekCapability !== 'none' &&
      Math.abs(this.streamOffsetSec - position) > 1
    ) {
      await this.seek(position);
    }
    if (wasPlaying && !this.intentPlaying) await this.play();
    return [position, loaded.duration, loaded.seq];
  }

  async play(): Promise<void> {
    const seq = ++this.commandSeq;
    this.pendingCommand = 'play';
    try {
      const position = this.currentPositionSec();
      let resumePosition = position;
      if (this.pausedHardStop) {
        if (this.currentDeliveryKind === 'direct') {
          // 公网直链没有局域网字节偏移入口：硬停恢复重推原始公网 URL（从流头重拉，异地也可用）。
          await this.pushUrl(this.deliveryUrl);
          this.streamOffsetSec = 0;
          this.confirmPending = true;
          this.confirmRetries = 0;
          resumePosition = 0;
        } else {
          // 硬停后设备媒体上下文已丢失，从原位置字节偏移重推 URL 实现原位续播。
          await this.replayFromPosition(position, true);
        }
      } else {
        if (this.lastKnownState === 'PLAYING') return;
        await this.deps.control.resume(this.deviceId);
      }
      if (seq !== this.commandSeq) return;
      this.basePositionSec = resumePosition;
      this.playStartedAt = this.now();
      this.lastStateCommandAt = this.now();
      this.pausedHardStop = false;
      this.intentPlaying = true;
      this.lastKnownState = 'PLAYING';
      this.lastStreamPosSec = null;
      if (this.lastClassification.kind === 'eof') {
        this.lastClassification = { kind: 'user-stop', proceed: false };
      }
    } finally {
      if (this.commandSeq === seq) this.pendingCommand = 'none';
    }
  }

  async pause(): Promise<void> {
    const position = this.currentPositionSec();
    const seq = ++this.commandSeq;
    this.pendingCommand = 'pause';
    try {
      const result = await this.deps.control.pause(this.deviceId);
      if (seq !== this.commandSeq) return;
      this.basePositionSec = position;
      this.lastKnownPositionSec = position;
      this.positionUpdatedAt = this.now();
      this.lastStateCommandAt = this.now();
      this.pausedHardStop = result.outcome !== 'paused';
      this.intentPlaying = false;
      this.confirmPending = false;
      this.lastKnownState = 'PAUSED_PLAYBACK';
      this.lastStreamPosSec = null;
    } finally {
      if (this.commandSeq === seq) this.pendingCommand = 'none';
    }
  }

  async stop(): Promise<void> {
    const seq = ++this.commandSeq;
    this.pendingCommand = 'stop';
    try {
      await this.deps.control.stop(this.deviceId);
    } catch {
      // 本地停止必须幂等完成；远端离线时不阻塞切回本机或切换设备。
    } finally {
      if (this.commandSeq === seq) this.pendingCommand = 'none';
    }
    this.basePositionSec = 0;
    this.lastKnownPositionSec = 0;
    this.playStartedAt = this.now();
    this.lastStateCommandAt = this.now();
    this.confirmPending = false;
    this.pausedHardStop = false;
    this.intentPlaying = false;
    this.lastKnownState = 'STOPPED';
    this.lastStreamPosSec = null;
    this.lastClassification = { kind: 'user-stop', proceed: false };
  }

  /**
   * 从 `positionSec` 重推偏移流并立即起播（seek 或硬停恢复共用）。
   * 不改 routeEpoch / trackGeneration，保持播放器当前 trackSeq。
   */
  private async replayFromPosition(positionSec: number, forceResumeIntent: boolean): Promise<void> {
    if (this.source == null) throw new Error('设备尚未加载音源');
    const wasPlaying = forceResumeIntent || this.intentPlaying;
    const deliveryUrl = await this.registerProxyUrl(positionSec);
    await this.pushUrl(deliveryUrl);
    this.basePositionSec = positionSec;
    this.lastKnownPositionSec = positionSec;
    this.positionUpdatedAt = this.now();
    this.playStartedAt = this.now();
    this.lastStateCommandAt = this.now();
    this.lastSeekAt = this.now();
    this.speakerPos = positionSec;
    this.speakerPosAt = 0;
    this.speakerPosTrusted = false;
    this.posMissStreak = 0;
    this.lastStreamPosSec = null;
    this.stoppedStreak = 0;
    this.endingHandled = false;
    this.confirmRetries = 0;
    this.confirmPending = true;
    this.pausedHardStop = false;

    if (!wasPlaying) {
      // 暂停态 seek：音箱收到新 URL 会自动起播，需要立即把它按回暂停。
      const result = await this.deps.control.pause(this.deviceId);
      this.confirmPending = false;
      this.pausedHardStop = result.outcome !== 'paused';
      this.lastKnownState = 'PAUSED_PLAYBACK';
      this.intentPlaying = false;
    } else {
      this.lastKnownState = 'PLAYING';
      this.intentPlaying = true;
    }
  }

  async seek(timeSec: number): Promise<void> {
    if (!this.source) throw new Error('音箱尚未加载音源');
    if (this.currentDeliveryKind === 'direct') {
      throw new Error('公网直链模式不支持字节偏移跳转，请在更多选项切换为「局域网中转」');
    }
    const duration = this.durationSec ?? this.deviceDurationSec;
    if (duration == null || duration <= 0) {
      throw new Error('当前曲目时长未知，无法按时间跳转');
    }
    const target = Math.max(0, Math.min(timeSec, Math.max(0, duration - 0.2)));
    const seq = ++this.commandSeq;
    this.pendingCommand = 'seek';
    try {
      await this.replayFromPosition(target, false);
    } finally {
      if (this.commandSeq === seq) this.pendingCommand = 'none';
    }
  }

  async setVolume(volume: number): Promise<void> {
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    await this.deps.control.setVolume(this.deviceId, clamped);
    this.volume = clamped;
  }

  async getState(): Promise<OutputSessionSnapshot> {
    const state: OutputSessionSnapshot['state'] =
      this.lastKnownState === 'PLAYING'
        ? 'playing'
        : this.lastKnownState === 'PAUSED_PLAYBACK'
          ? 'paused'
          : this.lastKnownState === 'STOPPED'
            ? 'stopped'
            : 'unknown';
    return {
      sessionId: `xiaomi:${this.gate.routeEpoch}`,
      routeEpoch: this.gate.routeEpoch,
      trackGeneration: this.gate.trackGeneration,
      protocol: 'xiaomi',
      targetId: this.deviceId,
      displayName: this.deps.displayName,
      state,
      positionSec: this.currentPositionSec(),
      observedAt: this.positionUpdatedAt || this.now(),
      clockAccuracy: 'approximate',
      durationSec: this.durationSec,
      actualFormat: null,
      volume: this.volume,
      capabilities: { ...this.currentCapabilities },
    };
  }

  async isBusy(): Promise<boolean> {
    return this.lastKnownState !== 'STOPPED';
  }

  currentPositionSec(): number {
    const now = this.now();
    let pos = this.basePositionSec;
    if (this.lastKnownState === 'PLAYING') {
      const fresh =
        this.speakerPosTrusted &&
        this.speakerPosAt > 0 &&
        now - this.speakerPosAt >= 0 &&
        now - this.speakerPosAt <= SPEAKER_POS_TTL_MS;
      pos = fresh
        ? this.speakerPos + (now - this.speakerPosAt) / 1000
        : this.basePositionSec + (this.playStartedAt > 0 ? (now - this.playStartedAt) / 1000 : 0);
    }
    if (this.durationSec != null && this.durationSec > 0) pos = Math.min(pos, this.durationSec);
    return Math.max(0, pos);
  }

  /** 轮询喂入音箱状态（每 2 秒一次）；纯状态推进同步完成，后台补发异步跟踪。 */
  observeStatus(sample: XiaomiPlayStatusSample): void {
    const now = this.now();
    if (sample.volume != null && Number.isFinite(sample.volume)) this.volume = sample.volume;
    if (
      sample.durationSec != null &&
      Number.isFinite(sample.durationSec) &&
      sample.durationSec > 0
    ) {
      this.deviceDurationSec = sample.durationSec;
    }

    // 1) 播放确认：只在音箱明确报「已停止」时补发，避免把缓冲中误判失败。
    if (this.lastKnownState === 'PLAYING' && this.confirmPending) {
      if (sample.status === 1) {
        this.confirmPending = false;
        this.confirmRetries = 0;
      } else if (sample.status === 0 && now - this.playStartedAt > CONFIRM_GRACE_MS) {
        if (this.confirmRetries < REISSUE_MAX && this.deliveryUrl) {
          this.confirmRetries += 1;
          // 每次补发后重置宽限起点，给音箱完整的一次拉流缓冲时间。
          this.playStartedAt = now;
          const seq = this.commandSeq;
          const url = this.deliveryUrl;
          this.deps.log?.(
            'warn',
            `小米音箱下发后未进入播放，补发第 ${this.confirmRetries} 次播放指令`,
          );
          this.trackBackground(
            this.deps.control
              .playUrl(this.deviceId, url, {
                hardware: this.deps.hardware,
              })
              .then(() => undefined)
              .catch(() => undefined),
            seq,
          );
          return;
        }
        // 多次补发仍未起播：判定投送失败，停在原地而不是伪造播放。
        this.confirmPending = false;
        this.lastKnownState = 'STOPPED';
        this.intentPlaying = false;
        this.basePositionSec = 0;
        this.lastKnownPositionSec = 0;
        this.lastClassification = { kind: 'user-stop', proceed: false };
        this.deps.log?.('error', '小米音箱多次补发后仍未进入播放，本次投送判定失败');
        this.deps.onPlaybackError?.(
          '音箱未能开始播放该音源，可在「更多选项」切换「公网直链」或「局域网中转」重试',
        );
        return;
      }
    }

    if (this.lastKnownState !== 'PLAYING') {
      // 7) 外部恢复播放（音箱按键/语音/其他控制端从暂停恢复）：音箱回报播放中(status=1)时同步回播放态。
      // 与外部暂停对称加保护：本机播控指令刚下发的 2 秒保护窗内、指令在途、起播确认中或已触发 EOF 收尾时不抢状态，
      // 避免暂停交接后云端短暂滞后回报 status=1 把 UI 误翻回播放。
      if (
        sample.status === 1 &&
        this.pendingCommand === 'none' &&
        !this.confirmPending &&
        !this.endingHandled &&
        now - this.lastStateCommandAt > 2_000
      ) {
        const streamPos = Number.isFinite(sample.positionSec) ? Math.max(0, sample.positionSec) : 0;
        const resumePosition =
          sample.positionReported && streamPos > 0.5
            ? this.streamOffsetSec + streamPos
            : this.currentPositionSec();
        if (this.durationSec == null || resumePosition < this.durationSec - END_GRACE_SEC) {
          this.basePositionSec = resumePosition;
          this.lastKnownPositionSec = resumePosition;
          this.positionUpdatedAt = now;
          this.playStartedAt = now;
          this.speakerPos = resumePosition;
          this.speakerPosAt = now;
          this.speakerPosTrusted = sample.positionReported && streamPos > 0.5;
          this.posMissStreak = 0;
          this.stoppedStreak = 0;
          this.lastStreamPosSec = sample.positionReported ? streamPos : null;
          this.lastKnownState = 'PLAYING';
          this.intentPlaying = true;
          this.pausedHardStop = false;
          if (this.lastClassification.kind === 'eof') {
            this.lastClassification = { kind: 'user-stop', proceed: false };
          }
          this.deps.log?.(
            'info',
            `小米音箱外部恢复播放：同步为播放状态，位置 ${resumePosition.toFixed(1)}s`,
          );
          return;
        }
      }
      this.lastStreamPosSec = null;
      this.lastKnownPositionSec = this.currentPositionSec();
      this.positionUpdatedAt = now;
      return;
    }

    // 2) 进度锚点：可信位置作为锚点、两帧之间用本机时钟补间；恒报 0 的流退回墙钟估算。
    const streamPos = Number.isFinite(sample.positionSec) ? Math.max(0, sample.positionSec) : 0;
    if (sample.status === 1) {
      if (sample.positionReported && streamPos > 0.5) {
        this.speakerPos = this.streamOffsetSec + streamPos;
        this.speakerPosAt = now;
        this.speakerPosTrusted = true;
        this.posMissStreak = 0;
      } else {
        this.posMissStreak += 1;
        if (this.posMissStreak >= POS_MISS_MAX && this.speakerPosTrusted) {
          this.speakerPosTrusted = false;
        }
      }
    }

    // 3) 位置回绕检测（仅使用可信上报的流内位置；seek/load 保护期由 sessionLogic 把关）。
    const streamDuration =
      this.durationSec != null && this.durationSec > 0
        ? Math.max(0, this.durationSec - this.streamOffsetSec)
        : null;
    if (sample.status === 1 && this.pendingCommand === 'none') {
      const prevStreamPos = this.lastStreamPosSec;
      const restarted = detectRemoteLoopRestart({
        durationSec: streamDuration,
        previousPositionSec: prevStreamPos,
        positionSec: sample.positionReported ? streamPos : null,
        msSinceLoad: now - this.lastLoadedAt,
        msSinceSeek: this.lastSeekAt > 0 ? now - this.lastSeekAt : Number.POSITIVE_INFINITY,
        pendingCommand: this.pendingCommand,
      });
      this.lastStreamPosSec = sample.positionReported ? streamPos : null;
      if (restarted) {
        this.triggerEnd();
        return;
      }
    } else {
      this.lastStreamPosSec = null;
    }

    // 4) 连续两次已停止：贴近曲尾判 EOF，中间停住视为外部停止而不推进队列。
    if (sample.status === 0 && this.pendingCommand === 'none' && now - this.playStartedAt > 8_000) {
      this.stoppedStreak += 1;
      if (this.stoppedStreak >= STOP_STREAK_MAX) {
        const pos = this.currentPositionSec();
        const next = classifyRemoteStop({
          currentUri: this.deliveryUrl,
          eventUri: null,
          durationSec: this.durationSec,
          positionSec: pos,
          reportedState: 'STOPPED',
          pendingCommand: 'none',
          sessionEpoch: this.gate.routeEpoch,
          activeEpoch: this.gate.routeEpoch,
          trackGeneration: this.gate.trackGeneration,
          activeGeneration: this.gate.trackGeneration,
          ceassedLastPoll: true,
          nearEnd:
            this.durationSec != null && this.durationSec > 0 && pos >= this.durationSec - 2.5,
        });
        if (shouldEmitPlaybackEnded(this.lastClassification, next) && next.kind === 'eof') {
          this.triggerEnd();
          return;
        }
        this.lastClassification = next;
        // 外部停止需同步当前进度基线，避免再次点播放时从旧锚点/0 位置跳起。
        this.basePositionSec = pos;
        this.lastKnownPositionSec = pos;
        this.positionUpdatedAt = now;
        this.speakerPos = pos;
        this.speakerPosAt = 0;
        this.speakerPosTrusted = false;
        this.lastStreamPosSec = null;
        this.lastKnownState = 'STOPPED';
        this.intentPlaying = false;
        this.confirmPending = false;
      }
    } else {
      this.stoppedStreak = 0;
    }

    // 5) 外部暂停（音箱面板/其他控制端）：非过渡窗口内把本地状态同步为暂停。
    if (
      sample.status === 2 &&
      !this.confirmPending &&
      now - this.lastStateCommandAt > 2_000 &&
      (this.durationSec == null || this.currentPositionSec() < this.durationSec - END_GRACE_SEC)
    ) {
      this.basePositionSec = this.currentPositionSec();
      this.lastKnownState = 'PAUSED_PLAYBACK';
      this.intentPlaying = false;
      this.lastStreamPosSec = null;
      this.lastKnownPositionSec = this.basePositionSec;
      this.positionUpdatedAt = now;
      return;
    }

    // 6) 时钟/锚点推进到曲末：覆盖不报 STOPPED 或曲末报暂停(2)的固件。
    // 切歌/seek 指令在途时不做墙钟曲末判定，避免旧时长与在途锚点残留误触发 EOF。
    if (
      this.pendingCommand === 'none' &&
      this.durationSec != null &&
      this.durationSec > 0 &&
      this.currentPositionSec() >= this.durationSec - END_GRACE_SEC
    ) {
      this.triggerEnd();
      return;
    }

    this.lastKnownPositionSec = this.currentPositionSec();
    this.positionUpdatedAt = now;
  }

  private triggerEnd(): void {
    if (this.endingHandled) return;
    this.endingHandled = true;
    this.confirmPending = false;
    this.stoppedStreak = 0;
    this.lastKnownState = 'STOPPED';
    this.intentPlaying = false;
    this.lastStreamPosSec = null;
    if (this.durationSec != null && this.durationSec > 0) {
      this.basePositionSec = this.durationSec;
      this.lastKnownPositionSec = this.durationSec;
    }
    const next: StopClassification = { kind: 'eof', proceed: true };
    const shouldEmit = shouldEmitPlaybackEnded(this.lastClassification, next);
    this.lastClassification = next;

    // 先并发下发 pause+stop（打断 L05B 等固件的同 URL 重播），再通知宿主 EOF 切歌。
    // 下一条音源的播放指令需要经过渲染层解析与 IPC，必然排在这条 stop 之后进入设备队列。
    try {
      void Promise.resolve(this.deps.control.stopFast(this.deviceId)).catch(() => undefined);
    } catch {
      // 忽略离线异常，EOF 事件照常推进。
    }
    if (shouldEmit) {
      this.bus.emit('playback-ended', {
        targetId: this.deviceId,
        trackGeneration: this.gate.trackGeneration,
        routeEpoch: this.gate.routeEpoch,
      });
    }
  }

  private trackBackground(task: Promise<void>, seq: number): void {
    const tracked = task.finally(() => {
      this.backgroundTasks.delete(tracked);
      void seq;
    });
    this.backgroundTasks.add(tracked);
  }

  /** 单测用于等待后台补发任务收尾。 */
  async flushBackground(): Promise<void> {
    while (this.backgroundTasks.size > 0) {
      await Promise.all([...this.backgroundTasks]);
    }
  }
}

/** 日志脱敏：只保留 scheme://host/path，不输出带签名 token 的 query。 */
function redactUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return rawUrl.split('?')[0] || rawUrl;
  }
}
