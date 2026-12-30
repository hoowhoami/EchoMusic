/**
 * 远端媒体驱动公共基类：承载 DLNA 与小米云端投放完全一致的
 * play / pause / stop / seek / volume 命令语义与代次门校验。
 */
import type { OutputCapability } from '../../../shared/playbackOutput';
import type { RemoteBackend, RemoteMediaDriver, SessionDriverContext } from './types';
import { clampVolume } from './driverUtils';
import { SessionDriverBase } from './sessionDriverBase';

/** 软件端设置远端音量后的守卫窗口：覆盖云端音量回报滞后，避免旧轮询把滑块打回去。 */
const VOLUME_COMMAND_GUARD_MS = 3_000;

export abstract class RemoteMediaDriverBase extends SessionDriverBase implements RemoteMediaDriver {
  abstract readonly backend: RemoteBackend | null;
  protected abstract readonly protocolLabel: string;

  constructor(ctx: SessionDriverContext) {
    super(ctx);
  }

  /** 协议层是否禁用进度跳转（默认允许，子类可覆盖如小米公网直链）。 */
  get seekDisabled(): boolean {
    return false;
  }

  override get seekCapability(): OutputCapability['seek'] {
    return 'by-time';
  }

  override get relayedSupported(): boolean {
    return true;
  }

  abstract loadBody(
    url: string,
    generation: number,
    requestId?: number,
    trackId?: number | null,
    playerTrackSeqOverride?: number | null,
    startPositionSec?: number,
  ): Promise<{ seq: number; duration: number } | null>;

  abstract pollOnce(): Promise<void>;
  abstract stopTimers(): void;
  abstract stopSession(): Promise<void>;

  async playBody(generation: number): Promise<void> {
    const { ctx } = this;
    const backend = this.backend;
    if (ctx.shuttingDown || generation !== ctx.commands.current) return;
    if (ctx.link !== 'up' || !backend) throw new Error('设备已断开，已暂停。请重连或切回本机');
    // 用户显式点击播放即明确要夺回控制权：解除接管标记并正常下发 Play，
    // 避免误判接管后点播放只抛错导致会话彻底卡死（自动推进仍受 takenOver 门控保护）。
    if (ctx.takenOver) {
      ctx.applyPlaybackState({ takenOver: false });
    }
    if (!ctx.originalUrl && ctx.trackSeq <= 0) {
      const message = '设备尚未加载音源，无法播放';
      ctx.log(
        'warn',
        `${this.protocolLabel} 播放失败: target=${ctx.targetName || ctx.targetId || '-'}, ${message}`,
      );
      throw new Error(message);
    }
    try {
      await backend.play();
    } catch (error) {
      ctx.log(
        'warn',
        `${this.protocolLabel} Play 失败: target=${ctx.targetName || ctx.targetId || '-'}, error=${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    if (generation !== ctx.commands.current) return;
    ctx.applyPlaybackState({ playing: true, offlineStreak: 0 });
    ctx.emitPlayer('state-change', ctx.statePayload());
  }

  async pauseBody(generation: number): Promise<void> {
    const { ctx } = this;
    const backend = this.backend;
    if (ctx.shuttingDown || generation !== ctx.commands.current) return;
    if (!backend || ctx.link !== 'up') return;
    await backend.pause();
    if (generation !== ctx.commands.current) return;
    ctx.applyPlaybackState({ playing: false });
    ctx.emitPlayer('state-change', ctx.statePayload());
  }

  async stopBody(generation: number): Promise<void> {
    const { ctx } = this;
    const backend = this.backend;
    if (ctx.shuttingDown || generation !== ctx.commands.current) return;
    if (!backend) return;
    await backend.stop();
    if (generation !== ctx.commands.current) return;
    ctx.applyPlaybackState({ playing: false, position: 0 });
    ctx.emitPlayer('state-change', ctx.statePayload());
  }

  async seekBody(time: number, generation: number): Promise<void> {
    const { ctx } = this;
    const backend = this.backend;
    if (ctx.shuttingDown || generation !== ctx.commands.current) return;
    if (ctx.link !== 'up' || !backend) throw new Error('设备已断开，已暂停。请重连或切回本机');
    try {
      await backend.seek(time);
    } catch (error) {
      ctx.log(
        'warn',
        `${this.protocolLabel} Seek 失败: target=${ctx.targetName || ctx.targetId || '-'}, time=${time}, error=${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    if (generation !== ctx.commands.current) return;
    ctx.applyPlaybackState({ position: time });
    ctx.emitPlayer('seeked', time);
    ctx.emitPlayer('time-update', {
      time,
      trackSeq: ctx.playerEventTrackSeq(),
      generation: ctx.routeEpoch,
    });
  }

  async volumeBody(volume: number, generation: number): Promise<void> {
    const { ctx } = this;
    const backend = this.backend;
    if (ctx.shuttingDown || generation !== ctx.commands.current) return;
    if (!backend || ctx.link !== 'up') return;
    const clamped = clampVolume(volume);
    if (
      ctx.now() < ctx.volumeGuardUntil &&
      ctx.savedLocalVolume != null &&
      ctx.deviceVolume != null &&
      clamped === Math.round(ctx.savedLocalVolume) &&
      clamped !== Math.round(ctx.deviceVolume)
    ) {
      return;
    }
    await backend.setVolume(clamped);
    if (generation !== ctx.commands.current) return;
    ctx.applyPlaybackState({
      deviceVolume: clamped,
      volumeGuardUntil: ctx.now() + VOLUME_COMMAND_GUARD_MS,
    });
    if (ctx.targetId) ctx.rememberVolume(ctx.targetId, clamped);
    ctx.publish();
  }
}
