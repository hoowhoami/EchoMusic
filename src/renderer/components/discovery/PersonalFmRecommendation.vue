<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { Icon } from '@iconify/vue';
import { watchUserSession } from '@/utils/watchUserSession';
import { captureUserSession } from '@/utils/userSession';
import {
  PERSONAL_FM_QUEUE_ID,
  getPersonalFmModePresentation,
  getPersonalFmSongPoolPresentation,
  resolveSongQueueKey,
  usePlaylistStore,
  type PersonalFmMode,
  type PersonalFmSongPoolId,
} from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useUserStore } from '@/stores/user';
import Button from '@/components/ui/Button.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import Cover from '@/components/ui/Cover.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import { iconChevronRight, iconHeartOff, iconPause, iconPlay } from '@/icons';
import type { Song } from '@/models/song';

// 复用 PersonalFm.vue 的私人 FM 主视觉与播放逻辑（对齐 Next PersonalFmRecommendation / PersonalFmHero）。
interface PersonalFmDisc {
  key: string;
  current: boolean;
  track: Song | null;
}

interface PersonalFmDiscPosition {
  layoutX: number;
  presentedX: number;
}

const router = useRouter();
const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const userStore = useUserStore();

const root = ref<HTMLElement | null>(null);
const personalFmLoading = ref(false);
const personalFmPreloading = ref(false);
const personalFmVinylsRef = ref<HTMLElement | null>(null);
const personalFmDiscRowRef = ref<HTMLElement | null>(null);
const personalFmVisibleSideCount = ref(3);
const errorMessage = ref('');
let personalFmVinylsObserver: ResizeObserver | null = null;
let personalFmPreviewPromise: Promise<Song | null> | null = null;
let disposed = false;
let active = true;
let generation = 0;
const personalFmDiscAnimations = new Map<string, Animation>();
let personalFmDiscPositions: Map<string, PersonalFmDiscPosition> | null = null;

const captureScope = () => {
  const token = generation;
  const isSessionCurrent = captureUserSession(userStore);
  return () => !disposed && active && token === generation && isSessionCurrent();
};
const capturePlaybackScope = (isCurrent: () => boolean) => {
  const sequence = playerStore.playbackRequestSeq;
  const queueId = playlistStore.activeQueueId;
  return (allowFmActivation = false) =>
    isCurrent() &&
    sequence === playerStore.playbackRequestSeq &&
    (playlistStore.activeQueueId === queueId ||
      (allowFmActivation && playlistStore.activeQueueId === PERSONAL_FM_QUEUE_ID));
};
const invalidateOperations = () => {
  generation++;
  personalFmLoading.value = false;
  personalFmPreloading.value = false;
  personalFmPreviewPromise = null;
  errorMessage.value = '';
};

const personalFmModeOptions: Array<{ value: PersonalFmMode; label: string }> = [
  { value: 'normal', label: '红心' },
  { value: 'small', label: '小众' },
  { value: 'peak', label: '速览' },
  { value: 'radio', label: '电台' },
];

const personalFmSongPoolOptions: Array<{ value: PersonalFmSongPoolId; label: string }> = [
  { value: 0, label: '口味' },
  { value: 1, label: '风格' },
  { value: 2, label: '探索' },
];

const selectSongPoolTab = (index: number) => {
  const option = personalFmSongPoolOptions[index];
  if (option) void handleChangePersonalFmSongPool(option.value);
};
const selectFmModeTab = (index: number) => {
  const option = personalFmModeOptions[index];
  if (option) void handleChangePersonalFmMode(option.value);
};

