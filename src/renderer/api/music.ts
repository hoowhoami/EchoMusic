import request from '@/utils/request';
import { getUserVerify } from './user';
import { useUserStore } from '@/stores/user';
import { captureUserSession } from '@/utils/userSession';
import { getCurrentRequestOrigin, runWithRequestOrigin } from '@/utils/serverInterceptors';

export interface AudioImagePortrait {
  id?: number;
  file_hash?: string;
  sizable_portrait?: string;
  filename?: string;
  publish_time?: string;
  source?: number;
}

export interface AudioImageAuthor {
  author_id?: number;
  author_name?: string;
  is_publish?: number;
  res_hash?: string;
  avatar?: string;
  sizable_avatar?: string;
  audio_publish_date?: string;
  imgs?: Record<string, AudioImagePortrait[] | undefined>;
}

export type PersonalFmMode = 'normal' | 'small' | 'peak' | 'radio';

export type PersonalFmAction =
  | 'play'
  | 'login'
  | 'garbage'
  | 'cancel_garbage'
  | 'click_red'
  | 'cancel_red'
  | 'download'
  | 'black_singer'
  | 'cancel_black_singer'
  | 'update_recommend_source'
  | 'change_song_pool';

export interface PersonalFmParams {
  hash?: string;
  songid?: string | number;
  playtime?: string | number;
  mode?: PersonalFmMode | string;
  action?: PersonalFmAction | string;
  song_pool_id?: string | number;
  is_overplay?: string | number;
  remain_songcnt?: string | number;
  cur_mark?: string | number;
  platform?: 'android' | 'ios' | string;
  m_type?: string | number;
  vip_flags?: string | number;
  vip_type?: string | number;
  area_code?: string | number;
  callerid?: string | number;
  recommend_source_locked?: string | number;
  uuid?: string;
  playlist_ver?: string | number;
  mark_list?: string;
  hash_like_list?: string | string[];
  active_swtich?: 'on' | 'off' | string;
  new_sync_point?: string | number;
  client_playlist?: unknown[] | string;
  u_info?: string;
  is_channel?: string | number;
  fix_playlist?: unknown[] | string;
  recommend_source?: unknown[] | string;
  black_singerid?: Array<string | number> | string;
}

export interface EverydayStyleRecommendParams {
  platform?: 'ios' | 'android';
  tagids?: string;
}

export interface HomeDiscoverParams {
  support?: 'only_song' | string;
  recallType?: 'song' | 'mv' | 'album' | 'songlist' | 'radio' | 'anchor' | string;
  todayPlayNum?: number;
  pagesize?: number;
  goKyExtra?: Array<{ key: string; val: string }>;
}

export interface CloudSongUrlResult {
  url: string;
  urls: string[];
  payload: CloudSongUrlResponse;
}

export interface CloudSongUrlData {
  url?: string;
  backup_url?: string | string[];
  backupUrl?: string | string[];
  hash?: string;
  fileSize?: string | number;
  extName?: string;
  volume?: number;
  volume_gain?: number;
  volumeGain?: number;
  volume_peak?: number;
  volumePeak?: number;
}

export interface CloudSongUrlResponse {
  status?: number;
  error_code?: number;
  data?: CloudSongUrlData;
}

const normalizeCloudSongUrls = (data: CloudSongUrlData): string[] => {
  const urls = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const url = value.trim();
    if (url) urls.add(url);
  };

  add(data.url);
  const backups = data.backup_url ?? data.backupUrl;
  if (Array.isArray(backups)) {
    backups.forEach(add);
  } else {
    add(backups);
  }
  return [...urls];
};

export interface SongUrlOptions {
  albumId?: string | number;
  albumAudioId?: string | number;
  auth?: string;
}

/**
 * 获取歌曲播放地址，由 Auth 聚合接口完成歌曲授权和地址获取。
 */
export async function getSongUrl(
  hash: string,
  quality = '',
  ppageId?: string | number,
  options?: SongUrlOptions,
) {
  const origin = getCurrentRequestOrigin();
  const isCurrentSession = captureUserSession(useUserStore());
  let auth = options?.auth;
  if (!auth) {
    const response = await getUserVerify();
    if (!isCurrentSession()) throw new Error('登录状态已变化，请重新发起操作');
    auth = response?.data?.auth;
    if (response?.status !== 1 || typeof auth !== 'string' || !auth.trim()) {
      const error = new Error(response?.msg || '获取歌曲播放授权失败');
      (error as Error & { response?: unknown }).response = response;
      throw error;
    }
  }
  // 授权请求后的异步续体仍沿用调用方来源，避免插件请求进入自身拦截器。
  return runWithRequestOrigin(origin, () =>
    request.get('/song/url/auth/merge', {
      params: {
        hash,
        quality,
        auth,
        ...(ppageId ? { ppage_id: ppageId } : {}),
        ...(options?.albumId ? { album_id: options.albumId } : {}),
        ...(options?.albumAudioId ? { album_audio_id: options.albumAudioId } : {}),
      },
    }),
  );
}

