/**
 * 详情页「延迟续播」的最后一步：等音源就绪，再把进度跳到记录点。
 *
 * 三个列表页（专辑 / 歌单 / 歌手）都是点一下就开始播、1.8 秒后才跳进度，中间这段
 * 时间播放可能已经被别的歌顶掉（用户又点了另一首、或者页面里别的入口起播了）。
 * 所以这里不只是等时长，还要认住「这次点播」：播放请求序号一变就撤，绝不 seek 别人。
 */

/** 等音源挂上、时长回来：最多 40 × 150ms = 6 秒。 */
export const RESUME_READY_ATTEMPTS = 40;
export const RESUME_READY_INTERVAL_MS = 150;
/** 目标和当前位置差在这个范围内就不再跳，免得为了几十毫秒抖一下。 */
export const RESUME_SEEK_TOLERANCE_SEC = 5;

/** 这一步只用到播放器 store 的这几个只读字段和 seek，用结构类型描述，方便单测。 */
export interface ResumePlaybackTarget {
  readonly playbackRequestSeq: number;
  readonly currentTrackId: number | string | null;
  readonly duration: number;
  readonly currentTime: number;
  seek(position: number): void;
}

/**
 * @param requestSeq 起播那一刻的 playbackRequestSeq；换了就说明这次点播已被顶掉。
 * @param resumeAt 记录点（秒）；<= 0 表示这条记录没有进度，只需要等就绪。
 * @returns 是否真的执行了跳转（调用方可忽略）。
 */
export const seekToResumePoint = async (
  player: ResumePlaybackTarget,
  trackId: string,
  requestSeq: number,
  resumeAt: number,
  /** 只给单测用：把等待窗口缩短，生产调用走默认值。 */
  timing: { attempts?: number; intervalMs?: number } = {},
): Promise<boolean> => {
  const attempts = timing.attempts ?? RESUME_READY_ATTEMPTS;
  const intervalMs = timing.intervalMs ?? RESUME_READY_INTERVAL_MS;
  const isOwnRequest = () => requestSeq === player.playbackRequestSeq;
  const isReady = () => String(player.currentTrackId ?? '') === trackId && player.duration > 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (isReady()) break;
    if (!isOwnRequest()) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  // 等满了还不就绪（音源没挂上、时长没回来）：这次不跳，别在半成品状态上乱挪进度。
  if (!isReady()) return false;
  // 就绪判定之外再核一次归属：等待期间换了歌，currentTrackId 已经不是它了。
  if (!isOwnRequest() || String(player.currentTrackId ?? '') !== trackId) return false;
  if (resumeAt <= 0) return false;
  if (Math.abs(player.currentTime - resumeAt) <= RESUME_SEEK_TOLERANCE_SEC) return false;
  player.seek(resumeAt);
  return true;
};
