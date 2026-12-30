/**
 * 输出会话的纯决策逻辑（可测，不依赖 Electron/native）。
 *
 * 职责（design §4）：
 * - routeEpoch：目标切换使旧 generation 失效，旧事件不得推动新队列。
 * - STOPPED vs EOF：结合当前 URI、时长、位置与 pending command 判定，
 *   自然结束只推进一次；用户停止 / 外部接管 / 错误不算 EOF。
 * - 能力降级：命令被拒后下调能力，不只信协议标识。
 */
import type {
  OutputBackendSemantics,
  OutputCapability,
  OutputProtocol,
} from '../../shared/playbackOutput';

export interface RemoteStopContext {
  currentUri: string;
  eventUri: string | null;
  durationSec: number | null;
  positionSec: number;
  /** 设备报告的 TransportState = STOPPED / NO_MEDIA_PRESENT 等 */
  reportedState: string;
  pendingCommand: 'play' | 'pause' | 'seek' | 'next' | 'stop' | 'none';
  /** 刚下发 load/play/seek 等指令的保护窗口内（默认 false），窗口内不判 EOF。 */
  commandWindowActive?: boolean;
  /** 本曲是否已进入过 PLAYING（默认 true）；用户 Stop 后为 false，防止停在曲尾被反复当成自然结束。 */
  seenPlaying?: boolean;
  sessionEpoch: number;
  activeEpoch: number;
  trackGeneration: number;
  activeGeneration: number;
  ceassedLastPoll: boolean;
  /** 贴近曲尾（位置 + 缓冲余量 >= duration） */
  nearEnd: boolean;
}

export type StopClassification =
  | { kind: 'eof'; proceed: true }
  | { kind: 'user-stop'; proceed: false }
  | { kind: 'other-controller'; proceed: false }
  | { kind: 'error'; proceed: false }
  | { kind: 'stale'; proceed: false }
  | { kind: 'pending-command'; proceed: false };

const STOPPED_STATES = ['STOPPED', 'NO_MEDIA_PRESENT', 'IDLE'];

/** 贴近曲尾的余量（秒）：位置距曲尾不超过该值视为到达曲尾；STOP 分类与 DLNA STOPPED 位置清零保留共用。 */
export const REMOTE_EOF_TAIL_MARGIN_SEC = 2.5;

/** URI 等价比较：容忍设备回读时对百分号编码的归一化差异（如 %20/空格、中文转义、hex 大小写）。 */
export function sameUpnpUri(left: string, right: string): boolean {
  const a = left.trim();
  const b = right.trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const decodeSafe = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  return decodeSafe(a) === decodeSafe(b);
}

/**
 * EOF 判定：远端 STOPPED 不能直接当作 EOF。
 * 1) 旧会话/旧代事件 -> stale，丢弃。
 * 2) pending command 未了结或处于指令保护窗 -> 不推进；由后续观测再判。
 * 3) URI 不吻合 -> other-controller 接管或错误。
 * 4) 未见过 PLAYING（如用户主动 Stop 或刚装载未播）-> user-stop。
 * 5) 贴近曲尾 -> eof；否则 user-stop/error。
 */
export function classifyRemoteStop(ctx: RemoteStopContext): StopClassification {
  if (ctx.sessionEpoch !== ctx.activeEpoch || ctx.trackGeneration !== ctx.activeGeneration) {
    return { kind: 'stale', proceed: false };
  }
  if (ctx.pendingCommand !== 'none' || ctx.commandWindowActive) {
    // 我们自己的命令可能刚把设备带到 STOPPED（如 stop/seek/load 边界）。
    return { kind: 'pending-command', proceed: false };
  }
  // 空字符串视为设备未上报有效 URI，不应误判为其他控制端接管。
  if (ctx.eventUri && ctx.currentUri && !sameUpnpUri(ctx.eventUri, ctx.currentUri)) {
    return { kind: 'other-controller', proceed: false };
  }

  const stopped = STOPPED_STATES.some((s) => ctx.reportedState.toUpperCase().includes(s));
  if (!stopped) return { kind: 'user-stop', proceed: false };
  if (ctx.seenPlaying === false) return { kind: 'user-stop', proceed: false };

  const atEnd =
    ctx.durationSec != null &&
    Number.isFinite(ctx.durationSec) &&
    ctx.durationSec > 0 &&
    ctx.positionSec >= ctx.durationSec - REMOTE_EOF_TAIL_MARGIN_SEC;

  if (ctx.nearEnd || atEnd) return { kind: 'eof', proceed: true };
  // 已知时长但停在中间：用户停止或外部控制。
  if (ctx.durationSec != null && ctx.durationSec > 0) return { kind: 'user-stop', proceed: false };
  // 时长未知：无法证明自然结束。
  return { kind: 'user-stop', proceed: false };
}

/** 位置回绕 EOF 的保护窗口：排除切歌后旧位置残留与 seek 尚未生效的位置抖动。 */
export const REMOTE_LOOP_GUARD_MS = 10_000;

export interface RemoteLoopRestartContext {
  /** 已知曲目时长（秒）；未知或非正数时不判定。 */
  durationSec: number | null;
  /** 上一次连续 PLAYING 观测到的位置（秒），无有效样本时为 null。 */
  previousPositionSec: number | null;
  /** 本次观测到的位置（秒），本次未上报位置时为 null。 */
  positionSec: number | null;
  msSinceLoad: number;
  /** 从未 seek 时传 Infinity。 */
  msSinceSeek: number;
  pendingCommand: RemoteStopContext['pendingCommand'];
}

