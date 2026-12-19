import type { PlaylistMeta } from '@/models/playlist';
import type { AlbumMeta, AlbumTag } from '@/models/album';
import type {
  ArtistCooperateAuthor,
  ArtistHotwordItem,
  ArtistHotwordMeta,
  ArtistIntroSection,
  ArtistListenerIndex,
  ArtistMemory,
  ArtistMemorySong,
  ArtistMeta,
} from '@/models/artist';
import type { RankMeta } from '@/models/rank';
import type { Comment, CommentImage } from '@/models/comment';
import type { Song } from '@/models/song';
import {
  EMPTY_RECORD,
  formatPic,
  getArray,
  getRecord,
  isRecord,
  parseIntSafe,
  parseOptionalInt,
  pickValue,
  readString,
  resolvePlaylistOriginalId,
  toRecord,
} from './shared';
import { mapPlaylistSong } from './song';
import { splitValidSongs } from '../song';
import { serializePlaylistTags } from '../playlistTags';
import { commentChipsFromRaw, commentTalentIconFromRaw } from '../commentVip';

export interface PlaylistTrackQueryContext {
  listid?: number;
  listCreateGid?: string;
  listCreateUserid?: number;
  currentUserId?: number;
}

export const resolvePlaylistTrackQueryId = (
  fallbackId: string | number,
  context: PlaylistTrackQueryContext = {},
): string => {
  const { listid, listCreateGid } = context;

  if (listCreateGid) {
    return String(listCreateGid);
  }

  if (listid !== undefined && listid !== null && String(listid) !== '') {
    return String(listid);
  }

  return String(fallbackId);
};

