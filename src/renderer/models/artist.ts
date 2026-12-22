/** 歌手介绍分段（新接口 long_intro），保持接口返回顺序 */
export interface ArtistIntroSection {
  /** 分段标题，如「简介」「基本资料」「演艺经历」 */
  title: string;
  /** 分段正文 */
  content: string;
}

/** 歌手身份维度的月听众统计（新接口 month_listener_list） */
export interface ArtistListenerIndex {
  /** 接口返回的展示文案，如「演唱月听众数」 */
  text: string;
  /** 听众数 */
  listener: number;
  /** 身份标识（0 演唱 / 1 作词 / 2 作曲） */
  identity?: number;
}

/** 合作歌手条目（/artist/author author_cooperate），保持接口返回顺序 */
export interface ArtistCooperateAuthor {
  id: number;
  name: string;
  pic?: string;
  identity?: number;
  type?: number;
  /** 合作歌曲数 */
  cooperateCount?: number;
  /** 合作描述，如「合作37首歌曲」 */
  cooperateDesc?: string;
  /** 身份描述，如「歌手、作词人、作曲人」 */
  identityDesc?: string;
}

/** 歌手歌曲热词条目（/artist/song/hotword） */
export interface ArtistHotwordItem {
  word: string;
  /** 歌词中出现频次 */
  freq: number;
}

/** 歌手歌曲热词数据（/artist/song/hotword） */
export interface ArtistHotwordMeta {
  singerName: string;
  cover: string;
  /** 参与统计的歌曲数量 */
  sourceCount: number;
  list: ArtistHotwordItem[];
}

/** 歌手记忆中的歌曲（/artist/memory/listened） */
export interface ArtistMemorySong {
  /** 歌曲 mixsongid */
  id: number;
  name: string;
  hash: string;
  /** 当前账号是否已听过 */
  listened: boolean;
}

/** 当前账号与歌手的听歌足迹（/artist/memory） */
export interface ArtistMemory {
  singerId: number;
  singerName: string;
  singerAvatar: string;
  fansNum: number;
  /** 歌曲收听占比，接口直接返回百分数数值（如 0.2 表示 0.2%） */
  listenPercent: number;
  /** 关注时长（天） */
  followDay: number;
  /** 我听过的歌曲数 */
  listenTotal: number;
  /** 歌手歌曲总数 */
  songTotal: number;
  /** 听歌时长（秒） */
  listenDuration: number;
  songs: ArtistMemorySong[];
}

export interface Artist {
  id: number;
  name: string;
  pic: string;
  intro: string;
  /** 新接口 long_intro 分段介绍，按接口返回顺序保留 */
  introSections?: ArtistIntroSection[];
  /** 新接口 profile：歌手简介预览 */
  profile?: string;
  /** 别名（/artist/info alias） */
  alias?: string;
  /** 外号（/artist/author extra.othername） */
  othername?: string;
  /** 短简介（/artist/author extra.short_intro） */
  shortIntro?: string;
  /** 星座（/artist/author other.constellation） */
  constellation?: string;
  /** 出道信息（/artist/author other.debut） */
  debut?: string;
  /** 身份标识（/artist/author base.identity） */
  identity?: number;
  /** 风格（/artist/author extra.style） */
  style?: number;
  /** 等级（/artist/author extra.grade） */
  grade?: number;
  /** 合作歌手列表（/artist/author author_cooperate） */
  cooperateAuthors?: ArtistCooperateAuthor[];
  /** 合作歌手总数（/artist/author cooperate_author_total） */
  cooperateAuthorTotal?: number;
  /** 新接口 month_listener：月听众数 */
  monthListener?: number;
  /** 新接口 year_listener：累计收听人数 */
  yearListener?: number;
  /** 新接口 month_listener_list：各身份月听众数，按接口返回顺序 */
  monthListenerList?: ArtistListenerIndex[];
  songCount: number;
  albumCount: number;
  mvCount: number;
  fansCount: number;
  birthday?: string;
  isFollowed?: boolean;

  singerid?: number;
  author_id?: number;
  singername?: string;
  author_name?: string;
  imgurl?: string;
  avatar?: string;
  songcount?: number;
  albumcount?: number;
  mvcount?: number;
  fanscount?: number;
}

export type ArtistMeta = Artist;
