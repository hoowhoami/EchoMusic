import {
  getCloudSongUrl,
  getSongClimax,
  getSongMp3Url,
  getSongPrivilegeLite,
  getSongUrl,
} from '@/api/music';
import type { CloudAudioSource, Song, SongRelateGood } from '@/models/song';
import logger from '@/utils/logger';
import { normalizeCoverUrl } from '@/utils/cover';
import {
  clampPreferredAudioQuality,
  doesRelateGoodMatchQuality,
  getSongQualityCandidates,
  isViperAudioQuality,
  resolveEffectiveSongQuality,
} from '@/utils/song';
import {
  getPlaybackQualityAccessReason,
  parseSongQualityAccess,
  type SongQualityAccess,
} from '@/utils/songQualityAccess';
import {
  resolvePluginAudioSource,
  transformPluginAudioSource,
  type PluginAudioSourceTransformStage,
} from '@/plugins/audioSource';
import { getCloudAudioSourceForSong } from '@/services/cloudAudioIndex';
import type { AudioEffectValue, AudioQualityValue } from '../../types';
import {
  isFlacAudioUrl,
  isMp3AudioUrl,
  isXiaomiCompatibleAudioUrl,
  isXiaomiQualityAboveHigh,
  xiaomiQualityCandidates,
} from '../../../shared/xiaomiCast';
import type { PlayerState } from './state';
import {
  normalizeEffect,
  normalizeQuality,
  resolveTrackLoudness,
  resolveUrlsFromResponse,
  resolveAudioFailureReason,
  summarizeSong,
} from './utils';
import type { ClimaxMark, PlaybackSource, ResolvedAudioSource } from './types';
import type { usePlaylistStore } from '../playlist';
import type { useSettingStore } from '../setting';
import type { useSongQualityAccessStore } from '../songQualityAccess';

const getPrivilegeTrackRecord = (payload: unknown): Record<string, unknown> | null => {
  if (!payload || typeof payload !== 'object') return null;
  const source =
    'data' in (payload as Record<string, unknown>) ? (payload as { data?: unknown }).data : payload;
  if (!Array.isArray(source)) return null;
  const first = source[0];
  return first && typeof first === 'object' ? (first as Record<string, unknown>) : null;
};

const getRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const readMetadataString = (...values: unknown[]) => {
  for (const value of values) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const normalized = String(value).trim();
    if (normalized) return normalized;
  }
  return '';
};

const readMetadataNumber = (value: unknown): number | undefined => {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
};

// 正整数形式的资源 id。mediastore 对已下架资源会回传 album_audio_id=0 / id=0，
// 这类占位值不能当作有效身份，否则会把队列里保留的 album_audio_id 覆盖掉。
// 逐个候选值检查，避免第一个字段是 0 时漏掉后面仍然有效的 id。
const readMetadataId = (...values: unknown[]) => {
  for (const value of values) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const normalized = String(value).trim();
    if (!/^\d+$/.test(normalized)) continue;
    const parsed = Number(normalized);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) continue;
    return normalized;
  }
  return '';
};

/** 从 tracker 响应中读取资源 hash（顶层优先，兼容 data 包一层的历史形态）。 */
const readResponseHash = (payload: unknown): string => {
  const record = getRecord(payload);
  const hash = readMetadataString(record.hash, getRecord(record.data).hash);
  return /^[0-9a-fA-F]{32}$/.test(hash) ? hash : '';
};

export const parseTrackMetadataFromPrivilege = (payload: unknown): Partial<Song> => {
  const record = getPrivilegeTrackRecord(payload);
  if (!record) return {};
  const info = getRecord(record.info);
  const transParam = getRecord(record.trans_param ?? record.transParam);
  const albumAudioId = readMetadataId(record.album_audio_id, record.albumAudioId, record.mixsongid);
  const coverUrl = normalizeCoverUrl(
    readMetadataString(
      info.image,
      info.img,
      record.album_sizable_cover,
      record.sizable_cover,
      transParam.union_cover,
    ),
    400,
  );
  const durationMs = Number(info.duration ?? record.timelength ?? 0);
  const albumId = readMetadataString(record.album_id, record.albumId);
  const privilege = readMetadataNumber(record.privilege);
  const payType = readMetadataNumber(record.pay_type);
  const oldCpy = readMetadataNumber(record.old_cpy);

  return {
    ...(privilege !== undefined ? { privilege } : {}),
    ...(payType !== undefined ? { payType } : {}),
    ...(oldCpy !== undefined ? { oldCpy } : {}),
    ...(albumAudioId ? { albumAudioId, mixSongId: albumAudioId } : {}),
    ...(coverUrl ? { coverUrl, cover: coverUrl } : {}),
    ...(Number.isFinite(durationMs) && durationMs > 0
      ? { duration: durationMs > 10_000 ? durationMs / 1000 : durationMs }
      : {}),
    ...(albumId && albumId !== '0' ? { albumId } : {}),
    ...(readMetadataString(record.albumname, record.album_name)
      ? {
          albumName: readMetadataString(record.albumname, record.album_name),
          album: readMetadataString(record.albumname, record.album_name),
        }
      : {}),
    ...(readMetadataId(record.id, record.audio_id)
      ? { songId: readMetadataId(record.id, record.audio_id) }
      : {}),
  };
};

type PlayerTrackInfo = {
  id: number;
  type: string;
  codec?: string;
  selected?: boolean;
  title?: string;
  lang?: string;
};

const VOCAL_TRACK_KEYWORDS = ['人声', 'vocal', 'voice', 'vox', 'stem'];
const ACCOMPANIMENT_TRACK_KEYWORDS = [
  '伴奏',
  'accompaniment',
  'instrumental',
  'karaoke',
  'backing',
  'music',
];

