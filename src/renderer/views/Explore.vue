<script setup lang="ts">
defineOptions({ name: 'explore' });
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Icon } from '@iconify/vue';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import Select from '@/components/ui/Select.vue';
import PlaylistCollectionSection, {
  type PlaylistCollectionCard,
} from '@/components/discovery/PlaylistCollectionSection.vue';
import { getPlaylistByCategory, getTopIP } from '@/api/playlist';
import { getAlbumTop } from '@/api/music';
import { extractAlbumGroups, extractList } from '@/utils/extractors';
import { mapAlbumMeta, mapPlaylistMeta } from '@/utils/mappers';
import type { PlaylistMeta } from '@/models/playlist';
import { isRecord } from '../../shared/object';
import { iconChevronRight } from '@/icons';

type RecommendCategoryId = '0' | '11292';
type AlbumRegionId = 'all' | 'chn' | 'eur' | 'jpn' | 'kor';

const router = useRouter();

const categoryOptions = [
  { label: '推荐', value: '0' },
  { label: 'Hi-Res', value: '11292' },
];
const regionOptions = [
  { label: '全部', value: 'all' },
  { label: '华语', value: 'chn' },
  { label: '欧美', value: 'eur' },
  { label: '日本', value: 'jpn' },
  { label: '韩国', value: 'kor' },
];

const resolvePlaylistRouteId = (meta: PlaylistMeta) =>
  String(meta.listCreateGid || meta.globalCollectionId || meta.listCreateListid || meta.id);

const collectionExtra = (creator?: string, count?: number) => {
  const label = count && count > 0 ? `${count} 首歌曲` : '';
  return [String(creator ?? '').trim(), label].filter(Boolean).join(' • ');
};

const playlistCard = (meta: PlaylistMeta): PlaylistCollectionCard => ({
  id: resolvePlaylistRouteId(meta),
  title: meta.name,
  coverUrl: meta.pic,
  extra: collectionExtra(meta.nickname, meta.count),
  routeName: 'playlist-detail',
});

// ---------------------------------------------------------------------------
// 推荐歌单（推荐 / Hi-Res）
// ---------------------------------------------------------------------------

const category = ref<RecommendCategoryId>('0');
const recommended = ref<PlaylistCollectionCard[]>([]);
const recommendedLoading = ref(true);
const recommendedError = ref('');
let recommendedRequestId = 0;

const loadRecommended = async () => {
  const requestId = ++recommendedRequestId;
  recommendedLoading.value = true;
  recommendedError.value = '';
  try {
    const res = await getPlaylistByCategory(category.value, 0, 1);
    if (requestId !== recommendedRequestId) return;
    recommended.value = extractList(res).map((item) => playlistCard(mapPlaylistMeta(item)));
  } catch {
    if (requestId !== recommendedRequestId) return;
    recommended.value = [];
    recommendedError.value = '推荐歌单加载失败';
  } finally {
    if (requestId === recommendedRequestId) recommendedLoading.value = false;
  }
};

const selectCategory = (value: string) => {
  const next: RecommendCategoryId = value === '11292' ? '11292' : '0';
  if (next === category.value) return;
  category.value = next;
  void loadRecommended();
};

// ---------------------------------------------------------------------------
// 编辑精选
// ---------------------------------------------------------------------------

const editors = ref<PlaylistCollectionCard[]>([]);
const editorsLoading = ref(true);
const editorsError = ref('');
let editorsRequestId = 0;

const loadEditors = async () => {
  const requestId = ++editorsRequestId;
  editorsLoading.value = true;
  editorsError.value = '';
  try {
    const res = await getTopIP();
    if (requestId !== editorsRequestId) return;
    editors.value = extractList(res)
      .filter((item): item is Record<string, unknown> => isRecord(item))
      .filter((record) => {
        const extra = isRecord(record.extra) ? record.extra : undefined;
        const globalId = extra?.global_collection_id ?? extra?.global_special_id;
        return record.type === 1 && Boolean(globalId);
      })
      .map((item) => playlistCard(mapPlaylistMeta(item)));
  } catch {
    if (requestId !== editorsRequestId) return;
    editors.value = [];
    editorsError.value = '编辑精选加载失败';
  } finally {
    if (requestId === editorsRequestId) editorsLoading.value = false;
  }
};

// ---------------------------------------------------------------------------
// 新碟上架（按地区本地筛选）
// ---------------------------------------------------------------------------

const region = ref<AlbumRegionId>('all');
const albumRegions = ref<Record<string, unknown[]>>({});
const albumsLoading = ref(true);
const albumsError = ref('');
let albumsRequestId = 0;

