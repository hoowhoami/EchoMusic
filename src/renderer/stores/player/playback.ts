import logger from '@/utils/logger';
import type { Song } from '@/models/song';
import type { DomainAffinityFailureRecorder } from '../../../shared/domainAffinity';
import { createEmbeddedMetadataCompleter } from './embeddedMetadata';
import {
  buildNextTrackDecisionKey,
  findPlaybackSourceQueue,
  resolveOrderedPlaybackMode,
  resolvePlaybackSourceQueueId,
  resolveQueuedNextTrackDecision,
  resolveNextTrackDecision,
  type NextTrackTargetDecision,
  type NextTrackDecision,
  type PlaybackMode,
} from '../../../shared/playbackQueueDecision';
import { consumePlayedQueuedNextTrack } from '../../../shared/playbackQueueExecution';
import type { PluginAudioSourceTransformStage } from '@/plugins/audioSource';
import { isPlayableSong } from '@/utils/song';
import { HISTORY_SOURCE_BIT, resolveHistorySourceBit } from '@/utils/historySource';
import type { PlayerState, ResumeClaim } from './state';
import type { ResumeScopeKind } from './resume';
import {
  activeResumeClaim,
  registerResumeScope,
  resolveResumeEntry,
  resolveResumePosition,
  resumeClaimFromQueues,
  resumeOwnership,
  resumeRecordForScope,
} from './resume';
import { maybeShowResumeHint, resumeHintState } from '@/utils/resumeHint';
import router from '@/router';
import { normalizePlayerErrorPayload, type PlayerEngine } from '@/utils/player';
import type { usePlaylistStore } from '../playlist';
import type { useSettingStore } from '../setting';
import {
  DISCOVER_QUEUE_ID,
  PERSONAL_FM_QUEUE_ID,
  type PersonalFmAction,
  type PlaybackQueueState,
} from '../playlist';
import type { PersonalFmCandidate } from '../playlist/personalFmActions';
import { toRawSong, toRawSongList } from '../playlist/helpers';
import { useHistoryStore } from '../historyStore';
import { useToastStore } from '../toast';
import {
  buildMediaMeta,
  buildMediaState,
  buildStoppedPlaybackState,
  clampNumber,
  findPlayableIndex,
  findTrackById,
} from './utils';
import type { PlaybackSource, ResolvedAudioSource } from './types';
import { canFallbackToMvAudio, captureMvAudioSession, resolveMvAudioSource } from './mvAudio';
import { canPrepareGaplessForQueue, getQueueAdvanceAuthority } from './queueAdvancePolicy';
import {
  formatTrackTransitionNotice,
  transitionPrefetchLeadSecs,
  transitionPreparationTimeoutSecs,
  transitionPreparesNextTrack,
  type TrackTransitionPlaybackInfo,
} from '../../../shared/trackTransition';
import {
  abortNativeTrackLoad,
  beginNativeTrackLoad,
  beginPlaybackIntent,
  clearPlaybackIntent,
  completePlaybackIntent,
  failPlaybackIntent,
  getPlaybackIsLoading,
  getPlaybackIsPlaying,
  getPlaybackHasFailed,
  setEnginePlaybackStatus,
  setPlaybackIntentPlayback,
} from './stateMachine';

/** Fallback prefetch window when the transition settings are unavailable. */
const GAPLESS_PREFETCH_WINDOW_SECS = 30;
const GAPLESS_SEEK_REGISTRATION_WINDOW_SECS = 2;

type GaplessPreparedSource = {
  key: string;
  currentTrackId: string;
  targetTrackId: string;
  sourceQueueId: string | null;
  queuedNextTrackIdsToConsume: string[];
  track: Song;
  list: Song[];
  resolved: ResolvedAudioSource;
  nativeSeq: number | null;
  requestSeq: number;
  fmCandidate?: PersonalFmCandidate;
  fromPersonalFm?: boolean;
  /** 三路混音过渡：该次准备由原生同时携带下一首的人声/伴奏分轨。 */
  stemMix?: boolean;
};

type PlaybackNextDecision = NextTrackTargetDecision<Song> & {
  key: string;
  currentTrackId: string;
  list: Song[];
  sourceQueueId: string | null;
  queueRevision: number;
  mode: PlaybackMode;
  fmCandidate?: PersonalFmCandidate;
  fromPersonalFm?: boolean;
};

/** 预解析候选全部失效后，供原生异步错误路径消费的一次性完整解析任务。 */
type DeferredPreResolvedFallback = {
  requestSeq: number;
  trackId: string;
  onFailure?: (reason: string) => void;
  consumed: boolean;
};

