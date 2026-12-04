<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch, shallowRef } from 'vue';
import { useRouter } from 'vue-router';
import type { Song } from '@/models/song';
import type { SetPlaybackQueueOptions } from '@/stores/playlist';
import { formatDuration } from '@/utils/format';
import SongCard from './SongCard.vue';
import SongListSkeletonRows from './SongListSkeletonRows.vue';
import { iconPlay, iconPause } from '@/icons';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { isTransientPlaybackQueue, usePlaylistStore } from '@/stores/playlist';
import { useToastStore } from '@/stores/toast';
import { buildSongListGridTemplate } from './songListLayout';
import { isPlayableSong, formatSongInfoText } from '@/utils/song';
import {
  playSongInContext,
  queueAndPlaySong,
  replaceQueueAndPlay,
  addSongToPlayNext,
  addSongToPlayLast,
} from '@/utils/playback';
import Button from '@/components/ui/Button.vue';
import HighlightedText from '@/components/ui/HighlightedText.vue';
import AddToPlaylistDialog from '@/components/music/AddToPlaylistDialog.vue';
import { useUserStore } from '@/stores/user';
import { useScrollContainer } from '@/composables/usePageScroll';
import { useVirtualList } from '@/composables/useVirtualList';
import { songContextMenuExtensions } from './songContextMenuExtensions';
import { copyShareTarget, createSongShareTarget } from '@/utils/share';

interface Props {
  songs: Song[];
  contextSongs?: Song[];
  loading?: boolean;
  showIndex?: boolean;
  showCover?: boolean;
  showAlbum?: boolean;
  showDuration?: boolean;
  rowPaddingClass?: string;
  activeId?: string | number;
  searchQuery?: string;
  parentPlaylistId?: string | number;
  enableRemoveFromPlaylist?: boolean;
  onSongDoubleTapPlay?: (song: Song) => void | Promise<void>;
  onRemovedFromPlaylist?: (song: Song) => void;
  enableDefaultDoubleTapPlay?: boolean;
  itemKeyField?: 'id' | 'historyKey';
  active?: boolean;
  queueOptions?: SetPlaybackQueueOptions;
  queueFilteredInvalidCount?: number;
  showLyricColumn?: boolean;
  /** 是否在行内展示搜索呈现（歌名括号后缀与副标题色块，仅搜索结果开启） */
  showAuxiliary?: boolean;
  stickySelector?: string;
  disableInternalFilter?: boolean;
  /** 正在退场的歌曲 historyKey（播放历史页面两阶段动画） */
  promotedKey?: string | null;
  /** 正在被删除的歌曲 historyKey 集合（播放历史页面删除退场动画） */
  removingKeys?: Set<string>;
  loadingRowCount?: number;
  contextMenuItems?: SongListContextMenuItem[];
}

interface SongListContextMenuItem {
  id: string;
  label: string;
  danger?: boolean;
  visible?: (song: Song) => boolean;
  enabled?: (song: Song) => boolean;
  onSelect: (song: Song) => void | Promise<void>;
}

const props = withDefaults(defineProps<Props>(), {
  loading: false,
  showIndex: true,
  showCover: true,
  showAlbum: true,
  showDuration: true,
  rowPaddingClass: '',
  searchQuery: '',
  parentPlaylistId: '',
  enableRemoveFromPlaylist: false,
  enableDefaultDoubleTapPlay: false,
  itemKeyField: 'id',
  active: true,
  queueFilteredInvalidCount: 0,
  showLyricColumn: false,
  showAuxiliary: false,
  stickySelector: '',
  contextSongs: undefined,
  disableInternalFilter: false,
  promotedKey: null,
  removingKeys: undefined,
  loadingRowCount: 12,
  contextMenuItems: undefined,
});

// const emit = defineEmits<{
//   (e: 'more', song: Song): void;
// }>();

const playerStore = usePlayerStore();
const playlistStore = usePlaylistStore();
const settingStore = useSettingStore();
const toastStore = useToastStore();
const router = useRouter();

const readString = (value: unknown, fallback = ''): string => {
  if (value === undefined || value === null) return fallback;
  return String(value);
};

const getSongIdText = (song: Song) => readString(song.id);

// 缓存播放状态，避免每次渲染都访问 store
const isPlaying = ref(playerStore.isPlaying);
let playingStateTimer = 0;
const updatePlayingState = () => {
  if (!measurementActive.value || playingStateTimer) return;
  playingStateTimer = window.setTimeout(() => {
    playingStateTimer = 0;
    if (measurementActive.value) isPlaying.value = playerStore.isPlaying;
  }, 100);
};

const filteredSongsRef = shallowRef<Song[]>([]);
const queueContextSongs = computed(() => props.contextSongs ?? props.songs);
const normalizedSearchQuery = computed(() => props.searchQuery.trim().toLowerCase());
const hasSearchQuery = computed(() => normalizedSearchQuery.value.length > 0);

const updateFilteredSongs = () => {
  if (props.disableInternalFilter || !hasSearchQuery.value) {
    filteredSongsRef.value = props.songs;
    return;
  }
  const q = normalizedSearchQuery.value;
  filteredSongsRef.value = props.songs.filter(
    (s) =>
      s.title.toLowerCase().includes(q) ||
      s.artist.toLowerCase().includes(q) ||
      s.album?.toLowerCase().includes(q),
  );
};

