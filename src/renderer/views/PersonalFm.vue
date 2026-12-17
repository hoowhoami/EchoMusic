<script setup lang="ts">
import { vTooltip } from '@/components/ui/tooltip';
import { watchUserSession } from '@/utils/watchUserSession';

defineOptions({ name: 'personal-fm' });
import { computed, onActivated, onDeactivated, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { captureUserSession } from '@/utils/userSession';
import {
  PERSONAL_FM_QUEUE_ID,
  getPersonalFmModePresentation,
  getPersonalFmSongPoolPresentation,
  usePlaylistStore,
} from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useUserStore } from '@/stores/user';
import { useThemeStore } from '@/stores/theme';
import { resolveSongQueueKey } from '@/stores/playlist/helpers';
import { createThemedIconCoverUrl } from '@/utils/cover';
import { iconHeartFilled, iconHeartOff, iconPause, iconPlay, iconPulse } from '@/icons';
import Button from '@/components/ui/Button.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import Cover from '@/components/ui/Cover.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import SliverHeader from '@/components/music/DetailPageSliverHeader.vue';
import { getSongQualityTags } from '@/utils/song';
import type { PersonalFmMode, PersonalFmSongPoolId } from '@/stores/playlist';
import type { Song } from '@/models/song';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';

const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const userStore = useUserStore();
const themeStore = useThemeStore();
const personalFmLoading = ref(false);
const personalFmPreloading = ref(false);
const personalFmVinylsRef = ref<HTMLElement | null>(null);
// TransitionGroup 的 template ref 是组件实例，这里取出真实 DOM 供宽度测量使用。
const setPersonalFmVinylsRef = (value: unknown) => {
  const element = value as { $el?: unknown } | HTMLElement | null;
  personalFmVinylsRef.value = (
    element && '$el' in element ? element.$el : element
  ) as HTMLElement | null;
};
const personalFmVisibleSideCount = ref(3);
// 首屏/刷新后的数据恢复期禁用轮转动画，避免把初始曲目替换误判成切歌而播放销毁动画。
// 不按固定时长猜测，而是等首屏数据首次渲染完成两帧后再启用。
const fmReelAnimated = ref(false);
let fmReelEnableFrame: number | null = null;

const DEFAULT_REEL_DURATION = 480;
// 销毁点：唱片向左滚到 reel 坐标 -128px 时完全被海报遮住（当前位 176px，海报遮到 reel 约 88px）。
// 切歌或换模式/曲池整批换歌时，所有旧唱片都滚向同一个销毁点；
// 仅宽度收缩导致末尾侧边唱片单独离场时，才向右滚出容器并淡出。
const REEL_DESTROY_LEFT_PX = -128;
const REEL_LEAVE_OUT_PX = 180;
const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
// 时长以 CSS 变量为准，避免 JS/CSS 两处常量漂移。
const getReelDurationMs = (node?: HTMLElement | null) => {
  const target = node ?? personalFmVinylsRef.value;
  if (!target) return DEFAULT_REEL_DURATION;
  const cssDuration = Number.parseFloat(
    getComputedStyle(target).getPropertyValue('--fm-reel-duration'),
  );
  return Number.isFinite(cssDuration) && cssDuration > 0 ? cssDuration : DEFAULT_REEL_DURATION;
};
// 离场动画的两个钩子配合：
// - beforeLeave 在同批第一个元素还在文档流内、leave-active 类尚未添加时触发；
// - leave（用户钩子）在 leave-active 类刚加上后同步触发，此时元素已 absolute 落到容器左缘，
//   所以取回 beforeLeave 快照的真实位置写回 inline left/top，再从「自己的位置」播放动画。
// 同批全部旧唱片还按同一批当时的布局快照取位置，避免前一个元素 absolute 后兄弟回流到左缘。
// 方向按同批离场元素判定：同批里旧当前位也离场（切歌/换模式/换曲池整批换歌）→
// 所有旧唱片一起向左滚向销毁点；只有侧边位单独离场（宽度收缩）→ 向右滚出并淡出。
type ReelLeaveOrigin = { left: number; top: number };
type ReelLeaveDirection = 'destroy' | 'out';
const reelLeaveOrigins = new WeakMap<Element, ReelLeaveOrigin>();
const reelLeaveDirections = new WeakMap<Element, ReelLeaveDirection>();
let reelLeaveBatchActive = false;
let reelLeaveBatchHasCurrent = false;

