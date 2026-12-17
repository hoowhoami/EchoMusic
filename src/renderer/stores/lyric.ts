import { defineStore } from 'pinia';
import { getLyric, searchLyric } from '@/api/music';
import logger from '@/utils/logger';
import { DEFAULT_ACCENT, getNormalizedAccent } from '@/utils/color';
import type { Song } from '@/models/song';
import {
  getPluginLyricOfferKey,
  hasPluginLyricCandidateProviders,
  isPluginLyricOfferKey,
  listPluginLyricCandidates,
  loadPluginLyricCandidate,
  loadPluginLyricSelection,
  onPluginLyricCandidateProvidersChanged,
  resolvePluginLyric,
  type PluginLyricOffer,
  type PluginLyricOfferRef,
  type PluginLyricResolveContext,
} from '@/plugins/lyrics';

export type { PluginLyricOffer };
export { isPluginLyricOfferKey };
import { convertLyricLinesForDisplay } from '@/services/opencc';
import { useThemeStore } from './theme';
import { LYRIC_PAGE_INK, resolveLyricPageIsDark, useSettingStore } from './setting';
import { normalizeGlobalLyricOffsetMs, normalizeLyricOffsetMs } from '../../shared/lyricOffset';
import { resolveMaskedMetadata } from '../../shared/embeddedMetadata';
import {
  normalizeLyricTextConversionMode,
  type LyricTextConversionMode,
} from '../../shared/opencc';
import type { LyricLinePayload } from '../../shared/lyrics';

export interface LyricCharacter {
  text: string;
  startTime: number;
  endTime: number;
  highlighted: boolean;
}

/**
 * 注音配对单元：一个主歌词片段 + 标注在其正上方的音译文本。
 * 类似日文振假名 / 汉字拼音，用于「音译显示在每个字上方」的渲染模式。
 */
export interface LyricRubyUnit {
  /** 底部主歌词文本（可能是 1 个字，也可能是按比例合并后的若干字） */
  text: string;
  /** 顶部注音文本，为空表示该片段无对应读音（如标点、空格） */
  ruby: string;
  startTime: number;
  endTime: number;
  /** 该单元对应主歌词 characters 中的起始下标（含），用于换算全局字符下标 */
  charStart: number;
  /** 该单元覆盖的主歌词字符（引用自 characters，便于模板直接迭代） */
  chars: LyricCharacter[];
}

export interface LyricLine {
  time: number;
  text: string;
  translated?: string;
  romanized?: string;
  characters: LyricCharacter[];
  /**
   * characters 是否为估算而来——源歌词没有逐字时间戳，时间轴是按行时长均分或整行
   * 套一个固定时长得到的。所有歌词表面据此放弃逐字着色，直接整行显示。
   */
  charactersEstimated?: boolean;
  // 音译逐字字符（与主歌词 characters 一一映射时间）
  romanizedCharacters?: LyricCharacter[];
  // 翻译逐字字符（按字符比例均分时间）
  translatedCharacters?: LyricCharacter[];
  // 注音配对：音译标注在主歌词每个字上方时使用
  rubyUnits?: LyricRubyUnit[];
}

const toLyricCharacter = (char: LyricLinePayload['characters'][number]): LyricCharacter => ({
  text: char.text,
  startTime: char.startTime,
  endTime: char.endTime,
  highlighted: false,
});

/**
 * 快照里传的是 shared 类型的歌词（只有时间与文本），逐字高亮是渲染进程自己的运行态。
 * 只读镜像窗口收到快照后按这张表还原成本地 LyricLine，初始都没有高亮。
 */
export const lyricLinesFromPayload = (lines: readonly LyricLinePayload[]): LyricLine[] =>
  lines.map((line) => ({
    time: line.time,
    text: line.text,
    translated: line.translated,
    romanized: line.romanized,
    characters: line.characters.map(toLyricCharacter),
    charactersEstimated: line.charactersEstimated,
    translatedCharacters: line.translatedCharacters?.map(toLyricCharacter),
    romanizedCharacters: line.romanizedCharacters?.map(toLyricCharacter),
    rubyUnits: line.rubyUnits?.map((unit) => ({
      text: unit.text,
      ruby: unit.ruby,
      startTime: unit.startTime,
      endTime: unit.endTime,
      charStart: unit.charStart,
      chars: unit.chars.map(toLyricCharacter),
    })),
  }));

export type LyricsMode = 'none' | 'translation' | 'romanization' | 'both';

export type LyricSearchCandidate = {
  id?: string | number;
  accesskey?: string;
  download_id?: string | number;
  krctype?: number;
  content_format?: number;
  contenttype?: number;
  score?: number;
  duration?: number;
  product_from?: string;
  singer?: string;
  song?: string;
  language?: string;
  nickname?: string;
  adjust?: number;
  hitlayer?: number;
  hitcasemask?: number;
  can_score?: boolean;
};

export type ManualLyricSelection = Pick<
  LyricSearchCandidate,
  | 'id'
  | 'accesskey'
  | 'download_id'
  | 'product_from'
  | 'krctype'
  | 'content_format'
  | 'contenttype'
  | 'score'
  | 'duration'
  | 'singer'
  | 'song'
  | 'language'
  | 'nickname'
  | 'adjust'
>;

/** 用户在「选择歌词」中应用的插件歌词版本，按曲目、插件、提供方和版本 ID 记住。 */
export type PluginLyricSelection = PluginLyricOfferRef & {
  title?: string;
  source?: string;
};

export type ParsedLyricPreview = {
  lines: LyricLine[];
  rawLyric: string;
  hasTranslation: boolean;
  hasRomanization: boolean;
  tips: string;
};

type CandidateLyricDetail = {
  detail: LyricDetailResponse;
  parsed: ParsedLyricPreview;
};

type CachedLyricResult = {
  detail: LyricDetailResponse;
  currentCandidateKey: string;
};

type LyricSearchResponse = {
  candidates?: LyricSearchCandidate[];
  info?: LyricSearchCandidate[];
};

type LyricSearchEnvelope = LyricSearchResponse & {
  data?: LyricSearchResponse;
};

type LyricDetailResponse = {
  decodeContent?: string;
  lyric?: string;
};

