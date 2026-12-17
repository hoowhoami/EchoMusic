<script setup lang="ts">
defineOptions({ name: 'recommendation-detail' });
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Icon } from '@iconify/vue';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import SliverHeader from '@/components/music/DetailPageSliverHeader.vue';
import DetailPageSkeleton from '@/components/music/DetailPageSkeleton.vue';
import DetailPageError from '@/components/music/DetailPageError.vue';
import SongList from '@/components/music/SongList.vue';
import SongSearchInput from '@/components/music/SongSearchInput.vue';
import BatchActionDrawer from '@/components/music/BatchActionDrawer.vue';
import ActionRow from '@/components/music/DetailPageActionRow.vue';
import Button from '@/components/ui/Button.vue';
import {
  CARD_ERROR,
  CARD_IDLE,
  CARD_LOADING,
  useDiscoveryCardsStore,
} from '@/stores/discoveryCards';
import { getDiscoveryCard } from '@/api/discovery';
import { parseDiscoveryCardPayload } from '@/utils/discoveryCards';
import { usePlaylistStore, type SetPlaybackQueueOptions } from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { useThemeStore } from '@/stores/theme';
import { createThemedIconCoverUrl } from '@/utils/cover';
import { replaceQueueAndPlay } from '@/utils/playback';
import { filterSongsByQuery } from '@/utils/songList';
import { iconMusicDiscount, iconPlay, iconCurrentLocation, iconRefreshCw } from '@/icons';
import type { Song } from '@/models/song';

const route = useRoute();
const router = useRouter();
const cardsStore = useDiscoveryCardsStore();
const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const themeStore = useThemeStore();

const cardKey = computed(() => String(route.params.key ?? ''));
const groupIndex = computed(() => {
  const raw = route.query.group;
  if (raw === undefined || raw === null || raw === '') return -1;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : -1;
});
const feedTag = computed(() => String(route.query.tag ?? ''));
const feedLabel = computed(() => String(route.query.label ?? ''));
const feedDescription = computed(() => String(route.query.description ?? ''));
const isFeed = computed(() => cardKey.value === '3103' && Boolean(feedTag.value));

cardsStore.ensureCard(cardKey.value);
const record = computed(() => cardsStore.card(cardKey.value));

// ---------------------------------------------------------------------------
// 3103 曲风分组 feed（按 tag 分页加载，对齐 Next RecommendationFeed）
// ---------------------------------------------------------------------------
const feedSongs = ref<Song[]>([]);
const feedStatus = ref(CARD_IDLE);
const feedError = ref('');
const feedPage = ref(0);
const feedHasMore = ref(true);
const feedLoadingMore = ref(false);
let feedGeneration = 0;