const personalFmQueue = computed(
  () => playlistStore.playbackQueues.find((queue) => queue.id === PERSONAL_FM_QUEUE_ID) ?? null,
);
const isLoggedIn = computed(() => userStore.isLoggedIn);
const personalFmCurrentTrack = computed(() => playlistStore.getPersonalFmPreviewTrack());
const isPersonalFmActive = computed(() => playlistStore.activeQueueId === PERSONAL_FM_QUEUE_ID);
const personalFmQueueCurrentTrackId = computed(() =>
  String(personalFmQueue.value?.currentTrackId ?? ''),
);
const isPersonalFmCurrentTrackActive = computed(() => {
  const queueTrackId = personalFmQueueCurrentTrackId.value;
  if (!queueTrackId) return false;
  return (
    playerStore.currentSourceQueueId === PERSONAL_FM_QUEUE_ID &&
    String(playerStore.currentTrackId ?? '') === queueTrackId
  );
});
const isPersonalFmPlaying = computed(
  () => isPersonalFmCurrentTrackActive.value && playerStore.isPlaying,
);
// 切歌请求一旦被播放器接受就立即展示目标曲目（对齐 next 的 presentation intent），
// 不让卡片等 URL 解析/起播提交后才切换；播放失败时随 lastError 回退到已提交曲目。
const personalFmIntentTrack = computed<Song | null>(() => {
  if (!isPersonalFmActive.value) return null;
  if (playerStore.currentSourceQueueId !== PERSONAL_FM_QUEUE_ID) return null;
  if (playerStore.lastError) return null;
  const targetId = String(playerStore.currentTrackId ?? '');
  if (!targetId || targetId === personalFmQueueCurrentTrackId.value) return null;
  const fromQueue = personalFmQueue.value?.songs.find((song) => String(song.id) === targetId);
  if (fromQueue) return fromQueue;
  const fromBuffer = (playlistStore.personalFmBuffer ?? []).find(
    (song) => String(song.id) === targetId,
  );
  if (fromBuffer) return fromBuffer;
  const preview = personalFmCurrentTrack.value;
  return preview && String(preview.id) === targetId ? preview : null;
});
const personalFmNowPlayingTrack = computed(() => {
  if (personalFmIntentTrack.value) return personalFmIntentTrack.value;
  const queue = personalFmQueue.value;
  const queueCurrentTrackId = personalFmQueueCurrentTrackId.value;
  if (queue && queueCurrentTrackId) {
    return (
      queue.songs.find((song) => String(song.id) === queueCurrentTrackId) ??
      personalFmCurrentTrack.value
    );
  }
  return personalFmCurrentTrack.value;
});
const personalFmCurrentDisc = computed(
  () => personalFmNowPlayingTrack.value ?? personalFmCurrentTrack.value,
);
const isPersonalFmInitialLoading = computed(
  () => (personalFmLoading.value || personalFmPreloading.value) && !personalFmCurrentDisc.value,
);
const personalFmSideTracks = computed(() => {
  const current = personalFmCurrentDisc.value;
  const seen = new Set<string>();
  if (current) seen.add(resolveSongQueueKey(current));
  const result: Song[] = [];
  const add = (track: Song | null | undefined) => {
    if (!track || result.length >= 3) return;
    const key = resolveSongQueueKey(track);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(track);
  };
  for (const track of playlistStore.personalFmBuffer ?? []) add(track);
  if (!playlistStore.isPersonalFmSessionResetPending()) {
    const queue = personalFmQueue.value;
    if (queue) {
      for (let index = queue.songs.length - 1; index >= 0; index--) add(queue.songs[index]);
    }
  }
  return result;
});
const personalFmVisibleSideTracks = computed(() =>
  personalFmSideTracks.value.slice(0, personalFmVisibleSideCount.value),
);
const personalFmDiscs = computed<PersonalFmDisc[]>(() => {
  const discs: PersonalFmDisc[] = [];
  const current = personalFmCurrentDisc.value;
  if (current) {
    const currentKey = resolveSongQueueKey(current);
    discs.push({ key: currentKey, current: true, track: current });
    for (const track of personalFmVisibleSideTracks.value) {
      const key = resolveSongQueueKey(track);
      if (key === currentKey || discs.some((disc) => disc.key === key)) continue;
      discs.push({ key, current: false, track });
    }
  } else if (isPersonalFmInitialLoading.value) {
    const skeletonCount = Math.min(2, personalFmVisibleSideCount.value);
    for (let index = 0; index <= skeletonCount; index++) {
      discs.push({ key: `loading-${index}`, current: index === 0, track: null });
    }
  }
  return discs;
});
const personalFmDiscLabel = (disc: PersonalFmDisc) => {
  const track = disc.track;
  if (!track) return '';
  const title = track.title || track.name || '';
  if (disc.current) return `${isPersonalFmPlaying.value ? '暂停' : '播放'} ${title}`;
  return `播放 ${title} · ${track.artist}`;
};
const selectedPersonalFmMode = computed(() => playlistStore.personalFmMode);
const selectedPersonalFmSongPoolId = computed(() => playlistStore.personalFmSongPoolId);
const personalFmPresentation = computed(() =>
  getPersonalFmModePresentation(selectedPersonalFmMode.value),
);
const personalFmSongPoolPresentation = computed(() =>
  getPersonalFmSongPoolPresentation(selectedPersonalFmSongPoolId.value),
);
const personalFmSubtitle = computed(() => {
  const track = personalFmCurrentDisc.value;
  if (track) return `${track.title || track.name || ''} · ${track.artist || ''}`;
  return `${personalFmPresentation.value.subtitle} · ${personalFmSongPoolPresentation.value.label}`;
});
const selectedModeIndex = computed(() =>
  personalFmModeOptions.findIndex((option) => option.value === selectedPersonalFmMode.value),
);
const selectedSongPoolIndex = computed(() =>
  personalFmSongPoolOptions.findIndex(
    (option) => option.value === selectedPersonalFmSongPoolId.value,
  ),
);

