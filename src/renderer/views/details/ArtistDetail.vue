<script setup lang="ts">
import { useRouteTabs } from '@/composables/useRouteTabs';
import { useTabDoubleClickTop, type PageScrollHandle } from '@/composables/useTabDoubleClickTop';
import PageStickyHeader from '@/components/ui/PageStickyHeader.vue';
defineOptions({ name: 'artist-detail' });
import {
  ref,
  shallowRef,
  onMounted,
  onActivated,
  onUnmounted,
  computed,
  watch,
  nextTick,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useRouteId } from '@/composables/useRouteId';
import {
  getArtistInfo,
  getArtistAuthor,
  getArtistMemory,
  getArtistMemoryListened,
  getArtistSongHotword,
  getArtistHotwordSongs,
  getArtistDetail,
  getArtistSongsV2,
  getArtistAlbums,
  getArtistVideos,
  followArtist,
  unfollowArtist,
} from '@/api/artist';
import SliverHeader from '@/components/music/DetailPageSliverHeader.vue';
import DetailPageSkeleton from '@/components/music/DetailPageSkeleton.vue';
import DetailPageError from '@/components/music/DetailPageError.vue';
import ActionRow from '@/components/music/DetailPageActionRow.vue';
import SongList from '@/components/music/SongList.vue';
import SongListHeader from '@/components/music/SongListHeader.vue';
import SongSearchInput from '@/components/music/SongSearchInput.vue';
import AlbumCard from '@/components/music/AlbumCard.vue';
import MvCard from '@/components/music/MvCard.vue';
import Tabs from '@/components/ui/Tabs.vue';
import TabsList from '@/components/ui/TabsList.vue';
import TabsTrigger from '@/components/ui/TabsTrigger.vue';
import TabsContent from '@/components/ui/TabsContent.vue';
import VirtualGrid from '@/components/ui/VirtualGrid.vue';
import Badge from '@/components/ui/Badge.vue';
import Dialog from '@/components/ui/Dialog.vue';
import Select from '@/components/ui/Select.vue';
import BatchActionDrawer from '@/components/music/BatchActionDrawer.vue';
import ContextMenuPanel from '@/components/music/ContextMenuPanel.vue';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';

import { usePlaylistStore } from '@/stores/playlist';
import type { Song } from '@/models/song';
import type {
  ArtistHotwordItem,
  ArtistHotwordMeta,
  ArtistIntroSection,
  ArtistMemory,
  ArtistMemorySong,
  ArtistMeta,
} from '@/models/artist';
import {
  mapAlbumMeta,
  mapArtistDetailMeta,
  mapArtistAuthorMeta,
  mapArtistMemoryMeta,
  mapArtistMemorySongs,
  mapArtistHotwordMeta,
  mapArtistHotwordSong,
  mapArtistSongV2,
} from '@/utils/mappers';
import { useScrollContainer } from '@/composables/usePageScroll';
import { useStickyTabsLayout } from '@/composables/useStickyTabsLayout';
import { usePlayerStore } from '@/stores/player';
import { resumeRecordForScope } from '@/stores/player/resume';
import {
  dismissResumeHint,
  PLAYING_HINT_LINGER_MS,
  resumeHintRequest,
  showPageResumeHint,
  takeResumeHintRequest,
} from '@/utils/resumeHint';
import { useSettingStore } from '@/stores/setting';
import { useUserStore } from '@/stores/user';
import { useToastStore } from '@/stores/toast';
import { useContentBlacklistStore } from '@/stores/contentBlacklist';
import { PagedSongLoader } from '@/utils/PagedSongLoader';
import { completeSongMetadata } from '@/services/songMetadata';
import { captureUserSession, userSessionSources } from '@/utils/userSession';
import type { SortField, SortOrder } from '@/components/music/SongListHeader.vue';
import {
  iconCurrentLocation,
  iconPlay,
  iconList,
  iconHeart,
  iconHeartFilled,
  iconClock,
  iconShare,
  iconEyeOff,
} from '@/icons';
import { useDeferredResumePlay } from '@/composables/useDeferredResumePlay';
import { playSongInContext, replaceQueueAndPlay } from '@/utils/playback';
import { copyShareTarget, createShareTarget } from '@/utils/share';
import Button from '@/components/ui/Button.vue';
import { extractFirstObject, extractList, extractObject } from '@/utils/extractors';
import { filterSongsByQuery, sortSongs } from '@/utils/songList';

interface ArtistAlbumCardProps {
  id: string | number;
  name: string;
  coverUrl: string;
  artist?: string;
  publishTime?: string;
}

interface ArtistMvCardProps {
  videoId: string | number;
  hash: string;
  title: string;
  coverUrl: string;
  artist?: string;
  duration?: number;
  publishDate?: string;
  albumAudioId?: string | number;
}

type ArtistSongSort = 'hot' | 'new';
type ArtistAlbumSort = 'hot' | 'new';

const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const userStore = useUserStore();
const toastStore = useToastStore();
const contentBlacklistStore = useContentBlacklistStore();

const route = useRoute();
const router = useRouter();
const { id: currentId, onIdChange } = useRouteId();
const getArtistId = () => currentId.value;

const formatFansCount = (count: number): string => {
  if (count >= 10000) return `${(count / 10000).toFixed(1).replace(/\.0$/, '')}万`;
  return String(count);
};

// 听众数按量级缩写（亿/万），无有效数据时返回空串由模板隐藏
const formatListenerCount = (count?: number): string => {
  if (!count || !Number.isFinite(count) || count <= 0) return '';
  if (count >= 100000000) return `${(count / 100000000).toFixed(1).replace(/\.0$/, '')}亿`;
  if (count >= 10000) return `${(count / 10000).toFixed(1).replace(/\.0$/, '')}万`;
  return String(count);
};

// 听歌足迹：歌曲收听占比，接口直接返回百分数数值（0.2 表示 0.2%）
const formatMemoryPercent = (value?: number): string => {
  if (!value || !Number.isFinite(value) || value <= 0) return '0%';
  return `${Number(value.toFixed(2))}%`;
};

// 听歌足迹：时长口径与酷狗一致，不满 1 分钟按 1 分钟展示，其余向下取整到分钟
const formatMemoryDurationNumber = (seconds?: number): string => {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '0';
  return String(seconds < 60 ? 1 : Math.floor(seconds / 60));
};

// 头部简介预览优先新接口 profile，旧接口回退 intro
const artistIntroPreview = computed(() => artist.value?.profile || artist.value?.intro || '');

// 头部展示月听众与累计收听人数；旧接口没有听众字段时回退本来的粉丝数展示
const artistListenerItems = computed(() => {
  const meta = artist.value;
  if (!meta) return [] as { label: string; value: string }[];
  const items: { label: string; value: string }[] = [];
  const monthValue = formatListenerCount(
    meta.monthListener || meta.monthListenerList?.[0]?.listener || 0,
  );
  if (monthValue) items.push({ label: '月听众', value: monthValue });
  const yearValue = formatListenerCount(meta.yearListener);
  if (yearValue) items.push({ label: '累计收听人数', value: yearValue });
  return items;
});

// 介绍弹窗的基础信息：别名/外号、生日、星座、出道信息与各身份月听众/累计收听人数
const artistIntroMetaRows = computed(() => {
  const meta = artist.value;
  if (!meta) return [] as { label: string; value: string }[];
  const rows: { label: string; value: string }[] = [];
  if (meta.alias) rows.push({ label: '别名', value: meta.alias });
  if (meta.othername && meta.othername !== meta.alias) {
    rows.push({ label: '外号', value: meta.othername });
  }
  if (meta.birthday) {
    // 星座直接跟在生日后面展示在同一行
    rows.push({
      label: '生日',
      value: meta.constellation ? `${meta.birthday}  ${meta.constellation}` : meta.birthday,
    });
  } else if (meta.constellation) {
    rows.push({ label: '星座', value: meta.constellation });
  }
  if (meta.debut) rows.push({ label: '出道信息', value: meta.debut });
  const listenerList = meta.monthListenerList ?? [];
  if (listenerList.length > 0) {
    for (const item of listenerList) {
      const value = formatListenerCount(item.listener);
      if (!value) continue;
      rows.push({ label: item.text || '月听众数', value });
    }
  } else if (meta.monthListener) {
    rows.push({ label: '月听众数', value: formatListenerCount(meta.monthListener) });
  }
  if (meta.yearListener) {
    rows.push({ label: '累计收听人数', value: formatListenerCount(meta.yearListener) });
  }
  return rows;
});

// 歌手主页详情（/artist/author）提供的简短介绍与合作歌手
const artistShortIntro = computed(() => artist.value?.shortIntro?.trim() ?? '');
const artistCooperateAuthors = computed(() => artist.value?.cooperateAuthors ?? []);

// 听歌足迹概览：当前账号信息与收听占比进度条
const memoryUserName = computed(
  () => userStore.info?.nickname?.trim() || userStore.info?.username?.trim() || '',
);
const memoryUserAvatar = computed(() => userStore.info?.pic?.trim() || '');
const memoryPercentBarWidth = computed(() => {
  const value = memory.value?.listenPercent ?? 0;
  if (!Number.isFinite(value) || value <= 0) return 0;
  // 占比很小时保留最小可见宽度
  return Math.min(100, Math.max(value, 0.5));
});

const openCooperateAuthor = (id: number) => {
  if (!id) return;
  showIntroDialog.value = false;
  if (String(id) === String(artist.value?.id ?? getArtistId())) return;
  void router.push({ name: 'artist-detail', params: { id: String(id) } });
};

// 介绍正文按 long_intro 分段分类展示，严格保持接口返回顺序；缺失时回退整体简介
const artistIntroSections = computed<ArtistIntroSection[]>(() => {
  const meta = artist.value;
  if (!meta) return [];
  if (meta.introSections && meta.introSections.length > 0) return meta.introSections;
  const fallback = (meta.profile || meta.intro || '').trim();
  return fallback ? [{ title: '简介', content: fallback }] : [];
});

const loading = ref(true);
const loadingSongs = ref(true);
const loadingAlbums = ref(false);
const loadingMvs = ref(false);
const artist = ref<ReturnType<typeof mapArtistDetailMeta> | null>(null);

// 使用 shallowRef 避免对成千上万个歌曲对象进行深层响应式代理，极大提升性能
const songs = shallowRef<Song[]>([]);
const songSort = ref<ArtistSongSort>(settingStore.artistSongSort);
let songFetchToken = 0;
let disposed = false;
let loadedSongSort: ArtistSongSort | null = null;
let mvFetchToken = 0;
const albums = shallowRef<ReturnType<typeof mapAlbumMeta>[]>([]);
const albumPage = ref(1);
const albumHasMore = ref(false);
const albumFetched = ref(false);
const albumSort = ref<ArtistAlbumSort>(settingStore.artistAlbumSort);
let albumFetchToken = 0;
const mvs = shallowRef<ArtistMvCardProps[]>([]);
const mvTotal = ref(0);
const mvPage = ref(1);
const mvHasMore = ref(false);
const mvFetched = ref(false);
const mvTag = ref<'all' | 'official' | 'live' | 'fan' | 'artist'>('all');

const {
  state: { tab: activeTab },
  isActive,
} = useRouteTabs({ tab: ['songs', 'albums', 'mvs', 'hotwords'] });
const loadedSongCount = ref(0);
// const loadedAlbumCount = computed(() => albums.value.length);
const showBatchDrawer = ref(false);
const showIntroDialog = ref(false);
const togglingFollow = ref(false);
const togglingBlacklist = ref(false);

// 听歌足迹（歌手记忆）弹窗状态
const MEMORY_PAGE_SIZE = 50;
const showMemoryDialog = ref(false);
const memoryLoading = ref(false);
const memoryLoadingMore = ref(false);
const memoryError = ref('');
const memory = ref<ArtistMemory | null>(null);
const memorySongs = ref<ArtistMemorySong[]>([]);
const memoryPage = ref(1);
const memoryHasMore = ref(false);
const memoryMenuOpen = ref(false);
const memoryMenuSong = ref<ArtistMemorySong | null>(null);
const memoryMenuPoint = ref({ x: 0, y: 0 });
let memoryFetchToken = 0;
let memoryMoreToken = 0;

const closeMemorySongMenu = () => {
  memoryMenuOpen.value = false;
};

