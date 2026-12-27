<script setup lang="ts">
import Tag from '@/components/ui/Tag.vue';
import { useRouteTabs } from '@/composables/useRouteTabs';
import { useTabDoubleClickTop, type PageScrollHandle } from '@/composables/useTabDoubleClickTop';
import PageStickyHeader from '@/components/ui/PageStickyHeader.vue';
defineOptions({ name: 'song-detail-page' });
import { ref, onMounted, onBeforeUnmount, computed, watch, nextTick } from 'vue';
import { useElementSize } from '@vueuse/core';
import { useRoute, useRouter } from 'vue-router';
import {
  getMusicComments,
  getMusicMainComments,
  getMusicTopLikedComments,
  getMusicNewestComments,
  getPlaylistComments,
  getAlbumComments,
  getMusicClassifyComments,
  getMusicHotwordComments,
  getFavoriteCount,
  getCommentCount,
  type MusicCommentOrder,
} from '@/api/comment';
import {
  getSongMetadata,
  getSongPrivilegeLite,
  getSongRanking,
  getSongRankingFilter,
} from '@/api/music';
import { mapCommentItem } from '@/utils/mappers';
import { enrichCommentsWithYoungVip } from '@/utils/commentVipCache';
import type { Comment } from '@/models/comment';
import type { Song } from '@/models/song';
import { applyMissingSongMetadata, needsSongMetadata } from '@/utils/mappers/songMetadata';
import { readPositiveId } from '@/utils/mappers/shared';
import { getSongEffectTags, getSongQualityTags } from '@/utils/song';
import { buildArtistLinks } from '@/utils/artistLinks';
import Tabs from '@/components/ui/Tabs.vue';
import TabsList from '@/components/ui/TabsList.vue';
import TabsTrigger from '@/components/ui/TabsTrigger.vue';
import TabsContent from '@/components/ui/TabsContent.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import CommentComposer from '@/components/music/CommentComposer.vue';
import CommentList from '@/components/music/CommentList.vue';
import ArtistLinks from '@/components/music/ArtistLinks.vue';
import SliverHeader from '@/components/music/DetailPageSliverHeader.vue';
import ActionRow from '@/components/music/DetailPageActionRow.vue';
import DetailPageError from '@/components/music/DetailPageError.vue';
import DetailPageSkeleton from '@/components/music/DetailPageSkeleton.vue';
import SongDataPanel from '@/components/music/SongDataPanel.vue';
import SongInteractionPanel from '@/components/music/SongInteractionPanel.vue';
import AddToPlaylistDialog from '@/components/music/AddToPlaylistDialog.vue';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import Button from '@/components/ui/Button.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import { useStickyTabsLayout } from '@/composables/useStickyTabsLayout';
import { useToastStore } from '@/stores/toast';
import { isTransientPlaybackQueue, usePlaylistStore } from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useUserStore } from '@/stores/user';
import { playSongInContext } from '@/utils/playback';
import { isPlayableSong } from '@/utils/song';
import { copyShareTarget, createSongShareTarget, isSongHashId } from '@/utils/share';
import { iconChevronDown, iconClock, iconFlame, iconList, iconPlay, iconShare } from '@/icons';

interface CommentPayload {
  hot?: Comment[];
  list: Comment[];
  total: number;
  classifyList: Array<{ id: number | string; name: string; count?: number }>;
  hotwordList: Array<{ content: string; count?: number }>;
}

const route = useRoute();
const router = useRouter();
const toastStore = useToastStore();
const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const userStore = useUserStore();
const id = route.params.id as string;
// SongDetail 只服务 song-detail 与 song-comments 两个单曲路由：query.type 省略、为空串或非法值时
// 一律回退单曲 music（白名单校验），避免插件传入 ?type=foo 时落到专辑评论分支。
const isCommentsRoute = route.name === 'song-comments';
const queryType = Array.isArray(route.query.type) ? route.query.type[0] : route.query.type;
const type: 'music' | 'playlist' | 'album' =
  queryType === 'music' || queryType === 'playlist' || queryType === 'album' ? queryType : 'music';

const detailSong = ref<Song | null>(null);
const showPlaylistDialog = ref(false);
const isPlaylistLoading = ref(false);

const songTitle = computed(
  () => String(route.query.title ?? '').trim() || detailSong.value?.name?.trim() || '',
);
const songArtist = computed(() => readText(route.query.artist, detailSong.value?.artist));
const songAlbum = computed(() => readText(route.query.album, detailSong.value?.album));
const songHash = computed(() =>
  String(route.query.hash ?? detailSong.value?.hash ?? (isSongHashId(id) ? id : '')),
);
const songArtistIdFromQuery = computed(() =>
  readPositiveId(route.query.artistId, detailSong.value?.artists?.[0]?.id),
);
const songAlbumId = computed(() => readPositiveId(route.query.albumId, detailSong.value?.albumId));
const songMixSongId = computed(() =>
  String(route.query.mixSongId ?? detailSong.value?.mixSongId ?? (isSongHashId(id) ? '' : id)),
);

// 指数接口只接受专辑歌曲 ID/MixSongID，不把权限接口的普通 audio_id 或 hash 当作歌曲身份。
const songDataId = computed(() =>
  readPositiveId(
    route.query.albumAudioId,
    detailSong.value?.albumAudioId,
    route.query.mixSongId,
    !detailSong.value && !isSongHashId(id) ? id : undefined,
  ),
);
const isMusicType = computed(() => type === 'music');
const resourceTitle = computed(() => songTitle.value || String(route.query.title ?? ''));
// const resourceSubtitle = computed(() => {
//   if (type === 'music') {
//     return [songArtist.value, songAlbum.value].filter(Boolean).join(' • ');
//   }
//   return String(route.query.artist ?? route.query.subtitle ?? '');
// });
const resourceCover = computed(() => readText(route.query.cover, detailSong.value?.coverUrl));
const headerTypeLabel = computed(() => {
  switch (type) {
    case 'music':
      return 'SONG';
    case 'playlist':
      return 'PLAYLIST';
    case 'album':
      return 'ALBUM';
    default:
      return 'COMMENTS';
  }
});

const headerTitle = computed(
  () => resourceTitle.value || (isCommentsRoute ? '歌曲评论' : title.value),
);
const hasSongContent = computed(() => Boolean(songTitle.value.trim()));

const commentTabValues = ['all', 'classify', 'hotword'] as const;
const commentOrderValues: MusicCommentOrder[] = ['all', 'hot', 'new'];
const commentCategoryValues = ['classify', 'hotword'] as const;
const {
  state: { tab: mainTab, commentTab: activeCommentTab },
  select: selectTabs,
  isActive,
} = useRouteTabs(
  {
    // useRouteTabs 以首项为默认值：song-comments 默认落在评论页签，显式 tab/mainTab 参数仍可覆盖。
    tab: isCommentsRoute
      ? (['comment', 'detail', 'data', 'interaction'] as const)
      : (['detail', 'data', 'interaction', 'comment'] as const),
    commentTab: commentTabValues,
  },
  { tab: 'mainTab' },
);
const sliverHeaderRef = ref<{ currentHeight?: number } | null>(null);
const { tabsTop, tabsMinHeight } = useStickyTabsLayout(sliverHeaderRef);

const activeCommentOrder = ref<MusicCommentOrder>('all');
const activeCommentOrderIndex = computed({
  get: () =>
    activeCommentTab.value === 'all' ? commentOrderValues.indexOf(activeCommentOrder.value) : -1,
  set: (value: number) => {
    const order = commentOrderValues[value];
    if (order) void handleCommentOrderChange(order);
  },
});
const activeCommentCategoryIndex = computed({
  get: () =>
    commentCategoryValues.indexOf(activeCommentTab.value as (typeof commentCategoryValues)[number]),
  set: (value: number) => {
    const tab = commentCategoryValues[value];
    if (tab) void handleCommentTabChange(tab);
  },
});

const isLoadingComments = ref(false);
const isLoadingClassify = ref(false);
const isLoadingHotword = ref(false);
const total = ref(0);
const hotComments = ref<Comment[]>([]);
const comments = ref<Comment[]>([]);
const page = ref(1);
const hasMore = ref(true);
let commentRequestGeneration = 0;
let commentMetaRequested = false;
let commentMetaGeneration = 0;

const classifyList = ref<Array<{ id: number | string; name: string; count?: number }>>([]);
const hotwordList = ref<Array<{ content: string; count?: number }>>([]);
const classifyComments = ref<Comment[]>([]);
const classifyPage = ref(1);
const hasMoreClassify = ref(true);
const selectedClassify = ref<number | string | null>(null);
const hotwordComments = ref<Comment[]>([]);
const hotwordPage = ref(1);
const hasMoreHotword = ref(true);
const selectedHotword = ref<string | null>(null);

const detailLoading = ref(isMusicType.value);
const detailFailed = ref(false);
let detailRequestGeneration = 0;
const privilegeData = ref<Record<string, unknown> | null>(null);
const songExtra = ref<Record<string, unknown> | null>(null);
const songAchievements = ref<Array<{ name: string; publishDate: string }>>([]);
const achievementsExpanded = ref(false);
const achievementPreviewCount = 8;
const visibleSongAchievements = computed(() =>
  achievementsExpanded.value
    ? songAchievements.value
    : songAchievements.value.slice(0, achievementPreviewCount),
);
const rankingData = ref<Record<string, unknown> | null>(null);
const rankingFilterData = ref<Record<string, unknown> | null>(null);
const rankingFilterLoading = ref(false);
const rankingFilterLoaded = ref(false);
const expandedRankingKey = ref('');
const favoriteCount = ref(0);
const commentCount = ref(0);
const commentCountData = ref<Record<string, unknown> | null>(null);

