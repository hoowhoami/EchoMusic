import request from '@/utils/request';

export interface SearchOptions {
  /** 传 em 时上游会将命中关键词用 <em> 包裹返回，供界面按服务端标记高亮 */
  tag?: string;
  /** 专辑类搜索的内容类别：'1' 音乐专辑（默认），'2' 有声，'0' 两者混合。 */
  category?: string;
}

/**
 * 搜索
 * @param options 服务端标记与内容类别；旧调用仍可直接传 category 字符串
 */
export function search(
  keywords: string,
  type = 'song',
  page = 1,
  pagesize = 30,
  options?: SearchOptions | string,
) {
  const resolved: SearchOptions =
    typeof options === 'string' ? { category: options } : (options ?? {});
  return request.get('/search', {
    params: {
      keywords,
      type,
      page,
      pagesize,
      ...(resolved.tag ? { tag: resolved.tag } : {}),
      ...(resolved.category ? { category: resolved.category } : {}),
    },
  });
}

/**
 * 获取搜索热词
 */
export function getSearchHot() {
  return request.get('/search/hot');
}

/**
 * 获取默认搜索词
 */
export function getSearchDefault() {
  return request.get('/search/default');
}

/**
 * 获取搜索建议
 */
export function getSearchSuggest(keywords: string) {
  return request.get('/search/suggest', {
    params: { keywords },
  });
}
