/**
 * 宿主输出会话门面与路由协调者。
 *
 * 职责边界：
 * - 本类只持有跨协议共享的路由状态（mode/link/sessionToken/routeEpoch/commands 串行队列）、
 *   本机路由切换、公共 snapshot/targets 聚合与 IPC 门面薄委托；
 * - DLNA / AirPlay / 小米音箱各自的设备发现缓存、握手连接、轮询/监视定时器、订阅退订与协议专属控制，
 *   全部由 `drivers/` 下对应的 `DlnaSessionDriver` / `AirplaySessionDriver` / `XiaomiSessionDriver` 承担；
 * - 驱动通过 `SessionDriverContext`（由本类实现）读写共享会话字段与请求 publish/loseLink/stopRemote，
 *   共享串行队列 `runRoute` / `commands` 仍单点收敛在本类。
 * 断线暂停并保留队列，不自动改回本机外放。
 */
import type {
  OutputInitialMedia,
  OutputSessionSnapshot,
  OutputTargetEntry,
} from '../../shared/playbackOutput';
import { CommandGate } from './commandGate';
import { DlnaSessionDriver } from './drivers/dlnaSessionDriver';
import { AirplaySessionDriver } from './drivers/airplaySessionDriver';
import { XiaomiSessionDriver } from './drivers/xiaomiSessionDriver';
import { VOLUME_GUARD_MS, defaultSchedule } from './drivers/driverUtils';
import { RemoteMediaDriverBase } from './drivers/remoteMediaDriverBase';
import type {
  AirplayScanStats,
  BeginRouteSessionInput,
  DriverStatePayload,
  HostTrackMeta,
  OutputHostDeps,
  RemoteMediaDriver,
  RouteMode,
  SessionDriverContext,
  SessionPlaybackPatch,
  SessionProtocolDriver,
} from './drivers/types';
import type { DlnaDeviceEntry } from './drivers/types';
import type { XiaomiDeviceInfo } from '../../shared/xiaomiCast';
import type { AirplayDeviceInfo, DlnaDescriptionFailure } from './drivers/types';

// 保持原有从 outputHost 导入公共类型的模块（如 IPC）无需修改路径。
export type {
  LocalTransport,
  AirplayDeviceInfo,
  AirplayStatus,
  AirplayControl,
  GenaPort,
  HostTrackMeta,
  OutputHostDeps,
  DlnaDescriptionFailure,
} from './drivers/types';

export class OutputHost implements SessionDriverContext {
  readonly now: () => number;
  readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  readonly commands = new CommandGate();
  private routeTail: Promise<void> = Promise.resolve();
  /** 装载只串行校验路由，不占用交接队列；装载期间仍禁止投放接管。 */
  private localPlaybackFlights = 0;
  shuttingDown = false;
  private shutdownFlight: Promise<void> | null = null;
  volumes = new Map<string, number>();

  private readonly dlnaDriver: DlnaSessionDriver;
  private readonly airplayDriver: AirplaySessionDriver;
  private readonly xiaomiDriver: XiaomiSessionDriver;
  private readonly sessionDrivers: SessionProtocolDriver[];

  private localDevices: OutputTargetEntry[] = [];
  mode: RouteMode = 'local';
  link: 'up' | 'lost' = 'up';
  private enabled = false;
  browsing = false;
  routeEpoch = 0;
  sessionToken = 0;
  targetId: string | null = null;
  targetName = '';
  trackMeta: HostTrackMeta = {};
  originalUrl = '';
  mediaSessionId = 'output';
  activeToken: string | null = null;
  playing = false;
  position = 0;
  duration = 0;
  trackSeq = 0;
  playerTrackSeq = 0;
  deviceVolume: number | null = null;
  savedLocalVolume: number | null = null;
  volumeGuardUntil = 0;
  takenOver = false;
  offlineStreak = 0;
  diagnostics = '网络播放未开启';
  sourceStale = false;
  private refreshFlight: Promise<OutputTargetEntry[]> | null = null;

