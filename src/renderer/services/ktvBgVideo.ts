import { getKtvBgVideo } from '@/api/music';
import { mapKtvBgVideo, type KtvBgVideoResource } from '@/utils/ktvBgVideo';

const CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_SIZE = 32;

const cache = new Map<string, { expires: number; value: KtvBgVideoResource | null }>();
const pending = new Map<string, Promise<KtvBgVideoResource | null>>();

/**
 * 加载 KTV 背景视频地址：带短时缓存与并发去重。
 * 签名地址会过期，缓存只保留 5 分钟；失败不缓存，下次切回该曲目可重试。
 */
export function loadKtvBgVideo(
  albumAudioId: string,
  quality = 2,
): Promise<KtvBgVideoResource | null> {
  const id = String(albumAudioId ?? '').trim();
  if (!id) return Promise.resolve(null);
  const normalizedQuality = Math.min(4, Math.max(1, Math.round(Number(quality) || 2)));
  const key = `${id}:${normalizedQuality}`;
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) {
    cache.delete(key);
    cache.set(key, cached);
    return Promise.resolve(cached.value);
  }
  cache.delete(key);
  const existing = pending.get(key);
  if (existing) return existing;

  const request = getKtvBgVideo(id, normalizedQuality)
    .then((payload) => {
      const value = mapKtvBgVideo(payload, id);
      cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
      while (cache.size > MAX_CACHE_SIZE) {
        cache.delete(cache.keys().next().value!);
      }
      return value;
    })
    .catch(() => null)
    .finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

/** 测试用：清空缓存与在途请求。 */
export function resetKtvBgVideoCache() {
  cache.clear();
  pending.clear();
}
