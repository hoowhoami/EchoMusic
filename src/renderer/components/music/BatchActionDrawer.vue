<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useVModel } from '@vueuse/core';
import Drawer from '@/components/ui/Drawer.vue';
import DrawerHeader from '@/components/ui/DrawerHeader.vue';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import Checkbox from '@/components/ui/Checkbox.vue';
import { usePlaylistStore } from '@/stores/playlist';
import type { Song } from '@/models/song';
import { usePlayerStore } from '@/stores/player';
import { useUserStore } from '@/stores/user';
import SongCard from '@/components/music/SongCard.vue';
import AddToPlaylistDialog from '@/components/music/AddToPlaylistDialog.vue';
import { isPlayableSong } from '@/utils/song';
import { replaceQueueAndPlay } from '@/utils/playback';
import { useToastStore } from '@/stores/toast';
import { iconPlay, iconPlus, iconTrash, iconList } from '@/icons';
import { isTransientPlaybackQueue, MANUAL_PLAYBACK_QUEUE_ID } from '@/stores/playlist';
import { useVirtualList } from '@/composables/useVirtualList';

interface Props {
  open?: boolean;
  songs: Song[];
  sourceId?: string | number;
  itemKeyField?: string;
  /** 自定义批量删除回调。传入后优先使用，代替原有的歌单删除逻辑。 */
  onBatchRemove?: (
    songs: Song[],
    onProgress?: (done: number, total: number) => void,
  ) => void | Promise<void>;
  /** 删除操作的上下文，用于显示正确的确认对话框文案 */
  removeContext?: 'playlist' | 'history' | 'cloud' | 'favorites';
  /** 覆盖删除确认说明（播放历史删除失败后展示错误并允许重试） */
  removeDialogDescriptionOverride?: string;
  /** 判断单首歌曲移除时是否会同步云端（决定播放历史确认文案） */
  cloudSyncEligible?: (song: Song) => boolean;
}

const props = withDefaults(defineProps<Props>(), {
  open: false,
  sourceId: '',
  itemKeyField: 'id',
  removeContext: 'playlist',
});

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
}>();

const open = useVModel(props, 'open', emit, { defaultValue: false });
const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const userStore = useUserStore();
const toastStore = useToastStore();

const selectedKeys = ref<Set<string>>(new Set());
const showPlaylistDialog = ref(false);
const isPlaylistLoading = ref(false);

// 删除二次确认
const showRemoveConfirm = ref(false);

// 批量操作进度状态（删除 / 添加到歌单）
type BatchOpType = 'remove' | 'addPlaylist' | null;
const batchOp = ref<BatchOpType>(null);
const batchProgress = ref({ done: 0, total: 0 });
const isBatchBusy = computed(() => batchOp.value !== null);

const getSongSelectionKey = (song: Song, index: number): string => {
  const value = (song as unknown as Record<string, unknown>)[props.itemKeyField];
  if (value !== undefined && value !== null && String(value) !== '') {
    return `${props.itemKeyField}:${String(value)}`;
  }
  return `index:${index}`;
};

const songSelectionKeys = computed(() =>
  props.songs.map((song, index) => getSongSelectionKey(song, index)),
);

const selectedSongs = computed(() =>
  props.songs.filter((song, index) => selectedKeys.value.has(getSongSelectionKey(song, index))),
);

const isAllSelected = computed(
  () =>
    songSelectionKeys.value.length > 0 &&
    songSelectionKeys.value.every((key) => selectedKeys.value.has(key)),
);

const isIndeterminate = computed(() => selectedSongs.value.length > 0 && !isAllSelected.value);

type CheckboxState = boolean | 'indeterminate';

const selectAllState = computed<CheckboxState>(() => {
  if (isAllSelected.value) return true;
  if (isIndeterminate.value) return 'indeterminate';
  return false;
});

const toggleSelectAll = () => {
  if (isBatchBusy.value) return;
  if (isAllSelected.value) {
    selectedKeys.value = new Set();
    return;
  }
  selectedKeys.value = new Set(songSelectionKeys.value);
};

