/**
 * KTV 模式背景视频解析：从 /ktv/bg/video 的批量返回中取出当前歌曲的可用视频地址。
 * 服务端会按请求的 quality 在 tracker_info 里返回 h264 / h265 播放信息，
 * 无正式 MV 的歌曲返回的服务端兜底背景视频也走同一结构。
 */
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
  return {
    albumAudioId: String(songBase.album_audio_id ?? target ?? ''),
    urls,
    videoId: String(mvBase.video_id ?? ''),
    mvName: String(mvBase.mv_name || songBase.songname || ''),
    isBackupVideo: Number(matched.is_backup_video) === 1,
    durationMs: Number(mvBase.duration) || 0,
  };
}
