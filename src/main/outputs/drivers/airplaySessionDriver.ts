/**
 * AirPlay 会话驱动：拥有 AirPlay 目标缓存、mDNS 扫描 flight/token 状态、配对连接、
 * 音频出口 tap 接入与 tap 统计定时器、原生 AirPlay 控制与掉线监视。
 * AirPlay 使用本机解码外送 PCM，因此不属于 ownsTransport 远端原曲驱动。
 */
import { DEFAULT_PLAYER_VOLUME } from '../../../shared/playback';
import type { OutputTargetEntry } from '../../../shared/playbackOutput';
import {
  airplayConnectErrorMessage,
  airplayTargetNote,
  clampVolume,
  formatAirplayTarget,
  normalizeAddress,
  normalizeMac,
  readLocalNetworkIdentity,
} from './driverUtils';
import type {
  AirplayControl,
  AirplayDeviceInfo,
  AirplayScanStats,
  AirplayTarget,
  CancelableTimer,
  SessionDriverContext,
} from './types';
import { SessionDriverBase } from './sessionDriverBase';

export class AirplaySessionDriver extends SessionDriverBase {
  readonly protocol = 'airplay' as const;

  private readonly targets = new Map<string, AirplayTarget>();
  private scanFlight: Promise<void> | null = null;
  private connecting = false;
  private scanToken = 0;
  private rescanRequested = false;
  private loggedDiscoveryBackend = '';
  private readonly loggedLocalIds = new Set<string>();
  private formatValue = '';
  private paused = false;
  private watchTimer: CancelableTimer | null = null;
  private readonly tapStatsTimers = new Set<CancelableTimer>();

  constructor(ctx: SessionDriverContext) {
    super(ctx);
  }

  override get actualFormat(): string | null {
    return this.formatValue || null;
  }

  get targetCount(): number {
    return this.targets.size;
  }

  get scanFlightActive(): boolean {
    return this.scanFlight !== null;
  }

  override get scanningActive(): boolean {
    return this.scanFlight !== null;
  }

  /** 使进行中的扫描 token 失效（关闭开关或退出应用时调用）。 */
  invalidateScan(): void {
    this.scanToken += 1;
  }

  override onShutdown(): void {
    this.invalidateScan();
  }

  /** 宿主开关 enabled 变化时同步扫描 token / 补扫标记（不改 diagnostics，由宿主处理）。 */
  noteEnabledChanged(enabled: boolean, browsing: boolean): void {
    if (!enabled) {
      this.scanToken += 1;
      this.rescanRequested = false;
    } else if (browsing && this.scanFlight) {
      this.rescanRequested = true;
    }
  }

  noteDevices(
    devices: AirplayDeviceInfo[],
    options: { pruneMissing?: boolean } = {},
  ): AirplayScanStats {
    const { ctx } = this;
    if (ctx.shuttingDown) return { found: devices.length, accepted: 0, filteredLocal: 0 };
    const pruneMissing = options.pruneMissing ?? true;
    const seen = new Set<string>();
    let filteredLocal = 0;
    const localIdentity = ctx.deps.localNetworkIdentity?.() ?? readLocalNetworkIdentity();
    const localAddresses = new Set(localIdentity.addresses.map(normalizeAddress).filter(Boolean));
    const localMacs = new Set(localIdentity.macs.map(normalizeMac).filter(Boolean));
    for (const device of devices) {
      if (!device.id) continue;
      const deviceAddresses = (device.addresses ?? []).map(normalizeAddress).filter(Boolean);
      const deviceMac = normalizeMac(device.id);
      if (
        (deviceMac && localMacs.has(deviceMac)) ||
        deviceAddresses.some((address) => localAddresses.has(address))
      ) {
        if (!this.loggedLocalIds.has(device.id)) {
          this.loggedLocalIds.add(device.id);
          ctx.log('info', `忽略本机 AirPlay 接收器: ${device.name || device.id}`);
        }
        filteredLocal += 1;
        continue;
      }
      seen.add(device.id);
      this.targets.set(device.id, {
        kind: 'airplay',
        targetId: device.id,
        displayName: device.name || 'AirPlay',
        model: device.model,
        addresses: device.addresses,
        needsPin: device.needsPin,
        supportsAirplay2: device.supportsAirplay2,
        supportsRaop: device.supportsRaop,
      });
    }
    if (pruneMissing && devices.length > 0) {
      for (const id of [...this.targets.keys()]) {
        if (!seen.has(id)) this.targets.delete(id);
      }
    }
    ctx.publish();
    return { found: devices.length, accepted: seen.size, filteredLocal };
  }

