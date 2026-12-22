/**
 * KTV 模式背景视频解析：从 /ktv/bg/video 的批量返回中取出当前歌曲的可用视频地址。
 * 服务端会按请求的 quality 在 tracker_info 里返回 h264 / h265 播放信息，
 * 无正式 MV 的歌曲返回的服务端兜底背景视频也走同一结构。
 */
/**
 * 正式 MV 与歌曲音频的区间对应关系，来自接口返回的 step_info。
 * 接口没有整体偏移字段，但 step_info 给出同一段内容在歌曲音频与 HMV 中的起止位置，
 * 两段长度相等，可用 videoStartMs - audioStartMs 得到视频相对歌曲的偏移（MV 片头时长）。
 */
export interface KtvVideoAlignment {
  /** 歌曲位置映射到视频位置的偏移（毫秒）：视频位置 = 歌曲位置 + offsetMs */
  offsetMs: number;
  /** 歌曲侧区间（毫秒） */
  audioStartMs: number;
  audioEndMs: number;
  /** 视频侧区间（毫秒），与歌曲侧区间等长 */
  videoStartMs: number;
  videoEndMs: number;
}

export interface KtvBgVideoResource {
  albumAudioId: string;
  /** 按可用性排序的播放地址（主地址在前，备用 CDN 在后） */
  urls: string[];
  videoId: string;
  mvName: string;
  /** 服务端未匹配到正式 MV，使用兜底背景视频时为真 */
  isBackupVideo: boolean;
  /** MV 时长（毫秒），兜底视频或缺失时为 0 */
  durationMs: number;
  /** 正式 MV 与歌曲的区间映射；兜底视频、接口未给出或无有效数据时为 null */
  alignment: KtvVideoAlignment | null;
}

/** 音频区间与视频区间的长度容差（毫秒），超出视为脏数据 */
const ALIGNMENT_LENGTH_TOLERANCE_MS = 1000;

/** 严格解析有限数字，拒绝 null、空字符串、布尔值等会被 Number() 隐式转为 0 的脏值 */
const parseStrictFiniteNumber = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return Number.NaN;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
};

/**
 * 从 step_info 解析音频与 HMV 的区间映射。
 * 四个时间字段必须齐全闭合，且两段区间等长，否则视为没有对齐信息。
 */
const parseAlignment = (stepInfo: unknown, isBackupVideo: boolean): KtvVideoAlignment | null => {
  // 兜底背景视频是循环画面，与歌曲没有时间对应关系
  if (isBackupVideo) return null;
  const step = record(stepInfo);
  const audioStartMs = parseStrictFiniteNumber(step.audio_start_time);
  const audioEndMs = parseStrictFiniteNumber(step.audio_end_time);
  const videoStartMs = parseStrictFiniteNumber(step.hmv_start_time);
  const videoEndMs = parseStrictFiniteNumber(step.hmv_end_time);
  if (![audioStartMs, audioEndMs, videoStartMs, videoEndMs].every(Number.isFinite)) return null;
  if (audioStartMs < 0 || videoStartMs < 0) return null;
  if (audioEndMs <= audioStartMs || videoEndMs <= videoStartMs) return null;
  const audioLength = audioEndMs - audioStartMs;
  const videoLength = videoEndMs - videoStartMs;
  if (Math.abs(audioLength - videoLength) > ALIGNMENT_LENGTH_TOLERANCE_MS) return null;
  return {
    offsetMs: videoStartMs - audioStartMs,
    audioStartMs,
    audioEndMs,
    videoStartMs,
    videoEndMs,
  };
};

/**
 * 计算背景视频应对齐到的秒数。
 * 正式 MV 按对齐偏移平移（跳过片头），偏移后超出视频范围时取模循环；
 * 没有对齐信息时按视频时长对歌曲位置取模。
 */
export function resolveKtvVideoTargetSec(
  positionMs: number,
  videoDurationSec: number,
  alignment: KtvVideoAlignment | null = null,
): number {
  if (!Number.isFinite(videoDurationSec) || videoDurationSec <= 0) return 0;
  const positionSec = (Number.isFinite(positionMs) && positionMs > 0 ? positionMs : 0) / 1000;
  const offsetSec =
    alignment && Number.isFinite(alignment.offsetMs) ? alignment.offsetMs / 1000 : 0;
  const mappedSec = positionSec + offsetSec;
  if (mappedSec <= 0) return 0;
  return mappedSec % videoDurationSec;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const normalizeUrl = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!/^https?:\/\//i.test(text)) return '';
  try {
    const url = new URL(text);
    if (url.username || url.password) return '';
    return url.href;
  } catch {
    return '';
  }
};

/** 收集单个清晰度条目的主/备用地址，保留接口返回的协议不强行改写。 */
const collectEntryUrls = (entry: unknown): string[] => {
  const info = record(record(entry).info);
  const backups = Array.isArray(info.backupdownurl) ? info.backupdownurl : [];
  const candidates = [info.downurl, info.url, info.play_url, ...backups];
  const urls: string[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeUrl(candidate);
    if (normalized && !urls.includes(normalized)) urls.push(normalized);
  }
  return urls;
};

export function mapKtvBgVideo(
  payload: unknown,
  targetAlbumAudioId?: string | number,
): KtvBgVideoResource | null {
  const root = record(payload);
  const entries = Array.isArray(root.data) ? root.data.filter(Boolean).map(record) : [];
  if (entries.length === 0) return null;

  const target = String(targetAlbumAudioId ?? '').trim();
  const matched =
    (target
      ? entries.find(
          (entry) => String(record(record(entry.song_info).base).album_audio_id ?? '') === target,
        )
      : undefined) ?? entries[0];

  const tracker = record(matched.tracker_info);
  // h264 兼容性最好，优先取它；没有可用地址时再回退 h265。
  const urls: string[] = [];
  for (const entry of [tracker.h264, tracker.h265]) {
    for (const url of collectEntryUrls(entry)) {
      if (!urls.includes(url)) urls.push(url);
    }
  }
  if (urls.length === 0) return null;

  const songBase = record(record(matched.song_info).base);
  const mvBase = record(record(matched.mv_info).base);
  const isBackupVideo = Number(matched.is_backup_video) === 1;
  return {
    albumAudioId: String(songBase.album_audio_id ?? target ?? ''),
    urls,
    videoId: String(mvBase.video_id ?? ''),
    mvName: String(mvBase.mv_name || songBase.songname || ''),
    isBackupVideo,
    durationMs: Number(mvBase.duration) || 0,
    alignment: parseAlignment(matched.step_info, isBackupVideo),
  };
}
