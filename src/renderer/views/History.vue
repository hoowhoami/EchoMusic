<script setup lang="ts">
import { useRouteTabs } from '@/composables/useRouteTabs';
import PageStickyHeader from '@/components/ui/PageStickyHeader.vue';
defineOptions({ name: 'history' });
import {
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  onActivated,
  onDeactivated,
  reactive,
  ref,
  watch,
} from 'vue';
import { useRoute } from 'vue-router';
import { usePlaylistStore } from '@/stores/playlist';
import type { Song } from '@/models/song';
import { usePlayerStore } from '@/stores/player';
import { resumeRecordForScope } from '@/stores/player/resume';
import { useSettingStore } from '@/stores/setting';
import { useThemeStore } from '@/stores/theme';
import { createThemedIconCoverUrl } from '@/utils/cover';
import { useHistoryStore } from '@/stores/historyStore';
import { useHistoryOnlineStore } from '@/stores/historyOnlineStore';
import { useHistoryRecentStore } from '@/stores/historyRecentStore';
import { useUserStore } from '@/stores/user';
import { historyGroupKey, mergeRecentHistory, resolveCloudSongId } from '@/utils/cloudHistory';
import { captureUserSession, userSessionSources } from '@/utils/userSession';
import { registerSongContextMenuExtension } from '@/components/music/songContextMenuExtensions';
import SliverHeader from '@/components/music/DetailPageSliverHeader.vue';
import ActionRow from '@/components/music/DetailPageActionRow.vue';
import SongList from '@/components/music/SongList.vue';
import SongListHeader from '@/components/music/SongListHeader.vue';
import SongSearchInput from '@/components/music/SongSearchInput.vue';
import ResumeScopeTable from '@/components/music/ResumeScopeTable.vue';
import BatchActionDrawer from '@/components/music/BatchActionDrawer.vue';
import type { SortField, SortOrder } from '@/components/music/SongListHeader.vue';
import {
  iconClock,
  iconCurrentLocation,
  iconList,
  iconPlay,
  iconSearch,
  iconShare,
  iconTrash,
} from '@/icons';
import { replaceQueueAndPlay } from '@/utils/playback';
import Button from '@/components/ui/Button.vue';
import Badge from '@/components/ui/Badge.vue';
import Dialog from '@/components/ui/Dialog.vue';
import Select from '@/components/ui/Select.vue';
import { useToastStore } from '@/stores/toast';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import { filterSongsByQuery, sortSongs } from '@/utils/songList';
import { getCurrentSharerName } from '@/utils/share';
import { createHistoryStatsShare } from '@/composables/useHistoryStatsShare';
import Tabs from '@/components/ui/Tabs.vue';
import TabsList from '@/components/ui/TabsList.vue';
import TabsTrigger from '@/components/ui/TabsTrigger.vue';
import TabsContent from '@/components/ui/TabsContent.vue';
import HistoryStatsContent from '@/components/history/stats/HistoryStatsContent.vue';
import { buildHistoryStats, resolveSongId } from '../../shared/historyStats';
import { useStickyTabsLayout } from '@/composables/useStickyTabsLayout';
import { useTabDoubleClickTop, type PageScrollHandle } from '@/composables/useTabDoubleClickTop';

const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const toastStore = useToastStore();
const themeStore = useThemeStore();
const historyStore = useHistoryStore();
const onlineStore = useHistoryOnlineStore();
const recentStore = useHistoryRecentStore();
const route = useRoute();
const userStore = useUserStore();
const metadataActive = ref(true);
let metadataGeneration = 0;
let metadataDisposed = false;
watch(
  [() => historyStore.entries, () => route.name, metadataActive, ...userSessionSources(userStore)],
  () => {
    const generation = ++metadataGeneration;
    if (metadataDisposed || !metadataActive.value || route.name !== 'history') return;
    const ownsSession = captureUserSession(userStore);
    void historyStore.completeMetadata(
      () =>
        !metadataDisposed &&
        metadataActive.value &&
        route.name === 'history' &&
        generation === metadataGeneration &&
        ownsSession(),
    );
  },
  { immediate: true },
);
onActivated(() => {
  metadataActive.value = true;
  if (pageActive.value) return;
  pageActive.value = true;
  syncOnlineSources(false);
});
onDeactivated(() => {
  metadataActive.value = false;
  metadataGeneration++;
  pageActive.value = false;
  syncOnlineSources(false);
});

/** 动画状态：切歌置顶时触发列表滚动效果 */
const animatingList = ref(false);
let animTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => historyStore.playRecordVersion,
  () => {
    if (animTimer !== null) clearTimeout(animTimer);
    animatingList.value = false;
    // 在下一帧启动动画，确保 CSS class 被移除后重新应用
    requestAnimationFrame(() => {
      animatingList.value = true;
      animTimer = setTimeout(() => {
        animatingList.value = false;
        animTimer = null;
      }, 300);
    });
  },
);

const searchQuery = ref('');
const showBatchDrawer = ref(false);
const showSingleRemoveDialog = ref(false);
const pendingRemoveGroup = ref('');
const singleRemoveSubmitted = ref(false);
const batchRemoveSubmitted = ref(false);

const songListRef = ref<{ scrollToActive?: () => Promise<boolean> } | null>(null);
const rankListRef = ref<{ scrollToActive?: () => Promise<boolean> } | null>(null);
const sliverHeaderRef = ref<{ currentHeight?: number } | null>(null);
const { tabsTop, tabsMinHeight } = useStickyTabsLayout(sliverHeaderRef);
const sortField = ref<SortField | null>(null);
const sortOrder = ref<SortOrder>(null);
const rankSortField = ref<SortField | null>(null);
const rankSortOrder = ref<SortOrder>(null);
const {
  state: { tab: activeTab, period: rankPeriod },
  select: selectTabs,
} = useRouteTabs({
  tab: ['songs', 'album', 'audiobook', 'artist', 'playlist', 'rank', 'stats'],
  period: ['week', 'all'],
});
const historyStatsRef = ref<{ $el: HTMLElement } | null>(null);

