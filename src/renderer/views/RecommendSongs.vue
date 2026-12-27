<script setup lang="ts">
import PageStickyHeader from '@/components/ui/PageStickyHeader.vue';
defineOptions({ name: 'recommend-songs' });
import { computed, onMounted, ref } from 'vue';
import { getEverydayHistory, getEverydayMore, getEverydayRecommend } from '@/api/music';
import { extractList, extractObject } from '@/utils/extractors';
import { isRecord } from '../../shared/object';
import { usePlaylistStore } from '@/stores/playlist';
import type { Song } from '@/models/song';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { useThemeStore } from '@/stores/theme';
import { useUserStore } from '@/stores/user';
import { useToastStore } from '@/stores/toast';
import { createThemedDateCoverUrl } from '@/utils/themedCover';
import { watchUserSession } from '@/utils/watchUserSession';
import SliverHeader from '@/components/music/DetailPageSliverHeader.vue';
import ActionRow from '@/components/music/DetailPageActionRow.vue';
import SongList from '@/components/music/SongList.vue';
import SongListHeader from '@/components/music/SongListHeader.vue';
import SongSearchInput from '@/components/music/SongSearchInput.vue';
import BatchActionDrawer from '@/components/music/BatchActionDrawer.vue';
import { mapTopSong } from '@/utils/mappers';
import type { SortField, SortOrder } from '@/components/music/SongListHeader.vue';
import type { SetPlaybackQueueOptions } from '@/stores/playlist';
import { iconPlay, iconList, iconCurrentLocation, iconInfo } from '@/icons';
import { replaceQueueAndPlay } from '@/utils/playback';
import Button from '@/components/ui/Button.vue';
import Badge from '@/components/ui/Badge.vue';
import Select from '@/components/ui/Select.vue';
import Tabs from '@/components/ui/Tabs.vue';
import TabsList from '@/components/ui/TabsList.vue';
import TabsTrigger from '@/components/ui/TabsTrigger.vue';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import { useStickyTabsLayout } from '@/composables/useStickyTabsLayout';
import { useTabDoubleClickTop, type PageScrollHandle } from '@/composables/useTabDoubleClickTop';
import { filterSongsByQuery, sortSongs } from '@/utils/songList';

type CatalogLoadState = 'idle' | 'loading' | 'ready' | 'error';

const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const themeStore = useThemeStore();
const userStore = useUserStore();
const toastStore = useToastStore();

const pageScrollRef = ref<PageScrollHandle | null>(null);
const { onTabPointerDown, onTabDoubleClick } = useTabDoubleClickTop(() => pageScrollRef.value);

// 当天推荐与历史推荐分开保存，切换日期不覆盖当天数据，也不改动播放队列
const todaySongs = ref<Song[]>([]);
const todayState = ref<CatalogLoadState>('idle');
const todayError = ref('');
const recommendDate = ref('');
const recommendSubtitle = ref('');
// VIP 额外追加批次只属于当天的每日推荐快照，加载状态与基础快照隔离
const dailyMoreState = ref<CatalogLoadState>('idle');

const selectedHistoryDate = ref('');
const historyDates = ref<string[]>([]);
const historyNames = new Map<string, string>();
const historyDatesState = ref<CatalogLoadState>('idle');
const historySongs = ref<Song[]>([]);
const historySongsState = ref<CatalogLoadState>('idle');
const historySongsError = ref('');

let todayRequestId = 0;
let historyDatesRequestId = 0;
let historySongsRequestId = 0;
let dailyMoreRequestId = 0;

const showBatchDrawer = ref(false);
const searchQuery = ref('');
const songListRef = ref<{ scrollToActive?: () => void } | null>(null);
const sliverHeaderRef = ref<{ currentHeight?: number } | null>(null);
const { tabsTop, tabsMinHeight } = useStickyTabsLayout(sliverHeaderRef);

