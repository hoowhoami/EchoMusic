import { effectScope, watch } from 'vue';
import { getArtistAudioEffects, type CommunityAudioEffect } from '@/api/audioEffect';
import { logger } from '@/utils/logger';
import {
  artistIdentityKey,
  buildTrackArtistSignature,
  classifyArtistAutoSwitchPlayback,
  createTrackArtistContext,
  normalizeArtistId,
  rankArtistEffectsForTrack,
  trackContextMatchesArtistIdentity,
} from '../../shared/artistAudioEffect';
import type { SpatialAudioEffectEntry } from '../../shared/audio';

/**
 * 歌手音效自动切换常驻控制器：
 * 只操作内存态 artistAutoEffectOverrideId，底层用户音效选择保持不动，清覆盖即恢复原音效/预设。
 */

export interface ArtistAutoSwitchSettingsLike {
  artistEffectAutoSwitchEnabled: boolean;
  artistAutoEffectOverrideId: string | null;
  artistAutoEffectManualRevision: number;
  artistAutoEffectCooldownIds: string[];
  impulseResponseFiles: SpatialAudioEffectEntry[];
  setArtistAutoEffectOverride: (id: string | null) => void;
  clearArtistAutoEffectCooldown: () => void;
  updateImpulseResponseArtistMetadata: (
    updates: Array<{ id: string; artistId?: string; artistName?: string }>,
  ) => void;
}

export interface ArtistAutoSwitchPlayerLike {
  currentTrackId: string | null;
  currentTrackSnapshot: Parameters<typeof rankArtistEffectsForTrack>[0];
  playbackEnded: boolean;
  enginePlayback?: { status?: string };
  playbackIntent?: { phase?: string };
  awaitingTrackLoad?: boolean;
  getSpatialAudioEffectSupport: (file: SpatialAudioEffectEntry) => {
    status: 'supported' | 'checking' | 'unsupported';
  };
  whenSpatialAudioReady?: () => Promise<void>;
}

export interface ArtistEffectAutoSwitchOptions {
  settings: ArtistAutoSwitchSettingsLike;
  player: ArtistAutoSwitchPlayerLike;
  fetchArtistEffects?: (page: number, pageSize: number) => Promise<CommunityAudioEffectPageLike>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  eofDebounceMs?: number;
}

interface CommunityAudioEffectPageLike {
  items: CommunityAudioEffect[];
  total: number;
  page: number;
  pageSize: number;
}

const COMMUNITY_MODEL_ID_PATTERN = /^community-effect-(\d+)$/;
const BACKFILL_PAGE_SIZE = 20;
const BACKFILL_MAX_PAGES = 10;

/** 回填旧版已下载歌手音效缺失的歌手元数据；由控制器启动时调用一次。 */
export const backfillArtistEffectMetadata = async (
  settings: ArtistAutoSwitchSettingsLike,
  fetchArtistEffects: (page: number, pageSize: number) => Promise<CommunityAudioEffectPageLike>,
  waitReady?: () => Promise<void>,
  isDisposed: () => boolean = () => false,
): Promise<void> => {
  if (waitReady) await waitReady();
  if (isDisposed()) return;

  const missingModelIds = new Set<string>();
  for (const file of settings.impulseResponseFiles) {
    if (file.source !== 'artist' || (file.artistId && file.artistName)) continue;
    const modelId = COMMUNITY_MODEL_ID_PATTERN.exec(file.id)?.[1];
    if (modelId) missingModelIds.add(modelId);
  }
  if (!missingModelIds.size) return;

  const byModelId = new Map<string, CommunityAudioEffect>();
  for (let page = 1; page <= BACKFILL_MAX_PAGES; page += 1) {
    const result = await fetchArtistEffects(page, BACKFILL_PAGE_SIZE);
    if (isDisposed()) return;
    for (const item of result.items) {
      byModelId.set(String(item.id), item);
    }
    const allFound = [...missingModelIds].every((id) => byModelId.has(id));
    if (allFound || result.items.length === 0 || result.page * result.pageSize >= result.total) {
      break;
    }
  }
  if (isDisposed()) return;

  const updates: Array<{ id: string; artistId?: string; artistName?: string }> = [];
  for (const file of settings.impulseResponseFiles) {
    if (file.source !== 'artist' || (file.artistId && file.artistName)) continue;
    const modelId = COMMUNITY_MODEL_ID_PATTERN.exec(file.id)?.[1];
    const online = modelId ? byModelId.get(modelId) : undefined;
    if (!online) continue;
    const artistId = normalizeArtistId(online.artistId);
    const artistName = online.artistName?.trim() || '';
    if (artistId || artistName) {
      updates.push({
        id: file.id,
        artistId: artistId || undefined,
        artistName: artistName || undefined,
      });
    }
  }
  if (updates.length && !isDisposed()) settings.updateImpulseResponseArtistMetadata(updates);
};