const onReelBeforeLeave = (el: Element) => {
  const node = el as HTMLElement;
  const reel = node.parentElement;
  if (!reel) return;
  if (!reelLeaveBatchActive) {
    reelLeaveBatchActive = true;
    reelLeaveBatchHasCurrent = false;
    // 在第一个离场元素被设为 absolute 之前，先快照整条 reel 所有子唱片的原始位置。
    const reelRect = reel.getBoundingClientRect();
    for (const child of Array.from(reel.children)) {
      if (!child.classList.contains('radio-vinyl')) continue;
      const rect = child.getBoundingClientRect();
      reelLeaveOrigins.set(child, {
        left: rect.left - reelRect.left,
        top: rect.top - reelRect.top,
      });
    }
    // 同一轮 patch 的离场钩子都是同步连续触发的，微任务里结束本批。
    queueMicrotask(() => {
      reelLeaveBatchActive = false;
      reelLeaveBatchHasCurrent = false;
    });
  }
  if (node.classList.contains('radio-vinyl-current')) {
    reelLeaveBatchHasCurrent = true;
  }
  reelLeaveDirections.set(el, reelLeaveBatchHasCurrent ? 'destroy' : 'out');
};

const onReelLeave = (el: Element, done: () => void) => {
  const node = el as HTMLElement;
  if (!fmReelAnimated.value || prefersReducedMotion() || typeof node.animate !== 'function') {
    done();
    return;
  }
  // 把 absolute 元素固定回它离场前的真实位置
  const origin = reelLeaveOrigins.get(el);
  if (origin) {
    node.style.left = `${origin.left}px`;
    node.style.top = `${origin.top}px`;
    node.style.margin = '0';
    reelLeaveOrigins.delete(el);
  }
  const direction =
    reelLeaveDirections.get(el) ??
    (node.classList.contains('radio-vinyl-current') ? 'destroy' : 'out');
  reelLeaveDirections.delete(el);
  const keyframes =
    direction === 'destroy'
      ? [
          { transform: 'translateX(0)', opacity: 1 },
          {
            // 所有离场唱片收敛到同一个 reel 坐标销毁点（海报下方）。
            transform: `translateX(${REEL_DESTROY_LEFT_PX - (origin?.left ?? 0)}px)`,
            opacity: 1,
          },
        ]
      : [
          { transform: 'translateX(0)', opacity: 1 },
          { transform: `translateX(${REEL_LEAVE_OUT_PX}px)`, opacity: 0 },
        ];
  const animation = node.animate(keyframes, {
    duration: getReelDurationMs(node),
    easing: 'ease-in-out',
    fill: 'forwards',
  });
  animation.onfinish = () => done();
  animation.oncancel = () => done();
};
let personalFmVinylsObserver: ResizeObserver | null = null;
let personalFmPreviewPromise: Promise<Song | null> | null = null;
let disposed = false;
let active = true;
let generation = 0;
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
const personalFmDisplayTracks = computed(() => playlistStore.getPersonalFmDisplayTracks(5));
const personalFmNowPlayingTrack = computed(() => {
  const queue = personalFmQueue.value;
  const queueCurrentTrackId = String(queue?.currentTrackId ?? '');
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
  const currentId = String(personalFmCurrentDisc.value?.id ?? '');
  return personalFmDisplayTracks.value
    .filter((track) => String(track.id) !== currentId)
    .slice(0, 3);
});
const personalFmVisibleSideTracks = computed(() =>
  personalFmSideTracks.value.slice(0, personalFmVisibleSideCount.value),
);
// 统一的可滚动唱片序列：[当前, ...侧边]。当前位与第一张侧边位在数据中相邻，
// 点选侧边唱片后它成为新当前，其余依次补位，TransitionGroup 用稳定 key 做 FLIP 位移。
const fmReelTracks = computed(() => {
  const current = personalFmCurrentDisc.value;
  if (!current) return personalFmVisibleSideTracks.value;
  return [current, ...personalFmVisibleSideTracks.value];
});