const resetArtistMemory = () => {
  memoryFetchToken += 1;
  memoryMoreToken += 1;
  showMemoryDialog.value = false;
  memoryLoading.value = false;
  memoryLoadingMore.value = false;
  memoryError.value = '';
  memory.value = null;
  memorySongs.value = [];
  memoryPage.value = 1;
  memoryHasMore.value = false;
  memoryMenuOpen.value = false;
  memoryMenuSong.value = null;
};

// 歌手歌曲热词状态
const HOTWORD_SONGS_PAGE_SIZE = 100;
const hotwords = ref<ArtistHotwordItem[]>([]);
const hotwordMeta = ref<ArtistHotwordMeta | null>(null);
const hotwordsLoading = ref(false);
const hotwordsFetched = ref(false);
const selectedHotword = ref('');
const hotwordSongs = shallowRef<Song[]>([]);
const hotwordSongsTotal = ref(0);
const hotwordSongsLoading = ref(false);
const hotwordSongsPlaying = ref(false);
const hotwordSongsPage = ref(1);
const hotwordSongsHasMore = ref(false);
const hotwordSortField = ref<SortField | null>(null);
const hotwordSortOrder = ref<SortOrder>(null);
let hotwordsFetchToken = 0;
let hotwordSongsFetchToken = 0;
// 播放代次独立于分页请求，切词后即使切回原词也不能续播旧任务。
let hotwordPlayToken = 0;

const resetArtistHotwords = () => {
  hotwordsFetchToken += 1;
  hotwordSongsFetchToken += 1;
  hotwordPlayToken += 1;
  hotwordSongsPlaying.value = false;
  hotwords.value = [];
  hotwordMeta.value = null;
  hotwordsLoading.value = false;
  hotwordsFetched.value = false;
  selectedHotword.value = '';
  hotwordSongs.value = [];
  hotwordSongsTotal.value = 0;
  hotwordSongsLoading.value = false;
  hotwordSongsPage.value = 1;
  hotwordSongsHasMore.value = false;
  hotwordSortField.value = null;
  hotwordSortOrder.value = null;
  hotwordCloudReady.value = false;
  hotwordCloudPositions.value = {};
};

// KeepAlive 离开路由不会卸载；取消批量加载，返回同一路由也不能恢复旧播放任务。
watch(
  isActive,
  (active) => {
    if (active) return;
    hotwordPlayToken += 1;
    if (hotwordSongsPlaying.value) {
      hotwordSongsFetchToken += 1;
      hotwordSongsLoading.value = false;
    }
    hotwordSongsPlaying.value = false;
  },
  { flush: 'sync' },
);

const hotwordSingerName = computed(() => hotwordMeta.value?.singerName || artist.value?.name || '');
const hotwordCover = computed(() => hotwordMeta.value?.cover || artist.value?.pic || '');
const hotwordMaxFreq = computed(() =>
  hotwords.value.reduce((max, item) => Math.max(max, item.freq), 0),
);
const hotwordMinFreq = computed(() =>
  hotwords.value.length > 0
    ? hotwords.value.reduce((min, item) => Math.min(min, item.freq), hotwords.value[0]?.freq ?? 0)
    : 0,
);

// 气泡按词频比例映射字号与内边距，形成由小到大的胶囊排布
const hotwordBubbleStyle = (freq: number) => {
  const max = hotwordMaxFreq.value || 1;
  const min = hotwordMinFreq.value;
  const ratio = max === min ? 1 : Math.max(0, Math.min(1, (freq - min) / (max - min)));
  const fontSize = 15 + Math.round(ratio * 10);
  const paddingY = 6 + Math.round(ratio * 5);
  const paddingX = Math.min(
    14 + Math.round(ratio * 10),
    hotwordCloudMaxWidth.value > 0 ? hotwordCloudMaxWidth.value / 4 : Infinity,
  );
  return {
    fontSize: `${fontSize}px`,
    padding: `${paddingY}px ${paddingX}px`,
  };
};

// 当前热词匹配到的歌曲数量
const hotwordMatchedCount = computed(() => hotwordSongsTotal.value || hotwordSongs.value.length);

