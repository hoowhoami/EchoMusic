import { EventEmitter } from 'events';
import { app } from 'electron';
import fs from 'fs';
import { createRequire } from 'node:module';
import path from 'path';
import log from '../logger';
import { refreshNetworkSettingsFromStorage } from '../networkSettings';
import { getPersistedRendererSettings } from '../storage/persistedStores';
import type { NetworkSettings } from '../../shared/network';
import type { TrackTransitionPlaybackInfo } from '../../shared/trackTransition';
import type { MediaCapabilitiesInfo } from '../../shared/mediaCapabilities';
import { resolveNativeProxyUrls } from '../networkPolicy';
import { getDohResolverUrls } from '../dohResolver';
import {
  normalizeAudioLaneCandidateUrls,
  type AudioEffectPlaybackOptions,
  type AudioLaneOptions,
  type AudioLaneState,
} from '../../shared/audio';
import { normalizeConvolutionMix } from '../../shared/audioEffectSupport';
import { registerNativeLogHandler } from '../native/logging';
import type { PlayerErrorCode, PlayerErrorPayload } from '../../shared/playerError';
import type { EmbeddedTrackMetadata } from '../../shared/embeddedMetadata';
import { getEmbeddedCoverCache } from './embeddedMetadata';
import type {
  PlayerAudioGraphParameterPatch,
  PlayerAudioGraphPlanPatch,
  PlayerAudioGraphSnapshot,
} from '../../shared/playerAudioGraph';

const DEFAULT_AUDIO_OUTPUT_BUFFER_SECS = 0.2;
const DEFAULT_AUDIO_SAMPLERATE = 'auto';
const DEFAULT_AUDIO_CHANNELS = 'auto-safe';
const DEFAULT_AUDIO_FORMAT = 'auto';
const DEFAULT_GAPLESS_AUDIO = 'weak';
const MAX_AUDIO_OUTPUT_BUFFER_SECS = 10;
const DEFAULT_DEMUXER_READAHEAD_SECS = 1;
const DEFAULT_CACHE = 'auto' as const;
const DEFAULT_CACHE_SECS = 3_600_000;
const DEFAULT_CACHE_PAUSE = true;
const DEFAULT_CACHE_PAUSE_WAIT_SECS = 1;
const DEFAULT_DEMUXER_MAX_BYTES = 150 * 1024 * 1024;
const DEFAULT_DEMUXER_MAX_BACK_BYTES = 50 * 1024 * 1024;
const MAX_DEMUXER_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_PLAYBACK_STALL_TIMEOUT_SECS = 8;
const AO_STATE_LOG_INTERVAL_MS = 5000;
const nativeRequire = createRequire(path.join(process.cwd(), 'package.json'));

type AudioEffectFileKind = string;

const resolveTrustedAudioEffectFile = async (
  value: unknown,
  kind: AudioEffectFileKind,
): Promise<string | undefined> => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error('音效文件路径无效');

  const targetPath = await fs.promises.realpath(value.trim());
  const stat = await fs.promises.stat(targetPath);
  if (!stat.isFile()) throw new Error('音效文件路径无效');

  const userData = app.getPath('userData');
  const importedRoot = await fs.promises.realpath(path.join(userData, 'irs')).catch(() => null);
  if (kind === 'impulse-response' && importedRoot) {
    const relative = path.relative(importedRoot, targetPath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      const segments = relative.split(path.sep);
      if (segments.length === 1) return targetPath;
    }
  }

  const communityRoot = await fs.promises
    .realpath(path.join(userData, 'audio-effects'))
    .catch(() => null);
  if (communityRoot) {
    const relative = path.relative(communityRoot, targetPath);
    const segments = relative.split(path.sep);
    const expectedName =
      kind === 'vpf' ? 'effect.vpf' : kind === 'impulse-response' ? 'impulse-response.wav' : null;
    if (
      relative &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      segments.length === 2 &&
      /^community-effect-\d{1,20}$/.test(segments[0]) &&
      (expectedName === null || segments[1] === expectedName)
    ) {
      return targetPath;
    }
  }

  throw new Error('音效文件不在受信任的存储目录中');
};

const normalizeAudioEffectPlaybackOptions = async (
  options: AudioEffectPlaybackOptions | null,
): Promise<AudioEffectPlaybackOptions | null> => {
  if (options === null) return null;
  if (!options || typeof options !== 'object') throw new Error('音效参数无效');
  const providerPath = await resolveNativeProviderPath(options.providerPath);
  const providerResources = await Promise.all(
    (options.providerResources ?? []).map(async (resource) => {
      if (!resource || typeof resource.kind !== 'string') throw new Error('Provider resource 无效');
      const kind = resource.kind as AudioEffectFileKind;
      if (!kind.trim() || kind.length > 64) throw new Error('Provider resource 类型无效');
      const resolvedPath = await resolveTrustedAudioEffectFile(resource.path, kind);
      if (!resolvedPath) throw new Error('Provider resource 路径无效');
      return { kind, path: resolvedPath };
    }),
  );
  if (providerResources.some((resource) => resource.kind !== 'impulse-response') && !providerPath) {
    throw new Error('该音效资源需要外部 Provider');
  }
  const providerPresetJson =
    options.providerPresetJson == null ? undefined : String(options.providerPresetJson);
  const impulseResponsePath = await resolveTrustedAudioEffectFile(
    options.impulseResponsePath,
    'impulse-response',
  );
  if (providerPath)
    return {
      providerPath,
      providerPresetJson,
      providerResources,
      providerMode: options.providerMode === 'headphone' ? 'headphone' : 'speaker',
      impulseResponsePath,
    };
  if (!impulseResponsePath) return null;
  return {
    impulseResponsePath,
    impulseResponseMix: normalizeConvolutionMix(options.impulseResponseMix),
  };
};

const resolveNativeProviderPath = async (value: unknown): Promise<string | undefined> => {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error('Provider 路径无效');
  const targetPath = await fs.promises.realpath(value.trim());
  const stat = await fs.promises.stat(targetPath);
  if (!stat.isFile()) throw new Error('Provider 路径无效');
  const providerRoot = await fs.promises
    .realpath(path.join(app.getPath('userData'), 'dsp-providers'))
    .catch(() => null);
  if (!providerRoot) throw new Error('Provider 不在受信任的目录中');
  const relative = path.relative(providerRoot, targetPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Provider 不在受信任的目录中');
  }
  return targetPath;
};

const readClampedNumber = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};

const readCacheMode = (value: unknown): 'auto' | 'yes' | 'no' => {
  const normalized = String(value ?? DEFAULT_CACHE)
    .trim()
    .toLowerCase();
  return normalized === 'yes' || normalized === 'no' ? normalized : DEFAULT_CACHE;
};

const readBoolean = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback;

const readString = (value: unknown, fallback: string): string => {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
};

