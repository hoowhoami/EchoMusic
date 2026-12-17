/**
 * 临时承载：复制自上游 KuGouMusicApi commit 7ab297c6a11dbcda1025b96a5e10c9b0a2e85ab5
 * （新版评论主列表接口）。上游 PR 合入后请删除本文件，迁移回上游 server/module/comment_music_main.js。
 */
// 歌曲评论-新版评论主列表（commentmain）
const firstValue = (...values) => values.find((value) => value !== undefined && value !== null && `${value}` !== '')

// 过滤空值，避免 undefined / 空串参与签名
const compact = (object) =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined && value !== null && (typeof value !== 'string' || value !== ''))
  )

module.exports = (params = {}, useAxios) => {
  const cookie = params?.cookie || {}
  // 抓包中 extdata 为歌曲 hash
  const hash = firstValue(params.extdata, params.hash, params.schash)

  const paramsMap = compact({
    code: params.code,
    mixsongid: firstValue(params.mixsongid, params.album_audio_id),
    tag: firstValue(params.tag, 5),
    p: firstValue(params.page, params.p, 1),
    pagesize: firstValue(params.pagesize, 20),
    ver: firstValue(params.ver, 10),
    // 以下为酷狗 20829 客户端的评论列表默认开关，均可通过同名参数覆盖
    reply_version: firstValue(params.reply_version, 3),
    hidden_cmt: firstValue(params.hidden_cmt, 1),
    ret_images: firstValue(params.ret_images, 1),
    ret_relativity_label: firstValue(params.ret_relativity_label, 1),
    ret_cmt_card_media_info: firstValue(params.ret_cmt_card_media_info, 1),
    show_star_cmts: firstValue(params.show_star_cmts, 1),
    show_diversion: firstValue(params.show_diversion, 1),
    empty_local_cache: firstValue(params.empty_local_cache, 1),
    page_source: firstValue(params.page_source, 1),
    area_code: firstValue(params.area_code, 1),
    config_version: firstValue(params.config_version, 1),
    is_show_hot_word: firstValue(params.is_show_hot_word, params.show_hotword_list, 1),
    show_classify: firstValue(params.show_classify, 1),
    show_subject: firstValue(params.show_subject, 1),
    gitversion: firstValue(params.gitversion, 'd7fd3be'),
    fakem: firstValue(params.fakem, '47f1cb11c3d74985969f48b7100013916b04'),
    extdata: hash,
    clienttoken: firstValue(params.clienttoken, cookie.token, params.token),
    kugouid: firstValue(params.kugouid, cookie.userid, params.userid),
  })

  return useAxios({
    url: '/commentmain/v1/cmtlist',
    encryptType: 'android',
    method: 'GET',
    params: paramsMap,
    cookie,
  })
}