// 根据字符串生成稳定的伪随机哈希，保证同一组热词的分布每次渲染都一致
const hashHotwordText = (value: string) => {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

// 使用稳定的伪随机方式打乱热词顺序
const shuffleHotwords = (items: ArtistHotwordItem[], seed: string) => {
  const result = items.slice();
  for (let i = result.length - 1; i > 0; i -= 1) {
    const target = hashHotwordText(`${seed}:${i}:${result[i].word}`) % (i + 1);
    [result[i], result[target]] = [result[target], result[i]];
  }
  return result;
};

// 生成可复现的伪随机序列，保证同一组热词每次渲染的分布都一致
const createHotwordRandom = (seedText: string) => {
  let state = hashHotwordText(seedText) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};

// 词频最高的热词，用于固定在热词云中心
const hottestHotword = computed(() => {
  const list = hotwords.value;
  if (list.length === 0) return null;
  return list.reduce((best, item) => (item.freq > best.freq ? item : best), list[0]);
});

// 热词展示列表：其余词按稳定伪随机打乱顺序，最热词放在末尾单独居中
const hotwordDisplayList = computed(() => {
  const list = hotwords.value;
  const hottest = hottestHotword.value;
  if (!hottest || list.length <= 1) return list;
  const rest = list.filter((item) => item.word !== hottest.word);
  const seed = `${artist.value?.id ?? getArtistId()}:${list.map((item) => item.word).join('|')}`;
  return [...shuffleHotwords(rest, seed), hottest];
});

const hotwordCloudRef = ref<HTMLElement | null>(null);
const hotwordCloudHeight = ref(190);
const hotwordCloudMaxWidth = ref(0);
const hotwordCloudPositions = ref<Record<string, { left: number; top: number }>>({});
const hotwordCloudReady = ref(false);
let hotwordCloudObserver: ResizeObserver | null = null;
let hotwordCloudLastWidth = 0;

// 在实际宽度内从中心向外找位；拥挤时扩展高度，不能只压缩中心坐标破坏碰撞检测。
const layoutHotwordCloud = () => {
  const container = hotwordCloudRef.value;
  if (!container) return;
  const width = container.clientWidth;
  const buttons = Array.from(container.querySelectorAll<HTMLElement>('[data-hotword]'));
  if (width <= 0 || buttons.length === 0) return;
  hotwordCloudLastWidth = width;

  const horizontalPadding = Math.min(8, width / 4);
  const availableWidth = Math.max(1, Math.floor(width - horizontalPadding * 2));
  hotwordCloudMaxWidth.value = availableWidth;
  // 先同步实际 DOM 的宽度约束及内边距，再重新读取尺寸，超长词截断而不溢出。
  for (const button of buttons) {
    const freq = hotwords.value.find((item) => item.word === button.dataset.hotword)?.freq ?? 0;
    Object.assign(button.style, hotwordBubbleStyle(freq), { maxWidth: `${availableWidth}px` });
  }
  const measured = buttons.map((button) => ({
    word: button.dataset.hotword ?? '',
    width: button.offsetWidth,
    height: button.offsetHeight,
  }));
  const hottestWord = hottestHotword.value?.word ?? '';
  const hottestSize = measured.find((item) => item.word === hottestWord) ?? measured[0];
  const rest = measured
    .filter((item) => item.word !== hottestSize.word)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  const seed = `${artist.value?.id ?? getArtistId()}:${hotwords.value.map((item) => item.word).join('|')}`;
  const random = createHotwordRandom(seed);
  const gap = 10;
  const placed = [{ ...hottestSize, cx: 0, cy: 0 }];
  const overlaps = (candidate: (typeof placed)[number]) =>
    placed.some(
      (item) =>
        Math.abs(candidate.cx - item.cx) < (candidate.width + item.width) / 2 + gap &&
        Math.abs(candidate.cy - item.cy) < (candidate.height + item.height) / 2 + gap,
    );

  for (const item of rest) {
    let chosen: (typeof placed)[number] | null = null;
    const maxCenterX = (availableWidth - item.width) / 2;
    // 环形候选保留稳定随机风格，横向边界与碰撞在同一坐标系中检查。
    for (let radius = 0; radius <= 1200 && !chosen; radius += 5) {
      const circumference = 2 * Math.PI * Math.max(radius, item.height);
      const steps = Math.max(8, Math.round(circumference / (item.width * 0.55 + gap)));
      const baseAngle = random() * Math.PI * 2;
      for (let step = 0; step < steps; step += 1) {
        const angle = baseAngle + (step / steps) * Math.PI * 2;
        const candidate = {
          ...item,
          cx: Math.cos(angle) * radius,
          cy: Math.sin(angle) * radius * 0.78,
        };
        if (Math.abs(candidate.cx) <= maxCenterX && !overlaps(candidate)) {
          chosen = candidate;
          break;
        }
      }
    }
    // 极窄容器或超长词无法命中环形候选时，追加到已放置边界外，保证终止且无碰撞。
    if (!chosen) {
      const bottom = Math.max(...placed.map((entry) => entry.cy + entry.height / 2));
      chosen = {
        ...item,
        cx: (random() * 2 - 1) * Math.max(0, maxCenterX),
        cy: bottom + gap + item.height / 2,
      };
    }
    placed.push(chosen);
  }

  // 对称扩展上下边界，使最热词始终处于容器中心；最后只做整体平移。
  const halfHeight = Math.max(...placed.map((item) => Math.abs(item.cy) + item.height / 2));
  const height = Math.max(170, Math.ceil(halfHeight * 2 + 24));
  const nextPositions: Record<string, { left: number; top: number }> = {};
  for (const item of placed) {
    nextPositions[item.word] = {
      left: Math.round(width / 2 + item.cx - item.width / 2),
      top: Math.round(height / 2 + item.cy - item.height / 2),
    };
  }
  hotwordCloudPositions.value = nextPositions;
  hotwordCloudHeight.value = height;
  hotwordCloudReady.value = true;
};

const hotwordBubbleItemStyle = (item: ArtistHotwordItem) => {
  const position = hotwordCloudPositions.value[item.word];
  return {
    ...hotwordBubbleStyle(item.freq),
    maxWidth: hotwordCloudMaxWidth.value > 0 ? `${hotwordCloudMaxWidth.value}px` : undefined,
    position: 'absolute' as const,
    left: `${position?.left ?? 0}px`,
    top: `${position?.top ?? 0}px`,
  };
};

// 热词列表或标签页变化后重新测量并排布热词云
watch(
  [hotwordCloudRef, hotwordDisplayList],
  async ([container]) => {
    hotwordCloudObserver?.disconnect();
    hotwordCloudObserver = null;
    hotwordCloudReady.value = false;
    hotwordCloudPositions.value = {};
    if (!container) return;
    hotwordCloudLastWidth = 0;
    await nextTick();
    layoutHotwordCloud();
    if (typeof ResizeObserver === 'undefined') return;
    hotwordCloudObserver = new ResizeObserver(() => {
      const current = hotwordCloudRef.value;
      if (!current) return;
      if (Math.round(current.clientWidth) === Math.round(hotwordCloudLastWidth)) return;
      layoutHotwordCloud();
    });
    hotwordCloudObserver.observe(container);
  },
  { flush: 'post' },
);

const hotwordQueueOptions = computed(() => ({
  queueId: `queue:artist:hotword:${artist.value?.id ?? getArtistId()}:${selectedHotword.value}`,
  title: `${artist.value?.name || hotwordSingerName.value || '歌手'} · 热词「${selectedHotword.value}」`,
  subtitle: '',
  type: 'artist' as const,
}));

const searchQuery = ref('');
const songListRef = ref<{
  scrollToActive?: () => void;
  scrollToSong?: (songId: string) => Promise<boolean> | void;
  flashSong?: (songId: string) => void;
} | null>(null);
const sliverHeaderRef = ref<{ currentHeight?: number } | null>(null);
const { tabsTop, tabsMinHeight } = useStickyTabsLayout(sliverHeaderRef);

const sortField = ref<SortField | null>(null);
const sortOrder = ref<SortOrder>(null);

const songSortOptions = [
  { value: 'new' as const, label: '最新' },
  { value: 'hot' as const, label: '热门' },
];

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

const handleHotwordSort = (field: SortField) => {
  if (hotwordSortField.value === field) {
    if (hotwordSortOrder.value === 'asc') {
      hotwordSortOrder.value = 'desc';
    } else if (hotwordSortOrder.value === 'desc') {
      hotwordSortField.value = null;
      hotwordSortOrder.value = null;
    }
  } else {
    hotwordSortField.value = field;
    hotwordSortOrder.value = 'asc';
  }
};

const sortedHotwordSongs = computed(() =>
  sortSongs(hotwordSongs.value, hotwordSortField.value, hotwordSortOrder.value, {
    indexSource: hotwordSongs.value,
  }),
);

const sortedSongs = computed(() =>
  sortSongs(songs.value, sortField.value, sortOrder.value, {
    indexSource: songs.value,
  }),
);
const displayedSongs = computed(() => filterSongsByQuery(sortedSongs.value, searchQuery.value));
const activeSongId = computed(() => playerStore.currentTrackId ?? undefined);

// 歌曲分页加载器
let songLoader: PagedSongLoader<Song> | null = null;
let songsFullyLoaded = false;
// 首屏到手时 loading 已 false，剩余页仍在后台加载；全部完成才能判定「列表里确实没有这一首」。
const songsAllLoaded = ref(false);

const resetSongTableSort = () => {
  sortField.value = null;
  sortOrder.value = null;
};

const resetSongPaging = (preserveSongs = false) => {
  songFetchToken += 1;
  if (songLoader) {
    songLoader.abort();
    songLoader = null;
  }
  if (!preserveSongs) {
    songsFullyLoaded = false;
    songs.value = [];
    loadedSongCount.value = 0;
  }
  loadingSongs.value = true;
};

const loadArtistSongs = async (artistId = getArtistId()) => {
  if (disposed) return;
  const hadCompleteSongs = songsFullyLoaded && loadedSongSort === songSort.value;
  resetSongPaging(hadCompleteSongs);

  const requestSort = songSort.value;
  const requestToken = ++songFetchToken;
  loadedSongSort = requestSort;
  const isCurrent = () =>
    !disposed &&
    requestToken === songFetchToken &&
    requestSort === songSort.value &&
    artistId === getArtistId();

  songLoader = new PagedSongLoader<Song>(
    async (page, pageSize) => {
      if (!isCurrent()) throw new Error('歌手加载已失效');
      const res = await getArtistSongsV2(artistId, page, pageSize, requestSort);
      if (!isCurrent()) throw new Error('歌手加载已失效');

      const items = extractList(res).map((item) => mapArtistSongV2(item));
      return { items, hasMore: items.length >= pageSize };
    },
    {
      pageSize: 100,
      concurrency: 3,
      dedupeKey: (song) => String(song.id),
      logTag: 'ArtistSongsLoader',
      onPageLoaded(allItems) {
        if (!isCurrent() || hadCompleteSongs) return;
        songsFullyLoaded = false;
        songsAllLoaded.value = false;
        songs.value = allItems.slice();
        loadedSongCount.value = allItems.length;
      },
      onComplete(allItems) {
        if (!isCurrent()) return;
        songsFullyLoaded = true;
        songsAllLoaded.value = true;
        songs.value = allItems.slice();
        loadedSongCount.value = allItems.length;
      },
      onError() {
        if (!isCurrent()) return;
        toastStore.loadFailed('歌手歌曲');
      },
    },
  );

  const currentLoader = songLoader;
  try {
    await currentLoader.loadFirstPage();
    if (!isCurrent()) return;
    loadingSongs.value = false;
    if (!currentLoader.fullyLoaded && !currentLoader.failed) {
      void currentLoader.loadRemaining();
    }
  } catch {
    if (isCurrent()) {
      loadingSongs.value = false;
    }
  }
};

const switchSongSort = (sort: unknown) => {
  if (sort !== 'new' && sort !== 'hot') return;
  settingStore.artistSongSort = sort;
  if (sort === songSort.value) return;
  songSort.value = sort;
  resetSongTableSort();
  void loadArtistSongs();
};

let detailFetchToken = 0;
const fetchData = async () => {
  if (disposed) return;
  const token = ++detailFetchToken;
  const artistId = getArtistId();
  const isCurrent = () => !disposed && token === detailFetchToken && artistId === getArtistId();
  loading.value = true;

  // 0. 确保关注列表已加载
  void userStore.ensureFollowedArtists();

  // 1. 获取歌手详情：优先新版 artist/info，返回不可用时回退旧版 artist/detail
  // 歌手主页详情（/artist/author）作为补充数据并行加载，合并生日、星座与合作歌手等字段
  let authorMeta: Partial<ArtistMeta> = {};
  const mergeAuthorMeta = (partial: Partial<ArtistMeta> | null | undefined) => {
    if (!isCurrent() || !partial || Object.keys(partial).length === 0) return;
    authorMeta = { ...authorMeta, ...partial };
    if (artist.value) artist.value = { ...artist.value, ...authorMeta };
  };

  const applyDetail = (res: unknown): boolean => {
    if (!isCurrent()) return false;
    const detailRaw = extractFirstObject(res);
    const meta = detailRaw && mapArtistDetailMeta(detailRaw);
    if (!meta?.id) return false;
    artist.value = { ...meta, ...authorMeta };
    // 进详情页就登记：之后从这里播放的进度都记在这个歌手桶里
    playerStore.registerResumeScope('artist', String(meta.id), {
      name: meta.name,
      cover: meta.pic,
    });
    return true;
  };

  const authorTask = getArtistAuthor(artistId)
    .then((res) => {
      if (!isCurrent()) return;
      const authorRaw = extractFirstObject(res);
      if (!authorRaw) return;
      mergeAuthorMeta(mapArtistAuthorMeta(authorRaw));
    })
    .catch(() => {
      // 补充资料失败不影响主详情展示
    });

  const detailTask = (async () => {
    try {
      const res = await getArtistInfo(artistId);
      if (!isCurrent()) return;
      if (applyDetail(res)) return;
    } catch {
      if (!isCurrent()) return;
    }
    try {
      const res = await getArtistDetail(artistId);
      if (!isCurrent()) return;
      applyDetail(res);
    } catch {
      if (isCurrent() && artist.value) toastStore.loadFailed('歌手详情');
    }
  })().finally(() => {
    if (isCurrent()) loading.value = false;
  });

  const songsTask = loadArtistSongs(artistId);

  await Promise.allSettled([detailTask, songsTask, authorTask]);
};

// id 变化时重置数据（仅同路由间切换，如歌手A→歌手B）
onIdChange(() => {
  resetArtistMemory();
  resetArtistHotwords();
  songsFullyLoaded = false;
  songsAllLoaded.value = false;
  artist.value = null;
  songs.value = [];
  songSort.value = settingStore.artistSongSort;
  songFetchToken += 1;
  albums.value = [];
  mvs.value = [];
  mvFetchToken++;
  loadingMvs.value = false;
  mvFetched.value = false;
  mvTotal.value = 0;
  mvPage.value = 1;
  mvHasMore.value = false;
  albumPage.value = 1;
  albumHasMore.value = false;
  albumFetched.value = false;
  albumSort.value = settingStore.artistAlbumSort;
  albumFetchToken += 1;
  loadingAlbums.value = false;
  loadedSongCount.value = 0;
  searchQuery.value = '';
  resetSongTableSort();
  if (songLoader) {
    songLoader.abort();
    songLoader = null;
  }
  void fetchData();
});

const isFollowed = computed(() => userStore.isArtistFollowed(artist.value?.id ?? ''));

let followGeneration = 0;
watch(
  [getArtistId, ...userSessionSources(userStore)],
  () => {
    followGeneration++;
    togglingFollow.value = false;
    resetArtistMemory();
  },
  { flush: 'sync' },
);

const isRequestSuccessful = (payload: unknown) => {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  return record.status === 1 || record.code === 200 || record.error_code === 0;
};

const loadArtistMemory = async () => {
  if (disposed) return;
  const artistId = getArtistId();
  const token = ++memoryFetchToken;
  memoryMoreToken += 1;
  const isCurrent = () => !disposed && token === memoryFetchToken && artistId === getArtistId();
  memoryLoading.value = true;
  memoryLoadingMore.value = false;
  memoryError.value = '';
  memory.value = null;
  memorySongs.value = [];
  memoryPage.value = 1;
  memoryHasMore.value = false;
  try {
    const res = await getArtistMemory(artistId, MEMORY_PAGE_SIZE);
    if (!isCurrent()) return;
    if (!isRequestSuccessful(res)) {
      memoryError.value = '获取听歌足迹失败，请稍后重试';
      return;
    }
    const raw = extractObject(res);
    const meta = raw ? mapArtistMemoryMeta(raw) : null;
    if (!meta) {
      memoryError.value = '获取听歌足迹失败，请稍后重试';
      return;
    }
    memory.value = meta;
    memorySongs.value = meta.songs ?? [];
    memoryPage.value = 1;
    memoryHasMore.value = memorySongs.value.length >= MEMORY_PAGE_SIZE;
  } catch {
    if (isCurrent()) memoryError.value = '获取听歌足迹失败，请稍后重试';
  } finally {
    if (isCurrent()) memoryLoading.value = false;
  }
};

const loadMoreMemorySongs = async () => {
  if (disposed || memoryLoading.value || memoryLoadingMore.value || !memoryHasMore.value) return;
  const artistId = getArtistId();
  const nextPage = memoryPage.value + 1;
  const token = ++memoryMoreToken;
  const isCurrent = () => !disposed && token === memoryMoreToken && artistId === getArtistId();
  memoryLoadingMore.value = true;
  try {
    const res = await getArtistMemoryListened(artistId, nextPage, MEMORY_PAGE_SIZE);
    if (!isCurrent()) return;
    if (!isRequestSuccessful(res)) {
      toastStore.loadFailed('听歌足迹歌曲');
      return;
    }
    const songs = mapArtistMemorySongs(extractList(res));
    if (songs.length === 0) {
      memoryHasMore.value = false;
      return;
    }
    memorySongs.value = [...memorySongs.value, ...songs];
    memoryPage.value = nextPage;
    memoryHasMore.value = songs.length >= MEMORY_PAGE_SIZE;
  } catch {
    if (isCurrent()) toastStore.loadFailed('听歌足迹歌曲');
  } finally {
    if (isCurrent()) memoryLoadingMore.value = false;
  }
};

const openArtistMemory = async () => {
  if (!userStore.isLoggedIn) {
    toastStore.loginRequired('查看听歌足迹');
    await router.push({ name: 'login' });
    return;
  }
  showMemoryDialog.value = true;
  await loadArtistMemory();
};

// 听歌足迹里的歌曲只带 mixsongid/hash/歌名，播放与详情都需要补齐最基本的歌曲信息
const buildMemorySong = (song: ArtistMemorySong): Song => {
  const meta = artist.value;
  const singerName = memory.value?.singerName || meta?.name || '';
  const cover = memory.value?.singerAvatar || meta?.pic || '';
  const artists = singerName
    ? [{ id: meta?.id, name: singerName, ...(cover ? { pic: cover } : {}) }]
    : undefined;
  return {
    id: String(song.id || song.hash),
    title: song.name,
    name: song.name,
    artist: singerName || '未知歌手',
    ...(artists ? { artists, singers: artists } : {}),
    album: '',
    albumName: '',
    duration: 0,
    coverUrl: cover,
    cover,
    audioUrl: '',
    hash: song.hash,
    mixSongId: song.id,
  };
};

const playMemorySong = async (song: ArtistMemorySong) => {
  if (!song || (!song.hash && !song.id)) return;
  const playable = buildMemorySong(song);
  try {
    const played = await playSongInContext(playlistStore, playerStore, playable, [playable]);
    if (!played) toastStore.unavailable('当前歌曲');
  } catch {
    toastStore.actionFailed('播放');
  }
};

const openMemorySongDetail = (song: ArtistMemorySong) => {
  if (!song) return;
  const meta = artist.value;
  const singerName = memory.value?.singerName || meta?.name || '';
  const cover = memory.value?.singerAvatar || meta?.pic || '';
  const query: Record<string, string> = { type: 'music', title: song.name };
  if (singerName) query.artist = singerName;
  if (song.hash) query.hash = song.hash;
  if (song.id) query.mixSongId = String(song.id);
  if (meta?.id) query.artistId = String(meta.id);
  if (cover) query.cover = cover;
  showMemoryDialog.value = false;
  void router.push({
    name: 'song-detail',
    params: { id: song.hash || String(song.id) },
    query,
  });
};

const openMemorySongMenu = (event: MouseEvent, song: ArtistMemorySong) => {
  event.preventDefault();
  memoryMenuSong.value = song;
  memoryMenuPoint.value = { x: event.clientX, y: event.clientY };
  memoryMenuOpen.value = true;
};

const handleMemoryMenuAction = (action: () => void | Promise<void>) => {
  closeMemorySongMenu();
  void action();
};

const ctxMemoryPlay = () => {
  const song = memoryMenuSong.value;
  if (song) void playMemorySong(song);
};

const ctxMemoryDetail = () => {
  const song = memoryMenuSong.value;
  if (song) openMemorySongDetail(song);
};

watch(showMemoryDialog, (open) => {
  if (!open) closeMemorySongMenu();
});

const toggleArtistFollow = async () => {
  const meta = artist.value;
  if (disposed || !meta || togglingFollow.value) return;
  if (!userStore.isLoggedIn) {
    toastStore.loginRequired('关注歌手');
    await router.push({ name: 'login' });
    return;
  }
  const resourceId = getArtistId();
  const generation = ++followGeneration;
  const isSessionCurrent = captureUserSession(userStore);
  const isCurrent = () =>
    !disposed &&
    generation === followGeneration &&
    resourceId === getArtistId() &&
    isSessionCurrent();
  togglingFollow.value = true;
  const previousFollowed = isFollowed.value;
  try {
    const response = previousFollowed ? await unfollowArtist(meta.id) : await followArtist(meta.id);
    if (!isCurrent()) return;
    if (!isRequestSuccessful(response)) {
      toastStore.actionFailed(previousFollowed ? '取消关注' : '关注');
      return;
    }
    if (previousFollowed) {
      userStore.removeFollowedArtist(meta.id);
      toastStore.actionCompleted('已取消关注');
    } else {
      userStore.addFollowedArtist(meta.id);
      toastStore.actionSucceeded('关注');
    }
  } catch {
    if (isCurrent()) toastStore.actionFailed(previousFollowed ? '取消关注' : '关注');
  } finally {
    if (isCurrent()) togglingFollow.value = false;
  }
};

const handleShareArtist = async () => {
  const meta = artist.value;
  if (!meta) return;
  const target = createShareTarget('artist', meta.id ?? getArtistId(), meta.name);
  if (!target) return;
  try {
    await copyShareTarget(target);
    toastStore.actionCompleted('分享链接已复制');
  } catch {
    toastStore.actionFailed('复制分享链接');
  }
};

const blacklistArtistId = computed(() => {
  const meta = artist.value;
  const id = meta?.singerid ?? meta?.author_id ?? meta?.id;
  const normalized = String(id ?? '').trim();
  return /^\d+$/.test(normalized) && !/^0+$/.test(normalized) ? normalized : '';
});

const blacklistArtistName = computed(() => {
  const meta = artist.value;
  return String(meta?.singername ?? meta?.author_name ?? meta?.name ?? '').trim();
});

const artistBlacklistStatus = computed(() =>
  contentBlacklistStore.status('singer', blacklistArtistId.value),
);

let blacklistGeneration = 0;
const blacklistScopeSources = [getArtistId, blacklistArtistId, ...userSessionSources(userStore)];
watch(
  blacklistScopeSources,
  () => {
    blacklistGeneration++;
    togglingBlacklist.value = false;
  },
  { flush: 'sync' },
);

const toggleArtistBlacklist = async () => {
  const singerId = blacklistArtistId.value;
  const name = blacklistArtistName.value;
  if (disposed || !userStore.isLoggedIn || !singerId || !name || togglingBlacklist.value) return;
  const generation = ++blacklistGeneration;
  const resourceId = getArtistId();
  const isSessionCurrent = captureUserSession(userStore);
  const isCurrent = () =>
    !disposed &&
    generation === blacklistGeneration &&
    resourceId === getArtistId() &&
    singerId === blacklistArtistId.value &&
    isSessionCurrent();
  togglingBlacklist.value = true;
  try {
    let currentStatus = artistBlacklistStatus.value;
    if (currentStatus === 'unknown') {
      const loaded = await contentBlacklistStore.ensureFullyLoaded('singer');
      if (!isCurrent()) return;
      if (!loaded) {
        toastStore.warning(contentBlacklistStore.singer.error || '已屏蔽歌手加载失败，请稍后重试');
        return;
      }
      currentStatus = contentBlacklistStore.status('singer', singerId);
    }
    if (currentStatus === 'unknown') {
      toastStore.warning('已屏蔽歌手加载失败，请稍后重试');
      return;
    }
    const entry =
      currentStatus === 'present'
        ? contentBlacklistStore.singer.entries.find(
            (item) => item.label === 'singer' && item.key === singerId,
          )
        : undefined;
    if (currentStatus === 'present' && !entry) return;
    const success = entry
      ? await contentBlacklistStore.remove(entry)
      : await contentBlacklistStore.addSinger({ singerId, name });
    if (!isCurrent()) return;
    if (success) toastStore.actionCompleted(entry ? '已取消屏蔽' : '已屏蔽歌手');
    else
      toastStore.warning(
        contentBlacklistStore.singer.error || `${entry ? '取消屏蔽' : '屏蔽歌手'}失败，请稍后重试`,
      );
  } finally {
    if (isCurrent()) togglingBlacklist.value = false;
  }
};

watch(
  blacklistScopeSources,
  () => {
    const singerId = blacklistArtistId.value;
    if (
      !disposed &&
      userStore.isLoggedIn &&
      singerId &&
      contentBlacklistStore.status('singer', singerId) === 'unknown'
    ) {
      void contentBlacklistStore.ensureFullyLoaded('singer');
    }
  },
  { immediate: true },
);

const secondaryActions = computed(() => {
  if (!artist.value) return [];
  const actions = [] as {
    icon: typeof iconHeart;
    label: string;
    disabled?: boolean;
    emphasized?: boolean;
    tone?: 'default' | 'favorite';
    onTap: () => void | Promise<void>;
  }[];

  if (userStore.isLoggedIn) {
    actions.push({
      icon: isFollowed.value ? iconHeartFilled : iconHeart,
      label: togglingFollow.value
        ? isFollowed.value
          ? '取消中...'
          : '关注中...'
        : isFollowed.value
          ? '已关注'
          : '关注',
      emphasized: isFollowed.value,
      tone: 'favorite' as const,
      onTap: toggleArtistFollow,
    });

    if (blacklistArtistId.value && blacklistArtistName.value) {
      actions.push({
        icon: iconEyeOff,
        label: togglingBlacklist.value
          ? artistBlacklistStatus.value === 'present'
            ? '取消中...'
            : '屏蔽中...'
          : artistBlacklistStatus.value === 'present'
            ? '取消屏蔽'
            : '屏蔽歌手',
        emphasized: artistBlacklistStatus.value === 'present',
        disabled: togglingBlacklist.value,
        onTap: toggleArtistBlacklist,
      });
    }
  }

  actions.push({
    icon: iconClock,
    label: '听歌足迹',
    onTap: openArtistMemory,
  });

  actions.push({
    icon: iconShare,
    label: '分享',
    onTap: handleShareArtist,
  });

  return actions;
});

const handleSongDoubleTapPlay = async (song: Song) => {
  const queueSongs = displayedSongs.value.slice() as Song[];
  if (queueSongs.length === 0) return;
  await replaceQueueAndPlay(playlistStore, playerStore, queueSongs, 0, song, {
    queueId: `queue:artist:${artist.value?.id ?? getArtistId()}`,
    title: artist.value?.name || '歌手',
    subtitle: '',
    type: 'artist',
    resumeScope: { kind: 'artist', id: String(artist.value?.id ?? getArtistId()) } as const,
  });
};

const handlePlayAll = async () => {
  const loader = songLoader;
  const generation = songFetchToken;
  const resourceId = getArtistId();
  const requestSortField = sortField.value;
  const requestSortOrder = sortOrder.value;
  const requestQuery = searchQuery.value;
  const isCurrent = () =>
    !disposed &&
    generation === songFetchToken &&
    resourceId === getArtistId() &&
    loader === songLoader;
  const queueSongs = displayedSongs.value.slice() as Song[];
  if (queueSongs.length === 0) return;
  const queueOpts = {
    queueId: `queue:artist:${artist.value?.id ?? getArtistId()}`,
    title: artist.value?.name || '歌手',
    subtitle: '',
    type: 'artist' as const,
    resumeScope: { kind: 'artist', id: String(artist.value?.id ?? getArtistId()) } as const,
  };
  const playRequest = replaceQueueAndPlay(
    playlistStore,
    playerStore,
    queueSongs,
    0,
    undefined,
    queueOpts,
  );
  const queue = playlistStore.getQueueById(queueOpts.queueId);
  const queuedSongs = queue?.songs;
  const queueRevision = queue?.playbackRevision;
  const isCurrentQueue = () =>
    isCurrent() &&
    playlistStore.activeQueueId === queueOpts.queueId &&
    playlistStore.getQueueById(queueOpts.queueId) === queue &&
    queue?.songs === queuedSongs &&
    queue?.playbackRevision === queueRevision;
  const played = await playRequest;
  if (!played || !isCurrentQueue()) return;
  // 后台等待全部加载完，静默更新播放队列
  if (loader && !loader.failed) {
    const allSongs = Array.from(await loader.waitForAll()) as Song[];
    if (!isCurrentQueue() || !loader.fullyLoaded || loader.failed) return;
    const sortedAllSongs = sortSongs(allSongs, requestSortField, requestSortOrder, {
      indexSource: allSongs,
    });
    const displayedAllSongs = filterSongsByQuery(sortedAllSongs, requestQuery);
    if (displayedAllSongs.length > queueSongs.length) {
      playlistStore.setPlaybackQueueWithOptions(
        Array.from(displayedAllSongs) as Song[],
        0,
        queueOpts,
      );
    }
  }
};
const openBatchDrawer = () => {
  if (songs.value.length === 0) return;
  showBatchDrawer.value = true;
};
// 歌手桶里记着上次听到哪一首，定位按钮优先去那儿
const bucketScope = computed(() => {
  const id = String(getArtistId() ?? '');
  if (!id) return null;
  return (
    playerStore.resumeScopes.find((entry) => entry.kind === 'artist' && entry.id === id) ?? null
  );
});

const bucketTrackId = computed(() => bucketScope.value?.trackId ?? '');

const bucketTarget = computed(() => {
  const trackId = bucketTrackId.value;
  if (!trackId) return null;
  const record = resumeRecordForScope(playerStore.$state, bucketScope.value);
  if (!record || !(record.position > 0)) return null;
  return { trackId, position: record.position };
});

// 只有在本页点播曲目才建卡（认领走 playTrack 的 resumeScope）；播放中进入或返回本页不自动认领。

// 有 position > 0 的记录就贴常驻卡；离开本页或开始播记录里那一集（不论入口）时收。
const pageResumeHintKey = computed(() => {
  const scope = bucketScope.value;
  return scope && bucketTarget.value ? scope.kind + ':' + scope.id : '';
});

// 换曲（含自动连播）也要重建常驻卡；pageResumeHintKey 保持 kind:id，续播请求按它认领。
const pageResumeHintTrackKey = computed(() => {
  const key = pageResumeHintKey.value;
  return key ? key + ':' + (bucketTarget.value?.trackId ?? '') : '';
});

// 页面会被 RouteKeepAlive 缓存住，缓存的页面照样会收到播放状态变化：
// 只有本页在前台时才允许收掉提示卡，否则会把别的页面刚弹出来的那些卡一起收掉。
const dismissPageResumeHint = () => {
  if (isActive.value) dismissResumeHint();
};

const showPageResumeHintNow = () => {
  const scope = bucketScope.value;
  const target = bucketTarget.value;
  if (!scope || !target) {
    dismissPageResumeHint();
    return;
  }
  // 正在接着播的就是记录里那一集：卡照样露一下（跳进来时能看到「上次听到这里」），
  // 但只当过场，动画放完自己收，不当常驻卡
  const playingThisOne =
    playerStore.isPlaying && String(playerStore.currentTrackId ?? '') === String(target.trackId);
  showPageResumeHint({
    kind: scope.kind,
    id: scope.id,
    scopeName: scope.name,
    cover: scope.cover,
    recordTitle: resumeRecordForScope(playerStore.$state, scope)?.title ?? '',
    recordPosition: target.position,
    trackId: target.trackId,
    sameTrack: String(playerStore.currentTrackId ?? '') === String(target.trackId),
    lingerMs: playingThisOne ? PLAYING_HINT_LINGER_MS : 0,
  });
};

watch(
  pageResumeHintTrackKey,
  (key) => {
    if (key) showPageResumeHintNow();
    else dismissPageResumeHint();
  },
  { immediate: true },
);

// 离开这一页就收卡；回来时有记录会重新贴
watch(isActive, (value) => {
  if (!value) dismissResumeHint();
});

// 缓存页面重新激活时补一次：上面那个 watch 只在离开时收卡，回来 key 没变不会再贴
onActivated(() => {
  if (pageResumeHintKey.value) showPageResumeHintNow();
});
onUnmounted(() => dismissPageResumeHint());

// 这一页一开始播放就收卡：点卡续播、双击某一集、播放全部、自动连播都算
watch(
  () => [playerStore.currentTrackId, playerStore.isPlaying] as const,
  () => {
    if (playerStore.isPlaying) dismissPageResumeHint();
  },
);

// 卡上点了「续播」：交给本页的定位 + 续播流程（滚到那一集、高亮、从记录位置播）
watch(
  () => resumeHintRequest.token,
  () => {
    if (!isActive.value) return;
    if (takeResumeHintRequest(pageResumeHintKey.value)) void handleLocate(true);
  },
);

const LOCATE_COOLDOWN_MS = 3000;
let lastLocateAt = 0;

// 列表是虚拟滚动的：数据刚到时会还没测量出行位置，多试几次才能真的滚到位。
// 3 秒窗口只用来判定「不在列表里」；曲目确实在列表里、只是列表还没测量好时多等一会儿，
// 否则刚打开页面那一下永远滚不过去。
const LOCATE_RETRY_MS = 150;
// 等列表加载和真去滚这一行共用一个窗口（取大的那个值），到点就不再耗着
const LOCATE_WAIT_MS = 20000;

/** 等列表停止加载；到窗口上限还没好就返回 false，别拿半截列表判「不在」。 */
const waitSongsLoaded = async (): Promise<boolean> => {
  const start = Date.now();
  while (loadingSongs.value && Date.now() - start <= LOCATE_WAIT_MS) {
    await new Promise((resolve) => {
      window.setTimeout(resolve, LOCATE_RETRY_MS);
    });
  }
  return !loadingSongs.value;
};

const revealSongRow = async (trackId: string): Promise<boolean> => {
  if (!trackId) return false;
  const loaded = await waitSongsLoaded();
  if (!loaded) return false;
  const start = Date.now();
  while (Date.now() - start <= LOCATE_WAIT_MS && !disposed) {
    if (songs.value.some((song) => String(song.id) === trackId)) {
      if (await songListRef.value?.scrollToSong?.(trackId)) return true;
    } else if (songsAllLoaded.value) {
      // 分页全加载完还是找不到：是真的不在这个列表里，不用再等
      return false;
    }
    await new Promise((resolve) => {
      window.setTimeout(resolve, LOCATE_RETRY_MS);
    });
  }
  return false;
};

// 缓存里的旧页面也会收到路由变化：只有「当前就是这一页」时才允许定位与续播
const isCurrentRoute = () =>
  String(route.name ?? '') === 'artist-detail' &&
  String(route.params.id ?? '') === String(getArtistId());
// 延迟续播的归属校验与取消统一收在 composable 里，三个详情页共用同一份边界。
const { clearResumePlayTimer, scheduleResumePlay } = useDeferredResumePlay({
  isActive: () => isActive.value,
  isDisposed: () => disposed,
  isCurrentRoute,
  playSong: handleSongDoubleTapPlay,
});

// 页面被切走就把还没到点的续播取消掉，免得它隔着页面把播放抢过去
watch(isActive, (value) => {
  if (!value) {
    clearResumePlayTimer();
    // 同时重置定位冷却状态：返回后再点进来要能重新滚过去
    lastLocateAt = 0;
  }
});

// 记录指向的那一首已经不在本页了：把这条续播记录一起删掉
const forgetResumeScopeOf = (trackId: string) => {
  const scope = playerStore.resumeScopes.find(
    (entry) => entry.trackId === trackId && entry.kind === 'artist',
  );
  if (!scope) return;
  playerStore.forgetResumeScope(scope.kind, scope.id);
};

// fromResumeCard: true = 续播卡点名要那一首（带进度续播）；false = 页面上的「定位」按钮
const handleLocate = async (fromResumeCard = false) => {
  if (!isCurrentRoute()) return;
  const now = Date.now();
  if (now - lastLocateAt < LOCATE_COOLDOWN_MS) return;
  lastLocateAt = now;
  // 定位按钮只认当前播放；续播卡点进来时才用卡上记的那一首
  const bucketEntry = fromResumeCard ? bucketTarget.value : null;
  const targetId = bucketEntry?.trackId ?? String(playerStore.currentTrackId ?? '');
  clearResumePlayTimer();
  // 既没记录、也没在播：没有定位对象，页面停最上方
  if (!targetId) return;
  // 搜索词把它过滤掉了：先清空搜索，再滚
  if (searchQuery.value && !displayedSongs.value.some((song) => String(song.id) === targetId)) {
    searchQuery.value = '';
  }
  const reached = await revealSongRow(targetId);
  if (!reached) {
    // 列表加载完了、总数里真的没有这一首（下架/被删）：提示一句、删掉这条记录，页面停最上方
    if (
      bucketEntry &&
      songsAllLoaded.value &&
      !songs.value.some((song) => String(song.id) === targetId)
    ) {
      forgetResumeScopeOf(targetId);
    }
    return;
  }
  const isCurrentTrack = String(playerStore.currentTrackId ?? '') === targetId;
  // 当前播放那一行本来就有高亮；滚过去的是别的行，就闪一下让人看见
  if (!isCurrentTrack) songListRef.value?.flashSong?.(targetId);
  const targetEntry = bucketEntry;
  // 没有进度记录就只滚不播；正在播这一首也不用重来
  if (!targetEntry) return;
  if (isCurrentTrack && playerStore.isPlaying) return;
  // 要不要真的播，听「定位后自动续播」开关
  if (!settingStore.resumeAutoPlayOnLocate) return;
  const targetSong = songs.value.find((song) => String(song.id) === targetId);
  if (targetSong) scheduleResumePlay(targetSong, targetEntry.position);
};

// 点了续播卡过来时只会留下一条续播请求：列表就绪、这一页的卡认得出自己就认领一次
const consumeLocateRequest = (): boolean => {
  if (!isActive.value) return false;
  if (loadingSongs.value || songs.value.length === 0) return false;
  if (!takeResumeHintRequest(pageResumeHintKey.value)) return false;
  void handleLocate(true);
  return true;
};

// 等歌曲列表真正就绪（不被 loading 挡住）再定位，否则虚拟列表还没有行可以滚
watch(
  [() => songs.value.length, loadingSongs],
  ([length, isLoading]) => {
    if (length === 0 || isLoading) return;
    consumeLocateRequest();
  },
  { immediate: true },
);

// 请求可能比这一页的续播桶晚到：key 一就绪再认领一次
watch(pageResumeHintKey, () => {
  consumeLocateRequest();
});

const getAlbumCardProps = (album: ReturnType<typeof mapAlbumMeta>): ArtistAlbumCardProps => {
  return {
    id: album.id,
    name: album.name,
    coverUrl: album.pic,
    artist: album.singerName,
    publishTime: album.publishTime,
  };
};

const albumSearchQuery = ref('');

const filteredAlbums = computed(() => {
  const query = albumSearchQuery.value.trim().toLowerCase();
  if (!query) return albums.value;
  return albums.value.filter((album) => {
    const name = album.name?.toLowerCase() || '';
    const publishTime = album.publishTime?.toLowerCase() || '';
    return name.includes(query) || publishTime.includes(query);
  });
});

const albumCards = computed(() => filteredAlbums.value.map((entry) => getAlbumCardProps(entry)));

const mapMvItem = (item: Record<string, unknown>): ArtistMvCardProps => {
  const hdpic = String(item.hdpic ?? item.cover ?? '').replace('{size}', '400');
  const cover = String(item.cover ?? '');
  return {
    videoId: item.video_id as string | number,
    hash: String(item.mkv_qhd_hash ?? item.mkv_sd_hash ?? ''),
    title: String(item.video_name ?? ''),
    coverUrl: hdpic || cover,
    artist: String(item.author_name ?? ''),
    duration: Number(item.timelength ?? 0),
    publishDate: String(item.publish_date ?? '').split(' ')[0],
    albumAudioId: item.album_audio_id as string | number | undefined,
  };
};

const fetchMvs = async (page = 1) => {
  if (disposed || loadingMvs.value) return;
  const artistId = getArtistId();
  const requestTag = mvTag.value;
  const requestToken = ++mvFetchToken;
  const isCurrent = () =>
    !disposed &&
    artistId === getArtistId() &&
    requestTag === mvTag.value &&
    requestToken === mvFetchToken;
  loadingMvs.value = true;
  try {
    const res = await getArtistVideos(artistId, page, 30, requestTag);
    if (!isCurrent()) return;

    const record = res && typeof res === 'object' ? (res as Record<string, unknown>) : {};
    const list = extractList(res);
    const total = Number(record.total ?? 0);
    const mapped = list
      .map((item: unknown) =>
        item && typeof item === 'object' ? mapMvItem(item as Record<string, unknown>) : null,
      )
      .filter((item): item is ArtistMvCardProps => item !== null && !!item.videoId);

    if (page === 1) {
      mvs.value = mapped;
    } else {
      mvs.value = [...mvs.value, ...mapped];
    }
    mvTotal.value = total;
    mvPage.value = page;
    mvHasMore.value = mvs.value.length < total;
    mvFetched.value = true;
  } catch {
    if (isCurrent()) toastStore.loadFailed('歌手MV');
  } finally {
    if (isCurrent()) loadingMvs.value = false;
  }
};

// const loadedMvCount = computed(() => (mvFetched.value ? mvTotal.value : 0));

const mvTagOptions = [
  { value: 'all' as const, label: '全部' },
  { value: 'official' as const, label: '官方' },
  { value: 'live' as const, label: '现场' },
  { value: 'fan' as const, label: '饭制' },
  { value: 'artist' as const, label: '歌手发布' },
];

const switchMvTag = (tag: typeof mvTag.value) => {
  if (tag === mvTag.value) return;
  mvFetchToken++;
  loadingMvs.value = false;
  mvTag.value = tag;
  mvs.value = [];
  mvTotal.value = 0;
  mvPage.value = 1;
  mvHasMore.value = false;
  mvFetched.value = false;
  void fetchMvs(1);
};

const albumSortOptions = [
  { value: 'new' as const, label: '最新' },
  { value: 'hot' as const, label: '热门' },
];

const resetAlbumPaging = () => {
  albumFetchToken += 1;
  loadingAlbums.value = false;
  albums.value = [];
  albumPage.value = 1;
  albumHasMore.value = false;
  albumFetched.value = false;
};

const switchAlbumSort = (sort: unknown) => {
  if (sort !== 'new' && sort !== 'hot') return;
  settingStore.artistAlbumSort = sort;
  if (sort === albumSort.value) return;
  albumSort.value = sort;
  resetAlbumPaging();
  if (activeTab.value === 'albums') void fetchMoreAlbums();
};

const fetchMoreAlbums = async () => {
  if (disposed || loadingAlbums.value || (albumFetched.value && !albumHasMore.value)) return;
  const artistId = getArtistId();
  const nextPage = albumFetched.value ? albumPage.value + 1 : 1;
  const requestSort = albumSort.value;
  const requestToken = ++albumFetchToken;
  const isCurrent = () =>
    !disposed &&
    requestToken === albumFetchToken &&
    requestSort === albumSort.value &&
    artistId === getArtistId();
  loadingAlbums.value = true;
  try {
    const res = await getArtistAlbums(artistId, nextPage, 30, requestSort);
    if (!isCurrent()) return;

    const fetched = extractList(res).map((item) => mapAlbumMeta(item));
    if (nextPage === 1) {
      albums.value = fetched;
    } else {
      albums.value = [...albums.value, ...fetched];
    }
    albumPage.value = nextPage;
    albumFetched.value = true;
    const totalAlbums = artist.value?.albumCount ?? 0;
    albumHasMore.value =
      fetched.length >= 30 && (totalAlbums <= 0 || albums.value.length < totalAlbums);
  } catch {
    if (isCurrent()) toastStore.loadFailed('歌手专辑');
  } finally {
    if (isCurrent()) {
      loadingAlbums.value = false;
    }
  }
};

const scrollContainerRef = useScrollContainer();

const pageScrollRef = ref<PageScrollHandle | null>(null);
const { onTabPointerDown, onTabDoubleClick } = useTabDoubleClickTop(() => pageScrollRef.value);
const loadMoreSentinelRef = ref<HTMLElement | null>(null);
let loadMoreObserver: IntersectionObserver | null = null;

const setupLoadMoreObserver = () => {
  loadMoreObserver?.disconnect();
  const root = scrollContainerRef.value ?? null;
  loadMoreObserver = new IntersectionObserver(
    (entries) => {
      const entry = entries[0];
      if (!entry?.isIntersecting) return;
      if (activeTab.value === 'mvs' && mvHasMore.value && !loadingMvs.value) {
        void fetchMvs(mvPage.value + 1);
      }
      if (activeTab.value === 'albums' && albumHasMore.value && !loadingAlbums.value) {
        void fetchMoreAlbums();
      }
    },
    { root, rootMargin: '0px 0px 300px 0px' },
  );
  if (loadMoreSentinelRef.value) {
    loadMoreObserver.observe(loadMoreSentinelRef.value);
  }
};

watch(loadMoreSentinelRef, (el) => {
  if (!loadMoreObserver) {
    setupLoadMoreObserver();
    return;
  }
  loadMoreObserver.disconnect();
  if (el) loadMoreObserver.observe(el);
});

watch(scrollContainerRef, () => {
  setupLoadMoreObserver();
});

onMounted(() => {
  void fetchData();
  loadActiveTabData();
  setupLoadMoreObserver();
});

onActivated(() => {
  loadActiveTabData();
  if (!artist.value && !loading.value) {
    // fetchData 会读取当前歌曲排序，不再同时发起一次排序加载。
    songSort.value = settingStore.artistSongSort;
    void fetchData();
  }
  // 其他歌手页可能已修改偏好；恢复缓存时同步排序和数据，避免标签与结果不一致。
  switchSongSort(settingStore.artistSongSort);
  switchAlbumSort(settingStore.artistAlbumSort);
  if (songs.value.length > 0 && !loadingSongs.value) {
    consumeLocateRequest();
  }
});

const mapHotwordSongs = (rawList: unknown[]) => rawList.map((item) => mapArtistHotwordSong(item));

// 热词接口只返回 album_id/album_audio_id，专辑名与封面由 completeSongMetadata 补齐；
// 补齐后用歌手头像补缺省封面；合唱身份只在姓名明确匹配时补齐
const finalizeHotwordSongs = (songs: Song[]): Song[] => {
  const cover = hotwordCover.value;
  const artistId = artist.value?.id;
  const fallbackArtist = hotwordSingerName.value || '未知歌手';
  return songs.map((song) => {
    const artists = (song.artists ?? song.singers)?.map((entry) => {
      const name = entry.name?.trim();
      const matchesSinger = !!name && name === hotwordSingerName.value.trim();
      const matchesArtist = !!name && name === artist.value?.name?.trim();
      if (
        (!matchesSinger && !matchesArtist) ||
        (entry.id && String(entry.id) !== String(artistId))
      ) {
        return entry;
      }
      const matchingCover = matchesArtist ? artist.value?.pic || cover : cover;
      return {
        ...entry,
        ...(entry.id || !artistId ? {} : { id: artistId }),
        ...(entry.pic || !matchingCover ? {} : { pic: matchingCover }),
      };
    });
    return {
      ...song,
      coverUrl: song.coverUrl || cover,
      cover: song.cover || cover,
      ...(artists && artists.length > 0 ? { artists, singers: artists } : {}),
      ...(!song.artist || song.artist === '未知歌手' ? { artist: fallbackArtist } : {}),
    };
  });
};

const selectHotword = async (word: string) => {
  const targetWord = word.trim();
  if (!targetWord) return;
  if (disposed || (selectedHotword.value === targetWord && hotwordSongs.value.length > 0)) return;
  hotwordPlayToken += 1;
  hotwordSongsPlaying.value = false;
  selectedHotword.value = targetWord;
  const artistId = getArtistId();
  const token = ++hotwordSongsFetchToken;
  const isCurrent = () =>
    !disposed &&
    token === hotwordSongsFetchToken &&
    artistId === getArtistId() &&
    selectedHotword.value === targetWord;
  hotwordSongsLoading.value = true;
  hotwordSongs.value = [];
  hotwordSongsTotal.value = 0;
  hotwordSongsPage.value = 1;
  hotwordSongsHasMore.value = false;
  try {
    const res = await getArtistHotwordSongs(artistId, targetWord, 1, HOTWORD_SONGS_PAGE_SIZE);
    if (!isCurrent()) return;
    if (!isRequestSuccessful(res)) {
      toastStore.loadFailed('热词歌曲');
      return;
    }
    const raw = extractObject(res) as Record<string, unknown> | undefined;
    const total = Number(raw?.total ?? 0) || 0;
    const mapped = await completeSongMetadata(mapHotwordSongs(extractList(res)), isCurrent);
    if (!isCurrent()) return;
    hotwordSongs.value = finalizeHotwordSongs(mapped);
    hotwordSongsTotal.value = total > 0 ? total : mapped.length;
    hotwordSongsHasMore.value = hotwordSongs.value.length < hotwordSongsTotal.value;
  } catch {
    if (isCurrent()) toastStore.loadFailed('热词歌曲');
  } finally {
    if (isCurrent()) hotwordSongsLoading.value = false;
  }
};

// 返回是否成功推进一页，播放全部据此中止失败/重复页，不能把未加载完整的列表当作全部。
const loadMoreHotwordSongs = async (): Promise<boolean> => {
  if (disposed || hotwordSongsLoading.value || !hotwordSongsHasMore.value) return false;
  const word = selectedHotword.value;
  if (!word) return false;
  const artistId = getArtistId();
  const nextPage = hotwordSongsPage.value + 1;
  const token = ++hotwordSongsFetchToken;
  const isCurrent = () =>
    !disposed &&
    token === hotwordSongsFetchToken &&
    artistId === getArtistId() &&
    selectedHotword.value === word;
  hotwordSongsLoading.value = true;
  try {
    const res = await getArtistHotwordSongs(artistId, word, nextPage, HOTWORD_SONGS_PAGE_SIZE);
    if (!isCurrent()) return false;
    if (!isRequestSuccessful(res)) {
      toastStore.loadFailed('热词歌曲');
      return false;
    }
    const mapped = await completeSongMetadata(mapHotwordSongs(extractList(res)), isCurrent);
    if (!isCurrent()) return false;
    const finalized = finalizeHotwordSongs(mapped);
    const existingKeys = new Set(hotwordSongs.value.map((song) => String(song.id || song.hash)));
    const appended = finalized.filter((song) => {
      const key = String(song.id || song.hash);
      if (existingKeys.has(key)) return false;
      existingKeys.add(key);
      return true;
    });
    if (appended.length === 0) {
      // 空页或接口重复返回上一页时保留页码以便重试，不继续循环也不播放不全的队列。
      toastStore.loadFailed('热词歌曲');
      return false;
    }
    hotwordSongs.value = [...hotwordSongs.value, ...appended];
    hotwordSongsPage.value = nextPage;
    hotwordSongsHasMore.value = hotwordSongs.value.length < hotwordSongsTotal.value;
    return true;
  } catch {
    if (isCurrent()) toastStore.loadFailed('热词歌曲');
    return false;
  } finally {
    if (isCurrent()) hotwordSongsLoading.value = false;
  }
};

const fetchHotwords = async () => {
  if (disposed || hotwordsLoading.value) return;
  const artistId = getArtistId();
  const token = ++hotwordsFetchToken;
  const isCurrent = () => !disposed && token === hotwordsFetchToken && artistId === getArtistId();
  hotwordsLoading.value = true;
  try {
    const res = await getArtistSongHotword(artistId);
    if (!isCurrent()) return;
    if (!isRequestSuccessful(res)) {
      toastStore.loadFailed('歌手热词');
      return;
    }
    const raw = extractObject(res);
    const meta = raw ? mapArtistHotwordMeta(raw) : null;
    if (!meta) {
      toastStore.loadFailed('歌手热词');
      return;
    }
    hotwordMeta.value = meta;
    hotwords.value = meta.list;
    hotwordsFetched.value = true;
    if (meta.list.length === 0) {
      selectedHotword.value = '';
      hotwordSongs.value = [];
      hotwordSongsTotal.value = 0;
      hotwordSongsHasMore.value = false;
      return;
    }
    const nextWord = meta.list.some((item) => item.word === selectedHotword.value)
      ? selectedHotword.value
      : meta.list[0].word;
    await selectHotword(nextWord);
  } catch {
    if (isCurrent()) toastStore.loadFailed('歌手热词');
  } finally {
    if (isCurrent()) hotwordsLoading.value = false;
  }
};

const playAllHotwordSongs = async () => {
  if (
    disposed ||
    hotwordSongsPlaying.value ||
    hotwordSongsLoading.value ||
    !selectedHotword.value
  ) {
    return;
  }
  const artistId = getArtistId();
  const word = selectedHotword.value;
  const token = ++hotwordPlayToken;
  const isCurrent = () =>
    !disposed &&
    token === hotwordPlayToken &&
    artistId === getArtistId() &&
    selectedHotword.value === word;
  hotwordSongsPlaying.value = true;
  try {
    while (isCurrent() && hotwordSongsHasMore.value) {
      const previousCount = hotwordSongs.value.length;
      const previousPage = hotwordSongsPage.value;
      const advanced = await loadMoreHotwordSongs();
      if (!isCurrent() || !advanced) return;
      if (hotwordSongsPage.value <= previousPage || hotwordSongs.value.length <= previousCount) {
        toastStore.loadFailed('热词歌曲');
        return;
      }
    }
    if (!isCurrent()) return;
    const songs = sortedHotwordSongs.value.slice();
    if (songs.length < hotwordSongsTotal.value) {
      toastStore.loadFailed('热词歌曲');
      return;
    }
    if (songs.length === 0) return;
    const played = await replaceQueueAndPlay(
      playlistStore,
      playerStore,
      songs,
      0,
      songs[0],
      hotwordQueueOptions.value,
    );
    if (isCurrent() && !played) toastStore.unavailable('热词歌曲');
  } catch {
    if (isCurrent()) toastStore.actionFailed('播放');
  } finally {
    if (isCurrent()) hotwordSongsPlaying.value = false;
  }
};

// 点击和路由恢复共用懒加载逻辑。
const loadActiveTabData = () => {
  if (!isActive.value) return;
  if (activeTab.value === 'mvs' && !mvFetched.value) void fetchMvs(1);
  if (activeTab.value === 'albums' && !albumFetched.value) void fetchMoreAlbums();
  if (activeTab.value === 'hotwords' && !hotwordsFetched.value) void fetchHotwords();
};
watch(activeTab, loadActiveTabData);

onUnmounted(() => {
  disposed = true;
  detailFetchToken++;
  songFetchToken++;
  albumFetchToken++;
  mvFetchToken++;
  memoryFetchToken++;
  memoryMoreToken++;
  hotwordsFetchToken++;
  hotwordSongsFetchToken++;
  hotwordPlayToken++;
  hotwordCloudObserver?.disconnect();
  hotwordCloudObserver = null;
  songLoader?.abort();
  loadMoreObserver?.disconnect();
  loadMoreObserver = null;
});
</script>

<template>
  <PageScrollContainer ref="pageScrollRef" class="artist-detail-page">
    <div class="artist-detail-container bg-bg-main min-h-full">
      <DetailPageSkeleton
        v-if="loading && !artist?.id"
        typeLabel="ARTIST"
        cover="round"
        :expandedHeight="196"
      />

      <DetailPageError v-else-if="!artist?.id" resource-name="歌手" @retry="fetchData" />

      <template v-else-if="artist">
        <SliverHeader
          ref="sliverHeaderRef"
          typeLabel="ARTIST"
          :title="artist.name"
          :description="artistIntroPreview"
          @description-click="showIntroDialog = true"
          :coverUrl="artist.pic"
          :hasDetails="true"
          distribute-details
          :expandedHeight="196"
        >
          <template #details>
            <div class="contents text-text-secondary">
              <div class="text-[13px] font-semibold text-primary-text">
                {{ artist.songCount || songs.length }} 歌曲 •
                {{ artist.albumCount || albums.length }} 专辑
                <template v-if="artist.mvCount"> • {{ artist.mvCount }} MV </template>
              </div>
              <div
                v-if="
                  artistListenerItems.length ||
                  artist.fansCount ||
                  artist.birthday ||
                  artist.constellation
                "
                class="flex items-center gap-3 text-[12px] text-text-secondary"
              >
                <span
                  v-for="item in artistListenerItems"
                  :key="item.label"
                  class="flex items-center gap-1"
                >
                  <span class="font-semibold text-text-main">{{ item.value }}</span>
                  {{ item.label }}
                </span>
                <span v-if="artist.fansCount" class="flex items-center gap-1">
                  <span class="font-semibold text-text-main">{{
                    formatFansCount(artist.fansCount)
                  }}</span>
                  粉丝
                </span>
                <span v-if="artist.birthday">🎂 {{ artist.birthday }}</span>
                <span v-if="artist.constellation">{{ artist.constellation }}</span>
              </div>
            </div>
          </template>

          <template #actions>
            <ActionRow
              :secondaryActions="secondaryActions"
              :showPlaybackActions="activeTab === 'songs'"
              @play="handlePlayAll"
              @batch="openBatchDrawer"
            />
          </template>

          <template #collapsed-actions>
            <template v-if="activeTab === 'songs'">
              <Button
                variant="unstyled"
                size="icon"
                @click="handlePlayAll"
                class="action-icon hover:bg-[var(--control-hover-bg)] text-primary-text"
              >
                <Icon :icon="iconPlay" width="20" height="20" />
              </Button>
              <Button
                variant="unstyled"
                size="icon"
                @click="openBatchDrawer"
                class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
              >
                <Icon :icon="iconList" width="18" height="18" />
              </Button>
            </template>

            <Button
              v-if="userStore.isLoggedIn"
              variant="unstyled"
              size="icon"
              @click="toggleArtistFollow"
              class="action-icon hover:bg-[var(--control-hover-bg)] text-red-500"
            >
              <Icon :icon="isFollowed ? iconHeartFilled : iconHeart" width="18" height="18" />
            </Button>
            <Button
              v-if="userStore.isLoggedIn && blacklistArtistId && blacklistArtistName"
              variant="unstyled"
              size="icon"
              :disabled="togglingBlacklist"
              :tooltip="artistBlacklistStatus === 'present' ? '取消屏蔽' : '屏蔽歌手'"
              :aria-label="artistBlacklistStatus === 'present' ? '取消屏蔽' : '屏蔽歌手'"
              @click="toggleArtistBlacklist"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
            >
              <Icon :icon="iconEyeOff" width="18" height="18" />
            </Button>
            <Button
              variant="unstyled"
              size="icon"
              @click="handleShareArtist"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
            >
              <Icon :icon="iconShare" width="18" height="18" />
            </Button>
          </template>
        </SliverHeader>

        <BatchActionDrawer v-model:open="showBatchDrawer" :songs="songs" />

        <Tabs v-model="activeTab" class="w-full" :style="{ minHeight: tabsMinHeight }">
          <PageStickyHeader
            class="song-list-sticky sticky z-110 bg-bg-main"
            :style="{ top: `${tabsTop}px` }"
          >
            <div class="px-6">
              <div class="border-b border-[var(--border-subtle)]">
                <div class="flex items-center justify-between h-14">
                  <TabsList
                    class="bg-transparent border-none gap-8"
                    @pointerdown="onTabPointerDown"
                    @dblclick="onTabDoubleClick"
                  >
                    <TabsTrigger value="songs">
                      <span class="badge-label"
                        >歌曲 <Badge v-if="loadedSongCount > 0" :count="loadedSongCount"
                      /></span>
                    </TabsTrigger>
                    <TabsTrigger value="albums">
                      <span class="badge-label"
                        >专辑
                        <Badge v-if="albumFetched && albums.length > 0" :count="albums.length"
                      /></span>
                    </TabsTrigger>
                    <TabsTrigger value="mvs">
                      <span class="badge-label"
                        >MV <Badge v-if="mvFetched && mvs.length > 0" :count="mvs.length"
                      /></span>
                    </TabsTrigger>
                    <TabsTrigger value="hotwords">
                      <span class="badge-label"
                        >热词
                        <Badge
                          v-if="hotwordsFetched && hotwords.length > 0"
                          :count="hotwords.length"
                      /></span>
                    </TabsTrigger>
                  </TabsList>

                  <div v-if="activeTab === 'songs'" class="flex items-center gap-2">
                    <Select
                      :model-value="songSort"
                      :options="songSortOptions"
                      class="artist-sort-select"
                      aria-label="歌曲排序"
                      content-align="end"
                      @update:model-value="switchSongSort($event)"
                    />
                    <SongSearchInput v-model="searchQuery" />
                    <span class="inline-flex">
                      <Button
                        variant="unstyled"
                        size="icon"
                        @click="handleLocate()"
                        class="action-icon song-locate-btn"
                        tooltip="定位当前播放"
                      >
                        <Icon :icon="iconCurrentLocation" width="18" height="18" />
                      </Button>
                    </span>
                  </div>

                  <!-- 专辑 tab 右侧搜索 -->
                  <div v-if="activeTab === 'albums'" class="flex items-center gap-2">
                    <SongSearchInput v-model="albumSearchQuery" placeholder="搜索专辑..." />
                  </div>
                </div>
              </div>
            </div>

            <SongListHeader
              v-if="activeTab === 'songs'"
              :sortField="sortField"
              :sortOrder="sortOrder"
              :showCover="true"
              paddingClass="px-6"
              @sort="handleSort"
            />
          </PageStickyHeader>

          <div class="pb-12">
            <TabsContent value="songs" class="px-6 flex flex-col flex-1 min-h-0">
              <SongList
                ref="songListRef"
                :songs="displayedSongs"
                :contextSongs="sortedSongs"
                :searchQuery="searchQuery"
                :disableInternalFilter="true"
                :loading="loadingSongs"
                :active="activeTab === 'songs'"
                :activeId="activeSongId"
                :showCover="true"
                :queueOptions="{
                  queueId: `queue:artist:${artist?.id ?? getArtistId()}`,
                  title: artist?.name || '歌手',
                  subtitle: '',
                  type: 'artist',
                  resumeScope: { kind: 'artist', id: String(artist?.id ?? getArtistId()) },
                }"
                :enableDefaultDoubleTapPlay="true"
                :onSongDoubleTapPlay="
                  settingStore.playbackQueueMode === 'context' ? handleSongDoubleTapPlay : undefined
                "
              />
            </TabsContent>

            <TabsContent value="albums" class="mt-4 px-6">
              <div class="flex items-center gap-3 mb-4 px-2">
                <Select
                  :model-value="albumSort"
                  :options="albumSortOptions"
                  class="artist-sort-select"
                  aria-label="专辑排序"
                  content-align="start"
                  @update:model-value="switchAlbumSort($event)"
                />
                <span v-if="albumFetched" class="text-[11px] text-text-secondary ml-auto">
                  共 {{ artist.albumCount || albums.length }} 张
                </span>
              </div>
              <VirtualGrid
                class="px-2"
                :items="albumCards"
                :loading="loadingAlbums && albums.length === 0"
                :active="activeTab === 'albums'"
                :itemMinWidth="180"
                :itemAspectRatio="1"
                :itemChromeHeight="66"
                :gap="20"
                :overscan="3"
                :paddingBottom="20"
                keyField="id"
              >
                <template #default="{ item }">
                  <AlbumCard v-bind="item" />
                </template>
              </VirtualGrid>
              <div
                v-if="albumHasMore"
                ref="loadMoreSentinelRef"
                class="flex justify-center py-4 text-[12px] text-text-secondary"
              >
                {{ loadingAlbums ? '加载中...' : '' }}
              </div>
            </TabsContent>

            <TabsContent value="mvs" class="mt-4 px-6">
              <div class="flex items-center gap-3 mb-4 px-2">
                <div class="flex items-center gap-1.5">
                  <Button
                    v-for="opt in mvTagOptions"
                    :key="opt.value"
                    variant="unstyled"
                    size="none"
                    :class="['mv-tag-btn', mvTag === opt.value ? 'is-active' : '']"
                    @click="switchMvTag(opt.value)"
                  >
                    {{ opt.label }}
                  </Button>
                </div>
                <span v-if="mvFetched" class="text-[11px] text-text-secondary ml-auto">
                  共 {{ mvTotal }} 个
                </span>
              </div>
              <VirtualGrid
                class="px-2"
                :items="mvs"
                :loading="loadingMvs && mvs.length === 0"
                :active="activeTab === 'mvs'"
                :itemMinWidth="200"
                :itemAspectRatio="16 / 9"
                :itemChromeHeight="66"
                :gap="20"
                :overscan="3"
                :paddingBottom="20"
                keyField="videoId"
              >
                <template #default="{ item }">
                  <MvCard v-bind="item" />
                </template>
              </VirtualGrid>
              <div
                v-if="mvHasMore"
                ref="loadMoreSentinelRef"
                class="flex justify-center py-4 text-[12px] text-text-secondary"
              >
                {{ loadingMvs ? '加载中...' : '' }}
              </div>
            </TabsContent>

            <TabsContent value="hotwords" class="mt-4 px-6">
              <div v-if="hotwordsLoading && !hotwordsFetched" class="artist-hotword-state">
                加载中...
              </div>
              <template v-else-if="hotwords.length > 0">
                <div class="artist-hotword-hero">
                  <div v-if="selectedHotword" class="artist-hotword-match">
                    <span class="artist-hotword-match-word">“{{ selectedHotword }}”</span>
                    <span v-if="hotwordSongsLoading && hotwordMatchedCount === 0">匹配中…</span>
                    <span v-else>匹配 {{ hotwordMatchedCount }} 首</span>
                  </div>
                  <div
                    ref="hotwordCloudRef"
                    class="artist-hotword-cloud"
                    :class="{ 'is-ready': hotwordCloudReady }"
                    :style="{
                      position: 'relative',
                      width: '100%',
                      height: `${hotwordCloudHeight}px`,
                    }"
                  >
                    <button
                      v-for="item in hotwordDisplayList"
                      :key="item.word"
                      type="button"
                      class="artist-hotword-bubble"
                      :class="{ 'is-active': selectedHotword === item.word }"
                      :data-hotword="item.word"
                      :style="hotwordBubbleItemStyle(item)"
                      :aria-pressed="selectedHotword === item.word"
                      @click="selectHotword(item.word)"
                    >
                      <span class="artist-hotword-bubble-word">{{ item.word }}</span>
                      <span class="artist-hotword-bubble-freq">{{ item.freq }}</span>
                    </button>
                  </div>
                </div>
                <div class="artist-hotword-songs">
                  <div class="artist-hotword-songs-toolbar">
                    <Button
                      variant="soft-primary"
                      size="default"
                      :disabled="
                        hotwordSongs.length === 0 || hotwordSongsLoading || hotwordSongsPlaying
                      "
                      @click="playAllHotwordSongs"
                    >
                      <Icon :icon="iconPlay" width="15" height="15" />
                      播放全部 {{ hotwordSongsTotal || hotwordSongs.length }}
                    </Button>
                  </div>
                  <SongListHeader
                    :sortField="hotwordSortField"
                    :sortOrder="hotwordSortOrder"
                    :showCover="true"
                    :showAlbum="true"
                    paddingClass="px-0"
                    @sort="handleHotwordSort"
                  />
                  <SongList
                    :songs="sortedHotwordSongs"
                    :contextSongs="sortedHotwordSongs"
                    :loading="hotwordSongsLoading && hotwordSongs.length === 0"
                    :active="activeTab === 'hotwords'"
                    :activeId="activeSongId"
                    :showCover="true"
                    :showAlbum="true"
                    :showDuration="true"
                    :queueOptions="hotwordQueueOptions"
                    :enableDefaultDoubleTapPlay="true"
                  />
                  <div v-if="hotwordSongsHasMore" class="flex justify-center py-4">
                    <Button
                      variant="soft-secondary"
                      size="small"
                      :disabled="hotwordSongsLoading || hotwordSongsPlaying"
                      @click="loadMoreHotwordSongs"
                    >
                      {{ hotwordSongsLoading ? '加载中...' : '加载更多' }}
                    </Button>
                  </div>
                </div>
              </template>
              <div v-else-if="!hotwordsLoading" class="artist-hotword-state">暂无热词数据</div>
            </TabsContent>
          </div>
        </Tabs>
        <Dialog
          v-model:open="showIntroDialog"
          title="歌手介绍"
          contentClass="detail-intro-dialog"
          showClose
        >
          <div v-if="artistIntroMetaRows.length" class="artist-intro-meta">
            <div
              v-for="item in artistIntroMetaRows"
              :key="item.label"
              class="artist-intro-meta-row"
            >
              {{ item.label }}：{{ item.value }}
            </div>
          </div>
          <div v-if="artistShortIntro" class="artist-intro-summary">
            <div class="artist-intro-label">简短介绍</div>
            <p class="artist-intro-summary-text">{{ artistShortIntro }}</p>
          </div>
          <div v-if="artistCooperateAuthors.length" class="artist-intro-cooperate">
            <div class="artist-cooperate-header">
              <span class="artist-intro-section-title">合作歌手</span>
              <span v-if="artist.cooperateAuthorTotal" class="artist-cooperate-total">
                共 {{ artist.cooperateAuthorTotal }} 位
              </span>
            </div>
            <div class="artist-cooperate-list">
              <button
                v-for="singer in artistCooperateAuthors"
                :key="singer.id || singer.name"
                type="button"
                class="artist-cooperate-item"
                :disabled="!singer.id"
                :title="
                  [singer.identityDesc, singer.cooperateDesc].filter(Boolean).join(' · ') ||
                  undefined
                "
                @click="openCooperateAuthor(singer.id)"
              >
                <span class="artist-cooperate-name">{{ singer.name }}</span>
                <span v-if="singer.cooperateDesc" class="artist-cooperate-desc">
                  {{ singer.cooperateDesc }}
                </span>
              </button>
            </div>
          </div>
          <section
            v-for="(section, index) in artistIntroSections"
            :key="`${index}-${section.title}`"
            class="artist-intro-section"
          >
            <h4 v-if="section.title" class="artist-intro-section-title">{{ section.title }}</h4>
            <p class="artist-intro-section-content">{{ section.content }}</p>
          </section>
        </Dialog>
        <Dialog
          v-model:open="showMemoryDialog"
          title="听歌回忆坐标"
          contentClass="detail-intro-dialog"
          :close-on-interact-outside="!memoryMenuOpen"
          showClose
        >
          <div v-if="memoryLoading" class="artist-memory-state">加载中...</div>
          <div v-else-if="memoryError" class="artist-memory-state">
            <span>{{ memoryError }}</span>
            <Button variant="soft-secondary" size="small" @click="loadArtistMemory"> 重试 </Button>
          </div>
          <template v-else-if="memory">
            <div class="artist-memory-overview">
              <div v-if="memoryUserName || memoryUserAvatar" class="artist-memory-user-row">
                <img
                  v-if="memoryUserAvatar"
                  :src="memoryUserAvatar"
                  alt=""
                  class="artist-memory-avatar"
                />
                <span v-if="memoryUserName" class="artist-memory-user-name">
                  {{ memoryUserName }}
                </span>
              </div>
              <div class="artist-memory-percent-line">
                <span class="artist-memory-percent-label">歌曲收听占比</span>
                <span class="artist-memory-percent-value">
                  {{ formatMemoryPercent(memory.listenPercent) }}
                </span>
              </div>
              <div class="artist-memory-progress">
                <div
                  class="artist-memory-progress-fill"
                  :style="{ width: `${memoryPercentBarWidth}%` }"
                ></div>
              </div>
              <div class="artist-memory-metrics">
                <div class="artist-memory-metric">
                  <span class="artist-memory-metric-label">关注时长</span>
                  <span class="artist-memory-metric-value">
                    {{ memory.followDay }}<small>天</small>
                  </span>
                </div>
                <div class="artist-memory-metric">
                  <span class="artist-memory-metric-label">我听过的歌曲数</span>
                  <span class="artist-memory-metric-value">
                    {{ memory.listenTotal
                    }}<small v-if="memory.songTotal">/{{ memory.songTotal }}</small
                    ><small>首</small>
                  </span>
                </div>
                <div class="artist-memory-metric">
                  <span class="artist-memory-metric-label">听歌时长</span>
                  <span class="artist-memory-metric-value">
                    {{ formatMemoryDurationNumber(memory.listenDuration) }}<small>分钟</small>
                  </span>
                </div>
              </div>
            </div>
            <div class="artist-memory-songs">
              <div class="artist-memory-songs-header">
                <span class="artist-intro-section-title">TA 的全部歌曲</span>
                <span class="artist-memory-songs-hint">已收听的歌曲会高亮显示</span>
              </div>
              <div v-if="memorySongs.length" class="artist-memory-song-list">
                <button
                  v-for="song in memorySongs"
                  :key="song.id || song.hash"
                  type="button"
                  class="artist-memory-song"
                  :class="{ 'is-listened': song.listened }"
                  :title="song.name"
                  @click="playMemorySong(song)"
                  @contextmenu.prevent="openMemorySongMenu($event, song)"
                >
                  <span class="artist-memory-song-name">{{ song.name }}</span>
                </button>
              </div>
              <div v-else class="artist-memory-empty">暂无收听记录</div>
              <div v-if="memoryHasMore" class="artist-memory-more">
                <Button
                  variant="soft-secondary"
                  size="small"
                  :disabled="memoryLoadingMore"
                  @click="loadMoreMemorySongs"
                >
                  {{ memoryLoadingMore ? '加载中...' : '加载更多' }}
                </Button>
              </div>
            </div>
          </template>
        </Dialog>
        <ContextMenuPanel
          :open="memoryMenuOpen && Boolean(memoryMenuSong)"
          :x="memoryMenuPoint.x"
          :y="memoryMenuPoint.y"
          :z-index="9990"
          @close="closeMemorySongMenu"
        >
          <button
            type="button"
            class="song-context-item"
            role="menuitem"
            @click="handleMemoryMenuAction(ctxMemoryPlay)"
          >
            播放
          </button>
          <button
            type="button"
            class="song-context-item"
            role="menuitem"
            @click="handleMemoryMenuAction(ctxMemoryDetail)"
          >
            查看详情
          </button>
        </ContextMenuPanel>
      </template>
    </div>
  </PageScrollContainer>
