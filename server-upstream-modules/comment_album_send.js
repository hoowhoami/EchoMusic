/**
 * 发送专辑评论（覆盖上游注释：临时支持纯图片评论，待上游支持后迁移）。
 */
const path = require('node:path');
const serverDir = process.env.ECHO_KUGOU_API_DIR || path.join(process.cwd(), 'server');
const commentAlbum = require(path.join(serverDir, 'module', 'comment_album'));
const {
  ALBUM_COMMENT_CODE,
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

  const albumId = firstValue(params.album_id, params.special_id, params.childrenid, params.id);
  if (!albumId) {
    return badRequest('id 不能为空');
  }

  let name = firstValue(params.name, params.album_name, params.childrenname);
  if (!name) {
    const lookupResponse = await commentAlbum({ ...params, id: albumId, page: 1, pagesize: 1 }, useAxios);
    name = extractResolvedResource(lookupResponse).name;
  }

  return useAxios(
    buildCommentSendConfig(
      {
        ...params,
        images,
        special_id: albumId,
        name,
      },
      ALBUM_COMMENT_CODE
    )
  );
};
