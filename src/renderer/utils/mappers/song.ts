import type { CloudAudioQualityValue, Song, SongArtist, SongRelateGood } from '@/models/song';
import {
  EMPTY_RECORD,
  buildArtists,
  buildRelateGoods,
  formatPic,
  getArray,
  getRecord,
  isRecord,
  normalizeCoverUrl,
  normalizeText,
  parseIntSafe,
  parseOptionalInt,
  pickValue,
  processSongTitle,
  readPositiveId,
  readQualityMap,
  readString,
  toRecord,
} from './shared';
import type { UnknownRecord } from './shared';
import { hasEmphasisMark, stripTags } from '../highlight';

const cleanupAudioExtension = (value: string): string => {
  const extensions = ['.mp3', '.flac', '.wav', '.aac', '.m4a', '.ape'];
  let output = value;
  for (const ext of extensions) {
    if (output.toLowerCase().endsWith(ext)) {
      output = output.slice(0, -ext.length);
    }
  }
  return output;
};

const mapCloudBitrateToQuality = (bitrate?: number): CloudAudioQualityValue | undefined => {
  if (bitrate === 5) return 'high';
  if (bitrate === 4) return 'flac';
  if (bitrate === 3) return '320';
  if (bitrate === 1 || bitrate === 2) return '128';
  return undefined;
};

export const mapTopSong = (json: unknown): Song => {
  const record = toRecord(json);
  const transParam = getRecord(record, 'trans_param') ?? EMPTY_RECORD;
  const recSongInfo = getRecord(record, 'rec_song_info') ?? EMPTY_RECORD;
  const base = getRecord(record, 'base') ?? EMPTY_RECORD;
  const audioInfo = getRecord(record, 'audio_info') ?? EMPTY_RECORD;
  const albumInfo =
    getRecord(record, 'album_info') ?? getRecord(record, 'albuminfo') ?? EMPTY_RECORD;
  const relateGoodsRaw = getArray(record.relate_goods) ?? [];
  const primaryRelateGood = relateGoodsRaw.find((item) => isRecord(item)) ?? EMPTY_RECORD;
  const primaryRelateGoodInfo = isRecord(primaryRelateGood)
    ? (getRecord(primaryRelateGood, 'info') ?? EMPTY_RECORD)
    : EMPTY_RECORD;

  let singerName = readString(
    pickValue(
      record.author_name,
      record.singername,
      record.singer,
      record.AuthorName,
      base.author_name,
      base.AuthorName,
      audioInfo.author_name,
      audioInfo.singername,
      audioInfo.AuthorName,
    ),
    '',
  );
  let rawTitle = readString(
    pickValue(
      record.songname,
      record.filename,
      record.name,
      record.audio_name,
      base.audio_name,
      audioInfo.songname,
      audioInfo.filename,
      audioInfo.name,
      '未知歌曲',
    ),
  );
  let name = processSongTitle(rawTitle);

  rawTitle = cleanupAudioExtension(rawTitle);
  name = cleanupAudioExtension(name);
  singerName = cleanupAudioExtension(singerName);

  const artists = buildArtists(record, audioInfo);
  const singers = artists.length > 0 ? artists : singerName ? [{ name: singerName }] : [];
  const relateGoods = buildRelateGoods(record, audioInfo);
  const durationFromTimeLength = parseIntSafe(pickValue(record.time_length, 0));
  const durationRaw =
    durationFromTimeLength !== 0
      ? durationFromTimeLength
      : parseIntSafe(
          pickValue(
            record.timelength,
            // 部分推荐流（如概念版 /ai/recommend/song）把毫秒时长只放在 audio_info 里
            audioInfo.timelength,
            record.duration,
            audioInfo.duration_128,
            audioInfo.duration,
            0,
          ),
        );
  const duration = durationFromTimeLength !== 0 ? durationRaw : Math.floor(durationRaw / 1000);
  const albumName = normalizeText(
    readString(
      pickValue(
        record.album_name,
        record.albumname,
        record.AlbumName,
        albumInfo.album_name,
        albumInfo.albumname,
        albumInfo.name,
        base.album_name,
        base.albumname,
        audioInfo.album_name,
        audioInfo.albumname,
        isRecord(primaryRelateGood) ? primaryRelateGood.albumname : undefined,
        isRecord(primaryRelateGood) ? primaryRelateGood.album_name : undefined,
        '',
      ),
    ),
  );
  const cover = formatPic(
    pickValue(
      record.album_sizable_cover,
      record.sizable_cover,
      record.cover,
      record.pic,
      record.img,
      transParam.union_cover,
      albumInfo.sizable_cover,
      albumInfo.cover,
      audioInfo.img,
      isRecord(primaryRelateGood) ? primaryRelateGood.cover : undefined,
      isRecord(primaryRelateGood) ? primaryRelateGood.pic : undefined,
      primaryRelateGoodInfo.image,
      '',
    ),
  );

  return {
    id: readString(
      pickValue(
        record.mixsongid,
        record.MixSongID,
        base.mixsongid,
        record.audio_id,
        base.audio_id,
        audioInfo.audio_id,
        record.album_audio_id,
        base.album_audio_id,
        record.hash,
        '',
      ),
    ),
    songId: readString(
      pickValue(record.songid, record.song_id, base.songid, base.song_id, record.audio_id, ''),
    ),
    title: rawTitle || '未知歌曲',
    name: name || '未知歌曲',
    artist: normalizeText(
      singerName || (singers.length > 0 ? singers.map((item) => item.name).join(', ') : '未知歌手'),
    ),
    language: normalizeText(readString(pickValue(record.language, transParam.language, ''))),
    artists: singers,
    singers,
    album: albumName,
    albumName,
    albumId: readString(
      pickValue(
        record.album_id,
        record.albumid,
        record.AlbumID,
        record.AlbumId,
        albumInfo.id,
        albumInfo.album_id,
        albumInfo.albumid,
        base.album_id,
        base.albumid,
        audioInfo.album_id,
        audioInfo.albumid,
        isRecord(primaryRelateGood) ? primaryRelateGood.album_id : undefined,
        isRecord(primaryRelateGood) ? primaryRelateGood.albumid : undefined,
        '',
      ),
    ),
    duration,
    coverUrl: normalizeCoverUrl(cover, 400),
    cover,
    audioUrl: '',
    hash: readString(
      pickValue(
        record.hash,
        record.hash_128,
        record.FileHash,
        audioInfo.hash,
        audioInfo.hash_128,
        '',
      ),
    ),
    mixSongId: parseIntSafe(
      pickValue(
        record.mixsongid,
        record.MixSongID,
        base.mixsongid,
        record.album_audio_id,
        base.album_audio_id,
        record.audio_id,
        base.audio_id,
        audioInfo.audio_id,
        0,
      ),
    ),
    mvHash: readString(pickValue(record.video_hash, record.mvhash, ''), ''),
    fileId: parseOptionalInt(
      pickValue(record.fileid, record.file_id, record.Audioid, record.audio_id, audioInfo.audio_id),
    ),
    albumAudioId: readString(
      pickValue(
        record.album_audio_id,
        base.album_audio_id,
        isRecord(primaryRelateGood) ? primaryRelateGood.album_audio_id : undefined,
        record.mixsongid,
        base.mixsongid,
        '',
      ),
    ),
    privilege: parseOptionalInt(pickValue(record.privilege, audioInfo.privilege, undefined)),
    payType: parseOptionalInt(pickValue(record.pay_type, audioInfo.pay_type, undefined)),
    oldCpy: parseOptionalInt(pickValue(record.old_cpy, record.media_old_cpy, undefined)),
    relateGoods,
    recDesc: normalizeText(readString(pickValue(recSongInfo.rec_desc, recSongInfo.recDesc, ''))),
    similarDesc: normalizeText(
      readString(pickValue(recSongInfo.similar_desc, recSongInfo.similarDesc, '')),
    ),
    curMark: readString(
      pickValue(recSongInfo.cur_mark, recSongInfo.curMark, record.cur_mark, record.curMark, ''),
      '',
    ),
  };
};