// 旋转与滚动解耦：
// - 旧当前曲目在切歌加载期（URL 解析/提交前）及离场过程中保持 is-spinning，继续转着滑走，不回正；
// - 新当前曲目要等 FLIP 补位滚动结束（+1~2 帧缓冲）后才开始旋转，不出现边滚边转；
// - 同一首内播放/暂停仍立即同步。
const REEL_SETTLE_BUFFER_MS = 32;
const reelSpinKey = ref<string | null>(null);
let reelSpinSettleTimer: ReturnType<typeof setTimeout> | null = null;
let lastReelTrackKey: string | null = null;
const reelTrackKey = (track: Song) => resolveSongQueueKey(track);
const personalFmCurrentKey = computed(() => {
  const track = personalFmCurrentDisc.value;
  return track ? reelTrackKey(track) : null;
});
// 切歌加载中：播放器已指向新曲目、队列当前位尚未提交，isPersonalFmPlaying 会短暂为 false。
// 这段空窗不能摘掉旧唱片的旋转类，否则视觉上就是先回正再离场。
const isPersonalFmTrackSwitchPending = computed(() => {
  if (!personalFmLoading.value && !playerStore.playbackIsLoading) return false;
  const queueTrackId = personalFmQueueCurrentTrackId.value;
  if (!queueTrackId) {
    // 首次起播/重建会话时队列当前位尚未提交，只要已有展示曲目就视为切换中。
    return Boolean(personalFmCurrentDisc.value);
  }
  return String(playerStore.currentTrackId ?? '') !== queueTrackId;
});
const clearReelSpinSettle = () => {
  if (reelSpinSettleTimer !== null) {
    clearTimeout(reelSpinSettleTimer);
    reelSpinSettleTimer = null;
  }
};
const applySettledReelSpin = () => {
  const key = personalFmCurrentKey.value;
  reelSpinKey.value = key && isPersonalFmPlaying.value ? key : null;
};
watch(
  [personalFmCurrentKey, isPersonalFmPlaying, isPersonalFmTrackSwitchPending],
  ([currentKey, playing, switchPending]) => {
    const previousKey = lastReelTrackKey;
    lastReelTrackKey = currentKey;
    if (currentKey === previousKey) {
      if (reelSpinSettleTimer !== null) return;
      if (!currentKey) {
        reelSpinKey.value = null;
        return;
      }
      if (playing) {
        reelSpinKey.value = currentKey;
        return;
      }
      // 切歌加载中保持旧当前曲目的旋转，避免 URL 解析期间回正。
      if (!switchPending) reelSpinKey.value = null;
      return;
    }
    clearReelSpinSettle();
    if (!currentKey) {
      reelSpinKey.value = null;
      return;
    }
    if (!previousKey) {
      // 首屏/从空到有：没有滚动补位过程，立即按播放态决定。
      reelSpinKey.value = playing ? currentKey : null;
      return;
    }
    const shouldDeferSpin = fmReelAnimated.value && !prefersReducedMotion();
    if (!shouldDeferSpin) {
      reelSpinKey.value = playing ? currentKey : null;
      return;
    }
    // 保留旧 spinKey 让它继续转着离场；新当前曲目等补位动画结束再开始转。
    reelSpinSettleTimer = setTimeout(() => {
      reelSpinSettleTimer = null;
      if (!disposed) applySettledReelSpin();
    }, getReelDurationMs() + REEL_SETTLE_BUFFER_MS);
  },
  { flush: 'post', immediate: true },
);
const selectedPersonalFmMode = computed(() => playlistStore.personalFmMode);
const selectedPersonalFmSongPoolId = computed(() => playlistStore.personalFmSongPoolId);
const personalFmPresentation = computed(() =>
  getPersonalFmModePresentation(selectedPersonalFmMode.value),
);
const personalFmSongPoolPresentation = computed(() =>
  getPersonalFmSongPoolPresentation(selectedPersonalFmSongPoolId.value),
);
const personalFmCurrentTrackReason = computed(() => {
  const track = personalFmCurrentDisc.value;
  if (!track) return '';
  return track.recDesc || '';
});
const personalFmCurrentTrackAlbum = computed(() => {
  const track = personalFmCurrentDisc.value;
  return String(track?.albumName ?? track?.album ?? '').trim();
});
const personalFmCurrentTrackInfoChips = computed(() => {
  const track = personalFmCurrentDisc.value;
  if (!track) return [];

  const chips: string[] = [];
  const duration =
    track.duration > 0
      ? `${Math.floor(track.duration / 60)}:${String(Math.floor(track.duration % 60)).padStart(2, '0')}`
      : '';
  const quality = getSongQualityTags(track.relateGoods).at(-1) ?? '';

  if (duration) chips.push(duration);
  if (quality) chips.push(quality);
  if (track.language) chips.push(track.language);
  if (track.similarDesc) chips.push(`相似度${track.similarDesc}`);

  return chips.slice(0, 4);
});