const pageActive = ref(true);
const isRankTab = computed(() => activeTab.value === 'rank');
const allTimeSelected = computed(() => rankPeriod.value === 'all');
const rankKind = computed<0 | 1>(() => (allTimeSelected.value ? 1 : 0));
const rankSource = computed(() => (allTimeSelected.value ? onlineStore.all : onlineStore.week));
const rankPeriodOptions = [
  { label: '最近7天', value: 'week' },
  { label: '全部时间', value: 'all' },
];

/** 根据当前页签与页签可见性激活/刷新对应的云端来源（与 Next 的 setActive / refresh 对齐） */
const syncOnlineSources = (refresh: boolean) => {
  const active = pageActive.value;
  const songsTab = active && activeTab.value === 'songs';
  if (songsTab) {
    if (refresh) onlineStore.refreshCloud();
    else onlineStore.setCloudActive(true);
  } else {
    onlineStore.setCloudActive(false);
  }
  const rankTab = active && activeTab.value === 'rank';
  const wants: Record<0 | 1, boolean> = {
    0: rankTab && !allTimeSelected.value,
    1: rankTab && allTimeSelected.value,
  };
  for (const kind of [0, 1] as const) {
    if (wants[kind]) {
      if (refresh) onlineStore.refreshRank(kind);
      else onlineStore.setRankActive(kind, true);
    } else {
      onlineStore.setRankActive(kind, false);
    }
  }
};

watch([activeTab, rankPeriod], () => {
  if (pageActive.value) syncOnlineSources(false);
});
watch(
  userSessionSources(userStore),
  () => {
    if (pageActive.value) syncOnlineSources(false);
  },
  { flush: 'sync' },
);

const handleTabChange = (value: string | number) => {
  const next = String(value);
  void selectTabs({ tab: next });
};

const handlePeriodChange = (value: string | number | Array<string | number>) => {
  if (value !== 'week' && value !== 'all') return;
  void selectTabs({ period: value });
};

const pageScrollRef = ref<PageScrollHandle | null>(null);
const { onTabPointerDown, onTabDoubleClick } = useTabDoubleClickTop(() => pageScrollRef.value);
const tabsStripRef = ref<HTMLElement | null>(null);
let tabsResizeObserver: ResizeObserver | null = null;

/** 窄窗口下页签栏横向溢出时的兜底：把当前页签滚入可见区域，避免选中项被裁掉 */
const revealActiveTab = async () => {
  await nextTick();
  const strip = tabsStripRef.value;
  if (!strip) return;
  const active = strip.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
  if (!active) return;
  const stripRect = strip.getBoundingClientRect();
  const tabRect = active.getBoundingClientRect();
  if (tabRect.left < stripRect.left) {
    strip.scrollLeft -= stripRect.left - tabRect.left;
  } else if (tabRect.right > stripRect.right) {
    strip.scrollLeft += tabRect.right - stripRect.right;
  }
};

/** 页签栏横向溢出时，把纵向滚轮转换为横向滚动，方便直接滚到被遮住的页签 */
const handleTabsWheel = (event: WheelEvent) => {
  const strip = tabsStripRef.value;
  if (!strip || strip.scrollWidth <= strip.clientWidth) return;
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  event.preventDefault();
  strip.scrollLeft += event.deltaY;
};
watch(activeTab, () => {
  void revealActiveTab();
});

/** 四张续播表各自的行数，用来渲染 tab 角标。 */
const resumeCounts = computed(() => {
  const counts: Record<'album' | 'audiobook' | 'artist' | 'playlist', number> = {
    album: 0,
    audiobook: 0,
    artist: 0,
    playlist: 0,
  };
  playerStore.resumeScopes.forEach((scope) => {
    const record = resumeRecordForScope(playerStore.$state, scope);
    if (!record || record.position <= 0) return;
    counts[scope.kind] += 1;
  });
  return counts;
});

type ResumeKind = 'album' | 'audiobook' | 'artist' | 'playlist';

const RESUME_KINDS: ResumeKind[] = ['album', 'audiobook', 'artist', 'playlist'];

/** 四个续播 tab 的称呼、hero 描述与计数单位。 */
const RESUME_TAB_META: Record<ResumeKind, { label: string; description: string; unit: string }> = {
  album: {
    label: '专辑',
    description: '记录专辑页的播放进度，一点即回。',
    unit: '张专辑',
  },
  audiobook: {
    label: '有声',
    description: '记录有声页的播放进度，一点即回。',
    unit: '张有声',
  },
  artist: {
    label: '歌手',
    description: '记录歌手页的播放进度，一点即回。',
    unit: '位歌手',
  },
  playlist: {
    label: '歌单',
    description: '记录歌单页的播放进度，一点即回。',
    unit: '个歌单',
  },
};

const resumeKind = computed<ResumeKind | null>(() =>
  RESUME_KINDS.includes(activeTab.value as ResumeKind) ? (activeTab.value as ResumeKind) : null,
);

/** 每个续播 tab 各记一份搜索词，切 tab 不会互相冲掉。 */
const resumeQueries = reactive<Record<ResumeKind, string>>({
  album: '',
  audiobook: '',
  artist: '',
  playlist: '',
});

const resumeQuery = computed({
  get: () => (resumeKind.value ? resumeQueries[resumeKind.value] : ''),
  set: (value: string) => {
    if (resumeKind.value) resumeQueries[resumeKind.value] = value;
  },
});

