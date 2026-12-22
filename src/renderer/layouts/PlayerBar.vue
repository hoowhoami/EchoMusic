<script setup lang="ts">
import { vTooltip } from '@/components/ui/tooltip';
import './playerBarActionStrip.css';
import { useRouter } from 'vue-router';
import { markRaw, computed, ref, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { useResizeObserver } from '@vueuse/core';
import type { SongArtist } from '@/models/song';
import type { IconifyIcon } from '@iconify/types';
import SpeedPopover from '@/components/player/SpeedPopover.vue';
import PlayModePopover from '@/components/player/PlayModePopover.vue';
import SleepTimerPopover from '@/components/player/SleepTimerPopover.vue';
import QualityPopover from '@/components/player/QualityPopover.vue';
import EffectPopover from '@/components/player/EffectPopover.vue';
import AbLoopPopover from '@/components/player/AbLoopPopover.vue';
import VolumePopover from '@/components/player/VolumePopover.vue';
import CastPopover from '@/components/player/CastPopover.vue';
import PlayerProgress from '@/components/player/PlayerProgress.vue';
import PlayerBarMoreMenu from './PlayerBarMoreMenu.vue';
import Cover from '@/components/ui/Cover.vue';
import Badge from '@/components/ui/Badge.vue';
import { getPlayerBarBadgeTone } from './playerBarActions';
import Button from '@/components/ui/Button.vue';
import { useLyricPagePreload } from '@/composables/useLyricPagePreload';
import PlayerBarActionIcon from './PlayerBarActionIcon.vue';
import AudioWaveIcon from '@/components/ui/AudioWaveIcon.vue';
import VolumeIcon from '@/components/player/VolumeIcon.vue';
import PlayerQueueDrawer from '@/components/music/PlayerQueueDrawer.vue';
import AddToPlaylistDialog from '@/components/music/AddToPlaylistDialog.vue';
import {
  iconMusic,
  iconHeart,
  iconHeartFilled,
  iconCloud,
  iconMessageCircle,
  iconSkipBack,
  iconSkipForward,
  iconPlay,
  iconPause,
  iconList,
  iconPlaylistAdd,
  iconTypography,
  iconLayoutBottombar,
  iconImage,
  iconShare,
  iconMoon,
  iconSpeedometer,
  iconSlidersHorizontal,
  iconRepeat,
  iconCast,
  iconBrandYoutube,
} from '@/icons';
import { usePlayerControls } from '@/composables/usePlayerControls';
import { useOverlayToggles } from '@/composables/useOverlayToggles';
import {
  countPlayerBarActionSlots,
  partitionPlayerBarActions,
  resolvePlayerBarActions,
  type PlayerBarAction,
  type PlayerBarPlacementCapacity,
  type ResolvedPlayerBarAction,
} from './playerBarActions';
import { playerbarItems } from '@/plugins/playerbar';
import { useOutputStore } from '@/stores/output';

const router = useRouter();
const outputStore = useOutputStore();

const {
  player,
  settingStore,
  currentTrack,
  isFavorite,
  favoriteAvailable,
  favoriteLoading,
  favoriteBusy,
  favoriteText,
  toggleFavorite,
  playModeLabel,
  playModeIcon,
  resolveNumericId,
  goToComments,
  hasCurrentTrackMv,
  goToMv,
  queueCount,
  isQueueDrawerOpen,
  openQueue,
  showAddToPlaylistDialog,
  addToPlaylistTrack,
  isPlaylistLoading,
  canAddToPlaylist,
  createdPlaylists,
  addToPlaybackQueues,
  handleOpenAddToPlaylist,
  handleAddToQueue,
  handleSelectPlaylist,
  canShareCurrentTrack,
  handleShareCurrentTrack,
} = usePlayerControls();
const overlayToggles = useOverlayToggles();

const isPlaybackLoading = computed(() => player.playbackIsLoading);

const artistList = computed(() => {
  if (!currentTrack.value) return [];
  if (currentTrack.value.artists && currentTrack.value.artists.length > 0)
    return currentTrack.value.artists;
  if (!currentTrack.value.artist) return [] as SongArtist[];
  return (
    currentTrack.value.artist
      .split(/[,/，]/)
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
      // 补齐 SongArtist 形状（id 缺省），保证 artistList 恒为统一类型
      .map((name) => ({ id: undefined, name }))
  );
});

const navigateToLyric = () => {
  player.toggleLyricView(true);
};

const preloadLyricView = useLyricPagePreload(
  () => settingStore.lyricsPageProvider,
  () => settingStore.lyricViewMode,
);

const isArtistClickable = (artist: SongArtist) => {
  return resolveNumericId(artist.id) !== null;
};

const goToArtist = (artist: SongArtist) => {
  const artistId = resolveNumericId(artist.id);
  if (!artistId) return;
  router.push({ name: 'artist-detail', params: { id: String(artistId) } });
};

const currentAlbumName = computed(() =>
  String(currentTrack.value?.album ?? currentTrack.value?.albumName ?? '').trim(),
);

const currentAlbumId = computed(() => resolveNumericId(currentTrack.value?.albumId));

const isCurrentAlbumClickable = computed(() => {
  const albumId = currentAlbumId.value;
  return Boolean(albumId && currentAlbumName.value);
});

const goToCurrentAlbum = () => {
  const albumId = currentAlbumId.value;
  if (!albumId) return;
  router.push({ name: 'album-detail', params: { id: String(albumId) } });
};

const playerBarRef = ref<HTMLElement | null>(null);
const leftActionsRef = ref<HTMLElement | null>(null);
const centerAreaRef = ref<HTMLElement | null>(null);
const rightActionsRef = ref<HTMLElement | null>(null);
const actionCapacity = ref<PlayerBarPlacementCapacity>({
  left: 3,
  center: 7,
  right: 3,
});

const queueBadge = computed(() => {
  return queueCount.value > 99 ? '99+' : String(queueCount.value);
});
const isRemoteOutputActive = computed(
  () => outputStore.snapshot && outputStore.snapshot.protocol !== 'local',
);

const playerBarBadgeControls = computed(() => [
  {
    key: 'audio-quality',
    actionKeys: ['quality'],
    label: '音质',
    active: settingStore.showAudioQualityBadge,
    toggle: () => {
      settingStore.showAudioQualityBadge = !settingStore.showAudioQualityBadge;
    },
  },
  {
    key: 'audio-effect',
    actionKeys: ['effect'],
    label: '音效',
    active: settingStore.showAudioEffectBadge,
    toggle: () => {
      settingStore.showAudioEffectBadge = !settingStore.showAudioEffectBadge;
    },
  },
]);

const pluginPlayerBarActions = computed<PlayerBarAction[]>(() =>
  playerbarItems.value.map((item) => ({
    key: item.key,
    id: item.id,
    title: item.title,
    icon: item.icon,
    tooltip: item.tooltip,
    badge: item.badge(),
    badgeTitle: item.badgeTitle,
    badgeDefaultVisible: item.badgeDefaultVisible,
    trigger: item.trigger,
    defaultPlacement: item.defaultPlacement,
    order: item.order,
    visible: item.visible(),
    disabled: item.disabled(),
    onClick: item.onClick,
  })),
);

const playerBarActions = computed<PlayerBarAction[]>(() => [
  {
    id: 'sleep-timer',
    title: '定时关闭',
    icon: iconMoon as IconifyIcon,
    component: 'sleep-timer',
    trigger: 'click',
    defaultPlacement: 'center',
    order: 1,
    visible: true,
    onClick: () => {},
  },
  {
    id: 'play-mode',
    title: '播放模式',
    component: 'play-mode',
    icon: playModeIcon.value,
    tooltip: playModeLabel.value,
    trigger: 'click',
    defaultPlacement: 'center',
    order: 2,
    visible: true,
    onClick: () => {},
  },
  {
    id: 'previous',
    title: '上一首',
    icon: iconSkipBack as IconifyIcon,
    trigger: 'click',
    defaultPlacement: 'center',
    order: 3,
    visible: true,
    disabled: isPlaybackLoading.value,
    onClick: player.prev,
  },
  {
    id: 'play-toggle',
    title: player.isPlaying ? '暂停' : '播放',
    icon: (player.isPlaying ? iconPause : iconPlay) as IconifyIcon,
    trigger: 'click',
    defaultPlacement: 'center',
    order: 4,
    visible: true,
    disabled: isPlaybackLoading.value,
    onClick: player.togglePlay,
  },
  {
    id: 'next',
    title: '下一首',
    icon: iconSkipForward as IconifyIcon,
    trigger: 'click',
    defaultPlacement: 'center',
    order: 5,
    visible: true,
    disabled: isPlaybackLoading.value,
    onClick: player.next,
  },
  {
    id: 'volume',
    title: '音量',
    iconComponent: markRaw(VolumeIcon),
    component: 'volume',
    trigger: 'click',
    defaultPlacement: 'center',
    order: 6,
    visible: true,
    onClick: () => {},
  },
  {
    id: 'speed',
    title: '倍速',
    icon: iconSpeedometer as IconifyIcon,
    component: 'speed',
    trigger: 'click',
    defaultPlacement: 'center',
    order: 7,
    visible: true,
    onClick: () => {},
  },
  {
    id: 'favorite',
    title: '收藏',
    icon: (isFavorite.value ? iconHeartFilled : iconHeart) as IconifyIcon,
    tooltip: favoriteText.value,
    defaultPlacement: 'left',
    order: 8,
    visible: true,
    disabled:
      !currentTrack.value ||
      !favoriteAvailable.value ||
      favoriteLoading.value ||
      favoriteBusy.value,
    active: isFavorite.value,
    onClick: async () => {
      await toggleFavorite();
    },
  },
  {
    id: 'add-to-playlist',
    title: '添加到',
    icon: iconPlaylistAdd as IconifyIcon,
    defaultPlacement: 'left',
    order: 10,
    visible: canAddToPlaylist.value,
    disabled: !canAddToPlaylist.value,
    onClick: handleOpenAddToPlaylist,
  },
  {
    id: 'comments',
    title: '详情及评论',
    icon: iconMessageCircle as IconifyIcon,
    defaultPlacement: 'left',
    order: 20,
    visible: Boolean(currentTrack.value),
    disabled: !currentTrack.value,
    onClick: goToComments,
  },
  {
    id: 'mv',
    title: '播放 MV',
    icon: iconBrandYoutube,
    defaultPlacement: 'left',
    order: 30,
    visible: hasCurrentTrackMv.value,
    disabled: !hasCurrentTrackMv.value,
    onClick: goToMv,
  },
  {
    id: 'share',
    title: '分享',
    icon: iconShare as IconifyIcon,
    defaultPlacement: 'more',
    order: 40,
    visible: canShareCurrentTrack.value,
    disabled: !canShareCurrentTrack.value,
    onClick: handleShareCurrentTrack,
  },
  {
    id: 'quality',
    title: '音质',
    iconComponent: markRaw(AudioWaveIcon),
    component: 'quality',
    trigger: 'click',
    defaultPlacement: 'right',
    order: 42,
    visible: true,
    onClick: () => {},
  },
  {
    id: 'effect',
    title: '音效',
    icon: iconSlidersHorizontal as IconifyIcon,
    component: 'effect',
    trigger: 'click',
    defaultPlacement: 'right',
    order: 44,
    visible: true,
    onClick: () => {},
  },
  {
    id: 'ab-loop',
    title: 'AB 循环',
    icon: iconRepeat as IconifyIcon,
    component: 'ab-loop',
    trigger: 'click',
    defaultPlacement: 'more',
    order: 45,
    visible: true,
    active: player.abLoop.enabled,
    disabled: !player.abLoop.available,
    badge: player.abLoop.enabled ? 'ON' : 'OFF',
    badgeTitle: 'AB 循环',
    badgeDefaultVisible: true,
    onClick: () => {},
  },
  {
    id: 'desktop-lyric',
    title: '桌面歌词',
    icon: iconTypography as IconifyIcon,
    tooltip: overlayToggles.desktopLyricHint.value,
    defaultPlacement: 'right',
    order: 50,
    visible: true,
    active: overlayToggles.desktopLyricEnabled.value,
    badge: overlayToggles.desktopLyricEnabled.value ? 'ON' : 'OFF',
    badgeTitle: '桌面歌词',
    badgeDefaultVisible: settingStore.showDesktopLyricStatus,
    onClick: () => void overlayToggles.toggleDesktopLyric(),
  },
  {
    id: 'desktop-wallpaper',
    title: '动态歌词壁纸',
    icon: iconImage as IconifyIcon,
    tooltip: overlayToggles.wallpaperHint.value,
    defaultPlacement: 'right',
    order: 51,
    // 桌面壁纸在 Windows / macOS / Linux X11 可用；主进程状态会校正平台能力。
    visible: overlayToggles.wallpaperSupported.value,
    active: overlayToggles.wallpaperEnabled.value,
    badge: overlayToggles.wallpaperEnabled.value ? 'ON' : 'OFF',
    badgeTitle: '动态歌词壁纸',
    badgeDefaultVisible: true,
    onClick: () => void overlayToggles.toggleWallpaper(),
  },
  {
    id: 'taskbar-lyric',
    title: '任务栏歌词',
    icon: iconLayoutBottombar as IconifyIcon,
    tooltip: overlayToggles.taskbarEnabled.value ? '关闭任务栏歌词' : '开启任务栏歌词',
    defaultPlacement: 'right',
    order: 52,
    visible: overlayToggles.taskbarSupported,
    active: overlayToggles.taskbarEnabled.value,
    badge: overlayToggles.taskbarEnabled.value ? 'ON' : 'OFF',
    badgeTitle: '任务栏歌词',
    badgeDefaultVisible: true,
    onClick: () => void overlayToggles.toggleTaskbar(),
  },
  {
    id: 'cast',
    title: '投放',
    icon: iconCast as IconifyIcon,
    component: 'cast',
    trigger: 'click',
    defaultPlacement: 'more',
    order: 55,
    visible: true,
    active: Boolean(isRemoteOutputActive.value),
    badge: isRemoteOutputActive.value ? 'ON' : null,
    badgeTitle: '投放状态',
    badgeDefaultVisible: true,
    onClick: () => {},
  },
  {
    id: 'queue',
    title: '播放队列',
    icon: iconList as IconifyIcon,
    defaultPlacement: 'right',
    order: 60,
    visible: true,
    badge: queueBadge.value,
    badgeTitle: '队列计数',
    badgeDefaultVisible: settingStore.showPlaylistCount,
    onClick: openQueue,
  },
  ...pluginPlayerBarActions.value,
]);

const resolvedPlayerBarActions = computed(() =>
  resolvePlayerBarActions(playerBarActions.value, settingStore.playerBarLayout),
);

const renderedPlayerBarActions = computed(() =>
  partitionPlayerBarActions(resolvedPlayerBarActions.value, actionCapacity.value),
);

const leftPlayerBarActions = computed(() => renderedPlayerBarActions.value.left);

const centerPlayerBarActions = computed(() => renderedPlayerBarActions.value.center);

const rightPlayerBarActions = computed(() => renderedPlayerBarActions.value.right);

const overflowPlayerBarActions = computed(() => renderedPlayerBarActions.value.overflow);

/** 按钮提示：空串表示这次不弹（菜单开着等场景），其余回落标题。 */
const actionTooltip = (item: { tooltip?: string; title?: string }) =>
  item.tooltip === '' ? '' : item.tooltip || item.title;

const activatePlayerBarAction = (item: ResolvedPlayerBarAction) => {
  if (item.disabled) return;
  void item.onClick();
};

const updateActionCapacity = () => {
  const barWidth = playerBarRef.value?.clientWidth ?? 0;
  const leftWidth = leftActionsRef.value?.parentElement?.clientWidth ?? 0;
  const measuredCenterWidth = centerAreaRef.value?.clientWidth ?? 0;
  const measuredRightWidth = rightActionsRef.value?.clientWidth ?? 0;
  const fallbackCenterWidth = Math.max(0, barWidth - leftWidth - measuredRightWidth - 64);
  const centerWidth =
    measuredCenterWidth >= 36 ? measuredCenterWidth : fallbackCenterWidth || measuredCenterWidth;
  const fallbackRightWidth = Math.max(0, barWidth - leftWidth - centerWidth - 64);
  const rightWidth = Math.max(measuredRightWidth, fallbackRightWidth);
  actionCapacity.value = {
    left: countPlayerBarActionSlots(leftWidth, 44, 28),
    center: countPlayerBarActionSlots(centerWidth, 0, 36),
    right: countPlayerBarActionSlots(rightWidth, 112, 36),
  };
};

useResizeObserver(
  [playerBarRef, leftActionsRef, centerAreaRef, rightActionsRef],
  updateActionCapacity,
);

// 上次写入的抽屉 CSS 变量组合，未变化时跳过写入（避免拖拽窗口时逐帧全文档 style recalc）
let lastDrawerVars: string | null = null;

const updateDrawerWidth = () => {
  const content = document.querySelector('.main-content') as HTMLElement | null;
  let contentVars: string | null = null;
  if (content) {
    const rect = content.getBoundingClientRect();
    contentVars = [
      Math.floor(content.clientWidth),
      Math.floor(rect.left),
      Math.floor(rect.top),
      Math.floor(content.clientHeight),
    ].join('|');
  }
  const playerBar = document.querySelector('.player-bar-container') as HTMLElement | null;
  const drawerOffset = playerBar ? Math.floor(playerBar.offsetHeight + 8) : null;
  const nextVars = contentVars && drawerOffset !== null ? `${contentVars}|${drawerOffset}` : null;
  if (!nextVars || nextVars === lastDrawerVars) return;
  lastDrawerVars = nextVars;
  if (contentVars) {
    const [width, left, top, height] = contentVars.split('|').map(Number);
    document.documentElement.style.setProperty('--drawer-content-width', `${width}px`);
    document.documentElement.style.setProperty('--drawer-content-left', `${left}px`);
    document.documentElement.style.setProperty('--drawer-content-top', `${top}px`);
    document.documentElement.style.setProperty('--drawer-content-height', `${height}px`);
  }
  if (drawerOffset !== null) {
    document.documentElement.style.setProperty('--drawer-bottom-offset', `${drawerOffset}px`);
  }
};

// window resize 的统一入口：rAF 合并同帧多次触发，
// 原先三个独立 handler（跑马灯/抽屉宽度/操作容量）每帧至多各执行一次
let resizeFrame: number | null = null;
const handleWindowResize = () => {
  if (resizeFrame !== null) return;
  resizeFrame = window.requestAnimationFrame(() => {
    resizeFrame = null;
    checkMarquee();
    updateDrawerWidth();
    updateActionCapacity();
  });
};

// Marquee logic
const songInfoRef = ref<HTMLElement | null>(null);
const isMarqueeActive = ref(false);
const marqueeDistance = ref('0px');
const MARQUEE_MAX_SCROLL_PX = 180;
const MARQUEE_ITERATIONS = 2;
let marqueeStopTimer: number | null = null;

const stopMarquee = () => {
  isMarqueeActive.value = false;
  if (marqueeStopTimer) {
    window.clearTimeout(marqueeStopTimer);
    marqueeStopTimer = null;
  }
};

const startMarquee = () => {
  if (!songInfoRef.value) return;
  const container = songInfoRef.value.parentElement;
  if (!container) return;
  const overflow = Math.max(0, songInfoRef.value.scrollWidth - container.clientWidth);
  const travelDistance = Math.min(overflow, MARQUEE_MAX_SCROLL_PX);
  if (overflow <= 8 || travelDistance <= 8) {
    stopMarquee();
    return;
  }
  marqueeDistance.value = `${travelDistance}px`;
  isMarqueeActive.value = true;
  // 动画播放 N 次后自动停止（10s 一次循环）
  if (marqueeStopTimer) window.clearTimeout(marqueeStopTimer);
  marqueeStopTimer = window.setTimeout(() => {
    marqueeStopTimer = null;
    isMarqueeActive.value = false;
  }, 10000 * MARQUEE_ITERATIONS);
};

const checkMarquee = () => {
  startMarquee();
};

const handleSongInfoHover = () => {
  // hover 时如果动画已停止，重新启动
  if (!isMarqueeActive.value) {
    startMarquee();
  }
};

watch(
  () => [currentTrack.value?.id, currentTrack.value?.name, currentTrack.value?.artist],
  async () => {
    await nextTick();
    checkMarquee();
  },
  { immediate: true },
);

onMounted(() => {
  window.addEventListener('resize', handleWindowResize);
  checkMarquee();
  updateDrawerWidth();
  updateActionCapacity();
  void nextTick(updateActionCapacity);
});

onUnmounted(() => {
  window.removeEventListener('resize', handleWindowResize);
  if (resizeFrame !== null) window.cancelAnimationFrame(resizeFrame);
  stopMarquee();
});
</script>

<template>
  <div class="player-bar-container w-full shrink-0 z-1000" data-toast-anchor="main-player">
    <footer
      ref="playerBarRef"
      class="player-bar w-full flex items-center justify-between gap-3 select-none no-drag transition-all duration-300"
    >
      <!-- 1. 左侧：歌曲信息 - 弹性增长 -->
      <div
        class="player-bar-info flex-1 flex items-center gap-3 min-w-30 max-w-[320px] overflow-hidden"
      >
        <div
          data-player-cover
          class="relative w-14 h-14 shrink-0 cursor-pointer group rounded-media overflow-hidden bg-[var(--control-muted-bg)]"
          @click="navigateToLyric"
          @pointerenter="preloadLyricView"
          @pointerdown="preloadLyricView"
        >
          <Cover
            v-if="currentTrack"
            :url="currentTrack.coverUrl"
            :size="200"
            :width="56"
            :height="56"
            class="player-track-cover"
          />
          <div v-else class="w-full h-full flex items-center justify-center text-text-main/30">
            <Icon :icon="iconMusic" width="24" height="24" />
          </div>
        </div>
        <div class="flex flex-col min-w-0 flex-1 h-full py-1">
          <div class="relative w-full overflow-hidden h-6 flex items-center">
            <div
              ref="songInfoRef"
              class="player-song-info whitespace-nowrap transition-transform flex items-center gap-1 min-w-max"
              :class="{ 'marquee-animation': isMarqueeActive }"
              :style="{ '--marquee-distance': marqueeDistance }"
              @mouseenter="handleSongInfoHover"
            >
              <span
                v-tooltip="isCurrentAlbumClickable ? '查看专辑' : ''"
                class="text-[14px] font-bold text-text-main cursor-pointer transition-colors"
                :class="{ 'hover:text-primary-text': isCurrentAlbumClickable }"
                @click="goToCurrentAlbum"
              >
                {{ currentTrack ? currentTrack.name : '未在播放' }}
              </span>
              <span v-if="currentTrack" class="text-[14px] text-text-secondary mx-0.5">-</span>
              <div v-if="currentTrack" class="flex items-center">
                <template
                  v-for="(artist, index) in artistList"
                  :key="`${artist.id ?? artist.name}:${index}`"
                >
                  <span
                    class="text-[13px] transition-colors"
                    :class="
                      isArtistClickable(artist)
                        ? 'text-text-secondary hover:text-primary-text cursor-pointer'
                        : 'text-text-secondary'
                    "
                    @click="isArtistClickable(artist) && goToArtist(artist)"
                  >
                    {{ artist.name }}
                  </span>
                  <span
                    v-if="index < artistList.length - 1"
                    class="text-[13px] text-text-secondary mx-0.5"
                    >/</span
                  >
                </template>
              </div>
            </div>
          </div>
          <div
            ref="leftActionsRef"
            class="player-bar-left-actions player-bar-action-strip flex items-center gap-1.5 mt-1 h-7"
          >
            <template v-for="item in leftPlayerBarActions" :key="item.key">
              <PlayModePopover v-if="item.component === 'play-mode'" />
              <SleepTimerPopover v-else-if="item.component === 'sleep-timer'" />
              <VolumePopover v-else-if="item.component === 'volume'" variant="bar" />
              <SpeedPopover v-else-if="item.component === 'speed'" />
              <QualityPopover v-else-if="item.component === 'quality'" />
              <EffectPopover v-else-if="item.component === 'effect'" />
              <AbLoopPopover
                v-else-if="item.component === 'ab-loop'"
                :show-badge="Boolean(item.visibleBadge)"
              />
              <CastPopover
                v-else-if="item.component === 'cast'"
                :show-badge="Boolean(item.visibleBadge)"
              />
              <div v-else class="playerbar-action-anchor playerbar-left-action-anchor">
                <Button
                  variant="unstyled"
                  size="none"
                  class="playback-action relative p-0.5 transition-all hover:scale-110 active:scale-90"
                  :class="{
                    'is-active': item.active,
                    'is-favorite': item.key === 'favorite' && item.active,
                  }"
                  :disabled="item.disabled"
                  :tooltip="actionTooltip(item)"
                  :aria-label="item.tooltip || item.title"
                  @click="activatePlayerBarAction(item)"
                >
                  <PlayerBarActionIcon :item="item" :width="20" :height="20" />
                  <Badge
                    v-if="item.visibleBadge"
                    :count="item.visibleBadge"
                    :tone="getPlayerBarBadgeTone(item.key, item.visibleBadge)"
                    placement="floating"
                    class="playerbar-action-badge"
                  />
                </Button>
              </div>
            </template>
            <div
              v-tooltip="'云盘歌曲'"
              v-if="currentTrack?.source === 'cloud'"
              class="text-[var(--icon-main)]"
            >
              <Icon :icon="iconCloud" width="20" height="20" />
            </div>
          </div>
        </div>
      </div>
      <!-- 2. 中间：播放控制 & 进度条 - 核心弹性区域 -->
      <div
        ref="centerAreaRef"
        class="player-bar-center flex-[1.5] flex flex-col items-center justify-center gap-1 min-w-37.5"
      >
        <div class="player-bar-action-strip flex items-center justify-center gap-1.5 h-10">
          <template v-for="item in centerPlayerBarActions" :key="item.key">
            <PlayModePopover v-if="item.component === 'play-mode'" />
            <SleepTimerPopover v-else-if="item.component === 'sleep-timer'" />
            <VolumePopover v-else-if="item.component === 'volume'" variant="bar" />
            <SpeedPopover v-else-if="item.component === 'speed'" />
            <QualityPopover v-else-if="item.component === 'quality'" />
            <EffectPopover v-else-if="item.component === 'effect'" />
            <AbLoopPopover
              v-else-if="item.component === 'ab-loop'"
              :show-badge="Boolean(item.visibleBadge)"
            />
            <CastPopover
              v-else-if="item.component === 'cast'"
              :show-badge="Boolean(item.visibleBadge)"
            />
            <div v-else class="playerbar-action-anchor">
              <Button
                variant="unstyled"
                size="none"
                :class="[
                  item.id === 'play-toggle'
                    ? 'playback-action relative player-toggle w-9.5 h-9.5 rounded-full flex items-center justify-center hover:scale-110 hover:text-primary-text active:scale-95 transition-all border'
                    : 'playback-action relative p-2 transition-all hover:scale-110 active:scale-90',
                  {
                    'is-active': item.active,
                    'is-favorite': item.key === 'favorite' && item.active,
                  },
                  {
                    'player-step-busy': isPlaybackLoading && ['previous', 'next'].includes(item.id),
                    'is-loading': isPlaybackLoading && item.id === 'play-toggle',
                  },
                ]"
                :disabled="item.disabled && item.id !== 'play-toggle'"
                :tooltip="actionTooltip(item)"
                :aria-label="item.tooltip || item.title"
                :aria-busy="item.id === 'play-toggle' ? isPlaybackLoading : undefined"
                @click="activatePlayerBarAction(item)"
              >
                <span
                  v-if="item.id === 'play-toggle' && isPlaybackLoading"
                  class="player-toggle-spinner"
                  aria-hidden="true"
                >
                </span>
                <PlayerBarActionIcon
                  v-else
                  :item="item"
                  :width="20"
                  :height="20"
                  :class="item.id === 'play-toggle' && !player.isPlaying ? 'ml-0.5' : undefined"
                />
                <Badge
                  v-if="item.visibleBadge"
                  :count="item.visibleBadge"
                  :tone="getPlayerBarBadgeTone(item.key, item.visibleBadge)"
                  placement="floating"
                  class="playerbar-action-badge"
                />
              </Button>
            </div>
          </template>
        </div>
        <!-- 进度条系统：独立子组件，currentTime 高频更新不触发 PlayerBar 整体重渲染 -->
        <PlayerProgress />
      </div>
      <!-- 3. 右侧：功能选项 - 弹性增长 -->
      <div
        ref="rightActionsRef"
        class="player-bar-actions player-actions player-bar-action-strip flex-1 flex justify-end items-center gap-1 min-w-30 max-w-[320px]"
      >
        <template v-for="item in rightPlayerBarActions" :key="item.key">
          <PlayModePopover v-if="item.component === 'play-mode'" />
          <SleepTimerPopover v-else-if="item.component === 'sleep-timer'" />
          <VolumePopover v-else-if="item.component === 'volume'" variant="bar" />
          <SpeedPopover v-else-if="item.component === 'speed'" />
          <QualityPopover v-else-if="item.component === 'quality'" />
          <EffectPopover v-else-if="item.component === 'effect'" />
          <AbLoopPopover
            v-else-if="item.component === 'ab-loop'"
            :show-badge="Boolean(item.visibleBadge)"
          />
          <CastPopover
            v-else-if="item.component === 'cast'"
            :show-badge="Boolean(item.visibleBadge)"
          />
          <div v-else class="playerbar-action-anchor">
            <Button
              variant="unstyled"
              size="none"
              class="playback-action relative p-2 transition-all hover:scale-110 active:scale-90"
              :class="{
                'is-active': item.active,
                'is-favorite': item.key === 'favorite' && item.active,
              }"
              :disabled="item.disabled"
              :tooltip="actionTooltip(item)"
              :aria-label="item.tooltip || item.title"
              @click="activatePlayerBarAction(item)"
            >
              <PlayerBarActionIcon :item="item" :width="20" :height="20" />
              <Badge
                v-if="item.visibleBadge"
                :count="item.visibleBadge"
                :tone="getPlayerBarBadgeTone(item.key, item.visibleBadge)"
                placement="floating"
                class="playerbar-action-badge"
              />
            </Button>
          </div>
        </template>
        <PlayerBarMoreMenu
          :items="resolvedPlayerBarActions"
          :menu-items="overflowPlayerBarActions"
          :badges="playerBarBadgeControls"
        />
      </div>
    </footer>
  </div>
  <PlayerQueueDrawer v-model:open="isQueueDrawerOpen" />
  <AddToPlaylistDialog
    v-model:open="showAddToPlaylistDialog"
    :playbackQueues="addToPlaybackQueues"
    :playlists="createdPlaylists"
    :songs="addToPlaylistTrack ? [addToPlaylistTrack] : []"
    :loading="isPlaylistLoading"
    @selectQueue="handleAddToQueue"
    :addPlaylist="handleSelectPlaylist"
  />