const albums = computed<PlaylistCollectionCard[]>(() => {
  const keys = region.value === 'all' ? ['chn', 'eur', 'jpn', 'kor'] : [region.value];
  const list: PlaylistCollectionCard[] = [];
  for (const key of keys) {
    for (const item of albumRegions.value[key] ?? []) {
      const album = mapAlbumMeta(item);
      list.push({
        id: String(album.id),
        title: album.name,
        coverUrl: album.pic,
        extra: collectionExtra(album.singerName, album.songCount),
        routeName: 'album-detail',
      });
    }
  }
  return list;
});

const loadAlbums = async () => {
  const requestId = ++albumsRequestId;
  albumsLoading.value = true;
  albumsError.value = '';
  try {
    const res = await getAlbumTop();
    if (requestId !== albumsRequestId) return;
    const raw = extractAlbumGroups(res);
    const regions: Record<string, unknown[]> = {};
    for (const key of ['chn', 'eur', 'jpn', 'kor']) {
      regions[key] = Array.isArray(raw[key]) ? (raw[key] as unknown[]) : [];
    }
    albumRegions.value = regions;
  } catch {
    if (requestId !== albumsRequestId) return;
    albumRegions.value = {};
    albumsError.value = '新碟上架加载失败';
  } finally {
    if (requestId === albumsRequestId) albumsLoading.value = false;
  }
};

const selectRegion = (value: string) => {
  const next = regionOptions.some((option) => option.value === value)
    ? (value as AlbumRegionId)
    : 'all';
  region.value = next;
};

const openPlaylistCategories = () => {
  void router.push({ name: 'playlist-categories' });
};

onMounted(() => {
  void loadRecommended();
  void loadEditors();
  void loadAlbums();
});
</script>

<template>
  <PageScrollContainer class="explore-view-container">
    <div class="explore-view pb-14">
      <header class="explore-heading">
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <h1 class="explore-title">推荐歌单</h1>
          <p class="explore-subtitle">为每一种心情，找到合拍的歌单</p>
        </div>
        <button type="button" class="explore-categories-entry" @click="openPlaylistCategories">
          分类歌单
          <Icon :icon="iconChevronRight" width="14" height="14" />
        </button>
      </header>

      <div class="explore-sections">
        <PlaylistCollectionSection
          heading="推荐歌单"
          :state-key="`recommended-${category}`"
          :items="recommended"
          :loading="recommendedLoading"
          :error-message="recommendedError"
          @retry="loadRecommended"
        >
          <template #actions>
            <Select
              class="w-[108px]"
              :model-value="category"
              :options="categoryOptions"
              aria-label="推荐歌单类型"
              @update:model-value="(value) => selectCategory(String(value))"
            />
          </template>
        </PlaylistCollectionSection>

        <PlaylistCollectionSection
          heading="编辑精选"
          state-key="editors"
          :items="editors"
          :loading="editorsLoading"
          :error-message="editorsError"
          @retry="loadEditors"
        />

        <PlaylistCollectionSection
          heading="新碟上架"
          :state-key="`albums-${region}`"
          :items="albums"
          :loading="albumsLoading"
          :error-message="albumsError"
          @retry="loadAlbums"
        >
          <template #actions>
            <Select
              class="w-[108px]"
              :model-value="region"
              :options="regionOptions"
              aria-label="专辑分类"
              @update:model-value="(value) => selectRegion(String(value))"
            />
          </template>
        </PlaylistCollectionSection>
      </div>
    </div>
  </PageScrollContainer>
</template>

<style scoped>
.explore-view {
  padding: 24px 24px 0;
}

.explore-heading {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 32px;
}

.explore-title {
  font-size: 24px;
  line-height: 1.5;
  font-weight: 600;
  letter-spacing: -0.025em;
  color: var(--color-text-main);
  overflow-wrap: anywhere;
}

.explore-subtitle {
  font-size: 12px;
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}

.explore-categories-entry {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 2px;
  border-radius: 999px;
  padding: 4px 6px 4px 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-primary-text);
  transition: background-color 0.15s ease;
}

.explore-categories-entry:hover {
  background: color-mix(in srgb, var(--color-primary) 10%, transparent);
}

.explore-sections {
  display: flex;
  flex-direction: column;
  gap: 32px;
}

@media (max-width: 720px) {
  .explore-view {
    padding: 16px 16px 0;
  }

  .explore-title {
    font-size: 20px;
  }

  .explore-heading {
    margin-bottom: 24px;
  }
}
</style>
