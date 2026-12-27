<script setup lang="ts">
import { vTooltip } from '@/components/ui/tooltip';
import '@/layouts/playerBarActionStrip.css';
/**
 * 歌词页底部播放控制栏
 * 复刻 PlayerBar 三栏布局：左侧歌曲信息+操作、中间播放控制+进度条、右侧功能按钮
 * 沉浸在页面底部，不浮动
 */
import { markRaw, computed, ref, useSlots } from 'vue';
import { useResizeObserver } from '@vueuse/core';
import type { IconifyIcon } from '@iconify/types';
import { SliderTrack, SliderRange, SliderThumb } from 'reka-ui';
import SliderRoot from '@/components/ui/SliderRoot.vue';
import { usePlayerControls } from '@/composables/usePlayerControls';
import { useDeferredSeek } from '@/composables/useDeferredSeek';
import { usePlaybackProgressStatus } from '@/composables/usePlaybackProgressStatus';
import { useProgressPreview } from '@/composables/useProgressPreview';
import { useLyricSeekSnap } from '@/composables/useLyricSeekSnap';
import { useSnappedSeek } from '@/composables/useSnappedSeek';
import ProgressPreviewTooltip from '@/components/player/ProgressPreviewTooltip.vue';
import AbLoopProgressOverlay from '@/components/player/AbLoopProgressOverlay.vue';
import LiveStatusDot from '@/components/player/LiveStatusDot.vue';
import { useSettingStore } from '@/stores/setting';
import { useOverlayToggles } from '@/composables/useOverlayToggles';
import { useToastStore } from '@/stores/toast';
import Button from '@/components/ui/Button.vue';
import Badge from '@/components/ui/Badge.vue';
import { getPlayerBarBadgeTone } from '@/layouts/playerBarActions';
import BarrageIcon from '@/components/ui/BarrageIcon.vue';
import PlayerBarActionIcon from '@/layouts/PlayerBarActionIcon.vue';
import AudioWaveIcon from '@/components/ui/AudioWaveIcon.vue';
import VolumeIcon from '@/components/player/VolumeIcon.vue';
import SpeedPopover from '@/components/player/SpeedPopover.vue';
import PlayModePopover from '@/components/player/PlayModePopover.vue';
import SleepTimerPopover from '@/components/player/SleepTimerPopover.vue';
import QualityPopover from '@/components/player/QualityPopover.vue';
import EffectPopover from '@/components/player/EffectPopover.vue';
import AbLoopPopover from '@/components/player/AbLoopPopover.vue';
import VolumePopover from '@/components/player/VolumePopover.vue';
import CastPopover from '@/components/player/CastPopover.vue';
import ProgressBusyOverlay from '@/components/player/ProgressBusyOverlay.vue';
import PlayerBarMoreMenu from '@/layouts/PlayerBarMoreMenu.vue';
import {
  countPlayerBarActionSlots,
  partitionPlayerBarActions,
  resolvePlayerBarActions,
  type PlayerBarAction,
  type PlayerBarPlacementCapacity,
  type ResolvedPlayerBarAction,
} from '@/layouts/playerBarActions';
import { playerbarItems } from '@/plugins/playerbar';
import { useOutputStore } from '@/stores/output';
import { kugouVerificationState } from '@/utils/kugouVerification';
import {
  iconPause,
  iconPlay,
  iconSkipBack,
  iconSkipForward,
  iconHeart,
  iconHeartFilled,
  iconList,
  iconPlaylistAdd,
  iconTypography,
  iconLayoutBottombar,
  iconImage,
  iconMessageCircle,
  iconShare,
  iconShirt,
  iconMoon,
  iconSpeedometer,
  iconSlidersHorizontal,
  iconRepeat,
  iconCast,
  iconBrandYoutube,
} from '@/icons';

const emit = defineEmits<{
  (e: 'openQueue'): void;
  (e: 'openComment'): void;
  (e: 'openAddToPlaylist'): void;
  (e: 'openSkins'): void;
}>();

