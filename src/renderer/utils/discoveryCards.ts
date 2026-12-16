/**
 * 概念版发现页推荐卡片的数据口径与配置规范化。
 *
 * 对齐 EchoMusicNext 的 RecommendationCards / DiscoveryService：
 * - 卡片目录与默认顺序来自 Next 的 initializeCards() / RecommendationCards::defaults()；
 * - 响应解析等价于 Rust 侧 discovery_cards::convert（行拼接、分组投影、标题/说明兜底）。
 */
import type { Song, SongRecommendation, SongRecommendationCurator } from '@/models/song';
import { mapTopSong } from '@/utils/mappers';
import { extractList } from '@/utils/extractors';
import {
  formatPic,
  getRecord,
  isRecord,
  normalizeCoverUrl,
  readString,
  toRecord,
  type UnknownRecord,
} from '@/utils/mappers/shared';

export interface DiscoveryCardDefinition {
  key: string;
  title: string;
}

/** 卡片目录（顺序即「更多推荐」的展示顺序，对齐 Next initializeCards）。 */
export const DISCOVERY_CARD_CATALOG: readonly DiscoveryCardDefinition[] = [
  { key: 'fm', title: '私人 FM' },
  { key: 'daily', title: '每日推荐' },
  { key: '3001', title: '私人专属好歌' },
  { key: 'style', title: '风格推荐' },
  { key: 'new', title: '新歌速递' },
  { key: '3014', title: '喜欢这首歌的 TA 也喜欢' },
  { key: '3005', title: '潮流尝鲜' },
  { key: '3004', title: '小众宝藏佳作' },
  { key: '3006', title: 'VIP 专属推荐' },
  { key: '3103', title: '曲风盲盒·随机心动' },
  { key: '3102', title: '喜欢「…」的 TA 也喜欢' },
  { key: '3107', title: '概念免费听' },
  { key: '3101', title: '概念 er 新推' },
];

/** 默认展示的卡片（对齐 Next RecommendationCards::defaults()）。 */
export const DEFAULT_DISCOVERY_CARD_KEYS = ['fm', 'daily', '3001', 'style', 'new'];

/** 上一版默认顺序：旧配置等于它时迁移到新默认（对齐 CardsDefaultsVersion 迁移）。 */
const PREVIOUS_DEFAULT_DISCOVERY_CARD_KEYS = [
  'daily',
  'style',
  '3001',
  '3004',
  '3005',
  '3006',
  '3014',
  '3101',
  '3102',
  '3103',
  '3105',
  '3106',
  'new',
];

/** 卡片默认顺序版本：低于该值时执行一次旧默认迁移。 */
export const DISCOVERY_CARD_DEFAULTS_VERSION = 1;

const catalogKeys = new Set(DISCOVERY_CARD_CATALOG.map((card) => card.key));

export const findDiscoveryCardDefinition = (key: string) =>
  DISCOVERY_CARD_CATALOG.find((card) => card.key === key);

export const discoveryCardTitle = (key: string) => findDiscoveryCardDefinition(key)?.title ?? '';

export const isDiscoveryCardKey = (key: string) => catalogKeys.has(key);

const sameStringList = (left: readonly unknown[], right: readonly unknown[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const normalizeKeyList = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const keys: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !catalogKeys.has(item) || keys.includes(item)) continue;
    keys.push(item);
  }
  return keys;
};

/** 过滤未知卡片与重复项；空列表回退默认顺序。 */
export function normalizeDiscoveryCardKeys(saved: unknown): string[] {
  const keys = normalizeKeyList(saved);
  return keys.length > 0 ? keys : [...DEFAULT_DISCOVERY_CARD_KEYS];
}

export interface DiscoveryCardConfigResolution {
  keys: string[];
  version: number;
  changed: boolean;
}

/** 读取已保存的卡片顺序；首轮或旧默认顺序迁移到新默认，必要时回写设置。 */
export function resolveDiscoveryCardConfig(
  saved: unknown,
  defaultsVersion: unknown,
): DiscoveryCardConfigResolution {
  const version = Number(defaultsVersion) || 0;
  const migrate = version < DISCOVERY_CARD_DEFAULTS_VERSION;
  let raw: unknown[] = Array.isArray(saved) ? saved : [...DEFAULT_DISCOVERY_CARD_KEYS];
  if (migrate && sameStringList(raw, PREVIOUS_DEFAULT_DISCOVERY_CARD_KEYS)) {
    raw = [...DEFAULT_DISCOVERY_CARD_KEYS];
  }
  const keys = normalizeKeyList(raw);
  const next = keys.length > 0 ? keys : [...DEFAULT_DISCOVERY_CARD_KEYS];
  const changed = migrate || !sameStringList(next, Array.isArray(saved) ? saved : []);
  return {
    keys: next,
    version: migrate ? DISCOVERY_CARD_DEFAULTS_VERSION : version,
    changed,
  };
}

