<script setup lang="ts">
defineOptions({ name: 'artist-recommendations' });
import { computed, onMounted, ref } from 'vue';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import VirtualGrid from '@/components/ui/VirtualGrid.vue';
import ArtistCard from '@/components/music/ArtistCard.vue';
import Button from '@/components/ui/Button.vue';
import CustomSelector from '@/components/ui/CustomSelector.vue';
import CustomPicker, { type PickerOption } from '@/components/ui/CustomPicker.vue';
import { getArtistList } from '@/api/artist';
import { mapArtistMeta } from '@/utils/mappers';
import type { ArtistMeta } from '@/models/artist';

interface ExploreArtistCardProps {
  id: string | number;
  name: string;
  coverUrl: string;
  songCount?: number;
  albumCount?: number;
  fansCount?: number;
}

interface ArtistGroup {
  title: string;
  artists: ExploreArtistCardProps[];
}

const artistResults = ref<ArtistMeta[]>([]);
const artistGroups = ref<ArtistGroup[]>([]);
const artistLetters = ref<string[]>([]);
const activeArtistLetter = ref('');
const loadingArtists = ref(false);
const showArtistSexPicker = ref(false);
const showArtistTypePicker = ref(false);
const artistSexTypes = ref<PickerOption[]>([]);
const artistTypes = ref<PickerOption[]>([]);
const artistSexId = ref('0');
const artistSexLabel = ref('全部');
const artistTypeId = ref('0:0');
const artistTypeLabel = ref('全部');
let artistsRequestId = 0;

const getArtistCardProps = (artist: ArtistMeta): ExploreArtistCardProps => ({
  id: artist.id,
  name: artist.name,
  coverUrl: artist.pic,
  songCount: artist.songCount,
  albumCount: artist.albumCount,
  fansCount: artist.fansCount,
});

