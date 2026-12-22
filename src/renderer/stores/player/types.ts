import type { AudioEffectValue, AudioQualityValue } from '../../types';
import type { DomainAffinityContext } from '../../../shared/domainAffinity';
import type {
  PlayerAudioOutputStats,
  PlayerAudioGraphSnapshot,
  PlayerAoStatePayload,
  PlayerCoreStatePayload,
  PlayerPacketCacheStats,
  TrackLoudness,
} from '@/utils/player';

export type ClimaxMark = { start: number; end: number };

export type PlaybackNotice = {
  code: string;
  title: string;
  reason: string;
  detail: string;
  trackId: string | null;
};

export type PlaybackSource = {
  url: string;
  audioTrackId?: number | null;
};

export type PlaybackSourceKind = 'catalog' | 'cloud' | 'plugin' | 'mv';

export type PlaybackIntentPhase = 'idle' | 'loading' | 'ready' | 'failed';

export type PlaybackIntent = {
  seq: number;
  trackId: string | null;
  sourceQueueId: string | null;
  shouldPlay: boolean;
  phase: PlaybackIntentPhase;
  startedAt: number;
};

export type EnginePlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'stopped' | 'error';

export type EnginePlaybackState = {
  status: EnginePlaybackStatus;
  trackId: string | null;
  updatedAt: number;
};

export type PlaybackDiagnostics = {
  core: (PlayerCoreStatePayload & { updatedAt: number; revision: number }) | null;
  ao: (PlayerAoStatePayload & { updatedAt: number; revision: number }) | null;
  packetCache: (PlayerPacketCacheStats & { updatedAt: number }) | null;
  output: (PlayerAudioOutputStats & { updatedAt: number }) | null;
  graph: (PlayerAudioGraphSnapshot & { updatedAt: number }) | null;
};

// 已上移 shared/playback 供跨窗口 payload 复用；此处保留再导出维持既有引用路径。
export type { PlaybackDisplayState } from '../../../shared/playback';

export type ResolvedAudioSource = {
  url: string;
  urls?: string[];
  audioTrackId?: number | null;
  source?: PlaybackSource;
  sources?: PlaybackSource[];
  quality: AudioQualityValue | null;
  effect: AudioEffectValue;
  loudness: TrackLoudness | null;
  sourceKind?: PlaybackSourceKind;
  /** 本次 API 候选所属网络，云盘及插件音源不参与域名亲和性。 */
  domainAffinity?: DomainAffinityContext;
  noticeCode?: string;
  /** Cause of a rejected requested quality, even when a lower-quality source is available. */
  qualityFailureReason?: string;
  failureReason?: string;
};

/** 伴唱混音：人声、原声、伴奏三路同时加载，滑块无级调节混音比例。 */
export type StemMixStreamState = {
  trackId: string;
};