watch(
  [() => props.songs, () => props.searchQuery, () => props.disableInternalFilter],
  updateFilteredSongs,
  { immediate: true },
);

const sourceSongsById = computed(() => {
  const map = new Map<string, Song>();
  props.songs.forEach((song) => {
    map.set(getSongIdText(song), song);
  });
  return map;
});

const contextSongsById = computed(() => {
  if (queueContextSongs.value === props.songs) return sourceSongsById.value;
  const map = new Map<string, Song>();
  queueContextSongs.value.forEach((song) => {
    map.set(getSongIdText(song), song);
  });
  return map;
});

const filteredSongsById = computed(() => {
  const map = new Map<string, Song>();
  filteredSongsRef.value.forEach((song) => {
    map.set(getSongIdText(song), song);
  });
  return map;
});

const filteredSongIndexMap = computed(() => {
  const map = new Map<string, number>();
  filteredSongsRef.value.forEach((song, index) => {
    map.set(getSongIdText(song), index);
  });
  return map;
});

const itemHeight = 60;
const overscan = 10;
const scrollContainerRef = useScrollContainer();
const {
  containerRef,
  measurementActive,
  visibleStart,
  visibleEnd,
  totalSize: totalHeight,
  offset: visibleOffset,
  scrollToIndex,
} = useVirtualList({
  itemCount: computed(() => filteredSongsRef.value.length),
  itemSize: itemHeight,
  overscan,
  active: computed(() => props.active),
  loading: computed(() => props.loading),
  scrollContainer: scrollContainerRef,
  cacheOffsets: true,
});

const list = computed(() => {
  if (!props.active)
    return [] as Array<{
      data: Song;
      index: number;
      idText: string;
      isActive: boolean;
      opacity: number;
    }>;
  const start = visibleStart.value;
  const end = visibleEnd.value;
  const source = filteredSongsRef.value;
  if (start === end || source.length === 0)
    return [] as Array<{
      data: Song;
      index: number;
      idText: string;
      isActive: boolean;
      opacity: number;
    }>;
  return source.slice(start, end).map((data, index) => ({
    data,
    index: start + index,
    idText: getSongIdText(data),
    isActive: getSongIdText(data) === activeIdText.value,
    opacity: rowOpacity(data),
  }));
});

const wrapperStyle = computed(() => ({
  height: `${totalHeight.value}px`,
  position: 'relative' as const,
}));

const visibleBlockStyle = computed(() => ({
  transform: `translateY(${visibleOffset.value}px)`,
}));

const rowGridTemplate = computed(() =>
  buildSongListGridTemplate({
    showIndex: props.showIndex,
    showAlbum: props.showAlbum,
    showDuration: props.showDuration,
    lyricColumn: props.showLyricColumn,
  }),
);

const isSongPlayable = (song: Song) => isPlayableSong(song);

const rowOpacity = (song: Song) => (isSongPlayable(song) ? 1 : 0.45);

const activeIdText = computed(() => readString(props.activeId));
const isActiveSong = (song: Song) => readString(song.id) === activeIdText.value;

const resolveNumericId = (value: unknown) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number.parseInt(String(value), 10);
  if (Number.isNaN(parsed) || parsed <= 0) return null;
  return parsed;
};

const isAlbumClickable = (song: Song) => {
  const albumId = resolveNumericId(song.albumId);
  return Boolean(albumId && (song.album ?? '').trim());
};

const albumMarkup = (song: Song) => song.highlights?.album ?? (song.album || '未知专辑');

const openAlbumDetail = (song: Song) => {
  const albumId = resolveNumericId(song.albumId);
  if (!albumId) return;
  router.push({
    name: 'album-detail',
    params: { id: String(albumId) },
  });
};

const handleTogglePlay = async (song: Song) => {
  if (isActiveSong(song)) {
    playerStore.togglePlay();
    return;
  }

  const target = sourceSongsById.value.get(getSongIdText(song)) ?? song;
  if ((queueContextSongs.value.length ?? 0) > 0 && props.queueOptions?.queueId) {
    if (settingStore.playbackQueueMode === 'context') {
      await replaceQueueAndPlay(
        playlistStore,
        playerStore,
        queueContextSongs.value,
        props.queueFilteredInvalidCount ?? 0,
        target,
        props.queueOptions,
      );
    } else {
      await playSongInContext(
        playlistStore,
        playerStore,
        target,
        queueContextSongs.value,
        props.queueFilteredInvalidCount ?? 0,
        props.queueOptions,
      );
    }
    return;
  }
  await queueAndPlaySong(playlistStore, playerStore, target, props.queueOptions);
};

const getScrollContainer = (): HTMLElement | null => scrollContainerRef.value;

let cachedStickyContainer: HTMLElement | null = null;
let cachedStickySelector = '';
let cachedStickyNodes: HTMLElement[] = [];
let cachedStickyOffset = 0;
let stickyOffsetFrame = 0;
let stickyOffsetDirty = true;

