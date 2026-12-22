/**
 * AB 循环的共享模型、校验与展示计算。
 *
 * 与 EchoMusicNext 的 PlaybackAbLoop 保持同一口径：-1 表示未设置，0 是合法时间点；
 * startMs/endMs 均使用原曲整数毫秒，开启时要求 0 <= startMs < endMs <= durationMs。
 */
export interface AbLoopSnapshot {
  available: boolean;
  enabled: boolean;
  startMs: number;
  endMs: number;
}

export interface AbLoopRangeInput {
  startMs: number;
  endMs: number;
  enabled: boolean;
  revision?: string | number;
}

export const EMPTY_AB_LOOP: AbLoopSnapshot = {
  available: false,
  enabled: false,
  startMs: -1,
  endMs: -1,
};

export const AB_LOOP_MAX_TIMESTAMP_MS = 1e12;

const finiteInteger = (value: unknown, fallback: number) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : fallback;
};

/** 规范化快照（nowPlaying / mini 跨窗口载荷使用），缺失字段回落到未设置。 */
export const normalizeAbLoopSnapshot = (value: unknown): AbLoopSnapshot => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...EMPTY_AB_LOOP };
  }
  const record = value as Record<string, unknown>;
  return {
    available: Boolean(record.available),
    enabled: Boolean(record.enabled),
    startMs: finiteInteger(record.startMs, -1),
    endMs: finiteInteger(record.endMs, -1),
  };
};

export const isAbLoopSnapshotEqual = (left: AbLoopSnapshot, right: AbLoopSnapshot) =>
  left.available === right.available &&
  left.enabled === right.enabled &&
  left.startMs === right.startMs &&
  left.endMs === right.endMs;

/** 插件与歌词页 API 的时间点校验：必须是 [-1, 1e12] 内的整数。 */
export const isValidAbLoopTimestamp = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= -1 &&
  value <= AB_LOOP_MAX_TIMESTAMP_MS;

/**
 * 校验并解析 AB 循环提交参数：startMs/endMs 为整数、enabled 为布尔；
 * revision 可选，存在时由调用方对照当前播放代次。
 */
export const parseAbLoopRangeInput = (value: unknown): AbLoopRangeInput | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    !isValidAbLoopTimestamp(record.startMs) ||
    !isValidAbLoopTimestamp(record.endMs) ||
    typeof record.enabled !== 'boolean'
  ) {
    return null;
  }
  const revision = record.revision;
  if (
    revision !== undefined &&
    typeof revision !== 'string' &&
    !(typeof revision === 'number' && Number.isFinite(revision))
  ) {
    return null;
  }
  return {
    startMs: record.startMs,
    endMs: record.endMs,
    enabled: record.enabled,
    ...(revision !== undefined ? { revision } : {}),
  };
};

/** 进度条上 AB 区间装饰的几何（与 Next PlaybackProgress 的 loopOverlay 同口径）。 */
export interface AbLoopOverlayGeometry {
  visible: boolean;
  valid: boolean;
  condensed: boolean;
  span: { x: number; width: number; height: number };
  start: { visible: boolean; x: number };
  end: { visible: boolean; x: number };
}

const clamp = (value: number, min: number, max: number) =>
  max < min ? min : Math.max(min, Math.min(max, value));

export const resolveAbLoopOverlayGeometry = (
  width: number,
  durationMs: number,
  startMs: number,
  endMs: number,
): AbLoopOverlayGeometry => {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 0;
  const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const valid = safeDuration > 0 && startMs >= 0 && endMs > startMs;
  const leftPoint =
    safeWidth > 0 && safeDuration > 0 ? Math.round((safeWidth * startMs) / safeDuration) : 0;
  const rightPoint =
    safeWidth > 0 && safeDuration > 0 ? Math.round((safeWidth * endMs) / safeDuration) : 0;
  const condensed = valid && safeWidth > 0 && rightPoint - leftPoint < 6;
  const tickX = (point: number) => clamp(point - 1, 0, safeWidth - 2);
  return {
    visible: valid,
    valid,
    condensed,
    span: {
      x: condensed ? clamp((leftPoint + rightPoint - 6) / 2, 0, safeWidth - 6) : leftPoint,
      width: condensed ? 6 : Math.max(0, rightPoint - leftPoint),
      height: condensed ? 3 : 2,
    },
    start: {
      visible: startMs >= 0 && !condensed,
      x: tickX(leftPoint),
    },
    end: {
      visible: endMs >= 0 && !condensed,
      x: tickX(rightPoint),
    },
  };
};

/**
 * 进度条预览时间的展示格式：mm:ss.d（小时以上沿用 formatDuration 的小时位），
 * 未设置返回 --:--.-。
 */
export const formatAbLoopTime = (ms: number, formatDuration: (seconds: number) => string) => {
  if (!Number.isFinite(ms) || ms < 0) return '--:--.-';
  const seconds = Math.floor(ms / 1000);
  const tenths = Math.floor((ms % 1000) / 100);
  return `${formatDuration(seconds)}.${tenths}`;
};