export const mapPlaylistSong = (json: unknown): Song => {
  const record = toRecord(json);
  const audioInfo = getRecord(record, 'audio_info') ?? EMPTY_RECORD;

  const hash = readString(pickValue(record.hash, audioInfo.hash_128, audioInfo.hash));
  const rawName = readString(
    pickValue(
      record.songname,
      record.filename,
      record.name,
      record.audio_name,
      record.ori_audio_name,
      audioInfo.songname,
      audioInfo.filename,
      audioInfo.name,
      '',
    ),
  );

  let singerName = readString(
    pickValue(
      record.author_name,
      record.singername,
      record.singer,
      audioInfo.author_name,
      audioInfo.singername,
      '',
    ),
  );

  if (!singerName && rawName.includes(' - ')) {
    singerName = rawName.split(' - ')[0];
  }

  let name = processSongTitle(rawName);
  name = cleanupAudioExtension(name);
  singerName = cleanupAudioExtension(singerName);

  const albumInfo =
    getRecord(record, 'albuminfo') ?? getRecord(record, 'album_info') ?? EMPTY_RECORD;
  const transParam = getRecord(record, 'trans_param') ?? EMPTY_RECORD;
  const cover = formatPic(
    pickValue(
      record.cover,
      record.pic,
      record.img,
      record.album_sizable_cover,
      audioInfo.img,
      transParam.union_cover,
      albumInfo.cover,
      albumInfo.sizable_cover,
      '',
    ),
  );

  const durationRaw = parseIntSafe(
    pickValue(
      record.timelen,
      record.timelength,
      audioInfo.timelength_128,
      audioInfo.timelength,
      audioInfo.duration_128,
      audioInfo.duration,
      0,
    ),
  );

  const relateGoods = buildRelateGoods(record, audioInfo);
  const artists = buildArtists(record, audioInfo);
  const singers = artists.length > 0 ? artists : singerName ? [{ name: singerName }] : [];

  const privilegeDownload =
    getRecord(record, 'privilege_download') ??
    getRecord(record, 'privilegeDownload') ??
    EMPTY_RECORD;

  const privilege = parseOptionalInt(
    pickValue(
      record.privilege,
      audioInfo.privilege,
      privilegeDownload.privilege,
      record.media_privilege,
      transParam.audio_privilege,
    ),
  );

  let payType: number | undefined;
  const downloadList = getArray(record.download);
  const firstDownload = downloadList?.[0];
  if (isRecord(firstDownload)) {
    payType = parseOptionalInt(firstDownload.pay_type ?? firstDownload.PayType);
  }
  if (payType === undefined) {
    payType = parseOptionalInt(
      pickValue(record.pay_type, record.PayType, record.payType, record.media_pay_type),
    );
  }

  const oldCpy = parseOptionalInt(
    pickValue(record.media_old_cpy, record.old_cpy, record.mediaOldCpy),
  );
  const albumName = normalizeText(
    readString(
      pickValue(record.albumname, record.album_name, albumInfo.name, albumInfo.album_name, ''),
    ),
  );
  const source = readString(pickValue(record.source, ''), '') || undefined;

  return {
    id: readString(pickValue(record.mixsongid, record.audio_id, audioInfo.audio_id, hash)),
    songId: readString(pickValue(record.songid, record.song_id, record.audio_id, '')),
    title: cleanupAudioExtension(rawName) || '未知歌曲',
    name: name || '未知歌曲',
    artist: normalizeText(singerName || '未知歌手'),
    artists: singers,
    singers,
    album: albumName,
    albumName,
    albumId: readPositiveId(albumInfo.id, albumInfo.album_id, record.album_id, record.albumid),
    albumAudioId: readPositiveId(record.album_audio_id, record.mixsongid) || undefined,
    duration: Math.floor(durationRaw / 1000),
    coverUrl: normalizeCoverUrl(cover, 400),
    cover,
    audioUrl: '',
    hash,
    mvHash: readString(
      pickValue(record.video_hash, record.mvhash, record.sd_hash, record.qhd_hash, ''),
      '',
    ),
    mixSongId: parseIntSafe(
      pickValue(record.mixsongid, record.album_audio_id, record.audio_id, audioInfo.audio_id, 0),
    ),
    fileId: parseOptionalInt(
      pickValue(record.fileid, record.file_id, record.Audioid, record.audio_id),
    ),
    playlistSort: parseOptionalInt(record.sort),
    collectTime: parseOptionalInt(record.collecttime),
    qualityMap: readQualityMap(transParam.qualitymap),
    privilege,
    relateGoods,
    source,
    oldCpy,
    payType,
  };
};