const getPersistedNativeAudioConfig = () => {
  const saved = getPersistedRendererSettings();
  const demuxerReadaheadSecs = readClampedNumber(
    saved?.demuxerReadaheadSecs,
    DEFAULT_DEMUXER_READAHEAD_SECS,
    0,
    DEFAULT_CACHE_SECS,
  );
  const cache = readCacheMode(saved?.cache);
  const cacheSecs = readClampedNumber(saved?.cacheSecs, DEFAULT_CACHE_SECS, 0, DEFAULT_CACHE_SECS);
  const cachePause = readBoolean(saved?.cachePause, DEFAULT_CACHE_PAUSE);
  const cachePauseWaitSecs = readClampedNumber(
    saved?.cachePauseWaitSecs,
    DEFAULT_CACHE_PAUSE_WAIT_SECS,
    0,
    DEFAULT_CACHE_SECS,
  );
  const audioBufferSecs = readClampedNumber(
    saved?.audioBufferSecs,
    DEFAULT_AUDIO_OUTPUT_BUFFER_SECS,
    0,
    MAX_AUDIO_OUTPUT_BUFFER_SECS,
  );
  const audioSamplerate = readString(saved?.audioSamplerate, DEFAULT_AUDIO_SAMPLERATE);
  const audioChannels = readString(saved?.audioChannels, DEFAULT_AUDIO_CHANNELS);
  const audioFormat = readString(saved?.audioFormat, DEFAULT_AUDIO_FORMAT);
  const gaplessAudio = readString(saved?.gaplessAudio, DEFAULT_GAPLESS_AUDIO);
  const demuxerMaxBytes = readClampedNumber(
    saved?.demuxerMaxBytes,
    DEFAULT_DEMUXER_MAX_BYTES,
    0,
    MAX_DEMUXER_BYTES,
  );
  const demuxerMaxBackBytes = readClampedNumber(
    saved?.demuxerMaxBackBytes,
    DEFAULT_DEMUXER_MAX_BACK_BYTES,
    0,
    demuxerMaxBytes,
  );
  const playbackStallTimeoutSecs = readClampedNumber(
    saved?.playbackStallTimeout,
    DEFAULT_PLAYBACK_STALL_TIMEOUT_SECS,
    0,
    60,
  );
  return {
    audioBufferSecs,
    audioSamplerate,
    audioChannels,
    audioFormat,
    gaplessAudio,
    demuxerReadaheadSecs,
    cache,
    cacheSecs,
    cachePause,
    cachePauseWaitSecs,
    demuxerMaxBytes,
    demuxerMaxBackBytes,
    playbackStallTimeoutSecs,
  };
};

interface PlayerAddonEvent {
  event: string;
  eventId?: number;
  droppedEvents?: number;
  droppedCriticalEvents?: number;
  trackSeq?: number;
  generation?: number;
  time?: number;
  transition?: TrackTransitionPlaybackInfo;
  duration?: number;
  state?: PlayerState;
  capabilities?: MediaCapabilitiesInfo;
  reason?: string;
  message?: string;
  errorCode?: PlayerErrorCode;
  devices?: Array<{ name: string; description: string; isDefault?: boolean }>;
  deviceChangeKind?: string;
  disconnectedDevices?: Array<{ name: string; description: string; isDefault?: boolean }>;
  path?: string;
  seq?: number;
  coreState?: string;
  aoPaused?: boolean;
  aoReason?: string;
  aoBufferingState?: number;
  aoBufferedSecs?: number;
  aoTargetSecs?: number;
  packetCache?: {
    forwardBytes: number;
    backBytes: number;
    totalBytes: number;
    forwardSecs?: number;
    seekableRanges: Array<{ startSecs: number; endSecs: number }>;
    eof: boolean;
    pendingSeek: boolean;
    hasError: boolean;
  };
  outputStats?: {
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
  };
  audioGraph?: PlayerAudioGraphSnapshot;
}

export interface PlayerAudioDevice {
  name: string;
  description: string;
  isDefault?: boolean;
}

export interface PlayerAudioDeviceListChangedPayload {
  devices: PlayerAudioDevice[];
  deviceChangeKind?: string;
  disconnectedDevices?: PlayerAudioDevice[];
}

interface PlayerAddon {
  initialize(config?: {
    audioBufferSecs?: number;
    audioSamplerate?: string;
    audioChannels?: string;
    audioFormat?: string;
    gaplessAudio?: string;
    demuxerReadaheadSecs?: number;
    cache?: string;
    cacheSecs?: number;
    cachePause?: boolean;
    cachePauseWaitSecs?: number;
    demuxerMaxBytes?: number;
    demuxerMaxBackBytes?: number;
    networkTimeoutSecs?: number;
    playbackStallTimeoutSecs?: number;
    httpProxy?: string;
    userAgent?: string;
  }): void;
  destroy(): void;
  registerLogHandler?: (
    callback: (
      errorOrEntry: Error | { level?: string; message?: string } | null,
      entry?: { level?: string; message?: string },
    ) => void,
  ) => void;
  registerEventHandler(callback: (err: Error | null, event: PlayerAddonEvent) => void): void;
  loadFile(url: string, seq?: number, startPosition?: number): Promise<void>;
  loadLanes(
    urls: string[],
    seq: number,
    startPosition?: number,
    tracks?: number[],
    candidateUrls?: string[][],
  ): Promise<void>;
  /** 旧原生模块缺少附加接口时由调用方保留原声，不允许回退重载。 */
  attachLanes?(
    urls: string[],
    sequence: number,
    tracks?: number[],
    balance?: number,
    candidateUrls?: string[][],
  ): Promise<boolean>;
  cancelLaneAttachment?(sequence?: number): void;
  setStemBalance(position: number): void;
  replaceLane(slot: number, url: string, seq: number): Promise<void>;
  getLaneState(slot: number): AudioLaneState | null;
  setLaneVolume(slot: number, volume: number): void;
  laneVolume(slot: number): number | null;
  getEmbeddedMetadata(
    seq: number,
    coverCacheDir?: string,
  ): Promise<
    | (Omit<EmbeddedTrackMetadata, 'coverUrl'> & {
        coverFile?: string;
      })
    | null
  >;
  beginSourceChange(): void;
  loadMkvTrack(url: string, trackId: number, seq?: number, startPosition?: number): Promise<void>;
  switchSource(url: string, trackId: number | null, seq?: number): Promise<[number, number]>;
  beginNextSourcePreparation(): number;
  cancelNextSourcePreparation(requestId: number): boolean;
  prepareNextSource(
    url: string,
    trackId: number | null,
    seq: number,
    requestId: number,
    normalizationGainDb?: number,
    auxUrls?: string[] | null,
    auxTrackIds?: number[] | null,
    auxCandidateUrls?: string[][],
  ): Promise<boolean>;
  commitPreparedNextSource(transitionMs?: number): Promise<boolean>;
  clearPreparedNextSource(): void;
  getTrackList(url?: string): Promise<
    Array<{
      id: number;
      type: string;
      selected?: boolean;
      codec?: string;
      title?: string;
      lang?: string;
    }>
  >;
  play(): Promise<void>;
  pause(): void;
  stop(): void;
  seek(time: number): Promise<void>;
  setVolume(volume: number): void;
  setSpeed(speed: number): Promise<void>;
  setEqualizer(gains: number[]): Promise<void>;
  setAudioEffect(options: AudioEffectPlaybackOptions | null): Promise<void>;
  getAudioGraph(): Promise<PlayerAudioGraphSnapshot>;
  inspectDspProvider(path: string): Promise<unknown>;
  setAudioGraphParameter(patch: PlayerAudioGraphParameterPatch): Promise<void>;
  setAudioGraphPlan(plan: PlayerAudioGraphPlanPatch): Promise<void>;
  setAudioOutput(deviceName: string, exclusive: boolean): Promise<void>;
  getAudioDevices(): Promise<Array<{ name: string; description: string; isDefault?: boolean }>>;
  setNormalizationGain(gainDb: number): Promise<void>;
  setOutputGainDb(db: number): boolean;
  fade(from: number, to: number, durationMs: number): Promise<void>;
  cancelFade(): void;
  pauseWithFade(savedVolume: number, durationMs: number): Promise<void>;
  playWithFade(targetVolume: number, durationMs: number): Promise<void>;
  getState(): PlayerState;
  setPauseOnDeviceDisconnect(enabled: boolean): void;
  setLoopFile(loop: boolean): void;
  setStallTimeout(seconds: number): void;
  setTransitionSettings(options?: PlayerTransitionSettingsOptions): PlayerTransitionSettings;
  getTransitionSettings(): PlayerTransitionSettings;
  getTransitionDiagnostics(): string | null;
  setNetworkTimeout(seconds: number): void;
  setHttpProxy(proxy: string): void;
  setHttpProxies(proxies: string[]): void;
  /** 旧 .node 产物无此方法，可选调用 */
  setDohUrl?(url: string): void;
  /** 新版优先使用地址列表；旧 .node 产物回退到 setDohUrl 的首个地址 */
  setDohUrls?(urls: string[]): void;
  /** 清空原生播放器共享的 DoH 解析缓存；旧 .node 产物无此方法，可选调用 */
  clearDohCache?(): void;
  /** 旧 .node 产物无此方法，可选调用 */
  setUserAgent?(userAgent: string): void;
  configureSpectrum(options?: unknown): { available: boolean; running: boolean; reason?: string };
  getSpectrumStatus(): { available: boolean; running: boolean; reason?: string };
  getSpectrumSnapshot(): Promise<unknown>;
  setAirplayTap?(port: number, enabled: boolean): void;
  setAirplayEpoch?(epoch: number): void;
  getAirplayTapStats?(): AirplayTapStats;
}

