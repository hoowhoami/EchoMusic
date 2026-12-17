/**
 * 临时承载：复制自上游 KuGouMusicApi commit 7ab297c6a11dbcda1025b96a5e10c9b0a2e85ab5
 * （评论排行公共请求配置）。上游 PR 合入后请删除本文件，迁移回上游 server/module/_comment_rank_common.js。
 */
// 评论排行（点赞排行 / 最新评论）公共请求配置
const COMMENT_RANK_HOST = 'http://m.comment.service.kugou.com'

const firstValue = (...values) => values.find((value) => value !== undefined && value !== null && `${value}` !== '')

// 过滤空值，避免 undefined / 空串参与签名
const compact = (object) =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined && value !== null && (typeof value !== 'string' || value !== ''))
  )

// 构建 /r/v1/rank/* 请求配置
const buildCommentRankConfig = (params = {}, url) => {
  const cookie = params?.cookie || {}
  // 抓包中 extdata 与 schash 均为歌曲 hash
  const hash = firstValue(params.extdata, params.schash, params.hash)

  const paramsMap = compact({
    ver: firstValue(params.ver, 10),
    code: params.code,
    mixsongid: firstValue(params.mixsongid, params.album_audio_id),
    extdata: hash,
    schash: hash,
    p: firstValue(params.page, params.p, 1),
    pagesize: firstValue(params.pagesize, 20),
    ret_relativity_label: firstValue(params.ret_relativity_label, 1),
    ret_images: firstValue(params.ret_images, 1),
    hidden_cmt: firstValue(params.hidden_cmt, 1),
    reply_version: firstValue(params.reply_version, 3),
    clienttoken: firstValue(params.clienttoken, cookie.token, params.token),
    kugouid: firstValue(params.kugouid, cookie.userid, params.userid),
  })

  return {
    baseURL: COMMENT_RANK_HOST,
    url,
    method: 'GET',
    encryptType: 'android',
    params: paramsMap,
    cookie,
  }
}

module.exports = {
  COMMENT_RANK_HOST,
  buildCommentRankConfig,
}