const clearStickyOffsetCache = () => {
  cachedStickyContainer = null;
  cachedStickySelector = '';
  cachedStickyNodes = [];
  cachedStickyOffset = 0;
  stickyOffsetDirty = true;
};

const getStickyOffset = (scrollContainer: HTMLElement): number => {
  const layerInset = scrollContainer.dataset.echoStickyInset;
  if (layerInset !== undefined) return Number(layerInset) || 0;
  const baseSelector = '.sliver-header-root, .song-list-sticky';
  const selector = props.stickySelector ? `${baseSelector}, ${props.stickySelector}` : baseSelector;
  if (cachedStickyContainer !== scrollContainer || cachedStickySelector !== selector) {
    cachedStickyContainer = scrollContainer;
    cachedStickySelector = selector;
    cachedStickyNodes = Array.from(scrollContainer.querySelectorAll<HTMLElement>(selector));
    stickyOffsetDirty = true;
  }
  if (!stickyOffsetDirty) return cachedStickyOffset;
  if (cachedStickyNodes.length === 0) {
    cachedStickyOffset = 0;
    stickyOffsetDirty = false;
    return cachedStickyOffset;
  }
  const containerTop = scrollContainer.getBoundingClientRect().top;
  let maxBottom = 0;
  cachedStickyNodes = cachedStickyNodes.filter((node) => node.isConnected);
  cachedStickyNodes.forEach((node) => {
    const bottom = node.getBoundingClientRect().bottom - containerTop;
    if (Number.isFinite(bottom) && bottom > maxBottom) {
      maxBottom = bottom;
    }
  });
  cachedStickyOffset = maxBottom;
  stickyOffsetDirty = false;
  return cachedStickyOffset;
};

const scheduleStickyOffsetRefresh = () => {
  stickyOffsetDirty = true;
  if (!measurementActive.value || stickyOffsetFrame) return;
  stickyOffsetFrame = requestAnimationFrame(() => {
    stickyOffsetFrame = 0;
    stickyOffsetDirty = true;
  });
};

const adjustActiveIntoView = () => {
  const scrollContainer = getScrollContainer();
  if (!measurementActive.value || props.loading || !scrollContainer || !activeIdText.value) return;
  const row = containerRef.value?.querySelector<HTMLElement>(
    `[data-song-row][data-song-id="${activeIdText.value}"]`,
  );
  if (!row) return;
  const containerRect = scrollContainer.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const stickyOffset = getStickyOffset(scrollContainer);
  const topLimit = containerRect.top + stickyOffset + 8;
  const bottomLimit = containerRect.bottom - 12;
  if (rowRect.top < topLimit) {
    const target = scrollContainer.scrollTop - (topLimit - rowRect.top);
    scrollContainer.scrollTo({
      top: Math.max(0, target),
      behavior: 'instant',
    });
    return;
  }
  if (rowRect.bottom > bottomLimit) {
    const target = scrollContainer.scrollTop + (rowRect.bottom - bottomLimit);
    scrollContainer.scrollTo({
      top: Math.max(0, target),
      behavior: 'instant',
    });
  }
};

const isActiveVisible = (): boolean => {
  const scrollContainer = getScrollContainer();
  if (!scrollContainer || !activeIdText.value) return false;
  const row = containerRef.value?.querySelector<HTMLElement>(
    `[data-song-row][data-song-id="${activeIdText.value}"]`,
  );
  if (!row) return false;
  const containerRect = scrollContainer.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const stickyOffset = getStickyOffset(scrollContainer);
  const topLimit = containerRect.top + stickyOffset + 8;
  const bottomLimit = containerRect.bottom - 12;
  return rowRect.top >= topLimit && rowRect.bottom <= bottomLimit;
};

let locationRevision = 0;
let locationFrame = 0;
const cancelLocation = () => {
  locationRevision++;
  if (locationFrame) cancelAnimationFrame(locationFrame);
  locationFrame = 0;
};

watch(
  [
    measurementActive,
    () => props.loading,
    activeIdText,
    () => props.songs,
    () => props.searchQuery,
    filteredSongsRef,
    scrollContainerRef,
    containerRef,
  ],
  cancelLocation,
  { flush: 'sync' },
);

const scrollToActive = async () => {
  cancelLocation();
  if (!measurementActive.value || props.loading || !activeIdText.value) return;
  if (isActiveVisible()) return;
  const songId = activeIdText.value;
  const index = filteredSongIndexMap.value.get(songId);
  const scrollContainer = getScrollContainer();
  const scrollerEl = containerRef.value;
  if (index === undefined || !scrollContainer || !scrollerEl) return;
  const revision = locationRevision;
  const isCurrent = () =>
    revision === locationRevision &&
    measurementActive.value &&
    !props.loading &&
    activeIdText.value === songId &&
    filteredSongIndexMap.value.get(songId) === index &&
    getScrollContainer() === scrollContainer &&
    containerRef.value === scrollerEl;

  scrollToIndex(index, 'instant');
  await nextTick();
  if (!isCurrent()) return;
  const containerRect = scrollContainer.getBoundingClientRect();
  const scrollerRect = scrollerEl.getBoundingClientRect();
  const scrollerOffset = scrollerRect.top - containerRect.top;
  const stickyOffset = getStickyOffset(scrollContainer);
  const targetTop =
    index * itemHeight + scrollContainer.scrollTop + scrollerOffset - stickyOffset - 8;
  scrollContainer.scrollTo({
    top: Math.max(0, targetTop),
    behavior: 'instant',
  });
  locationFrame = requestAnimationFrame(() => {
    locationFrame = 0;
    if (isCurrent()) adjustActiveIntoView();
  });
};

