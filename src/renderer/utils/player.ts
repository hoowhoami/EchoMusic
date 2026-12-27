import { normalizeAudioLaneCandidateUrls, type AudioLaneOptions } from '../../shared/audio';
import logger from './logger';
import type { AudioEffectPlaybackOptions } from '../../shared/audio';
import type { PlayerErrorPayload } from '../../shared/playerError';
import type {
  PlayerAudioGraphParameterPatch,
  PlayerAudioGraphPlanPatch,
  PlayerAudioGraphSnapshot,
} from '../../shared/playerAudioGraph';
import {
  calculateNormalizationGainDb,
  DEFAULT_REFERENCE_LUFS,
  type TrackLoudness,
} from '../../shared/loudness';
export type { TrackLoudness } from '../../shared/loudness';
import { DEFAULT_PLAYER_VOLUME, matchesPendingSeekTarget } from '../../shared/playback';
import type { PlaybackSource } from '@/stores/player/types';
import type { TrackTransitionPlaybackInfo } from '../../shared/trackTransition';
import type { MediaCapabilitiesInfo } from '../../shared/mediaCapabilities';
import type { EmbeddedTrackMetadata } from '../../shared/embeddedMetadata';

export interface PlayerEngineEvents {
  timeUpdate?: (currentTime: number, payload?: PlayerPlaybackContext) => void;
  seeked?: (currentTime: number) => void;
  seekStateChange?: (payload: PlayerSeekStatePayload) => void;
  playbackRestart?: (payload?: { time?: number; reason?: string }) => void;
  durationChange?: (duration: number) => void;
  /** 新文件加载完成（player file-loaded），用于切歌后放行进度回报 */
  fileLoaded?: (
    payload?: {
      path?: string;
      seq?: number;
      startTime?: number;
      transition?: TrackTransitionPlaybackInfo;
      capabilities?: MediaCapabilitiesInfo;
    } & PlayerPlaybackContext,
  ) => void;
  ended?: (payload?: PlayerPlaybackContext) => void;
  play?: (payload?: PlayerPlaybackContext & { time?: number }) => void;
  pause?: (payload?: PlayerPlaybackContext & { time?: number }) => void;
  error?: (event: Event) => void;
  /** Native 播放引擎检测到播放卡死，携带卡死时的播放位置（秒） */
  stalled?: (position: number) => void;
  coreStateChange?: (payload: PlayerCoreStatePayload) => void;
  aoStateChange?: (payload: PlayerAoStatePayload) => void;
  packetCacheStats?: (payload?: PlayerPacketCacheStats) => void;
  audioOutputStats?: (payload?: PlayerAudioOutputStats) => void;
  audioGraphChange?: (payload: PlayerAudioGraphSnapshot | null) => void;
}

export type { PlayerAudioGraphSnapshot };

export interface PlayerPlaybackContext {
  trackSeq?: number;
  generation?: number;
  /** Unix epoch milliseconds at the main-process playback event source. */
  sampledAt?: number;
}

export interface PlayerSeekStatePayload extends PlayerPlaybackContext {
  active: boolean;
  time?: number;
}

export interface PlayerPacketCacheStats {
  forwardBytes: number;
  backBytes: number;
  totalBytes: number;
  forwardSecs?: number;
  seekableRanges: Array<{ startSecs: number; endSecs: number }>;
  eof: boolean;
  pendingSeek: boolean;
  hasError: boolean;
}

export interface PlayerAudioOutputStats {
  backend: string;
  sampleRate: number;
  engineSampleRate: number;
  channels: number;
  format: string;
  bufferMode: string;
  bufferFrames: number;
  bufferSecs: number;
  requestedBufferSecs?: number;
  deviceBufferSecs?: number;
  softwareBufferSecs?: number;
  aoBufferTargetSecs?: number;
  aoBufferCapacitySecs?: number;
  aoRequestFrames?: number;
  delaySecs: number;
  underruns: number;
}

export interface PlayerCoreStatePayload extends PlayerPlaybackContext {
  state?: string;
  reason?: string;
}

export interface PlayerAoStatePayload extends PlayerPlaybackContext {
  paused?: boolean;
  reason?: string;
  bufferingState?: number;
  bufferedSecs?: number;
  targetSecs?: number;
}

export interface MediaSessionMeta {
  title: string;
  artist: string;
  album?: string;
  artwork?: Array<{ src: string; sizes: string; type: string }>;
  /** 歌曲时长，单位毫秒（用于原生媒体控制） */
  durationMs?: number;
}

export interface MediaSessionState {
  isPlaying: boolean;
  duration: number;
  currentTime: number;
  playbackRate: number;
}

export interface MediaSessionSkipIntervals {
  forwardOffset: number;
  backwardOffset: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const NORMALIZATION_GAIN_EPSILON = 0.0005;

const isPlayerErrorPayload = (error: unknown): error is PlayerErrorPayload => {
  if (!error || typeof error !== 'object') return false;
  const payload = error as Partial<PlayerErrorPayload>;
  return typeof payload.message === 'string';
};

export const normalizePlayerErrorPayload = (error: unknown): PlayerErrorPayload => {
  if (isPlayerErrorPayload(error)) return error;

  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error || 'player error');
  const normalized = message.toLowerCase();

  if (
    normalized.includes('no audio output device available') ||
    normalized.includes('failed to get default wasapi output device') ||
    normalized.includes('requested device is no longer available') ||
    normalized.includes('device is no longer available')
  ) {
    return {
      message,
      errorCode: 'output-device-unavailable',
      reason: 'device-not-available',
    };
  }

  if (
    normalized.includes('audio output device') ||
    normalized.includes('output device') ||
    normalized.includes('output stream') ||
    normalized.includes('output config')
  ) {
    return {
      message,
      errorCode: normalized.includes('stream') ? 'output-stream' : 'output-device-unavailable',
    };
  }

  return { message };
};

// player preload API（类型来自 electron.d.ts）
const player = window.electron?.player;

// 原生媒体控制 preload API
const mediaControls = window.electron?.mediaControls;

