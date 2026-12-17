/**
 * 临时承载：复制自上游 KuGouMusicApi commit 7ab297c6a11dbcda1025b96a5e10c9b0a2e85ab5
 * （点赞排行接口）。上游 PR 合入后请删除本文件，迁移回上游 server/module/comment_rank_topliked.js。
 */
// 歌曲评论-点赞排行列表
const { buildCommentRankConfig } = require('./_comment_rank_common')

module.exports = (params, useAxios) => useAxios(buildCommentRankConfig(params, '/r/v1/rank/topliked'))
