<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import ContextMenuPanel from '@/components/music/ContextMenuPanel.vue';
import type { Song } from '@/models/song';
import { useContentBlacklistStore } from '@/stores/contentBlacklist';
import { PERSONAL_FM_QUEUE_ID, usePlaylistStore } from '@/stores/playlist';
import { resolveSongQueueKey } from '@/stores/playlist/helpers';
import { updatePersonalFmGarbage } from '@/stores/playlist/personalFmProfile';
import { useToastStore } from '@/stores/toast';
import { useUserStore } from '@/stores/user';
import { isSongHashId } from '@/utils/share';
import { captureUserSession } from '@/utils/userSession';

defineOptions({ name: 'PersonalFmContextMenu' });

/**
 * 私人 FM「红心 Radio」右键菜单（不喜欢按钮 + 唱片共用）：
 * - 按钮右键：标记不喜欢、加入黑名单；
 * - 唱片右键：额外提供查看详情、评论；
 * - 「标记不喜欢」走 FM 口味反馈（不写入账号黑名单）；「加入黑名单」只写入账号黑名单（不切歌）。
 */
const emit = defineEmits<{ (event: 'dislike-current'): void }>();

const router = useRouter();
const userStore = useUserStore();
const playlistStore = usePlaylistStore();
const blacklistStore = useContentBlacklistStore();
const toastStore = useToastStore();

const open = ref(false);
const x = ref(0);
const y = ref(0);
const source = ref<'button' | 'disc'>('button');
const track = ref<Song | null>(null);
const isCurrentTrack = ref(true);
const blacklistPending = ref(false);

const targetHash = computed(() => {
  const hash = String(track.value?.hash ?? '')
    .trim()
    .toLowerCase();
  return isSongHashId(hash) ? hash : '';
});

const targetDetailId = computed(() => {
  const song = track.value;
  if (!song) return '';
  const mixSongId =
    song.mixSongId === undefined || song.mixSongId === null ? '' : String(song.mixSongId).trim();
  if (mixSongId && mixSongId !== '0') return mixSongId;
  return String(song.id ?? '').trim();
});

const canBlacklist = computed(
  () => userStore.isLoggedIn && Boolean(targetHash.value) && !blacklistPending.value,
);
const canOpenDetail = computed(() => Boolean(targetDetailId.value));

const close = () => {
  open.value = false;
};

const openMenu = (
  mode: 'button' | 'disc',
  target: Song | null,
  isCurrent: boolean,
  event: MouseEvent,
) => {
  if (!userStore.isLoggedIn || !target) return;
  event.preventDefault();
  source.value = mode;
  track.value = target;
  isCurrentTrack.value = isCurrent;
  x.value = event.clientX;
  y.value = event.clientY;
  open.value = true;
  if (targetHash.value && blacklistStore.status('song', targetHash.value) === 'unknown') {
    void blacklistStore.ensureFullyLoaded('song');
  }
};

const openButtonMenu = (target: Song | null, event: MouseEvent) => {
  openMenu('button', target, true, event);
};

const openDiscMenu = (target: Song, isCurrent: boolean, event: MouseEvent) => {
  openMenu('disc', target, isCurrent, event);
};

/** 非当前侧边唱片：只记入本地 FM 垃圾桶并从待播预览/非当前队列位移除，不打断当前播放会话。 */
const markSideTrackDisliked = (target: Song) => {
  void updatePersonalFmGarbage(target, false);
  const key = resolveSongQueueKey(target);
  playlistStore.personalFmBuffer = playlistStore.personalFmBuffer.filter(
    (song) => resolveSongQueueKey(song) !== key,
  );
  const queue = playlistStore.getQueueById(PERSONAL_FM_QUEUE_ID);
  if (queue) {
    const currentId = String(queue.currentTrackId ?? '');
    const nextSongs = queue.songs.filter(
      (song) => resolveSongQueueKey(song) !== key || String(song.id) === currentId,
    );
    if (nextSongs.length !== queue.songs.length) {
      queue.songs = nextSongs;
      queue.songCount = nextSongs.length;
    }
  }
  toastStore.actionCompleted('已标记不喜欢');
};

