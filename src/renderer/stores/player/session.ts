import {
  PLAYER_SESSION_KEYS,
  matchesPlayerSession,
  type PlayerRuntimeSession,
  type PlayerSessionRestore,
} from '../../../shared/playerSession';
import type { PlayerState } from './state';
import { setEnginePlaybackStatus, setPlaybackIntentPlayback } from './stateMachine';

export const capturePlayerSession = (
  state: PlayerState,
  queue: PlayerRuntimeSession['queue'],
): PlayerRuntimeSession => ({
  player: Object.fromEntries(
    PLAYER_SESSION_KEYS.map((key) => [key, state[key]]),
  ) as PlayerRuntimeSession['player'],
  queue,
});

export const restorePlayerSession = (
  state: PlayerState,
  restore: PlayerSessionRestore,
): boolean => {
  if (!matchesPlayerSession(restore.session, restore.transport)) return false;
  Object.assign(state, restore.session.player);
  // 旧桥接快照没有分轨状态时不能沿用渲染层上一首的标记。
  state.stemMixStream = restore.session.player.stemMixStream ?? null;
  // 旧会话没有域名亲和性上下文时清空，不能继承上一首或旧网络。
  state.currentDomainAffinity = restore.session.player.currentDomainAffinity ?? null;
  // 旧快照缺失加载代次时归零，不能沿用恢复前曲目的计数。
  state.domainAffinityAttemptSeq = restore.session.player.domainAffinityAttemptSeq ?? 0;
  state.currentTime = Math.max(0, restore.transport.timePos);
  state.currentTimeUpdatedAt = Date.now();
  state.duration = restore.transport.duration;
  if (restore.transport.speed && restore.transport.speed > 0)
    state.playbackRate = restore.transport.speed;
  state.awaitingTrackLoad = false;
  state.supersededNativeTrackSeq = null;
  setPlaybackIntentPlayback(state, restore.transport.playing);
  setEnginePlaybackStatus(state, restore.transport.playing ? 'playing' : 'paused');
  return true;
};