const albumTableRef = ref<InstanceType<typeof ResumeScopeTable> | null>(null);
const audiobookTableRef = ref<InstanceType<typeof ResumeScopeTable> | null>(null);
const artistTableRef = ref<InstanceType<typeof ResumeScopeTable> | null>(null);
const playlistTableRef = ref<InstanceType<typeof ResumeScopeTable> | null>(null);

const activeResumeTable = computed(() => {
  if (resumeKind.value === 'album') return albumTableRef.value;
  if (resumeKind.value === 'audiobook') return audiobookTableRef.value;
  if (resumeKind.value === 'artist') return artistTableRef.value;
  if (resumeKind.value === 'playlist') return playlistTableRef.value;
  return null;
});

const resumeHero = computed(() => {
  const kind = resumeKind.value;
  if (!kind) return null;
  return {
    description: RESUME_TAB_META[kind].description,
    unit: RESUME_TAB_META[kind].unit,
    count: resumeCounts.value[kind],
  };
});

const resumeEmpty = computed(
  () => resumeKind.value !== null && resumeCounts.value[resumeKind.value] === 0,
);

const openResumeBatch = () => {
  activeResumeTable.value?.openBatch();
};

const openResumeClearDialog = () => {
  activeResumeTable.value?.openClearDialog();
};

const locateResumeCurrent = () => {
  activeResumeTable.value?.locateCurrent();
};

/** 续播清空入口与弹窗标题保持「清空XX续播」的统一口径 */
const resumeClearLabel = computed(() => {
  const kind = resumeKind.value;
  return kind ? `清空${RESUME_TAB_META[kind].label}续播` : '清空续播';
});

const resumeSecondaryActions = computed(() => [
  {
    icon: iconList,
    label: '批量',
    onTap: openResumeBatch,
    disabled: resumeEmpty.value,
  },
  {
    icon: iconTrash,
    label: resumeClearLabel.value,
    onTap: openResumeClearDialog,
    disabled: resumeEmpty.value,
  },
]);

const resumeSearchPlaceholder = computed(() =>
  resumeKind.value ? `搜索${RESUME_TAB_META[resumeKind.value].label}...` : '搜索...',
);

const localEntriesForMerge = computed(() =>
  historyStore.entries.map((entry) => {
    const song = {
      ...entry.song,
      lastPlayedAt: entry.lastPlayedAt,
      playCount: entry.playCount,
      historyKey: entry.historyKey,
    };
    return { song, lastPlayedAt: entry.lastPlayedAt, historyKey: entry.historyKey };
  }),
);

// 本机与云端记录合并：按曲目身份归并、按最近播放时间倒序；云端不参与本机统计
const mergedEntries = computed(() =>
  mergeRecentHistory(localEntriesForMerge.value, onlineStore.cloud.records),
);
const songs = computed(() => mergedEntries.value.map((entry) => entry.song));

// 听歌排行：周榜（0）/ 总榜（1），沿用来源顺序，支持搜索与表头排序
const rankItems = computed(() => (isRankTab.value ? rankSource.value.items : []));
const rankSongsAll = computed(() =>
  rankItems.value.map((item) => ({
    ...item.song,
    ...(item.listenCount !== undefined ? { listenCount: item.listenCount } : {}),
  })),
);
const rankQueries = reactive<Record<'week' | 'all', string>>({ week: '', all: '' });
const activeRankQueryKey = computed<'week' | 'all'>(() => (allTimeSelected.value ? 'all' : 'week'));
const rankSearchQuery = computed({
  get: () => rankQueries[activeRankQueryKey.value],
  set: (value: string) => {
    rankQueries[activeRankQueryKey.value] = value;
  },
});
const activeSearchQuery = computed({
  get: () => (isRankTab.value ? rankSearchQuery.value : searchQuery.value),
  set: (value: string) => {
    if (isRankTab.value) rankSearchQuery.value = value;
    else searchQuery.value = value;
  },
});

const activeSongId = computed(() => playerStore.currentTrackId ?? undefined);

// 统计快照：逐行对齐 EchoMusicNext buildStats 的口径（见 src/shared/historyStats.ts）
// 已记录时长取独立聚合的终身累计，不随历史裁剪/删除/清空变化
const historyStats = computed(() =>
  buildHistoryStats(historyStore.entries, historyStore.listenedTotalMs),
);
// 按 loadState 判加载中：没有 storage / 读失败时 hydrated 永远是 false，
// 拿 hydrated 当判据会让统计区永久停在骨架屏。
const statsLoading = computed(
  () =>
    historyStore.entries.length === 0 &&
    (historyStore.loadState === 'idle' || historyStore.loadState === 'loading'),
);
const statsErrorMessage = computed(() =>
  historyStore.loadState === 'unavailable' ? '本地存储不可用，暂时读不到播放历史' : '',
);
const retryStats = () => {
  void historyStore.hydrate();
};

/** 播放统计区中的歌曲（hero「再听一次」与 Top 歌曲 tile 共用）：按 historyKey 精确定位，避免同号不同组串歌 */
const playStatSong = async (key: string) => {
  const entry = historyStore.entries.find((item) => item.historyKey === key);
  if (!entry) return;
  await replaceQueueAndPlay(playlistStore, playerStore, [entry.song], 0, entry.song, {
    queueId: 'queue:history',
    title: '播放历史',
    subtitle: '',
    type: 'history',
    dynamic: false,
  });
};

const songCount = computed(() => songs.value.length);
const activePlayableCount = computed(() =>
  isRankTab.value ? rankSongsAll.value.length : songCount.value,
);
const displayedCountLabel = computed(() => `${activePlayableCount.value}`);