const settingStore = useSettingStore();
const overlayToggles = useOverlayToggles();
const toastStore = useToastStore();
const outputStore = useOutputStore();
const slots = useSlots();

const {
  player: playerStore,
  currentTrack,
  isFavorite,
  favoriteAvailable,
  favoriteLoading,
  favoriteBusy,
  favoriteText,
  toggleFavorite,
  playModeLabel,
  playModeIcon,
  queueCount,
  canAddToPlaylist,
  hasCurrentTrackMv,
  goToMv,
  canShareCurrentTrack,
  handleShareCurrentTrack,
} = usePlayerControls();
const dragSeekSnap = useLyricSeekSnap(() => playerStore.duration);

const lyricBarRef = ref<HTMLElement | null>(null);
const leftActionsRef = ref<HTMLElement | null>(null);
const centerAreaRef = ref<HTMLElement | null>(null);
const rightActionsRef = ref<HTMLElement | null>(null);
const actionCapacity = ref<PlayerBarPlacementCapacity>({
  left: 3,
  center: 7,
  right: 4,
});
const isPlaybackLoading = computed(() => playerStore.playbackIsLoading);
const { isBusy: isProgressBusy, ariaLabel: progressAriaLabel } = usePlaybackProgressStatus(
  () => playerStore.playbackProgressBusyReason,
);
const {
  pendingSeekTime,
  isDragging: isDraggingSeek,
  progressValue,
  handleStart: handleSeekStart,
  handleValueUpdate: handleSeek,
  handleCommit: handleSeekCommit,
  handleEnd: handleSeekEnd,
  handleCancel: handleSeekCancel,
} = useDeferredSeek({
  getCurrentTime: () => playerStore.currentTime,
  seek: (time) => playerStore.seek(time),
  disabled: () => Boolean(playerStore.seekDisabledReason),
});

// hover 预览：指针位置实时换算时间与歌词（拖动时跟随待提交的 seek 目标）
const progressSliderRef = ref<InstanceType<typeof SliderRoot> | null>(null);
const {
  anchorEl: progressPreviewAnchor,
  previewAnchorX: progressPreviewAnchorX,
  visible: isProgressPreviewVisible,
  previewTime: progressPreviewTime,
  previewPercent: progressPreviewPercent,
  previewRow: progressPreviewRow,
  handlePointerEnter: handleProgressPointerEnter,
  handlePointerMove: handleProgressPointerMove,
  handlePointerLeave: handleProgressPointerLeave,
} = useProgressPreview({
  anchorSource: progressSliderRef,
  getDuration: () => playerStore.duration,
  pendingSeekTime,
  isDragging: isDraggingSeek,
  resolveSnap: dragSeekSnap.resolveSnap,
});

// 拖动且命中歌词句首时，滑块的已播填充与拇指一起吸附到目标句首（与 Next 的 horizontalPosition 一致）。
const {
  sliderValue: progressSliderValue,
  commit: handleSeekCommitWithSnap,
  pointerUp: handleSeekPointerUp,
} = useSnappedSeek({
  pendingSeekTime,
  isDragging: isDraggingSeek,
  progressValue,
  resolveSnap: dragSeekSnap.resolveSnap,
  snapEnabled: dragSeekSnap.enabled,
  handleCommit: handleSeekCommit,
  handleEnd: handleSeekEnd,
});

