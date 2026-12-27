/**
 * 小米音箱会话驱动：拥有云端目标列表与刷新 flight、登录态联动、
 * XiaomiBackend 实例、2s 云端状态轮询 + 270ms 本地进度补帧定时器与投递诊断文案。
 */
import { EventEmitter } from 'node:events';
import { DEFAULT_PLAYER_VOLUME } from '../../../shared/playback';
import type {
  OutputCapability,
  OutputInitialMedia,
  OutputTargetEntry,
} from '../../../shared/playbackOutput';
import { XiaomiBackend } from '../../mediaTransport/xiaomiAdapter';
import { isXiaomiNoFlacHardware, type XiaomiDeviceInfo } from '../../../shared/xiaomiCast';
import { createSpeakerLanDetector, type SpeakerLanDetector } from '../xiaomiLanPresence';
import { RemoteMediaDriverBase } from './remoteMediaDriverBase';
import { OFFLINE_LIMIT, clampVolume, xiaomiTargetNote } from './driverUtils';
import type {
  CancelableTimer,
  SessionDriverContext,
  SessionPlaybackPatch,
  XiaomiTarget,
} from './types';

export class XiaomiSessionDriver extends RemoteMediaDriverBase {
  readonly protocol = 'xiaomi' as const;
  protected readonly protocolLabel = '小米音箱';
  override backend: XiaomiBackend | null = null;

  private readonly targets = new Map<string, XiaomiTarget>();
  private refreshingFlag = false;
  private refreshFlight: Promise<void> | null = null;
  private pollInFlight = false;
  private pollTimer: CancelableTimer | null = null;
  private positionTimer: CancelableTimer | null = null;
  private lastStatusCode = -2;
  private lastStatusLogAt = 0;
  private lastPublishedSeek = '';
  private lastPublishedRelayed: boolean | undefined = undefined;
  private speakerLanDetector: SpeakerLanDetector | null = null;

  constructor(ctx: SessionDriverContext) {
    super(ctx);
  }

  override get seekDisabled(): boolean {
    return this.backend?.seekCapability === 'none';
  }

  override get seekCapability(): OutputCapability['seek'] {
    return this.backend?.seekCapability ?? 'by-time';
  }

  get refreshing(): boolean {
    return this.refreshingFlag;
  }

  override get scanningActive(): boolean {
    return this.refreshingFlag;
  }

  get targetCount(): number {
    return this.targets.size;
  }

  clearTargets(): void {
    this.targets.clear();
  }

  noteDevices(devices: XiaomiDeviceInfo[]): void {
    const { ctx } = this;
    if (ctx.shuttingDown) return;
    const seen = new Set<string>();
    for (const device of devices) {
      const id = String(device.deviceId ?? '').trim();
      if (!id) continue;
      seen.add(id);
      const displayName = device.name?.trim() || device.model?.trim() || '小米音箱';
      this.targets.set(id, {
        kind: 'xiaomi',
        targetId: id,
        displayName,
        hardware: device.hardware ?? '',
        model: device.model ?? '',
        miotDid: device.miotDid ?? '',
        mac: device.mac ?? '',
      });
    }
    for (const id of [...this.targets.keys()]) {
      if (!seen.has(id)) {
        this.targets.delete(id);
        // 云端列表移除当前活动音箱不等于传输断开；只有状态轮询确认离线才 loseLink。
      }
    }
    ctx.publish();
  }