watch(
  () => playerStore.isPlaying,
  () => {
    updatePlayingState();
  },
);
isPlaying.value = playerStore.isPlaying;

onBeforeUnmount(() => {
  cancelLocation();
  if (playingStateTimer) clearTimeout(playingStateTimer);
  if (stickyOffsetFrame) cancelAnimationFrame(stickyOffsetFrame);
  clearStickyOffsetCache();
});

// ── 单例右键菜单 ──

const userStore = useUserStore();
const contextMenuOpen = ref(false);
const contextMenuTarget = ref<Song | null>(null);
const contextMenuTargetId = ref<string | null>(null);
const contextMenuRef = ref<HTMLElement | null>(null);
const contextMenuPosition = ref({ x: 0, y: 0 });
const showPlaylistDialog = ref(false);
const isPlaylistLoading = ref(false);
let contextMenuPoint: { x: number; y: number } | null = null;

const contextMenuStyle = computed(() => ({
  left: `${contextMenuPosition.value.x}px`,
  top: `${contextMenuPosition.value.y}px`,
}));

const selectablePlaylists = computed(() =>
  playlistStore.getCreatedPlaylists(userStore.info?.userid),
);

const addToPlaybackQueues = computed(() =>
  playlistStore.playbackQueueList.filter(
    (queue) =>
      !isTransientPlaybackQueue(queue.id) && Math.max(0, queue.songCount ?? queue.songs.length) > 0,
  ),
);

const contextMenuCanRemove = computed(() => {
  if (!props.enableRemoveFromPlaylist || !contextMenuTarget.value) return false;
  return playlistStore.isOwnedPlaylist(props.parentPlaylistId, userStore.info?.userid);
});

const extensionContextMenuItems = computed(() => {
  const song = contextMenuTarget.value;
  if (!song) return [];
  return songContextMenuExtensions.value.filter((item) => {
    try {
      return item.visible ? item.visible(song) : true;
    } catch {
      return false;
    }
  });
});

const pageContextMenuItems = computed(() => {
  const song = contextMenuTarget.value;
  if (!song) return [];
  return (props.contextMenuItems ?? []).filter((item) => {
    try {
      return item.visible ? item.visible(song) : true;
    } catch {
      return false;
    }
  });
});

const isExtensionContextItemEnabled = (item: (typeof extensionContextMenuItems.value)[number]) => {
  const song = contextMenuTarget.value;
  if (!song) return false;
  try {
    return item.enabled ? item.enabled(song) : true;
  } catch {
    return false;
  }
};

const isPageContextItemEnabled = (item: SongListContextMenuItem) => {
  const song = contextMenuTarget.value;
  if (!song) return false;
  try {
    return item.enabled ? item.enabled(song) : true;
  } catch {
    return false;
  }
};

const closeContextMenu = () => {
  contextMenuOpen.value = false;
};

const clearContextMenuTarget = () => {
  contextMenuTarget.value = null;
  contextMenuTargetId.value = null;
  contextMenuPoint = null;
};

const estimateContextMenuHeight = () => {
  const itemCount =
    6 +
    extensionContextMenuItems.value.length +
    pageContextMenuItems.value.length +
    (contextMenuCanRemove.value ? 1 : 0);
  const separatorCount =
    (extensionContextMenuItems.value.length > 0 ? 1 : 0) +
    (pageContextMenuItems.value.length > 0 ? 1 : 0) +
    (contextMenuCanRemove.value ? 1 : 0) +
    2;
  return Math.min(window.innerHeight - 104, 14 + itemCount * 36 + separatorCount * 9);
};

const updateContextMenuPosition = () => {
  if (!measurementActive.value || !contextMenuOpen.value || !contextMenuPoint) return;
  const menu = contextMenuRef.value;
  const width = menu?.offsetWidth || 180;
  const height = menu?.offsetHeight || estimateContextMenuHeight();
  const padding = 8;
  const bottomPadding = 96;
  const maxX = Math.max(padding, window.innerWidth - width - padding);
  const maxY = Math.max(padding, window.innerHeight - height - bottomPadding);
  contextMenuPosition.value = {
    x: Math.round(Math.min(Math.max(contextMenuPoint.x, padding), maxX)),
    y: Math.round(Math.min(Math.max(contextMenuPoint.y, padding), maxY)),
  };
};