interface AirplayTapStats {
  enabled: boolean;
  epoch: number;
  queuedFrames: number;
  queuedBytes: number;
  writtenFrames: number;
  writtenBytes: number;
  overruns: number;
  writeErrors: number;
}

export type PlayerTransitionMode = 'none' | 'gapless' | 'fade' | 'automix-basic' | 'automix-pro';

export interface PlayerTransitionSettingsOptions {
  mode?: PlayerTransitionMode;
  fadeSecs?: number;
  matchTempo?: boolean;
}

export interface PlayerTransitionSettings {
  mode: PlayerTransitionMode;
  fadeSecs: number;
  matchTempo: boolean;
  /** Seconds before the end of the current track at which the next source should be prepared. */
  prefetchLeadSecs: number;
}

export interface PlayerState {
  playing: boolean;
  paused: boolean;
  duration: number;
  timePos: number;
  volume?: number;
  speed?: number;
  idle?: boolean;
  path?: string;
  audioDevice?: string;
  exclusiveOutput?: boolean;
  audioTrackId?: number;
  trackSeq?: number;
}

export interface PlayerPlaybackContext {
  trackSeq?: number;
  generation?: number;
}

export type PlayerStateChangePayload = PlayerState & PlayerPlaybackContext;

export class PlayerController extends EventEmitter {
  private addon: PlayerAddon | null = null;
  private commandQueue: Promise<void> = Promise.resolve();
  private loadSeq = 0;
  private sourceRequestSeq = 0;
  private sourceSwitchSeq = 0;
  private activeLanes: string[] = [];
  /** 等待代理策略检查期间，取消与新请求仍必须即时生效。 */
  private nextSourcePreparation: { requestId: number; canceled: boolean } | null = null;
  /** 对象身份是独立附加令牌，不占用主轨的请求序号或命令队列。 */
  private laneAttachment: {
    requestId: number;
    nativeTrackSeq: number;
    addon: PlayerAddon;
    started: boolean;
    balance?: number;
  } | null = null;
  private activeTrackSeq = 0;
  private activeGeneration = 0;
  private seekSeq = 0;
  private pendingLoadSeq: number | null = null;
  private lastAoStateLogAt = 0;
  private lastAoStateLogKey = '';
  private lastOutputBufferLogKey = '';
  private lastNativeDroppedEvents = 0;
  /** Last applied song-transition settings; re-applied when the engine is restarted. */
  private transitionSettings: PlayerTransitionSettingsOptions | null = null;
  /** 本机输出补偿增益（dB，0~6）：独立于用户音量，原生重初始化后由此恢复。 */
  private outputGainDb = 0;
  private lastNativeDroppedCriticalEvents = 0;
  private state: PlayerState = {
    playing: false,
    paused: true,
    duration: 0,
    timePos: 0,
    volume: 100,
    speed: 1,
    idle: true,
    path: '',
    audioDevice: 'auto',
    exclusiveOutput: false,
    audioTrackId: 0,
  };

  private resolvedAddonPath: string | null = null;

  get available(): boolean {
    // 只缓存解析成功的结果；失败不缓存，运行期安装/解压出 addon 后仍能重新探测。
    if (this.resolvedAddonPath === null) {
      this.resolvedAddonPath = this.resolveAddonPath();
    }
    return this.resolvedAddonPath !== null;
  }

  get currentState(): PlayerState {
    return { ...this.state, trackSeq: this.activeTrackSeq || undefined };
  }

  getState(): PlayerState {
    let nativeState: PlayerState | undefined;
    try {
      nativeState = this.addon?.getState();
    } catch (error) {
      log.debug('[PlayerController] native state unavailable:', error);
    }
    if (!nativeState) return this.currentState;
    this.applyNativePlaybackState(nativeState);
    return this.currentState;
  }

  async getEmbeddedMetadata(
    seq: number,
    includeCover: boolean,
  ): Promise<EmbeddedTrackMetadata | null> {
    const addon = this.addon;
    const requestId = this.sourceRequestSeq;
    const isCurrent = () =>
      addon === this.addon &&
      requestId === this.sourceRequestSeq &&
      seq === this.activeTrackSeq &&
      this.pendingLoadSeq === null;
    if (!addon || !isCurrent()) return null;
    try {
      const coverCache = includeCover ? getEmbeddedCoverCache() : undefined;
      const metadata = await addon.getEmbeddedMetadata(seq, coverCache?.directory);
      if (!metadata) return null;
      let coverUrl: string | undefined;
      if (coverCache && metadata.coverFile) {
        // Artwork/cache failure must not discard otherwise usable text tags.
        // Also enforce the disk budget for files completed after a track switch.
        coverUrl = await coverCache.adopt(metadata.coverFile).catch(() => undefined);
      }
      if (!isCurrent()) return null;
      return {
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        lyric: metadata.lyric,
        coverUrl,
      };
    } catch (error) {
      log.debug('[PlayerController] Embedded metadata unavailable:', error);
      return null;
    }
  }

  start(): boolean {
    if (!this.available) return false;
    this.destroy();
    this.addon = this.loadAddon();
    registerNativeLogHandler(this.addon, 'AudioPlayerNative');
    const networkSettings = refreshNetworkSettingsFromStorage();
    const audioConfig = getPersistedNativeAudioConfig();
    this.addon.registerEventHandler((_err, event) => this.handleAddonEvent(event));
    this.addon.initialize({
      audioBufferSecs: audioConfig.audioBufferSecs,
      audioSamplerate: audioConfig.audioSamplerate,
      audioChannels: audioConfig.audioChannels,
      audioFormat: audioConfig.audioFormat,
      gaplessAudio: audioConfig.gaplessAudio,
      demuxerReadaheadSecs: audioConfig.demuxerReadaheadSecs,
      cache: audioConfig.cache,
      cacheSecs: audioConfig.cacheSecs,
      cachePause: audioConfig.cachePause,
      cachePauseWaitSecs: audioConfig.cachePauseWaitSecs,
      demuxerMaxBytes: audioConfig.demuxerMaxBytes,
      demuxerMaxBackBytes: audioConfig.demuxerMaxBackBytes,
      networkTimeoutSecs: networkSettings.playerNetworkTimeoutSecs,
      playbackStallTimeoutSecs: audioConfig.playbackStallTimeoutSecs,
      // Applied per URL before the native source is opened so system/PAC bypass
      // rules are resolved consistently with Chromium.
      httpProxy: '',
      userAgent: networkSettings.playerUserAgent,
    });
    log.info('[PlayerController]', 'native audio cache configured', {
      ...audioConfig,
    });
    // 首次 getTrackList 可能早于任何 loadFile，需要在初始化时立即下发 DoH。
    this.syncNativeDohUrls(this.addon);
    if (this.transitionSettings) {
      try {
        this.addon.setTransitionSettings(this.transitionSettings);
      } catch (error) {
        log.warn('[PlayerController]', 'failed to restore transition settings', error);
      }
    }
    // 原生 initialize 会把输出补偿清零，这里按主进程缓存立即恢复。
    this.addon.setOutputGainDb(this.outputGainDb);
    return true;
  }