const toggleSong = (song: Song, index: number) => {
  if (isBatchBusy.value) return;
  const key = getSongSelectionKey(song, index);
  const next = new Set(selectedKeys.value);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  selectedKeys.value = next;
};

const setSongChecked = (song: Song, index: number, value: CheckboxState) => {
  if (isBatchBusy.value) return;
  const key = getSongSelectionKey(song, index);
  const next = new Set(selectedKeys.value);
  if (value === true) {
    next.add(key);
  } else {
    next.delete(key);
  }
  selectedKeys.value = next;
};

const clearSelection = () => {
  selectedKeys.value = new Set();
};

watch(
  () => open.value,
  async (value) => {
    if (!value) {
      clearSelection();
      showRemoveConfirm.value = false;
    } else {
      // 抽屉打开时刷新虚拟列表，确保正确计算可见范围
      await nextTick();
      refresh?.(true);
    }
  },
);

watch(
  () => props.songs,
  () => {
    clearSelection();
  },
);

const itemHeight = 64;
const scrollContainerRef = ref<HTMLElement | null>(null);
const scrollbarRef = ref<InstanceType<typeof Scrollbar> | null>(null);

// 当 Scrollbar 挂载后，获取其内部的滚动 DOM 元素
const onScrollbarMounted = () => {
  scrollContainerRef.value = scrollbarRef.value?.wrapRef ?? null;
};

const {
  containerRef,
  visibleStart,
  visibleEnd,
  totalSize: totalHeight,
  offset: visibleOffset,
  refresh,
} = useVirtualList({
  itemCount: computed(() => props.songs.length),
  itemSize: itemHeight,
  overscan: 8,
  scrollContainer: scrollContainerRef,
  active: computed(() => open.value),
  cacheOffsets: false,
});

const list = computed(() => {
  const start = visibleStart.value;
  const end = visibleEnd.value;
  if (start >= end) return [] as Array<{ data: Song; index: number }>;
  return props.songs.slice(start, end).map((data, index) => ({
    data,
    index: start + index,
  }));
});

const wrapperStyle = computed(() => ({
  height: `${totalHeight.value}px`,
  position: 'relative' as const,
}));

const visibleBlockStyle = computed(() => ({
  transform: `translateY(${visibleOffset.value}px)`,
}));

const createdPlaylists = computed(() => playlistStore.getCreatedPlaylists(userStore.info?.userid));

const addToPlaybackQueues = computed(() =>
  playlistStore.playbackQueueList.filter(
    (queue) => !isTransientPlaybackQueue(queue.id) && (queue.songCount ?? queue.songs.length) > 0,
  ),
);

/** 列表本身为空时，三个批量按钮一律不可用（与列表空态保持一致） */
const hasSongs = computed(() => props.songs.length > 0);
const canPlaySelected = computed(
  () => hasSongs.value && selectedSongs.value.some((song) => isPlayableSong(song)),
);
const canAddSelected = computed(
  () => hasSongs.value && userStore.isLoggedIn && selectedSongs.value.length > 0,
);
/** 歌单专用删除：需要 sourceId + 登录 + 是自己创建的歌单 */
const canRemoveFromPlaylist = computed(
  () =>
    Boolean(props.sourceId) &&
    userStore.isLoggedIn &&
    selectedSongs.value.length > 0 &&
    playlistStore.isOwnedPlaylist(props.sourceId, userStore.info?.userid),
);

/** 通用批量删除：有自定义回调时直接可用，否则回退到歌单删除逻辑 */
const canBatchRemove = computed(() => {
  if (!hasSongs.value || selectedSongs.value.length === 0) return false;
  if (props.onBatchRemove) return true;
  return canRemoveFromPlaylist.value;
});

const removeDialogTitle = computed(() => {
  if (props.removeContext === 'history') return '从播放历史移除';
  if (props.removeContext === 'cloud') return '删除云盘歌曲';
  if (props.removeContext === 'favorites') return '取消收藏';
  return '从歌单移除';
});