type LyricDetailEnvelope = LyricDetailResponse & {
  data?: LyricDetailResponse;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

// const parsePreference = (value: unknown): Exclude<LyricsMode, 'none'> => {
//   if (value === 'romanization') return 'romanization';
//   if (value === 'both') return 'both';
//   return 'translation';
// };

const normalizeDetailPayload = (payload: unknown): LyricDetailResponse | null => {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as LyricDetailEnvelope;
  const nested = record.data && typeof record.data === 'object' ? record.data : null;
  const decodeContent =
    typeof (nested?.decodeContent ?? record.decodeContent) === 'string'
      ? String(nested?.decodeContent ?? record.decodeContent)
      : '';
  const lyric =
    typeof (nested?.lyric ?? record.lyric) === 'string'
      ? String(nested?.lyric ?? record.lyric)
      : '';
  if (!decodeContent && !lyric) return null;
  return { decodeContent, lyric };
};

const normalizeSearchPayload = (payload: unknown): LyricSearchResponse | null => {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as LyricSearchEnvelope;
  const nested = record.data && typeof record.data === 'object' ? record.data : null;
  const candidates: LyricSearchCandidate[] = Array.isArray(nested?.candidates ?? record.candidates)
    ? ((nested?.candidates ?? record.candidates ?? []) as LyricSearchCandidate[])
    : [];
  const info: LyricSearchCandidate[] = Array.isArray(nested?.info ?? record.info)
    ? ((nested?.info ?? record.info ?? []) as LyricSearchCandidate[])
    : [];
  if (candidates.length === 0 && info.length === 0) return null;
  return { candidates, info };
};

export const getLyricCandidateKey = (candidate: Pick<LyricSearchCandidate, 'id' | 'accesskey'>) =>
  `${String(candidate.id ?? '')}:${String(candidate.accesskey ?? '')}`;

const isUsableCandidate = (candidate: LyricSearchCandidate | null | undefined) =>
  Boolean(candidate?.id && candidate.accesskey);

const compactCandidate = (candidate: LyricSearchCandidate): ManualLyricSelection => ({
  id: candidate.id,
  accesskey: candidate.accesskey,
  download_id: candidate.download_id,
  product_from: candidate.product_from,
  krctype: candidate.krctype,
  content_format: candidate.content_format,
  contenttype: candidate.contenttype,
  score: candidate.score,
  duration: candidate.duration,
  singer: candidate.singer,
  song: candidate.song,
  language: candidate.language,
  nickname: candidate.nickname,
  adjust: candidate.adjust,
});

/** 按歌曲 hash 记录的持久化 map 容量上限：这些 map 随使用只增不减，超出即淘汰最早写入的条目。 */
const PERSISTED_LYRIC_MAP_LIMIT = 512;

const setPersistedLyricMapEntry = <T>(map: Record<string, T>, key: string, value: T): void => {
  map[key] = value;
  const keys = Object.keys(map);
  const overflow = keys.length - PERSISTED_LYRIC_MAP_LIMIT;
  if (overflow <= 0) return;
  // Record 的字符串键按插入序排列（重复写入不改变位置），移除最早的 overflow 条即可
  for (let i = 0; i < overflow; i += 1) delete map[keys[i]];
};

// 保持接口返回的原始顺序
const sortCandidates = (candidates: LyricSearchCandidate[]): LyricSearchCandidate[] => candidates;

// 排序后取第一条作为默认歌词
const pickDefaultCandidate = (candidates: LyricSearchCandidate[]): LyricSearchCandidate | null =>
  candidates[0] ?? null;

type LyricMatchOptions = {
  duration?: number;
  albumAudioId?: string | number;
  title?: string;
  artist?: string;
  embeddedTitle?: string;
  embeddedArtist?: string;
};

const lyricSearchKeywords = (title = '', artist = '') =>
  [artist.trim(), title.trim()].filter(Boolean).join(' - ');

const usableSearchCandidates = (payload: unknown): LyricSearchCandidate[] => {
  const result = normalizeSearchPayload(payload);
  return (result?.candidates?.length ? result.candidates : (result?.info ?? [])).filter(
    isUsableCandidate,
  );
};

// 保留原有 hash 和歌曲名称匹配，内嵌名称只作为后续补充。
const searchAutomaticLyricCandidates = async (
  hash: string,
  options: LyricMatchOptions,
  man: 'yes' | 'no',
  isCurrent: () => boolean = () => true,
) => {
  let query: Parameters<typeof searchLyric>[0] = {
    hash,
    duration: options.duration,
    albumAudioId: options.albumAudioId,
    man,
  };
  let candidates = usableSearchCandidates(await searchLyric(query));
  const triedKeywords = new Set<string>();
  for (const embedded of [false, true]) {
    if (candidates.length > 0 || !isCurrent()) break;
    // Read live options after each await: native tags can arrive during the hash lookup.
    const title = embedded
      ? options.embeddedTitle || options.title
      : resolveMaskedMetadata(options.title, options.embeddedTitle);
    const artist = embedded
      ? options.embeddedArtist || options.artist
      : resolveMaskedMetadata(options.artist, options.embeddedArtist);
    if (embedded && !options.embeddedTitle && !options.embeddedArtist) continue;
    if (!title?.trim()) continue;
    const keywords = lyricSearchKeywords(title, artist);
    const key = keywords.replace(/\s+/g, ' ').toLowerCase();
    if (triedKeywords.has(key)) continue;
    triedKeywords.add(key);
    query = { keywords, duration: options.duration, man };
    candidates = usableSearchCandidates(await searchLyric(query));
  }
  return { candidates, query };
};

const decodeLanguageLine = (
  line: string,
): { translationLyrics?: unknown[]; romanizationLyrics?: unknown[] } => {
  try {
    const code = line.slice(10, -1);
    if (!code) return {};

    const cleanedCode = code.replace(/[^A-Za-z0-9+/=]/g, '');
    const paddingLength = (4 - (cleanedCode.length % 4)) % 4;
    const paddedCode = `${cleanedCode}${'='.repeat(paddingLength)}`;
    const decoded = window.atob(paddedCode);
    const utf8 = decodeURIComponent(
      Array.from(decoded)
        .map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`)
        .join(''),
    );
    const languageData = JSON.parse(utf8) as {
      content?: Array<{ type?: number; lyricContent?: unknown[] }>;
    };

    let translationLyrics: unknown[] | undefined;
    let romanizationLyrics: unknown[] | undefined;

    for (const section of languageData.content ?? []) {
      if (section.type === 1) translationLyrics = section.lyricContent;
      if (section.type === 0) romanizationLyrics = section.lyricContent;
    }

    return { translationLyrics, romanizationLyrics };
  } catch (error) {
    logger.warn('LyricStore', 'Decode lyric language line failed', error);
    return {};
  }
};

const buildFallbackCharacters = (
  text: string,
  startTime: number,
  duration: number,
): LyricCharacter[] => {
  const safeText = text.trim();
  if (!safeText) return [];
  const total = Math.max(duration, safeText.length * 120);

  return safeText.split('').map((char, index, arr) => {
    const charStart = startTime + Math.floor((index * total) / arr.length);
    const charEnd = startTime + Math.floor(((index + 1) * total) / arr.length);
    // 确保每个字符至少有 1ms 的持续时间，防止逐字显示失效
    return {
      text: char,
      startTime: charStart,
      endTime: Math.max(charEnd, charStart + 1),
      highlighted: false,
    };
  });
};

/** LRC 增强模式（A2 扩展）的行内逐字时间戳 `<mm:ss.xx>`，值为其后文字的开始时间 */
const ENHANCED_LRC_TAG = /<(\d+):(\d+(?:\.\d+)?)>/g;

const parseEnhancedLrcTagTime = (minutes: string, seconds: string): number =>
  Math.round((Number.parseInt(minutes, 10) * 60 + Number.parseFloat(seconds)) * 1000);

/**
 * 解析 LRC 增强模式：`[00:47.38]<00:47.38>鎖<00:47.65>著<00:47.97>她…`
 * 每个时间戳标出其后文字的开始时间；行尾若还有一个后面没跟文字的时间戳，
 * 则用它作为最后一个片段的结束时间。没有行内时间戳时返回空数组，交给普通 LRC 分支处理。
 */
const buildEnhancedLrcCharacters = (body: string, lineStart: number): LyricCharacter[] => {
  const tags: Array<{ time: number; start: number; end: number }> = [];
  ENHANCED_LRC_TAG.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENHANCED_LRC_TAG.exec(body)) !== null) {
    tags.push({
      time: parseEnhancedLrcTagTime(match[1] ?? '0', match[2] ?? '0'),
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  const first = tags[0];
  if (!first) return [];

  // 首个时间戳之前如果还有文字，按行时间戳作为它的开始时间
  if (body.slice(0, first.start).trim()) {
    tags.unshift({ time: lineStart, start: 0, end: 0 });
  }

  const characters: LyricCharacter[] = [];
  for (let index = 0; index < tags.length; index += 1) {
    const tag = tags[index];
    const next = tags[index + 1];
    const text = body.slice(tag.end, next ? next.start : body.length);
    if (!text) continue;
    // 末尾没有后续时间戳时给个兜底时长，保证逐字高亮不会瞬间结束
    const endTime = Math.max(next ? next.time : tag.time + 3000, tag.time + 1);
    characters.push({ text, startTime: tag.time, endTime, highlighted: false });
  }
  return characters;
};

const compactLyricText = (text: string): string => text.replace(/\s+/g, '');

/** LRC 行首时间戳 `[mm:ss.xx]`，两处解析复用同一形态，避免正则漂移。 */
const LRC_LINE_STAMP = /^\[(\d+):(\d+(?:\.\d+)?)\]/;

/** One LRC source line may schedule the same text at several chorus positions. */
const readLrcLine = (source: string): { times: number[]; body: string } | null => {
  const times: number[] = [];
  let body = source;
  for (let match = body.match(LRC_LINE_STAMP); match; match = body.match(LRC_LINE_STAMP)) {
    times.push(parseEnhancedLrcTagTime(match[1], match[2]));
    body = body.slice(match[0].length);
  }
  return times.length ? { times: [...new Set(times)], body } : null;
};

/**
 * 行内逐字时间戳不属于歌词文本。增强 LRC 的正文形如
 * `<00:47.38>锁<00:47.65>着`，直接拿去和译文比较会永远不相等，配对与格式判定
 * 都必须先剥掉。
 */
const lyricBodyText = (body: string): string =>
  compactLyricText(body.replace(ENHANCED_LRC_TAG, ''));

/**
 * 译文行与原词行允许的时间戳偏差。有些内嵌标签工具会把译文单独四舍五入，
 * 与原词差上几十毫秒；要求毫秒级完全相等会把这类文件整份判为不匹配。
 */
const PAIRED_TIMESTAMP_TOLERANCE_MS = 250;

/**
 * 两条 LRC 行是否构成「原词 + 译文」：时间戳几乎相同、且文本不同。
 *
 * 格式判定与解析循环共用这一处——两者必须一致，否则会出现「判定认可却配不上」
 * 或「配上了却没被认可」的错位。文本不同这条是承重的：漏掉它，回声句会被当译文。
 */
const isPairedFollowUp = (
  previous: { times: number[]; text: string },
  next: { times: number[]; text: string },
): boolean =>
  previous.times.length === next.times.length &&
  previous.times.every(
    (time, index) => Math.abs(next.times[index] - time) <= PAIRED_TIMESTAMP_TOLERANCE_MS,
  ) &&
  next.text !== previous.text;

/**
 * 「双行同时间戳」的内嵌 LRC：第一行原词、第二行译文共用一个时间戳，例如
 *
 *   [00:53.02]Baby just let me let go
 *   [00:53.02]允许我离开
 *
 * 只有整份歌词**系统性**成对时才认定。普通歌词也会偶有两句同时间戳的回声句，
 * 零星碰上就把它们当译文会让原文凭空多出一行重复内容，因此要求：至少两对，
 * 且成对行占绝大多数。真实文件里存在未译文的行（间奏标记、末尾衬词），所以
 * 未成对上限按总量放宽到三成，而不是死卡一两行。两条文本相同也不算一对。
 */
const hasPairedTimestampLayout = (sourceLines: readonly string[]): boolean => {
  let lineCount = 0;
  let pairs = 0;
  // 待配对的上一行。译文必须与原词**紧邻**——中间隔了空行就不能配，否则下一句
  // 原词会被当成译文吞掉，整行歌词凭空消失。
  let pending: { times: number[]; text: string } | null = null;

  for (const sourceLine of sourceLines) {
    const lrc = readLrcLine(sourceLine);
    if (!lrc) {
      // 无时间戳的空行、元信息和 KRC 行同样打断相邻性。
      pending = null;
      continue;
    }
    const text = lyricBodyText(lrc.body);
    if (!text) {
      // 空行打断相邻性；解析循环里也这么处理，两边必须一致。
      pending = null;
      continue;
    }
    lineCount += 1;

    const current = { times: lrc.times, text };
    if (pending && isPairedFollowUp(pending, current)) {
      pairs += 1;
      pending = null;
      continue;
    }
    pending = current;
  }

  const entries = lineCount;
  // 清空待配对状态不能抹掉已经计入的独立行；每个成功配对恰好消费两行。
  const unpaired = entries - pairs * 2;

  const allowedUnpaired = Math.max(2, Math.round(entries * 0.3));
  const accepted = pairs >= 2 && unpaired <= allowedUnpaired;
  // 只在「有候选对却被否决」时留痕：这正是格式看着像、判定却说不是的情况，
  // 也是最该记录的一类。正常内嵌歌词不刷屏。
  if (!accepted && pairs > 0) {
    logger.info('LyricStore', 'Paired-timestamp layout rejected', {
      entries,
      pairs,
      unpaired,
      allowedUnpaired,
    });
  }
  return accepted;
};

const stripEmbeddedSecondaryText = (characters: LyricCharacter[], textToStrip: string): boolean => {
  const suffix = compactLyricText(textToStrip);
  if (!suffix || characters.length === 0) return false;

  const lineText = compactLyricText(characters.map((char) => char.text).join(''));
  if (!lineText.endsWith(suffix) || lineText.length <= suffix.length) return false;

  let remaining = suffix.length;
  while (remaining > 0 && characters.length > 0) {
    const lastChar = characters[characters.length - 1];
    if (!lastChar) break;
    const compactChar = compactLyricText(lastChar.text);

    if (!compactChar) {
      characters.pop();
      continue;
    }

    if (remaining >= compactChar.length) {
      remaining -= compactChar.length;
      characters.pop();
      continue;
    }

    let keepUntil = lastChar.text.length;
    let consumed = 0;
    for (let i = lastChar.text.length - 1; i >= 0 && consumed < remaining; i--) {
      if (/\s/.test(lastChar.text[i] ?? '')) continue;
      consumed += 1;
      keepUntil = i;
    }
    lastChar.text = lastChar.text.slice(0, keepUntil);
    remaining = 0;
  }

  return true;
};

/**
 * 从歌词行提取音译分词。
 * 优先使用已解析的逐字音译数组（此时每个分词就是一个字的读音，合并时不加空格）；
 * 只有整句音译字符串时按空白切分兜底（此时分词是单词，合并时需保留空格）。
 */
const resolveRomanTokens = (line: {
  romanizedCharacters?: LyricCharacter[];
  romanized?: string;
}): { tokens: string[]; joiner: string } => {
  const fromChars = line.romanizedCharacters;
  if (Array.isArray(fromChars) && fromChars.length > 0) {
    return { tokens: fromChars.map((c) => String(c?.text ?? '').trim()), joiner: '' };
  }
  const raw = line.romanized?.trim() ?? '';
  if (!raw) return { tokens: [], joiner: ' ' };
  return { tokens: raw.split(/\s+/).filter(Boolean), joiner: ' ' };
};

/**
 * 构建注音配对：把音译分词按比例映射到主歌词字符上方。
 *
 * - 分词数与字数相等时严格一一对应（KRC 音译的常见情况，对齐最准）。
 * - 分词数多于字数时，多个读音合并标注到同一个字上方。
 * - 分词数少于字数时，若干个字合并为一个单元共享一个读音（如英文单词、连读）。
 *
 * 时间轴一律取自主歌词字符本身，保证注音的卡拉OK着色与主歌词严格同步。
 */
const buildRubyUnits = (
  characters: LyricCharacter[],
  romanTokens: string[],
  joiner = '',
): LyricRubyUnit[] | undefined => {
  const charCount = characters.length;
  const tokenCount = romanTokens.length;
  if (charCount === 0 || tokenCount === 0) return undefined;

  const makeUnit = (charStart: number, charEnd: number, ruby: string): LyricRubyUnit => {
    const slice = characters.slice(charStart, charEnd);
    const startTime = slice[0]?.startTime ?? 0;
    const endTime = slice[slice.length - 1]?.endTime ?? startTime;
    return {
      text: slice.map((c) => c.text).join(''),
      ruby: ruby.trim(),
      startTime,
      endTime: Math.max(endTime, startTime + 1),
      charStart,
      chars: slice,
    };
  };

  const units: LyricRubyUnit[] = [];

  if (tokenCount >= charCount) {
    // 每个字一个单元，读音按比例合并
    for (let i = 0; i < charCount; i++) {
      const from = Math.round((i * tokenCount) / charCount);
      const to = Math.round(((i + 1) * tokenCount) / charCount);
      const ruby = romanTokens
        .slice(from, Math.max(to, from + 1))
        .filter(Boolean)
        .join(joiner);
      units.push(makeUnit(i, i + 1, ruby));
    }
  } else {
    // 每个读音一个单元，主歌词字符按比例合并
    for (let j = 0; j < tokenCount; j++) {
      const from = Math.round((j * charCount) / tokenCount);
      const to = Math.round(((j + 1) * charCount) / tokenCount);
      if (from >= charCount) break;
      units.push(makeUnit(from, Math.min(Math.max(to, from + 1), charCount), romanTokens[j] ?? ''));
    }
  }

  return units.length > 0 ? units : undefined;
};

const getSecondaryText = (line: LyricLine, mode: LyricsMode): string => {
  const romanized = line.romanized?.trim() ?? '';
  const translated = line.translated?.trim() ?? '';
  if (mode === 'both') {
    const parts = [translated, romanized].filter(Boolean);
    return parts.join(' / ');
  }
  if (mode === 'romanization') return romanized || translated;
  if (mode === 'translation') return translated || romanized;
  return '';
};

// const getPreferredSecondaryMode = (
//   hasRomanization: boolean,
//   hasTranslation: boolean,
// ): LyricsMode => {
//   if (hasRomanization) return 'romanization';
//   if (hasTranslation) return 'translation';
//   return 'none';
// };

// 播放页歌词默认颜色
export const DEFAULT_LYRIC_PLAYED_COLOR = '#31cfa1';
/** 浅色歌词页的默认已播放色：品牌绿等色相加深（#31cfa1 对浅背景对比度仅 ~1.8:1，
 * normalizeAccent 的浅色带 [0.42,0.55] 对它无调整效果，需显式加深常量）。 */
const DEFAULT_LYRIC_PLAYED_COLOR_LIGHT = '#0e8f66';
const DEFAULT_LYRIC_UNPLAYED_COLOR = '#ffffff';
/** 浅色歌词页的默认未播放色：深色文字保证浅背景可读。 */
const DEFAULT_LYRIC_UNPLAYED_COLOR_LIGHT = LYRIC_PAGE_INK;
export const LYRIC_COVER_COLOR_VALUE = '__cover__';

/** 歌词页当前是否深色（外观模式设置 + 主程序主题共同决定）。供取色器等场景复用。 */
export const currentLyricPageIsDark = (): boolean => {
  const settingStore = useSettingStore();
  const themeStore = useThemeStore();
  return resolveLyricPageIsDark(settingStore.lyricPageAppearanceMode, themeStore.isDark);
};

const resolveLyricColor = (value: string, fallback: string): string => {
  if (value === LYRIC_COVER_COLOR_VALUE) {
    const themeStore = useThemeStore();
    return getNormalizedAccent(themeStore.coverColor || DEFAULT_ACCENT, currentLyricPageIsDark());
  }
  return value || fallback;
};

const parseLyricDetailPayload = (
  payload: LyricDetailResponse,
  options?: { pairDuplicateTimestamps?: boolean },
): ParsedLyricPreview => {
  const content = String(payload.decodeContent ?? payload.lyric ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .trim();

  if (!content) {
    return {
      lines: [],
      rawLyric: '',
      hasTranslation: false,
      hasRomanization: false,
      tips: '暂无歌词',
    };
  }

  const sourceLines = content.split(/\r?\n/);
  const languageLine = sourceLines.find((line) => line.startsWith('[language:')) ?? '';
  const { translationLyrics, romanizationLyrics } = languageLine
    ? decodeLanguageLine(languageLine)
    : {};
  const charRegex = /<(\d+),(\d+),\d+>([^<]+)/g;
  const parsedLines: LyricLine[] = [];
  // Expand only after source-indexed [language:] metadata has been applied.
  const lrcTimes = new Map<LyricLine, number[]>();
  // 仅内嵌歌词会尝试「双行同时间戳」：该格式由内嵌标签工具生成，网络歌词里
  // 偶发的同时间戳回声句不该被当成译文。
  const usePairedTimestamps = Boolean(
    options?.pairDuplicateTimestamps && hasPairedTimestampLayout(sourceLines),
  );
  // 上一条 LRC 解析结果，供同时间戳的下一行认领为译文。
  let lastLrcEntry: { times: number[]; line: LyricLine } | null = null;

  for (const sourceLine of sourceLines) {
    const krcMatch = sourceLine.match(/^\[(\d+),(\d+)\](.*)$/);

    if (krcMatch) {
      // KRC 与 LRC 是两种格式，交替出现时不能跨格式配对译文。
      lastLrcEntry = null;
      const lineStart = Number.parseInt(krcMatch[1], 10);
      const lineDuration = Number.parseInt(krcMatch[2], 10);
      const lineContent = krcMatch[3] ?? '';
      const characters: LyricCharacter[] = [];
      const matches = Array.from(lineContent.matchAll(charRegex));
      // KRC 行没有逐字标签时，字符时间轴由 buildFallbackCharacters 按字数均分估算。
      let charactersEstimated = false;

      if (matches.length > 0) {
        for (const match of matches) {
          const text = match[3] ?? '';
          const duration = Number.parseInt(match[2] ?? '0', 10);
          const startTime = lineStart + Number.parseInt(match[1] ?? '0', 10);
          // 确保 duration 至少为 1ms，防止 endTime === startTime 导致逐字显示失效
          const safeDuration = Math.max(duration, 1);
          characters.push({
            text,
            startTime,
            endTime: startTime + safeDuration,
            highlighted: false,
          });
        }
      } else {
        const text = lineContent.replace(/<.*?>/g, '').trim();
        if (text) {
          charactersEstimated = true;
          characters.push(...buildFallbackCharacters(text, lineStart, lineDuration));
        }
      }

      if (characters.length > 0) {
        parsedLines.push({
          time: characters[0].startTime / 1000,
          text: characters.map((c) => c.text).join(''),
          characters,
          ...(charactersEstimated ? { charactersEstimated: true } : {}),
        });
      }
      continue;
    }

    const lrc = readLrcLine(sourceLine);
    if (lrc) {
      const startTime = lrc.times[0];
      const body = lrc.body;
      const compacted = lyricBodyText(body);

      // 只有时间戳、没有正文（包括只剩行内时间戳）的行与空行等价。检测循环
      // 已按空行处理，解析不能把它当正文建行，否则下一句原词会被当成译文吞掉。
      if (!compacted) {
        lastLrcEntry = null;
        continue;
      }

      // 双行同时间戳：与上一条 LRC 构成「原词 + 译文」时，认作上一条的译文。
      if (
        usePairedTimestamps &&
        lastLrcEntry &&
        compacted &&
        isPairedFollowUp(
          { times: lastLrcEntry.times, text: compactLyricText(lastLrcEntry.line.text) },
          { times: lrc.times, text: compacted },
        )
      ) {
        lastLrcEntry.line.translated = body.replace(ENHANCED_LRC_TAG, '').trim();
        lastLrcEntry = null;
        continue;
      }

      // 增强模式带行内逐字时间戳，按逐字解析；否则整行作为一个字符
      const enhancedCharacters = buildEnhancedLrcCharacters(body, startTime);
      if (enhancedCharacters.length > 0) {
        const entry: LyricLine = {
          time: enhancedCharacters[0].startTime / 1000,
          text: enhancedCharacters.map((c) => c.text).join(''),
          characters: enhancedCharacters,
        };
        parsedLines.push(entry);
        lrcTimes.set(entry, lrc.times);
        lastLrcEntry = { times: lrc.times, line: entry };
        continue;
      }

      const text = body.trim();
      if (text) {
        const entry: LyricLine = {
          time: startTime / 1000,
          text,
          // 整行当作一个字、固定 3 秒，同样是估算而非逐字数据。
          charactersEstimated: true,
          characters: [
            {
              text,
              startTime,
              endTime: startTime + 3000,
              highlighted: false,
            },
          ],
        };
        parsedLines.push(entry);
        lrcTimes.set(entry, lrc.times);
        lastLrcEntry = { times: lrc.times, line: entry };
      }
    } else {
      lastLrcEntry = null;
    }
  }

  let hasTranslation = false;
  let hasRomanization = false;
  const lines = parsedLines.flatMap((line, index) => {
    let translated = '';
    let romanized = '';

    const translationLine = translationLyrics?.[index];
    if (Array.isArray(translationLine) && translationLine.length > 0) {
      translated = String(translationLine[0] ?? '').trim();
    } else if (line.translated) {
      // 双行同时间戳解析出的译文；[language:] 块优先，两者通常不会同时存在。
      translated = line.translated;
    }

    const romanizationLine = romanizationLyrics?.[index];
    if (Array.isArray(romanizationLine) && romanizationLine.length > 0) {
      romanized = romanizationLine.join('').trim();
    }

    if (translated) hasTranslation = true;
    if (romanized) hasRomanization = true;

    const origLineStart = line.characters[0]?.startTime ?? 0;
    const origLineEnd = line.characters[line.characters.length - 1]?.endTime ?? origLineStart;

    stripEmbeddedSecondaryText(line.characters, translated);
    stripEmbeddedSecondaryText(line.characters, romanized);

    if (line.characters.length > 0) {
      line.text = line.characters
        .map((c) => c.text)
        .join('')
        .trim();
    }

    let romanizedCharacters: LyricCharacter[] | undefined;
    if (romanized && Array.isArray(romanizationLine) && romanizationLine.length > 0) {
      const chars = line.characters;
      if (romanizationLine.length === chars.length) {
        romanizedCharacters = romanizationLine.map((text: unknown, i: number) => ({
          text: String(text ?? ''),
          startTime: chars[i]?.startTime ?? 0,
          endTime: chars[i]?.endTime ?? 0,
          highlighted: false,
        }));
      } else {
        const lineStart = chars[0]?.startTime ?? 0;
        const lineEnd = chars[chars.length - 1]?.endTime ?? lineStart;
        const totalDuration = lineEnd - lineStart;
        const totalLen = romanizationLine.reduce(
          (sum: number, t: unknown) => sum + String(t ?? '').length,
          0,
        );
        let offset = 0;
        romanizedCharacters = romanizationLine.map((text: unknown) => {
          const t = String(text ?? '');
          const ratio = totalLen > 0 ? t.length / totalLen : 0;
          const start = lineStart + Math.round(offset * totalDuration);
          offset += ratio;
          const end = lineStart + Math.round(offset * totalDuration);
          // 确保每个字符至少有 1ms 的持续时间，防止逐字显示失效
          return {
            text: t,
            startTime: start,
            endTime: Math.max(end, start + 1),
            highlighted: false,
          };
        });
      }
    }

    let translatedCharacters: LyricCharacter[] | undefined;
    if (translated) {
      const totalDuration = Math.max(origLineEnd - origLineStart, translated.length * 120);
      const chars = translated.split('');
      const totalLen = chars.length;
      translatedCharacters = chars.map((char, i) => {
        const charStart = origLineStart + Math.round((i / totalLen) * totalDuration);
        const charEnd = origLineStart + Math.round(((i + 1) / totalLen) * totalDuration);
        // 确保每个字符至少有 1ms 的持续时间，防止逐字显示失效
        return {
          text: char,
          startTime: charStart,
          endTime: Math.max(charEnd, charStart + 1),
          highlighted: false,
        };
      });
    }

    const romanTokens = resolveRomanTokens({ romanizedCharacters, romanized });

    const times = lrcTimes.get(line) ?? [line.time * 1000];
    return times.map((time) => {
      const offset = time - times[0];
      const shift = (characters: LyricCharacter[]) =>
        offset === 0
          ? characters
          : characters.map((char) => ({
              ...char,
              startTime: char.startTime + offset,
              endTime: char.endTime + offset,
            }));
      const characters = shift(line.characters);
      return {
        time: (Math.round(line.time * 1000) + offset) / 1000,
        text: line.text,
        characters,
        charactersEstimated: line.charactersEstimated,
        translated: translated || undefined,
        romanized: romanized || undefined,
        romanizedCharacters: romanizedCharacters && shift(romanizedCharacters),
        translatedCharacters: translatedCharacters && shift(translatedCharacters),
        rubyUnits: buildRubyUnits(characters, romanTokens.tokens, romanTokens.joiner),
      };
    });
  });
  lines.sort((a, b) => a.time - b.time);

  return {
    lines,
    rawLyric: content,
    hasTranslation,
    hasRomanization,
    tips: lines.length > 0 ? '歌词已加载' : '暂无歌词',
  };
};

// 歌词过滤默认正则表达式
export const DEFAULT_LYRIC_FILTER_PATTERN =
  '^(作词|作曲|编曲|制作人|录音|混音|母带|出品|发行|企划|监制|和声|吉他|贝斯|鼓|键盘|弦乐|词|曲|编|唱片|OP|SP|原唱|翻唱|许可|音乐人|纯音乐|宣推|协作推广|策划|统筹|营销|推广|制作|配唱|和音|弦乐编写|人声录音|人声编辑)[：:]|^(Lyrics|Composed|Produced|Written|Arranged|Mixed|Mastered|Recorded|Performed) by[：:]|^[『「【].*[』」】]$|未经著作权人许可|不得翻唱|翻录或使用|听歌就在';

// 已编译歌词过滤正则缓存：buildFilteredLyricEntries/resolveVisibleLyricIndex 会对每行调用本函数，
// 同一 pattern 反复 new RegExp 是行切换热路径上的重复编译；编译失败的 pattern 也缓存，避免每行抛异常。
const lyricFilterRegexCache = new Map<string, RegExp | null>();
const LYRIC_FILTER_REGEX_CACHE_LIMIT = 16;

/**
 * 测试歌词行是否应被过滤
 * @param text 歌词文本
 * @param enabled 是否启用过滤
 * @param pattern 用户自定义正则表达式（为空时使用默认）
 */
export function testLyricFilter(text: string, enabled: boolean, pattern: string): boolean {
  if (!enabled || !text) return false;
  const effectivePattern = pattern.trim() || DEFAULT_LYRIC_FILTER_PATTERN;
  let regex = lyricFilterRegexCache.get(effectivePattern);
  if (regex === undefined) {
    try {
      regex = new RegExp(effectivePattern);
    } catch {
      regex = null;
    }
    if (lyricFilterRegexCache.size >= LYRIC_FILTER_REGEX_CACHE_LIMIT) {
      lyricFilterRegexCache.clear();
    }
    lyricFilterRegexCache.set(effectivePattern, regex);
  }
  return regex ? regex.test(text) : false;
}

// 同一歌曲及匹配信息的在途请求去重：避免 playTrack 与歌词页 watch 各自触发，
// 导致对同一首歌并发多次 searchLyric/getLyric，挤占本地服务器、拖慢音频首包。
type LyricFetchOptions = LyricMatchOptions & {
  preserveCurrent?: boolean;
  force?: boolean;
  track?: Song;
  isCurrent?: () => boolean;
};
let inflightLyricRequest: {
  key: string;
  serial: number;
  update: (options: LyricFetchOptions) => void;
} | null = null;
let inflightManualRequest: { hash: string; serial: number } | null = null;
// 当前 fetchLyrics 的插件请求中止源：请求被取代（切歌、清空、手动选择或新的获取）时中止，
// 让恢复已选插件版本与自动匹配两条路径的插件 request.signal 真正被中止
let lyricFetchAbort: AbortController | null = null;
const abortLyricFetch = () => {
  lyricFetchAbort?.abort();
  lyricFetchAbort = null;
};
const inflightCandidateDetailMap = new Map<string, Promise<CandidateLyricDetail | null>>();
const lyricResultCache = new Map<string, CachedLyricResult>();
const LYRIC_RESULT_CACHE_LIMIT = 32;

const getLyricResultCacheKey = (
  hash: string,
  candidate?: LyricSearchCandidate | null,
  keywords = '',
) => `${hash}:${candidate ? getLyricCandidateKey(candidate) : `auto:${keywords}`}`;

const rememberLyricResult = (key: string, value: CachedLyricResult) => {
  if (!key) return;
  if (lyricResultCache.has(key)) lyricResultCache.delete(key);
  lyricResultCache.set(key, value);
  while (lyricResultCache.size > LYRIC_RESULT_CACHE_LIMIT) {
    const oldestKey = lyricResultCache.keys().next().value;
    if (!oldestKey) break;
    lyricResultCache.delete(oldestKey);
  }
};

// 候选歌词缓存:每条是完整解析结果(数十行歌词对象),规模可观。放在模块级
// 而非 $state,避免被 Pinia $subscribe / deep watch 每次行切换都全量遍历
// (行切换卡顿根因,见 docs/2026-11-01-folia-line-switch-jank-rca.md)。
// UI 不直接绑定这两个缓存,均经 resolveCandidateDetail / previewCandidate 读取。
const CANDIDATE_CACHE_LIMIT = 128;
const candidateDetailStoreMap = new Map<string, LyricDetailResponse | null>();
const candidatePreviewStoreMap = new Map<string, ParsedLyricPreview | null>();

// 两个缓存按同 key 成对写入(见 resolveCandidateDetail),故成对淘汰最老条目。
const rememberCandidateCache = (
  key: string,
  detail: LyricDetailResponse | null,
  preview: ParsedLyricPreview | null,
) => {
  if (!key) return;
  if (candidateDetailStoreMap.has(key)) {
    candidateDetailStoreMap.delete(key);
    candidatePreviewStoreMap.delete(key);
  }
  candidateDetailStoreMap.set(key, detail);
  candidatePreviewStoreMap.set(key, preview);
  while (candidateDetailStoreMap.size > CANDIDATE_CACHE_LIMIT) {
    const oldestKey = candidateDetailStoreMap.keys().next().value;
    if (!oldestKey) break;
    candidateDetailStoreMap.delete(oldestKey);
    candidatePreviewStoreMap.delete(oldestKey);
  }
};

const shouldPreferPluginLyric = (track?: Song): boolean => {
  const source = String(track?.source ?? '')
    .trim()
    .toLowerCase();
  return Boolean(source && source !== 'cloud');
};

export const PLUGIN_LYRIC_SELECTION_UNAVAILABLE_TIPS =
  '已选插件歌词暂不可用，请重新选择或使用智能推荐';

// 插件候选歌词的预览缓存：仅在「选择歌词」打开期间有效，关闭时整体清空。
// 键同时包含歌曲 hash，避免不同歌曲下同名版本 ID 互相串用。
const pluginOfferDetailMap = new Map<string, CandidateLyricDetail>();
const inflightPluginOfferMap = new Map<string, Promise<CandidateLyricDetail | null>>();
const inflightPluginOfferTokens = new Map<string, object>();
const pluginOfferCacheKey = (hash: string, offer: PluginLyricOfferRef) =>
  `${hash}|${getPluginLyricOfferKey(offer)}`;

const toPluginLyricSelection = (
  offer: PluginLyricOfferRef & { title?: string; source?: string },
): PluginLyricSelection => ({
  pluginId: offer.pluginId,
  providerId: offer.providerId,
  candidateId: offer.candidateId,
  ...(offer.title ? { title: offer.title } : {}),
  ...(offer.source ? { source: offer.source } : {}),
});

const isAbortLike = (error: unknown) =>
  Boolean(error && typeof error === 'object' && Reflect.get(error, 'name') === 'AbortError');

export const useLyricStore = defineStore('lyric', {
  state: () => ({
    lines: [] as LyricLine[],
    displayLines: [] as LyricLine[],
    currentIndex: -1,
    rawLyric: '',
    loadedHash: '',
    tips: '暂无歌词',
    isLoading: false,
    // 歌词同步警告（实际播放时长与歌词时长差异过大时显示）
    lyricSyncWarning: false,
    // 用户意图：是否想看翻译/音译（持久化，切歌不重置）
    wantTranslation: false,
    wantRomanization: false,
    // 音译是否用"逐字标注在原词上方"的注音模式渲染（默认关闭，关闭时音译作为独立副行显示）
    showRomanizationAsRuby: false,
    textConversionMode: 'none' as LyricTextConversionMode,
    // 当前歌曲数据可用性（每首歌重新检测）
    hasTranslation: false,
    hasRomanization: false,
    fontScale: 1,
    fontWeightIndex: 8,
    playedColor: '',
    unplayedColor: '',
    requestSerial: 0,
    detailResolved: false,
    sourceDialogOpen: false,
    candidateHash: '',
    candidateMatchKey: '',
    candidateRequestSerial: 0,
    candidates: [] as LyricSearchCandidate[],
    // 候选缓存写入计数:缓存本体在模块级(非响应式),组件用本标量建立更新依赖
    candidateCacheRevision: 0,
    autoCandidateKey: '',
    currentCandidateKey: '',
    manualLyricMap: {} as Record<string, ManualLyricSelection>,
    embeddedLyricSelectionMap: {} as Record<string, boolean>,
    // 用户应用的插件歌词版本（按歌曲 hash 记住，恢复智能推荐即解除）
    pluginLyricSelectionMap: {} as Record<string, PluginLyricSelection>,
    // 插件候选预览缓存写入计数：缓存本体在模块级(非响应式)
    pluginOfferCacheRevision: 0,
    // 每首歌的歌词时间偏移（毫秒），key 为歌曲 hash/id
    timeOffsetMap: {} as Record<string, number>,
    // 所有歌曲共用的时间校准；与单曲微调叠加，切歌和重置单曲时保留。
    globalTimeOffsetMs: 0,
    displayConversionSerial: 0,
    displayRevision: 0,
  }),
  getters: {
    manualCandidateForCurrentHash: (state): ManualLyricSelection | null => {
      if (!state.loadedHash) return null;
      return state.manualLyricMap[state.loadedHash] ?? null;
    },
    currentTrackTimeOffset: (state): number => {
      if (!state.loadedHash) return 0;
      return normalizeLyricOffsetMs(state.timeOffsetMap[state.loadedHash]);
    },
    // 各歌词视图、快照和行索引共用的有效偏移，只叠加一次。
    currentTimeOffset(): number {
      return normalizeGlobalLyricOffsetMs(this.globalTimeOffsetMs) + this.currentTrackTimeOffset;
    },
    effectivePlayedColor: (state) =>
      resolveLyricColor(
        state.playedColor,
        currentLyricPageIsDark() ? DEFAULT_LYRIC_PLAYED_COLOR : DEFAULT_LYRIC_PLAYED_COLOR_LIGHT,
      ),
    effectiveUnplayedColor: (state) =>
      resolveLyricColor(
        state.unplayedColor,
        currentLyricPageIsDark()
          ? DEFAULT_LYRIC_UNPLAYED_COLOR
          : DEFAULT_LYRIC_UNPLAYED_COLOR_LIGHT,
      ),
    // 兼容旧代码
    secondaryEnabled: (state) => state.wantTranslation || state.wantRomanization,
    canShowSecondary: (state) => state.hasTranslation || state.hasRomanization,
    // 实际显示模式：由用户意图 + 数据可用性自动推导
    lyricsMode: (state): LyricsMode => {
      const canTrans = state.wantTranslation && state.hasTranslation;
      const canRoman = state.wantRomanization && state.hasRomanization;
      if (canTrans && canRoman) return 'both';
      if (canTrans) return 'translation';
      if (canRoman) return 'romanization';
      return 'none';
    },
    currentDisplayLabel(): string {
      const mode = this.lyricsMode;
      if (mode === 'both') return '译+音';
      if (mode === 'translation') return '翻译';
      if (mode === 'romanization') return '音译';
      if (this.wantTranslation || this.wantRomanization) return '原词';
      return '原词';
    },
    showTranslation(): boolean {
      return this.lyricsMode === 'translation' || this.lyricsMode === 'both';
    },
    showRomanization(): boolean {
      return this.lyricsMode === 'romanization' || this.lyricsMode === 'both';
    },
    currentLine: (state) =>
      state.currentIndex >= 0 ? (state.lines[state.currentIndex] ?? null) : null,
    activeSecondaryText(): string {
      const line = this.currentIndex >= 0 ? (this.displayLines[this.currentIndex] ?? null) : null;
      if (!line || this.lyricsMode === 'none') return '';
      return getSecondaryText(line, this.lyricsMode);
    },
    lineSecondaryText() {
      return (line: LyricLine | null | undefined): string => {
        if (!line || this.lyricsMode === 'none') return '';
        return getSecondaryText(line, this.lyricsMode);
      };
    },
    fontWeightValue: (state) => {
      const weights = [100, 200, 300, 400, 500, 600, 700, 800, 900] as const;
      return weights[clamp(state.fontWeightIndex, 0, 8)] ?? 900;
    },
    copyableText(): string {
      const mode = this.lyricsMode;
      return this.displayLines
        .map((line: LyricLine) => {
          const primary = line.text.trim();
          if (mode === 'none') return primary;
          if (mode === 'both') {
            const translated = line.translated?.trim() ?? '';
            const romanized = line.romanized?.trim() ?? '';
            const parts = [primary, translated, romanized].filter(Boolean);
            return parts.join('\n');
          }
          const secondary = getSecondaryText(line, mode);
          return secondary ? `${primary}\n${secondary}` : primary;
        })
        .filter(Boolean)
        .join('\n');
    },
  },
  actions: {
    resetLyricsState(payload?: { hash?: string; tips?: string }) {
      this.displayConversionSerial += 1;
      this.lines = [];
      this.displayLines = [];
      this.currentIndex = -1;
      this.rawLyric = '';
      this.loadedHash = payload?.hash ?? '';
      this.tips = payload?.tips ?? '暂无歌词';
      this.isLoading = false;
      this.lyricSyncWarning = false;
      // 不重置 lyricsMode 和 secondaryEnabled，保留用户的翻译偏好
      this.hasTranslation = false;
      this.hasRomanization = false;
      this.detailResolved = false;
      this.currentCandidateKey = '';
    },
    clear(hash = '', tips = '暂无歌词') {
      this.requestSerial += 1;
      abortLyricFetch();
      this.resetLyricsState({ hash, tips });
    },
    beginLoading(hash = '') {
      this.resetLyricsState({ hash, tips: '歌词加载中...' });
      this.isLoading = true;
    },
    updateFontScale(scale: number) {
      this.fontScale = clamp(Number(scale) || 1, 0.7, 1.4);
    },
    updateFontWeight(index: number) {
      this.fontWeightIndex = clamp(Math.round(index), 0, 8);
    },
    // 调整全局校准（毫秒），不会覆盖任何单曲微调。
    setGlobalTimeOffset(value: number) {
      this.globalTimeOffsetMs = normalizeGlobalLyricOffsetMs(value);
    },
    setTextConversionMode(value: unknown) {
      const next = normalizeLyricTextConversionMode(value);
      if (this.textConversionMode === next) return;
      this.textConversionMode = next;
      void this.refreshDisplayLines();
    },
    async refreshDisplayLines() {
      const serial = (this.displayConversionSerial += 1);
      const sourceLines = this.lines;
      const mode = normalizeLyricTextConversionMode(this.textConversionMode);
      this.textConversionMode = mode;

      if (mode === 'none') {
        this.displayLines = sourceLines;
        this.displayRevision += 1;
        return;
      }

      const converted = await convertLyricLinesForDisplay(sourceLines, mode);
      if (serial !== this.displayConversionSerial || sourceLines !== this.lines) return;
      this.displayLines = converted;
      this.displayRevision += 1;
    },
    // 调整当前歌曲的歌词时间偏移（毫秒）
    adjustTimeOffset(deltaMs: number): number {
      if (!this.loadedHash) return 0;
      const current = this.currentTrackTimeOffset;
      if (!Number.isFinite(deltaMs)) return current;
      const next = normalizeLyricOffsetMs(current + deltaMs);
      setPersistedLyricMapEntry(this.timeOffsetMap, this.loadedHash, next);
      return next;
    },
    // 重置当前歌曲的歌词时间偏移
    resetTimeOffset() {
      if (!this.loadedHash) return;
      delete this.timeOffsetMap[this.loadedHash];
    },
    findIndexAtTimeMs(currentTimeMs: number): number {
      if (this.lines.length === 0) return -1;

      let nextIndex = -1;
      let low = 0;
      let high = this.lines.length - 1;

      // 找到最后一个 startTime <= currentTimeMs 的行。播放中这是高频路径，用二分避免逐帧线性扫描。
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const line = this.lines[mid];
        const start = line.characters[0]?.startTime ?? Math.round(line.time * 1000);
        if (currentTimeMs >= start) {
          nextIndex = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }

      return nextIndex;
    },
    setLyric(content: string, hash = '') {
      this.parseLyricContent({ decodeContent: content }, hash, { detailResolved: false });
    },
    useEmbeddedLyric(hash: string, content?: string): boolean {
      const lyric = content?.trim();
      if (!lyric) return false;
      this.requestSerial += 1;
      abortLyricFetch();
      if (
        this.loadedHash === hash &&
        this.currentCandidateKey === 'embedded' &&
        this.rawLyric === lyric
      ) {
        this.isLoading = false;
        this.tips = this.lines.length ? '使用内嵌歌词' : '使用内嵌文本歌词';
        return true;
      }
      this.parseLyricContent({ decodeContent: lyric }, hash, {
        detailResolved: false,
        pairDuplicateTimestamps: true,
      });
      this.currentCandidateKey = 'embedded';
      this.tips = this.lines.length ? '使用内嵌歌词' : '使用内嵌文本歌词';
      return true;
    },
    previewEmbeddedLyric(content: string): ParsedLyricPreview {
      return parseLyricDetailPayload({ decodeContent: content }, { pairDuplicateTimestamps: true });
    },
    applyEmbeddedLyric(hash: string, content: string): boolean {
      const normalizedHash = hash.trim();
      if (!normalizedHash || !this.useEmbeddedLyric(normalizedHash, content)) return false;
      delete this.manualLyricMap[normalizedHash];
      delete this.pluginLyricSelectionMap[normalizedHash];
      setPersistedLyricMapEntry(this.embeddedLyricSelectionMap, normalizedHash, true);
      return true;
    },
    // 插件回调使用的曲目上下文；所有调用路径（选择歌词、恢复已选版本、自动匹配）共用，
    // preserveCurrent 未指定时统一为 false，与 fetchLyrics 的保留判定一致
    buildPluginLyricContext(
      hash: string,
      options?: { track?: Song; duration?: number; force?: boolean; preserveCurrent?: boolean },
    ): PluginLyricResolveContext {
      return {
        hash: String(hash ?? '').trim(),
        track: options?.track,
        duration: Math.max(0, Number(options?.duration) || 0),
        force: Boolean(options?.force),
        preserveCurrent: Boolean(options?.preserveCurrent),
      };
    },
    // 打开「选择歌词」时向插件提供方请求版本列表；signal 中止后结果丢弃
    async listPluginLyricOffers(
      context: PluginLyricResolveContext,
      signal?: AbortSignal,
    ): Promise<PluginLyricOffer[]> {
      return listPluginLyricCandidates(context, signal);
    },
    hasPluginLyricProviders(): boolean {
      return hasPluginLyricCandidateProviders();
    },
    // 提供方注册或注销时回调，供「选择歌词」重新拉取版本列表
    subscribePluginLyricProviders(listener: () => void): () => void {
      return onPluginLyricCandidateProvidersChanged(listener);
    },
    pluginLyricOfferKey(offer: PluginLyricOfferRef): string {
      return getPluginLyricOfferKey(offer);
    },
    getPluginOfferPreview(hash: string, offer: PluginLyricOfferRef): ParsedLyricPreview | null {
      return pluginOfferDetailMap.get(pluginOfferCacheKey(hash, offer))?.parsed ?? null;
    },
    // 关闭「选择歌词」时释放插件候选预览，下次打开会重新读取
    clearPluginOfferCache() {
      pluginOfferDetailMap.clear();
      inflightPluginOfferMap.clear();
      inflightPluginOfferTokens.clear();
      this.pluginOfferCacheRevision += 1;
    },
    async resolvePluginOfferDetail(
      context: PluginLyricResolveContext,
      offer: PluginLyricOfferRef & { title?: string },
      signal?: AbortSignal,
    ): Promise<CandidateLyricDetail | null> {
      const key = pluginOfferCacheKey(context.hash, offer);
      const cached = pluginOfferDetailMap.get(key);
      if (cached) return cached;
      // 应用与预览竞争时复用同一次读取，避免插件把同一份文件读两遍
      const pending = inflightPluginOfferMap.get(key);
      if (pending) return pending;

      // 用令牌标识本次读取：关闭弹窗清空缓存后，迟到的结果不会再写回
      const token = {};
      const request = (async () => {
        try {
          const result = await loadPluginLyricCandidate(context, offer, signal);
          if (!result) return null;
          const detail = { decodeContent: result.decodeContent };
          const resolved = { detail, parsed: parseLyricDetailPayload(detail) };
          if (inflightPluginOfferTokens.get(key) === token) {
            pluginOfferDetailMap.set(key, resolved);
            this.pluginOfferCacheRevision += 1;
          }
          return resolved;
        } catch (error) {
          if (isAbortLike(error)) return null;
          throw error;
        } finally {
          if (inflightPluginOfferTokens.get(key) === token) {
            inflightPluginOfferTokens.delete(key);
            inflightPluginOfferMap.delete(key);
          }
        }
      })();
      inflightPluginOfferTokens.set(key, token);
      inflightPluginOfferMap.set(key, request);
      return request;
    },
    async previewPluginLyricOffer(
      context: PluginLyricResolveContext,
      offer: PluginLyricOfferRef & { title?: string },
      signal?: AbortSignal,
    ): Promise<ParsedLyricPreview | null> {
      return (await this.resolvePluginOfferDetail(context, offer, signal))?.parsed ?? null;
    },
    async applyPluginLyricOffer(
      context: PluginLyricResolveContext,
      offer: PluginLyricOfferRef & { title?: string; source?: string },
      signal?: AbortSignal,
    ): Promise<boolean> {
      const normalizedHash = context.hash;
      if (!normalizedHash) return false;

      const serial = ++this.requestSerial;
      abortLyricFetch();
      const request = { hash: normalizedHash, serial };
      inflightManualRequest = request;
      try {
        const resolved = await this.resolvePluginOfferDetail(context, offer, signal);
        if (!resolved || serial !== this.requestSerial) return false;

        this.parseLyricContent(resolved.detail, normalizedHash, { detailResolved: true });
        this.currentCandidateKey = getPluginLyricOfferKey(offer);
        delete this.manualLyricMap[normalizedHash];
        delete this.embeddedLyricSelectionMap[normalizedHash];
        setPersistedLyricMapEntry(
          this.pluginLyricSelectionMap,
          normalizedHash,
          toPluginLyricSelection(offer),
        );
        return true;
      } finally {
        if (inflightManualRequest === request) inflightManualRequest = null;
      }
    },
    parseLyricContent(
      payload: LyricDetailResponse,
      hash = '',
      options?: { detailResolved?: boolean; pairDuplicateTimestamps?: boolean },
    ) {
      this.resetLyricsState({ hash, tips: '暂无歌词' });
      const parsed = parseLyricDetailPayload(payload, {
        pairDuplicateTimestamps: options?.pairDuplicateTimestamps,
      });
      this.lines = parsed.lines;
      void this.refreshDisplayLines();
      this.rawLyric = parsed.rawLyric;
      this.loadedHash = hash;
      this.detailResolved = Boolean(options?.detailResolved);
      this.isLoading = false;
      this.hasTranslation = parsed.hasTranslation;
      this.hasRomanization = parsed.hasRomanization;
      this.tips = parsed.tips;
    },
    // 默认歌词解析（man=no）：仅返回最佳匹配候选，不触碰弹窗候选列表状态
    async resolveDefaultLyricTarget(
      hash: string,
      options?: LyricMatchOptions & { isCurrent?: () => boolean },
    ): Promise<LyricSearchCandidate | null> {
      const normalizedHash = String(hash ?? '').trim();
      if (!normalizedHash) return null;

      const { candidates } = await searchAutomaticLyricCandidates(
        normalizedHash,
        options ?? {},
        'no',
        options?.isCurrent,
      );
      return pickDefaultCandidate(candidates);
    },
    // 手动关键词搜索不覆盖 hash 匹配缓存或智能推荐；只有应用后才为当前歌曲保存选择。
    async searchLyricCandidates(query: { title: string; artist: string; duration?: number }) {
      const keywords = lyricSearchKeywords(query.title, query.artist);
      if (!keywords) return [] as LyricSearchCandidate[];
      return sortCandidates(
        usableSearchCandidates(
          await searchLyric({ keywords, duration: query.duration, man: 'yes' }),
        ),
      );
    },
    async fetchLyricCandidates(
      hash: string,
      options?: LyricMatchOptions & {
        force?: boolean;
        hydratePreviews?: boolean;
      },
    ) {
      const normalizedHash = String(hash ?? '').trim();
      if (!normalizedHash) return [] as LyricSearchCandidate[];
      const serial = ++this.candidateRequestSerial;
      const matchKey = getLyricResultCacheKey(
        normalizedHash,
        null,
        JSON.stringify([
          options?.title,
          options?.artist,
          options?.embeddedTitle,
          options?.embeddedArtist,
        ]),
      );
      if (
        !options?.force &&
        this.candidateHash === normalizedHash &&
        this.candidateMatchKey === matchKey &&
        this.candidates.length > 0
      ) {
        if (options?.hydratePreviews) await this.hydrateCandidatePreviews(this.candidates);
        return this.candidates;
      }

      const { candidates, query } = await searchAutomaticLyricCandidates(
        normalizedHash,
        options ?? {},
        'yes',
        () => serial === this.candidateRequestSerial,
      );
      if (serial !== this.candidateRequestSerial) return candidates;

      // 智能推荐标记“默认歌词”：再取一次 man=no 的最佳匹配，按候选 id 在列表中定位。
      // accesskey 跨请求可能变化，故只能用 id 匹配；匹配不到时回退为列表首条。
      // 沿用实际命中的查询，关键词回退后无需再发一次已失败的 hash 查询。
      const defaultTarget = candidates.length
        ? pickDefaultCandidate(usableSearchCandidates(await searchLyric({ ...query, man: 'no' })))
        : null;
      const defaultId = defaultTarget?.id != null ? String(defaultTarget.id) : '';
      const autoCandidate =
        (defaultId
          ? candidates.find((candidate) => String(candidate.id ?? '') === defaultId)
          : null) ?? pickDefaultCandidate(candidates);

      // 智能推荐（默认歌词）排到列表首位，其余保持原始顺序
      const orderedCandidates =
        autoCandidate && candidates[0] !== autoCandidate
          ? [autoCandidate, ...candidates.filter((candidate) => candidate !== autoCandidate)]
          : candidates;

      if (serial !== this.candidateRequestSerial) return orderedCandidates;
      this.candidateHash = normalizedHash;
      this.candidateMatchKey = matchKey;
      this.candidates = orderedCandidates;
      candidateDetailStoreMap.clear();
      candidatePreviewStoreMap.clear();
      this.autoCandidateKey = autoCandidate ? getLyricCandidateKey(autoCandidate) : '';
      if (options?.hydratePreviews) await this.hydrateCandidatePreviews(candidates);
      return orderedCandidates;
    },
    async resolveCandidateDetail(
      candidate: LyricSearchCandidate,
    ): Promise<CandidateLyricDetail | null> {
      if (!isUsableCandidate(candidate)) return null;
      const key = getLyricCandidateKey(candidate);
      if (candidateDetailStoreMap.has(key)) {
        const detail = candidateDetailStoreMap.get(key);
        const parsed = candidatePreviewStoreMap.get(key);
        return detail && parsed ? { detail, parsed } : null;
      }

      const pending = inflightCandidateDetailMap.get(key);
      if (pending) return pending;

      const request = (async () => {
        try {
          const lyricData = normalizeDetailPayload(
            await getLyric(String(candidate.id), String(candidate.accesskey)),
          );
          // 空响应可能是上游瞬时异常，不写入永久缓存：否则一次失败会让该候选
          // 整个会话内始终命中 null，无法重试。并发去重由 inflightCandidateDetailMap 负责。
          if (!lyricData) return null;

          const parsed = parseLyricDetailPayload(lyricData);
          rememberCandidateCache(key, lyricData, parsed);
          this.candidateCacheRevision++;
          return { detail: lyricData, parsed };
        } finally {
          inflightCandidateDetailMap.delete(key);
        }
      })();

      inflightCandidateDetailMap.set(key, request);
      return request;
    },
    // 读取候选预览缓存:缓存本体非响应式,依赖方需另行跟踪 candidateCacheRevision
    getCandidatePreview(key: string): ParsedLyricPreview | null {
      return candidatePreviewStoreMap.get(key) ?? null;
    },
    async hydrateCandidatePreviews(candidates: LyricSearchCandidate[]) {
      const usableCandidates = candidates.filter(isUsableCandidate);
      if (usableCandidates.length === 0) return;

      await Promise.all(
        usableCandidates.map((candidate) =>
          // 失败结果不写缓存：网络抖动后再次打开候选列表应能重新请求。
          // 并发重复请求由 resolveCandidateDetail 内的 inflightCandidateDetailMap 合并。
          this.resolveCandidateDetail(candidate).catch((error) => {
            logger.warn('LyricStore', 'Resolve lyric candidate failed', error, {
              key: getLyricCandidateKey(candidate),
            });
            return null;
          }),
        ),
      );
    },
    async previewCandidate(candidate: LyricSearchCandidate): Promise<ParsedLyricPreview | null> {
      const resolved = await this.resolveCandidateDetail(candidate);
      return resolved?.parsed ?? null;
    },
    async applyCandidate(
      hash: string,
      candidate: LyricSearchCandidate,
      options?: { remember?: boolean },
    ): Promise<boolean> {
      const normalizedHash = String(hash ?? '').trim();
      if (!normalizedHash || !isUsableCandidate(candidate)) return false;

      const serial = ++this.requestSerial;
      abortLyricFetch();
      const request = { hash: normalizedHash, serial };
      inflightManualRequest = request;
      try {
        const resolved = await this.resolveCandidateDetail(candidate);
        if (!resolved || serial !== this.requestSerial) return false;

        this.parseLyricContent(resolved.detail, normalizedHash, { detailResolved: true });
        this.currentCandidateKey = getLyricCandidateKey(candidate);
        rememberLyricResult(getLyricResultCacheKey(normalizedHash, candidate), {
          detail: resolved.detail,
          currentCandidateKey: this.currentCandidateKey,
        });
        delete this.embeddedLyricSelectionMap[normalizedHash];
        delete this.pluginLyricSelectionMap[normalizedHash];
        if (options?.remember) {
          setPersistedLyricMapEntry(
            this.manualLyricMap,
            normalizedHash,
            compactCandidate(candidate),
          );
        }
        return true;
      } finally {
        if (inflightManualRequest === request) inflightManualRequest = null;
      }
    },
    async restoreAutoLyric(hash: string, options?: LyricMatchOptions & { track?: Song }) {
      const normalizedHash = String(hash ?? '').trim();
      if (!normalizedHash) return;
      delete this.manualLyricMap[normalizedHash];
      delete this.embeddedLyricSelectionMap[normalizedHash];
      delete this.pluginLyricSelectionMap[normalizedHash];
      this.currentCandidateKey = '';
      await this.fetchLyrics(normalizedHash, {
        ...options,
        force: true,
      });
    },
    updateCurrentIndex(currentTime: number, isLyricViewOpen = false) {
      if (this.lines.length === 0) {
        this.currentIndex = -1;
        return;
      }

      // 与所有歌词窗口保持一致：全局校准 + 单曲微调。
      const offsetMs = this.currentTimeOffset;
      const currentTimeMs = Math.round(currentTime * 1000) + offsetMs;
      const nextIndex = this.findIndexAtTimeMs(currentTimeMs);

      if (this.currentIndex !== nextIndex) {
        // 逐字高亮状态只在歌词页打开时更新，避免无意义的响应式开销
        if (isLyricViewOpen) {
          const previousLine = this.currentIndex >= 0 ? this.lines[this.currentIndex] : null;
          previousLine?.characters.forEach((char) => {
            if (char.highlighted) char.highlighted = false;
          });
        }
        this.currentIndex = nextIndex;
      }

      if (this.currentIndex < 0) return;
      // 逐字高亮只在歌词页打开时更新
      if (!isLyricViewOpen) return;
      const currentLine = this.lines[this.currentIndex];
      currentLine.characters.forEach((char) => {
        const shouldHighlight = currentTimeMs >= char.startTime;
        if (char.highlighted !== shouldHighlight) {
          char.highlighted = shouldHighlight;
        }
      });
    },
    async fetchLyrics(hash: string, options?: LyricFetchOptions) {
      if (options?.isCurrent && !options.isCurrent()) return;
      const normalizedHash = String(hash ?? '').trim();
      if (!normalizedHash) {
        this.clear('', '暂无歌词');
        return;
      }

      if (
        inflightManualRequest?.hash === normalizedHash &&
        inflightManualRequest.serial === this.requestSerial
      )
        return;
      const manualCandidate = this.manualLyricMap[normalizedHash];
      const pluginSelection = isUsableCandidate(manualCandidate)
        ? undefined
        : this.pluginLyricSelectionMap[normalizedHash];
      if (
        this.embeddedLyricSelectionMap[normalizedHash] &&
        !isUsableCandidate(manualCandidate) &&
        !pluginSelection &&
        this.useEmbeddedLyric(normalizedHash, options?.track?.embeddedMetadata?.lyric)
      )
        return;

      if (
        this.loadedHash === normalizedHash &&
        (this.lines.length > 0 || Boolean(this.rawLyric)) &&
        this.detailResolved &&
        this.currentCandidateKey !== 'embedded' &&
        !options?.force
      ) {
        return;
      }

      const cacheKey = pluginSelection
        ? `${normalizedHash}:${getPluginLyricOfferKey(pluginSelection)}`
        : getLyricResultCacheKey(
            normalizedHash,
            isUsableCandidate(manualCandidate) ? manualCandidate : null,
          );
      if (
        inflightLyricRequest?.key === cacheKey &&
        inflightLyricRequest.serial === this.requestSerial &&
        !options?.force
      ) {
        inflightLyricRequest.update(options ?? {});
        return;
      }

      const match: LyricMatchOptions = {};
      const updateOptions = (next: LyricFetchOptions) => {
        options = { ...options, ...next };
        const track = options.track;
        Object.assign(match, {
          duration: options.duration,
          albumAudioId: options.albumAudioId ?? track?.albumAudioId ?? track?.mixSongId,
          title: options.title ?? track?.name ?? track?.title,
          artist: options.artist ?? track?.artist,
          embeddedTitle: options.embeddedTitle ?? track?.embeddedMetadata?.title,
          embeddedArtist: options.embeddedArtist ?? track?.embeddedMetadata?.artist,
        });
      };
      updateOptions(options ?? {});
      const requestSerial = this.requestSerial + 1;
      this.requestSerial = requestSerial;
      // 新请求取代旧请求：先中止旧请求仍在等待的插件回调
      abortLyricFetch();
      const fetchAbort = new AbortController();
      lyricFetchAbort = fetchAbort;
      const ownsRequest = () =>
        requestSerial === this.requestSerial && (!options?.isCurrent || options.isCurrent());
      const request = { key: cacheKey, serial: requestSerial, update: updateOptions };
      inflightLyricRequest = request;
      const tryEmbeddedFallback = () =>
        ownsRequest() &&
        this.useEmbeddedLyric(normalizedHash, options?.track?.embeddedMetadata?.lyric);

      const shouldPreserveCurrentLyrics =
        Boolean(options?.preserveCurrent) &&
        this.loadedHash === normalizedHash &&
        (this.lines.length > 0 || Boolean(this.rawLyric));

      if (shouldPreserveCurrentLyrics) {
        this.isLoading = true;
        this.tips = '歌词加载中...';
      } else {
        this.beginLoading(normalizedHash);
      }

      try {
        // 用户记住的插件版本只向对应提供方读取，不回退到在线或其它插件，
        // 也不写结果缓存——插件歌词（如本地文件）可能随时更新。
        if (pluginSelection) {
          let pluginLyric: Awaited<ReturnType<typeof loadPluginLyricSelection>>;
          try {
            pluginLyric = await loadPluginLyricSelection(
              this.buildPluginLyricContext(normalizedHash, {
                track: options?.track,
                duration: options?.duration,
                force: options?.force,
                preserveCurrent: options?.preserveCurrent,
              }),
              pluginSelection,
              fetchAbort.signal,
            );
          } catch (error) {
            // 请求已被取代：插件读取已中止，结果无人等待
            if (isAbortLike(error)) return;
            throw error;
          }
          if (!ownsRequest()) return;
          if (!pluginLyric) {
            if (shouldPreserveCurrentLyrics) {
              this.isLoading = false;
              this.loadedHash = normalizedHash;
              this.tips = PLUGIN_LYRIC_SELECTION_UNAVAILABLE_TIPS;
              return;
            }
            this.clear(normalizedHash, PLUGIN_LYRIC_SELECTION_UNAVAILABLE_TIPS);
            return;
          }
          this.parseLyricContent({ decodeContent: pluginLyric.decodeContent }, normalizedHash, {
            detailResolved: true,
          });
          this.currentCandidateKey = getPluginLyricOfferKey(pluginSelection);
          return;
        }

        const cached = !options?.force ? lyricResultCache.get(cacheKey) : null;
        if (cached) {
          this.parseLyricContent(cached.detail, normalizedHash, { detailResolved: true });
          this.currentCandidateKey = cached.currentCandidateKey;
          return;
        }

        const canUsePluginLyric = !isUsableCandidate(manualCandidate);
        const preferPluginLyric =
          canUsePluginLyric && (Boolean(options?.force) || shouldPreferPluginLyric(options?.track));
        const tryResolvePluginLyric = async (): Promise<boolean> => {
          if (!canUsePluginLyric) return false;
          const pluginLyric = await resolvePluginLyric(
            this.buildPluginLyricContext(normalizedHash, {
              track: options?.track,
              duration: options?.duration,
              force: options?.force,
              preserveCurrent: options?.preserveCurrent,
            }),
            fetchAbort.signal,
          );
          if (!ownsRequest()) return true;
          if (!pluginLyric) return false;

          const detail = { decodeContent: pluginLyric.decodeContent };
          const pluginCandidateKey =
            pluginLyric.candidateKey ?? `plugin:${pluginLyric.pluginId}:${pluginLyric.resolverId}`;
          this.parseLyricContent(detail, normalizedHash, { detailResolved: true });
          this.currentCandidateKey = pluginCandidateKey;
          rememberLyricResult(cacheKey, {
            detail,
            currentCandidateKey: pluginCandidateKey,
          });
          return true;
        };

        if (preferPluginLyric && (await tryResolvePluginLyric())) {
          return;
        }

        const target = isUsableCandidate(manualCandidate)
          ? manualCandidate
          : await this.resolveDefaultLyricTarget(
              normalizedHash,
              Object.assign(match, {
                isCurrent: ownsRequest,
              }),
            );
        if (!ownsRequest()) return;

        if (!target?.id || !target.accesskey) {
          if (!preferPluginLyric && (await tryResolvePluginLyric())) {
            return;
          }
          if (shouldPreserveCurrentLyrics) {
            this.isLoading = false;
            this.loadedHash = normalizedHash;
            this.tips = '歌词已加载';
            return;
          }
          if (tryEmbeddedFallback()) return;
          this.clear(normalizedHash, '暂无歌词');
          return;
        }

        const resolved = await this.resolveCandidateDetail(target);
        if (!ownsRequest()) return;

        if (!resolved) {
          if (!preferPluginLyric && (await tryResolvePluginLyric())) {
            return;
          }
          if (shouldPreserveCurrentLyrics) {
            this.isLoading = false;
            this.loadedHash = normalizedHash;
            this.tips = '歌词已加载';
            return;
          }
          if (tryEmbeddedFallback()) return;
          this.clear(normalizedHash, '暂无歌词');
          return;
        }

        const currentCandidateKey = getLyricCandidateKey(target);
        this.parseLyricContent(resolved.detail, normalizedHash, { detailResolved: true });
        this.currentCandidateKey = currentCandidateKey;
        rememberLyricResult(cacheKey, {
          detail: resolved.detail,
          currentCandidateKey,
        });
      } catch (error) {
        if (!ownsRequest()) return;
        logger.error('LyricStore', 'Fetch lyrics failed', error, { hash: normalizedHash });
        if (shouldPreserveCurrentLyrics) {
          this.isLoading = false;
          this.loadedHash = normalizedHash;
          this.tips = '歌词已加载';
          return;
        }
        if (tryEmbeddedFallback()) return;
        this.clear(normalizedHash, '歌词加载失败');
      } finally {
        // 仅当当前在途标记仍属于本次请求时才清除，避免误清后续请求
        if (inflightLyricRequest === request) inflightLyricRequest = null;
        if (lyricFetchAbort === fetchAbort) lyricFetchAbort = null;
      }
    },
  },
  persist: {
    pick: [
      'wantTranslation',
      'wantRomanization',
      'showRomanizationAsRuby',
      'textConversionMode',
      'fontScale',
      'fontWeightIndex',
      'playedColor',
      'unplayedColor',
      'timeOffsetMap',
      'globalTimeOffsetMs',
      'manualLyricMap',
      'embeddedLyricSelectionMap',
      'pluginLyricSelectionMap',
    ],
  },
});