  constructor(readonly deps: OutputHostDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? (() => {});
    this.dlnaDriver = new DlnaSessionDriver(this);
    this.airplayDriver = new AirplaySessionDriver(this);
    this.xiaomiDriver = new XiaomiSessionDriver(this);
    this.sessionDrivers = [this.dlnaDriver, this.airplayDriver, this.xiaomiDriver];
  }

  private driverForMode(mode: RouteMode): SessionProtocolDriver | undefined {
    return this.sessionDrivers.find((driver) => driver.protocol === mode);
  }

  /** 当前远端原曲驱动（仅 dlna / xiaomi 时非空），宿主公共控制只面向统一契约。 */
  private get activeRemote(): RemoteMediaDriver | null {
    const driver = this.driverForMode(this.mode);
    return driver instanceof RemoteMediaDriverBase ? driver : null;
  }

  /** 当前活动后端兼容访问（供 setTrackMeta 与既有运行时/测试读取），由各驱动自持。 */
  get backend() {
    return this.activeRemote?.backend ?? null;
  }

  private assertLocalPlayback(): void {
    if (this.shuttingDown || this.mode !== 'local')
      throw new Error('多路播放仅支持本地输出，请先断开投放');
  }

  /** 只校验当前路由，立即取消旧解码；不等待装载或连接队列。 */
  beginLocalSourceChange<T>(task: () => T): T {
    this.assertLocalPlayback();
    return task();
  }

  runLocalPlayback<T>(task: () => Promise<T>): Promise<T> {
    return this.runRoute(async () => {
      this.assertLocalPlayback();
      this.localPlaybackFlights += 1;
      // 用对象包裹装载 Promise，路由队列只等待启动校验，不等待网络打开。
      // 保留在途计数，避免慢装载未结束时投放接管原生输出。
      const flight = Promise.resolve()
        .then(task)
        .finally(() => {
          this.localPlaybackFlights -= 1;
        });
      return { flight };
    }).then(({ flight }) => flight);
  }

  get ownsTransport(): boolean {
    return this.mode === 'dlna' || this.mode === 'xiaomi';
  }

  get suppressLocalPlaybackEvents(): boolean {
    return this.ownsTransport;
  }

  get airplayActive(): boolean {
    return !this.shuttingDown && this.mode === 'airplay' && this.link === 'up';
  }

  get wantsScan(): boolean {
    return !this.shuttingDown && this.enabled;
  }

  /** 是否真的在扫描：由各协议扫描生命周期标志聚合，不依赖 diagnostics 文案猜测。 */
  get searching(): boolean {
    return this.wantsScan && this.sessionDrivers.some((driver) => driver.scanningActive);
  }

  get diagnosticMessage(): string {
    return this.diagnostics;
  }

  setEnabled(enabled: boolean): void {
    if (this.shuttingDown) return;
    this.enabled = enabled;
    this.airplayDriver.noteEnabledChanged(enabled, this.browsing);
    if (!enabled) {
      this.diagnostics = '网络播放未开启';
    }
    this.publish();
  }

  setBrowsing(open: boolean): void {
    if (this.shuttingDown) return;
    this.browsing = open;
    this.publish();
  }

  setTrackMeta(meta: HostTrackMeta): void {
    if (this.shuttingDown) return;
    this.trackMeta = { ...meta };
    if (this.backend) void this.backend.setTrackMeta(this.trackMeta);
  }

  noteDlnaScanning(scanning: boolean): void {
    this.dlnaDriver.noteScanning(scanning);
  }

  noteDlnaDescriptionFailures(failures: DlnaDescriptionFailure[]): void {
    this.dlnaDriver.noteDescriptionFailures(failures);
  }

  noteDlnaDevices(entries: DlnaDeviceEntry[]): void {
    this.dlnaDriver.noteDevices(entries);
  }

  removeDlnaDevice(usn: string): void {
    this.dlnaDriver.removeDevice(usn);
  }

  noteXiaomiDevices(devices: XiaomiDeviceInfo[]): void {
    this.xiaomiDriver.noteDevices(devices);
  }

  refreshXiaomiDevices(): Promise<void> {
    return this.xiaomiDriver.refreshDevices();
  }