export const mapPlaylistMeta = (json: unknown): PlaylistMeta => {
  const record = toRecord(json);
  const extra = getRecord(record, 'extra') ?? EMPTY_RECORD;
  const isUserPlaylist =
    Object.prototype.hasOwnProperty.call(record, 'list_create_userid') &&
    (Object.prototype.hasOwnProperty.call(record, 'listid') ||
      Object.prototype.hasOwnProperty.call(record, 'specialid'));

  if (isUserPlaylist) {
    const typeValue = parseOptionalInt(record.type);
    const isDefault = record.is_def === 1 || record.is_default === 1 || record.is_def === 2;
    const baseMeta: PlaylistMeta = {
      id: parseIntSafe(pickValue(record.listid, record.specialid, 0)),
      listid: parseIntSafe(record.listid),
      globalCollectionId: readString(
        pickValue(record.global_collection_id, record.gid, record.specialid, ''),
      ),
      listCreateGid: readString(record.list_create_gid, ''),
      listCreateUserid: parseOptionalInt(record.list_create_userid),
      listCreateListid: parseOptionalInt(record.list_create_listid),
      musiclibId: parseOptionalInt(record.musiclib_id),
      ipId: parseOptionalInt(pickValue(record.ip_id, extra.ip_id, record.id)),
      name: readString(pickValue(record.name, record.specialname, '')),
      pic: formatPic(pickValue(record.pic, record.imgurl, record.cover, record.img, '')),
      intro: readString(pickValue(record.intro, record.description, record.desc, ''), ''),
      nickname: readString(
        pickValue(record.nickname, record.username, record.list_create_username, ''),
      ),
      userPic: formatPic(
        pickValue(record.user_pic, record.avatar, record.create_user_pic, record.pic, ''),
      ),
      tags: serializePlaylistTags(record.tags),
      playCount: parseIntSafe(
        pickValue(record.play_count, record.playcount, record.count, record.play_total, 0),
      ),
      count: parseIntSafe(pickValue(record.song_count, record.songcount, record.count, 0)),
      isPrivate: record.is_pri === 1 || record.is_private === 1,
      heat: parseOptionalInt(
        pickValue(record.collectcount, record.collect_count, record.collect_total),
      ),
      publishDate: readString(pickValue(record.publishtime, record.publish_time, '')).split(' ')[0],
      createTime: parseOptionalInt(pickValue(record.create_time, record.addtime)),
      updateTime: parseOptionalInt(record.update_time),
      listVer: parseOptionalInt(record.list_ver),
      hasCustomCover: record.is_custom_pic == null ? undefined : Number(record.is_custom_pic) === 1,
      source: parseIntSafe(pickValue(record.source, 1)),
      type: typeValue,
      sortOrder: parseOptionalInt(record.sort),
      isDefault,
      songs: undefined,
    };
    return {
      ...baseMeta,
      specialid: baseMeta.listid ?? baseMeta.id,
      specialname: baseMeta.name,
      imgurl: baseMeta.pic || undefined,
      playcount: baseMeta.playCount,
      songcount: baseMeta.count,
      collectcount: baseMeta.heat,
      publishtime: baseMeta.publishDate,
      create_user_pic: baseMeta.userPic || undefined,
      list_create_username: baseMeta.nickname || undefined,
      originalId: resolvePlaylistOriginalId(baseMeta),
    };
  }

  const typeValue = parseOptionalInt(record.type);
  const isDefault = record.is_def === 1 || record.is_default === 1 || record.is_def === 2;
  const baseMeta: PlaylistMeta = {
    id: parseIntSafe(
      pickValue(record.specialid, record.listid, record.global_collection_id, extra.specialid, 0),
    ),
    listid: parseOptionalInt(pickValue(record.listid, record.specialid, extra.specialid)),
    globalCollectionId: readString(
      pickValue(
        record.global_collection_id,
        record.gid,
        record.specialid,
        extra.global_collection_id,
        '',
      ),
    ),
    listCreateGid: readString(
      pickValue(
        record.list_create_gid,
        record.global_collection_id,
        record.gid,
        record.specialid,
        extra.global_collection_id,
        extra.global_special_id,
        extra.specialid,
        '',
      ),
    ),
    listCreateUserid: parseOptionalInt(
      pickValue(record.list_create_userid, extra.list_create_userid, record.userid, record.suid),
    ),
    listCreateListid: parseOptionalInt(
      pickValue(record.list_create_listid, extra.specialid, record.specialid),
    ),
    musiclibId: parseOptionalInt(pickValue(record.musiclib_id, extra.musiclib_id)),
    ipId: parseOptionalInt(pickValue(record.ip_id, extra.ip_id, record.id)),
    name: readString(pickValue(record.specialname, record.name, record.title, '')),
    pic: formatPic(
      pickValue(record.flexible_cover, record.pic, record.imgurl, record.img, record.image_url, ''),
    ),
    intro: readString(
      pickValue(record.intro, record.description, record.desc, record.sub_title, ''),
      '',
    ),
    nickname: readString(
      pickValue(
        record.nickname,
        record.username,
        record.author,
        record.list_create_username,
        extra.list_create_username,
        '',
      ),
    ),
    userPic: formatPic(
      pickValue(record.user_pic, record.avatar, record.create_user_pic, record.author_pic, ''),
    ),
    tags: serializePlaylistTags(record.tags),
    playCount: parseIntSafe(
      pickValue(
        record.playcount,
        record.play_count,
        record.count,
        record.play_total,
        extra.play_count,
        0,
      ),
    ),
    count: parseIntSafe(
      pickValue(record.song_count, record.songcount, record.count, extra.song_count, 0),
    ),
    isPrivate: false,
    heat: parseOptionalInt(
      pickValue(record.collectcount, record.collect_count, record.collect_total),
    ),
    publishDate: readString(pickValue(record.publishtime, record.publish_time, '')).split(' ')[0],
    createTime: parseOptionalInt(pickValue(record.create_time, record.addtime)),
    updateTime: parseOptionalInt(record.update_time),
    listVer: parseOptionalInt(pickValue(record.list_ver, extra.list_ver)),
    hasCustomCover:
      pickValue(record.is_custom_pic, extra.is_custom_pic) == null
        ? undefined
        : Number(pickValue(record.is_custom_pic, extra.is_custom_pic)) === 1,
    source: parseIntSafe(pickValue(record.source, 1)),
    type: typeValue,
    isDefault,
    songs: undefined,
  };
  return {
    ...baseMeta,
    specialid: baseMeta.listid ?? baseMeta.id,
    specialname: baseMeta.name,
    imgurl: baseMeta.pic || undefined,
    playcount: baseMeta.playCount,
    songcount: baseMeta.count,
    collectcount: baseMeta.heat,
    publishtime: baseMeta.publishDate,
    create_user_pic: baseMeta.userPic || undefined,
    list_create_username: baseMeta.nickname || undefined,
    originalId: resolvePlaylistOriginalId(baseMeta),
  };
};