const removeDialogDescription = computed(() => {
  if (props.removeDialogDescriptionOverride) return props.removeDialogDescriptionOverride;
  if (props.removeContext === 'history') {
    const count = selectedSongs.value.length;
    const syncCloud = props.cloudSyncEligible
      ? selectedSongs.value.some((song) => props.cloudSyncEligible?.(song))
      : true;
    return syncCloud
      ? `确认从本机及当前账号的云端历史移除选中的 ${count} 首歌曲？云端记录也会从其他设备移除，此操作无法撤销。`
      : `确认从本机播放历史移除选中的 ${count} 首歌曲？此操作无法撤销。`;
  }
  if (props.removeContext === 'cloud') {
    return `确认从云盘删除选中的 ${selectedSongs.value.length} 首歌曲？此操作无法撤销。`;
  }
  if (props.removeContext === 'favorites') {
    return `确认取消收藏选中的 ${selectedSongs.value.length} 首歌曲？取消后将从「我最喜爱」中移除。`;
  }
  return `确认从当前歌单移除选中的 ${selectedSongs.value.length} 首歌曲？此操作无法撤销。`;
});

const removeConfirmText = computed(() => {
  if (props.removeContext === 'cloud') return '确认删除';
  if (props.removeContext === 'favorites') return '取消收藏';
  return '确认移除';
});

/** 确认弹窗的否定按钮：我最喜爱页与侧边栏一致用「暂时保留」 */
const removeCancelText = computed(() =>
  props.removeContext === 'favorites' ? '暂时保留' : '取消',
);

/** 底部危险按钮文案：我最喜爱页是「取消收藏」 */
const removeActionText = computed(() =>
  props.removeContext === 'favorites' ? '取消收藏' : '删除',
);
const removeBusyText = computed(() =>
  props.removeContext === 'favorites' ? '取消收藏中' : '删除中',
);

const handlePlaySelected = async () => {
  if (!canPlaySelected.value) return;
  try {
    const played = await replaceQueueAndPlay(playlistStore, playerStore, selectedSongs.value);
    if (played) {
      open.value = false;
    } else {
      toastStore.unavailable('当前歌曲');
    }
  } catch {
    toastStore.actionFailed('播放');
  }
};

const handleAddToPlaylist = async () => {
  if (!canAddSelected.value) return;
  if (isBatchBusy.value) return;
  showPlaylistDialog.value = true;
  if (playlistStore.userPlaylists.length === 0) {
    isPlaylistLoading.value = true;
    try {
      await playlistStore.fetchUserPlaylists();
    } catch {
      toastStore.loadFailed('歌单');
    }
    isPlaylistLoading.value = false;
  }
};

const handleAddToQueue = (queueId?: string) => {
  if (selectedSongs.value.length === 0) return;
  const options = queueId ? { queueId } : {};
  const addedCount = playlistStore.appendToPlaybackQueue?.(selectedSongs.value, options) ?? 0;
  if (addedCount > 0) {
    toastStore.actionCompleted(
      queueId === MANUAL_PLAYBACK_QUEUE_ID
        ? `已添加 ${addedCount} 首到我的队列`
        : `已添加 ${addedCount} 首到队列`,
    );
  } else {
    toastStore.actionCompleted(
      queueId === MANUAL_PLAYBACK_QUEUE_ID ? '所选歌曲已在我的队列中' : '所选歌曲已在队列中',
    );
  }
  showPlaylistDialog.value = false;
  open.value = false;
};