const normalizePlaybackSource = (source: string | PlaybackSource): PlaybackSource => {
  if (typeof source !== 'string') {
    return {
      url: String(source.url || '').trim(),
      audioTrackId:
        source.audioTrackId !== undefined && source.audioTrackId !== null
          ? Number(source.audioTrackId)
          : null,
    };
  }

  return { url: source };
};

const getPlaybackSourceKey = (source: PlaybackSource) =>
  `${source.audioTrackId ? `mkv:${source.audioTrackId}:` : ''}${source.url}`;

export class PlayerEngine {
  private events: PlayerEngineEvents = {};
  private sourceUrl = '';
  private volumeValue = DEFAULT_PLAYER_VOLUME;
  private playbackRateValue = 1;
  private durationValue = 0;
  private lastTimeValue = -1;
  /** 当前源的时间轴能力（live/finite/unknown），由 file-loaded 事件更新 */
  private capabilitiesValue?: MediaCapabilitiesInfo;
  /**
   * 命令 ack 前到达的 file-loaded 事件携带的时间轴能力。native 事件常先于 load 命令
   * 的 AsyncTask resolve 到达，此时事件被 sourcePending 门禁丢弃，但能力上报是引擎
   * 对实际加载源的事实，loadSource 的合成 fileLoaded 必须把它带回，否则直播流
   * （capabilities.timelineKind==='live'）会被误判为普通进度。
   */
  private pendingSourceCapabilities?: MediaCapabilitiesInfo;
  private normalizationEnabled = false;
  private normalizationGain = 1.0;
  private referenceLufs = DEFAULT_REFERENCE_LUFS;
  private outputGainDbValue = 0;
  private lastTrackLoudness: TrackLoudness | null = null;
  private cleanupFns: Array<() => void> = [];
  // 原生媒体控制始终尝试调用，IPC handler 在主进程侧做降级
  private lastMediaStateStatus = '';
  private lastTimelineSyncMs = 0;
  // 时间更新节流
  private lastTimeUpdateMs = 0;
  private readonly TIME_UPDATE_THROTTLE_MS = 250;
  private pendingSeek: { target: number } | null = null;
  private sourceRevision = 0;
  private sourceSwitchRevision = 0;
  private sourceRequest: Promise<number> | null = null;
  private sourcePending = false;
  // 在飞行中的换源加载 promise（loadSource 结算后置空），用于恢复播放等命令等待其落地
  private sourceLoadPromise: Promise<void> | null = null;
  /** 独立于换源 revision，防止同曲旧附加的 timeout 取消更新的附加。 */
  private laneAttachmentSerial = 0;
  private loadedSourceIdentity: { seq?: number } | null = null;
  private laneAttachment: {
    serial: number;
    revision: number;
    sourceRequest: Promise<number> | null;
    identity: { seq?: number };
    requestId?: number;
    dispatched: boolean;
    balance?: number;
    timer?: number;
    cancel: () => void;
  } | null = null;

  constructor() {
    if (player) {
      this.bindPlayerEvents();
    } else {
      logger.error('PlayerEngine', 'player API not available');
    }
  }

  // ── player 事件监听 ──

  private bindPlayerEvents(): void {
    const offTime = player.onTimeUpdate((payload) => {
      if (this.sourcePending) return;
      const time = typeof payload === 'number' ? payload : Number(payload?.time);
      if (!Number.isFinite(time)) return;
      if (this.pendingSeek) return;
      const previousTime = this.lastTimeValue;
      if (time === previousTime) return;
      // 节流：限制时间更新频率
      const now = Date.now();
      const isPositionJump = previousTime >= 0 && Math.abs(time - previousTime) > 0.75;
      this.lastTimeValue = time;
      if (!isPositionJump && now - this.lastTimeUpdateMs < this.TIME_UPDATE_THROTTLE_MS) return;
      this.lastTimeUpdateMs = now;
      this.events.timeUpdate?.(
        time,
        typeof payload === 'number'
          ? undefined
          : {
              trackSeq: payload.trackSeq,
              generation: payload.generation,
              sampledAt: payload.sampledAt,
            },
      );
    });
    this.cleanupFns.push(offTime);

    const offSeeked = player.onSeeked?.((time: number) => {
      if (this.sourcePending) return;
      if (!matchesPendingSeekTarget(this.pendingSeek?.target, time)) return;
      this.clearSeekPending();
      this.lastTimeValue = time;
      this.lastTimeUpdateMs = Date.now();
      this.events.seeked?.(time);
      this.events.timeUpdate?.(time);
    });
    if (offSeeked) this.cleanupFns.push(offSeeked);

    const offSeekState = player.onSeekStateChange?.((payload) => {
      this.events.seekStateChange?.(payload);
    });
    if (offSeekState) this.cleanupFns.push(offSeekState);

    const offPlaybackRestart = player.onPlaybackRestart?.((payload) => {
      if (this.sourcePending) return;
      if (!matchesPendingSeekTarget(this.pendingSeek?.target, payload?.time)) return;
      this.clearSeekPending();
      if (typeof payload?.time === 'number') {
        this.lastTimeValue = payload.time;
        this.lastTimeUpdateMs = Date.now();
      }
      this.events.playbackRestart?.(payload);
    });
    if (offPlaybackRestart) this.cleanupFns.push(offPlaybackRestart);

    const offDuration = player.onDurationChange((duration: number) => {
      if (this.sourcePending) return;
      if (duration === this.durationValue) return;
      this.durationValue = duration;
      this.events.durationChange?.(duration);
    });
    this.cleanupFns.push(offDuration);

    const offFileLoaded = player.onFileLoaded?.(
      (
        payload?: {
          path?: string;
          seq?: number;
          startTime?: number;
          transition?: TrackTransitionPlaybackInfo;
          capabilities?: MediaCapabilitiesInfo;
        } & PlayerPlaybackContext,
      ) => {
        // Explicit loads are bound by their command acknowledgement, never a late event
        // from a source that was superseded while the URL resolver was running.
        if (this.sourcePending) {
          // 事件先于命令 ack 到达：能力上报仍是对本次加载源的事实，缓存后由
          // loadSource 的合成 fileLoaded 带回，不能直接丢弃。
          if (payload?.capabilities) this.pendingSourceCapabilities = payload.capabilities;
          return;
        }
        this.cancelLaneAttachment();
        this.loadedSourceIdentity = { seq: payload?.seq ?? payload?.trackSeq };
        this.clearSeekPending();
        this.lastTimeValue = -1;
        this.lastTimeUpdateMs = 0;
        this.capabilitiesValue = payload?.capabilities;
        if (typeof payload?.startTime === 'number' && Number.isFinite(payload.startTime)) {
          this.lastTimeValue = payload.startTime;
          this.lastTimeUpdateMs = Date.now();
        }
        this.events.fileLoaded?.(payload);
      },
    );
    if (offFileLoaded) this.cleanupFns.push(offFileLoaded);

    const offState = player.onStateChange((state) => {
      if (this.sourcePending) return;
      const context = {
        trackSeq: state.trackSeq,
        generation: state.generation,
        time: state.timePos,
        sampledAt: state.sampledAt,
      };
      if (state.playing) {
        this.events.play?.(context);
      } else if (state.paused) {
        this.events.pause?.(context);
      }
    });
    this.cleanupFns.push(offState);

    const offEnd = player.onPlaybackEnd((reason: string, context?: PlayerPlaybackContext) => {
      if (this.sourcePending) return;
      if (reason === 'eof') {
        this.events.ended?.(context);
      } else if (reason === 'error') {
        this.events.error?.(new Event('error'));
      }
    });
    this.cleanupFns.push(offEnd);

    const offError = player.onError((payload: PlayerErrorPayload) => {
      const normalized = normalizePlayerErrorPayload(payload);
      logger.error('PlayerEngine', 'player error', normalized);
      this.events.error?.(new CustomEvent('error', { detail: normalized }));
    });
    this.cleanupFns.push(offError);

    const offStall = player.onStall?.((position: number) => {
      this.events.stalled?.(position);
    });
    if (offStall) this.cleanupFns.push(offStall);

    const offCoreState = player.onCoreStateChange?.((payload) => {
      this.events.coreStateChange?.(payload);
    });
    if (offCoreState) this.cleanupFns.push(offCoreState);

    const offAoState = player.onAoStateChange?.((payload) => {
      this.events.aoStateChange?.(payload);
    });
    if (offAoState) this.cleanupFns.push(offAoState);

    const offPacketCache = player.onPacketCacheStats?.((payload) => {
      this.events.packetCacheStats?.(payload);
    });
    if (offPacketCache) this.cleanupFns.push(offPacketCache);

    const offOutputStats = player.onAudioOutputStats?.((payload) => {
      this.events.audioOutputStats?.(payload);
    });
    if (offOutputStats) this.cleanupFns.push(offOutputStats);

    const offAudioGraph = player.onAudioGraphChange?.((payload) => {
      this.events.audioGraphChange?.(payload ?? null);
    });
    if (offAudioGraph) this.cleanupFns.push(offAudioGraph);
  }