// 与 next 的 PersonalFmHero 保持一致：唱片行从海报内 160px 处开始，唱片 176px、间距 28px；
// 卡片宽度不足时海报按 min(248, 100% - 88) 收缩（Next boundedPreview 口径）。
const PERSONAL_FM_DISC_START = 160;
const PERSONAL_FM_DISC_WIDTH = 176;
const PERSONAL_FM_DISC_GAP = 28;
const PERSONAL_FM_DISC_MOTION_MS = 240;
const PERSONAL_FM_DISC_MOTION_EASING = 'cubic-bezier(0.2, 0, 0, 1)';

const updatePersonalFmVisibleSideCount = () => {
  const element = personalFmVinylsRef.value;
  if (!element) {
    personalFmVisibleSideCount.value = 3;
    return;
  }
  const width = Number(element.clientWidth) || 0;
  const count = Math.floor(
    (width - PERSONAL_FM_DISC_START - PERSONAL_FM_DISC_WIDTH) /
      (PERSONAL_FM_DISC_WIDTH + PERSONAL_FM_DISC_GAP),
  );
  personalFmVisibleSideCount.value = Math.max(0, Math.min(3, count));
};

const prefersPersonalFmReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const cancelPersonalFmDiscAnimations = () => {
  for (const animation of personalFmDiscAnimations.values()) animation.cancel();
  personalFmDiscAnimations.clear();
};

const resetPersonalFmDiscMotion = () => {
  cancelPersonalFmDiscAnimations();
  personalFmDiscPositions = null;
};

const capturePersonalFmDiscPositions = (previousDiscs: PersonalFmDisc[]) => {
  const row = personalFmDiscRowRef.value;
  if (!row || !active) return null;
  const rowRect = row.getBoundingClientRect();
  const children = Array.from(row.children) as HTMLElement[];
  if (rowRect.width === 0 || children.length === 0) return null;
  const positions = new Map<string, PersonalFmDiscPosition>();
  for (let index = 0; index < previousDiscs.length; index++) {
    const element = children[index];
    if (!element) continue;
    positions.set(previousDiscs[index].key, {
      layoutX: element.offsetLeft,
      presentedX: element.getBoundingClientRect().left - rowRect.left,
    });
  }
  return positions.size > 0 ? positions : null;
};

const applyPersonalFmDiscMotion = (
  discs: PersonalFmDisc[],
  positions: Map<string, PersonalFmDiscPosition>,
) => {
  const row = personalFmDiscRowRef.value;
  if (!row) return;
  const keys = new Set(discs.map((disc) => disc.key));
  for (const [key, animation] of personalFmDiscAnimations) {
    if (keys.has(key)) continue;
    animation.cancel();
    personalFmDiscAnimations.delete(key);
  }
  const motionAllowed =
    active &&
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    document.visibilityState !== 'hidden' &&
    !prefersPersonalFmReducedMotion();
  const children = Array.from(row.children) as HTMLElement[];
  for (let index = 0; index < discs.length; index++) {
    const disc = discs[index];
    const element = children[index];
    const previous = positions.get(disc.key);
    if (!element || !previous) continue;
    const layoutX = element.offsetLeft;
    if (Math.abs(previous.layoutX - layoutX) < 0.5) continue;
    const existing = personalFmDiscAnimations.get(disc.key);
    if (existing) {
      existing.cancel();
      personalFmDiscAnimations.delete(disc.key);
    }
    if (!motionAllowed) continue;
    const fromX = previous.presentedX - layoutX;
    if (Math.abs(fromX) < 0.5) continue;
    const animation = element.animate(
      [{ transform: `translateX(${fromX}px)` }, { transform: 'translateX(0)' }],
      { duration: PERSONAL_FM_DISC_MOTION_MS, easing: PERSONAL_FM_DISC_MOTION_EASING },
    );
    personalFmDiscAnimations.set(disc.key, animation);
    animation.onfinish = () => {
      if (personalFmDiscAnimations.get(disc.key) === animation) {
        personalFmDiscAnimations.delete(disc.key);
      }
    };
  }
};

