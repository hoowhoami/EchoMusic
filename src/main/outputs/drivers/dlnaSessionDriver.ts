/**
 * DLNA 会话驱动：拥有 DLNA 设备表、描述失败统计、GENA 订阅与续订、轮询与 DLNA 音源装载。
 * 共享路由/会话字段通过 SessionDriverContext 读写，串行队列仍由 OutputHost 统一持有。
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import type { OutputTargetEntry } from '../../../shared/playbackOutput';
import { DlnaBackend, type UpnpDeviceSnapshot } from '../../mediaTransport/dlnaAdapter';
import type { RelaySource } from '../../mediaTransport/delivery';
import { decideMediaDelivery } from '../../mediaTransport/delivery';
import {
  endpointAllowed,
  findService,
  hostOf,
  isTransportOffline,
  parseUpnpTime,
  renewEvent,
  subscribeEvent,
} from '../../mediaTransport/upnpClient';
import { RemoteMediaDriverBase } from './remoteMediaDriverBase';
import {
  DLNA_POLL_INTERVAL_MS,
  DLNA_POLL_LOG_INTERVAL_MS,
  OFFLINE_LIMIT,
  describeUrlForLog,
  dlnaConnectErrorMessage,
  dlnaTargetNote,
  formatDlnaTarget,
  hasDlnaTargetChanged,
  pickDlnaDisplayName,
} from './driverUtils';
import type {
  CancelableTimer,
  DlnaDescriptionFailure,
  DlnaDeviceEntry,
  DlnaTarget,
  RouteMode,
  SessionDriverContext,
} from './types';

export class DlnaSessionDriver extends RemoteMediaDriverBase {
  readonly protocol = 'dlna' as const;
  protected readonly protocolLabel = 'DLNA';
  override backend: DlnaBackend | null = null;

  private readonly targets = new Map<string, DlnaTarget>();
  private descriptionFailures: DlnaDescriptionFailure[] = [];
  private scanningFlag = false;
  private device: UpnpDeviceSnapshot | null = null;
  private sinkInfo: string | null = null;
  private subscription: { sid: string; url: string; host: string } | null = null;
  private pendingCallbackToken: string | null = null;
  private pollTimer: CancelableTimer | null = null;
  private renewTimer: CancelableTimer | null = null;
  /** 在途轮询所属会话令牌：防止同会话并发轮询乱序覆盖，同时允许新会话不被旧请求挂住。 */
  private pollInFlightToken: number | null = null;
  /** 正在装载音源的会话令牌与装载序号：装载期间不轮询，跨装载完成的旧轮询结果直接丢弃。 */
  private loadInFlightToken: number | null = null;
  private loadSequence = 0;
  private lastPollLogAt = 0;
  private lastPollLogKey = '';

  constructor(ctx: SessionDriverContext) {
    super(ctx);
  }

  get targetCount(): number {
    return this.targets.size;
  }

  get scanning(): boolean {
    return this.scanningFlag;
  }

  override get scanningActive(): boolean {
    return this.scanningFlag;
  }

  failureDiagnosticsText(): string {
    return this.dlnaFailureDiagnostics();
  }

  noteScanning(scanning: boolean): void {
    if (this.ctx.shuttingDown) return;
    if (this.scanningFlag === scanning) return;
    this.scanningFlag = scanning;
    this.ctx.publish();
  }

  noteDescriptionFailures(failures: DlnaDescriptionFailure[]): void {
    const { ctx } = this;
    if (ctx.shuttingDown) return;
    const previous = this.descriptionFailures;
    const unchanged =
      previous.length === failures.length &&
      previous.every((entry, index) => {
        const next = failures[index];
        return next.usn === entry.usn && next.error === entry.error;
      });
    if (unchanged) return;
    this.descriptionFailures = failures;
    if (failures.length > 0) {
      const first = failures[0];
      ctx.log(
        'warn',
        `DLNA 设备描述不可用: ${failures.length} 台，最新 ${first.usn} -> ${first.error}`,
      );
    }
    ctx.publish();
  }

  /** 描述失败时的用户提示；没有失败返回空串。 */
  private dlnaFailureDiagnostics(): string {
    const failures = this.descriptionFailures;
    if (failures.length === 0) return '';
    if (failures.length === 1) {
      return `已发现 1 台 DLNA 设备，但读取设备描述失败：${failures[0].error}`;
    }
    return `已发现 ${failures.length} 台 DLNA 设备，但读取设备描述失败：${failures[0].error}`;
  }

  noteDevices(entries: DlnaDeviceEntry[]): void {
    const { ctx } = this;
    if (ctx.shuttingDown) return;
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry.usn || !hostOf(entry.location)) continue;
      seen.add(entry.usn);
      const previous = this.targets.get(entry.usn);
      const displayName = pickDlnaDisplayName(entry, previous?.displayName);
      const target: DlnaTarget = {
        kind: 'dlna',
        targetId: entry.usn,
        location: entry.location,
        displayName,
        server: entry.server || previous?.server || '',
        manufacturer: entry.manufacturer || previous?.manufacturer,
        manufacturerUrl: entry.manufacturerUrl || previous?.manufacturerUrl,
        modelName: entry.modelName || previous?.modelName,
        modelDescription: entry.modelDescription || previous?.modelDescription,
        modelNumber: entry.modelNumber || previous?.modelNumber,
        modelUrl: entry.modelUrl || previous?.modelUrl,
        serialNumber: entry.serialNumber || previous?.serialNumber,
        udn: entry.udn || previous?.udn,
        upc: entry.upc || previous?.upc,
        presentationUrl: entry.presentationUrl || previous?.presentationUrl,
        st: entry.st || previous?.st,
        interface: entry.interface || previous?.interface,
        maxAgeSec: entry.maxAgeSec ?? previous?.maxAgeSec,
      };
      this.targets.set(entry.usn, target);
      if (!previous) {
        ctx.log('info', `DLNA 发现设备: ${formatDlnaTarget(target)}`);
      } else if (hasDlnaTargetChanged(previous, target)) {
        ctx.log('info', `DLNA 设备更新: ${formatDlnaTarget(target)}`);
      }
    }
    // 搜索刚开始时缓存可能还是空的，不能据此把活动会话判成离线。
    if (seen.size > 0) {
      for (const id of [...this.targets.keys()]) {
        if (!seen.has(id)) {
          const removed = this.targets.get(id);
          this.targets.delete(id);
          if (removed) ctx.log('info', `DLNA 设备离线: ${formatDlnaTarget(removed)}`);
          if (ctx.mode === 'dlna' && this.device && ctx.targetId === id) {
            void ctx.loseLink('device-offline');
          }
        }
      }
    }
    ctx.publish();
  }

  removeDevice(usn: string): void {
    const { ctx } = this;
    if (ctx.shuttingDown) return;
    const removed = this.targets.get(usn);
    if (!this.targets.delete(usn)) return;
    if (removed) ctx.log('info', `DLNA 设备离线: ${formatDlnaTarget(removed)}`);
    if (ctx.mode === 'dlna' && this.device && ctx.targetId === usn) {
      void ctx.loseLink('device-offline');
    }
    ctx.publish();
  }

  targetEntries(): OutputTargetEntry[] {
    const { ctx } = this;
    return [...this.targets.values()].map((target) => ({
      targetId: target.targetId,
      protocol: 'dlna',
      displayName: target.displayName,
      location: target.location,
      manufacturer: target.manufacturer,
      manufacturerUrl: target.manufacturerUrl,
      modelName: target.modelName,
      modelDescription: target.modelDescription,
      modelNumber: target.modelNumber,
      modelUrl: target.modelUrl,
      serialNumber: target.serialNumber,
      udn: target.udn,
      upc: target.upc,
      presentationUrl: target.presentationUrl,
      note: dlnaTargetNote(target),
      lastSeenAt: ctx.now(),
      connection: {
        connected: ctx.mode === 'dlna' && ctx.targetId === target.targetId && ctx.link === 'up',
        available: true,
      },
    }));
  }

  getTarget(targetId: string): DlnaTarget | undefined {
    return this.targets.get(targetId);
  }

  override async connectTarget(targetId: string): Promise<{ ok: boolean; error?: string } | null> {
    const target = this.getTarget(targetId);
    return target ? this.connect(target) : null;
  }

  async connect(target: DlnaTarget): Promise<{ ok: boolean; error?: string }> {
    const { ctx } = this;
    const native = ctx.deps.native;
    if (!native) return { ok: false, error: 'DLNA 模块尚未构建' };
    const allowed = hostOf(target.location);
    if (!allowed) return { ok: false, error: '设备地址无效' };
    let loaded: UpnpDeviceSnapshot;
    try {
      loaded = await native.loadDevice(target.location);
      ctx.log(
        'info',
        `DLNA 连接设备描述完成: name=${loaded.friendlyName || '-'}, type=${loaded.deviceType || '-'}, services=${loaded.services.length}`,
      );
    } catch (error) {
      ctx.log(
        'warn',
        `DLNA 连接设备描述失败: ${formatDlnaTarget(target)}, error=${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: false, error: dlnaConnectErrorMessage(error, '读取设备描述失败') };
    }
    if (ctx.shuttingDown) return ctx.canceledConnection();
    const av = findService(loaded.services, 'AVTransport');
    const rc = findService(loaded.services, 'RenderingControl');
    if (!av) return { ok: false, error: '设备没有 AVTransport，不能播放' };
    let sink: string | null = null;
    const cm = findService(loaded.services, 'ConnectionManager');
    if (cm) {
      try {
        const info = await native.action(
          loaded.descriptionUrl,
          cm.serviceId,
          'GetProtocolInfo',
          {},
        );
        sink = info.Sink ?? null;
      } catch (error) {
        ctx.log('warn', `GetProtocolInfo 失败，按未知能力继续: ${String(error)}`);
      }
    }
    if (ctx.shuttingDown) return ctx.canceledConnection();
    let volume: number | null = null;
    if (rc) {
      try {
        const result = await native.action(loaded.descriptionUrl, rc.serviceId, 'GetVolume', {
          InstanceID: '0',
          Channel: 'Master',
        });
        const parsed = Number(result.CurrentVolume);
        if (Number.isFinite(parsed)) volume = parsed;
      } catch (error) {
        ctx.log('warn', `读取设备音量失败: ${String(error)}`);
      }
    }
    if (ctx.shuttingDown) return ctx.canceledConnection();
    await ctx.stopRemote(false);
    if (ctx.shuttingDown) return ctx.canceledConnection();
    const localState = ctx.deps.local.getState();
    const handoffUrl = String(localState?.path ?? '').trim();
    const handoffPosition =
      Number.isFinite(localState?.timePos) && (localState?.timePos ?? 0) > 0
        ? Number(localState?.timePos)
        : 0;
    const handoffWasPlaying = Boolean(localState?.playing) && !localState?.paused;
    try {
      await ctx.deps.local.pause();
    } catch (error) {
      ctx.log('warn', `暂停本机失败: ${String(error)}`);
    }
    if (ctx.shuttingDown) return ctx.canceledConnection();
    ctx.beginRouteSession({
      mode: 'dlna',
      targetId: target.targetId,
      targetName: pickDlnaDisplayName(
        { name: loaded.friendlyName, server: target.server },
        target.displayName,
      ),
      volume,
      savedLocalVolume: localState?.volume,
      withMediaSession: true,
      volumeGuard: true,
    });
    this.device = loaded;
    this.sinkInfo = sink;
    const backendBus = new EventEmitter();
    const backend = new DlnaBackend({
      descriptionUrl: loaded.descriptionUrl,
      targetId: target.targetId,
      displayName: ctx.targetName,
      routeEpoch: ctx.routeEpoch,
      trackGeneration: 1,
      native,
      bus: backendBus,
      now: ctx.now,
      avTransportServiceId: av.serviceId,
      renderingControlServiceId: rc?.serviceId,
    });
    this.backend = backend;
    const token = ctx.sessionToken;
    backendBus.on('playback-ended', (payload: { trackGeneration?: number } | undefined) => {
      if (token !== ctx.sessionToken || ctx.link !== 'up' || backend !== this.backend) return;
      ctx.applyPlaybackState({ playing: false });
      ctx.emitPlayer('state-change', ctx.statePayload());
      ctx.emitPlayer('playback-end', 'eof', {
        trackSeq: ctx.playerEventTrackSeq(payload?.trackGeneration),
        generation: ctx.routeEpoch,
      });
    });
    backendBus.on('taken-over', () => {
      if (token !== ctx.sessionToken || backend !== this.backend) return;
      ctx.applyPlaybackState({ takenOver: true });
      ctx.setDiagnostics('设备已被其他控制端接管，已停止自动推进');
      ctx.publish();
    });
    this.targets.set(target.targetId, {
      ...target,
      displayName: ctx.targetName,
      manufacturer: loaded.manufacturer || target.manufacturer,
      manufacturerUrl: loaded.manufacturerUrl || target.manufacturerUrl,
      modelName: loaded.modelName || target.modelName,
      modelDescription: loaded.modelDescription || target.modelDescription,
      modelNumber: loaded.modelNumber || target.modelNumber,
      modelUrl: loaded.modelUrl || target.modelUrl,
      serialNumber: loaded.serialNumber || target.serialNumber,
      udn: loaded.udn || target.udn,
      upc: loaded.upc || target.upc,
      presentationUrl: loaded.presentationUrl || target.presentationUrl,
    });
    ctx.setDiagnostics(
      volume == null ? '已连接，未能读取设备音量' : '已连接。本机音效不会作用在 DLNA 原曲上',
    );
    await this.startObserve(loaded, av.eventSubUrl, allowed, token);
    if (ctx.shuttingDown) return ctx.canceledConnection();
    if (handoffUrl) {
      const generation = ctx.commands.bump();
      const handoffTrackSeq =
        Number.isFinite(localState?.trackSeq) && (localState?.trackSeq ?? 0) > 0
          ? Number(localState?.trackSeq)
          : null;
      try {
        const handoff = await ctx.commands.run(async () => {
          const result = await this.loadBody(
            handoffUrl,
            generation,
            generation,
            undefined,
            handoffTrackSeq,
          );
          if (!result || ctx.shuttingDown || generation !== ctx.commands.current) return null;
          if (handoffPosition > 0) await this.seekBody(handoffPosition, generation);
          if (ctx.shuttingDown || generation !== ctx.commands.current) return null;
          if (handoffWasPlaying && !ctx.takenOver) await this.playBody(generation);
          return result;
        });
        if (ctx.shuttingDown) return ctx.canceledConnection();
        ctx.setDiagnostics(
          handoff
            ? handoffWasPlaying
              ? '已连接并开始投放当前歌曲'
              : '已连接，当前歌曲已发送到设备'
            : '已连接',
        );
      } catch (error) {
        if (ctx.shuttingDown) return ctx.canceledConnection();
        if (generation !== ctx.commands.current) return { ok: true };
        const message = error instanceof Error ? error.message : String(error);
        ctx.log(
          'warn',
          `DLNA 接管当前音源失败: target=${ctx.targetName || ctx.targetId || '-'}, error=${message}`,
        );
        await ctx.stopRemote(false);
        if (ctx.shuttingDown) return ctx.canceledConnection();
        this.sinkInfo = null;
        ctx.rollbackRouteToLocal({
          deviceVolume: localState?.volume ?? ctx.deviceVolume,
          diagnostics: `投放失败：${message}，已继续本机播放`,
        });
        try {
          if (handoffPosition > 0) await ctx.deps.local.seek(handoffPosition);
          if (!ctx.shuttingDown && handoffWasPlaying) await ctx.deps.local.play();
        } catch (restoreError) {
          ctx.log('warn', `恢复本机播放失败: ${String(restoreError)}`);
        }
        ctx.publish();
        ctx.emitPlayer('state-change', ctx.statePayload());
        return { ok: false, error: message };
      }
    } else {
      ctx.log('info', `DLNA 已连接，但本机没有当前音源可接管: target=${ctx.targetName || '-'}`);
    }
    ctx.publish();
    ctx.emitPlayer('state-change', ctx.statePayload());
    return { ok: true };
  }

  private async startObserve(
    device: UpnpDeviceSnapshot,
    eventUrl: string | undefined,
    allowedHost: string,
    token: number,
  ): Promise<void> {
    const { ctx } = this;
    this.stopTimers();
    const av = findService(device.services, 'AVTransport');
    const gena = ctx.deps.gena;
    if (gena && ctx.deps.subscribe && eventUrl && av && endpointAllowed(eventUrl, allowedHost)) {
      try {
        await gena.start(0);
        if (ctx.shuttingDown || token !== ctx.sessionToken) return;
        const callbackToken = randomBytes(16).toString('hex');
        gena.armToken(callbackToken);
        this.pendingCallbackToken = callbackToken;
        let subscribed: Awaited<ReturnType<typeof subscribeEvent>>;
        try {
          const callback = gena.callbackUrl('avt', callbackToken);
          subscribed = await ctx.deps.subscribe(eventUrl, callback, allowedHost);
          if (token === ctx.sessionToken) gena.trackSubscription(subscribed.sid);
        } finally {
          gena.disarmToken(callbackToken);
          if (this.pendingCallbackToken === callbackToken) this.pendingCallbackToken = null;
        }
        if (token !== ctx.sessionToken) {
          await ctx.deps.unsubscribe?.(eventUrl, subscribed.sid, allowedHost);
          return;
        }
        this.subscription = { sid: subscribed.sid, url: eventUrl, host: allowedHost };
        const renew = ctx.deps.renew ?? renewEvent;
        this.renewTimer = ctx.schedule(() => {
          if (ctx.shuttingDown || token !== ctx.sessionToken) return;
          void renew(eventUrl, subscribed.sid, allowedHost).catch((error: unknown) => {
            ctx.log('warn', `GENA 续订失败: ${String(error)}`);
          });
        }, 120_000);
      } catch (error) {
        ctx.log('warn', `GENA 不可用，改为轮询: ${String(error)}`);
      }
    }
    if (ctx.shuttingDown || token !== ctx.sessionToken) return;
    this.pollTimer = ctx.schedule(() => {
      void ctx.pollOnce();
    }, DLNA_POLL_INTERVAL_MS);
  }

  private playingPatch(backend: DlnaBackend, state: string): { playing?: boolean } {
    // 过渡态（TRANSITIONING 等映射为 unknown）不改变播放标志；
    // 指令保护窗内不覆盖 ctx.playing，避免切歌/起播期间滞后事件把播放态打掉触发本机 pause 逻辑。
    if (backend.isInCommandWindow()) return {};
    if (state === 'playing') return { playing: true };
    if (state === 'paused' || state === 'stopped') return { playing: false };
    return {};
  }

  ingestLastChange(xml: string, sid?: string): void {
    const { ctx } = this;
    const backend = this.backend;
    if (!backend || ctx.mode !== 'dlna' || ctx.link !== 'up' || !xml) {
      return;
    }
    // 丢弃旧订阅或其它订阅迟到的 NOTIFY，只消费当前会话订阅的事件。
    if (sid && this.subscription && sid !== this.subscription.sid) return;
    const token = ctx.sessionToken;
    const loadSeq = this.loadSequence;
    backend.handleLastChange(xml);
    void backend.getState().then((state) => {
      if (
        ctx.shuttingDown ||
        token !== ctx.sessionToken ||
        backend !== this.backend ||
        loadSeq !== this.loadSequence ||
        ctx.mode !== 'dlna' ||
        ctx.link !== 'up'
      )
        return;
      ctx.applyPlaybackState({
        position: state.positionSec,
        duration: state.durationSec ?? ctx.duration,
        trackSeq: state.trackGeneration,
        ...this.playingPatch(backend, state.state),
      });
      if (ctx.trackSeq > 0) {
        ctx.emitPlayer('time-update', {
          time: ctx.position,
          trackSeq: ctx.playerEventTrackSeq(),
          generation: ctx.routeEpoch,
        });
      }
    });
  }

  async pollOnce(): Promise<void> {
    const { ctx } = this;
    if (
      ctx.shuttingDown ||
      ctx.mode !== 'dlna' ||
      ctx.link !== 'up' ||
      !this.backend ||
      !this.device ||
      !ctx.deps.native
    ) {
      return;
    }
    const token = ctx.sessionToken;
    // 防重入（对齐 Next m_polling）与装载期间跳过观测（对齐 Next m_loading）。
    if (this.pollInFlightToken === token || this.loadInFlightToken === token) return;
    this.pollInFlightToken = token;
    const loadSeq = this.loadSequence;
    const backend = this.backend;
    const device = this.device;
    const av = findService(device.services, 'AVTransport');
    if (!av) {
      this.pollInFlightToken = null;
      return;
    }
    try {
      // 先取位置再取状态（对齐 Next）：STOPPED 时状态最新，配合后端保留的近尾位置判自然结束。
      const position = await ctx.deps.native.action(
        device.descriptionUrl,
        av.serviceId,
        'GetPositionInfo',
        { InstanceID: '0' },
      );
      if (ctx.shuttingDown || token !== ctx.sessionToken || loadSeq !== this.loadSequence) return;
      const transport = await ctx.deps.native.action(
        device.descriptionUrl,
        av.serviceId,
        'GetTransportInfo',
        { InstanceID: '0' },
      );
      if (
        ctx.shuttingDown ||
        token !== ctx.sessionToken ||
        ctx.link !== 'up' ||
        loadSeq !== this.loadSequence ||
        backend !== this.backend
      )
        return;
      ctx.applyPlaybackState({ offlineStreak: 0 });
      backend.observeTransport(
        {
          transportState: transport.CurrentTransportState,
          positionSec: parseUpnpTime(position.RelTime),
          durationSec: parseUpnpTime(position.TrackDuration),
          trackUri: position.TrackURI ?? null,
        },
        undefined,
        'poll',
      );
      const state = await backend.getState();
      if (
        ctx.shuttingDown ||
        token !== ctx.sessionToken ||
        backend !== this.backend ||
        loadSeq !== this.loadSequence
      )
        return;
      ctx.applyPlaybackState({
        position: state.positionSec,
        duration: state.durationSec ?? ctx.duration,
        trackSeq: state.trackGeneration,
        ...this.playingPatch(backend, state.state),
      });
      this.logDlnaPollState(
        transport.CurrentTransportState,
        position.RelTime,
        position.TrackDuration,
        position.TrackURI,
      );
      if (ctx.trackSeq > 0) {
        ctx.emitPlayer('time-update', {
          time: ctx.position,
          trackSeq: ctx.playerEventTrackSeq(),
          generation: ctx.routeEpoch,
        });
      }
    } catch (error) {
      if (token !== ctx.sessionToken) return;
      if (!isTransportOffline(error)) return;
      const streak = ctx.notePollFailure();
      if (streak >= OFFLINE_LIMIT) await ctx.loseLink('device-offline');
    } finally {
      if (this.pollInFlightToken === token) this.pollInFlightToken = null;
    }
  }

  override async loadBody(
    url: string,
    generation: number,
    requestId?: number,
    trackId?: number | null,
    playerTrackSeqOverride?: number | null,
    startPositionSec?: number,
  ): Promise<{ seq: number; duration: number } | null> {
    const { ctx } = this;
    if (ctx.shuttingDown || generation !== ctx.commands.current) return null;
    if (ctx.link !== 'up' || !this.backend) {
      throw new Error('设备已断开，已暂停。请重连或切回本机');
    }
    if (requestId != null && requestId !== generation) return null;
    const token = ctx.sessionToken;
    const backend = this.backend;
    this.loadSequence += 1;
    this.loadInFlightToken = token;
    try {
      const plan = decideMediaDelivery({
        url,
        headers: ctx.trackMeta.headers,
        mime: ctx.trackMeta.mime,
        sinkProtocolInfo: this.sinkInfo,
      });
      if (!plan.ok) throw new Error(plan.reason);
      const deliveryUrl =
        plan.mode === 'direct' ? plan.url : await this.relay(plan.source, plan.mime, generation);
      if (
        !deliveryUrl ||
        ctx.shuttingDown ||
        generation !== ctx.commands.current ||
        backend !== this.backend
      )
        return null;
      ctx.applyPlaybackState({ takenOver: false });
      await backend.setTrackMeta(ctx.trackMeta);
      if (ctx.shuttingDown || generation !== ctx.commands.current || backend !== this.backend)
        return null;
      backend.setSourceHint({ mime: plan.mime, relayed: plan.mode === 'relay' });
      const loaded =
        trackId != null && trackId > 0
          ? await backend.loadMkv(deliveryUrl, trackId)
          : await backend.load(deliveryUrl);
      if (!loaded || generation !== ctx.commands.current) {
        await backend.stop().catch(() => undefined);
        return null;
      }
      ctx.applyPlaybackState({
        originalUrl: url,
        position: 0,
        duration: loaded.duration,
        trackSeq: loaded.seq,
        playerTrackSeq:
          playerTrackSeqOverride != null && playerTrackSeqOverride > 0
            ? playerTrackSeqOverride
            : loaded.seq,
        playing: false,
        sourceStale: false,
      });
      // 支持加载时指定起始位置（对齐 Next file-loaded 后按 resumePosition seek）；
      // 完成后更新 ctx.position，外层 switchSource 不会重复补 seek。
      if (
        startPositionSec != null &&
        Number.isFinite(startPositionSec) &&
        startPositionSec > 0.5 &&
        !ctx.shuttingDown &&
        generation === ctx.commands.current &&
        backend === this.backend
      ) {
        await this.seekBody(startPositionSec, generation);
      }
      if (generation !== ctx.commands.current || backend !== this.backend) return null;
      ctx.publish();
      return loaded;
    } finally {
      if (this.loadInFlightToken === token) this.loadInFlightToken = null;
    }
  }

  private async relay(
    source: RelaySource,
    mime: string | null,
    generation: number,
  ): Promise<string | null> {
    const { ctx } = this;
    const media = ctx.deps.media;
    if (!media) throw new Error('媒体中转不可用');
    // 每次都先确认中转监听在当前网卡地址上（网卡切换时自动换绑），再校验回环门禁。
    await media.start(0);
    if (!ctx.deps.allowLoopbackRelay && media.host === '127.0.0.1') {
      throw new Error('没有可用的局域网地址，无法把音源中转给设备');
    }
    if (ctx.shuttingDown || generation !== ctx.commands.current) return null;
    if (ctx.activeToken) media.revokeToken(ctx.activeToken);
    const registered = media.registerResource(
      {
        source,
        mime,
        length: null,
        sessionId: ctx.mediaSessionId,
        title: ctx.trackMeta.title,
        artist: ctx.trackMeta.artist,
        album: ctx.trackMeta.album,
      },
      ctx.mediaSessionId,
    );
    if (!registered) throw new Error('媒体中转没有启动');
    ctx.applyPlaybackState({ activeToken: registered.token });
    return registered.url;
  }

  private logDlnaPollState(
    transportState?: string,
    relTime?: string,
    duration?: string,
    trackUri?: string,
  ): void {
    const { ctx } = this;
    const now = ctx.now();
    const key = `${transportState || '-'}|${duration || '-'}|${trackUri || '-'}`;
    if (key === this.lastPollLogKey && now - this.lastPollLogAt < DLNA_POLL_LOG_INTERVAL_MS) return;
    this.lastPollLogAt = now;
    this.lastPollLogKey = key;
    ctx.log(
      'info',
      `DLNA 状态: target=${ctx.targetName || ctx.targetId || '-'}, state=${transportState || '-'}, position=${relTime || '-'}, duration=${duration || '-'}, uri=${trackUri ? describeUrlForLog(trackUri) : '-'}`,
    );
  }

  override stopTimers(): void {
    this.pollTimer?.cancel();
    this.renewTimer?.cancel();
    this.pollTimer = null;
    this.renewTimer = null;
  }

  override async onLoseLink(): Promise<void> {
    await this.dropSubscription();
  }

  override onShutdown(): void {
    this.disarmPendingCallback();
  }

  override diagnosticsOnEmptyScan(requester: RouteMode): string | null {
    if (requester !== 'airplay') return null;
    if (this.targetCount > 0) {
      return '未发现 AirPlay 设备，请确认设备在同一局域网且 AirPlay 接收器已开启';
    }
    return (
      this.failureDiagnosticsText() ||
      '未发现 AirPlay / DLNA 设备，请确认设备在同一局域网且 AirPlay 接收器已允许当前网络访问'
    );
  }

  private async dropSubscription(): Promise<void> {
    const { ctx } = this;
    this.disarmPendingCallback();
    const current = this.subscription;
    this.subscription = null;
    if (!current) return;
    ctx.deps.gena?.untrackSubscription(current.sid);
    if (!ctx.deps.unsubscribe) return;
    try {
      await ctx.deps.unsubscribe(current.url, current.sid, current.host);
    } catch (error) {
      ctx.log('warn', `退订失败: ${String(error)}`);
    }
  }

  private disarmPendingCallback(): void {
    if (!this.pendingCallbackToken) return;
    this.ctx.deps.gena?.disarmToken(this.pendingCallbackToken);
    this.pendingCallbackToken = null;
  }

  override async stopSession(): Promise<void> {
    this.stopTimers();
    await this.dropSubscription();
    if (this.backend) {
      try {
        await this.backend.stop();
      } catch (error) {
        this.ctx.log('warn', `停止 DLNA 失败: ${String(error)}`);
      }
    }
    this.backend = null;
    this.device = null;
    this.lastPollLogAt = 0;
    this.lastPollLogKey = '';
  }
}