const handleContextMenu = (event: MouseEvent) => {
  if (!measurementActive.value) return;
  const target = (event.target as HTMLElement)?.closest<HTMLElement>('[data-song-row]');
  if (!target) {
    event.preventDefault();
    closeContextMenu();
    clearContextMenuTarget();
    return;
  }
  const songId = target.dataset.songId;
  if (!songId) {
    event.preventDefault();
    closeContextMenu();
    clearContextMenuTarget();
    return;
  }
  const song =
    filteredSongsById.value.get(songId) ??
    sourceSongsById.value.get(songId) ??
    contextSongsById.value.get(songId);
  if (!song) {
    event.preventDefault();
    closeContextMenu();
    clearContextMenuTarget();
    return;
  }
  event.preventDefault();
  contextMenuPoint = { x: event.clientX, y: event.clientY };
  contextMenuPosition.value = contextMenuPoint;
  contextMenuTarget.value = song;
  contextMenuTargetId.value = songId;
  contextMenuOpen.value = true;
  void nextTick(updateContextMenuPosition);
};

const handleContextMenuAction = (action: () => void | Promise<void>) => {
  closeContextMenu();
  void action();
};

const handleDocumentPointerDown = (event: PointerEvent) => {
  if (!contextMenuOpen.value) return;
  const target = event.target as Node | null;
  if (target && contextMenuRef.value?.contains(target)) return;
  closeContextMenu();
};

const handleDocumentKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape' && contextMenuOpen.value) {
    event.preventDefault();
    closeContextMenu();
  }
};

const handleWindowViewportChange = (event: Event) => {
  // A long extension menu scrolls independently; only page/viewport changes dismiss it.
  if (event.type === 'scroll' && contextMenuRef.value?.contains(event.target as Node)) return;
  if (contextMenuOpen.value) closeContextMenu();
};

let releaseContextMenuResources: (() => void) | undefined;
const bindContextMenuResources = () => {
  const scrollContainer = scrollContainerRef.value;
  const previousOverflow = scrollContainer?.style.overflow ?? '';
  if (scrollContainer) scrollContainer.style.overflow = 'hidden';
  document.addEventListener('pointerdown', handleDocumentPointerDown, true);
  document.addEventListener('keydown', handleDocumentKeydown, true);
  window.addEventListener('resize', handleWindowViewportChange);
  window.addEventListener('scroll', handleWindowViewportChange, true);
  return () => {
    document.removeEventListener('pointerdown', handleDocumentPointerDown, true);
    document.removeEventListener('keydown', handleDocumentKeydown, true);
    window.removeEventListener('resize', handleWindowViewportChange);
    window.removeEventListener('scroll', handleWindowViewportChange, true);
    if (scrollContainer?.style.overflow === 'hidden') {
      scrollContainer.style.overflow = previousOverflow;
    }
  };
};

onBeforeUnmount(() => {
  closeContextMenu();
  releaseContextMenuResources?.();
  releaseContextMenuResources = undefined;
});

const ctxPlayNow = async () => {
  const song = contextMenuTarget.value;
  if (!song || !isPlayableSong(song)) return;
  if ((queueContextSongs.value.length ?? 0) > 0 && props.queueOptions?.queueId) {
    await playSongInContext(
      playlistStore,
      playerStore,
      song,
      queueContextSongs.value,
      props.queueFilteredInvalidCount ?? 0,
      props.queueOptions,
    );
    return;
  }
  await queueAndPlaySong(playlistStore, playerStore, song, props.queueOptions);
};

const ctxPlayNext = () => {
  const song = contextMenuTarget.value;
  if (!song || !isPlayableSong(song)) return;
  addSongToPlayNext(playlistStore, playerStore, song);
};

const ctxPlayLast = () => {
  const song = contextMenuTarget.value;
  if (!song || !isPlayableSong(song)) return;
  addSongToPlayLast(playlistStore, playerStore, song);
};

const ctxAddToPlaylist = async () => {
  showPlaylistDialog.value = true;
  if (playlistStore.userPlaylists.length === 0) {
    isPlaylistLoading.value = true;
    try {
      await playlistStore.fetchUserPlaylists();
    } catch {
      toastStore.loadFailed('歌单');
    } finally {
      isPlaylistLoading.value = false;
    }
  }
};

const ctxShareSong = async () => {
  const song = contextMenuTarget.value;
  if (!song) return;
  const target = createSongShareTarget(song);
  if (!target) return;
  try {
    await copyShareTarget(target);
    toastStore.actionCompleted('分享链接已复制');
  } catch {
    toastStore.actionFailed('复制分享链接');
  }
};

const formatSongInfo = (song: Song) => formatSongInfoText(song);

const ctxCopySongInfo = async () => {
  const song = contextMenuTarget.value;
  if (!song) return;
  const text = formatSongInfo(song);
  if (!text) return;
  try {
    const copied = window.electron?.share?.copy
      ? await window.electron.share.copy(text)
      : await navigator.clipboard.writeText(text).then(() => true);
    if (copied) toastStore.actionCompleted('歌曲信息已复制');
    else toastStore.actionFailed('复制歌曲信息');
  } catch {
    toastStore.actionFailed('复制歌曲信息');
  }
};

const ctxSelectPlaylist = async (listId: string | number) => {
  const song = contextMenuTarget.value;
  if (!song) return;
  try {
    const result = await playlistStore.addToPlaylist(String(listId), song);
    if (result === 'added') {
      toastStore.actionCompleted('添加成功');
      showPlaylistDialog.value = false;
      return;
    }
    if (result === 'exists') {
      toastStore.warning('歌单中已有此内容');
      showPlaylistDialog.value = false;
      return;
    }
    toastStore.actionFailed('添加到歌单');
  } catch {
    toastStore.actionFailed('添加到歌单');
  }
};