export const mapArtistSong = (artistId: string | number, json: unknown): Song => {
  const record = toRecord(json);
  const transParam = getRecord(record, 'trans_param') ?? EMPTY_RECORD;
  const audioInfo = getRecord(record, 'audio_info') ?? EMPTY_RECORD;
  const hash = readString(record.hash, '');
  const artists = buildArtists(record, audioInfo);
  const fallbackArtistName = normalizeText(readString(record.author_name, '未知歌手'));
  const singers =
    artists.length > 0
      ? artists
      : [{ id: readString(artistId, '') || undefined, name: fallbackArtistName || '未知歌手' }];
  const privilegeDownload =
    getRecord(record, 'privilege_download') ??
    getRecord(record, 'privilegeDownload') ??
    EMPTY_RECORD;
  const albumName = normalizeText(readString(record.album_name, ''));
  const cover = formatPic(readString(transParam.union_cover, ''));

  return {
    id: readString(pickValue(record.mixsongid, record.album_audio_id, hash)),
    songId: readString(pickValue(record.songid, record.song_id, record.audio_id, '')),
    title: readString(record.audio_name, '未知歌曲'),
    name: processSongTitle(readString(record.audio_name, '未知歌曲')),
    artist: fallbackArtistName || '未知歌手',
    artists: singers,
    singers,
    album: albumName,
    albumName,
    albumId: readString(pickValue(record.album_id, record.albumid, ''), ''),
    duration: Math.floor(parseIntSafe(pickValue(record.timelength, 0)) / 1000),
    coverUrl: normalizeCoverUrl(cover, 400),
    cover,
    audioUrl: '',
    hash,
    mixSongId: parseIntSafe(pickValue(record.mixsongid, record.album_audio_id, 0)),
    fileId: parseOptionalInt(
      pickValue(record.fileid, record.file_id, record.Audioid, record.audio_id),
    ),
    privilege: parseOptionalInt(
      pickValue(record.privilege, privilegeDownload.privilege, undefined),
    ),
    relateGoods: buildRelateGoods(record, audioInfo),
    oldCpy: parseOptionalInt(pickValue(record.old_cpy, record.media_old_cpy)),
    payType: parseOptionalInt(pickValue(record.pay_type, record.PayType, record.payType)),
  };
};

