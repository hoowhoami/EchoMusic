import type { Song } from '@/models/song';

export type PlaybackQueueType =
  | 'default'
  | 'daily-recommend'
  | 'home-discover'
  | 'style-recommend'
  | 'playlist'
  | 'ranking'
  | 'album'
  | 'artist'
  | 'search'
  | 'history'
  | 'cloud'
  | 'fm'
  | 'listen-together'
  | 'manual'
  | 'purchased'
  | 'free-listen'
  | 'recommendation';

export type PersonalFmMode = 'normal' | 'small' | 'peak' | 'radio';
export type PersonalFmSongPoolId = 0 | 1 | 2;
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

export interface PlaybackQueueMetaValueMap {
  [key: string]: string | number | boolean | null | undefined;
}

export interface PlaybackQueueState {
  id: string;
  /** 队列的具体名称，所有展示入口一致使用。 */
  title: string;
  /** 可选来源信息，如专辑歌手、歌单创建者、搜索关键词；不存类别或推荐文案。 */
  subtitle: string;
  coverUrl: string;
  type: PlaybackQueueType;
  songs: Song[];
  songCount?: number;
  filteredInvalidCount: number;
  queuedNextTrackIds: string[];
  currentTrackId: string | null;
  /** Runtime-only revision for changes that can alter the next playback decision. */
  playbackRevision?: number;
  createdAt: number;
  updatedAt: number;
  dynamic: boolean;
  meta: PlaybackQueueMetaValueMap;
  /**
   * 队列带出来的详情页归属：从详情页起播时记在这个队列上，之后在同一队列里点别的歌、
   * 上一首下一首都还认这一页；换个入口起播就是另一个队列，没有归属。
   */
  resumeScope?: PlaybackResumeScope | null;
  /**
   * 按账号记录的最后使用序号（账号键为字符串，匿名账号为 "0"）。
   * 队列内容共享，只有这份使用记录按账号隔离，用于“最近常听”的归属与排序。
   */
  usageByAccount?: Record<string, number>;
}

/** 详情页点播时带的续播认领：只有从专辑/歌手/歌单/有声页发起的播放才带。 */
export interface PlaybackResumeScope {
  kind: 'audiobook' | 'album' | 'artist' | 'playlist';
  id: string;
}

export interface SetPlaybackQueueOptions {
  queueId?: string;
  /** 队列名称，不使用“当前 / 历史”等运行状态。 */
  title?: string;
  /** 真实来源信息；没有时传空字符串以清除旧信息。 */
  subtitle?: string;
  coverUrl?: string;
  type?: PlaybackQueueType;
  dynamic?: boolean;
  meta?: PlaybackQueueMetaValueMap;
  activate?: boolean;
  /** Keep the explicit play-next group while its songs are being repositioned in this queue. */
  preserveQueuedNext?: boolean;
  /**
   * 续播认领：带上就说明这次播放来自详情页，进度记到该桶上；
   * 其余入口（搜索、收藏、歌词搜索、歌词行双击、推荐、历史）不传，一律记单曲线。
   */
  resumeScope?: PlaybackResumeScope | null;
}