/** 添加或移除一张卡片；只剩一张时拒绝移除。未知卡片原样返回。 */
export function toggleDiscoveryCardKey(keys: readonly string[], key: string): string[] {
  const current = normalizeDiscoveryCardKeys(keys);
  if (!catalogKeys.has(key)) return current;
  const row = current.indexOf(key);
  if (row >= 0) {
    if (current.length === 1) return current;
    current.splice(row, 1);
  } else {
    current.push(key);
  }
  return current;
}

/** 调整卡片顺序（同 Next RecommendationCards::move）。 */
export function moveDiscoveryCardKey(keys: readonly string[], from: number, to: number): string[] {
  const current = [...keys];
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to < 0 ||
    from >= current.length ||
    to >= current.length ||
    from === to
  ) {
    return current;
  }
  const [item] = current.splice(from, 1);
  current.splice(to, 0, item);
  return current;
}

// ---------------------------------------------------------------------------
// 响应解析
// ---------------------------------------------------------------------------

export interface DiscoveryCardGroupPreview {
  id: string;
  title: string;
  artist: string;
}

export interface DiscoveryCardGroup {
  id: string;
  title: string;
  description: string;
  coverUrl: string;
  color: string;
  /** 在卡片歌曲集合中的起始位置与长度。 */
  startIndex: number;
  songCount: number;
  preview: DiscoveryCardGroupPreview[];
}

export interface DiscoveryCardData {
  providerTitle: string;
  subtitle: string;
  songs: Song[];
  groups: DiscoveryCardGroup[];
  count?: number;
}

const pickFirstText = (...values: unknown[]): string => {
  for (const value of values) {
    const text = readString(value).trim();
    if (text) return text;
  }
  return '';
};

const artistNames = (song: Song): string[] =>
  (song.artists && song.artists.length > 0 ? song.artists : (song.singers ?? []))
    .map((artist) => String(artist?.name ?? '').trim())
    .filter(Boolean);

/** 提取发现页歌曲的推荐元数据（推荐理由、推荐人、推荐封面）。 */
export function extractSongRecommendation(record: UnknownRecord): SongRecommendation | undefined {
  const headline = readString(record.recommend_reason).trim();
  const detail = readString(record.rec_info).trim();
  const curatorName = readString(record.nick_name).trim();
  const curatorAvatar = formatPic(readString(record.user_pic).trim());
  const curatorId = record.userid;
  const artwork = formatPic(pickFirstText(record.cover_pic, record.pic));
  const hasCurator = Boolean(
    curatorName || curatorAvatar || (curatorId !== undefined && curatorId !== null),
  );
  if (!headline && !detail && !artwork && !hasCurator) return undefined;
  const curator: SongRecommendationCurator | undefined = hasCurator
    ? {
        id: curatorId === undefined || curatorId === null ? undefined : String(curatorId),
        name: curatorName,
        avatarUrl: curatorAvatar,
      }
    : undefined;
  return {
    headline,
    detail,
    ...(curator ? { curator } : {}),
    ...(artwork ? { artworkUrl: artwork } : {}),
  };
}

const firstImageUrl = (value: unknown): string => {
  const text = readString(value).trim();
  if (!text) return '';
  return text.split(',')[0]?.trim() ?? '';
};

/**
 * 单卡推荐歌曲封面候选：响应里的 pic 可能是逗号分隔的多候选 URL 列表，不能直接当封面用。
 * 优先级对齐 Next：album_info.sizable_cover → cover_pic → album_sizable_cover → cover → pic 首项。
 */
const pickDiscoveryCover = (record: UnknownRecord): string => {
  const albumInfo = getRecord(record, 'album_info');
  const candidates: unknown[] = [
    albumInfo?.sizable_cover,
    record.cover_pic,
    record.album_sizable_cover,
    record.cover,
    record.img,
    record.pic,
  ];
  for (const value of candidates) {
    const url = firstImageUrl(value);
    if (url) return url;
  }
  return '';
};

