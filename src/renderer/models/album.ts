export interface AlbumTag {
  /** 接口返回的标签类型：1 榜单/荣誉，3 热度，4 音质等 */
  type?: number;
  /** 标签展示文案 */
  desc: string;
  ipId?: number;
  pid?: number;
  isThemePublish?: number;
}

export interface Album {
  id: number;
  name: string;
  pic: string;
  intro: string;
  singerName: string;
  singerId: number;
  publishTime: string;
  songCount: number;
  playCount: number;
  heat: number;
  language: string;
  type: string;
  company: string;

  /** 新接口 short_intro_v2：短简介，优先作为页面简介预览 */
  shortIntroV2?: string;
  /** 新接口 style_tag：如「2000发行 · 流行 · 国语」 */
  styleTag?: string;
  /** 新接口 album_tags，保持接口返回顺序 */
  tags?: AlbumTag[];
  /** 新接口评分 */
  grade?: number;
  /** 新接口评分人数 */
  gradeCount?: number;
  /** 新接口 publish_company（发行公司） */
  publishCompany?: string;
  /** 新接口 album_audios_timelength，单位秒 */
  totalDuration?: number;
  /** 专辑内容类别：'1' 音乐专辑，'2' 有声 */
  category?: string;

  albumid?: number;
  album_id?: number;
  albumname?: string;
  album_name?: string;
  imgurl?: string;
  sizable_cover?: string;
  singername?: string;
  singerid?: number;
  publishtime?: string;
  songcount?: number;
  playcount?: number;
  collectcount?: number;
}

export type AlbumMeta = Album;
