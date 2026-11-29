import type { Song } from '@/models/song';
import { usePlayerStore } from '@/stores/player';
import { seekToResumePoint } from '@/utils/deferredResume';

/** 与 SongList 的目标行高亮时长一致：高亮走完再续播，用户才看得到「就是这一首」。 */
export const RESUME_PLAY_DELAY_MS = 1800;

export interface DeferredResumePlayOptions {
  /** 这一页当前是不是激活 tab（路由缓存里旧页面仍会收到通知）。 */
  isActive: () => boolean;
  /** 组件已卸载。 */
  isDisposed: () => boolean;
  /** 路由真的还停在这一页（同路由不同 id 的旧实例要自己让开）。 */
  isCurrentRoute: () => boolean;
  /** 页面自己的起播动作（详情页都是双击列表行那一套）。 */
  playSong: (song: Song) => Promise<unknown> | void;
}

/**
 * 详情页共用的「延迟续播」：先等列表高亮走完，再按归属校验决定要不要把播放拉回这一首。
 * 三个详情页（专辑/歌单/歌手）原本各写一份，归位与取消的边界容易改漏，统一收在这里。
 */
export const useDeferredResumePlay = (options: DeferredResumePlayOptions) => {
  const playerStore = usePlayerStore();
  let timer: number | null = null;

  const clearResumePlayTimer = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const playFromResumePoint = async (song: Song, resumeAt: number) => {
    if (options.isDisposed() || !options.isActive() || !options.isCurrentRoute()) return;
    if (playerStore.currentTrackId !== String(song.id)) {
      await options.playSong(song);
      // 等音源挂上、拿到时长再跳，早一步会被加载完的时间回报覆盖回 0；
      // 等待期间被别的歌顶掉就直接放弃，别把人家正在放的歌跳走。
      await seekToResumePoint(
        playerStore,
        String(song.id),
        playerStore.playbackRequestSeq,
        resumeAt,
      );
      return;
    }
    if (!playerStore.isPlaying) void playerStore.togglePlay();
    await seekToResumePoint(playerStore, String(song.id), playerStore.playbackRequestSeq, resumeAt);
  };

  const scheduleResumePlay = (song: Song, resumeAt = 0) => {
    clearResumePlayTimer();
    timer = window.setTimeout(() => {
      timer = null;
      void playFromResumePoint(song, resumeAt);
    }, RESUME_PLAY_DELAY_MS);
  };

  return { clearResumePlayTimer, scheduleResumePlay };
};