const ctxAddToQueue = (queueId?: string) => {
  const song = contextMenuTarget.value;
  if (!song) return;
  const options = queueId ? { queueId } : {};
  const addedCount = playlistStore.appendToPlaybackQueue?.([song], options) ?? 0;
  if (addedCount > 0) {
    toastStore.actionCompleted('已添加到队列');
  } else {
    toastStore.actionCompleted('歌曲已在队列中');
  }
  showPlaylistDialog.value = false;
};

const ctxRemoveFromPlaylist = async () => {
  const song = contextMenuTarget.value;
  if (!song || !props.parentPlaylistId) return;
  const success = await playlistStore.removeFromPlaylist(String(props.parentPlaylistId), song);
  if (success) {
    props.onRemovedFromPlaylist?.(song);
  }
};

const ctxExtensionAction = async (item: (typeof extensionContextMenuItems.value)[number]) => {
  const song = contextMenuTarget.value;
  if (!song || !isExtensionContextItemEnabled(item)) return;
  try {
    await item.onSelect(song);
  } catch {
    toastStore.actionFailed(item.label || '歌曲操作');
  }
};

const ctxPageContextAction = async (item: SongListContextMenuItem) => {
  const song = contextMenuTarget.value;
  if (!song || !isPageContextItemEnabled(item)) return;
  try {
    await item.onSelect(song);
  } catch {
    toastStore.actionFailed(item.label || '歌曲操作');
  }
};

// 仅菜单打开时订阅全局事件，并始终向原容器归还滚动样式。
watch(
  contextMenuOpen,
  (isOpen) => {
    releaseContextMenuResources?.();
    releaseContextMenuResources = undefined;
    if (!isOpen) {
      // 添加到歌单弹窗仍需要 target，仅移除行高亮。
      contextMenuTargetId.value = null;
      return;
    }
    if (!measurementActive.value) {
      closeContextMenu();
      return;
    }
    releaseContextMenuResources = bindContextMenuResources();
  },
  { flush: 'sync' },
);

watch(scrollContainerRef, closeContextMenu, { flush: 'sync' });
watch(
  measurementActive,
  (active) => {
    if (playingStateTimer) clearTimeout(playingStateTimer);
    playingStateTimer = 0;
    if (stickyOffsetFrame) cancelAnimationFrame(stickyOffsetFrame);
    stickyOffsetFrame = 0;
    clearStickyOffsetCache();
    if (active) {
      isPlaying.value = playerStore.isPlaying;
    } else {
      closeContextMenu();
      showPlaylistDialog.value = false;
    }
  },
  { flush: 'sync' },
);

watch([() => props.stickySelector, scrollContainerRef], () => {
  clearStickyOffsetCache();
  scheduleStickyOffsetRefresh();
});

watch(
  () => [props.active, props.loading, filteredSongsRef.value.length],
  () => {
    scheduleStickyOffsetRefresh();
  },
  { flush: 'post' },
);

defineExpose({ scrollToActive, filteredCount: computed(() => filteredSongsRef.value.length) });
</script>

