import { createTitlebarApi, removeTitlebarItemsByPlugin } from './titlebar';
import { createPlayerbarApi, removePlayerbarItemsByPlugin } from './playerbar';
import { createLyricsPageApi, removeLyricsPagesByPlugin } from './lyricsPage';
import { computed, markRaw, reactive } from 'vue';
import type { Component } from 'vue';
import type { IconifyIcon } from '@iconify/types';
import type { Song } from '@/models/song';
import logger from '@/utils/logger';
import { registerSongContextMenuExtension } from '@/components/music/songContextMenuExtensions';
import {
  registerCoverFallbackResolver,
  removeCoverFallbackResolversByPlugin,
  type CoverFallbackContext,
  type CoverFallbackResolver,
} from './coverFallback';
import { removeAudioSourceResolversByPlugin } from './audioSource';
import { removePluginFavoriteProvidersByPlugin } from './favorites';
import { removeLyricResolversByPlugin } from './lyrics';
import { removeLyricEffectsByPlugin } from './lyricEffects';

export type PluginIcon = string | IconifyIcon | Record<string, unknown>;

export interface PluginOwnedContribution {
  pluginId: string;
  id: string;
}

export interface PluginPageContribution extends PluginOwnedContribution {
  title: string;
  icon?: PluginIcon;
  component: Component;
  order: number;
}

export type PluginSidebarSectionId = 'discover' | 'library' | 'plugins' | string;

export interface PluginPageSidebarOptions {
  id?: string;
  title?: string;
  icon?: PluginIcon;
  section?: PluginSidebarSectionId;
  sectionTitle?: string;
  sectionOrder?: number;
  collapsible?: boolean;
  order?: number;
  before?: string;
  after?: string;
  visible?: boolean | (() => boolean);
  disabled?: boolean | (() => boolean);
}

export type PluginPageRegistration = Omit<PluginPageContribution, 'pluginId' | 'order'> & {
  order?: number;
  sidebar?: boolean | PluginPageSidebarOptions;
};

export interface PluginSidebarItemContribution extends PluginOwnedContribution {
  title: string;
  icon?: PluginIcon;
  section: PluginSidebarSectionId;
  sectionTitle?: string;
  sectionOrder?: number;
  collapsible?: boolean;
  pageId?: string;
  path?: string;
  order: number;
  before?: string;
  after?: string;
  visible?: boolean | (() => boolean);
  disabled?: boolean | (() => boolean);
  onClick?: () => void | Promise<void>;
}

export interface PluginShortcutContribution extends PluginOwnedContribution {
  key: string;
  title: string;
  icon?: PluginIcon;
  order: number;
  pageId?: string;
  onClick?: () => void | Promise<void>;
  visible?: boolean | (() => boolean);
  disabled?: boolean | (() => boolean);
}
export type PluginShortcutRegistration = Omit<
  PluginShortcutContribution,
  'pluginId' | 'key' | 'order'
> & { order?: number };

export interface PluginSongContextMenuItem extends PluginOwnedContribution {
  label: string;
  order: number;
  danger?: boolean;
  visible?: (song: unknown) => boolean;
  enabled?: (song: unknown) => boolean;
  onSelect: (song: unknown) => void | Promise<void>;
}

export interface PluginCommand extends PluginOwnedContribution {
  title?: string;
  handler: (...args: unknown[]) => unknown;
}

export interface PluginSettingsContribution extends PluginOwnedContribution {
  title?: string;
  description?: string;
  component: Component;
}

export interface PluginCoverFallbackContribution {
  id?: string;
  resolveUrl: CoverFallbackResolver;
}

export type PluginCoverFallbackInput = CoverFallbackResolver | PluginCoverFallbackContribution;

export interface PluginUiRegistryState {
  pages: PluginPageContribution[];
  sidebarItems: PluginSidebarItemContribution[];
  shortcuts: PluginShortcutContribution[];
  settings: PluginSettingsContribution[];
  commands: PluginCommand[];
}

export const pluginUiRegistry = reactive<PluginUiRegistryState>({
  pages: [],
  sidebarItems: [],
  shortcuts: [],
  settings: [],
  commands: [],
});

const pluginSongContextMenuDisposers = new Map<string, () => void>();

const sortByOrder = <T extends { order: number; title?: string; label?: string }>(items: T[]) =>
  items
    .slice()
    .sort(
      (left, right) =>
        left.order - right.order ||
        String(left.title ?? left.label ?? '').localeCompare(
          String(right.title ?? right.label ?? ''),
          'zh-Hans-CN',
        ),
    );

