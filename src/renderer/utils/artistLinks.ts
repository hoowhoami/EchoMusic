import type { SongArtist } from '@/models/song';

/** 歌手名之间的分隔符；与 Next 一致，只按明确的分隔符拆分文本歌手。 */
const ARTIST_SEPARATOR_PATTERN = /[,/，]/;

export const splitArtistNames = (text: string): string[] =>
  String(text ?? '')
    .split(ARTIST_SEPARATOR_PATTERN)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

/**
 * 构建可逐位跳转的歌手列表：优先使用结构化歌手，缺失时再拆分纯文本歌手。
 * 只有单个文本歌手时才把 fallbackId 交给它，多段文本无法判断 ID 归属。
 */
export const buildArtistLinks = (
  structured: SongArtist[] | undefined,
  fallbackText: string,
  fallbackId?: string | number | null,
): SongArtist[] => {
  if (structured && structured.length > 0) return structured;

  const names = splitArtistNames(fallbackText);
  if (names.length === 0) return [];
  if (names.length === 1) {
    const id = fallbackId === undefined || fallbackId === null ? '' : String(fallbackId).trim();
    return [id ? { id, name: names[0] } : { name: names[0] }];
  }
  return names.map((name) => ({ name }));
};

export interface ArtistLinkFitMetrics {
  /** 每个完整歌手名的测量宽度；名字永远不允许在中间拆开 */
  nameWidths: number[];
  /** 分隔符 "/" 的测量宽度 */
  separatorWidth: number;
  /** 分隔符两侧的单侧留白 */
  spacing: number;
  /** 可用于歌手名的总宽度 */
  availableWidth: number;
  /** "+N" 计数器的测量宽度，索引为隐藏数量 - 1 */
  counterWidths: number[];
  /** 省略号 "…" 的测量宽度 */
  ellipsisWidth: number;
  /** 第一位歌手首个字符的测量宽度 */
  firstCharWidth: number;
}

export interface ArtistLinkFit {
  visibleCount: number;
  hiddenCount: number;
  /** 第一位歌手实际分到的宽度，不足时用省略号截断 */
  firstWidth: number;
  /** "+N" 计数器宽度；0 表示即使有隐藏歌手也不显示计数器 */
  overflowWidth: number;
  naturalWidth: number;
  displayedWidth: number;
}

/**
 * 与 Next EchoTextPresentation::fitArtists 保持同一语义：
 * 完整歌手名优先；多歌手放不下时始终保留第一位歌手作为身份锚点，
 * 后续能完整放下的名字尽量展示，剩余折叠为 "+N"。
 * 第一位歌手连一个字都放不下时，宁可放弃计数器也要保住可读的名字。
 */
export const fitArtistLinks = (metrics: ArtistLinkFitMetrics): ArtistLinkFit => {
  const { nameWidths, separatorWidth, spacing, availableWidth, ellipsisWidth, firstCharWidth } =
    metrics;
  const count = nameWidths.length;
  const separator = separatorWidth + spacing * 2;
  const prefixes: number[] = [0];
  for (let index = 0; index < count; index += 1) {
    prefixes.push(prefixes[index] + (index > 0 ? separator : 0) + nameWidths[index]);
  }

  const naturalWidth = prefixes[count];
  const counterWidth = (hidden: number) => metrics.counterWidths[hidden - 1] ?? 0;
  const boundedWidth = Number.isFinite(availableWidth)
    ? Math.max(0, availableWidth)
    : Number.POSITIVE_INFINITY;

  let visibleCount = count;
  let overflowWidth = 0;
  let firstWidth = count > 0 ? Math.min(prefixes[1], Math.max(0, boundedWidth)) : 0;

  if (count > 1 && naturalWidth > boundedWidth) {
    visibleCount = 1;
    for (let candidate = count - 1; candidate >= 1; candidate -= 1) {
      const counter = counterWidth(count - candidate);
      if (prefixes[candidate] + spacing + counter <= boundedWidth) {
        visibleCount = candidate;
        break;
      }
    }

    overflowWidth = counterWidth(count - visibleCount);
    if (visibleCount === 1) {
      firstWidth = Math.min(prefixes[1], Math.max(0, boundedWidth - spacing - overflowWidth));
      // Qt 的 elidedText 使用 floor 后的宽度判断能否留下至少一个可见字符
      const readable = Math.floor(firstWidth) >= ellipsisWidth + firstCharWidth;
      if (!readable) {
        // 极窄宽度下省略号会吞掉整个名字：优先显示第一位歌手的可读部分，
        // 不显示没有身份信息的计数器（完整名单仍可通过悬浮提示查看）。
        overflowWidth = 0;
        firstWidth = Math.min(prefixes[1], Math.max(0, boundedWidth));
      }
    }
  }

  let displayedWidth = 0;
  if (count > 0) {
    if (visibleCount === 1) {
      displayedWidth = firstWidth + (overflowWidth > 0 ? spacing + overflowWidth : 0);
    } else {
      displayedWidth = prefixes[visibleCount] + (overflowWidth > 0 ? spacing : 0) + overflowWidth;
    }
  }

  return {
    visibleCount,
    hiddenCount: count - visibleCount,
    firstWidth,
    overflowWidth,
    naturalWidth,
    displayedWidth,
  };
};