export const mapAlbumMeta = (json: unknown): AlbumMeta => {
  const record = toRecord(json);
  return {
    id: parseIntSafe(pickValue(record.AlbumId, record.albumid, record.album_id, record.id, 0)),
    albumid: parseIntSafe(pickValue(record.AlbumId, record.albumid, record.album_id, record.id, 0)),
    album_id: parseIntSafe(
      pickValue(record.AlbumId, record.albumid, record.album_id, record.id, 0),
    ),
    name: readString(
      pickValue(record.AlbumName, record.albumname, record.album_name, record.name, ''),
    ),
    albumname:
      readString(
        pickValue(record.AlbumName, record.albumname, record.album_name, record.name, ''),
      ) || undefined,
    album_name:
      readString(
        pickValue(record.AlbumName, record.albumname, record.album_name, record.name, ''),
      ) || undefined,
    pic: formatPic(
      pickValue(
        record.img,
        record.Image,
        record.imgurl,
        record.sizable_cover,
        record.pic,
        record.cover,
        '',
      ),
    ),
    intro: readString(pickValue(record.intro, record.album_intro, '')),
    singerName: readString(
      pickValue(
        record.SingerName,
        record.singername,
        record.singer_name,
        record.author_name,
        record.singer,
        '',
      ),
    ),
    singerId: parseIntSafe(
      pickValue(
        record.SingerId,
        record.SingerID,
        record.singerid,
        record.author_id,
        record.singer_id,
        0,
      ),
    ),
    publishTime: readString(
      pickValue(
        record.PublishTime,
        record.publishtime,
        record.publish_time,
        record.publish_date,
        '',
      ),
    ).split(' ')[0],
    songCount: parseIntSafe(
      pickValue(
        record.SongCount,
        record.song_count,
        record.count,
        record.songcount,
        record.total_count,
        0,
      ),
    ),
    playCount: parseIntSafe(pickValue(record.play_count, record.play_times, record.playcount, 0)),
    heat: parseIntSafe(pickValue(record.heat, record.collect_count, record.collectcount, 0)),
    language: readString(record.language, ''),
    type: readString(record.type, ''),
    company: readString(record.company, ''),
    imgurl:
      formatPic(
        pickValue(
          record.img,
          record.Image,
          record.imgurl,
          record.sizable_cover,
          record.pic,
          record.cover,
          '',
        ),
      ) || undefined,
    sizable_cover:
      formatPic(
        pickValue(record.sizable_cover, record.imgurl, record.img, record.pic, record.cover, ''),
      ) || undefined,
    singername:
      readString(
        pickValue(
          record.SingerName,
          record.singername,
          record.singer_name,
          record.author_name,
          record.singer,
          '',
        ),
      ) || undefined,
    singerid: parseIntSafe(
      pickValue(
        record.SingerId,
        record.SingerID,
        record.singerid,
        record.author_id,
        record.singer_id,
        0,
      ),
    ),
    publishtime:
      readString(
        pickValue(
          record.PublishTime,
          record.publishtime,
          record.publish_time,
          record.publish_date,
          '',
        ),
      ).split(' ')[0] || undefined,
    songcount: parseIntSafe(
      pickValue(
        record.SongCount,
        record.song_count,
        record.count,
        record.songcount,
        record.total_count,
        0,
      ),
    ),
    playcount: parseIntSafe(pickValue(record.play_count, record.play_times, record.playcount, 0)),
    collectcount: parseIntSafe(
      pickValue(record.heat, record.collect_count, record.collectcount, 0),
    ),
  };
};

const mapAlbumTags = (value: unknown): AlbumTag[] => {
  const list = getArray(value);
  if (!list) return [];
  const tags: AlbumTag[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const desc = readString(item.desc, '').trim();
    if (!desc) continue;
    const tag: AlbumTag = { desc };
    const type = parseOptionalInt(item.type);
    if (type !== undefined) tag.type = type;
    const ipId = parseOptionalInt(pickValue(item.ip_id, item.ipId));
    if (ipId !== undefined) tag.ipId = ipId;
    const pid = parseOptionalInt(item.pid);
    if (pid !== undefined) tag.pid = pid;
    const isThemePublish = parseOptionalInt(pickValue(item.is_theme_publish, item.isThemePublish));
    if (isThemePublish !== undefined) tag.isThemePublish = isThemePublish;
    // 保持接口返回顺序，不做排序或重排
    tags.push(tag);
  }
  return tags;
};

