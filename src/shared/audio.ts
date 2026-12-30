export type OnlineAudioEffectSource = 'artist' | 'headphone' | 'market';

export interface SpatialAudioEffectEntry {
  id: string;
  name: string;
  size: number;
  importedAt: number;
  format?: string;
  kind: 'imported-ir' | 'community-ir' | 'community-vpf' | 'community-combined';
  impulseResponsePath?: string;
  vpfPath?: string;
  source?: OnlineAudioEffectSource;
  /** 歌手音效的酷狗 singerid（仅 source === 'artist' 使用），规范化十进制字符串。 */
  artistId?: string;
  /** 歌手音效的歌手名（source === 'artist' 时记录，用于缺 ID 回退匹配）。 */
  artistName?: string;
}

export interface ImportImpulseResponseResult {
  canceled: boolean;
  file?: SpatialAudioEffectEntry;
  files?: SpatialAudioEffectEntry[];
  error?: string;
  errors?: string[];
}

export interface DownloadCommunityAudioEffectRequest {
  modelId: string | number;
  name: string;
  impulseResponseUrls: string[];
  vpfUrls: string[];
}

export interface DownloadCommunityAudioEffectResult {
  file?: SpatialAudioEffectEntry;
  error?: string;
}

export interface ResolveCommunityEffectDurationRequest {
  /** 依次尝试的音效 IR 资源地址；任一解析成功即返回。 */
  urls: string[];
}

export interface ResolveCommunityEffectDurationResult {
  /** 音效时长（秒）；资源不可解析时缺省。 */
  duration?: number;
}

export interface AudioEffectPlaybackOptions {
  providerPath?: string | null;
  providerPresetJson?: string | null;
  providerResources?: Array<{ kind: string; path: string }>;
  providerMode?: 'headphone' | 'speaker';
  impulseResponsePath?: string | null;
  /** Basic DSP only. Providers own their own mixing semantics. */
  impulseResponseMix?: number;
}

export interface DspProviderInspection {
  providerId: string;
  providerVersion: string;
  latencyFrames: number;
  preferredBlockFrames: number;
  maxChannels: number;
  manifestJson: string;
  stateJson: string;
}

/** Installed DSP Provider. `providerId` is the logical identity; `path` is runtime-only. */
export interface DspProviderRecord extends DspProviderInspection {
  path: string;
  contentHash: string;
  originalFileName: string;
  importedAt: number;
  legacyPaths?: string[];
  /** 安装过该引擎的插件 id 列表；缺省表示手动导入或未被插件认领的独立引擎。 */
  pluginOwners?: string[];
}

const AUDIO_EFFECT_DISPLAY_EXTENSION =
  /\.(irs|wav|wave|flac|aif|aiff|caf|ogg|oga|mp3|m4a|aac|opus|vpf)$/i;
const COMMUNITY_IMPULSE_RESPONSE_EXTENSION = /\.(irs|wav|wave)$/i;
const COMMUNITY_VPF_EXTENSION = /\.vpf$/i;

export type CommunityAudioResourceKind = 'impulse-response' | 'vpf';

export const normalizeCommunityAudioResourceUrl = (
  value: unknown,
  kind: CommunityAudioResourceKind | null,
  requireExtension = true,
): URL | null => {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    const hostname = url.hostname.toLowerCase();
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password || (url.port && url.port !== '443')) return null;
    if (hostname !== 'kugou.com' && !hostname.endsWith('.kugou.com')) return null;
    if (!requireExtension || kind === null) return url;
    const extension =
      kind === 'vpf' ? COMMUNITY_VPF_EXTENSION : COMMUNITY_IMPULSE_RESPONSE_EXTENSION;
    return extension.test(url.pathname) ? url : null;
  } catch {
    return null;
  }
};

export const normalizeCommunityImpulseResponseUrl = (
  value: unknown,
  requireAudioExtension = true,
): URL | null =>
  normalizeCommunityAudioResourceUrl(value, 'impulse-response', requireAudioExtension);

export const normalizeCommunityVpfUrl = (value: unknown): URL | null =>
  normalizeCommunityAudioResourceUrl(value, 'vpf');

export const normalizeAudioEffectName = (name: string): string => {
  const normalized = String(name ?? '')
    .trim()
    .replace(AUDIO_EFFECT_DISPLAY_EXTENSION, '')
    .trim();
  return normalized || '未命名音效';
};

/** A local source slot. Timings are seconds and volume is a percentage. */
export interface AudioLaneState {
  volume: number;
  duration: number;
  bufferedFrames: number;
  underruns: number;
  paused: boolean;
  ended: boolean;
  failed: boolean;
}

/** 先校验完整槽位映射，再仅在各槽位内部去重候选地址。 */
export const normalizeAudioLaneCandidateUrls = (
  urls: string[],
  candidateUrls?: string[][],
): string[][] | undefined => {
  if (candidateUrls === undefined) return undefined;
  if (
    !Array.isArray(candidateUrls) ||
    candidateUrls.length !== urls.length ||
    Array.from(candidateUrls).some(
      (candidates) =>
        !Array.isArray(candidates) ||
        candidates.length === 0 ||
        Array.from(candidates).some((url) => typeof url !== 'string' || !url.trim()),
    )
  )
    throw new Error('音源与备用候选地址不匹配');
  return candidateUrls.map((candidates, slot) => [...new Set([urls[slot], ...candidates])]);
};

export interface AudioLaneOptions {
  /** One-based audio IDs for sources sharing a container. Zero selects the default. */
  trackIds?: number[];
  /** 每槽按主地址、备用地址排列；同容器的人声与伴奏仍保留独立槽位。 */
  candidateUrls?: string[][];
  /** Vocal (-1), original (0), accompaniment (1). */
  balance?: number;
}
