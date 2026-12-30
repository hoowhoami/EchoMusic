import type { Song } from '@/models/song';
import type { DomainAffinityContext } from '../../../shared/domainAffinity';
import type { TrackLoudness } from '@/utils/player';
import type { AudioEffectValue, AudioQualityValue, PlayMode } from '../../types';
import type {
  ClimaxMark,
  EnginePlaybackState,
  PlaybackDiagnostics,
  PlaybackIntent,
  PlaybackNotice,
  PlaybackSource,
  PlaybackSourceKind,
  StemMixStreamState,
} from './types';
import { DEFAULT_PLAYER_VOLUME } from '../../../shared/playback';
import { createSleepTimerState } from './sleepTimer';

/** 续播进度：一条记录线上一首曲目的进度。entry 说明它属于哪条线（audiobook:1 / album:1 / single）。 */
export interface ResumePosition {
  position: number;
  duration: number;
  updatedAt: number;
  entry: string;
  /** 这首歌 / 这一章的标题，给搜索页卡片显示「上次听到哪一章」。 */
  title?: string;
}

/** 详情页续播条目：kind 决定它属于哪个桶（有声 / 专辑 / 歌手 / 歌单）。 */
export interface ResumeScopeRef {
  kind: 'audiobook' | 'album' | 'artist' | 'playlist';
  id: string;
  /** 详情页名称，给搜索页卡片显示。 */
  name: string;
  /** 封面地址，给搜索页卡片显示。 */
  cover: string;
  /** 上次听到哪一首（或哪一章）；空串表示只登记过、还没听过。 */
  trackId: string;
  updatedAt: number;
  /** 歌单桶专用：路由里的 collection 串（详情接口只认它，桶 id 是歌单自己的数字 id）。 */
  routeId?: string;
  /** 歌单桶专用：路由上的 type（user / special / album）。 */
  routeType?: string;
}

/**
 * 按账号归档的续播数据快照：live 的 resumePositions/resumeScopes 只属于
 * resumeVaultOwner 一个账号，其余账号的都存在这里，切账号时整体换装。
 */
export interface ResumeVaultEntry {
  positions: Record<string, ResumePosition | Record<string, ResumePosition>>;
  scopes: ResumeScopeRef[];
  /** 归档时间，vault 容量超限时按它淘汰最旧的账号。 */
  savedAt: number;
}

/** 这次起播由哪个详情页认领；null 表示不是详情页点播，进度只记单曲线。 */
export interface ResumeClaim {
  kind: ResumeScopeRef['kind'];
  id: string;
}

const createPlaybackIntent = (): PlaybackIntent => ({
  seq: 0,
  trackId: null,
  sourceQueueId: null,
  shouldPlay: false,
  phase: 'idle',
  startedAt: 0,
});

const createEnginePlaybackState = (): EnginePlaybackState => ({
  status: 'idle',
  trackId: null,
  updatedAt: 0,
});

const createPlaybackDiagnostics = (): PlaybackDiagnostics => ({
  core: null,
  ao: null,
  packetCache: null,
  output: null,
  graph: null,
});