const historyCoverUrl = computed(() => createThemedIconCoverUrl(themeStore.sourceColor, iconClock));

const rankListenTotal = computed(() => {
  const value = rankSource.value.summary.listen_total;
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
});
const historyTitle = computed(() => (isRankTab.value ? '我的听歌排行' : '播放历史'));
const headerDescription = computed(() => {
  if (resumeHero.value) return resumeHero.value.description;
  if (isRankTab.value) {
    return rankListenTotal.value !== null
      ? `${rankSongsAll.value.length} 首歌曲 · 云端累计听歌 ${rankListenTotal.value} 次，最多展示 120 首。`
      : '酷狗云端听歌排行，最多展示 120 首歌曲。';
  }
  if (activeTab.value === 'stats') return '统计仅包含本机记录的播放次数与收听时长。';
  if (recentStore.deleting) return '正在移除播放历史…';
  if (onlineStore.cloud.loading) return '正在合并云端记录 · 本机播放会即时显示';
  return '本机与云端记录合并，按最近播放时间展示。';
});

const cloudErrorText = computed(() => recentStore.errorMessage || onlineStore.cloud.errorMessage);
const rankErrorText = computed(() => rankSource.value.errorMessage);
const songsLoading = computed(
  () =>
    songCount.value === 0 &&
    (onlineStore.cloud.loading ||
      historyStore.loadState === 'idle' ||
      historyStore.loadState === 'loading'),
);
const retryCloudHistory = () => {
  if (recentStore.retryAvailable) {
    void recentStore.retryDeletion();
    return;
  }
  void onlineStore.retryCloud();
};
const retryRank = () => {
  void onlineStore.retryRank(rankKind.value);
};

const handleSort = (field: SortField) => {
  if (sortField.value === field) {
    if (sortOrder.value === 'asc') {
      sortOrder.value = 'desc';
    } else if (sortOrder.value === 'desc') {
      sortField.value = null;
      sortOrder.value = null;
    }
  } else {
    sortField.value = field;
    sortOrder.value = 'asc';
  }
};

const sortedSongs = computed(() => {
  return sortSongs(songs.value, sortField.value, sortOrder.value, {
    indexSource: songs.value,
  });
});
const displayedSongs = computed(() => filterSongsByQuery(sortedSongs.value, searchQuery.value));

const handleRankSort = (field: SortField) => {
  if (rankSortField.value === field) {
    if (rankSortOrder.value === 'asc') {
      rankSortOrder.value = 'desc';
    } else if (rankSortOrder.value === 'desc') {
      rankSortField.value = null;
      rankSortOrder.value = null;
    }
  } else {
    rankSortField.value = field;
    rankSortOrder.value = 'asc';
  }
};
const rankSortedSongs = computed(() =>
  sortSongs(rankSongsAll.value, rankSortField.value, rankSortOrder.value, {
    indexSource: rankSongsAll.value,
  }),
);
const rankDisplayedSongs = computed(() =>
  filterSongsByQuery(rankSortedSongs.value, rankSearchQuery.value),
);
const activeSortField = computed(() => (isRankTab.value ? rankSortField.value : sortField.value));
const activeSortOrder = computed(() => (isRankTab.value ? rankSortOrder.value : sortOrder.value));
const handleActiveSort = (field: SortField) => {
  if (isRankTab.value) handleRankSort(field);
  else handleSort(field);
};

const rankQueueOptions = computed(() => ({
  queueId: `queue:history:${rankKind.value}`,
  title: '听歌排行',
  subtitle: '',
  type: 'history' as const,
  dynamic: false,
}));
const activeQueueOptions = computed(() =>
  isRankTab.value
    ? rankQueueOptions.value
    : {
        queueId: 'queue:history',
        title: '播放历史',
        subtitle: '',
        type: 'history' as const,
        dynamic: false,
      },
);
const activeDisplayedSongs = computed(() =>
  isRankTab.value ? rankDisplayedSongs.value : displayedSongs.value,
);

const handleSongDoubleTapPlay = async (song: Song) => {
  const queueSongs = activeDisplayedSongs.value.slice() as Song[];
  if (queueSongs.length === 0) return;
  await replaceQueueAndPlay(playlistStore, playerStore, queueSongs, 0, song, {
    ...activeQueueOptions.value,
  });
};

const handlePlayAll = async () => {
  const queueSongs = activeDisplayedSongs.value.slice() as Song[];
  if (queueSongs.length === 0) return;
  await replaceQueueAndPlay(playlistStore, playerStore, queueSongs, 0, undefined, {
    ...activeQueueOptions.value,
  });
};

const openBatchDrawer = () => {
  if (activePlayableCount.value === 0) return;
  batchRemoveSubmitted.value = false;
  showBatchDrawer.value = true;
};

/** 删除只认合并分组 group：优先直接命中当前合并列表条目，其次按分组键函数计算。 */
const resolveSongGroupKey = (song: Song): string => {
  const historyKey = (song as { historyKey?: unknown }).historyKey;
  const direct = mergedEntries.value.find(
    (entry) =>
      entry.song === song ||
      (typeof historyKey === 'string' &&
        historyKey !== '' &&
        (entry.song as { historyKey?: string }).historyKey === historyKey),
  );
  return direct?.group ?? historyGroupKey(song, resolveSongId(song));
};

const handleBatchRemove = async (selected: Song[]) => {
  const groups = [...new Set(selected.map((song) => resolveSongGroupKey(song)).filter(Boolean))];
  if (!groups.length) return;
  const retryExisting = batchRemoveSubmitted.value && recentStore.retryAvailable;
  batchRemoveSubmitted.value = true;
  if (retryExisting) await recentStore.retryDeletion();
  else await recentStore.removeMany(groups);
  if (recentStore.errorMessage) throw new Error(recentStore.errorMessage);
};

