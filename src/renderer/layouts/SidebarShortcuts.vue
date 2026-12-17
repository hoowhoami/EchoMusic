<script setup lang="ts">
import { vTooltip } from '@/components/ui/tooltip';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import Sortable from 'sortablejs';
import { Icon } from '@iconify/vue';
import { iconChevronDown, iconPlus, iconMinus, iconX } from '@/icons';
import PluginIcon from '@/plugins/PluginIcon.vue';
import {
  getSidebarFunctionEntries,
  resolveSidebarShortcutEntries,
  type SidebarShortcutEntry,
} from './sidebarShortcutEntries';
import Dialog from '@/components/ui/Dialog.vue';
import Avatar from '@/components/ui/Avatar.vue';
import Cover from '@/components/ui/Cover.vue';
import { useSettingStore } from '@/stores/setting';
import { useToastStore } from '@/stores/toast';
import { useHistoryStore } from '@/stores/historyStore';
import { usePlaylistStore } from '@/stores/playlist';
import { usePlaylistCoversStore } from '@/stores/playlistCovers';
import { useUserStore } from '@/stores/user';
import { getArtistDetail } from '@/api/artist';
import { extractFirstObject } from '@/utils/extractors';
import { mapArtistDetailMeta } from '@/utils/mappers';
import { resolveAccountId } from '@/utils/userSession';
import {
  frequentArtistShortcuts,
  recentPlaylistShortcuts,
  resolvePlaylistShortcut,
  resourceShortcutKey,
  resourceShortcutPath,
  selectedShortcutResources,
  type SidebarShortcutResource,
} from './sidebarShortcutResources';
import {
  DEFAULT_SHORTCUT_KEYS,
  SHORTCUT_DEFAULTS_VERSION,
  normalizeShortcutKeys,
  reorderShortcutKeys,
  resolveShortcutKeys,
} from './sidebarLayout';
const props = defineProps<{ collapsed?: boolean }>();
// 行式导航的图标尺寸与侧边栏菜单行保持一致
const SHORTCUT_ICON_SIZE = 18;
const settings = useSettingStore(),
  router = useRouter(),
  route = useRoute(),
  toast = useToastStore(),
  history = useHistoryStore(),
  playlists = usePlaylistStore(),
  playlistCovers = usePlaylistCoversStore(),
  user = useUserStore();
void playlistCovers.hydrate();
const open = ref(false),
  historyLoading = ref(false),
  container = ref<HTMLElement | null>(null);
// 快捷分组折叠状态与其他侧边栏分组共用同一份持久化配置
const shortcutsCollapsed = computed(() => settings.sidebarSectionCollapsed['shortcuts'] ?? false);
const toggleShortcutsCollapsed = () => {
  settings.sidebarSectionCollapsed = {
    ...settings.sidebarSectionCollapsed,
    shortcuts: !shortcutsCollapsed.value,
  };
};
const pickerPosition = ref({ left: '250px', width: '520px' });
let sidebarObserver: ResizeObserver | null = null;
function positionPicker() {
  const sidebar = container.value?.closest('aside');
  const edge =
    sidebar?.getBoundingClientRect().right ?? container.value?.getBoundingClientRect().right ?? 230;
  const available = window.innerWidth - edge - 20;
  const left = available >= 340 ? edge + 8 : 12;
  pickerPosition.value = {
    left: `${left}px`,
    width: `${Math.max(0, Math.min(520, window.innerWidth - left - 12))}px`,
  };
}
type Entry = SidebarShortcutEntry;
const functions = computed(getSidebarFunctionEntries);
const artistPortraits = ref<Record<string, string>>({});
const portraitRequests = new Set<string>();
const resourceEntry = (snapshot: SidebarShortcutResource): Entry => {
  const resource = resolvePlaylistShortcut(snapshot, playlists.userPlaylists, (playlist) =>
    playlistCovers.coverFor(playlist, user.info?.userid),
  );
  return {
    key: resourceShortcutKey(resource),
    title: resource.title,
    path: resourceShortcutPath(resource),
    resource:
      resource.kind === 'artist' && !resource.image && artistPortraits.value[resource.id]
        ? { ...resource, image: artistPortraits.value[resource.id] }
        : resource,
  };
};
const frequentArtists = computed(() => frequentArtistShortcuts(history.entries));
const artistCandidates = computed(() => frequentArtists.value.map(resourceEntry));
// “最近常听”按当前账号过滤：切号/退出登录时 computed 立刻随 accountId 重算
const accountId = computed(() => resolveAccountId(user));
const playlistCandidates = computed(() =>
  recentPlaylistShortcuts(playlists.playbackQueues, playlists.userPlaylists, accountId.value).map(
    resourceEntry,
  ),
);
const catalogue = computed(() => [
  ...functions.value,
  ...(settings.sidebarLayout.shortcutResources ?? []).map(resourceEntry),
  ...artistCandidates.value,
  ...playlistCandidates.value,
]);
const keys = computed(() =>
  resolveShortcutKeys(
    settings.sidebarLayout.shortcutKeys,
    settings.sidebarLayout.shortcutDefaultsVersion,
  ),
);
const visible = computed(() => resolveSidebarShortcutEntries(keys.value, catalogue.value));
const canRemove = (entry: Entry) => visible.value.length > 1 && keys.value.includes(entry.key);
const busy = ref<string | null>(null);
let sortable: Sortable | null = null,
  skipClick = false;