const parseOptionalNumber = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export const mapAlbumDetailMeta = (json: unknown): AlbumMeta => {
  const rawRecord = toRecord(json);
  const nestedAlbum = getRecord(rawRecord, 'album_info');
  const record =
    nestedAlbum && (nestedAlbum.album_id !== undefined || nestedAlbum.album_name !== undefined)
      ? nestedAlbum
      : rawRecord;
  const songData =
    getRecord(rawRecord, 'song_data') ?? getRecord(record, 'song_data') ?? EMPTY_RECORD;
  const totalFromSongData = parseIntSafe(pickValue(songData.total, 0));
  const extra = getRecord(record, 'extra') ?? getRecord(rawRecord, 'extra') ?? EMPTY_RECORD;
  const totalDurationMs = parseOptionalNumber(
    pickValue(record.album_audios_timelength, record.audios_timelength),
  );
  const publishCompany = readString(
    pickValue(record.publish_company, record.company, record.publisher, ''),
  ).trim();
  return {
    id: parseIntSafe(pickValue(record.album_id, record.albumid, record.id, extra.album_id, 0)),
    albumid: parseIntSafe(pickValue(record.album_id, record.albumid, record.id, extra.album_id, 0)),
    album_id: parseIntSafe(
      pickValue(record.album_id, record.albumid, record.id, extra.album_id, 0),
    ),
    name: readString(
      pickValue(record.album_name, record.albumname, record.name, extra.album_name, ''),
    ),
    albumname:
      readString(
        pickValue(record.album_name, record.albumname, record.name, extra.album_name, ''),
      ) || undefined,
    album_name:
      readString(
        pickValue(record.album_name, record.albumname, record.name, extra.album_name, ''),
      ) || undefined,
    pic: formatPic(
      pickValue(
        record.sizable_cover,
        record.imgurl,
        record.img,
        record.pic,
        record.cover,
        extra.sizable_cover,
        extra.cover,
        '',
      ),
    ),
    intro: readString(pickValue(record.intro, record.album_intro, extra.intro, '')),
    shortIntroV2:
      readString(pickValue(record.short_intro_v2, record.shortIntroV2, ''), '').trim() || undefined,
    styleTag: readString(pickValue(record.style_tag, record.styleTag, ''), '').trim() || undefined,
    tags: mapAlbumTags(pickValue(record.album_tags, record.tags)),
    grade: parseOptionalNumber(pickValue(record.grade, record.score)),
    gradeCount: parseOptionalInt(pickValue(record.grade_count, record.gradeCount)),
    publishCompany: publishCompany || undefined,
    totalDuration:
      totalDurationMs !== undefined && totalDurationMs > 0 ? totalDurationMs / 1000 : undefined,
    category: readString(pickValue(record.category, ''), ''),
    singerName: readString(
      pickValue(
        record.author_name,
        record.singername,
        record.singer,
        extra.singer_name,
        extra.author_name,
        getArray(record.authors)?.[0] && isRecord(getArray(record.authors)?.[0])
          ? (getArray(record.authors)?.[0] as Record<string, unknown>).author_name
          : undefined,
        '',
      ),
    ),
    singerId: parseIntSafe(
      pickValue(
        record.author_id,
        record.singerid,
        record.singer_id,
        record.AuthorId,
        extra.author_id,
        extra.singer_id,
        extra.singerid,
        getArray(record.authors)?.[0] && isRecord(getArray(record.authors)?.[0])
          ? (getArray(record.authors)?.[0] as Record<string, unknown>).author_id
          : undefined,
        0,
      ),
    ),
    publishTime: readString(
      pickValue(
        record.publish_date,
        record.publishtime,
        record.publish_time,
        extra.publish_time,
        '',
      ),
    ).split(' ')[0],
    songCount: parseIntSafe(
      pickValue(
        record.song_count,
        record.songcount,
        record.count,
        record.total_count,
        extra.song_count,
        extra.count,
        totalFromSongData > 0 ? totalFromSongData : undefined,
        0,
      ),
    ),
    playCount: parseIntSafe(
      pickValue(record.play_count, record.play_times, record.playcount, extra.play_count, 0),
    ),
    heat: parseIntSafe(pickValue(record.heat, record.collect_count, record.collectcount, 0)),
    language: readString(record.language, ''),
    type: readString(record.type, ''),
    company: publishCompany || readString(record.company, ''),
    imgurl:
      formatPic(
        pickValue(
          record.sizable_cover,
          record.imgurl,
          record.img,
          record.pic,
          record.cover,
          extra.sizable_cover,
          extra.cover,
          '',
        ),
      ) || undefined,
    sizable_cover:
      formatPic(
        pickValue(
          record.sizable_cover,
          record.imgurl,
          record.img,
          record.pic,
          record.cover,
          extra.sizable_cover,
          extra.cover,
          '',
        ),
      ) || undefined,
    singername:
      readString(
        pickValue(
          record.author_name,
          record.singername,
          record.singer,
          extra.singer_name,
          extra.author_name,
          getArray(record.authors)?.[0] && isRecord(getArray(record.authors)?.[0])
            ? (getArray(record.authors)?.[0] as Record<string, unknown>).author_name
            : undefined,
          '',
        ),
      ) || undefined,
    singerid: parseIntSafe(
      pickValue(
        record.author_id,
        record.singerid,
        record.singer_id,
        record.AuthorId,
        extra.author_id,
        extra.singer_id,
        extra.singerid,
        getArray(record.authors)?.[0] && isRecord(getArray(record.authors)?.[0])
          ? (getArray(record.authors)?.[0] as Record<string, unknown>).author_id
          : undefined,
        0,
      ),
    ),
    publishtime:
      readString(
        pickValue(
          record.publish_date,
          record.publishtime,
          record.publish_time,
          extra.publish_time,
          '',
        ),
      ).split(' ')[0] || undefined,
    songcount: parseIntSafe(
      pickValue(
        record.song_count,
        record.songcount,
        record.count,
        record.total_count,
        extra.song_count,
        extra.count,
        totalFromSongData > 0 ? totalFromSongData : undefined,
        0,
      ),
    ),
    playcount: parseIntSafe(
      pickValue(record.play_count, record.play_times, record.playcount, extra.play_count, 0),
    ),
    collectcount: parseIntSafe(
      pickValue(record.heat, record.collect_count, record.collectcount, 0),
    ),
  };
};