const playCurrentPersonalFm = async () => {
  await playerStore.playPersonalFmTrack();
};

const resumeCurrentPersonalFm = async () => {
  const targetTrack = personalFmCurrentDisc.value ?? personalFmCurrentTrack.value;
  if (!targetTrack) return false;
  await playerStore.playPersonalFmTrack(targetTrack);
  return true;
};

const handlePlayPersonalFm = async () => {
  if (disposed || !active || !isLoggedIn.value || personalFmLoading.value) return;
  const isCurrent = captureScope();
  const isPlaybackCurrent = capturePlaybackScope(isCurrent);
  const resetPending = playlistStore.isPersonalFmSessionResetPending();
  if (
    isPersonalFmCurrentTrackActive.value &&
    personalFmQueue.value?.songs.length &&
    !resetPending
  ) {
    await playerStore.togglePlay();
    return;
  }
  personalFmLoading.value = true;
  try {
    if (resetPending && personalFmPreviewPromise) {
      await personalFmPreviewPromise;
      if (!isPlaybackCurrent()) return;
    }
    const latestResetPending = playlistStore.isPersonalFmSessionResetPending();
    if (!latestResetPending) {
      const resumed = await resumeCurrentPersonalFm();
      if (resumed) return;
    }
    const ready = await playlistStore.startPersonalFm({
      fresh: true,
      mode: selectedPersonalFmMode.value,
      recreate: latestResetPending,
      retainBuffer: latestResetPending,
      isCurrent: () => isPlaybackCurrent(true),
    });
    if (!ready || !isPlaybackCurrent(true)) return;
    await playCurrentPersonalFm();
  } finally {
    if (isCurrent()) personalFmLoading.value = false;
  }
};

const handleSelectPersonalFmTrack = async (track: Song) => {
  if (disposed || !active || !isLoggedIn.value || personalFmLoading.value) return;
  const isCurrent = captureScope();
  const isPlaybackCurrent = capturePlaybackScope(isCurrent);
  const targetId = String(track.id ?? '');
  if (!targetId) return;
  if (isPersonalFmActive.value && String(playerStore.currentTrackId ?? '') === targetId) {
    if (!playerStore.isPlaying) await playerStore.togglePlay();
    return;
  }
  personalFmLoading.value = true;
  try {
    if (playlistStore.isPersonalFmSessionResetPending()) {
      const ready = await playlistStore.startPersonalFm({
        fresh: true,
        mode: selectedPersonalFmMode.value,
        recreate: true,
        isCurrent: () => isPlaybackCurrent(true),
      });
      if (!ready || !isPlaybackCurrent(true)) return;
      await playCurrentPersonalFm();
      return;
    }
    await playerStore.playPersonalFmTrack(track);
  } finally {
    if (isCurrent()) personalFmLoading.value = false;
  }
};

const handlePersonalFmDiscClick = (disc: PersonalFmDisc) => {
  if (!disc.track) return;
  if (disc.current) void handlePlayPersonalFm();
  else void handleSelectPersonalFmTrack(disc.track);
};

const handleChangePersonalFmMode = async (mode: PersonalFmMode) => {
  if (
    disposed ||
    !active ||
    !isLoggedIn.value ||
    personalFmLoading.value ||
    mode === selectedPersonalFmMode.value
  )
    return;
  const isCurrent = captureScope();
  const isPlaybackCurrent = capturePlaybackScope(isCurrent);
  const wasActive = isPersonalFmActive.value;
  errorMessage.value = '';
  personalFmLoading.value = true;
  try {
    const preview = await playlistStore.resetPersonalFmPreview({
      mode,
      songPoolId: selectedPersonalFmSongPoolId.value,
      action: 'login',
    });
    if (!preview) {
      if (isCurrent()) errorMessage.value = '私人 FM 暂时无法加载';
      return;
    }
    if (wasActive && isPersonalFmActive.value && isPlaybackCurrent()) {
      await playCurrentPersonalFm();
    }
  } finally {
    if (isCurrent()) personalFmLoading.value = false;
  }
};