/** 发现页/新歌速递歌曲映射：在通用歌曲映射之上附加推荐元数据。 */
export function mapDiscoverySong(raw: unknown): Song {
  const record = toRecord(raw);
  // 单卡推荐（如 3001 私人专属好歌）的歌曲没有 songname 字段，歌名在 ori_audio_name，
  // 版本说明在 suffix_audio_name；按 Next convert_song 口径回退拼出标题。
  let sourceRecord: UnknownRecord = record;
  if (!readString(record.songname).trim()) {
    const originalName = readString(record.ori_audio_name).trim();
    if (originalName) {
      const suffix = readString(record.suffix_audio_name).trim();
      sourceRecord = {
        ...sourceRecord,
        songname: suffix ? `${originalName} (${suffix})` : originalName,
      };
    }
  }
  let song = mapTopSong(sourceRecord);
  // 通用映射会命中逗号分隔的 pic 列表或取不到封面：按单卡封面候选重新取单个可用链接
  const currentCover = String(song.coverUrl || song.cover || '').trim();
  if (!currentCover || currentCover.includes(',')) {
    const fallback = pickDiscoveryCover(record);
    if (fallback) {
      const formatted = formatPic(fallback);
      song = { ...song, cover: formatted, coverUrl: normalizeCoverUrl(formatted, 400) };
    }
  }
  const recommendation = extractSongRecommendation(record);
  return recommendation ? { ...song, recommendation } : song;
}

/** 卡片副标题兜底：取前 6 首的推荐理由 / 歌手 / 歌名（对齐 Next RecommendationCard::accept）。 */
export function deriveDiscoveryCardSubtitle(cardKey: string, songs: Song[]): string {
  const titles: string[] = [];
  const artists: string[] = [];
  for (let index = 0; index < Math.min(6, songs.length); index++) {
    const song = songs[index];
    const reason = String(song.recommendation?.headline ?? '').trim();
    if (cardKey === 'new' && reason) return reason;
    const title = String(song.title ?? '').trim();
    if (title && titles.length < 3 && !titles.includes(title)) titles.push(title);
    const names = artistNames(song);
    for (let inner = 0; inner < Math.min(3, names.length) && artists.length < 3; inner++) {
      const name = names[inner];
      if (name && !artists.includes(name)) artists.push(name);
    }
  }
  if (artists.length > 0) return `歌手：${artists.join(' / ')}`;
  if (titles.length > 0) return `推荐：${titles.join(' / ')}`;
  return '';
}

/** 解析单卡片响应（对齐 Next discovery_cards::convert）。 */
export function parseDiscoveryCardPayload(cardKey: string, payload: unknown): DiscoveryCardData {
  const numericId = Number(cardKey);
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : root;
  const info = getRecord(data, 'card_info') ?? {};
  const rawTitle = readString(info.card_title).trim();

  let description = pickFirstText(info.song_name, info.label_desc);
  if (!description) {
    if (numericId === 3101) {
      description = [readString(info.start_day).trim(), readString(info.end_day).trim()]
        .filter(Boolean)
        .join(' — ');
    } else if (numericId === 3103) {
      const tags = Array.isArray(data.tag_list) ? data.tag_list : [];
      description = tags
        .slice(0, 3)
        .map((tag) => (isRecord(tag) ? readString(tag.label_name).trim() : ''))
        .filter(Boolean)
        .join(' · ');
    }
  }

  let rows: unknown[] = Array.isArray(data.song_list) ? data.song_list.slice() : [];
  const groupSpecs: Array<{ raw: UnknownRecord; start: number; count: number }> = [];
  if (numericId === 3103) {
    const tags = Array.isArray(data.tag_list) ? data.tag_list : [];
    for (const tag of tags) {
      if (!isRecord(tag)) continue;
      const list = Array.isArray(tag.song_list) ? tag.song_list : [];
      groupSpecs.push({ raw: tag, start: rows.length, count: list.length });
      rows.push(...list);
    }
  }
  if (numericId === 3107) {
    rows = Array.isArray(data.list) ? data.list.slice() : [];
  }
  const songs = rows.map(mapDiscoverySong);
  if (numericId === 3102 && typeof info.label_name === 'string') {
    groupSpecs.push({ raw: info, start: 0, count: songs.length });
  }

  const groups: DiscoveryCardGroup[] = groupSpecs.map(({ raw, start, count }) => {
    const cover = pickFirstText(raw.top_cover_pic, raw.cover_pic);
    const preview = songs.slice(start, start + Math.min(3, count)).map((song) => ({
      id: song.id,
      title: song.title || song.name || '',
      artist: artistNames(song).join(' / '),
    }));
    return {
      id: readString(raw.label_id),
      title: readString(raw.label_name),
      description: readString(raw.label_desc),
      coverUrl: cover.replaceAll('{size}', '240'),
      color: readString(raw.label_color),
      startIndex: start,
      songCount: count,
      preview,
    };
  });

  const rawCount = data.song_count;
  const count = typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : undefined;

  let subtitle = description;
  if (!subtitle.trim()) {
    subtitle = deriveDiscoveryCardSubtitle(cardKey, songs);
  }

  return { providerTitle: rawTitle, subtitle, songs, groups, count };
}

