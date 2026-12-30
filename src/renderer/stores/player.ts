import { defineStore } from 'pinia';
import { computed, onScopeDispose, reactive, toRaw, toRefs, watch, watchEffect } from 'vue';
import type { DomainAffinityContext } from '../../shared/domainAffinity';
import { DISCOVER_QUEUE_ID, PERSONAL_FM_QUEUE_ID, usePlaylistStore } from './playlist';
import { useLyricStore } from './lyric';
import { useSettingStore } from './setting';
import {
  createPlayerDomainAffinityFailureRecorder,
  createPlayerDomainAffinityRecorder,
  useDomainAffinityStore,
} from './domainAffinity';
import { useToastStore } from './toast';
import { useUserStore } from './user';
import { useOutputStore } from './output';
import { isWallpaperSurface } from '@/utils/windowSurface';
import logger from '@/utils/logger';
import { resolveAccountId } from '@/utils/userSession';
import { normalizePlayerErrorPayload, PlayerEngine, type PlayerEngineEvents } from '@/utils/player';
import type { Song } from '@/models/song';
import type { PlayerErrorPayload } from '../../shared/playerError';
import type { NowPlayingPlaybackPayload } from '../../shared/nowPlaying';
import {
  createPlaybackClock,
  matchesPendingSeekTarget,
  projectPlaybackClockPositionMs,
  type PlaybackProgressBusyReason,
} from '../../shared/playback';
import {
  isAbLoopSnapshotEqual,
  normalizeAbLoopSnapshot,
  type AbLoopSnapshot,
} from '../../shared/abLoop';
import type { AudioEffectPlaybackOptions, SpatialAudioEffectEntry } from '../../shared/audio';
import { createLatestRequestQueue } from '../../shared/latestRequestQueue';
import { resolvePlaybackSourceQueueId } from '../../shared/playbackQueueDecision';
import {
  DEFAULT_BASIC_DSP_CONVOLUTION_MIX,
  spatialAudioEffectOptions,
} from '../../shared/audioEffectSupport';
import { dspProviderRestorePatch } from '../../shared/dspProviderSettings';
import { PLAYER_SESSION_KEYS } from '../../shared/playerSession';

import { createPlayerState } from './player/state';
import type { ResumeScopeKind, ResumeScopeMeta } from './player/resume';
import {
  activeResumeClaim,
  clearQueueResumeOwnership,
  dedupeAlbumAudiobookScopes,
  forgetResumeScope,
  pruneEmptyScopes,
  pruneResumeAgainstHistory,
  registerResumeScope,
  rememberResumePosition,
  resolveResumeEntry,
  resumeClaimFromQueues,
  swapResumeVaultOwner,
  resumeOwnership,
  resumeRecordForScope,
  resolveResumePosition,
} from './player/resume';
import { capturePlayerSession, restorePlayerSession } from './player/session';
import { createSleepTimer } from './player/sleepTimer';
import { createPlaybackManager } from './player/playback';
import { createAbLoopController } from './player/abLoop';
import { createAudioManager } from './player/audio';
import { createResolver } from './player/resolver';
import { useSongQualityAccessStore } from './songQualityAccess';
import { createHistoryManager } from './player/history';
import { createListeningTimeManager } from './player/listeningTime';
import { createListenHistory } from './player/listenHistory';
import { useHistoryStore } from './historyStore';
import { createDeviceManager } from './player/device';
import { createSpatialAudioSupport } from './player/spatialAudioSupport';
import { shouldShowPlaybackBuffering } from './player/progressStatus';
import { watchPlaybackNoticeToasts } from './player/noticeToast';
import {
  createPlayerEventBus,
  type PlayerEventName,
  type PlayerEventPayload,
} from './player/events';
import {
  buildFavoriteViewEventKey,
  favoriteExtensionsRevision,
  resetPluginFavoriteExtensions,
  resolveTrackFavoriteView,
  setPluginFavoriteCurrentTrack,
  setPluginFavoriteNoticeHandler,
} from '@/plugins/favorites';
import type { PlaybackSource, ResolvedAudioSource } from './player/types';
import {
  buildMediaMeta,
  buildMediaState,
  cleanUserErrorMessage,
  findTrackById,
  normalizeEffect,
  resolvePlaybackNotice,
} from './player/utils';
import { toRawSong } from './playlist/helpers';
import {
  abortNativeTrackLoad,
  beginNativeTrackLoad,
  beginPlaybackIntent,
  bindNativeTrackLoad,
  clearPlaybackIntent,
  completePlaybackIntent,
  getPlaybackHasFailed,
  getPlaybackDisplayState,
  getPlaybackIsLoading,
  getPlaybackIsPlaying,
  getPlaybackTargetTrackId,
  isPlaybackIntentPhase,
  setEnginePlaybackStatus,
  setPlaybackIntentPlayback,
  shouldIgnoreEnginePause,
} from './player/stateMachine';

