<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useElementSize } from '@vueuse/core';
import { useRouter } from 'vue-router';
import { Icon } from '@iconify/vue';
import Dialog from '@/components/ui/Dialog.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import RecommendationSongRow from './RecommendationSongRow.vue';
import RecommendationGroupCard from './RecommendationGroupCard.vue';
import RecommendationVipSong from './RecommendationVipSong.vue';
import RecommendationFeatureSong from './RecommendationFeatureSong.vue';
import {
  CARD_ERROR,
  CARD_IDLE,
  CARD_LOADING,
  CARD_READY,
  useDiscoveryCardsStore,
} from '@/stores/discoveryCards';
import {
  DISCOVER_QUEUE_ID,
  usePlaylistStore,
  type SetPlaybackQueueOptions,
} from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useToastStore } from '@/stores/toast';
import { replaceQueueAndPlay } from '@/utils/playback';
import { discoveryInformationIcon } from './cardIcons';
import { iconChevronRight, iconPlay, iconSlidersHorizontal } from '@/icons';

interface Props {
  cardKey: string;
}

const props = defineProps<Props>();

const cardsStore = useDiscoveryCardsStore();
const router = useRouter();
const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const toastStore = useToastStore();

cardsStore.ensureCard(props.cardKey);
const record = computed(() => cardsStore.cards[props.cardKey]);
const title = computed(() => cardsStore.cardTitle(props.cardKey, record.value));
const songs = computed(() => record.value.songs);
const groups = computed(() => record.value.groups);
const grouped = computed(
  () => groups.value.length > 0 || props.cardKey === '3102' || props.cardKey === '3103',
);
const singleGroup = computed(() => grouped.value && groups.value.length === 1);
const hasContent = computed(() => songs.value.length > 0 || groups.value.length > 0);
const loading = computed(
  () => record.value.status === CARD_IDLE || record.value.status === CARD_LOADING,
);
const status = computed(() => record.value.status);
const emptyBody = computed(
  () => !hasContent.value && (status.value === CARD_READY || status.value === CARD_ERROR),
);
const badgeCount = computed(() => (songs.value.length > 99 ? '99+' : String(songs.value.length)));
const hasInformation = computed(
  () => props.cardKey === 'daily' || props.cardKey === 'style' || props.cardKey === '3014',
);
const information = computed(() => {
  if (props.cardKey !== 'daily') return record.value.subtitle;
  const parts: string[] = [];
  if (record.value.dailyDate) {
    const [, month, day] = record.value.dailyDate.split('-');
    if (month && day) parts.push(`${Number(month)}月${Number(day)}日`);
  }
  if (record.value.dailySubtitle.trim()) parts.push(record.value.dailySubtitle.trim());
  return parts.join(' · ');
});
const informationFallback = computed(() => {
  if (record.value.error) return record.value.error;
  if (status.value === CARD_ERROR) return '暂时无法加载推荐';
  if (status.value !== CARD_READY) return '正在准备推荐';
  if (songs.value.length > 0) return `${songs.value.length} 首歌曲`;
  return '暂无推荐内容';
});
const informationText = computed(() => information.value || informationFallback.value);
const informationIcon = computed(() => discoveryInformationIcon(props.cardKey));
const styleSummary = computed(() => {
  const labels: string[] = [];
  const selected = record.value.selectedTags;
  for (const group of record.value.styleGroups) {
    for (const tag of group.child) {
      if (selected.includes(tag.id)) labels.push(tag.name);
    }
  }
  return labels.length > 0 ? labels.join(' / ') : '默认推荐';
});

const root = ref<HTMLElement | null>(null);
const { width: panelWidth } = useElementSize(root);
const contentWidth = computed(() => Math.max(0, panelWidth.value - 32));
const songColumns = computed(() => (contentWidth.value >= 652 ? 2 : 1));
const previewSongs = computed(() => (songs.value.length > 0 ? Math.min(6, songs.value.length) : 6));
const visibleSongs = computed(() => songs.value.slice(0, 6));
const vipPreviewWidth = computed(() => Math.min(206, Math.floor(contentWidth.value * 0.48)));
const vipSleeveHeight = computed(() => Math.ceil(vipPreviewWidth.value * 1.34));
const vipCaptionHeight = computed(() => 12 * 1.5 + 4 + 10 * 1.5);
const bodyMode = computed(() => {
  if (grouped.value) return 'groups';
  if (props.cardKey === '3006') return 'vip';
  if (props.cardKey === '3004') return 'feature';
  return 'songs';
});
const bodyHeight = computed(() => {
  if (emptyBody.value) return 96;
  if (bodyMode.value === 'groups') return 240;
  if (bodyMode.value === 'vip') return vipSleeveHeight.value + 8 + vipCaptionHeight.value;
  if (bodyMode.value === 'feature') return 240;
  return Math.ceil(previewSongs.value / songColumns.value) * 84;
});

