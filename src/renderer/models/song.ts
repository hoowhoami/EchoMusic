export interface SongRelateGood {
  hash?: string;
  quality?: string;
  level?: number;
  /** 音质对应的权限记录；status 为权限位，不是播放地址接口的 status。 */
  status?: number;
  privilege?: number;
  payType?: number;
  failProcess?: number;
  goodsType?: string;
  allQualityFree?: number;
}

export type CloudAudioQualityValue = '128' | '320' | 'flac' | 'high';

export interface CloudAudioSource {
  cloudFileId?: string | number;
  hash: string;
  hashStd?: string;
  audioId?: string | number;
  albumAudioId?: string | number;
  bitrate?: number;
  quality?: CloudAudioQualityValue;
  size?: number;
  ext?: string;
  name?: string;
  matchBy?: 'albumAudioId' | 'audioId' | 'hashStd' | 'hash';
}

export interface SongArtist {
  id?: string | number;
  name: string;
  pic?: string;
}

/** 推荐流歌曲附带的推荐说明（发现页卡片 / 新歌速递等）。 */
export interface SongRecommendationCurator {
  id?: string | number;
  name?: string;
  avatarUrl?: string;
}

export interface SongRecommendation {
  /** 一句话推荐（新歌速递 recommend_reason 等）。 */
  headline?: string;
  /** 推荐详情文案（发现页卡片 rec_info 等）。 */
  detail?: string;
  curator?: SongRecommendationCurator;
  artworkUrl?: string;
}

/**
 * 歌曲持久化/来源元数据（对齐 Next 端 metadata 字段约定）：
 * - `plugin_source`：私有插件源命名空间（`pluginSource` 的持久化形态），非空时不参与公开曲库归组；
 * - `cloud_source.song_id`：云端来源携带的曲库版本号（MixSongID）。
 * 常规路径由宿主在入队/入库时维护，插件无需手工构造这些字段。
 */
export interface SongMetadata {
  /** 私有插件源命名空间（`pluginSource` 的持久化形态）；非空时不参与公开曲库归组与云端删除。 */
  plugin_source?: string;
  /** 云端来源信息；`song_id` 为酷狗曲库版本号（MixSongID，支持超 2^53 的十进制字符串）。 */
  cloud_source?: {
    song_id?: string | number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface Song {
  id: string;
  /**
   * 部分上游 mapper 写入的 audio_id（不保证是 MixSongID）；播放历史版本归组请使用 `mixSongId`
   * 或显式 `song_id`，勿依赖本字段。
   */
  songId?: string | number;
  /**
   * 显式酷狗曲库版本号（MixSongID）的十进制表示，推荐十进制字符串以精确保留超出 2^53 的值。
   * 对齐 Next 内部 `song_id` 字段：优先于 `mixSongId`/`id` 参与最近播放分组与本地版本行标识；
   * 与部分上游 mapper 写入 audio_id 的 `songId` 不同，本字段只表达 MixSongID。
   */
  song_id?: string | number;
  title: string;
  name?: string;
  artist: string;
  language?: string;
  albumName?: string;
  artists?: SongArtist[];
  singers?: SongArtist[];
  album?: string;
  albumId?: string | number;
  /** 搜索结果展示副标题（译名/曲目说明等，任意形态）；纯文本，不参与歌曲匹配。 */
  auxiliary?: string;
  /**
   * 搜索结果歌名主体（服务端 OriSongName）；与 Next 一致，仅在搜索列表与后缀分开显示。
   * 属于查询态呈现字段，播放与详情等场景仍使用 title/name。
   */
  searchTitle?: string;
  /** 搜索结果歌名后缀（服务端 Suffix，如版本/备注，通常自带括号）；与歌名主体分开展示。 */
  searchSuffix?: string;
  /**
   * 搜索关键词命中标记（服务端 <em> 文本，键为展示字段），仅用于搜索界面高亮。
   * 属于查询上下文而非歌曲属性：禁止随歌曲持久化（见 shared/searchHighlight）。
   */
  highlights?: {
    album?: string;
    auxiliary?: string;
    suffix?: string;
  };
  duration: number;
  coverUrl: string;
  cover?: string;
  audioUrl: string;
  hash: string;
  /** 房间歌单用于翻页和同步定位的原始版权 hash。 */
  originalHash?: string;
  mvHash?: string;
  albumAudioId?: string | number;
  originalAlbumAudioId?: string | number;
  /** 众乐房授权：0=不可播，1=完整播放，2=仅片段。 */
  listenTogetherCanPlay?: number;
  /** 众乐房计费类型：1=免费，2/3=VIP，4/5/6=单曲或专辑付费。 */
  listenTogetherGenting?: number;
  /** 酷狗曲库版本号（MixSongID，对应 Next PlaybackTrack.songId；十进制字符串可精确保留超 2^53 值）。 */
  mixSongId: string | number;
  fileId?: string | number;
  /** 歌单中的全局自定义顺序（need_sort 返回），0 位于最前。 */
  playlistSort?: number;
  /** 歌单收藏时间（上游 collecttime）。 */
  collectTime?: number;
  cloudFileId?: string | number;
  cloudAddedAt?: number;
  cloudSortOrder?: number;
  cloudAudioSource?: CloudAudioSource;
  source?: string;
  /**
   * 插件自定义曲目的来源命名空间（由插件提供，例如 `station/demo`）。
   * 是宿主判定“自定义曲目”的显式信号：未提供 sourceId 的入队歌曲按宿主
   * 曲库歌曲处理；收藏回调中保留插件声明的原值，限定后的命名空间见 pluginSource。
   * 声明 sourceId 后，宿主入队时会把 id 改写为全局唯一 id `<插件ID>:<sourceId>`。
   */
  sourceId?: string;
  /**
   * 插件自定义曲目的宿主限定来源命名空间（`<插件ID>/<sourceId>`）。
   * 仅在插件通过播放/队列 API 入队且声明了 sourceId 时由宿主盖章，随队列持久化；
   * 插件不得信任或自行伪造该字段（非本插件前缀会被宿主重写）。
   */
  pluginSource?: string;
  /** 本地文件路径（本地曲库/本地文件曲目）；非空时不参与公开曲库归组与云端删除。 */
  local_path?: string;
  /** `local_path` 的驼峰兼容字段；同样视为本地文件，不参与公开曲库归组。 */
  localPath?: string;
  /** 持久化/来源元数据（插件源标记、云端来源版本号等）；常规路径由宿主自动维护。 */
  metadata?: SongMetadata;
  lyric?: string;
  /** Current reader tags for lyric selection; runtime only, excluded from queues/history. */
  embeddedMetadata?: { title?: string; artist?: string; lyric?: string };
  lyricSnippet?: string;
  privilege?: number;
  payType?: number;
  oldCpy?: number;
  relateGoods?: SongRelateGood[];
  /** 歌单 trans_param.qualitymap.attr0：仅用于展示音质标签，不作为播放 hash。 */
  qualityMap?: number;
  isOriginal?: boolean;
  recDesc?: string;
  similarDesc?: string;
  /** 推荐流元数据（封面、推荐人、推荐理由），仅推荐来源歌曲携带。 */
  recommendation?: SongRecommendation;
  /** 私人 FM 当前推荐标记（click_red / cancel_red 等操作建议回传）。 */
  curMark?: string;
  playCount?: number;
  /** 听歌排行中的听歌次数（仅排行列表使用，不参与本地历史统计） */
  listenCount?: number;
  lastPlayedAt?: number;
  historyKey?: string;
}