const batchRemoveDescription = computed(() =>
  batchRemoveSubmitted.value && recentStore.errorMessage ? recentStore.errorMessage : undefined,
);

const openSingleRemove = (song: Song) => {
  const group = resolveSongGroupKey(song);
  if (!group) return;
  pendingRemoveGroup.value = group;
  singleRemoveSubmitted.value = false;
  showSingleRemoveDialog.value = true;
};
const singleRemovalSong = computed<Song | null>(() => {
  const group = pendingRemoveGroup.value;
  if (!group) return null;
  return mergedEntries.value.find((entry) => entry.group === group)?.song ?? null;
});
const singleRemovalSyncsCloud = computed(
  () => onlineStore.isAuthenticated() && resolveCloudSongId(singleRemovalSong.value) > 0,
);
const isCloudRemovalEligible = (song: Song) =>
  onlineStore.isAuthenticated() && resolveCloudSongId(song) > 0;
const singleRemoveDescription = computed(() => {
  if (singleRemoveSubmitted.value && recentStore.errorMessage) return recentStore.errorMessage;
  return singleRemovalSyncsCloud.value
    ? '从本机及当前账号的云端历史移除这首歌曲？其他设备的云端记录也会移除，此操作无法撤销。'
    : '从本机播放历史移除这首歌曲？此操作无法撤销。';
});
const confirmSingleRemove = async () => {
  if (!pendingRemoveGroup.value || recentStore.deleting) return;
  const retryExisting = singleRemoveSubmitted.value && recentStore.retryAvailable;
  singleRemoveSubmitted.value = true;
  if (retryExisting) await recentStore.retryDeletion();
  else await recentStore.removeMany([pendingRemoveGroup.value]);
};

watch(
  () => recentStore.removedVersion,
  () => {
    showBatchDrawer.value = false;
    showSingleRemoveDialog.value = false;
    singleRemoveSubmitted.value = false;
    batchRemoveSubmitted.value = false;
    toastStore.success('已从播放历史移除');
    // 删除期间云端来源被暂停，完成后按当前页签恢复激活
    syncOnlineSources(false);
  },
);
watch(showBatchDrawer, (open) => {
  if (!open) batchRemoveSubmitted.value = false;
});

// 定位当前播放：被搜索词过滤掉时先清空搜索词再滚；真的不在列表里才提示一句
const handleLocate = async () => {
  const currentId = String(playerStore.currentTrackId ?? '');
  if (!currentId) return;
  if (isRankTab.value) {
    if (!rankSongsAll.value.some((song) => String(song.id) === currentId)) {
      toastStore.info('当前播放不在听歌排行里');
      return;
    }
    if (
      rankSearchQuery.value &&
      !rankDisplayedSongs.value.some((song) => String(song.id) === currentId)
    ) {
      rankSearchQuery.value = '';
      await nextTick();
    }
    const reached = await rankListRef.value?.scrollToActive?.();
    if (!reached) toastStore.info('当前播放不在听歌排行里');
    return;
  }
  if (!songs.value.some((song) => String(song.id) === currentId)) {
    toastStore.info('当前播放不在播放历史里');
    return;
  }
  if (searchQuery.value && !displayedSongs.value.some((song) => String(song.id) === currentId)) {
    searchQuery.value = '';
    await nextTick();
  }
  const reached = await songListRef.value?.scrollToActive?.();
  if (!reached) toastStore.info('当前播放不在播放历史里');
};

const { sharingStats, handleShareStats } = createHistoryStatsShare({
  historyStatsRef,
  toastStore,
  themeStore,
  getSharerName: getCurrentSharerName,
});

const statsSecondaryActions = computed(() => [
  {
    icon: iconShare,
    label: '分享',
    onTap: handleShareStats,
    disabled: sharingStats.value,
  },
]);

let unregisterContextMenu: (() => void) | null = null;

onMounted(() => {
  void historyStore.hydrate();
  syncOnlineSources(true);
  void revealActiveTab();
  if (typeof ResizeObserver !== 'undefined') {
    tabsResizeObserver = new ResizeObserver(() => {
      void revealActiveTab();
    });
    if (tabsStripRef.value) tabsResizeObserver.observe(tabsStripRef.value);
  }
  unregisterContextMenu = registerSongContextMenuExtension({
    id: 'history-remove-song',
    label: '从播放历史中移除',
    order: 1000,
    danger: true,
    visible: () => route.name === 'history' && activeTab.value === 'songs',
    onSelect: (song: Song) => {
      openSingleRemove(song);
    },
  });
});

onUnmounted(() => {
  pageActive.value = false;
  syncOnlineSources(false);
  metadataDisposed = true;
  metadataGeneration++;
  tabsResizeObserver?.disconnect();
  tabsResizeObserver = null;
  unregisterContextMenu?.();
  if (animTimer) clearTimeout(animTimer);
});
</script>

