import { coerce as semverCoerce, gt as semverGt, valid as semverValid } from 'semver';
import type {
  EchoPluginDescriptor,
  PluginInstallSource,
  PluginMarketplacePlugin,
  PluginMarketplaceSource,
} from '../../shared/plugins';

type InstalledPluginLike = Pick<EchoPluginDescriptor, 'installSource'>;

/** 提取可比较的版本号：优先规范 semver，失败时退回原始文本由自然排序兜底 */
const getComparableVersion = (value: string) =>
  semverValid(value) ?? semverCoerce(value)?.version ?? '';

/** 候选目录版本是否高于已安装版本（semver 优先，否则按数字自然排序） */
export const isMarketplaceVersionGreater = (candidate: string, current: string) => {
  const nextVersion = getComparableVersion(candidate);
  const currentVersion = getComparableVersion(current);
  if (nextVersion && currentVersion) return semverGt(nextVersion, currentVersion);
  return candidate.localeCompare(current, undefined, { numeric: true, sensitivity: 'base' }) > 0;
};

/** 将 GitHub 仓库地址或 owner/repo 简写归一为小写比较键；无法解析时退回去空白的小写文本 */
export const normalizeMarketplacePublisher = (value: unknown) => {
  const text = String(value ?? '')
    .trim()
    .replace(/\.git$/i, '');
  if (!text) return '';
  const shorthand = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shorthand) return `${shorthand[1]}/${shorthand[2]}`.toLowerCase();
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (url.hostname.toLowerCase() !== 'github.com') return text.toLowerCase();
    const [owner, repo] = url.pathname.split('/').filter(Boolean);
    if (!owner || !repo) return text.toLowerCase();
    return `${owner}/${repo.replace(/\.git$/i, '')}`.toLowerCase();
  } catch {
    return text.toLowerCase();
  }
};

/** 已安装插件的市场来源是否与当前发布仓库一致（更新检查只沿原发布来源） */
export const isSameMarketplacePublisher = (
  source: PluginInstallSource | undefined,
  repository: unknown,
) => {
  if (source?.kind !== 'marketplace') return false;
  const installed = normalizeMarketplacePublisher(source.origin);
  return Boolean(installed) && installed === normalizeMarketplacePublisher(repository);
};

/**
 * 合并多个插件源的在线目录（对齐 EchoMusicNext 的多源合并显示逻辑）：
 * - 同一插件 ID 跨源只保留一条记录；源优先级（官方源最高，其余按源列表顺序）而非网络完成顺序
 *   决定卡片首次出现的位置与默认发布者；
 * - 版本只在同一发布仓库内选择（兼容优先、版本更高），源优先级只决定发布者，不跨作者取版本；
 * - 已安装插件默认沿用原发布仓库；手动筛选源时以该源的发布为准；
 * - 提供该 ID 的全部源名、冲突标记与每个源的发布条目都会附加到选中的记录上。
 */
export const mergeMarketplaceOffers = (
  offers: PluginMarketplacePlugin[],
  sources: PluginMarketplaceSource[],
  installedById: ReadonlyMap<string, InstalledPluginLike>,
  manualSource = '',
): PluginMarketplacePlugin[] => {
  // 未启用源不参与合并；官方源固定最高优先级，其余按源列表顺序
  const sourceOrder = new Map<string, number>();
  sources
    .filter((source) => source.enabled)
    .forEach((source, index) => {
      sourceOrder.set(source.id, source.official ? -1 : index);
    });

  const bySource = new Map<number, PluginMarketplacePlugin[]>();
  for (const offer of offers) {
    const order = sourceOrder.get(offer.sourceId);
    if (order === undefined) continue;
    const group = bySource.get(order);
    if (group) group.push(offer);
    else bySource.set(order, [offer]);
  }

  // 按源优先级遍历各源声明的插件顺序，得到插件 ID 首次出现的卡片顺序
  const grouped = new Map<string, PluginMarketplacePlugin[]>();
  const order: string[] = [];
  for (const key of [...bySource.keys()].sort((left, right) => left - right)) {
    for (const offer of bySource.get(key)!) {
      const group = grouped.get(offer.id);
      if (group) {
        group.push(offer);
      } else {
        grouped.set(offer.id, [offer]);
        order.push(offer.id);
      }
    }
  }

  const merged: PluginMarketplacePlugin[] = [];
  for (const id of order) {
    const candidates = grouped.get(id)!;
    // 同 ID 的多个发布按源优先级排序，消除网络完成顺序对结果的影响
    candidates.sort((left, right) => {
      const leftOrder = sourceOrder.get(left.sourceId) ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = sourceOrder.get(right.sourceId) ?? Number.MAX_SAFE_INTEGER;
      return leftOrder !== rightOrder
        ? leftOrder - rightOrder
        : `${left.sourceId}:${left.id}`.localeCompare(`${right.sourceId}:${right.id}`);
    });

    let first = candidates[0];
    if (manualSource) {
      const manual = candidates.find((offer) => offer.sourceId === manualSource);
      if (manual) first = manual;
    }

    const installed = installedById.get(id);
    const installedSource = installed?.installSource;
    const installedRepository =
      installedSource?.kind === 'marketplace'
        ? normalizeMarketplacePublisher(installedSource.origin)
        : '';
    // 已安装插件默认沿用原发布仓库，保证更新检查仍沿原来源
    const publisher =
      !manualSource && installedSource?.kind === 'marketplace' && installedRepository
        ? installedRepository
        : normalizeMarketplacePublisher(first.repo);
    const repositories = new Set(
      candidates.map((offer) => normalizeMarketplacePublisher(offer.repo)),
    );

    let selected: PluginMarketplacePlugin | null = null;
    for (const offer of candidates) {
      if (manualSource && offer.sourceId !== manualSource) continue;
      if (normalizeMarketplacePublisher(offer.repo) !== publisher) continue;
      const compatible = offer.compatibility.compatible;
      const selectedCompatible = selected?.compatibility.compatible ?? false;
      if (
        !selected ||
        (compatible && !selectedCompatible) ||
        (compatible === selectedCompatible &&
          isMarketplaceVersionGreater(offer.version, selected.version))
      ) {
        selected = offer;
      }
    }

    const record: PluginMarketplacePlugin = { ...(selected ?? first) };
    const sourceIds: string[] = [];
    const sourceNames: string[] = [];
    for (const offer of candidates) {
      if (sourceIds.includes(offer.sourceId)) continue;
      sourceIds.push(offer.sourceId);
      sourceNames.push(offer.sourceName);
    }
    const conflict =
      repositories.size > 1 ||
      (installedSource?.kind === 'marketplace' &&
        Boolean(installedRepository) &&
        !repositories.has(installedRepository));
    record.catalogSourceIds = sourceIds;
    record.catalogSourceNames = sourceNames;
    record.sourceConflict = conflict;
    record.sourceConflictMessage = conflict
      ? `此 ID 的发布仓库存在差异。当前发布来自 ${record.repo}；手动覆盖安装可切换来源，更新检查仍沿原来源。`
      : '';
    // 每源发布条目用于源筛选时切换展示版本与安装来源，不带跨源聚合字段
    record.catalogOffers = candidates.map((offer) => ({ ...offer }));
    merged.push(record);
  }
  return merged;
};