const handleCopySongInfo = async () => {
  const track = currentTrack.value;
  if (!track) return;
  const title = track.name || '';
  const artist = track.artist || '';
  const text = artist ? `${title} - ${artist}` : title;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toastStore.success('已复制歌曲信息');
  } catch {
    toastStore.warning('复制失败');
  }
};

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
    onClick: playerStore.prev,
  },
  {
    id: 'play-toggle',
    title: playerStore.isPlaying ? '暂停' : '播放',
    icon: (playerStore.isPlaying ? iconPause : iconPlay) as IconifyIcon,
    trigger: 'click',
    defaultPlacement: 'center',
    order: 4,
    visible: true,
    disabled: isPlaybackLoading.value,
    onClick: playerStore.togglePlay,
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
    onClick: playerStore.next,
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
    onClick: () => emit('openAddToPlaylist'),
  },
  {
    id: 'comments',
    title: '评论',
    icon: iconMessageCircle as IconifyIcon,
    defaultPlacement: 'left',
    order: 20,
    visible: Boolean(currentTrack.value),
    disabled: !currentTrack.value,
    onClick: () => emit('openComment'),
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
    id: 'barrage',
    title: '弹幕',
    iconComponent: markRaw(BarrageIcon),
    component: 'barrage',
    trigger: 'click',
    defaultPlacement: 'left',
    order: 32,
    visible: Boolean(slots.barrage),
    disabled: !currentTrack.value?.hash || kugouVerificationState.open,
    active: settingStore.lyricBarrageEnabled,
    tooltip: settingStore.lyricBarrageEnabled
      ? '弹幕已开启 · 设置与发送'
      : '弹幕已关闭 · 设置与发送',
    onClick: () => {},
  },
  {
    id: 'lyric-skins',
    title: '换肤',
    icon: iconShirt as IconifyIcon,
    defaultPlacement: 'right',
    order: 35,
    visible: true,
    onClick: () => emit('openSkins'),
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
    active: playerStore.abLoop.enabled,
    disabled: !playerStore.abLoop.available,
    badge: playerStore.abLoop.enabled ? 'ON' : 'OFF',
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
    onClick: () => emit('openQueue'),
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
  const barWidth = lyricBarRef.value?.clientWidth ?? 0;
  const leftWidth = leftActionsRef.value?.parentElement?.clientWidth ?? 0;
  const measuredCenterWidth = centerAreaRef.value?.clientWidth ?? 0;
  const measuredRightWidth = rightActionsRef.value?.clientWidth ?? 0;
  const fallbackCenterWidth = Math.max(0, barWidth - leftWidth - measuredRightWidth - 56);
  const centerWidth =
    measuredCenterWidth >= 36 ? measuredCenterWidth : fallbackCenterWidth || measuredCenterWidth;
  const fallbackRightWidth = Math.max(0, barWidth - leftWidth - centerWidth - 56);
  const rightWidth = Math.max(measuredRightWidth, fallbackRightWidth);
  actionCapacity.value = {
    left: countPlayerBarActionSlots(leftWidth, slots.barrage ? 12 : 36, 28),
    center: countPlayerBarActionSlots(centerWidth, 0, 36),
    right: countPlayerBarActionSlots(rightWidth, 112, 36),
  };
};

useResizeObserver(
  [lyricBarRef, leftActionsRef, centerAreaRef, rightActionsRef],
  updateActionCapacity,
);
</script>