const handleChangePersonalFmSongPool = async (songPoolId: PersonalFmSongPoolId) => {
  if (
    disposed ||
    !active ||
    !isLoggedIn.value ||
    personalFmLoading.value ||
    songPoolId === selectedPersonalFmSongPoolId.value
  )
    return;
  const isCurrent = captureScope();
  const isPlaybackCurrent = capturePlaybackScope(isCurrent);
  const wasActive = isPersonalFmActive.value;
  errorMessage.value = '';
  personalFmLoading.value = true;
  try {
    const preview = await playlistStore.resetPersonalFmPreview({
      mode: selectedPersonalFmMode.value,
      songPoolId,
      action: 'change_song_pool',
    });
    if (!preview) {
      if (isCurrent()) errorMessage.value = '私人 FM 暂时无法加载';
      return;
    }
    if (wasActive && isPersonalFmActive.value && isPlaybackCurrent()) {
      await playCurrentPersonalFm();
    }
  } finally {
    if (isCurrent()) personalFmLoading.value = false;
  }
};

const handleDislikePersonalFm = async () => {
  const currentTrack = personalFmNowPlayingTrack.value ?? personalFmCurrentTrack.value;
  if (disposed || !active || !isLoggedIn.value || personalFmLoading.value || !currentTrack) return;
  const isCurrent = captureScope();
  errorMessage.value = '';
  personalFmLoading.value = true;
  try {
    if (!isPersonalFmActive.value || !playerStore.currentTrackId) {
      const preview = await playlistStore.resetPersonalFmPreview({
        mode: selectedPersonalFmMode.value,
        songPoolId: selectedPersonalFmSongPoolId.value,
        action: 'login',
      });
      if (!preview && isCurrent()) errorMessage.value = '私人 FM 暂时无法加载';
      return;
    }
    await playerStore.dislikePersonalFm();
  } finally {
    if (isCurrent()) personalFmLoading.value = false;
  }
};

const preloadPersonalFmPreview = () => {
  if (disposed || !active || !isLoggedIn.value) return Promise.resolve(null);
  if (personalFmPreviewPromise) return personalFmPreviewPromise;
  const isCurrent = captureScope();
  personalFmPreloading.value = true;
  errorMessage.value = '';
  const request = playlistStore
    .resetPersonalFmPreview({
      mode: selectedPersonalFmMode.value,
      songPoolId: selectedPersonalFmSongPoolId.value,
      preserveQueue: true,
      action: 'login',
    })
    .then((preview) => {
      if (isCurrent() && !preview) errorMessage.value = '私人 FM 暂时无法加载';
      return preview;
    })
    .finally(() => {
      if (isCurrent() && personalFmPreviewPromise === request) {
        personalFmPreloading.value = false;
        personalFmPreviewPromise = null;
      }
    });
  personalFmPreviewPromise = request;
  return request;
};
const ensurePreview = () => {
  if (
    disposed ||
    !active ||
    !isLoggedIn.value ||
    personalFmLoading.value ||
    personalFmPreloading.value
  )
    return;
  if (
    !personalFmCurrentTrack.value ||
    (playlistStore.isPersonalFmSessionResetPending() && !playlistStore.personalFmBuffer.length)
  ) {
    void preloadPersonalFmPreview();
  }
};
const retry = () => {
  errorMessage.value = '';
  void preloadPersonalFmPreview();
};

const bindVinylsObserver = () => {
  personalFmVinylsObserver?.disconnect();
  personalFmVinylsObserver = null;
  if (disposed || !active) return;
  updatePersonalFmVisibleSideCount();
  if (typeof ResizeObserver !== 'undefined' && personalFmVinylsRef.value) {
    const observer = new ResizeObserver(() => {
      if (!disposed && active && personalFmVinylsObserver === observer)
        updatePersonalFmVisibleSideCount();
    });
    personalFmVinylsObserver = observer;
    observer.observe(personalFmVinylsRef.value);
  }
};

const setActive = (value: boolean) => {
  if (active === value) return;
  active = value;
  if (active) {
    ensurePreview();
    bindVinylsObserver();
  } else {
    resetPersonalFmDiscMotion();
    personalFmVinylsObserver?.disconnect();
    personalFmVinylsObserver = null;
  }
};

const openPersonalFm = () => {
  void router.push({ name: 'personal-fm' });
};

