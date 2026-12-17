import request from '@/utils/request';
import { assertCommentLength, isBarrageComment } from '@/utils/commentLimits';
import type { Comment, CommentImageUpload } from '@/models/comment';

export type CommentSendType = 'music' | 'album' | 'playlist' | 'song-barrage' | 'video-barrage';

export interface CommentSendResource {
  type: CommentSendType;
  id?: string;
  hash?: string;
  name?: string;
}

export function assertCommentSuccess(response: any) {
  const code = response?.err_code ?? response?.error_code ?? response?.errcode;
  if (!response || Number(response.status) !== 1 || (code != null && Number(code) !== 0)) {
    throw new Error(String(response?.msg || response?.message || '请求未成功，请稍后重试'));
  }
}

/** 清洗待发送的图片条目，限制最多 9 张 */
const normalizeCommentImageUploads = (images?: CommentImageUpload[]) =>
  (Array.isArray(images) ? images.slice(0, 9) : [])
    .map((image): CommentImageUpload | null => {
      if (!image || typeof image !== 'object') return null;
      const url = typeof image.url === 'string' ? image.url.trim() : '';
      if (!url || !/^https?:\/\//i.test(url)) return null;
      const width = Number(image.width);
      const height = Number(image.height);
      return {
        url,
        ...(Number.isFinite(width) && width > 0 ? { width: Math.round(width) } : {}),
        ...(Number.isFinite(height) && height > 0 ? { height: Math.round(height) } : {}),
        mark: 1,
        scalable: true,
      };
    })
    .filter((image): image is CommentImageUpload => Boolean(image));

export async function sendComment(
  resource: CommentSendResource,
  content: string,
  images?: CommentImageUpload[],
) {
  const barrage = isBarrageComment(resource.type);
  const imageList = barrage ? [] : normalizeCommentImageUploads(images);
  if (!barrage && !String(content ?? '').trim() && imageList.length === 0) {
    throw new Error('评论内容和图片不能同时为空');
  }
  assertCommentLength(content, barrage);
  const path = barrage ? resource.type.replace('-', '/') : `comment/${resource.type}`;
  let response;
  try {
    response = await request.post(`/${path}/send`, {
      content,
      name: resource.name,
      ...(barrage
        ? { hash: resource.hash }
        : resource.type === 'music'
          ? { mixsongid: resource.id }
          : { id: resource.id }),
      ...(imageList.length > 0 ? { images: imageList } : {}),
    });
  } catch (error) {
    const body = (error as { response?: { body?: { msg?: string; message?: string } } })?.response
      ?.body;
    if (body?.msg || body?.message) throw new Error(String(body.msg || body.message));
    throw error;
  }
  assertCommentSuccess(response);
  return response;
}

/** 上传评论图片，返回可写入评论 images 字段的图片地址 */
export async function uploadCommentImage(payload: {
  imgFile: string;
  width?: number;
  height?: number;
}): Promise<string> {
  let response: any;
  try {
    response = await request.post('/comment/image/upload', payload);
  } catch (error) {
    const body = (error as { response?: { body?: { msg?: string; message?: string } } })?.response
      ?.body;
    if (body?.msg || body?.message) throw new Error(String(body.msg || body.message));
    throw error;
  }
  assertCommentSuccess(response);
  const url = String(response?.data?.url ?? '').trim();
  if (!url) throw new Error(String(response?.msg || response?.message || '图片上传失败'));
  return url;
}

export async function getBarrage(type: 'song' | 'video', hash: string, page = 1) {
  const response = await request.get(`/${type}/barrage`, { params: { hash, page, pagesize: 100 } });
  assertCommentSuccess(response);
  return response;
}

/**
 * 歌曲评论池 code（与上游旧版歌曲评论模块默认值一致）
 */
export const MUSIC_COMMENT_POOL_CODE = 'fc4be23b4e972707f36b8a828a93ba8a';

/** 歌曲评论顺序：全部评论（默认）/ 热度（点赞排行）/ 时间（最新） */
export type MusicCommentOrder = 'all' | 'hot' | 'new';

/**
 * 获取歌曲评论
 */
export function getMusicComments(
  mixSongId: string | number,
  page = 1,
  pagesize = 30,
  options?: {
    showClassify?: boolean;
    showHotwordList?: boolean;
    sort?: number;
  },
) {
  const { showClassify = false, showHotwordList = false, sort = 2 } = options ?? {};
  return request.get('/comment/music', {
    params: {
      mixsongid: mixSongId,
      page,
      pagesize,
      show_classify: showClassify ? 1 : 0,
      show_hotword_list: showHotwordList ? 1 : 0,
      sort,
    },
  });
}

/**
 * 获取歌曲新版评论主列表（默认「全部评论」顺序）
 */
export function getMusicMainComments(
  mixSongId: string | number,
  page = 1,
  pagesize = 30,
  options?: {
    hash?: string;
    showClassify?: boolean;
    showHotwordList?: boolean;
    code?: string;
  },
) {
  const {
    hash,
    showClassify = false,
    showHotwordList = false,
    code = MUSIC_COMMENT_POOL_CODE,
  } = options ?? {};
  return request.get('/comment/music/main', {
    params: {
      mixsongid: mixSongId,
      code,
      page,
      pagesize,
      ...(hash ? { hash } : {}),
      show_classify: showClassify ? 1 : 0,
      show_hotword_list: showHotwordList ? 1 : 0,
    },
  });
}

/**
 * 获取歌曲评论点赞排行（按热度排序）
 */
export function getMusicTopLikedComments(
  mixSongId: string | number,
  hash: string,
  page = 1,
  pagesize = 30,
  code = MUSIC_COMMENT_POOL_CODE,
) {
  return request.get('/comment/rank/topliked', {
    params: {
      mixsongid: mixSongId,
      hash,
      code,
      page,
      pagesize,
    },
  });
}

/**
 * 获取歌曲最新评论（按时间倒序）
 */
export function getMusicNewestComments(
  mixSongId: string | number,
  hash: string,
  page = 1,
  pagesize = 30,
  code = MUSIC_COMMENT_POOL_CODE,
) {
  return request.get('/comment/rank/newest', {
    params: {
      mixsongid: mixSongId,
      hash,
      code,
      page,
      pagesize,
    },
  });
}

/**
 * 获取歌曲分类评论
 */
export function getMusicClassifyComments(
  mixSongId: string | number,
  typeId: string | number,
  page = 1,
  pagesize = 30,
  sort = 2,
) {
  return request.get('/comment/music/classify', {
    params: {
      mixsongid: mixSongId,
      type_id: typeId,
      page,
      pagesize,
      sort,
    },
  });
}

/**
 * 获取歌曲热词评论
 */
export function getMusicHotwordComments(
  mixSongId: string | number,
  hotWord: string,
  page = 1,
  pagesize = 30,
  sort = 2,
) {
  return request.get('/comment/music/hotword', {
    params: {
      mixsongid: mixSongId,
      hot_word: hotWord,
      page,
      pagesize,
      sort,
    },
  });
}

/**
 * 获取歌单评论
 */
export function getPlaylistComments(
  id: string | number,
  page = 1,
  pagesize = 30,
  options?: { showClassify?: boolean; showHotwordList?: boolean },
) {
  const { showClassify = false, showHotwordList = false } = options ?? {};
  return request.get('/comment/playlist', {
    params: {
      id,
      page,
      pagesize,
      show_classify: showClassify ? 1 : 0,
      show_hotword_list: showHotwordList ? 1 : 0,
    },
  });
}

/**
 * 获取专辑评论
 */
export function getAlbumComments(
  id: string | number,
  page = 1,
  pagesize = 30,
  options?: { showClassify?: boolean; showHotwordList?: boolean },
) {
  const { showClassify = false, showHotwordList = false } = options ?? {};
  return request.get('/comment/album', {
    params: {
      id,
      page,
      pagesize,
      show_classify: showClassify ? 1 : 0,
      show_hotword_list: showHotwordList ? 1 : 0,
    },
  });
}

/**
 * 获取楼层评论
 */
export function getFloorComments(params: {
  specialId: string | number;
  tid: string | number;
  mixSongId?: string | number;
  code?: string;
  resourceType?: 'music' | 'playlist' | 'album';
  page?: number;
  pagesize?: number;
}) {
  return request.get('/comment/floor', {
    params: {
      special_id: params.specialId,
      tid: params.tid,
      mixsongid: params.mixSongId,
      code: params.code,
      resource_type: params.resourceType,
      page: params.page ?? 1,
      pagesize: params.pagesize ?? 30,
    },
  });
}

/**
 * 获取评论数
 */
export function getCommentCount(hash: string, specialId?: string) {
  const params: Record<string, string> = { hash };
  if (specialId) params.special_id = specialId;
  return request.get('/comment/count', { params });
}

/**
 * 获取收藏数
 */
export function getFavoriteCount(mixsongids: string | number) {
  return request.get('/favorite/count', {
    params: { mixsongids },
  });
}

export interface FloorReplyRequest {
  root: Comment;
  target: Comment;
  content: string;
  resourceType: 'music' | 'album' | 'playlist';
  mixSongId?: string;
}

export interface DeleteCommentRequest {
  comment: Comment;
  resourceType: 'music' | 'album' | 'playlist';
  mixSongId?: string | number;
}

export async function sendFloorComment({
  root,
  target,
  content,
  resourceType,
  mixSongId,
}: FloorReplyRequest) {
  assertCommentLength(content);
  const specialId = root.specialId || root.specialChildId || root.special_child_id;
  const tid = root.tid || root.id;
  if (!specialId || !tid) throw new Error('缺少楼层信息，请刷新评论后再试');
  const topLevel = String(root.id) === String(target.id);
  if (!topLevel && !target.id) throw new Error('缺少回复目标，请重新选择评论');
  if (!content.trim()) throw new Error('回复内容不能为空');
  try {
    const response = await request.post('/comment/floor/send', {
      special_id: specialId,
      tid,
      pid: topLevel ? 0 : target.id,
      is_t: topLevel ? 1 : 0,
      content: content.trim(),
      resource_type: resourceType === 'music' ? 'song' : resourceType,
      code: root.code || undefined,
      mixsongid: resourceType === 'music' ? root.mixSongId || mixSongId : undefined,
      ...(topLevel ? {} : { reply_user_name: target.userName, reply_content: target.content }),
    });
    assertCommentSuccess(response);
  } catch (error) {
    const body = (error as { response?: { body?: { msg?: string; message?: string } } })?.response
      ?.body;
    if (body?.msg || body?.message) throw new Error(String(body.msg || body.message));
    throw error;
  }
}

export async function deleteComment({ comment, resourceType, mixSongId }: DeleteCommentRequest) {
  const cid = comment.comment_id || comment.id;
  if (!cid) throw new Error('缺少评论 ID，无法删除');

  const specialId =
    comment.specialId || comment.specialChildId || comment.special_id || comment.special_child_id;
  const parentId = comment.tid && String(comment.tid) !== String(comment.id) ? comment.tid : '';
  const code = comment.code || (resourceType === 'music' ? undefined : resourceType);
  const response = await request.get('/comment/music/del', {
    params: {
      cid,
      special_id: specialId,
      tid: parentId || undefined,
      code,
      mixsongid:
        resourceType === 'music'
          ? comment.mixSongId || comment.mixsongid || mixSongId || comment.album_audio_id
          : undefined,
    },
  });
  assertCommentSuccess(response);
  return response;
}