const handleSelectPlaylist = async (listId: string | number) => {
  if (isBatchBusy.value) return;
  const total = selectedSongs.value.length;
  if (total === 0) return;

  // 反转顺序：歌单默认按加入时间倒序展示，反向提交可让界面顺序与用户所见一致
  const songsToAdd = [...selectedSongs.value].reverse();
  const targetName =
    createdPlaylists.value.find((p) => String(p.listid ?? p.id) === String(listId))?.name ?? '歌单';

  showPlaylistDialog.value = false;
  batchOp.value = 'addPlaylist';
  batchProgress.value = { done: 0, total };

  try {
    const { successCount, failedCount } = await playlistStore.addSongsToPlaylist(
      listId,
      songsToAdd,
      (done, tot) => {
        batchProgress.value = { done, total: tot };
      },
      { checkDuplicates: true },
    );
    if (successCount > 0 && failedCount === 0) {
      toastStore.actionCompleted(`已添加 ${successCount} 首到『${targetName}』`);
      open.value = false;
    } else if (successCount > 0 && failedCount > 0) {
      toastStore.warning(`已添加 ${successCount} 首到『${targetName}』，${failedCount} 首失败`);
    } else if (failedCount === 0) {
      toastStore.actionCompleted('所选歌曲已在目标歌单中');
      open.value = false;
    } else {
      toastStore.actionFailed('添加到歌单');
    }
  } catch {
    toastStore.actionFailed('添加到歌单');
  } finally {
    batchOp.value = null;
    batchProgress.value = { done: 0, total: 0 };
  }
};

const handleRemoveFromPlaylist = () => {
  if (!canBatchRemove.value) return;
  if (isBatchBusy.value) return;
  showRemoveConfirm.value = true;
};

const confirmBatchRemove = async () => {
  if (props.onBatchRemove) {
    await confirmCustomBatchRemove();
    return;
  }
  await confirmRemoveFromPlaylist();
};

const confirmCustomBatchRemove = async () => {
  const total = selectedSongs.value.length;
  if (total === 0) return;

  // 播放历史删除失败后保留确认弹窗展示错误，用户可直接再次确认重试剩余批次
  const keepDialogOnError = props.removeContext === 'history';
  if (!keepDialogOnError) showRemoveConfirm.value = false;
  batchOp.value = 'remove';
  batchProgress.value = { done: 0, total };

  try {
    await props.onBatchRemove?.([...selectedSongs.value], (done, tot) => {
      batchProgress.value = { done, total: tot };
    });
    if (batchProgress.value.done < batchProgress.value.total) {
      batchProgress.value = { done: total, total };
    }
    showRemoveConfirm.value = false;
    open.value = false;
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '批量删除失败';
    toastStore.warning(message);
    if (!keepDialogOnError) showRemoveConfirm.value = false;
  } finally {
    batchOp.value = null;
    batchProgress.value = { done: 0, total: 0 };
  }
};

const confirmRemoveFromPlaylist = async () => {
  if (!canRemoveFromPlaylist.value) return;
  const total = selectedSongs.value.length;
  if (total === 0) return;

  showRemoveConfirm.value = false;
  batchOp.value = 'remove';
  batchProgress.value = { done: 0, total };

  const songsToRemove = [...selectedSongs.value];

  try {
    const { successCount, failedCount } = await playlistStore.removeSongsFromPlaylist(
      String(props.sourceId),
      songsToRemove,
      (done, tot) => {
        batchProgress.value = { done, total: tot };
      },
    );
    if (successCount > 0 && failedCount === 0) {
      playlistStore.forgetPlaylistSongs(String(props.sourceId), songsToRemove);
      toastStore.actionCompleted(`已从歌单移除 ${successCount} 首`);
      open.value = false;
    } else if (successCount > 0 && failedCount > 0) {
      toastStore.warning(`已移除 ${successCount} 首，${failedCount} 首失败`);
    } else {
      toastStore.actionFailed('从歌单移除');
    }
  } catch {
    toastStore.actionFailed('从歌单移除');
  } finally {
    batchOp.value = null;
    batchProgress.value = { done: 0, total: 0 };
  }
};
</script>