export const createPlaybackManager = (
  state: PlayerState,
  engine: PlayerEngine,
  playlistStore: ReturnType<typeof usePlaylistStore>,
  settingStore: ReturnType<typeof useSettingStore>,
  lyricStore: any,
  resolver: any,
  historyManager: any,
  showPlaybackNotice: (code: string, track?: Song | null, error?: unknown) => void,
  clearPlaybackNotice: (trackId?: string | number | null) => void,
  handleOutputDeviceError?: (error: unknown) => Promise<boolean>,
  onGaplessTrackEnded?: () => void,
  onPlaybackStopped?: () => void,
  onDomainAffinityFailure?: DomainAffinityFailureRecorder,
  abLoop?: { reset: () => void; isEnabled: () => boolean },
  getOutputProtocol?: () => string | undefined,
  getSeekDisabledReason?: () => string | null,
) => {
  const recordCurrentDomainAffinityFailure = (error: unknown) => {
    if (
      !onDomainAffinityFailure ||
      state.currentResolvedSourceKind !== 'catalog' ||
      !state.currentDomainAffinity
    )
      return;
    // 在换候选前同步捕获地址与代次；记录失败不能阻塞播放或音源回退。
    try {
      void onDomainAffinityFailure(
        state.currentDomainAffinity,
        state.currentAudioUrl,
        `load:${state.domainAffinityAttemptSeq}`,
        error,
      ).catch((recordError) => {
        logger.warn('PlayerPlayback', 'Domain affinity failure recording failed:', recordError);
      });
    } catch (recordError) {
      logger.warn('PlayerPlayback', 'Domain affinity failure recording failed:', recordError);
    }
  };
  // 仅在确认真实起播的节点上报云端播放历史，避免切歌时快照先变更导致提前上传
  const notifyCloudHistoryStarted = () => {
    historyManager.observeCloudHistory?.();
  };
  const completeEmbeddedMetadata = createEmbeddedMetadataCompleter({
    read: async (seq, includeCover) => {
      const metadata = await engine.getEmbeddedMetadata(seq, includeCover);
      logger.info('PlayerMetadata', 'Current reader metadata', {
        seq,
        title: metadata?.title,
        artist: metadata?.artist,
        hasAlbum: Boolean(metadata?.album),
        hasCover: Boolean(metadata?.coverUrl),
        lyricCharacters: metadata?.lyric?.length ?? 0,
        duration: state.duration,
      });
      return metadata;
    },
    lyrics: lyricStore,
    current: () => ({
      seq: state.nativeTrackSeq,
      requestSeq: state.playbackRequestSeq,
      song: state.currentTrackSnapshot,
      duration: state.duration,
    }),
    captureSession: captureMvAudioSession,
    commit: (previous, next) => {
      state.currentTrackSnapshot = toRawSong(next);
      const patch = Object.fromEntries(
        Object.entries(next).filter(
          ([key, value]) => key !== 'embeddedMetadata' && value !== previous[key as keyof Song],
        ),
      );
      // Only lightweight display fields may escape the current reader snapshot.
      if (Object.keys(patch).length) {
        const replace = (songs: Song[]) =>
          toRawSongList(
            songs.map((song) =>
              song.id === previous.id && song.hash === previous.hash
                ? toRawSong({ ...song, ...patch })
                : song,
            ),
          );
        const previousList = state.currentPlaylist;
        const queue = playlistStore.getQueueById(state.currentSourceQueueId ?? '');
        const nextList = previousList ? replace(previousList) : null;
        if (nextList) state.currentPlaylist = nextList;
        if (queue)
          queue.songs = nextList && queue.songs === previousList ? nextList : replace(queue.songs);
      }
      const metadata = buildMediaMeta(next);
      if (metadata) engine.updateMediaMetadata({ ...metadata, durationMs: state.duration * 1000 });
    },
    onError: (error) =>
      logger.warn('PlayerPlayback', 'Optional embedded metadata unavailable', error),
  });
  let gaplessPreparingKey = '';
  let gaplessPreparingRequestId: number | null = null;
  let gaplessPreparingRegistration: Promise<void> | null = null;
  let gaplessPreparingContext: {
    invalidationKey: string;
    allowCompletion: boolean;
    expire?: () => void;
  } | null = null;
  let gaplessPreparedSource: GaplessPreparedSource | null = null;
  let timedOutGaplessPrepareKey = '';
  const adoptedNativeSeqs = new Set<number>();
  let fmAdvanceId = 0;
  let pendingFmLoad: { requestSeq: number; candidate: PersonalFmCandidate } | null = null;
  // The exact occurrence a candidate was committed under. Manual selections append
  // `:advanceId`, so reporting must reuse it (not the bare fmOccurrence) or repeated
  // plays of the same track under one context would be collapsed by the dedup key.
  let committedFmOccurrence: string | null = null;
  const fmOccurrence = () =>
    `${state.playbackRequestSeq}:${state.nativeTrackSeq ?? 0}:${state.currentTrackId ?? ''}`;
  const fmForeignQueues = () => {
    const queues = playlistStore.playbackQueues.filter(
      (queue) =>
        getQueueAdvanceAuthority(queue.id) === 'local' && queue.queuedNextTrackIds.length > 0,
    );
    return queues.sort(
      (a, b) =>
        Number(b.id === playlistStore.lastNonFmQueueId) -
        Number(a.id === playlistStore.lastNonFmQueueId),
    );
  };
  const reportFmAdvance = (action: PersonalFmAction = 'play', natural = false) => {
    // A failed or superseded load never became a played FM occurrence.
    if (action === 'play' && pendingFmLoad?.requestSeq === state.playbackRequestSeq) return;
    void playlistStore.reportPersonalFmAdvance(committedFmOccurrence ?? fmOccurrence(), {
      track: state.currentTrackSnapshot,
      playtime: state.currentTime,
      isOverplay:
        action !== 'garbage' &&
        (natural || (state.duration > 0 && state.currentTime >= state.duration - 2)),
      action,
    });
  };
  const commitFmLoad = (requestSeq: number) => {
    if (!pendingFmLoad || pendingFmLoad.requestSeq !== requestSeq) return true;
    const { candidate } = pendingFmLoad;
    pendingFmLoad = null;
    const list = playlistStore.commitPersonalFmCandidate(candidate);
    if (!list) return false;
    committedFmOccurrence = candidate.occurrence;
    state.currentPlaylist = list;
    if (!state.historyLocalRecorded) {
      state.historyLocalRecorded = true;
      void useHistoryStore().recordPlay(candidate.track, {
        source: HISTORY_SOURCE_BIT.personalFm,
      });
    }
    void playlistStore.replenishPersonalFmBuffer();
    return true;
  };
  const recoverFailedFmCommit = async (requestSeq: number, preserveFailureChain?: boolean) => {
    const failedFmCandidate =
      pendingFmLoad?.requestSeq === requestSeq ? pendingFmLoad.candidate : null;
    if (!commitFmLoad(requestSeq)) {
      if (failedFmCandidate) playlistStore.skipFailedPersonalFmCandidate(failedFmCandidate);
      await advancePersonalFm(false, false, preserveFailureChain);
      return false;
    }
    return true;
  };
  const invalidatedGaplessSources = new Map<
    number,
    { prepared: GaplessPreparedSource; completionContextKey?: string }
  >();
  let deferredPreResolvedFallback: DeferredPreResolvedFallback | null = null;
  let mvFallbackAttemptSeq: number | null = null;
  let sourceRecovery: { requestSeq: number; promise: Promise<boolean> } | null = null;
  let seekDispatchSeq = 0;
  let shuffleSourceQueueId: string | null = null;
  let shuffleTrackIds: string[] = [];

  const applyFailedPlaybackState = (options?: { keepResolvedSource?: boolean }) => {
    failPlaybackIntent(state);
    setEnginePlaybackStatus(state, 'error');
    state.nativeTrackSeq = null;
    state.supersededNativeTrackSeq = null;
    state.stemMixStream = null;
    engine.reset();
    state.currentTime = 0;
    state.currentTimeUpdatedAt = Date.now();
    state.duration = 0;
    state.awaitingTrackLoad = false;
    if (!options?.keepResolvedSource) {
      state.currentAudioUrl = '';
      state.currentPlaybackSource = null;
      state.currentAudioCandidateUrls = [];
      state.currentAudioCandidateSources = [];
      state.currentAudioCandidateIndex = -1;
      state.currentResolvedAudioQuality = null;
      state.currentResolvedAudioEffect = 'none';
      state.currentResolvedAudioLoudness = null;
      state.currentResolvedSourceKind = 'catalog';
      state.currentDomainAffinity = null;
    }
    engine.updateMediaPlaybackState(buildStoppedPlaybackState(state));
  };

  const normalizePlaybackSource = (
    source: PlaybackSource | string | null | undefined,
    fallbackAudioTrackId?: number | null,
  ): PlaybackSource | null => {
    const candidate =
      typeof source === 'string'
        ? { url: source, audioTrackId: fallbackAudioTrackId ?? null }
        : {
            url: String(source?.url || '').trim(),
            audioTrackId: source?.audioTrackId ?? fallbackAudioTrackId ?? null,
          };
    if (!candidate.url) return null;
    return candidate;
  };

  const playbackSourceKey = (source: PlaybackSource | null) =>
    source ? `${source.audioTrackId ? `mkv:${source.audioTrackId}:` : ''}${source.url}` : '';

  const getAudioCandidateSources = (resolved: ResolvedAudioSource): PlaybackSource[] => {
    const fallbackTrackId = resolved.source?.audioTrackId ?? resolved.audioTrackId ?? null;
    const primary =
      normalizePlaybackSource(resolved.source, fallbackTrackId) ??
      normalizePlaybackSource(resolved.url, fallbackTrackId);
    const sources: PlaybackSource[] = [];

    [primary, ...(resolved.sources ?? []), ...(resolved.urls ?? [])].forEach((source) => {
      const candidate = normalizePlaybackSource(source, primary?.audioTrackId ?? fallbackTrackId);
      if (!candidate) return;
      if (!sources.some((item) => playbackSourceKey(item) === playbackSourceKey(candidate))) {
        sources.push(candidate);
      }
    });

    return sources;
  };

  const applyResolvedAudioSource = (track: Song, resolved: ResolvedAudioSource) => {
    // 任何单路音源状态写入都意味着三路混音会话已结束
    state.stemMixStream = null;
    const sources = getAudioCandidateSources(resolved);
    const primarySource = sources[0] ?? normalizePlaybackSource(resolved.url);
    const currentIndex = primarySource
      ? Math.max(
          0,
          sources.findIndex(
            (source) => playbackSourceKey(source) === playbackSourceKey(primarySource),
          ),
        )
      : -1;
    state.currentAudioUrl = primarySource?.url ?? resolved.url;
    state.currentPlaybackSource = primarySource;
    state.currentAudioCandidateUrls = sources.map((source) => source.url);
    state.currentAudioCandidateSources = sources;
    state.currentAudioCandidateIndex = currentIndex;
    state.currentResolvedAudioQuality = resolved.quality;
    state.currentResolvedAudioEffect = resolved.effect;
    state.currentResolvedAudioLoudness = resolved.loudness;
    state.currentResolvedSourceKind = resolved.sourceKind ?? 'catalog';
    state.currentDomainAffinity =
      resolved.sourceKind === 'catalog' ? (resolved.domainAffinity ?? null) : null;
    // MV is a runtime fallback, not the song's regular audio address.
    if (resolved.sourceKind !== 'mv') track.audioUrl = primarySource?.url ?? resolved.url;
    if (state.currentTrackSnapshot && String(state.currentTrackSnapshot.id) === String(track.id)) {
      state.currentTrackSnapshot = {
        ...state.currentTrackSnapshot,
        audioUrl: track.audioUrl,
        ...(track.cloudAudioSource ? { cloudAudioSource: track.cloudAudioSource } : {}),
        ...(track.relateGoods?.length ? { relateGoods: track.relateGoods } : {}),
      };
    }
    if (resolved.noticeCode) {
      showPlaybackNotice(resolved.noticeCode, track);
    } else {
      clearPlaybackNotice(track.id);
    }
  };

  // ── 伴唱混音：原声先起播，分轨后台对齐后接入，滑块无级调节混音比例 ──

  const normalizeStemBalance = (value: unknown): number => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(-1, Math.min(1, parsed));
  };

  // 远端原曲投放（DLNA / 小米音箱）与主进程 outputHost.ownsTransport 口径一致：
  // 设备自行拉流解码，本机不输出音频。
  const isRemoteCastOutput = () => {
    const outputProtocol = getOutputProtocol?.() ?? 'local';
    return outputProtocol === 'dlna' || outputProtocol === 'xiaomi';
  };

  const shouldLoadStemMix = (track?: Song | null) => {
    if (!settingStore.stemMixingEnabled) return false;
    // 远端原曲投放（DLNA / 小米音箱）不走本机多轨解码，禁止解析/附加 .mkv 分轨。
    const outputProtocol = getOutputProtocol?.() ?? 'local';
    if (outputProtocol === 'dlna' || outputProtocol === 'xiaomi') return false;
    if (state.audioEffect !== 'none') return false;
    if (!track || track.source === 'cloud' || !track.hash) return false;
    return true;
  };

  const STEM_TRACKS_CACHE_TTL_MS = 2 * 60 * 1000;
  const STEM_MIX_LANE_LOAD_TIMEOUT_MS = 4000;
  const stemTracksCache = new Map<
    string,
    {
      expires: number;
      value: { vocal: ResolvedAudioSource; accompaniment: ResolvedAudioSource };
    }
  >();

  const resolveStemTracksCached = async (
    track: Song,
    options?: { reuseRelateGoods?: boolean },
  ): Promise<{
    vocal: ResolvedAudioSource | null;
    accompaniment: ResolvedAudioSource | null;
  }> => {
    const key = `${String(track.id)}:${String(track.hash ?? '')}`;
    const cached = stemTracksCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    if (cached) stemTracksCache.delete(key);
    let value: {
      vocal: ResolvedAudioSource | null;
      accompaniment: ResolvedAudioSource | null;
    } = { vocal: null, accompaniment: null };
    try {
      value = await resolver.resolveStemTracks(track, {
        forceReload: false,
        reuseRelateGoods: Boolean(options?.reuseRelateGoods),
      });
    } catch (error) {
      logger.warn('PlayerPlayback', 'Resolve stem tracks failed:', error);
    }
    if (value.vocal?.url && value.accompaniment?.url) {
      stemTracksCache.set(key, {
        expires: Date.now() + STEM_TRACKS_CACHE_TTL_MS,
        value: { vocal: value.vocal, accompaniment: value.accompaniment },
      });
      while (stemTracksCache.size > 16) {
        stemTracksCache.delete(stemTracksCache.keys().next().value!);
      }
    }
    return value;
  };

  let stemPreparationEpoch = 0;
  let stemPreparation: { trackId: string; requestSeq: number; task: Promise<boolean> } | null =
    null;

  const cancelStemMixPreparation = () => {
    stemPreparationEpoch++;
    stemPreparation = null;
    engine.cancelLaneAttachment?.();
  };

  /** 原声已经加载完成后才接入分轨；任何失败都不能重载或打断原声。 */
  const prepareStemMix = (
    track: Song,
    requestSeq = state.playbackRequestSeq,
    prepared?: ReturnType<typeof resolveStemTracksCached>,
  ): Promise<boolean> => {
    const trackId = String(track.id);
    const current = () =>
      requestSeq === state.playbackRequestSeq &&
      String(state.currentTrackId ?? '') === trackId &&
      shouldLoadStemMix(track) &&
      state.currentResolvedAudioEffect === 'none' &&
      state.currentResolvedSourceKind === 'catalog' &&
      !state.awaitingTrackLoad &&
      !state.nativeSeekActive &&
      state.seekTargetTime == null &&
      !state.playbackEnded &&
      !getPlaybackHasFailed(state);
    if (!current() || !state.currentAudioUrl) return Promise.resolve(false);
    if (state.stemMixStream?.trackId === trackId) return Promise.resolve(true);
    if (stemPreparation?.trackId === trackId && stemPreparation.requestSeq === requestSeq)
      return stemPreparation.task;
    const epoch = ++stemPreparationEpoch;
    const isCurrent = () => epoch === stemPreparationEpoch && current();
    clearGaplessPreparedSource();
    const task = (async () => {
      try {
        const stems = await (prepared ??
          resolveStemTracksCached(track, { reuseRelateGoods: true }));
        if (!isCurrent()) return false;
        const candidates = [stems.vocal, stems.accompaniment].map((resolved) =>
          resolved ? getAudioCandidateSources(resolved) : [],
        );
        const [vocal, accompaniment] = candidates.map((sources) => sources[0]);
        if (
          !vocal ||
          !accompaniment ||
          stems.vocal?.effect !== 'vocal' ||
          stems.accompaniment?.effect !== 'accompaniment'
        ) {
          showPlaybackNotice('stem-mix-unavailable', track);
          return false;
        }
        const candidateUrls = candidates.map((sources) => sources.map((source) => source.url));
        // 同容器两轨只下载一份；为每个去重后的地址保留 8 秒下载预算及对齐余量。
        const downloadCount = new Set(candidateUrls.flat()).size;
        const attached = await engine.attachLanes([vocal, accompaniment], {
          candidateUrls,
          balance: normalizeStemBalance(settingStore.stemBalance),
          // 后台等待不会影响首帧；超时只取消附加任务，不取消主轨。
          timeoutMs: Math.max(15000, downloadCount * 8000 + 4000),
        });
        if (!isCurrent()) return false;
        if (!attached) {
          showPlaybackNotice('stem-mix-unavailable', track);
          return false;
        }
        state.stemMixStream = { trackId };
        // 准备期间滑块仍可修改设置，接入成功后补发最新比例。
        await engine.setStemBalance(normalizeStemBalance(settingStore.stemBalance));
        if (!isCurrent()) return false;
        if (state.playbackNotice?.code === 'stem-mix-unavailable') clearPlaybackNotice(trackId);
        logger.info('PlayerPlayback', 'Stem lanes attached without reloading original', {
          trackId,
          requestSeq,
        });
        return true;
      } catch (error) {
        if (isCurrent()) {
          logger.warn('PlayerPlayback', 'Stem attachment failed; original source kept:', error);
          showPlaybackNotice('stem-mix-unavailable', track);
        }
        return false;
      } finally {
        if (epoch === stemPreparationEpoch) {
          stemPreparation = null;
          if (current()) void prepareGaplessNext();
        }
      }
    })();
    stemPreparation = { trackId, requestSeq, task };
    return task;
  };

  const resolveStemMixSources = async (
    track: Song,
    options?: { forceReload?: boolean; reuseRelateGoods?: boolean },
  ) => {
    // 原声与分轨并行解析，缩短开启混音后的首帧等待
    const [original, stems] = await Promise.all([
      resolver.resolveAudioUrl(track, {
        effect: 'none',
        forceReload: options?.forceReload,
        reuseRelateGoods: options?.reuseRelateGoods,
      }),
      resolveStemTracksCached(track, { reuseRelateGoods: options?.reuseRelateGoods }),
    ]);
    const canUseStems =
      Boolean(original?.url) &&
      original.effect === 'none' &&
      (original.sourceKind ?? 'catalog') === 'catalog';
    return {
      original,
      vocal: canUseStems && stems.vocal?.url && stems.vocal.effect === 'vocal' ? stems.vocal : null,
      accompaniment:
        canUseStems && stems.accompaniment?.url && stems.accompaniment.effect === 'accompaniment'
          ? stems.accompaniment
          : null,
    };
  };

  const tryNextAudioCandidate = async (options?: {
    position?: number;
    reason?: string;
    autoPlay?: boolean;
    trackId?: string;
  }): Promise<boolean> => {
    const trackId = String(options?.trackId ?? state.currentTrackId ?? '');
    if (!trackId) return false;
    const requestSeq = state.playbackRequestSeq;
    const isCurrentSession =
      state.currentResolvedSourceKind === 'mv' ? captureMvAudioSession() : () => true;
    const isCurrentRequest = () =>
      requestSeq === state.playbackRequestSeq &&
      String(state.currentTrackId ?? '') === trackId &&
      isCurrentSession();
    let shouldAutoPlay = options?.autoPlay ?? state.playbackIntent.shouldPlay;
    const candidates = state.currentAudioCandidateSources.length
      ? state.currentAudioCandidateSources
      : state.currentAudioCandidateUrls
          .map((url) => normalizePlaybackSource(url, state.currentPlaybackSource?.audioTrackId))
          .filter((source): source is PlaybackSource => !!source);
    // 单候选源仍可能配置了延迟的 preResolved 完整解析兜底，不能在这里提前返回。

    const track =
      findTrackById(trackId, state.currentPlaylist, playlistStore) || state.currentTrackSnapshot;
    if (!track) return false;

    let nextIndex = state.currentAudioCandidateIndex + 1;
    while (nextIndex >= 0 && nextIndex < candidates.length) {
      if (!isCurrentRequest()) return false;
      const nextSource = candidates[nextIndex];
      if (
        !nextSource ||
        playbackSourceKey(nextSource) === playbackSourceKey(state.currentPlaybackSource)
      ) {
        nextIndex += 1;
        continue;
      }

      state.currentAudioCandidateIndex = nextIndex;
      state.currentAudioUrl = nextSource.url;
      state.currentPlaybackSource = nextSource;
      state.stemMixStream = null;
      if (state.currentResolvedSourceKind !== 'mv') track.audioUrl = nextSource.url;
      beginPlaybackIntent(state, {
        seq: requestSeq,
        trackId,
        sourceQueueId: state.currentSourceQueueId,
        shouldPlay: shouldAutoPlay,
      });
      beginNativeTrackLoad(state);
      state.lastError = null;

      const targetPosition =
        state.currentResolvedSourceKind === 'mv' ? 0 : Math.max(0, Number(options?.position) || 0);
      if (state.currentResolvedSourceKind === 'mv') {
        state.currentTime = 0;
        state.currentTimeUpdatedAt = Date.now();
        state.stallRecovering = false;
      }
      if (targetPosition > 0) {
        state.stallRecovering = true;
        state.stallRecoverTarget = targetPosition;
        state.stallRecoverDeadline = Date.now() + 20000;
        state.currentTime = targetPosition;
        state.currentTimeUpdatedAt = Date.now();
      }

      logger.info('PlayerPlayback', 'Trying fallback audio url', {
        trackId,
        reason: options?.reason ?? 'playback-error',
        candidate: nextIndex + 1,
        total: candidates.length,
      });

      try {
        await engine.reloadSource(nextSource, {
          startPosition: targetPosition > 0 ? targetPosition : undefined,
        });
        if (!isCurrentRequest()) return false;
        engine.applyTrackLoudness(state.currentResolvedAudioLoudness);
        if (state.playbackIntent.shouldPlay) {
          await engine.play();
          if (!isCurrentRequest()) return false;
        }
        // commit 失败已经 skip + 切下一首 FM，对调用方视为已处理，避免再走失败态/自动下一首。
        if (!(await recoverFailedFmCommit(requestSeq))) return true;
        completePlaybackIntent(state, requestSeq, { isPlaying: state.playbackIntent.shouldPlay });
        setEnginePlaybackStatus(
          state,
          state.playbackIntent.shouldPlay ? 'playing' : 'paused',
          trackId,
        );
        if (state.playbackIntent.shouldPlay) notifyCloudHistoryStarted();
        return true;
      } catch (error) {
        if (!isCurrentRequest()) return false;
        const normalized = normalizePlayerErrorPayload(error);
        if (await handleOutputDeviceError?.(normalized)) return true;
        if (!isCurrentRequest()) return false;
        if (
          (normalized.errorCode && !canFallbackToMvAudio(normalized)) ||
          /superseded|cancelled|stale|output|device|dsp|filter|seek/i.test(normalized.message)
        )
          throw error;
        recordCurrentDomainAffinityFailure(error);
        logger.warn('PlayerPlayback', 'Fallback audio url failed:', error);
        shouldAutoPlay = state.playbackIntent.shouldPlay;
        nextIndex += 1;
      }
    }

    const deferred = deferredPreResolvedFallback;
    if (
      !deferred ||
      deferred.consumed ||
      deferred.requestSeq !== requestSeq ||
      deferred.trackId !== trackId
    ) {
      return false;
    }

    // 房间授权源等预解析地址可能在 setSource 成功后才由原生播放器报告解码错误。
    // 候选耗尽时只重新执行一次完整解析链，并排除已经失败的预解析地址。
    // 此处到首次 await 之前同步完成“取值 → 标记 → 清空”；JS 同线程内不会被另一
    // 次事件回调穿插，因此并发 error/stalled 事件只能有一个消费这次 fallback。
    deferred.consumed = true;
    deferredPreResolvedFallback = null;
    const reason = options?.reason ?? 'pre-resolved-candidate-exhausted';
    try {
      deferred.onFailure?.(reason);
    } catch (error) {
      logger.warn('PlayerPlayback', 'Pre-resolved failure callback failed:', error);
    }

    // 解析 API 失败不属于域名失败，仅记录真正提交到引擎的加载拒绝。
    let reloadingSource = false;
    try {
      const fallbackResolved = await resolver.resolveAudioUrl(track, { forceReload: true });
      if (!isCurrentRequest()) return false;

      const rejectedKeys = new Set(candidates.map((source) => playbackSourceKey(source)));
      const fallbackSources = getAudioCandidateSources(fallbackResolved).filter(
        (source) => !rejectedKeys.has(playbackSourceKey(source)),
      );
      const primary = fallbackSources[0];
      if (!primary) {
        logger.warn('PlayerPlayback', 'Pre-resolved fallback returned no new audio source', {
          trackId,
          reason,
        });
        return false;
      }

      const normalizedFallback: ResolvedAudioSource = {
        ...fallbackResolved,
        url: primary.url,
        urls: fallbackSources.map((source) => source.url),
        audioTrackId: primary.audioTrackId ?? fallbackResolved.audioTrackId ?? null,
        source: primary,
        sources: fallbackSources,
      };
      applyResolvedAudioSource(track, normalizedFallback);
      beginPlaybackIntent(state, {
        seq: requestSeq,
        trackId,
        sourceQueueId: state.currentSourceQueueId,
        shouldPlay: shouldAutoPlay,
      });
      beginNativeTrackLoad(state);
      state.lastError = null;

      const targetPosition = Math.max(0, Number(options?.position) || 0);
      logger.info('PlayerPlayback', 'Retrying with fully resolved audio source', {
        trackId,
        reason,
        sourceKind: normalizedFallback.sourceKind ?? 'catalog',
      });
      reloadingSource = true;
      await engine.reloadSource(primary, {
        startPosition: targetPosition > 0 ? targetPosition : undefined,
      });
      if (!isCurrentRequest()) return false;
      engine.applyTrackLoudness(normalizedFallback.loudness);
      if (state.playbackIntent.shouldPlay) {
        await engine.play();
        if (!isCurrentRequest()) return false;
      }
      if (!(await recoverFailedFmCommit(requestSeq))) return true;
      completePlaybackIntent(state, requestSeq, { isPlaying: state.playbackIntent.shouldPlay });
      setEnginePlaybackStatus(
        state,
        state.playbackIntent.shouldPlay ? 'playing' : 'paused',
        trackId,
      );
      if (state.playbackIntent.shouldPlay) notifyCloudHistoryStarted();
      return true;
    } catch (error) {
      if (!isCurrentRequest()) return false;
      const normalized = normalizePlayerErrorPayload(error);
      if (
        reloadingSource &&
        canFallbackToMvAudio(normalized) &&
        !/superseded|cancelled|stale|output|device|dsp|filter|seek/i.test(normalized.message)
      )
        recordCurrentDomainAffinityFailure(error);
      logger.warn('PlayerPlayback', 'Fully resolved audio fallback failed:', error);
    }

    return false;
  };

  const tryMvAudioFallback = async (track: Song): Promise<boolean> => {
    const requestSeq = state.playbackRequestSeq;
    const trackId = String(track.id);
    if (
      !settingStore.mvAudioFallbackEnabled ||
      state.currentResolvedSourceKind === 'mv' ||
      mvFallbackAttemptSeq === requestSeq
    ) {
      logger.info('PlayerMvAudio', 'MV audio fallback skipped', {
        trackId,
        reason: !settingStore.mvAudioFallbackEnabled ? 'disabled' : 'already-attempted',
      });
      return false;
    }
    mvFallbackAttemptSeq = requestSeq;
    state.mvAudioFallbackFailureReason = '';
    const isCurrentSession = captureMvAudioSession();
    const isCurrentRequest = () =>
      requestSeq === state.playbackRequestSeq &&
      String(state.currentTrackId ?? '') === trackId &&
      isCurrentSession();
    const canContinue = () => isCurrentRequest() && settingStore.mvAudioFallbackEnabled;
    const resolved = await resolveMvAudioSource(track, canContinue, (reason) => {
      if (canContinue()) state.mvAudioFallbackFailureReason = reason;
    });
    // A superseded operation is handled; its caller must not fail the new session.
    if (!isCurrentRequest()) return true;
    if (!resolved || !canContinue()) return false;

    clearGaplessPreparedSource();
    deferredPreResolvedFallback = null;
    state.climaxRequestSeq += 1;
    state.climaxMarks = [];
    state.currentTime = 0;
    state.currentTimeUpdatedAt = Date.now();
    state.duration = 0;
    state.stallRecovering = false;
    state.playbackEnded = false;
    state.lastError = null;
    applyResolvedAudioSource(track, resolved);
    beginPlaybackIntent(state, {
      seq: requestSeq,
      trackId,
      sourceQueueId: state.currentSourceQueueId,
      shouldPlay: state.playbackIntent.shouldPlay,
    });
    beginNativeTrackLoad(state);
    const candidates = getAudioCandidateSources(resolved);
    for (let index = 0; index < candidates.length; index += 1) {
      if (!canContinue()) return !isCurrentRequest();
      const source = candidates[index];
      state.currentPlaybackSource = source;
      state.currentAudioUrl = source.url;
      state.currentAudioCandidateIndex = index;
      beginNativeTrackLoad(state);
      try {
        await engine.reloadSource(source);
        if (!canContinue()) return !isCurrentRequest();
        engine.applyTrackLoudness(null);
        engine.setLoopFile(false);
        engine.setVolume(state.volume);
        if (state.playbackIntent.shouldPlay) await engine.play();
        if (!isCurrentRequest()) return true;
        if (!(await recoverFailedFmCommit(requestSeq))) return true;
        if (!state.historyLocalRecorded) {
          state.historyLocalRecorded = true;
          void useHistoryStore().recordPlay(toRawSong(track), {
            source: resolveCurrentHistorySourceBit(),
          });
        }
        state.duration = engine.duration;
        const meta = buildMediaMeta(track);
        if (meta) engine.updateMediaMetadata({ ...meta, durationMs: state.duration * 1000 });
        completePlaybackIntent(state, requestSeq, { isPlaying: state.playbackIntent.shouldPlay });
        setEnginePlaybackStatus(
          state,
          state.playbackIntent.shouldPlay ? 'playing' : 'paused',
          trackId,
        );
        if (state.playbackIntent.shouldPlay) notifyCloudHistoryStarted();
        engine.updateMediaPlaybackState(buildMediaState(state));
        clearAutoNextTimer();
        state.autoNextAttempts = 0;
        state.autoNextSourceTrackId = trackId;
        clearPlaybackNotice(trackId);
        logger.info('PlayerMvAudio', 'Playing catalog MV audio', { trackId });
        return true;
      } catch (error) {
        if (!isCurrentRequest()) return true;
        const normalized = normalizePlayerErrorPayload(error);
        if (await handleOutputDeviceError?.(normalized)) return true;
        if (!isCurrentRequest()) return true;
        if (!canFallbackToMvAudio(normalized)) return false;
        logger.warn('PlayerMvAudio', 'MV audio candidate failed', error);
      }
    }
    state.mvAudioFallbackFailureReason = 'MV 音频片源均无法播放';
    return false;
  };

  // Synchronous load rejections and asynchronous native errors can describe the
  // same failure. Only one may consume candidates / resolve an MV for this play.
  const recoverAudioSource = (options: {
    error?: unknown;
    reason?: string;
    position?: number;
    trackId?: string;
    autoPlay?: boolean;
    audioUrlUnavailable?: boolean;
    /** 刷新尚未提交时，事件中的新源失败不能归因到当前旧源快照。 */
    skipDomainAffinityFailure?: boolean;
  }): Promise<boolean> => {
    const requestSeq = state.playbackRequestSeq;
    const isCurrentSession =
      settingStore.mvAudioFallbackEnabled || state.currentResolvedSourceKind === 'mv'
        ? captureMvAudioSession()
        : () => true;
    const isCurrentRequest = () => requestSeq === state.playbackRequestSeq && isCurrentSession();
    const normalized = normalizePlayerErrorPayload(options.error);
    if (!options.audioUrlUnavailable && normalized.errorCode && !canFallbackToMvAudio(normalized)) {
      return Promise.resolve(false);
    }
    if (sourceRecovery?.requestSeq === requestSeq) return sourceRecovery.promise;
    // 共享恢复检查必须早于记录，避免旧错误误记到正在加载的备用地址。
    if (
      !options.audioUrlUnavailable &&
      !options.skipDomainAffinityFailure &&
      canFallbackToMvAudio(normalized) &&
      !/superseded|cancelled|stale|output|device|dsp|filter|seek/i.test(normalized.message)
    )
      recordCurrentDomainAffinityFailure(options.error);
    const promise = Promise.resolve().then(async () => {
      if (!isCurrentRequest()) return true;
      if (!options.audioUrlUnavailable) {
        if (state.currentResolvedSourceKind === 'mv' && !settingStore.mvAudioFallbackEnabled)
          return false;
        try {
          if (await tryNextAudioCandidate(options)) return true;
        } catch (error) {
          logger.warn('PlayerPlayback', 'Candidate recovery stopped by non-media error', error);
          return !isCurrentRequest();
        }
        if (!isCurrentRequest()) return true;
        if (!canFallbackToMvAudio(normalized)) return false;
      }
      const track =
        findTrackById(state.currentTrackId, state.currentPlaylist, playlistStore) ||
        state.currentTrackSnapshot;
      return track ? tryMvAudioFallback(track) : false;
    });
    sourceRecovery = { requestSeq, promise };
    void promise
      .finally(() => {
        if (sourceRecovery?.promise === promise) sourceRecovery = null;
      })
      .catch(() => undefined);
    return promise;
  };

  const clearAutoNextTimer = () => {
    if (state.autoNextTimer !== null) {
      window.clearTimeout(state.autoNextTimer);
      state.autoNextTimer = null;
    }
  };

  const getPlaybackSourceQueueId = (): string | null =>
    resolvePlaybackSourceQueueId({
      currentSourceQueueId: state.currentSourceQueueId,
      activeQueueId: playlistStore.activeQueue?.id,
    });

  const getCurrentSourceQueue = (): PlaybackQueueState | null => {
    const sourceQueueId = getPlaybackSourceQueueId();
    return findPlaybackSourceQueue({
      queues: playlistStore.playbackQueues,
      currentSourceQueueId: sourceQueueId,
      getQueueId: (queue) => queue.id,
    });
  };

  const getPlaybackSourceContext = () => {
    const sourceQueueId = getPlaybackSourceQueueId();
    const sourceQueue = getCurrentSourceQueue();
    return {
      sourceQueueId,
      sourceQueue,
      list: sourceQueue ? sourceQueue.songs : (state.currentPlaylist ?? []),
    };
  };

  /** 当前播放所属队列对应的官方私 FM 来源位（写入本地播放历史，后续上传 client_playlist.s）。 */
  const resolveCurrentHistorySourceBit = () => {
    const queueId = state.currentSourceQueueId ?? playlistStore.activeQueue?.id ?? null;
    const queue = queueId ? playlistStore.getQueueById(queueId) : undefined;
    return resolveHistorySourceBit(queue?.type, queueId);
  };

  const getGaplessPrepareKey = (decision: PlaybackNextDecision) =>
    [
      decision.key,
      state.nativeTrackSeq ?? 0,
      state.audioEffect,
      decision.targetTrackId === String(state.currentTrackId)
        ? (state.currentAudioQualityOverride ?? settingStore.defaultAudioQuality)
        : settingStore.defaultAudioQuality,
      settingStore.compatibilityMode ? 'compat' : 'strict',
    ].join('|');

  const canAutoAdvanceGaplessly = () =>
    // 投放（DLNA / 小米音箱）由远端设备接管播放，禁用本机无缝预准备与过渡
    !isRemoteCastOutput() &&
    !state.abLoop.enabled &&
    canPrepareGaplessForQueue(
      state.currentSourceQueueId ?? playlistStore.activeQueue?.id,
      state.autoNextSuppressed || state.sleepTimer.deadline !== null,
    );

  const rememberInvalidatedGaplessSource = (
    prepared: GaplessPreparedSource | null,
    completionContextKey?: string,
  ) => {
    if (!prepared?.nativeSeq) return;
    invalidatedGaplessSources.set(prepared.nativeSeq, { prepared, completionContextKey });
    while (invalidatedGaplessSources.size > 8) {
      const oldestSeq = invalidatedGaplessSources.keys().next().value;
      if (typeof oldestSeq !== 'number') break;
      invalidatedGaplessSources.delete(oldestSeq);
    }
  };

  const clearGaplessPreparedSource = (rememberForRecovery = true) => {
    timedOutGaplessPrepareKey = '';
    if (rememberForRecovery) {
      rememberInvalidatedGaplessSource(gaplessPreparedSource);
    }
    gaplessPreparingKey = '';
    gaplessPreparingRequestId = null;
    gaplessPreparingRegistration = null;
    gaplessPreparingContext = null;
    gaplessPreparedSource = null;
    engine.clearPreparedNextSource();
  };

  const invalidateGaplessForSettings = () => {
    // Native preserves mixes already rendering. Keep their metadata so a late boundary
    // can be accepted without reloading, provided the playback context is still valid.
    rememberInvalidatedGaplessSource(gaplessPreparedSource, getGaplessInvalidationKey());
    if (gaplessPreparingContext) gaplessPreparingContext.allowCompletion = true;
    clearGaplessPreparedSource(false);
  };

  const resolvePlaybackNextTrack = (options?: {
    explicitAdvance?: boolean;
  }): PlaybackNextDecision | null => {
    if (!state.currentTrackId) return null;
    if (getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID) {
      const foreignQueue = fmForeignQueues()[0];
      if (foreignQueue) {
        const decision = resolveQueuedNextTrackDecision({
          tracks: foreignQueue.songs,
          currentTrackId: state.currentTrackId,
          queuedNextTrackIds: foreignQueue.queuedNextTrackIds,
          getTrackId: (song) => song.id,
          isPlayable: isPlayableSong,
        });
        if (!decision || decision.reason === 'cleanup') return null;
        return {
          ...decision,
          currentTrackId: String(state.currentTrackId),
          list: foreignQueue.songs,
          sourceQueueId: foreignQueue.id,
          queueRevision: foreignQueue.playbackRevision ?? 0,
          mode: 'sequential',
          fromPersonalFm: true,
          key: `fm-queued|${playlistStore.personalFmSessionEpoch}|${fmOccurrence()}|${foreignQueue.id}|${foreignQueue.playbackRevision}|${decision.targetTrackId}`,
        };
      }
      const candidate = playlistStore.peekNextPersonalFmCandidate(
        String(state.currentTrackId),
        fmOccurrence(),
      );
      if (!candidate) return null;
      const queue = playlistStore.getQueueById(PERSONAL_FM_QUEUE_ID);
      if (!queue) return null;
      const list = queue.songs.some((song) => String(song.id) === String(candidate.track.id))
        ? queue.songs
        : [...queue.songs, candidate.track];
      return {
        track: candidate.track,
        targetTrackId: String(candidate.track.id),
        targetIndex: list.findIndex((song) => String(song.id) === String(candidate.track.id)),
        reason: 'queue-order',
        queuedNextTrackId: null,
        queuedNextTrackIdsToConsume: [],
        currentTrackId: String(state.currentTrackId),
        list,
        sourceQueueId: PERSONAL_FM_QUEUE_ID,
        queueRevision: queue.playbackRevision ?? 0,
        mode: 'sequential',
        fmCandidate: candidate,
        fromPersonalFm: true,
        key: `fm|${candidate.sessionEpoch}|${candidate.occurrence}|${candidate.origin}|${candidate.key}`,
      };
    }
    const mode =
      getPlaybackSourceQueueId() === DISCOVER_QUEUE_ID
        ? 'sequential'
        : state.playMode === 'random'
          ? 'random'
          : resolveOrderedPlaybackMode(state.playMode, options?.explicitAdvance === true);
    if (!mode) return null;
    const sourceQueueId = getPlaybackSourceQueueId();
    const sourceQueue = getCurrentSourceQueue();
    if (sourceQueue) playlistStore.syncQueuedNextTrackIds(sourceQueue.id);
    const list = sourceQueue ? sourceQueue.songs : (state.currentPlaylist ?? []);
    if (list.length === 0) return null;
    const queueRevision = sourceQueue?.playbackRevision ?? 0;
    const decisionOptions = {
      tracks: list,
      currentTrackId: state.currentTrackId,
      queuedNextTrackIds: sourceQueue?.queuedNextTrackIds ?? [],
      getTrackId: (song: Song) => song.id,
      isPlayable: isPlayableSong,
    };
    let decision: NextTrackDecision<Song> | null;
    if (mode === 'random') {
      const trackIds = list.map((song) => String(song.id));
      const appendOnly =
        trackIds.length > shuffleTrackIds.length &&
        shuffleTrackIds.every((id, index) => id === trackIds[index]);
      if (
        shuffleSourceQueueId !== sourceQueueId ||
        (!appendOnly &&
          (trackIds.length !== shuffleTrackIds.length ||
            trackIds.some((id, index) => id !== shuffleTrackIds[index])))
      ) {
        state.shuffleQueue = null;
        state.shuffleQueueLength = 0;
        state.shufflePlayed = new Set();
      }
      shuffleSourceQueueId = sourceQueueId;
      shuffleTrackIds = trackIds;
      decision = resolveQueuedNextTrackDecision(decisionOptions);
      if (decision?.reason !== 'queued-next') {
        const currentIndex = list.findIndex(
          (song) => String(song.id) === String(state.currentTrackId),
        );
        ensureShuffleQueue(list.length, currentIndex);
        const targetIndex =
          state.shuffleQueue?.find((index) => list[index] && isPlayableSong(list[index])) ??
          (list[currentIndex] && isPlayableSong(list[currentIndex]) ? currentIndex : -1);
        if (targetIndex >= 0) {
          decision = {
            track: list[targetIndex],
            targetTrackId: String(list[targetIndex].id),
            targetIndex,
            reason: 'queue-order' as const,
            queuedNextTrackId: null,
            queuedNextTrackIdsToConsume: decision?.queuedNextTrackIdsToConsume ?? [],
          };
        }
      }
    } else {
      decision = resolveNextTrackDecision({ ...decisionOptions, mode });
    }
    if (!decision) return null;
    if (decision.reason === 'cleanup') {
      if (sourceQueue) {
        playlistStore.consumeQueuedNextTrackIds(
          decision.queuedNextTrackIdsToConsume,
          sourceQueue.id,
        );
      }
      return null;
    }
    const key = buildNextTrackDecisionKey({
      queueId: sourceQueueId,
      queueRevision,
      currentTrackId: state.currentTrackId,
      targetTrackId: decision.targetTrackId,
      mode,
      reason: decision.reason,
      queuedNextTrackId: decision.queuedNextTrackId,
    });
    return {
      ...decision,
      key,
      currentTrackId: String(state.currentTrackId),
      list,
      sourceQueueId,
      queueRevision,
      mode,
    };
  };

  const getGaplessInvalidationKey = () => {
    const activeQueue = playlistStore.activeQueue;
    const sourceQueue = getCurrentSourceQueue();
    const decisionQueue = sourceQueue ?? (state.currentSourceQueueId ? null : activeQueue);
    return [
      state.currentSourceQueueId ?? decisionQueue?.id ?? '',
      decisionQueue?.playbackRevision ?? 0,
      state.currentTrackId ?? '',
      state.playMode,
      state.playbackRequestSeq,
      state.nativeTrackSeq ?? 0,
      state.autoNextSuppressed ? 'suppressed' : 'automatic',
      getQueueAdvanceAuthority(state.currentSourceQueueId ?? activeQueue?.id),
      getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID
        ? `${playlistStore.personalFmSessionEpoch}|${resolvePlaybackNextTrack()?.key ?? ''}`
        : '',
      state.audioEffect,
      // 伴唱混音会改变下一首的加载方式，预准备的单路音源必须随之失效
      settingStore.stemMixingEnabled ? 'stem-mix' : '',
      // 当前是否处于三路混音会话：混音过渡需要两侧都是三路会话
      state.stemMixStream ? 'stem-lanes' : '',
      state.currentAudioQualityOverride ?? settingStore.defaultAudioQuality,
      settingStore.defaultAudioQuality,
      settingStore.compatibilityMode ? 'compat' : 'strict',
      // AB 循环期间暂停跨曲过渡；关闭后沿用用户的歌曲过渡设置。
      state.abLoop.enabled ? 'ab-loop' : '',
      // 输出协议决定本机是否接管传输（投放态禁用本地预准备），切换后预准备与超时抑制键必须失效
      getOutputProtocol?.() ?? 'local',
    ].join('|');
  };

  const createGaplessPreparedSource = (
    decision: PlaybackNextDecision,
    key: string,
    resolved: ResolvedAudioSource,
    nativeSeq: number | null,
    requestSeq: number,
  ): GaplessPreparedSource => ({
    key,
    currentTrackId: decision.currentTrackId,
    targetTrackId: decision.targetTrackId,
    sourceQueueId: decision.sourceQueueId,
    queuedNextTrackIdsToConsume: decision.queuedNextTrackIdsToConsume,
    track: toRawSong(decision.track),
    list: toRawSongList(decision.list),
    resolved,
    nativeSeq,
    requestSeq,
    fmCandidate: decision.fmCandidate,
    fromPersonalFm: decision.fromPersonalFm,
  });

  const takeGaplessPreparedSource = (
    decision: PlaybackNextDecision,
  ): GaplessPreparedSource | null => {
    if (!canAutoAdvanceGaplessly()) return null;
    const key = getGaplessPrepareKey(decision);
    if (gaplessPreparedSource?.key !== key) return null;
    const prepared = gaplessPreparedSource;
    return prepared;
  };

  const activateGaplessPreparedTransition = (
    seq?: number,
    startTime = 0,
    transition?: TrackTransitionPlaybackInfo,
  ): boolean => {
    if (!seq) return false;
    if (isRemoteCastOutput()) {
      // 投放由远端设备出声，本地预准备流不接管也不触发边界恢复/暂停。
      if (gaplessPreparedSource || gaplessPreparingKey) clearGaplessPreparedSource(false);
      return false;
    }
    if (adoptedNativeSeqs.has(seq)) return true;
    const retained = invalidatedGaplessSources.get(seq);
    invalidatedGaplessSources.delete(seq);
    const known =
      gaplessPreparedSource?.nativeSeq === seq ? gaplessPreparedSource : retained?.prepared;
    // 原生在 clearNext 之前已把预准备源转正时，开启 AB 循环的当前选择不能被切走：
    // 不消费下一首，直接重开当前曲目并从 A 点重新开始。
    if (state.abLoop.enabled && known) {
      clearGaplessPreparedSource(false);
      const currentTrackId = String(state.currentTrackId ?? '');
      if (currentTrackId) {
        const list = state.currentPlaylist ?? [];
        const sourceQueueId =
          state.currentSourceQueueId ??
          playlistStore.activeQueue?.id ??
          playlistStore.activeQueueId ??
          null;
        const loopStartSeconds =
          state.abLoop.startMs >= 0 ? state.abLoop.startMs / 1000 : state.currentTime;
        void playTrack(currentTrackId, list, {
          sourceQueueId,
          autoPlay: true,
          preserveAbLoop: true,
          startTime: loopStartSeconds,
        });
      }
      return true;
    }
    if (known?.fromPersonalFm) {
      adoptedNativeSeqs.add(seq);
      if (adoptedNativeSeqs.size > 128)
        adoptedNativeSeqs.delete(adoptedNativeSeqs.values().next().value!);
      if (
        known.requestSeq !== state.playbackRequestSeq ||
        known.currentTrackId !== String(state.currentTrackId ?? '')
      )
        return true;
      if (state.autoNextSuppressed) {
        clearGaplessPreparedSource(false);
        setPlaybackIntentPlayback(state, false);
        setEnginePlaybackStatus(state, 'paused');
        engine.pause();
        return true;
      }
    }
    const invalidated =
      retained && retained.completionContextKey !== getGaplessInvalidationKey()
        ? retained.prepared
        : null;
    if (invalidated) {
      logger.warn('PlayerPlayback', 'Invalidated gapless source reached playback boundary', {
        fromTrackId: invalidated.currentTrackId,
        staleTargetTrackId: invalidated.targetTrackId,
        nativeSeq: seq,
      });
      if (!state.awaitingTrackLoad) {
        if (getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID) {
          void advancePersonalFm(true);
          return true;
        }
        const samePlaybackContext =
          String(state.currentTrackId ?? '') === invalidated.currentTrackId &&
          String(state.currentSourceQueueId ?? playlistStore.activeQueue?.id ?? '') ===
            String(invalidated.sourceQueueId ?? '');
        const recovery =
          samePlaybackContext && canAutoAdvanceGaplessly() ? resolvePlaybackNextTrack() : null;
        if (recovery) {
          consumeRandomNextTrack(recovery);
          playlistStore.consumeQueuedNextTrackIds(
            recovery.queuedNextTrackIdsToConsume,
            recovery.sourceQueueId ?? undefined,
          );
          void playTrack(recovery.targetTrackId, recovery.list, {
            sourceQueueId: recovery.sourceQueueId,
            // 原生已把预准备源推到播放边界，同曲恢复等同自然重播，须从头开始而非沿用尾部续播位置
            ...(String(recovery.targetTrackId) === String(state.currentTrackId)
              ? { startTime: 0 }
              : {}),
          });
        } else {
          setPlaybackIntentPlayback(state, false);
          setEnginePlaybackStatus(state, 'paused');
          engine.pause();
        }
      }
      return true;
    }
    const prepared =
      gaplessPreparedSource?.nativeSeq === seq ? gaplessPreparedSource : retained?.prepared;
    if (!prepared) return false;
    const currentDecision = canAutoAdvanceGaplessly() ? resolvePlaybackNextTrack() : null;
    if (
      String(state.currentTrackId ?? '') !== prepared.currentTrackId ||
      !currentDecision ||
      getGaplessPrepareKey(currentDecision) !== prepared.key
    ) {
      logger.warn('PlayerPlayback', 'Rejecting stale gapless transition', {
        fromTrackId: prepared.currentTrackId,
        staleTargetTrackId: prepared.targetTrackId,
        currentTargetTrackId: currentDecision?.targetTrackId ?? null,
        nativeSeq: seq,
      });
      clearGaplessPreparedSource(false);
      if (!state.awaitingTrackLoad && getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID) {
        void advancePersonalFm(true);
        return true;
      }
      if (!state.awaitingTrackLoad && currentDecision) {
        consumeRandomNextTrack(currentDecision);
        playlistStore.consumeQueuedNextTrackIds(
          currentDecision.queuedNextTrackIdsToConsume,
          currentDecision.sourceQueueId ?? undefined,
        );
        void playTrack(currentDecision.targetTrackId, currentDecision.list, {
          sourceQueueId: currentDecision.sourceQueueId,
          // 同上：边界处回退重载若仍是当前曲目，显式从 0 起播
          ...(String(currentDecision.targetTrackId) === String(state.currentTrackId)
            ? { startTime: 0 }
            : {}),
        });
      } else if (!state.awaitingTrackLoad) {
        setPlaybackIntentPlayback(state, false);
        setEnginePlaybackStatus(state, 'paused');
        engine.pause();
      }
      return true;
    }
    clearGaplessPreparedSource(false);
    abLoop?.reset();
    logger.info('PlayerPlayback', 'Gapless transition activated', {
      fromTrackId: prepared.currentTrackId,
      targetTrackId: prepared.targetTrackId,
      nativeSeq: seq,
      sourceQueueId: prepared.sourceQueueId,
      fmOrigin: prepared.fmCandidate?.origin,
    });
    if (prepared.fmCandidate) {
      const list = playlistStore.commitPersonalFmCandidate(prepared.fmCandidate);
      if (!list) {
        void advancePersonalFm(true);
        return true;
      }
      committedFmOccurrence = prepared.fmCandidate.occurrence;
      prepared.list = list;
    }
    adoptedNativeSeqs.add(seq);
    if (adoptedNativeSeqs.size > 128)
      adoptedNativeSeqs.delete(adoptedNativeSeqs.values().next().value!);
    if (prepared.fromPersonalFm) reportFmAdvance();

    const targetTrack =
      prepared.list.find((song) => String(song.id) === prepared.targetTrackId) ?? prepared.track;
    if (!targetTrack) return false;

    // 在切换旧曲目快照之前关闭听歌事件；无缝切歌不会经过普通 ended 回调。
    onGaplessTrackEnded?.();
    consumeRandomNextTrack(currentDecision);
    const snapshot = toRawSong(targetTrack);
    playlistStore.consumeQueuedNextTrackIds(
      prepared.queuedNextTrackIdsToConsume,
      prepared.sourceQueueId ?? undefined,
    );
    state.historyLocalRecorded = false;
    state.currentTrackId = prepared.targetTrackId;
    state.playbackEnded = false;
    state.currentSourceQueueId =
      prepared.sourceQueueId ??
      playlistStore.activeQueue?.id ??
      playlistStore.activeQueueId ??
      null;
    beginPlaybackIntent(state, {
      seq: state.playbackRequestSeq,
      trackId: prepared.targetTrackId,
      sourceQueueId: state.currentSourceQueueId,
      shouldPlay: true,
    });
    state.nativeTrackSeq = prepared.nativeSeq;
    // 预加载转正不经过 beginNativeTrackLoad，同曲循环也须开启新的失败计分代次。
    state.domainAffinityAttemptSeq = (Number(state.domainAffinityAttemptSeq) || 0) + 1;
    state.supersededNativeTrackSeq = null;
    state.currentPlaylist = prepared.list;
    state.currentTrackSnapshot = snapshot;
    if (prepared.fromPersonalFm && !prepared.fmCandidate && state.currentSourceQueueId) {
      playlistStore.setActiveQueue(state.currentSourceQueueId);
    }
    playlistStore.updateQueueCurrentTrack(
      prepared.targetTrackId,
      state.currentSourceQueueId ?? playlistStore.activeQueue?.id ?? playlistStore.activeQueueId,
    );
    historyManager.resetHistoryUploadState(targetTrack);
    clearPlaybackNotice();
    applyResolvedAudioSource(targetTrack, prepared.resolved);
    if (prepared.stemMix) {
      // 过渡由原生把下一首三路分轨组转正，渲染层恢复混音会话标记
      state.stemMixStream = { trackId: String(targetTrack.id) };
    }
    engine.adoptPreparedSource(state.currentPlaybackSource ?? prepared.resolved.url);
    // Smart mixes enter the next track at its cue point, not at 0.
    state.currentTime = Number.isFinite(startTime) ? Math.max(0, startTime) : 0;
    state.currentTimeUpdatedAt = Date.now();
    state.duration = prepared.resolved.url ? engine.duration || state.duration : state.duration;
    completePlaybackIntent(state, state.playbackRequestSeq, { isPlaying: true });
    setEnginePlaybackStatus(state, 'playing', prepared.targetTrackId);
    notifyCloudHistoryStarted();
    state.awaitingTrackLoad = false;
    state.lastError = null;
    state.stallRecovering = false;
    state.autoNextAttempts = 0;
    state.autoNextSourceTrackId = prepared.targetTrackId;
    clearAutoNextTimer();
    state.climaxMarks = [];
    const isSameTrack = prepared.targetTrackId === prepared.currentTrackId;
    if (!isSameTrack) {
      state.currentAudioQualityOverride = null;
      state.currentCatalogSourceOverrideTrackId = null;
      state.currentCloudSourceOverrideTrackId = null;
    }
    if (prepared.resolved.loudness || !isSameTrack) {
      engine.adoptPreparedTrackLoudness(prepared.resolved.loudness);
    }
    engine.setLoopFile(false);
    if (prepared.fmCandidate) void playlistStore.replenishPersonalFmBuffer();

    const lyricHash = String(targetTrack.hash ?? targetTrack.id ?? '');
    if (targetTrack.lyric) {
      lyricStore.setLyric(targetTrack.lyric, lyricHash);
    } else if (lyricHash) {
      lyricStore.clear(lyricHash, '歌词加载中...');
    } else {
      lyricStore.clear('', '暂无歌词');
    }
    if (lyricHash) {
      void lyricStore.fetchLyrics(lyricHash, {
        preserveCurrent: Boolean(targetTrack.lyric),
        duration: targetTrack.duration ? targetTrack.duration * 1000 : 0,
        track: targetTrack,
      });
    }

    const mediaMeta = buildMediaMeta(targetTrack);
    if (mediaMeta) {
      engine.updateMediaMetadata({
        ...mediaMeta,
        durationMs: (targetTrack.duration || 0) * 1000,
      });
    }
    engine.updateMediaPlaybackState(buildMediaState(state));
    state.historyLocalRecorded = true;
    void useHistoryStore().recordPlay(snapshot, { source: resolveCurrentHistorySourceBit() });
    void resolver.fetchClimaxMarks(targetTrack);
    void completeEmbeddedMetadata();
    const notice = formatTrackTransitionNotice(transition, state.currentTime);
    if (notice) useToastStore().show(notice, 'info', 3200);
    return true;
  };

  const prepareGaplessNext = (options?: {
    position?: number;
    allowAtEnd?: boolean;
    requirePlaying?: boolean;
  }): Promise<void> => {
    // Gapless belongs to the source currently producing audio, not whichever queue
    // happens to be selected in the UI while that source is still playing.
    const gaplessAllowed = canAutoAdvanceGaplessly();
    const transitionMode = settingStore.effectiveTrackTransitionMode;
    if (
      !transitionPreparesNextTrack(transitionMode) ||
      !gaplessAllowed ||
      ((options?.requirePlaying ?? true) && !getPlaybackIsPlaying(state)) ||
      getPlaybackIsLoading(state)
    ) {
      if (!gaplessAllowed && (gaplessPreparingKey || gaplessPreparedSource)) {
        // 投放态下丢弃的本地预准备源不记入失效恢复表，避免残留源触发本地暂停/重载。
        clearGaplessPreparedSource(!isRemoteCastOutput());
      }
      return Promise.resolve();
    }
    if (
      stemPreparation ||
      state.awaitingTrackLoad ||
      state.pendingSettingRefresh ||
      (state.audioSourceRefreshRequestSeq != null &&
        state.audioSourceRefreshRequestSeq === state.playbackRequestSeq) ||
      state.stallRecovering ||
      state.seekTargetTime != null ||
      state.nativeSeekActive ||
      getPlaybackHasFailed(state)
    )
      return Promise.resolve();
    const position = options?.position ?? state.currentTime;
    if (state.duration <= 0 || position <= 0) return Promise.resolve();
    const remaining = state.duration - position;
    // Smart mixing analyses both tracks and may cut the current one up to ~25 s early, so
    // its prefetch window is wider than the plain gapless one.
    const prefetchWindow = Math.max(
      GAPLESS_PREFETCH_WINDOW_SECS,
      transitionPrefetchLeadSecs(transitionMode, settingStore.fadeCrossSecs),
    );
    if (remaining > prefetchWindow) return Promise.resolve();

    if (getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID) {
      void playlistStore.replenishPersonalFmBuffer();
    }

    const next = resolvePlaybackNextTrack();
    if (!next) {
      clearGaplessPreparedSource();
      return Promise.resolve();
    }
    // 当前曲与下一首必须同为三路混音会话（或同为单路）才能走过渡；
    // 单路与三路会话互换仍走完整重载，避免会话形态中途切换。
    const stemMixActive = Boolean(state.stemMixStream);
    const nextStemMix = shouldLoadStemMix(next.track);
    const stemMixTransition = stemMixActive && nextStemMix;
    // 私人 FM 走自己的切歌流程（不提交原生预准备过渡），三路混音下保持完整重载，
    // 避免走单路预解析回退时丢掉混音。
    if (
      stemMixActive !== nextStemMix ||
      (stemMixTransition && getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID)
    ) {
      clearGaplessPreparedSource();
      return Promise.resolve();
    }

    const targetTrackId = next.targetTrackId;
    const key = getGaplessPrepareKey(next);
    const attemptKey = JSON.stringify([
      getGaplessInvalidationKey(),
      key,
      transitionMode,
      settingStore.fadeCrossSecs,
    ]);
    if (timedOutGaplessPrepareKey === attemptKey) return Promise.resolve();
    if (gaplessPreparedSource?.key === key) return Promise.resolve();
    const timeoutSecs = transitionPreparationTimeoutSecs(
      transitionMode,
      remaining,
      state.playbackRate,
    );
    if (gaplessPreparingKey === key) {
      // A seek or speed change can bring EOF forward while analysis is still running.
      if (timeoutSecs <= 0) gaplessPreparingContext?.expire?.();
      return gaplessPreparingRegistration ?? Promise.resolve();
    }
    if (timeoutSecs <= 0) return Promise.resolve();
    if (gaplessPreparingKey || gaplessPreparedSource) {
      clearGaplessPreparedSource();
    }

    logger.info('PlayerPlayback', 'Gapless prepare requested', {
      currentTrackId: state.currentTrackId,
      targetTrackId,
      remaining: Number(remaining.toFixed(2)),
      timeoutSecs: Number(timeoutSecs.toFixed(2)),
    });
    gaplessPreparingKey = key;
    const requestSeq = state.playbackRequestSeq;
    const context: NonNullable<typeof gaplessPreparingContext> = {
      invalidationKey: getGaplessInvalidationKey(),
      allowCompletion: false,
    };
    gaplessPreparingContext = context;
    let registrationSettled = false;
    let settleRegistration = () => {};
    const registration = new Promise<void>((resolve) => {
      settleRegistration = () => {
        if (registrationSettled) return;
        registrationSettled = true;
        resolve();
      };
    });
    gaplessPreparingRegistration = registration;
    void (async () => {
      let requestId: number | null = null;
      let preparedCommitted = false;
      let preparationTimeout: number | null = null;
      try {
        context.expire = () => {
          if (gaplessPreparingContext !== context) return;
          logger.warn('PlayerPlayback', 'Gapless prepare timed out; using normal track change', {
            targetTrackId,
            timeoutSecs: Number(timeoutSecs.toFixed(2)),
          });
          settleRegistration();
          clearGaplessPreparedSource();
          // Reopening the same readers on every prefetch tick cannot complete this attempt.
          timedOutGaplessPrepareKey = attemptKey;
        };
        preparationTimeout = window.setTimeout(context.expire, timeoutSecs * 1000);
        requestId = await engine.beginNextSourcePreparation();
        if (gaplessPreparingContext !== context) {
          return;
        }
        if (!requestId) {
          // 原生/输出宿主拒绝登记（如投放接管传输）：同一上下文不逐帧重试，切歌仍走完整重载。
          timedOutGaplessPrepareKey = attemptKey;
          return;
        }
        gaplessPreparingRequestId = requestId;
        settleRegistration();

        let resolved: ResolvedAudioSource;
        let stemMixAuxSources: PlaybackSource[] = [];
        let auxiliaryCandidateUrls: string[][] | undefined;
        if (stemMixTransition) {
          // 三路混音过渡：下一首同样解析原声/人声/伴奏，分轨交给原生过渡期间同步混入
          const stem = await resolveStemMixSources(next.track);
          resolved = stem.original;
          const candidates = [stem.vocal, stem.accompaniment].map((source) =>
            source ? getAudioCandidateSources(source) : [],
          );
          const [vocalSource, accompanimentSource] = candidates.map((sources) => sources[0]);
          // URL 相同也必须保留两路及各自的音轨编号和全部备用地址。
          if (vocalSource && accompanimentSource) {
            stemMixAuxSources = [vocalSource, accompanimentSource];
            auxiliaryCandidateUrls = candidates.map((sources) =>
              sources.map((source) => source.url),
            );
          }
        } else {
          resolved = await resolver.resolveAudioUrl(next.track);
        }
        if (gaplessPreparingContext !== context || gaplessPreparingRequestId !== requestId) return;
        if (!resolved.url) {
          timedOutGaplessPrepareKey = attemptKey;
          logger.warn('PlayerPlayback', 'Gapless prepare skipped: empty resolved url', {
            targetTrackId,
          });
          return;
        }
        if (stemMixTransition && stemMixAuxSources.length !== 2) {
          timedOutGaplessPrepareKey = attemptKey;
          logger.warn(
            'PlayerPlayback',
            'Stem-mix transition skipped: next track stems unavailable',
            { targetTrackId },
          );
          return;
        }
        const buildPrepared = (nativeSeqValue: number | null): GaplessPreparedSource => {
          const prepared = createGaplessPreparedSource(
            next,
            key,
            resolved,
            nativeSeqValue,
            requestSeq,
          );
          if (stemMixTransition) prepared.stemMix = true;
          return prepared;
        };
        const sources = getAudioCandidateSources(resolved);
        const primarySource = sources[0] ?? normalizePlaybackSource(resolved.url);
        const sameTrack = String(next.track.id) === String(state.currentTrackId);
        const normalizationGainDb = resolved.loudness
          ? engine.getTrackLoudnessGainDb(resolved.loudness)
          : sameTrack
            ? engine.normalizationGainDb
            : 0;
        logger.info('PlayerPlayback', 'Transition loudness prepared', {
          requestId,
          currentTrackId: state.currentTrackId,
          targetTrackId,
          normalizationEnabled: engine.volumeNormalizationEnabled,
          referenceLufs: settingStore.volumeNormalizationLufs,
          currentGainDb: engine.normalizationGainDb,
          nextGainDb: normalizationGainDb,
          nextLoudness: resolved.loudness ?? null,
          gainSource: resolved.loudness
            ? 'track-metadata'
            : sameTrack
              ? 'same-track-cache'
              : 'missing-metadata-unity',
        });
        const nativeSeq = primarySource
          ? await engine
              .prepareNextSource(
                primarySource,
                requestId,
                normalizationGainDb,
                stemMixTransition ? stemMixAuxSources : undefined,
                ...(auxiliaryCandidateUrls !== undefined ? [auxiliaryCandidateUrls] : []),
              )
              .catch((error: unknown) => {
                logger.warn('PlayerPlayback', 'Native gapless prepare failed:', error);
                return null;
              })
          : null;
        if (gaplessPreparingContext !== context || gaplessPreparingRequestId !== requestId) {
          if (nativeSeq !== null) {
            rememberInvalidatedGaplessSource(
              buildPrepared(nativeSeq),
              context.allowCompletion ? context.invalidationKey : undefined,
            );
          }
          return;
        }
        if (stemMixTransition && nativeSeq === null) {
          // 全部候选都失败后，同一准备上下文不逐帧重复下载，切歌时仍走完整重载。
          timedOutGaplessPrepareKey = attemptKey;
          // 原生拒绝了三路混音过渡：不保留单路预准备，切歌时完整重载三路
          logger.warn(
            'PlayerPlayback',
            'Stem-mix transition prepare refused by native; using full track change',
            { targetTrackId },
          );
          return;
        }
        logger.info('PlayerPlayback', 'Gapless prepare completed', {
          targetTrackId,
          nativeSeq,
          stemMix: stemMixTransition,
        });
        gaplessPreparedSource = buildPrepared(nativeSeq);
        preparedCommitted = true;
      } catch (error) {
        if (gaplessPreparingContext === context) {
          // 解析异常同样不逐 tick 重试刷日志，避免断网时打满请求；正常切歌不受此键限制。
          timedOutGaplessPrepareKey = attemptKey;
          logger.warn('PlayerPlayback', 'Prepare gapless next source failed:', error);
        }
      } finally {
        if (preparationTimeout !== null) window.clearTimeout(preparationTimeout);
        settleRegistration();
        if (requestId && !preparedCommitted) {
          engine.cancelNextSourcePreparation(requestId);
        }
        if (gaplessPreparingContext === context && gaplessPreparingRequestId === requestId) {
          gaplessPreparingKey = '';
          gaplessPreparingRequestId = null;
          gaplessPreparingRegistration = null;
          gaplessPreparingContext = null;
        }
      }
    })();
    return registration;
  };

  const skipToNextAfterFailure = async () => {
    const { sourceQueueId, sourceQueue, list } = getPlaybackSourceContext();
    if (sourceQueue) playlistStore.syncQueuedNextTrackIds(sourceQueue.id);
    if (sourceQueueId === DISCOVER_QUEUE_ID) {
      await next({ preserveFailureChain: true });
      return;
    }
    if (sourceQueueId === PERSONAL_FM_QUEUE_ID) {
      if (pendingFmLoad?.requestSeq === state.playbackRequestSeq) {
        if (pendingFmLoad.candidate.sessionEpoch !== playlistStore.personalFmSessionEpoch) {
          stop();
          return;
        }
        playlistStore.skipFailedPersonalFmCandidate(pendingFmLoad.candidate);
      }
      await advancePersonalFm(false, false, true);
      return;
    }
    if (list.length === 0 || !state.currentTrackId) return;

    const currentIndex = list.findIndex((song) => String(song.id) === String(state.currentTrackId));
    let nextIndex = -1;

    if (state.playMode === 'random') {
      nextIndex = pickRandomIndex(list.length, currentIndex);
      if (!isPlayableSong(list[nextIndex]))
        nextIndex = findPlayableIndex(list, nextIndex, true, false);
    } else {
      nextIndex = findPlayableIndex(list, Math.max(0, currentIndex), true, false);
    }

    const nextSong = nextIndex >= 0 ? list[nextIndex] : null;
    if (!nextSong) return;

    return playTrack(String(nextSong.id), list, {
      preserveFailureChain: true,
      sourceQueueId,
    });
  };

  const scheduleAutoNext = () => {
    if (state.autoNextSuppressed || !settingStore.autoNext || !state.currentTrackId) return;
    const { list, sourceQueueId } = getPlaybackSourceContext();
    const isFm = sourceQueueId === PERSONAL_FM_QUEUE_ID || sourceQueueId === DISCOVER_QUEUE_ID;
    if (list.length <= 1 && !isFm) return;

    const currentTrackId = String(state.currentTrackId);
    const maxAttempts = Math.max(0, Math.floor(settingStore.autoNextMaxAttempts || (isFm ? 3 : 0)));
    if (maxAttempts > 0 && state.autoNextAttempts >= maxAttempts) return;

    clearAutoNextTimer();
    const delayMs = Math.max(0, Math.floor((settingStore.autoNextDelaySeconds || 0) * 1000));
    state.autoNextTimer = window.setTimeout(() => {
      state.autoNextTimer = null;
      if (
        String(state.currentTrackId ?? '') !== currentTrackId ||
        getPlaybackIsPlaying(state) ||
        getPlaybackIsLoading(state)
      )
        return;
      state.autoNextAttempts += 1;
      void skipToNextAfterFailure();
    }, delayMs);
  };

  /** 队列自己带出来的详情页归属：只有这次播放确实来自该队列才认，避免上一次的归属残留到别处。 */
  const queueResumeClaim = (queueId: string | null | undefined) => {
    const id = queueId == null ? '' : String(queueId);
    if (!id) return null;
    const queue = playlistStore.playbackQueues.find((item) => item.id === id);
    return queue?.resumeScope ?? null;
  };

  const playTrack = async (
    id: string,
    playlist?: Song[],
    options?: {
      preserveFailureChain?: boolean;
      autoPlay?: boolean;
      sourceQueueId?: string | null;
      preResolved?: ResolvedAudioSource;
      /** 省略表示该预解析结果已经经过 transform（例如无缝播放预加载）。 */
      preResolvedStage?: PluginAudioSourceTransformStage;
      /** 预解析地址加载失败后，重新执行一次完整音源解析链。 */
      fallbackOnPreResolvedFailure?: boolean;
      onPreResolvedFailure?: (reason: string) => void;
      fmCandidate?: PersonalFmCandidate;
      /** 详情页点播带的续播认领；不带就说明这次播放不属于任何桶。 */
      resumeClaim?: ResumeClaim | null;
      /** AB 循环内部重开当前曲目时保留已打点区间。 */
      preserveAbLoop?: boolean;
      /** 覆盖续播位置（秒）：AB 循环重开当前曲目时从 A 点加载，自然播完重播同一首时传 0 从头开始。 */
      startTime?: number;
    },
  ) => {
    const requestSeq = ++state.playbackRequestSeq;
    cancelStemMixPreparation();
    state.mvAudioFallbackFailureReason = '';
    deferredPreResolvedFallback = null;
    fmAdvanceId++;
    pendingFmLoad = options?.fmCandidate ? { requestSeq, candidate: options.fmCandidate } : null;
    if (!options?.fmCandidate) committedFmOccurrence = null;
    state.historyLocalRecorded = false;
    const recordLocalHistoryOnce = (song: Song) => {
      if (requestSeq !== state.playbackRequestSeq) return;
      if (state.historyLocalRecorded) return;
      state.historyLocalRecorded = true;
      void useHistoryStore().recordPlay(song, { source: resolveCurrentHistorySourceBit() });
    };
    const sourceList = playlist
      ? toRawSongList(playlist)
      : (playlistStore.activeQueue?.songs ?? playlistStore.defaultList);
    const resolvedId = String(id);
    clearAutoNextTimer();
    if (!options?.preserveFailureChain) {
      state.autoNextAttempts = 0;
      state.autoNextSourceTrackId = null;
    }
    if (String(state.currentTrackId ?? '') !== resolvedId) {
      state.currentAudioQualityOverride = null;
      state.currentCatalogSourceOverrideTrackId = null;
      state.currentCloudSourceOverrideTrackId = null;
    }
    const track =
      sourceList.find((s) => String(s.id) === resolvedId) ||
      playlistStore.favorites.find((s) => String(s.id) === resolvedId);

    if (!track) return;
    if (!options?.preserveAbLoop) abLoop?.reset();
    // 认领只属于真正起播的这次：找不到曲目就不动认领与静音，旧曲目的写入继续走它原来的线。
    // 认领只在这次起播有效：详情页点播会带；队列上记着归属的（详情页起播那次写下的），
    // 在同一队列里点别的歌、上一首下一首也接着认，否则整张连播会掉回单曲线。
    state.resumeClaim = options?.resumeClaim ?? queueResumeClaim(options?.sourceQueueId ?? null);
    // 新的起播就是新的一次播放：上次删卡留下的静音不再适用。
    state.resumeClaimMuted = null;
    const sourceQueueId =
      options?.sourceQueueId ??
      playlistStore.activeQueue?.id ??
      playlistStore.activeQueueId ??
      null;
    state.currentSourceQueueId = sourceQueueId;
    // 重启后从恢复队列起播：scopeMetaCache 是会话内存，重启即空，这条线第一次写进度时
    // 按认领新建的桶会拿到空名字/空封面。队列自带归属且桶还没有名字时，用队列标题/封面
    // 兜底登记（队列标题就是详情页建队列时写的实体名，不算更差的 meta）；桶已有名字就
    // 不调用——registerResumeScope 的合并语义是非空即覆盖，不能拿兜底值盖掉详情页写的。
    const ownedQueue = sourceQueueId
      ? playlistStore.playbackQueues.find((item) => item.id === sourceQueueId)
      : undefined;
    const ownedScope = ownedQueue?.resumeScope ?? null;
    if (ownedQueue && ownedScope) {
      const bucket = state.resumeScopes.find(
        (item) => item.kind === ownedScope.kind && item.id === ownedScope.id,
      );
      if (!bucket || !bucket.name) {
        registerResumeScope(state, ownedScope.kind, ownedScope.id, {
          name: ownedQueue.title,
          cover: ownedQueue.coverUrl,
        });
      }
    }
    // 真正起播也算一次队列使用（对齐上游 markActiveUsed）：使用记录按账号隔离，
    // 避免“最近常听”把上个账号打开的队列算到当前账号头上。起播路径不会整份持久化
    // 队列元数据，这里补一次 meta 写，把账号使用序号落库。
    const usageQueue = playlistStore.recordPlaybackQueueUsage(sourceQueueId);
    if (usageQueue) playlistStore.persistQueueMetaToStorage(usageQueue);
    if (!options?.preResolved) clearGaplessPreparedSource();

    if (!isPlayableSong(track)) {
      state.lastError = 'track-not-playable';
      state.currentTrackSnapshot = toRawSong(track);
      state.currentTrackId = resolvedId;
      state.currentPlaylist = sourceList;
      showPlaybackNotice('track-not-playable', track);
      applyFailedPlaybackState();
      if (settingStore.autoNext && sourceList.length > 0) {
        state.autoNextSourceTrackId = resolvedId;
        scheduleAutoNext();
      }
      return;
    }

    const autoPlay = options?.autoPlay ?? true;
    const snapshot = toRawSong(track);

    // Cancel old opens/play/fades before resolving the URL, retaining the output device.
    engine.beginSourceChange();
    engine.setPlaybackRate(state.playbackRate);

    state.currentTrackId = resolvedId;
    state.currentTrackSnapshot = snapshot;
    historyManager.resetHistoryUploadState(track);
    state.currentPlaylist = sourceList;
    if (!options?.fmCandidate)
      playlistStore.updateQueueCurrentTrack(
        resolvedId,
        state.currentSourceQueueId ?? playlistStore.activeQueue?.id ?? playlistStore.activeQueueId,
      );
    state.currentAudioUrl = '';
    state.currentPlaybackSource = null;
    state.currentAudioCandidateUrls = [];
    state.currentAudioCandidateSources = [];
    state.currentAudioCandidateIndex = -1;
    state.currentResolvedAudioQuality = null;
    state.currentResolvedAudioEffect = 'none';
    state.currentResolvedAudioLoudness = null;
    state.currentResolvedSourceKind = track.source === 'cloud' ? 'cloud' : 'catalog';
    state.currentDomainAffinity = null;
    // 记录线归属：只有「这次播放的列表就是这个队列」时才算该队列对应的详情页，
    // 否则一律按单曲播放。以前从 activeQueue 兜底推断，导致在搜索里播一首歌会沿用
    // 上次打开过的有声/专辑页队列，把这单曲顶到那条记录线上。
    // 有记录线就接着上次的位置播：≥30 秒（RESUME_MIN_DURATION_SEC）的内容都会记，
    // 长内容记在桶线上，普通歌曲记在 single 上；不足 30 秒、或已经放到结尾的不记。
    const resumeEntry = resolveResumeEntry(state, {
      albumId: track.albumId ?? null,
      ...resumeOwnership(track, state.currentSourceQueueId),
      // 认领优先用这次起播带的；没有就退回队列上记着的归属（重启恢复的队列没有起播认领）
      claim: activeResumeClaim(
        state,
        resumeClaimFromQueues(playlistStore.playbackQueues, state.currentSourceQueueId),
      ),
    });
    state.currentTime =
      typeof options?.startTime === 'number' && Number.isFinite(options.startTime)
        ? Math.max(0, options.startTime)
        : resolveResumePosition(state, resolvedId, Number(track.duration) || 0, resumeEntry);
    state.currentTimeUpdatedAt = Date.now();
    state.duration = 0;
    beginPlaybackIntent(state, {
      seq: requestSeq,
      trackId: resolvedId,
      sourceQueueId: state.currentSourceQueueId,
      shouldPlay: autoPlay,
    });
    state.lastError = null;
    state.stallRecovering = false;
    // 开启切歌加载护栏：在新文件 file-loaded 之前丢弃上一首的残留进度回报
    beginNativeTrackLoad(state);
    clearPlaybackNotice();
    state.climaxMarks = [];

    consumePlayedQueuedNextTrack(playlistStore, id, sourceQueueId);

    const lyricHash = String(track.hash ?? track.id ?? '');
    const initialLyricAlbumAudioId = String(track.albumAudioId ?? track.mixSongId ?? '');
    if (track.lyric) {
      lyricStore.setLyric(track.lyric, lyricHash);
    } else if (lyricHash) {
      lyricStore.clear(lyricHash, '歌词加载中...');
    } else {
      lyricStore.clear('', '暂无歌词');
    }

    if (lyricHash) {
      void lyricStore.fetchLyrics(lyricHash, {
        preserveCurrent: Boolean(track.lyric),
        duration: track.duration ? track.duration * 1000 : 0,
        track,
      });
    }

    const pendingMediaMeta = buildMediaMeta(track);
    if (pendingMediaMeta) {
      engine.updateMediaMetadata({
        ...pendingMediaMeta,
        durationMs: (track.duration || 0) * 1000,
      });
    }
    // 切歌期间不发送 Paused 状态，避免蓝牙耳机多点连接将音频路由切走
    // 保持上一首的 Playing 状态，直到新歌开始播放或加载失败
    if (autoPlay) {
      engine.updateMediaPlaybackState(buildMediaState(state));
    }

    if (requestSeq !== state.playbackRequestSeq) return;

    let resolved: ResolvedAudioSource;
    // 听歌房间等预解析起播沿用既定单路音源，不做三路混音替换。
    const stemMixRequested = !options?.preResolved && shouldLoadStemMix(track);
    // 分轨解析立即并行开始，但原声起播不等待分轨接口、音轨探测或辅助轨 seek。
    const pendingStems = stemMixRequested ? resolveStemTracksCached(track) : undefined;
    let usedPreResolvedSource = false;
    try {
      if (stemMixRequested) {
        resolved = await resolver.resolveAudioUrl(track, { effect: 'none' });
      } else if (options?.preResolved && options.preResolvedStage) {
        const transformed = await resolver.transformAudioSource(
          track,
          options.preResolved,
          options.preResolvedStage,
        );
        if (transformed) {
          resolved = transformed;
          usedPreResolvedSource = true;
        } else {
          // transform 主动拒绝后得到的是正常 resolver 结果，不再属于预解析源，
          // 因而不注册“预解析失败后再解析一次”的重复兜底。
          resolved = await resolver.resolveAudioUrl(track);
        }
      } else {
        resolved = options?.preResolved ?? (await resolver.resolveAudioUrl(track));
        usedPreResolvedSource = Boolean(options?.preResolved);
      }
    } catch (error) {
      logger.error('PlayerPlayback', 'Resolve track source failed:', error);
      if (requestSeq !== state.playbackRequestSeq) return;
      if (await recoverAudioSource({ audioUrlUnavailable: true, error })) return;
      if (requestSeq !== state.playbackRequestSeq) return;
      state.lastError = 'audio-url-unavailable';
      showPlaybackNotice('audio-url-unavailable', track, error);
      applyFailedPlaybackState();
      if (settingStore.autoNext && sourceList.length > 0) {
        state.autoNextSourceTrackId = resolvedId;
        scheduleAutoNext();
      }
      return;
    }
    if (requestSeq !== state.playbackRequestSeq) return;

    const resolvedLyricAlbumAudioId = String(track.albumAudioId ?? track.mixSongId ?? '');
    if (
      options?.fmCandidate &&
      options.fmCandidate.sessionEpoch !== playlistStore.personalFmSessionEpoch
    ) {
      stop();
      return;
    }
    if (lyricHash && resolvedLyricAlbumAudioId !== initialLyricAlbumAudioId) {
      void lyricStore.fetchLyrics(lyricHash, {
        force: true,
        duration: track.duration ? track.duration * 1000 : 0,
        albumAudioId: track.albumAudioId ?? track.mixSongId,
        track,
      });
    }

    // privilege/lite 比 /audio 多返回封面和标准 album_audio_id。
    // 音源解析完成后刷新一次媒体元数据，播放器封面无需等到下次切歌。
    const resolvedMediaMeta = buildMediaMeta(track);
    if (resolvedMediaMeta) {
      engine.updateMediaMetadata({
        ...resolvedMediaMeta,
        durationMs: (track.duration || 0) * 1000,
      });
    }

    if (!resolved.url) {
      if (await recoverAudioSource({ audioUrlUnavailable: true })) return;
      if (requestSeq !== state.playbackRequestSeq) return;
      state.lastError = 'audio-url-unavailable';
      state.currentTrackSnapshot = toRawSong(track);
      state.currentTrackId = resolvedId;
      state.currentPlaylist = sourceList;
      showPlaybackNotice('audio-url-unavailable', track, resolved.failureReason);
      applyFailedPlaybackState();
      if (settingStore.autoNext && sourceList.length > 0) {
        state.autoNextSourceTrackId = resolvedId;
        scheduleAutoNext();
      }
      return;
    }

    applyResolvedAudioSource(track, resolved);
    if (usedPreResolvedSource && options?.fallbackOnPreResolvedFailure) {
      deferredPreResolvedFallback = {
        requestSeq,
        trackId: resolvedId,
        onFailure: options.onPreResolvedFailure,
        consumed: false,
      };
    }

    try {
      // 恢复位置随加载一起下发原生：定位发生在首段 PCM 之前，使首次定位的网络等待
      // 同样受启动预算约束，避免先解码 0 秒首帧后再发起独立 seek 等满 seek 超时。
      // 0.5 秒只是「没必要为这点偏差再定位」的门槛；回倒的 3 秒是
      // RESUME_REWIND_SEC 在 resolveResumePosition 里已经算完的结果，这里不再减。
      const resumeStartPosition = state.currentTime > 0.5 ? state.currentTime : undefined;
      await engine.setSource(state.currentPlaybackSource ?? resolved.url, {
        force: true,
        startPosition: resumeStartPosition,
      });
      if (requestSeq !== state.playbackRequestSeq) return;
      if (
        options?.fmCandidate &&
        options.fmCandidate.sessionEpoch !== playlistStore.personalFmSessionEpoch
      ) {
        stop();
        return;
      }
      engine.applyTrackLoudness(resolved.loudness);
      engine.setLoopFile(false);
      // 开始播放淡入时长对齐 EchoMusicNext：0–3000 ms，默认 400 ms；设为 0 直接播放不走淡入
      const volumeFadeMs = settingStore.volumeFade
        ? clampNumber(settingStore.volumeFadeTime ?? 400, 0, 3000)
        : 0;
      if (autoPlay) {
        if (volumeFadeMs > 0) {
          await engine.play({ fadeIn: true, fadeDurationMs: volumeFadeMs });
        } else {
          await engine.play();
        }
      }
      if (requestSeq !== state.playbackRequestSeq) return;

      // 在 engine.play() 成功后立即记录本地历史，使用闭包捕获的 snapshot
      // 避免因 player end-file 事件竞态导致 state.currentTrackSnapshot 被下一首覆盖
      if (!(await recoverFailedFmCommit(requestSeq, options?.preserveFailureChain))) return;
      recordLocalHistoryOnce(snapshot);

      state.autoNextAttempts = 0;
      state.autoNextSourceTrackId = String(track.id);
      clearAutoNextTimer();
      if (!state.duration && !engine.duration && track.duration) state.duration = track.duration;
      // 关闭淡入或时长为 0 时没有 playWithFade 负责写入目标音量，这里补齐当前音量
      if (!autoPlay || volumeFadeMs <= 0) engine.setVolume(state.volume);
      if (!autoPlay) {
        completePlaybackIntent(state, requestSeq, { isPlaying: false });
        setEnginePlaybackStatus(state, 'paused', resolvedId);
        engine.updateMediaPlaybackState(buildStoppedPlaybackState(state));
      } else {
        completePlaybackIntent(state, requestSeq, { isPlaying: true });
        setEnginePlaybackStatus(state, 'playing', resolvedId);
        notifyCloudHistoryStarted();
      }
      logger.info('PlayerPlayback', 'Track playback committed', {
        trackId: resolvedId,
        requestSeq,
        nativeTrackSeq: state.nativeTrackSeq,
        autoPlay,
      });
      if (stemMixRequested) void prepareStemMix(track, requestSeq, pendingStems);
      void resolver.fetchClimaxMarks(track);
    } catch (error) {
      logger.error('PlayerPlayback', 'Play track failed:', error);
      if (requestSeq !== state.playbackRequestSeq) return;
      const handledOutputError = await handleOutputDeviceError?.(
        normalizePlayerErrorPayload(error),
      );
      if (requestSeq !== state.playbackRequestSeq) return;
      if (handledOutputError) {
        engine.updateMediaPlaybackState(buildMediaState(state));
        return;
      }
      if (
        await recoverAudioSource({
          error,
          reason: 'play-track-failed',
          trackId: resolvedId,
          autoPlay,
        })
      ) {
        return;
      }
      if (requestSeq !== state.playbackRequestSeq) return;
      state.lastError = 'playback-failed';
      showPlaybackNotice('playback-failed', track, error);
      applyFailedPlaybackState({ keepResolvedSource: true });
      if (settingStore.autoNext && sourceList.length > 0) {
        state.autoNextSourceTrackId = resolvedId;
        scheduleAutoNext();
      }
    }
  };

  // 按播放键接着播这一首要能把续播卡亮一下（播放条、任务栏歌词、媒体键最终都走这里）：
  // 播放中暂停再点、冷启动第一次点、播完之后再点，三条路都算。
  // 详情页有自己的常驻卡，那边不弹，也不打断它；普通卡再触发一次就顶替（内容和 10 秒重新算）。
  const showResumeCard = () => {
    if (resumeHintState.persistent) return;
    // 认路由元信息而不是写死路由名：详情页改名后这里不会静默失效、重复弹卡。
    if (router.currentRoute.value.meta?.resumeHintCardHost) {
      return;
    }
    // 歌单桶只认「当前队列就是这个歌单」：歌本身查不出所属歌单，不猜
    const queueId = String(
      state.currentSourceQueueId ??
        playlistStore.activeQueue?.id ??
        playlistStore.activeQueueId ??
        '',
    );
    maybeShowResumeHint(
      state.currentTrackSnapshot,
      state.resumeScopes ?? [],
      (scope) =>
        resumeRecordForScope(state, {
          kind: (scope.kind ?? 'audiobook') as ResumeScopeKind,
          id: String(scope.id ?? ''),
          trackId: String(scope.trackId ?? ''),
        }),
      { queueId },
    );
  };

  const togglePlay = async () => {
    if (state.isResuming) return;

    if (!state.currentTrackId) {
      if (playlistStore.activeQueue?.id === PERSONAL_FM_QUEUE_ID) {
        await playPersonalFmTrack();
        return;
      }
      if ((playlistStore.activeQueue?.songs.length ?? playlistStore.defaultList.length) > 0) {
        const activeSongs = playlistStore.activeQueue?.songs ?? playlistStore.defaultList;
        let firstTrackIndex = 0;
        if (state.playMode === 'random')
          firstTrackIndex = Math.floor(Math.random() * activeSongs.length);
        const playableIndex = findPlayableIndex(activeSongs, firstTrackIndex, true, true);
        if (playableIndex !== -1) playTrack(activeSongs[playableIndex].id, activeSongs);
      }
      return;
    }

    if (getPlaybackIsPlaying(state)) {
      fmAdvanceId++;
      setPlaybackIntentPlayback(state, false);
      settingStore.syncPreventSleep(false);
      engine.updateMediaPlaybackState(buildMediaState(state));
      engine.pause().catch((err) => logger.error('PlayerPlayback', 'Pause failed', err));
      setEnginePlaybackStatus(state, 'paused');
      return;
    }

    if (!engine.source || state.playbackEnded) {
      const { sourceQueueId, list } = getPlaybackSourceContext();
      if (sourceQueueId === PERSONAL_FM_QUEUE_ID) {
        await playPersonalFmTrack(state.currentTrackSnapshot ?? undefined);
        return;
      }
      showResumeCard();
      await playTrack(state.currentTrackId, list, { sourceQueueId });
      return;
    }

    showResumeCard();

    // 直播流暂停恢复 = 重新加入直播：直播源的分片窗口已随时间前移，旧连接内容过期，
    // 重走解析加载拿到新鲜 URL（对齐 next 版"恢复即重新加入"语义）。
    if (state.isLiveStream) {
      const { sourceQueueId, list } = getPlaybackSourceContext();
      await playTrack(state.currentTrackId, list, { sourceQueueId });
      return;
    }

    state.isResuming = true;
    setPlaybackIntentPlayback(state, true);
    settingStore.syncPreventSleep(true);
    engine.updateMediaPlaybackState(buildMediaState(state));
    const resumeSeq = state.playbackRequestSeq;
    const resumeTrackId = state.currentTrackId;
    const isCurrentResume = () =>
      resumeSeq === state.playbackRequestSeq &&
      String(state.currentTrackId ?? '') === String(resumeTrackId ?? '');

    try {
      const timeoutMs = (settingStore.playResumeTimeout ?? 5) * 1000;
      await engine.play({ timeoutMs: timeoutMs > 0 ? timeoutMs : undefined });
      if (!isCurrentResume()) return;
      setEnginePlaybackStatus(state, 'playing');
      notifyCloudHistoryStarted();
    } catch (error) {
      if (!isCurrentResume()) return;
      setPlaybackIntentPlayback(state, false);
      const handledOutputError = await handleOutputDeviceError?.(
        normalizePlayerErrorPayload(error),
      );
      if (!isCurrentResume()) return;
      if (handledOutputError) {
        engine.updateMediaPlaybackState(buildMediaState(state));
        return;
      }
      try {
        await playTrack(state.currentTrackId);
      } catch {
        /* ignore */
      }
    } finally {
      state.isResuming = false;
    }
  };

  let lastSeekBlockedToastAt = 0;
  const seek = (time: number): Promise<void> => {
    if (!Number.isFinite(time)) return Promise.resolve();
    // 直播流时间轴不可 seek，直接忽略（引擎层同样有门禁）
    if (state.isLiveStream) return Promise.resolve();
    const seekDisabledReason = getSeekDisabledReason?.() ?? null;
    if (seekDisabledReason) {
      // 不调用 engine.seek，避免向主进程发送必败的 player:seek IPC 产生报错堆栈；给 UI 节流提示。
      const now = Date.now();
      if (now - lastSeekBlockedToastAt >= 2500) {
        lastSeekBlockedToastAt = now;
        useToastStore().show(seekDisabledReason, 'info', 3000);
      }
      return Promise.resolve();
    }
    const reattachStems = Boolean(stemPreparation);
    cancelStemMixPreparation();
    fmAdvanceId++;
    const effectiveDuration = engine.duration > 0 ? engine.duration : state.duration;
    const targetTime = Math.max(0, Math.min(effectiveDuration, time));
    const dispatchSeq = ++seekDispatchSeq;
    const seekTrackId = state.currentTrackId;
    const seekRequestSeq = state.playbackRequestSeq;
    clearGaplessPreparedSource();
    state.seekTargetTime = targetTime;
    state.seekTimestamp = Math.max(Date.now(), state.seekTimestamp + 1);
    state.currentTime = targetTime;
    state.currentTimeUpdatedAt = state.seekTimestamp;

    // 当 seek 目标接近结尾时（按当前倍速折算后距结尾 < 2 秒），不忽略 EOF 事件，
    // 否则高倍速下或常规临近结尾播放完毕后不会触发 AB 循环重播或自动切下一首
    const remaining = effectiveDuration - targetTime;
    const playbackRate =
      Number.isFinite(state.playbackRate) && state.playbackRate > 0 ? state.playbackRate : 1;
    const remainingWallSecs = remaining / playbackRate;
    const nearEnd =
      effectiveDuration > 0 && remainingWallSecs < GAPLESS_SEEK_REGISTRATION_WINDOW_SECS;
    state.recentSeekIgnoreEnd = !nearEnd;
    if (!nearEnd) {
      window.setTimeout(() => {
        if (dispatchSeq === seekDispatchSeq) state.recentSeekIgnoreEnd = false;
      }, 800);
    }
    // User transport takes priority over background transition analysis.
    const seekPromise = engine.seek(targetTime);
    let shouldPrepare = false;
    engine.updateMediaPlaybackState(buildMediaState(state), { forceTimeline: true });
    return seekPromise
      .then(() => {
        if (
          dispatchSeq === seekDispatchSeq &&
          seekRequestSeq === state.playbackRequestSeq &&
          seekTrackId === state.currentTrackId &&
          (effectiveDuration <= 0 || targetTime < effectiveDuration)
        ) {
          state.playbackEnded = false;
          shouldPrepare = true;
        }
      })
      .finally(() => {
        // 只有最新 seek 命令的完成才能结束 UI 生命周期；被覆盖的旧请求不得
        // 清理新目标。这里依赖命令完成事件，不依赖超时。
        if (
          dispatchSeq === seekDispatchSeq &&
          seekRequestSeq === state.playbackRequestSeq &&
          seekTrackId === state.currentTrackId
        ) {
          state.seekTargetTime = null;
          state.nativeSeekActive = false;
          state.nativeSeekGeneration = null;
          if (shouldPrepare) {
            if (reattachStems && state.currentTrackSnapshot) {
              void prepareStemMix(state.currentTrackSnapshot, seekRequestSeq);
            } else {
              void prepareGaplessNext({ position: targetTime, requirePlaying: false });
            }
          }
        }
      });
  };

  const pushShuffleHistory = (trackId: string | null) => {
    if (!trackId) return;
    const MAX_SHUFFLE_HISTORY = 100;
    state.shuffleHistory.push(trackId);
    if (state.shuffleHistory.length > MAX_SHUFFLE_HISTORY) {
      state.shuffleHistory = state.shuffleHistory.slice(-MAX_SHUFFLE_HISTORY);
    }
  };

  const playPersonalFmTrack = async (
    selected?: Song,
    preserveFailureChain = false,
    preResolved?: ResolvedAudioSource,
    automatic = false,
  ) => {
    const advanceId = ++fmAdvanceId;
    const requestSeq = state.playbackRequestSeq;
    if (automatic && state.autoNextSuppressed) return;
    if (!playlistStore.getQueueById(PERSONAL_FM_QUEUE_ID)) {
      const ready = await playlistStore.startPersonalFm({
        isCurrent: () =>
          advanceId === fmAdvanceId &&
          requestSeq === state.playbackRequestSeq &&
          (!automatic || !state.autoNextSuppressed),
      });
      if (!ready || advanceId !== fmAdvanceId || requestSeq !== state.playbackRequestSeq) return;
    }
    const epoch = playlistStore.personalFmSessionEpoch;
    const occurrence = `${fmOccurrence()}:${advanceId}`;
    let candidate = playlistStore.peekNextPersonalFmCandidate(
      getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID
        ? String(state.currentTrackId ?? '')
        : null,
      occurrence,
      selected,
    );
    if (!candidate && !selected) {
      await playlistStore.replenishPersonalFmBuffer();
      if (
        advanceId !== fmAdvanceId ||
        epoch !== playlistStore.personalFmSessionEpoch ||
        requestSeq !== state.playbackRequestSeq ||
        (automatic && state.autoNextSuppressed)
      )
        return;
      if (getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID && fmForeignQueues().length > 0) {
        await advancePersonalFm(automatic, false, preserveFailureChain);
        return;
      }
      candidate = playlistStore.peekNextPersonalFmCandidate(
        getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID
          ? String(state.currentTrackId ?? '')
          : null,
        occurrence,
      );
    }
    if (!candidate) {
      if (getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID) stop();
      showPlaybackNotice('audio-url-unavailable');
      return;
    }
    const queue = playlistStore.getQueueById(PERSONAL_FM_QUEUE_ID);
    if (!queue) return;
    const list = queue.songs.some((song) => String(song.id) === String(candidate.track.id))
      ? queue.songs.slice()
      : [...queue.songs, candidate.track];
    await playTrack(String(candidate.track.id), list, {
      sourceQueueId: PERSONAL_FM_QUEUE_ID,
      fmCandidate: candidate,
      preserveFailureChain,
      preResolved,
      fallbackOnPreResolvedFailure: Boolean(preResolved),
    });
  };

  const advancePersonalFm = async (
    natural = false,
    disliked = false,
    preserveFailureChain = false,
  ) => {
    if (
      getPlaybackSourceQueueId() !== PERSONAL_FM_QUEUE_ID ||
      (natural && state.autoNextSuppressed)
    )
      return;
    const advanceId = ++fmAdvanceId;
    const epoch = playlistStore.personalFmSessionEpoch;
    const requestSeq = state.playbackRequestSeq;
    const isCurrent = () =>
      advanceId === fmAdvanceId &&
      epoch === playlistStore.personalFmSessionEpoch &&
      requestSeq === state.playbackRequestSeq &&
      (!natural || !state.autoNextSuppressed) &&
      getPlaybackSourceQueueId() === PERSONAL_FM_QUEUE_ID;
    if (getPlaybackHasFailed(state) && pendingFmLoad?.requestSeq === requestSeq) {
      playlistStore.skipFailedPersonalFmCandidate(pendingFmLoad.candidate);
    }
    const nextCandidate = playlistStore.peekNextPersonalFmCandidate(
      String(state.currentTrackId ?? ''),
      `${fmOccurrence()}:${advanceId}`,
    );
    const decision = !disliked ? resolvePlaybackNextTrack() : null;
    const prepared = decision ? takeGaplessPreparedSource(decision) : null;
    reportFmAdvance(disliked ? 'garbage' : 'play', natural);
    clearAutoNextTimer();
    clearGaplessPreparedSource();
    if (disliked) {
      // Stop the disliked audio immediately, even if fetching the next song is slow.
      engine.beginSourceChange();
      if (state.currentTrackId)
        playlistStore.removeFromQueue(String(state.currentTrackId), PERSONAL_FM_QUEUE_ID);
    }
    for (const queued of fmForeignQueues()) {
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          playlistStore.ensurePlaybackQueueSongsLoaded(queued.id),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Queued-next load timed out')), 10_000);
          }),
        ]).finally(() => clearTimeout(timer));
      } catch (error) {
        if (!isCurrent()) return;
        logger.warn('PlayerPlayback', 'FM queued-next load failed:', error);
        stop();
        showPlaybackNotice('audio-url-unavailable');
        return;
      }
      if (!isCurrent()) return;
      const queue = playlistStore.getQueueById(queued.id);
      if (!queue) continue;
      const decision = resolveQueuedNextTrackDecision({
        tracks: queue.songs,
        currentTrackId: state.currentTrackId,
        queuedNextTrackIds: queue.queuedNextTrackIds,
        getTrackId: (song) => song.id,
        isPlayable: isPlayableSong,
      });
      if (!decision) continue;
      if (decision.reason === 'cleanup') {
        playlistStore.consumeQueuedNextTrackIds(decision.queuedNextTrackIdsToConsume, queue.id);
        continue;
      }
      const usablePrepared =
        prepared && !prepared.stemMix && prepared.targetTrackId === decision.targetTrackId
          ? prepared
          : null;
      const playback = playTrack(decision.targetTrackId, queue.songs.slice(), {
        sourceQueueId: queue.id,
        preserveFailureChain,
        preResolved: usablePrepared?.resolved,
        fallbackOnPreResolvedFailure: Boolean(usablePrepared),
      });
      playlistStore.setActiveQueue(queue.id);
      await playback;
      return;
    }
    if (!isCurrent()) return;
    await playPersonalFmTrack(
      disliked ? nextCandidate?.track : undefined,
      preserveFailureChain,
      !prepared?.stemMix &&
        prepared?.fmCandidate &&
        prepared.targetTrackId === String(nextCandidate?.track.id ?? '')
        ? prepared.resolved
        : undefined,
      natural,
    );
  };

  const dislikePersonalFm = async () => {
    if (getPlaybackSourceQueueId() !== PERSONAL_FM_QUEUE_ID || !state.currentTrackId) return false;
    await advancePersonalFm(false, true);
    return true;
  };

  const next = async (options?: {
    automatic?: boolean;
    gaplessTransition?: boolean;
    preserveFailureChain?: boolean;
  }) => {
    const { sourceQueueId, sourceQueue, list } = getPlaybackSourceContext();
    if (sourceQueueId === PERSONAL_FM_QUEUE_ID) {
      await advancePersonalFm(options?.gaplessTransition === true);
      return;
    }
    if (sourceQueue) playlistStore.syncQueuedNextTrackIds(sourceQueue.id);
    if (list.length === 0) return;
    clearAutoNextTimer();
    const isDiscover = sourceQueueId === DISCOVER_QUEUE_ID;
    const automatic = options?.automatic ?? options?.gaplessTransition === true;
    let decision = resolvePlaybackNextTrack({ explicitAdvance: !automatic });
    if (isDiscover && !decision) {
      const requestSeq = state.playbackRequestSeq;
      const trackId = state.currentTrackId;
      const seekTimestamp = state.seekTimestamp;
      const shouldPlay = state.playbackIntent.shouldPlay;
      await playlistStore.replenishDiscoverQueue(trackId);
      if (
        requestSeq !== state.playbackRequestSeq ||
        trackId !== state.currentTrackId ||
        seekTimestamp !== state.seekTimestamp ||
        shouldPlay !== state.playbackIntent.shouldPlay ||
        (options?.gaplessTransition === true && state.autoNextSuppressed) ||
        getPlaybackSourceQueueId() !== DISCOVER_QUEUE_ID ||
        playlistStore.getQueueById(DISCOVER_QUEUE_ID) !== sourceQueue
      )
        return;
      decision = resolvePlaybackNextTrack({ explicitAdvance: !automatic });
    }
    if (!decision) {
      if (state.playMode === 'sequential' || isDiscover) {
        setPlaybackIntentPlayback(state, false);
        setEnginePlaybackStatus(state, 'paused');
        engine.pause();
      }
      if (isDiscover) useToastStore().info('暂时没有新的推荐歌曲，请稍后重试');
      return;
    }

    const prepared =
      options?.gaplessTransition === true ? takeGaplessPreparedSource(decision) : null;
    // Manual skips go through playTrack synchronously so every click advances the
    // selection before the next click. Only automatic EOF may await a prepared commit.
    const requestSeq = state.playbackRequestSeq;
    if (prepared?.nativeSeq) {
      try {
        if (await engine.commitPreparedNextSource(15)) return;
      } catch (error) {
        logger.warn('PlayerPlayback', 'Prepared track switch failed:', error);
      }
      if (requestSeq !== state.playbackRequestSeq) return;
    }
    if (prepared) clearGaplessPreparedSource();
    consumeRandomNextTrack(decision);
    playlistStore.consumeQueuedNextTrackIds(
      decision.queuedNextTrackIdsToConsume,
      decision.sourceQueueId ?? undefined,
    );
    // 自然播完且下一目标仍是当前曲目（单曲循环，或列表循环下其余曲目均不可播而绕回自身）
    // 重播时显式从 0:00 开始，不能沿用续播位置：续播进度按秒落盘且有「变化不足 3 秒不更新」
    // 的节流，最后一条记录常常停在 [总长-3, 总长-1) 内，此时 resolveResumePosition 的
    // 「已播完」守卫不触发，回退 3 秒后正好落在结尾前几秒，形成每轮只播结尾几秒的死循环。
    // 预准备提交成功时已在上面 return；超时、未就绪或提交失败回退重载时同样会走到这里，
    // 同曲重播也应从头开始。
    const restartFromZero =
      automatic && String(decision.targetTrackId) === String(state.currentTrackId);
    await playTrack(decision.targetTrackId, decision.list, {
      sourceQueueId: decision.sourceQueueId,
      // 三路混音过渡原生提交失败时必须走完整三路重载：
      // 单路预解析结果会让 lanes 会话试图用 switchSource 替换主轨而被拒绝。
      preResolved: prepared?.stemMix ? undefined : prepared?.resolved,
      preserveFailureChain: options?.preserveFailureChain,
      ...(restartFromZero ? { startTime: 0 } : {}),
    });
  };

  const prev = async () => {
    const { sourceQueueId, list } = getPlaybackSourceContext();
    if (list.length === 0) return;

    if (sourceQueueId === DISCOVER_QUEUE_ID) {
      const index = list.findIndex((song) => String(song.id) === String(state.currentTrackId));
      const track = list.slice(0, Math.max(0, index)).reverse().find(isPlayableSong);
      if (track) await playTrack(String(track.id), list, { sourceQueueId });
      return;
    }

    if (sourceQueueId === PERSONAL_FM_QUEUE_ID) {
      const index = list.findIndex((song) => String(song.id) === String(state.currentTrackId));
      const track = list.slice(0, Math.max(0, index)).reverse().find(isPlayableSong);
      if (track) await playPersonalFmTrack(track);
      return;
    }

    clearAutoNextTimer();

    // 随机模式下，从播放历史中回退
    if (state.playMode === 'random' && state.shuffleHistory.length > 0) {
      const prevTrackId = state.shuffleHistory.pop()!;
      const prevSong = list.find((s) => String(s.id) === prevTrackId);
      if (prevSong && isPlayableSong(prevSong)) {
        void playTrack(String(prevSong.id), list, { sourceQueueId });
        return;
      }
      // 历史中的歌曲在列表中已不存在或不可播放，继续尝试更早的历史
      while (state.shuffleHistory.length > 0) {
        const olderTrackId = state.shuffleHistory.pop()!;
        const olderSong = list.find((s) => String(s.id) === olderTrackId);
        if (olderSong && isPlayableSong(olderSong)) {
          void playTrack(String(olderSong.id), list, { sourceQueueId });
          return;
        }
      }
      // 历史全部耗尽，回退到默认行为
    }

    const currentIndex = list.findIndex((s) => String(s.id) === String(state.currentTrackId));
    let prevIndex = (currentIndex - 1 + list.length) % list.length;
    prevIndex = findPlayableIndex(list, prevIndex, false, true);
    const prevSong = list[prevIndex];
    if (!prevSong) return;
    void playTrack(prevSong.id, list, { sourceQueueId });
  };

  const stop = () => {
    abLoop?.reset();
    cancelStemMixPreparation();
    // 停止前结算本地收听时长（currentTrackSnapshot 随后会被清空）
    onPlaybackStopped?.();
    state.mvAudioFallbackFailureReason = '';
    fmAdvanceId++;
    pendingFmLoad = null;
    committedFmOccurrence = null;
    state.playbackEnded = false;
    const sourceQueueId =
      state.currentSourceQueueId ?? playlistStore.activeQueue?.id ?? playlistStore.activeQueueId;
    clearAutoNextTimer();
    clearGaplessPreparedSource();
    state.autoNextAttempts = 0;
    state.autoNextSourceTrackId = null;
    state.currentTrackSnapshot = null;
    if (lyricStore.currentCandidateKey === 'embedded') lyricStore.clear();
    state.historyUploadCommitted = false;
    state.historyUploadTrackId = null;
    engine.reset();
    state.currentTime = 0;
    state.currentTimeUpdatedAt = Date.now();
    state.duration = 0;
    state.stallRecovering = false;
    state.awaitingTrackLoad = false;
    state.supersededNativeTrackSeq = null;
    state.stallRecoverTrackId = null;
    state.stallRecoverAttempts = 0;
    state.currentTrackId = null;
    state.currentSourceQueueId = null;
    state.currentAudioUrl = '';
    state.currentPlaybackSource = null;
    state.currentAudioCandidateUrls = [];
    state.currentAudioCandidateSources = [];
    state.currentAudioCandidateIndex = -1;
    state.currentResolvedAudioQuality = null;
    state.currentResolvedAudioEffect = 'none';
    state.currentResolvedAudioLoudness = null;
    state.currentResolvedSourceKind = 'catalog';
    state.currentDomainAffinity = null;
    state.currentAudioQualityOverride = null;
    state.currentCatalogSourceOverrideTrackId = null;
    state.currentCloudSourceOverrideTrackId = null;
    state.audioEffect = 'none';
    state.stemMixStream = null;
    state.nativeTrackSeq = null;
    state.playbackRequestSeq += 1;
    state.climaxRequestSeq += 1;
    clearPlaybackIntent(state);
    setEnginePlaybackStatus(state, 'stopped', null);
    playlistStore.updateQueueCurrentTrack(null, sourceQueueId);
    engine.updateMediaPlaybackState(buildMediaState(state));
  };

  // 主进程看门狗检测到播放卡死后的恢复：重取最新地址 → 从断点续播。
  // 进度防跳由 store 的 stallRecovering 护栏保证（UI 停在断点，忽略 reload 期间的归零/回跳）。
  const recoverFromStall = async (position: number) => {
    if (!state.currentTrackId) return;
    if (sourceRecovery?.requestSeq === state.playbackRequestSeq) return;
    // 用户已暂停 / 正在加载 / 已在恢复中，均不处理
    if (
      !getPlaybackIsPlaying(state) ||
      getPlaybackIsLoading(state) ||
      state.stallRecovering ||
      state.audioSourceRefreshRequestSeq != null ||
      state.nativeSeekActive ||
      state.seekTargetTime != null
    )
      return;

    const trackId = String(state.currentTrackId);
    const requestSeq = state.playbackRequestSeq;
    const isMvAudio = state.currentResolvedSourceKind === 'mv';
    const isCurrentSession = isMvAudio ? captureMvAudioSession() : () => true;
    const isCurrentRequest = () =>
      requestSeq === state.playbackRequestSeq &&
      String(state.currentTrackId ?? '') === trackId &&
      isCurrentSession();
    const track =
      findTrackById(state.currentTrackId, state.currentPlaylist, playlistStore) ||
      state.currentTrackSnapshot;
    if (!track) return;

    // 按曲目统计恢复次数；切到新曲目则重置计数
    if (state.stallRecoverTrackId !== trackId) {
      state.stallRecoverTrackId = trackId;
      state.stallRecoverAttempts = 0;
    }
    const maxAttempts = Math.max(0, Math.floor(settingStore.playbackStallMaxAttempts ?? 3));
    if (maxAttempts > 0 && state.stallRecoverAttempts >= maxAttempts) {
      logger.warn('PlayerPlayback', 'Stall recovery gave up after max attempts', {
        trackId,
        attempts: state.stallRecoverAttempts,
      });
      state.lastError = 'playback-failed';
      showPlaybackNotice('playback-failed', track);
      applyFailedPlaybackState({ keepResolvedSource: true });
      if (settingStore.autoNext && (state.currentPlaylist?.length ?? 0) > 0) {
        state.autoNextSourceTrackId = trackId;
        scheduleAutoNext();
      }
      return;
    }
    state.stallRecoverAttempts += 1;
    // 只有通过恢复护栏的本次真实卡死才记录，达到重试上限不重复计分。
    recordCurrentDomainAffinityFailure(new Error('playback-stall'));

    const targetPosition = isMvAudio ? 0 : Math.max(0, Number(position) || state.currentTime || 0);
    let nativeLoadCompleted = false;
    let nativeLoadStarted = false;

    // 开启进度防跳护栏：UI 停在断点位置
    state.stallRecovering = true;
    state.stallRecoverTarget = targetPosition;
    state.stallRecoverDeadline = Date.now() + 20000;
    state.currentTime = targetPosition;
    state.currentTimeUpdatedAt = Date.now();

    logger.warn('PlayerPlayback', 'Recovering from playback stall', {
      trackId,
      position: targetPosition,
      attempt: state.stallRecoverAttempts,
    });

    try {
      const triedCandidate = await tryNextAudioCandidate({
        reason: 'playback-stall',
        position: targetPosition,
        trackId,
      });
      if (triedCandidate) return;
      if (!isCurrentRequest()) return;

      const resolved = isMvAudio
        ? settingStore.mvAudioFallbackEnabled
          ? await resolveMvAudioSource(track, isCurrentRequest)
          : null
        : await resolver.resolveAudioUrl(track, { forceReload: true });
      if (!isCurrentRequest()) {
        return;
      }
      if (!resolved?.url) {
        abortNativeTrackLoad(state);
        state.stallRecovering = false;
        state.lastError = 'audio-url-unavailable';
        showPlaybackNotice('audio-url-unavailable', track);
        if (settingStore.autoNext && (state.currentPlaylist?.length ?? 0) > 0) {
          state.autoNextSourceTrackId = trackId;
          scheduleAutoNext();
        }
        return;
      }
      applyResolvedAudioSource(track, resolved);
      beginNativeTrackLoad(state);
      // 从断点完成加载定位后才允许播放，避免先播放 0 秒再异步 seek 触发第二轮恢复。
      nativeLoadStarted = true;
      await engine.reloadSource(state.currentPlaybackSource ?? resolved.url, {
        startPosition: targetPosition > 0 ? targetPosition : undefined,
      });
      nativeLoadCompleted = true;
      if (!isCurrentRequest()) {
        return;
      }
      engine.applyTrackLoudness(resolved.loudness);
      if (state.playbackIntent.shouldPlay) {
        await engine.play();
        if (!isCurrentRequest()) return;
      }
      completePlaybackIntent(state, requestSeq, { isPlaying: state.playbackIntent.shouldPlay });
      setEnginePlaybackStatus(
        state,
        state.playbackIntent.shouldPlay ? 'playing' : 'paused',
        trackId,
      );
    } catch (error) {
      logger.error('PlayerPlayback', 'Recover from stall failed:', error);
      if (isCurrentRequest()) {
        const normalized = normalizePlayerErrorPayload(error);
        if (
          nativeLoadStarted &&
          canFallbackToMvAudio(normalized) &&
          !/superseded|cancelled|stale|output|device|dsp|filter|seek/i.test(normalized.message)
        )
          recordCurrentDomainAffinityFailure(error);
        if (!nativeLoadCompleted) {
          abortNativeTrackLoad(state);
        }
        state.stallRecovering = false;
        state.lastError = 'playback-failed';
        showPlaybackNotice('playback-failed', track, error);
        applyFailedPlaybackState({ keepResolvedSource: true });
      }
    }
  };

  const ensureShuffleQueue = (length: number, currentIndex: number) => {
    if (length <= 1) return;
    state.shufflePlayed.add(currentIndex);
    if (!state.shuffleQueue || state.shuffleQueueLength !== length) {
      if (state.shuffleQueue && state.shuffleQueueLength !== length) {
        const remaining = new Set(state.shuffleQueue.filter((i) => i < length));
        const newIndices: number[] = [];
        for (let i = 0; i < length; i++) {
          if (i !== currentIndex && !state.shufflePlayed.has(i) && !remaining.has(i))
            newIndices.push(i);
        }
        for (const idx of state.shufflePlayed) {
          if (idx >= length) state.shufflePlayed.delete(idx);
        }
        shuffleInsert(newIndices);
        const validRemaining = state.shuffleQueue.filter((i) => i < length && i !== currentIndex);
        state.shuffleQueue = [...validRemaining, ...newIndices];
      } else {
        state.shufflePlayed = new Set([currentIndex]);
        state.shuffleQueue = buildShuffleQueue(length, currentIndex);
      }
      state.shuffleQueueLength = length;
    }
    // A direct selection or queued-next song may already be in the unplayed queue.
    if (state.shuffleQueue.includes(currentIndex)) {
      state.shuffleQueue = state.shuffleQueue.filter((index) => index !== currentIndex);
    }
    if (state.shuffleQueue.length === 0) {
      state.shufflePlayed = new Set([currentIndex]);
      state.shuffleQueue = buildShuffleQueue(length, currentIndex);
    }
  };

  const consumeRandomNextTrack = (decision: PlaybackNextDecision) => {
    if (decision.mode !== 'random') return;
    pushShuffleHistory(decision.currentTrackId);
    if (decision.reason !== 'queue-order') return;
    // Preloading only peeks. Advance the shuffle cycle at the actual playback boundary.
    const position = state.shuffleQueue?.indexOf(decision.targetIndex) ?? -1;
    if (position >= 0) state.shuffleQueue!.splice(0, position + 1);
    state.shufflePlayed.add(decision.targetIndex);
  };

  const pickRandomIndex = (length: number, currentIndex: number) => {
    if (length <= 1) return currentIndex;
    ensureShuffleQueue(length, currentIndex);
    const nextIndex = state.shuffleQueue!.shift()!;
    state.shufflePlayed.add(nextIndex);
    return nextIndex;
  };

  const shuffleInsert = (arr: number[]) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  };

  const buildShuffleQueue = (length: number, excludeIndex: number): number[] => {
    const indices = Array.from({ length }, (_, i) => i).filter((i) => i !== excludeIndex);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    return indices;
  };

  return {
    completeEmbeddedMetadata,
    applyFailedPlaybackState,
    clearAutoNextTimer,
    skipToNextAfterFailure,
    scheduleAutoNext,
    playTrack,
    togglePlay,
    seek,
    next,
    dislikePersonalFm,
    advancePersonalFm,
    playPersonalFmTrack,
    prev,
    stop,
    recoverFromStall,
    tryNextAudioCandidate,
    recoverAudioSource,
    prepareGaplessNext,
    activateGaplessPreparedTransition,
    clearGaplessPreparedSource,
    invalidateGaplessForSettings,
    getGaplessInvalidationKey,
    pickRandomIndex,
    shuffleInsert,
    buildShuffleQueue,
    // 伴唱人声/原声/伴奏三路混音
    shouldLoadStemMix,
    prepareStemMix,
    cancelStemMixPreparation,
    resolveStemTracksCached,
    resolveStemMixSources,
    normalizeStemBalance,
    STEM_MIX_LANE_LOAD_TIMEOUT_MS,
  };
};