/**
 * 部分 DLNA 渲染器（如小爱音箱 Pro 一代 S12 固件）把 DLNA 播放硬编码为单首列表循环，
 * 底层播完不会进入 STOPPED，而是在 PLAYING 状态下把位置归零重新播放。
 * 当上一次位置贴近曲尾、本次位置在排除 load/seek 保护期后大幅回落到开头（或越过总时长仍在累加播放）时，
 * 认定为自然结束。正常会进入 STOPPED 的设备不受影响，也不会提前截断曲尾。
 */
export function detectRemoteLoopRestart(ctx: RemoteLoopRestartContext): boolean {
  if (ctx.pendingCommand !== 'none') return false;
  const duration = ctx.durationSec;
  if (duration == null || !Number.isFinite(duration) || duration <= 0) return false;
  const prev = ctx.previousPositionSec;
  const pos = ctx.positionSec;
  if (prev == null || pos == null || !Number.isFinite(prev) || !Number.isFinite(pos)) return false;
  if (ctx.msSinceLoad < REMOTE_LOOP_GUARD_MS || ctx.msSinceSeek < REMOTE_LOOP_GUARD_MS) {
    return false;
  }

  // 短音频（如不足 10s 的提示音）按比例缩小回退幅度阈值（下限 1s），避免永远无法触发循环检测。
  const rewindThreshold = Math.min(10, Math.max(1, duration * 0.5));

  // 循环后位置不归零而是继续累加：越过总时长余量且上一次已到时长仍在 PLAYING。
  if (pos > duration + rewindThreshold && prev >= duration) return true;

  // 位置回绕：上一次在结尾窗口内，本次明显回落且落回开头区间（前 15 秒或前 30% 以内）。
  // 短曲结尾窗口不超过后半段（上限 15s、下限 1s），避免把整首歌都当成结尾而误判中段抖动。
  const tailWindow = Math.min(15, Math.max(1, duration * 0.5));
  const startWindow = Math.min(15, duration * 0.3);
  return prev >= duration - tailWindow && prev - pos >= rewindThreshold && pos <= startWindow;
}

/** EOF 校验：自然结束只推进一次（配合宿主侧 generation 递增）。 */
export function shouldEmitPlaybackEnded(
  prev: StopClassification,
  next: StopClassification,
): boolean {
  return prev.kind !== 'eof' && next.kind === 'eof';
}

export interface EpochGate {
  routeEpoch: number;
  trackGeneration: number;
}

/** 会话竞争：事件/结果只有在 epoch 与 generation 都匹配时才被接受。 */
export function acceptsEvent(
  gate: EpochGate,
  event: { routeEpoch?: number; trackGeneration?: number },
): boolean {
  if (event.routeEpoch !== undefined && event.routeEpoch !== gate.routeEpoch) return false;
  if (event.trackGeneration !== undefined && event.trackGeneration !== gate.trackGeneration) {
    return false;
  }
  return true;
}

/** 目标切换：旧 generation 全部作废，成功提交后返回新的 active gate。 */
export function advanceGate(previous: EpochGate, bumpGeneration: boolean): EpochGate {
  return {
    routeEpoch: previous.routeEpoch + 1,
    trackGeneration: bumpGeneration ? previous.trackGeneration + 1 : previous.trackGeneration,
  };
}

export interface CommandResult {
  ok: boolean;
  rejectedAction?: 'pause' | 'seek' | 'volume' | 'mute' | 'rate';
}

/** 能力降级：失败命令下调对应能力，未知保持不可保证。 */
export function degradeCapability(cap: OutputCapability, result: CommandResult): OutputCapability {
  const next = { ...cap };
  if (!result.ok) {
    switch (result.rejectedAction) {
      case 'pause':
        next.pause = false;
        break;
      case 'seek':
        next.seek = 'none';
        break;
      case 'volume':
        next.volume = false;
        break;
      case 'mute':
        next.mute = false;
        break;
      case 'rate':
        next.rate = false;
        break;
    }
  }
  return next;
}

/** 音量映射：DLNA 0-100 直通；AirPlay 用遥控音量（0-100），避免本机二次衰减。 */
export function applyRemoteVolumePolicy(volume0to100: number): number {
  return Math.max(0, Math.min(100, Math.round(volume0to100)));
}

/** 时钟模型：短时插值 + 定期校正；数据过期即停止伪装精确进度。 */
export const POSITION_VALIDITY_MS = 15_000;

export function interpolatePosition(
  observed: { positionSec: number; observedAt: number },
  clock: { timestamp: number; accuracy: 'accurate' | 'approximate' },
): { positionSec: number; accuracy: 'accurate' | 'approximate' | 'unknown' } {
  if (
    clock.accuracy === 'accurate' &&
    clock.timestamp - observed.observedAt <= POSITION_VALIDITY_MS
  ) {
    return { positionSec: observed.positionSec, accuracy: 'accurate' };
  }
  return { positionSec: observed.positionSec, accuracy: 'unknown' };
}

export function protocolBackendSemantics(protocol: OutputProtocol): OutputBackendSemantics {
  switch (protocol) {
    case 'dlna':
      return 'remote-media';
    case 'airplay':
      return 'local-pcm';
    default:
      return 'remote-media';
  }
}

/** 断线默认暂停：不自动外放、不推进队列；保留最近可信位置。 */
export function handleDisconnect(prevPosition: number): {
  paused: true;
  lastKnownPositionSec: number;
} {
  return { paused: true, lastKnownPositionSec: prevPosition };
}
