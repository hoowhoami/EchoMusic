/**
 * 新歌速递（5 个分类 Tab）——覆盖上游 module/top_song.js。
 *
 * 相对上游的差异（对齐 EchoMusicNext 新歌速递卡片口径）：
 *   - 新增 `rank_id` 直接指定分类（发现页新歌速递卡片按 rank_id 分页），
 *     优先级：tab > rank_id > 旧参数 type；其余请求体与上游一致。
 *
 * 上游实现保持原样，本文件通过 server-upstream-modules 同名路由覆盖加载。
 *
 * Tab ↔ rank_id：
 *   全部 = 0，华语 = 21608，欧美 = 28，韩国 = 24045，日本 = 24047
 *
 * @param {Object} params
 * @param {'all'|'chinese'|'eu'|'korea'|'japan'|'全部'|'华语'|'欧美'|'韩国'|'日本'} [params.tab] - 分类 Tab，默认 all
 * @param {number|string} [params.rank_id] - 直接指定 rank_id（发现页新歌速递卡片）
 * @param {number|string} [params.type] - 直接指定 rank_id（兼容旧参数）
 * @param {number} [params.page] - 页码，默认 1
 * @param {number} [params.pagesize] - 每页条数，默认 100
 * @param {string} [params.area_code] - 地区码，默认 '1'
 * @param {number|string} [params.userid] - 用户 ID，默认取 cookie.userid
 * @param {Object} [params.cookie] - 登录态
 */

const TAB_RANK_ID = {
  all: 0,
  全部: 0,
  chinese: 21608,
  华语: 21608,
  eu: 28,
  欧美: 28,
  korea: 24045,
  韩国: 24045,
  japan: 24047,
  日本: 24047,
};

module.exports = (params, useAxios) => {
  // Tab 优先；其次 rank_id（发现页新歌速递卡片）与旧参数 type；默认「全部」（rank_id=0）
  const tab = params?.tab;
  const tabRankId = typeof tab === 'string' && Object.prototype.hasOwnProperty.call(TAB_RANK_ID, tab) ? TAB_RANK_ID[tab] : undefined;
  const rawRankId = params?.rank_id;
  const directRankId = rawRankId === undefined || rawRankId === null || rawRankId === '' ? undefined : Number(rawRankId);
  const rawType = params?.type;
  const typeRankId = rawType === undefined || rawType === null || rawType === '' ? undefined : Number(rawType);
  const rank_id =
    tabRankId ??
    (Number.isFinite(directRankId) ? directRankId : Number.isFinite(typeRankId) ? typeRankId : 0);

  const rawUserId = params?.userid ?? params?.cookie?.userid;
  const user_id = rawUserId === undefined || rawUserId === null || rawUserId === '' ? 0 : rawUserId;

  const dataMap = {
    show_video: 1,
    filter_original_remarks: 1,
    user_id,
    page: Math.max(1, Number(params?.page) || 1),
    pagesize: Math.max(1, Number(params?.pagesize) || 100),
    rank_id,
    area_code: params?.area_code || '1',
  };

  return useAxios({
    url: '/musicadservice/container/v1/newsong_publish',
    encryptType: 'android',
    method: 'POST',
    data: dataMap,
    cookie: params?.cookie || {},
  });
};
