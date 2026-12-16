/**
 * 发现页单卡片推荐（按卡片 ID 直连对应子接口）——覆盖上游 module/discovery_card_single.js。
 *
 * 相对上游的差异（对齐 EchoMusicNext 发现页推荐卡片口径）：
 *   - 新增 `detail=true` 选项：card 3103（曲风盲盒）的选中风格详情流改走
 *     POST /youth/v1/song/single_card_recommend（带 card_id=3103、tagid、pagesize），
 *     卡片预览仍走 tag_card_recommend；
 *   - card 3107（概念免费听）请求体按 Next 口径：pagesize 默认 30、source=2，
 *     并携带 userid 与 apiver=2；
 *   - 其余卡片与参数继续委托上游 util/discovery_cards 构造子请求。
 *
 * 上游 server 子模块保持原样，本文件通过 server-upstream-modules 同名路由覆盖加载。
 * 上游依赖经 ECHO_KUGOU_API_DIR 解析（独立脚本/单测时回落到工作目录下的 server）。
 */
const path = require('node:path');
const { createRequire } = require('node:module');

const serverDir = process.env.ECHO_KUGOU_API_DIR || path.join(process.cwd(), 'server');
const serverRequire = createRequire(path.join(serverDir, 'package.json'));
const { discoveryCards, signatureConceptAndroidParams } = require(path.join(serverDir, 'util'));

const {
  CONCEPT_CLIENTVER,
  CARD_MODULES,
  CARD_PAGE_SIZE,
  buildCardSubRequest,
  splitSubUrl,
  commonSubQuery,
  toQueryString,
} = discoveryCards;

const GATEWAY = 'https://gateway.kugou.com';

/** 构造与 buildCardSubRequest 相同形状的子请求描述（独立签名）。 */
const buildSubRequest = (routePath, query, body, moduleName) => {
  const signature = signatureConceptAndroidParams(query, body);
  const url = `${GATEWAY}${routePath}?${toQueryString({ ...query, signature })}`;
  return { url, body, method: 'POST', headers: '', module: moduleName };
};

module.exports = (params, useAxios) => {
  const cardId = parseInt(params?.card_id, 10);
  if (!CARD_MODULES[cardId]) {
    return Promise.reject({
      status: 502,
      body: {
        status: 0,
        error_code: 1,
        error: `card_id 无效：${params?.card_id}（支持 3001/3004/3005/3006/3007/3014/3032/3101-3107）`,
      },
    });
  }

  const clienttime = Math.floor(Date.now() / 1000);

  const cred = {
    dfid: params?.cookie?.dfid || '-',
    mid: params?.cookie?.KUGOU_API_MID || params?.cookie?.mid || '',
    token: params?.cookie?.token || '',
    userid: params?.cookie?.userid || 0,
  };

  // IPC query 参数为字符串，布尔值需按字面量兼容解析
  const detailRaw = params?.detail;
  const detail = detailRaw === true || detailRaw === 1 || detailRaw === '1' || detailRaw === 'true';

  let sub;
  if (cardId === 3103 && detail) {
    // 选中风格详情流：single_card_recommend（带 card_id=3103），与 Next detail 口径一致
    const query = {
      ...commonSubQuery(cred, clienttime),
      ver: 'v2',
      module_id: '1',
      card_id: '3103',
      pagesize: String(params?.pagesize || CARD_PAGE_SIZE[3103] || 30),
    };
    const body = JSON.stringify({
      source_mixsong: params?.source_mixsong || '',
      tagid: params?.tagid || '',
      u_info: params?.u_info || '',
    });
    sub = buildSubRequest('/youth/v1/song/single_card_recommend', query, body, CARD_MODULES[3103]);
  } else if (cardId === 3107) {
    // 概念免费听：Next 卡片请求使用 source=2、pagesize 默认 30，并携带 userid/apiver
    const query = { ...commonSubQuery(cred, clienttime) };
    const body = JSON.stringify({
      page: Math.max(1, Number(params?.page) || 1),
      pagesize: Math.max(1, Number(params?.pagesize) || 30),
      source: 2,
      userid: Number(cred.userid || 0),
      apiver: 2,
    });
    sub = buildSubRequest('/concepts/v1/ai/recommend_song', query, body, CARD_MODULES[3107]);
  } else {
    sub = buildCardSubRequest(cardId, {
      cred,
      clienttime,
      source_mixsong: params?.source_mixsong || '',
      tagid: params?.tagid || '',
      u_info: params?.u_info || '',
      pagesize: params?.pagesize,
      page: params?.page,
      bi_index: params?.bi_index != null ? String(params.bi_index) : undefined,
      label: params?.label || '',
      album_playlist: params?.album_playlist,
    });
  }

  // 子请求 URL 自带完整 query 与 signature；顶层直连时沿用同一签名
  const { path: routePath, params: topParams } = splitSubUrl(sub);

  return useAxios({
    url: routePath,
    method: sub.method,
    data: sub.body || undefined,
    params: topParams,
    clearDefaultParams: true, // query/签名已按子请求构造完成
    cookie: params?.cookie || {},
    headers: {
      'User-Agent': `Android16-1070-${CONCEPT_CLIENTVER}-130-0-DiscoveryCard-wifi`,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
};