export const mapArtistSongV2 = (json: unknown): Song => {
  const record = toRecord(json);
  const audioInfo = getRecord(record, 'audio_info') ?? EMPTY_RECORD;
  const albumInfo = getRecord(record, 'album_info') ?? EMPTY_RECORD;
  const copyright = getRecord(record, 'copyright') ?? EMPTY_RECORD;
  const transParam = getRecord(copyright, 'trans_param_departed') ?? EMPTY_RECORD;
  const privilegeDownload = getRecord(record, 'privilege_download') ?? EMPTY_RECORD;
  const goodsInfo = getRecord(record, 'goods_info') ?? EMPTY_RECORD;
  const hash = readString(audioInfo.hash, '');
  const fallbackArtistName = normalizeText(readString(record.author_name, '未知歌手'));

  const rawAuthors = getArray(record.authors);
  const artists: SongArtist[] = [];
  for (const raw of rawAuthors ?? []) {
    if (!isRecord(raw)) continue;
    const base = getRecord(raw, 'base') ?? raw;
    const name = normalizeText(readString(base.author_name, ''));
    if (!name) continue;
    const id = pickValue(base.author_id, raw.author_id);
    const pic = formatPic(pickValue(base.avatar, raw.avatar, ''));
    artists.push({
      id: id !== undefined && id !== null ? readString(id) : undefined,
      name,
      pic: pic || undefined,
    });
  }
  const singers =
    artists.length > 0
      ? artists
      : [
          {
            id: readString(pickValue(record.author_id, '')) || undefined,
            name: fallbackArtistName || '未知歌手',
          },
        ];
  const cover = formatPic(pickValue(transParam.union_cover, albumInfo.cover, ''));

  return {
    id: readString(pickValue(record.album_audio_id, hash)),
    songId: readString(pickValue(record.audio_group_id, record.audio_id, '')),
    title: readString(record.audio_name, '未知歌曲'),
    name: processSongTitle(readString(record.audio_name, '未知歌曲')),
    artist: fallbackArtistName || '未知歌手',
    artists: singers,
    singers,
    album: readString(albumInfo.album_name, ''),
    albumName: readString(albumInfo.album_name, ''),
    albumId: readString(pickValue(record.album_id, '')),
    duration: Math.floor(parseIntSafe(pickValue(audioInfo.timelength, 0)) / 1000),
    coverUrl: normalizeCoverUrl(cover, 400),
    cover,
    audioUrl: '',
    hash,
    mixSongId: parseIntSafe(pickValue(record.album_audio_id, 0)),
    fileId: parseOptionalInt(pickValue(record.audio_id, undefined)),
    privilege: parseOptionalInt(
      pickValue(privilegeDownload.privilege, privilegeDownload.privilege_128, undefined),
    ),
    relateGoods: buildRelateGoods(record, audioInfo),
    oldCpy: parseOptionalInt(pickValue(copyright.old_cpy, undefined)),
    payType: parseOptionalInt(pickValue(goodsInfo.audio_pay_type, record.pay_type, undefined)),
  };
};

export const mapAlbumSong = (json: unknown): Song => {
  const record = toRecord(json);
  const base = getRecord(record, 'base') ?? EMPTY_RECORD;
  const audioInfo = getRecord(record, 'audio_info') ?? EMPTY_RECORD;
  const albumInfo = getRecord(record, 'album_info') ?? EMPTY_RECORD;
  const transParam = getRecord(record, 'trans_param') ?? EMPTY_RECORD;
  const copyright = getRecord(record, 'copyright') ?? EMPTY_RECORD;
  const deprecated = getRecord(record, 'deprecated') ?? EMPTY_RECORD;
  const artists = buildArtists(record, audioInfo);
  const fallbackArtistName = normalizeText(
    readString(pickValue(base.author_name, base.AuthorName, record.author_name, '未知歌手')),
  );
  const singers =
    artists.length > 0
      ? artists
      : [
          {
            id: readString(pickValue(base.author_id, base.AuthorId), '') || undefined,
            name: fallbackArtistName,
          },
        ];
  const albumName = normalizeText(
    readString(pickValue(albumInfo.album_name, record.album_name, '')),
  );
  const cover = formatPic(
    pickValue(record.pic, record.img, audioInfo.img, albumInfo.cover, transParam.union_cover, ''),
  );

  // 优先使用 album_audio_id 作为唯一标识，避免同一首歌不同版本 id 冲突
  const uniqueId = readString(
    pickValue(base.album_audio_id, base.audio_id, record.audio_id, audioInfo.audio_id, ''),
  );

  return {
    id: uniqueId,
    title: readString(pickValue(base.audio_name, record.songname, '未知歌曲')),
    name: processSongTitle(readString(pickValue(base.audio_name, record.songname, '未知歌曲'))),
    artist: fallbackArtistName,
    artists: singers,
    singers,
    album: albumName,
    albumName,
    albumId: readString(
      pickValue(
        base.album_id,
        base.albumid,
        record.album_id,
        record.albumid,
        albumInfo.album_id,
        '',
      ),
      '',
    ),
    duration: Math.floor(parseIntSafe(pickValue(audioInfo.duration, record.timelength, 0)) / 1000),
    coverUrl: normalizeCoverUrl(cover, 400),
    cover,
    audioUrl: '',
    hash: readString(pickValue(audioInfo.hash, record.hash, '')),
    mvHash: readString(pickValue(record.video_hash, record.mvhash, ''), ''),
    mixSongId: parseIntSafe(
      pickValue(
        base.mixsongid,
        base.album_audio_id,
        base.audio_id,
        record.mixsongid,
        record.album_audio_id,
        record.audio_id,
        0,
      ),
    ),
    fileId: parseOptionalInt(
      pickValue(
        record.fileid,
        record.file_id,
        record.Audioid,
        record.audio_id,
        base.audio_id,
        base.Audioid,
        audioInfo.audio_id,
      ),
    ),
    privilege: parseOptionalInt(pickValue(record.privilege, copyright.privilege, undefined)),
    relateGoods: buildRelateGoods(record, audioInfo),
    oldCpy: parseOptionalInt(pickValue(deprecated.old_cpy, record.old_cpy, record.media_old_cpy)),
    payType: parseOptionalInt(
      pickValue(deprecated.pay_type, record.pay_type, record.PayType, record.payType),
    ),
  };
};