const handleDislike = () => {
  const target = track.value;
  const applyToCurrent = source.value === 'button' || isCurrentTrack.value;
  close();
  if (!target || !userStore.isLoggedIn) return;
  if (applyToCurrent) {
    emit('dislike-current');
    return;
  }
  markSideTrackDisliked(target);
};

const getSongName = (song: Song) => {
  const artist = String(song.artist ?? '').trim();
  const title = String(song.name ?? song.title ?? '').trim();
  return [artist, title].filter(Boolean).join(' - ');
};

const handleAddBlacklist = async () => {
  const target = track.value;
  const hash = targetHash.value;
  close();
  if (!userStore.isLoggedIn) {
    toastStore.loginRequired('加入黑名单');
    return;
  }
  if (!target || !hash || blacklistPending.value) return;
  const isSessionCurrent = captureUserSession(userStore);
  blacklistPending.value = true;
  try {
    if (blacklistStore.status('song', hash) === 'unknown') {
      const loaded = await blacklistStore.ensureFullyLoaded('song');
      if (!isSessionCurrent()) return;
      if (!loaded) {
        toastStore.warning(blacklistStore.song.error || '黑名单列表加载失败，请稍后重试');
        return;
      }
    }
    if (blacklistStore.status('song', hash) === 'present') {
      toastStore.info('该歌曲已在黑名单中');
      return;
    }
    const success = await blacklistStore.addSong({
      hash,
      mixSongId: target.mixSongId || undefined,
      name: getSongName(target),
    });
    if (!isSessionCurrent()) return;
    if (success) toastStore.actionCompleted('已加入黑名单');
    else toastStore.warning(blacklistStore.song.error || '加入黑名单失败，请稍后重试');
  } finally {
    blacklistPending.value = false;
  }
};

const pushSongDetail = (mainTab: 'detail' | 'comment') => {
  const song = track.value;
  const id = targetDetailId.value;
  close();
  if (!song || !id) {
    toastStore.unavailable('歌曲详情');
    return;
  }
  const mixSongId =
    song.mixSongId !== undefined && song.mixSongId !== null && String(song.mixSongId) !== ''
      ? String(song.mixSongId)
      : id;
  void router.push({
    name: 'song-detail',
    params: { id },
    query: {
      mainTab,
      type: 'music',
      title: song.name || song.title || '',
      artist: song.artist || '',
      artistId: song.artists?.[0]?.id !== undefined ? String(song.artists[0].id) : '',
      album: song.album ?? song.albumName ?? '',
      cover: song.coverUrl ?? '',
      albumId: song.albumId !== undefined && song.albumId !== null ? String(song.albumId) : '',
      hash: song.hash ?? '',
      mixSongId,
    },
  });
};

const handleOpenDetail = () => pushSongDetail('detail');
const handleOpenComment = () => pushSongDetail('comment');

defineExpose({ openButtonMenu, openDiscMenu });
</script>

<template>
  <ContextMenuPanel :open="open" :x="x" :y="y" :fallback-width="160" @close="close">
    <button
      type="button"
      class="song-context-item"
      role="menuitem"
      data-action="dislike"
      @click="handleDislike"
    >
      标记不喜欢
    </button>
    <button
      type="button"
      class="song-context-item"
      role="menuitem"
      data-action="blacklist"
      :disabled="!canBlacklist"
      @click="handleAddBlacklist"
    >
      加入黑名单
    </button>
    <template v-if="source === 'disc'">
      <div class="song-context-separator"></div>
      <button
        type="button"
        class="song-context-item"
        role="menuitem"
        data-action="detail"
        :disabled="!canOpenDetail"
        @click="handleOpenDetail"
      >
        查看详情
      </button>
      <button
        type="button"
        class="song-context-item"
        role="menuitem"
        data-action="comment"
        :disabled="!canOpenDetail"
        @click="handleOpenComment"
      >
        评论
      </button>
    </template>
  </ContextMenuPanel>
</template>