</template>

<style scoped>
@reference "@/style.css";

.artist-sort-select {
  min-width: 88px;
}

.artist-hotword-state {
  padding: 48px 0;
  text-align: center;
  color: var(--color-text-secondary);
  font-size: 13px;
}

.artist-hotword-hero {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 16px 22px 24px;
  margin-bottom: 16px;
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  background: var(--content-panel-bg);
}

.artist-hotword-match {
  display: flex;
  align-items: baseline;
  justify-content: flex-end;
  gap: 6px;
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1.4;
}

.artist-hotword-match-word {
  color: var(--color-text-main);
  font-weight: 700;
}

.artist-hotword-cloud {
  position: relative;
  width: 100%;
  opacity: 0;
  transition:
    height 0.2s ease,
    opacity 0.2s ease;
}

.artist-hotword-cloud.is-ready {
  opacity: 1;
}

.artist-hotword-bubble {
  position: absolute;
  top: 0;
  left: 0;
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  flex-shrink: 0;
  box-sizing: border-box;
  min-width: 0;
  overflow: hidden;
  border: none;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-text-main) 8%, transparent);
  color: color-mix(in srgb, var(--color-text-main) 88%, transparent);
  font-family: inherit;
  font-weight: 700;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition:
    transform 0.15s ease,
    background-color 0.15s ease,
    color 0.15s ease;
}

