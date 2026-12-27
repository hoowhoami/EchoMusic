import type { Song } from '@/models/song';
import type {
  ClassificationDefinitionData,
  SongClassificationFact,
} from '@/api/favoriteClassifications';

export interface MatchedSongTags {
  readonly kind: 'tags';
  published: boolean;
  artists: Array<[string, string]>;
  types: number[];
}

export type ClassificationFactEntry = SongClassificationFact | MatchedSongTags;

export interface ClassificationCard {
  key: string;
  name: string;
  type: number;
  version: number;
  count: number;
  first: string;
  ids: string[];
  row: number;
  local: boolean;
}

export interface ClassificationRowCardView {
  key: string;
  name: string;
  count: number;
  first: string;
}

export interface ClassificationRow {
  group: number;
  title: string;
  cards: ClassificationRowCardView[];
}

export interface ClassificationResult {
  cards: Map<string, ClassificationCard>;
  rows: ClassificationRow[];
  selectedKey: string;
  selectedIds: string[];
  matched: Map<string, MatchedSongTags>;
}

const LANGUAGES = ['国语', '粤语', '韩语', '日语', '英语'] as const;

// 流派位图映射：[cid, genre0 bit]（严格对齐 Next FavoriteClassificationRules.cpp）
const GENRE_BITS: ReadonlyArray<readonly [number, bigint]> = [
  [26, 22n],
  [28, 1n],
  [29, 6n],
  [30, 2n],
  [31, 10n],
  [32, 16n],
];

const parseBigIntSafe = (value: unknown): bigint => {
  if (typeof value === 'bigint') return value >= 0n ? value : 0n;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0n;
    return BigInt(Math.trunc(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      try {
        return BigInt(trimmed);
      } catch {
        return 0n;
      }
    }
  }
  return 0n;
};

const normalizePositiveIdString = (value: unknown): string => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return '';
    return String(Math.trunc(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return '';
    const stripped = trimmed.replace(/^0+/, '');
    return stripped;
  }
  return '';
};

/**
 * 提取歌曲用于智能分类的正整数歌曲 ID（优先规范化 id，避免 mixSongId 的数字精度损失）。
 * 非正整数（如仅靠 hash 标识的本地/自定义曲目）返回空串。
 */
export const resolveFavoriteClassificationSongId = (
  song: Pick<Song, 'id' | 'mixSongId' | 'albumAudioId'>,
): string => {
  return (
    normalizePositiveIdString(song.id) ||
    normalizePositiveIdString(song.albumAudioId) ||
    normalizePositiveIdString(song.mixSongId)
  );
};