const sortField = ref<SortField | null>(null);
const sortOrder = ref<SortOrder>(null);

const isHistorical = computed(() => selectedHistoryDate.value.length > 0);
const songs = computed(() => (isHistorical.value ? historySongs.value : todaySongs.value));
const loading = computed(() => {
  const state = isHistorical.value ? historySongsState.value : todayState.value;
  return state === 'loading' || state === 'idle';
});
const recommendationDate = computed(() =>
  isHistorical.value ? selectedHistoryDate.value : recommendDate.value,
);
const headerSubtitle = computed(() =>
  isHistorical.value ? '历史推荐' : recommendSubtitle.value || '为你量身定制的每日歌单',
);
const historySelectDisplayText = computed(() =>
  isHistorical.value ? selectedHistoryDate.value : '历史推荐',
);
// 仅当天推荐就绪且未查看历史日期时提供 VIP 追加入口
const offerDailyMore = computed(() => !isHistorical.value && todayState.value === 'ready');
const dailyMoreLoading = computed(() => dailyMoreState.value === 'loading');
const dailyMoreDisabled = computed(
  () => dailyMoreState.value !== 'idle' && dailyMoreState.value !== 'error',
);
const dailyMoreButtonLabel = computed(() =>
  dailyMoreState.value === 'ready' ? '已追加' : 'VIP +30',
);

const historyOptions = computed(() => {
  const options: Array<{ label: string; value: string; disabled?: boolean }> = [
    { label: '今天', value: '' },
  ];
  const todayDate = recommendDate.value;
  for (const date of historyDates.value) {
    if (todayDate && date === todayDate) continue;
    options.push({ label: date, value: date });
  }
  if (options.length === 1) {
    const message =
      historyDatesState.value === 'error'
        ? '加载失败，重新展开以重试'
        : historyDatesState.value === 'ready'
          ? '暂无历史推荐'
          : '正在加载…';
    options.push({ label: message, value: '__history_status__', disabled: true });
  }
  return options;
});

const queueOptions = computed<SetPlaybackQueueOptions>(() =>
  isHistorical.value
    ? {
        queueId: `queue:daily-recommend:${selectedHistoryDate.value}`,
        title: `每日推荐 · ${selectedHistoryDate.value}`,
        subtitle: '',
        type: 'daily-recommend',
        dynamic: false,
      }
    : {
        queueId: 'queue:daily-recommend',
        title: '每日推荐',
        subtitle: '',
        type: 'daily-recommend',
        dynamic: false,
      },
);

const currentErrorMessage = computed(() => {
  if (loading.value) return '';
  if (isHistorical.value) {
    return historySongsState.value === 'error' ? historySongsError.value : '';
  }
  return todayState.value === 'error' ? todayError.value : '';
});

const recommendCoverUrl = computed(() =>
  createThemedDateCoverUrl(
    themeStore.sourceColor,
    recommendationDate.value ? Number(recommendationDate.value.slice(-2)) : new Date().getDate(),
  ),
);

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

const activeSongId = computed(() => playerStore.currentTrackId ?? undefined);

const handleSongDoubleTapPlay = async (song: Song) => {
  const queueSongs = displayedSongs.value.slice() as Song[];
  if (queueSongs.length === 0) return;
  await replaceQueueAndPlay(playlistStore, playerStore, queueSongs, 0, song, queueOptions.value);
};

const handlePlayAll = async () => {
  const queueSongs = displayedSongs.value.slice() as Song[];
  if (queueSongs.length === 0) return;
  await replaceQueueAndPlay(
    playlistStore,
    playerStore,
    queueSongs,
    0,
    undefined,
    queueOptions.value,
  );
};

const openBatchDrawer = () => {
  if (songs.value.length === 0) return;
  showBatchDrawer.value = true;
};

const handleLocate = () => songListRef.value?.scrollToActive?.();

const readErrorMessage = (error: unknown, fallback: string) => {
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
};