<template>
  <PageScrollContainer ref="pageScrollRef" class="history-view-container">
    <div class="history-view bg-bg-main min-h-full">
      <SliverHeader
        ref="sliverHeaderRef"
        typeLabel="HISTORY"
        :title="historyTitle"
        :coverUrl="historyCoverUrl"
        :hasDetails="true"
        distribute-details
        :expandedHeight="176"
        :collapsedHeight="56"
      >
        <template #details>
          <div class="contents">
            <div class="text-[13px] font-semibold text-text-secondary">
              {{ headerDescription }}
            </div>
            <div
              class="flex flex-wrap items-center gap-x-3 gap-y-2 text-[11px] font-semibold text-text-secondary"
            >
              <div class="inline-flex items-center gap-1.5">
                <Icon :icon="resumeHero ? iconClock : iconPlay" width="12" height="12" />
                <span>
                  {{
                    resumeHero
                      ? `${resumeHero.count} ${resumeHero.unit}`
                      : `${displayedCountLabel} 首歌曲`
                  }}
                </span>
              </div>
            </div>
          </div>
        </template>

        <template #actions>
          <ActionRow
            v-if="activeTab === 'songs' || activeTab === 'rank'"
            :playDisabled="activePlayableCount === 0"
            :batchDisabled="activePlayableCount === 0"
            @play="handlePlayAll"
            @batch="openBatchDrawer"
          />
          <ActionRow
            v-else-if="resumeKind"
            :showPlaybackActions="false"
            :secondaryActions="resumeSecondaryActions"
          />
          <ActionRow
            v-else
            :showPlaybackActions="false"
            :secondaryActions="statsSecondaryActions"
          />
        </template>

        <template #collapsed-actions>
          <template v-if="activeTab === 'songs' || activeTab === 'rank'">
            <Button
              variant="unstyled"
              size="icon"
              :disabled="activePlayableCount === 0"
              @click="handlePlayAll"
              class="action-icon hover:bg-[var(--control-hover-bg)] text-primary-text"
            >
              <Icon :icon="iconPlay" width="20" height="20" />
            </Button>
            <Button
              variant="unstyled"
              size="icon"
              :disabled="activePlayableCount === 0"
              @click="openBatchDrawer"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
              tooltip="批量操作"
              aria-label="批量操作"
            >
              <Icon :icon="iconList" width="18" height="18" />
            </Button>
          </template>

          <template v-else-if="resumeKind">
            <Button
              variant="unstyled"
              size="icon"
              :disabled="resumeEmpty"
              @click="openResumeBatch"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
              tooltip="批量操作"
              aria-label="批量操作"
            >
              <Icon :icon="iconList" width="18" height="18" />
            </Button>
            <Button
              variant="unstyled"
              size="icon"
              :disabled="resumeEmpty"
              @click="openResumeClearDialog"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
              :tooltip="resumeClearLabel"
              :aria-label="resumeClearLabel"
            >
              <Icon :icon="iconTrash" width="18" height="18" />
            </Button>
          </template>

          <Button
            v-else
            variant="unstyled"
            size="icon"
            :disabled="sharingStats"
            @click="handleShareStats"
            class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
            tooltip="分享听歌统计"
            aria-label="分享听歌统计"
          >
            <Icon :icon="iconShare" width="18" height="18" />
          </Button>
        </template>
      </SliverHeader>

      <BatchActionDrawer
        v-model:open="showBatchDrawer"
        :songs="isRankTab ? rankSongsAll : songs"
        :item-key-field="isRankTab ? 'id' : 'historyKey'"
        :source-id="isRankTab ? '' : 'history'"
        :remove-context="isRankTab ? 'playlist' : 'history'"
        :on-batch-remove="isRankTab ? undefined : handleBatchRemove"
        :remove-dialog-description-override="isRankTab ? undefined : batchRemoveDescription"
        :cloud-sync-eligible="isCloudRemovalEligible"
      />

      <Tabs
        :model-value="activeTab"
        class="w-full"
        :style="{ minHeight: tabsMinHeight }"
        @update:model-value="handleTabChange"
      >
        <PageStickyHeader
          class="song-list-sticky sticky z-110 bg-bg-main"
          :style="{ top: `${tabsTop}px` }"
        >
          <div class="px-6">
            <div class="border-b border-[var(--border-subtle)]">
              <div class="flex items-center justify-between gap-3 h-14">
                <div
                  ref="tabsStripRef"
                  class="history-tabs-strip min-w-0 flex-1"
                  @wheel="handleTabsWheel"
                >
                  <TabsList
                    class="history-tabs-list bg-transparent border-none gap-8 w-max"
                    @pointerdown="onTabPointerDown"
                    @dblclick="onTabDoubleClick"
                  >
                    <TabsTrigger value="songs">
                      <span class="badge-label"
                        >最近播放 <Badge :count="displayedCountLabel"
                      /></span>
                    </TabsTrigger>
                    <TabsTrigger value="album">
                      <span class="badge-label"> 专辑 <Badge :count="resumeCounts.album" /> </span>
                    </TabsTrigger>
                    <TabsTrigger value="audiobook">
                      <span class="badge-label">
                        有声 <Badge :count="resumeCounts.audiobook" />
                      </span>
                    </TabsTrigger>
                    <TabsTrigger value="artist">
                      <span class="badge-label"> 歌手 <Badge :count="resumeCounts.artist" /> </span>
                    </TabsTrigger>
                    <TabsTrigger value="playlist">
                      <span class="badge-label">
                        歌单 <Badge :count="resumeCounts.playlist" />
                      </span>
                    </TabsTrigger>
                    <TabsTrigger value="rank">
                      <span class="badge-label">
                        听歌排行
                        <Badge
                          v-if="rankSource.loaded || rankItems.length > 0"
                          :count="rankSongsAll.length"
                        />
                      </span>
                    </TabsTrigger>
                    <TabsTrigger value="stats">
                      <span class="relative">本机统计</span>
                    </TabsTrigger>
                  </TabsList>
                </div>

                <div
                  v-if="activeTab === 'songs' || activeTab === 'rank' || resumeKind"
                  class="flex items-center gap-2 shrink-0"
                >
                  <Select
                    v-if="activeTab === 'rank'"
                    :model-value="rankPeriod"
                    :options="rankPeriodOptions"
                    aria-label="排行时间"
                    content-align="end"
                    class="w-[108px] shrink-0"
                    @update:model-value="handlePeriodChange"
                  />
                  <SongSearchInput
                    v-if="activeTab === 'songs' || activeTab === 'rank'"
                    v-model="activeSearchQuery"
                    :disabled="activePlayableCount === 0"
                    input-class="w-40"
                  />
                  <SongSearchInput
                    v-else
                    v-model="resumeQuery"
                    :placeholder="resumeSearchPlaceholder"
                    :disabled="resumeEmpty"
                    input-class="w-40"
                  />
                  <Button
                    variant="unstyled"
                    size="icon"
                    :disabled="resumeKind ? resumeEmpty : activePlayableCount === 0"
                    @click="resumeKind ? locateResumeCurrent() : handleLocate()"
                    class="action-icon song-locate-btn"
                    tooltip="定位当前播放"
                  >
                    <Icon :icon="iconCurrentLocation" width="16" height="16" />
                  </Button>
                </div>
                <div
                  v-else-if="activeTab === 'stats'"
                  class="hidden sm:flex items-center gap-1.5 text-[12px] font-semibold text-text-secondary"
                >
                  <Icon :icon="iconClock" width="14" height="14" />
                  <span>最近 {{ historyStats.latestPlayedLabel }}</span>
                </div>
              </div>
            </div>
          </div>

          <SongListHeader
            v-if="activeTab === 'songs' || activeTab === 'rank'"
            :sortField="activeSortField"
            :sortOrder="activeSortOrder"
            :showCover="true"
            paddingClass="px-6"
            :trailingLabel="isRankTab ? '听歌次数' : '时长'"
            :trailingSortable="!isRankTab"
            @sort="handleActiveSort"
          />
        </PageStickyHeader>

        <div class="pb-12">
          <TabsContent value="songs" class="px-6">
            <div
              v-if="cloudErrorText && songCount > 0"
              class="mb-3 flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] px-4 py-2.5 text-[12px] text-text-secondary"
            >
              <span class="min-w-0 flex-1">{{ cloudErrorText }}</span>
              <button
                type="button"
                class="shrink-0 font-semibold text-primary-text hover:underline"
                @click="retryCloudHistory"
              >
                重试
              </button>
            </div>
            <div
              v-if="songCount === 0 && cloudErrorText"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div
                class="w-16 h-16 rounded-card bg-primary/10 text-primary-text flex items-center justify-center mb-4"
              >
                <Icon :icon="iconClock" width="28" height="28" />
              </div>
              <div class="text-[18px] font-semibold text-text-main">读取播放历史失败</div>
              <div class="mt-2 max-w-md text-[13px] font-medium text-text-secondary">
                {{ cloudErrorText }}
              </div>
              <button
                type="button"
                class="mt-4 text-[13px] font-semibold text-primary-text hover:underline"
                @click="retryCloudHistory"
              >
                重试
              </button>
            </div>
            <div
              v-else-if="songsLoading"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div class="text-[14px] font-medium text-text-secondary">正在加载播放历史…</div>
            </div>
            <div
              v-else-if="songCount === 0"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div
                class="w-16 h-16 rounded-card bg-primary/10 text-primary-text flex items-center justify-center mb-4"
              >
                <Icon :icon="iconClock" width="28" height="28" />
              </div>
              <div class="text-[18px] font-semibold text-text-main">暂无播放历史</div>
              <div class="mt-2 text-[13px] font-medium text-text-secondary">
                最近播放的歌曲会展示在这里
              </div>
            </div>
            <div
              v-else-if="displayedSongs.length === 0"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div
                class="w-16 h-16 rounded-card bg-primary/10 text-primary-text flex items-center justify-center mb-4"
              >
                <Icon :icon="iconSearch" width="28" height="28" />
              </div>
              <div class="text-[18px] font-semibold text-text-main">未找到相关歌曲</div>
              <div class="mt-2 text-[13px] font-medium text-text-secondary">换个关键词试试</div>
            </div>
            <div
              v-else
              class="history-song-list-wrapper"
              :class="{ 'is-scrolling-in': animatingList }"
            >
              <SongList
                ref="songListRef"
                :songs="displayedSongs"
                :contextSongs="sortedSongs"
                :promotedKey="historyStore.promotedKey"
                :removingKeys="historyStore.removingKeys"
                itemKeyField="historyKey"
                :searchQuery="searchQuery"
                :disableInternalFilter="true"
                :activeId="activeSongId"
                :showCover="true"
                :queueOptions="{
                  queueId: 'queue:history',
                  title: '播放历史',
                  subtitle: '',
                  type: 'history',
                  dynamic: false,
                }"
                :enableDefaultDoubleTapPlay="true"
                :onSongDoubleTapPlay="
                  settingStore.playbackQueueMode === 'context' ? handleSongDoubleTapPlay : undefined
                "
              />
            </div>
          </TabsContent>

          <TabsContent value="rank" class="px-6 pt-5">
            <div
              v-if="rankErrorText"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div
                class="w-16 h-16 rounded-card bg-primary/10 text-primary-text flex items-center justify-center mb-4"
              >
                <Icon :icon="iconList" width="28" height="28" />
              </div>
              <div class="text-[18px] font-semibold text-text-main">读取听歌排行失败</div>
              <div class="mt-2 max-w-md text-[13px] font-medium text-text-secondary">
                {{ rankErrorText }}
              </div>
              <button
                type="button"
                class="mt-4 text-[13px] font-semibold text-primary-text hover:underline"
                @click="retryRank"
              >
                重试
              </button>
            </div>
            <div
              v-else-if="!onlineStore.isAuthenticated()"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div
                class="w-16 h-16 rounded-card bg-primary/10 text-primary-text flex items-center justify-center mb-4"
              >
                <Icon :icon="iconList" width="28" height="28" />
              </div>
              <div class="text-[18px] font-semibold text-text-main">登录后查看云端听歌记录</div>
            </div>
            <div
              v-else-if="rankSongsAll.length === 0 && rankSource.loading"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div class="text-[14px] font-medium text-text-secondary">正在读取听歌排行…</div>
            </div>
            <div
              v-else-if="rankDisplayedSongs.length === 0"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div
                class="w-16 h-16 rounded-card bg-primary/10 text-primary-text flex items-center justify-center mb-4"
              >
                <Icon
                  :icon="rankSongsAll.length === 0 ? iconList : iconSearch"
                  width="28"
                  height="28"
                />
              </div>
              <div class="text-[18px] font-semibold text-text-main">
                {{ rankSongsAll.length === 0 ? '这个时间范围还没有听歌排行' : '未找到相关歌曲' }}
              </div>
              <div
                v-if="rankSongsAll.length > 0"
                class="mt-2 text-[13px] font-medium text-text-secondary"
              >
                换个关键词试试
              </div>
            </div>
            <div v-else class="history-ranked-list">
              <SongList
                ref="rankListRef"
                :songs="rankDisplayedSongs"
                :contextSongs="rankSortedSongs"
                itemKeyField="id"
                :searchQuery="rankSearchQuery"
                :disableInternalFilter="true"
                :activeId="activeSongId"
                :showCover="true"
                :showListenCount="true"
                :queueOptions="rankQueueOptions"
                :enableDefaultDoubleTapPlay="true"
                :onSongDoubleTapPlay="
                  settingStore.playbackQueueMode === 'context' ? handleSongDoubleTapPlay : undefined
                "
              />
            </div>
          </TabsContent>

          <TabsContent value="album" class="px-6">
            <ResumeScopeTable
              ref="albumTableRef"
              kind="album"
              :search-query="resumeQueries.album"
            />
          </TabsContent>

          <TabsContent value="audiobook" class="px-6">
            <ResumeScopeTable
              ref="audiobookTableRef"
              kind="audiobook"
              :search-query="resumeQueries.audiobook"
            />
          </TabsContent>

          <TabsContent value="artist" class="px-6">
            <ResumeScopeTable
              ref="artistTableRef"
              kind="artist"
              :search-query="resumeQueries.artist"
            />
          </TabsContent>

          <TabsContent value="playlist" class="px-6">
            <ResumeScopeTable
              ref="playlistTableRef"
              kind="playlist"
              :search-query="resumeQueries.playlist"
            />
          </TabsContent>

          <TabsContent value="stats" class="px-6 pt-5">
            <HistoryStatsContent
              ref="historyStatsRef"
              :stats="historyStats"
              :loading="statsLoading"
              :error-message="statsErrorMessage"
              @play="playStatSong"
              @retry="retryStats"
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  </PageScrollContainer>

  <Dialog
    v-model:open="showSingleRemoveDialog"
    title="从播放历史移除"
    :description="singleRemoveDescription"
    :closeOnEscape="!recentStore.deleting"
    :closeOnInteractOutside="!recentStore.deleting"
    contentClass="max-w-[440px]"
  >
    <template #footer>
      <div class="flex justify-end gap-3">
        <Button
          variant="outline"
          size="default"
          :disabled="recentStore.deleting"
          @click="showSingleRemoveDialog = false"
        >
          取消
        </Button>
        <Button
          variant="danger"
          size="default"
          :disabled="recentStore.deleting"
          @click="confirmSingleRemove"
        >
          {{ recentStore.deleting ? '移除中' : '确认移除' }}
        </Button>
      </div>
    </template>
  </Dialog>