<template>
  <Drawer
    v-model:open="open"
    side="right"
    title="批量操作"
    overlayClass="batch-drawer-overlay"
    panelClass="batch-drawer"
  >
    <DrawerHeader class="batch-header" :close-disabled="isBatchBusy" @close="open = false">
      <template #leading
        ><span class="batch-heading-icon"><Icon :icon="iconList" width="22" height="22" /></span
      ></template>
      <template #title><h2 class="batch-title">批量操作</h2></template>
    </DrawerHeader>

    <div class="batch-selection">
      <label class="batch-select">
        <Checkbox
          :model-value="selectAllState"
          :disabled="isBatchBusy || songs.length === 0"
          aria-label="全选歌曲"
          @update:model-value="toggleSelectAll"
        />
        <span class="batch-count" aria-live="polite">
          {{ selectedSongs.length }}/{{ songs.length }}
        </span>
      </label>
    </div>

    <div class="batch-list">
      <Scrollbar
        ref="scrollbarRef"
        class="flex-1 min-h-0"
        :scrollbar-inset="4"
        @vue:mounted="onScrollbarMounted"
      >
        <div v-if="props.songs?.length === 0" class="batch-empty">暂无歌曲</div>
        <div v-else ref="containerRef" class="batch-list-inner">
          <div :style="wrapperStyle" class="batch-list-wrapper">
            <div :style="visibleBlockStyle">
              <div
                v-for="entry in list"
                :key="getSongSelectionKey(entry.data, entry.index)"
                class="batch-row"
                :class="{
                  'is-selected': selectedKeys.has(getSongSelectionKey(entry.data, entry.index)),
                }"
                :style="{ height: `${itemHeight}px` }"
                @click="toggleSong(entry.data, entry.index)"
              >
                <div class="batch-leading" @click.stop>
                  <Checkbox
                    :disabled="isBatchBusy"
                    :aria-label="`选择歌曲：${entry.data.title || '未命名歌曲'}`"
                    :model-value="selectedKeys.has(getSongSelectionKey(entry.data, entry.index))"
                    @update:model-value="setSongChecked(entry.data, entry.index, $event)"
                  />
                </div>
                <div class="batch-card" :style="{ opacity: isPlayableSong(entry.data) ? 1 : 0.45 }">
                  <SongCard
                    :song="entry.data"
                    :showCover="true"
                    :showAlbum="false"
                    :showDuration="false"
                    :active="false"
                    :showMore="false"
                    :disableLinks="true"
                    variant="list"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </Scrollbar>
    </div>
    <div class="batch-footer">
      <div class="batch-actions">
        <Button
          type="button"
          class="batch-action primary"
          variant="soft-primary"
          size="default"
          :disabled="!canPlaySelected || isBatchBusy"
          @click="handlePlaySelected"
        >
          <Icon :icon="iconPlay" width="16" height="16" />
          播放
        </Button>
        <Button
          type="button"
          class="batch-action"
          variant="soft-secondary"
          size="default"
          :disabled="!canAddSelected || isBatchBusy"
          :loading="batchOp === 'addPlaylist'"
          @click="handleAddToPlaylist"
        >
          <Icon v-if="batchOp !== 'addPlaylist'" :icon="iconPlus" width="16" height="16" />
          <template v-if="batchOp === 'addPlaylist'">
            添加中 {{ batchProgress.done }}/{{ batchProgress.total }}
          </template>
          <template v-else>添加到</template>
        </Button>
        <Button
          type="button"
          class="batch-action danger"
          variant="danger"
          size="default"
          :disabled="!canBatchRemove || isBatchBusy"
          :loading="batchOp === 'remove'"
          @click="handleRemoveFromPlaylist"
        >
          <Icon v-if="batchOp !== 'remove'" :icon="iconTrash" width="16" height="16" />
          <template v-if="batchOp === 'remove'">
            {{ removeBusyText }} {{ batchProgress.done }}/{{ batchProgress.total }}
          </template>
          <template v-else>{{ removeActionText }}</template>
        </Button>
      </div>
    </div>
  </Drawer>

  <AddToPlaylistDialog
    v-model:open="showPlaylistDialog"
    :playbackQueues="addToPlaybackQueues"
    :playlists="createdPlaylists"
    :songs="selectedSongs"
    reversePlaylistSongs
    :loading="isPlaylistLoading"
    :disabled="isBatchBusy"
    @update:busy="batchOp = $event ? 'addPlaylist' : null"
    @added="open = false"
    @selectQueue="handleAddToQueue"
    :addPlaylist="handleSelectPlaylist"
  />

  <Dialog
    v-model:open="showRemoveConfirm"
    :title="removeDialogTitle"
    :description="removeDialogDescription"
    :closeOnEscape="batchOp !== 'remove'"
    :closeOnInteractOutside="batchOp !== 'remove'"
    contentClass="max-w-[420px]"
  >
    <template #footer>
      <Button
        variant="danger"
        size="default"
        :loading="batchOp === 'remove'"
        :disabled="batchOp === 'remove'"
        @click="confirmBatchRemove"
      >
        {{ removeConfirmText }}
      </Button>
      <Button
        variant="outline"
        size="default"
        :disabled="batchOp === 'remove'"
        @click="showRemoveConfirm = false"
      >
        {{ removeCancelText }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
@reference "@/style.css";

:global(.batch-drawer-overlay) {
  background: var(--surface-scrim-bg);
}

:global(.drawer-panel.batch-drawer) {
  padding: 0;
  box-shadow: var(--shadow-dialog);
  width: min(420px, calc(100vw - 24px));
  top: var(--drawer-safe-top);
  right: 12px;
  bottom: var(--drawer-safe-bottom);
  border-radius: var(--radius-popover);
  overflow: hidden;
}

.batch-header {
  user-select: none;
  -webkit-user-select: none;
}

.batch-heading-icon {
  width: 42px;
  height: 42px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-card);
  background: color-mix(in srgb, var(--color-primary) 10%, transparent);
  color: var(--color-primary-text);
}
.batch-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--color-text-main);
}