export const mapArtistMeta = (json: unknown): ArtistMeta => {
  const record = toRecord(json);
  const id = parseIntSafe(
    pickValue(record.AuthorId, record.singerid, record.id, record.author_id, record.singer_id, 0),
  );
  const name = readString(
    pickValue(
      record.AuthorName,
      record.singername,
      record.author_name,
      record.name,
      record.singer_name,
      '',
    ),
  );
  const pic = formatPic(
    pickValue(
      record.Avatar,
      record.imgurl,
      record.avatar,
      record.pic,
      record.image,
      record.singer_img,
      record.sizable_avatar,
      '',
    ),
  );
  const songCount = parseIntSafe(
    pickValue(
      record.AudioCount,
      record.song_count,
      record.songcount,
      record.audio_count,
      record.song_num,
      0,
    ),
  );
  const albumCount = parseIntSafe(
    pickValue(record.AlbumCount, record.album_count, record.albumcount, record.album_num, 0),
  );
  const mvCount = parseIntSafe(
    pickValue(record.VideoCount, record.mv_count, record.mvcount, record.mv_num, 0),
  );
  const fansCount = parseIntSafe(
    pickValue(
      record.FansNum,
      record.fansnums,
      record.fans_count,
      record.fans,
      record.fans_num,
      record.fanscount,
      0,
    ),
  );

  return {
    id,
    singerid: id,
    author_id: id,
    name,
    author_name: name || undefined,
    singername: name || undefined,
    pic,
    imgurl: pic || undefined,
    avatar: pic || undefined,
    intro: readString(
      pickValue(record.intro, record.long_intro, record.profile, record.singer_intro, ''),
    ),
    songCount,
    songcount: songCount,
    albumCount,
    albumcount: albumCount,
    mvCount,
    mvcount: mvCount,
    fansCount,
    fanscount: fansCount,
  };
};

// long_intro 分段介绍：按接口返回顺序保留标题与正文，不重排
const mapArtistIntroSections = (value: unknown): ArtistIntroSection[] => {
  const list = getArray(value);
  if (!list) return [];
  const sections: ArtistIntroSection[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const content = readString(item.content, '').trim();
    if (!content) continue;
    sections.push({
      title: readString(item.title, '').trim(),
      content,
    });
  }
  return sections;
};

// month_listener_list：保持接口返回顺序，每个身份一条月听众记录
const mapArtistListenerList = (value: unknown): ArtistListenerIndex[] => {
  const list = getArray(value);
  if (!list) return [];
  const entries: ArtistListenerIndex[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const text = readString(item.text, '').trim();
    const listener = parseIntSafe(pickValue(item.listener, item.listener_count, 0));
    if (!text && listener <= 0) continue;
    const entry: ArtistListenerIndex = { text, listener };
    const identity = parseOptionalInt(item.identity);
    if (identity !== undefined) entry.identity = identity;
    entries.push(entry);
  }
  return entries;
};

// author_cooperate：合作歌手列表，保持接口返回顺序
const mapArtistCooperateAuthors = (value: unknown): ArtistCooperateAuthor[] => {
  const list = getArray(value);
  if (!list) return [];
  const entries: ArtistCooperateAuthor[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const base = getRecord(item, 'base') ?? EMPTY_RECORD;
    const other = getRecord(item, 'other') ?? EMPTY_RECORD;
    const id = parseIntSafe(pickValue(base.author_id, base.authorId, base.id, 0));
    const name = readString(pickValue(base.author_name, base.authorName, base.name, ''), '').trim();
    if (!id && !name) continue;
    const entry: ArtistCooperateAuthor = { id, name };
    const pic = formatPic(pickValue(base.avatar, base.pic, ''));
    if (pic) entry.pic = pic;
    const identity = parseOptionalInt(base.identity);
    if (identity !== undefined) entry.identity = identity;
    const type = parseOptionalInt(base.type);
    if (type !== undefined) entry.type = type;
    const cooperateCount = parseIntSafe(pickValue(other.cooperate_audio_total, 0));
    if (cooperateCount > 0) entry.cooperateCount = cooperateCount;
    const cooperateDesc = readString(other.cooperate_audio_total_desc, '').trim();
    if (cooperateDesc) entry.cooperateDesc = cooperateDesc;
    const identityDesc = readString(other.identity_desc, '').trim();
    if (identityDesc) entry.identityDesc = identityDesc;
    entries.push(entry);
  }
  return entries;
};