  notifyXiaomiAuthChanged(): void {
    this.xiaomiDriver.notifyAuthChanged();
  }

  noteAirplayDevices(
    devices: AirplayDeviceInfo[],
    options: { pruneMissing?: boolean } = {},
  ): AirplayScanStats {
    return this.airplayDriver.noteDevices(devices, options);
  }

  async refresh(): Promise<OutputTargetEntry[]> {
    if (this.refreshFlight) return this.refreshFlight;
    this.refreshFlight = this.refreshNow().finally(() => {
      this.refreshFlight = null;
    });
    return this.refreshFlight;
  }

  private async refreshNow(): Promise<OutputTargetEntry[]> {
    if (this.wantsScan) {
      this.diagnostics = '正在搜索投放设备...';
      this.publish();
    }
    if (this.deps.local.getAudioDevices) {
      try {
        const devices = await this.deps.local.getAudioDevices();
        if (this.shuttingDown) return this.targets();
        this.localDevices = devices.map((device) => ({
          targetId: `local:${device.name}`,
          protocol: 'local' as const,
          displayName: device.description || device.name,
          lastSeenAt: this.now(),
          connection: { connected: this.mode === 'local', available: true },
        }));
      } catch (error) {
        this.log('warn', `读取本机设备失败: ${String(error)}`);
      }
    }
    if (this.shuttingDown) return this.targets();
    if (this.wantsScan && this.deps.airplay?.available) {
      this.airplayDriver.startScan();
    } else if (
      this.wantsScan &&
      this.mode === 'local' &&
      this.deps.airplay &&
      !this.deps.airplay.available
    ) {
      this.diagnostics = this.deps.native
        ? 'AirPlay 发送模块尚未构建，不能把发现或 SETUP 当成正在播放'
        : 'DLNA 与 AirPlay 发送模块都尚未构建';
    } else if (
      this.wantsScan &&
      this.mode === 'local' &&
      !this.deps.native &&
      this.dlnaDriver.targetCount === 0
    ) {
      this.diagnostics = 'DLNA 模块尚未构建';
    }
    if (this.wantsScan && this.deps.xiaomi?.available) {
      await this.xiaomiDriver.refreshDevices();
    } else if (!this.deps.xiaomiAuthStatus?.()?.loggedIn && this.xiaomiDriver.targetCount > 0) {
      this.xiaomiDriver.clearTargets();
    }
    this.publish();
    return this.targets();
  }

  targets(): OutputTargetEntry[] {
    return [
      ...this.localDevices,
      ...this.sessionDrivers.flatMap((driver) => driver.targetEntries()),
    ];
  }

  snapshot(): OutputSessionSnapshot {
    const protocol = this.mode;
    const driver = this.driverForMode(protocol);
    return {
      sessionId: protocol === 'local' ? 'local' : `${protocol}:${this.routeEpoch}`,
      routeEpoch: this.routeEpoch,
      protocol,
      targetId: protocol === 'local' ? null : this.targetId,
      displayName: protocol === 'local' ? '' : this.targetName,
      state:
        this.link === 'lost'
          ? 'paused'
          : this.playing
            ? 'playing'
            : protocol === 'local'
              ? 'idle'
              : 'paused',
      trackGeneration: this.trackSeq,
      positionSec: this.position,
      observedAt: this.now(),
      clockAccuracy: protocol === 'local' ? 'accurate' : 'approximate',
      durationSec: this.duration || null,
      actualFormat: driver?.actualFormat ?? null,
      volume: this.deviceVolume,
      capabilities: {
        pause: protocol !== 'local',
        seek: driver ? driver.seekCapability : 'none',
        volume: protocol !== 'local',
        mute: false,
        rate: false,
        position: protocol === 'local' ? 'accurate' : 'approximate',
        nextUri: false,
        gapless: false,
        dsp: protocol === 'airplay',
        spectrum: protocol === 'local' || protocol === 'airplay',
        relayed: driver?.relayedSupported ? Boolean(this.activeToken) : undefined,
      },
    };
  }

