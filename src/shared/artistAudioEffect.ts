import type { SpatialAudioEffectEntry } from './audio';

/**
 * 歌手音效自动切换的纯函数口径：
 * 不依赖 Vue / Pinia / Electron，供渲染层常驻控制器与 Node 单测直接复用。
 */

export interface TrackArtistRef {
  id?: string | number | null;
  name?: string | null;
}

export interface TrackArtistSource {
  artist?: string | null;
  artists?: readonly TrackArtistRef[] | null;
  singers?: readonly TrackArtistRef[] | null;
}

export interface ArtistIdentity {
  /** 规范化后的十进制歌手 ID，缺省为 ''。 */
  id: string;
  /** trim 后的展示歌手名。 */
  name: string;
  /** 规范化匹配名（小写、压缩连续空白）。 */
  normName: string;
}

export interface ArtistEffectCandidate {
  file: SpatialAudioEffectEntry;
  matchedBy: 'id' | 'name';
  trackArtist: ArtistIdentity;
}

/** 一次评估内复用的曲目歌手上下文：只提取一次，避免多歌手判定与候选排序重复拆分。 */
export interface TrackArtistContext {
  /** 合并 artists/singers 引用后（或回退拆分 artist 文本）的歌手身份列表。 */
  trackArtists: ArtistIdentity[];
  /** 未按分隔符拆开的完整歌手身份；无可用歌手名时为 null。 */
  fullArtist: ArtistIdentity | null;
  /** 结构或分隔符口径下是否为多歌手；含分隔符的本名单歌手由候选匹配按整名放行。 */
  multiArtist: boolean;
}

export type ArtistAutoSwitchPlaybackPhase =
  'no-track' | 'active' | 'advancing' | 'ended-steady' | 'eof-pending';

// 与 historyStats.ts 的歌手名分隔口径保持一致；不使用只切部分符号的链接拆分函数。
const ARTIST_SPLIT_PATTERN = /\s*(?:,|，|、|\/|&| feat\.?| ft\.?)\s*/i;

/** 规范化酷狗歌手 ID：仅接受正整数十进制文本，纯字符串去前导零以避免大整数精度丢失。 */
export const normalizeArtistId = (value: unknown): string => {
  let text = '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return '';
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  }
  if (!/^\d+$/.test(text)) return '';
  const stripped = text.replace(/^0+/, '');
  return stripped || '';
};

export const normalizeArtistName = (value: unknown): string =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';

const mergeRefArtists = (track?: TrackArtistSource | null): ArtistIdentity[] => {
  const result: ArtistIdentity[] = [];
  for (const ref of [...(track?.artists ?? []), ...(track?.singers ?? [])]) {
    if (!ref || typeof ref !== 'object') continue;
    const id = normalizeArtistId(ref.id);
    const name = typeof ref.name === 'string' ? ref.name.trim() : '';
    const normName = normalizeArtistName(name);
    if (!id && !normName) continue;
    const existing = result.find(
      (item) => (id && item.id === id) || (normName && item.normName === normName),
    );
    if (existing) {
      if (!existing.id && id) existing.id = id;
      if (!existing.name && name) existing.name = name;
      if (!existing.normName && normName) existing.normName = normName;
      continue;
    }
    result.push({ id, name, normName });
  }
  return result;
};

const countDistinctNames = (text: string) =>
  new Set(
    text
      .split(ARTIST_SPLIT_PATTERN)
      .map((part) => normalizeArtistName(part))
      .filter(Boolean),
  ).size;

/**
 * 构建一次评估共用的歌手上下文：
 * - trackArtists 保持原合并/拆分口径；
 * - fullArtist 保留未拆分的完整歌手名（artists 引用与整名一致时沿用其 ID），供含分隔符本名放行使用。
 */
export const createTrackArtistContext = (track?: TrackArtistSource | null): TrackArtistContext => {
  const refs = mergeRefArtists(track);
  const rawFullName = typeof track?.artist === 'string' ? track.artist.trim() : '';
  const trackArtists =
    refs.length > 0
      ? refs
      : rawFullName
          .split(ARTIST_SPLIT_PATTERN)
          .map((part) => part.trim())
          .filter(Boolean)
          .map((name) => ({ id: '', name, normName: normalizeArtistName(name) }));
  const fullName = rawFullName || (refs.length === 1 ? refs[0].name : '');
  const fullNormName = normalizeArtistName(fullName);
  const fullArtist: ArtistIdentity | null = fullNormName
    ? {
        id: refs.length === 1 && refs[0].normName === fullNormName ? refs[0].id : '',
        name: fullName,
        normName: fullNormName,
      }
    : null;
  const multiArtist = Boolean(
    trackArtists.length > 1 ||
    (trackArtists.length === 1 && countDistinctNames(trackArtists[0].name) > 1) ||
    (rawFullName && countDistinctNames(rawFullName) > 1),
  );
  return { trackArtists, fullArtist, multiArtist };
};

/** 提取曲目演唱歌手身份列表：合并 artists/singers 重复引用与补全项，空时回退拆分 artist 文本。 */
export const extractTrackArtists = (track?: TrackArtistSource | null): ArtistIdentity[] =>
  createTrackArtistContext(track).trackArtists;

/** 歌手签名标量：仅歌手身份变化才驱动重估，避免 audioUrl 补齐替换快照时无谓触发。 */
export const buildTrackArtistSignature = (
  track?: TrackArtistSource | null,
  context: TrackArtistContext = createTrackArtistContext(track),
): string => JSON.stringify(context.trackArtists.map((item) => [item.id, item.normName]));