</template>

<style scoped>
.player-track-cover :deep(.cover-img) {
  transition:
    transform 0.5s,
    opacity var(--motion-duration-normal) var(--motion-ease-standard);
}

.group:hover .player-track-cover :deep(.cover-img) {
  transform: scale(1.1);
}

@media (prefers-reduced-motion: reduce) {
  .player-track-cover :deep(.cover-img) {
    transition: none;
  }
}

.player-song-info {
  will-change: transform;
}

.marquee-animation {
  animation: marquee 10s linear infinite;
}

@keyframes marquee {
  0%,
  12% {
    transform: translateX(0);
  }
  88%,
  100% {
    transform: translateX(calc(var(--marquee-distance, 0px) * -1));
  }
}

.player-bar {
  min-height: 88px;
  padding: 10px 18px;
  background: transparent;
  border: 0;
  border-radius: inherit;
  box-shadow: none;
  transition:
    background-color 0.3s ease,
    border-color 0.3s ease;
}

.player-bar-container {
  container-type: inline-size;
  container-name: player-bar;
}

/* 极窄可用宽度（如窄窗口展开侧边栏）：隐藏左侧歌曲信息，避免三栏最小宽度把右侧操作区挤出窗口；
   对应操作会按现有容量算法自动收进「更多」菜单。 */