export const mapRankSong = (json: unknown): Song => {
  const record = toRecord(json);
  const audioInfo = getRecord(record, 'audio_info') ?? EMPTY_RECORD;
  const albumInfo = getRecord(record, 'album_info') ?? EMPTY_RECORD;
  const transParam = getRecord(record, 'trans_param') ?? EMPTY_RECORD;
  const deprecated = getRecord(record, 'deprecated') ?? EMPTY_RECORD;
  const privilegeDownload =
    getRecord(record, 'privilege_download') ??
    getRecord(record, 'privilegeDownload') ??
    EMPTY_RECORD;
  const artists = buildArtists(record, audioInfo);
  const fallbackArtistName = normalizeText(
    readString(pickValue(record.author_name, record.singername, record.singer, '未知歌手')),
  );
  const singers = artists.length > 0 ? artists : [{ name: fallbackArtistName || '未知歌手' }];
  const cover = formatPic(
    pickValue(albumInfo.sizable_cover, transParam.union_cover, record.img, record.pic, ''),
  );
  const durationRaw = parseIntSafe(pickValue(audioInfo.duration_128, audioInfo.duration, 0));
  const privilege = parseOptionalInt(pickValue(record.privilege, privilegeDownload.privilege));
  const oldCpy = parseOptionalInt(pickValue(deprecated.old_cpy, record.old_cpy));
  const payType = parseOptionalInt(pickValue(deprecated.pay_type, record.pay_type));
  const albumName = normalizeText(
    readString(pickValue(albumInfo.album_name, record.album_name, '')),
  );
  const relateGoods = buildRelateGoods(record, audioInfo);

  return {
    id: readString(pickValue(record.audio_id, record.mixsongid, audioInfo.audio_id, '')),
    title: readString(pickValue(record.songname, record.name, '未知歌曲')),
    name: processSongTitle(readString(pickValue(record.songname, record.name, '未知歌曲'))),
    artist: fallbackArtistName,
    artists: singers,
    singers,
    album: albumName,
    albumName,
    albumId: readString(
      pickValue(record.album_id, record.albumid, albumInfo.id, albumInfo.album_id, ''),
      '',
    ),
    duration: Math.floor(durationRaw / 1000),
    coverUrl: normalizeCoverUrl(cover, 400),
    cover,
    audioUrl: '',
    hash: readString(pickValue(audioInfo.hash_128, audioInfo.hash, record.hash, '')),
    mixSongId: parseIntSafe(
      pickValue(record.mixsongid, record.album_audio_id, record.audio_id, audioInfo.audio_id, 0),
    ),
    fileId: parseOptionalInt(
      pickValue(record.fileid, record.file_id, record.Audioid, record.audio_id, audioInfo.audio_id),
    ),
    privilege,
    relateGoods,
    oldCpy,
    payType,
  };
};