const loadFeed = async (append: boolean) => {
  if (append && (!feedHasMore.value || feedLoadingMore.value || feedStatus.value !== 2)) return;
  const generation = ++feedGeneration;
  if (append) feedLoadingMore.value = true;
  else {
    feedStatus.value = CARD_LOADING;
    feedError.value = '';
    feedPage.value = 0;
    feedHasMore.value = true;
  }
  const page = append ? feedPage.value + 1 : 1;
  try {
    const payload = await getDiscoveryCard({
      cardId: 3103,
      tagid: feedTag.value,
      detail: true,
      page,
      pagesize: 30,
    });
    if (generation !== feedGeneration) return;
    const data = parseDiscoveryCardPayload('3103', payload);
    const seen = new Set((append ? feedSongs.value : []).map((song) => String(song.id)));
    const fresh = data.songs.filter((song) => {
      const id = String(song.id);
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    feedSongs.value = append ? [...feedSongs.value, ...fresh] : fresh;
    feedPage.value = page;
    feedHasMore.value = fresh.length > 0;
    feedStatus.value = 2;
    feedLoadingMore.value = false;
  } catch (error) {
    if (generation !== feedGeneration) return;
    feedLoadingMore.value = false;
    if (append) feedHasMore.value = false;
    else {
      feedStatus.value = CARD_ERROR;
      feedError.value =
        error instanceof Error && !/^API Error/.test(error.message)
          ? error.message
          : '推荐内容加载失败';
    }
  }
};

// ---------------------------------------------------------------------------
// 展示数据
// ---------------------------------------------------------------------------
const groupMode = computed(
  () => !isFeed.value && groupIndex.value >= 0 && record.value.groups.length > groupIndex.value,
);
const activeGroup = computed(() =>
  groupMode.value ? record.value.groups[groupIndex.value] : undefined,
);
const cardTitle = computed(() => cardsStore.cardTitle(cardKey.value, record.value));
const heading = computed(() => {
  if (isFeed.value) return feedLabel.value || '曲风盲盒·随机心动';
  if (activeGroup.value) return activeGroup.value.title || cardTitle.value;
  return cardTitle.value;
});
const subtitle = computed(() => {
  if (isFeed.value) return feedDescription.value;
  if (activeGroup.value) return activeGroup.value.description;
  return record.value.subtitle;
});
const songs = computed<Song[]>(() => {
  if (isFeed.value) return feedSongs.value;
  if (activeGroup.value) {
    const group = activeGroup.value;
    return record.value.songs.slice(group.startIndex, group.startIndex + group.songCount);
  }
  return record.value.songs;
});
const status = computed(() => {
  if (isFeed.value) return feedStatus.value;
  if (groupMode.value) {
    // 分组歌曲来自卡片集合；卡片未就绪时沿用卡片状态
    return record.value.songs.length > 0 || record.value.groups.length > 0
      ? 2
      : record.value.status;
  }
  return record.value.status;
});
const errorMessage = computed(() => {
  if (isFeed.value) return feedError.value;
  if (groupMode.value && !activeGroup.value && status.value === 2) return '未找到这组推荐内容';
  return record.value.error;
});
const loading = computed(() => status.value === CARD_IDLE || status.value === CARD_LOADING);
const hasMore = computed(() => (isFeed.value ? feedHasMore.value : false));
const loadingMore = computed(() => (isFeed.value ? feedLoadingMore.value : false));

const searchQuery = ref('');
const displayedSongs = computed(() => filterSongsByQuery(songs.value, searchQuery.value));
const showBatchDrawer = ref(false);
const songListRef = ref<{ scrollToActive?: () => void } | null>(null);
const activeSongId = computed(() => playerStore.currentTrackId ?? undefined);
const coverUrl = computed(() =>
  createThemedIconCoverUrl(themeStore.sourceColor, iconMusicDiscount),
);

const queueId = computed(() =>
  isFeed.value
    ? `queue:recommendation-stream:3103:${feedTag.value}`
    : `queue:recommendation:${cardKey.value}`,
);
const queueOptions = computed<SetPlaybackQueueOptions>(() => ({
  queueId: queueId.value,
  title: heading.value,
  subtitle: subtitle.value,
  coverUrl: coverUrl.value,
  type: 'recommendation',
  dynamic: false,
}));

const refresh = () => {
  searchQuery.value = '';
  if (isFeed.value) {
    void loadFeed(false);
    return;
  }
  cardsStore.refreshCard(cardKey.value);
};

const handlePlayAll = async () => {
  const queueSongs = displayedSongs.value.slice();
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

const handleSongDoubleTapPlay = async (song: Song) => {
  const queueSongs = displayedSongs.value.slice();
  if (queueSongs.length === 0) return;
  await replaceQueueAndPlay(playlistStore, playerStore, queueSongs, 0, song, queueOptions.value);
};

const openBatchDrawer = () => {
  if (songs.value.length === 0) return;
  showBatchDrawer.value = true;
};

const handleLocate = () => songListRef.value?.scrollToActive?.();

// ---------------------------------------------------------------------------
// 生命周期：激活卡片 / 清理需求
// ---------------------------------------------------------------------------
let activeKey: string | null = null;
const syncActivation = () => {
  const key = cardKey.value;
  if (!key || key === 'new' || key === 'fm') return;
  if (activeKey && activeKey !== key) cardsStore.activateCard(activeKey, false);
  activeKey = key;
  cardsStore.ensureCard(key);
  if (isFeed.value) {
    void loadFeed(false);
  } else {
    cardsStore.activateCard(key, true);
  }
};

onMounted(() => {
  if (cardKey.value === 'new') {
    void router.replace({ name: 'new-song' });
    return;
  }
  syncActivation();
});

onBeforeUnmount(() => {
  if (activeKey) cardsStore.activateCard(activeKey, false);
  activeKey = null;
});

watch(
  () => [cardKey.value, groupIndex.value, feedTag.value] as const,
  () => {
    if (!activeKey && !cardKey.value) return;
    if (cardKey.value === 'new') {
      void router.replace({ name: 'new-song' });
      return;
    }
    searchQuery.value = '';
    syncActivation();
  },
);
</script>

<template>
  <PageScrollContainer class="recommendation-detail-container">
    <div class="recommendation-detail-view bg-bg-main min-h-full">
      <DetailPageSkeleton
        v-if="loading && songs.length === 0"
        typeLabel="RECOMMEND"
        :expandedHeight="176"
      />

      <template v-else>
        <SliverHeader
          :typeLabel="'RECOMMEND'"
          :title="heading"
          :coverUrl="coverUrl"
          :hasDetails="true"
          distribute-details
          :expandedHeight="176"
          :collapsedHeight="56"
        >
          <template #details>
            <div class="contents">
              <div class="text-[13px] font-semibold text-text-secondary">
                {{ subtitle }}
              </div>
              <div
                class="flex flex-wrap items-center gap-x-3 gap-y-2 text-[11px] font-semibold text-text-secondary"
              >
                <span class="inline-flex items-center gap-1.5">
                  <Icon :icon="iconPlay" width="12" height="12" />
                  {{ songs.length }} 首歌曲
                </span>
              </div>
            </div>
          </template>

          <template #actions>
            <ActionRow
              :playDisabled="displayedSongs.length === 0"
              :secondaryActions="[
                {
                  icon: iconRefreshCw,
                  label: '刷新',
                  onTap: refresh,
                  disabled: loading,
                },
              ]"
              @play="handlePlayAll"
              @batch="openBatchDrawer"
            />
          </template>

          <template #collapsed-actions>
            <Button
              variant="unstyled"
              size="icon"
              class="action-icon hover:bg-[var(--control-hover-bg)] text-primary-text"
              :disabled="displayedSongs.length === 0"
              @click="handlePlayAll"
            >
              <Icon :icon="iconPlay" width="20" height="20" />
            </Button>
          </template>
        </SliverHeader>

        <DetailPageError
          v-if="status === CARD_ERROR && songs.length === 0"
          resourceName="推荐内容"
          @retry="refresh"
        />

        <div v-else-if="!loading && songs.length === 0" class="recommendation-detail-placeholder">
          <Icon
            :icon="iconMusicDiscount"
            width="34"
            height="34"
            class="recommendation-detail-placeholder-icon"
          />
          <p class="recommendation-detail-placeholder-title">暂时没有推荐内容</p>
          <p class="recommendation-detail-placeholder-desc">
            {{ errorMessage || '推荐来自概念版接口，稍后重试即可。' }}
          </p>
          <Button variant="secondary" size="default" class="mt-5" @click="refresh">刷新</Button>
        </div>

        <template v-else>
          <div class="recommendation-detail-toolbar">
            <span class="recommendation-detail-toolbar-title">歌曲</span>
            <div class="flex items-center gap-2">
              <SongSearchInput v-model="searchQuery" />
              <Button
                variant="unstyled"
                size="icon"
                @click="handleLocate"
                class="action-icon"
                tooltip="定位当前播放"
              >
                <Icon :icon="iconCurrentLocation" width="16" height="16" />
              </Button>
            </div>
          </div>

          <BatchActionDrawer
            v-model:open="showBatchDrawer"
            :songs="songs"
            :source-id="`recommendation-${cardKey}`"
          />

          <div class="px-6 pb-12">
            <SongList
              ref="songListRef"
              :loading="loading && songs.length === 0"
              :songs="displayedSongs"
              :contextSongs="songs"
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
            <div v-if="hasMore" class="mt-4 flex justify-center">
              <Button
                variant="secondary"
                size="default"
                :disabled="loadingMore"
                @click="loadFeed(true)"
              >
                {{ loadingMore ? '加载中…' : '加载更多' }}
              </Button>
            </div>
          </div>
        </template>
      </template>
    </div>
  </PageScrollContainer>
</template>

<style scoped>
@reference "@/style.css";

.recommendation-detail-btn {
  @apply flex items-center gap-2 rounded-lg text-[12px] font-semibold transition-all active:scale-95 select-none;
}

.recommendation-detail-spin {
  animation: recommendation-detail-spin 0.9s linear infinite;
}

@keyframes recommendation-detail-spin {
  to {
    transform: rotate(360deg);
  }
}

.recommendation-detail-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 56px;
  padding: 0 24px;
  border-bottom: 1px solid var(--border-subtle);
}

.recommendation-detail-toolbar-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recommendation-detail-placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 72px 24px;
  text-align: center;
}

.recommendation-detail-placeholder-icon {
  color: var(--icon-secondary);
}

.recommendation-detail-placeholder-title {
  margin: 14px 0 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text-main);
}

.recommendation-detail-placeholder-desc {
  margin: 6px 0 0;
  max-width: 380px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-text-secondary);
}
</style>
