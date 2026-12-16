import { usePlaylistStore, type SetPlaybackQueueOptions } from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { useToastStore } from '@/stores/toast';
import { isPlayableSong } from '@/utils/song';
import { playSongInContext, replaceQueueAndPlay } from '@/utils/playback';
import type { Song } from '@/models/song';

/** 推荐卡片里歌曲的通用播放/收藏动作（对齐 Next SongCatalogActions 的常用命令）。 */
export function useRecommendationPlayback() {
  const playlistStore = usePlaylistStore();
  const playerStore = usePlayerStore();
  const settingStore = useSettingStore();
  const toastStore = useToastStore();

  const isFavorite = (song: Song) => playlistStore.isFavoriteSong(song);
  const isCurrent = (song: Song) =>
    String(playerStore.currentTrackId ?? '') === String(song.id ?? '');

  const playSong = async (
    song: Song,
    contextSongs: Song[],
    queueOptions: SetPlaybackQueueOptions,
  ): Promise<boolean> => {
    if (!isPlayableSong(song)) {
      toastStore.unavailable('当前歌曲');
      return false;
    }
    try {
      const context = contextSongs.slice();
      const played =
        settingStore.playbackQueueMode === 'context'
          ? await replaceQueueAndPlay(playlistStore, playerStore, context, 0, song, queueOptions)
          : await playSongInContext(playlistStore, playerStore, song, context, 0, queueOptions);
      if (!played) toastStore.unavailable('当前歌曲');
      return played;
    } catch {
      toastStore.actionFailed('播放');
      return false;
    }
  };

  const playOrToggle = async (
    song: Song,
    contextSongs: Song[],
    queueOptions: SetPlaybackQueueOptions,
  ): Promise<void> => {
    if (isCurrent(song)) {
      await playerStore.togglePlay();
      return;
    }
    await playSong(song, contextSongs, queueOptions);
  };

  const toggleFavorite = async (song: Song): Promise<void> => {
    try {
      if (isFavorite(song)) await playlistStore.removeFavoriteSong(song);
      else await playlistStore.addToFavorites(song);
    } catch {
      toastStore.actionFailed('操作');
    }
  };

  return {
    playlistStore,
    playerStore,
    toastStore,
    isFavorite,
    isCurrent,
    playSong,
    playOrToggle,
    toggleFavorite,
  };
}
