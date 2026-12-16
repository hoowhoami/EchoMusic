/**
 * 官方 App 私人 FM client_playlist 的 `s`（播放入口来源位）映射。
 * 位定义来自 323 解包 `com.kugou.android.app.personalfm.a.c` 的页面路径正则表，
 * 这里只覆盖 EchoMusic 现有的播放队列类型；没有把握的入口统一返回 0。
 */
export const HISTORY_SOURCE_BIT = {
  /** 搜索 */
  search: 1,
  /** 下载管理 */
  download: 4,
  /** 最近播放 */
  recentPlay: 8,
  /**
   * 收藏位。本项目只有收藏页“我最喜爱”队列（queue:favorites）命中它；
   * 歌单详情页的队列是 type='playlist'，同样按歌单计 2048。
   */
  favorite: 16,
  /** 私人 FM */
  personalFm: 128,
  /** 每日歌曲推荐 */
  dailyRecommend: 256,
  /** 乐库（专辑 / 歌手 / 排行榜） */
  musicLibrary: 512,
  /** 电台 */
  radio: 1024,
  /** 歌单 / 歌单广场 */
  playlist: 2048,
  /** 首页发现 / 推荐 / 瀑布流 */
  discover: 4096,
} as const;

/** 收藏页“我最喜爱”队列：本项目唯一命中来源位 16 的入口 */
const FAVORITES_QUEUE_ID = 'queue:favorites';

/**
 * 把 EchoMusic 的播放队列类型换算成官方来源位。
 * `queueId` 用于区分同类型但有明确语义的队列（目前只有收藏页）。
 */
export const resolveHistorySourceBit = (type?: string | null, queueId?: string | null): number => {
  if (queueId === FAVORITES_QUEUE_ID) return HISTORY_SOURCE_BIT.favorite;
  switch (type) {
    case 'search':
      return HISTORY_SOURCE_BIT.search;
    case 'history':
      return HISTORY_SOURCE_BIT.recentPlay;
    case 'fm':
      return HISTORY_SOURCE_BIT.personalFm;
    case 'daily-recommend':
      return HISTORY_SOURCE_BIT.dailyRecommend;
    case 'playlist':
      return HISTORY_SOURCE_BIT.playlist;
    case 'ranking':
    case 'album':
    case 'artist':
      return HISTORY_SOURCE_BIT.musicLibrary;
    case 'home-discover':
    case 'style-recommend':
    case 'free-listen':
    case 'recommendation':
      return HISTORY_SOURCE_BIT.discover;
    case 'cloud':
    case 'purchased':
      return HISTORY_SOURCE_BIT.download;
    default:
      return 0;
  }
};