const personalFmCoverUrl = computed(() =>
  createThemedIconCoverUrl(themeStore.sourceColor, iconPulse),
);

// reel 通过负 margin 向左叠压到海报上，自身宽度 = 网格列宽 + 112px 悬出部分；
// 当前位占位 = 当前唱片 176 + 尾部间距 20 + reel gap 28；侧边位宽度统一为 176。
// 注意：悬出的 112px 属于 reel 自己的盒宽度，不能从可用宽度里扣掉。
const REEL_CURRENT_SLOT = 176 + 20 + 28;
const REEL_SIDE_DISC_WIDTH = 176;
const REEL_GAP = 28;
const REEL_SIDE_DISC_COUNT = 3;

const updatePersonalFmVisibleSideCount = () => {
  const element = personalFmVinylsRef.value;
  if (!element) {
    personalFmVisibleSideCount.value = REEL_SIDE_DISC_COUNT;
    return;
  }

  const availableWidth = Math.max(0, element.clientWidth - REEL_CURRENT_SLOT);

  let count = 0;
  let usedWidth = 0;

  for (let index = 0; index < REEL_SIDE_DISC_COUNT; index += 1) {
    const nextWidth = REEL_SIDE_DISC_WIDTH + (index > 0 ? REEL_GAP : 0);
    if (usedWidth + nextWidth > availableWidth) break;
    usedWidth += nextWidth;
    count += 1;
  }

  personalFmVisibleSideCount.value = Math.max(1, Math.min(REEL_SIDE_DISC_COUNT, count || 1));
};

