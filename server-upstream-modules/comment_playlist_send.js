/**
 * 发送歌单评论（覆盖上游注释：临时支持纯图片评论，待上游支持后迁移）。
 */
const path = require('node:path');
const serverDir = process.env.ECHO_KUGOU_API_DIR || path.join(process.cwd(), 'server');
const commentPlaylist = require(path.join(serverDir, 'module', 'comment_playlist'));
const {
  PLAYLIST_COMMENT_CODE,
  firstValue,
  badRequest,
  normalizeCommentImages,
  buildCommentSendConfig,
  extractResolvedResource,
} = require('./_comment');

module.exports = async (params, useAxios) => {
  const images = normalizeCommentImages(params.images);
  if (!`${params.content || ''}`.trim() && images.length === 0) {
    return badRequest('content 不能为空');
  }

  const playlistId = firstValue(params.playlist_id, params.special_id, params.childrenid, params.id);
  if (!playlistId) {
    return badRequest('id 不能为空');
  }

  let name = firstValue(params.name, params.playlist_name, params.childrenname);
  if (!name) {
    const lookupResponse = await commentPlaylist({ ...params, id: playlistId, page: 1, pagesize: 1 }, useAxios);
    name = extractResolvedResource(lookupResponse).name;
  }

  return useAxios(
    buildCommentSendConfig(
      {
        ...params,
        images,
        special_id: playlistId,
        name,
      },
      PLAYLIST_COMMENT_CODE
    )
  );
};