  private clearSeekPending(): void {
    this.pendingSeek = null;
  }

  // ── 公开 API ──

  setEvents(events: PlayerEngineEvents): void {
    this.events = events;
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs?: number, label = 'operation'): Promise<T> {
    if (!timeoutMs || timeoutMs <= 0) return promise;
    let timer: number | null = null;
    const timeout = new Promise<T>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer !== null) window.clearTimeout(timer);
    });
  }

  async setSource(
    source: string | PlaybackSource,
    options?: { force?: boolean; startPosition?: number },
  ): Promise<void> {
    const playbackSource = normalizePlaybackSource(source);
    if (!playbackSource.url) return;
    const sourceKey = getPlaybackSourceKey(playbackSource);
    if (this.sourceUrl === sourceKey && !options?.force) return;
    this.beginSourceChange();
    this.sourceUrl = sourceKey;
    this.durationValue = 0;
    this.lastTimeValue = -1;
    this.events.durationChange?.(0);

    await this.loadSource(playbackSource, options?.startPosition);
  }

  async getEmbeddedMetadata(
    seq: number,
    includeCover: boolean,
  ): Promise<EmbeddedTrackMetadata | null> {
    const revision = this.sourceRevision;
    if (this.sourcePending) return null;
    const metadata = await player?.getEmbeddedMetadata({ seq, includeCover });
    return revision === this.sourceRevision && !this.sourcePending ? (metadata ?? null) : null;
  }

  /** Invalidate transport work immediately, including the URL-resolution window. */
  beginSourceChange(lanes = false): void {
    this.cancelLaneAttachment();
    this.loadedSourceIdentity = null;
    ++this.sourceRevision;
    this.sourcePending = true;
    this.sourceUrl = '';
    // 新源开始加载：上一源的能力缓存（可能来自被取代的加载）一律失效
    this.pendingSourceCapabilities = undefined;
    this.clearSeekPending();
    this.lastTimeValue = -1;
    this.lastTimeUpdateMs = 0;
    this.capabilitiesValue = undefined;
    this.sourceRequest =
      player?.beginSourceChange(lanes) ?? Promise.reject(new Error('player API not available'));
    // Resolution can fail before setSource consumes this promise.
    void this.sourceRequest.catch((error) =>
      logger.warn('PlayerEngine', 'Begin source change failed', error),
    );
  }

  async loadStems(
    original: string | PlaybackSource,
    vocals: string | PlaybackSource,
    accompaniment: string | PlaybackSource,
    position = 0,
    startPosition?: number,
  ) {
    if (!Number.isFinite(position) || Math.abs(position) > 1) throw new Error('伴唱平衡位置无效');
    const stems = [original, vocals, accompaniment].map((source) =>
      normalizePlaybackSource(source),
    );
    await this.loadLanes(
      stems.map((source) => source.url),
      startPosition,
      {
        trackIds: stems.map((source) => source.audioTrackId ?? 0),
        balance: position,
      },
    );
  }

  async setStemBalance(position: number) {
    if (!player) throw new Error('player API not available');
    if (!Number.isFinite(position) || Math.abs(position) > 1) throw new Error('伴唱平衡位置无效');
    if (this.laneAttachment) this.laneAttachment.balance = position;
    await player.setStemBalance(position);
  }

  async loadLanes(urls: string[], startPosition?: number, options?: AudioLaneOptions) {
    if (urls.length < 2 || urls.length > 3 || urls.some((url) => !url.trim()))
      throw new Error('请提供两到三路音源');
    const candidateUrls = normalizeAudioLaneCandidateUrls(urls, options?.candidateUrls);
    if (candidateUrls !== undefined) options = { ...options, candidateUrls };
    this.beginSourceChange(true);
    this.sourceUrl = JSON.stringify(urls);
    this.durationValue = 0;
    this.events.durationChange?.(0);
    await this.loadSource({ url: urls[0] }, startPosition, urls, options);
  }

  /**
   * 与 setSource 行为一致的多路加载：两到三路音源在同一个输出时钟下同时解码，
   * 供伴唱三路混音使用。传入 timeoutMs 时，超时会取消原生长时间装载并回退单路。
   */
  async setLanes(
    sources: Array<string | PlaybackSource>,
    options?: AudioLaneOptions & { force?: boolean; startPosition?: number; timeoutMs?: number },
  ) {
    const normalized = Array.from(sources).map((source) => normalizePlaybackSource(source));
    if (
      normalized.length < 2 ||
      normalized.length > 3 ||
      normalized.some((source) => !source.url.trim())
    )
      throw new Error('请提供两到三路音源');
    const candidateUrls = normalizeAudioLaneCandidateUrls(
      normalized.map((source) => source.url),
      options?.candidateUrls,
    );
    if (
      options?.balance !== undefined &&
      (!Number.isFinite(options.balance) ||
        Math.abs(options.balance) > 1 ||
        normalized.length !== 3)
    )
      throw new Error('伴唱需要原声、人声和伴奏三路音源');
    const sourceKey = JSON.stringify(normalized.map((source) => getPlaybackSourceKey(source)));
    if (this.sourceUrl === sourceKey && !options?.force) return;
    this.beginSourceChange(true);
    this.sourceUrl = sourceKey;
    this.durationValue = 0;
    this.lastTimeValue = -1;
    this.events.durationChange?.(0);
    const revision = this.sourceRevision;
    const loadTask = this.loadSource(
      normalized[0],
      options?.startPosition,
      normalized.map((s) => s.url),
      {
        trackIds: normalized.map((source) => source.audioTrackId ?? 0),
        ...(options?.balance !== undefined ? { balance: options.balance } : {}),
        ...(candidateUrls !== undefined ? { candidateUrls } : {}),
      },
    );
    const timeoutMs = Number(options?.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await loadTask;
      return;
    }
    let timer: number | null = null;
    try {
      await Promise.race([
        loadTask,
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => reject(new Error('多路音源加载超时')), timeoutMs);
        }),
      ]);
    } catch (error) {
      // 超时后取消仍在进行的原生多路打开，让调用方立刻回退单路原声
      void loadTask.catch(() => {});
      if (
        revision === this.sourceRevision &&
        String(error instanceof Error ? error.message : error).includes('多路音源加载超时')
      ) {
        this.beginSourceChange();
      }
      throw error;
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }
  }

  /** 原声已起播后后台附加人声、伴奏；不重新加载或发送媒体/文件加载事件。 */
  async attachLanes(
    sources: Array<string | PlaybackSource>,
    options?: AudioLaneOptions & { timeoutMs?: number },
  ): Promise<boolean> {
    if (!Array.isArray(sources) || sources.length !== 2)
      throw new Error('附加需要人声和伴奏两路音源');
    const normalized = Array.from(sources).map((source) => normalizePlaybackSource(source));
    if (
      normalized.some(
        (source) =>
          !source.url.trim() ||
          (source.audioTrackId != null &&
            (!Number.isInteger(source.audioTrackId) ||
              source.audioTrackId < 0 ||
              source.audioTrackId > 256)),
      )
    )
      throw new Error('附加分轨音源或音轨编号无效');
    if (
      options?.balance !== undefined &&
      (!Number.isFinite(options.balance) || Math.abs(options.balance) > 1)
    )
      throw new Error('伴唱平衡位置无效');
    const candidateUrls = normalizeAudioLaneCandidateUrls(
      normalized.map((source) => source.url),
      options?.candidateUrls,
    );
    if (!player?.attachLanes || !player.cancelLaneAttachment)
      throw new Error('当前播放器不支持后台附加分轨，请保留原声播放');
    const revision = this.sourceRevision;
    const sourceRequest = this.sourceRequest;
    const identity = this.loadedSourceIdentity;
    const sourceUrl = this.sourceUrl;
    if (this.sourcePending || !identity || !sourceUrl) return false;
    this.cancelLaneAttachment();
    let cancel!: () => void;
    const canceled = new Promise<boolean>((resolve) => {
      cancel = () => resolve(false);
    });
    const attachment = {
      serial: ++this.laneAttachmentSerial,
      revision,
      sourceRequest,
      identity,
      requestId: undefined as number | undefined,
      dispatched: false,
      balance: options?.balance,
      timer: undefined as number | undefined,
      cancel,
    };
    this.laneAttachment = attachment;
    const isCurrent = () =>
      this.laneAttachment === attachment &&
      attachment.serial === this.laneAttachmentSerial &&
      revision === this.sourceRevision &&
      sourceRequest === this.sourceRequest &&
      identity === this.loadedSourceIdentity &&
      sourceUrl === this.sourceUrl &&
      !this.sourcePending;
    const attach = async () => {
      // live session/原生预准备接管没有渲染层换源请求，由 controller 使用当前已绑定身份。
      const requestId = sourceRequest ? await sourceRequest : undefined;
      if (!isCurrent()) return false;
      if (requestId !== undefined && (!Number.isSafeInteger(requestId) || requestId <= 0))
        return false;
      attachment.requestId = requestId;
      attachment.dispatched = true;
      const timeoutMs = Number(options?.timeoutMs);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        attachment.timer = window.setTimeout(() => {
          // 旧任务即使 timer 已进入事件队列，也不能取消新歌或同曲的新附加。
          if (!isCurrent()) return;
          logger.warn('PlayerEngine', '分轨附加超时，继续播放原声');
          this.cancelLaneAttachment();
        }, timeoutMs);
      }
      const result = await player.attachLanes!(
        normalized.map((source) => source.url),
        requestId,
        {
          trackIds: normalized.map((source) => source.audioTrackId ?? 0),
          ...(attachment.balance !== undefined ? { balance: attachment.balance } : {}),
          ...(candidateUrls !== undefined ? { candidateUrls } : {}),
        },
      );
      return isCurrent() && result === true;
    };
    try {
      return await Promise.race([attach(), canceled]);
    } catch (error) {
      if (!isCurrent()) return false;
      throw error;
    } finally {
      if (attachment.timer !== undefined) window.clearTimeout(attachment.timer);
      if (this.laneAttachment === attachment) this.laneAttachment = null;
    }
  }

  /** 供切歌/关闭伴唱调用；即时取消本附加，不改 sourceRequest 或主轨加载门禁。 */
  cancelLaneAttachment(): void {
    const attachment = this.laneAttachment;
    if (!attachment) return;
    this.laneAttachment = null;
    ++this.laneAttachmentSerial;
    if (attachment.timer !== undefined) window.clearTimeout(attachment.timer);
    attachment.cancel();
    if (
      attachment.dispatched &&
      attachment.revision === this.sourceRevision &&
      attachment.sourceRequest === this.sourceRequest &&
      attachment.identity === this.loadedSourceIdentity &&
      !this.sourcePending
    ) {
      void player?.cancelLaneAttachment?.(attachment.requestId)?.catch((error: unknown) => {
        logger.warn('PlayerEngine', '取消分轨附加失败，保留原声', error);
      });
    }
  }

  async replaceLane(slot: number, url: string) {
    if (!player) throw new Error('player API not available');
    await player.replaceLane(slot, url);
  }
  async setLaneVolume(slot: number, volume: number) {
    if (!player) throw new Error('player API not available');
    await player.setLaneVolume(slot, volume);
  }
  async laneVolume(slot: number) {
    return (await player?.laneVolume(slot)) ?? null;
  }
  async getLaneState(slot: number) {
    return (await player?.getLaneState(slot)) ?? null;
  }

  private async loadSource(
    source: PlaybackSource,
    startPosition?: number,
    lanes?: string[],
    options?: AudioLaneOptions,
  ): Promise<void> {
    const revision = this.sourceRevision;
    const requestId = await this.sourceRequest;
    if (revision !== this.sourceRevision) return;
    const normalizedStart =
      typeof startPosition === 'number' && Number.isFinite(startPosition) && startPosition > 0
        ? startPosition
        : undefined;
    const loadTask = (async () => {
      const result = lanes
        ? await player?.loadLanes(lanes, requestId ?? undefined, normalizedStart, options)
        : source.audioTrackId && source.audioTrackId > 0
          ? await player?.loadMkvTrack(
              source.url,
              source.audioTrackId,
              requestId ?? undefined,
              normalizedStart,
            )
          : await player?.load(source.url, requestId ?? undefined, normalizedStart);
      if (revision !== this.sourceRevision) return;
      if (!result) throw new Error('Audio source load was superseded');
      this.sourcePending = false;
      this.loadedSourceIdentity = { seq: result.seq };
      this.clearSeekPending();
      this.lastTimeValue = -1;
      this.lastTimeUpdateMs = 0;
      this.durationValue = result.duration;
      this.events.durationChange?.(result.duration);
      this.capabilitiesValue = this.pendingSourceCapabilities ?? this.capabilitiesValue;
      this.events.fileLoaded?.({
        path: source.url,
        seq: result.seq,
        trackSeq: result.seq,
        capabilities: this.pendingSourceCapabilities,
      });
      this.pendingSourceCapabilities = undefined;
    })();
    this.sourceLoadPromise = loadTask;
    await loadTask;
  }

  async switchSource(source: string | PlaybackSource): Promise<number | null | undefined> {
    this.cancelLaneAttachment();
    const revision = this.sourceRevision;
    const switchRevision = ++this.sourceSwitchRevision;
    const playbackSource = normalizePlaybackSource(source);
    if (!playbackSource.url) return;
    const result = await player?.switchSource?.(
      playbackSource.url,
      playbackSource.audioTrackId ?? null,
    );
    if (revision !== this.sourceRevision || switchRevision !== this.sourceSwitchRevision) return;
    // EOF can precede the audible end while queued audio is still playing.
    if (result === null) return null;
    if (!result) throw new Error('Audio source switch did not complete');
    this.clearSeekPending();
    this.sourceUrl = getPlaybackSourceKey(playbackSource);
    this.loadedSourceIdentity = { seq: result[2] };
    this.lastTimeValue = -1;
    return result?.[2];
  }

  /** 加载 MKV 并选择指定音轨 */
  setMkvSource(url: string, audioTrackId: number, startPosition?: number): Promise<void> {
    return this.setSource({ url, audioTrackId }, { force: true, startPosition });
  }

  /**
   * 卡死恢复专用重载：换用新地址重新加载，但不重置 UI 的 duration/lastTime，
   * 避免进度条在 reload 期间闪回 0。归零/回跳的过滤由 store 的 stallRecovering 护栏处理。
   */
  async reloadSource(
    source: string | PlaybackSource,
    options?: { startPosition?: number },
  ): Promise<void> {
    const playbackSource = normalizePlaybackSource(source);
    if (!playbackSource.url) return;
    this.beginSourceChange();
    this.sourceUrl = getPlaybackSourceKey(playbackSource);
    await this.loadSource(playbackSource, options?.startPosition);
  }

  async beginNextSourcePreparation(): Promise<number | null> {
    return (await player?.beginNextSourcePreparation?.()) ?? null;
  }

  cancelNextSourcePreparation(requestId: number): void {
    void player?.cancelNextSourcePreparation?.(requestId).catch((error: unknown) => {
      logger.warn('PlayerEngine', 'cancel next source preparation failed', {
        error: String(error),
      });
    });
  }

  async prepareNextSource(
    source: PlaybackSource,
    requestId: number,
    normalizationGainDb = 0,
    auxSources?: PlaybackSource[],
    auxiliaryCandidateUrls?: string[][],
  ): Promise<number | null> {
    const playbackSource = normalizePlaybackSource(source);
    if (!playbackSource.url) return null;
    // 保留每路音源的音轨编号；人声和伴奏可能共用同一个多音轨文件。
    if (auxSources != null && !Array.isArray(auxSources))
      throw new Error('无效的过渡分轨音源或音轨编号');
    const extras = Array.from(auxSources ?? []).map((item) => normalizePlaybackSource(item));
    if (
      extras.length > 2 ||
      extras.some(
        (item) =>
          !item.url.trim() ||
          (item.audioTrackId != null &&
            (!Number.isInteger(item.audioTrackId) ||
              item.audioTrackId < 0 ||
              item.audioTrackId > 256)),
      )
    )
      throw new Error('无效的过渡分轨音源或音轨编号');
    const candidateUrls = normalizeAudioLaneCandidateUrls(
      extras.map((item) => item.url),
      auxiliaryCandidateUrls,
    );
    return (
      (await player?.prepareNextSource?.(
        playbackSource.url,
        requestId,
        playbackSource.audioTrackId ?? null,
        normalizationGainDb,
        extras.length > 0 ? extras.map((item) => item.url) : null,
        extras.length > 0 ? extras.map((item) => item.audioTrackId ?? 0) : null,
        ...(candidateUrls !== undefined ? [candidateUrls] : []),
      )) ?? null
    );
  }

  clearPreparedNextSource(): void {
    void player?.clearPreparedNextSource?.()?.catch((error: unknown) => {
      logger.warn('PlayerEngine', 'clear prepared source failed', { error: String(error) });
    });
  }

  async commitPreparedNextSource(transitionMs = 15): Promise<boolean> {
    return (await player?.commitPreparedNextSource?.(transitionMs)) ?? false;
  }

  adoptPreparedSource(source: string | PlaybackSource): void {
    this.cancelLaneAttachment();
    const playbackSource = normalizePlaybackSource(source);
    if (!playbackSource.url) return;
    this.clearSeekPending();
    this.sourceUrl = getPlaybackSourceKey(playbackSource);
    this.sourcePending = false;
    this.loadedSourceIdentity = {};
    // 接管原生存活会话不发布 beginSourceChange，后续附加由主进程验证实际当前 seq。
    this.sourceRequest = null;
    this.lastTimeValue = -1;
  }

  /** 下发播放卡死检测阈值（秒，0=禁用）到 native 播放引擎看门狗 */
  setStallTimeout(seconds: number): void {
    void player?.setStallTimeout?.(Math.max(0, Number(seconds) || 0))?.catch((error: unknown) => {
      logger.warn('PlayerEngine', 'set stall timeout failed', { error: String(error) });
    });
  }

  /** 歌曲过渡设置：无缝 / 淡入淡出（0~15 秒）/ 智能混音基础 / 智能混音进阶。 */
  setTransitionSettings(options: { mode: string; fadeSecs: number; matchTempo?: boolean }): void {
    void player
      ?.setTransitionSettings?.(options)
      ?.then((snapshot) => {
        logger.info('PlayerEngine', 'Track transition settings applied', snapshot ?? options);
      })
      .catch((error: unknown) => {
        logger.warn('PlayerEngine', 'set transition settings failed', { error: String(error) });
      });
  }

  async play(options?: {
    fadeIn?: boolean;
    fadeDurationMs?: number;
    timeoutMs?: number;
  }): Promise<void> {
    const revision = this.sourceRevision;
    const requestId = await this.sourceRequest;
    if (revision !== this.sourceRevision) return;
    if (this.sourcePending) {
      // 恢复播放撞上仍在下发的换源加载：静默早退会让渲染层标记为"播放中"而引擎
      // 实际保持暂停，需要再次点击暂停/播放才能恢复。等待这次加载落地后再补发播放命令。
      const pendingLoad = this.sourceLoadPromise;
      if (pendingLoad) {
        await pendingLoad.catch(() => undefined);
        if (revision !== this.sourceRevision) return;
      }
      // 加载失败且未被换代时无法继续，交给上层走重载兜底，避免静默成功。
      if (this.sourcePending) {
        throw new Error('Play deferred: audio source load not settled');
      }
    }
    // 淡入时长默认对齐 EchoMusicNext 的 400 ms；传 0 表示直接播放不走淡入
    const durationMs = options?.fadeIn ? (options.fadeDurationMs ?? 400) : 0;
    if (durationMs > 0) {
      logger.info('PlayerEngine', 'Fade in requested', {
        targetVolume: this.volumeValue,
        durationMs,
      });
      // 复合命令：主进程内完成 setVolume(0) → play → fade，fade 不阻塞
      await this.withTimeout(
        player?.playWithFade(this.volumeValue, durationMs, requestId ?? undefined) ??
          Promise.resolve(),
        options?.timeoutMs,
        'player play',
      );
    } else {
      await this.withTimeout(
        player?.play(requestId ?? undefined) ?? Promise.resolve(),
        options?.timeoutMs,
        'player play',
      );
    }
  }

  async pause(options?: { fadeOut?: boolean; fadeDurationMs?: number }): Promise<void> {
    const durationMs = options?.fadeOut ? (options.fadeDurationMs ?? 500) : 0;
    if (durationMs > 0) {
      // 非阻塞调用：淡出在 Rust 后台线程执行，不阻塞 UI
      await player?.pauseWithFade(this.volumeValue, durationMs);
    } else {
      await player?.pause();
    }
  }

  async seek(time: number): Promise<void> {
    if (!Number.isFinite(time)) return;
    // 直播流时间轴不可 seek（引擎会直接报错），静默忽略避免噪声告警。
    if (this.isLive) return;
    this.cancelLaneAttachment();
    const request = { target: Math.max(0, time) };
    this.pendingSeek = request;
    this.lastTimeValue = -1;
    this.lastTimeUpdateMs = 0;
    try {
      await player?.seek(request.target);
    } catch (err) {
      logger.warn('PlayerEngine', 'seek failed', { time, error: String(err) });
    } finally {
      // EOF and superseded native seeks can resolve without seeked/playback-restart.
      // The command lifetime owns this gate; an older command must not clear a new one.
      if (this.pendingSeek === request) this.clearSeekPending();
    }
  }

  setEqualizer(gains: number[]): void {
    const command = player?.setEqualizer(gains.map((gain) => Number(gain) || 0));
    if (!command) return;
    void command.catch((error: unknown) => {
      logger.warn('PlayerEngine', 'set equalizer failed', { error: String(error) });
    });
  }

  async setSpatialAudioEffect(options: AudioEffectPlaybackOptions | null): Promise<void> {
    const command = player?.setAudioEffect(options);
    if (!command) return;
    try {
      await command;
    } catch (error: unknown) {
      logger.warn('PlayerEngine', 'set audio effect failed', { error: String(error) });
      throw error;
    }
  }

  async getAudioGraph(): Promise<PlayerAudioGraphSnapshot | null> {
    return (await player?.getAudioGraph?.()) ?? null;
  }

  async setAudioGraphParameter(patch: PlayerAudioGraphParameterPatch): Promise<void> {
    const command = player?.setAudioGraphParameter?.(patch);
    if (!command) return;
    try {
      await command;
    } catch (error: unknown) {
      logger.warn('PlayerEngine', 'set audio graph parameter failed', {
        patch,
        error: String(error),
      });
      throw error;
    }
  }

  setAudioGraphPlan(plan: PlayerAudioGraphPlanPatch): void {
    const command = player?.setAudioGraphPlan?.(plan);
    if (!command) return;
    void command.catch((error: unknown) => {
      logger.warn('PlayerEngine', 'set audio graph plan failed', {
        plan,
        error: String(error),
      });
    });
  }

  setVolume(value: number): number {
    const next = clamp(value, 0, 100);
    this.volumeValue = next;
    void player?.setVolume(next)?.catch((error: unknown) => {
      logger.warn('PlayerEngine', 'set volume failed', { error: String(error) });
    });
    return next;
  }

  /** 远端设备音量回报同步本地音量镜像：只更新数值，不发起 player:set-volume IPC，避免回声循环。 */
  syncExternalVolume(value: number): number {
    this.volumeValue = clamp(value, 0, 100);
    return this.volumeValue;
  }

  fadeTo(value: number, durationMs = 0): Promise<void> {
    const to = clamp(value, 0, 100);
    const from = this.volumeValue;
    this.volumeValue = to;
    if (durationMs <= 0) {
      void player?.setVolume(to)?.catch((error: unknown) => {
        logger.warn('PlayerEngine', 'set volume failed', { error: String(error) });
      });
      return Promise.resolve();
    }
    // fade 完成或被取消后，同步最终音量到 player，防止音量卡在中间值
    return (player?.fade(from, to, durationMs) ?? Promise.resolve()).then(() => {
      void player?.setVolume(this.volumeValue)?.catch((error: unknown) => {
        logger.warn('PlayerEngine', 'set volume failed', { error: String(error) });
      });
    });
  }

  setPlaybackRate(rate: number): number {
    const next = clamp(rate, 0.1, 5);
    this.playbackRateValue = next;
    const command = player?.setSpeed(next);
    if (!command) return next;
    void command.catch((error: unknown) => {
      logger.warn('PlayerEngine', 'set speed failed', { error: String(error) });
    });
    return next;
  }

  reset(): void {
    this.cancelLaneAttachment();
    this.loadedSourceIdentity = null;
    ++this.sourceRevision;
    this.sourcePending = true;
    this.sourceRequest = null;
    this.clearSeekPending();
    void player?.stop()?.catch((error: unknown) => {
      logger.warn('PlayerEngine', 'stop failed', { error: String(error) });
    });
    this.sourceUrl = '';
    this.durationValue = 0;
    this.lastTimeValue = -1;
    this.events.durationChange?.(0);
    this.events.timeUpdate?.(0);
  }

  /** 设置 player 文件循环模式（单曲循环用） */
  setLoopFile(loop: boolean): void {
    void player?.setLoopFile(loop)?.catch((error: unknown) => {
      logger.warn('PlayerEngine', 'set loop file failed', { error: String(error) });
    });
  }

  // ── 音量均衡 ──

  setVolumeNormalization(enabled: boolean): void {
    this.normalizationEnabled = enabled;
    if (!enabled) {
      this.resetNormalizationGain();
    } else if (this.lastTrackLoudness) {
      // 开启时用已有的响度数据重新应用增益
      this.applyTrackLoudness(this.lastTrackLoudness);
    }
    logger.info('PlayerEngine', 'Volume normalization toggled', { enabled });
  }

  applyTrackLoudness(loudness: TrackLoudness | null): void {
    this.lastTrackLoudness = loudness;
    if (!loudness || !this.normalizationEnabled) {
      this.resetNormalizationGain();
      return;
    }
    const { lufs } = loudness;
    if (!Number.isFinite(lufs)) {
      this.resetNormalizationGain();
      return;
    }
    const gainDb = calculateNormalizationGainDb(loudness, this.referenceLufs);
    const gainLinear = Math.pow(10, gainDb / 20);
    if (Math.abs(this.normalizationGain - gainLinear) < NORMALIZATION_GAIN_EPSILON) return;
    this.normalizationGain = gainLinear;
    const command = player?.setNormalizationGain(gainDb);
    if (command) {
      void command.catch((error: unknown) => {
        logger.warn('PlayerEngine', 'set normalization gain failed', { error: String(error) });
      });
    }
    logger.info('PlayerEngine', 'Track loudness applied', {
      lufs,
      referenceLufs: this.referenceLufs,
      peakDb: loudness.peak,
      upstreamGainDb: loudness.gain,
      gainDb: gainDb.toFixed(2) + ' dB',
    });
  }

  adoptPreparedTrackLoudness(loudness: TrackLoudness | null): void {
    // Native owns the queued overlap reference and the final gain marker. Update the
    // track cache without overwriting either gain at the audible track boundary.
    this.lastTrackLoudness = loudness;
    this.normalizationGain = Math.pow(10, this.getTrackLoudnessGainDb(loudness) / 20);
  }

  getTrackLoudnessGainDb(loudness: TrackLoudness | null): number {
    if (!loudness || !this.normalizationEnabled || !Number.isFinite(loudness.lufs)) return 0;
    return calculateNormalizationGainDb(loudness, this.referenceLufs);
  }

  get normalizationGainDb(): number {
    return this.normalizationEnabled ? 20 * Math.log10(this.normalizationGain) : 0;
  }

  setReferenceLufs(lufs: number): void {
    this.referenceLufs = clamp(lufs, -20, -8);
    if (this.normalizationEnabled && this.lastTrackLoudness) {
      this.applyTrackLoudness(this.lastTrackLoudness);
    }
    logger.info('PlayerEngine', 'Reference loudness updated', {
      referenceLufs: this.referenceLufs,
      currentGainDb: this.normalizationGainDb.toFixed(2) + ' dB',
    });
  }

  /** 设置本机输出补偿增益（0~6 dB，精确到 0.1），不改动用户音量或均衡增益。 */
  setOutputGainDb(db: number): void {
    if (!Number.isFinite(db)) return;
    const gainDb = Math.round(clamp(db, 0, 6) * 10) / 10;
    if (this.outputGainDbValue === gainDb) return;
    this.outputGainDbValue = gainDb;
    const command = player?.setOutputGainDb?.(gainDb);
    if (command) {
      void command.catch((error: unknown) => {
        logger.warn('PlayerEngine', 'set output gain compensation failed', {
          error: String(error),
        });
      });
    }
    logger.info('PlayerEngine', 'Output gain compensation updated', { gainDb });
  }

  private resetNormalizationGain(): void {
    if (Math.abs(this.normalizationGain - 1.0) < NORMALIZATION_GAIN_EPSILON) return;
    this.normalizationGain = 1.0;
    const command = player?.setNormalizationGain(0);
    if (command) {
      void command.catch((error: unknown) => {
        logger.warn('PlayerEngine', 'set normalization gain failed', { error: String(error) });
      });
    }
  }

  // ── 系统媒体控制（通过主进程 native addon） ──

  /** 更新系统媒体控制的歌曲元数据 */
  updateMediaMetadata(meta: MediaSessionMeta): void {
    const coverUrl = meta.artwork?.[meta.artwork.length - 1]?.src;

    mediaControls?.updateMetadata({
      title: meta.title,
      artist: meta.artist,
      album: meta.album ?? '',
      coverUrl,
      durationMs: meta.durationMs || 0,
    });
    void window.electron?.output
      ?.setTrackMeta({
        title: meta.title,
        artist: meta.artist,
        album: meta.album ?? '',
        artwork: coverUrl,
        durationMs: meta.durationMs || 0,
      })
      .catch(() => undefined);
  }

  /** 更新系统媒体控制的播放状态和进度 */
  updateMediaPlaybackState(state: MediaSessionState, options?: { forceTimeline?: boolean }): void {
    // 播放状态变化时才发送，避免重复 IPC
    const newStatus = state.isPlaying ? 'Playing' : 'Paused';
    const playbackRate =
      Number.isFinite(state.playbackRate) && state.playbackRate > 0 ? state.playbackRate : 1;
    let statusChanged = false;
    if (newStatus !== this.lastMediaStateStatus) {
      this.lastMediaStateStatus = newStatus;
      statusChanged = true;
      mediaControls?.updateState({ status: newStatus, playbackRate });
    }
    // 进度节流：每 2 秒同步一次；播放/暂停切换时立即同步当前位置和播放速率。
    if (state.duration > 0) {
      const now = Date.now();
      if (statusChanged || options?.forceTimeline || now - this.lastTimelineSyncMs >= 2000) {
        this.lastTimelineSyncMs = now;
        mediaControls?.updateTimeline({
          currentTimeMs: (state.currentTime || 0) * 1000,
          totalTimeMs: (state.duration || 0) * 1000,
          isPlaying: state.isPlaying,
          playbackRate,
        });
      }
    }
  }

  /** 更新系统媒体控制的快进 / 快退偏好间隔 */
  updateMediaSkipIntervals(intervals: MediaSessionSkipIntervals): void {
    mediaControls?.updateSkipIntervals({
      forwardMs: Math.max(0, Number(intervals.forwardOffset) || 0) * 1000,
      backwardMs: Math.max(0, Number(intervals.backwardOffset) || 0) * 1000,
    });
  }

  /** 注册系统媒体控制事件处理（通过主进程 IPC 转发） */
  setMediaSessionHandlers(handlers: {
    play?: () => void;
    pause?: () => void;
    previoustrack?: () => void;
    nexttrack?: () => void;
    seekto?: (time: number) => void;
    seekbackward?: (offset?: number) => void;
    seekforward?: (offset?: number) => void;
  }): void {
    // 监听主进程转发的原生媒体控制事件
    const offEvent = mediaControls?.onEvent?.(
      (event: { type: string; positionMs?: number; offsetMs?: number }) => {
        switch (event.type) {
          case 'Play':
            handlers.play?.();
            break;
          case 'Pause':
            handlers.pause?.();
            break;
          case 'NextSong':
            handlers.nexttrack?.();
            break;
          case 'PreviousSong':
            handlers.previoustrack?.();
            break;
          case 'Seek':
            if (event.positionMs !== undefined) {
              handlers.seekto?.(event.positionMs / 1000);
            }
            break;
          case 'SeekForward':
            handlers.seekforward?.(
              event.offsetMs !== undefined ? event.offsetMs / 1000 : undefined,
            );
            break;
          case 'SeekBackward':
            handlers.seekbackward?.(
              event.offsetMs !== undefined ? event.offsetMs / 1000 : undefined,
            );
            break;
        }
      },
    );
    if (offEvent) this.cleanupFns.push(offEvent);
  }

  // ── getter ──

  get volumeNormalizationEnabled(): boolean {
    return this.normalizationEnabled;
  }
  get source(): string {
    return this.sourceUrl;
  }
  get currentTime(): number {
    return this.lastTimeValue >= 0 ? this.lastTimeValue : 0;
  }
  get duration(): number {
    return this.durationValue;
  }
  /** 当前源的时间轴能力；未上报前视为 unknown（保持既有行为） */
  get mediaCapabilities(): MediaCapabilitiesInfo | undefined {
    return this.capabilitiesValue;
  }
  /** 当前源是否为直播流（时长未知、不可 seek） */
  get isLive(): boolean {
    return this.capabilitiesValue?.timelineKind === 'live';
  }
  get volume(): number {
    return this.volumeValue;
  }
  get playbackRate(): number {
    return this.playbackRateValue;
  }
}
