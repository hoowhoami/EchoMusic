import { uploadYouthPlayHistory } from '@/api/user';
import type { Song } from '@/models/song';
import { useUserStore } from '@/stores/user';
import { captureUserSession } from '@/utils/userSession';
import logger from '@/utils/logger';
import type { PlayerState } from './state';
import { resolveTrackMxid, summarizeSong } from './utils';

export const createHistoryManager = (state: PlayerState) => {
  /** 每次新起播（换歌/切源/重新点播）重置本次起播的上传标记 */
  const resetHistoryUploadState = (track?: Song | null) => {
    state.historyUploadCommitted = false;
    state.historyUploadTrackId = track ? String(track.id) : null;
  };

  /**
   * 歌曲实际起播后立即上报一次概念版云端听歌历史（与收听时长上报独立）。
   * - 只对登录账号下的曲库音源生效；
   * - 同一次起播内暂停/恢复、音质切换等重复确认不会重复上传；
   * - 提交前即置已提交标记：网络结果不确定时也绝不自动重放。
   */
  const observeCloudHistory = () => {
    const target = state.currentTrackSnapshot;
    if (!target || !state.currentTrackId) return;
    if (state.currentResolvedSourceKind !== 'catalog') return;
    // 双重保险：只有引擎确实处于 playing 且不在加载途中才允许上报
    if (
      state.enginePlayback?.status !== 'playing' ||
      state.playbackIntent?.phase === 'loading' ||
      state.awaitingTrackLoad
    ) {
      return;
    }
    const activeTrackId = String(state.currentTrackId);
    if (String(target.id) !== activeTrackId) return;
    if (state.historyUploadCommitted && state.historyUploadTrackId === activeTrackId) return;
    const mxid = resolveTrackMxid(target);
    if (!mxid) return;
    const userStore = useUserStore();
    if (!userStore.isLoggedIn) return;
    const userid = Number(userStore.info?.userid ?? userStore.info?.userId ?? 0);
    if (!Number.isFinite(userid) || userid <= 0 || !userStore.info?.token) return;

    // 先提交再发请求：失败结果不确定，本次起播不再重复上传
    state.historyUploadCommitted = true;
    state.historyUploadTrackId = activeTrackId;
    const ownsSession = captureUserSession(userStore);
    const playedAt = Math.floor(Date.now() / 1000);
    void uploadYouthPlayHistory(mxid, playedAt)
      .then((res) => {
        const accepted =
          Boolean(res) &&
          typeof res === 'object' &&
          Number((res as { status?: unknown }).status) === 1;
        if (accepted && ownsSession()) {
          logger.info('PlayerHistory', 'Cloud play history uploaded', {
            track: summarizeSong(target),
            mxid,
            playedAt,
          });
        }
      })
      .catch((error) => {
        logger.warn(
          'PlayerHistory',
          'Cloud play history upload failed; no automatic replay',
          error,
        );
      });
  };

  return {
    resetHistoryUploadState,
    observeCloudHistory,
  };
};
