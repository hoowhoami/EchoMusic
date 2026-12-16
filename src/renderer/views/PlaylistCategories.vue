<script setup lang="ts">
defineOptions({ name: 'playlist-categories' });
import { computed, onMounted, ref } from 'vue';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import VirtualGrid from '@/components/ui/VirtualGrid.vue';
import PlaylistCard from '@/components/music/PlaylistCard.vue';
import CustomSelector from '@/components/ui/CustomSelector.vue';
import CustomPicker, { type PickerOption } from '@/components/ui/CustomPicker.vue';
import Button from '@/components/ui/Button.vue';
import { getPlaylistByCategory, getPlaylistTags } from '@/api/playlist';
import { extractList } from '@/utils/extractors';
import { mapPlaylistMeta } from '@/utils/mappers';
import type { PlaylistMeta } from '@/models/playlist';
import { useToastStore } from '@/stores/toast';

interface PlaylistCardProps {
  id: string | number;
  name: string;
  coverUrl: string;
  creator?: string;
  songCount?: number;
}

const toastStore = useToastStore();

const categories = ref<PickerOption[]>([]);
const categoryId = ref('0');
const categoryLabel = ref('全部');
const showCategoryPicker = ref(false);

const playlists = ref<PlaylistMeta[]>([]);
const loading = ref(true);
const errorMessage = ref('');
let requestId = 0;

const loadCategories = async () => {
  try {
    const res = await getPlaylistTags();
    const list = extractList(res).filter(
      (item) => typeof item === 'object' && item !== null,
    ) as Record<string, unknown>[];
    const options: PickerOption[] = [];
    list.forEach((cat) => {
      const groupName = String(cat.tag_name ?? cat.name ?? '');
      const sons = (cat.son as Record<string, unknown>[] | undefined) ?? [];
      if (sons.length === 0) return;
      sons.forEach((son) => {
        options.push({
          id: String(son.tag_id ?? son.id ?? ''),
          name: String(son.tag_name ?? son.name ?? ''),
          group: groupName,
        });
      });
    });
    categories.value = options;
    if (options.length > 0 && categoryId.value === '0') {
      const first = options[0];
      categoryId.value = first.id;
      categoryLabel.value = first.group ? `${first.group} - ${first.name}` : first.name;
    }
  } catch {
    categories.value = [];
    toastStore.loadFailed('歌单分类');
  }
};

const loadPlaylists = async () => {
  const currentRequest = ++requestId;
  loading.value = true;
  errorMessage.value = '';
  try {
    const res = await getPlaylistByCategory(categoryId.value || '0', 0, 1);
    if (currentRequest !== requestId) return;
    playlists.value = extractList(res).map((item) => mapPlaylistMeta(item));
  } catch {
    if (currentRequest !== requestId) return;
    playlists.value = [];
    errorMessage.value = '歌单加载失败';
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
};

const retry = () => {
  void loadPlaylists();
};

const handleSelectCategory = (option: PickerOption) => {
  categoryId.value = option.id;
  categoryLabel.value = option.group ? `${option.group} - ${option.name}` : option.name;
  showCategoryPicker.value = false;
  void loadPlaylists();
};

const getPlaylistCardProps = (entry: PlaylistMeta): PlaylistCardProps => ({
  id: entry.listCreateGid || entry.globalCollectionId || entry.listCreateListid || entry.id,
  name: entry.name,
  coverUrl: entry.pic,
  creator: entry.nickname,
  songCount: entry.count,
});

const playlistCards = computed<PlaylistCardProps[]>(() =>
  playlists.value.map((entry) => getPlaylistCardProps(entry)),
);

onMounted(async () => {
  await loadCategories();
  void loadPlaylists();
});
</script>

<template>
  <PageScrollContainer class="playlist-categories-container">
    <div class="playlist-categories-view pb-12">
      <header class="playlist-categories-heading">
        <h1 class="playlist-categories-title">分类歌单</h1>
        <div class="mt-3 flex min-w-0 items-center gap-3">
          <p class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-text-secondary)]">
            按喜欢的分类发现歌单
          </p>
          <CustomSelector :label="categoryLabel" @click="showCategoryPicker = true" />
        </div>
        <div
          v-if="errorMessage"
          class="mt-3 flex items-center gap-2 text-[12px] text-[var(--color-text-secondary)]"
        >
          <span>{{ errorMessage }}</span>
          <Button variant="secondary" size="small" @click="retry">重试</Button>
        </div>
      </header>

      <div v-if="!loading && playlistCards.length === 0" class="playlist-categories-empty">
        <span class="text-[13px] text-[var(--color-text-secondary)]">暂时没有歌单</span>
        <Button v-if="errorMessage" variant="secondary" size="small" @click="retry">重试</Button>
      </div>

      <VirtualGrid
        v-else
        class="playlist-categories-grid"
        :items="playlistCards"
        :loading="loading"
        :itemMinWidth="180"
        :itemAspectRatio="1"
        :itemChromeHeight="66"
        :gap="20"
        :overscan="3"
        :paddingBottom="20"
        :stateMinHeight="220"
        keyField="id"
      >
        <template #default="{ item }">
          <PlaylistCard v-bind="item" layout="grid" />
        </template>
      </VirtualGrid>
    </div>

    <CustomPicker
      v-model:open="showCategoryPicker"
      title="歌单分类"
      :options="categories"
      :selectedId="categoryId"
      @select="handleSelectCategory"
    />
  </PageScrollContainer>
</template>

<style scoped>
.playlist-categories-view {
  padding: 20px 24px 0;
}

.playlist-categories-heading {
  margin-bottom: 16px;
}

.playlist-categories-title {
  font-size: 24px;
  line-height: 1.5;
  font-weight: 600;
  letter-spacing: -0.025em;
  color: var(--color-text-main);
}

.playlist-categories-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 64px 0;
}
</style>