<template>
  <footer ref="lyricBarRef" class="lyric-bar" data-toast-anchor="lyric-player">
    <!-- 进度条：横跨控制栏顶部，左右贴边 -->
    <div class="bar-progress-top">
      <!-- 直播流：无时长、不可 seek，进度条换成 live 状态点（红=异常 黄=缓冲 绿=正常） -->
      <div v-if="playerStore.isLiveStream" class="bar-live-dot-wrap">
        <LiveStatusDot />
      </div>
      <SliderRoot
        v-else
        ref="progressSliderRef"
        :model-value="progressSliderValue"
        :disabled="Boolean(playerStore.seekDisabledReason)"
        :title="playerStore.seekDisabledReason || undefined"
        :max="playerStore.duration || 100"
        :step="0.1"
        :aria-busy="isProgressBusy"
        :aria-label="progressAriaLabel"
        class="bar-slider-top echo-slider echo-slider-progress group/progress"
        :data-dragging="isDraggingSeek"
        @update:model-value="handleSeek"
        @pointerdown.capture="handleSeekStart"
        @value-commit="handleSeekCommitWithSnap"
        @pointerup="handleSeekPointerUp"
        @pointercancel="handleSeekCancel"
        @pointerenter="handleProgressPointerEnter"
        @pointermove="handleProgressPointerMove"
        @pointerleave="handleProgressPointerLeave"
      >
        <SliderTrack class="echo-slider-track">
          <div class="bar-climax-layer">
            <template
              v-for="(mark, index) in playerStore.climaxMarks"
              :key="`${mark.start}-${index}`"
            >
              <span
                class="bar-climax-tick"
                :style="{ left: `calc(${(mark.start * 100).toFixed(3)}% - 1px)` }"
              >
              </span>
              <span
                v-if="mark.end > mark.start"
                class="bar-climax-tick"
                :style="{ left: `calc(${(mark.end * 100).toFixed(3)}% - 1px)` }"
              >
              </span>
            </template>
          </div>
          <SliderRange class="echo-slider-range">
            <ProgressBusyOverlay v-if="isProgressBusy" />
          </SliderRange>
        </SliderTrack>
        <SliderThumb class="echo-slider-thumb" :aria-label="progressAriaLabel" />
        <AbLoopProgressOverlay :loop="playerStore.abLoop" :duration="playerStore.duration" />
      </SliderRoot>
      <!-- hover 预览：时间 + 命中的歌词行 -->
      <ProgressPreviewTooltip
        :visible="
          isProgressPreviewVisible && !playerStore.isLiveStream && !playerStore.seekDisabledReason
        "
        :anchor="progressPreviewAnchor"
        :percent="progressPreviewPercent"
        :pointer-x="progressPreviewAnchorX"
        :time="progressPreviewTime"
        :duration="playerStore.duration"
        :snapped-row="progressPreviewRow"
      />
    </div>
    <!-- 主控制区域 -->
    <div class="bar-main">
      <!-- 1. 左侧：歌曲信息 + 操作按钮 -->
      <div class="bar-left">
        <!-- 歌曲信息 + 操作 -->
        <div class="bar-song-info">
          <div
            v-tooltip="'点击复制歌曲信息'"
            class="bar-song-text bar-song-clickable"
            @click="handleCopySongInfo"
          >
            <span class="bar-song-title">{{ currentTrack?.name || '未在播放' }}</span>
            <span v-if="currentTrack" class="bar-song-sep">-</span>
            <span v-if="currentTrack" class="bar-song-artist">{{ currentTrack.artist }}</span>
          </div>
          <div
            ref="leftActionsRef"
            class="bar-song-actions player-bar-action-strip bar-song-action-strip"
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
                variant="lyric"
                :show-badge="Boolean(item.visibleBadge)"
              />
              <slot v-else-if="item.component === 'barrage'" name="barrage" />
              <div v-else class="bar-action-anchor">
                <Button
                  variant="unstyled"
                  size="none"
                  class="playback-action relative bar-action-btn"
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
            <slot name="song-actions" />
          </div>
        </div>
      </div>
      <!-- 2. 中间：播放控制 -->
      <div ref="centerAreaRef" class="bar-center">
        <!-- 播放控制按钮 -->
        <div class="bar-controls player-bar-action-strip">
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
              variant="lyric"
              :show-badge="Boolean(item.visibleBadge)"
            />
            <slot v-else-if="item.component === 'barrage'" name="barrage" />
            <div v-else class="bar-action-anchor">
              <Button
                variant="unstyled"
                size="none"
                :class="[
                  'playback-action relative',
                  item.id === 'play-toggle' ? 'bar-play-btn' : 'bar-ctrl-btn',
                  {
                    'is-active': item.active,
                    'is-favorite': item.key === 'favorite' && item.active,
                    'is-busy': isPlaybackLoading && ['previous', 'next'].includes(item.id),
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
                  class="bar-play-spinner"
                  aria-hidden="true"
                >
                </span>
                <PlayerBarActionIcon
                  v-else
                  :item="item"
                  :width="20"
                  :height="20"
                  :class="
                    item.id === 'play-toggle' && !playerStore.isPlaying ? 'ml-0.5' : undefined
                  "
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
      </div>
      <!-- 3. 右侧：功能选项 -->
      <div ref="rightActionsRef" class="bar-right player-bar-action-strip">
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
            variant="lyric"
            :show-badge="Boolean(item.visibleBadge)"
          />
          <slot v-else-if="item.component === 'barrage'" name="barrage" />
          <div v-else class="bar-action-anchor">
            <Button
              variant="unstyled"
              size="none"
              class="playback-action relative bar-func-btn"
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
        >
          <template #floating-action="{ item, close }">
            <slot
              v-if="item.component === 'barrage'"
              name="barrage"
              :open="true"
              :on-update-open="(value: boolean) => !value && close()"
            />
          </template>
        </PlayerBarMoreMenu>
      </div>
    </div>
  </footer>
</template>

<style scoped>
.lyric-bar {
  width: 100%;
  display: flex;
  flex-direction: column;
  user-select: none;
  flex-shrink: 0;
  background: transparent;
  position: relative;
  z-index: 5;
}

/* 顶部进度条 */
.bar-progress-top {
  width: 100%;
  position: relative;
  overflow: visible;
  z-index: 10;
}

.bar-live-dot-wrap {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.bar-slider-top {
  position: relative;
  display: flex;
  align-items: center;
  user-select: none;
  touch-action: none;
  width: 100%;
  height: 16px;
  cursor: pointer;
}

.bar-climax-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.bar-climax-tick {
  position: absolute;
  top: calc(50% - 3px);
  width: 2px;
  height: 6px;
  border-radius: 1px;
  background: var(--color-primary);
  opacity: 0.78;
}

/* 主控制区域 */
.bar-main {
  width: 100%;
  height: 72px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  padding: 0 16px;
  gap: 12px;
}

/* 1. 左侧 */
.bar-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  overflow: hidden;
}

.bar-song-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
  gap: 4px;
  padding: 4px 0;
}