// 单曲搜索带 tag=em 时，命中的标题/歌手/专辑/副标题会被 <em> 包裹：
// 标题与歌手按产品要求只展示纯文本，专辑、副标题（Auxiliary）与歌名后缀（Suffix）的命中标记
// 存入 highlights，前者供搜索列表的专辑列高亮，后者供副标题色块与歌名后缀高亮；
// highlights 属于查询上下文，不随歌曲持久化。
const buildSearchHighlights = (
  albumMarkup: string,
  auxiliaryMarkup: string,
  suffixMarkup: string,
): Song['highlights'] => {
  const highlights: NonNullable<Song['highlights']> = {};
  // 与专辑纯文本保持同一口径（下划线归一化、空白折叠），标签本身不含空白与下划线
  if (hasEmphasisMark(albumMarkup)) highlights.album = normalizeText(albumMarkup);
  if (hasEmphasisMark(auxiliaryMarkup)) highlights.auxiliary = auxiliaryMarkup;
  if (hasEmphasisMark(suffixMarkup)) highlights.suffix = suffixMarkup;
  return Object.keys(highlights).length > 0 ? highlights : undefined;
};

export const mapSearchSong = (json: unknown): Song => {
  const record = toRecord(json);
  const hq = getRecord(record, 'HQ') ?? EMPTY_RECORD;
  const sq = getRecord(record, 'SQ') ?? EMPTY_RECORD;
  const hiRes = getRecord(record, 'Res') ?? EMPTY_RECORD;
  const singersRaw = getArray(record.Singers) ?? [];

  const artists = singersRaw
    .filter((item) => isRecord(item))
    .map((item) => ({
      id: readString(
        pickValue(
          (item as UnknownRecord).id,
          (item as UnknownRecord).AuthorId,
          (item as UnknownRecord).author_id,
          (item as UnknownRecord).singerid,
          (item as UnknownRecord).singer_id,
          '',
        ),
        '',
      ),
      name: stripTags(
        readString(
          pickValue(
            (item as UnknownRecord).name,
            (item as UnknownRecord).AuthorName,
            (item as UnknownRecord).author_name,
            (item as UnknownRecord).singername,
            '',
          ),
          '',
        ),
      ),
    }))
    .filter((item) => item.name.length > 0);

  const relateGoods: SongRelateGood[] = [];
  if (hq.Hash) relateGoods.push({ hash: readString(hq.Hash, ''), quality: '320' });
  if (sq.Hash) relateGoods.push({ hash: readString(sq.Hash, ''), quality: 'flac' });
  if (hiRes.Hash) relateGoods.push({ hash: readString(hiRes.Hash, ''), quality: 'high' });

  const albumMarkup = readString(pickValue(record.AlbumName, '')).replace(/\s+/g, ' ').trim();
  const albumName = normalizeText(stripTags(albumMarkup));
  const cover = formatPic(readString(pickValue(record.Image, ''), ''));
  // 副标题（译名/曲目说明等任意形态）以纯文本入库；命中标记单独放 highlights.auxiliary 供搜索界面高亮。
  const auxiliaryMarkup = readString(pickValue(record.Auxiliary, '')).replace(/\s+/g, ' ').trim();
  const auxiliary = stripTags(auxiliaryMarkup);

  const rawTitle = stripTags(readString(pickValue(record.SongName, record.FileName, '未知歌曲')));
  const displayTitle = processSongTitle(rawTitle);
  // 服务端把歌名拆成主名（OriSongName）与后缀（Suffix，通常自带括号的版本信息）。
  // 与 Next 一致：有主名时优先主名；后缀若已包含在展示标题末尾则视为重复，不再单独展示。
  const titleMarkup = readString(pickValue(record.OriSongName, '')).replace(/\s+/g, ' ').trim();
  const searchTitle = stripTags(titleMarkup);
  const suffixMarkup = readString(pickValue(record.Suffix, '')).replace(/\s+/g, ' ').trim();
  let searchSuffix = stripTags(suffixMarkup);
  if (searchSuffix && (searchTitle || displayTitle).endsWith(searchSuffix)) searchSuffix = '';

  return {
    id: readString(
      pickValue(record.MixSongID, record.Auditoid, record.Audioid, record.FileHash, ''),
    ),
    title: rawTitle,
    name: displayTitle,
    artist: normalizeText(
      artists.length > 0
        ? artists.map((item) => item.name).join(', ')
        : stripTags(readString(pickValue(record.SingerName, '未知歌手'))),
    ),
    artists,
    singers: artists,
    album: albumName,
    albumName,
    auxiliary: auxiliary || undefined,
    searchTitle: searchTitle || undefined,
    searchSuffix: searchSuffix || undefined,
    highlights: buildSearchHighlights(
      albumMarkup,
      auxiliaryMarkup,
      searchSuffix ? suffixMarkup : '',
    ),
    albumId: readString(pickValue(record.AlbumID, record.AlbumId, record.albumid, '')),
    duration: parseIntSafe(pickValue(record.Duration, 0)),
    coverUrl: normalizeCoverUrl(cover, 400),
    cover,
    audioUrl: '',
    hash: readString(pickValue(record.FileHash, '')),
    // 搜索结果没有独立的 album_audio_id 字段，MixSongID 即曲库的 album_audio_id。
    // 保留下来，资源被上游移除后播放端才能用 tracker 重新映射到现存文件。
    albumAudioId: readPositiveId(record.MixSongID, record.album_audio_id) || undefined,
    mvHash: readString(pickValue(record.video_hash, record.mvhash, record.MVHash, ''), ''),
    mixSongId: parseIntSafe(pickValue(record.MixSongID, 0)),
    fileId: parseOptionalInt(
      pickValue(record.Auditoid, record.Audioid, record.audio_id, record.fileid, record.file_id),
    ),
    privilege: parseOptionalInt(pickValue(record.AlbumPrivilege, undefined)),
    relateGoods,
    oldCpy: parseOptionalInt(pickValue(record.OldCpy, undefined)),
    payType: parseOptionalInt(pickValue(record.PayType, undefined)),
    isOriginal: parseIntSafe(pickValue(record.IsOriginal, 0)) === 1,
    lyricSnippet: readString(pickValue(record.Lyric, ''), ''),
  };
};

