import { getAlbumAudios, getAlbumDynamicCover } from '@/api/album';
import { parseAlbumAudiosResponse } from '@/utils/albumAudios';
import { createAlbumDynamicCoverLoader } from '@/utils/albumDynamicCover';

export const loadAlbumDynamicCover = createAlbumDynamicCoverLoader(
  async ({ albumAudioId, albumId }) => {
    if (albumId) {
      try {
        // 新版聚合接口已包含 album_info.dycover，优先用它替代旧 /album/dycover 请求
        // 动态封面是可选资源，验证失败时静默回退，不能打断播放或弹出验证窗口。
        const res = await getAlbumAudios(albumId, 1, 1, { skipKugouVerification: true });
        const parsed = parseAlbumAudiosResponse(res);
        if (parsed) {
          return {
            status: 1,
            data: parsed.albumRaw.dycover
              ? [{ base: { album_id: albumId }, dycover: parsed.albumRaw.dycover }]
              : [],
          };
        }
      } catch {
        // 新版接口不可用时继续回退旧动态封面接口
      }
    }
    // 缺少专辑 ID（无法调用新版接口）或新版不支持的专辑继续使用旧接口
    return getAlbumDynamicCover(albumAudioId, albumId);
  },
);