<template>
  <div ref="containerRef" class="song-list-container" @contextmenu="handleContextMenu">
    <div
      v-if="!props.loading && filteredSongsRef.length > 0"
      :style="wrapperStyle"
      class="song-list-inner"
      :class="{ 'motion-content-enter': props.active }"
    >
      <div :style="visibleBlockStyle" class="will-change-transform">
        <div
          v-for="entry in list"
          :key="
            props.itemKeyField === 'historyKey'
              ? (entry.data.historyKey ?? entry.data.id)
              : entry.data.id
          "
          class="song-list-row group rounded-lg cursor-default content-visibility-auto"
          :style="{ height: `${itemHeight}px`, opacity: entry.opacity }"
          :class="{
            'is-active': entry.isActive,
            'is-context-target': contextMenuOpen && contextMenuTargetId === entry.idText,
            'is-leaving':
              (promotedKey != null && entry.data.historyKey === promotedKey) ||
              (entry.data.historyKey && removingKeys?.has(entry.data.historyKey)),
          }"
          :data-song-row="true"
          :data-song-id="entry.idText"
        >
          <div
            class="song-list-row-inner grid items-center w-full h-full"
            :class="props.rowPaddingClass"
            :style="{ gridTemplateColumns: rowGridTemplate }"
          >
            <div v-if="showIndex" class="flex items-center justify-start pl-2">
              <div class="relative w-4 h-4">
                <template v-if="entry.isActive">
                  <div
                    v-show="isPlaying"
                    class="absolute inset-0 flex items-center justify-center text-primary-text cursor-pointer"
                    @click.stop="handleTogglePlay(entry.data)"
                  >
                    <Icon :icon="iconPause" width="14" height="14" />
                  </div>
                  <div
                    v-show="!isPlaying"
                    class="absolute inset-0 flex items-center justify-center text-primary-text cursor-pointer"
                    @click.stop="handleTogglePlay(entry.data)"
                  >
                    <Icon :icon="iconPlay" width="14" height="14" />
                  </div>
                </template>
                <template v-else>
                  <span
                    class="absolute inset-0 flex items-center justify-center text-[12px] text-text-secondary transition-opacity group-hover:opacity-0"
                  >
                    {{ entry.index + 1 }}
                  </span>
                  <Icon
                    class="absolute inset-0 m-auto opacity-0 transition-opacity group-hover:opacity-100 text-text-main cursor-pointer"
                    :icon="iconPlay"
                    width="14"
                    height="14"
                    @click.stop="handleTogglePlay(entry.data)"
                  />
                </template>
              </div>
            </div>

            <div class="min-w-0">
              <SongCard
                :song="entry.data"
                :showCover="showCover"
                :showAlbum="false"
                :showDuration="false"
                :showMore="true"
                :showAuxiliary="props.showAuxiliary"
                :active="entry.isActive"
                :queueContext="queueContextSongs"
                :queueOptions="props.queueOptions"
                :queueFilteredInvalidCount="props.queueFilteredInvalidCount"
                :onDoubleTapPlay="props.onSongDoubleTapPlay"
                :enableDefaultDoubleTapPlay="props.enableDefaultDoubleTapPlay"
                variant="list"
              />
            </div>

            <Button
              v-if="showAlbum && !showLyricColumn"
              variant="unstyled"
              size="none"
              type="button"
              class="min-w-0 hidden md:block pr-3 text-[13px] text-left text-text-secondary truncate"
              :class="isAlbumClickable(entry.data) ? 'song-list-meta-link' : ''"
              :disabled="!isAlbumClickable(entry.data)"
              @click.stop="openAlbumDetail(entry.data)"
            >
              <HighlightedText :text="albumMarkup(entry.data)" />
            </Button>

            <div
              v-if="showLyricColumn && showAlbum"
              class="min-w-0 hidden md:block pr-3 text-[13px] text-left text-text-secondary truncate"
            >
              {{ entry.data.lyricSnippet || '' }}
            </div>

            <div
              v-if="showDuration"
              class="pl-2 text-[12px] text-text-secondary text-left whitespace-nowrap"
            >
              {{ formatDuration(entry.data.duration) }}
            </div>
          </div>
        </div>
      </div>
    </div>

    <SongListSkeletonRows
      v-if="props.loading"
      :row-count="props.loadingRowCount"
      :show-index="showIndex"
      :show-cover="showCover"
      :show-album="showAlbum"
      :show-duration="showDuration"
      :lyric-column="showLyricColumn"
      :row-padding-class="props.rowPaddingClass"
    />

    <!-- 暂无数据 -->
    <div
      v-else-if="filteredSongsRef.length === 0"
      class="py-20 text-center text-text-secondary text-[14px] italic"
    >
      {{ hasSearchQuery ? '未找到相关歌曲' : '暂无歌曲' }}
    </div>

    <!-- 单例添加到对话框 -->
    <AddToPlaylistDialog
      v-model:open="showPlaylistDialog"
      :playbackQueues="addToPlaybackQueues"
      :playlists="selectablePlaylists"
      :songs="contextMenuTarget ? [contextMenuTarget] : []"
      :loading="isPlaylistLoading"
      @selectQueue="ctxAddToQueue"
      :addPlaylist="ctxSelectPlaylist"
    />
  </div>

  <!-- 单例右键菜单（整个列表共享一个实例） -->
  <Teleport to="body">
    <div
      v-if="contextMenuOpen && contextMenuTarget"
      ref="contextMenuRef"
      class="song-context-menu"
      :style="contextMenuStyle"
      role="menu"
      @contextmenu.prevent
    >
      <button
        type="button"
        class="song-context-item"
        role="menuitem"
        @click="handleContextMenuAction(ctxPlayNow)"
      >
        立即播放
      </button>
      <button
        type="button"
        class="song-context-item"
        role="menuitem"
        @click="handleContextMenuAction(ctxPlayNext)"
      >
        下一首播放
      </button>
      <button
        type="button"
        class="song-context-item"
        role="menuitem"
        @click="handleContextMenuAction(ctxPlayLast)"
      >
        排队候播
      </button>
      <div class="song-context-separator"></div>
      <button
        type="button"
        class="song-context-item"
        role="menuitem"
        @click="handleContextMenuAction(ctxAddToPlaylist)"
      >
        添加到
      </button>
      <div v-if="extensionContextMenuItems.length > 0" class="song-context-separator"></div>
      <button
        v-for="item in extensionContextMenuItems"
        :key="item.id"
        type="button"
        class="song-context-item"
        :class="{ 'is-danger': item.danger }"
        :disabled="!isExtensionContextItemEnabled(item)"
        role="menuitem"
        @click="handleContextMenuAction(() => ctxExtensionAction(item))"
      >
        {{ item.label }}
      </button>
      <div v-if="pageContextMenuItems.length > 0" class="song-context-separator"></div>
      <button
        v-for="item in pageContextMenuItems"
        :key="item.id"
        type="button"
        class="song-context-item"
        :class="{ 'is-danger': item.danger }"
        :disabled="!isPageContextItemEnabled(item)"
        role="menuitem"
        @click="handleContextMenuAction(() => ctxPageContextAction(item))"
      >
        {{ item.label }}
      </button>
      <div v-if="contextMenuCanRemove" class="song-context-separator"></div>
      <button
        v-if="contextMenuCanRemove"
        type="button"
        class="song-context-item is-danger"
        role="menuitem"
        @click="handleContextMenuAction(ctxRemoveFromPlaylist)"
      >
        从歌单删除
      </button>
      <div class="song-context-separator"></div>
      <button
        type="button"
        class="song-context-item"
        role="menuitem"
        @click="handleContextMenuAction(ctxShareSong)"
      >
        分享
      </button>
      <button
        type="button"
        class="song-context-item"
        role="menuitem"
        @click="handleContextMenuAction(ctxCopySongInfo)"
      >
        复制信息
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
@reference "@/style.css";