const classifyChipRowRef = ref<HTMLElement | null>(null);
const hotwordChipRowRef = ref<HTMLElement | null>(null);

const title = computed(() => {
  switch (type) {
    case 'music':
      return '歌曲详情';
    case 'playlist':
      return '歌单评论';
    case 'album':
      return '专辑评论';
    default:
      return '评论';
  }
});

const songLanguage = computed(() => {
  const transParam =
    (privilegeData.value?.trans_param as Record<string, unknown> | undefined) ?? undefined;
  return String(transParam?.language ?? '未知');
});

const toPlainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const readText = (...values: unknown[]) => {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
};

const readNumber = (...values: unknown[]) => {
  const text = readText(...values);
  if (!text) return 0;
  const parsed = Number.parseInt(text, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
};

const readRecord = (record: Record<string, unknown>, key: string) => toPlainRecord(record[key]);

const readArray = (...values: unknown[]) => {
  for (const value of values) {
    if (Array.isArray(value)) return value;
  }
  return [];
};

const normalizeCover = (value: string) => {
  if (!value) return '';
  const resolved = value.replaceAll('{size}', '400');
  return resolved.startsWith('//') ? `https:${resolved}` : resolved;
};

const normalizeDuration = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value > 1000 ? Math.floor(value / 1000) : value;
};

const buildArtistsFromPrivilege = (record: Record<string, unknown>) => {
  const audioInfo = readRecord(record, 'audio_info') ?? {};
  const authors = readArray(record.authors, record.singerinfo, audioInfo.singerinfo);
  const artists = authors
    .map((item) => {
      const author = toPlainRecord(item);
      if (!author) return null;
      const base = readRecord(author, 'base') ?? author;
      const name = readText(
        base.name,
        base.author_name,
        base.AuthorName,
        base.singername,
        base.singer,
      );
      if (!name) return null;
      const authorId = readText(
        base.id,
        base.author_id,
        base.AuthorId,
        base.singerid,
        base.singer_id,
      );
      return { ...(authorId ? { id: authorId } : {}), name };
    })
    .filter((item): item is { id?: string; name: string } => Boolean(item));

  if (artists.length > 0) return artists;

  const fallbackName = readText(
    record.author_name,
    record.AuthorName,
    record.singername,
    record.singer,
    audioInfo.author_name,
    audioInfo.AuthorName,
    audioInfo.singername,
  );
  if (!fallbackName) return [];

  const fallbackId = readText(
    record.author_id,
    record.AuthorId,
    record.singerid,
    record.singer_id,
    audioInfo.author_id,
    audioInfo.AuthorId,
    audioInfo.singerid,
    audioInfo.singer_id,
  );
  return [{ ...(fallbackId ? { id: fallbackId } : {}), name: fallbackName }];
};

const buildSongFromPrivilege = (record: Record<string, unknown>): Song => {
  const base = readRecord(record, 'base') ?? {};
  const audioInfo = readRecord(record, 'audio_info') ?? {};
  const albumInfo = readRecord(record, 'album_info') ?? {};
  const info = readRecord(record, 'info') ?? {};
  const transParam = readRecord(record, 'trans_param') ?? {};
  const artists = buildArtistsFromPrivilege(record);
  const artistName = artists.map((item) => item.name).join(', ') || readText(route.query.artist);
  const cover = normalizeCover(
    readText(
      route.query.cover,
      record.pic,
      record.img,
      audioInfo.img,
      info.image,
      albumInfo.sizable_cover,
      albumInfo.cover,
      transParam.union_cover,
    ),
  );
  const rawTargetId = readPositiveId(
    route.query.mixSongId,
    route.query.albumAudioId,
    base.mixsongid,
    base.album_audio_id,
    record.mixsongid,
    record.album_audio_id,
    base.audio_id,
    record.audio_id,
    isSongHashId(id) ? '' : id,
  );
  const targetId = resolveNumericId(rawTargetId);
  const targetIdText = targetId !== null ? String(targetId) : '';
  const title = readText(
    route.query.title,
    base.audio_name,
    base.songname,
    record.audio_name,
    record.songname,
    record.name,
    record.filename,
  );
  const albumName = readText(
    route.query.album,
    albumInfo.album_name,
    albumInfo.albumname,
    record.album_name,
    record.albumname,
  );
  const albumId = readPositiveId(
    route.query.albumId,
    base.album_id,
    base.albumid,
    albumInfo.album_id,
    albumInfo.albumid,
    record.album_id,
    record.albumid,
  );

  return {
    id: targetIdText || readText(route.params.id),
    title,
    name: title,
    artist: artistName || '未知歌手',
    artists,
    singers: artists,
    album: albumName,
    albumName,
    albumId,
    albumAudioId: readPositiveId(
      route.query.albumAudioId,
      base.album_audio_id,
      record.album_audio_id,
      base.mixsongid,
      record.mixsongid,
    ),
    duration: normalizeDuration(
      readNumber(
        audioInfo.duration,
        audioInfo.duration_128,
        info.duration,
        record.timelength,
        record.duration,
      ),
    ),
    coverUrl: cover,
    cover,
    audioUrl: '',
    hash: readText(
      route.query.hash,
      audioInfo.hash,
      record.hash,
      record.hash_128,
      isSongHashId(id) ? id : '',
    ),
    mixSongId: targetIdText,
    privilege: readNumber(record.privilege) || undefined,
    payType: readNumber(record.pay_type, record.PayType, record.payType) || undefined,
    oldCpy: readNumber(record.old_cpy, record.media_old_cpy) || undefined,
    relateGoods: relateGoods.value,
  };
};

const resolveNumericId = (value: unknown) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number.parseInt(String(value), 10);
  if (Number.isNaN(parsed) || parsed <= 0) return null;
  return parsed;
};

const getValidMixSongId = () => {
  const value = resolveNumericId(songMixSongId.value);
  return value !== null ? String(value) : '';
};

const singerInfo = computed<Record<string, unknown> | null>(() => {
  if (!privilegeData.value) return null;
  const singerRaw =
    (privilegeData.value.singerinfo as unknown[] | undefined) ??
    (privilegeData.value.authors as unknown[] | undefined);
  if (!Array.isArray(singerRaw) || singerRaw.length === 0) return null;
  const first = singerRaw.find((item) => typeof item === 'object' && item !== null) as
    Record<string, unknown> | undefined;
  return first ?? null;
});

const songArtistId = computed(() => {
  const queryId = resolveNumericId(songArtistIdFromQuery.value);
  if (queryId !== null) return queryId;
  const raw =
    singerInfo.value?.id ??
    singerInfo.value?.author_id ??
    singerInfo.value?.singerid ??
    singerInfo.value?.singer_id;
  return resolveNumericId(raw);
});

// 与 Next 一致：优先使用结构化歌手逐个跳转；详情接口只返回合并歌手名时再拆分文本。
const songArtistLinks = computed(() =>
  buildArtistLinks(
    detailSong.value?.artists?.length ? detailSong.value.artists : detailSong.value?.singers,
    songArtist.value,
    songArtistId.value,
  ),
);

// 头部歌手与下方元信息在同一列，用元信息行宽度作为歌手链接的可用宽度。
const metaLineRef = ref<HTMLElement | null>(null);
const { width: metaLineWidth } = useElementSize(metaLineRef);
const artistLinksWidth = computed(() =>
  metaLineWidth.value > 0 ? metaLineWidth.value : Number.POSITIVE_INFINITY,
);

const canOpenAlbum = computed(() => {
  const albumId = resolveNumericId(songAlbumId.value);
  return isMusicType.value && albumId !== null;
});

const openArtistDetail = (artistIdText: string) => {
  const artistId = resolveNumericId(artistIdText);
  if (artistId === null) return;
  router.push({
    name: 'artist-detail',
    params: { id: String(artistId) },
  });
};

const openAlbumDetail = () => {
  const albumId = resolveNumericId(songAlbumId.value);
  if (!canOpenAlbum.value || albumId === null) return;
  router.push({
    name: 'album-detail',
    params: { id: String(albumId) },
  });
};

const actionSong = computed<Song | null>(() => {
  if (!isMusicType.value || !hasSongContent.value) return null;
  if (detailSong.value) return detailSong.value;

  const targetId = getValidMixSongId();
  if (!targetId) return null;

  return {
    id: targetId,
    title: songTitle.value || '未知歌曲',
    name: songTitle.value || '未知歌曲',
    artist: songArtist.value || '未知歌手',
    artists: songArtist.value
      ? [{ id: songArtistIdFromQuery.value || undefined, name: songArtist.value }]
      : [],
    singers: songArtist.value
      ? [{ id: songArtistIdFromQuery.value || undefined, name: songArtist.value }]
      : [],
    album: songAlbum.value,
    albumName: songAlbum.value,
    albumId: songAlbumId.value,
    duration: 0,
    coverUrl: resourceCover.value,
    cover: resourceCover.value,
    audioUrl: '',
    hash: songHash.value,
    mixSongId: targetId,
  };
});

const selectablePlaylists = computed(() =>
  playlistStore.getCreatedPlaylists(userStore.info?.userid),
);

const addToPlaybackQueues = computed(() =>
  playlistStore.playbackQueueList.filter(
    (queue) =>
      !isTransientPlaybackQueue(queue.id) && Math.max(0, queue.songCount ?? queue.songs.length) > 0,
  ),
);

const canUseSongActions = computed(() =>
  Boolean(actionSong.value && isPlayableSong(actionSong.value)),
);