.artist-hotword-bubble:hover {
  transform: translateY(-1px);
  background: color-mix(in srgb, var(--color-text-main) 14%, transparent);
}

.artist-hotword-bubble.is-active {
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--color-primary) 82%, #fff),
    var(--color-primary)
  );
  color: var(--color-on-primary);
  box-shadow: 0 8px 22px color-mix(in srgb, var(--color-primary) 26%, transparent);
}

.artist-hotword-bubble.is-active:hover {
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--color-primary) 82%, #fff),
    var(--color-primary)
  );
}

.artist-hotword-bubble-word {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 700;
  white-space: nowrap;
}

.artist-hotword-bubble-freq {
  flex-shrink: 0;
  font-size: clamp(12px, 0.62em, 17px);
  font-weight: 600;
  opacity: 0.55;
}

.artist-hotword-bubble.is-active .artist-hotword-bubble-freq {
  opacity: 0.72;
}

.artist-hotword-songs-toolbar {
  margin-bottom: 8px;
}

.artist-intro-meta {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 20px;
  color: var(--color-text-main);
  font-size: 13px;
  line-height: 1.5;
}

.artist-intro-meta-row {
  min-width: 0;
  overflow-wrap: anywhere;
  /* 保留生日与星座之间的双空格间距 */
  white-space: pre-wrap;
}