const filteredArtistCards = computed(() => {
  const isHotGroup = (title: string) => !/^[A-Z#]$/.test(title);
  if (activeArtistLetter.value === '全部') {
    // 全部模式：排除热门分组，只展示字母分组
    return artistGroups.value.filter((g) => !isHotGroup(g.title)).flatMap((g) => g.artists);
  }
  const group = artistGroups.value.find((g) => g.title === activeArtistLetter.value);
  return group ? group.artists : [];
});

const scrollToArtistGroup = (letter: string) => {
  activeArtistLetter.value = letter;
};

const loadArtists = async () => {
  const requestId = ++artistsRequestId;
  loadingArtists.value = true;
  try {
    const res = await getArtistList({
      sextypes: Number(artistSexId.value),
      type: Number(artistTypeId.value.split(':')[0] ?? 0),
      musician: Number(artistTypeId.value.split(':')[1] ?? 0),
    });
    if (requestId !== artistsRequestId) return;
    const record = res && typeof res === 'object' ? (res as Record<string, unknown>) : undefined;
    const data =
      record?.data && typeof record.data === 'object'
        ? (record.data as Record<string, unknown>)
        : record;

    const infoList = Array.isArray(data?.info) ? data.info : [];
    const groups: ArtistGroup[] = [];
    const letters: string[] = [];
    const allArtists: ArtistMeta[] = [];

    for (const group of infoList) {
      const g = group as Record<string, unknown>;
      const title = String(g.title ?? '');
      const singers = Array.isArray(g.singer) ? g.singer : [];
      if (singers.length === 0) continue;
      const mapped = singers.map((item) => mapArtistMeta(item));
      allArtists.push(...mapped);
      letters.push(title);
      groups.push({
        title,
        artists: mapped.map((a) => getArtistCardProps(a)),
      });
    }

    artistResults.value = allArtists;
    artistGroups.value = groups;
    artistLetters.value = letters;
    // 默认选中热门分组（非字母的第一个分组）
    const hotGroup = letters.find((l) => !/^[A-Z#]$/.test(l));
    activeArtistLetter.value = hotGroup ?? letters[0] ?? '全部';

    // 首次加载时从 enu_list 构建筛选选项
    if (artistSexTypes.value.length === 0 || artistTypes.value.length === 0) {
      const enuList =
        data?.enu_list && typeof data.enu_list === 'object'
          ? (data.enu_list as Record<string, unknown>)
          : undefined;
      if (enuList) {
        const rawSex = Array.isArray(enuList.sextypes) ? enuList.sextypes : [];
        artistSexTypes.value = rawSex.map((item: unknown) => {
          const r = item as Record<string, unknown>;
          return { id: String(r.key ?? 0), name: String(r.value ?? '') };
        });
        const rawTypes = Array.isArray(enuList.types) ? enuList.types : [];
        artistTypes.value = rawTypes.map((item: unknown) => {
          const r = item as Record<string, unknown>;
          return {
            id: `${r.key ?? 0}:${r.musician ?? 0}`,
            name: String(r.value ?? ''),
          };
        });
      }
    }
  } catch {
    if (requestId === artistsRequestId) artistResults.value = [];
  } finally {
    if (requestId === artistsRequestId) loadingArtists.value = false;
  }
};

const handleSelectArtistSex = (option: PickerOption) => {
  artistSexId.value = option.id;
  artistSexLabel.value = option.name;
  showArtistSexPicker.value = false;
  void loadArtists();
};

const handleSelectArtistType = (option: PickerOption) => {
  artistTypeId.value = option.id;
  artistTypeLabel.value = option.name;
  showArtistTypePicker.value = false;
  void loadArtists();
};

onMounted(() => {
  void loadArtists();
});
</script>

<template>
  <PageScrollContainer class="artist-recommendations-container">
    <div class="artist-recommendations-view pb-12">
      <header class="artist-recommendations-heading">
        <h1 class="artist-recommendations-title">歌手推荐</h1>
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <CustomSelector :label="`性别: ${artistSexLabel}`" @click="showArtistSexPicker = true" />
          <CustomSelector
            :label="`类型: ${artistTypeLabel}`"
            @click="showArtistTypePicker = true"
          />
        </div>
      </header>

      <template v-if="!loadingArtists && filteredArtistCards.length > 0">
        <div class="artist-letter-bar">
          <Button
            class="artist-letter-item"
            :variant="activeArtistLetter === '全部' ? 'soft-primary' : 'soft-secondary'"
            size="none"
            :aria-pressed="activeArtistLetter === '全部'"
            @click="scrollToArtistGroup('全部')"
            >全部</Button
          >
          <Button
            v-for="letter in artistLetters"
            :key="letter"
            class="artist-letter-item"
            :variant="activeArtistLetter === letter ? 'soft-primary' : 'soft-secondary'"
            size="none"
            :aria-pressed="activeArtistLetter === letter"
            @click="scrollToArtistGroup(letter)"
            >{{ letter }}</Button
          >
        </div>
      </template>

      <VirtualGrid
        v-if="loadingArtists || filteredArtistCards.length > 0"
        :items="filteredArtistCards"
        :loading="loadingArtists"
        :itemMinWidth="180"
        :itemAspectRatio="1"
        :itemChromeHeight="68"
        :gap="20"
        :overscan="3"
        :paddingBottom="20"
        :stateMinHeight="220"
        keyField="id"
      >
        <template #default="{ item }">
          <ArtistCard v-bind="item" />
        </template>
      </VirtualGrid>

      <div v-else class="py-20 text-center text-[14px] text-[var(--color-text-secondary)] italic">
        暂无歌手
      </div>
    </div>

    <CustomPicker
      v-model:open="showArtistSexPicker"
      title="性别筛选"
      :options="artistSexTypes"
      :selectedId="artistSexId"
      @select="handleSelectArtistSex"
      :maxWidth="360"
    />

    <CustomPicker
      v-model:open="showArtistTypePicker"
      title="类型筛选"
      :options="artistTypes"
      :selectedId="artistTypeId"
      @select="handleSelectArtistType"
      :maxWidth="360"
    />
  </PageScrollContainer>
</template>

<style scoped>
.artist-recommendations-view {
  padding: 20px 24px 0;
}

.artist-recommendations-heading {
  margin-bottom: 16px;
}

.artist-recommendations-title {
  font-size: 24px;
  line-height: 1.5;
  font-weight: 600;
  letter-spacing: -0.025em;
  color: var(--color-text-main);
}

.artist-letter-bar {
  display: flex;
  flex-wrap: nowrap;
  gap: 2px;
  padding: 0 0 10px;
  overflow-x: auto;
}

.artist-letter-item {
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-item);
  font-size: 12px;
  font-weight: 600;
  transition: all 0.15s ease;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  user-select: none;
}
</style>