/**
 * 通过 `/song/url` 获取音频直链（128/320 为 MP3，flac 为 FLAC）。
 * 概念版聚合接口（/song/url/auth/merge）固定带 `need_ogg=1`，会返回 OGG；
 * 小米音箱等投屏设备使用 `/song/url`（不带 need_ogg）获取 MP3 或（非封锁机型）FLAC 直链，避免 OGG。
 */
export async function getSongMp3Url(
  hash: string,
  quality: '128' | '320' | 'flac' = '128',
  options?: SongUrlOptions,
) {
  const origin = getCurrentRequestOrigin();
  return runWithRequestOrigin(origin, () =>
    request.get('/song/url', {
      params: {
        hash,
        quality,
        album_id: options?.albumId ?? 0,
        album_audio_id: options?.albumAudioId ?? 0,
      },
    }),
  );
}

/**
 * 获取歌曲播放权限/音质信息
 */
export function getSongPrivilegeLite(hash: string, albumId?: string | number) {
  return request.get('/privilege/lite', {
    params: {
      hash,
      album_id: albumId,
    },
  });
}

/**
 * 批量获取歌曲元信息。一起听歌单有时只返回 hash，需要用该接口补齐歌名、歌手和封面。
 */
export function getAudioMetadata(hashes: string[]) {
  const normalized = Array.from(new Set(hashes.map((hash) => String(hash).trim()).filter(Boolean)));
  return request.get('/audio', {
    params: { hash: normalized.join(',') },
  });
}

/** 按专辑歌曲 ID 批量获取元信息；详情页可显式请求附加字段。 */
export function getSongMetadata(albumAudioIds: string[], fields = 'album_info,base,authors.base') {
  return request.get('/krm/audio', {
    params: {
      album_audio_id: [...new Set(albumAudioIds)].join(','),
      fields,
    },
  });
}

/**
 * 获取云盘歌曲播放地址
 */
export async function getCloudSongUrl(
  hash: string,
  options?: {
    cloudFileId?: string | number;
    albumAudioId?: string | number;
    audioId?: string | number;
    name?: string;
  },
): Promise<CloudSongUrlResult | null> {
  const res = await request.get('/user/cloud/url', {
    params: {
      hash,
      ...(options?.cloudFileId ? { fileid: options.cloudFileId, kv_id: options.cloudFileId } : {}),
      ...(options?.albumAudioId ? { album_audio_id: options.albumAudioId } : {}),
      ...(options?.audioId ? { audio_id: options.audioId } : {}),
      ...(options?.name ? { name: options.name } : {}),
    },
  });
  if (res && typeof res === 'object') {
    const record = res as CloudSongUrlResponse;
    if (record.status === 1 && record.data?.url) {
      const urls = normalizeCloudSongUrls(record.data);
      return {
        url: record.data.url,
        urls,
        payload: record,
      };
    }
  }
  return null;
}

/**
 * 搜索歌词
 * @param query 使用歌曲 hash 自动匹配，或只用 keywords 手动搜索
 * @param query.duration 歌曲时长（毫秒），来自歌曲自身 duration（秒）转毫秒
 * @param query.albumAudioId 歌曲的 album_audio_id，辅助提升匹配准确度
 * @param query.man 是否返回多个歌词：'no' 获取默认歌词，'yes' 获取歌词候选列表
 */
export function searchLyric(
  query: (
    | { hash: string; keywords?: never; albumAudioId?: string | number }
    | { keywords: string; hash?: never; albumAudioId?: never }
  ) & { duration?: number; man?: 'yes' | 'no' },
) {
  return request.get('/search/lyric', {
    params: {
      ...(query.keywords !== undefined ? { keywords: query.keywords } : { hash: query.hash }),
      man: query.man ?? 'no',
      ...(query.duration ? { duration: query.duration } : {}),
      ...(query.albumAudioId ? { album_audio_id: query.albumAudioId } : {}),
    },
  });
}

/**
 * 获取歌词详情
 */
export function getLyric(id: string, accesskey: string) {
  return request.get('/lyric', {
    params: { id, accesskey, decode: 'true', fmt: 'krc' },
  });
}

/**
 * 获取新歌榜
 */
export function getNewSongs() {
  return request.get('/top/song');
}

/**
 * 获取新碟上架
 */
export function getAlbumTop(type = '') {
  return request.get('/top/album', {
    params: {
      ...(type ? { type } : {}),
    },
  });
}

/**
 * 获取每日推荐歌曲
 */
export function getEverydayRecommend() {
  return request.get('/everyday/recommend');
}

/**
 * 获取今日额外 VIP 每日推荐（追加 30 首）
 */
export function getEverydayMore() {
  return request.post('/everyday/more', { platform: 'ios' });
}

/**
 * 获取风格推荐歌曲
 */
export function getEverydayStyleRecommend(params: EverydayStyleRecommendParams = {}) {
  return request.get('/everyday/style/recommend', {
    params: {
      platform: params.platform ?? 'ios',
      ...(params.tagids ? { tagids: params.tagids } : {}),
    },
  });
}