export const usePlayerStore = defineStore(
  'player',
  () => {
    const engine = new PlayerEngine();
    const state = reactive(createPlayerState());
    // 只打开过、从没播放过的空桶不要留在续播卡里
    pruneEmptyScopes(state);
    const playlistStore = usePlaylistStore();
    const settingStore = useSettingStore();
    const lyricStore = useLyricStore();
    const toastStore = useToastStore();
    const userStore = useUserStore();
    const outputStore = useOutputStore();
    const isRemoteOutput = computed(() => {
      const protocol = outputStore.snapshot?.protocol;
      return Boolean(protocol && protocol !== 'local');
    });
    const seekDisabledReason = computed<string | null>(() => {
      if (!isRemoteOutput.value) return null;
      if (outputStore.snapshot?.capabilities?.seek !== 'none') return null;
      return outputStore.snapshot?.protocol === 'xiaomi'
        ? '公网直链模式不支持进度跳转'
        : '当前投放设备不支持进度跳转';
    });
    // 统一推导 isSeekable：直播、投放源不支持 seek 或引擎上报源不可 seek 时均禁用；
    // 避免 watcher 与引擎能力上报互相覆写；滑块门禁仍以 seekDisabledReason 为准。
    watchEffect(() => {
      state.isSeekable = !state.isLiveStream && !seekDisabledReason.value && state.sourceSeekable;
    });
    watchPlaybackNoticeToasts(state, toastStore);
    // 插件收藏操作的失败反馈统一走主程序 toast；注册表本身不依赖 store。
    setPluginFavoriteNoticeHandler((message, warning) => {
      if (warning) toastStore.warning(message);
      else toastStore.info(message);
    });
    let disposeRuntimeSessionSync: (() => void) | null = null;
    onScopeDispose(() => disposeRuntimeSessionSync?.());
    let resolveInitialization!: () => void;
    const initialization = new Promise<void>((resolve) => {
      resolveInitialization = resolve;
    });

    const domainAffinityStore = useDomainAffinityStore();
    const mergeDomainAffinityKeys = (left?: string[], right?: string[]) => {
      const merged = [...new Set([...(left ?? []), ...(right ?? [])])];
      return merged.length ? merged : undefined;
    };
    /** 以整体替换更新域名亲和性上下文，确保标量化会话监听能及时同步去重标记。 */
    const replaceCurrentDomainAffinity = (
      previous: DomainAffinityContext,
      next: DomainAffinityContext,
    ) => {
      const current = state.currentDomainAffinity;
      if (!current) return;
      const sameReference = toRaw(current) === toRaw(previous);
      const samePending =
        typeof previous.pendingNetworkId === 'number' &&
        current.pendingNetworkId === previous.pendingNetworkId;
      if (!sameReference && !samePending) return;
      const successfulPlaybackKeys = mergeDomainAffinityKeys(
        current.successfulPlaybackKeys,
        next.successfulPlaybackKeys,
      );
      const failedPlaybackKeys = mergeDomainAffinityKeys(
        current.failedPlaybackKeys,
        next.failedPlaybackKeys,
      );
      state.currentDomainAffinity = {
        networkKey: next.networkKey,
        urls: [...next.urls],
        ...(successfulPlaybackKeys ? { successfulPlaybackKeys } : {}),
        ...(failedPlaybackKeys ? { failedPlaybackKeys } : {}),
      };
    };
    // 当起播阶段网络识别超出短预算时，后台在途查询完成后整体回填网络身份并同步会话。
    watch(
      () => state.currentDomainAffinity?.pendingNetworkId,
      (pendingId) => {
        if (typeof pendingId !== 'number') return;
        const resolvePending = domainAffinityStore.resolvePendingNetworkKey;
        if (typeof resolvePending !== 'function') return;
        void resolvePending(pendingId)
          .then((resolvedKey) => {
            const current = state.currentDomainAffinity;
            if (!current || current.pendingNetworkId !== pendingId) return;
            if (!resolvedKey) {
              state.currentDomainAffinity = null;
              return;
            }
            replaceCurrentDomainAffinity(current, {
              ...current,
              networkKey: resolvedKey,
              pendingNetworkId: undefined,
            });
          })
          .catch(() => {
            const current = state.currentDomainAffinity;
            if (current && current.pendingNetworkId === pendingId) {
              state.currentDomainAffinity = null;
            }
          });
      },
    );
    const recordDomainAffinitySuccess = createPlayerDomainAffinityRecorder(
      replaceCurrentDomainAffinity,
    );
    const recordDomainAffinityFailure = createPlayerDomainAffinityFailureRecorder(
      replaceCurrentDomainAffinity,
    );
    const resolver = createResolver(
      state,
      playlistStore,
      settingStore,
      useSongQualityAccessStore(),
      (source, options) => domainAffinityStore.rankSource(source, options),
      typeof domainAffinityStore.prefetchNetworkIdentity === 'function'
        ? () => domainAffinityStore.prefetchNetworkIdentity()
        : undefined,
      () => outputStore.snapshot?.protocol,
      () => (outputStore.xiaomiNoFlacLocked ? '320' : null),
    );
    const historyManager = createHistoryManager(state);
    const listeningTimeManager = createListeningTimeManager(state);
    // 本地收听时长累计：与登录/远端上报无关，纯本地历史统计
    const localListenHistory = createListenHistory({
      now: () => performance.now(),
      // 本地历史按账号隔离：计时起点与结算都绑定当时的账号
      account: () => resolveAccountId(userStore),
      blocked: () =>
        !getPlaybackIsPlaying(state) ||
        getPlaybackIsLoading(state) ||
        state.awaitingTrackLoad ||
        state.stallRecovering ||
        state.nativeSeekActive ||
        state.seekTargetTime !== null,
      record: (song, listenedMs, account) =>
        useHistoryStore().addListenTime(song, listenedMs, account),
      onError: (error) => logger.warn('PlayerStore', 'Local listen time settle failed', error),
    });
    // 页面关闭前尽力结算最后一段；强退/崩溃由 60s 周期结算兜底
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('beforeunload', () => localListenHistory.stop());
    }

    // 播放生命周期事件总线：随 store 单例创建，全程存活，供插件等订阅方感知播放事件
    const playerEvents = createPlayerEventBus();
    const getPlayerEventPayload = (
      event: PlayerEventName,
      extra?: Partial<PlayerEventPayload>,
    ): PlayerEventPayload => ({
      event,
      track: state.currentTrackSnapshot ?? null,
      trackId: state.currentTrackId != null ? String(state.currentTrackId) : null,
      currentTime: state.currentTime,
      duration: state.duration,
      isPlaying: getPlaybackIsPlaying(state),
      ...extra,
    });
    const emitPlayerEvent = (event: PlayerEventName, extra?: Partial<PlayerEventPayload>) => {
      if (event === 'seek' || event === 'play' || event === 'pause') {
        listeningTimeManager.resetPosition();
        localListenHistory.resetPosition();
      }
      if (event === 'trackchange' || event === 'ended' || event === 'error') {
        void listeningTimeManager.flush(event === 'ended' ? '完整播放' : '中断播放');
        // 切歌必须同时结算并丢弃旧曲累计上下文，避免新曲时长记到旧曲对象/旧分组上
        if (event === 'trackchange') localListenHistory.trackChanged();
        else localListenHistory.flush();
      }
      playerEvents.emit(event, getPlayerEventPayload(event, extra));
    };

    const playbackTargetTrackId = computed(() => getPlaybackTargetTrackId(state));
    const playbackIsLoading = computed(() => getPlaybackIsLoading(state));
    const isLoading = computed(() => getPlaybackIsLoading(state));
    const isPlaying = computed(() => getPlaybackIsPlaying(state));
    const playbackDisplayState = computed(() => getPlaybackDisplayState(state));
    const playbackProgressBusyReason = computed<PlaybackProgressBusyReason>(() => {
      if (!state.currentTrackId) return null;
      const core = state.playbackDiagnostics.core;
      const ao = state.playbackDiagnostics.ao;
      const coreState = String(core?.state ?? '').toLowerCase();
      if (
        state.nativeSeekActive ||
        (coreState === 'seeking' && state.nativePlaybackProgressRevision <= (core?.revision ?? 0))
      )
        return 'seek';
      return shouldShowPlaybackBuffering({
        core,
        ao,
        isPlaying: getPlaybackIsPlaying(state),
        nativePlaybackProgressRevision: state.nativePlaybackProgressRevision,
      })
        ? 'buffering'
        : null;
    });
    const playbackProgressIsBusy = computed(() => playbackProgressBusyReason.value !== null);
    const updatePlaybackClock = createPlaybackClock();
    const playbackClock = computed(() =>
      updatePlaybackClock({
        trackId: state.currentTrackId,
        trackSeq: state.nativeTrackSeq,
        currentTime: state.currentTime,
        duration: state.duration,
        playbackRate: state.playbackRate,
        isPlaying: isPlaying.value,
        isAdvancing:
          !state.awaitingTrackLoad &&
          state.seekTargetTime === null &&
          !state.stallRecovering &&
          !playbackProgressIsBusy.value,
        updatedAt: state.currentTimeUpdatedAt,
        seekTimestamp: state.seekTimestamp,
      }),
    );

    // Recommendations keep replenishing even when the discover view is not mounted.
    watch([() => state.currentSourceQueueId, () => state.currentTrackId], ([queueId, trackId]) => {
      if (queueId === DISCOVER_QUEUE_ID && trackId) {
        void playlistStore.replenishDiscoverQueue(trackId);
      }
    });

    // The store owns the exported lyric index even when every lyric window is closed.
    // Views compute their animated cursor locally and never write it back here.
    watch(
      [
        playbackClock,
        () => lyricStore.lines,
        () => lyricStore.loadedHash,
        () => lyricStore.currentTimeOffset,
      ],
      () => lyricStore.updateCurrentIndex(playbackClock.value.positionMs / 1000),
      { immediate: true },
    );

    const getResolvedPlaybackSources = (resolved: ResolvedAudioSource): PlaybackSource[] => {
      const fallbackTrackId = resolved.source?.audioTrackId ?? resolved.audioTrackId ?? null;
      const toSource = (
        source: PlaybackSource | string | null | undefined,
      ): PlaybackSource | null => {
        const candidate =
          typeof source === 'string'
            ? { url: source, audioTrackId: fallbackTrackId }
            : {
                url: String(source?.url || '').trim(),
                audioTrackId: source?.audioTrackId ?? fallbackTrackId,
              };
        return candidate.url ? candidate : null;
      };
      const sources: PlaybackSource[] = [];
      [
        toSource(resolved.source) ?? toSource(resolved.url),
        ...(resolved.sources ?? []),
        ...(resolved.urls ?? []),
      ].forEach((item) => {
        const source = toSource(item);
        if (!source) return;
        const key = `${source.audioTrackId ? `mkv:${source.audioTrackId}:` : ''}${source.url}`;
        if (
          !sources.some(
            (existing) =>
              `${existing.audioTrackId ? `mkv:${existing.audioTrackId}:` : ''}${existing.url}` ===
              key,
          )
        ) {
          sources.push(source);
        }
      });
      return sources;
    };

    // 切歌与跳转事件来自状态跃迁，覆盖所有调用路径（含快捷键、媒体控制、mini 播放器等）
    watch(
      () => state.currentTrackId,
      () => emitPlayerEvent('trackchange'),
    );
    // 插件收藏注册表跟随当前曲目：切歌取消旧曲目的在途读取并预读新曲目。
    watch(
      () => state.currentTrackSnapshot,
      (track) => setPluginFavoriteCurrentTrack(track ?? null),
    );
    // 账号切换只作废在途操作与旧账号缓存，插件提供方注册本身保留。
    watch(
      () => userStore.accountRevision,
      () => {
        // 本地历史按账号隔离：先把切换前已累计的时长结算给旧账号，
        // 之后的时长继续按新账号累计，避免跨账号串号。
        localListenHistory.flush();
        // 续播桶同样按账号隔离：当前这份归档给旧账号，换上新账号的（或空桶起步）。
        swapResumeVaultForAccount(resolveAccountId(userStore));
        resetPluginFavoriteExtensions();
      },
    );
    {
      let lastFavoriteViewKey: string | null = null;
      const emitFavoriteChangeIfNeeded = () => {
        const view = resolveTrackFavoriteView(
          state.currentTrackSnapshot ?? null,
          (song) => playlistStore.isFavoriteSong(song),
          playlistStore.favoritesLoaded,
        );
        // 去重键包含曲目身份：切到同收藏状态的另一首也需要通知订阅方。
        const key = buildFavoriteViewEventKey(state.currentTrackSnapshot ?? null, view);
        if (key === lastFavoriteViewKey) return;
        lastFavoriteViewKey = key;
        emitPlayerEvent('favoritechange', {
          favorite: view.favorite,
          favoriteAvailable: view.available,
          favoriteKnown: view.known,
          favoriteLoading: view.loading,
          favoriteBusy: view.loading || view.busy,
          favoriteError: view.error,
        });
      };
      watch(
        [
          () => state.currentTrackId,
          () => state.currentTrackSnapshot,
          favoriteExtensionsRevision,
          () => playlistStore.favorites,
          () => playlistStore.favoritesLoaded,
        ],
        emitFavoriteChangeIfNeeded,
      );
    }
    watch(
      () => state.seekTimestamp,
      (next, prev) => {
        if (next && next !== prev) emitPlayerEvent('seek');
      },
    );
    // 同步播放状态到主进程，更新 Windows 任务栏缩略图按钮图标
    watch(
      () => getPlaybackIsPlaying(state),
      (isPlaying) => {
        window.electron?.ipcRenderer?.send('thumbar:update-play-state', isPlaying);
      },
    );
    const syncMediaSkipIntervals = () => {
      engine.updateMediaSkipIntervals({
        forwardOffset: settingStore.seekForwardOffset ?? 5,
        backwardOffset: settingStore.seekBackwardOffset ?? 5,
      });
    };
    watch(
      () => [settingStore.seekForwardOffset, settingStore.seekBackwardOffset],
      syncMediaSkipIntervals,
      { immediate: true },
    );

    const refreshCurrentTrack = async (options?: { seamless?: boolean }) => {
      if (!state.currentTrackId) return;
      if (getPlaybackIsLoading(state) || state.nativeSeekActive || state.seekTargetTime != null) {
        state.pendingSettingRefresh = true;
        return;
      }
      const requestSeq = ++state.playbackRequestSeq;
      playbackManager.cancelStemMixPreparation?.();
      const refreshTrackId = String(state.currentTrackId);
      state.mvAudioFallbackFailureReason = '';
      const isRefreshCurrent = () =>
        requestSeq === state.playbackRequestSeq && String(state.currentTrackId) === refreshTrackId;
      const track = findTrackById(state.currentTrackId, state.currentPlaylist, playlistStore);
      if (!track) return;
      const wasStemMixActive = Boolean(state.stemMixStream);
      const wantStemMix = playbackManager?.shouldLoadStemMix?.(track) ?? false;

      state.audioSourceRefreshRequestSeq = requestSeq;
      const refreshStartedAt = Date.now();
      const requestedQuality =
        state.currentAudioQualityOverride ?? settingStore.defaultAudioQuality;
      state.audioSourceRefreshQuality = requestedQuality;
      logger.info('PlayerStore', 'Audio source refresh started', { requestSeq, requestedQuality });
      try {
        playbackManager.clearGaplessPreparedSource();
        state.audioEffectError = '';
        const isEffectChange = state.audioEffect !== state.currentResolvedAudioEffect;
        const sourceSwitchNoticePrefix =
          state.currentCloudSourceOverrideTrackId === refreshTrackId
            ? 'audio-source'
            : 'audio-quality';
        state.pendingSettingRefresh = false;
        const wasPlaying = getPlaybackIsPlaying(state);
        // 伴唱三路会话占用的输出会话不能走 switchSource（原生要求改用 replace_lane 重载），
        // 因此混音相关刷新统一走完整重载并保留播放位置。
        const seamless =
          options?.seamless === true &&
          wasPlaying &&
          !!state.currentAudioUrl &&
          !wasStemMixActive &&
          !wantStemMix;
        const previousTime = state.currentTime;
        const savedDuration = state.duration;
        // 完整重载直接从恢复位置解码，避免加载完成后再做一次网络定位。
        const knownDuration = savedDuration > 0 ? savedDuration : (track.duration ?? 0);
        const startPosition =
          previousTime > 0 && (knownDuration <= 0 || previousTime < knownDuration - 0.5)
            ? previousTime
            : 0;
        let restoredTime = startPosition;
        if (!seamless) {
          beginPlaybackIntent(state, {
            seq: requestSeq,
            trackId: String(state.currentTrackId),
            sourceQueueId: state.currentSourceQueueId,
            shouldPlay: wasPlaying,
          });
          beginNativeTrackLoad(state);
        }

        let resolved: ResolvedAudioSource;
        const pendingStems = wantStemMix
          ? playbackManager.resolveStemTracksCached(track, { reuseRelateGoods: true })
          : undefined;
        try {
          // 音质/音效刷新先恢复原声，分轨解析与加载不能占用主轨的起播等待。
          resolved = await resolver.resolveAudioUrl(track, {
            forceReload: true,
            reuseRelateGoods: true,
            ...(wantStemMix ? { effect: 'none' as const } : {}),
          });
        } catch (error) {
          if (!isRefreshCurrent()) return;
          if (seamless) {
            showPlaybackNotice(
              isEffectChange
                ? 'audio-effect-apply-failed'
                : `${sourceSwitchNoticePrefix}-unavailable`,
              track,
              error,
            );
            logger.error(
              'PlayerStore',
              'Seamless source resolution failed; old source kept:',
              error,
            );
            return;
          }
          abortNativeTrackLoad(state);
          completePlaybackIntent(state, requestSeq, { isPlaying: false });
          setEnginePlaybackStatus(state, 'error');
          state.lastError = 'audio-url-unavailable';
          showPlaybackNotice(
            isEffectChange ? 'audio-effect-apply-failed' : 'audio-url-unavailable',
            track,
            error,
          );
          logger.error('PlayerStore', 'Refresh track source resolution failed:', error);
          return;
        }
        if (!isRefreshCurrent()) return;
        logger.info('PlayerStore', 'Audio source resolved', {
          requestSeq,
          requestedQuality,
          resolvedQuality: resolved.quality,
          elapsedMs: Date.now() - refreshStartedAt,
        });
        if (
          seamless &&
          !isEffectChange &&
          sourceSwitchNoticePrefix === 'audio-quality' &&
          resolved.quality !== requestedQuality &&
          resolved.qualityFailureReason
        ) {
          // Resolving a lower quality does not mean the requested switch succeeded.
          // Keep the audible source instead of reopening the fallback and losing the cause.
          showPlaybackNotice('audio-quality-unavailable', track, resolved.qualityFailureReason);
          return;
        }
        if (!resolved.url) {
          if (seamless) {
            showPlaybackNotice(
              isEffectChange
                ? 'audio-effect-apply-failed'
                : `${sourceSwitchNoticePrefix}-unavailable`,
              track,
              resolved.failureReason,
            );
            return;
          }
          abortNativeTrackLoad(state);
          completePlaybackIntent(state, requestSeq, { isPlaying: false });
          setEnginePlaybackStatus(state, 'error');
          state.lastError = 'audio-url-unavailable';
          showPlaybackNotice(
            isEffectChange ? 'audio-effect-apply-failed' : 'audio-url-unavailable',
            track,
            resolved.failureReason,
          );
          return;
        }

        audioManager.setVolume(state.volume);
        if (requestSeq !== state.playbackRequestSeq) return;

        const playbackSources = getResolvedPlaybackSources(resolved);
        let playbackSource = playbackSources[0] ?? { url: resolved.url };
        let playbackSourceIndex = 0;
        try {
          if (!seamless) state.stemMixStream = null;
          if (seamless) {
            let switched = false;
            let lastError: unknown;
            const candidates = playbackSources.length ? playbackSources : [playbackSource];
            for (const [index, candidate] of candidates.entries()) {
              try {
                if (!isRefreshCurrent()) return;
                const trackSeq = await engine.switchSource(candidate);
                if (!isRefreshCurrent()) return;
                if (trackSeq === null) {
                  // The decoder has finished, but its buffered tail is still audible.
                  // Keep the preference for the next track without claiming it is applied.
                  logger.info('PlayerStore', 'Audio source refresh deferred until next track', {
                    requestSeq,
                    trackId: refreshTrackId,
                  });
                  return;
                }
                // Bind the acknowledged timeline (older native bridges may assign a new seq).
                if (trackSeq !== undefined && Number.isFinite(trackSeq) && trackSeq > 0) {
                  state.nativeTrackSeq = trackSeq;
                }
                playbackSource = candidate;
                playbackSourceIndex = index;
                switched = true;
                break;
              } catch (error) {
                if (!isRefreshCurrent()) return;
                lastError = error;
                logger.warn('PlayerStore', 'Seamless source candidate failed', {
                  index,
                  error: String(error),
                });
                void recordDomainAffinityFailure(
                  resolved.sourceKind === 'catalog' ? resolved.domainAffinity : null,
                  candidate.url,
                  `refresh:${requestSeq}:${index}`,
                  error,
                );
                // A different URL cannot repair a cancelled transport operation.
                if (
                  /source switch (?:cancelled|was superseded|timed out|preparation (?:timed out|unavailable))|stale source switch|active decoder stopped/i.test(
                    String(error),
                  )
                )
                  throw error;
              }
            }
            if (!switched) throw lastError ?? new Error('No playable source candidate');
          } else {
            try {
              await engine.setSource(playbackSource, { force: true, startPosition });
            } catch (error) {
              if (!isRefreshCurrent()) return;
              void recordDomainAffinityFailure(
                resolved.sourceKind === 'catalog' ? resolved.domainAffinity : null,
                playbackSource.url,
                `load:${state.domainAffinityAttemptSeq}`,
                error,
              );
              throw error;
            }
          }
          if (!isRefreshCurrent()) return;
          if (!seamless && startPosition > 0) {
            let actualDuration = engine.duration;
            if (actualDuration <= 0) {
              for (let i = 0; i < 10; i++) {
                await new Promise((r) => window.setTimeout(r, 50));
                if (!isRefreshCurrent()) return;
                actualDuration = engine.duration;
                if (actualDuration > 0) break;
              }
            }
            // 只有新源实际时长更短、恢复位置越界时才补定位；完成前不能播放或提交会话。
            if (actualDuration > 0 && startPosition >= actualDuration - 0.5) {
              state.recentSeekIgnoreEnd = true;
              window.setTimeout(() => {
                if (isRefreshCurrent()) state.recentSeekIgnoreEnd = false;
              }, 1500);
              await engine.seek(0);
              if (!isRefreshCurrent()) return;
              restoredTime = 0;
            }
          }
        } catch (error) {
          if (isRefreshCurrent()) {
            if (seamless) {
              showPlaybackNotice(
                isEffectChange
                  ? 'audio-effect-apply-failed'
                  : `${sourceSwitchNoticePrefix}-switch-failed`,
                track,
                error,
              );
            } else {
              abortNativeTrackLoad(state);
              completePlaybackIntent(state, requestSeq, { isPlaying: false });
              setEnginePlaybackStatus(state, 'error');
              state.lastError = 'playback-failed';
              showPlaybackNotice(
                isEffectChange ? 'audio-effect-apply-failed' : 'playback-failed',
                track,
                error,
              );
            }
          }
          logger.error(
            'PlayerStore',
            seamless
              ? 'Seamless source switch failed; old source kept:'
              : 'Refresh track reload failed:',
            error,
          );
          return;
        }
        if (!isRefreshCurrent()) return;
        // 无缝换源不经过加载状态机，提交后仍是一次独立播放地址尝试。
        if (seamless)
          state.domainAffinityAttemptSeq = (Number(state.domainAffinityAttemptSeq) || 0) + 1;
        state.currentAudioUrl = playbackSource.url;
        state.currentPlaybackSource = playbackSource;
        state.currentAudioCandidateUrls = playbackSources.map((source) => source.url);
        state.currentAudioCandidateSources = playbackSources;
        state.currentAudioCandidateIndex = playbackSourceIndex;
        if (!seamless) state.stemMixStream = null;
        state.currentResolvedAudioQuality = resolved.quality;
        state.currentResolvedAudioEffect = resolved.effect;
        if (resolved.noticeCode) {
          showPlaybackNotice(resolved.noticeCode, track);
        } else {
          clearPlaybackNotice(state.currentTrackId);
        }

        state.currentResolvedAudioLoudness = resolved.loudness;
        state.currentResolvedSourceKind = resolved.sourceKind ?? 'catalog';
        state.currentDomainAffinity =
          resolved.sourceKind === 'catalog' ? (resolved.domainAffinity ?? null) : null;
        track.audioUrl = playbackSource.url;
        if (!state.duration && !engine.duration && savedDuration) state.duration = savedDuration;
        engine.applyTrackLoudness(resolved.loudness);
        engine.setPlaybackRate(state.playbackRate);
        void resolver.fetchClimaxMarks(track);

        if (!seamless && previousTime > 0) {
          // 加载及必要的越界纠正全部完成后，才更新界面位置。
          state.currentTime = restoredTime;
          state.currentTimeUpdatedAt = Date.now();
        }

        let resumed = seamless || !wasPlaying;
        if (!seamless && wasPlaying) {
          try {
            if (!isRefreshCurrent()) return;
            await engine.play();
            if (!isRefreshCurrent()) return;
            resumed = true;
          } catch (error) {
            logger.error('PlayerStore', 'Reload track failed:', error);
            if (isRefreshCurrent()) {
              void recordDomainAffinityFailure(
                state.currentDomainAffinity,
                state.currentAudioUrl,
                `load:${state.domainAffinityAttemptSeq}`,
                error,
              );
            }
            resumed = false;
          }
        }
        if (!isRefreshCurrent()) return;
        if (!state.duration && !engine.duration && track.duration) state.duration = track.duration;
        if (wasPlaying && resumed) engine.setVolume(state.volume);
        if (!seamless) {
          completePlaybackIntent(state, requestSeq, { isPlaying: wasPlaying && resumed });
          setEnginePlaybackStatus(state, wasPlaying && resumed ? 'playing' : 'paused');
        }
        if (wasPlaying && resumed) historyManager.observeCloudHistory();
        if (wantStemMix) void playbackManager.prepareStemMix(track, requestSeq, pendingStems);
      } finally {
        if (state.audioSourceRefreshRequestSeq === requestSeq) {
          state.audioSourceRefreshRequestSeq = null;
          state.audioSourceRefreshQuality = null;
          if (
            String(state.currentTrackId) !== refreshTrackId &&
            state.currentTrackId &&
            state.currentAudioQualityOverride === null &&
            requestedQuality === settingStore.defaultAudioQuality &&
            state.currentResolvedAudioQuality !== requestedQuality
          ) {
            // A boundary already queued before invalidation may have made B audible.
            state.pendingSettingRefresh = true;
          }
          if (state.pendingSettingRefresh && !getPlaybackIsLoading(state)) {
            state.pendingSettingRefresh = false;
            void refreshCurrentTrack({ seamless: true });
          } else {
            void playbackManager.prepareGaplessNext();
          }
        }
        logger.info('PlayerStore', 'Audio source refresh finished', {
          requestSeq,
          requestedQuality,
          elapsedMs: Date.now() - refreshStartedAt,
          superseded: requestSeq !== state.playbackRequestSeq,
        });
      }
    };

    const audioManager = createAudioManager(state, engine, refreshCurrentTrack, settingStore, () =>
      outputStore.xiaomiNoFlacLocked ? '320' : null,
    );
    onScopeDispose(() => audioManager.dispose());
    // 切歌/停止（currentTrackId 变更或清空）时丢弃冷却期内待补对齐的旧远端音量，
    // 避免旧定时器把新曲目/停止后的音量回拉。
    watch(
      () => state.currentTrackId,
      () => audioManager.cancelPendingRemoteVolume(),
      { flush: 'sync' },
    );
    const configuredProviderPath = () =>
      settingStore.dspProviderEnabled
        ? settingStore.dspProviderPath.trim() || undefined
        : undefined;
    const configuredProviderMode = (): 'headphone' | 'speaker' =>
      settingStore.dspProviderMode === 'headphone' ? 'headphone' : 'speaker';
    const configuredProviderPreset = () => settingStore.dspProviderPresetJson.trim() || undefined;
    const ensureConfiguredProviderPath = async () => {
      const savedPath = settingStore.dspProviderPath.trim() || configuredProviderPath();
      const savedId = (settingStore.dspProviderId || '').trim();
      if (savedId && savedPath) return savedPath;
      const providers = await window.electron.player.listDspProviders();
      const selected = savedId
        ? providers.find((provider) => provider.providerId === savedId)
        : !settingStore.dspProviderEnabled
          ? undefined
          : savedPath
            ? providers.find(
                (provider) =>
                  provider.path === savedPath || provider.legacyPaths?.includes(savedPath),
              )
            : providers.length === 1
              ? providers[0]
              : undefined;
      if (!selected) {
        if (savedId || savedPath) settingStore.disableDspProvider();
        return undefined;
      }
      if (settingStore.dspProviderEnabled) {
        settingStore.$patch(dspProviderRestorePatch(savedId, selected));
      } else {
        // 原声/关闭状态只补所选引擎的运行时路径，保留引擎选择与预设且不自动启用引擎。
        settingStore.$patch({
          dspProviderId: selected.providerId,
          dspProviderPath: selected.path,
        });
      }
      return selected.path;
    };
    const refreshAudioGraphSnapshot = async () => {
      const graph = await engine.getAudioGraph();
      state.playbackDiagnostics.graph = graph
        ? {
            ...graph,
            updatedAt: Date.now(),
          }
        : null;
    };
    let resolveSpatialAudioReady: () => void = () => {};
    const spatialAudioReady = new Promise<void>((resolve) => {
      resolveSpatialAudioReady = resolve;
    });
    const spatialAudioSupport = createSpatialAudioSupport({
      providerPath: configuredProviderPath,
      providerMode: configuredProviderMode,
      graph: () => state.playbackDiagnostics.graph,
      selected: () => settingStore.getEffectiveSelectedImpulseResponse(),
      enabled: () => settingStore.getEffectiveImpulseResponseEnabled(),
      inspect: (path) => window.electron.player.inspectDspProvider(path),
      unsupported: (file, reason) => {
        // 歌手自动套用遇到能力不支持时只退出临时覆盖，保留用户底层选择且不弹手动回退提示。
        if (settingStore.artistAutoEffectOverrideId === file.id) {
          settingStore.setArtistAutoEffectOverride(null);
          return;
        }
        settingStore.selectOriginalSpatialAudio({ manual: false });
        toastStore.warning(`“${file.name}”暂不可用：${reason}，已切换为原声，文件仍保留`, 5000);
      },
    });
    const getSpatialAudioEffectSupport = (file: SpatialAudioEffectEntry) =>
      spatialAudioSupport.support(file);
    const selectSpatialAudioEffect = (
      id: string,
      options?: { preferBuiltIn?: boolean },
    ): boolean => {
      const file = settingStore.impulseResponseFiles.find((item) => item.id === id);
      if (!file) return false;
      const pureIr =
        !file.vpfPath && file.kind !== 'community-combined' && file.kind !== 'community-vpf';
      // 「我的音效」纯 IR 优先交给内置卷积：即使当前第三方引擎不支持 IR 扩展也可选。
      if (options?.preferBuiltIn && pureIr) {
        if (!file.impulseResponsePath) {
          toastStore.warning('音效文件不完整，请重新下载或导入');
          return false;
        }
        settingStore.selectBuiltInImpulseResponse(id);
        return true;
      }
      const support = getSpatialAudioEffectSupport(file);
      if (support.status !== 'supported') {
        toastStore.warning(support.reason);
        return false;
      }
      // 有歌手自动覆盖时，即使底层恰好也是该 id，也要走手动 action 清覆盖并触发手动优先。
      if (
        !settingStore.artistAutoEffectOverrideId &&
        settingStore.impulseResponseEnabled &&
        settingStore.selectedImpulseResponseId === id
      ) {
        return true;
      }
      settingStore.setSelectedImpulseResponse(id);
      return true;
    };
    const getBaseSpatialAudioEffect = (): AudioEffectPlaybackOptions | null => {
      const file = settingStore.getSelectedImpulseResponse();
      return spatialAudioEffectOptions({
        providerPath: configuredProviderPath(),
        providerMode: configuredProviderMode(),
        providerPresetJson: configuredProviderPreset(),
        enabled: settingStore.impulseResponseEnabled,
        file,
        support: file ? getSpatialAudioEffectSupport(file) : undefined,
        impulseResponseMix: file ? settingStore.getImpulseResponseMix(file.id) : undefined,
      });
    };
    const getActiveSpatialAudioEffect = (): AudioEffectPlaybackOptions | null => {
      const overrideId = settingStore.artistAutoEffectOverrideId;
      if (overrideId) {
        const overrideFile = settingStore.impulseResponseFiles.find(
          (item) => item.id === overrideId,
        );
        if (overrideFile) {
          const support = getSpatialAudioEffectSupport(overrideFile);
          // 引擎能力复检（checking）期间回落底层选择，防止 checking 分支丢掉底层预设/IR。
          if (support.status === 'checking') return getBaseSpatialAudioEffect();
          return spatialAudioEffectOptions({
            providerPath: configuredProviderPath(),
            providerMode: configuredProviderMode(),
            providerPresetJson: configuredProviderPreset(),
            enabled: true,
            file: overrideFile,
            support,
            impulseResponseMix: settingStore.getImpulseResponseMix(overrideFile.id),
          });
        }
      }
      return getBaseSpatialAudioEffect();
    };
    const showPlaybackNotice = (code: string, track?: Song | null, error?: unknown) => {
      const userStore = useUserStore();
      const vipInfo = (userStore.info?.extendsInfo?.vip as any) || {};
      const busiVip: any[] = vipInfo?.busi_vip || [];
      const hasSvip = busiVip.some((v: any) => v.product_type === 'svip' && v.is_vip === 1);
      const hasTvip = busiVip.some((v: any) => v.product_type === 'tvip' && v.is_vip === 1);
      const isUserNovip = !userStore.isLoggedIn || (!hasSvip && !hasTvip);

      const notice = resolvePlaybackNotice({
        code,
        track,
        autoNextEnabled: settingStore.autoNext,
        autoNextDelaySeconds: settingStore.autoNextDelaySeconds,
        isUserNovip,
        error,
        mvAudioFallbackFailureReason: state.mvAudioFallbackFailureReason,
      });
      if (code.startsWith('audio-effect-') || code.startsWith('stem-mix-')) {
        // Effect feedback stays inline and does not trigger a playback-error toast.
        if (
          state.playbackNotice?.code.startsWith('audio-effect-') ||
          state.playbackNotice?.code.startsWith('stem-mix-')
        )
          state.playbackNotice = null;
        state.audioEffectError = notice.reason;
        return;
      }
      if (code.startsWith('audio-quality-') || code.startsWith('audio-source-')) {
        // The previous source is still playing: report the failed operation without
        // putting the song into the fatal playback-error/recovery state.
        const trackName = String(track?.name ?? '').trim();
        toastStore.standard(
          [notice.reason, notice.detail].filter(Boolean).join('\n'),
          'warning',
          6000,
          undefined,
          trackName ? `${notice.title} · ${trackName}` : notice.title,
        );
        return;
      }
      state.playbackNotice = notice;
    };

    const clearPlaybackNotice = (trackId?: string | number | null) => {
      state.audioEffectError = '';
      if (!state.playbackNotice) return;
      if (
        trackId !== undefined &&
        trackId !== null &&
        state.playbackNotice.trackId !== String(trackId)
      )
        return;
      state.playbackNotice = null;
    };

    const recoverPlaybackStatusAfterOutputChange = (
      playerState: {
        playing?: boolean;
        paused?: boolean;
        duration?: number;
        timePos?: number;
      } | null,
    ) => {
      if (!playerState?.playing && !playerState?.paused) return;
      if (
        state.enginePlayback.status !== 'error' &&
        state.playbackIntent.phase !== 'failed' &&
        !state.playbackNotice
      )
        return;

      state.lastError = null;
      state.awaitingTrackLoad = false;
      state.supersededNativeTrackSeq = null;
      clearPlaybackNotice(state.currentTrackId);

      if (typeof playerState.duration === 'number' && playerState.duration > 0) {
        state.duration = playerState.duration;
      }
      if (typeof playerState.timePos === 'number' && playerState.timePos >= 0) {
        state.currentTime = playerState.timePos;
        state.currentTimeUpdatedAt = Date.now();
      }

      setPlaybackIntentPlayback(state, Boolean(playerState.playing));
      setEnginePlaybackStatus(state, playerState.playing ? 'playing' : 'paused');
      if (playerState.playing) historyManager.observeCloudHistory();
      settingStore.syncPreventSleep(Boolean(playerState.playing));
      engine.updateMediaPlaybackState(buildMediaState(state));
    };

    const deviceManager = createDeviceManager(state, engine, settingStore, {
      recoverPlaybackStatusAfterOutputChange,
      notifyOutputDeviceDisconnectPause: (message) => {
        toastStore.info(message, 4200);
      },
    });

    // 播放管理器先创建，其回调在运行时才经由该引用调用 AB 循环控制器。
    const abLoopRef: { manager?: ReturnType<typeof createAbLoopController> } = {};
    const playbackManager = createPlaybackManager(
      state,
      engine,
      playlistStore,
      settingStore,
      lyricStore,
      resolver,
      historyManager,
      showPlaybackNotice,
      clearPlaybackNotice,
      (error) => deviceManager.handleOutputDeviceError(normalizePlayerErrorPayload(error)),
      () => {
        void listeningTimeManager.flush('完整播放');
      },
      () => localListenHistory.stop(),
      (context, url, key, error) => {
        // 刷新未提交时当前快照仍指向旧源，新候选的失败由刷新流程独立记录。
        if (state.audioSourceRefreshRequestSeq === state.playbackRequestSeq)
          return Promise.resolve();
        return recordDomainAffinityFailure(context, url, key, error);
      },
      {
        reset: () => abLoopRef.manager?.reset(),
        isEnabled: () => state.abLoop.enabled,
      },
      () => outputStore.snapshot?.protocol,
      () => seekDisabledReason.value,
    );
    const abLoopManager = createAbLoopController(state.abLoop, {
      getDurationMs: () => Math.max(0, Math.round(state.duration * 1000)),
      getPositionMs: () => projectPlaybackClockPositionMs(playbackClock.value),
      getSeekCheckpointMs: () =>
        state.seekTargetTime !== null && Number.isFinite(state.seekTargetTime)
          ? Math.round(state.seekTargetTime * 1000)
          : null,
      isSupported: () =>
        Boolean(state.currentTrackId) &&
        !state.isLiveStream &&
        state.isSeekable &&
        !isRemoteOutput.value,
      isLoading: () => getPlaybackIsLoading(state) || state.awaitingTrackLoad,
      hasError: () => getPlaybackHasFailed(state) || Boolean(state.lastError),
      isPlaying: () => getPlaybackIsPlaying(state),
      isAdvancing: () => playbackClock.value.isAdvancing === true,
      getPlaybackRate: () => {
        const rate = Number(playbackClock.value.playbackRate);
        return Number.isFinite(rate) && rate > 0 ? rate : 1;
      },
      isSeeking: () => state.seekTargetTime !== null || state.nativeSeekActive,
      isAutoplay: () => state.playbackIntent.shouldPlay,
      seek: (positionMs) => {
        void playbackManager.seek(positionMs / 1000);
      },
      play: () => {
        setPlaybackIntentPlayback(state, true);
        settingStore.syncPreventSleep(true);
        engine.updateMediaPlaybackState(buildMediaState(state));
        void engine.play().catch((error) => {
          logger.warn('PlayerStore', 'AB loop restart playback failed', error);
        });
      },
      onChanged: (snapshot: AbLoopSnapshot) =>
        emitPlayerEvent('abloopchange', { abLoop: snapshot }),
    });
    abLoopRef.manager = abLoopManager;
    onScopeDispose(() => abLoopManager?.dispose());
    if (!isWallpaperSurface()) {
      // 可用性只由主窗口维护；壁纸镜像直接采信 nowPlaying 快照里的 abLoop。
      watch(
        () =>
          [
            state.currentTrackId,
            state.duration,
            state.isLiveStream,
            state.isSeekable,
            state.awaitingTrackLoad,
            state.playbackIntent.phase,
            state.enginePlayback.status,
            state.lastError,
            isRemoteOutput.value,
          ] as const,
        () => abLoopManager?.refresh(),
        { immediate: true },
      );
      watch(
        () =>
          [
            playbackClock.value.positionMs,
            playbackClock.value.isAdvancing,
            playbackClock.value.playbackRate,
            state.seekTargetTime,
            state.nativeSeekActive,
            state.awaitingTrackLoad,
            getPlaybackIsPlaying(state),
          ] as const,
        () => abLoopManager?.schedule(),
      );
    }
    const configureAbLoop = (startMs: number, endMs: number, enabled: boolean) =>
      abLoopManager?.configure(startMs, endMs, enabled) ?? false;
    const markAbLoop = (end: boolean) => abLoopManager?.mark(end);
    const resetAbLoop = () => abLoopManager?.reset();
    onScopeDispose(() => playbackManager.cancelStemMixPreparation());
    // ── 伴唱混音：三路分轨混音开关与滑块 ──
    const normalizeStemMixBalance = (value: unknown) => {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) return 0;
      return Math.max(-1, Math.min(1, parsed));
    };
    /** 拖动滑块时只把比例实时下发到已激活的三路会话，不改写已持久化的设置。 */
    const previewStemBalance = (position: number) => {
      if (!settingStore.stemMixingEnabled) return;
      if (!state.stemMixStream || !state.currentTrackId) return;
      if (String(state.stemMixStream.trackId) !== String(state.currentTrackId)) return;
      void engine.setStemBalance(normalizeStemMixBalance(position)).catch((error: unknown) => {
        logger.warn('PlayerStore', 'Stem balance preview failed:', error);
      });
    };
    const setStemBalance = (position: number) => {
      const value = normalizeStemMixBalance(position);
      settingStore.stemBalance = value;
      previewStemBalance(value);
    };
    const setStemMixingEnabled = (enabled: boolean) => {
      const next = Boolean(enabled);
      if (Boolean(settingStore.stemMixingEnabled) === next) return;
      const reusableStemSession =
        Boolean(state.stemMixStream) &&
        Boolean(state.currentTrackId) &&
        String(state.stemMixStream?.trackId ?? '') === String(state.currentTrackId) &&
        state.audioEffect === 'none';
      settingStore.stemMixingEnabled = next;
      if (!next) {
        playbackManager.cancelStemMixPreparation?.();
        // 附加可能已在原生提交、但渲染层尚未收到确认，关闭也必须把输出退回原声。
        if (state.currentAudioUrl && !reusableStemSession)
          void engine.setStemBalance(0).catch((error: unknown) => {
            logger.warn('PlayerStore', 'Cancel pending stem balance failed:', error);
          });
      }
      if (next) {
        state.audioEffect = 'none';
        state.audioEffectError = '';
        if (reusableStemSession) {
          // 本歌内三路分轨仍保留：直接恢复混音目标比例，不重新加载音频
          const balance = normalizeStemMixBalance(settingStore.stemBalance);
          state.currentResolvedAudioEffect = 'none';
          void engine.setStemBalance(balance).catch((error: unknown) => {
            logger.warn('PlayerStore', 'Restore stem balance failed:', error);
          });
          return;
        }
      } else if (reusableStemSession) {
        // 关闭混音不重载音频：保留三路会话，只把输出切回原声；滑杆比例继续记忆
        void engine.setStemBalance(0).catch((error: unknown) => {
          logger.warn('PlayerStore', 'Switch to original lane failed:', error);
        });
        return;
      }
      if (!state.currentTrackId) return;
      if (getPlaybackIsLoading(state) || state.nativeSeekActive || state.seekTargetTime != null) {
        if (next) state.pendingSettingRefresh = true;
        return;
      }
      if (!state.currentAudioUrl) return;
      if (next) {
        const track =
          findTrackById(state.currentTrackId, state.currentPlaylist, playlistStore) ??
          state.currentTrackSnapshot;
        if (
          track &&
          state.currentResolvedAudioEffect === 'none' &&
          state.currentResolvedSourceKind === 'catalog'
        ) {
          // 现有原声继续播放，后台附加分轨；不为打开伴唱重载或重新定位主轨。
          void playbackManager.prepareStemMix(track);
        } else {
          void refreshCurrentTrack({ seamless: false });
        }
      }
    };
    let audioDeviceListListenerRegistered = false;

    const sleepTimer = createSleepTimer(
      state.sleepTimer,
      () => ({ trackId: state.currentTrackId, playing: getPlaybackIsPlaying(state) }),
      (action) => {
        playbackManager.clearAutoNextTimer();
        playbackManager.clearGaplessPreparedSource();
        let paused = Promise.resolve();
        // Cancel pending source/resume work as well as currently audible playback.
        if (getPlaybackIsLoading(state) || state.awaitingTrackLoad || state.isResuming) {
          playbackManager.stop();
        } else {
          setPlaybackIntentPlayback(state, false);
          setEnginePlaybackStatus(state, 'paused');
          const requestSeq = state.playbackRequestSeq;
          paused = engine.pause().catch((error) => {
            logger.warn('PlayerStore', 'Sleep timer pause failed', error);
            if (requestSeq === state.playbackRequestSeq) playbackManager.stop();
          });
          engine.updateMediaPlaybackState(buildMediaState(state));
        }
        settingStore.syncPreventSleep(false);
        if (action !== 'pause') {
          state.sleepTimer.executing = true;
          void paused
            .then(async () => {
              const execute = window.electron?.power?.executeSleepTimerAction;
              if (!execute) throw new Error('请重启 EchoMusic 后使用退出或关机动作');
              const result = await execute(action);
              if (!result.ok) throw new Error(result.error);
            })
            .catch((error) => {
              state.sleepTimer.error = cleanUserErrorMessage(error, '定时操作失败，请稍后重试');
              toastStore.show(state.sleepTimer.error, 'danger', 8000);
            })
            .finally(() => {
              state.sleepTimer.executing = false;
            });
        }
      },
    );
    let sleepTimerInterval: ReturnType<typeof setInterval> | undefined;
    watch(
      () => state.sleepTimer.deadline,
      (deadline) => {
        clearInterval(sleepTimerInterval);
        sleepTimerInterval = undefined;
        if (deadline !== null) {
          playbackManager.clearGaplessPreparedSource();
          sleepTimerInterval = setInterval(sleepTimer.tick, 250);
        }
      },
      { flush: 'sync' },
    );
    onScopeDispose(() => clearInterval(sleepTimerInterval));

    // 续播位置的定时保存每秒一次，必须有人收：它的回收注册写在 setup 阶段，因为 init()
    // 会跨多个 await，等落回里面时 Vue 已经没有活动 effect scope，那时调 onScopeDispose
    // 只会打一条 warn、什么都不注册，定时器与 watch 都收不回来（node --test 里表现为
    // 文件级 60s 超时）。setup 阶段注册的回收归 pinia 的 store scope 所有，store.$dispose()
    // 与组件卸载都会执行到。
    let resumeSaveTimer: ReturnType<typeof setInterval> | null = null;
    let resumeSaveWatchStop: (() => void) | null = null;
    onScopeDispose(() => {
      if (resumeSaveTimer) clearInterval(resumeSaveTimer);
      resumeSaveTimer = null;
      resumeSaveWatchStop?.();
      resumeSaveWatchStop = null;
    });

    const toggleLyricView = (open?: boolean) => {
      state.isLyricViewOpen = open ?? !state.isLyricViewOpen;
    };

    // 切歌重入保护：防止极短音频 / 临近结尾 seek / 异常重复 EOF 等场景下
    // handlePlaybackEnded 在上一次切歌尚未完成时被再次触发，导致连续多次切换。
    let handlingPlaybackEnd = false;
    // 记录线归属由起播时的认领决定（详情页点播 vs 其它入口），这里不再按队列前缀猜。
    const currentResumeEntry = () =>
      resolveResumeEntry(state, {
        albumId: state.currentTrackSnapshot?.albumId ?? null,
        ...resumeOwnership(
          state.currentTrackSnapshot ?? null,
          state.currentSourceQueueId ?? playlistStore.activeQueueId,
        ),
        // 这次起播没带认领时用队列上的归属兜底：重启恢复出来的队列不会走起播那条路
        claim: activeResumeClaim(
          state,
          resumeClaimFromQueues(
            playlistStore.playbackQueues,
            state.currentSourceQueueId ?? playlistStore.activeQueueId,
          ),
        ),
      });
    // 续播桶按账号换装：归档前把播放中的进度结算一笔进旧账号的桶，
    // 对齐 localListenHistory.flush 的时序，别把最后一段丢给下一个账号。
    const swapResumeVaultForAccount = (account: string) => {
      swapResumeVaultOwner(state, account, () => {
        const trackId = String(state.currentTrackId ?? '');
        if (!trackId || !(state.duration > 0)) return;
        rememberResumePosition(
          state,
          trackId,
          state.currentTime,
          state.duration,
          currentResumeEntry(),
          { title: state.currentTrackSnapshot?.title ?? state.currentTrackSnapshot?.name },
        );
      });
    };
    const handlePlaybackEnded = async () => {
      if (handlingPlaybackEnd) return;
      handlingPlaybackEnd = true;
      try {
        if (state.autoNextSuppressed) {
          setPlaybackIntentPlayback(state, false);
          setEnginePlaybackStatus(state, 'paused');
          return;
        }
        const sourceQueueId = resolvePlaybackSourceQueueId({
          currentSourceQueueId: state.currentSourceQueueId,
          activeQueueId: playlistStore.activeQueue?.id,
        });
        if (sourceQueueId === PERSONAL_FM_QUEUE_ID) {
          await playbackManager.advancePersonalFm(true);
          return;
        }
        if (sourceQueueId === DISCOVER_QUEUE_ID) {
          await playbackManager.next({ gaplessTransition: true });
          return;
        }
        await playbackManager.next({
          automatic: true,
          gaplessTransition: settingStore.effectiveTrackTransitionMode !== 'none',
        });
      } finally {
        handlingPlaybackEnd = false;
      }
    };

    const registerSettingWatchers = () => {
      if (state.settingsWatcherRegistered) return;
      state.settingsWatcherRegistered = true;
      let snapshot = {
        defaultAudioQuality: settingStore.defaultAudioQuality,
        compatibilityMode: settingStore.compatibilityMode,
        viperQualityEnabled: settingStore.viperQualityEnabled,
        volumeFade: settingStore.volumeFade,
        volumeFadeTime: settingStore.volumeFadeTime,
        trackTransitionMode: settingStore.effectiveTrackTransitionMode,
        fadeCrossSecs: settingStore.fadeCrossSecs,
        automixMatchTempo: settingStore.automixMatchTempo,
        outputDevice: settingStore.outputDevice,
        exclusiveAudioDevice: settingStore.exclusiveAudioDevice,
        playbackStallTimeout: settingStore.playbackStallTimeout,
        pauseOnOutputDeviceDisconnect: settingStore.pauseOnOutputDeviceDisconnect,
        volumeNormalization: settingStore.volumeNormalization,
        volumeNormalizationLufs: settingStore.volumeNormalizationLufs,
      };
      const unsubscribePauseOnDeviceDisconnect = watch(
        () => settingStore.pauseOnOutputDeviceDisconnect,
        (enabled) => {
          void window.electron?.player?.setPauseOnDeviceDisconnect(enabled);
        },
        { immediate: true },
      );
      // 歌曲过渡设置下发给 native 引擎；模式/时长变化时引擎会丢弃按旧设置准备的下一首。
      const unsubscribeTrackTransition = watch(
        () =>
          [
            settingStore.effectiveTrackTransitionMode,
            settingStore.fadeCrossSecs,
            settingStore.automixMatchTempo,
          ] as const,
        ([mode, fadeSecs, matchTempo]) => {
          engine.setTransitionSettings({ mode, fadeSecs, matchTempo });
        },
        { immediate: true },
      );
      // Capabilities can resolve without a settings mutation. Watch both the
      // persisted selection and runtime support through the effective command.
      const unsubscribeSpatialAudio = watch(
        () => JSON.stringify(getActiveSpatialAudioEffect()),
        () => spatialAudioEffectQueue.enqueue(getActiveSpatialAudioEffect()),
      );
      const unsubscribeGaplessQueueDecision = watch(
        () => playbackManager.getGaplessInvalidationKey(),
        () => playbackManager.clearGaplessPreparedSource(),
        { flush: 'sync' },
      );
      // 输出协议切换后立即清理本地无缝预准备（含 timedOutGaplessPrepareKey），
      // 覆盖主进程已切 ownsTransport 但渲染层尚未收到 session-changed 的窗口。
      const unsubscribeGaplessOutputProtocol = watch(
        () => outputStore.snapshot?.protocol ?? 'local',
        () => playbackManager.clearGaplessPreparedSource(),
        { flush: 'sync' },
      );
      // 音箱端调节音量：主进程轮询更新 snapshot.volume 并推送快照，这里只回写本地音量状态（不回发 IPC 防回声）。
      const unsubscribeXiaomiRemoteVolume = watch(
        () => {
          const snap = outputStore.snapshot;
          return snap?.protocol === 'xiaomi' && typeof snap.volume === 'number'
            ? snap.volume
            : null;
        },
        (remoteVolume) => {
          if (remoteVolume == null) return;
          audioManager.syncRemoteVolume(remoteVolume);
        },
      );
      const unsubscribePendingSourceRefresh = watch(
        () =>
          state.pendingSettingRefresh &&
          !!state.currentTrackId &&
          !getPlaybackIsLoading(state) &&
          !getPlaybackHasFailed(state) &&
          !state.nativeSeekActive &&
          state.seekTargetTime == null &&
          state.audioSourceRefreshRequestSeq == null,
        (ready) => {
          if (!ready) return;
          state.pendingSettingRefresh = false;
          void refreshCurrentTrack({ seamless: true });
        },
        { flush: 'post' },
      );
      // 保存取消函数，以便在需要时清理订阅
      // 显式 watch 播放相关的 14 个设置字段，替代对整个 settings 树的 $subscribe 深遍历
      // （settings 是最大的持久化 store，任一字段突变都不应触发全树 traverse）
      const unsubscribeSettings = watch(
        () =>
          [
            settingStore.defaultAudioQuality,
            settingStore.compatibilityMode,
            settingStore.viperQualityEnabled,
            settingStore.volumeFade,
            settingStore.volumeFadeTime,
            settingStore.effectiveTrackTransitionMode,
            settingStore.fadeCrossSecs,
            settingStore.automixMatchTempo,
            settingStore.outputDevice,
            settingStore.exclusiveAudioDevice,
            settingStore.playbackStallTimeout,
            settingStore.pauseOnOutputDeviceDisconnect,
            settingStore.volumeNormalization,
            settingStore.volumeNormalizationLufs,
          ] as const,
        () => {
          const compatibilityChanged =
            settingStore.compatibilityMode !== snapshot.compatibilityMode;
          const viperQualityChanged =
            settingStore.viperQualityEnabled !== snapshot.viperQualityEnabled;
          const qualityPolicyChanged = compatibilityChanged || viperQualityChanged;
          const shouldRefresh =
            (state.currentAudioQualityOverride === null &&
              settingStore.defaultAudioQuality !== snapshot.defaultAudioQuality) ||
            qualityPolicyChanged;
          const shouldUpdateFade =
            settingStore.volumeFade !== snapshot.volumeFade ||
            settingStore.volumeFadeTime !== snapshot.volumeFadeTime;
          const shouldUpdateGapless =
            settingStore.effectiveTrackTransitionMode !== snapshot.trackTransitionMode ||
            settingStore.fadeCrossSecs !== snapshot.fadeCrossSecs ||
            settingStore.automixMatchTempo !== snapshot.automixMatchTempo;
          const shouldUpdateOutputDevice =
            settingStore.outputDevice !== snapshot.outputDevice ||
            settingStore.exclusiveAudioDevice !== snapshot.exclusiveAudioDevice;
          const shouldUpdateStallTimeout =
            settingStore.playbackStallTimeout !== snapshot.playbackStallTimeout;
          const shouldUpdateVolumeNormalization =
            settingStore.volumeNormalization !== snapshot.volumeNormalization;
          const shouldUpdateReferenceLufs =
            settingStore.volumeNormalizationLufs !== snapshot.volumeNormalizationLufs;
          snapshot = {
            defaultAudioQuality: settingStore.defaultAudioQuality,
            compatibilityMode: settingStore.compatibilityMode,
            viperQualityEnabled: settingStore.viperQualityEnabled,
            volumeFade: settingStore.volumeFade,
            volumeFadeTime: settingStore.volumeFadeTime,
            trackTransitionMode: settingStore.effectiveTrackTransitionMode,
            fadeCrossSecs: settingStore.fadeCrossSecs,
            automixMatchTempo: settingStore.automixMatchTempo,
            outputDevice: settingStore.outputDevice,
            exclusiveAudioDevice: settingStore.exclusiveAudioDevice,
            playbackStallTimeout: settingStore.playbackStallTimeout,
            pauseOnOutputDeviceDisconnect: settingStore.pauseOnOutputDeviceDisconnect,
            volumeNormalization: settingStore.volumeNormalization,
            volumeNormalizationLufs: settingStore.volumeNormalizationLufs,
          };
          if (shouldRefresh) {
            const refreshing =
              state.audioSourceRefreshRequestSeq != null &&
              state.audioSourceRefreshRequestSeq === state.playbackRequestSeq;
            const requestedQuality =
              state.currentAudioQualityOverride ?? settingStore.defaultAudioQuality;
            const alreadyRequested =
              refreshing &&
              state.audioSourceRefreshQuality === requestedQuality &&
              !qualityPolicyChanged;
            if (!alreadyRequested) {
              if (refreshing || getPlaybackIsLoading(state) || state.pendingSettingRefresh)
                state.pendingSettingRefresh = true;
              else void refreshCurrentTrack({ seamless: true });
            }
          }
          if (shouldUpdateFade && getPlaybackIsPlaying(state)) {
            void audioManager.fadeVolume(state.volume, {
              durationMs: 120,
              respectUserVolume: false,
            });
          }
          // Reprepare pending plans, but let a transition already rendering finish normally.
          if (shouldUpdateGapless) playbackManager.invalidateGaplessForSettings();
          if (shouldUpdateOutputDevice)
            void deviceManager.applyOutputDevice(settingStore.outputDevice);
          if (shouldUpdateStallTimeout)
            engine.setStallTimeout(settingStore.playbackStallTimeout ?? 8);
          if (shouldUpdateVolumeNormalization)
            audioManager.setVolumeNormalization(settingStore.volumeNormalization);
          if (shouldUpdateReferenceLufs)
            audioManager.setReferenceLufs(settingStore.volumeNormalizationLufs);
        },
      );
      // 输出补偿只叠加到本机输出，独立 watch 下发，避免触发音源刷新等其他设置分支。
      const unsubscribeOutputGainDb = watch(
        () => settingStore.outputGainDb,
        (db) => {
          engine.setOutputGainDb(db);
        },
      );
      // 返回清理函数
      return () => {
        unsubscribeOutputGainDb();
        unsubscribePauseOnDeviceDisconnect();
        unsubscribeTrackTransition();
        unsubscribeSpatialAudio();
        unsubscribeGaplessQueueDecision();
        unsubscribeGaplessOutputProtocol();
        unsubscribeXiaomiRemoteVolume();
        unsubscribePendingSourceRefresh();
        unsubscribeSettings();
      };
    };

    const disableActiveSpatialAudioEffect = (failedEffect?: AudioEffectPlaybackOptions | null) => {
      if (
        failedEffect &&
        JSON.stringify(getActiveSpatialAudioEffect()) !== JSON.stringify(failedEffect)
      )
        return;
      // 歌手自动覆盖下发失败时只撤销临时覆盖并加入冷却，不动用户底层预设或 IR 开关。
      if (settingStore.artistAutoEffectOverrideId) {
        const failedOverrideId = settingStore.artistAutoEffectOverrideId;
        settingStore.failArtistAutoEffectOverride(failedOverrideId);
        spatialAudioEffectQueue.enqueue(getActiveSpatialAudioEffect());
        toastStore.warning('当前歌手音效应用失败，已恢复原音效', 4200);
        return;
      }
      if (failedEffect?.providerPath) {
        if (configuredProviderPath() !== failedEffect.providerPath) return;
        if (failedEffect.providerResources?.length) {
          // A rejected file is not proof the engine itself cannot run. Unload
          // all of the file's resources, keep the engine and preserve downloads.
          settingStore.selectOriginalSpatialAudio({ manual: false });
          spatialAudioEffectQueue.enqueue(getActiveSpatialAudioEffect());
          toastStore.warning('音效应用失败，已切换为原声，文件仍保留', 4200);
          return;
        }
        settingStore.disableDspProvider();
        const builtinEffect = getActiveSpatialAudioEffect();
        spatialAudioEffectQueue.enqueue(builtinEffect);
        toastStore.warning(
          builtinEffect
            ? '第三方音效引擎加载失败，已改用内置音效处理'
            : '第三方音效引擎加载失败，已自动停用',
          4200,
        );
        return;
      }
      if (failedEffect) {
        const current = getActiveSpatialAudioEffect();
        if (current?.impulseResponsePath !== failedEffect.impulseResponsePath) {
          return;
        }
      }
      if (!settingStore.impulseResponseEnabled) return;
      settingStore.impulseResponseEnabled = false;
      spatialAudioEffectQueue.enqueue(null);
      toastStore.warning('音效加载失败，已自动关闭', 4200);
    };
    let appliedSpatialAudioEffect: AudioEffectPlaybackOptions | null | undefined;
    const canPatchBasicDspMix = (
      previous: AudioEffectPlaybackOptions | null | undefined,
      next: AudioEffectPlaybackOptions | null,
    ) =>
      !!previous &&
      !!next &&
      !previous.providerPath &&
      !next.providerPath &&
      !!previous.impulseResponsePath &&
      previous.impulseResponsePath === next.impulseResponsePath &&
      previous.impulseResponseMix !== next.impulseResponseMix;
    const applySpatialAudioEffect = async (effect: AudioEffectPlaybackOptions | null) => {
      if (canPatchBasicDspMix(appliedSpatialAudioEffect, effect)) {
        try {
          await engine.setAudioGraphParameter({
            kind: 'spatial',
            name: 'mix',
            value: effect?.impulseResponseMix ?? DEFAULT_BASIC_DSP_CONVOLUTION_MIX,
          });
        } catch {
          // A stale native build may not expose spatial.mix yet. Reloading preserves
          // correctness and keeps the setting usable while the addon is being updated.
          await engine.setSpatialAudioEffect(effect);
        }
      } else {
        await engine.setSpatialAudioEffect(effect);
      }
      appliedSpatialAudioEffect = effect ? { ...effect } : null;
    };
    const spatialAudioEffectQueue = createLatestRequestQueue<AudioEffectPlaybackOptions | null>({
      apply: applySpatialAudioEffect,
      applied: refreshAudioGraphSnapshot,
      failed: (effect) => disableActiveSpatialAudioEffect(effect),
      report: (error) => logger.warn('音效状态刷新失败', error),
      pendingChange: (pending) => {
        state.spatialAudioEffectApplying = pending;
      },
    });

    const restorePlaybackSessionFromQueue = () => {
      const activeQueue = playlistStore.activeQueue;
      const activeSongs = activeQueue?.songs ?? [];
      const queueTrackId = String(activeQueue?.currentTrackId ?? '');
      const persistedTrackId = String(state.currentTrackId ?? '');
      const targetTrackId = queueTrackId || persistedTrackId;
      const targetTrack = targetTrackId
        ? activeSongs.find((song) => String(song.id) === targetTrackId)
        : undefined;

      clearPlaybackIntent(state);
      setEnginePlaybackStatus(state, 'idle');
      state.currentTime = 0;
      state.currentTimeUpdatedAt = Date.now();
      state.currentAudioUrl = '';
      state.currentPlaybackSource = null;
      state.currentAudioCandidateUrls = [];
      state.currentAudioCandidateSources = [];
      state.currentAudioCandidateIndex = -1;
      state.nativeTrackSeq = null;
      state.supersededNativeTrackSeq = null;
      state.currentResolvedAudioQuality = null;
      state.currentResolvedAudioEffect = 'none';
      state.currentResolvedAudioLoudness = null;
      state.currentResolvedSourceKind = 'catalog';
      state.currentDomainAffinity = null;
      state.stemMixStream = null;
      state.currentAudioQualityOverride = null;
      state.currentCatalogSourceOverrideTrackId = null;
      state.currentCloudSourceOverrideTrackId = null;
      state.historyUploadCommitted = false;
      state.historyUploadTrackId = null;

      if (!targetTrack || !targetTrackId) {
        if (queueTrackId && activeQueue) {
          playlistStore.updateQueueCurrentTrack(null, activeQueue.id);
        }
        state.currentTrackId = null;
        state.currentSourceQueueId = null;
        state.currentPlaylist = null;
        state.currentTrackSnapshot = null;
        state.duration = 0;
        state.lastError = null;
        clearPlaybackNotice();
        engine.updateMediaPlaybackState(buildMediaState(state));
        return;
      }

      state.currentTrackId = targetTrackId;
      state.currentSourceQueueId = activeQueue?.id ?? playlistStore.activeQueueId ?? null;
      state.currentPlaylist = activeSongs.length > 0 ? activeSongs : null;
      state.currentTrackSnapshot = toRawSong(targetTrack);
      state.nativeTrackSeq = null;
      state.supersededNativeTrackSeq = null;
      state.duration = targetTrack.duration || 0;
      state.currentTime = resolveResumePosition(
        state,
        targetTrackId,
        Number(targetTrack.duration) || 0,
        resolveResumeEntry(state, {
          albumId: targetTrack.albumId ?? null,
          ...resumeOwnership(
            targetTrack,
            state.currentSourceQueueId ?? playlistStore.activeQueueId,
          ),
          claim: activeResumeClaim(
            state,
            resumeClaimFromQueues(
              playlistStore.playbackQueues,
              state.currentSourceQueueId ?? playlistStore.activeQueueId,
            ),
          ),
        }),
      );
      state.currentTimeUpdatedAt = Date.now();
      state.lastError = null;
      clearPlaybackNotice();

      const mediaMeta = buildMediaMeta(targetTrack);
      if (mediaMeta) {
        engine.updateMediaMetadata({
          ...mediaMeta,
          durationMs: (targetTrack.duration || 0) * 1000,
        });
      }
      engine.updateMediaPlaybackState(buildMediaState(state));
    };

    const init = async () => {
      // 启动对齐续播桶归属：持久化里 live 字段属于上次关闭时的账号，
      // 与本次登录账号不同就换装（调用点已保证 sqlitePersist 水合完成）。
      swapResumeVaultForAccount(resolveAccountId(userStore));
      const initialRequestSeq = state.playbackRequestSeq;
      // 长内容续播：播放中每秒记录一次进度，暂停时补记一次。
      // 这里只负责创建；回收由 setup 阶段注册的 onScopeDispose 负责（见 resumeSaveTimer 声明处）。
      if (!resumeSaveTimer) {
        resumeSaveTimer = setInterval(() => {
          if (!getPlaybackIsPlaying(state)) return;
          const trackId = String(state.currentTrackId ?? '');
          if (!trackId || !(state.duration > 0)) return;
          const entry = currentResumeEntry();
          rememberResumePosition(state, trackId, state.currentTime, state.duration, entry, {
            title: state.currentTrackSnapshot?.title ?? state.currentTrackSnapshot?.name,
          });
        }, 1000);
      }
      if (!resumeSaveWatchStop) {
        resumeSaveWatchStop = watch(
          () => getPlaybackIsPlaying(state),
          (playing) => {
            if (playing) return;
            const trackId = String(state.currentTrackId ?? '');
            if (!trackId || !(state.duration > 0)) return;
            const entry = currentResumeEntry();
            rememberResumePosition(state, trackId, state.currentTime, state.duration, entry, {
              title: state.currentTrackSnapshot?.title ?? state.currentTrackSnapshot?.name,
            });
          },
        );
      }
      // 只打开过、从没播放过的空桶不要留在续播卡里
      pruneEmptyScopes(state);
      let recoveredLiveSession = false;
      state.audioEffect = normalizeEffect(state.audioEffect);
      // 提前注册 MediaSession handlers，避免启动时丢失系统媒体控制事件
      engine.setMediaSessionHandlers({
        play: () => {
          if (!getPlaybackIsPlaying(state)) playbackManager.togglePlay();
        },
        pause: () => {
          if (getPlaybackIsPlaying(state)) playbackManager.togglePlay();
        },
        previoustrack: () => playbackManager.prev(),
        nexttrack: () => playbackManager.next(),
        seekto: (time) => playbackManager.seek(time),
        seekbackward: (offset) =>
          playbackManager.seek(
            Math.max(0, state.currentTime - (offset ?? settingStore.seekBackwardOffset ?? 5)),
          ),
        seekforward: (offset) =>
          playbackManager.seek(
            Math.min(
              state.duration,
              state.currentTime + (offset ?? settingStore.seekForwardOffset ?? 5),
            ),
          ),
      });

      let runtimeSession = null;
      try {
        runtimeSession = await window.electron?.player?.getRuntimeSession?.();
      } catch (error) {
        logger.warn('Player', 'Failed to recover live playback session', error);
      }
      if (state.playbackRequestSeq === initialRequestSeq) {
        if (runtimeSession && restorePlayerSession(state, runtimeSession)) {
          recoveredLiveSession = true;
          const queue = runtimeSession.session.queue;
          if (queue) {
            playlistStore.activeQueueId = queue.id;
            playlistStore.upsertPlaybackQueueInMemory(queue);
            playlistStore.updateQueueCurrentTrack(state.currentTrackId, queue.id);
          }
          engine.adoptPreparedSource(state.currentPlaybackSource ?? state.currentAudioUrl);
          engine.adoptPreparedTrackLoudness(state.currentResolvedAudioLoudness);
          void playbackManager.completeEmbeddedMetadata();
          const track = state.currentTrackSnapshot!;
          const mediaMeta = buildMediaMeta(track);
          if (mediaMeta)
            engine.updateMediaMetadata({ ...mediaMeta, durationMs: state.duration * 1000 });
          engine.updateMediaPlaybackState(buildMediaState(state), { forceTimeline: true });
          const lyricHash = String(track.hash ?? track.id ?? '');
          if (track.lyric) lyricStore.setLyric(track.lyric, lyricHash);
          if (lyricHash) {
            void lyricStore.fetchLyrics(lyricHash, {
              preserveCurrent: Boolean(track.lyric),
              duration: state.duration * 1000,
              track,
            });
          }
          logger.info('Player', 'Recovered live playback session', {
            trackId: state.currentTrackId,
            nativeTrackSeq: state.nativeTrackSeq,
            sourceQueueId: state.currentSourceQueueId,
          });
        } else {
          restorePlaybackSessionFromQueue();
        }
      }
      disposeRuntimeSessionSync?.();
      // 会话同步标量化：全部 SESSION 字段（playerSession.ts 的 PLAYER_SESSION_KEYS）
      // 与队列状态均为整体替换更新，引用/标量浅比较即可覆盖原 deep traverse 的触发面，
      // 避免对含整个队列数组的 session 做深度遍历，以及队列引用变化时
      // 每次都全队列 JSON 序列化 + IPC。
      disposeRuntimeSessionSync = watch(
        () => {
          const queue = playlistStore.getQueueById(state.currentSourceQueueId);
          return [
            // 直接派生自共享键表，避免手写副本随 PLAYER_SESSION_KEYS 演进而漂移。
            ...PLAYER_SESSION_KEYS.map((key) => state[key]),
            state.currentDomainAffinity?.networkKey,
            state.currentDomainAffinity?.successfulPlaybackKeys,
            state.currentDomainAffinity?.failedPlaybackKeys,
            queue,
            queue?.playbackRevision,
            queue?.currentTrackId,
            queue?.updatedAt,
            state.playbackIntent.phase,
            state.awaitingTrackLoad,
          ];
        },
        () => {
          const bridge = window.electron?.player;
          const ready = state.playbackIntent.phase === 'ready' && !state.awaitingTrackLoad;
          let request: Promise<void> | undefined;
          if (!state.currentTrackId) {
            request = bridge?.syncRuntimeSession?.(null);
          } else if (ready && state.nativeTrackSeq && state.currentAudioUrl) {
            request = bridge?.syncRuntimeSession?.(
              JSON.parse(
                JSON.stringify(
                  capturePlayerSession(
                    state,
                    playlistStore.getQueueById(state.currentSourceQueueId),
                  ),
                ),
              ),
            );
          }
          void request?.catch((error) =>
            logger.warn('Player', 'Failed to sync live playback session', error),
          );
        },
        { immediate: true },
      );
      audioManager.setVolume(state.volume);
      engine.setPlaybackRate(state.playbackRate);
      engine.setEqualizer(state.equalizerGains);
      void (async () => {
        try {
          try {
            await ensureConfiguredProviderPath();
            await settingStore.reconcileSpatialAudioEffects();
          } catch (error) {
            logger.warn('音效设置恢复失败', error);
          }
          // Even a failed file reconciliation must not leave every library item
          // stuck in the initial capability-checking state.
          try {
            await spatialAudioSupport.start();
            spatialAudioEffectQueue.enqueue(getActiveSpatialAudioEffect());
          } catch (error) {
            logger.warn('音效能力检查失败', error);
          }
        } finally {
          resolveSpatialAudioReady();
        }
      })();
      engine.setVolumeNormalization(settingStore.volumeNormalization);
      engine.setReferenceLufs(settingStore.volumeNormalizationLufs);
      engine.setOutputGainDb(settingStore.outputGainDb);
      engine.setLoopFile(false);
      engine.setStallTimeout(settingStore.playbackStallTimeout ?? 8);
      registerSettingWatchers();
      if (!audioDeviceListListenerRegistered) {
        audioDeviceListListenerRegistered = true;
        window.electron?.player?.onAudioDeviceListChanged?.((payload) => {
          void deviceManager.refreshOutputDevices(payload);
        });
        window.electron?.player?.onCoreStateChange?.((payload) => {
          deviceManager.handleCoreStateChange(payload);
        });
      }
      void deviceManager.refreshOutputDevices();

      let lastMediaSessionSync = 0;
      const MEDIA_SESSION_SYNC_MS = 2000;
      let lastEventTimeUpdate = 0;
      const EVENT_TIMEUPDATE_MS = 1000;
      const isCurrentNativePlaybackContext = (payload?: { trackSeq?: number }) => {
        const trackSeq = Number(payload?.trackSeq);
        if (!Number.isFinite(trackSeq) || trackSeq <= 0) return true;
        return state.nativeTrackSeq === null || state.nativeTrackSeq === trackSeq;
      };
      const syncTransportPosition = (payload?: { time?: number; sampledAt?: number }) => {
        if (typeof payload?.time !== 'number' || !Number.isFinite(payload.time)) return;
        if (!matchesPendingSeekTarget(state.seekTargetTime, payload.time)) return;
        state.currentTime = Math.max(0, payload.time);
        state.currentTimeUpdatedAt = payload.sampledAt ?? Date.now();
      };

      const events: PlayerEngineEvents = {
        timeUpdate: (currentTime, payload) => {
          if (!isCurrentNativePlaybackContext(payload) || getPlaybackHasFailed(state)) return;
          // Only file-loaded may bind the native sequence for a new track. While an
          // async source is resolving, these ticks can still belong to the old track.
          if (state.awaitingTrackLoad) return;
          // 卡死恢复护栏：reload 期间还没追回断点的回报值（含归零）一律忽略，UI 停在断点不跳动；
          // 追回到断点附近或超时兜底后解除护栏。
          if (state.stallRecovering) {
            if (
              Date.now() < state.stallRecoverDeadline &&
              currentTime < state.stallRecoverTarget - 1
            )
              return;
            state.stallRecovering = false;
          }
          if (!matchesPendingSeekTarget(state.seekTargetTime, currentTime)) return;
          const previousTime = state.currentTime;
          const now = Date.now();
          const contextualTrackSeq = Number(payload?.trackSeq);
          // PlayerEngine also forwards seeked as a synthetic timeUpdate without context.
          // Only a contextual native tick that advances time proves output samples resumed.
          if (
            Number.isFinite(contextualTrackSeq) &&
            contextualTrackSeq > 0 &&
            currentTime > previousTime + 0.001
          ) {
            state.nativePlaybackEventRevision += 1;
            state.nativePlaybackProgressRevision = state.nativePlaybackEventRevision;
            // 原生时间推进证明实际出声，seek 的合成进度、加载成功和暂停恢复均不计分；
            // 纳入 domainAffinityAttemptSeq 区分同 trackSeq 下的无缝换源切回，保留暂停恢复去重。
            if (
              getPlaybackIsPlaying(state) &&
              !state.nativeSeekActive &&
              state.seekTargetTime === null &&
              state.currentResolvedSourceKind === 'catalog'
            ) {
              const attemptSeq = Number(state.domainAffinityAttemptSeq) || 0;
              void recordDomainAffinitySuccess(
                state.currentDomainAffinity,
                state.currentAudioUrl,
                `${contextualTrackSeq}:${attemptSeq}`,
              );
            }
          }
          state.currentTime = currentTime;
          state.currentTimeUpdatedAt = payload?.sampledAt ?? now;
          listeningTimeManager.tick();
          localListenHistory.tick(
            state.currentTrackSnapshot,
            state.currentTime,
            state.playbackRate,
          );
          void playbackManager.prepareGaplessNext();
          if (now - lastEventTimeUpdate >= EVENT_TIMEUPDATE_MS) {
            lastEventTimeUpdate = now;
            emitPlayerEvent('timeupdate');
          }
          if (now - lastMediaSessionSync >= MEDIA_SESSION_SYNC_MS) {
            lastMediaSessionSync = now;
            engine.updateMediaPlaybackState(buildMediaState(state));
          }
        },
        durationChange: (duration) => {
          // 切歌加载护栏：file-loaded 之前的 duration 回报（含 setSource 的归零与上一首残留）一律丢弃，
          // 真实时长在 fileLoaded 时从引擎补回
          if (state.awaitingTrackLoad) return;
          if (!Number.isFinite(duration)) return;
          // 卡死恢复 reload 或已知正时长期间，忽略打开失败/输出重开回报的非正时长，避免进度条瞬间归零
          if (duration <= 0 && (state.duration > 0 || state.stallRecovering)) return;
          state.duration = duration;
          engine.updateMediaPlaybackState(buildMediaState(state));
          const trackDuration = state.currentTrackSnapshot?.duration ?? 0;
          if (duration > 0 && trackDuration > 0) {
            const diff = Math.abs(duration - trackDuration);
            lyricStore.lyricSyncWarning = diff > 10 && diff / trackDuration > 0.1;
          } else {
            lyricStore.lyricSyncWarning = false;
          }
        },
        seekStateChange: (payload) => {
          if (!isCurrentNativePlaybackContext(payload)) return;
          if (!matchesPendingSeekTarget(state.seekTargetTime, payload.time)) return;
          const generation = Number(payload.generation);
          if (payload.active) {
            state.nativeSeekActive = true;
            state.nativeSeekGeneration =
              Number.isFinite(generation) && generation > 0 ? generation : null;
            return;
          }
          if (
            state.nativeSeekGeneration !== null &&
            Number.isFinite(generation) &&
            generation > 0 &&
            generation < state.nativeSeekGeneration
          ) {
            // 只忽略真正早于当前 seek 的完成事件。seek 命令超时并回退到重开
            // 解码器时，native 会递增 generation；该较新的完成事件仍应结束动画。
            return;
          }
          state.nativeSeekActive = false;
          state.nativeSeekGeneration = null;
          state.seekTargetTime = null;
        },
        fileLoaded: (payload) => {
          const payloadSeq =
            typeof payload?.seq === 'number' && Number.isFinite(payload.seq) && payload.seq > 0
              ? payload.seq
              : typeof payload?.trackSeq === 'number' &&
                  Number.isFinite(payload.trackSeq) &&
                  payload.trackSeq > 0
                ? payload.trackSeq
                : undefined;
          const payloadStartTime =
            typeof payload?.startTime === 'number' && Number.isFinite(payload.startTime)
              ? Math.max(0, payload.startTime)
              : 0;
          const expectedPath =
            state.currentPlaybackSource?.url ?? state.currentAudioUrl ?? undefined;
          // 引擎能力上报独立于绑定语义：file-loaded 的 capabilities 是引擎对当前实际
          // 加载源的事实，任何采纳路径都必须消费，否则直播流会被误判为普通进度。
          const liveFromPayload = () => payload?.capabilities?.timelineKind === 'live';
          const seekableFromPayload = () => payload?.capabilities?.seekable !== false;
          const applySourceCapabilities = () => {
            state.isLiveStream = liveFromPayload();
            state.sourceSeekable = seekableFromPayload();
          };
          const isCurrentSourceEvent = () =>
            payloadSeq != null &&
            Number(payloadSeq) === Number(state.nativeTrackSeq) &&
            !!expectedPath &&
            (!payload?.path || payload.path === expectedPath);
          if (
            playbackManager.activateGaplessPreparedTransition(
              payloadSeq,
              payloadStartTime,
              payload?.transition,
            )
          ) {
            // gapless commit 不经过 bindNativeTrackLoad，能力上报在此补消费
            if (isCurrentSourceEvent()) applySourceCapabilities();
            return;
          }
          if (
            state.awaitingTrackLoad &&
            (!expectedPath || (payload?.path && payload.path !== expectedPath))
          ) {
            return;
          }
          // 新文件真正加载完成，解除切歌加载护栏，放行后续进度回报
          if (!bindNativeTrackLoad(state, payloadSeq)) {
            // 命令 ack 已完成绑定后到达的同源补充上报（如引擎迟到的真实事件）：
            // 采信其能力上报；异源迟到事件仍按原样忽略。
            if (isCurrentSourceEvent()) applySourceCapabilities();
            return;
          }
          // 直播流时间轴（HLS live）：无时长、不可 seek，恢复播放需重新解析
          applySourceCapabilities();
          void playbackManager.completeEmbeddedMetadata();
          state.playbackEnded = false;
          setEnginePlaybackStatus(state, 'loading');
          // 补回加载窗口内被丢弃的真实时长，避免进度条最大值停留在 0
          if (engine.duration > 0) {
            state.duration = engine.duration;
            engine.updateMediaPlaybackState(buildMediaState(state));
          }
        },
        ended: (payload) => {
          if (
            !state.currentTrackId ||
            state.awaitingTrackLoad ||
            !isCurrentNativePlaybackContext(payload) ||
            state.playbackEnded
          )
            return;
          // AB 终点点位在物理结尾时，原生 EOF 可能先于投影时钟的截止定时器到达：
          // 保持当前歌曲并从 A 点重新循环，不走切歌与结束事件。
          if (!state.recentSeekIgnoreEnd && abLoopManager?.restartAtEnd()) return;
          setEnginePlaybackStatus(state, 'stopped');
          if (!state.recentSeekIgnoreEnd) {
            state.playbackEnded = true;
            const sleepTimerCompleted = sleepTimer.trackEnded();
            emitPlayerEvent('ended');
            if (!sleepTimerCompleted) handlePlaybackEnded();
          } else state.recentSeekIgnoreEnd = false;
        },
        play: (payload) => {
          if (state.awaitingTrackLoad) return;
          if (!isCurrentNativePlaybackContext(payload) || getPlaybackHasFailed(state)) return;
          syncTransportPosition(payload);
          setEnginePlaybackStatus(state, 'playing');
          if (isPlaybackIntentPhase(state, 'loading')) {
            completePlaybackIntent(state, state.playbackIntent.seq, { isPlaying: true });
          } else {
            setPlaybackIntentPlayback(state, true);
          }
          clearPlaybackNotice(state.currentTrackId);
          settingStore.syncPreventSleep(true);
          engine.updateMediaPlaybackState(buildMediaState(state));
          emitPlayerEvent('play');
          // 实际起播确认后才上报云端播放历史；同一次起播内暂停/恢复由提交标记去重
          historyManager.observeCloudHistory();
          // 本地历史记录已在 playback.ts 的 playTrack 中调用
          // 此处不再重复调用，避免同一首歌被记录两次
        },
        pause: (payload) => {
          if (
            !isCurrentNativePlaybackContext(payload) ||
            shouldIgnoreEnginePause(state) ||
            getPlaybackHasFailed(state)
          )
            return;
          syncTransportPosition(payload);
          setEnginePlaybackStatus(state, 'paused');
          setPlaybackIntentPlayback(state, false);
          settingStore.syncPreventSleep(false);
          engine.updateMediaPlaybackState(buildMediaState(state));
          emitPlayerEvent('pause');
        },
        error: (event) => {
          if (event && !event.isTrusted && !(event as any)?.detail) return;
          const detail = (event as CustomEvent<PlayerErrorPayload> | undefined)?.detail;
          const errorTrackSeq = Number(detail?.trackSeq);
          const isOutputError = Boolean(detail?.errorCode?.startsWith('output-'));
          if (
            (!isOutputError &&
              state.awaitingTrackLoad &&
              (!Number.isFinite(errorTrackSeq) ||
                errorTrackSeq <= 0 ||
                errorTrackSeq === state.supersededNativeTrackSeq)) ||
            (!isOutputError && !isCurrentNativePlaybackContext(detail))
          ) {
            return;
          }
          const requestSeq = state.playbackRequestSeq;
          const trackId = String(state.currentTrackId ?? '');
          // 在首次 await 前捕获刷新状态，不能在刷新结束后把新源的旧错误扣到原音源。
          const isRefreshSourceError = state.audioSourceRefreshRequestSeq === requestSeq;
          const isCurrentRequest = () =>
            requestSeq === state.playbackRequestSeq &&
            String(state.currentTrackId ?? '') === trackId;
          void (async () => {
            const wasPlayingBeforeOutputError = getPlaybackIsPlaying(state);
            if (detail?.message) {
              const handledOutputError = await deviceManager.handleOutputDeviceError(detail);
              if (!isCurrentRequest()) return;
              if (handledOutputError) {
                engine.updateMediaPlaybackState(buildMediaState(state));
                if (wasPlayingBeforeOutputError && !getPlaybackIsPlaying(state)) {
                  emitPlayerEvent('pause');
                }
                return;
              }
            }

            const triedFallback = await playbackManager.recoverAudioSource({
              error: detail,
              reason: 'player-error',
              position: state.currentTime,
              ...(isRefreshSourceError ? { skipDomainAffinityFailure: true } : {}),
            });
            if (triedFallback) return;
            if (!isCurrentRequest()) return;

            state.lastError = (event as any)?.type ?? 'playback-error';
            setEnginePlaybackStatus(state, 'error');
            showPlaybackNotice('playback-failed', state.currentTrackSnapshot, detail);
            playbackManager.applyFailedPlaybackState({ keepResolvedSource: true });
            settingStore.syncPreventSleep(false);
            if (!state.autoNextSuppressed && settingStore.autoNext && state.currentPlaylist?.length)
              playbackManager.scheduleAutoNext();
            else playbackManager.clearAutoNextTimer();
            emitPlayerEvent('error', { error: state.lastError ?? 'playback-error' });
          })();
        },
        stalled: (position) => {
          if (state.awaitingTrackLoad) return;
          void playbackManager.recoverFromStall(position);
        },
        coreStateChange: (payload) => {
          state.nativePlaybackEventRevision += 1;
          state.playbackDiagnostics.core = {
            ...payload,
            updatedAt: Date.now(),
            revision: state.nativePlaybackEventRevision,
          };
        },
        aoStateChange: (payload) => {
          state.nativePlaybackEventRevision += 1;
          state.playbackDiagnostics.ao = {
            ...payload,
            updatedAt: Date.now(),
            revision: state.nativePlaybackEventRevision,
          };
        },
        packetCacheStats: (payload) => {
          state.playbackDiagnostics.packetCache = payload
            ? {
                ...payload,
                updatedAt: Date.now(),
              }
            : null;
        },
        audioOutputStats: (payload) => {
          state.playbackDiagnostics.output = payload
            ? {
                ...payload,
                updatedAt: Date.now(),
              }
            : null;
        },
        audioGraphChange: (payload) => {
          state.playbackDiagnostics.graph = payload
            ? {
                ...payload,
                updatedAt: Date.now(),
              }
            : null;
        },
        seeked: (currentTime) => {
          if (!matchesPendingSeekTarget(state.seekTargetTime, currentTime)) return;
          state.seekTargetTime = null;
          if (state.awaitingTrackLoad) return;
          state.currentTime = currentTime;
          state.currentTimeUpdatedAt = Date.now();
          listeningTimeManager.resetPosition();
          engine.updateMediaPlaybackState(buildMediaState(state), { forceTimeline: true });
        },
      };
      engine.setEvents(events);
      window.electron?.player?.getState?.().then((playerState) => {
        if (!playerState) return;
        if (state.playbackRequestSeq !== initialRequestSeq || state.awaitingTrackLoad) return;
        if (state.nativeTrackSeq && playerState.trackSeq !== state.nativeTrackSeq) return;
        if (playerState.playing && !getPlaybackIsPlaying(state)) {
          setPlaybackIntentPlayback(state, true);
          settingStore.syncPreventSleep(true);
        }
        setEnginePlaybackStatus(
          state,
          playerState.playing ? 'playing' : playerState.paused ? 'paused' : 'idle',
        );
        if (playerState.duration > 0) state.duration = playerState.duration;
        if (playerState.timePos > 0) {
          state.currentTime = playerState.timePos;
          state.currentTimeUpdatedAt = Date.now();
        }
      });
      if (
        recoveredLiveSession &&
        settingStore.stemMixingEnabled &&
        !state.stemMixStream &&
        state.currentTrackSnapshot
      ) {
        void playbackManager.prepareStemMix(state.currentTrackSnapshot);
      }
      resolveInitialization();
      return recoveredLiveSession;
    };

    const setVolumeSmooth = async (value: number, durationMs?: number) => {
      audioManager.cancelPendingRemoteVolume();
      await engine.fadeTo(value, durationMs ?? 1000);
      state.volume = engine.volume;
      if (state.volume > 0) state.lastNonZeroVolume = state.volume;
    };

    const setAutoNextSuppressed = (suppressed: boolean) => {
      state.autoNextSuppressed = suppressed;
      if (suppressed) {
        playbackManager.clearAutoNextTimer();
        playbackManager.clearGaplessPreparedSource();
      }
    };

    // 只读镜像窗口用：把主窗口广播的播放快照写回本地状态，不触发任何播放动作
    const applyNowPlayingMirror = (playback: NowPlayingPlaybackPayload | null) => {
      if (!playback) {
        state.currentTrackId = null;
        state.currentTrackSnapshot = null;
        state.duration = 0;
        const nextAbLoop = normalizeAbLoopSnapshot(null);
        const loopChanged = !isAbLoopSnapshotEqual(state.abLoop, nextAbLoop);
        state.abLoop = nextAbLoop;
        setEnginePlaybackStatus(state, 'idle', null);
        if (loopChanged) emitPlayerEvent('abloopchange', { abLoop: { ...nextAbLoop } });
        return;
      }
      state.currentTrackId = playback.trackId || null;
      // 镜像窗口没有音源：这里只留渲染要用的元信息，audioUrl 为空表示不可播。
      state.currentTrackSnapshot = {
        id: playback.trackId,
        name: playback.title,
        title: playback.title,
        artist: playback.artist,
        albumName: playback.album ?? '',
        coverUrl: playback.coverUrl ?? '',
        duration: playback.duration,
        albumAudioId: playback.albumAudioId,
        // 快照里的 trackId 就是主窗口的曲目标识，历史/收藏也按它认同一首；
        // 歌词标识走 hash，与主窗口派生方式一致（nowPlaying/sync 用 track.hash 作为 lyricHash）。
        mixSongId: playback.trackId,
        hash: playback.lyricHash ?? '',
        audioUrl: '',
      };
      state.currentTime = playback.currentTime;
      state.currentTimeUpdatedAt = playback.updatedAt || Date.now();
      state.duration = playback.duration;
      state.playbackRate = playback.playbackRate || 1;
      state.seekTimestamp = playback.seekTimestamp ?? 0;
      const nextAbLoop = normalizeAbLoopSnapshot(playback.abLoop);
      const loopChanged = !isAbLoopSnapshotEqual(state.abLoop, nextAbLoop);
      state.abLoop = nextAbLoop;
      setEnginePlaybackStatus(state, playback.isPlaying ? 'playing' : 'paused', playback.trackId);
      if (loopChanged) emitPlayerEvent('abloopchange', { abLoop: { ...nextAbLoop } });
    };

    // Explicitly return state and actions to help TypeScript
    return {
      ...toRefs(state),
      seekDisabledReason,
      startSleepTimer: sleepTimer.start,
      setSleepTimerAction: sleepTimer.setAction,
      cancelSleepTimer: sleepTimer.cancel,
      setSleepTimerFinishTrack: (enabled: boolean) => {
        state.sleepTimer.finishTrack = enabled;
        sleepTimer.tick();
      },
      isPlaying,
      isLoading,
      playbackTargetTrackId,
      playbackIsLoading,
      playbackProgressBusyReason,
      playbackProgressIsBusy,
      playbackClock,
      playbackDisplayState,
      getSpatialAudioEffectSupport,
      whenSpatialAudioReady: () => spatialAudioReady,
      dspProviderInspection: spatialAudioSupport.providerInspection,
      selectSpatialAudioEffect,
      // State-like (actually actions but Pinia treats them as actions)
      getEffectiveAudioQuality: resolver.getEffectiveAudioQuality,
      xiaomiNoFlacLocked: computed(() => Boolean(outputStore.xiaomiNoFlacLocked)),
      getResolvedAudioQuality: resolver.getResolvedAudioQuality,
      ensureTrackRelateGoods: resolver.ensureTrackRelateGoods,
      resolveAudioUrl: resolver.resolveAudioUrl,
      fetchClimaxMarks: resolver.fetchClimaxMarks,

      resetHistoryUploadState: historyManager.resetHistoryUploadState,
      observeCloudHistory: historyManager.observeCloudHistory,
      flushListeningTime: listeningTimeManager.flush,

      setVolume: audioManager.setVolume,
      adjustVolume: audioManager.adjustVolume,
      toggleMute: audioManager.toggleMute,
      setPlaybackRate: audioManager.setPlaybackRate,
      setPlayMode: audioManager.setPlayMode,
      setVolumeNormalization: audioManager.setVolumeNormalization,
      setReferenceLufs: audioManager.setReferenceLufs,
      setEq: audioManager.setEq,
      setAudioEffect: audioManager.setAudioEffect,
      setStemMixingEnabled,
      setStemBalance,
      previewStemBalance,
      fadeVolume: audioManager.fadeVolume,
      setCurrentAudioQualityOverride: audioManager.setCurrentAudioQualityOverride,
      setPreferredAudioQuality: audioManager.setPreferredAudioQuality,
      preferCurrentTrackCatalogQuality: audioManager.preferCurrentTrackCatalogQuality,
      preferCurrentTrackCloudSource: audioManager.preferCurrentTrackCloudSource,

      refreshOutputDevices: deviceManager.refreshOutputDevices,
      applyOutputDevice: deviceManager.applyOutputDevice,

      playTrack: playbackManager.playTrack,
      togglePlay: playbackManager.togglePlay,
      seek: playbackManager.seek,
      next: playbackManager.next,
      dislikePersonalFm: playbackManager.dislikePersonalFm,
      playPersonalFmTrack: playbackManager.playPersonalFmTrack,
      prev: playbackManager.prev,
      stop: playbackManager.stop,
      configureAbLoop,
      markAbLoop,
      resetAbLoop,

      toggleLyricView,
      showPlaybackNotice,
      clearPlaybackNotice,
      refreshCurrentTrack,
      init,
      whenInitialized: () => initialization,
      setVolumeSmooth,
      setAutoNextSuppressed,
      onPlayerEvent: playerEvents.on,
      getPlayerEventPayload,
      registerResumeScope: (kind: ResumeScopeKind, id: string, meta?: ResumeScopeMeta) =>
        registerResumeScope(state, kind, id, meta),
      forgetResumeScope: (kind: ResumeScopeKind, id: string) => {
        forgetResumeScope(state, kind, id);
        // 队列上记着同一桶的归属时一并摘掉并落库：否则同一队列的下一首起播会经
        // queueResumeClaim 把刚删掉的桶原地重建，用户的删除只对当前一首生效。
        clearQueueResumeOwnership(playlistStore.playbackQueues, kind, id, (queue) =>
          playlistStore.persistQueueMetaToStorage(queue),
        );
      },
      // 传给外部（PlaybackPlayerLike）时参数放宽成可选，内部再收敛成桶键
      resumeRecordForScope: (scope: {
        kind?: string;
        id?: string | number | null;
        trackId?: string | number | null;
      }) =>
        resumeRecordForScope(state, {
          kind: (scope.kind ?? 'audiobook') as ResumeScopeKind,
          id: String(scope.id ?? ''),
          trackId: String(scope.trackId ?? ''),
        }),
      pruneResumeAgainstHistory: (trackIds: string[]) =>
        pruneResumeAgainstHistory(state, new Set(trackIds)),
      dedupeAlbumAudiobookScopes: () => dedupeAlbumAudiobookScopes(state),
      applyNowPlayingMirror,
    };
  },
  {
    persist: {
      pick: [
        'volume',
        'lastNonZeroVolume',
        'playMode',
        'currentTrackId',
        'playbackRate',
        'resumePositions',
        'resumeScopes',
        'resumeVault',
        'resumeVaultOwner',
        'audioEffect',
        'equalizerGains',
      ],
    },
  },
);
