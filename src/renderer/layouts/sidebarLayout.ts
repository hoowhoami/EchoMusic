import type { SidebarShortcutResource } from './sidebarShortcutResources';

export interface SidebarLayout {
  shortcutKeys?: string[];
  shortcutDefaultsVersion?: number;
  shortcutResources?: SidebarShortcutResource[];
  sectionOrder: string[];
  itemOrder: Record<string, string[]>;
  hiddenSections: Record<string, boolean>;
  hiddenItems: Record<string, boolean>;
  railSections: Record<string, boolean>;
}

export const emptySidebarLayout = (): SidebarLayout => ({
  sectionOrder: [],
  itemOrder: {},
  hiddenSections: {},
  hiddenItems: {},
  railSections: {},
});

export interface SidebarLayoutItem {
  key: string;
  id: string;
  title: string;
  order: number;
  lockedOrder?: boolean;
}

export interface SidebarLayoutSection<T extends SidebarLayoutItem = SidebarLayoutItem> {
  id: string;
  title: string;
  order: number;
  collapsible?: boolean;
  lockedOrder?: boolean;
  items: T[];
}

export type ResolvedSidebarLayoutItem<T extends SidebarLayoutItem = SidebarLayoutItem> = T & {
  isHidden: boolean;
  source: T;
};

export type ResolvedSidebarLayoutSection<T extends SidebarLayoutItem = SidebarLayoutItem> = Omit<
  SidebarLayoutSection<T>,
  'items'
> & {
  items: ResolvedSidebarLayoutItem<T>[];
  isHidden: boolean;
  isRailVisible: boolean;
  source: SidebarLayoutSection<T>;
};

interface ResolveSidebarLayoutOptions {
  includeHidden?: boolean;
}

const normalizedOrder = (keys: readonly string[] | undefined) =>
  new Map((Array.isArray(keys) ? keys : []).map((key, index) => [key, index]));

const sortBySavedOrder = <T extends { key?: string; id: string; order: number; title: string }>(
  items: readonly T[],
  saved: Map<string, number>,
) =>
  items.slice().sort((left, right) => {
    const leftKey = left.key ?? left.id;
    const rightKey = right.key ?? right.id;
    return (
      (saved.get(leftKey) ?? Infinity) - (saved.get(rightKey) ?? Infinity) ||
      left.order - right.order ||
      left.title.localeCompare(right.title, 'zh-Hans-CN')
    );
  });

export function resolveSidebarLayout<T extends SidebarLayoutItem>(
  sections: readonly SidebarLayoutSection<T>[],
  layout?: SidebarLayout,
  options: ResolveSidebarLayoutOptions = {},
): ResolvedSidebarLayoutSection<T>[] {
  const sectionOrder = normalizedOrder(layout?.sectionOrder);

  return sections
    .slice()
    .sort(
      (left, right) =>
        (sectionOrder.get(left.id) ?? Infinity) - (sectionOrder.get(right.id) ?? Infinity) ||
        left.order - right.order ||
        left.title.localeCompare(right.title, 'zh-Hans-CN'),
    )
    .map((section) => {
      const itemOrder = normalizedOrder(layout?.itemOrder?.[section.id]);
      const items = sortBySavedOrder(section.items, itemOrder)
        .map((item) => ({
          ...item,
          isHidden: layout?.hiddenItems?.[item.key] === true,
          source: item,
        }))
        .filter((item) => options.includeHidden || !item.isHidden);

      return {
        ...section,
        items,
        isHidden: layout?.hiddenSections?.[section.id] === true,
        isRailVisible: layout?.railSections?.[section.id] !== false,
        source: section,
      };
    })
    .filter((section) => options.includeHidden || (!section.isHidden && section.items.length > 0));
}

export function reorderSidebarSections(
  layout: SidebarLayout | undefined,
  sections: readonly { id: string; lockedOrder?: boolean }[],
  ids: string[],
): SidebarLayout {
  const active = new Set(
    sections.filter((section) => !section.lockedOrder).map((section) => section.id),
  );
  const base = layout ?? emptySidebarLayout();
  if (new Set(ids).size !== ids.length || ids.some((id) => !active.has(id))) return base;

  const order = [...new Set(base.sectionOrder ?? [])];
  for (const section of sections) if (!order.includes(section.id)) order.push(section.id);
  const changed = new Set(ids);
  let index = 0;
  return {
    ...base,
    sectionOrder: order.map((id) => (changed.has(id) ? ids[index++] : id)),
  };
}