watchUserSession(userStore, invalidateOperations, { flush: 'sync' });
watchUserSession(userStore, () => {
  if (!disposed && active && isLoggedIn.value) void preloadPersonalFmPreview();
});
watch(personalFmVinylsRef, bindVinylsObserver);
watch(
  personalFmDiscs,
  (next, previous) => {
    personalFmDiscPositions = previous ? capturePersonalFmDiscPositions(previous) : null;
  },
  { flush: 'pre' },
);
watch(
  personalFmDiscs,
  (next) => {
    const positions = personalFmDiscPositions;
    personalFmDiscPositions = null;
    if (positions) applyPersonalFmDiscMotion(next, positions);
  },
  { flush: 'post' },
);

let intersectionObserver: IntersectionObserver | null = null;
onMounted(() => {
  // 仅卡片进入视口（或无法观察时）才激活预览与唱片行
  active = false;
  if (typeof IntersectionObserver === 'undefined' || !root.value) {
    setActive(true);
    return;
  }
  intersectionObserver = new IntersectionObserver((entries) => {
    const entry = entries[entries.length - 1];
    setActive(entry?.isIntersecting ?? true);
  });
  intersectionObserver.observe(root.value);
});
onBeforeUnmount(() => {
  disposed = true;
  active = false;
  intersectionObserver?.disconnect();
  intersectionObserver = null;
  invalidateOperations();
  resetPersonalFmDiscMotion();
  personalFmVinylsObserver?.disconnect();
  personalFmVinylsObserver = null;
});
</script>

<template>
  <section ref="root" class="recommendation-panel" data-card="fm">
    <div class="flex flex-col gap-4 p-4">
      <div class="flex min-h-[28px] min-w-0 flex-wrap items-center gap-2">
        <h3 class="text-[15px] font-semibold text-[var(--color-text-main)]">私人 FM</h3>
        <CustomTabBar
          v-if="isLoggedIn"
          class="fm-pool-tabs"
          :tabs="personalFmSongPoolOptions.map((option) => option.label)"
          :model-value="selectedSongPoolIndex"
          :disabled="personalFmLoading"
          role="radiogroup"
          aria-label="私人 FM 歌曲范围"
          @update:model-value="selectSongPoolTab"
        />
        <span class="flex-1"></span>
        <button
          type="button"
          class="flex flex-none items-center gap-0.5 rounded px-1 text-[11px] font-semibold text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-main)]"
          aria-label="更多"
          @click="openPersonalFm"
        >
          更多
          <Icon :icon="iconChevronRight" width="12" height="12" />
        </button>
      </div>

      <div class="relative min-w-0" :style="{ height: isLoggedIn ? '256px' : '96px' }">
        <div v-if="!isLoggedIn" class="flex h-full flex-col items-center justify-center gap-2.5">
          <span class="text-[13px] text-[var(--color-text-secondary)]"
            >登录后，开启你的私人 FM</span
          >
          <button
            type="button"
            class="rounded-full px-3 py-1 text-[12px] font-semibold text-[var(--color-primary-text)]"
            style="background: color-mix(in srgb, var(--color-primary) 12%, transparent)"
            @click="openPersonalFm"
          >
            前往私人 FM
          </button>
        </div>

        <div
          v-else-if="errorMessage && !personalFmCurrentDisc"
          class="flex h-full flex-col items-center justify-center gap-2.5"
        >
          <span class="text-[13px] text-[var(--color-text-secondary)]">{{ errorMessage }}</span>
          <button
            type="button"
            class="rounded-full px-3 py-1 text-[12px] font-semibold text-[var(--color-primary-text)]"
            style="background: color-mix(in srgb, var(--color-primary) 12%, transparent)"
            @click="retry"
          >
            重试
          </button>
        </div>

        <div v-else ref="personalFmVinylsRef" class="radio-hero">
          <div class="radio-card">
            <CustomTabBar
              class="radio-mode-switch"
              :tabs="personalFmModeOptions.map((option) => option.label)"
              :model-value="selectedModeIndex"
              :disabled="personalFmLoading"
              role="radiogroup"
              aria-label="私人 FM 模式"
              @update:model-value="selectFmModeTab"
            />
            <div class="radio-title">{{ personalFmPresentation.title }}</div>
            <div class="radio-subtitle">{{ personalFmSubtitle }}</div>
            <div class="radio-footer">
              <div class="radio-bars" aria-hidden="true">
                <span v-for="index in 10" :key="index"></span>
              </div>
              <div class="radio-actions">
                <Button
                  variant="unstyled"
                  size="icon"
                  class="action-icon radio-dislike"
                  tooltip="不喜欢"
                  :disabled="personalFmLoading || !personalFmCurrentDisc"
                  @click="handleDislikePersonalFm"
                >
                  <Icon :icon="iconHeartOff" width="24" height="24" />
                </Button>
                <Button
                  variant="unstyled"
                  size="none"
                  class="radio-play"
                  :class="{ 'is-loading': personalFmLoading }"
                  :aria-busy="personalFmLoading"
                  :aria-label="isPersonalFmPlaying ? '暂停私人 FM' : '播放私人 FM'"
                  @click="handlePlayPersonalFm"
                >
                  <span
                    v-if="personalFmLoading"
                    class="radio-play-spinner"
                    aria-hidden="true"
                  ></span>
                  <Icon
                    v-else
                    :icon="isPersonalFmPlaying ? iconPause : iconPlay"
                    width="18"
                    height="18"
                  />
                </Button>
              </div>
            </div>
          </div>
          <div ref="personalFmDiscRowRef" class="radio-disc-row">
            <div
              v-for="(disc, index) in personalFmDiscs"
              :key="disc.key"
              class="radio-disc"
              :class="{ 'is-current': disc.current }"
              :style="{ zIndex: 4 - index }"
            >
              <template v-if="disc.track">
                <button
                  type="button"
                  class="radio-vinyl"
                  :aria-label="personalFmDiscLabel(disc)"
                  :title="personalFmDiscLabel(disc)"
                  @click="handlePersonalFmDiscClick(disc)"
                >
                  <div
                    class="radio-vinyl-core"
                    :class="{ 'is-spinning': disc.current && isPersonalFmPlaying }"
                  >
                    <Cover
                      :url="disc.track.coverUrl"
                      :size="320"
                      :borderRadius="'50%'"
                      class="h-full w-full"
                    />
                  </div>
                </button>
              </template>
              <div v-else class="radio-vinyl radio-vinyl-skeleton">
                <Skeleton variant="circle" width="100%" height="100%" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.recommendation-panel {
  border-radius: var(--radius-popover);
  background: color-mix(in srgb, var(--color-text-main) 4%, transparent);
}