  targetEntries(): OutputTargetEntry[] {
    const { ctx } = this;
    return [...this.targets.values()].map((target) => ({
      targetId: target.targetId,
      protocol: 'airplay',
      displayName: target.displayName,
      addresses: target.addresses,
      modelName: target.model,
      paired: !target.needsPin,
      note: airplayTargetNote(target),
      lastSeenAt: ctx.now(),
      connection: {
        connected: ctx.mode === 'airplay' && ctx.targetId === target.targetId && ctx.link === 'up',
        available: true,
      },
    }));
  }

  getTarget(targetId: string): AirplayTarget | undefined {
    return this.targets.get(targetId);
  }

  override async connectTarget(
    targetId: string,
    options: { pin?: string },
  ): Promise<{ ok: boolean; error?: string } | null> {
    const target = this.getTarget(targetId);
    return target ? this.connect(target, options.pin) : null;
  }

  startScan(): void {
    const { ctx } = this;
    if (!ctx.wantsScan) return;
    if (this.connecting) return;
    if (this.scanFlight || !ctx.deps.airplay?.available) return;
    ctx.setDiagnostics('正在搜索投放设备...');
    ctx.publish();
    const token = ++this.scanToken;
    const flight = this.scanDevices(token);
    this.scanFlight = flight;
    void flight.finally(() => {
      if (ctx.shuttingDown || this.scanFlight !== flight) return;
      this.scanFlight = null;
      // `scanDevices` 的最后一次 publish 发生在 flight 清空之前，
      // 那次 payload 里 `searching` 仍是 true。renderer 只认 publish 出来的值，
      // 不看 getter，所以必须在这里补一次，否则刷新按钮会永远转圈。
      ctx.publish();
      if (this.rescanRequested) {
        this.rescanRequested = false;
        if (ctx.wantsScan && ctx.browsing) this.startScan();
      }
    });
  }

  private isCurrentScan(token: number): boolean {
    return this.ctx.wantsScan && this.scanToken === token && !this.connecting;
  }