/** 将收藏时间戳规范化为秒级正整数（兼容秒与毫秒） */
export const resolveCollectedAtSeconds = (song: Pick<Song, 'collectTime'>): number => {
  const raw = Number(song.collectTime ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
};

export const isMatchedSongTags = (entry: ClassificationFactEntry): entry is MatchedSongTags =>
  'kind' in entry && entry.kind === 'tags';

/**
 * 根据歌曲扩展特征计算固有标签（是否已发行、歌手列表、命中的本地分类 cid 列表）。
 * 全部位运算采用 BigInt，避免 JS 32 位按位运算截断高位标志。
 */
export const matchSongFacts = (facts: SongClassificationFact): MatchedSongTags => {
  const tags: MatchedSongTags = {
    kind: 'tags',
    published: false,
    artists: [],
    types: [],
  };

  const published = Number(facts.published ?? 0);
  if (published !== 1 && published !== 3) {
    return tags;
  }
  tags.published = true;

  if (Array.isArray(facts.artists)) {
    for (const artist of facts.artists) {
      const name = typeof artist?.name === 'string' ? artist.name : '';
      if (name) {
        const artistId =
          typeof artist?.id === 'string' ? artist.id : artist?.id != null ? String(artist.id) : '';
        tags.artists.push([artistId, name]);
      }
    }
  }

  const year = Number(facts.year ?? 0);
  if (year > 0 && year < 2000) {
    tags.types.push(17);
  }

  const genre = parseBigIntSafe(facts.genre);
  const attr = parseBigIntSafe(facts.attributes);
  const bpm = Number(facts.bpm ?? 0);

  if ((genre & (1n << 1n)) === 0n && bpm >= 120) {
    tags.types.push(19);
  }
  if ((genre & (1n << 22n)) === 0n && bpm > 0 && bpm < 85) {
    tags.types.push(20);
  }

  const languageIndex = LANGUAGES.indexOf((facts.language ?? '') as (typeof LANGUAGES)[number]);
  if (languageIndex >= 0) {
    tags.types.push(21 + languageIndex);
  }

  for (const [type, bit] of GENRE_BITS) {
    if ((genre & (1n << bit)) !== 0n) {
      tags.types.push(type);
    }
  }

  if ((attr & (1n << 9n)) !== 0n) {
    tags.types.push(27);
  }
  if ((attr & (1n << 27n)) !== 0n) {
    tags.types.push(33);
  }

  return tags;
};

const compareCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * 依据账号定义与已加载歌曲特征生成智能分类卡片与分组行。
 * 完全复刻 Next FavoriteClassifications::classify 语义。
 */
export const classifyFavorites = (
  source: readonly Song[],
  definition: ClassificationDefinitionData,
  facts: ReadonlyMap<string, ClassificationFactEntry>,
  selectedKey: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): ClassificationResult => {
  const result: ClassificationResult = {
    cards: new Map(),
    rows: [],
    selectedKey,
    selectedIds: [],
    matched: new Map(),
  };

  const matches = new Map<number, string[]>();
  const anniversaries = new Map<number, string[]>();
  const artistBuckets = new Map<string, { artistId: string; artistName: string; ids: string[] }>();

  const seen = new Set<string>();
  for (let i = 0; i < source.length; i += 1) {
    const song = source[i];
    const id = resolveFavoriteClassificationSongId(song);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const fact = facts.get(id);
    if (!fact) continue;

    let tags: MatchedSongTags;
    if (isMatchedSongTags(fact)) {
      tags = fact;
    } else {
      tags = matchSongFacts(fact);
      result.matched.set(id, tags);
    }

    if (!tags.published) continue;

    const collected = resolveCollectedAtSeconds(song);
    if (collected > 0 && collected < nowSeconds) {
      const years = Math.floor((nowSeconds - collected) / (365.25 * 86400));
      if (years > 0) {
        let bucket = anniversaries.get(years);
        if (!bucket) {
          bucket = [];
          anniversaries.set(years, bucket);
        }
        bucket.push(id);
      }
    }

    for (const [artistId, artistName] of tags.artists) {
      const compositeKey = `${artistId}\0${artistName}`;
      let entry = artistBuckets.get(compositeKey);
      if (!entry) {
        entry = { artistId, artistName, ids: [] };
        artistBuckets.set(compositeKey, entry);
      }
      if (entry.ids.length === 0 || entry.ids[entry.ids.length - 1] !== id) {
        entry.ids.push(id);
      }
    }

    for (const type of tags.types) {
      let bucket = matches.get(type);
      if (!bucket) {
        bucket = [];
        matches.set(type, bucket);
      }
      bucket.push(id);
    }
  }

  const definitions = Array.isArray(definition.cards) ? definition.cards : [];
  const serverArtists = new Set<string>();
  for (const cardDef of definitions) {
    if (Number(cardDef.type) === 14) {
      serverArtists.add(String(cardDef.artist_id ?? ''));
    }
  }

  const byType = new Map<number, ClassificationCard[]>();
  const getTypeList = (type: number): ClassificationCard[] => {
    let list = byType.get(type);
    if (!list) {
      list = [];
      byType.set(type, list);
    }
    return list;
  };

  for (const cardDef of definitions) {
    const type = Number(cardDef.type ?? 0);
    const name = String(cardDef.name ?? '');
    const minimum = Number(cardDef.minimum ?? 0);

    const addLocal = (suffix: string, label: string, ids: string[], visible = true) => {
      const key = `${type}:${suffix}`;
      // 显示门槛不得改变已激活筛选的歌曲集合。
      if (key === selectedKey) {
        result.selectedIds = ids;
      }
      if (!visible || ids.length === 0 || ids.length < minimum) return;
      getTypeList(type).push({
        key,
        name: label,
        type,
        version: 0,
        count: ids.length,
        first: ids[0],
        ids,
        row: -1,
        local: true,
      });
    };

    if (type === 13) {
      const sortedYears = Array.from(anniversaries.keys()).sort((a, b) => b - a);
      for (const years of sortedYears) {
        const yearText = String(years);
        const ids = anniversaries.get(years) ?? [];
        addLocal(yearText, name.replaceAll('{n}', yearText), ids, getTypeList(type).length < 4);
      }
    } else if (type === 15) {
      // 对齐 C++ QMap<QPair<QString, QString>, Ids> 先按 (id, name) 升序，再按 count 降序稳定排序。
      const sortedArtists = Array.from(artistBuckets.values()).sort(
        (left, right) =>
          compareCodeUnit(left.artistId, right.artistId) ||
          compareCodeUnit(left.artistName, right.artistName),
      );
      for (const entry of sortedArtists) {
        addLocal(
          `${entry.artistId}:${entry.artistName}`,
          entry.artistName,
          entry.ids,
          !serverArtists.has(entry.artistId),
        );
      }
      getTypeList(type).sort((left, right) => right.count - left.count);
    } else if (type === 16) {
      // 预留本地分类定义，无匹配规则。
      continue;
    } else if (type === 17 || (type >= 19 && type <= 33)) {
      const matchedIds = matches.get(type) ?? [];
      const visible =
        type !== 21 || (source.length > 100 && (matches.get(21)?.length ?? 0) * 2 <= source.length);
      addLocal('', name, matchedIds, visible);
    } else if (Number(cardDef.count ?? 0) > 0) {
      const artistId = String(cardDef.artist_id ?? '');
      const key = `${type}:${artistId}:${name}`;
      getTypeList(type).push({
        key,
        name,
        type,
        version: Number(cardDef.version ?? 0),
        count: Number(cardDef.count ?? 0),
        first: normalizePositiveIdString(cardDef.first_id),
        ids: [],
        row: -1,
        local: false,
      });
    }
  }

  // 按分组定义拍平为两列一行
  const groups = Array.isArray(definition.groups) ? definition.groups : [];
  let groupIndex = 0;
  for (const group of groups) {
    groupIndex += 1;
    let remaining =
      typeof group.limit === 'number' && Number.isFinite(group.limit)
        ? Math.trunc(group.limit)
        : Number.MAX_SAFE_INTEGER;
    let title = String(group.title ?? '');
    let pair: ClassificationRowCardView[] = [];

    const flush = () => {
      if (pair.length === 0) return;
      result.rows.push({
        group: groupIndex,
        title,
        cards: pair,
      });
      title = '';
      pair = [];
    };

    const types = Array.isArray(group.types) ? group.types : [];
    for (const rawCid of types) {
      const cards = byType.get(Number(rawCid)) ?? [];
      for (const card of cards) {
        if (remaining <= 0) break;
        remaining -= 1;
        card.row = result.rows.length;
        result.cards.set(card.key, card);
        pair.push({
          key: card.key,
          name: card.name,
          count: card.count,
          first: card.first,
        });
        if (pair.length === 2) {
          flush();
        }
      }
    }
    flush();
  }

  const minCards = Number(definition.minimum ?? 0);
  const visible = definition.visible ?? true;
  if (result.cards.size < minCards || !visible) {
    result.rows = [];
    result.cards.clear();
  }

  return result;
};