.bar-song-text {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow: hidden;
  white-space: nowrap;
  min-width: 0;
}

.bar-song-title {
  display: block;
  flex: 0 1 auto;
  min-width: 0;
  max-width: calc(100% - 16px);
  font-size: 14px;
  font-weight: 700;
  color: var(--color-text-main);
  overflow: hidden;
  text-overflow: ellipsis;
}

.bar-song-sep {
  font-size: 14px;
  color: var(--color-text-secondary);
  flex-shrink: 0;
}

.bar-song-artist {
  display: block;
  flex: 1 10 auto;
  font-size: 13px;
  color: var(--color-text-secondary);
  min-width: 0;
  max-width: 52%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bar-song-clickable {
  cursor: pointer;
  transition: color 0.2s ease;
}

.bar-song-clickable:hover {
  color: var(--color-primary-text);
}

.bar-song-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

/* 2. 中间 */
.bar-center {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: max-content;
}

.bar-controls {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 40px;
}

.bar-song-action-strip {
  --player-bar-action-size: 28px;
}

.player-bar-action-strip :deep(.bar-play-btn) {
  width: 38px;
  height: 38px;
  flex-basis: 38px;
}

.bar-ctrl-btn.is-busy {
  opacity: 0.75;
}

.bar-play-btn {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--control-muted-bg);
  border: 1px solid transparent;
  transition: all 0.2s ease;
}

.bar-play-btn:hover {
  transform: scale(1.1);
  background: var(--control-hover-bg);
}

.bar-play-btn:active {
  transform: scale(0.95);
}

.bar-play-btn.is-loading {
  background: var(--control-hover-bg);
}

.bar-play-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid currentColor;
  border-top-color: transparent;
  border-radius: 999px;
  animation: bar-play-spin 0.8s linear infinite;
}

@keyframes bar-play-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 3. 右侧 */
.bar-action-anchor {
  position: relative;
  flex: 0 0 var(--player-bar-action-size);
  width: var(--player-bar-action-size);
  height: var(--player-bar-action-size);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.bar-right {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding-right: 6px;
}
</style>

<style>
.is-portrait .lyric-bar {
  border-top-color: transparent;
}

/* 确保弹出层在歌词页之上 */
body:has(.lyric-page) [data-radix-popper-content-wrapper] {
  z-index: 1500 !important;
}
</style>