const ensurePersonalFmTrackPlayable = (track: Song) => {
  const key = reelTrackKey(track);
  const queue = playlistStore.getQueueById(PERSONAL_FM_QUEUE_ID);
  const inQueue = queue?.songs.some((item) => resolveSongQueueKey(item) === key) ?? false;
  const inBuffer = playlistStore.personalFmBuffer.some((item) => resolveSongQueueKey(item) === key);
  if (inQueue || inBuffer) return;
  // 展示列表与 store 短暂失步时（例如并发预览重置替换了 buffer），补进 FM 队列，
  // 避免 playPersonalFmTrack 的候选校验失败后静默丢掉这次点击。
  playlistStore.activatePersonalFmTrack(track);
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
    if (!playerStore.isPlaying) {
      await playerStore.togglePlay();
    }
    return;
  }

  personalFmLoading.value = true;
  try {
    if (playlistStore.isPersonalFmSessionResetPending()) {
      const ready = await playlistStore.startPersonalFm({
        fresh: true,
        mode: selectedPersonalFmMode.value,
        recreate: true,
        // 保留预览 buffer：点击的唱片就在其中。清空 buffer 会重新拉一批歌并忽略点击目标，
        // 拉取期间还会因没有可展示曲目退化成骨架唱片（看起来就是三张黑色唱片且点不动）。
        retainBuffer: true,
        isCurrent: () => isPlaybackCurrent(true),
      });
      if (!ready || !isPlaybackCurrent(true)) return;
      ensurePersonalFmTrackPlayable(track);
      await playerStore.playPersonalFmTrack(track);
      return;
    }
    ensurePersonalFmTrackPlayable(track);
    await playerStore.playPersonalFmTrack(track);
  } finally {
    if (isCurrent()) personalFmLoading.value = false;
  }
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
  personalFmLoading.value = true;
  try {
    const preview = await playlistStore.resetPersonalFmPreview({
      mode,
      songPoolId: selectedPersonalFmSongPoolId.value,
      action: 'login',
    });
    if (preview && wasActive && isPersonalFmActive.value && isPlaybackCurrent()) {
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
  personalFmLoading.value = true;
  try {
    const preview = await playlistStore.resetPersonalFmPreview({
      mode: selectedPersonalFmMode.value,
      songPoolId,
      action: 'change_song_pool',
    });
    if (preview && wasActive && isPersonalFmActive.value && isPlaybackCurrent()) {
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

  personalFmLoading.value = true;
  try {
    if (!isPersonalFmActive.value || !playerStore.currentTrackId) {
      await playlistStore.resetPersonalFmPreview({
        mode: selectedPersonalFmMode.value,
        songPoolId: selectedPersonalFmSongPoolId.value,
        action: 'login',
      });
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
  const request = playlistStore
    .resetPersonalFmPreview({
      mode: selectedPersonalFmMode.value,
      songPoolId: selectedPersonalFmSongPoolId.value,
      preserveQueue: true,
      action: 'login',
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

watchUserSession(userStore, invalidateOperations, { flush: 'sync' });
watchUserSession(userStore, () => {
  if (!disposed && active && isLoggedIn.value) void preloadPersonalFmPreview();
});
watch(personalFmVinylsRef, bindVinylsObserver);

const cancelReelAnimationSchedule = () => {
  if (fmReelEnableFrame !== null) {
    cancelAnimationFrame(fmReelEnableFrame);
    fmReelEnableFrame = null;
  }
};
// 等首屏/恢复数据完成渲染两帧后再启用轮转动画，慢网下首屏曲目替换不会被当成切歌。
const scheduleReelAnimation = () => {
  if (disposed || fmReelAnimated.value || fmReelEnableFrame !== null) return;
  if (typeof requestAnimationFrame !== 'function') {
    fmReelAnimated.value = true;
    return;
  }
  fmReelEnableFrame = requestAnimationFrame(() => {
    fmReelEnableFrame = requestAnimationFrame(() => {
      fmReelEnableFrame = null;
      if (!disposed) fmReelAnimated.value = true;
    });
  });
};
watch(
  () => [isPersonalFmInitialLoading.value, fmReelTracks.value.length] as const,
  ([loading, count]) => {
    if (!loading && count > 0) scheduleReelAnimation();
  },
  { flush: 'post' },
);
onMounted(() => {
  ensurePreview();
  bindVinylsObserver();
  if (!isPersonalFmInitialLoading.value && fmReelTracks.value.length) scheduleReelAnimation();
});
onBeforeUnmount(() => {
  disposed = true;
  active = false;
  invalidateOperations();
  cancelReelAnimationSchedule();
  clearReelSpinSettle();
  personalFmVinylsObserver?.disconnect();
  personalFmVinylsObserver = null;
});
onDeactivated(() => {
  active = false;
  invalidateOperations();
  cancelReelAnimationSchedule();
  clearReelSpinSettle();
  personalFmVinylsObserver?.disconnect();
  personalFmVinylsObserver = null;
});
onActivated(() => {
  active = true;
  ensurePreview();
  bindVinylsObserver();
  // 隐藏期间的切歌/暂停没有动画可看，恢复时直接同步到当前播放态。
  lastReelTrackKey = personalFmCurrentKey.value;
  applySettledReelSpin();
});
</script>

<template>
  <PageScrollContainer class="personal-fm-container">
    <div class="personal-fm-view bg-bg-main min-h-full pb-3">
      <section
        v-if="!isLoggedIn"
        class="fm-empty flex flex-col items-center justify-center text-center px-6"
      >
        <div
          class="w-18 h-18 rounded-3xl bg-primary/10 text-primary-text flex items-center justify-center mb-5"
        >
          <Icon :icon="iconHeartFilled" width="32" height="32" />
        </div>
        <div class="text-[22px] font-semibold text-text-main">登录后查看私人 FM</div>
        <div class="text-[13px] text-text-secondary mt-2">猜你喜欢和实时推荐需要登录状态</div>
      </section>

      <template v-else>
        <SliverHeader
          typeLabel="FM"
          title="私人 FM"
          :coverUrl="personalFmCoverUrl"
          :hasDetails="true"
          distribute-details
          :expandedHeight="176"
          :collapsedHeight="56"
        >
          <template #details>
            <div class="contents">
              <div class="text-[13px] font-semibold text-text-secondary">
                实时推送契合口味的音乐，随反馈动态更新专属歌单。
              </div>
              <div
                class="flex flex-wrap items-center gap-x-3 gap-y-2 text-[11px] font-semibold text-text-secondary"
              >
                <div class="inline-flex items-center gap-1.5">
                  <Icon :icon="iconPulse" width="12" height="12" />
                  <span>{{ personalFmPresentation.title }}</span>
                </div>
                <span>{{ personalFmSongPoolPresentation.label }}</span>
                <span v-if="personalFmCurrentDisc">
                  {{ personalFmCurrentDisc.title }} · {{ personalFmCurrentDisc.artist }}
                </span>
              </div>
            </div>
          </template>

          <template #actions>
            <CustomTabBar
              class="radio-strategy-switch"
              :tabs="personalFmSongPoolOptions.map((option) => option.label)"
              :model-value="
                personalFmSongPoolOptions.findIndex(
                  (option) => option.value === selectedPersonalFmSongPoolId,
                )
              "
              :disabled="personalFmLoading"
              role="radiogroup"
              aria-label="私人 FM 歌曲范围"
              @update:model-value="selectSongPoolTab"
            />
          </template>

          <template #collapsed-actions>
            <CustomTabBar
              class="radio-strategy-switch"
              size="sm"
              :tabs="personalFmSongPoolOptions.map((option) => option.label)"
              :model-value="
                personalFmSongPoolOptions.findIndex(
                  (option) => option.value === selectedPersonalFmSongPoolId,
                )
              "
              :disabled="personalFmLoading"
              role="radiogroup"
              aria-label="私人 FM 歌曲范围"
              @update:model-value="selectSongPoolTab"
            />
          </template>
        </SliverHeader>

        <section class="fm-shell px-6 pt-3">
          <!-- 播放区随页面滚动，为低窗口中的当前播放卡片保留完整可视空间。 -->
          <div class="fm-play-section">
            <div class="radio-hero">
              <div class="radio-card">
                <CustomTabBar
                  class="radio-mode-switch"
                  :tabs="personalFmModeOptions.map((option) => option.label)"
                  :model-value="
                    personalFmModeOptions.findIndex(
                      (option) => option.value === selectedPersonalFmMode,
                    )
                  "
                  :disabled="personalFmLoading"
                  role="radiogroup"
                  aria-label="私人 FM 模式"
                  @update:model-value="selectFmModeTab"
                />
                <div class="radio-title">{{ personalFmPresentation.title }}</div>
                <div class="radio-subtitle">
                  {{
                    personalFmCurrentDisc
                      ? `${personalFmCurrentDisc.title} · ${personalFmCurrentDisc.artist}`
                      : `${personalFmPresentation.subtitle} · ${personalFmSongPoolPresentation.label}`
                  }}
                </div>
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
              <TransitionGroup
                v-if="!isPersonalFmInitialLoading && fmReelTracks.length"
                :ref="setPersonalFmVinylsRef"
                tag="div"
                :name="fmReelAnimated ? 'fm-reel' : 'fm-reel-off'"
                class="radio-reel"
                @before-leave="onReelBeforeLeave"
                @leave="onReelLeave"
              >
                <button
                  v-for="(track, index) in fmReelTracks"
                  :key="reelTrackKey(track)"
                  v-tooltip="
                    index === 0
                      ? `${isPersonalFmPlaying ? '暂停' : '播放'} ${track.title}`
                      : `播放 ${track.name} · ${track.artist}`
                  "
                  type="button"
                  class="radio-vinyl"
                  :class="[index === 0 ? 'radio-vinyl-current' : `radio-vinyl-${index}`]"
                  :aria-label="
                    index === 0
                      ? `${isPersonalFmPlaying ? '暂停' : '播放'} ${track.title}`
                      : `播放 ${track.name} · ${track.artist}`
                  "
                  @click="index === 0 ? handlePlayPersonalFm() : handleSelectPersonalFmTrack(track)"
                >
                  <div class="radio-vinyl-core">
                    <div
                      class="radio-vinyl-spin"
                      :class="{ 'is-spinning': reelSpinKey === reelTrackKey(track) }"
                    >
                      <Cover
                        :url="track.coverUrl"
                        :size="320"
                        :borderRadius="'50%'"
                        class="w-full h-full"
                      />
                    </div>
                  </div>
                </button>
              </TransitionGroup>
              <div
                v-else-if="isPersonalFmInitialLoading"
                ref="personalFmVinylsRef"
                class="radio-reel"
              >
                <div class="radio-vinyl radio-vinyl-current radio-vinyl-skeleton">
                  <Skeleton variant="circle" width="100%" height="100%" />
                </div>
                <div
                  v-for="index in 2"
                  :key="index"
                  class="radio-vinyl radio-vinyl-skeleton"
                  :class="[`radio-vinyl-${index}`]"
                >
                  <Skeleton variant="circle" width="100%" height="100%" />
                </div>
              </div>
            </div>
          </div>

          <section class="fm-panel fm-now-panel">
            <div class="fm-panel-header">
              <div class="fm-panel-title">当前播放</div>
            </div>
            <div v-if="personalFmCurrentDisc" class="fm-now-card">
              <Cover :url="personalFmCurrentDisc.coverUrl" :size="240" class="fm-now-cover" />
              <div class="fm-now-body">
                <div class="fm-now-heading">
                  <div class="fm-now-name">{{ personalFmCurrentDisc.title }}</div>
                  <div class="fm-now-artist">{{ personalFmCurrentDisc.artist }}</div>
                </div>
                <div v-if="personalFmCurrentTrackAlbum" class="fm-now-album">
                  {{ personalFmCurrentTrackAlbum }}
                </div>
                <div v-if="personalFmCurrentTrackReason" class="fm-now-reason">
                  {{ personalFmCurrentTrackReason }}
                </div>
                <div v-if="personalFmCurrentTrackInfoChips.length" class="fm-now-info-chips">
                  <span
                    v-for="item in personalFmCurrentTrackInfoChips"
                    :key="item"
                    class="fm-now-info-chip"
                  >
                    {{ item }}
                  </span>
                </div>
              </div>
            </div>
            <div v-else-if="isPersonalFmInitialLoading" class="fm-now-card fm-now-card-skeleton">
              <Skeleton
                width="100%"
                height="auto"
                radius="var(--radius-media)"
                class="fm-now-cover-skeleton"
              />
              <div class="fm-now-body">
                <div class="fm-now-heading">
                  <Skeleton variant="text" width="min(360px, 72%)" height="28px" />
                  <Skeleton variant="text" width="min(220px, 48%)" height="15px" />
                </div>
                <Skeleton variant="text" width="min(300px, 58%)" height="13px" />
                <Skeleton variant="text" width="min(520px, 86%)" height="13px" />
                <div class="fm-now-info-chips">
                  <Skeleton
                    v-for="item in 4"
                    :key="item"
                    variant="text"
                    width="64px"
                    height="30px"
                  />
                </div>
              </div>
            </div>
            <div v-else class="fm-panel-empty">
              {{ personalFmLoading ? '正在获取推荐内容...' : '暂时没有可展示的推荐内容。' }}
            </div>
          </section>
        </section>
      </template>
    </div>
  </PageScrollContainer>
</template>

<style scoped>
@reference "@/style.css";

.fm-shell {
  margin-top: 8px;
  overflow-anchor: none;
}

.fm-empty {
  min-height: 420px;
}

.fm-play-section {
  position: relative;
  margin-bottom: 18px;
  padding: 8px 0 12px;
  border-bottom: 1px solid transparent;
}

.radio-hero {
  position: relative;
  --radio-card-size: 248px;
  --radio-current-size: 176px;
  --radio-current-overlap: 88px;
  --radio-hero-gap: 24px;
  display: grid;
  grid-template-columns: var(--radio-card-size) minmax(0, 1fr);
  align-items: center;
  gap: var(--radio-hero-gap);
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

/* FM 海报是独立的深色媒体表面；仍由 CustomTabBar 绘制控件。 */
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

.radio-strategy-switch {
  --custom-tab-width: 280px;
  max-width: 100%;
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

.radio-reel {
  /* 切歌轮转时长：比全局动效慢一档，让补位/滚入看得清。 */
  --fm-reel-duration: 480ms;
  position: relative;
  min-height: 188px;
  display: flex;
  align-items: center;
  gap: 28px;
  /* 当前位是第一张，用负 margin 叠压到海报卡右缘（原 radio-current-overlap），
     同时抵消网格列间距，保证当前唱片仍落在 left = card-size - overlap 的旧位置。 */
  margin-left: calc(-1 * (var(--radio-current-overlap) + var(--radio-hero-gap)));
  /* 水平裁剪：侧边唱片向右滚出时滑出边界即消失，不盖住下方内容。 */
  overflow-x: clip;
  overflow-y: visible;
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
  /* hover 用独立 translate 属性（见下），避免与 FLIP 的 transform 冲突；
     这里同步过渡 translate，保留原来的悬浮抬起手感。 */
  transition: translate 0.2s ease;
}

.radio-vinyl:hover {
  translate: 0 -2px;
}

.radio-vinyl-skeleton {
  cursor: default;
  pointer-events: none;
}

.radio-vinyl-skeleton:hover {
  translate: none;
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

.radio-vinyl-current {
  position: relative;
  width: var(--radio-current-size);
  height: var(--radio-current-size);
  /* 旧布局中当前唱片与第一张侧边唱片的实际间距是 48px（padding-left 112 与叠压偏移差），
     统一 gap 为 28px 后补 20px，保持侧边唱片起始位置不变。 */
  margin-right: 20px;
}

.radio-vinyl-core {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  clip-path: circle(50%);
  contain: strict;
}

.radio-vinyl-spin {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  will-change: transform;
  transform: translateZ(0);
}

.radio-vinyl-spin.is-spinning {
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

/* 切歌轮转：稳定 key 让 Vue FLIP 把每张唱片从旧位置平滑移动到新位置，
   被选中的唱片滚到首位、其余依次补位，新唱片从右边缘滑入。 */
.fm-reel-move,
.fm-reel-enter-active {
  transition:
    transform var(--fm-reel-duration) ease-in-out,
    opacity var(--fm-reel-duration) ease-in-out;
}

.fm-reel-enter-from {
  transform: translateX(40px) scale(0.82);
  opacity: 0;
}

/* 离场动画由 JS 钩子 onReelLeave 用 Web Animations API 播放（方向按位置判定），
   这里只保留脱离文档流所需的定位，避免 CSS transform 与 JS 动画冲突。 */
.fm-reel-leave-active {
  position: absolute;
  z-index: 0;
}

@media (prefers-reduced-motion: reduce) {
  .fm-reel-move,
  .fm-reel-enter-active,
  .fm-reel-leave-active {
    transition: none;
  }

  /* 过渡已被禁用时，入场起始位移仍会闪一帧，直接清掉。 */
  .fm-reel-enter-from {
    transform: none;
  }
}

.fm-panel {
  border-radius: var(--radius-popover);
  border: 1px solid color-mix(in srgb, var(--color-text-main) 7%, transparent);
  background: var(--content-panel-bg);
  padding: 22px;
  margin-top: 28px;
  overflow: hidden;
}

.fm-panel-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--color-text-main);
  letter-spacing: -0.01em;
}

.fm-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
}

.fm-now-card {
  display: grid;
  grid-template-columns: 180px minmax(320px, 1fr);
  align-items: center;
  gap: 28px;
  margin-top: 18px;
}

.fm-now-cover {
  width: 100%;
  height: auto;
  aspect-ratio: 1 / 1;
  border: 1px solid color-mix(in srgb, var(--color-text-main) 7%, transparent);
  box-shadow: var(--shadow-cover);
}

.fm-now-cover-skeleton {
  aspect-ratio: 1 / 1;
  border: 1px solid color-mix(in srgb, var(--color-text-main) 7%, transparent);
  box-shadow: var(--shadow-cover);
}

.fm-now-body {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 14px;
  min-width: 0;
  min-height: 180px;
}

.fm-now-heading {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.fm-now-name {
  font-size: 28px;
  line-height: 1.16;
  font-weight: 700;
  color: var(--color-text-main);
  letter-spacing: -0.03em;
  word-break: break-word;
}

.fm-now-artist {
  font-size: 15px;
  font-weight: 600;
  color: var(--color-text-secondary);
  word-break: break-word;
}

.fm-now-album {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--color-text-secondary);
}

.fm-now-reason {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--color-primary-text);
  max-width: 100%;
}

.fm-now-info-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.fm-panel-empty {
  font-size: 13px;
  line-height: 1.6;
  color: var(--color-text-secondary);
  min-height: 180px;
  display: flex;
  align-items: center;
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
