/**
 * 评论发送公共模块（覆盖上游 server/module/_comment.js）。
 *
 * 临时承载：上游当前不支持图片评论，这里仅做两点调整，待上游补齐后删除本文件迁移回上游：
 *   1. 登录态资源解析从上游 server 目录加载，避免相对路径失效；
 *   2. buildCommentSendConfig 始终保留 content 字段并透传 images 数组，支持纯图片评论；
 *      同时新增 normalizeCommentImages 统一清洗图片条目。
 */
const path = require('node:path');
const { createRequire } = require('node:module');

const serverDir = process.env.ECHO_KUGOU_API_DIR || path.join(process.cwd(), 'server');
const serverRequire = createRequire(path.join(serverDir, 'package.json'));
const { appid, clientver, signParamsKey } = serverRequire(path.join(serverDir, 'util'));

const COMMENT_HOST = 'm.comment.service.kugou.com';
const SONG_COMMENT_CODE = 'fc4be23b4e972707f36b8a828a93ba8a';
const ALBUM_COMMENT_CODE = '94f1792ced1df89aa68a7939eaf2efca';
const PLAYLIST_COMMENT_CODE = 'ca53b96fe5a1d9c22d71c8f522ef7c4f';
const SONG_BARRAGE_CODE = 'articulossong';
const VIDEO_BARRAGE_CODE = 'db3664c219a6e350b00ab08d7f723a79';

const firstValue = (...values) => values.find((value) => value !== undefined && value !== null && `${value}` !== '');

const compact = (object) =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined && value !== null && (typeof value !== 'string' || value !== ''))
  );

const badRequest = (message) => ({
  status: 400,
  body: {
    status: 0,
    error_code: 400,
    msg: message,
  },
  cookie: [],
  headers: {},
});

const getIdentity = (params = {}) => {
  const cookie = params.cookie || {};
  const clienttime = Number(firstValue(params.clienttime, Math.floor(Date.now() / 1000)));
  const mid = `${firstValue(params.mid, cookie.KUGOU_API_MID) ?? ''}`;
  const token = `${firstValue(params.clienttoken, params.token, cookie.token) ?? ''}`;
  const userid = firstValue(params.kugouid, params.userid, cookie.userid, 0);
  const dfid = `${firstValue(params.dfid, cookie.dfid, '-')}`;
  const uuid = `${firstValue(params.uuid, cookie.uuid, '-')}`;

  return { clienttime, mid, token, userid, dfid, uuid };
};

const getListAuthParams = (params = {}) => {
  const { clienttime, mid, token, userid, dfid, uuid } = getIdentity(params);

  return {
    kugouid: userid,
    ver: firstValue(params.ver, 6),
    clienttoken: token,
    appid,
    clientver,
    mid,
    clienttime,
    key: signParamsKey(`${clienttime}`),
    uuid,
    dfid,
  };
};

const commentRequestConfig = (params, query, method = 'GET', data) => ({
  url: '/index.php',
  method,
  params: compact(query),
  data,
  cookie: params?.cookie || {},
  clearDefaultParams: true,
  notSignature: true,
  headers: compact({
    'x-router': COMMENT_HOST,
    'Content-Type': data ? 'application/json; charset=UTF-8' : undefined,
  }),
});

const buildSongBarrageListConfig = (params = {}) => {
  const specialId = firstValue(params.special_id, params.childrenid, params.id);
  const hash = firstValue(params.hash, params.schash, params.extdata);

  return commentRequestConfig(params, {
    r: 'comments/getCommentWithLike',
    code: SONG_BARRAGE_CODE,
    childrenid: specialId,
    extdata: specialId ? undefined : hash,
    childrenname: firstValue(params.name, params.song_name, params.childrenname),
    mixsongid: firstValue(params.mixsongid, params.album_audio_id),
    p: firstValue(params.page, params.p, 1),
    pagesize: firstValue(params.pagesize, 20),
    ...getListAuthParams(params),
  });
};

const buildVideoBarrageListConfig = (params = {}) => {
  const videoId = firstValue(params.video_id, params.childrenid, params.id);
  const hash = firstValue(params.hash, params.mvhash, params.extdata);

  return commentRequestConfig(params, {
    r: 'comments/getCommentWithLike',
    code: VIDEO_BARRAGE_CODE,
    childrenid: videoId,
    extdata: videoId ? undefined : hash,
    childrenname: firstValue(params.name, params.video_name, params.childrenname),
    p: firstValue(params.page, params.p, 1),
    pagesize: firstValue(params.pagesize, 20),
    ...getListAuthParams(params),
  });
};