.artist-intro-summary {
  margin-bottom: 16px;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--color-primary) 18%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--color-primary) 7%, transparent);
}

.artist-intro-label {
  margin-bottom: 4px;
  color: var(--color-primary-text);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.2px;
}

.artist-intro-summary-text {
  margin: 0;
  color: var(--color-text-main);
  font-size: 13px;
  line-height: 1.75;
}

.artist-intro-cooperate {
  margin-bottom: 20px;
}

.artist-cooperate-header {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 8px;
}

.artist-cooperate-header .artist-intro-section-title {
  margin-bottom: 0;
}

.artist-cooperate-total {
  color: var(--color-text-secondary);
  font-size: 11px;
}

.artist-cooperate-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.artist-cooperate-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  background: var(--control-muted-bg);
  color: var(--color-text-main);
  font-size: 12px;
  line-height: 1.4;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;
}

.artist-cooperate-item:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--color-primary) 30%, var(--border-light));
  background: var(--control-active-bg);
}

.artist-cooperate-item:disabled {
  cursor: default;
  opacity: 0.8;
}

.artist-cooperate-name {
  font-weight: 600;
}

.artist-cooperate-desc {
  color: var(--color-text-secondary);
  font-size: 11px;
}

.artist-memory-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  min-height: 120px;
  color: var(--color-text-secondary);
  font-size: 13px;
}