export const pluginPages = computed(() => sortByOrder(pluginUiRegistry.pages));
export const pluginShortcuts = computed(() => sortByOrder(pluginUiRegistry.shortcuts));
export const pluginSidebarItems = computed(() => sortByOrder(pluginUiRegistry.sidebarItems));
export const pluginSettingsContributions = computed(() =>
  pluginUiRegistry.settings
    .slice()
    .sort(
      (left, right) =>
        left.pluginId.localeCompare(right.pluginId) || left.id.localeCompare(right.id),
    ),
);

const removeContribution = <T extends PluginOwnedContribution>(
  list: T[],
  pluginId: string,
  id: string,
) => {
  const index = list.findIndex((item) => item.pluginId === pluginId && item.id === id);
  if (index >= 0) list.splice(index, 1);
};

const upsertContribution = <T extends PluginOwnedContribution>(
  list: T[],
  contribution: T,
): (() => void) => {
  removeContribution(list, contribution.pluginId, contribution.id);
  list.push(contribution);
  return () => {
    const index = list.indexOf(contribution);
    if (index >= 0) list.splice(index, 1);
  };
};

export const removePluginContributions = (pluginId: string) => {
  removeLyricsPagesByPlugin(pluginId);
  removeTitlebarItemsByPlugin(pluginId);
  removePlayerbarItemsByPlugin(pluginId);
  pluginUiRegistry.shortcuts = pluginUiRegistry.shortcuts.filter(
    (item) => item.pluginId !== pluginId,
  );
  pluginUiRegistry.pages = pluginUiRegistry.pages.filter((item) => item.pluginId !== pluginId);
  pluginUiRegistry.sidebarItems = pluginUiRegistry.sidebarItems.filter(
    (item) => item.pluginId !== pluginId,
  );
  pluginUiRegistry.settings = pluginUiRegistry.settings.filter(
    (item) => item.pluginId !== pluginId,
  );
  pluginUiRegistry.commands = pluginUiRegistry.commands.filter(
    (item) => item.pluginId !== pluginId,
  );
  for (const [key, dispose] of pluginSongContextMenuDisposers) {
    if (!key.startsWith(`${pluginId}:`)) continue;
    dispose();
    pluginSongContextMenuDisposers.delete(key);
  }
  removeCoverFallbackResolversByPlugin(pluginId);
  removeAudioSourceResolversByPlugin(pluginId);
  removeLyricResolversByPlugin(pluginId);
  removeLyricEffectsByPlugin(pluginId);
  removePluginFavoriteProvidersByPlugin(pluginId);
};