.batch-footer {
  flex-shrink: 0;
  padding: 16px 20px;
  border-top: 1px solid var(--border-subtle);
  background: transparent;
}
.batch-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.batch-action {
  display: inline-flex;
  flex-shrink: 0;
  white-space: nowrap;
  align-items: center;
  gap: 8px;
  border-radius: var(--radius-control);
  font-size: 12px;
  font-weight: 600;
  transition:
    transform 0.2s ease,
    background-color 0.2s ease,
    color 0.2s ease;
}

.batch-action.danger {
  margin-left: auto;
}

.batch-action:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  transform: none;
}

.batch-selection {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 0 20px 10px;
  padding: 10px 8px 12px;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 12px;
  color: var(--color-text-secondary);
  user-select: none;
  -webkit-user-select: none;
}

.batch-select {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  cursor: pointer;
  font-weight: 600;
  color: var(--color-text-main);
}

.batch-count {
  font-variant-numeric: tabular-nums;
}

.batch-list {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 0 0 8px 20px;
  user-select: none;
  -webkit-user-select: none;
}

.batch-list-inner {
  padding-right: 20px;
}

.batch-list-wrapper {
  position: relative;
  width: 100%;
}

.batch-empty {
  padding: 64px 20px;
  text-align: center;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-secondary);
}

.batch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 8px;
  border-radius: var(--radius-item);
  transition: background-color 0.15s ease;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  contain: layout style paint;
}

.batch-row.is-selected {
  background: var(--row-selected-bg);
}

.batch-row:not(.is-selected):hover {
  background: var(--row-hover-bg);
}

.batch-leading {
  width: 18px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.batch-card {
  min-width: 0;
  flex: 1;
  user-select: none;
  -webkit-user-select: none;
}

.batch-card :deep(.song-card),
.batch-card :deep(.song-content),
.batch-card :deep(.song-title),
.batch-card :deep(.song-subline),
.batch-card :deep(img) {
  user-select: none;
  -webkit-user-select: none;
  -webkit-user-drag: none;
}

.batch-card :deep(.song-actions) {
  display: none;
}

.batch-card :deep(.song-card) {
  background: transparent;
  padding: 0;
}
.batch-card :deep(.song-cover-frame) {
  width: 42px;
  height: 42px;
  border-radius: var(--radius-media);
}

@media (max-width: 420px) {
  :global(.drawer-panel.batch-drawer) {
    --drawer-top-gap: 4px;
    --drawer-bottom-gap: 8px;
    right: 8px;
    width: calc(100vw - 16px);
  }
  .batch-footer {
    padding: 12px 14px;
  }
  .batch-action {
  }
}
</style>