</template>

<style scoped>
@reference "@/style.css";

.history-empty {
  min-height: 320px;
}

/* 页签栏在窄窗口下横向滚动，不挤压页签文字 */
.history-tabs-strip {
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  scrollbar-width: none;
}

.history-tabs-strip::-webkit-scrollbar {
  display: none;
}

.history-tabs-strip :deep(.tab-trigger) {
  flex-shrink: 0;
  white-space: nowrap;
}

/* 与收藏页、参考实现一致：页签多时用更紧凑的字号，尽量在一行内放下全部页签 */
.history-tabs-list :deep(.tab-trigger) {
  font-size: 14px;
  font-weight: 600;
}

/* 切歌置顶滚动动画 */
.history-song-list-wrapper {
  overflow: hidden;
}

.history-song-list-wrapper.is-scrolling-in {
  animation: historyListScrollIn 280ms cubic-bezier(0.33, 0, 0.2, 1);
}

/* 分享导出固定动画最终态，避免离屏布局与栅格化时读到过渡中的样式。 */
.stats-content.is-share-capture {
  padding-bottom: 0;
}

.stats-content.is-share-capture :deep(.stats-enter) {
  opacity: 1 !important;
  animation: none !important;
}

/* 克隆节点重新插入文档会让 CSS 动画重播：时钟指针须直接呈现最终比例，避免截到半高 */
.stats-content.is-share-capture :deep(.hour-bar-fill) {
  animation: none !important;
}

.stats-content.is-share-capture :deep(*) {
  animation: none !important;
  transition: none !important;
}

.stats-content.is-share-capture :deep(.hero-play),
.stats-content.is-share-capture :deep(.tile-hover-play) {
  display: none;
}

@keyframes historyListScrollIn {
  from {
    transform: translateY(-52px);
    opacity: 0.92;
  }
  to {
    transform: translateY(0);
    opacity: 1;
  }
}
</style>