let disposed = false;
async function loadArtistPortrait(resource: SidebarShortcutResource) {
  if (resource.image || artistPortraits.value[resource.id] || portraitRequests.has(resource.id))
    return;
  portraitRequests.add(resource.id);
  try {
    const response = await getArtistDetail(resource.id);
    if (disposed) return;

    const raw = extractFirstObject(response);
    const artist = raw && mapArtistDetailMeta(raw);
    if (artist?.pic && String(artist.id) === resource.id)
      artistPortraits.value[resource.id] = artist.pic;
  } catch {
    // Keep a visible artist placeholder when a portrait cannot be loaded.
  } finally {
    portraitRequests.delete(resource.id);
  }
}
watch(
  () => [open.value, frequentArtists.value, settings.sidebarLayout.shortcutResources] as const,
  () => {
    const resources = [
      ...(open.value ? frequentArtists.value : []),
      ...(settings.sidebarLayout.shortcutResources ?? []).filter((e) => e.kind === 'artist'),
    ];
    for (const resource of resources) void loadArtistPortrait(resource);
  },
  { immediate: true },
);
const save = (value: string[], added?: SidebarShortcutResource) => {
  const next = normalizeShortcutKeys(value);
  settings.sidebarLayout = {
    ...settings.sidebarLayout,
    shortcutKeys: next,
    shortcutDefaultsVersion: SHORTCUT_DEFAULTS_VERSION,
    shortcutResources: selectedShortcutResources(
      next,
      settings.sidebarLayout.shortcutResources ?? [],
      added,
    ),
  };
};
const remove = (entry: Entry, focusAfter = false) => {
  if (!canRemove(entry)) return;
  const index = visible.value.findIndex((item) => item.key === entry.key);
  save(keys.value.filter((key) => key !== entry.key));
  if (!focusAfter) return;
  void nextTick(() => {
    if (disposed) return;
    const cards = container.value?.querySelectorAll<HTMLButtonElement>('.shortcut-activate');
    const target = cards?.[Math.min(index, cards.length - 1)];
    (target ?? container.value?.querySelector<HTMLButtonElement>('.shortcut-add'))?.focus({
      preventScroll: true,
    });
  });
};
const toggle = (entry: Entry) => {
  if (entry.disabled && !keys.value.includes(entry.key)) return;
  if (keys.value.includes(entry.key)) remove(entry, false);
  else save([...keys.value, entry.key], entry.resource);
};
const activate = async (entry: Entry) => {
  if (skipClick || entry.disabled || busy.value) return;
  try {
    busy.value = entry.key;
    if (entry.onClick) await entry.onClick();
    else if (entry.path) await router.push(entry.path);
  } catch (error) {
    toast.warning(error instanceof Error ? error.message : '无法打开功能');
  } finally {
    busy.value = null;
  }
};
const move = (key: string, offset: number) => {
  const shown = visible.value.map((e) => e.key),
    from = shown.indexOf(key),
    to = from + offset;
  if (to < 0 || to >= shown.length) return;
  [shown[from], shown[to]] = [shown[to], shown[from]];
  save(
    reorderShortcutKeys(
      keys.value,
      visible.value.map((e) => e.key),
      shown,
    ),
  );
};
async function setupSort() {
  await nextTick();
  if (disposed) return;
  sortable?.destroy();
  skipClick = false;
  if (!container.value) return;
  sortable = Sortable.create(container.value, {
    animation: 160,
    draggable: '.shortcut-card',
    filter: '.shortcut-add, .shortcut-remove',
    preventOnFilter: false,
    onStart: () => {
      skipClick = true;
    },
    onEnd: (event) => {
      const ordered = Array.from(
        container.value?.querySelectorAll<HTMLElement>('[data-shortcut-key]') ?? [],
      ).map((el) => el.dataset.shortcutKey!);
      const oldIndex = event.oldDraggableIndex ?? 0;
      const siblings = Array.from(
        container.value?.querySelectorAll<HTMLElement>('[data-shortcut-key]') ?? [],
      ).filter((el) => el !== event.item);
      if (event.item.parentElement === container.value)
        container.value?.insertBefore(
          event.item,
          siblings[oldIndex] ?? container.value.querySelector('.shortcut-add'),
        ); // Restore DOM before Vue applies the saved order.
      const next = reorderShortcutKeys(
        keys.value,
        visible.value.map((e) => e.key),
        ordered,
      );
      save(next);
      void nextTick(() => {
        skipClick = false;
      });
    },
  });
}
onMounted(() => {
  void setupSort();
  window.addEventListener('resize', positionPicker);
  sidebarObserver = new ResizeObserver(positionPicker);
  const sidebar = container.value?.closest('aside') ?? container.value;
  if (sidebar) sidebarObserver.observe(sidebar);
});
watch(open, async (value) => {
  if (!value) {
    await nextTick();
    if (
      !disposed &&
      (document.activeElement === document.body ||
        document.activeElement?.closest('.shortcut-picker'))
    )
      container.value?.querySelector<HTMLButtonElement>('.shortcut-add')?.focus();
    return;
  }
  positionPicker();
  historyLoading.value = true;
  await history.hydrate();
  if (!disposed) historyLoading.value = false;
});
watch(() => [visible.value.map((e) => e.key).join('|'), props.collapsed], setupSort);
onBeforeUnmount(() => {
  disposed = true;
  window.removeEventListener('resize', positionPicker);
  sidebarObserver?.disconnect();
  sortable?.destroy();
});
</script>
<template>
  <div class="sidebar-shortcuts" :class="{ 'is-collapsed': collapsed }">
    <div v-if="!collapsed" class="shortcut-header">
      <button
        type="button"
        class="shortcut-header-toggle"
        :aria-expanded="!shortcutsCollapsed"
        aria-controls="sidebar-shortcut-list"
        @click="toggleShortcutsCollapsed"
      >
        <span>常用功能</span>
        <Icon
          :icon="iconChevronDown"
          :width="10"
          :height="10"
          class="shortcut-collapse-arrow"
          :class="{ '-rotate-90': shortcutsCollapsed }"
        />
      </button>
      <button
        v-tooltip="'添加快捷入口'"
        type="button"
        class="shortcut-add-btn action-icon"
        aria-label="添加快捷入口"
        aria-haspopup="dialog"
        :aria-expanded="open"
        @click="open = !open"
      >
        <Icon :icon="iconPlus" :width="12" :height="12" />
      </button>
    </div>
    <div
      id="sidebar-shortcut-list"
      ref="container"
      class="shortcut-list"
      :class="{ 'is-hidden': !collapsed && shortcutsCollapsed }"
      aria-label="常用功能"
    >
      <div
        v-tooltip="
          collapsed
            ? {
                content: index === 0 ? `${entry.title}（首页）` : entry.title,
                side: 'right',
              }
            : null
        "
        v-for="(entry, index) in visible"
        :key="entry.key"
        class="shortcut-card"
        :class="{
          'is-active': route.path === entry.path,
          'has-remove': !collapsed && canRemove(entry),
        }"
        :data-shortcut-key="entry.key"
      >
        <button
          type="button"
          class="shortcut-activate"
          :aria-label="index === 0 ? `${entry.title}（首页）` : entry.title"
          :aria-current="route.path === entry.path ? 'page' : undefined"
          :disabled="entry.disabled || busy === entry.key"
          @click="activate(entry)"
          @keydown.alt.left.prevent="move(entry.key, -1)"
          @keydown.alt.up.prevent="move(entry.key, -1)"
          @keydown.alt.right.prevent="move(entry.key, 1)"
          @keydown.alt.down.prevent="move(entry.key, 1)"
        >
          <Avatar
            v-if="entry.resource?.kind === 'artist'"
            :src="entry.resource.image"
            :alt="entry.title"
            :size="SHORTCUT_ICON_SIZE"
            :show-skeleton="false"
            error-class="!opacity-50"
            class="shortcut-icon rounded-full"
          />
          <Cover
            v-else-if="entry.resource"
            :url="entry.resource.image"
            :alt="entry.title"
            :width="SHORTCUT_ICON_SIZE"
            :height="SHORTCUT_ICON_SIZE"
            :border-radius="5"
            class="shortcut-icon"
          />
          <PluginIcon
            v-else
            :icon="entry.icon"
            :width="SHORTCUT_ICON_SIZE"
            :height="SHORTCUT_ICON_SIZE"
            class="shortcut-icon"
          /><span class="shortcut-label" data-tooltip-label>{{ entry.title }}</span>
        </button>
        <button
          v-tooltip="{ content: `移除${entry.title}`, side: 'right' }"
          v-if="!collapsed && canRemove(entry)"
          type="button"
          class="action-icon shortcut-remove echo-button-sized echo-button-icon"
          :aria-label="`移除${entry.title}`"
          @pointerdown.stop
          @click.stop="remove(entry, $event.detail === 0)"
        >
          <Icon :icon="iconX" :width="13" :height="13" />
        </button>
      </div>
      <button
        v-if="collapsed"
        type="button"
        class="shortcut-add"
        aria-label="添加快捷入口"
        aria-haspopup="dialog"
        :aria-expanded="open"
        @pointerdown.stop
        @focusin.stop
        @click="open = !open"
      >
        <Icon :icon="iconPlus" :width="16" :height="16" />
      </button>
    </div>
    <Dialog
      v-model:open="open"
      title="添加快捷入口"
      show-close
      :modal="false"
      content-class="shortcut-picker"
      :content-style="pickerPosition"
    >
      <div class="shortcut-functions-heading">
        <h3>常用功能</h3>
        <button
          type="button"
          class="shortcut-reset soft-secondary-action app-focus-ring-soft echo-button-sized echo-button-standard"
          @click="save([...DEFAULT_SHORTCUT_KEYS])"
        >
          恢复默认
        </button>
      </div>
      <div class="shortcut-candidates">
        <button
          v-for="entry in functions"
          :key="entry.key"
          type="button"
          :disabled="
            (keys.includes(entry.key) && !canRemove(entry)) ||
            (entry.disabled && !keys.includes(entry.key))
          "
          :aria-label="`${keys.includes(entry.key) && !canRemove(entry) ? '至少保留一个入口：' : keys.includes(entry.key) ? '移除' : '添加'}${entry.title}`"
          :aria-pressed="keys.includes(entry.key)"
          @click="toggle(entry)"
        >
          <PluginIcon :icon="entry.icon" :width="23" :height="23" />
          <span
            >{{ entry.title }}<small v-if="entry.source">{{ entry.source }}</small></span
          >
          <Icon :icon="keys.includes(entry.key) ? iconMinus : iconPlus" :width="18" :height="18" />
        </button>
      </div>
      <section class="shortcut-picker-section" aria-labelledby="shortcut-artists-heading">
        <h3 id="shortcut-artists-heading">常听艺人</h3>
        <div v-if="artistCandidates.length" class="shortcut-artists">
          <button
            v-for="entry in artistCandidates"
            :key="entry.key"
            type="button"
            :disabled="keys.includes(entry.key) && !canRemove(entry)"
            :aria-label="`${keys.includes(entry.key) ? '移除' : '添加'}艺人${entry.title}`"
            :aria-pressed="keys.includes(entry.key)"
            @click="toggle(entry)"
          >
            <Icon
              class="shortcut-resource-action"
              :icon="keys.includes(entry.key) ? iconMinus : iconPlus"
              :width="18"
              :height="18"
            />
            <Avatar
              :src="entry.resource?.image"
              :alt="entry.title"
              :size="64"
              :show-skeleton="false"
              error-class="!opacity-50"
              class="shortcut-artist-avatar rounded-full"
            />
            <span class="shortcut-resource-label">{{ entry.title }}</span>
          </button>
        </div>
        <p v-else class="shortcut-picker-empty">
          {{
            historyLoading
              ? '正在加载播放记录…'
              : history.hydrated
                ? '播放歌曲后，常听艺人会出现在这里'
                : '暂时无法加载播放记录，请稍后重试'
          }}
        </p>
      </section>
      <section class="shortcut-picker-section" aria-labelledby="shortcut-playlists-heading">
        <h3 id="shortcut-playlists-heading">最近常听</h3>
        <div v-if="playlistCandidates.length" class="shortcut-playlists">
          <button
            v-for="entry in playlistCandidates"
            :key="entry.key"
            type="button"
            :disabled="keys.includes(entry.key) && !canRemove(entry)"
            :aria-label="`${keys.includes(entry.key) ? '移除' : '添加'}歌单${entry.title}`"
            :aria-pressed="keys.includes(entry.key)"
            @click="toggle(entry)"
          >
            <Cover
              :url="entry.resource?.image"
              :alt="entry.title"
              :width="36"
              :height="36"
              :border-radius="5"
            />
            <span>{{ entry.title }}</span>
            <Icon
              :icon="keys.includes(entry.key) ? iconMinus : iconPlus"
              :width="18"
              :height="18"
            />
          </button>
        </div>
        <p v-else class="shortcut-picker-empty">播放过的歌单会出现在这里</p>
      </section>
    </Dialog>
  </div>