export const createPlayerState = () => ({
  sleepTimer: createSleepTimerState(),
  isLyricViewOpen: false,
  volume: DEFAULT_PLAYER_VOLUME,
  lastNonZeroVolume: DEFAULT_PLAYER_VOLUME,
  currentTime: 0,
  /** AB 循环：当前歌曲一条区间，startMs/endMs 为 -1 表示未设置。 */
  abLoop: { available: false, enabled: false, startMs: -1, endMs: -1 },
  /**
   * 续播进度：曲目 id → 记录线（entry）→ 进度；同一首在不同卡上各记各的。
   * 旧快照里这一层只有「曲目 → 进度」，读到时由 resume.ts 就地升级成两层，
   * 因此类型上把两种形状都算作合法值，读写处一律先过 isResumeRecord 判定。
   */
  resumePositions: {} as Record<string, ResumePosition | Record<string, ResumePosition>>,
  /** 详情页续播桶：有声 / 专辑 / 歌单 / 歌手各 20 条，顺序即 LRU。 */
  resumeScopes: [] as ResumeScopeRef[],
  /**
   * 续播桶按账号隔离：live 的 resumePositions/resumeScopes 只属于 resumeVaultOwner
   * 这一个账号，切账号时整个换装（见 resume.ts 的 swapResumeVaultOwner）。
   * 键为账号 id（匿名 "0"）；空 owner 只在老数据还没遇到账号键时出现（就地收编）。
   */
  resumeVault: {} as Record<string, ResumeVaultEntry>,
  resumeVaultOwner: '' as string,
  /** 当前这次起播的认领来源；不持久化，换队列/换入口时会重设。 */
  resumeClaim: null as ResumeClaim | null,
  /** 用户刚删掉的那张续播卡（entry 串）；本次播放不再认领它，换一次起播就清空。 */
  resumeClaimMuted: null as string | null,
  // EOF survives pause events; resuming an exhausted source must reload it.
  playbackEnded: false,
  currentTimeUpdatedAt: 0,
  // Monotonic ordering for native buffering and actual-output-progress events.
  nativePlaybackEventRevision: 0,
  nativePlaybackProgressRevision: 0,
  duration: 0,
  playbackRate: 1,
  playMode: 'list' as PlayMode,
  equalizerGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] as number[],
  currentTrackId: null as string | null,
  currentSourceQueueId: null as string | null,
  lastError: '' as string | null,
  currentPlaylist: null as Song[] | null,
  currentAudioUrl: '' as string,
  currentPlaybackSource: null as PlaybackSource | null,
  currentAudioCandidateUrls: [] as string[],
  currentAudioCandidateSources: [] as PlaybackSource[],
  currentAudioCandidateIndex: -1,
  currentResolvedAudioQuality: null as AudioQualityValue | null,
  currentResolvedAudioEffect: 'none' as AudioEffectValue,
  currentResolvedAudioLoudness: null as TrackLoudness | null,
  currentResolvedSourceKind: 'catalog' as PlaybackSourceKind,
  currentDomainAffinity: null as DomainAffinityContext | null,
  // 每次原生加载独立计数，错误事件与加载拒绝共享本次代次。
  domainAffinityAttemptSeq: 0,
  nativeTrackSeq: null as number | null,
  supersededNativeTrackSeq: null as number | null,
  audioEffect: 'none' as AudioEffectValue,
  /** 伴唱混音运行时状态：非空表示当前音源以人声 + 原声 + 伴奏三路同时加载。 */
  stemMixStream: null as StemMixStreamState | null,
  recentSeekIgnoreEnd: false,
  settingsWatcherRegistered: false,
  pendingSettingRefresh: false,
  audioSourceRefreshRequestSeq: null as number | null,
  audioSourceRefreshQuality: null as AudioQualityValue | null,
  climaxMarks: [] as ClimaxMark[],
  appliedOutputDeviceId: 'default' as string,
  _lastAppliedExclusive: false,
  currentAudioQualityOverride: null as AudioQualityValue | null,
  currentCatalogSourceOverrideTrackId: null as string | null,
  currentCloudSourceOverrideTrackId: null as string | null,
  playbackRequestSeq: 0,
  climaxRequestSeq: 0,
  currentTrackSnapshot: null as Song | null,
  historyUploadCommitted: false,
  historyUploadTrackId: null as string | null,
  historyLocalRecorded: false,
  autoNextTimer: null as number | null,
  autoNextAttempts: 0,
  autoNextSourceTrackId: null as string | null,
  // Certain synchronized playback contexts must wait for their remote controller instead.
  autoNextSuppressed: false,
  audioEffectError: '',
  audioEffectApplying: false,
  spatialAudioEffectApplying: false,
  playbackNotice: null as PlaybackNotice | null,
  mvAudioFallbackFailureReason: '',
  shuffleQueue: null as number[] | null,
  shuffleQueueLength: 0,
  shufflePlayed: new Set<number>(),
  shuffleHistory: [] as string[],
  seekTargetTime: null as number | null,
  nativeSeekActive: false,
  nativeSeekGeneration: null as number | null,
  seekTimestamp: 0,
  isResuming: false,
  playbackIntent: createPlaybackIntent(),
  enginePlayback: createEnginePlaybackState(),
  playbackDiagnostics: createPlaybackDiagnostics(),
  // 原生换源护栏：开始加载时置 true，player 回报 file-loaded（新文件真正加载完成）后置 false。
  // 期间 timeUpdate/durationChange 收到的多为上一首在 loadFile 替换前后的残留回报，一律丢弃，
  // 避免进度条切歌时先跳到旧值再归零。
  awaitingTrackLoad: false,
  // 直播流时间轴（HLS live 等）：引擎 file-loaded 上报 capabilities.timelineKind==='live' 时置 true。
  // 直播不可 seek、无时长；暂停恢复按"重新加入直播"语义重走解析加载。
  isLiveStream: false,
  // 引擎随 file-loaded 上报的 seekable 能力；换源开始先按可 seek 回落（与 Next m_seekable 默认 true 一致）。
  isSeekable: true,
  // 引擎上报的音源本身是否可 seek；与外部投放/直播门禁共同推导 isSeekable。
  sourceSeekable: true,
  // 卡死恢复：恢复期间 UI 停在断点位置，忽略 reload 过程中 player 回报的归零/回跳值，避免进度条跳动
  stallRecovering: false,
  stallRecoverTarget: 0,
  stallRecoverDeadline: 0,
  stallRecoverAttempts: 0,
  stallRecoverTrackId: null as string | null,
});

export type PlayerState = ReturnType<typeof createPlayerState>;
