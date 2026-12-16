import request from '@/utils/request';

export interface DiscoveryCardParams {
  cardId: number;
  /** 3102/3103 等标签卡片指定标签 */
  tagid?: string;
  /** 3007 卡所需的来源歌曲标识 */
  sourceMixsong?: string;
  uInfo?: string;
  /** 3107 AI 免费听页码 */
  page?: number;
  pagesize?: number;
  /** 3103 选中风格的详情流：改走 single_card_recommend */
  detail?: boolean;
}

/**
 * 概念版发现页单卡片直连（对齐 Next ApiClient::discoveryCard / recommendationFeed）。
 * server 模块：discovery_card_single.js → /discovery/card/single
 */
export function getDiscoveryCard(params: DiscoveryCardParams) {
  const query: Record<string, string | number> = { card_id: params.cardId };
  if (params.tagid !== undefined) query.tagid = params.tagid;
  if (params.sourceMixsong !== undefined) query.source_mixsong = params.sourceMixsong;
  if (params.uInfo !== undefined) query.u_info = params.uInfo;
  if (params.page !== undefined) query.page = params.page;
  if (params.pagesize !== undefined) query.pagesize = params.pagesize;
  if (params.detail) query.detail = 'true';
  return request.get('/discovery/card/single', { params: query });
}

/** 发现页新歌速递分页（top_song newsong_publish，rank_id 对应 5 个分类 Tab）。 */
export function getNewSongCatalog(rankId = 0, page = 1, pagesize = 100) {
  return request.get('/top/song', {
    params: { rank_id: rankId, page, pagesize },
  });
}
