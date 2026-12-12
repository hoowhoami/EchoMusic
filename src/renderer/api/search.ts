import request from '@/utils/request';

export interface SearchOptions {
  /** 传 em 时上游会将命中关键词用 <em> 包裹返回，供界面按服务端标记高亮 */
  tag?: string;
  /** 专辑类搜索的内容类别：'1' 音乐专辑（默认），'2' 有声，'0' 两者混合。 */
  category?: string;
  /** 取消标记：abort 后 search() 立即以取消错误 reject，上层须按取消静默吞掉，不弹失败提示 */
  signal?: AbortSignal;
}

/** 与 axios CanceledError 同形的取消错误（code=ERR_CANCELED），供调用方统一识别主动取消。 */
const createCancelledError = () => {
  const error = new Error('canceled') as Error & { code?: string };
  error.name = 'CanceledError';
  error.code = 'ERR_CANCELED';
  return error;
};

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
  // 当前请求层（request.get → IPC api:request）不支持中途取消，signal 只作渲染层取消标记：
  // abort 后让返回的 promise 立即以取消错误 reject，迟到响应不再进入渲染层处理；
  // 主进程里的底层请求可能仍会跑完，由调用方的 token/disposed 守卫兜底丢弃。
  const { signal } = resolved;
  const requestPromise = request.get('/search', {
    params: {
      keywords,
      type,
      page,
      pagesize,
      ...(resolved.tag ? { tag: resolved.tag } : {}),
      ...(resolved.category ? { category: resolved.category } : {}),
    },
  });
  if (!signal) return requestPromise;
  return new Promise<any>((resolve, reject) => {
    const onAbort = () => reject(createCancelledError());
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    // 无论取消与否都要挂上结果回调：避免底层 promise 独自 reject 变成未处理拒绝。
    requestPromise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (reason: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(reason);
      },
    );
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