/** 双方都有 ID 时严格比 ID；任一方缺 ID 才回退规范化名，防止同名不同歌手误配。 */
const identityMatches = (
  leftId: string,
  leftNormName: string,
  rightId: string,
  rightNormName: string,
): { matched: boolean; by: 'id' | 'name' } => {
  if (leftId && rightId) {
    return leftId === rightId ? { matched: true, by: 'id' } : { matched: false, by: 'id' };
  }
  return {
    matched: Boolean(leftNormName && rightNormName && leftNormName === rightNormName),
    by: 'name',
  };
};

/**
 * 判断是否为多歌手/合唱曲目（纯曲目结构判定，不含特定音效整名放行）：
 * 除 artists/singers 多数组与 artist 分隔串外，还需覆盖 buildArtists 兜底只产单个项
 * （name 为「A/B」组合串、id 为主歌手 ID）的情况，避免多歌手被主歌手 ID 误配。
 */
export const isMultiArtistTrack = (track?: TrackArtistSource | null): boolean =>
  createTrackArtistContext(track).multiArtist;

const matchArtistEffectForContext = (
  file: SpatialAudioEffectEntry,
  context: TrackArtistContext,
): { matchedBy: 'id' | 'name'; trackArtist: ArtistIdentity } | null => {
  if (file.source !== 'artist') return null;
  const effectId = normalizeArtistId(file.artistId);
  const effectNormName = normalizeArtistName(file.artistName);
  if (!effectId && !effectNormName) return null;

  if (context.multiArtist) {
    // 本名自带分隔符的单一歌手（如 AC/DC、Simon & Garfunkel）会被分隔口径误判为合唱：
    // 仅当曲目完整歌手名与音效歌手名规范化后整名相等时放行，且只按名称命中——
    // 不能凭主歌手 ID 放行，否则「歌手A/歌手B」仍会被歌手 A 的音效误配。
    if (!context.fullArtist || !effectNormName || context.fullArtist.normName !== effectNormName) {
      return null;
    }
    return { matchedBy: 'name', trackArtist: context.fullArtist };
  }

  // 非多歌手（即单一歌手身份或缺失）才走常规 ID 优先匹配。
  if (context.trackArtists.length !== 1) return null;
  const entry = context.trackArtists[0];
  const { matched, by } = identityMatches(effectId, effectNormName, entry.id, entry.normName);
  return matched ? { matchedBy: by, trackArtist: entry } : null;
};

/** 候选排序：单一演唱歌手（或整名与音效歌手名相等的本名）参与，同歌手多个已下载音效按导入时间最新优先、id 兜底。 */
export const rankArtistEffectsForTrack = (
  track: TrackArtistSource | null | undefined,
  files: readonly SpatialAudioEffectEntry[],
  context: TrackArtistContext = createTrackArtistContext(track),
): ArtistEffectCandidate[] => {
  const candidates: ArtistEffectCandidate[] = [];
  for (const file of files) {
    const matched = matchArtistEffectForContext(file, context);
    if (matched) candidates.push({ file, ...matched });
  }
  return candidates.sort(
    (a, b) =>
      (Number(b.file.importedAt) || 0) - (Number(a.file.importedAt) || 0) ||
      a.file.id.localeCompare(b.file.id),
  );
};

/** 判断当前曲目是否仍属于指定歌手身份（用于手动抑制锁存的释放判定）。 */
export const trackMatchesArtistIdentity = (
  trackArtists: readonly ArtistIdentity[],
  target: { id: string; normName: string },
): boolean =>
  trackArtists.some(
    (entry) => identityMatches(target.id, target.normName, entry.id, entry.normName).matched,
  );

/** 上下文版抑制释放判定：同时比对拆分列表与未拆分整名，保证「AC/DC」放行后的抑制锁存不提前释放。 */
export const trackContextMatchesArtistIdentity = (
  context: TrackArtistContext,
  target: { id: string; normName: string },
): boolean =>
  trackMatchesArtistIdentity(context.trackArtists, target) ||
  Boolean(
    context.fullArtist &&
    identityMatches(target.id, target.normName, context.fullArtist.id, context.fullArtist.normName)
      .matched,
  );

export const artistIdentityKey = (identity: { id: string; normName: string }): string =>
  identity.id ? `id:${identity.id}` : `name:${identity.normName}`;

/**
 * 播放相位分类：
 * - playbackEnded=false 涵盖正常播放、缓冲与普通暂停，保持歌手音效；
 * - playbackEnded=true 但正在 loading/playing/awaitingTrackLoad 属于连播或切歌推进，不可误判为结束；
 * - playbackEnded=true 且 status=paused 是顺序播完、连播抑制、睡眠定时器等停止稳态；
 * - 其余 stopped 等 EOF 过渡交给调用方做短防抖确认。
 */
export const classifyArtistAutoSwitchPlayback = (input: {
  hasTrack: boolean;
  playbackEnded: boolean;
  engineStatus?: string | null;
  intentPhase?: string | null;
  awaitingTrackLoad?: boolean;
}): ArtistAutoSwitchPlaybackPhase => {
  if (!input.hasTrack) return 'no-track';
  if (!input.playbackEnded) return 'active';
  if (
    input.awaitingTrackLoad ||
    input.engineStatus === 'loading' ||
    input.intentPhase === 'loading' ||
    input.engineStatus === 'playing'
  ) {
    return 'advancing';
  }
  if (input.engineStatus === 'paused') return 'ended-steady';
  return 'eof-pending';
};