  /** 连接和释放共享原生发送器，按请求顺序交接，失败不能阻塞后续切换。 */
  runRoute<T>(task: () => Promise<T>): Promise<T> {
    const flight = this.routeTail.then(task);
    this.routeTail = flight.then(
      () => undefined,
      () => undefined,
    );
    return flight;
  }

  canceledConnection(): { ok: false; error: string } {
    return { ok: false, error: '应用正在退出，连接已取消' };
  }

  connect(
    targetId: string,
    pin?: string,
    initialMedia?: OutputInitialMedia,
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.shuttingDown) return Promise.resolve(this.canceledConnection());
    return this.runRoute(() => this.connectBody(targetId, pin, initialMedia));
  }

  private async connectBody(
    targetId: string,
    pin?: string,
    initialMedia?: OutputInitialMedia,
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.shuttingDown) return this.canceledConnection();
    if (targetId.startsWith('local:')) {
      const name = targetId.slice('local:'.length);
      await this.activateLocalBody('user');
      if (this.shuttingDown) return this.canceledConnection();
      await this.deps.local.setAudioOutput?.(name, false);
      if (this.shuttingDown) return this.canceledConnection();
      this.diagnostics = '已切回本机';
      this.publish();
      return { ok: true };
    }
    if (this.localPlaybackFlights > 0 || this.deps.local.multiSource?.())
      return { ok: false, error: '多路播放仅支持本地输出，请先停止多路播放' };
    for (const driver of this.sessionDrivers) {
      const connected = await driver.connectTarget(targetId, { pin, initialMedia });
      if (connected) return connected;
    }
    return { ok: false, error: '设备不在当前发现结果里' };
  }

  activateLocal(reason: 'user' | 'switch' = 'user'): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    return this.runRoute(async () => {
      if (!this.shuttingDown) await this.activateLocalBody(reason);
    });
  }

  private async activateLocalBody(reason: 'user' | 'switch'): Promise<void> {
    const resume = reason === 'user' && this.mode !== 'local';
    const url = this.originalUrl;
    const position = this.position;
    const wasPlaying = this.playing;
    const volume = this.savedLocalVolume;
    await this.stopRemote(true);
    if (this.shuttingDown) return;
    this.mode = 'local';
    this.link = 'up';
    this.targetId = null;
    this.targetName = '';
    this.takenOver = false;
    if (volume != null) {
      try {
        await this.deps.local.setVolume(volume);
      } catch (error) {
        this.log('warn', `恢复本机音量失败: ${String(error)}`);
      }
    }
    if (!this.shuttingDown && resume && url) {
      const loaded = await this.deps.local.loadFile(url);
      if (this.shuttingDown) return;
      if (loaded && position > 0) await this.deps.local.seek(position);
      if (!this.shuttingDown && wasPlaying) await this.deps.local.play();
    }
    this.diagnostics = '本机播放';
    this.publish();
  }

  beginSourceChange(): number {
    const id = this.commands.bump();
    try {
      this.deps.local.beginSourceChange();
    } catch (error) {
      this.log('warn', `本机切源序号失败: ${String(error)}`);
    }
    return id;
  }

  load(url: string, requestId?: number, trackId?: number | null, startPositionSec?: number) {
    if (this.shuttingDown || !this.ownsTransport) return Promise.resolve(null);
    if (requestId != null && requestId !== this.commands.current) return Promise.resolve(null);
    return this.commands.run((generation) => {
      const driver = this.activeRemote;
      if (!driver) return Promise.resolve(null);
      return driver.loadBody(url, generation, requestId, trackId, undefined, startPositionSec);
    });
  }

  async switchSource(
    url: string,
    trackId?: number | null,
  ): Promise<[number, number, number] | null> {
    if (this.shuttingDown || !this.ownsTransport) return null;
    this.commands.bump();
    return this.commands.run(async (generation) => {
      const driver = this.activeRemote;
      if (!driver) return null;
      const position = this.position;
      const wasPlaying = this.playing;
      // 把当前位置作为单次偏移起点传给驱动：小米中转直接下发字节偏移流（只推一次流），
      // 直链在 loadAt 入口消费后不残留；DLNA 不支持偏移 load 时回到 0 由下方 seek 补齐。
      const loaded = await driver.loadBody(
        url,
        generation,
        generation,
        trackId,
        undefined,
        position > 0.5 ? position : undefined,
      );
      if (!loaded || generation !== this.commands.current) return null;
      // 公网直链等禁用 seek 的输出绝不二次 seek（否则 XiaomiBackend.seek 直接抛错撕裂状态）；
      // 已按偏移起播且实际落点与目标差值 <=1s 时也无需二次 seek 重推。
      if (
        position > 0 &&
        !driver.seekDisabled &&
        Math.abs(this.position - position) > 1 &&
        generation === this.commands.current
      ) {
        await driver.seekBody(position, generation);
      }
      if (generation !== this.commands.current) return null;
      if (wasPlaying && !this.takenOver) await driver.playBody(generation);
      return [position, loaded.duration, loaded.seq];
    });
  }

  play() {
    if (this.shuttingDown) return Promise.resolve();
    if (this.airplayActive) return this.resumeAirplay();
    const driver = this.activeRemote;
    if (!driver) return Promise.resolve();
    return this.commands.run((generation) => driver.playBody(generation));
  }

  pause() {
    if (this.shuttingDown) return Promise.resolve();
    if (this.airplayActive) return this.pauseAirplay();
    const driver = this.activeRemote;
    if (!driver) return Promise.resolve();
    return this.commands.run((generation) => driver.pauseBody(generation));
  }

  stop() {
    if (this.shuttingDown) return Promise.resolve();
    if (this.airplayActive) return this.stopAirplay();
    const driver = this.activeRemote;
    if (!driver) return Promise.resolve();
    return this.commands.run((generation) => driver.stopBody(generation));
  }

  seek(time: number) {
    if (this.shuttingDown) return Promise.resolve();
    if (this.airplayActive) return this.seekAirplay(time);
    const driver = this.activeRemote;
    if (!driver) return Promise.resolve();
    // 不支持进度跳转的输出（如小米公网直链）在主进程兜底安全忽略，不抛错刷 IPC error 日志。
    if (driver.seekDisabled) {
      return Promise.resolve();
    }
    return this.commands.run((generation) => driver.seekBody(time, generation));
  }

  setVolume(volume: number) {
    if (this.shuttingDown) return Promise.resolve();
    if (this.airplayActive) return this.setAirplayVolume(volume);
    const driver = this.activeRemote;
    if (!driver) return Promise.resolve();
    return this.commands.run((generation) => driver.volumeBody(volume, generation));
  }

  async getState() {
    if (!this.ownsTransport && !this.airplayActive) return null;
    return this.statePayload();
  }

  airplayDelaySec(): number {
    return this.airplayDriver.delaySec();
  }

  async prepareAirplayTrack(): Promise<void> {
    return this.airplayDriver.prepareTrack();
  }

  async resumeAirplay(): Promise<void> {
    return this.airplayDriver.resume();
  }

  async pauseAirplay(): Promise<void> {
    return this.airplayDriver.pause();
  }

  async stopAirplay(): Promise<void> {
    return this.airplayDriver.stop();
  }

  async seekAirplay(seconds: number): Promise<void> {
    return this.airplayDriver.seek(seconds);
  }

  async setAirplayVolume(volume: number): Promise<void> {
    return this.airplayDriver.setVolume(volume);
  }

  probeAirplayPlayback(label: string): void {
    this.airplayDriver.probePlayback(label);
  }

  sessionView() {
    return {
      snapshot: this.snapshot(),
      targets: this.targets(),
      diagnostics: this.diagnostics,
      searching: this.searching,
      xiaomiAuth: this.deps.xiaomiAuthStatus?.() ?? null,
    };
  }

  /** GENA 通知。携带 SID 时校验当前订阅归属，旧会话的回调在替换 backend 后也会被拒绝。 */
  ingestLastChange(xml: string, sid?: string): void {
    this.dlnaDriver.ingestLastChange(xml, sid);
  }

  /** 退出时只停止远端，不恢复本机外放。 */
  shutdown(): Promise<void> {
    if (this.shutdownFlight) return this.shutdownFlight;
    this.shuttingDown = true;
    for (const driver of this.sessionDrivers) driver.onShutdown();
    this.sessionToken += 1;
    this.commands.bump();
    this.stopTimers();
    this.shutdownFlight = this.runRoute(async () => {
      await this.stopRemote(true);
      this.mode = 'local';
      this.link = 'up';
      this.targetId = null;
      this.targetName = '';
    });
    return this.shutdownFlight;
  }

  async clearRecords(): Promise<void> {
    this.volumes.clear();
    await this.deps.airplay?.clearRecords?.();
    this.diagnostics = '已清除设备音量和配对记录';
    this.publish();
  }

  /** 测试和运行时共用的一次状态轮询：按当前协议分发给对应驱动。 */
  async pollOnce(): Promise<void> {
    if (this.shuttingDown || this.link !== 'up') return;
    await this.driverForMode(this.mode)?.pollOnce();
  }

  loseLink(reason: string): Promise<void> {
    const token = this.sessionToken;
    return this.runRoute(async () => {
      if (!this.shuttingDown && token === this.sessionToken) await this.loseLinkBody(reason);
    });
  }

  private async loseLinkBody(reason: string): Promise<void> {
    if (!this.ownsTransport || this.link === 'lost') return;
    const authExpired = reason === 'auth-expired';
    const message = authExpired
      ? this.deps.xiaomiAuthStatus?.()?.lastError?.trim() || '小米登录已失效，请重新登录'
      : '设备已断开，已暂停并保留队列。不会自动改回本机播放';
    this.setLinkLost(message);
    this.commands.bump();
    this.stopTimers();
    for (const driver of this.sessionDrivers) await driver.onLoseLink();
    this.deps.media?.revokeSession(this.mediaSessionId);
    this.activeToken = null;
    this.emitPlayer('state-change', this.statePayload());
    this.emitOutput({
      type: 'session-ended',
      payload: { reason, lastKnownPositionSec: this.position, message },
    });
    this.publish();
  }

  loseAirplay(reason: string, token = this.sessionToken): Promise<void> {
    return this.airplayDriver.lose(reason, token);
  }

  async stopRemote(clearUrl: boolean): Promise<void> {
    this.commands.bump();
    this.sessionToken += 1;
    this.stopTimers();
    for (const driver of this.sessionDrivers) {
      await driver.stopSession();
    }
    this.deps.media?.revokeSession(this.mediaSessionId);
    this.activeToken = null;
    this.playing = false;
    this.playerTrackSeq = 0;
    this.mode = 'local';
    this.link = 'up';
    this.targetId = null;
    this.targetName = '';
    if (clearUrl) this.originalUrl = '';
  }

  stopTimers(): void {
    for (const driver of this.sessionDrivers) driver.stopTimers();
  }

  schedule(fn: () => void, ms: number): { cancel(): void } {
    return (this.deps.schedule ?? defaultSchedule)(fn, ms);
  }

  emptyScanDiagnostics(requester: RouteMode): string {
    for (const driver of this.sessionDrivers) {
      const text = driver.diagnosticsOnEmptyScan(requester);
      if (text) return text;
    }
    return '未发现 AirPlay / DLNA 设备，请确认设备在同一局域网且 AirPlay 接收器已允许当前网络访问';
  }

  setDiagnostics(message: string): void {
    this.diagnostics = message;
  }

  updateTrackMeta(patch: Partial<HostTrackMeta>): void {
    this.trackMeta = { ...this.trackMeta, ...patch };
  }

  rememberVolume(targetId: string, volume: number): void {
    if (targetId) this.volumes.set(targetId, volume);
  }

  beginRouteSession(input: BeginRouteSessionInput): void {
    this.routeEpoch += 1;
    this.sessionToken += 1;
    this.mode = input.mode;
    this.link = 'up';
    this.targetId = input.targetId;
    this.targetName = input.targetName;
    this.deviceVolume = input.volume;
    if (input.savedLocalVolume != null) this.savedLocalVolume = input.savedLocalVolume;
    if (input.volumeGuard) this.volumeGuardUntil = this.now() + VOLUME_GUARD_MS;
    this.playing = false;
    this.takenOver = false;
    this.offlineStreak = 0;
    if (input.withMediaSession) {
      this.activeToken = null;
      this.mediaSessionId = `${input.mode}:${this.routeEpoch}`;
    }
  }

  rollbackRouteToLocal(input: { deviceVolume?: number | null; diagnostics: string }): void {
    this.mode = 'local';
    this.link = 'up';
    this.targetId = null;
    this.targetName = '';
    this.deviceVolume = input.deviceVolume ?? this.deviceVolume;
    this.diagnostics = input.diagnostics;
  }

  applyPlaybackState(patch: SessionPlaybackPatch): void {
    if (patch.playing !== undefined) this.playing = patch.playing;
    if (patch.position !== undefined) this.position = patch.position;
    if (patch.duration !== undefined) this.duration = patch.duration;
    if (patch.trackSeq !== undefined) this.trackSeq = patch.trackSeq;
    if (patch.playerTrackSeq !== undefined) this.playerTrackSeq = patch.playerTrackSeq;
    if (patch.originalUrl !== undefined) this.originalUrl = patch.originalUrl;
    if (patch.activeToken !== undefined) this.activeToken = patch.activeToken;
    if (patch.takenOver !== undefined) this.takenOver = patch.takenOver;
    if (patch.sourceStale !== undefined) this.sourceStale = patch.sourceStale;
    if (patch.deviceVolume !== undefined) this.deviceVolume = patch.deviceVolume;
    if (patch.savedLocalVolume !== undefined) this.savedLocalVolume = patch.savedLocalVolume;
    if (patch.volumeGuardUntil !== undefined) this.volumeGuardUntil = patch.volumeGuardUntil;
    if (patch.offlineStreak !== undefined) this.offlineStreak = patch.offlineStreak;
  }

  notePollFailure(): number {
    this.offlineStreak += 1;
    return this.offlineStreak;
  }

  setLinkLost(message: string): void {
    this.link = 'lost';
    this.playing = false;
    this.sessionToken += 1;
    this.diagnostics = message;
  }

  statePayload(): DriverStatePayload {
    return {
      playing: this.link === 'up' && this.playing,
      paused: !(this.link === 'up' && this.playing),
      timePos: this.position,
      duration: this.duration,
      volume: this.deviceVolume ?? undefined,
      speed: 1,
      idle: this.mode === 'local',
      path: this.originalUrl,
      audioDevice: this.targetName,
      trackSeq: this.playerEventTrackSeq(),
      generation: this.routeEpoch,
    };
  }

  playerEventTrackSeq(fallback = this.trackSeq): number {
    return this.playerTrackSeq > 0 ? this.playerTrackSeq : fallback;
  }

  emitPlayer(event: string, ...args: unknown[]): void {
    if (this.shuttingDown) return;
    this.deps.emitPlayer?.(event, ...args);
  }

  emitOutput(event: { type: string; payload?: unknown }): void {
    if (this.shuttingDown) return;
    this.deps.emitOutput?.(event);
  }

  publish(): void {
    if (this.shuttingDown) return;
    for (const driver of this.sessionDrivers) driver.onPublished();
    this.emitOutput({
      type: 'session-changed',
      payload: {
        snapshot: this.snapshot(),
        targets: this.targets(),
        diagnostics: this.diagnostics,
        searching: this.searching,
        xiaomiAuth: this.deps.xiaomiAuthStatus?.() ?? null,
      },
    });
  }

  notifySourceStale(status: number): void {
    if (this.sourceStale) return;
    this.sourceStale = true;
    this.diagnostics = `音源返回 ${status}，需要按原来的解析流程重新获取`;
    this.emitPlayer('error', { code: 'output-source-stale', message: this.diagnostics });
    this.publish();
  }
}

let singleton: OutputHost | null = null;

export function initOutputHost(deps: OutputHostDeps): OutputHost {
  singleton = new OutputHost(deps);
  return singleton;
}

export function getOutputHost(): OutputHost | null {
  return singleton;
}