const handlePlaySong = async () => {
  const song = actionSong.value;
  if (!song || !isPlayableSong(song)) {
    toastStore.unavailable('当前歌曲');
    return;
  }

  try {
    const played = await playSongInContext(playlistStore, playerStore, song, [song]);
    if (!played) toastStore.unavailable('当前歌曲');
  } catch {
    toastStore.actionFailed('播放');
  }
};

const handleOpenAddToPlaylist = async () => {
  const song = actionSong.value;
  if (!song || !isPlayableSong(song)) {
    toastStore.unavailable('当前歌曲');
    return;
  }
  if (!userStore.isLoggedIn) {
    toastStore.loginRequired('添加到歌单');
    return;
  }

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

const handleAddToQueue = (queueId?: string) => {
  const song = actionSong.value;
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

const handleSelectPlaylist = async (listId: string | number) => {
  const song = actionSong.value;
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

const handleShareSong = async () => {
  const song = actionSong.value;
  if (!song) {
    toastStore.unavailable('当前歌曲');
    return;
  }
  const target = createSongShareTarget(song);
  if (!target) return;
  try {
    await copyShareTarget(target);
    toastStore.actionCompleted('分享链接已复制');
  } catch {
    toastStore.actionFailed('复制分享链接');
  }
};

const songSecondaryActions = computed(() => [
  {
    icon: iconShare,
    label: '分享',
    onTap: handleShareSong,
  },
]);

// const totalLabel = computed(() => (total.value > 0 ? `(${total.value})` : ''));
const showCommentsEnd = computed(
  () => !hasMore.value && !isLoadingComments.value && comments.value.length > 0,
);
const showClassifyEnd = computed(
  () => !hasMoreClassify.value && !isLoadingClassify.value && classifyComments.value.length > 0,
);
const showHotwordEnd = computed(
  () => !hasMoreHotword.value && !isLoadingHotword.value && hotwordComments.value.length > 0,
);

const resolveCommentCountFromHeaderStats = (): number | null => {
  const raw = commentCountData.value;
  const hash = songHash.value;

  if (!raw || !hash) return null;

  // 尝试在顶层和嵌套 data 中查找
  const sources = [raw, raw.data as Record<string, unknown> | undefined].filter(
    (s): s is Record<string, unknown> => typeof s === 'object' && s !== null,
  );

  for (const source of sources) {
    const exact = source[hash];
    if (typeof exact === 'number') return exact;
    if (typeof exact === 'string') {
      const parsed = Number(exact);
      if (Number.isFinite(parsed)) return parsed;
    }

    const lowerHash = hash.toLowerCase();
    for (const [key, value] of Object.entries(source)) {
      if (key.toLowerCase() !== lowerHash) continue;
      if (typeof value === 'number') return value;
      if (typeof value === 'string') {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }

  return null;
};

const songDataCommentCount = computed(() => resolveCommentCountFromHeaderStats());

const scrollChipRowToActive = (container: HTMLElement | null) => {
  if (!container) return;
  const activeChip = container.querySelector<HTMLElement>('.comment-chip.is-active');
  activeChip?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
};

// 使用 IntersectionObserver 替代 window scroll 检测加载更多
import { useScrollContainer } from '@/composables/usePageScroll';

const scrollContainerRef = useScrollContainer();

const pageScrollRef = ref<PageScrollHandle | null>(null);
const { onTabPointerDown, onTabDoubleClick } = useTabDoubleClickTop(() => pageScrollRef.value);
const commentSentinelRef = ref<HTMLElement | null>(null);
let commentLoadMoreObserver: IntersectionObserver | null = null;

const triggerLoadMore = () => {
  if (type !== 'music') {
    if (!isLoadingComments.value && hasMore.value) void fetchComments();
    return;
  }

  if (activeCommentTab.value === 'classify') {
    if (!isLoadingClassify.value && hasMoreClassify.value) void fetchClassifyComments();
    return;
  }

  if (activeCommentTab.value === 'hotword') {
    if (!isLoadingHotword.value && hasMoreHotword.value) void fetchHotwordComments();
    return;
  }

  if (!isLoadingComments.value && hasMore.value) {
    void fetchComments();
  }
};

const setupCommentLoadMoreObserver = () => {
  commentLoadMoreObserver?.disconnect();
  const root = scrollContainerRef.value ?? null;
  commentLoadMoreObserver = new IntersectionObserver(
    (entries) => {
      const entry = entries[0];
      if (!entry?.isIntersecting) return;
      triggerLoadMore();
    },
    { root, rootMargin: '0px 0px 400px 0px' },
  );
  if (commentSentinelRef.value) {
    commentLoadMoreObserver.observe(commentSentinelRef.value);
  }
};

watch(commentSentinelRef, (el) => {
  if (!commentLoadMoreObserver) {
    setupCommentLoadMoreObserver();
    return;
  }
  commentLoadMoreObserver.disconnect();
  if (el) commentLoadMoreObserver.observe(el);
});

watch(scrollContainerRef, () => {
  setupCommentLoadMoreObserver();
});

const formatCount = (value: number) => {
  if (!Number.isFinite(value)) return '--';
  if (value < 10000) return value.toString();
  const fixed = (value / 10000).toFixed(value >= 100000 ? 0 : 1);
  return `${fixed.replace(/\.0$/, '')}w`;
};

const relateGoods = computed(() =>
  ((privilegeData.value?.relate_goods as Record<string, unknown>[] | undefined) ?? []).map(
    (item) => ({
      quality: String(item.quality ?? ''),
      level: typeof item.level === 'number' ? item.level : undefined,
      hash: String(item.hash ?? ''),
    }),
  ),
);

const qualityTags = computed(() => getSongQualityTags(relateGoods.value));

const effectTags = computed(() => getSongEffectTags(relateGoods.value));

const songTempo = computed(() => {
  const description = songExtra.value?.bpm_desc;
  if (typeof description === 'string' && description.trim()) return description.trim();
  const value = songExtra.value?.bpm;
  const bpm = typeof value === 'number' || typeof value === 'string' ? Number(value) : 0;
  // 只展示接口的节奏描述或有效 BPM，不根据 bpm_type 猜测快慢。
  return Number.isFinite(bpm) && bpm > 0 ? `${bpm} BPM` : '';
});

const rankingInfo = computed<Array<Record<string, unknown>>>(() => {
  const data = rankingData.value?.data as Record<string, unknown> | undefined;
  const list = data?.info;
  return Array.isArray(list)
    ? list.filter(
        (item): item is Record<string, unknown> => typeof item === 'object' && item !== null,
      )
    : [];
});

const rankingSummary = computed(() => {
  const data = rankingData.value?.data as Record<string, unknown> | undefined;
  return String(data?.title2 ?? '');
});

interface SongRankingFilterItem {
  area: number;
  count: number;
  logoPic: string;
  name: string;
  platform: number;
  platformName: string;
  sharePic: string;
  topRanking: number;
}

const rankingFilterList = computed<SongRankingFilterItem[]>(() => {
  const data = rankingFilterData.value?.data as Record<string, unknown> | undefined;
  return readArray(data?.list)
    .map((item) => {
      const record = toPlainRecord(item);
      if (!record) return null;
      const name = readText(record.name);
      const platformName = readText(record.platform_name, record.platformName);
      if (!name && !platformName) return null;
      return {
        area: readNumber(record.area),
        count: readNumber(record.count),
        logoPic: normalizeCover(readText(record.logo_pic, record.logoPic)),
        name,
        platform: readNumber(record.platform),
        platformName,
        sharePic: normalizeCover(readText(record.share_pic, record.sharePic)),
        topRanking: readNumber(record.top_ranking, record.topRanking),
      };
    })
    .filter((item): item is SongRankingFilterItem => Boolean(item));
});

const getRankingCardKey = (rank: Record<string, unknown>, index: number) => {
  const platform = readText(rank.platform, rank.platform_id, rank.platformId);
  const platformName = readText(rank.platform_name, rank.platformName);
  return `${platform || platformName || 'rank'}:${index}`;
};

const getRankingCardPlatform = (rank: Record<string, unknown>) =>
  readNumber(rank.platform, rank.platform_id, rank.platformId);

const getRankingCardPlatformName = (rank: Record<string, unknown>) =>
  readText(rank.platform_name, rank.platformName);

const getRankingFilterItems = (rank: Record<string, unknown>) => {
  const platform = getRankingCardPlatform(rank);
  const platformName = getRankingCardPlatformName(rank);
  const matched = rankingFilterList.value.filter((item) => {
    if (platform > 0 && item.platform === platform) return true;
    return Boolean(platformName && item.platformName === platformName);
  });
  if (matched.length > 0) return matched;
  return rankingInfo.value.length <= 1 ? rankingFilterList.value : [];
};

const getRankingCardLogo = (rank: Record<string, unknown>) => {
  const detailLogo = getRankingFilterItems(rank).find((item) => item.logoPic)?.logoPic ?? '';
  if (detailLogo) return detailLogo;

  const ownLogo = normalizeCover(
    readText(rank.logo_pic, rank.logoPic, rank.logo, rank.platform_logo, rank.platformLogo),
  );
  if (ownLogo) return ownLogo;

  return normalizeCover(readText(rank.share_pic, rank.sharePic));
};

const isRankingExpanded = (rank: Record<string, unknown>, index: number) =>
  expandedRankingKey.value === getRankingCardKey(rank, index);

const singerComments = computed(() => hotComments.value.filter((item) => item.isStar));
// const popularComments = computed(() =>
//   hotComments.value.filter((item) => item.isHot && !item.isStar),
// );
// const hasFeaturedComments = computed(
//   () => singerComments.value.length > 0 || popularComments.value.length > 0,
// );

const parseMusicCommentMeta = (data: unknown) => {
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const payload = (record.data as Record<string, unknown>) || record;
  const classifyCandidate = payload.classify_list ?? [];
  const hotwordCandidate = payload.hot_word_list ?? [];
  return {
    classifyList: Array.isArray(classifyCandidate)
      ? classifyCandidate.map((item) => ({
          id: (item as Record<string, unknown>).id as string | number,
          name: String(
            (item as Record<string, unknown>).name ?? (item as Record<string, unknown>).label ?? '',
          ),
          count: Number((item as Record<string, unknown>).cnt ?? 0) || 0,
        }))
      : [],
    hotwordList: Array.isArray(hotwordCandidate)
      ? hotwordCandidate.map((item) => ({
          content: String((item as Record<string, unknown>).content ?? ''),
          count: Number((item as Record<string, unknown>).count ?? 0) || 0,
        }))
      : [],
  };
};

const buildPayload = async (data: unknown): Promise<CommentPayload> => {
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const payload = (record.data as Record<string, unknown>) || record;
  const listCandidate = (payload.list ?? payload.comments ?? []) as unknown;
  const list = Array.isArray(listCandidate) ? listCandidate : [];
  const hotListCandidate =
    payload.weight_list ?? payload.hot_list ?? payload.star_cmts ?? payload.star_comment;
  const hotList = Array.isArray((hotListCandidate as Record<string, unknown> | undefined)?.list)
    ? (hotListCandidate as { list: unknown[] }).list
    : Array.isArray(hotListCandidate)
      ? hotListCandidate
      : [];
  const starCandidate =
    (payload.star_cmts as Record<string, unknown> | undefined)?.list ??
    (payload.star_comment as Record<string, unknown> | undefined)?.list ??
    [];
  const starList = Array.isArray(starCandidate) ? starCandidate : [];
  const meta = parseMusicCommentMeta(data);

  const hotMapped = await enrichCommentsWithYoungVip(
    hotList.map(mapCommentItem).map((item) => ({ ...item, isHot: true })),
  );
  const starMapped = await enrichCommentsWithYoungVip(
    starList.map(mapCommentItem).map((item) => ({ ...item, isStar: true })),
  );
  const listMapped = await enrichCommentsWithYoungVip(list.map(mapCommentItem));

  return {
    hot: [...starMapped, ...hotMapped],
    list: listMapped,
    total: Number(payload.count ?? payload.total ?? record.count ?? record.total ?? 0) || 0,
    classifyList: meta.classifyList,
    hotwordList: meta.hotwordList,
  };
};

// 新版主列表与排行接口不再返回分类/热词元数据，旧接口仅用于补齐这两个入口
const fetchMusicCommentMeta = async () => {
  if (commentMetaRequested) return;
  const mixSongId = getValidMixSongId();
  if (!mixSongId) return;
  commentMetaRequested = true;
  const generation = commentMetaGeneration;
  try {
    const res = await getMusicComments(mixSongId, 1, 1, {
      showClassify: true,
      showHotwordList: true,
    });
    if (generation !== commentMetaGeneration) return;
    if (
      !res ||
      typeof res !== 'object' ||
      !('status' in res) ||
      (res as { status?: number }).status !== 1
    ) {
      commentMetaRequested = false;
      return;
    }
    const meta = parseMusicCommentMeta(res);
    if (meta.classifyList.length > 0) classifyList.value = meta.classifyList;
    if (meta.hotwordList.length > 0) hotwordList.value = meta.hotwordList;
    if (!selectedClassify.value && classifyList.value.length > 0) {
      selectedClassify.value = classifyList.value[0].id;
    }
    if (!selectedHotword.value && hotwordList.value.length > 0) {
      selectedHotword.value = hotwordList.value[0].content;
    }
    if (activeCommentTab.value === 'classify' && classifyComments.value.length === 0) {
      void fetchClassifyComments(true);
    }
    if (activeCommentTab.value === 'hotword' && hotwordComments.value.length === 0) {
      void fetchHotwordComments(true);
    }
  } catch {
    if (generation === commentMetaGeneration) commentMetaRequested = false;
  }
};

const fetchMusicComments = async (reset = false) => {
  if (!reset && isLoadingComments.value) return;
  if (reset) {
    commentRequestGeneration += 1;
    page.value = 1;
    comments.value = [];
    hotComments.value = [];
    total.value = 0;
    hasMore.value = true;
  }
  const requestGeneration = commentRequestGeneration;
  const isCurrent = () => requestGeneration === commentRequestGeneration;
  const mixSongId = getValidMixSongId();
  if (!mixSongId) {
    if (isCurrent()) isLoadingComments.value = false;
    hasMore.value = false;
    return;
  }
  isLoadingComments.value = true;
  try {
    const hash = songHash.value;
    const order = activeCommentOrder.value;
    const res = await (order === 'hot'
      ? getMusicTopLikedComments(mixSongId, hash, page.value, 30)
      : order === 'new'
        ? getMusicNewestComments(mixSongId, hash, page.value, 30)
        : getMusicMainComments(mixSongId, page.value, 30, {
            hash,
            showClassify: reset,
            showHotwordList: reset,
          }));
    if (!isCurrent()) return;
    if (
      res &&
      typeof res === 'object' &&
      'status' in res &&
      (res as { status?: number }).status === 1
    ) {
      const payload = await buildPayload(res);
      if (!isCurrent()) return;
      if (reset) {
        hotComments.value = payload.hot ?? [];
        if (payload.classifyList.length > 0) classifyList.value = payload.classifyList;
        if (payload.hotwordList.length > 0) hotwordList.value = payload.hotwordList;
        if (!selectedClassify.value && classifyList.value.length > 0) {
          selectedClassify.value = classifyList.value[0].id;
        }
        if (!selectedHotword.value && hotwordList.value.length > 0) {
          selectedHotword.value = hotwordList.value[0].content;
        }
        if (order === 'all' && classifyList.value.length === 0) {
          void fetchMusicCommentMeta();
        }
      }
      comments.value = reset
        ? payload.list
        : [...comments.value, ...payload.list.map((item) => ({ ...item, isHot: false }))];
      total.value = payload.total;
      if (!reset && payload.list.length === 0) {
        hasMore.value = false;
      } else {
        hasMore.value =
          total.value > 0 ? comments.value.length < total.value : payload.list.length >= 30;
      }
      if (hasMore.value) page.value += 1;
    }
  } catch {
    if (!isCurrent()) return;
    toastStore.loadFailed('评论');
  } finally {
    if (isCurrent()) isLoadingComments.value = false;
  }
};

const fetchPlaylistComments = async (reset = false) => {
  if (isLoadingComments.value) return;
  if (reset) {
    page.value = 1;
    comments.value = [];
    total.value = 0;
    hasMore.value = true;
  }
  isLoadingComments.value = true;
  try {
    const res = await getPlaylistComments(id, page.value, 30, {
      showClassify: reset,
      showHotwordList: reset,
    });
    if (
      res &&
      typeof res === 'object' &&
      'status' in res &&
      (res as { status?: number }).status === 1
    ) {
      const payload = await buildPayload(res);
      if (reset) {
        hotComments.value = payload.hot ?? [];
      }
      comments.value = reset
        ? payload.list
        : [...comments.value, ...payload.list.map((item) => ({ ...item, isHot: false }))];
      total.value = payload.total;
      if (!reset && payload.list.length === 0) {
        hasMore.value = false;
      } else {
        hasMore.value =
          total.value > 0 ? comments.value.length < total.value : payload.list.length >= 30;
      }
      if (hasMore.value) page.value += 1;
    }
  } catch {
    toastStore.loadFailed('评论');
  } finally {
    isLoadingComments.value = false;
  }
};

const fetchAlbumComments = async (reset = false) => {
  if (isLoadingComments.value) return;
  if (reset) {
    page.value = 1;
    comments.value = [];
    total.value = 0;
    hasMore.value = true;
  }
  isLoadingComments.value = true;
  try {
    const res = await getAlbumComments(id, page.value, 30, {
      showClassify: reset,
      showHotwordList: reset,
    });
    if (
      res &&
      typeof res === 'object' &&
      'status' in res &&
      (res as { status?: number }).status === 1
    ) {
      const payload = await buildPayload(res);
      if (reset) {
        hotComments.value = payload.hot ?? [];
      }
      comments.value = reset
        ? payload.list
        : [...comments.value, ...payload.list.map((item) => ({ ...item, isHot: false }))];
      total.value = payload.total;
      if (!reset && payload.list.length === 0) {
        hasMore.value = false;
      } else {
        hasMore.value =
          total.value > 0 ? comments.value.length < total.value : payload.list.length >= 30;
      }
      if (hasMore.value) page.value += 1;
    }
  } catch {
    toastStore.loadFailed('评论');
  } finally {
    isLoadingComments.value = false;
  }
};

const fetchClassifyComments = async (reset = false) => {
  if (!selectedClassify.value) return;
  if (type !== 'music') return;
  if (isLoadingClassify.value) return;
  if (reset) {
    classifyPage.value = 1;
    classifyComments.value = [];
    hasMoreClassify.value = true;
  }
  const mixSongId = getValidMixSongId();
  if (!mixSongId) {
    hasMoreClassify.value = false;
    return;
  }
  isLoadingClassify.value = true;
  try {
    const res = await getMusicClassifyComments(
      mixSongId,
      selectedClassify.value,
      classifyPage.value,
      30,
    );
    if (
      res &&
      typeof res === 'object' &&
      'status' in res &&
      (res as { status?: number }).status === 1
    ) {
      const payload = await buildPayload(res);
      classifyComments.value = reset ? payload.list : [...classifyComments.value, ...payload.list];
      const selectedItem = classifyList.value.find((item) => item.id === selectedClassify.value);
      const totalCount = payload.total || selectedItem?.count || 0;
      if (!reset && payload.list.length === 0) {
        hasMoreClassify.value = false;
      } else {
        hasMoreClassify.value =
          totalCount > 0 ? classifyComments.value.length < totalCount : payload.list.length >= 30;
      }
      if (hasMoreClassify.value) classifyPage.value += 1;
    }
  } catch {
    toastStore.loadFailed('分类评论');
  } finally {
    isLoadingClassify.value = false;
  }
};

const fetchHotwordComments = async (reset = false) => {
  if (!selectedHotword.value) return;
  if (type !== 'music') return;
  if (isLoadingHotword.value) return;
  if (reset) {
    hotwordPage.value = 1;
    hotwordComments.value = [];
    hasMoreHotword.value = true;
  }
  const mixSongId = getValidMixSongId();
  if (!mixSongId) {
    hasMoreHotword.value = false;
    return;
  }
  isLoadingHotword.value = true;
  try {
    const res = await getMusicHotwordComments(
      mixSongId,
      selectedHotword.value,
      hotwordPage.value,
      30,
    );
    if (
      res &&
      typeof res === 'object' &&
      'status' in res &&
      (res as { status?: number }).status === 1
    ) {
      const payload = await buildPayload(res);
      hotwordComments.value = reset ? payload.list : [...hotwordComments.value, ...payload.list];
      const selectedItem = hotwordList.value.find((item) => item.content === selectedHotword.value);
      const totalCount = payload.total || selectedItem?.count || 0;
      if (!reset && payload.list.length === 0) {
        hasMoreHotword.value = false;
      } else {
        hasMoreHotword.value =
          totalCount > 0 ? hotwordComments.value.length < totalCount : payload.list.length >= 30;
      }
      if (hasMoreHotword.value) hotwordPage.value += 1;
    }
  } catch {
    toastStore.loadFailed('热词评论');
  } finally {
    isLoadingHotword.value = false;
  }
};

const fetchComments = async (reset = false) => {
  if (type === 'music') return fetchMusicComments(reset);
  if (type === 'playlist') return fetchPlaylistComments(reset);
  return fetchAlbumComments(reset);
};

const loadActiveCommentTab = () => {
  if (!isActive.value) return;
  if (
    activeCommentTab.value === 'classify' &&
    classifyList.value.length === 0 &&
    !commentMetaRequested
  ) {
    void fetchMusicCommentMeta();
  }
  if (
    activeCommentTab.value === 'hotword' &&
    hotwordList.value.length === 0 &&
    !commentMetaRequested
  ) {
    void fetchMusicCommentMeta();
  }
  if (activeCommentTab.value === 'classify' && classifyComments.value.length === 0) {
    void fetchClassifyComments(true);
  }
  if (activeCommentTab.value === 'hotword' && hotwordComments.value.length === 0) {
    void fetchHotwordComments(true);
  }
};
watch(activeCommentTab, loadActiveCommentTab);

const handleCommentTabChange = async (value: string | number) => {
  await selectTabs({ commentTab: String(value) });
  window.scrollTo({ top: 0, behavior: 'smooth' });
  // 延迟检查，等待 DOM 更新完成。
  setTimeout(() => triggerLoadMore(), 100);
};

// 评论顺序：全部评论 / 热度 / 时间，三者并列，切换后重置分页重新加载
const handleCommentOrderChange = async (order: MusicCommentOrder) => {
  if (activeCommentTab.value === 'all' && activeCommentOrder.value === order) return;
  const orderChanged = activeCommentOrder.value !== order;
  if (orderChanged) activeCommentOrder.value = order;
  if (activeCommentTab.value !== 'all') {
    await selectTabs({ commentTab: 'all' });
  }
  if (orderChanged || comments.value.length === 0) void fetchComments(true);
};

const fetchHeaderStats = async () => {
  if (type !== 'music') return;
  try {
    const hash = songHash.value;
    const mixSongId = getValidMixSongId();
    const [favoriteRes, commentRes] = await Promise.all([
      mixSongId ? getFavoriteCount(mixSongId) : Promise.resolve(null),
      hash ? getCommentCount(hash) : Promise.resolve(null),
    ]);
    if (favoriteRes && typeof favoriteRes === 'object') {
      const record = favoriteRes as unknown as Record<string, unknown>;
      const data = (record.data as Record<string, unknown>) || record;
      const list = (data.list as Record<string, unknown>[]) || [];
      const first = Array.isArray(list) ? list[0] : undefined;
      const count =
        Number(first?.count ?? first?.collect_count ?? data.count ?? data.collect_count ?? 0) || 0;
      favoriteCount.value = count;
    }
    if (commentRes && typeof commentRes === 'object') {
      const record = commentRes as unknown as Record<string, unknown>;
      commentCountData.value = record;
      const headerCount = resolveCommentCountFromHeaderStats();
      if (headerCount !== null) {
        commentCount.value = headerCount;
      }
    }
  } catch {
    // ignore
  }
};

const readDetailResponse = (response: unknown) => {
  const record = toPlainRecord(response);
  if (!record || Object.keys(record).length === 0) return null;
  if (record.status != null && Number(record.status) !== 1) return null;
  const errorCode = record.error_code ?? record.err_code ?? record.errcode;
  return errorCode != null && Number(errorCode) !== 0 ? null : record;
};

const hasDetailContent = computed(
  () =>
    !!(
      qualityTags.value.length ||
      effectTags.value.length ||
      songTempo.value ||
      songAchievements.value.length ||
      rankingInfo.value.length ||
      rankingSummary.value
    ),
);

const fetchDetailData = async () => {
  if (type !== 'music' || (detailLoading.value && detailRequestGeneration > 0)) return;
  const generation = ++detailRequestGeneration;
  const isCurrent = () => generation === detailRequestGeneration;
  detailLoading.value = true;
  detailFailed.value = false;
  // 重试时保留成功加载的内容，某个附加接口失败也不清空其他信息。
  try {
    const hash = songHash.value;
    if (hash) {
      try {
        const response = readDetailResponse(
          await getSongPrivilegeLite(hash, songAlbumId.value || undefined),
        );
        if (!isCurrent()) return;
        const item = Array.isArray(response?.data) ? toPlainRecord(response.data[0]) : null;
        if (!item || Object.keys(item).length === 0) {
          detailFailed.value = true;
        } else {
          const song = buildSongFromPrivilege(item);
          if (!song.name?.trim()) {
            detailFailed.value = true;
          } else {
            privilegeData.value = item;
            detailSong.value = song;
          }
        }
      } catch {
        if (!isCurrent()) return;
        detailFailed.value = true;
      }
    }
    const mixSongId = getValidMixSongId();
    // 普通 audio_id 不能关联聚合信息；仅使用专辑歌曲 ID、MixSongID 或纯数字详情路由。
    const metadataId = readPositiveId(
      route.query.albumAudioId,
      detailSong.value?.albumAudioId,
      route.query.mixSongId,
      !detailSong.value && !isSongHashId(id) ? id : undefined,
    );
    if (mixSongId || metadataId) {
      rankingFilterLoading.value = !!mixSongId;
      const [rankingResult, rankingFilterResult, metadataResult] = await Promise.allSettled([
        mixSongId ? getSongRanking(mixSongId) : Promise.resolve(null),
        mixSongId ? getSongRankingFilter(mixSongId) : Promise.resolve(null),
        metadataId
          ? getSongMetadata([metadataId], 'album_info,base,authors.base,extra,ips_full')
          : Promise.resolve(null),
      ]);
      if (!isCurrent()) return;
      const rankingRes =
        rankingResult.status === 'fulfilled' ? readDetailResponse(rankingResult.value) : null;
      const rankingFilterRes =
        rankingFilterResult.status === 'fulfilled'
          ? readDetailResponse(rankingFilterResult.value)
          : null;
      if (rankingRes) rankingData.value = rankingRes;
      if (rankingFilterRes) {
        rankingFilterData.value = rankingFilterRes;
        rankingFilterLoaded.value = true;
      }
      if (mixSongId && (!rankingRes || !rankingFilterRes)) detailFailed.value = true;
      if (metadataId) {
        const metadataRes =
          metadataResult.status === 'fulfilled' ? readDetailResponse(metadataResult.value) : null;
        if (!metadataRes) {
          detailFailed.value = true;
        } else {
          // 按 ID 匹配而非读取首项，空响应或其他版本不能覆盖已有内容。
          const record = readArray(metadataRes.data)
            .map(toPlainRecord)
            .find(
              (item) =>
                item &&
                Number(item.__status ?? 1) === 1 &&
                readPositiveId(readRecord(item, 'base')?.album_audio_id) === metadataId,
            );
          if (record) {
            songExtra.value = readRecord(record, 'extra');
            const seen = new Set<string>();
            // ips_full 同时包含荣誉、影视关联和标签，保留原文及顺序，不猜测分类。
            songAchievements.value = readArray(record.ips_full).flatMap((value) => {
              const item = toPlainRecord(value);
              const name = typeof item?.name === 'string' ? item.name.trim() : '';
              if (!name) return [];
              const date = typeof item?.publish_date === 'string' ? item.publish_date.trim() : '';
              // 上游用 0000-00-00、0001-01-01 表示无日期，不作为真实成就日期展示。
              const publishDate = /^[1-9]\d{3}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(date)
                ? date
                : '';
              const key = JSON.stringify([name, publishDate]);
              if (seen.has(key)) return [];
              seen.add(key);
              return [{ name, publishDate }];
            });
            const song = detailSong.value;
            if (song && needsSongMetadata(song)) {
              // hash 详情可能只有合并的歌手名；复用本次响应获取完整作者，避免重复请求。
              const [completed] = applyMissingSongMetadata(
                [{ ...song, artists: [], singers: [] }],
                { data: [record] },
              );
              detailSong.value = {
                ...completed,
                artists: completed.artists?.length ? completed.artists : song.artists,
                singers: completed.singers?.length ? completed.singers : song.singers,
              };
            }
          }
        }
      }
    } else if (!hash) {
      detailFailed.value = true;
    }
  } catch {
    if (isCurrent()) detailFailed.value = true;
  } finally {
    if (isCurrent()) {
      rankingFilterLoading.value = false;
      detailLoading.value = false;
    }
  }
};

const ensureRankingFilterData = async () => {
  if (rankingFilterLoaded.value || rankingFilterLoading.value) return;
  const mixSongId = getValidMixSongId();
  if (!mixSongId) return;

  rankingFilterLoading.value = true;
  try {
    const rankingFilterRes = await getSongRankingFilter(mixSongId);
    if (rankingFilterRes && typeof rankingFilterRes === 'object') {
      rankingFilterData.value = rankingFilterRes as unknown as Record<string, unknown>;
    }
    rankingFilterLoaded.value = true;
  } catch {
    rankingFilterData.value = null;
  } finally {
    rankingFilterLoading.value = false;
  }
};

const toggleRankingDetail = (rank: Record<string, unknown>, index: number) => {
  const key = getRankingCardKey(rank, index);
  if (expandedRankingKey.value === key) {
    expandedRankingKey.value = '';
    return;
  }
  expandedRankingKey.value = key;
  void ensureRankingFilterData();
};

const loadCurrentResource = async () => {
  if (isMusicType.value) {
    await fetchDetailData();
    await fetchComments(true);
    void fetchHeaderStats();
    return;
  }
  await fetchComments(true);
};

onMounted(async () => {
  setupCommentLoadMoreObserver();
  await loadCurrentResource();
  loadActiveCommentTab();
  void nextTick(() => {
    scrollChipRowToActive(classifyChipRowRef.value);
    scrollChipRowToActive(hotwordChipRowRef.value);
  });
});

onBeforeUnmount(() => {
  detailRequestGeneration++;
  commentRequestGeneration++;
  commentMetaGeneration++;
  commentLoadMoreObserver?.disconnect();
  commentLoadMoreObserver = null;
});

watch(selectedClassify, () => {
  void nextTick(() => scrollChipRowToActive(classifyChipRowRef.value));
});

watch(selectedHotword, () => {
  void nextTick(() => scrollChipRowToActive(hotwordChipRowRef.value));
});

watch(total, (value) => {
  if (value > commentCount.value) {
    commentCount.value = value;
  }
});
</script>

<template>
  <PageScrollContainer
    ref="pageScrollRef"
    class="comment-page-container"
    :back-to-top-threshold="360"
  >
    <div class="comment-page bg-bg-main min-h-full">
      <DetailPageSkeleton
        v-if="isMusicType && detailLoading && !hasSongContent && !isCommentsRoute"
        typeLabel="SONG"
        :expandedHeight="196"
        :showList="false"
      />
      <DetailPageError
        v-else-if="isMusicType && !hasSongContent && !isCommentsRoute"
        resource-name="歌曲"
        @retry="fetchDetailData"
      />
      <SliverHeader
        v-if="isCommentsRoute || !isMusicType || hasSongContent"
        ref="sliverHeaderRef"
        :typeLabel="headerTypeLabel"
        :title="headerTitle"
        :coverUrl="resourceCover"
        :hasDetails="true"
        distribute-details
        :expandedHeight="196"
        :collapsedHeight="56"
      >
        <template #details>
          <div class="song-detail-header">
            <div v-if="songArtistLinks.length > 0" class="song-detail-artist">
              <!-- 非音乐类型保持旧的“只展示不跳转”行为 -->
              <ArtistLinks
                :artists="songArtistLinks"
                :available-width="artistLinksWidth"
                :links-enabled="isMusicType"
                :require-complete-name="true"
                @artist-requested="openArtistDetail"
              />
            </div>
            <div v-if="isMusicType" ref="metaLineRef" class="song-detail-meta-line">
              <Button
                variant="unstyled"
                size="none"
                type="button"
                class="song-detail-meta-link"
                :class="{ 'is-link': canOpenAlbum }"
                :disabled="!canOpenAlbum"
                @click="openAlbumDetail"
              >
                {{ songAlbum || '单曲' }}
              </Button>
              <span>{{ songLanguage }}</span>
              <span>{{ formatCount(favoriteCount) }} 收藏</span>
              <span>{{ formatCount(commentCount) }} 评论</span>
            </div>
          </div>
        </template>

        <template v-if="isMusicType" #actions>
          <ActionRow
            batchLabel="添加到"
            :playDisabled="!canUseSongActions || detailLoading"
            :batchDisabled="!canUseSongActions || detailLoading"
            :secondaryActions="songSecondaryActions"
            @play="handlePlaySong"
            @batch="handleOpenAddToPlaylist"
          />
        </template>

        <template v-if="isMusicType" #collapsed-actions>
          <Button
            type="button"
            class="action-icon hover:bg-[var(--control-hover-bg)] text-primary-text"
            variant="unstyled"
            size="icon"
            tooltip="播放"
            aria-label="播放"
            :disabled="!canUseSongActions || detailLoading"
            @click="handlePlaySong"
          >
            <Icon :icon="iconPlay" width="18" height="18" />
          </Button>
          <Button
            type="button"
            class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
            variant="unstyled"
            size="icon"
            tooltip="添加到"
            aria-label="添加到"
            :disabled="!canUseSongActions || detailLoading"
            @click="handleOpenAddToPlaylist"
          >
            <Icon :icon="iconList" width="17" height="17" />
          </Button>
          <Button
            type="button"
            class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
            variant="unstyled"
            size="icon"
            tooltip="分享"
            aria-label="分享"
            @click="handleShareSong"
          >
            <Icon :icon="iconShare" width="17" height="17" />
          </Button>
        </template>
      </SliverHeader>

      <div
        v-if="isCommentsRoute || !isMusicType || hasSongContent"
        class="comment-content-wrap comment-content-wrap--music"
      >
        <template v-if="isMusicType">
          <Tabs
            :model-value="mainTab"
            :style="{ minHeight: tabsMinHeight }"
            @update:model-value="mainTab = $event as 'detail' | 'data' | 'interaction' | 'comment'"
          >
            <PageStickyHeader
              class="comment-main-tabs sticky z-120 bg-bg-main"
              :style="{ top: `${tabsTop}px` }"
            >
              <TabsList
                class="comment-main-tab-list"
                @pointerdown="onTabPointerDown"
                @dblclick="onTabDoubleClick"
              >
                <TabsTrigger value="detail" class="comment-main-tab-trigger">详情</TabsTrigger>
                <TabsTrigger value="data" class="comment-main-tab-trigger">数据</TabsTrigger>
                <TabsTrigger value="interaction" class="comment-main-tab-trigger">互动</TabsTrigger>
                <TabsTrigger value="comment" class="comment-main-tab-trigger">评论</TabsTrigger>
              </TabsList>
            </PageStickyHeader>

            <TabsContent value="detail">
              <div
                v-if="detailLoading && !hasDetailContent"
                class="detail-section"
                aria-busy="true"
                aria-label="正在加载歌曲详情"
              >
                <Skeleton variant="text" width="80px" height="14px" />
                <div class="mt-4 flex gap-2">
                  <Skeleton v-for="item in 3" :key="item" width="72px" height="28px" />
                </div>
              </div>
              <div v-if="hasDetailContent" class="detail-section detail-section--plain">
                <div v-if="qualityTags.length" class="detail-block">
                  <div class="detail-title">可选音质</div>
                  <div class="detail-tags">
                    <Tag v-for="tag in qualityTags" :key="tag" tone="accent" size="sm">{{
                      tag
                    }}</Tag>
                  </div>
                </div>
                <div v-if="effectTags.length" class="detail-block">
                  <div class="detail-title">可用音效</div>
                  <div class="detail-tags">
                    <Tag v-for="tag in effectTags" :key="tag" tone="accent" size="sm">{{
                      tag
                    }}</Tag>
                  </div>
                </div>
                <div v-if="songTempo" class="detail-block">
                  <div class="detail-title">歌曲节奏</div>
                  <div class="detail-tags">
                    <Tag tone="accent" size="sm">{{ songTempo }}</Tag>
                  </div>
                </div>
                <div v-if="songAchievements.length" class="detail-block">
                  <div class="detail-title">歌曲成就</div>
                  <div id="song-achievements" class="song-achievement-list">
                    <div
                      v-for="achievement in visibleSongAchievements"
                      :key="JSON.stringify([achievement.name, achievement.publishDate])"
                      class="song-achievement-item"
                      :title="achievement.publishDate || undefined"
                    >
                      <span class="song-achievement-name">{{ achievement.name }}</span>
                    </div>
                  </div>
                  <Button
                    v-if="songAchievements.length > achievementPreviewCount"
                    variant="unstyled"
                    size="none"
                    type="button"
                    class="song-achievement-more"
                    :aria-expanded="achievementsExpanded"
                    aria-controls="song-achievements"
                    @click="achievementsExpanded = !achievementsExpanded"
                  >
                    {{
                      achievementsExpanded
                        ? '收起成就'
                        : `展开全部 ${songAchievements.length} 项成就`
                    }}
                  </Button>
                </div>
                <div v-if="rankingSummary || rankingInfo.length" class="detail-block">
                  <div class="detail-title">榜单成就</div>
                  <div v-if="rankingSummary" class="detail-summary">• {{ rankingSummary }}</div>
                  <div v-if="rankingInfo.length" class="ranking-list">
                    <div
                      v-for="(rank, index) in rankingInfo"
                      :key="getRankingCardKey(rank, index)"
                      class="ranking-card"
                      :class="{ 'is-expanded': isRankingExpanded(rank, index) }"
                    >
                      <button
                        class="ranking-card-toggle"
                        type="button"
                        @click="toggleRankingDetail(rank, index)"
                      >
                        <img
                          v-if="getRankingCardLogo(rank)"
                          class="ranking-card-logo"
                          :src="getRankingCardLogo(rank)"
                          alt=""
                        />
                        <div class="ranking-card-main">
                          <div class="ranking-card-header">
                            <div class="ranking-title">
                              {{ getRankingCardPlatformName(rank) || '未知平台' }}
                            </div>
                          </div>
                          <div class="ranking-meta">
                            <span>累计上榜：{{ rank.ranking_times || 0 }}次</span>
                            <span>最近上榜：{{ rank.last_time || '未知' }}</span>
                          </div>
                        </div>
                        <div class="ranking-rank">第 {{ rank.ranking_num || 0 }} 名</div>
                        <Icon
                          :icon="iconChevronDown"
                          width="18"
                          height="18"
                          class="ranking-expand-icon"
                        />
                      </button>
                      <div v-if="isRankingExpanded(rank, index)" class="ranking-filter-panel">
                        <div
                          v-if="rankingFilterLoading"
                          class="ranking-filter-skeleton"
                          aria-busy="true"
                        >
                          <div v-for="item in 2" :key="item" class="ranking-filter-skeleton-row">
                            <div class="ranking-filter-main">
                              <Skeleton variant="text" width="132px" height="13px" />
                              <div class="ranking-filter-meta">
                                <Skeleton variant="text" width="72px" height="11px" />
                                <Skeleton variant="text" width="86px" height="11px" />
                              </div>
                            </div>
                            <Skeleton variant="text" width="82px" height="12px" />
                          </div>
                        </div>
                        <template v-else-if="getRankingFilterItems(rank).length">
                          <div
                            v-for="item in getRankingFilterItems(rank)"
                            :key="`${item.platform}-${item.name}-${item.topRanking}`"
                            class="ranking-filter-row"
                          >
                            <div class="ranking-filter-main">
                              <div class="ranking-filter-title">
                                {{ item.name || '未知榜单' }}
                              </div>
                              <div class="ranking-filter-meta">
                                <span>{{ item.platformName || '未知平台' }}</span>
                                <span>累计上榜 {{ item.count }} 次</span>
                              </div>
                            </div>
                            <div class="ranking-filter-rank">
                              {{
                                item.topRanking > 0 ? `最高第 ${item.topRanking} 名` : '暂无排名'
                              }}
                            </div>
                          </div>
                        </template>

                        <div v-else class="ranking-filter-empty">暂无更多榜单详情</div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <DetailPageError
                v-if="detailFailed && !detailLoading"
                :resource-name="hasSongContent || hasDetailContent ? '部分歌曲详情' : '歌曲详情'"
                :compact="hasSongContent || hasDetailContent"
                @retry="fetchDetailData"
              />
              <p
                v-else-if="!detailLoading && !hasDetailContent"
                class="py-12 text-center text-xs text-text-secondary"
              >
                暂无更多歌曲详情
              </p>
            </TabsContent>

            <TabsContent value="data" force-mount v-show="mainTab === 'data'">
              <SongDataPanel
                :song-id="songDataId"
                :enabled="isActive && mainTab === 'data'"
                :comment-count="songDataCommentCount"
              />
            </TabsContent>

            <TabsContent value="interaction" force-mount v-show="mainTab === 'interaction'">
              <SongInteractionPanel
                :song-id="songDataId"
                :singer-id="songArtistIdFromQuery"
                :enabled="isActive && mainTab === 'interaction'"
                :artist="songArtist"
              />
            </TabsContent>

            <TabsContent value="comment">
              <div class="comment-tabs-shell">
                <div class="comment-sub-tabs">
                  <CustomTabBar
                    v-model="activeCommentOrderIndex"
                    class="comment-sub-tabbar comment-order-tabbar"
                    :tabs="['全部评论', '热度', '时间']"
                    ariaLabel="评论顺序"
                  >
                    <template #tab="{ label, index }">
                      <span class="comment-order-tab-label">
                        <Icon v-if="index === 1" :icon="iconFlame" width="13" height="13" />
                        <Icon v-else-if="index === 2" :icon="iconClock" width="13" height="13" />
                        {{ label }}
                      </span>
                    </template>
                  </CustomTabBar>
                  <CustomTabBar
                    v-model="activeCommentCategoryIndex"
                    class="comment-sub-tabbar comment-category-tabbar"
                    :tabs="['分类评论', '热词评论']"
                    ariaLabel="评论分类"
                  />
                </div>

                <template v-if="activeCommentTab === 'all'">
                  <div class="comment-list-wrap">
                    <div v-if="singerComments.length" class="comment-section-title">歌手说</div>
                    <CommentList
                      :resource-id="id"
                      v-if="singerComments.length"
                      :comments="singerComments"
                      :loading="false"
                      :resourceType="type"
                      :fallbackMixSongId="songMixSongId"
                      compact
                      hide-empty
                      @deleted="fetchComments(true)"
                    />
                    <div v-if="singerComments.length" class="comment-singer-divider"></div>
                    <CommentList
                      :resource-id="id"
                      :comments="comments"
                      :loading="isLoadingComments"
                      :resourceType="type"
                      :fallbackMixSongId="songMixSongId"
                      compact
                      @deleted="fetchComments(true)"
                    />
                    <div v-if="hasMore" ref="commentSentinelRef" class="h-1" />
                    <div v-if="isLoadingComments || showCommentsEnd" class="comment-load-more">
                      <div v-if="isLoadingComments" class="comment-loading-inline">
                        <div class="comment-loading-spinner"></div>
                        <span>加载中...</span>
                      </div>
                      <div v-else class="comment-end-hint">已加载全部评论</div>
                    </div>
                  </div>
                </template>

                <template v-else-if="activeCommentTab === 'classify'">
                  <div class="comment-list-wrap">
                    <div ref="classifyChipRowRef" class="comment-chip-row">
                      <Button
                        variant="unstyled"
                        size="none"
                        v-for="item in classifyList"
                        :key="item.id"
                        :class="['comment-chip', selectedClassify === item.id && 'is-active']"
                        @click="
                          selectedClassify = item.id;
                          void fetchClassifyComments(true);
                        "
                      >
                        {{ item.name
                        }}<span v-if="item.count" class="comment-chip-count">{{ item.count }}</span>
                      </Button>
                    </div>
                    <CommentList
                      :resource-id="id"
                      :comments="classifyComments"
                      :loading="isLoadingClassify"
                      :resourceType="type"
                      :fallbackMixSongId="songMixSongId"
                      compact
                      empty-text="该分类下暂无评论"
                      @deleted="fetchClassifyComments(true)"
                    />
                    <div v-if="hasMoreClassify" ref="commentSentinelRef" class="h-1" />
                    <div v-if="isLoadingClassify || showClassifyEnd" class="comment-load-more">
                      <div v-if="isLoadingClassify" class="comment-loading-inline">
                        <div class="comment-loading-spinner"></div>
                        <span>加载中...</span>
                      </div>
                      <div v-else class="comment-end-hint">已加载全部评论</div>
                    </div>
                  </div>
                </template>

                <template v-else>
                  <div class="comment-list-wrap">
                    <div ref="hotwordChipRowRef" class="comment-chip-row">
                      <Button
                        variant="unstyled"
                        size="none"
                        v-for="item in hotwordList"
                        :key="item.content"
                        :class="['comment-chip', selectedHotword === item.content && 'is-active']"
                        @click="
                          selectedHotword = item.content;
                          void fetchHotwordComments(true);
                        "
                      >
                        {{ item.content
                        }}<span v-if="item.count" class="comment-chip-count">{{ item.count }}</span>
                      </Button>
                    </div>
                    <CommentList
                      :resource-id="id"
                      :comments="hotwordComments"
                      :loading="isLoadingHotword"
                      :resourceType="type"
                      :fallbackMixSongId="songMixSongId"
                      compact
                      empty-text="该热词下暂无评论"
                      @deleted="fetchHotwordComments(true)"
                    />
                    <div v-if="hasMoreHotword" ref="commentSentinelRef" class="h-1" />
                    <div v-if="isLoadingHotword || showHotwordEnd" class="comment-load-more">
                      <div v-if="isLoadingHotword" class="comment-loading-inline">
                        <div class="comment-loading-spinner"></div>
                        <span>加载中...</span>
                      </div>
                      <div v-else class="comment-end-hint">已加载全部评论</div>
                    </div>
                  </div>
                </template>
              </div>
              <CommentComposer
                class="comment-composer-bottom"
                :resource="{ type: 'music', id: songMixSongId, name: resourceTitle }"
                @sent="fetchComments(true)"
              />
            </TabsContent>
          </Tabs>
        </template>

        <template v-else>
          <div v-if="hotComments.length" class="comment-section-title">热门评论</div>
          <CommentList
            :resource-id="id"
            :comments="hotComments"
            :loading="isLoadingComments"
            :resourceType="type"
            :fallbackMixSongId="songMixSongId"
            compact
            hide-empty
            @deleted="fetchComments(true)"
          />
          <CommentList
            :resource-id="id"
            :comments="comments"
            :loading="isLoadingComments"
            :resourceType="type"
            :fallbackMixSongId="songMixSongId"
            compact
            @deleted="fetchComments(true)"
          />
          <div v-if="hasMore" ref="commentSentinelRef" class="h-1" />
          <div v-if="isLoadingComments || showCommentsEnd" class="comment-load-more">
            <div v-if="isLoadingComments" class="comment-loading-inline">
              <div class="comment-loading-spinner"></div>
              <span>加载中...</span>
            </div>
            <div v-else class="comment-end-hint">已加载全部评论</div>
          </div>
          <CommentComposer
            class="comment-composer-bottom"
            :resource="{ type, id: String(id), name: resourceTitle }"
            @sent="fetchComments(true)"
          />
        </template>
      </div>
    </div>
  </PageScrollContainer>

  <AddToPlaylistDialog
    v-model:open="showPlaylistDialog"
    :playbackQueues="addToPlaybackQueues"
    :playlists="selectablePlaylists"
    :songs="actionSong ? [actionSong] : []"
    :loading="isPlaylistLoading"
    @selectQueue="handleAddToQueue"
    :addPlaylist="handleSelectPlaylist"
  />
</template>

<style scoped>
@reference "@/style.css";

.comment-composer-bottom {
  position: sticky;
  bottom: 12px;
  z-index: 5;
  width: min(720px, 100%);
  box-sizing: border-box;
  margin: 16px auto 0;
}

.comment-page {
  padding: 0 0 40px;
}

.comment-content-wrap {
  width: 100%;
  max-width: none;
  margin: 0;
  padding: 8px 24px 40px;
}

.comment-content-wrap--music {
  padding-top: 2px;
}

.comment-tabs-shell {
  margin-top: 8px;
  width: 100%;
}

.comment-main-tabs {
  margin: 0 0 14px;
  padding: 8px 0 10px;
  width: 100%;
}

.comment-main-tab-list {
  @apply h-auto! gap-7 bg-transparent p-0 border-0;
}

.comment-main-tab-trigger {
  @apply h-auto! pb-2! text-[15px] font-semibold text-text-secondary data-[state=active]:text-text-main;
}

.song-detail-header {
  display: contents;
}

.song-detail-artist {
  align-self: flex-start;
  max-width: 100%;
  padding: 0;
  background: transparent;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-primary-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.song-detail-meta-link.is-link {
  cursor: pointer;
}

.song-detail-meta-line {
  display: flex;
  flex-wrap: wrap;
  gap: 0 8px;
  align-items: baseline;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.7;
  color: var(--color-text-secondary);
}

.song-detail-meta-line > *:not(:last-child)::after {
  content: '•';
  margin-left: 8px;
  color: var(--color-text-secondary);
}

.song-detail-meta-link {
  max-width: min(360px, 100%);
  padding: 0;
  background: transparent;
  color: var(--color-primary-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.song-detail-meta-link:disabled {
  color: var(--color-text-secondary);
}

.comment-sub-tabs {
  margin: 8px 0 16px;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.comment-sub-tabbar {
  width: auto;
  max-width: none;
}

.comment-order-tabbar {
  width: min(310px, 100%);
}

.comment-category-tabbar {
  width: 190px;
}

.comment-order-tab-label {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.comment-list-wrap {
  min-height: 120px;
}

.comment-only-empty {
  padding: 36px 0 16px;
  text-align: center;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-secondary);
}

.comment-sub-list {
  background: color-mix(in srgb, var(--color-text-main) 7%, transparent);
  padding: 4px;
  border-radius: var(--radius-card);
  border: 1px solid color-mix(in srgb, var(--color-text-main) 10%, transparent);
}

.comment-chip-row {
  display: flex;
  gap: 8px;
  flex-wrap: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
  width: 100%;
  padding: 8px 0 4px 8px;
  margin: 0 0 12px;
  -webkit-overflow-scrolling: touch;
}

.comment-chip {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  min-height: 30px;
  padding: 0 12px;
  border-radius: var(--radius-item);
  border: 1px solid color-mix(in srgb, var(--color-text-main) 12%, transparent);
  background: color-mix(in srgb, var(--color-text-main) 6%, transparent);
  font-size: 11px;
  font-weight: 600;
  color: var(--color-text-secondary);
  white-space: nowrap;
  box-shadow: none;
}

.comment-chip.is-active {
  color: var(--color-on-primary);
  border-color: transparent;
  background: var(--color-primary);
  box-shadow: none;
}

.comment-chip-count {
  margin-left: 5px;
}

.comment-section-title {
  margin: 18px 0 10px;
  padding: 0 12px;
  font-size: 13px;
  font-weight: 700;
  color: var(--color-text-main);
}

.comment-singer-divider {
  margin: 16px 12px;
  height: 1px;
  background: var(--border-subtle);
}

.comment-load-more {
  display: flex;
  justify-content: center;
  margin: 18px 0 30px;
}

.comment-load-more button {
  padding: 8px 24px;
  border-radius: var(--radius-control);
  border: 1px solid transparent;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-main);
  background: var(--control-muted-bg);
  box-shadow: var(--shadow-control);
}

.comment-loading-inline {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
}

.comment-end-hint {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
}

.comment-loading-spinner {
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 2px solid color-mix(in srgb, var(--color-primary) 28%, transparent);
  border-top-color: var(--color-primary);
  animation: comment-spin 0.8s linear infinite;
}

@keyframes comment-spin {
  to {
    transform: rotate(360deg);
  }
}

.detail-section {
  margin-top: 12px;
  padding: 20px;
  border-radius: var(--radius-card);
  background: color-mix(in srgb, var(--color-text-main) 4%, transparent);
  border: 1px solid color-mix(in srgb, var(--color-text-main) 8%, transparent);
}

.detail-section--plain {
  padding: 8px 0 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.detail-block + .detail-block {
  margin-top: 16px;
}

.detail-title {
  font-size: 14px;
  font-weight: 700;
  color: var(--color-text-main);
  margin-bottom: 12px;
}

.detail-tags {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.detail-summary {
  font-size: 12px;
  color: var(--color-text-secondary);
  margin-bottom: 12px;
}

.song-achievement-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
  /* 卡片按自身内容取高，避免有日期的条目拉伸同一行的其他卡片。 */
  align-items: start;
  gap: 8px;
}

.song-achievement-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 12px 14px;
  border-radius: var(--radius-card);
  background: color-mix(in srgb, var(--color-text-main) 4%, transparent);
  font-size: 12px;
}

.song-achievement-name {
  color: var(--color-text-main);
  overflow-wrap: anywhere;
}

.song-achievement-more {
  margin-top: 12px;
  color: var(--color-primary-text);
  font-size: 12px;
  cursor: pointer;
}

.ranking-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.ranking-card {
  border-radius: var(--radius-card);
  background: color-mix(in srgb, var(--color-text-main) 6%, transparent);
  border: 1px solid color-mix(in srgb, var(--color-text-main) 10%, transparent);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.ranking-card-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 18px;
  border: 0;
  text-align: left;
  color: inherit;
  background: transparent;
  cursor: pointer;
}

.ranking-card-toggle:hover {
  background: color-mix(in srgb, var(--color-text-main) 4%, transparent);
}

.ranking-card-logo {
  width: 42px;
  height: 42px;
  border-radius: var(--radius-card);
  object-fit: cover;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--color-text-main) 8%, transparent);
}

.ranking-card-main {
  min-width: 0;
  flex: 1;
}

.ranking-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.ranking-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--color-text-main);
  min-width: 0;
}

.ranking-meta {
  display: flex;
  gap: 20px;
  font-size: 12px;
  color: var(--color-text-secondary);
  flex-wrap: wrap;
}

.ranking-rank {
  flex-shrink: 0;
  align-self: center;
  padding: 5px 9px;
  border-radius: 999px;
  font-size: 14px;
  font-weight: 700;
  color: var(--color-primary-text);
  background: color-mix(in srgb, var(--color-primary) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--color-primary) 22%, transparent);
  text-align: right;
  white-space: nowrap;
}

.ranking-expand-icon {
  flex-shrink: 0;
  color: var(--color-text-secondary);
  transition: transform 0.18s ease;
}

.ranking-card.is-expanded .ranking-expand-icon {
  transform: rotate(180deg);
}

.ranking-filter-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 18px 18px;
}

.ranking-filter-row,
.ranking-filter-skeleton-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--radius-item);
  background: color-mix(in srgb, var(--color-text-main) 4%, transparent);
  border: 1px solid color-mix(in srgb, var(--color-text-main) 8%, transparent);
}

.ranking-filter-skeleton {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ranking-filter-main {
  min-width: 0;
}

.ranking-filter-title {
  font-size: 14px;
  font-weight: 650;
  color: var(--color-text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ranking-filter-meta {
  display: flex;
  gap: 10px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--color-text-secondary);
  flex-wrap: wrap;
}

.ranking-filter-rank {
  font-size: 13px;
  font-weight: 700;
  color: var(--color-primary-text);
  white-space: nowrap;
}

.ranking-filter-empty {
  padding: 12px 14px;
  border-radius: var(--radius-card);
  font-size: 12px;
  color: var(--color-text-secondary);
  background: color-mix(in srgb, var(--color-text-main) 4%, transparent);
}

@media (max-width: 520px) {
  .ranking-card-header {
    align-items: stretch;
    flex-direction: column;
  }

  .ranking-rank {
    text-align: left;
  }

  .ranking-filter-row {
    grid-template-columns: minmax(0, 1fr);
  }

  .ranking-filter-rank {
    grid-column: 1;
  }
}

.comment-detail-empty {
  padding: 24px 0;
  text-align: center;
  color: var(--color-text-secondary);
}
</style>
