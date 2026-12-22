import { isRecord } from '../../shared/object';

export interface AlbumAudiosData {
  albumRaw: Record<string, unknown>;
  songs: unknown[];
  total: number;
}

/**
 * 解析新版聚合接口 /album/audios 的响应。
 * 新版返回 data.album_info + data.song_data.song_list / total；
 * 结构不完整（例如旧服务、有声专辑等不支持的数据）时返回 null，由调用方回退旧接口。
 */
export const parseAlbumAudiosResponse = (payload: unknown): AlbumAudiosData | null => {
  if (!isRecord(payload)) return null;
  if ('status' in payload && Number(payload.status) !== 1) return null;
  const data = isRecord(payload.data) ? payload.data : null;
  if (!data) return null;
  const albumInfo = isRecord(data.album_info) ? data.album_info : null;
  const songData = isRecord(data.song_data) ? data.song_data : null;
  const songs = Array.isArray(songData?.song_list) ? songData.song_list : null;
  if (!albumInfo || !songs) return null;
  if (albumInfo.album_id == null && !albumInfo.album_name) return null;

  const totalRaw = Number(songData?.total);
  const total = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : 0;
  const hasDeclaredSongCount = albumInfo.song_count != null || albumInfo.songcount != null;

  return {
    albumRaw: {
      ...albumInfo,
      ...(!hasDeclaredSongCount && Number.isFinite(totalRaw) && totalRaw >= 0
        ? { song_count: totalRaw }
        : {}),
    },
    songs,
    total,
  };
};

/**
 * 按新版聚合接口返回的 total 判断是否还有下一页；
 * total 缺失（0）时沿用旧接口按本页数量判断的口径。
 */
export const hasMoreAlbumAudios = (
  page: number,
  pageSize: number,
  itemCount: number,
  total: number,
): boolean => {
  if (total > 0) return itemCount > 0 && page * pageSize < total;
  return itemCount >= pageSize;
};
