import { useLyricStore } from '@/stores/lyric';
import { usePlayerStore } from '@/stores/player';
import { logger } from '@/utils/logger';
import { isWallpaperSurface } from '@/utils/windowSurface';

/**
 * 刷新当前播放状态
 * 在插件刷新后调用，确保歌曲、歌词、封面等信息同步
 */
export const refreshCurrentPlaybackState = () => {
  try {
    // 壁纸窗口是只读镜像：歌词、播放状态都来自主窗口快照，插件刷新时不能在壁纸里
    // 再拉一次歌词——否则会在壁纸进程留下一份独立解析的 rawLyric，切到无歌词歌曲时
    // 歌词为空、静态兜底却拿旧的 rawLyric 当歌词显示出来。
    if (isWallpaperSurface()) return;

    const playerStore = usePlayerStore();
    const lyricStore = useLyricStore();

    // 如果没有正在播放的歌曲，无需刷新
    if (!playerStore.currentTrackId || !playerStore.currentTrackSnapshot) {
      return;
    }

    const track = playerStore.currentTrackSnapshot;
    const lyricHash = String(track.hash ?? track.id ?? '').trim();

    // 重新加载歌词，强制刷新以确保使用最新的插件解析器
    if (lyricHash) {
      void lyricStore.fetchLyrics(lyricHash, {
        force: true,
        track,
        duration: track.duration ? track.duration * 1000 : 0,
      });
    }

    // 注意：封面的刷新会通过 coverFallbackRevision 自动触发
    // 不需要额外处理
  } catch (error) {
    logger.warn('PluginRuntime', 'Refresh current playback state failed', error);
  }
};