export const createPluginUiApi = (
  pluginId: string,
  addDisposable: (dispose: () => void) => void,
  onRuntimeError?: (source: string, error: unknown) => void,
  capabilities?: { lyricsPage?: boolean },
) => {
  const withOwner = <T extends { id: string; order?: number }>(contribution: T) => ({
    ...contribution,
    pluginId,
    id: String(contribution.id || '').trim(),
    order: Number(contribution.order ?? 1000),
  });

  const add = (dispose: () => void) => {
    addDisposable(dispose);
    return dispose;
  };

  const reportError = (source: string, error: unknown) => {
    onRuntimeError?.(source, error);
  };

  // 记录上一次封面兜底注册，用于去重：插件以相同 id + 相同 resolveUrl 引用重复注册时直接复用，
  // 避免反复触发 coverFallbackRevision 抖动导致列表封面闪烁
  let lastCoverFallback: {
    id: string;
    resolveUrl: CoverFallbackResolver;
    dispose: () => void;
  } | null = null;

  const normalizeCoverFallback = (
    contribution: PluginCoverFallbackInput,
  ): PluginCoverFallbackContribution => {
    if (typeof contribution === 'function') {
      return {
        id: 'default',
        resolveUrl: contribution,
      };
    }

    return {
      id: String(contribution.id || 'default').trim() || 'default',
      resolveUrl: contribution.resolveUrl,
    };
  };

  return {
    lyricsPage: createLyricsPageApi(
      pluginId,
      addDisposable,
      reportError,
      capabilities?.lyricsPage === true,
    ),
    titlebar: createTitlebarApi(pluginId, addDisposable, reportError),
    playerbar: createPlayerbarApi(pluginId, addDisposable, reportError),
    addPage(contribution: PluginPageRegistration) {
      const item = withOwner({
        ...contribution,
        component: markRaw(contribution.component),
      });
      const disposePage = upsertContribution(pluginUiRegistry.pages, item);
      const sidebar = contribution.sidebar;
      if (!sidebar) return add(disposePage);

      const sidebarOptions = typeof sidebar === 'object' ? sidebar : {};
      const disposeSidebar = upsertContribution(pluginUiRegistry.sidebarItems, {
        pluginId,
        id: String(sidebarOptions.id || item.id).trim(),
        title: String(sidebarOptions.title || item.title || item.id).trim(),
        icon: sidebarOptions.icon ?? item.icon,
        section: String(sidebarOptions.section || 'plugins').trim() || 'plugins',
        sectionTitle: sidebarOptions.sectionTitle,
        sectionOrder: sidebarOptions.sectionOrder,
        collapsible: sidebarOptions.collapsible,
        pageId: item.id,
        order: Number(sidebarOptions.order ?? item.order),
        before: sidebarOptions.before,
        after: sidebarOptions.after,
        visible: sidebarOptions.visible,
        disabled: sidebarOptions.disabled,
      });
      return add(() => {
        disposeSidebar();
        disposePage();
      });
    },
    sidebar: {
      shortcuts: {
        register(input: PluginShortcutRegistration) {
          const id = String(input.id ?? '').trim();
          if (
            !id ||
            !input.title?.trim() ||
            Boolean(input.pageId) === Boolean(input.onClick) ||
            (input.onClick !== undefined && typeof input.onClick !== 'function')
          ) {
            throw new Error('快捷卡片需要 id、title，以及 pageId 或 onClick 之一');
          }
          const item = withOwner({
            ...input,
            id,
            title: input.title.trim(),
            key: JSON.stringify([pluginId, id]),
          });
          const original = item.onClick;
          if (original)
            item.onClick = async () => {
              if (!pluginUiRegistry.shortcuts.includes(item)) return;
              try {
                await original();
              } catch (error) {
                reportError(`快捷卡片: ${id}`, error);
              }
            };
          return add(upsertContribution(pluginUiRegistry.shortcuts, item));
        },
      },
      addItem(
        contribution: Omit<
          PluginSidebarItemContribution,
          'pluginId' | 'id' | 'order' | 'section'
        > & {
          id?: string;
          order?: number;
          section?: PluginSidebarSectionId;
        },
      ) {
        const id = String(contribution.id || contribution.pageId || '').trim();
        if (!id) throw new Error('侧边栏入口 id 不能为空');
        const item = withOwner({
          ...contribution,
          id,
          title: String(contribution.title || id).trim(),
          section: String(contribution.section || 'plugins').trim() || 'plugins',
          pageId: contribution.pageId ? String(contribution.pageId).trim() : id,
          path: contribution.path ? String(contribution.path).trim() : undefined,
          order: contribution.order,
        });
        const dispose = upsertContribution(pluginUiRegistry.sidebarItems, item);
        return add(dispose);
      },
    },
    addSongContextMenuItem(
      contribution: Omit<PluginSongContextMenuItem, 'pluginId' | 'order'> & { order?: number },
    ) {
      const item = withOwner(contribution);
      const key = `${item.pluginId}:${item.id}`;
      pluginSongContextMenuDisposers.get(key)?.();
      const dispose = registerSongContextMenuExtension({
        id: key,
        label: item.label,
        order: item.order,
        danger: item.danger,
        visible: item.visible
          ? (song: Song) => {
              try {
                return item.visible?.(song) ?? true;
              } catch (error) {
                reportError(`歌曲菜单可见性: ${item.label}`, error);
                return false;
              }
            }
          : undefined,
        enabled: item.enabled
          ? (song: Song) => {
              try {
                return item.enabled?.(song) ?? true;
              } catch (error) {
                reportError(`歌曲菜单可用性: ${item.label}`, error);
                return false;
              }
            }
          : undefined,
        onSelect: async (song: Song) => {
          try {
            await item.onSelect(song);
          } catch (error) {
            reportError(`歌曲菜单操作: ${item.label}`, error);
          }
        },
      });
      pluginSongContextMenuDisposers.set(key, dispose);
      return add(() => {
        pluginSongContextMenuDisposers.delete(key);
        dispose();
      });
    },
    settings: {
      define(
        contribution: Omit<PluginSettingsContribution, 'pluginId' | 'id'> & {
          id?: string;
        },
      ) {
        const rawContribution = contribution as Record<string, unknown>;
        if (
          'sections' in rawContribution ||
          'fields' in rawContribution ||
          'onChange' in rawContribution
        ) {
          throw new Error(
            'ctx.ui.settings.define 已移除 sections/fields/onChange 设置方式，请提供 component',
          );
        }

        if (!contribution.component) {
          throw new Error('ctx.ui.settings.define 需要提供 component');
        }

        const item: PluginSettingsContribution = {
          pluginId,
          id: String(contribution.id || 'default').trim(),
          title: contribution.title,
          description: contribution.description,
          component: markRaw(contribution.component),
        };
        const dispose = upsertContribution(pluginUiRegistry.settings, item);
        return add(dispose);
      },
    },
    cover: {
      setFallback(contribution: PluginCoverFallbackInput) {
        const item = normalizeCoverFallback(contribution);
        if (typeof item.resolveUrl !== 'function') {
          throw new Error('封面兜底 resolveUrl 必须是函数');
        }

        const fallbackId = item.id || 'default';

        // 去重：相同 id 且 resolveUrl 引用未变时，复用上一次注册，避免无意义的重注册与 revision 抖动
        if (
          lastCoverFallback &&
          lastCoverFallback.id === fallbackId &&
          lastCoverFallback.resolveUrl === item.resolveUrl
        ) {
          return lastCoverFallback.dispose;
        }

        const rawDispose = registerCoverFallbackResolver({
          pluginId,
          id: fallbackId,
          resolveUrl: (context: CoverFallbackContext) => {
            try {
              const value = item.resolveUrl(context) as unknown;
              if (value instanceof Promise) {
                reportError(
                  `封面兜底: ${fallbackId}`,
                  new Error('封面兜底 resolver 必须同步返回字符串'),
                );
                return null;
              }
              return typeof value === 'string' || value === null || value === undefined
                ? value
                : null;
            } catch (error) {
              reportError(`封面兜底: ${fallbackId}`, error);
              return null;
            }
          },
        });

        const dispose = () => {
          if (lastCoverFallback?.dispose === dispose) lastCoverFallback = null;
          rawDispose();
        };

        lastCoverFallback = { id: fallbackId, resolveUrl: item.resolveUrl, dispose };
        return add(dispose);
      },
    },
  };
};