// 轮播列宽：至少一列、每列基准 320 + 间距 12（对齐 Next EchoCarouselView compositionWidth）
const compositionColumns = computed(() =>
  Math.max(1, Math.floor((contentWidth.value + 12) / (320 + 12))),
);
const compositionWidth = computed(() =>
  Math.max(
    0,
    (contentWidth.value - 12 * (compositionColumns.value - 1)) / compositionColumns.value,
  ),
);
const carouselItemWidth = computed(() => {
  if (bodyMode.value === 'groups') {
    return groups.value.length > 1 ? compositionWidth.value : contentWidth.value;
  }
  return compositionWidth.value;
});

const queueOptions = computed<SetPlaybackQueueOptions>(() => ({
  queueId: `queue:recommendation:${props.cardKey}`,
  title: title.value,
  subtitle: record.value.subtitle,
  coverUrl: songs.value[0]?.coverUrl,
  type: 'recommendation',
}));

const conceptQueueOptions = computed<SetPlaybackQueueOptions>(() => ({
  queueId: DISCOVER_QUEUE_ID,
  title: '概念免费听',
  subtitle: '',
  coverUrl: songs.value[0]?.coverUrl,
  type: 'home-discover',
  dynamic: true,
}));

const playAll = async (options: SetPlaybackQueueOptions = queueOptions.value) => {
  if (!songs.value.length) return;
  try {
    const played = await replaceQueueAndPlay(
      playlistStore,
      playerStore,
      songs.value.slice(),
      0,
      undefined,
      options,
    );
    if (!played) toastStore.unavailable('当前歌曲');
  } catch {
    toastStore.actionFailed('播放');
  }
};

const playConceptPreview = async (index: number) => {
  if (songs.value.length === 0) return;
  try {
    await replaceQueueAndPlay(
      playlistStore,
      playerStore,
      songs.value.slice(),
      0,
      songs.value[index],
      conceptQueueOptions.value,
    );
  } catch {
    toastStore.actionFailed('播放');
  }
};

const handlePlayAll = () => {
  if (props.cardKey === '3107') void playConceptPreview(0);
  else void playAll();
};

const openDetail = () => {
  if (props.cardKey === '3107') {
    void router.push({ name: 'discover-flow' });
    return;
  }
  if (props.cardKey === 'daily') {
    void router.push({ name: 'recommend-songs' });
    return;
  }
  if (props.cardKey === 'new') {
    void router.push({ name: 'new-song' });
    return;
  }
  void router.push({ name: 'recommendation-detail', params: { key: props.cardKey } });
};

const groupMoreEnabled = (index: number) => {
  const group = groups.value[index];
  if (!group || group.songCount <= 0) return false;
  return props.cardKey !== '3103' || String(group.id ?? '').length > 0;
};

const openGroupMore = (index: number) => {
  if (!groupMoreEnabled(index)) return;
  const group = groups.value[index];
  if (props.cardKey === 'new') {
    void router.push({ name: 'new-song' });
    return;
  }
  const query: Record<string, string> = { group: String(index) };
  if (props.cardKey === '3103') {
    query.tag = group.id;
    query.label = group.title;
    query.description = group.description;
  }
  void router.push({ name: 'recommendation-detail', params: { key: props.cardKey }, query });
};

const moreEnabled = computed(() => {
  if (!grouped.value) return true;
  if (singleGroup.value) return groupMoreEnabled(0);
  return false;
});

const handleContextMore = () => {
  if (grouped.value) {
    if (singleGroup.value) openGroupMore(0);
    return;
  }
  openDetail();
};

const showStylePicker = ref(false);
const styleToggle = (tagId: string) => {
  cardsStore.toggleStyleTag(tagId);
};