  /** 从小米云拉取账号下的音箱列表并刷新投放目标（并发去重）。 */
  refreshDevices(): Promise<void> {
    if (this.refreshFlight) return this.refreshFlight;
    const { ctx } = this;
    this.refreshFlight = (async () => {
      const loggedIn = ctx.deps.xiaomiAuthStatus?.()?.loggedIn !== false;
      if (!ctx.deps.xiaomi?.available || !loggedIn || ctx.shuttingDown) {
        if (this.targets.size > 0) this.noteDevices([]);
        return;
      }
      this.refreshingFlag = true;
      ctx.publish();
      try {
        const devices = await ctx.deps.xiaomi.listDevices();
        if (ctx.shuttingDown) return;
        this.noteDevices(devices);
      } catch (error) {
        ctx.log(
          'warn',
          `小米音箱云端列表获取失败: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        this.refreshingFlag = false;
        ctx.publish();
      }
    })().finally(() => {
      this.refreshFlight = null;
    });
    return this.refreshFlight;
  }

  /** 登录态变化后刷新目标并广播给渲染层；活跃小米会话失权时立即断链。 */
  notifyAuthChanged(): void {
    const { ctx } = this;
    if (ctx.shuttingDown) return;
    const auth = ctx.deps.xiaomiAuthStatus?.();
    if (!auth?.loggedIn) {
      this.targets.clear();
      // 活跃小米会话失去登录态：立即断链并明确提示登录失效，不再等约 6 秒轮询后误报 device-offline。
      if (ctx.mode === 'xiaomi' && ctx.link === 'up') {
        void ctx.loseLink('auth-expired');
        return;
      }
    }
    if (ctx.wantsScan && auth?.loggedIn) {
      void this.refreshDevices();
    }
    ctx.publish();
  }

  targetEntries(): OutputTargetEntry[] {
    const { ctx } = this;
    return [...this.targets.values()].map((target) => ({
      targetId: target.targetId,
      protocol: 'xiaomi',
      displayName: target.displayName,
      manufacturer: '小米',
      modelName: target.hardware || target.model || undefined,
      hardware: target.hardware || undefined,
      modelDescription: target.model || undefined,
      note: xiaomiTargetNote(target),
      lastSeenAt: ctx.now(),
      connection: {
        connected: ctx.mode === 'xiaomi' && ctx.targetId === target.targetId && ctx.link === 'up',
        available: true,
      },
    }));
  }

  getTarget(targetId: string): XiaomiTarget | undefined {
    return this.targets.get(targetId);
  }

  override async connectTarget(
    targetId: string,
    options: { initialMedia?: OutputInitialMedia },
  ): Promise<{ ok: boolean; error?: string } | null> {
    const target = this.getTarget(targetId);
    return target ? this.connect(target, options.initialMedia) : null;
  }

  deliveryLabel(): string {
    if (this.backend) {
      return this.backend.deliveryKind === 'direct' ? '公网直链' : '局域网中转';
    }
    const mode = this.ctx.deps.xiaomiDeliveryMode?.() ?? 'auto';
    return mode === 'direct' ? '公网直链' : mode === 'relay' ? '局域网中转' : '自动投递';
  }

  deliveryDiagnosticsText(): string {
    const { ctx } = this;
    const mode = ctx.deps.xiaomiDeliveryMode?.() ?? 'auto';
    const kind = this.backend ? this.backend.deliveryKind : null;
    let deliveryText: string;
    if (kind === 'direct') {
      deliveryText = '当前音源经公网直链发送（同局域网与异地均可直达，直链模式不支持进度拖动）';
    } else if (kind === 'relay') {
      deliveryText = '当前音源经本机局域网中转发送（需音箱与电脑在同一局域网）';
    } else if (mode === 'direct') {
      deliveryText = '当前设置为公网直链模式（音源将按公网直链发送）';
    } else if (mode === 'relay') {
      deliveryText = '当前设置为局域网中转模式（音源将经本机局域网中转发送）';
    } else {
      deliveryText =
        '自动模式：先判断音箱是否处于当前内网，在内网优先局域网中转，不在内网才转公网直链（本地或受限音源仍走中转）';
    }
    return `已连接小米音箱。${deliveryText}，本机音效不会作用在投放音频上`;
  }

  async connect(
    target: XiaomiTarget,
    initialMedia?: OutputInitialMedia,
  ): Promise<{ ok: boolean; error?: string }> {
    const { ctx } = this;
    const control = ctx.deps.xiaomi;
    if (!control?.available || !ctx.deps.media) {
      return { ok: false, error: '小米音箱投放尚未就绪（原生模块或媒体中转不可用）' };
    }
    if (ctx.deps.xiaomiAuthStatus && !ctx.deps.xiaomiAuthStatus()?.loggedIn) {
      return { ok: false, error: '请先登录小米账号' };
    }

    let volume: number | null = null;
    let volumeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const status = await Promise.race([
        control.getPlayStatus(target.targetId),
        new Promise<null>((resolve) => {
          volumeTimer = setTimeout(() => resolve(null), 4_000);
          volumeTimer.unref?.();
        }),
      ]);
      if (status && status.volume != null && Number.isFinite(status.volume)) {
        volume = clampVolume(status.volume);
      }
    } catch {
      // 首次连接读不到音量时用本机音量兜底。
    } finally {
      if (volumeTimer) clearTimeout(volumeTimer);
    }

    await ctx.stopRemote(false);
    if (ctx.shuttingDown) return ctx.canceledConnection();
    const localState = ctx.deps.local.getState();
    let handoffUrl = String(initialMedia?.url ?? localState?.path ?? '').trim();
    const noFlacHardware = isXiaomiNoFlacHardware(target.hardware || target.model);
    const unsupportedHandoffFormat = noFlacHardware
      ? /\.(ogg|flac|mkv)(\?|$)/i.test(handoffUrl)
      : /\.(ogg|mkv)(\?|$)/i.test(handoffUrl);
    if (!initialMedia?.url && unsupportedHandoffFormat) {
      // 本机音源为音箱不支持的容器且直链预解析未拿到：宁可暂不交接，也不推给音箱反复播报失败。
      // 非白名单机型支持本地 FLAC 中转，因此只拦截所有小米机型都不支持的 OGG/MKV。
      ctx.log(
        'warn',
        noFlacHardware
          ? '小米音箱交接跳过非 MP3 本机音源，请重新播放歌曲以 MP3 投放'
          : '小米音箱交接跳过 OGG/MKV 本机音源，请重新播放歌曲解析为 MP3/FLAC 后再投放',
      );
      handoffUrl = '';
    }
    const handoffPosition =
      Number.isFinite(localState?.timePos) && (localState?.timePos ?? 0) > 0
        ? Number(localState?.timePos)
        : 0;
    const handoffWasPlaying = Boolean(localState?.playing) && !localState?.paused;
    if (
      (ctx.trackMeta.durationMs == null || ctx.trackMeta.durationMs <= 0) &&
      Number.isFinite(localState?.duration) &&
      (localState?.duration ?? 0) > 0
    ) {
      // trackMeta 异步到达前先借用本机播放器时长，保证接管时的偏移 seek 可计算。
      ctx.updateTrackMeta({ durationMs: Number(localState?.duration) * 1000 });
    }
    try {
      await ctx.deps.local.pause();
    } catch (error) {
      ctx.log('warn', `暂停本机失败: ${String(error)}`);
    }
    if (ctx.shuttingDown) return ctx.canceledConnection();

    ctx.beginRouteSession({
      mode: 'xiaomi',
      targetId: target.targetId,
      targetName: target.displayName || '小米音箱',
      volume: volume ?? clampVolume(localState?.volume ?? DEFAULT_PLAYER_VOLUME),
      savedLocalVolume: localState?.volume,
      withMediaSession: true,
      volumeGuard: true,
    });
    const backendBus = new EventEmitter();
    // 回调在 backend 构造完成后异步触发，闭包引用 backend 做实例隔离，杜绝旧 backend 污染新会话。
    const token = ctx.sessionToken;
    this.speakerLanDetector = createSpeakerLanDetector({
      getArpEntries: () => ctx.deps.xiaomi?.getLanArpEntries?.() ?? [],
      log: (level, message) => ctx.log(level, message),
    });
    const backend = new XiaomiBackend({
      targetId: target.targetId,
      hardware: target.hardware || target.model,
      displayName: ctx.targetName,
      routeEpoch: ctx.routeEpoch,
      trackGeneration: 1,
      control,
      media: ctx.deps.media,
      mediaSessionId: ctx.mediaSessionId,
      bus: backendBus,
      now: ctx.now,
      allowLoopbackRelay: ctx.deps.allowLoopbackRelay,
      log: (level: 'info' | 'warn' | 'error', message: string) => ctx.log(level, message),
      getDeliveryMode: () => ctx.deps.xiaomiDeliveryMode?.() ?? 'auto',
      isSpeakerOnLan: async () => {
        if (!this.speakerLanDetector) return false;
        const mac = this.targets.get(target.targetId)?.mac || target.mac || '';
        const status = await this.speakerLanDetector({
          deviceId: target.targetId,
          mac,
        });
        return status.onLan;
      },
      onPlaybackError: (message: string) => {
        if (token !== ctx.sessionToken || ctx.mode !== 'xiaomi' || backend !== this.backend) return;
        ctx.setDiagnostics(message);
        ctx.emitPlayer('error', { code: 'output-xiaomi-play-failed', message });
        ctx.publish();
      },
      onActiveTokenChange: (tokenValue: string | null) => {
        if (token !== ctx.sessionToken || ctx.mode !== 'xiaomi' || backend !== this.backend) return;
        ctx.applyPlaybackState({ activeToken: tokenValue });
      },
    });
    this.backend = backend;
    backendBus.on('playback-ended', (payload: { trackGeneration?: number } | undefined) => {
      if (token !== ctx.sessionToken || ctx.link !== 'up' || backend !== this.backend) return;
      ctx.applyPlaybackState({ playing: false });
      ctx.emitPlayer('state-change', ctx.statePayload());
      ctx.emitPlayer('playback-end', 'eof', {
        trackSeq: ctx.playerEventTrackSeq(payload?.trackGeneration),
        generation: ctx.routeEpoch,
      });
    });
    this.stopTimers();
    this.pollTimer = ctx.schedule(() => {
      void ctx.pollOnce();
    }, 2000);
    // 云端状态轮询 2 秒一次不足以驱动 UI 自然进度：用本地插值定时器按音箱锚点/墙钟高频补发 time-update。
    this.positionTimer = ctx.schedule(() => this.tickPosition(), 270);
    this.lastPublishedSeek = '';
    this.lastPublishedRelayed = undefined;
    ctx.setDiagnostics(this.deliveryDiagnosticsText());

    if (handoffUrl) {
      if (initialMedia?.mime || initialMedia?.durationMs) {
        ctx.updateTrackMeta({
          mime: initialMedia.mime ?? ctx.trackMeta.mime,
          durationMs: initialMedia.durationMs ?? ctx.trackMeta.durationMs,
        });
      }
      const generation = ctx.commands.bump();
      const handoffTrackSeq =
        Number.isFinite(localState?.trackSeq) && (localState?.trackSeq ?? 0) > 0
          ? Number(localState?.trackSeq)
          : null;
      try {
        const handoff = await ctx.commands.run(async () => {
          // 交接位置直接作为字节偏移起点下发，只推一次流，避免先起播再立刻 seek 重推两条流。
          const result = await this.loadBody(
            handoffUrl,
            generation,
            generation,
            undefined,
            handoffTrackSeq,
            handoffPosition > 0.5 ? handoffPosition : undefined,
          );
          if (!result || ctx.shuttingDown || generation !== ctx.commands.current) return null;
          if (handoffWasPlaying && !ctx.takenOver) {
            await this.playBody(generation);
          } else if (!handoffWasPlaying && !ctx.takenOver) {
            // 本机原本暂停：音箱收到 playUrl 会自动起播，立即下发暂停让曲目在音箱端待命而不出声。
            await this.pauseBody(generation);
          }
          return result;
        });
        if (ctx.shuttingDown) return ctx.canceledConnection();
        ctx.setDiagnostics(
          handoff
            ? handoffWasPlaying
              ? `已连接并开始投放当前歌曲（${this.deliveryLabel()}）`
              : `已连接，当前歌曲已发送至音箱并保持暂停待命（${this.deliveryLabel()}）`
            : this.deliveryDiagnosticsText(),
        );
      } catch (error) {
        if (ctx.shuttingDown) return ctx.canceledConnection();
        if (generation !== ctx.commands.current) return { ok: true };
        const message = error instanceof Error ? error.message : String(error);
        ctx.log(
          'warn',
          `小米音箱接管当前音源失败: target=${ctx.targetName || '-'}, error=${message}`,
        );
        await ctx.stopRemote(false);
        if (ctx.shuttingDown) return ctx.canceledConnection();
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
      ctx.log('info', `小米音箱已连接，当前本机无音源可接管: target=${ctx.targetName}`);
    }
    ctx.publish();
    ctx.emitPlayer('state-change', ctx.statePayload());
    return { ok: true };
  }

  /**
   * 纯本地位置补帧（270ms）：不发任何小米云请求，直接用 backend 锚点+墙钟插值发 time-update。
   */
  private tickPosition(): void {
    const { ctx } = this;
    const backend = this.backend;
    if (
      ctx.shuttingDown ||
      ctx.mode !== 'xiaomi' ||
      ctx.link !== 'up' ||
      !ctx.playing ||
      !backend ||
      ctx.trackSeq <= 0
    ) {
      return;
    }
    ctx.applyPlaybackState({ position: backend.currentPositionSec() });
    ctx.emitPlayer('time-update', {
      time: ctx.position,
      trackSeq: ctx.playerEventTrackSeq(),
      generation: ctx.routeEpoch,
    });
  }

  async pollOnce(): Promise<void> {
    const { ctx } = this;
    if (
      ctx.shuttingDown ||
      ctx.mode !== 'xiaomi' ||
      ctx.link !== 'up' ||
      !this.backend ||
      !ctx.deps.xiaomi ||
      !ctx.targetId
    ) {
      return;
    }
    if (this.pollInFlight) return;
    this.pollInFlight = true;
    const token = ctx.sessionToken;
    const backend = this.backend;
    const targetId = ctx.targetId;
    try {
      const sample = await ctx.deps.xiaomi.getPlayStatus(targetId);
      if (
        ctx.shuttingDown ||
        token !== ctx.sessionToken ||
        backend !== this.backend ||
        ctx.mode !== 'xiaomi' ||
        ctx.link !== 'up'
      ) {
        return;
      }
      ctx.applyPlaybackState({ offlineStreak: 0 });
      if (sample.status !== this.lastStatusCode || ctx.now() - this.lastStatusLogAt > 30_000) {
        this.lastStatusCode = sample.status;
        this.lastStatusLogAt = ctx.now();
        ctx.log(
          'info',
          `小米音箱状态回报: target=${ctx.targetName || '-'}, status=${sample.status}, position=${sample.positionSec.toFixed(1)}s, reported=${sample.positionReported}, duration=${sample.durationSec.toFixed(1)}s, volume=${sample.volume ?? '-'}`,
        );
      }
      backend.observeStatus({
        status: sample.status,
        volume: sample.volume ?? null,
        positionSec: sample.positionSec,
        durationSec: sample.durationSec,
        positionReported: sample.positionReported,
      });
      const state = await backend.getState();
      if (
        ctx.shuttingDown ||
        token !== ctx.sessionToken ||
        backend !== this.backend ||
        ctx.link !== 'up'
      ) {
        return;
      }
      const wasPlaying = ctx.playing;
      const volumeBefore = ctx.deviceVolume;
      const patch: SessionPlaybackPatch = {
        position: state.positionSec,
        duration: state.durationSec ?? ctx.duration,
        trackSeq: state.trackGeneration,
        playing: state.state === 'playing',
        activeToken: backend.activeToken,
      };
      if (
        sample.volume != null &&
        Number.isFinite(sample.volume) &&
        ctx.now() >= ctx.volumeGuardUntil
      ) {
        const nextVolume = clampVolume(sample.volume);
        patch.deviceVolume = nextVolume;
        if (ctx.targetId) ctx.rememberVolume(ctx.targetId, nextVolume);
      }
      ctx.applyPlaybackState(patch);
      if (ctx.trackSeq > 0) {
        ctx.emitPlayer('time-update', {
          time: ctx.position,
          trackSeq: ctx.playerEventTrackSeq(),
          generation: ctx.routeEpoch,
        });
      }
      if (wasPlaying !== ctx.playing) {
        ctx.emitPlayer('state-change', ctx.statePayload());
      }
      // 进度变化走 time-update；播放态、音量或 seek/relayed 能力变化时才重建 snapshot/targets 推送给 UI。
      const capabilitiesChanged =
        backend.seekCapability !== this.lastPublishedSeek ||
        Boolean(ctx.activeToken) !== this.lastPublishedRelayed;
      if (wasPlaying !== ctx.playing || volumeBefore !== ctx.deviceVolume || capabilitiesChanged) {
        ctx.publish();
      }
    } catch (error) {
      if (token !== ctx.sessionToken || ctx.mode !== 'xiaomi') return;
      const message = error instanceof Error ? error.message : String(error);
      if (
        ctx.deps.xiaomiAuthStatus?.()?.loggedIn === false ||
        /AUTH_EXPIRED|登录态已失效|登录已失效/.test(message)
      ) {
        await ctx.loseLink('auth-expired');
        return;
      }
      const streak = ctx.notePollFailure();
      ctx.log('warn', `小米音箱状态轮询失败 (${streak}/${OFFLINE_LIMIT}): ${message}`);
      if (streak >= OFFLINE_LIMIT) {
        await ctx.loseLink('device-offline');
      }
    } finally {
      this.pollInFlight = false;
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
    const backend = this.backend;
    await backend.setTrackMeta(ctx.trackMeta);
    if (ctx.shuttingDown || generation !== ctx.commands.current || backend !== this.backend)
      return null;
    if (startPositionSec != null && startPositionSec > 0.5) {
      backend.prepareStartPosition(startPositionSec);
    }
    // XiaomiBackend 的 setSourceHint 只消费 mime，relayed 能力由 loadAt 后的 activeToken 决定。
    backend.setSourceHint({ mime: ctx.trackMeta.mime ?? undefined });
    // XiaomiBackend.loadMkv 忽略分轨 id 统一走 loadAt；分轨在小米端由上游直链承载。
    const loaded =
      trackId != null && trackId > 0 ? await backend.loadMkv(url) : await backend.load(url);
    if (!loaded || generation !== ctx.commands.current || backend !== this.backend) {
      await backend.stop().catch(() => undefined);
      return null;
    }
    ctx.applyPlaybackState({
      activeToken: backend.activeToken,
      originalUrl: url,
      position: backend.currentPositionSec(),
      duration: loaded.duration,
      trackSeq: loaded.seq,
      playerTrackSeq:
        playerTrackSeqOverride != null && playerTrackSeqOverride > 0
          ? playerTrackSeqOverride
          : loaded.seq,
      playing: false,
      sourceStale: false,
    });
    // loadAt 会改变投递方式（公网直链 vs 中转），同步刷新诊断文案并立即发布最新 seek/relayed 能力，
    // 避免空载连接后点播公网歌曲、直链/本地互切或改 deliveryMode 后渲染层能力长期滞后。
    ctx.setDiagnostics(this.deliveryDiagnosticsText());
    ctx.publish();
    return loaded;
  }

  /** 宿主 publish 钩子：同步已发布的 seek/relayed 基线，供轮询差分判断使用。 */
  override onPublished(): void {
    if (this.ctx.mode !== 'xiaomi' || !this.backend) return;
    this.lastPublishedSeek = this.backend.seekCapability;
    this.lastPublishedRelayed = Boolean(this.ctx.activeToken);
  }

  override stopTimers(): void {
    this.pollTimer?.cancel();
    this.positionTimer?.cancel();
    this.pollTimer = null;
    this.positionTimer = null;
  }

  override async stopSession(): Promise<void> {
    this.stopTimers();
    if (this.backend) {
      try {
        await this.backend.stop();
      } catch (error) {
        this.ctx.log('warn', `停止小米音箱失败: ${String(error)}`);
      }
    }
    this.backend = null;
  }
}