export const registerPluginCommand = (
  pluginId: string,
  command: Omit<PluginCommand, 'pluginId'>,
) => {
  const item = {
    ...command,
    pluginId,
    id: String(command.id || '').trim(),
  };
  const dispose = upsertContribution(pluginUiRegistry.commands, item);
  return dispose;
};

export const executePluginCommand = (commandId: string, ...args: unknown[]) => {
  const matches = pluginUiRegistry.commands.filter((item) => item.id === commandId);
  if (matches.length === 0) throw new Error(`插件命令不存在: ${commandId}`);
  if (matches.length === 1) return matches[0].handler(...args);

  // 同名命令来自不同插件时，旧实现固定取第一个，导致后注册的插件命令永远无法执行。
  // 单参数调用方（$echo.executeCommand 等）无法提供 pluginId，这里选择最近注册者
  // 并在日志中暴露冲突，既让后注册命令可用，也保持既有函数签名不变。
  const latest = matches[matches.length - 1];
  logger.warn('PluginRegistry', `插件命令 id 冲突: ${commandId}，已选择最近注册的命令`, {
    selected: latest.pluginId,
    candidates: matches.map((item) => item.pluginId),
  });
  return latest.handler(...args);
};

/**
 * 插件上下文内按 (pluginId, id) 组合键执行命令，避免同名命令被其他插件遮蔽。
 * 本插件未注册该 id 时回退到全局查找，保留跨插件触发命令的既有能力。
 */
export const executePluginCommandFromPlugin = (
  pluginId: string,
  commandId: string,
  ...args: unknown[]
) => {
  const command = pluginUiRegistry.commands.find(
    (item) => item.pluginId === pluginId && item.id === commandId,
  );
  if (command) return command.handler(...args);
  return executePluginCommand(commandId, ...args);
};

export const getPluginPage = (pluginId: string, pageId: string) =>
  pluginUiRegistry.pages.find((page) => page.pluginId === pluginId && page.id === pageId) ?? null;