const isMkvUrl = (url: string) => /\.mkv(?:[?#]|$)/i.test(url);

const normalizeTrackText = (track: PlayerTrackInfo) =>
  [track.title, track.lang, track.codec].filter(Boolean).join(' ').toLowerCase();

const getMkvFallbackTrackId = (tracks: PlayerTrackInfo[], effect: string): number | null => {
  const preferredTrackId = effect === 'vocal' ? 2 : 1;
  return (
    tracks.find((track) => Number(track.id) === preferredTrackId)?.id ??
    tracks[Math.min(preferredTrackId - 1, Math.max(0, tracks.length - 1))]?.id ??
    null
  );
};

export const parseRelateGoodsFromPrivilege = (payload: unknown): SongRelateGood[] => {
  const first = getPrivilegeTrackRecord(payload);
  const goods = (first?.relate_goods ?? first?.relateGoods ?? []) as unknown;
  if (!Array.isArray(goods)) return [];
  return goods
    .filter((item) => typeof item === 'object' && item !== null)
    .map((item) => item as Record<string, unknown>)
    .map((item) => ({
      hash: typeof item.hash === 'string' ? item.hash : undefined,
      quality: typeof item.quality === 'string' ? item.quality : undefined,
      level: typeof item.level === 'number' ? item.level : undefined,
      ...(readMetadataNumber(item.status) !== undefined
        ? { status: readMetadataNumber(item.status) }
        : {}),
      ...(readMetadataNumber(item.privilege) !== undefined
        ? { privilege: readMetadataNumber(item.privilege) }
        : {}),
      ...(readMetadataNumber(item.pay_type ?? item.payType) !== undefined
        ? { payType: readMetadataNumber(item.pay_type ?? item.payType) }
        : {}),
      ...(readMetadataNumber(item.fail_process ?? item.failProcess) !== undefined
        ? { failProcess: readMetadataNumber(item.fail_process ?? item.failProcess) }
        : {}),
      ...(typeof item.type === 'string' ? { goodsType: item.type } : {}),
      ...(readMetadataNumber(getRecord(item.trans_param).all_quality_free) !== undefined
        ? { allQualityFree: readMetadataNumber(getRecord(item.trans_param).all_quality_free) }
        : {}),
    }));
};

/** 曲库资源被 mediastore 移除后的 tracker 重发现结果。 */
type MissingResourceRediscovery =
  | { status: 'none' }
  | { status: 'refreshed' }
  | { status: 'recovered'; source: ResolvedAudioSource };

export const createResolver = (
  state: PlayerState,
  playlistStore: ReturnType<typeof usePlaylistStore>,
  settingStore: ReturnType<typeof useSettingStore>,
  qualityAccessStore: Pick<
    ReturnType<typeof useSongQualityAccessStore>,
    'ensure' | 'membership' | 'captureAccessRequest'
  >,
  rankCatalogSource?: (
    source: ResolvedAudioSource,
    options?: { networkKeyPromise?: Promise<string | null> },
  ) => Promise<ResolvedAudioSource>,
  prefetchCatalogNetworkIdentity?: () => Promise<string | null>,
  getOutputProtocol?: () => string | undefined,
  getOutputQualityCeiling?: () => string | null,
) => {
  const getEffectiveAudioQuality = (track?: Pick<Song, 'id'>): AudioQualityValue => {
    const isCurrentTrack = !track || String(track.id) === String(state.currentTrackId);
    const quality = normalizeQuality(
      (isCurrentTrack ? state.currentAudioQualityOverride : null) ??
        settingStore.defaultAudioQuality,
    );
    const base = clampPreferredAudioQuality(quality, settingStore.viperQualityEnabled);
    const ceiling =
      typeof getOutputQualityCeiling === 'function' ? getOutputQualityCeiling() : null;
    return ceiling === '320' && isXiaomiQualityAboveHigh(base) ? '320' : base;
  };

  const getResolvedAudioQuality = (track: Pick<Song, 'id' | 'relateGoods'>): AudioQualityValue => {
    return resolveEffectiveSongQuality(
      track,
      getEffectiveAudioQuality(track),
      settingStore.compatibilityMode ?? true,
      settingStore.viperQualityEnabled,
    );
  };

  const createPluginAudioSourceContext = (
    track: Song,
    forceReload = false,
    effect: AudioEffectValue = normalizeEffect(state.audioEffect),
  ) => ({
    track,
    quality: getEffectiveAudioQuality(track),
    effect,
    forceReload,
  });

  const transformAudioSource = async (
    track: Song,
    source: ResolvedAudioSource,
    stage: PluginAudioSourceTransformStage,
    options?: {
      forceReload?: boolean;
      effect?: AudioEffectValue;
      networkKeyPromise?: Promise<string | null>;
    },
  ) => {
    const sourceKind = stage === 'catalog' || stage === 'cloud' ? stage : 'plugin';
    const candidate = { ...source, sourceKind: source.sourceKind ?? sourceKind };
    // 在插件加工前只排序酷狗曲库的原始候选，云盘歌曲与替换源均不参与。
    const ranked =
      stage === 'catalog' &&
      candidate.sourceKind === 'catalog' &&
      track.source !== 'cloud' &&
      rankCatalogSource
        ? await rankCatalogSource(
            candidate,
            options?.networkKeyPromise
              ? { networkKeyPromise: options.networkKeyPromise }
              : undefined,
          )
        : candidate;
    const transformed = await transformPluginAudioSource(
      createPluginAudioSourceContext(track, Boolean(options?.forceReload), options?.effect),
      ranked,
      stage,
    );
    if (!transformed || !ranked.domainAffinity) return transformed;
    return {
      ...transformed,
      domainAffinity: transformed.sourceKind === 'catalog' ? ranked.domainAffinity : undefined,
    };
  };

  const ensureTrackRelateGoods = async (
    track: Song,
    options?: {
      forceRefresh?: boolean;
      throwOnError?: boolean;
      onPrivilege?: (payload: unknown) => void;
    },
  ): Promise<SongRelateGood[]> => {
    const existing = track.relateGoods ?? [];
    if (existing.length > 0 && !options?.forceRefresh && !options?.onPrivilege) return existing;
    if (!track.hash || track.source === 'cloud') return existing;

    const isCurrent = qualityAccessStore.captureAccessRequest();

    logger.debug(
      'PlayerResolver',
      options?.forceRefresh
        ? 'Refreshing privilege lite for track before playback'
        : 'Preloading privilege lite for track',
      summarizeSong(track),
    );
    const request = (async () => {
      try {
        const privilegeRes = options?.throwOnError
          ? await getSongPrivilegeLite(track.hash, track.albumId)
          : await qualityAccessStore.ensure(track.hash, track.albumId, options?.forceRefresh);
        if (!isCurrent() || !privilegeRes) return existing;
        options?.onPrivilege?.(privilegeRes);
        const relateGoods = parseRelateGoodsFromPrivilege(privilegeRes);
        const metadata = parseTrackMetadataFromPrivilege(privilegeRes);
        Object.assign(track, metadata, { relateGoods });
        playlistStore.refreshFavoriteSongIdentity(track);
        if (
          state.currentTrackSnapshot &&
          String(state.currentTrackSnapshot.id) === String(track.id)
        ) {
          state.currentTrackSnapshot = {
            ...state.currentTrackSnapshot,
            ...metadata,
            relateGoods,
          };
        }
        logger.debug('PlayerResolver', 'Preloaded privilege lite relateGoods', {
          track: summarizeSong(track),
          count: relateGoods.length,
          qualities: relateGoods.map((item) => item.quality ?? item.level ?? 'unknown'),
        });
        return relateGoods;
      } catch (error) {
        logger.warn(
          'PlayerResolver',
          'Preload privilege lite failed:',
          error,
          summarizeSong(track),
        );
        if (options?.throwOnError) throw error;
        return existing;
      }
    })();
    return request;
  };

  type MkvStemTrackIds = { vocal: number | null; accompaniment: number | null };

  /** 一次探测 MKV 同时得到人声与伴奏两条音轨编号，供三路混音复用。 */
  const probeMkvStemTrackIds = async (url: string, hash: string): Promise<MkvStemTrackIds> => {
    let tracks: PlayerTrackInfo[] = [];
    try {
      tracks = ((await window.electron?.player?.getTrackList(url)) ?? []).filter(
        (track): track is PlayerTrackInfo =>
          track?.type === 'audio' && Number.isFinite(Number(track.id)) && Number(track.id) > 0,
      );
    } catch (error) {
      logger.warn('PlayerResolver', 'Probe MKV audio tracks failed:', error, { hash });
    }

    if (tracks.length === 0) {
      logger.debug('PlayerResolver', 'Using MKV fallback tracks without probe result', { hash });
      return { vocal: 2, accompaniment: 1 };
    }

    const pick = (keywords: string[], effect: 'vocal' | 'accompaniment') =>
      tracks.find((track) =>
        keywords.some((keyword) => normalizeTrackText(track).includes(keyword)),
      )?.id ?? getMkvFallbackTrackId(tracks, effect);
    const ids = {
      vocal: pick(VOCAL_TRACK_KEYWORDS, 'vocal'),
      accompaniment: pick(ACCOMPANIMENT_TRACK_KEYWORDS, 'accompaniment'),
    };
    logger.debug('PlayerResolver', 'Resolved MKV stem tracks', { ...ids, hash, tracks });
    return ids;
  };

  const resolveMkvExtractTrackId = async (
    url: string,
    effect: string,
    hash: string,
  ): Promise<number | null> => {
    if (effect !== 'vocal' && effect !== 'accompaniment') return null;
    if (!isMkvUrl(url)) return null;
    const ids = await probeMkvStemTrackIds(url, hash);
    return effect === 'vocal' ? ids.vocal : ids.accompaniment;
  };

  const resolveVocalExtractSources = async (
    urls: string[],
    effect: string,
    hash: string,
  ): Promise<Pick<ResolvedAudioSource, 'url' | 'urls' | 'source' | 'sources' | 'audioTrackId'>> => {
    const primaryUrl = urls[0] ?? '';
    if ((effect !== 'vocal' && effect !== 'accompaniment') || !urls.some(isMkvUrl)) {
      return { url: primaryUrl, urls };
    }

    const probeUrl = urls.find(isMkvUrl) ?? primaryUrl;
    const audioTrackId = await resolveMkvExtractTrackId(probeUrl, effect, hash);
    const sources: PlaybackSource[] = urls.map((url) =>
      isMkvUrl(url) && audioTrackId ? { url, audioTrackId } : { url },
    );

    return {
      url: sources[0]?.url ?? primaryUrl,
      urls: sources.map((source) => source.url),
      audioTrackId,
      source: sources[0],
      sources,
    };
  };

  const resolveAudioUrl = async (
    track: Song,
    options?: {
      forceReload?: boolean;
      reuseRelateGoods?: boolean;
      /** 临时按指定音效解析，不改变当前播放状态里的音效设置。 */
      effect?: AudioEffectValue;
    },
  ): Promise<ResolvedAudioSource> => {
    const effectOverride = options?.effect !== undefined ? normalizeEffect(options.effect) : null;
    const isXiaomiTarget = (getOutputProtocol?.() ?? 'local') === 'xiaomi';
    // 封锁机型（输出上限 320）只允许复用 MP3，避免把本机缓存的 FLAC 交给不支持 FLAC 的音箱。
    const canReuseXiaomiAudio = (url: string) =>
      getOutputQualityCeiling?.() === '320' ? isMp3AudioUrl(url) : isXiaomiCompatibleAudioUrl(url);
    const canReuseCurrentSource =
      !effectOverride &&
      state.currentResolvedSourceKind !== 'mv' &&
      !!track.audioUrl &&
      !(isXiaomiTarget && !canReuseXiaomiAudio(track.audioUrl)) &&
      !options?.forceReload &&
      !!state.currentTrackId &&
      String(track.id) === String(state.currentTrackId) &&
      track.audioUrl === state.currentAudioUrl;

    if (canReuseCurrentSource) {
      return {
        url: track.audioUrl!,
        urls: state.currentAudioCandidateUrls.length
          ? [...state.currentAudioCandidateUrls]
          : [track.audioUrl!],
        audioTrackId: state.currentPlaybackSource?.audioTrackId ?? null,
        source: state.currentPlaybackSource ?? { url: track.audioUrl! },
        sources: state.currentAudioCandidateSources.length
          ? [...state.currentAudioCandidateSources]
          : state.currentAudioCandidateUrls.map((url) => ({
              url,
              audioTrackId: state.currentPlaybackSource?.audioTrackId ?? null,
            })),
        quality: state.currentResolvedAudioQuality,
        effect: state.currentResolvedAudioEffect,
        sourceKind: state.currentResolvedSourceKind,
        domainAffinity: state.currentDomainAffinity ?? undefined,
        loudness: state.currentResolvedAudioLoudness,
      };
    }

    const audioQuality = getEffectiveAudioQuality(track);
    const audioEffect = effectOverride ?? normalizeEffect(state.audioEffect);
    let qualityFailureReason: string | undefined;
    const compatibilityMode = settingStore.compatibilityMode ?? true;
    const pluginAudioSourceContext = createPluginAudioSourceContext(
      track,
      Boolean(options?.forceReload),
      audioEffect,
    );
    const finalizeResolvedSource = async (
      source: ResolvedAudioSource,
      stage: Parameters<typeof transformPluginAudioSource>[2],
      networkKeyPromise?: Promise<string | null>,
    ) => {
      const transformed = await transformAudioSource(track, source, stage, {
        forceReload: options?.forceReload,
        effect: audioEffect,
        ...(stage === 'catalog' && networkKeyPromise ? { networkKeyPromise } : {}),
      });
      const resolved =
        transformed && transformed.quality !== audioQuality && qualityFailureReason
          ? { ...transformed, qualityFailureReason }
          : transformed;
      return resolved && audioEffect !== 'none' && resolved.effect !== audioEffect
        ? { ...resolved, noticeCode: resolved.noticeCode ?? 'audio-effect-unavailable' }
        : resolved;
    };
    const resolvePluginAt = async (
      position: NonNullable<Parameters<typeof resolvePluginAudioSource>[1]>,
    ): Promise<ResolvedAudioSource | null> =>
      resolvePluginAudioSource(pluginAudioSourceContext, position);
    const shouldUseCatalogSource =
      !!state.currentCatalogSourceOverrideTrackId &&
      String(state.currentCatalogSourceOverrideTrackId) === String(track.id);
    const shouldUseCloudSource =
      !shouldUseCatalogSource &&
      !!state.currentCloudSourceOverrideTrackId &&
      String(state.currentCloudSourceOverrideTrackId) === String(track.id);
    const getTrackCloudAudioSource = (): CloudAudioSource | null => {
      if (track.cloudAudioSource) return track.cloudAudioSource;
      if (!track.hash) return null;
      return {
        cloudFileId: track.cloudFileId,
        hash: track.hash,
        audioId: track.fileId,
        albumAudioId: readMetadataId(track.albumAudioId, track.mixSongId),
        name: track.title || track.name,
      };
    };
    const syncTrackCloudAudioSource = (cloudAudioSource: CloudAudioSource | null) => {
      if (!cloudAudioSource?.hash) return;
      track.cloudAudioSource = cloudAudioSource;
      if (
        state.currentTrackSnapshot &&
        String(state.currentTrackSnapshot.id) === String(track.id)
      ) {
        state.currentTrackSnapshot = {
          ...state.currentTrackSnapshot,
          cloudAudioSource,
        };
      }
    };
    const ensureMatchedCloudAudioSource = async (): Promise<CloudAudioSource | null> => {
      const cloudAudioSource =
        track.cloudAudioSource?.hash || track.source === 'cloud'
          ? getTrackCloudAudioSource()
          : await getCloudAudioSourceForSong(track);
      syncTrackCloudAudioSource(cloudAudioSource);
      return cloudAudioSource;
    };
    const catalogTrack: Song =
      track.source === 'cloud'
        ? {
            ...track,
            source: undefined,
            hash: track.cloudAudioSource?.hashStd ?? '',
            relateGoods: track.relateGoods,
          }
        : track;
    // 曲库资源 hash 与 catalogTrack 解耦：上游资源重发现成功后会替换为新 hash，
    // 不反写队列中的 track 身份（与 next 的 m_catalogHash 语义一致）。
    let catalogHash = catalogTrack.hash;
    let catalogLoudness: ReturnType<typeof resolveTrackLoudness> = null;
    const getCatalogUrlOptions = () => ({
      albumId: catalogTrack.albumId,
      // 酷狗曲库里 mixSongId 与 album_audio_id 同值；旧队列/插件来源可能只保留了
      // mixSongId，tracker 重发现需要 album_audio_id 才能映射到现存文件。
      // 用统一的正整数归一，避免 '0' 这类 truthy 占位值挡住 mixSongId。
      albumAudioId: readMetadataId(catalogTrack.albumAudioId, catalogTrack.mixSongId),
    });

    const syncTrackRelateGoods = (relateGoods: Song['relateGoods']) => {
      if (!relateGoods || relateGoods.length === 0) return;
      track.relateGoods = relateGoods;
      if (
        state.currentTrackSnapshot &&
        String(state.currentTrackSnapshot.id) === String(track.id)
      ) {
        state.currentTrackSnapshot = {
          ...state.currentTrackSnapshot,
          relateGoods,
        };
      }
    };

    const rememberCatalogTrackLoudness = (payload: unknown) => {
      const loudness = resolveTrackLoudness(payload);
      if (loudness) catalogLoudness = loudness;
      return loudness;
    };

    const resolveCatalogTrackLoudness = async () => {
      if (catalogLoudness || !catalogHash || !settingStore.volumeNormalization) {
        return catalogLoudness;
      }
      try {
        const res = await getSongUrl(catalogHash, '', undefined, getCatalogUrlOptions());
        return rememberCatalogTrackLoudness(res);
      } catch (error) {
        logger.debug('PlayerResolver', 'Fetch catalog loudness for cloud source failed:', error, {
          track: summarizeSong(catalogTrack),
        });
        return null;
      }
    };

    const resolveCloudAudioSourceUrl = async (
      source: CloudAudioSource,
    ): Promise<ResolvedAudioSource | null> => {
      try {
        const cloudUrl = await getCloudSongUrl(source.hash, {
          cloudFileId: source.cloudFileId,
          albumAudioId: source.albumAudioId,
          audioId: source.audioId,
          name: source.name,
        });
        if (!cloudUrl) return null;
        const loudness =
          resolveTrackLoudness(cloudUrl.payload) ?? (await resolveCatalogTrackLoudness());
        return {
          url: cloudUrl.url,
          urls: cloudUrl.urls.length ? cloudUrl.urls : [cloudUrl.url],
          quality: source.quality ?? null,
          effect: 'none',
          sourceKind: 'cloud',
          loudness,
        };
      } catch (error) {
        logger.warn('PlayerResolver', 'Fetch cloud file url failed:', error, {
          cloudFileId: source.cloudFileId,
          hash: source.hash,
          matchBy: source.matchBy,
        });
        return null;
      }
    };
    const resolveMatchedCloudAudioSourceUrl = async (): Promise<ResolvedAudioSource | null> => {
      const cloudAudioSource = await ensureMatchedCloudAudioSource();
      if (!cloudAudioSource) return null;
      const resolved = await resolveCloudAudioSourceUrl(cloudAudioSource);
      return resolved;
    };
    let didTryCloudAudioSource = false;
    const tryCloudAudioSource = async () => {
      didTryCloudAudioSource = true;
      return resolveMatchedCloudAudioSourceUrl();
    };

    // 云盘页面播放的歌曲直接使用云盘文件，跳过优先级链（手动选择曲库音质时除外）
    if (!shouldUseCatalogSource && track.source === 'cloud' && track.cloudAudioSource?.hash) {
      const resolved = await tryCloudAudioSource();
      const transformed = resolved ? await finalizeResolvedSource(resolved, 'cloud') : null;
      if (transformed) return transformed;
    }

    const pluginResolved = await resolvePluginAt('before-catalog');
    if (pluginResolved) {
      return pluginResolved;
    }

    if (!shouldUseCloudSource && track.source !== 'cloud' && !track.cloudAudioSource?.hash) {
      void ensureMatchedCloudAudioSource().catch((error) => {
        logger.debug('PlayerResolver', 'Warm cloud audio source failed:', error, {
          track: summarizeSong(track),
        });
      });
    }

    if (shouldUseCloudSource) {
      const resolved = await tryCloudAudioSource();
      const transformed = resolved ? await finalizeResolvedSource(resolved, 'cloud') : null;
      if (transformed) return transformed;
    }

    if (!catalogHash) {
      const afterCatalogPlugin = await resolvePluginAt('after-catalog');
      if (afterCatalogPlugin) return afterCatalogPlugin;
      const resolved = didTryCloudAudioSource ? null : await tryCloudAudioSource();
      if (resolved) {
        const cloudResolved =
          audioEffect !== 'none'
            ? { ...resolved, noticeCode: 'audio-effect-cloud-fallback' }
            : resolved;
        const transformed = await finalizeResolvedSource(cloudResolved, 'cloud');
        if (transformed) return transformed;
      }
      const finalPlugin = await resolvePluginAt('final-fallback');
      if (finalPlugin) return finalPlugin;
      logger.warn(
        'PlayerResolver',
        'Resolve audio url skipped because track hash is missing',
        summarizeSong(catalogTrack),
      );
      return { url: '', quality: null, effect: 'none', loudness: null };
    }

    // 曲库音源解析伊始与上游 HTTP 请求并行预取网络身份，避免拿到 URL 后再串行等待。
    const catalogNetworkKeyPromise =
      track.source !== 'cloud' && prefetchCatalogNetworkIdentity
        ? prefetchCatalogNetworkIdentity()
        : undefined;

    let relateGoods: SongRelateGood[] = [];
    let qualityAccess: SongQualityAccess[] | null = null;
    // 保留最近一次权益响应原文，供资源重发现判定读取 mediastore 的 _errno / relate_goods。
    let privilegePayload: unknown = null;
    const isCurrentQualityAccess = qualityAccessStore.captureAccessRequest();
    try {
      relateGoods = await ensureTrackRelateGoods(catalogTrack, {
        forceRefresh: catalogTrack === track && !options?.reuseRelateGoods,
        onPrivilege: (payload) => {
          privilegePayload = payload;
          qualityAccess = parseSongQualityAccess(payload, catalogHash);
        },
      });
    } catch (error) {
      logger.warn('PlayerResolver', 'Resolve privilege lite failed, continue playback:', error, {
        track: summarizeSong(catalogTrack),
      });
    }
    if (!isCurrentQualityAccess()) {
      return { url: '', quality: null, effect: 'none', loudness: null };
    }

    // 复刻 next 的 refreshMissingCatalogResource 兼容：mediastore 对已被上游移除的资源
    // 返回资源级错误 _errno=6 且 relate_goods 为空，quality_vip 会把全部音质标成
    // “歌曲不支持”；但授权 tracker 仍可用保留的 album_audio_id 映射到现存文件。
    // 先以空音质探测一次 tracker（服务端归一化为 128）：
    // - 拿到新的有效 hash：重查权益，继续正常音质候选计划；
    // - hash 未变化但返回了可用地址：说明文件本身仍可访问，直接以标准音质兜底播放。
    // 仅探测一次，失败则维持原兜底链不变；失败后 compatibilityMode 兜底可能以相同参数
    // 再请求一次（next 的 failCatalogRefresh 是直接跳出），属有意权衡。
    const refreshMissingCatalogResource = async (): Promise<MissingResourceRediscovery> => {
      if (!catalogHash) return { status: 'none' };
      const source = getRecord(privilegePayload);
      const resource = getRecord(Array.isArray(source.data) ? source.data[0] : null);
      if (Number(resource._errno) !== 6) return { status: 'none' };
      const goods = resource.relate_goods;
      // next 要求 relate_goods 是数组才继续判定（非数组直接放弃）；这里有意放宽为
      // “缺失或非数组同样视为无可用权益条目”，让字段形态异常的上游响应也能重发现。
      if (Array.isArray(goods) && goods.length > 0) return { status: 'none' };
      logger.warn(
        'PlayerResolver',
        'Catalog resource removed upstream, trying tracker re-discovery',
        summarizeSong(catalogTrack),
      );
      try {
        const probeRes = await getSongUrl(catalogHash, '', undefined, getCatalogUrlOptions());
        const loudness = rememberCatalogTrackLoudness(probeRes);
        const urls = resolveUrlsFromResponse(probeRes);
        if (!urls.length) {
          logger.debug('PlayerResolver', 'Tracker re-discovery found no replacement resource', {
            track: summarizeSong(catalogTrack),
            urls: 0,
          });
          return { status: 'none' };
        }
        const hash = readResponseHash(probeRes);
        if (!hash || hash.toLowerCase() === catalogHash.toLowerCase()) {
          // mediastore 只是丢了资源索引，tracker 仍按原 hash 返回了可播地址。
          // 没有新身份可重查权益，直接把这批地址当作标准音质兜底。
          logger.warn(
            'PlayerResolver',
            'Tracker kept the original hash but returned playable urls',
            {
              track: summarizeSong(catalogTrack),
              urls: urls.length,
            },
          );
          return {
            status: 'recovered',
            source: {
              url: urls[0],
              urls,
              // 探测固定传空音质，服务端 song_url_auth 会归一化为 128 向 tracker 请求。
              quality: '128',
              effect: 'none',
              sourceKind: 'catalog',
              loudness,
            },
          };
        }
        catalogHash = hash.toLowerCase();
        const refreshedTrack: Song = { ...catalogTrack, hash: catalogHash };
        relateGoods = await ensureTrackRelateGoods(refreshedTrack, {
          forceRefresh: true,
          onPrivilege: (payload) => {
            privilegePayload = payload;
            qualityAccess = parseSongQualityAccess(payload, catalogHash);
          },
        });
        logger.debug('PlayerResolver', 'Catalog resource re-discovered via tracker', {
          track: summarizeSong(catalogTrack),
          hash: catalogHash,
          qualities: relateGoods.length,
        });
        return { status: 'refreshed' };
      } catch (error) {
        logger.warn('PlayerResolver', 'Catalog resource re-discovery failed:', error, {
          track: summarizeSong(catalogTrack),
        });
        return { status: 'none' };
      }
    };
    const rediscovery = await refreshMissingCatalogResource();
    if (!isCurrentQualityAccess()) {
      return { url: '', quality: null, effect: 'none', loudness: null };
    }
    if (catalogTrack !== track) syncTrackRelateGoods(relateGoods);

    const accessReason = (quality: AudioQualityValue) =>
      settingStore.viperQualityEnabled === false && isViperAudioQuality(quality)
        ? '蝰蛇音质未开启'
        : getPlaybackQualityAccessReason(quality, qualityAccess, qualityAccessStore.membership);
    // 小米音箱：封锁机型仅支持 MP3；非封锁机型按偏好优先尝试 FLAC 直链，未命中回退 MP3。
    // 候选序列与交接预解析（output.ts）统一由 xiaomiQualityCandidates 生成，口径一致。
    // 本机音效与分轨只作用于本机 PCM，不应用到小米云端投放流。
    if (isXiaomiTarget && catalogHash) {
      const lockedMp3 = getOutputQualityCeiling?.() === '320';
      for (const candidate of xiaomiQualityCandidates(audioQuality, lockedMp3)) {
        if (!isCurrentQualityAccess()) {
          return { url: '', quality: null, effect: 'none', loudness: null };
        }
        try {
          const res = await getSongMp3Url(catalogHash, candidate.quality, getCatalogUrlOptions());
          rememberCatalogTrackLoudness(res);
          const urls = resolveUrlsFromResponse(res).filter(
            candidate.format === 'flac' ? isXiaomiCompatibleAudioUrl : isMp3AudioUrl,
          );
          if (!urls.length) continue;
          const transformed = await finalizeResolvedSource(
            {
              url: urls[0],
              urls,
              quality:
                candidate.format === 'flac'
                  ? isFlacAudioUrl(urls[0])
                    ? 'flac'
                    : '320'
                  : candidate.quality,
              effect: 'none',
              loudness: catalogLoudness,
              sourceKind: 'catalog',
            },
            'catalog',
            catalogNetworkKeyPromise,
          );
          if (transformed) return transformed;
        } catch (error) {
          logger.warn('PlayerResolver', 'Fetch Xiaomi direct url failed:', {
            quality: candidate.quality,
            format: candidate.format,
            error: String(error),
          });
        }
      }
      logger.warn('PlayerResolver', '小米音箱直链解析未命中，回退通用音质解析');
    }

    if (
      audioEffect !== 'none' &&
      (!isViperAudioQuality(audioEffect) || !accessReason(audioEffect))
    ) {
      const isVocalEffect = audioEffect === 'vocal' || audioEffect === 'accompaniment';
      const apiEffect = isVocalEffect ? 'acappella' : audioEffect;

      const matchedEffect = relateGoods.find((item) => item.quality === apiEffect && item.hash);
      // 去重不区分大小写：relate_goods 可能回传大写原样 hash，与已归一化的
      // catalogHash 实为同一资源
      const effectHashes = [matchedEffect?.hash, catalogHash].filter(
        (value, index, list): value is string => {
          if (!value) return false;
          const normalized = value.toLowerCase();
          return list.findIndex((item) => item?.toLowerCase() === normalized) === index;
        },
      );

      for (const effectHash of effectHashes) {
        try {
          const effectRes = await getSongUrl(
            effectHash,
            apiEffect,
            undefined,
            getCatalogUrlOptions(),
          );
          const rawEffectUrls = resolveUrlsFromResponse(effectRes);
          if (rawEffectUrls.length > 0) {
            const effectSource = await resolveVocalExtractSources(
              rawEffectUrls,
              audioEffect,
              effectHash,
            );
            const transformed = await finalizeResolvedSource(
              {
                ...effectSource,
                quality: audioQuality,
                effect: audioEffect,
                loudness: resolveTrackLoudness(effectRes),
              },
              'catalog',
              catalogNetworkKeyPromise,
            );
            if (transformed) return transformed;
          }
        } catch (error) {
          logger.warn('PlayerResolver', 'Fetch effect url failed:', error);
        }
      }
    }

    // 请求音质高于 128 时保留失败原因，供无缝切音质等上层路径提示降级；
    // 首次播放不会单独弹提示，这里不影响播放本身。
    qualityFailureReason = accessReason(audioQuality) || undefined;
    // 音效不可用时才用重发现拿到的标准音质地址兜底，优先尊重用户选择的音效。
    // 音效请求可能耗时数秒，返回前复查账号会话，避免旧会话结果落到新账号。
    if (rediscovery.status === 'recovered' && isCurrentQualityAccess()) {
      const recovered = await finalizeResolvedSource(
        rediscovery.source,
        'catalog',
        catalogNetworkKeyPromise,
      );
      if (recovered) return recovered;
    }

    const candidates = getSongQualityCandidates(
      audioQuality,
      compatibilityMode,
      settingStore.viperQualityEnabled,
    ).filter((quality) => !accessReason(quality));
    const fallbackQuality =
      candidates.find((quality) =>
        relateGoods.some((item) => doesRelateGoodMatchQuality(item, quality) && item.hash),
      ) ?? null;
    for (const quality of candidates) {
      if (!isCurrentQualityAccess()) {
        return { url: '', quality: null, effect: 'none', loudness: null };
      }
      if (accessReason(quality)) continue;
      const matched = relateGoods.find(
        (item) => doesRelateGoodMatchQuality(item, quality) && item.hash,
      );
      if (!matched?.hash) continue;
      try {
        const res = await getSongUrl(matched.hash, quality, undefined, getCatalogUrlOptions());
        const loudness = rememberCatalogTrackLoudness(res);
        const urls = resolveUrlsFromResponse(res);
        if (!urls.length && quality === audioQuality) {
          qualityFailureReason =
            resolveAudioFailureReason(res, catalogTrack, true, matched) ??
            '暂时无法获取所选音质音源';
        }
        if (urls.length > 0) {
          const transformed = await finalizeResolvedSource(
            {
              url: urls[0],
              urls,
              quality,
              effect: 'none',
              loudness,
            },
            'catalog',
            catalogNetworkKeyPromise,
          );
          if (transformed) return transformed;
        }
      } catch (error) {
        if (quality === audioQuality) {
          qualityFailureReason =
            resolveAudioFailureReason(error, catalogTrack, true, matched) ??
            '暂时无法获取所选音质音源';
        }
        logger.warn('PlayerResolver', 'Fetch quality url failed:', error);
      }
    }

    if (compatibilityMode && candidates.length > 0 && isCurrentQualityAccess()) {
      try {
        const res = await getSongUrl(catalogHash, '', undefined, getCatalogUrlOptions());
        const loudness = rememberCatalogTrackLoudness(res);
        const urls = resolveUrlsFromResponse(res);
        if (urls.length > 0) {
          const transformed = await finalizeResolvedSource(
            {
              url: urls[0],
              urls,
              quality: fallbackQuality,
              effect: 'none',
              loudness,
            },
            'catalog',
            catalogNetworkKeyPromise,
          );
          if (transformed) return transformed;
        }
      } catch (error) {
        logger.warn('PlayerResolver', 'Fetch fallback url failed:', error);
      }
    }

    if (candidates.length > 0 && isCurrentQualityAccess()) {
      try {
        const res = await getSongUrl(catalogHash, '', 356753938, getCatalogUrlOptions());
        const loudness = rememberCatalogTrackLoudness(res);
        const urls = resolveUrlsFromResponse(res);
        if (urls.length > 0) {
          const transformed = await finalizeResolvedSource(
            {
              url: urls[0],
              urls,
              quality: fallbackQuality,
              effect: 'none',
              loudness,
            },
            'catalog',
            catalogNetworkKeyPromise,
          );
          if (transformed) return transformed;
        }
      } catch (error) {
        logger.warn('PlayerResolver', 'Fetch fallback with ppage_id failed:', error);
      }
    }

    const afterCatalogPlugin = await resolvePluginAt('after-catalog');
    if (afterCatalogPlugin) return afterCatalogPlugin;

    const rawCloudFallback = didTryCloudAudioSource ? null : await tryCloudAudioSource();
    const cloudFallback = rawCloudFallback
      ? await finalizeResolvedSource(
          audioEffect !== 'none'
            ? { ...rawCloudFallback, noticeCode: 'audio-effect-cloud-fallback' }
            : rawCloudFallback,
          'cloud',
        )
      : null;
    if (cloudFallback) {
      return cloudFallback;
    }

    const finalPlugin = await resolvePluginAt('final-fallback');
    if (finalPlugin) return finalPlugin;
    logger.debug(
      'PlayerResolver',
      didTryCloudAudioSource
        ? 'Requested cloud source and catalog source are unavailable'
        : 'Catalog source unavailable, cloud fallback unavailable',
      {
        track: summarizeSong(track),
        effect: audioEffect,
      },
    );

    return {
      url: '',
      quality: null,
      effect: 'none',
      loudness: null,
      failureReason: qualityFailureReason,
    };
  };

  /**
   * 仅解析指定音效（如人声、伴奏）的曲库音源，不读写当前播放状态里的音效设置。
   * 供伴唱混音三路加载人声/伴奏分轨；不可用时返回 null 由调用方回退单路。
   */
  const resolveEffectSource = async (
    track: Song,
    effect: AudioEffectValue,
    options?: { forceReload?: boolean; reuseRelateGoods?: boolean },
  ): Promise<ResolvedAudioSource | null> => {
    const audioEffect = normalizeEffect(effect);
    if (audioEffect === 'none' || track.source === 'cloud') return null;
    const catalogHash = track.hash;
    if (!catalogHash) return null;
    const audioQuality = getEffectiveAudioQuality(track);
    const effectNetworkKeyPromise = prefetchCatalogNetworkIdentity?.();
    let relateGoods: SongRelateGood[] = [];
    let qualityAccess: SongQualityAccess[] | null = null;
    try {
      relateGoods = await ensureTrackRelateGoods(
        track,
        options?.reuseRelateGoods
          ? { forceRefresh: false }
          : {
              forceRefresh: true,
              onPrivilege: (payload) => {
                qualityAccess = parseSongQualityAccess(payload, catalogHash);
              },
            },
      );
    } catch (error) {
      logger.warn('PlayerResolver', 'Resolve effect privilege lite failed:', error, {
        track: summarizeSong(track),
        effect: audioEffect,
      });
      return null;
    }
    if (isViperAudioQuality(audioEffect)) {
      const reason =
        settingStore.viperQualityEnabled === false
          ? '蝰蛇音质未开启'
          : getPlaybackQualityAccessReason(
              audioEffect,
              qualityAccess,
              qualityAccessStore.membership,
            );
      if (reason) return null;
    }
    const isVocalEffect = audioEffect === 'vocal' || audioEffect === 'accompaniment';
    const apiEffect = isVocalEffect ? 'acappella' : audioEffect;
    const matchedEffect = relateGoods.find((item) => item.quality === apiEffect && item.hash);
    const effectHashes = [matchedEffect?.hash, catalogHash].filter(
      (value, index, list): value is string => {
        if (!value) return false;
        const normalized = value.toLowerCase();
        return list.findIndex((item) => item?.toLowerCase() === normalized) === index;
      },
    );
    for (const effectHash of effectHashes) {
      try {
        const effectRes = await getSongUrl(effectHash, apiEffect, undefined, {
          albumId: track.albumId,
          albumAudioId: readMetadataId(track.albumAudioId, track.mixSongId),
        });
        const rawEffectUrls = resolveUrlsFromResponse(effectRes);
        if (rawEffectUrls.length === 0) continue;
        const effectSource = await resolveVocalExtractSources(
          rawEffectUrls,
          audioEffect,
          effectHash,
        );
        const transformed = await transformAudioSource(
          track,
          {
            ...effectSource,
            quality: audioQuality,
            effect: audioEffect,
            sourceKind: 'catalog',
            loudness: resolveTrackLoudness(effectRes),
          },
          'catalog',
          {
            forceReload: options?.forceReload,
            effect: audioEffect,
            ...(effectNetworkKeyPromise ? { networkKeyPromise: effectNetworkKeyPromise } : {}),
          },
        );
        if (transformed?.url) return transformed;
      } catch (error) {
        logger.warn('PlayerResolver', 'Fetch effect source failed:', error, {
          effect: audioEffect,
          hash: effectHash,
        });
      }
    }
    return null;
  };

  /**
   * 一次解析人声与伴奏两条分轨，保留全部主备地址供原生共享下载与重试。
   * 酷狗 acappella MKV 固定使用人声 2、伴奏 1，不远程探测，避免额外 GET。
   */
  const resolveStemTracks = async (
    track: Song,
    options?: { forceReload?: boolean; reuseRelateGoods?: boolean },
  ): Promise<{
    vocal: ResolvedAudioSource | null;
    accompaniment: ResolvedAudioSource | null;
  }> => {
    const empty = { vocal: null, accompaniment: null };
    if (track.source === 'cloud') return empty;
    const catalogHash = track.hash;
    if (!catalogHash) return empty;
    const audioQuality = getEffectiveAudioQuality(track);
    const stemNetworkKeyPromise = prefetchCatalogNetworkIdentity?.();
    let relateGoods: SongRelateGood[] = [];
    try {
      relateGoods = await ensureTrackRelateGoods(
        track,
        options?.reuseRelateGoods ? { forceRefresh: false } : { forceRefresh: true },
      );
    } catch (error) {
      logger.warn('PlayerResolver', 'Resolve stem privilege lite failed:', error, {
        track: summarizeSong(track),
      });
      return empty;
    }
    const apiEffect = 'acappella';
    const matchedEffect = relateGoods.find((item) => item.quality === apiEffect && item.hash);
    const effectHashes = [matchedEffect?.hash, catalogHash].filter(
      (value, index, list): value is string => {
        if (!value) return false;
        const normalized = value.toLowerCase();
        return list.findIndex((item) => item?.toLowerCase() === normalized) === index;
      },
    );
    const albumOptions = {
      albumId: track.albumId,
      albumAudioId: readMetadataId(track.albumAudioId, track.mixSongId),
    };
    for (const effectHash of effectHashes) {
      try {
        const effectRes = await getSongUrl(effectHash, apiEffect, undefined, albumOptions);
        const rawUrls = resolveUrlsFromResponse(effectRes);
        if (rawUrls.length === 0) continue;
        const loudness = resolveTrackLoudness(effectRes);
        const build = async (effect: 'vocal' | 'accompaniment') => {
          const mkvTrackId = effect === 'vocal' ? 2 : 1;
          const sources: PlaybackSource[] = rawUrls.map((url) =>
            isMkvUrl(url) ? { url, audioTrackId: mkvTrackId } : { url },
          );
          const source = sources[0] ?? { url: rawUrls[0] };
          const audioTrackId = source.audioTrackId ?? null;
          const transformed = await transformAudioSource(
            track,
            {
              url: source.url,
              urls: sources.map((item) => item.url),
              audioTrackId,
              source,
              sources,
              quality: audioQuality,
              effect,
              sourceKind: 'catalog',
              loudness,
            },
            'catalog',
            {
              forceReload: options?.forceReload,
              effect,
              ...(stemNetworkKeyPromise ? { networkKeyPromise: stemNetworkKeyPromise } : {}),
            },
          );
          return transformed?.url ? transformed : null;
        };
        const [vocal, accompaniment] = await Promise.all([build('vocal'), build('accompaniment')]);
        if (vocal || accompaniment) return { vocal, accompaniment };
      } catch (error) {
        logger.warn('PlayerResolver', 'Fetch stem source failed:', error, { hash: effectHash });
      }
    }
    return empty;
  };

  const fetchClimaxMarks = async (track: Song) => {
    if (!track.hash) {
      state.climaxMarks = [];
      return;
    }
    const requestSeq = ++state.climaxRequestSeq;
    try {
      const res = await getSongClimax(track.hash);
      if (
        requestSeq !== state.climaxRequestSeq ||
        String(track.id) !== String(state.currentTrackId)
      ) {
        return;
      }
      const data = res && typeof res === 'object' ? (res as { data?: unknown }).data : undefined;
      const list = Array.isArray(data) ? data : [];
      const marks: ClimaxMark[] = [];
      const duration = track.duration || state.duration || 0;
      if (!(duration > 0) || list.length === 0) {
        state.climaxMarks = [];
        return;
      }
      const total = duration;

      list.forEach((item) => {
        if (!item || typeof item !== 'object') return;
        const record = item as Record<string, unknown>;
        const startRaw = record.start_time ?? record.starttime ?? record.start;
        const endRaw = record.end_time ?? record.endtime ?? record.end;
        const startMs = Number(startRaw);
        const endMs = Number(endRaw);
        if (!Number.isFinite(startMs) || startMs <= 0 || startMs >= total * 1000) return;

        const start = startMs / 1000;
        const end =
          Number.isFinite(endMs) && endMs > startMs ? Math.min(total, endMs / 1000) : start;
        const normalizedStart = start / total;
        const normalizedEnd = end / total;

        if (!Number.isFinite(normalizedStart) || !Number.isFinite(normalizedEnd)) return;
        if (normalizedStart <= 0 || normalizedStart >= 1) return;
        if (normalizedEnd <= 0) return;

        marks.push({
          start: normalizedStart,
          end: Math.min(1, Math.max(normalizedStart, normalizedEnd)),
        });
      });

      state.climaxMarks = marks
        .sort((a, b) => a.start - b.start)
        .filter(
          (mark, index, arr) => index === 0 || Math.abs(mark.start - arr[index - 1].start) > 0.002,
        );
    } catch (error) {
      if (requestSeq === state.climaxRequestSeq) {
        state.climaxMarks = [];
      }
      logger.warn('PlayerResolver', 'Fetch climax marks failed:', error);
    }
  };

  return {
    getEffectiveAudioQuality,
    getResolvedAudioQuality,
    ensureTrackRelateGoods,
    resolveMkvExtractTrackId,
    resolveVocalExtractSources,
    transformAudioSource,
    resolveAudioUrl,
    resolveEffectSource,
    resolveStemTracks,
    fetchClimaxMarks,
  };
};