</template>
<style scoped>
.sidebar-shortcuts {
  padding: 0 16px;
  flex-shrink: 0;
}
.shortcut-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 24px;
  margin-bottom: 6px;
  padding: 0 14px;
  user-select: none;
}
.shortcut-header-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.5px;
  text-transform: uppercase;
  cursor: pointer;
  transition: color var(--motion-duration-fast) var(--motion-ease-standard);
}
.shortcut-header-toggle:hover {
  color: var(--text-main);
}
.shortcut-collapse-arrow {
  opacity: 0.5;
  transition: transform 0.2s ease;
}
.shortcut-add-btn {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  flex: none;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--icon-main);
  cursor: pointer;
  transition:
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard);
}
.shortcut-add-btn:hover {
  background: var(--control-hover-bg);
  color: var(--text-main);
}
.shortcut-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 1600px;
  overflow: hidden;
  opacity: 1;
  transition:
    max-height 0.25s ease,
    opacity 0.2s ease;
}
.shortcut-list.is-hidden {
  max-height: 0;
  opacity: 0;
  pointer-events: none;
}
.shortcut-card,
.shortcut-add {
  min-width: 0;
  border-radius: var(--radius-item);
}
/* 快捷入口与菜单行同构：整行可点，图标与文字常显 */
.shortcut-card {
  position: relative;
  color: var(--color-text-main);
  cursor: grab;
  transition: background-color var(--motion-duration-normal) var(--motion-ease-standard);
}
.shortcut-card:active {
  cursor: grabbing;
}
.shortcut-card:not(.is-active):is(:hover, :has(:focus-visible)) {
  background: var(--row-hover-bg);
}
.shortcut-card.is-active {
  background: var(--control-active-bg);
  color: var(--color-primary-text);
}
.shortcut-activate {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  min-width: 0;
  min-height: 36px;
  padding: 8px 14px;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: inherit;
  cursor: inherit;
  font-size: 14px;
  font-weight: 400;
  line-height: 20px;
  text-align: left;
}
.shortcut-card.has-remove .shortcut-activate {
  padding-right: 38px;
}
.shortcut-icon {
  flex: none;
  color: var(--icon-main);
  transition: color var(--motion-duration-normal) var(--motion-ease-standard);
}
.shortcut-card:is(:hover, :has(:focus-visible)) .shortcut-icon {
  color: var(--color-text-main);
}
.shortcut-card.is-active .shortcut-icon {
  color: var(--color-primary-text);
}
.shortcut-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  line-height: 20px;
}
.shortcut-card.is-active .shortcut-label {
  font-weight: 600;
}
.shortcut-remove {
  --button-height: 24px;
  position: absolute;
  top: 50%;
  right: 8px;
  transform: translateY(-50%);
  display: grid;
  place-items: center;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  opacity: 0;
  pointer-events: none;
  cursor: pointer;
  transition:
    opacity var(--motion-duration-fast) var(--motion-ease-standard),
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard);
}
.shortcut-card:is(:hover, :has(:focus-visible)) .shortcut-remove {
  opacity: 1;
  pointer-events: auto;
}
.shortcut-remove:hover {
  background: var(--control-active-bg);
  color: var(--text-main);
}
/* 折叠态（rail）保留 38px 图标式添加入口 */
.shortcut-add {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  flex: none;
  padding: 0;
  border: 1px dashed var(--border-strong);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition:
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard);
}
.shortcut-add:hover {
  background: var(--control-hover-bg);
  color: var(--text-main);
}
.shortcut-activate:disabled {
  cursor: default;
  opacity: 0.5;
}
/* 折叠态：与 rail 菜单一致的 38px 图标行 */
.is-collapsed {
  padding: 0 10px;
}
.is-collapsed .shortcut-list {
  align-items: center;
  gap: 6px;
}
.is-collapsed .shortcut-card {
  width: 38px;
  height: 38px;
}
.is-collapsed .shortcut-activate {
  width: 100%;
  height: 100%;
  min-height: 0;
  padding: 0;
  justify-content: center;
  gap: 0;
}
.is-collapsed .shortcut-card.has-remove .shortcut-activate {
  padding-right: 0;
}
.is-collapsed .shortcut-label {
  display: none;
}
@media (prefers-reduced-motion: reduce) {
  .shortcut-card,
  .shortcut-icon,
  .shortcut-remove,
  .shortcut-add,
  .shortcut-list,
  .shortcut-collapse-arrow,
  .shortcut-add-btn,
  .shortcut-header-toggle {
    transition: none;
  }
}
@media (hover: none) {
  .shortcut-remove {
    opacity: 1;
    pointer-events: auto;
  }
}
</style>
<style>
.dialog-content.shortcut-picker {
  top: 12px;
  bottom: 12px;
  right: auto;
  height: calc(100vh - 24px);
  max-height: none;
  max-width: calc(100vw - 24px);
  margin: 0;
  padding: 24px 0 24px 24px;
}
.shortcut-reset {
  border-radius: var(--radius-control);
  font-size: 12px;
}
.shortcut-picker-section {
  margin-top: 30px;
}
.shortcut-picker-section h3 {
  margin-bottom: 16px;
  font-size: 17px;
  font-weight: 600;
}
.shortcut-functions-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
  font-size: 17px;
  font-weight: 600;
}
.shortcut-artists {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.shortcut-artists button {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 30px 8px 14px;
  min-width: 0;
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
}
.shortcut-artists .shortcut-resource-label {
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: center;
}
.shortcut-resource-action {
  position: absolute;
  top: 12px;
  right: 12px;
  color: var(--text-secondary);
}
.shortcut-playlists {
  display: grid;
  gap: 4px;
}
.shortcut-playlists button {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  padding: 10px;
  border-radius: var(--radius-control);
  text-align: left;
}
.shortcut-playlists span {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.shortcut-playlists .cover-container {
  flex-shrink: 0;
}
.shortcut-playlists button > svg {
  flex-shrink: 0;
  color: var(--text-secondary);
}
.shortcut-picker-empty {
  padding: 18px 0;
  color: var(--text-secondary);
  font-size: 13px;
}
.shortcut-picker button {
  cursor: pointer;
}
.shortcut-picker button:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}
.shortcut-picker :is(.shortcut-artists, .shortcut-playlists, .shortcut-candidates) button:hover {
  background: var(--control-hover-bg);
}
.shortcut-picker button[aria-pressed='true'] {
  color: var(--text-secondary);
}
.shortcut-candidates {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.shortcut-candidates button {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 15px;
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
  text-align: left;
}
.shortcut-candidates button span {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.shortcut-candidates small {
  display: block;
  font-size: 11px;
  color: var(--text-secondary);
}
.shortcut-candidates button:disabled {
  color: var(--text-secondary);
  cursor: default;
}
</style>
