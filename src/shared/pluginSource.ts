import type { EchoPluginDescriptor, PluginMarketplacePlugin, PluginInstallSource } from './plugins';

export const getPluginSourceName = (name?: string, url?: string) =>
  name?.trim() || url?.trim() || '未知来源';

export const getInstalledPluginSourceName = (source?: PluginInstallSource) => {
  if (source?.kind === 'local') return '本地安装';
  if (source?.kind === 'marketplace') return getPluginSourceName(source.name, source.url);
  return '未记录来源';
};

// 卡片来源展示名：优先列出全部提供该 ID 的源（按源优先级），缺少多源信息时回退主来源名
export const getMarketplacePluginSourceNames = (plugin: PluginMarketplacePlugin) =>
  plugin.catalogSourceNames?.length
    ? plugin.catalogSourceNames
    : [getPluginSourceName(plugin.sourceName, plugin.sourceUrl)];

// 将多源聚合信息附加到指定源的发布条目上，筛选或分享解析后仍可展示全部源名与冲突提示
export const attachMarketplaceOffer = (
  plugin: PluginMarketplacePlugin,
  offer: PluginMarketplacePlugin,
): PluginMarketplacePlugin => ({
  ...offer,
  catalogSourceIds: plugin.catalogSourceIds,
  catalogSourceNames: plugin.catalogSourceNames,
  sourceConflict: plugin.sourceConflict,
  sourceConflictMessage: plugin.sourceConflictMessage,
});

/**
 * 按源筛选或解析时取该源的发布条目：
 * - 未指定源（空字符串）时返回合并后的主条目；
 * - 该源提供此插件时返回该源的发布条目并保留跨源聚合字段；
 * - 该源未提供此插件时返回 null（对应按 catalogSourceIds 包含判定过滤）。
 */
export const resolveMarketplacePluginForSource = (
  plugin: PluginMarketplacePlugin,
  sourceId?: string,
): PluginMarketplacePlugin | null => {
  if (!sourceId) return plugin;
  const offer = plugin.catalogOffers?.find((item) => item.sourceId === sourceId);
  if (offer) return attachMarketplaceOffer(plugin, offer);
  if (plugin.sourceId === sourceId || plugin.catalogSourceIds?.includes(sourceId)) return plugin;
  return null;
};

// Legacy installs have no catalog snapshot. Only accept an unambiguous matching entry.
export const findInstalledPluginCatalogTags = (
  descriptor: Pick<EchoPluginDescriptor, 'id' | 'name' | 'version' | 'author' | 'installSource'>,
  catalog: Pick<
    PluginMarketplacePlugin,
    'id' | 'name' | 'version' | 'author' | 'sourceId' | 'sourceUrl' | 'tags'
  >[],
): string[] => {
  const source = descriptor.installSource;
  if (source?.kind === 'local') return [];
  const matches = catalog.filter(
    (plugin) =>
      plugin.id === descriptor.id &&
      (source?.kind === 'marketplace'
        ? plugin.sourceId === source.id && plugin.sourceUrl === source.url
        : plugin.name === descriptor.name &&
          plugin.version === descriptor.version &&
          plugin.author === descriptor.author),
  );
  return matches.length === 1 ? matches[0].tags : [];
};