  destroy(): void {
    this.cancelLaneAttachment();
    ++this.sourceRequestSeq;
    this.pendingLoadSeq = ++this.loadSeq;
    this.addon?.destroy();
    this.addon = null;
    this.lastAoStateLogAt = 0;
    this.lastAoStateLogKey = '';
    this.lastOutputBufferLogKey = '';
    this.lastNativeDroppedEvents = 0;
    this.lastNativeDroppedCriticalEvents = 0;
  }

  beginSourceChange(): number {
    this.cancelLaneAttachment();
    const requestId = ++this.sourceRequestSeq;
    // Reserve an event barrier before URL resolution starts in the renderer.
    this.pendingLoadSeq = ++this.loadSeq;
    this.getAddonOrThrow().beginSourceChange();
    return requestId;
  }

  multiSource() {
    return !!this.addon?.getLaneState?.(0);
  }

  private async laneProxies(urls: string[]) {
    // The native stream configuration is shared by the transport, including seeks.
    const policies = await Promise.all(
      urls.filter((url) => /^https?:\/\//i.test(url)).map(resolveNativeProxyUrls),
    );
    const primary = policies[0] ?? [''];
    if (policies.some((policy) => JSON.stringify(policy) !== JSON.stringify(primary))) {
      throw new Error('多路音源需要一致的代理设置');
    }
    return primary;
  }

  setStemBalance(position: number) {
    if (!Number.isFinite(position) || Math.abs(position) > 1) throw new Error('伴唱平衡位置无效');
    if (this.laneAttachment) this.laneAttachment.balance = position;
    this.getAddonOrThrow().setStemBalance(position);
  }

  /** 在已加载原声上附加两路分轨；失败不触碰主轨、时长或播放事件。 */
  async attachLanes(
    urls: string[],
    requestId = this.sourceRequestSeq,
    options?: AudioLaneOptions,
  ): Promise<boolean> {
    if (
      !Array.isArray(urls) ||
      urls.length !== 2 ||
      Array.from(urls).some((url) => typeof url !== 'string' || !url.trim())
    )
      throw new Error('附加需要人声和伴奏两路音源');
    const tracks = options?.trackIds;
    if (
      tracks !== undefined &&
      (!Array.isArray(tracks) ||
        tracks.length !== 2 ||
        Array.from(tracks).some((id) => !Number.isInteger(id) || id < 0 || id > 256))
    )
      throw new Error('音源与音轨编号不匹配');
    if (
      options?.balance !== undefined &&
      (!Number.isFinite(options.balance) || Math.abs(options.balance) > 1)
    )
      throw new Error('伴唱平衡位置无效');
    const candidateUrls = normalizeAudioLaneCandidateUrls(urls, options?.candidateUrls);
    const addon = this.getAddonOrThrow();
    const nativeTrackSeq = this.activeTrackSeq;
    const originalUrl = this.state.path;
    if (
      requestId !== this.sourceRequestSeq ||
      this.pendingLoadSeq !== null ||
      nativeTrackSeq <= 0 ||
      this.state.idle ||
      !originalUrl
    )
      return false;
    if (!addon.attachLanes || !addon.cancelLaneAttachment)
      throw new Error('当前播放器不支持后台附加分轨，请保留原声播放');
    this.cancelLaneAttachment(requestId);
    const attachment = {
      requestId,
      nativeTrackSeq,
      addon,
      started: false,
      balance: options?.balance,
    };
    this.laneAttachment = attachment;
    const seekSeq = this.seekSeq;
    const switchSeq = this.sourceSwitchSeq;
    const auxUrls = [...urls];
    const trackIds = tracks ? [...tracks] : undefined;
    const lanes = [originalUrl, ...auxUrls];
    const isCurrent = () =>
      this.laneAttachment === attachment &&
      addon === this.addon &&
      requestId === this.sourceRequestSeq &&
      nativeTrackSeq === this.activeTrackSeq &&
      originalUrl === this.state.path &&
      this.pendingLoadSeq === null &&
      seekSeq === this.seekSeq &&
      switchSeq === this.sourceSwitchSeq;
    try {
      if (!isCurrent()) return false;
      // 代理配置属于整个原生传输，必须连同正在播放的原声检查，且保留同地址分轨。
      const proxies = await this.laneProxies([originalUrl, ...(candidateUrls?.flat() ?? auxUrls)]);
      if (!isCurrent()) return false;
      this.syncNativeDohUrls(addon);
      addon.setHttpProxies(proxies);
      attachment.started = true;
      // 初始比例由原生附加成功时应用；准备期间不能先调用 balance 把原声静音。
      const attached = await addon.attachLanes(
        auxUrls,
        nativeTrackSeq,
        trackIds,
        attachment.balance,
        ...(candidateUrls !== undefined ? [candidateUrls] : []),
      );
      if (!isCurrent() || attached !== true) return false;
      this.activeLanes = lanes;
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      throw error;
    } finally {
      if (this.laneAttachment === attachment) this.laneAttachment = null;
    }
  }

  /** 即时取消独立附加；旧渲染请求绝不能取消新歌曲，原生参数使用捕获的主轨 seq。 */
  cancelLaneAttachment(requestId = this.sourceRequestSeq): void {
    if (requestId !== this.sourceRequestSeq) return;
    const attachment = this.laneAttachment;
    if (!attachment || attachment.requestId !== requestId) return;
    this.laneAttachment = null;
    if (attachment.started && attachment.addon === this.addon)
      attachment.addon.cancelLaneAttachment?.(attachment.nativeTrackSeq);
  }

  async loadLanes(
    urls: string[],
    requestId?: number,
    startPosition?: number,
    options?: AudioLaneOptions,
  ) {
    if (
      !Array.isArray(urls) ||
      urls.length < 2 ||
      urls.length > 3 ||
      Array.from(urls).some((url) => typeof url !== 'string' || !url.trim())
    )
      throw new Error('请提供两到三路音源');
    if (options?.balance !== undefined && urls.length !== 3)
      throw new Error('伴唱需要原曲、人声和伴奏');
    const ids = options?.trackIds;
    if (
      ids &&
      (!Array.isArray(ids) ||
        ids.length !== urls.length ||
        Array.from(ids).some((id) => !Number.isInteger(id) || id < 0 || id > 256))
    ) {
      throw new Error('音源与音轨编号不匹配');
    }
    const candidateUrls = normalizeAudioLaneCandidateUrls(urls, options?.candidateUrls);
    return this.loadFile(
      urls[0],
      requestId,
      startPosition,
      urls,
      candidateUrls !== undefined ? { ...options, candidateUrls } : options,
    );
  }

  replaceLane(slot: number, url: string) {
    const seq = this.activeTrackSeq;
    return this.enqueue(() => this.replaceActiveLane(slot, url, seq));
  }

  private async replaceActiveLane(slot: number, url: string, seq: number) {
    const urls = [...this.activeLanes];
    if (
      seq !== this.activeTrackSeq ||
      !Number.isInteger(slot) ||
      !urls[slot] ||
      !url.trim() ||
      !this.multiSource() ||
      this.pendingLoadSeq !== null
    )
      throw new Error('当前音轨不可替换');
    urls[slot] = url;
    const proxies = await this.laneProxies(urls);
    if (seq !== this.activeTrackSeq || this.pendingLoadSeq !== null) throw new Error('音源已切换');
    const addon = this.getAddonOrThrow();
    addon.setHttpProxies(proxies);
    await addon.replaceLane(slot, url, seq);
    if (seq !== this.activeTrackSeq || this.pendingLoadSeq !== null) return;
    this.activeLanes = urls;
    if (slot === 0) this.state.path = url;
  }

  setLaneVolume(slot: number, volume: number) {
    if (!Number.isInteger(slot) || slot < 0 || slot > 2 || !Number.isFinite(volume))
      throw new Error('音轨或音量无效');
    this.getAddonOrThrow().setLaneVolume(slot, volume);
  }
  laneVolume(slot: number) {
    return this.getAddonOrThrow().laneVolume(slot);
  }
  getLaneState(slot: number) {
    return this.getAddonOrThrow().getLaneState(slot);
  }

  async loadFile(
    url: string,
    requestId?: number,
    startPosition?: number,
    lanes?: string[],
    options?: AudioLaneOptions,
  ) {
    requestId ??= this.beginSourceChange();
    if (requestId !== this.sourceRequestSeq) return null;
    const seq = ++this.loadSeq;
    this.state.path = url;
    this.state.idle = false;
    this.pendingLoadSeq = seq;
    try {
      // A newer slider event during proxy resolution must win over the initial position.
      if (lanes && options?.balance !== undefined) this.setStemBalance(options.balance);
      // Native load cancellation must see the new request while an old open is running.
      await this.loadFileWithResolvedProxy(url, seq, startPosition, lanes, options);
      if (requestId !== this.sourceRequestSeq || seq !== this.activeTrackSeq) return null;
      return { seq, duration: this.getState().duration };
    } catch (err) {
      if (this.pendingLoadSeq === seq) this.pendingLoadSeq = null;
      throw err;
    }
  }

  async loadMkvTrack(url: string, trackId: number, requestId?: number, startPosition?: number) {
    requestId ??= this.beginSourceChange();
    if (requestId !== this.sourceRequestSeq) return null;
    const seq = ++this.loadSeq;
    this.state.path = url;
    this.state.audioTrackId = trackId;
    this.state.idle = false;
    this.pendingLoadSeq = seq;
    try {
      await this.loadMkvTrackWithResolvedProxy(url, trackId, seq, startPosition);
      if (requestId !== this.sourceRequestSeq || seq !== this.activeTrackSeq) return null;
      return { seq, duration: this.getState().duration };
    } catch (err) {
      if (this.pendingLoadSeq === seq) this.pendingLoadSeq = null;
      throw err;
    }
  }

  async switchSource(
    url: string,
    trackId?: number | null,
  ): Promise<[number, number, number] | null> {
    this.cancelLaneAttachment();
    // A quality switch keeps the same song/timeline. Changing its event identity
    // makes ticks disappear if the renderer supersedes the refresh before its ack.
    const seq = this.activeTrackSeq || ++this.loadSeq;
    const switchSeq = ++this.sourceSwitchSeq;
    const requestId = this.sourceRequestSeq;
    const isCurrent = () =>
      requestId === this.sourceRequestSeq &&
      switchSeq === this.sourceSwitchSeq &&
      (this.activeTrackSeq === 0 || this.activeTrackSeq === seq);
    const proxies = await resolveNativeProxyUrls(url);
    if (!isCurrent()) throw new Error('Source switch was superseded');
    this.syncNativeDohUrls(this.getAddonOrThrow());
    this.getAddonOrThrow().setHttpProxies(proxies);
    let result: [number, number];
    try {
      result = await this.getAddonOrThrow().switchSource(url, trackId ?? null, seq);
    } catch (error) {
      if (!isCurrent()) throw new Error('Source switch was superseded');
      if (
        error instanceof Error &&
        error.message === 'source switch deferred: current track ended'
      ) {
        return null;
      }
      throw error;
    }
    if (!isCurrent()) throw new Error('Source switch was superseded');
    this.state.path = url;
    this.state.audioTrackId = trackId ?? undefined;
    this.state.idle = false;
    this.pendingLoadSeq = null;
    this.activeTrackSeq = seq;
    return [result[0], result[1], seq];
  }

  beginNextSourcePreparation(): number | null {
    const requestId = this.getAddonOrThrow().beginNextSourcePreparation();
    this.nextSourcePreparation = { requestId, canceled: requestId <= 0 };
    return requestId > 0 ? requestId : null;
  }

  cancelNextSourcePreparation(requestId: number): boolean {
    if (this.nextSourcePreparation?.requestId === requestId)
      this.nextSourcePreparation.canceled = true;
    return this.getAddonOrThrow().cancelNextSourcePreparation(requestId);
  }

  async prepareNextSource(
    url: string,
    requestId: number,
    trackId?: number | null,
    normalizationGainDb?: number,
    auxUrls?: string[],
    auxTrackIds?: number[],
    auxiliaryCandidateUrls?: string[][],
  ): Promise<number | null> {
    const seq = ++this.loadSeq;
    // 三路混音过渡会同时打开下一首的人声/伴奏分轨，代理策略与主轨保持一致。
    // 先校验整组映射，不单独过滤 URL，以免音轨编号错位或同地址分轨被合并。
    if (auxUrls != null && !Array.isArray(auxUrls)) throw new Error('无效的过渡分轨音源或音轨编号');
    if (auxTrackIds != null && !Array.isArray(auxTrackIds))
      throw new Error('无效的过渡分轨音源或音轨编号');
    const lanes = Array.from(auxUrls ?? []);
    const tracks = auxTrackIds ? Array.from(auxTrackIds) : lanes.map(() => 0);
    if (
      lanes.length > 2 ||
      lanes.some((item) => typeof item !== 'string' || !item.trim()) ||
      tracks.length !== lanes.length ||
      tracks.some((id) => !Number.isInteger(id) || id < 0 || id > 256)
    )
      throw new Error('无效的过渡分轨音源或音轨编号');
    const candidateUrls = normalizeAudioLaneCandidateUrls(lanes, auxiliaryCandidateUrls);
    if (
      this.nextSourcePreparation &&
      (requestId < this.nextSourcePreparation.requestId ||
        (requestId === this.nextSourcePreparation.requestId && this.nextSourcePreparation.canceled))
    )
      return null;
    const preparation = { requestId, canceled: false };
    this.nextSourcePreparation = preparation;
    const addon = this.getAddonOrThrow();
    const sourceRequestSeq = this.sourceRequestSeq;
    const seekSeq = this.seekSeq;
    const switchSeq = this.sourceSwitchSeq;
    const nativeTrackSeq = this.activeTrackSeq;
    const nativeGeneration = this.activeGeneration;
    const originalUrl = this.state.path;
    const pendingLoadSeq = this.pendingLoadSeq;
    const isCurrent = () =>
      this.nextSourcePreparation === preparation &&
      !preparation.canceled &&
      addon === this.addon &&
      sourceRequestSeq === this.sourceRequestSeq &&
      seekSeq === this.seekSeq &&
      switchSeq === this.sourceSwitchSeq &&
      nativeTrackSeq === this.activeTrackSeq &&
      nativeGeneration === this.activeGeneration &&
      originalUrl === this.state.path &&
      pendingLoadSeq === this.pendingLoadSeq;
    const aux = [...lanes];
    const ids = [...tracks];
    try {
      const proxies = await this.laneProxies([url, ...(candidateUrls?.flat() ?? aux)]);
      if (!isCurrent()) return null;
      this.syncNativeDohUrls(addon);
      addon.setHttpProxies(proxies);
      const prepared = await addon.prepareNextSource(
        url,
        trackId ?? null,
        seq,
        requestId,
        normalizationGainDb ?? 0,
        aux.length > 0 ? aux : null,
        aux.length > 0 ? ids : null,
        ...(candidateUrls !== undefined ? [candidateUrls] : []),
      );
      // 极近 EOF 时，原生可能先发布本次 B 曲目的 file-loaded，再完成准备 Promise。
      // 只允许本次 seq 接管造成的身份变化，用户取消、定位或新请求仍必须拒绝迟到结果。
      const ownTransitionActivated =
        this.nextSourcePreparation === preparation &&
        !preparation.canceled &&
        addon === this.addon &&
        sourceRequestSeq === this.sourceRequestSeq &&
        seekSeq === this.seekSeq &&
        switchSeq === this.sourceSwitchSeq &&
        this.activeTrackSeq === seq &&
        this.state.path === url &&
        this.pendingLoadSeq === null;
      return (isCurrent() || ownTransitionActivated) && prepared ? seq : null;
    } catch (error) {
      if (!isCurrent()) return null;
      throw error;
    }
  }

  async commitPreparedNextSource(transitionMs = 15): Promise<boolean> {
    return await this.getAddonOrThrow().commitPreparedNextSource(transitionMs);
  }

  clearPreparedNextSource(): void {
    if (this.nextSourcePreparation) this.nextSourcePreparation.canceled = true;
    this.getAddonOrThrow().clearPreparedNextSource();
  }

  getTrackList(url?: string) {
    return this.getAddonOrThrow().getTrackList(url);
  }

  play(requestId = this.sourceRequestSeq) {
    return this.enqueue(() => {
      if (requestId !== this.sourceRequestSeq) return;
      if (this.pendingLoadSeq !== null) throw new Error('Audio source is still loading');
      return this.getAddonOrThrow().play();
    });
  }

  async pause(): Promise<void> {
    const requestId = this.sourceRequestSeq;
    await this.enqueue(() => {
      if (requestId === this.sourceRequestSeq) this.getAddonOrThrow().pause();
    });
  }

  async stop(): Promise<void> {
    this.cancelLaneAttachment();
    ++this.sourceRequestSeq;
    this.pendingLoadSeq = ++this.loadSeq;
    this.activeLanes = [];
    this.getAddonOrThrow().stop();
  }

  async seek(time: number): Promise<void> {
    this.cancelLaneAttachment();
    const seq = ++this.seekSeq;
    try {
      // SeekTask has its own latest-request sequence and cancellation checkpoints.
      // Serializing it with ordinary player commands prevents a newer seek from
      // superseding a slow in-flight seek, allowing the obsolete target to surface.
      await this.getAddonOrThrow().seek(time);
    } catch (err) {
      if (seq === this.seekSeq) throw err;
    }
  }

  async setVolume(volume: number): Promise<void> {
    this.state.volume = volume;
    const addon = this.getAddonOrThrow();
    // Native owns the user-volume target and cancels any superseded fade.
    addon.setVolume(volume);
  }

  setSpeed(speed: number) {
    this.state.speed = speed;
    return this.enqueue(() => this.getAddonOrThrow().setSpeed(speed));
  }

  async setEq(gains: number[]): Promise<void> {
    await this.enqueue(() => this.getAddonOrThrow().setEqualizer(gains));
  }

  async setAudioEffect(options: AudioEffectPlaybackOptions | null): Promise<void> {
    const trustedOptions = await normalizeAudioEffectPlaybackOptions(options);
    return this.enqueue(() => this.getAddonOrThrow().setAudioEffect(trustedOptions));
  }

  async getAudioGraph(): Promise<PlayerAudioGraphSnapshot> {
    return await this.getAddonOrThrow().getAudioGraph();
  }

  async inspectDspProvider(providerPath: string): Promise<unknown> {
    const trustedPath = await resolveNativeProviderPath(providerPath);
    if (!trustedPath) throw new Error('Provider 路径无效');
    return await this.getAddonOrThrow().inspectDspProvider(trustedPath);
  }

  async setAudioGraphParameter(patch: PlayerAudioGraphParameterPatch): Promise<void> {
    await this.enqueue(() => this.getAddonOrThrow().setAudioGraphParameter(patch));
  }

  async setAudioGraphPlan(plan: PlayerAudioGraphPlanPatch): Promise<void> {
    await this.enqueue(() => this.getAddonOrThrow().setAudioGraphPlan(plan));
  }

  setAudioOutput(deviceName: string, exclusive: boolean) {
    const nextDevice = deviceName || 'auto';
    return this.enqueue(async () => {
      const nextExclusive = Boolean(exclusive);
      await this.getAddonOrThrow().setAudioOutput(nextDevice, nextExclusive);
      this.state.audioDevice = nextDevice;
      this.state.exclusiveOutput = nextExclusive;
    });
  }

  setAirplayTap(port: number, enabled: boolean): Promise<void> {
    const addon = this.getAddonOrThrow();
    if (!addon.setAirplayTap) {
      return Promise.reject(
        new Error('当前播放器模块没有 AirPlay 音频出口，需要重新构建 echo-audio-player'),
      );
    }
    return this.enqueue(async () => {
      addon.setAirplayTap?.(port, enabled);
    });
  }

  setAirplayEpoch(epoch: number): Promise<void> {
    const addon = this.getAddonOrThrow();
    if (!addon.setAirplayEpoch) return Promise.resolve();
    return this.enqueue(async () => {
      addon.setAirplayEpoch?.(epoch);
    });
  }

  getAirplayTapStats(): AirplayTapStats | null {
    return this.getAddonOrThrow().getAirplayTapStats?.() ?? null;
  }

  getAudioDevices() {
    return this.getAddonOrThrow().getAudioDevices();
  }

  async applyNormalizationGain(gainDb: number): Promise<void> {
    await this.enqueue(() => this.getAddonOrThrow().setNormalizationGain(gainDb));
  }

  setOutputGainDb(db: number): void {
    if (!Number.isFinite(db)) return;
    const bounded = Math.round(Math.max(0, Math.min(6, db)) * 10) / 10;
    this.outputGainDb = bounded;
    // 与 setVolume 一样直发原生，不进串行队列：拖滑杆立即生效，不排在切歌/加载任务之后。
    this.addon?.setOutputGainDb(bounded);
  }

  fade(from: number, to: number, durationMs: number) {
    return this.enqueue(() => this.getAddonOrThrow().fade(from, to, durationMs));
  }

  cancelFade(): void {
    this.getAddonOrThrow().cancelFade();
  }

  pauseWithFade(savedVolume: number, durationMs: number) {
    const requestId = this.sourceRequestSeq;
    return this.enqueue(async () => {
      if (requestId !== this.sourceRequestSeq) return;
      await this.getAddonOrThrow().pauseWithFade(savedVolume, durationMs);
      if (requestId !== this.sourceRequestSeq) return;
      this.getAddonOrThrow().pause();
      this.getAddonOrThrow().setVolume(savedVolume);
    });
  }

  playWithFade(targetVolume: number, durationMs: number, requestId = this.sourceRequestSeq) {
    return this.enqueue(async () => {
      if (requestId !== this.sourceRequestSeq) return;
      if (this.pendingLoadSeq !== null) throw new Error('Audio source is still loading');
      const addon = this.getAddonOrThrow();
      addon.cancelFade();
      // Native playWithFade publishes gain=0 before it unpauses the session. Calling
      // play() first leaks a full-volume device callback and defeats the anti-click fade.
      await addon.playWithFade(targetVolume, durationMs);
    });
  }

  setPauseOnDeviceDisconnect(enabled: boolean): void {
    this.getAddonOrThrow().setPauseOnDeviceDisconnect(Boolean(enabled));
  }

  async setLoopFile(loop: boolean): Promise<void> {
    this.getAddonOrThrow().setLoopFile(loop);
  }

  setStallTimeout(seconds: number): void {
    this.getAddonOrThrow().setStallTimeout(Math.max(0, Math.min(60, Number(seconds) || 0)));
  }

  /** 歌曲过渡设置：无缝 / 淡入淡出 / 智能混音（基础、进阶）。 */
  setTransitionSettings(options: PlayerTransitionSettingsOptions): PlayerTransitionSettings {
    const payload: PlayerTransitionSettingsOptions = {};
    if (options.mode) payload.mode = options.mode;
    if (typeof options.fadeSecs === 'number' && Number.isFinite(options.fadeSecs)) {
      payload.fadeSecs = Math.max(0, Math.min(15, options.fadeSecs));
    }
    if (typeof options.matchTempo === 'boolean') {
      payload.matchTempo = options.matchTempo;
    }
    this.transitionSettings = { ...(this.transitionSettings ?? {}), ...payload };
    return this.getAddonOrThrow().setTransitionSettings(payload);
  }

  getTransitionSettings(): PlayerTransitionSettings {
    return this.getAddonOrThrow().getTransitionSettings();
  }

  getTransitionDiagnostics(): string | null {
    return this.getAddonOrThrow().getTransitionDiagnostics();
  }

  async setNetwork(settings: NetworkSettings): Promise<void> {
    const addon = this.getAddonOrThrow();
    const targetUrl = /^https?:\/\//i.test(this.state.path || '')
      ? String(this.state.path)
      : 'https://gateway.kugou.com/';
    this.syncNativeDohUrls(addon);
    addon.setHttpProxies(await resolveNativeProxyUrls(targetUrl));
    addon.setNetworkTimeout(settings.playerNetworkTimeoutSecs);
    addon.setUserAgent?.(settings.playerUserAgent);
  }

  /** 将当前 DoH 地址列表同步到原生播放器；旧 .node 不支持列表时退回首个地址。 */
  private syncNativeDohUrls(addon: PlayerAddon): void {
    const urls = getDohResolverUrls();
    if (addon.setDohUrls) {
      addon.setDohUrls(urls);
      return;
    }
    addon.setDohUrl?.(urls[0] ?? '');
  }

  /** 清空原生播放器共享的 DoH 解析缓存；系统唤醒后调用，避免沿用睡眠前的解析结果。 */
  clearNativeDohCache(): void {
    try {
      this.addon?.clearDohCache?.();
    } catch (error) {
      log.warn('[PlayerController] failed to clear native DoH cache', error);
    }
  }

  private async loadFileWithResolvedProxy(
    url: string,
    seq: number,
    startPosition?: number,
    lanes?: string[],
    options?: AudioLaneOptions,
  ) {
    const candidateUrls = lanes
      ? normalizeAudioLaneCandidateUrls(lanes, options?.candidateUrls)
      : undefined;
    const proxies = lanes
      ? await this.laneProxies(candidateUrls?.flat() ?? lanes)
      : await resolveNativeProxyUrls(url);
    if (this.pendingLoadSeq !== seq) return;
    const addon = this.getAddonOrThrow();
    this.syncNativeDohUrls(addon);
    addon.setHttpProxies(proxies);
    if (lanes) {
      await addon.loadLanes(
        lanes,
        seq,
        startPosition,
        options?.trackIds,
        ...(candidateUrls !== undefined ? [candidateUrls] : []),
      );
    } else await addon.loadFile(url, seq, startPosition);
    this.acceptCompletedLoad(seq);
    if (this.activeTrackSeq === seq) this.activeLanes = lanes ?? [];
  }

  private async loadMkvTrackWithResolvedProxy(
    url: string,
    trackId: number,
    seq: number,
    startPosition?: number,
  ) {
    const proxies = await resolveNativeProxyUrls(url);
    if (this.pendingLoadSeq !== seq) return;
    const addon = this.getAddonOrThrow();
    this.syncNativeDohUrls(addon);
    addon.setHttpProxies(proxies);
    await addon.loadMkvTrack(url, trackId, seq, startPosition);
    this.acceptCompletedLoad(seq);
  }

  private acceptCompletedLoad(seq: number) {
    // Promise completion and the event bridge can arrive in either order.
    if (this.pendingLoadSeq !== seq) return;
    this.pendingLoadSeq = null;
    this.activeTrackSeq = seq;
    this.activeGeneration = 0;
  }

  configureSpectrum(options?: unknown) {
    return this.getAddonOrThrow().configureSpectrum(options);
  }

  getSpectrumStatus() {
    return this.getAddonOrThrow().getSpectrumStatus();
  }

  getSpectrumSnapshot() {
    return this.getAddonOrThrow().getSpectrumSnapshot();
  }

  private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const run = this.commandQueue.catch(() => undefined).then(operation);
    this.commandQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private getAddonOrThrow(): PlayerAddon {
    if (!this.addon) throw new Error('player addon not initialized');
    return this.addon;
  }

  private applyNativePlaybackState(nativeState: Partial<PlayerState>): void {
    const next = { ...this.state };
    if (typeof nativeState.timePos === 'number') next.timePos = nativeState.timePos;
    if (typeof nativeState.playing === 'boolean') next.playing = nativeState.playing;
    if (typeof nativeState.paused === 'boolean') next.paused = nativeState.paused;
    if (typeof nativeState.duration === 'number') next.duration = nativeState.duration;
    this.state = next;
  }

  private shouldAcceptAddonEvent(event: PlayerAddonEvent): boolean {
    const trackSeq = Number(event.trackSeq);
    if (!Number.isFinite(trackSeq) || trackSeq <= 0) return true;

    if (this.pendingLoadSeq !== null) {
      return trackSeq === this.pendingLoadSeq;
    }

    if (this.activeTrackSeq > 0 && trackSeq < this.activeTrackSeq) return false;
    if (this.activeTrackSeq > 0 && trackSeq === this.activeTrackSeq) {
      const generation = Number(event.generation);
      if (
        Number.isFinite(generation) &&
        generation > 0 &&
        this.activeGeneration > 0 &&
        generation < this.activeGeneration
      ) {
        return false;
      }
    }

    return true;
  }

  private rememberAcceptedAddonEventContext(event: PlayerAddonEvent): void {
    const trackSeq = Number(event.trackSeq);
    const generation = Number(event.generation);
    if (Number.isFinite(trackSeq) && trackSeq > 0 && trackSeq >= this.activeTrackSeq) {
      if (trackSeq > this.activeTrackSeq) this.activeGeneration = 0;
      this.activeTrackSeq = trackSeq;
    }
    if (
      Number.isFinite(generation) &&
      generation > 0 &&
      (!Number.isFinite(trackSeq) || trackSeq <= 0 || trackSeq === this.activeTrackSeq)
    ) {
      this.activeGeneration = Math.max(this.activeGeneration, generation);
    }
  }

  private handleAddonEvent(event: PlayerAddonEvent): void {
    this.observeNativeEventDelivery(event);
    if (!this.shouldAcceptAddonEvent(event)) return;
    const previousTrackSeq = this.activeTrackSeq;
    const previousGeneration = this.activeGeneration;
    this.rememberAcceptedAddonEventContext(event);
    // 自动过渡/原生 seek 也能绕过 JS 命令入口；取消仍指向旧附加捕获的 seq。
    if (
      previousTrackSeq !== this.activeTrackSeq ||
      (previousGeneration > 0 && previousGeneration !== this.activeGeneration)
    )
      this.cancelLaneAttachment();

    switch (event.event) {
      case 'time-update':
        if (typeof event.time === 'number') {
          this.state.timePos = event.time;
          this.emit('time-update', {
            time: event.time,
            trackSeq: event.trackSeq,
            generation: event.generation,
          });
        }
        break;
      case 'seek':
        this.cancelLaneAttachment();
        this.emit('seek-state-change', {
          active: true,
          time: event.time,
          trackSeq: event.trackSeq,
          generation: event.generation,
        });
        break;
      case 'seeked':
        if (typeof event.time === 'number') {
          this.state.timePos = event.time;
          this.emit('seeked', event.time);
        }
        this.emit('seek-state-change', {
          active: false,
          time: event.time,
          trackSeq: event.trackSeq,
          generation: event.generation,
        });
        break;
      case 'playback-restart':
        if (typeof event.time === 'number') {
          this.state.timePos = event.time;
        }
        log.info('[PlayerController]', 'playback restart', {
          time: event.time,
          reason: event.reason,
        });
        this.emit('playback-restart', {
          time: event.time,
          reason: event.reason,
        });
        if (event.reason === 'seek') {
          this.emit('seek-state-change', {
            active: false,
            time: event.time,
            trackSeq: event.trackSeq,
            generation: event.generation,
          });
        }
        break;
      case 'duration-change':
        if (typeof event.duration === 'number') {
          this.state.duration = event.duration;
          this.emit('duration-change', event.duration);
        }
        break;
      case 'file-loaded':
        // 原生自动过渡的原声地址用于后续附加的整组代理校验，不能沿用上一首。
        if (typeof event.path === 'string' && event.path.trim()) this.state.path = event.path;
        this.emit('seek-state-change', {
          active: false,
          trackSeq: event.trackSeq,
          generation: event.generation,
        });
        if (typeof event.seq === 'number' && Number.isFinite(event.seq) && event.seq > 0) {
          this.activeTrackSeq = event.seq;
          if (this.pendingLoadSeq === event.seq) this.pendingLoadSeq = null;
        } else if (
          typeof event.trackSeq === 'number' &&
          Number.isFinite(event.trackSeq) &&
          event.trackSeq > 0
        ) {
          this.activeTrackSeq = event.trackSeq;
          if (this.pendingLoadSeq === event.trackSeq) this.pendingLoadSeq = null;
        }
        if (typeof event.time === 'number' && Number.isFinite(event.time)) {
          this.state.timePos = event.time;
        }
        this.emit('file-loaded', {
          path: event.path,
          seq: event.seq,
          trackSeq: event.trackSeq,
          generation: event.generation,
          // Song transitions start the incoming track at its cue point.
          transition: event.transition,
          capabilities: event.capabilities,
          startTime:
            typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : undefined,
        });
        break;
      case 'state-change':
        if (event.state) this.applyNativePlaybackState(event.state);
        this.emit('state-change', {
          ...this.currentState,
          trackSeq: event.trackSeq,
          generation: event.generation,
        } satisfies PlayerStateChangePayload);
        break;
      case 'playback-end':
        this.state.playing = false;
        this.state.paused = true;
        this.emit('playback-end', event.reason || 'eof', {
          trackSeq: event.trackSeq,
          generation: event.generation,
        });
        break;
      case 'stalled':
        if (typeof event.time === 'number') {
          this.emit('stalled', event.time);
        }
        break;
      case 'core-state-change':
        this.logCoreStateChange(event);
        this.emit('core-state-change', {
          state: event.coreState,
          reason: event.reason,
          trackSeq: event.trackSeq,
          generation: event.generation,
        });
        break;
      case 'ao-state-change':
        this.logAoStateChange(event);
        this.emit('ao-state-change', {
          paused: event.aoPaused,
          reason: event.aoReason,
          bufferingState: event.aoBufferingState,
          bufferedSecs: event.aoBufferedSecs,
          targetSecs: event.aoTargetSecs,
          trackSeq: event.trackSeq,
          generation: event.generation,
        });
        break;
      case 'packet-cache-stats':
        this.emit('packet-cache-stats', event.packetCache);
        break;
      case 'audio-output-stats':
        this.logAudioOutputStats(event);
        this.emit('audio-output-stats', event.outputStats);
        break;
      case 'audio-graph-change':
        this.emit('audio-graph-change', event.audioGraph);
        break;
      case 'audio-device-list-changed':
        this.emit('audio-device-list-changed', {
          devices: event.devices || [],
          deviceChangeKind: event.deviceChangeKind,
          disconnectedDevices: event.disconnectedDevices || [],
        });
        break;
      case 'error':
        if (event.errorCode === 'seek') {
          this.emit('seek-state-change', {
            active: false,
            trackSeq: event.trackSeq,
            generation: event.generation,
          });
        }
        this.emit('error', {
          message: event.message || 'player error',
          errorCode: event.errorCode,
          reason: event.reason,
          trackSeq: event.trackSeq,
          generation: event.generation,
        } satisfies PlayerErrorPayload);
        break;
    }
  }

  private observeNativeEventDelivery(event: PlayerAddonEvent): void {
    const eventId = Number(event.eventId);
    const droppedEvents = Number(event.droppedEvents);
    const droppedCriticalEvents = Number(event.droppedCriticalEvents);
    const hasNewDrops =
      Number.isFinite(droppedEvents) && droppedEvents > this.lastNativeDroppedEvents;
    const hasNewCriticalDrops =
      Number.isFinite(droppedCriticalEvents) &&
      droppedCriticalEvents > this.lastNativeDroppedCriticalEvents;

    if (hasNewDrops) {
      log[hasNewCriticalDrops ? 'error' : 'warn'](
        '[PlayerController]',
        hasNewCriticalDrops
          ? 'native audio event delivery dropped critical messages'
          : 'native audio event delivery dropped telemetry messages',
        {
          eventId: Number.isFinite(eventId) ? eventId : undefined,
          droppedEvents: Number.isFinite(droppedEvents) ? droppedEvents : undefined,
          droppedCriticalEvents: Number.isFinite(droppedCriticalEvents)
            ? droppedCriticalEvents
            : undefined,
        },
      );
    }
    if (Number.isFinite(droppedEvents) && droppedEvents >= 0) {
      this.lastNativeDroppedEvents = Math.max(this.lastNativeDroppedEvents, droppedEvents);
    }
    if (Number.isFinite(droppedCriticalEvents) && droppedCriticalEvents >= 0) {
      this.lastNativeDroppedCriticalEvents = Math.max(
        this.lastNativeDroppedCriticalEvents,
        droppedCriticalEvents,
      );
    }
  }

  private logCoreStateChange(event: PlayerAddonEvent): void {
    const payload = {
      state: event.coreState,
      reason: event.reason,
    };
    if (event.reason?.startsWith('ao-')) {
      log.debug('[PlayerController]', 'core state changed', payload);
      return;
    }
    log.info('[PlayerController]', 'core state changed', payload);
  }

  private logAoStateChange(event: PlayerAddonEvent): void {
    const key = [
      event.trackSeq ?? '',
      event.generation ?? '',
      event.aoPaused ? 1 : 0,
      event.aoReason ?? '',
    ].join('|');
    const now = Date.now();

    if (key === this.lastAoStateLogKey && now - this.lastAoStateLogAt < AO_STATE_LOG_INTERVAL_MS) {
      return;
    }

    this.lastAoStateLogKey = key;
    this.lastAoStateLogAt = now;
    log.debug('[PlayerController]', 'AO state changed', {
      paused: event.aoPaused,
      reason: event.aoReason,
      bufferingState: event.aoBufferingState,
      bufferedSecs: event.aoBufferedSecs,
      targetSecs: event.aoTargetSecs,
    });
  }

  private logAudioOutputStats(event: PlayerAddonEvent): void {
    const stats = event.outputStats;
    if (!stats) return;
    const key = [
      stats.backend,
      stats.bufferMode,
      stats.bufferFrames,
      stats.aoBufferTargetSecs,
      stats.aoRequestFrames,
    ].join('|');
    if (key === this.lastOutputBufferLogKey) return;
    this.lastOutputBufferLogKey = key;
    log.debug('[PlayerController]', 'audio output buffer changed', stats);
  }

  private resolveAddonPath(): string | null {
    const candidates = app.isPackaged
      ? [path.join(process.resourcesPath, 'native', 'echo-audio-player.node')]
      : [
          path.join(__dirname, '../../native/echo-audio-player/echo-audio-player.node'),
          path.join(process.cwd(), 'native/echo-audio-player/echo-audio-player.node'),
        ];
    return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
  }

  private loadAddon(): PlayerAddon {
    const addonPath = this.resolveAddonPath();
    if (addonPath) return nativeRequire(addonPath) as PlayerAddon;
    return nativeRequire(path.join(process.cwd(), 'native/echo-audio-player')) as PlayerAddon;
  }
}