export const createArtistEffectAutoSwitchController = (
  options: ArtistEffectAutoSwitchOptions,
): (() => void) => {
  const {
    settings,
    player,
    fetchArtistEffects = getArtistAudioEffects,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    eofDebounceMs = 500,
  } = options;

  const scope = effectScope();
  let disposed = false;
  let suppressedArtist: { id: string; normName: string } | null = null;
  let lastCooldownArtistKey: string | null = null;
  let eofTimer: unknown = null;

  const clearEofTimer = () => {
    if (eofTimer !== null) {
      clearTimer(eofTimer);
      eofTimer = null;
    }
  };

  const resetTransientGuards = () => {
    suppressedArtist = null;
    lastCooldownArtistKey = null;
    settings.clearArtistAutoEffectCooldown();
  };

  const getCandidates = () => {
    const track = player.currentTrackSnapshot;
    return track ? rankArtistEffectsForTrack(track, settings.impulseResponseFiles) : [];
  };

  const evaluate = (allowEofStopConfirm = false) => {
    if (disposed) return;
    if (!settings.artistEffectAutoSwitchEnabled) {
      clearEofTimer();
      resetTransientGuards();
      if (settings.artistAutoEffectOverrideId !== null) {
        settings.setArtistAutoEffectOverride(null);
      }
      return;
    }

    // 曲目 id 已写入但快照尚未挂上时保持现状，避免瞬时引用窗口误清音效。
    if (player.currentTrackId != null && !player.currentTrackSnapshot) return;

    const phase = classifyArtistAutoSwitchPlayback({
      hasTrack: player.currentTrackId != null,
      playbackEnded: Boolean(player.playbackEnded),
      engineStatus: player.enginePlayback?.status,
      intentPhase: player.playbackIntent?.phase,
      awaitingTrackLoad: Boolean(player.awaitingTrackLoad),
    });

    if (phase === 'eof-pending' && !allowEofStopConfirm) {
      if (eofTimer === null) {
        eofTimer = setTimer(() => {
          eofTimer = null;
          evaluate(true);
        }, eofDebounceMs);
      }
      return;
    }
    clearEofTimer();

    if (phase === 'no-track' || phase === 'ended-steady' || phase === 'eof-pending') {
      resetTransientGuards();
      if (settings.artistAutoEffectOverrideId !== null) {
        settings.setArtistAutoEffectOverride(null);
      }
      return;
    }

    // 以下仅为 active / advancing：播放会话仍在（含普通暂停）。
    // 歌手上下文在一次评估内只提取一次，候选排序、整名签名与抑制释放共用同一份结果。
    const track = player.currentTrackSnapshot;
    const artistContext = createTrackArtistContext(track);
    const candidates = rankArtistEffectsForTrack(
      track,
      settings.impulseResponseFiles,
      artistContext,
    );

    if (suppressedArtist && !trackContextMatchesArtistIdentity(artistContext, suppressedArtist)) {
      suppressedArtist = null;
    }

    const nextCooldownKey = candidates[0]
      ? artistIdentityKey({
          id: candidates[0].trackArtist.id,
          normName: candidates[0].trackArtist.normName,
        })
      : null;
    if (nextCooldownKey !== lastCooldownArtistKey) {
      settings.clearArtistAutoEffectCooldown();
      lastCooldownArtistKey = nextCooldownKey;
    }

    if (suppressedArtist) {
      if (settings.artistAutoEffectOverrideId !== null) {
        settings.setArtistAutoEffectOverride(null);
      }
      return;
    }

    const cooldown = settings.artistAutoEffectCooldownIds;
    const eligible = candidates.filter(
      (candidate) =>
        !cooldown.includes(candidate.file.id) &&
        player.getSpatialAudioEffectSupport(candidate.file).status !== 'unsupported',
    );
    const top = eligible[0];
    const overrideId = settings.artistAutoEffectOverrideId;

    if (top && player.getSpatialAudioEffectSupport(top.file).status === 'supported') {
      settings.setArtistAutoEffectOverride(top.file.id);
    } else if (top) {
      // 首选候选能力仍在 checking：不降级抢套次优音效，也不把旧歌手的 override 留到不匹配的曲目上。
      if (overrideId !== null && !eligible.some((item) => item.file.id === overrideId)) {
        settings.setArtistAutoEffectOverride(null);
      }
    } else if (overrideId !== null) {
      settings.setArtistAutoEffectOverride(null);
    }
  };

  scope.run(() => {
    // 开关切换即时生效：关闭立即恢复底层，开启立即清理锁存并重估。
    watch(
      () => settings.artistEffectAutoSwitchEnabled,
      (enabled, previous) => {
        if (enabled === previous) return;
        clearEofTimer();
        resetTransientGuards();
        if (!enabled) {
          if (settings.artistAutoEffectOverrideId !== null) {
            settings.setArtistAutoEffectOverride(null);
          }
          return;
        }
        evaluate(false);
      },
      { flush: 'sync' },
    );

    // 手动版本号只由手动选择 action 递增：记录当前歌手身份并锁存，直到离开该歌手或停止播放。
    watch(
      () => settings.artistAutoEffectManualRevision,
      (next, previous) => {
        if (next === previous || !settings.artistEffectAutoSwitchEnabled) return;
        const candidates = getCandidates();
        const identity = candidates[0]?.trackArtist;
        suppressedArtist = identity ? { id: identity.id, normName: identity.normName } : null;
      },
      { flush: 'sync' },
    );

    // 主评估 watch：将 support 状态纳入 getter，使 engineSupport / reconcile 变化自动触发重估。
    watch(
      () => {
        const snapshot = player.currentTrackSnapshot;
        const artistContext = snapshot ? createTrackArtistContext(snapshot) : undefined;
        const candidates = snapshot
          ? rankArtistEffectsForTrack(snapshot, settings.impulseResponseFiles, artistContext)
          : [];
        const candidateSignature = candidates.map((candidate) => [
          candidate.file.id,
          candidate.file.artistId ?? '',
          candidate.file.artistName ?? '',
          candidate.file.importedAt,
          candidate.file.impulseResponsePath ?? '',
          candidate.file.vpfPath ?? '',
          player.getSpatialAudioEffectSupport(candidate.file).status,
        ]);
        return JSON.stringify([
          settings.artistEffectAutoSwitchEnabled,
          settings.artistAutoEffectOverrideId,
          settings.artistAutoEffectManualRevision,
          settings.artistAutoEffectCooldownIds,
          player.currentTrackId,
          buildTrackArtistSignature(snapshot, artistContext),
          Boolean(player.playbackEnded),
          player.enginePlayback?.status ?? '',
          player.playbackIntent?.phase ?? '',
          Boolean(player.awaitingTrackLoad),
          candidateSignature,
        ]);
      },
      () => {
        clearEofTimer();
        evaluate(false);
      },
      { immediate: true },
    );
  });

  // 旧记录回填异步执行，失败只记一次日志，不阻塞播放也不反复重试。
  void backfillArtistEffectMetadata(
    settings,
    fetchArtistEffects,
    player.whenSpatialAudioReady?.bind(player),
    () => disposed,
  ).catch((error) => {
    logger.warn('歌手音效元数据回填失败', error);
  });

  return () => {
    if (disposed) return;
    disposed = true;
    clearEofTimer();
    scope.stop();
  };
};

export const startArtistEffectAutoSwitch = (options: ArtistEffectAutoSwitchOptions): (() => void) =>
  createArtistEffectAutoSwitchController(options);