export const mapHistorySong = (json: unknown): Song => {
  const record = toRecord(json);
  const info = getRecord(record, 'info');
  const base = mapPlaylistSong(info ?? record);
  const playedAt = parseIntSafe(
    pickValue(
      record.ot,
      record.play_time,
      record.played_time,
      record.last_play_time,
      record.listen_time,
      record.time,
      0,
    ),
  );
  const playCount = parseIntSafe(
    pickValue(record.pc, record.play_count, record.playcount, record.count, 0),
  );
  const mxid = parseIntSafe(
    pickValue(record.mxid, record.mixsongid, info?.mixsongid, info?.MixSongID, 0),
  );
  const historyIdentity = readString(
    pickValue(record.history_id, record.id, record.play_id, record.pid, record.bp, ''),
    '',
  );

  return {
    ...base,
    id:
      readString(base.id, '') ||
      (mxid > 0 ? String(mxid) : readString(pickValue(record.mxid, ''), '')),
    mixSongId: mxid > 0 ? mxid : base.mixSongId,
    lastPlayedAt: playedAt > 0 ? playedAt : undefined,
    playCount: playCount > 0 ? playCount : undefined,
    historyKey:
      historyIdentity ||
      (playedAt > 0
        ? `${String(mxid || base.mixSongId || base.id)}:${playedAt}`
        : `${String(mxid || base.mixSongId || base.id)}:${base.hash || base.id}`),
  };
};