// 仅当卡片进入视口（或无法观察时直接视为可见）才激活并触发请求
let observer: IntersectionObserver | null = null;
onMounted(() => {
  if (typeof IntersectionObserver === 'undefined' || !root.value) {
    cardsStore.activateCard(props.cardKey, true);
    return;
  }
  observer = new IntersectionObserver((entries) => {
    const entry = entries[entries.length - 1];
    cardsStore.activateCard(props.cardKey, entry?.isIntersecting ?? true);
  });
  observer.observe(root.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
  cardsStore.activateCard(props.cardKey, false);
});
</script>

<template>
  <section ref="root" class="recommendation-panel" :data-card="cardKey">
    <div class="flex flex-col gap-4 p-4">
      <div class="flex min-h-[28px] min-w-0 items-start gap-2">
        <div class="flex min-w-0 flex-1 flex-col gap-2">
          <div class="flex min-w-0 items-center gap-3">
            <div class="flex min-w-0 items-center gap-1">
              <h3 class="truncate text-[15px] font-semibold text-[var(--color-text-main)]">
                {{ title }}
              </h3>
              <span
                class="flex-none rounded-full px-1.5 text-[10px] font-semibold leading-[18px] text-[var(--color-text-secondary)]"
                style="background: color-mix(in srgb, var(--color-text-main) 8%, transparent)"
                >{{ badgeCount }}</span
              >
              <button
                v-if="!grouped"
                type="button"
                class="ml-1.5 flex h-7 w-7 flex-none items-center justify-center rounded-full text-[var(--color-primary-text)] disabled:opacity-40"
                style="background: color-mix(in srgb, var(--color-primary) 10%, transparent)"
                :disabled="songs.length === 0"
                aria-label="播放"
                title="播放"
                @click="handlePlayAll"
              >
                <Icon :icon="iconPlay" width="14" height="14" />
              </button>
            </div>
          </div>

          <div v-if="hasInformation" class="flex min-w-0 items-center gap-1.5">
            <template v-if="cardKey === 'style'">
              <button
                type="button"
                class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--content-panel-border)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-main)] disabled:opacity-50"
                :disabled="record.styleGroups.length === 0"
                :aria-expanded="showStylePicker"
                @click="showStylePicker = true"
              >
                <Icon :icon="iconSlidersHorizontal" width="12" height="12" />
                <span class="truncate">筛选：{{ styleSummary }}</span>
              </button>
            </template>
            <template v-else>
              <Icon
                :icon="informationIcon"
                width="12"
                height="12"
                class="flex-none text-[var(--color-text-secondary)]"
              />
              <span class="truncate text-[11px] text-[var(--color-text-secondary)]">{{
                informationText
              }}</span>
            </template>
          </div>
        </div>

        <button
          v-if="!grouped || singleGroup"
          type="button"
          class="flex flex-none items-center gap-0.5 rounded px-1 pt-0.5 text-[11px] font-semibold text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-main)] disabled:opacity-40"
          :disabled="!moreEnabled"
          aria-label="更多"
          @click="handleContextMore"
        >
          更多
          <Icon :icon="iconChevronRight" width="12" height="12" />
        </button>
      </div>

      <div class="relative min-w-0" :style="{ height: `${bodyHeight}px` }">
        <!-- 骨架：无内容且加载中 -->
        <div
          v-if="loading && !hasContent"
          class="flex h-full min-w-0 flex-col justify-center gap-3 overflow-hidden"
          aria-hidden="true"
        >
          <template v-if="bodyMode === 'groups' || bodyMode === 'feature'">
            <div class="flex gap-3">
              <div
                v-for="index in compositionColumns"
                :key="index"
                class="flex min-w-0 flex-1 gap-4"
              >
                <Skeleton
                  variant="rect"
                  :width="bodyMode === 'groups' ? 116 : 110"
                  height="110"
                  radius="var(--radius-media)"
                />
                <div class="flex flex-1 flex-col gap-2">
                  <Skeleton variant="text" height="16" width="80%" />
                  <Skeleton variant="text" height="12" width="55%" />
                  <Skeleton variant="text" height="12" width="70%" />
                </div>
              </div>
            </div>
          </template>
          <template v-else-if="bodyMode === 'vip'">
            <div class="flex gap-3">
              <div class="flex min-w-0 flex-col gap-2">
                <Skeleton
                  variant="rect"
                  :width="vipPreviewWidth"
                  :height="vipSleeveHeight"
                  radius="var(--radius-card)"
                />
                <Skeleton variant="text" height="12" width="80%" />
                <Skeleton variant="text" height="10" width="50%" />
              </div>
            </div>
          </template>
          <template v-else>
            <div
              class="grid gap-x-3 gap-y-0"
              :style="{ gridTemplateColumns: `repeat(${songColumns}, minmax(0, 1fr))` }"
            >
              <div v-for="index in 6" :key="index" class="flex h-[84px] items-center gap-2.5 p-1.5">
                <Skeleton
                  variant="rect"
                  width="54"
                  height="54"
                  radius="var(--radius-media)"
                  class="flex-none"
                />
                <div class="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton variant="text" height="13" width="72%" />
                  <Skeleton variant="text" height="11" width="42%" />
                </div>
              </div>
            </div>
          </template>
        </div>

        <!-- 空态 / 错误 -->
        <div
          v-else-if="emptyBody"
          class="flex h-full flex-col items-center justify-center gap-2 px-4 text-center"
        >
          <span class="text-[12px] text-[var(--color-text-secondary)]">{{
            record.error || '暂时没有推荐内容'
          }}</span>
          <button
            v-if="status === CARD_ERROR"
            type="button"
            class="rounded-full px-2.5 py-1 text-[11px] font-semibold text-[var(--color-primary-text)]"
            style="background: color-mix(in srgb, var(--color-primary) 12%, transparent)"
            @click="cardsStore.refreshCard(cardKey)"
          >
            重试
          </button>
        </div>

        <!-- 分组轮播 -->
        <div
          v-else-if="bodyMode === 'groups'"
          class="carousel-scroll flex h-full min-w-0 snap-x gap-3 overflow-x-auto overflow-y-hidden"
        >
          <div
            v-for="(group, index) in groups"
            :key="`${group.id}-${index}`"
            class="h-full flex-none snap-start"
            :style="{ width: `${carouselItemWidth}px` }"
          >
            <RecommendationGroupCard
              :group="group"
              :card-key="cardKey"
              :index="index"
              :songs="songs"
              :promote-more="singleGroup && index === 0"
            />
          </div>
        </div>

        <!-- VIP 专属推荐：封面卡片轮播 -->
        <div
          v-else-if="bodyMode === 'vip'"
          class="carousel-scroll flex h-full min-w-0 snap-x gap-3 overflow-x-auto overflow-y-hidden"
        >
          <div
            v-for="song in songs"
            :key="String(song.id)"
            class="h-full flex-none snap-start"
            :style="{ width: `${vipPreviewWidth}px` }"
          >
            <RecommendationVipSong
              :song="song"
              :context-songs="songs"
              :queue-options="queueOptions"
              :sleeve-height="vipSleeveHeight"
            />
          </div>
        </div>

        <!-- 小众宝藏：图文详情轮播 -->
        <div
          v-else-if="bodyMode === 'feature'"
          class="carousel-scroll flex h-full min-w-0 snap-x gap-3 overflow-x-auto overflow-y-hidden"
        >
          <div
            v-for="song in songs"
            :key="String(song.id)"
            class="h-full flex-none snap-start"
            :style="{ width: `${carouselItemWidth}px` }"
          >
            <RecommendationFeatureSong
              :song="song"
              :context-songs="songs"
              :queue-options="queueOptions"
            />
          </div>
        </div>

        <!-- 默认歌曲预览：最多 6 首，宽屏两列 -->
        <div
          v-else
          class="grid min-w-0 gap-x-3"
          :style="{ gridTemplateColumns: `repeat(${songColumns}, minmax(0, 1fr))` }"
        >
          <div
            v-for="(song, index) in visibleSongs"
            :key="String(song.id)"
            class="h-[84px] min-w-0"
          >
            <RecommendationSongRow
              :song="song"
              :context-songs="songs"
              :queue-options="queueOptions"
              :open-on-click="cardKey === '3107'"
              :custom-playback="cardKey === '3107'"
              :on-open="openDetail"
              :on-custom-play="() => playConceptPreview(index)"
            />
          </div>
        </div>
      </div>
    </div>

    <!-- 推荐偏好（风格推荐筛选） -->
    <Dialog v-model:open="showStylePicker" title="推荐偏好" :showClose="true">
      <div class="flex max-h-[60vh] flex-col gap-3 overflow-y-auto pr-1">
        <div v-for="group in record.styleGroups" :key="group.name" class="flex flex-col gap-2">
          <span class="text-[12px] font-semibold text-[var(--color-text-secondary)]">{{
            group.name
          }}</span>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="tag in group.child"
              :key="tag.id"
              type="button"
              class="rounded-[var(--radius-control)] border px-2.5 py-1 text-[12px] font-semibold transition-colors"
              :class="
                record.selectedTags.includes(tag.id)
                  ? 'border-transparent bg-[var(--control-active-bg)] text-[var(--color-primary-text)]'
                  : 'border-[var(--content-panel-border)] bg-[var(--control-muted-bg)] text-[var(--color-text-secondary)]'
              "
              :aria-pressed="record.selectedTags.includes(tag.id)"
              @click="styleToggle(tag.id)"
            >
              {{ tag.name }}
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  </section>
</template>

<style scoped>
.recommendation-panel {
  border-radius: var(--radius-popover);
  background: color-mix(in srgb, var(--color-text-main) 4%, transparent);
}

.carousel-scroll {
  scrollbar-width: none;
}

.carousel-scroll::-webkit-scrollbar {
  display: none;
}

.carousel-scroll {
  scroll-snap-type: x proximity;
}
</style>