/** 卡片标题：3107 固定概念免费听；其余优先服务端下发标题，缺省回退目录标题。 */
export function resolveDiscoveryCardTitle(cardKey: string, providerTitle?: string): string {
  if (cardKey === '3107') return discoveryCardTitle(cardKey) || '概念免费听';
  const provider = String(providerTitle ?? '').trim();
  return provider || discoveryCardTitle(cardKey) || cardKey;
}

export interface NewSongsPage {
  songs: Song[];
  total?: number;
}

/** 新歌速递分页响应（top_song newsong_publish：顶层 total + data[]）。 */
export function parseNewSongsPage(payload: unknown): NewSongsPage {
  const root = isRecord(payload) ? payload : {};
  const rawTotal = root.total;
  const total = typeof rawTotal === 'number' && Number.isFinite(rawTotal) ? rawTotal : undefined;
  const rows = Array.isArray(root.data) ? root.data : extractList(payload);
  return { songs: rows.map(mapDiscoverySong), total };
}

export interface DiscoveryStyleTag {
  id: string;
  name: string;
  default?: boolean;
}

export interface DiscoveryStyleGroup {
  name: string;
  child: DiscoveryStyleTag[];
}

/** 风格推荐响应（everyday_style_recommend：data.tag_info[] + data.song_list[]）。 */
export function parseStyleRecommendPayload(payload: unknown): {
  groups: DiscoveryStyleGroup[];
  songs: Song[];
} {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : root;
  const rawGroups = Array.isArray(data.tag_info) ? data.tag_info : [];
  const groups: DiscoveryStyleGroup[] = rawGroups
    .filter((group): group is UnknownRecord => isRecord(group))
    .map((group) => {
      const children = Array.isArray(group.child) ? group.child : [];
      return {
        name: typeof group.name === 'string' ? group.name : '',
        child: children
          .filter((tag): tag is UnknownRecord => isRecord(tag))
          .map((tag) => ({
            id: typeof tag.id === 'string' ? tag.id : String(tag.id ?? ''),
            name: typeof tag.name === 'string' ? tag.name : '',
            default: Number(tag.default ?? 0) === 1,
          }))
          .filter((tag) => tag.id && tag.name),
      };
    })
    .filter((group) => group.name && group.child.length > 0);
  return { groups, songs: extractList(payload).map(mapDiscoverySong) };
}

export interface DailyRecommendPayload {
  songs: Song[];
  date: string;
  subtitle: string;
}

/** 每日推荐响应（everyday_recommend：data.song_list + creation_date + sub_title）。 */
export function parseDailyRecommendPayload(payload: unknown): DailyRecommendPayload {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : root;
  const rawDate = readString(data?.creation_date ?? '').trim();
  const date = /^\d{8}$/.test(rawDate)
    ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
    : '';
  return {
    songs: extractList(payload).map(mapDiscoverySong),
    date,
    subtitle: typeof data?.sub_title === 'string' ? data.sub_title.trim() : '',
  };
}

/** 新歌速递 5 个 Tab 对应的 rank_id（对齐 Next RecommendationCard::rankId）。 */
export const NEW_SONG_TABS = [
  { rankId: 0, label: '全部' },
  { rankId: 21608, label: '华语' },
  { rankId: 28, label: '欧美' },
  { rankId: 24045, label: '韩国' },
  { rankId: 24047, label: '日本' },
] as const;
