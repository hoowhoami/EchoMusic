<script setup lang="ts">
defineOptions({ name: 'new-song' });
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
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
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import {
  CARD_ERROR,
  CARD_IDLE,
  CARD_LOADING,
  useDiscoveryCardsStore,
} from '@/stores/discoveryCards';
import { NEW_SONG_TABS } from '@/utils/discoveryCards';
import { usePlaylistStore, type SetPlaybackQueueOptions } from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { useThemeStore } from '@/stores/theme';
import { createThemedIconCoverUrl } from '@/utils/cover';
import { replaceQueueAndPlay } from '@/utils/playback';
import { filterSongsByQuery } from '@/utils/songList';
import { iconVinyl, iconPlay, iconCurrentLocation, iconRefreshCw } from '@/icons';
import type { Song } from '@/models/song';

const cardsStore = useDiscoveryCardsStore();
const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const themeStore = useThemeStore();

cardsStore.ensureCard('new');
const record = computed(() => cardsStore.card('new'));
const songs = computed(() => record.value.songs);
const status = computed(() => record.value.status);
const loading = computed(() => status.value === CARD_IDLE || status.value === CARD_LOADING);
const hasMore = computed(() => record.value.hasMore);
const loadingMore = computed(() => record.value.loadingMore);

const tabLabels = NEW_SONG_TABS.map((tab) => tab.label);
const tabCountLabel = (index: number) => {
  const total = record.value.tabs[index]?.total;
  return typeof total === 'number' && total > 0 ? String(total) : '';
};

const selectTab = (index: number) => {
  cardsStore.selectNewSongTab(index);
};

const searchQuery = ref('');
const displayedSongs = computed(() => filterSongsByQuery(songs.value, searchQuery.value));
const showBatchDrawer = ref(false);
const songListRef = ref<{ scrollToActive?: () => void } | null>(null);
const activeSongId = computed(() => playerStore.currentTrackId ?? undefined);
const coverUrl = computed(() => createThemedIconCoverUrl(themeStore.sourceColor, iconVinyl));

const queueOptions = computed<SetPlaybackQueueOptions>(() => ({
  queueId: 'queue:recommendation:new',
  title: '新歌速递',
  subtitle: record.value.subtitle,
  coverUrl: coverUrl.value,
  type: 'recommendation',
  dynamic: false,
}));

const refresh = () => {
  searchQuery.value = '';
  cardsStore.refreshCard('new');
};

const loadMore = () => {
  cardsStore.loadMoreNewSongs();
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

onMounted(() => {
  cardsStore.activateCard('new', true);
});

onBeforeUnmount(() => {
  cardsStore.activateCard('new', false);
});
</script>

<template>
  <PageScrollContainer class="new-song-container">
    <div class="new-song-view bg-bg-main min-h-full">
      <DetailPageSkeleton
        v-if="loading && songs.length === 0"
        typeLabel="RECOMMEND"
        :expandedHeight="176"
      />

      <template v-else>
        <SliverHeader
          typeLabel="RECOMMEND"
          title="新歌速递"
          :coverUrl="coverUrl"
          :hasDetails="true"
          distribute-details
          :expandedHeight="176"
          :collapsedHeight="56"
        >
          <template #details>
            <div class="contents">
              <div class="text-[13px] font-semibold text-text-secondary">
                {{ record.subtitle || '发现最新上架的好歌' }}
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

        <div class="new-song-tabs">
          <CustomTabBar
            :tabs="tabLabels"
            :model-value="record.tab"
            aria-label="新歌速递分类"
            @update:model-value="selectTab"
          >
            <template #tab="{ label, index }">
              <span>{{ label }}</span>
              <span v-if="tabCountLabel(index)" class="ml-1 text-[10px] opacity-70">{{
                tabCountLabel(index)
              }}</span>
            </template>
          </CustomTabBar>
        </div>

        <DetailPageError
          v-if="status === CARD_ERROR && songs.length === 0"
          resourceName="新歌速递"
          @retry="refresh"
        />

        <div v-else-if="!loading && songs.length === 0" class="new-song-placeholder">
          <span class="new-song-placeholder-title">暂时没有新歌</span>
          <span class="new-song-placeholder-desc">{{ record.error || '稍后重试即可。' }}</span>
          <Button variant="secondary" size="default" class="mt-5" @click="refresh">刷新</Button>
        </div>

        <template v-else>
          <div class="new-song-toolbar">
            <span class="new-song-toolbar-title">歌曲</span>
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

          <BatchActionDrawer v-model:open="showBatchDrawer" :songs="songs" source-id="new-song" />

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
            <div v-if="hasMore && !searchQuery.trim()" class="mt-4 flex justify-center">
              <Button variant="secondary" size="default" :disabled="loadingMore" @click="loadMore">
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

.new-song-btn {
  @apply flex items-center gap-2 rounded-lg text-[12px] font-semibold transition-all active:scale-95 select-none;
}

.new-song-spin {
  animation: new-song-spin 0.9s linear infinite;
}

@keyframes new-song-spin {
  to {
    transform: rotate(360deg);
  }
}

.new-song-tabs {
  padding: 12px 24px 0;
}

.new-song-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 56px;
  padding: 0 24px;
  border-bottom: 1px solid var(--border-subtle);
}

.new-song-toolbar-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.new-song-placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 72px 24px;
  text-align: center;
}

.new-song-placeholder-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text-main);
}

.new-song-placeholder-desc {
  margin-top: 6px;
  max-width: 380px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-text-secondary);
}
</style>