// 歌手主页详情（/artist/author）：只输出接口实际存在的字段，未返回的字段不覆盖已有数据
export const mapArtistAuthorMeta = (json: unknown): Partial<ArtistMeta> => {
  const record = toRecord(json);
  const base = getRecord(record, 'base') ?? record;
  const extra = getRecord(record, 'extra') ?? EMPTY_RECORD;
  const other = getRecord(record, 'other') ?? EMPTY_RECORD;
  const meta: Partial<ArtistMeta> = {};

  const id = parseIntSafe(pickValue(base.author_id, base.authorId, base.id, 0));
  if (id > 0) {
    meta.id = id;
    meta.singerid = id;
    meta.author_id = id;
  }
  const name = readString(pickValue(base.author_name, base.authorName, base.name, ''), '').trim();
  if (name) {
    meta.name = name;
    meta.author_name = name;
    meta.singername = name;
  }
  const pic = formatPic(pickValue(base.avatar, base.pic, ''));
  if (pic) {
    meta.pic = pic;
    meta.imgurl = pic;
    meta.avatar = pic;
  }
  const birthday = readString(pickValue(base.birthday, record.birthday, ''), '').trim();
  if (birthday) meta.birthday = birthday;
  const constellation = readString(
    pickValue(other.constellation, record.constellation, ''),
    '',
  ).trim();
  if (constellation) meta.constellation = constellation;
  const debut = readString(pickValue(other.debut, record.debut, ''), '').trim();
  if (debut) meta.debut = debut;
  const othername = readString(pickValue(extra.othername, extra.other_name, ''), '').trim();
  if (othername) meta.othername = othername;
  const shortIntro = readString(pickValue(extra.short_intro, extra.shortIntro, ''), '').trim();
  if (shortIntro) meta.shortIntro = shortIntro;
  const identity = parseOptionalInt(pickValue(base.identity, record.identity));
  if (identity !== undefined) meta.identity = identity;
  const style = parseOptionalInt(pickValue(extra.style, record.style));
  if (style !== undefined) meta.style = style;
  const grade = parseOptionalInt(pickValue(extra.grade, record.grade));
  if (grade !== undefined) meta.grade = grade;
  const cooperateAuthors = mapArtistCooperateAuthors(record.author_cooperate);
  if (cooperateAuthors.length > 0) meta.cooperateAuthors = cooperateAuthors;
  const cooperateAuthorTotal = parseIntSafe(record.cooperate_author_total);
  if (cooperateAuthorTotal > 0) meta.cooperateAuthorTotal = cooperateAuthorTotal;
  return meta;
};

// 歌手歌曲热词：保持接口返回顺序，不按频次重排
export const mapArtistHotwordMeta = (json: unknown): ArtistHotwordMeta => {
  const record = toRecord(json);
  const singer = getRecord(record, 'singer') ?? EMPTY_RECORD;
  const rawList = getArray(record.list) ?? [];
  const list: ArtistHotwordItem[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const word = readString(item.word, '').trim();
    if (!word) continue;
    list.push({ word, freq: parseIntSafe(pickValue(item.freq, 0)) });
  }
  return {
    singerName: readString(pickValue(singer.name, record.name, ''), '').trim(),
    cover: formatPic(pickValue(singer.cover, '')),
    sourceCount: parseIntSafe(pickValue(singer.source_cnt, 0)),
    list,
  };
};

// 歌手记忆歌曲列表：兼容数组或 { data/list/songs } 形态，保留接口顺序
export const mapArtistMemorySongs = (value: unknown): ArtistMemorySong[] => {
  const list = getArray(value);
  if (!list) return [];
  const songs: ArtistMemorySong[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = parseIntSafe(pickValue(item.mixsongid, item.mixSongId, item.id, 0));
    const name = readString(pickValue(item.name, item.songname, ''), '').trim();
    const hash = readString(pickValue(item.hash, ''), '').trim();
    if (!id && !hash && !name) continue;
    const listenedRaw = pickValue(item.listened, item.is_listened, false);
    const listened =
      listenedRaw === true || listenedRaw === 1 || listenedRaw === '1' || listenedRaw === 'true';
    songs.push({ id, name, hash, listened });
  }
  return songs;
};

// 歌手记忆（听歌足迹）统计信息与首页歌曲列表
export const mapArtistMemoryMeta = (json: unknown): ArtistMemory => {
  const record = toRecord(json);
  const singerInfo = getRecord(record, 'singer_info') ?? EMPTY_RECORD;
  const listenPercentRaw = Number(pickValue(record.listen_percent, 0));
  return {
    singerId: parseIntSafe(pickValue(singerInfo.singer_id, record.singer_id, 0)),
    singerName: readString(pickValue(singerInfo.name, record.name, ''), '').trim(),
    singerAvatar: formatPic(pickValue(singerInfo.avatar, '')),
    fansNum: parseIntSafe(pickValue(record.fans_num, 0)),
    listenPercent: Number.isFinite(listenPercentRaw) ? listenPercentRaw : 0,
    followDay: parseIntSafe(pickValue(record.follow_day, 0)),
    listenTotal: parseIntSafe(pickValue(record.listen_total, 0)),
    songTotal: parseIntSafe(pickValue(record.song_total, 0)),
    listenDuration: parseIntSafe(pickValue(record.listen_duration, 0)),
    songs: mapArtistMemorySongs(record.listened_song_infos),
  };
};