export function reorderSidebarItems(
  layout: SidebarLayout | undefined,
  sectionId: string,
  items: readonly { key: string; lockedOrder?: boolean }[],
  keys: string[],
): SidebarLayout {
  if (items.some((item) => item.lockedOrder)) return layout ?? emptySidebarLayout();
  const active = new Set(items.map((item) => item.key));
  const base = layout ?? emptySidebarLayout();
  if (new Set(keys).size !== keys.length || keys.some((key) => !active.has(key))) return base;

  const previous = base.itemOrder?.[sectionId] ?? [];
  const order = [...new Set(previous)];
  for (const item of items) if (!order.includes(item.key)) order.push(item.key);
  const changed = new Set(keys);
  let index = 0;
  return {
    ...base,
    itemOrder: {
      ...(base.itemOrder ?? {}),
      [sectionId]: order.map((key) => (changed.has(key) ? keys[index++] : key)),
    },
  };
}

export function setSidebarSectionHidden(
  layout: SidebarLayout | undefined,
  sectionId: string,
  hidden: boolean,
): SidebarLayout {
  const base = layout ?? emptySidebarLayout();
  return {
    ...base,
    hiddenSections: {
      ...(base.hiddenSections ?? {}),
      [sectionId]: hidden,
    },
  };
}

export function setSidebarItemHidden(
  layout: SidebarLayout | undefined,
  itemKey: string,
  hidden: boolean,
): SidebarLayout {
  const base = layout ?? emptySidebarLayout();
  return {
    ...base,
    hiddenItems: {
      ...(base.hiddenItems ?? {}),
      [itemKey]: hidden,
    },
  };
}

export function setSidebarRailSectionVisible(
  layout: SidebarLayout | undefined,
  sectionId: string,
  visible: boolean,
): SidebarLayout {
  const base = layout ?? emptySidebarLayout();
  return {
    ...base,
    railSections: {
      ...(base.railSections ?? {}),
      [sectionId]: visible,
    },
  };
}

// Keep the persisted section key while expanding its visibility to the whole playlist area.
export const SIDEBAR_PLAYLIST_SECTION_ID = 'created-playlist-defaults';
export const isSidebarPlaylistVisible = (layout?: SidebarLayout) =>
  layout?.hiddenSections?.[SIDEBAR_PLAYLIST_SECTION_ID] !== true;

/** 快捷入口默认值版本与首批从固定菜单迁入的入口。 */
export const SHORTCUT_DEFAULTS_VERSION = 1;
const SHORTCUT_DEFAULTS_V1_ADDITIONS = [
  'playlist-categories',
  'new-song',
  'artist-recommendations',
];
export const DEFAULT_SHORTCUT_KEYS = ['home', 'explore', ...SHORTCUT_DEFAULTS_V1_ADDITIONS];
export function normalizeShortcutKeys(keys?: readonly string[]): string[] {
  const unique = [...new Set(Array.isArray(keys) ? keys : DEFAULT_SHORTCUT_KEYS)].filter(
    (key) => typeof key === 'string' && key.trim().length > 0,
  );
  return unique.length ? unique : ['home'];
}
/** 读取已保存的快捷入口；旧配置尚未迁移版本时补入新增默认入口。 */
export function resolveShortcutKeys(keys?: readonly string[], defaultsVersion?: number): string[] {
  const resolved = normalizeShortcutKeys(keys);
  if ((Number(defaultsVersion) || 0) >= SHORTCUT_DEFAULTS_VERSION) return resolved;
  const next = [...resolved];
  for (const key of SHORTCUT_DEFAULTS_V1_ADDITIONS) {
    if (!next.includes(key)) next.push(key);
  }
  return next;
}
export function reorderShortcutKeys(
  saved: readonly string[] | undefined,
  visible: readonly string[],
  ordered: readonly string[],
): string[] {
  const keys = normalizeShortcutKeys(saved);
  if (
    ordered.length !== visible.length ||
    new Set(ordered).size !== ordered.length ||
    ordered.some((key) => !visible.includes(key))
  )
    return keys;
  let index = 0;
  return keys.map((key) => (visible.includes(key) ? ordered[index++] : key));
}
export const resetSidebarMenus = (layout: SidebarLayout): SidebarLayout => {
  const reset: SidebarLayout = {
    ...emptySidebarLayout(),
    shortcutKeys: layout.shortcutKeys,
    shortcutResources: layout.shortcutResources,
  };
  if (layout.shortcutDefaultsVersion !== undefined) {
    reset.shortcutDefaultsVersion = layout.shortcutDefaultsVersion;
  }
  return reset;
};
