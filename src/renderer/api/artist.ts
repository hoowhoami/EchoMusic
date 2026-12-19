import request from '@/utils/request';

/**
 * 获取歌手详情（新版接口）
 * 返回月听众数、累计收听人数、身份月听众列表、profile 预览与 long_intro 分段介绍等新字段
 */
export function getArtistInfo(id: string | number) {
  return request.get('/artist/info', {
    params: { id, with_listener_index: 1, with_long_intro: 1 },
  });
}

/**
 * 获取歌手主页详情
 * 返回生日、星座、出道信息、外号、短简介与合作歌手列表等字段
 */
export function getArtistAuthor(id: string | number) {
  return request.get('/artist/author', { params: { id } });
}

/**
 * 获取歌手歌曲热词（歌词高频词，按频次降序）
 */
export function getArtistSongHotword(id: string | number) {
  return request.get('/artist/song/hotword', { params: { singer_id: id } });
}

/**
 * 获取包含指定热词的歌手歌曲列表
 */
export function getArtistHotwordSongs(id: string | number, word: string, page = 1, pageSize = 100) {
  return request.get('/artist/song/hotword/songs', {
    params: { singer_id: id, word, page, pagesize: Math.min(pageSize, 100) },
  });
}

/**
 * 获取歌手记忆（当前账号与指定歌手的听歌足迹，需登录）
 * 返回听歌占比、关注时长、听过歌曲数与时长、歌曲列表等
 */
export function getArtistMemory(id: string | number, pageSize = 50) {
  return request.get('/artist/memory', {
    params: { singer_id: id, page_size: pageSize },
  });
}

/**
 * 获取歌手记忆歌曲列表（分页，需登录）
 * 返回歌曲列表及当前账号的 listened 收听标记
 */
export function getArtistMemoryListened(id: string | number, page = 1, pageSize = 50) {
  return request.get('/artist/memory/listened', {
    params: { singer_id: id, page, page_size: pageSize },
  });
}

/**
 * 获取歌手详情（旧接口，仅新版接口不可用时回退使用）
 */
export function getArtistDetail(id: string | number) {
  return request.get('/artist/detail', { params: { id } });
}

/**
 * 获取歌手单曲
 */
export function getArtistSongs(
  id: string | number,
  page = 1,
  pagesize = 200,
  sort: 'hot' | 'new' = 'new',
) {
  return request.get('/artist/audios', { params: { id, page, pagesize, sort } });
}

/**
 * 获取歌手单曲（新版接口，每条歌曲带作者列表，支持多歌手）
 */
export function getArtistSongsV2(
  id: string | number,
  page = 1,
  pagesize = 100,
  sort: 'hot' | 'new' = 'new',
) {
  return request.get('/artist/audios/new', {
    params: { id, page, pagesize: Math.min(pagesize, 100), sort },
  });
}

/**
 * 获取歌手专辑
 */
export function getArtistAlbums(
  id: string | number,
  page = 1,
  pagesize = 30,
  sort: 'hot' | 'new' = 'new',
) {
  return request.get('/artist/albums', { params: { id, page, pagesize, sort } });
}

/**
 * 关注歌手
 */
export function followArtist(id: string | number) {
  return request.get('/artist/follow', { params: { id } });
}

/**
 * 取消关注歌手
 */
export function unfollowArtist(id: string | number) {
  return request.get('/artist/unfollow', { params: { id } });
}

/**
 * 获取歌手 MV
 */
export function getArtistVideos(
  id: string | number,
  page = 1,
  pagesize = 30,
  tag: 'official' | 'live' | 'fan' | 'artist' | 'all' = 'all',
) {
  return request.get('/artist/videos', { params: { id, page, pagesize, tag } });
}

/**
 * 获取歌手列表
 */
export function getArtistList(options?: {
  sextypes?: number;
  type?: number;
  musician?: number;
  hotsize?: number;
}) {
  return request.get('/artist/lists', {
    params: {
      sextypes: options?.sextypes ?? 0,
      type: options?.type ?? 0,
      musician: options?.musician ?? 0,
      hotsize: options?.hotsize ?? 100,
    },
  });
}