export const mapArtistDetailMeta = (json: unknown): ArtistMeta => {
  const record = toRecord(json);
  const introSections = mapArtistIntroSections(record.long_intro);
  let introStr = '';
  if (Array.isArray(record.long_intro)) {
    introStr = record.long_intro
      .map((entry) => readString(isRecord(entry) ? entry.content : '', ''))
      .join('\n\n');
  } else {
    introStr = readString(pickValue(record.long_intro, record.intro, record.profile, ''), '');
  }
  // 新接口 profile 单独保留，兼容旧接口：没有 profile 时由调用方回退 intro
  const profile = readString(pickValue(record.profile, ''), '').trim();
  const alias = readString(pickValue(record.alias, ''), '').trim();
  const monthListener = parseIntSafe(pickValue(record.month_listener, 0));
  const yearListener = parseIntSafe(pickValue(record.year_listener, 0));
  const monthListenerList = mapArtistListenerList(record.month_listener_list);

  const id = parseIntSafe(
    pickValue(record.AuthorId, record.author_id, record.singerid, record.singer_id, record.id, 0),
  );
  const name = readString(
    pickValue(record.AuthorName, record.author_name, record.singername, record.name, ''),
  );
  const pic = formatPic(
    pickValue(
      record.sizable_avatar,
      record.Avatar,
      record.imgurl,
      record.pic,
      record.avatar,
      record.image,
      '',
    ),
  );
  const songCount = parseIntSafe(
    pickValue(
      record.AudioCount,
      record.song_count,
      record.songcount,
      record.audio_count,
      record.song_num,
      0,
    ),
  );
  const albumCount = parseIntSafe(
    pickValue(record.AlbumCount, record.album_count, record.albumcount, record.album_num, 0),
  );
  const mvCount = parseIntSafe(
    pickValue(record.VideoCount, record.mv_count, record.mvcount, record.mv_num, 0),
  );
  const fansCount = parseIntSafe(
    pickValue(
      record.FansNum,
      record.fansnums,
      record.fanscount,
      record.fans_count,
      record.fans_num,
      0,
    ),
  );
  const isFollowedRaw = pickValue(
    record.is_followed,
    record.is_follow,
    record.followed,
    record.follow,
    0,
  );
  const isFollowed =
    isFollowedRaw === 1 ||
    isFollowedRaw === true ||
    isFollowedRaw === '1' ||
    isFollowedRaw === 'true';
  const birthday = readString(pickValue(record.birthday, ''), '');

  return {
    id,
    singerid: id,
    author_id: id,
    name,
    author_name: name || undefined,
    singername: name || undefined,
    pic,
    imgurl: pic || undefined,
    avatar: pic || undefined,
    intro: introStr,
    introSections,
    profile: profile || undefined,
    alias: alias || undefined,
    monthListener: monthListener > 0 ? monthListener : undefined,
    yearListener: yearListener > 0 ? yearListener : undefined,
    monthListenerList: monthListenerList.length > 0 ? monthListenerList : undefined,
    songCount,
    songcount: songCount,
    albumCount,
    albumcount: albumCount,
    mvCount,
    mvcount: mvCount,
    fansCount,
    fanscount: fansCount,
    birthday: birthday || undefined,
    isFollowed,
  };
};

export const mapRankMeta = (json: unknown): RankMeta => {
  const record = toRecord(json);
  const typeInfo = getRecord(record, 'type_info') ?? EMPTY_RECORD;
  const id = parseIntSafe(pickValue(record.rankid, record.id, 0));
  const name = readString(pickValue(record.rankname, record.name, record.title, ''), '');
  const pic = formatPic(pickValue(record.imgurl, record.pic, record.cover, record.image, ''));
  const rankTypeId = parseOptionalInt(pickValue(record.ranktype, record.rank_type, record.type));
  const type = readString(pickValue(record.type, record.rank_type, ''), '');
  const group = readString(
    pickValue(
      record.group,
      record.rank_type_name,
      record.type_name,
      typeInfo.name,
      typeInfo.title,
      '',
    ),
    '',
  );
  const rankTypeName = readString(
    pickValue(record.rank_type_name, record.type_name, group, typeInfo.name, typeInfo.title, ''),
    '',
  );
  const updateFrequency = readString(
    pickValue(
      record.update_frequency,
      record.updatefrequency,
      record.updateFrequency,
      record.update,
      '',
    ),
    '',
  );
  const description = readString(pickValue(record.intro, record.description, ''), '').trim();
  const publishTime = readString(record.rank_id_publish_date, '').trim();

  return {
    id,
    rankid: id,
    name,
    rankname: name,
    pic,
    imgurl: pic || undefined,
    rankType: rankTypeId,
    type: type || undefined,
    group: group || undefined,
    rankTypeName: rankTypeName || undefined,
    typeName: rankTypeName || undefined,
    updateFrequency: updateFrequency || undefined,
    updatefrequency: updateFrequency || undefined,
    description: description || undefined,
    publishTime: publishTime || undefined,
  };
};