export interface EverydayHistoryParams {
  mode: 'list' | 'song';
  history_name?: string;
  /** YYYYMMDD，mode 为 song 时必传 */
  date?: string;
  platform?: 'ios' | 'android';
}

/**
 * 获取历史每日推荐日期列表（mode=list）或指定日期歌曲（mode=song）
 */
export function getEverydayHistory(params: EverydayHistoryParams) {
  return request.get('/everyday/history', {
    params: {
      mode: params.mode,
      platform: params.platform ?? 'ios',
      ...(params.history_name ? { history_name: params.history_name } : {}),
      ...(params.date ? { date: params.date } : {}),
    },
  });
}

// App 端（概念版）首拉/播放默认参数；上游 KuGouMusicApi 只负责字段透传，这些默认值属于本项目的本地策略。
const PERSONAL_FM_APP_DEFAULTS: PersonalFmParams = {
  platform: 'android',
  m_type: 0,
  vip_flags: 3,
  area_code: '1',
  callerid: '0',
  recommend_source_locked: '0',
  uuid: '-',
  playlist_ver: 2,
  mark_list: '',
  hash_like_list: '',
  active_swtich: 'on',
};

export function getPersonalFm(params: PersonalFmParams = {}) {
  return request.get('/personal/fm', {
    params: { ...PERSONAL_FM_APP_DEFAULTS, ...params },
  });
}

/**
 * 首页刷歌推荐流。上游仅验证 only_song 可稳定返回歌曲内容。
 */
let discoverRequestTimestamp = 0;

export function getHomeDiscover(params: HomeDiscoverParams = {}) {
  discoverRequestTimestamp = Math.max(Date.now(), discoverRequestTimestamp + 1);
  return request.get('/home/discover', {
    params: {
      support: params.support ?? 'only_song',
      recall_type: params.recallType ?? 'song',
      timestamp: discoverRequestTimestamp,
    },
    headers: { 'X-Skip-Auth': '1' },
  });
}

/**
 * 概念版「免费听」推荐流。
 *
 * 不要传 page/pagesize：IPC 层（main/server.ts）会把请求参数统一 String() 化，
 * 而 server module 直接把它们塞进 JSON body，上游对字符串型数值会回 20010 参数错误。
 * 该接口目前返回固定的 30 首且不接受翻页，交给 module 用数字默认值即可。
 */
export function getFreeListenSongs() {
  return request.get('/ai/recommend/song');
}

/**
 * 获取歌曲高潮片段
 */
export function getSongClimax(hash: string) {
  return request.get('/song/climax', {
    params: { hash },
  });
}

/**
 * 获取歌曲榜单信息
 */
export function getSongRanking(albumAudioId: string | number) {
  return request.get('/song/ranking', {
    params: { album_audio_id: albumAudioId },
  });
}

/**
 * 获取歌曲榜单过滤
 */
export function getSongRankingFilter(albumAudioId: string | number, page = 1, pagesize = 30) {
  return request.get('/song/ranking/filter', {
    params: { album_audio_id: albumAudioId, page, pagesize },
  });
}

/** 获取歌曲指数、排名和累计听众基础数据。 */
export function getSongExponent(mixSongId: string | number) {
  return request.get('/song/exponent', { params: { mixsongid: mixSongId } });
}

/** 获取歌曲历史榜单记录。 */
export function getSongExponentRank(albumAudioId: string | number) {
  return request.get('/song/exponent/rank', { params: { album_audio_id: albumAudioId } });
}

/** 获取最近 30 天、90 天或近一年（366 天）的歌曲指数趋势。 */
export function getSongExponentTrend(mixSongId: string | number, lastday: 30 | 90 | 366 = 30) {
  return request.get('/song/exponent/trend', { params: { mixsongid: mixSongId, lastday } });
}

/** 获取播放页关联数据（歌曲回忆、我和歌手的听歌回忆等，需登录）。 */
export function getPlayPageRelated(mixSongId: string | number, singerId: string | number) {
  return request.get('/play/page/related', {
    params: { mixsongid: mixSongId, singerid: singerId },
  });
}

/**
 * 获取 KTV 模式背景视频（批量接口，单曲调用传一个 album_audio_id）。
 * 需登录 Cookie；无正式 MV 时会返回服务端兜底背景视频。
 */
export function getKtvBgVideo(albumAudioId: string | number, quality = 2, videoId = 0) {
  return request.get('/ktv/bg/video', {
    params: {
      album_audio_id: albumAudioId,
      quality,
      ...(videoId ? { video_id: videoId } : {}),
    },
    // 背景视频是可选装饰资源，失败时静默回退普通背景，不弹验证码打断播放
    skipKugouVerification: true,
  });
}

/**
 * 获取歌曲关联歌手图片
 */
export function getAudioImages(params: {
  hash: string;
  audioId?: string | number;
  albumAudioId?: string | number;
  filename?: string;
  count?: number;
}) {
  return request.get('/images/audio', {
    params: {
      hash: params.hash,
      audio_id: params.audioId,
      album_audio_id: params.albumAudioId,
      filename: params.filename,
      count: params.count ?? 5,
    },
  });
}