export const mapCloudSong = (json: unknown): Song => {
  const record = toRecord(json);
  const audioInfo = getRecord(record, 'audio_info') ?? EMPTY_RECORD;
  const albumInfo = getRecord(record, 'album_info') ?? EMPTY_RECORD;
  const transParam = getRecord(record, 'trans_param') ?? EMPTY_RECORD;

  const rawName = readString(
    pickValue(record.songname, record.filename, record.name, audioInfo.songname, '未知歌曲'),
  );
  let singerName = readString(
    pickValue(record.singername, record.author_name, record.singer, audioInfo.author_name, ''),
  );
  if (!singerName && rawName.includes(' - ')) {
    singerName = rawName.split(' - ')[0];
  }

  const name = cleanupAudioExtension(processSongTitle(rawName));
  singerName = cleanupAudioExtension(singerName) || '未知歌手';

  const parsedSingers = buildArtists(record, audioInfo);
  const singers = parsedSingers.length > 0 ? parsedSingers : [{ name: singerName }];
  const albumName = normalizeText(
    readString(pickValue(record.albumname, record.album_name, albumInfo.album_name, '')),
  );
  let cover = formatPic(
    pickValue(
      record.cover,
      record.pic,
      record.img,
      record.album_sizable_cover,
      audioInfo.img,
      albumInfo.sizable_cover,
      transParam.union_cover,
      albumInfo.cover,
      '',
    ),
  );
  if (!cover && parsedSingers.length > 0 && parsedSingers[0].pic) {
    cover = parsedSingers[0].pic;
  }
  const durationRaw = parseIntSafe(
    pickValue(record.duration, record.timelen, audioInfo.duration, audioInfo.duration_128, 0),
  );
  const duration =
    Object.prototype.hasOwnProperty.call(record, 'timelen') ||
    Object.prototype.hasOwnProperty.call(audioInfo, 'duration_128')
      ? Math.floor(durationRaw / 1000)
      : durationRaw;
  const hash = readString(pickValue(record.hash, audioInfo.hash, audioInfo.hash_128, ''));
  const hashStd = readString(
    pickValue(record.hash_std, record.hashstd, audioInfo.hash_std, audioInfo.hashstd, ''),
    '',
  );
  const audioId = parseOptionalInt(
    pickValue(record.audio_id, record.audioid, audioInfo.audio_id, audioInfo.audioid),
  );
  const albumAudioId = readPositiveId(
    record.album_audio_id,
    record.mixsongid,
    audioInfo.album_audio_id,
  );
  const cloudFileId = parseOptionalInt(pickValue(record.kv_id, record.kvid, record.cloud_file_id));
  const cloudAddedAt = parseOptionalInt(pickValue(record.add_time, record.addtime));
  const cloudSortOrder = parseOptionalInt(pickValue(record.sort_order, record.sortorder));
  const bitrate = parseOptionalInt(pickValue(record.bitrate, audioInfo.bitrate));
  const ext = readString(pickValue(record.ext, record.extendname, audioInfo.ext, ''), '');

  return {
    // 云盘歌曲的 id 必须和其余 mapper、resolveSongId 同口径（mixSongId 优先，hash 只兜底）。
    // 续播进度、历史裁剪、收藏这些「按歌认人」的地方都只认这个 id：一处用 hash、一处用
    // mixSongId，同一朵云上的同一首歌在两份数据里就是两个 id——历史里查不到它的续播，
    // 一进历史就被当垃圾清掉。hash 仍然完整保留在 hash / cloudAudioSource 上，播放解析
    // 与云盘文件操作走的是那两个字段，不依赖 id。
    id: readString(
      pickValue(
        record.mixsongid,
        record.album_audio_id,
        record.audio_id,
        audioInfo.audio_id,
        record.hash,
        audioInfo.hash,
        '',
      ),
    ),
    title: cleanupAudioExtension(rawName),
    name,
    artist: normalizeText(singerName),
    artists: singers,
    singers,
    album: albumName,
    albumName,
    albumId: readString(
      pickValue(record.albumid, record.album_id, albumInfo.id, albumInfo.album_id, ''),
      '',
    ),
    duration,
    coverUrl: normalizeCoverUrl(cover, 400),
    cover,
    audioUrl: '',
    hash,
    mvHash: readString(pickValue(record.video_hash, record.mvhash, ''), ''),
    mixSongId: parseIntSafe(
      pickValue(record.mixsongid, record.album_audio_id, record.audio_id, audioInfo.audio_id, 0),
    ),
    albumAudioId,
    fileId: parseOptionalInt(
      pickValue(record.fileid, record.file_id, record.Audioid, record.audio_id, audioInfo.audio_id),
    ),
    cloudFileId,
    ...(cloudAddedAt ? { cloudAddedAt } : {}),
    ...(cloudSortOrder ? { cloudSortOrder } : {}),
    cloudAudioSource: hash
      ? {
          cloudFileId,
          hash,
          ...(hashStd ? { hashStd } : {}),
          ...(audioId ? { audioId } : {}),
          ...(albumAudioId ? { albumAudioId } : {}),
          ...(bitrate ? { bitrate, quality: mapCloudBitrateToQuality(bitrate) } : {}),
          size: parseOptionalInt(pickValue(record.size, record.filesize, audioInfo.size)),
          ...(ext ? { ext } : {}),
          name: rawName,
        }
      : undefined,
    source: 'cloud',
  };
};

// 歌手歌曲热词接口返回的歌曲：字段结构与歌单/搜索不同，保留基础播放信息
export const mapArtistHotwordSong = (json: unknown): Song => {
  const record = toRecord(json);
  const rawTitle = readString(
    pickValue(record.songname, record.song_name, record.name, record.filename, '未知歌曲'),
    '未知歌曲',
  );
  const title = cleanupAudioExtension(processSongTitle(rawTitle)) || '未知歌曲';
  const artistName = normalizeText(
    readString(pickValue(record.author_name, record.singername, ''), ''),
  );
  const hash = readString(pickValue(record.hash_128, record.hash, ''), '').trim();
  const albumAudioId = parseIntSafe(pickValue(record.album_audio_id, 0));
  const audioId = parseOptionalInt(pickValue(record.audio_id, record.audioId));
  const artists: SongArtist[] = artistName ? [{ name: artistName }] : [];

  const relateGoods: SongRelateGood[] = [];
  const hash320 = readString(record.hash_320, '').trim();
  if (hash320) relateGoods.push({ hash: hash320, quality: '320', level: 4 });
  const hashFlac = readString(pickValue(record.hash_flac, record.hash_sq), '').trim();
  if (hashFlac) relateGoods.push({ hash: hashFlac, quality: 'flac', level: 5 });

  return {
    id: readString(pickValue(record.album_audio_id, record.audio_id, hash, ''), ''),
    songId: audioId !== undefined ? String(audioId) : undefined,
    title,
    name: title,
    artist: artistName || '未知歌手',
    artists,
    singers: artists,
    album: '',
    albumName: '',
    albumId: readString(pickValue(record.album_id, ''), ''),
    albumAudioId: albumAudioId > 0 ? albumAudioId : undefined,
    duration: Math.floor(parseIntSafe(pickValue(record.timelength, 0)) / 1000),
    coverUrl: '',
    cover: '',
    audioUrl: '',
    hash,
    mixSongId: albumAudioId,
    fileId: audioId,
    privilege: parseOptionalInt(
      pickValue(record.privilege_128, record.privilege, record.privilege_320),
    ),
    relateGoods,
  };
};