/** 解析评论 images 数组：过滤无效项，保留源站原始协议（部分图源仅支持 HTTP） */
const parseCommentImages = (value: unknown): CommentImage[] => {
  if (!Array.isArray(value)) return [];
  const images: CommentImage[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const url = readString(item.url, '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const width = parseIntSafe(item.width);
    const height = parseIntSafe(item.height);
    const label = readString(item.label, '').trim();
    const mark = parseOptionalInt(item.mark);
    images.push({
      url,
      ...(width > 0 ? { width } : {}),
      ...(height > 0 ? { height } : {}),
      ...(label ? { label } : {}),
      ...(mark !== undefined ? { mark } : {}),
    });
  }
  return images;
};

export const mapCommentItem = (item: unknown): Comment => {
  const record = toRecord(item);
  const likeRecord = getRecord(record, 'like');
  const userRecord = getRecord(record, 'user');
  const id = readString(pickValue(record.comment_id, record.id, ''), '');
  const userName = readString(
    pickValue(
      record.user_name,
      record.nickname,
      userRecord?.name,
      userRecord?.nickname,
      '匿名用户',
    ),
    '匿名用户',
  );
  const userId = readString(
    pickValue(record.user_id, record.userid, record.uid, userRecord?.userid, userRecord?.id, ''),
    '',
  ).trim();
  const avatar = readString(
    pickValue(
      record.user_pic,
      record.user_img,
      record.avatar,
      userRecord?.avatar,
      userRecord?.pic,
      '',
    ),
    '',
  );
  const addTime = readString(pickValue(record.addtime, record.add_time, record.time, ''), '');
  const likeCount = parseIntSafe(
    pickValue(
      likeRecord?.count,
      record.like_count,
      record.likeCount,
      record.like_num,
      record.reply_like_count,
      record.count,
      0,
    ),
  );
  const replyCount = parseIntSafe(
    pickValue(record.reply_num, record.reply_count, record.replyCount, 0),
  );
  const specialId = readString(
    pickValue(
      record.special_child_id,
      record.special_id,
      record.specialId,
      record.specialid,
      record.childrenid,
      '',
    ),
    '',
  );
  const tid = readString(
    pickValue(record.tid, record.id, record.comment_id, record.commentId, ''),
    '',
  );
  const code = readString(record.code, '');
  const mixSongId = readString(
    pickValue(record.mixsongid, record.audio_id, record.album_audio_id, record.mixSongId, ''),
    '',
  );
  const isHot =
    pickValue(record.isHot, record.is_hot, record.hot, 0) === true ||
    parseIntSafe(pickValue(record.isHot, record.is_hot, record.hot, 0)) === 1;
  const isStar =
    pickValue(record.isStar, record.is_star, record.star, 0) === true ||
    parseIntSafe(pickValue(record.isStar, record.is_star, record.star, 0)) === 1;

  const ipLocation = readString(
    pickValue(record.location, record.ip_location, record.ipLocation, ''),
    '',
  );
  const badges = commentChipsFromRaw(record);
  const talentIcon = commentTalentIconFromRaw(record);
  const images = parseCommentImages(record.images);

  return {
    id,
    comment_id: id || undefined,
    userName,
    user_name: userName || undefined,
    userId: userId && userId !== '0' ? userId : undefined,
    userPic: avatar || undefined,
    user_pic: avatar || undefined,
    avatar,
    content: readString(record.content ?? ''),
    time: addTime,
    addTime: addTime || undefined,
    addtime: addTime || undefined,
    likeCount,
    like_count: likeCount,
    like: { count: likeCount },
    replyCount,
    replyNum: replyCount,
    reply_num: replyCount,
    isHot,
    isStar,
    ipLocation: ipLocation || undefined,
    badges: badges.length > 0 ? badges : undefined,
    talentIcon: talentIcon || undefined,
    images: images.length > 0 ? images : undefined,
    raw: record,
    specialId: specialId || undefined,
    special_id: specialId || undefined,
    specialChildId: specialId || undefined,
    special_child_id: specialId || undefined,
    tid: tid || undefined,
    code: code || undefined,
    mixSongId: mixSongId || undefined,
    mixsongid: mixSongId || undefined,
    audio_id: readString(pickValue(record.audio_id, ''), '') || undefined,
    album_audio_id: readString(pickValue(record.album_audio_id, ''), '') || undefined,
  };
};

export interface PlaylistParseResult {
  songs: Song[];
  filteredCount: number;
}

export const parsePlaylistTracks = (payload: unknown): PlaylistParseResult => {
  const record = toRecord(payload);
  const candidates = [
    record.data,
    record.info,
    record.list,
    record.lists,
    record.songs,
    record.songlist,
    record.items,
    payload,
  ];

  let trackList: unknown[] = [];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      trackList = candidate;
      break;
    }
    if (isRecord(candidate)) {
      const nested =
        getArray(candidate.data) ??
        getArray(candidate.info) ??
        getArray(candidate.list) ??
        getArray(candidate.lists) ??
        getArray(candidate.songs) ??
        getArray(candidate.songlist) ??
        getArray(candidate.items);
      if (nested) {
        trackList = nested;
        break;
      }
    }
  }

  const mappedSongs = trackList.map((item) => mapPlaylistSong(item));
  return splitValidSongs(mappedSongs);
};