  private async scanDevices(token: number): Promise<void> {
    const { ctx } = this;
    try {
      const airplay = ctx.deps.airplay!;
      const backend = airplay.discoveryBackend?.() || 'unknown';
      if (backend !== this.loggedDiscoveryBackend) {
        this.loggedDiscoveryBackend = backend;
        ctx.log('info', `AirPlay 发现后端: ${backend}`);
      }
      const discovered = new Map<string, AirplayDeviceInfo>();
      const mergeDiscoveredDevice = (device: AirplayDeviceInfo) => {
        if (!this.isCurrentScan(token)) return;
        if (!device.id) return;
        discovered.set(device.id, device);
        const stats = this.noteDevices([...discovered.values()], {
          pruneMissing: false,
        });
        if (stats.accepted > 0) {
          ctx.setDiagnostics(`已发现 ${stats.accepted} 台 AirPlay 设备，仍在搜索...`);
          ctx.publish();
        }
      };
      const devices = airplay.discoverEach
        ? await airplay.discoverEach(5000, mergeDiscoveredDevice)
        : await airplay.discover(5000);
      if (!this.isCurrentScan(token)) return;
      const stats = this.noteDevices(devices);
      const visibleDevices = devices
        .map((device) => this.targets.get(device.id))
        .filter((target): target is AirplayTarget => Boolean(target));
      ctx.log(
        'info',
        `AirPlay 发现完成: visible=${stats.accepted}/${stats.found}, hiddenLocal=${stats.filteredLocal}, devices=${visibleDevices.map(formatAirplayTarget).join(' | ') || '-'}`,
      );
      if (stats.found === 0) {
        ctx.deps.runAirplayDiagnostics?.();
      }
      if (stats.accepted > 0) {
        ctx.setDiagnostics(`已发现 ${stats.accepted} 台 AirPlay 设备`);
      } else if (stats.found > 0 && stats.filteredLocal === stats.found) {
        ctx.setDiagnostics(`仅发现本机 AirPlay，已隐藏`);
      } else if (stats.found === 0) {
        ctx.setDiagnostics(ctx.emptyScanDiagnostics('airplay'));
      }
      ctx.publish();
    } catch (error) {
      if (!this.isCurrentScan(token)) return;
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('命令超时')) {
        ctx.setDiagnostics('AirPlay 搜索仍在后台进行，可稍后刷新');
        ctx.log('info', `AirPlay 发现未在本轮刷新内完成: ${message}`);
      } else {
        ctx.setDiagnostics(`AirPlay 发现失败: ${message}`);
        ctx.log('warn', ctx.diagnostics);
      }
      ctx.publish();
    }
  }

  async connect(target: AirplayTarget, pin?: string): Promise<{ ok: boolean; error?: string }> {
    const { ctx } = this;
    const airplay = ctx.deps.airplay;
    if (!airplay?.available) {
      return { ok: false, error: 'AirPlay 发送模块尚未构建，不能把发现或 SETUP 当成正在播放' };
    }
    if (target.needsPin && !pin) return { ok: false, error: 'pin-required' };
    const localVolume = ctx.deps.local.getState()?.volume;
    const initialVolume = clampVolume(
      typeof localVolume === 'number' && Number.isFinite(localVolume)
        ? localVolume
        : (ctx.savedLocalVolume ?? DEFAULT_PLAYER_VOLUME),
    );
    await ctx.stopRemote(false);
    if (ctx.shuttingDown) return ctx.canceledConnection();
    const startedAt = ctx.now();
    const protocol =
      target.supportsRaop && target.supportsAirplay2 === false ? 'AirPlay 1/RAOP' : 'AirPlay 2';
    const backend = airplay.discoveryBackend?.() || 'unknown';
    ctx.log(
      'info',
      `AirPlay 连接开始: ${formatAirplayTarget(target)}, protocol=${protocol}, backend=${backend}, pin=${pin ? 'yes' : 'no'}`,
    );
    this.connecting = true;
    this.scanToken += 1;
    let elapsedTimer: NodeJS.Timeout | null = null;
    elapsedTimer = setInterval(() => {
      const elapsedMs = Math.max(0, ctx.now() - startedAt);
      let status = '';
      try {
        const current = airplay.status();
        const phase = current.error || (current.connected ? 'connected' : '等待 native CONNECT');
        status = `, nativeConnected=${current.connected}, nativePhase=${phase}`;
      } catch (error) {
        status = `, statusError=${error instanceof Error ? error.message : String(error)}`;
      }
      ctx.log(
        'info',
        `AirPlay 连接仍在进行: ${target.displayName} (${target.targetId}), elapsed=${Math.round(elapsedMs / 1000)}s${status}`,
      );
    }, 5000);
    elapsedTimer.unref?.();
    let result: { ok: boolean; error?: string; format?: string; pcmPort?: number };
    try {
      result = await airplay.connect(target.targetId, pin, initialVolume);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const elapsedMs = Math.max(0, ctx.now() - startedAt);
      ctx.log(
        'warn',
        `AirPlay 连接异常: ${formatAirplayTarget(target)}, elapsed=${Math.round(elapsedMs / 1000)}s, error=${message}`,
      );
      return { ok: false, error: message };
    } finally {
      if (elapsedTimer) clearInterval(elapsedTimer);
      this.connecting = false;
    }
    if (ctx.shuttingDown) {
      if (result.ok) await airplay.disconnect().catch(() => undefined);
      return ctx.canceledConnection();
    }
    if (!result.ok) {
      const message = airplayConnectErrorMessage(result.error);
      const elapsedMs = Math.max(0, ctx.now() - startedAt);
      ctx.log(
        'warn',
        `AirPlay 连接失败: ${formatAirplayTarget(target)}, elapsed=${Math.round(elapsedMs / 1000)}s, error=${message}`,
      );
      return result;
    }
    const port = result.pcmPort ?? 0;
    if (!ctx.deps.local.setAirplayTap || !port) {
      await airplay.disconnect().catch(() => undefined);
      return {
        ok: false,
        error: '本机播放器还没有 AirPlay 音频出口，需要重新构建 echo-audio-player 后才能发送',
      };
    }
    try {
      await ctx.deps.local.setAirplayTap(port, true);
      if (!ctx.shuttingDown) await ctx.deps.local.setAirplayEpoch?.(1);
    } catch (error) {
      await ctx.deps.local.setAirplayTap(0, false).catch(() => undefined);
      await airplay.disconnect().catch(() => undefined);
      return { ok: false, error: error instanceof Error ? error.message : '无法接上本机音频出口' };
    }
    if (ctx.shuttingDown) {
      await ctx.deps.local.setAirplayTap(0, false).catch(() => undefined);
      await airplay.disconnect().catch(() => undefined);
      return ctx.canceledConnection();
    }
    ctx.log(
      'info',
      `AirPlay 连接成功: ${formatAirplayTarget(target)}, pcmPort=${port}, format=${result.format || 'unknown'}, elapsed=${Math.round((ctx.now() - startedAt) / 1000)}s`,
    );
    ctx.beginRouteSession({
      mode: 'airplay',
      targetId: target.targetId,
      targetName: target.displayName,
      volume: initialVolume,
      savedLocalVolume: ctx.deps.local.getState()?.volume,
    });
    this.formatValue = result.format || 'ALAC 44100Hz 16-bit stereo; input i16';
    this.paused = false;
    ctx.rememberVolume(target.targetId, initialVolume);
    ctx.setDiagnostics(
      'AirPlay 发送已连接。传输是 16-bit，不会保留 24-bit 源；歌词延迟只按发送缓冲估算',
    );
    // sessionToken 已在 beginRouteSession 内递增，监视器直接绑定新 token，杜绝旧顺序下的错位。
    this.startWatch(ctx.sessionToken);
    this.scheduleTapStats('连接后 2s', 2000);
    ctx.publish();
    return { ok: true };
  }

  private scheduleTapStats(label: string, delayMs: number): void {
    const { ctx } = this;
    const token = ctx.sessionToken;
    let timer: CancelableTimer | null = null;
    timer = ctx.schedule(() => {
      timer?.cancel();
      if (timer) this.tapStatsTimers.delete(timer);
      timer = null;
      if (ctx.shuttingDown || token !== ctx.sessionToken || !ctx.airplayActive) return;
      this.logTapStats(label);
    }, delayMs);
    this.tapStatsTimers.add(timer);
  }

  probePlayback(label: string): void {
    if (!this.ctx.airplayActive) return;
    this.scheduleTapStats(`${label} 2s`, 2000);
  }

  private logTapStats(label: string): void {
    const { ctx } = this;
    const stats = ctx.deps.local.getAirplayTapStats?.();
    const airplayStatus = ctx.deps.airplay?.status();
    const feeder = airplayStatus
      ? `, feeder=${airplayStatus.feederReceivedFrames ?? 0}/${airplayStatus.feederSentFrames ?? 0}, feederErrors=${airplayStatus.feederSendErrors ?? 0}`
      : '';
    if (!stats) {
      ctx.log('info', `AirPlay 音频出口状态(${label}): 当前播放器模块没有 tap 统计${feeder}`);
      return;
    }
    ctx.log(
      'info',
      `AirPlay 音频出口状态(${label}): enabled=${stats.enabled}, epoch=${stats.epoch}, queued=${stats.queuedFrames}/${stats.queuedBytes}B, written=${stats.writtenFrames}/${stats.writtenBytes}B, overruns=${stats.overruns}, writeErrors=${stats.writeErrors}${feeder}`,
    );
  }

  delaySec(): number {
    const { ctx } = this;
    if (!ctx.airplayActive) return 0;
    return Math.max(0, ctx.deps.airplay?.status().delaySec ?? 0);
  }

  async prepareTrack(): Promise<void> {
    const { ctx } = this;
    if (ctx.shuttingDown || !ctx.airplayActive) return;
    const token = ctx.sessionToken;
    const epoch = await this.requireAirplay().flushTrack();
    if (ctx.shuttingDown || token !== ctx.sessionToken) return;
    await ctx.deps.local.setAirplayEpoch?.(epoch);
  }

  async resume(): Promise<void> {
    const { ctx } = this;
    const token = ctx.sessionToken;
    if (!this.paused) return;
    try {
      await this.requireAirplay().resume();
      if (ctx.shuttingDown || token !== ctx.sessionToken) return;
      this.paused = false;
    } catch (error) {
      await this.lose(`resume-failed: ${String(error)}`, token);
      throw error;
    }
  }

  async pause(): Promise<void> {
    const { ctx } = this;
    const token = ctx.sessionToken;
    try {
      await this.requireAirplay().pause();
      if (ctx.shuttingDown || token !== ctx.sessionToken) return;
      this.paused = true;
    } catch (error) {
      ctx.log('warn', `AirPlay 连接已断开，暂停命令已忽略: ${String(error)}`);
      await this.lose(`pause-failed: ${String(error)}`, token);
    }
  }

  async stop(): Promise<void> {
    const { ctx } = this;
    const token = ctx.sessionToken;
    try {
      await this.requireAirplay().stop();
      if (ctx.shuttingDown || token !== ctx.sessionToken) return;
      this.paused = true;
    } catch (error) {
      ctx.log('warn', `AirPlay 连接已断开，停止命令已忽略: ${String(error)}`);
      await this.lose(`stop-failed: ${String(error)}`, token);
    }
  }

  async seek(seconds: number): Promise<void> {
    const { ctx } = this;
    const token = ctx.sessionToken;
    const epoch = await this.requireAirplay().seek(seconds);
    if (ctx.shuttingDown || token !== ctx.sessionToken) return;
    await ctx.deps.local.setAirplayEpoch?.(epoch);
  }

  async setVolume(volume: number): Promise<void> {
    const { ctx } = this;
    const token = ctx.sessionToken;
    const clamped = clampVolume(volume);
    await this.requireAirplay().setVolume(clamped);
    if (ctx.shuttingDown || token !== ctx.sessionToken) return;
    ctx.rememberVolume(ctx.targetId ?? '', clamped);
    ctx.applyPlaybackState({ deviceVolume: clamped });
  }

  private startWatch(token: number): void {
    const { ctx } = this;
    this.stopTimers();
    this.watchTimer = ctx.schedule(() => {
      if (token !== ctx.sessionToken || ctx.mode !== 'airplay') return;
      const status = ctx.deps.airplay?.status();
      if (!status || !status.connected || status.error)
        void this.lose(status?.error || 'device-offline');
    }, 2000);
  }

  lose(reason: string, token = this.ctx.sessionToken): Promise<void> {
    const { ctx } = this;
    return ctx.runRoute(async () => {
      if (!ctx.shuttingDown && token === ctx.sessionToken) await this.loseBody(reason);
    });
  }

  private async loseBody(reason: string): Promise<void> {
    const { ctx } = this;
    if (ctx.mode !== 'airplay' || ctx.link === 'lost') return;
    this.paused = true;
    ctx.setLinkLost('AirPlay 已断开，已暂停。不会自动改从本机扬声器播出');
    ctx.commands.bump();
    ctx.stopTimers();
    for (const stop of [
      () => ctx.deps.local.setAirplayTap?.(0, false),
      () => ctx.deps.local.pause(),
    ]) {
      try {
        await stop();
      } catch (error) {
        ctx.log('warn', `断开时暂停本机失败: ${String(error)}`);
      }
    }
    try {
      await ctx.deps.airplay?.disconnect();
    } catch (error) {
      ctx.log('warn', `关闭 AirPlay 失败: ${String(error)}`);
    }
    ctx.emitPlayer('state-change', ctx.statePayload());
    ctx.emitOutput({
      type: 'session-ended',
      payload: { reason, lastKnownPositionSec: ctx.position },
    });
    ctx.publish();
  }

  stopTimers(): void {
    for (const timer of this.tapStatsTimers) timer.cancel();
    this.tapStatsTimers.clear();
    this.watchTimer?.cancel();
    this.watchTimer = null;
  }

  /** stopRemote 中 AirPlay 分支的专属清理（关 tap、暂停本机、断开发送器）。 */
  async stopSession(): Promise<void> {
    this.stopTimers();
    const { ctx } = this;
    if (ctx.mode !== 'airplay') return;
    // 每个资源独立释放；音频出口失败也必须断开发送器。
    for (const stop of [
      () => ctx.deps.local.setAirplayTap?.(0, false),
      () => ctx.deps.local.pause(),
      () => ctx.deps.airplay?.disconnect(),
    ]) {
      try {
        await stop();
      } catch (error) {
        ctx.log('warn', `停止 AirPlay 失败: ${String(error)}`);
      }
    }
    this.paused = false;
  }

  private requireAirplay(): AirplayControl {
    const { ctx } = this;
    const airplay = ctx.deps.airplay;
    if (!airplay?.available || !ctx.airplayActive) {
      throw new Error('AirPlay 发送未连接');
    }
    return airplay;
  }
}