// 清洗图片评论条目：仅保留可公开展示的字段，限制最多 9 张
const normalizeCommentImages = (images) => {
  if (!Array.isArray(images)) return [];
  return images
    .slice(0, 9)
    .map((image) => {
      if (!image || typeof image !== 'object' || Array.isArray(image)) return null;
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
    .filter(Boolean);
};

const buildCommentSendConfig = (params = {}, code) => {
  const { clienttime, mid, token, userid, dfid, uuid } = getIdentity(params);
  // content 即使为空也必须保留字段（纯图片评论），images 始终带数组
  const contentData = {
    content: typeof params.content === 'string' ? params.content : '',
    ...compact({
      album_audio_id: firstValue(params.mixsongid, params.album_audio_id),
      title: params.title,
      extdata: params.content_extdata,
    }),
    images: normalizeCommentImages(params.images),
  };
  const data = JSON.stringify({ data: contentData });

  return commentRequestConfig(
    params,
    {
      r: 'commentsv3/add',
      code,
      childrenid: firstValue(params.special_id, params.childrenid, params.id),
      childrenname: firstValue(params.name, params.song_name, params.album_name, params.playlist_name, params.childrenname),
      kugouid: userid,
      ver: firstValue(params.ver, 6),
      clienttoken: token,
      appid,
      clientver,
      mid,
      clienttime,
      key: signParamsKey(`${clienttime}${mid}${data}`),
      uuid,
      dfid,
      source: params.source,
    },
    'POST',
    data
  );
};

const buildSongBarrageSendConfig = (params = {}) => buildCommentSendConfig(params, SONG_BARRAGE_CODE);

const buildCommentReplyConfig = (params = {}, code) => {
  const { clienttime, mid, token, userid, dfid, uuid } = getIdentity(params);
  const pid = firstValue(params.pid, 0);
  const isTopLevelReply = firstValue(params.is_t, params.isT, `${pid}` === '0' ? 1 : 0);
  const replyUserName = firstValue(params.reply_user_name, params.puser);
  const replyContent = firstValue(params.reply_content, params.pcontent);
  const content =
    replyUserName && replyContent && !`${params.content}`.includes('//@') ? `${params.content}//@${replyUserName}:${replyContent}` : params.content;

  return commentRequestConfig(
    params,
    {
      r: 'commentsv2/reply',
      code,
      childrenid: firstValue(params.special_id, params.childrenid, params.id),
      childrenname: firstValue(params.name, params.song_name, params.album_name, params.playlist_name, params.childrenname),
      kugouid: userid,
      ver: firstValue(params.ver, 6),
      clienttoken: token,
      appid,
      clientver,
      mid,
      clienttime,
      key: signParamsKey(`${clienttime}${mid}`),
      uuid,
      dfid,
      extdata: params.extdata,
      content,
      tid: params.tid,
      is_t: isTopLevelReply,
      pid,
      source: params.source,
    },
    'POST'
  );
};

// 按资源类型解析评论池 code，歌曲为默认
const resolveCommentCode = (params = {}) => {
  const explicitCode = firstValue(params.code);
  if (explicitCode) return `${explicitCode}`;

  const resourceType = `${firstValue(params.resource_type, params.resourceType, 'song')}`.toLowerCase();
  if (resourceType === 'album') return ALBUM_COMMENT_CODE;
  if (resourceType === 'playlist') return PLAYLIST_COMMENT_CODE;
  return SONG_COMMENT_CODE;
};

// 删除评论（commentsv2/delcomment，GET 无 body，key 算法与回复一致）
const buildCommentDelConfig = (params = {}, code) => {
  const { clienttime, mid, token, userid, dfid, uuid } = getIdentity(params);

  return commentRequestConfig(params, {
    r: 'commentsv2/delcomment',
    code,
    childrenid: firstValue(params.special_id, params.childrenid, params.id),
    cid: firstValue(params.cid, params.comment_id),
    tid: params.tid,
    kugouid: userid,
    ver: firstValue(params.ver, 6),
    clienttoken: token,
    appid,
    clientver,
    mid,
    clienttime,
    key: signParamsKey(`${clienttime}${mid}`),
    uuid,
    dfid,
  });
};

const buildVideoBarrageSendConfig = (params = {}) => {
  const { mid, token, userid } = getIdentity(params);

  return commentRequestConfig(params, {
    r: 'comments/addcomment',
    code: VIDEO_BARRAGE_CODE,
    childrenid: firstValue(params.video_id, params.childrenid, params.id),
    childrenname: firstValue(params.name, params.video_name, params.childrenname),
    ver: firstValue(params.ver, '1.02'),
    content: params.content,
    pid: params.pid,
    clientver,
    mid,
    clienttoken: token,
    kugouid: userid,
    appid,
  });
};

const extractResolvedResource = (response = {}) => {
  const body = response.body || {};
  const first = Array.isArray(body.list) ? body.list[0] || {} : {};

  return {
    id: firstValue(body.childrenid, first.special_child_id),
    name: firstValue(first.special_child_name, first.song_show_text),
  };
};

module.exports = {
  SONG_COMMENT_CODE,
  ALBUM_COMMENT_CODE,
  PLAYLIST_COMMENT_CODE,
  SONG_BARRAGE_CODE,
  VIDEO_BARRAGE_CODE,
  firstValue,
  badRequest,
  normalizeCommentImages,
  buildSongBarrageListConfig,
  buildVideoBarrageListConfig,
  buildCommentSendConfig,
  buildCommentReplyConfig,
  buildCommentDelConfig,
  resolveCommentCode,
  buildSongBarrageSendConfig,
  buildVideoBarrageSendConfig,
  extractResolvedResource,
};