const assertApiSuccess = (res: unknown, fallback: string) => {
  if (!isRecord(res) || res.status === undefined || Number(res.status) === 1) return;
  const upstreamMessage =
    (typeof res.error_msg === 'string' && res.error_msg.trim()) ||
    (typeof res.error === 'string' && res.error.trim()) ||
    (typeof res.errmsg === 'string' && res.errmsg.trim()) ||
    (typeof res.msg === 'string' && res.msg.trim()) ||
    '';
  throw new Error(upstreamMessage || fallback);
};

const songIdentityOf = (song: Song): string => String(song.id || song.mixSongId || '').trim();

// 上游 date 为 YYYYMMDD，日历校验后转为 YYYY-MM-DD
const formatHistoryDate = (value: unknown): string => {
  const raw = String(value ?? '').trim();
  if (!/^\d{8}$/.test(raw)) return '';
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(4, 6));
  const day = Number(raw.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return '';
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
};

// 作废在途的 VIP 追加请求；仅加载中回到空闲，已就绪或失败的批次保持原状态
const cancelDailyMore = () => {
  ++dailyMoreRequestId;
  if (dailyMoreState.value === 'loading') dailyMoreState.value = 'idle';
};

const fetchTodayRecommend = async () => {
  const requestId = ++todayRequestId;
  cancelDailyMore();
  todayState.value = 'loading';
  todayError.value = '';
  try {
    const res = await getEverydayRecommend();
    if (requestId !== todayRequestId) return;
    assertApiSuccess(res, '每日推荐加载失败，请稍后重试');
    // 新的当天快照会重置 VIP 追加批次，允许重新追加
    dailyMoreState.value = 'idle';
    todaySongs.value = extractList(res).map((item) => mapTopSong(item));
    const data = extractObject(res);
    const date = String(data?.creation_date ?? '');
    const resolvedDate = /^\d{8}$/.test(date)
      ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`
      : '';
    recommendDate.value = resolvedDate;
    // 若历史目录先于当天推荐返回，当天日期落定后需从历史目录中剔除重复项
    if (resolvedDate && historyNames.has(resolvedDate)) {
      historyNames.delete(resolvedDate);
      historyDates.value = historyDates.value.filter((item) => item !== resolvedDate);
      if (selectedHistoryDate.value === resolvedDate) {
        cancelDailyMore();
        ++historySongsRequestId;
        historySongsState.value = 'idle';
        historySongsError.value = '';
        historySongs.value = [];
        selectedHistoryDate.value = '';
        showBatchDrawer.value = false;
      }
    }
    recommendSubtitle.value = typeof data?.sub_title === 'string' ? data.sub_title.trim() : '';
    todayState.value = 'ready';
  } catch (error) {
    if (requestId !== todayRequestId) return;
    todaySongs.value = [];
    recommendDate.value = '';
    recommendSubtitle.value = '';
    todayError.value = readErrorMessage(error, '每日推荐加载失败，请稍后重试');
    todayState.value = 'error';
  }
};

const loadDailyMore = async () => {
  // 仅允许在当天推荐就绪且未查看历史日期时追加，失败后可重试，就绪后不再重复追加
  if (
    isHistorical.value ||
    todayState.value !== 'ready' ||
    (dailyMoreState.value !== 'idle' && dailyMoreState.value !== 'error')
  ) {
    return;
  }
  const requestId = ++dailyMoreRequestId;
  dailyMoreState.value = 'loading';
  try {
    const res = await getEverydayMore();
    if (requestId !== dailyMoreRequestId) return;
    assertApiSuccess(res, '加载 VIP 推荐失败');
    const rows = extractList(res).map((item) => mapTopSong(item));
    if (rows.length === 0) {
      toastStore.info('今天暂无更多 VIP 推荐');
    } else {
      // 追加前按歌曲 ID 去重，避免上游交集导致列表重复 key 与重复队列
      const existingIds = new Set(todaySongs.value.map(songIdentityOf).filter(Boolean));
      const appended = rows.filter((row) => {
        const id = songIdentityOf(row);
        if (!id) return true;
        if (existingIds.has(id)) return false;
        existingIds.add(id);
        return true;
      });
      // 追加到当天列表，不改写当天日期、副标题或基础快照状态
      todaySongs.value = [...todaySongs.value, ...appended];
      if (appended.length > 0) {
        toastStore.success(`已追加 ${appended.length} 首 VIP 推荐`);
      } else {
        toastStore.info('推荐歌曲已在列表中');
      }
    }
    dailyMoreState.value = 'ready';
  } catch (error) {
    if (requestId !== dailyMoreRequestId) return;
    // 追加失败只更新批次状态并提示，当天推荐仍保持可用并可重试
    dailyMoreState.value = 'error';
    toastStore.warning(readErrorMessage(error, '加载 VIP 推荐失败'));
  }
};

const loadDailyHistory = async () => {
  if (historyDatesState.value !== 'idle' && historyDatesState.value !== 'error') return;
  const requestId = ++historyDatesRequestId;
  historyDatesState.value = 'loading';
  try {
    const res = await getEverydayHistory({ mode: 'list', platform: 'ios' });
    if (requestId !== historyDatesRequestId) return;
    assertApiSuccess(res, '历史推荐日期加载失败，请稍后重试');
    const data = extractObject(res);
    const lists = Array.isArray(data?.lists) ? data.lists : [];
    const dates: string[] = [];
    const names = new Map<string, string>();
    for (const item of lists) {
      if (!isRecord(item)) continue;
      const date = formatHistoryDate(item.date);
      const name = typeof item.history_name === 'string' ? item.history_name : '';
      if (!date || !name.trim() || date === recommendDate.value || names.has(date)) continue;
      dates.push(date);
      names.set(date, name);
    }
    historyDates.value = dates;
    historyNames.clear();
    names.forEach((name, date) => historyNames.set(date, name));
    historyDatesState.value = 'ready';
  } catch (error) {
    if (requestId !== historyDatesRequestId) return;
    historyDatesState.value = 'error';
    toastStore.warning(readErrorMessage(error, '历史推荐日期加载失败，请稍后重试'));
  }
};

const fetchHistorySongs = async (date: string) => {
  const historyName = historyNames.get(date) ?? '';
  const compactDate = date.replace(/-/g, '');
  if (!historyName.trim() || !/^\d{8}$/.test(compactDate)) {
    ++historySongsRequestId;
    historySongs.value = [];
    historySongsError.value = '历史推荐日期或标识无效';
    historySongsState.value = 'error';
    return;
  }
  const requestId = ++historySongsRequestId;
  historySongsState.value = 'loading';
  historySongsError.value = '';
  try {
    const res = await getEverydayHistory({
      mode: 'song',
      history_name: historyName,
      date: compactDate,
      platform: 'ios',
    });
    if (requestId !== historySongsRequestId || selectedHistoryDate.value !== date) return;
    assertApiSuccess(res, '历史推荐歌曲加载失败，请稍后重试');
    const data = extractObject(res);
    const lists = Array.isArray(data?.lists) ? data.lists : [];
    const rawSongs = lists.flatMap((list) =>
      isRecord(list) && Array.isArray(list.song_list) ? list.song_list : [],
    );
    historySongs.value = rawSongs.map((item) => mapTopSong(item));
    historySongsState.value = 'ready';
  } catch (error) {
    if (requestId !== historySongsRequestId || selectedHistoryDate.value !== date) return;
    historySongs.value = [];
    historySongsError.value = readErrorMessage(error, '历史推荐歌曲加载失败，请稍后重试');
    historySongsState.value = 'error';
  }
};

const selectDailyDate = (date: string) => {
  if (date === selectedHistoryDate.value || (date !== '' && !historyNames.has(date))) {
    return;
  }
  // 切换日期（含切回今天）都取消在途的 VIP 追加，避免迟到响应污染当天或历史列表
  cancelDailyMore();
  // 作废旧的历史歌曲请求并立即清空列表，避免迟到响应写入或展示上一日期内容
  ++historySongsRequestId;
  showBatchDrawer.value = false;
  historySongsState.value = 'idle';
  historySongsError.value = '';
  historySongs.value = [];
  selectedHistoryDate.value = date;
  pageScrollRef.value?.scrollToTop();
  if (date === '' && todayState.value === 'idle') {
    void fetchTodayRecommend();
  } else if (date !== '' && historySongsState.value === 'idle') {
    void fetchHistorySongs(date);
  }
};

const resetDailyHistory = () => {
  ++historyDatesRequestId;
  ++historySongsRequestId;
  cancelDailyMore();
  dailyMoreState.value = 'idle';
  showBatchDrawer.value = false;
  historyDatesState.value = 'idle';
  historySongsState.value = 'idle';
  historySongsError.value = '';
  selectedHistoryDate.value = '';
  historyNames.clear();
  historyDates.value = [];
  historySongs.value = [];
};

// 仅在下拉展开时按需拉取历史日期目录（关闭时不触发重试），且仅在 idle / error 状态发起请求
const handleHistorySelectOpen = (open = true) => {
  if (!open) return;
  void loadDailyHistory();
};

const retryCurrentSongs = () => {
  if (isHistorical.value) {
    if (selectedHistoryDate.value) void fetchHistorySongs(selectedHistoryDate.value);
  } else {
    void fetchTodayRecommend();
  }
};

onMounted(() => {
  void fetchTodayRecommend();
});

// keepAlive 缓存期间账号切换（含登出）需清空历史选择并刷新当天推荐
watchUserSession(
  userStore,
  () => {
    resetDailyHistory();
    todaySongs.value = [];
    recommendDate.value = '';
    recommendSubtitle.value = '';
    todayState.value = 'idle';
    todayError.value = '';
    void fetchTodayRecommend();
  },
  { flush: 'sync' },
);
</script>

<template>
  <PageScrollContainer ref="pageScrollRef" class="recommend-songs-container">
    <div class="recommend-songs-view bg-bg-main min-h-full">
      <SliverHeader
        ref="sliverHeaderRef"
        typeLabel="RECOMMEND"
        title="每日推荐"
        :coverUrl="recommendCoverUrl"
        :hasDetails="true"
        distribute-details
        :expandedHeight="176"
        :collapsedHeight="56"
      >
        <template #details>
          <div class="contents">
            <div class="text-[13px] font-semibold text-text-secondary">
              {{ headerSubtitle }}
            </div>
            <div
              class="flex flex-wrap items-center gap-x-3 gap-y-2 text-[11px] font-semibold text-text-secondary"
            >
              <span v-if="!loading || songs.length > 0" class="inline-flex items-center gap-1.5">
                <Icon :icon="iconPlay" width="12" height="12" />
                {{ songs.length }} 首歌曲
              </span>
              <span v-if="recommendationDate">{{ recommendationDate }} 推荐</span>
            </div>
          </div>
        </template>

        <template #actions>
          <div class="flex flex-wrap items-center gap-2">
            <ActionRow
              :play-disabled="songs.length === 0"
              :batch-disabled="songs.length === 0"
              @play="handlePlayAll"
              @batch="openBatchDrawer"
            />
            <Button
              v-if="offerDailyMore"
              variant="soft-primary"
              size="default"
              aria-label="加载 VIP 额外 30 首每日推荐"
              :loading="dailyMoreLoading"
              :disabled="dailyMoreDisabled"
              @click="loadDailyMore"
            >
              {{ dailyMoreButtonLabel }}
            </Button>
            <Select
              class="w-[140px] shrink-0"
              :model-value="selectedHistoryDate"
              :options="historyOptions"
              :display-text="historySelectDisplayText"
              placeholder="历史推荐"
              aria-label="历史推荐"
              content-align="end"
              @update:open="handleHistorySelectOpen"
              @update:model-value="(value) => selectDailyDate(String(value))"
            />
          </div>
        </template>

        <template #collapsed-actions>
          <Button
            variant="unstyled"
            size="icon"
            :disabled="songs.length === 0"
            @click="handlePlayAll"
            class="action-icon hover:bg-[var(--control-hover-bg)] text-primary-text"
          >
            <Icon :icon="iconPlay" width="20" height="20" />
          </Button>
          <Button
            variant="unstyled"
            size="icon"
            :disabled="songs.length === 0"
            @click="openBatchDrawer"
            class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
          >
            <Icon :icon="iconList" width="18" height="18" />
          </Button>
          <Button
            v-if="offerDailyMore"
            variant="soft-primary"
            size="compact"
            aria-label="加载 VIP 额外 30 首每日推荐"
            :loading="dailyMoreLoading"
            :disabled="dailyMoreDisabled"
            @click="loadDailyMore"
          >
            {{ dailyMoreButtonLabel }}
          </Button>
          <Select
            class="w-[120px] shrink-0"
            size="compact"
            :model-value="selectedHistoryDate"
            :options="historyOptions"
            :display-text="historySelectDisplayText"
            placeholder="历史推荐"
            aria-label="历史推荐"
            content-align="end"
            @update:open="handleHistorySelectOpen"
            @update:model-value="(value) => selectDailyDate(String(value))"
          />
        </template>
      </SliverHeader>

      <BatchActionDrawer v-model:open="showBatchDrawer" :songs="songs" source-id="recommend" />

      <Tabs model-value="songs" class="w-full" :style="{ minHeight: tabsMinHeight }">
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
                    <span class="badge-label">
                      歌曲 <Badge :count="loading && songs.length === 0 ? '…' : songs.length" />
                    </span>
                  </TabsTrigger>
                </TabsList>

                <div class="flex items-center gap-2">
                  <SongSearchInput v-model="searchQuery" />
                  <Button
                    variant="unstyled"
                    size="icon"
                    @click="handleLocate"
                    class="action-icon song-locate-btn"
                    tooltip="定位当前播放"
                  >
                    <Icon :icon="iconCurrentLocation" width="16" height="16" />
                  </Button>
                </div>
              </div>
            </div>
          </div>

          <SongListHeader
            :sortField="sortField"
            :sortOrder="sortOrder"
            :showCover="true"
            paddingClass="px-6"
            @sort="handleSort"
          />
        </PageStickyHeader>

        <div class="px-6 pb-12">
          <div
            v-if="currentErrorMessage"
            class="flex min-h-[140px] flex-wrap items-center justify-center gap-3 py-12 text-center text-[13px] text-text-secondary"
          >
            <Icon :icon="iconInfo" width="18" height="18" class="shrink-0" />
            <span>{{ currentErrorMessage }}</span>
            <Button variant="soft-secondary" size="sm" @click="retryCurrentSongs">重试</Button>
          </div>
          <SongList
            v-else
            ref="songListRef"
            :loading="loading"
            :songs="displayedSongs"
            :contextSongs="sortedSongs"
            :searchQuery="searchQuery"
            :disableInternalFilter="true"
            :activeId="activeSongId"
            :showCover="true"
            :queueOptions="queueOptions"
            :enableDefaultDoubleTapPlay="true"
            :onSongDoubleTapPlay="
              settingStore.playbackQueueMode === 'context' ? handleSongDoubleTapPlay : undefined
            "
          />
        </div>
      </Tabs>
    </div>
  </PageScrollContainer>
</template>