.fm-pool-tabs {
  --custom-tab-width: 180px;
}

/* 以下主视觉样式复用自 PersonalFm.vue，并按 Next PersonalFmHero boundedPreview 口径收缩海报 */
.radio-hero {
  position: relative;
  --radio-card-size: min(248px, calc(100% - 88px));
  --radio-disc-start: calc(var(--radio-card-size) - 88px);
  --radio-disc-size: 176px;
  --radio-disc-gap: 28px;
  display: grid;
  grid-template-columns: var(--radio-card-size) minmax(0, 1fr);
  align-items: center;
  gap: 24px;
  width: 100%;
  min-height: 220px;
  overflow: visible;
}

.radio-card {
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  min-height: 174px;
  width: 100%;
  aspect-ratio: 1 / 1;
  padding: 16px;
  border-radius: var(--radius-card);
  overflow: hidden;
  background:
    radial-gradient(circle at 16% 18%, rgba(var(--color-primary-rgb), 0.28), transparent 30%),
    linear-gradient(
      160deg,
      color-mix(in srgb, var(--color-primary) 30%, #0b1620) 0%,
      color-mix(in srgb, var(--color-primary) 40%, #0b1620) 56%,
      #0b1620 100%
    );
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08);
}

.radio-mode-switch {
  --color-text-main: #fff;
  --color-text-secondary: rgba(255, 255, 255, 0.74);
  --color-primary-text: #fff;
  --control-muted-bg: rgba(255, 255, 255, 0.14);
  --control-border: rgba(255, 255, 255, 0.14);
  --control-active-bg: rgba(255, 255, 255, 0.22);
  --control-active-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.24);
  --row-hover-bg: rgba(255, 255, 255, 0.1);
}

.radio-title {
  margin-top: 12px;
  color: #fff;
  font-size: 28px;
  line-height: 1;
  font-weight: 800;
  letter-spacing: -0.04em;
  text-shadow: 0 1px 12px rgba(5, 12, 20, 0.14);
}