.song-list-container {
  user-select: none;
  -webkit-user-select: none;
  width: 100%;
  min-height: 200px;
  contain: style;
}

.song-list-row {
  width: 100%;
  user-select: none;
  -webkit-user-select: none;
  contain: layout style paint;
  transition: background-color 0.15s ease;
}

.song-list-row-inner {
  box-sizing: border-box;
  user-select: none;
  -webkit-user-select: none;
}

.song-list-row:hover {
  background: var(--row-hover-bg);
}

.song-list-row.is-active {
  background: var(--row-selected-bg);
}

.song-list-row.is-context-target {
  background: var(--row-active-bg);
}

.song-list-row :deep(.song-card),
.song-list-row :deep(.song-content),
.song-list-row :deep(.song-title),
.song-list-row :deep(.song-subline),
.song-list-row :deep(img) {
  user-select: none;
  -webkit-user-select: none;
  -webkit-user-drag: none;
}

.song-list-meta-link {
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}

.song-list-meta-link:hover {
  color: var(--color-primary-text);
}

/* ─── 播放历史退场动画：缩小 + 降低透明度 ─── */
.song-list-row.is-leaving {
  animation: songRowExit 250ms cubic-bezier(0.4, 0, 0.2, 1) forwards;
  pointer-events: none;
}

@keyframes songRowExit {
  0% {
    opacity: 1;
    transform: scale(1);
  }
  100% {
    opacity: 0;
    transform: scale(0.85);
  }
}

.will-change-transform {
  will-change: transform;
}

.content-visibility-auto {
  content-visibility: auto;
}

:global(.song-context-menu) {
  position: fixed;
  box-sizing: border-box;
  width: max-content;
  min-width: min(180px, calc(100vw - 16px));
  max-width: calc(100vw - 16px);
  max-height: calc(100dvh - 104px);
  padding: 6px;
  border-radius: var(--radius-popover);
  background: var(--floating-surface-bg);
  -webkit-backdrop-filter: var(--floating-surface-filter);
  backdrop-filter: var(--floating-surface-filter);
  border: 1px solid var(--surface-outline);
  box-shadow: var(--shadow-elevated);
  display: flex;
  flex-direction: column;
  z-index: 1200;
  overflow-y: auto;
  overscroll-behavior: contain;
  outline: none;
  contain: paint;
  isolation: isolate;
  transform: translateZ(0);
  backface-visibility: hidden;
  animation: song-context-enter var(--motion-duration-fast) var(--motion-ease-standard);
}

:global(.song-context-item) {
  appearance: none;
  box-sizing: border-box;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  flex-shrink: 0;
  width: 100%;
  min-height: 36px;
  text-align: left;
  padding: 8px 10px;
  border-radius: var(--radius-control);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
  cursor: pointer;
  user-select: none;
  color: var(--color-text-main);
  box-shadow: none;
  transition:
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard),
    box-shadow var(--motion-duration-fast) var(--motion-ease-standard);
}

:global(.song-context-item:not(:disabled):hover) {
  background: var(--control-hover-bg);
  box-shadow: none;
}

:global(.song-context-item:not(:disabled):active) {
  background: var(--control-neutral-pressed-bg);
}

:global(.song-context-item.is-danger) {
  color: var(--control-danger-text);
}

:global(.song-context-item.is-danger:not(:disabled):hover) {
  background: var(--control-danger-hover-bg);
  box-shadow: none;
}

:global(.song-context-item.is-danger:not(:disabled):active) {
  background: var(--control-danger-pressed-bg);
}

:global(.song-context-item:not(:disabled):focus-visible),
:global(.song-context-item.is-danger:not(:disabled):focus-visible) {
  outline: none;
  box-shadow: inset 0 0 0 1px var(--color-primary-text);
}

:global(.song-context-item:disabled) {
  cursor: not-allowed;
  opacity: 0.5;
}

:global(.song-context-separator) {
  flex-shrink: 0;
  border: 0;
  border-top: 1px solid var(--border-subtle);
  margin: 4px 6px;
}

@keyframes song-context-enter {
  from {
    opacity: 0;
    transform: translate3d(0, 4px, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}

@media (prefers-reduced-motion: reduce) {
  :global(.song-context-menu) {
    animation: none;
  }
  :global(.song-context-item) {
    transition: none;
  }
}
</style>