.artist-memory-overview {
  margin-bottom: 20px;
  padding: 14px 16px;
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  background: var(--control-muted-bg);
}

.artist-memory-user-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

.artist-memory-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  object-fit: cover;
}

.artist-memory-user-name {
  color: var(--color-text-main);
  font-size: 13px;
  font-weight: 600;
}

.artist-memory-percent-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 8px;
}

.artist-memory-percent-label {
  color: var(--color-text-main);
  font-size: 15px;
  font-weight: 700;
}

.artist-memory-percent-value {
  color: var(--color-text-main);
  font-size: 22px;
  font-weight: 800;
  line-height: 1;
}

.artist-memory-progress {
  height: 6px;
  margin-bottom: 16px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-primary) 16%, transparent);
  overflow: hidden;
}

.artist-memory-progress-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--color-primary);
}

.artist-memory-metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.artist-memory-metric {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.artist-memory-metric-label {
  color: var(--color-text-secondary);
  font-size: 11px;
  line-height: 1.4;
}

.artist-memory-metric-value {
  color: var(--color-text-main);
  font-size: 18px;
  font-weight: 700;
  line-height: 1.2;
}

.artist-memory-metric-value small {
  margin-left: 2px;
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 500;
}

.artist-memory-songs-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.artist-memory-songs-header .artist-intro-section-title {
  margin-bottom: 0;
}

.artist-memory-songs-hint {
  color: var(--color-text-secondary);
  font-size: 11px;
}

.artist-memory-song-list {
  display: flex;
  flex-wrap: wrap;
  align-content: flex-start;
  gap: 6px 8px;
}

.artist-memory-song {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 4px 8px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--color-text-main);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.15s ease;
}