.radio-subtitle {
  margin-top: 10px;
  color: rgba(255, 255, 255, 0.8);
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.radio-footer {
  margin-top: 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.radio-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.radio-dislike {
  flex-shrink: 0;
  border-radius: var(--radius-control);
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  color: rgba(255, 255, 255, 0.86);
  border: 0;
  box-shadow: none;
}

.radio-dislike:hover:not(:disabled) {
  color: #fff;
}

.radio-bars {
  display: flex;
  align-items: end;
  gap: 6px;
  flex: 1;
}

.radio-bars span {
  width: 3px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.4);
}

.radio-bars span:nth-child(1) {
  height: 11px;
}
.radio-bars span:nth-child(2) {
  height: 17px;
}
.radio-bars span:nth-child(3) {
  height: 8px;
}
.radio-bars span:nth-child(4) {
  height: 19px;
}
.radio-bars span:nth-child(5) {
  height: 13px;
}
.radio-bars span:nth-child(6) {
  height: 18px;
}
.radio-bars span:nth-child(7) {
  height: 9px;
}
.radio-bars span:nth-child(8) {
  height: 14px;
}
.radio-bars span:nth-child(9) {
  height: 8px;
}
.radio-bars span:nth-child(10) {
  height: 15px;
}

.radio-play {
  width: 52px;
  height: 52px;
  flex-shrink: 0;
  border-radius: 999px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--color-primary);
  color: var(--color-on-primary);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18);
  transition: background-color 0.15s ease;
}

/* Next hoverPlayback：悬停播放按钮时略微提亮主色 */
.radio-play:hover:not(.is-loading) {
  background: color-mix(in srgb, var(--color-primary) 88%, var(--color-text-main) 12%);
}

.radio-play.is-loading {
  cursor: default;
}

.radio-play-spinner {
  width: 18px;
  height: 18px;
  border-radius: 999px;
  border: 2px solid rgba(255, 255, 255, 0.28);
  border-top-color: rgba(255, 255, 255, 0.98);
  animation: radio-play-spin 0.75s linear infinite;
}

.radio-disc-row {
  position: absolute;
  top: 50%;
  left: var(--radio-disc-start);
  display: flex;
  align-items: center;
  gap: var(--radio-disc-gap);
  transform: translateY(-50%);
  z-index: 1;
}

.radio-disc {
  position: relative;
  flex: 0 0 auto;
  width: var(--radio-disc-size);
  height: var(--radio-disc-size);
}

.radio-vinyl {
  position: relative;
  width: 176px;
  height: 176px;
  flex: 0 0 auto;
  padding: 6px;
  border: 1px solid color-mix(in srgb, var(--color-text-main) 20%, transparent);
  border-radius: 999px;
  background:
    radial-gradient(
      circle at center,
      color-mix(in srgb, var(--color-text-main) 18%, transparent) 0 7%,
      color-mix(in srgb, var(--color-text-main) 4%, transparent) 8% 18%,
      transparent 19%
    ),
    repeating-radial-gradient(
      circle at center,
      color-mix(in srgb, var(--color-text-main) 10%, transparent) 0 0.75px,
      transparent 1px 3px
    ),
    linear-gradient(
      135deg,
      color-mix(in srgb, #000 42%, var(--color-bg-main)),
      color-mix(in srgb, #000 68%, var(--color-bg-main)) 54%,
      color-mix(in srgb, #000 50%, var(--color-bg-main))
    );
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, #000 34%, transparent),
    0 8px 18px rgba(5, 12, 20, 0.18);
  z-index: 1;
  cursor: pointer;
  transition: transform 0.2s ease;
}

.radio-vinyl:hover {
  transform: translateY(-2px);
}

.radio-vinyl-skeleton {
  cursor: default;
  pointer-events: none;
}

.radio-vinyl-skeleton:hover {
  transform: none;
}

.radio-vinyl-skeleton :deep(.skeleton) {
  background: color-mix(in srgb, var(--control-muted-bg) 64%, var(--color-text-main) 8%);
  box-shadow: inset 0 0 0 12px color-mix(in srgb, #000 22%, transparent);
}

.radio-vinyl:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 4px;
}

.radio-vinyl :deep(.cover-container),
.radio-vinyl :deep(img) {
  width: 100%;
  height: 100%;
  border-radius: 50%;
}

.radio-vinyl-core {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  clip-path: circle(50%);
  contain: strict;
  will-change: transform;
  transform: translateZ(0);
}

.radio-vinyl-core.is-spinning {
  animation: radio-vinyl-spin 3s cubic-bezier(0.33, 1, 0.68, 1) forwards;
}

@keyframes radio-vinyl-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(120deg);
  }
}

@keyframes radio-play-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