@container player-bar (max-width: 430px) {
  .player-bar {
    gap: 8px;
    padding: 8px 12px;
  }
  .player-bar-info {
    display: none;
  }
  .player-bar-center {
    min-width: 0;
  }
  .player-bar-actions {
    min-width: 0;
  }
}

.player-actions {
  padding-right: 6px;
}

.player-bar-left-actions {
  --player-bar-action-size: 28px;
}

.playerbar-action-anchor {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--player-bar-action-size);
  height: var(--player-bar-action-size);
  flex: 0 0 var(--player-bar-action-size);
}

.playerbar-action-anchor.playerbar-left-action-anchor {
  width: 28px;
  height: 28px;
  flex-basis: 28px;
}

.player-bar-action-strip :deep(.player-toggle) {
  width: 38px;
  height: 38px;
  flex-basis: 38px;
}

.player-toggle {
  background-color: var(--control-muted-bg);
  border-color: transparent;
}

.player-toggle-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid currentColor;
  border-top-color: transparent;
  border-radius: 999px;
  animation: player-toggle-spin 0.8s linear infinite;
}

.player-step-busy {
  opacity: 0.75;
}

@keyframes player-toggle-spin {
  to {
    transform: rotate(360deg);
  }
}

:global(.dark) .player-toggle {
  background-color: var(--control-hover-bg);
  border-color: transparent;
  box-shadow: none;
}
</style>