.artist-memory-song:hover {
  background: var(--control-muted-bg);
}

.artist-memory-song.is-listened {
  color: var(--color-primary-text);
  background: color-mix(in srgb, var(--color-primary) 14%, transparent);
  font-weight: 600;
}

.artist-memory-song-name {
  min-width: 0;
  max-width: 170px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.artist-memory-empty {
  padding: 12px 0;
  color: var(--color-text-secondary);
  font-size: 12px;
}

.artist-memory-more {
  display: flex;
  justify-content: center;
  margin-top: 12px;
}

.artist-intro-section + .artist-intro-section {
  margin-top: 20px;
}

.artist-intro-section-title {
  margin: 0 0 8px;
  color: var(--color-primary-text);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.4;
}

.artist-intro-section-content {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1.8;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.search-expand-enter-active,
.search-expand-leave-active {
  transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
}
.search-expand-enter-from,
.search-expand-leave-to {
  opacity: 0;
  width: 0;
  transform: translateX(10px);
}

:deep(.song-list) {
  @apply px-0;
}

.mv-tag-btn {
  @apply px-3 py-1.5 rounded-lg text-[12px] font-semibold text-text-secondary transition-all;
  background: transparent;
}

.mv-tag-btn:hover {
  @apply text-text-main;
  background: color-mix(in srgb, var(--color-text-main) 6%, transparent);
}

.mv-tag-btn.is-active {
  @apply text-primary-text;
  background: var(--color-primary-light);
}
</style>
