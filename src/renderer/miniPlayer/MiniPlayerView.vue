<script setup lang="ts">
import { DEFAULT_THEME_ACCENT } from '../../shared/themePalette';
import { independentWindowColorVariables } from '@/theme/colors';

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { SliderTrack, SliderRange, SliderThumb } from 'reka-ui';
import SliderRoot from '@/components/ui/SliderRoot.vue';
import Cover from '@/components/ui/Cover.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import ProgressBusyOverlay from '@/components/player/ProgressBusyOverlay.vue';
import AbLoopProgressOverlay from '@/components/player/AbLoopProgressOverlay.vue';
import LiveStatusDot from '@/components/player/LiveStatusDot.vue';
import MiniLyricPanel from './MiniLyricPanel.vue';
import { useVirtualList } from '@/composables/useVirtualList';
import { usePlaybackProgressStatus } from '@/composables/usePlaybackProgressStatus';
import { useDeferredSeek } from '@/composables/useDeferredSeek';
import { useSnappedSeek } from '@/composables/useSnappedSeek';
import { isLyricLineFiltered } from '@/utils/lyricFilter';
import { resolveLyricSnapTargetMs } from '@/utils/lyricSnap';
import {
  iconHeart,
  iconHeartFilled,
  iconMusic,
  iconPause,
  iconPinned,
  iconPlay,
  iconSkipBack,
  iconSkipForward,
  iconList,
  iconSquare,
  iconTypography,
  iconVolume1,
  iconVolume2,
  iconVolume3,
  iconX,
} from '@/icons';
import type {
  MiniPlayerAppearancePayload,
  MiniPlayerCommand,
  MiniPlayerExpandDirection,
  MiniPlayerLyricPayload,
  MiniPlayerPlaybackPayload,
  MiniPlayerQueuePayload,
  MiniPlayerQueueTrack,
  MiniPlayerSnapshot,
} from '../../shared/miniPlayer';
import { MINI_PLAYER_DIMENSIONS } from '../../shared/miniPlayer';
import { buildPlaybackClockSnapshot, normalizePlayerVolume } from '../../shared/playback';
import { createLyricTimeline, findLyricIndexAtTimeMs } from '@/composables/useLyricTimeline';
import { createStableLyricIndex } from '@/composables/useStableLyricIndex';
import { subscribeWithSnapshot } from '@/utils/snapshotSubscription';
import { useWindowDrag } from '@/composables/useWindowDrag';
import { applyAccentToRoot } from '@/utils/color';

// 卡片折叠/展开高度，源自共享尺寸常量，保证与主进程窗口尺寸一致、不漂移
const cardCollapsedHeight = `${MINI_PLAYER_DIMENSIONS.controlsHeight}px`;
const cardExpandedHeight = `${
  MINI_PLAYER_DIMENSIONS.expandedHeight - MINI_PLAYER_DIMENSIONS.shellPadding * 2
}px`;
const COLLAPSE_ANCHOR_HOLD_MS = 320;
const LYRIC_LOOKAHEAD_MS = 0;
const LYRIC_CLOCK_INTERVAL_MS = 80;
const isMac = navigator.platform.toLowerCase().includes('mac');
const isWayland = window.electron?.isWayland ?? false;

const playback = ref<MiniPlayerPlaybackPayload | null>(null);
const { isBusy: isProgressBusy, ariaLabel: progressAriaLabel } = usePlaybackProgressStatus(
  () =>
    playback.value?.progressBusyReason ??
    (playback.value?.isProgressBusy === true ? 'buffering' : null),
);
// 直播流：无时长、不可 seek，进度条换成 LIVE 徽标（数据由主窗口 payload 驱动）
const isLiveStream = computed(() => Boolean(playback.value?.isLiveStream));
const playbackDisplayState = computed(() => playback.value?.displayState ?? 'paused');
const appearance = ref<MiniPlayerAppearancePayload | null>(null);
let lastAppearanceKey = '';
const queue = ref<MiniPlayerQueuePayload | null>(null);
const lyric = ref<MiniPlayerLyricPayload | null>(null);
const lyricCoverUrl = ref('');
const expandedMode = ref<'queue' | 'lyric' | null>(null);
const alwaysOnTop = ref(false);
const expandDirection = ref<MiniPlayerExpandDirection>('down');
const shellDirectionHold = ref<MiniPlayerExpandDirection | null>(null);
const isPreparingExpand = ref(false);
const preparingExpandedMode = ref<'queue' | 'lyric' | null>(null);
const isHovered = ref(false);

// 进度条歌词吸附：Mini 窗口不挂主窗口的 store，开关 / 过滤配置随歌词快照下发。
const resolveMiniLyricSnap = (timeSeconds: number) => {
  const currentLyric = lyric.value;
  if (!currentLyric?.snapToLyric) return null;
  const durationMs = Math.round(Number(playback.value?.duration ?? 0) * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  const positionMs = Math.round(Number(timeSeconds) * 1000);
  if (!Number.isFinite(positionMs)) return null;
  const filterEnabled = Boolean(currentLyric.filterEnabled);
  const filterPattern = String(currentLyric.filterPattern ?? '');
  const filter = { enabled: filterEnabled, pattern: filterPattern };
  const target = resolveLyricSnapTargetMs(currentLyric.lines, positionMs, durationMs, {
    key: `${filterEnabled ? '1' : '0'}\u0000${filterEnabled ? filterPattern : ''}`,
    isFiltered: (line) => isLyricLineFiltered(line, filter),
  });
  return target ? { time: target.timeMs / 1000, row: target.row } : null;
};

const {
  pendingSeekTime,
  isDragging: isDraggingSeek,
  progressValue,
  handleStart: handleSeekStart,
  handleValueUpdate: handleSeekUpdate,
  handleCommit: handleSeekCommit,
  handleEnd: handleSeekEnd,
  handleCancel: handleSeekCancel,
} = useDeferredSeek({
  getCurrentTime: () => playback.value?.currentTime ?? 0,
  seek: commitMiniSeek,
});

// 拖动且命中歌词句首时，滑块的已播填充与拇指一起吸附到目标句首（与 Next 的 horizontalPosition 一致）。
const {
  sliderValue: miniProgressSliderValue,
  commit: handleSeekCommitWithSnap,
  pointerUp: handleSeekPointerUp,
} = useSnappedSeek({
  pendingSeekTime,
  isDragging: isDraggingSeek,
  progressValue,
  resolveSnap: resolveMiniLyricSnap,
  snapEnabled: () => Boolean(lyric.value?.snapToLyric),
  canCommit: () => (playback.value?.duration ?? 0) > 0,
  handleCommit: handleSeekCommit,
  handleEnd: handleSeekEnd,
});
const isVolumeOpen = ref(false);
const isDraggingVolume = ref(false);
let volumeCloseTimer: ReturnType<typeof setTimeout> | null = null;
let shellDirectionHoldTimer: ReturnType<typeof setTimeout> | null = null;
let disposeSnapshot: (() => void) | null = null;
let snapshotEventRevision = 0;
let snapshotReadRevision = 0;
let lyricClockTimer: ReturnType<typeof setInterval> | null = null;

const isQueueOpen = computed(() => expandedMode.value === 'queue');
const isLyricOpen = computed(() => expandedMode.value === 'lyric');
const isExpanded = computed(() => expandedMode.value !== null);
const activeShellDirection = computed(() => {
  if (shellDirectionHold.value) return shellDirectionHold.value;
  if (isExpanded.value) return expandDirection.value;
  return 'down';
});

const volumePercent = computed(() =>
  Math.round(normalizePlayerVolume(playback.value?.volume ?? 0)),
);

const volumeIcon = computed(() => {
  const value = playback.value?.volume ?? 0;
  if (value <= 0) return iconVolume3;
  if (value <= 50) return iconVolume1;
  return iconVolume2;
});

const currentQueueTrackId = computed(
  () => queue.value?.currentTrackId ?? playback.value?.trackId ?? null,
);

const lyricTitle = computed(() => playback.value?.title || '未在播放');
const lyricArtist = computed(() => playback.value?.artist || 'EchoMusic');
const lyricLines = computed(() => lyric.value?.lines ?? []);
const liveLyricIndex = ref(-1);
const liveLyricTimelineMs = ref(0);
// 稳定引用对象传给 MiniLyricPanel：高频 timeline 写入只触发子组件 watch，
// 不再成为本组件（大组件）的 render 依赖
const liveLyricTimelineSource = { ref: liveLyricTimelineMs };
const lyricTimeline = createLyricTimeline();
const stableLyricIndex = createStableLyricIndex();

const getTimelinePlayback = () => {
  const currentPlayback = playback.value;
  if (!currentPlayback) return null;
  return {
    currentTime: currentPlayback.currentTime,
    duration: currentPlayback.duration,
    isPlaying: currentPlayback.isPlaying,
    playbackRate: currentPlayback.playbackRate,
    updatedAt: currentPlayback.updatedAt,
    seekTimestamp: currentPlayback.seekTimestamp,
    clock: currentPlayback.clock,
  };
};

const resolveLiveLyricIndex = (timelineMs: number) => {
  const currentLyric = lyric.value;
  const lines = lyricLines.value;
  if (!currentLyric || lines.length === 0) return -1;

  const lyricTrackId = currentLyric.trackId ?? null;
  const playbackTrackId = playback.value?.trackId ?? null;
  const canPredictByPlaybackTime =
    Boolean(playbackTrackId) && (!lyricTrackId || lyricTrackId === playbackTrackId);

  if (canPredictByPlaybackTime) {
    const predictedIndex = findLyricIndexAtTimeMs(lines, timelineMs);
    if (predictedIndex >= 0) return predictedIndex;
  }

  const syncedIndex = currentLyric.currentIndex;
  if (syncedIndex >= 0 && syncedIndex < lines.length) return syncedIndex;
  return 0;
};

const getLyricTimelineMs = () =>
  lyricTimeline.getTimelineMs(
    getTimelinePlayback(),
    Number(lyric.value?.timeOffset || 0),
    LYRIC_LOOKAHEAD_MS,
  );

let lastTimelineRevision = -1;

const refreshLiveLyricIndex = (options?: { forceSync?: boolean; resetStable?: boolean }) => {
  lyricTimeline.sync(getTimelinePlayback(), options?.forceSync);
  const timelineMs = getLyricTimelineMs();
  // 仅歌词面板可见时写 timeline：面板关闭时不产生 12.5Hz 的无谓响应式写入
  if (isLyricOpen.value) liveLyricTimelineMs.value = timelineMs;
  const rawIndex = resolveLiveLyricIndex(timelineMs);
  const revision = lyricTimeline.revision;
  const nextIndex =
    options?.resetStable || revision !== lastTimelineRevision
      ? stableLyricIndex.reset(rawIndex, timelineMs)
      : stableLyricIndex.apply(rawIndex, timelineMs);
  lastTimelineRevision = revision;
  if (liveLyricIndex.value !== nextIndex) liveLyricIndex.value = nextIndex;
};

const syncLyricClockTimer = () => {
  // 时钟只服务歌词面板：面板关闭时依靠 4Hz 兜底 watch 刷新行索引即可
  const shouldRun = Boolean(
    playback.value?.isPlaying && lyricLines.value.length > 0 && isLyricOpen.value,
  );
  if (shouldRun && !lyricClockTimer) {
    lyricClockTimer = setInterval(refreshLiveLyricIndex, LYRIC_CLOCK_INTERVAL_MS);
    return;
  }
  if (!shouldRun && lyricClockTimer) {
    clearInterval(lyricClockTimer);
    lyricClockTimer = null;
  }
};

const displayLyric = computed<MiniPlayerLyricPayload | null>(() => {
  if (!lyric.value) return null;
  return {
    ...lyric.value,
    currentIndex: liveLyricIndex.value,
  };
});

// 播放列表虚拟滚动：复用主窗口同款 useVirtualList，仅渲染可视区，支撑大队列
const MINI_QUEUE_ITEM_HEIGHT = 42;
const queueTracks = computed(() => queue.value?.tracks ?? []);
const queueScrollerRef = ref<HTMLElement | null>(null);
const queueScrollContentProps = {
  ref: (element: HTMLElement | null) => {
    queueScrollerRef.value = element;
  },
  class: 'mini-queue-scroll-content',
};
const { containerRef, visibleStart, visibleEnd, offset, totalSize, refresh, scrollToIndex } =
  useVirtualList({
    itemCount: computed(() => queueTracks.value.length),
    itemSize: MINI_QUEUE_ITEM_HEIGHT,
    overscan: 6,
    scrollContainer: queueScrollerRef,
    active: isQueueOpen,
  });

const visibleQueueTracks = computed(() => {
  const start = visibleStart.value;
  const end = visibleEnd.value;
  if (start >= end) return [] as Array<{ track: MiniPlayerQueueTrack; index: number }>;
  return queueTracks.value.slice(start, end).map((track, i) => ({ track, index: start + i }));
});

const queueWrapperStyle = computed(() => ({
  height: `${totalSize.value}px`,
  position: 'relative' as const,
}));
const queueOffsetStyle = computed(() => ({
  transform: `translateY(${offset.value}px)`,
}));

// 打开队列时定位到正在播放的歌曲（若已在可视范围内则不滚动）
const scrollQueueToCurrent = () => {
  const id = currentQueueTrackId.value;
  if (!id) return;
  const index = queueTracks.value.findIndex((t) => t.trackId === id);
  if (index < 0) return;
  const scroller = queueScrollerRef.value;
  if (scroller) {
    const itemTop = index * MINI_QUEUE_ITEM_HEIGHT;
    const itemBottom = itemTop + MINI_QUEUE_ITEM_HEIGHT;
    const viewTop = scroller.scrollTop;
    const viewBottom = viewTop + scroller.clientHeight;
    // 当前曲整行已在可视区内（留 8px 余量）则不滚动
    if (itemTop >= viewTop + 8 && itemBottom <= viewBottom - 8) return;
  }
  scrollToIndex(index);
};

// 队列内容变化时（展开中）刷新虚拟列表范围
watch(
  () => queueTracks.value.length,
  () => {
    if (isQueueOpen.value) void nextTick(() => refresh(true));
  },
);

const command = (value: MiniPlayerCommand) => {
  window.electron?.miniPlayer?.command(value);
};

// 收藏：本地乐观切换，避免等待 ~120ms 防抖 + IPC 回传造成爱心状态延迟
const toggleFavorite = () => {
  if (!playback.value) return;
  playback.value.isFavorite = !playback.value.isFavorite;
  command('toggleFavorite');
};

const mergeLyricSnapshot = (
  nextLyric: MiniPlayerLyricPayload | null | undefined,
): MiniPlayerLyricPayload | null => {
  if (!nextLyric) return lyric.value;
  const currentLyric = lyric.value;
  const shouldKeepCurrentLines =
    nextLyric.lines.length === 0 &&
    (currentLyric?.lines.length ?? 0) > 0 &&
    Boolean(nextLyric.trackId) &&
    nextLyric.trackId === currentLyric?.trackId;

  if (!shouldKeepCurrentLines || !currentLyric) return nextLyric;

  return {
    ...currentLyric,
    ...nextLyric,
    lines: currentLyric.lines,
    hasTranslation: currentLyric.hasTranslation,
    hasRomanization: currentLyric.hasRomanization,
    tips: currentLyric.tips,
  };
};

const lyricLineContentKey = (line: MiniPlayerLyricPayload['lines'][number] | undefined) =>
  [line?.time ?? '', line?.text ?? '', line?.translated ?? '', line?.romanized ?? ''].join(
    '\u0001',
  );

const shouldApplyLyricSnapshot = (
  nextLyric: MiniPlayerLyricPayload | null | undefined,
  currentLyric: MiniPlayerLyricPayload | null,
) => {
  if (!nextLyric) return false;
  if (!currentLyric) return true;
  const isTransientEmptySameTrack =
    nextLyric.lines.length === 0 &&
    currentLyric.lines.length > 0 &&
    Boolean(nextLyric.trackId) &&
    nextLyric.trackId === currentLyric.trackId;
  if (nextLyric.trackId !== currentLyric.trackId) return true;
  if (nextLyric.currentIndex !== currentLyric.currentIndex) return true;
  if (nextLyric.timeOffset !== currentLyric.timeOffset) return true;
  if (nextLyric.desktopLyricEnabled !== currentLyric.desktopLyricEnabled) return true;
  if (Boolean(nextLyric.snapToLyric) !== Boolean(currentLyric.snapToLyric)) return true;
  if (Boolean(nextLyric.filterEnabled) !== Boolean(currentLyric.filterEnabled)) return true;
  if (String(nextLyric.filterPattern ?? '') !== String(currentLyric.filterPattern ?? ''))
    return true;
  if (isTransientEmptySameTrack) return false;
  if (nextLyric.wantTranslation !== currentLyric.wantTranslation) return true;
  if (nextLyric.wantRomanization !== currentLyric.wantRomanization) return true;
  if (nextLyric.showRomanizationAsRuby !== currentLyric.showRomanizationAsRuby) return true;
  if (nextLyric.textConversionMode !== currentLyric.textConversionMode) return true;
  if (nextLyric.hasTranslation !== currentLyric.hasTranslation) return true;
  if (nextLyric.hasRomanization !== currentLyric.hasRomanization) return true;
  if (nextLyric.isLoading !== currentLyric.isLoading) return true;
  if (nextLyric.tips !== currentLyric.tips) return true;
  if (nextLyric.lines.length !== currentLyric.lines.length) return true;

  return nextLyric.lines.some(
    (line, index) => lyricLineContentKey(line) !== lyricLineContentKey(currentLyric.lines[index]),
  );
};

const applySnapshot = (snapshot: MiniPlayerSnapshot | null | undefined) => {
  let nextPlayback = snapshot?.playback ?? null;
  if (pendingVolumeRequest && nextPlayback && playback.value) {
    if (
      nextPlayback.volumeRequestId === pendingVolumeRequest ||
      Date.now() >= pendingVolumeDeadline
    ) {
      pendingVolumeRequest = null;
    } else {
      nextPlayback = {
        ...nextPlayback,
        volume: playback.value.volume,
        lastNonZeroVolume: playback.value.lastNonZeroVolume,
      };
    }
  }
  const nextLyric = snapshot?.lyric;
  const nextCoverUrl = nextPlayback?.coverUrl ?? '';
  const previousPlaybackTrackId = playback.value?.trackId ?? null;
  const previousLyricTrackId = lyric.value?.trackId ?? null;
  const previousLyricLineCount = lyric.value?.lines.length ?? 0;
  const previousLyricTimeOffset = lyric.value?.timeOffset ?? 0;
  if (nextCoverUrl !== lyricCoverUrl.value) lyricCoverUrl.value = nextCoverUrl;
  if (!nextPlayback) {
    playback.value = null;
  } else if (!playback.value || playback.value.trackId !== nextPlayback.trackId) {
    playback.value = nextPlayback;
  } else {
    Object.assign(playback.value, nextPlayback);
  }
  lyricTimeline.sync(getTimelinePlayback(), nextPlayback?.trackId !== previousPlaybackTrackId);
  appearance.value = snapshot?.appearance ?? appearance.value;
  if (snapshot?.window) {
    alwaysOnTop.value = snapshot.window.alwaysOnTop;
    expandDirection.value = snapshot.window.expandDirection;
  }
  queue.value = snapshot?.queue ?? null;
  if (shouldApplyLyricSnapshot(nextLyric, lyric.value)) {
    lyric.value = mergeLyricSnapshot(nextLyric);
  }
  refreshLiveLyricIndex({
    resetStable:
      nextPlayback?.trackId !== previousPlaybackTrackId ||
      lyric.value?.trackId !== previousLyricTrackId ||
      (lyric.value?.lines.length ?? 0) !== previousLyricLineCount ||
      (lyric.value?.timeOffset ?? 0) !== previousLyricTimeOffset,
  });
  syncLyricClockTimer();
  const appearanceKey = JSON.stringify(appearance.value);
  if (appearance.value && appearanceKey !== lastAppearanceKey) {
    lastAppearanceKey = appearanceKey;
    document.documentElement.classList.toggle('dark', appearance.value.isDark);
    document.documentElement.classList.toggle(
      'floating-surfaces-frosted',
      appearance.value.floatingSurfaceFrosted === true,
    );
    for (const [key, value] of Object.entries(
      independentWindowColorVariables(appearance.value.colors ?? {}),
    ))
      document.documentElement.style.setProperty(key, value);
    const surfaces = [
      appearance.value.colors?.['--surface-elevated-base'],
      appearance.value.colors?.['--floating-card-base'],
    ].filter((value): value is string => Boolean(value));
    applyAccentToRoot(
      appearance.value.accentColor || DEFAULT_THEME_ACCENT,
      appearance.value.isDark,
      true,
      surfaces.length ? surfaces : undefined,
    );
    document.documentElement.style.fontFamily = appearance.value.fontFamily || '';
  }
};

// 用 JS pointer 事件驱动 hover 态：CSS :hover 在 Electron 拖拽区(drag)与 no-drag 边界来回
// 切换时会反复失/得焦造成闪烁，pointerenter/leave 以整窗为单位则稳定无抖动。
const handlePointerEnter = () => {
  isHovered.value = true;
};

const handlePointerLeave = () => {
  isHovered.value = false;
};

// 在卡片空白处按下即可拖动；按钮/进度条/音量等交互元素不触发。
const {
  onPointerDown: handleDragPointerDown,
  onPointerMove: handleDragPointerMove,
  onPointerUp: handleDragPointerUp,
  onPointerCancel: handleDragPointerCancel,
  onPointerLeave: handleDragPointerLeave,
} = useWindowDrag({
  adapter: {
    start: (sessionId) =>
      window.electron?.miniPlayer?.startDrag(sessionId) ?? Promise.resolve(false),
    move: (sessionId, event) =>
      window.electron?.miniPlayer?.move(sessionId, event.screenX, event.screenY),
    end: (sessionId) => window.electron?.miniPlayer?.endDrag(sessionId) ?? Promise.resolve(null),
    cancel: (sessionId) =>
      window.electron?.miniPlayer?.cancelDrag(sessionId) ?? Promise.resolve(null),
  },
  sessionPrefix: 'mini-player',
  disabled: () => isWayland,
  isTargetDraggable: (target) => !(target as HTMLElement | null)?.closest('.no-drag'),
});

// 音量：悬停或操作期间保持展开，离开整个音量区域后再收起。
let isVolumeHovered = false;
const clearVolumeCloseTimer = () => {
  if (volumeCloseTimer) {
    clearTimeout(volumeCloseTimer);
    volumeCloseTimer = null;
  }
};

const clearShellDirectionHoldTimer = () => {
  if (shellDirectionHoldTimer) {
    clearTimeout(shellDirectionHoldTimer);
    shellDirectionHoldTimer = null;
  }
};

const holdShellDirection = (direction = expandDirection.value) => {
  clearShellDirectionHoldTimer();
  shellDirectionHold.value = direction;
};

const releaseShellDirectionHoldSoon = () => {
  clearShellDirectionHoldTimer();
  shellDirectionHoldTimer = setTimeout(() => {
    shellDirectionHoldTimer = null;
    shellDirectionHold.value = null;
  }, COLLAPSE_ANCHOR_HOLD_MS);
};

const openVolume = () => {
  clearVolumeCloseTimer();
  isVolumeOpen.value = true;
};

const scheduleVolumeClose = () => {
  clearVolumeCloseTimer();
  if (isDraggingVolume.value || isVolumeHovered) return;
  volumeCloseTimer = setTimeout(() => {
    volumeCloseTimer = null;
    if (isDraggingVolume.value || isVolumeHovered) return;
    closeVolume();
  }, 700);
};

const handleVolumeEnter = () => {
  isVolumeHovered = true;
  openVolume();
};

const handleVolumeLeave = () => {
  isVolumeHovered = false;
  scheduleVolumeClose();
};

const closeVolume = (immediate = false) => {
  clearVolumeCloseTimer();
  if (!isVolumeOpen.value && !immediate) return;
  isVolumeOpen.value = false;
};

let pendingVolumeRequest: string | null = null;
let pendingVolumeDeadline = 0;
const setVolume = (value: number) => {
  const nextVolume = normalizePlayerVolume(value);
  if (playback.value) {
    playback.value.volume = nextVolume;
    if (nextVolume > 0) playback.value.lastNonZeroVolume = nextVolume;
  }
  pendingVolumeRequest = crypto.randomUUID();
  pendingVolumeDeadline = Date.now() + 3000;
  command({ type: 'setVolume', value: nextVolume, requestId: pendingVolumeRequest });
};

const adjustVolume = (delta: number) => {
  if (playback.value) {
    const currentVolume = playback.value.volume ?? 0;
    const nextVolume = normalizePlayerVolume(currentVolume + delta);
    setVolume(nextVolume);
  }
};

const handleVolumeValueUpdate = (value: number[] | undefined) => {
  if (playback.value && value?.length) setVolume(value[0]);
};

const handleVolumePointerDown = () => {
  if (!playback.value) return;
  clearVolumeCloseTimer();
  openVolume();
  isDraggingVolume.value = true;
};

const handleVolumePointerUp = (event: PointerEvent) => {
  if (!isDraggingVolume.value) return;
  isDraggingVolume.value = false;
  // Pointer capture can defer leave events until release; check the actual hit target.
  isVolumeHovered = !!document
    .elementFromPoint(event.clientX, event.clientY)
    ?.closest('.mini-volume');
  scheduleVolumeClose();
};

const handleVolumeWheel = (event: WheelEvent) => {
  if (!playback.value) return;
  clearVolumeCloseTimer();
  openVolume();
  const normalized = Math.sign(event.deltaY) * Math.min(Math.abs(event.deltaY), 120);
  const step = (normalized / 120) * 5;
  const direction = isMac ? 1 : -1;
  adjustVolume(step * direction);
  scheduleVolumeClose();
};

function commitMiniSeek(value: number) {
  const duration = playback.value?.duration ?? 0;
  if (duration > 0 && Number.isFinite(value)) {
    const time = Math.min(duration, Math.max(0, value));
    // 乐观更新本地进度，避免等待 ~120ms 回传时进度条回跳
    if (playback.value) {
      const now = Date.now();
      playback.value.currentTime = time;
      playback.value.updatedAt = now;
      playback.value.seekTimestamp = now;
      playback.value.clock = buildPlaybackClockSnapshot({
        trackId: playback.value.trackId,
        currentTime: playback.value.currentTime,
        duration,
        isPlaying: playback.value.isPlaying,
        playbackRate: playback.value.playbackRate,
        updatedAt: now,
        seekTimestamp: now,
        reason: 'seek',
      });
      refreshLiveLyricIndex({ forceSync: true, resetStable: true });
    }
    command({ type: 'seek', value: time });
  }
}

let expandFrameTimer: ReturnType<typeof setTimeout> | null = null;
let expandRequestSeq = 0;

const cancelExpandFrame = () => {
  if (expandFrameTimer) {
    clearTimeout(expandFrameTimer);
    expandFrameTimer = null;
  }
};

const setQueueOpen = (open: boolean) => {
  if (open) {
    setExpandedMode('queue');
    return;
  }
  if (isQueueOpen.value) setExpandedMode(null);
};

const setExpandedMode = (mode: 'queue' | 'lyric' | null) => {
  if (expandedMode.value === mode && !expandFrameTimer) return;
  expandRequestSeq += 1;
  const requestSeq = expandRequestSeq;
  cancelExpandFrame();
  if (mode && isVolumeOpen.value) closeVolume(true);
  if (mode) {
    clearShellDirectionHoldTimer();
    shellDirectionHold.value = null;
    if (expandedMode.value) {
      expandedMode.value = mode;
      if (mode === 'queue') void nextTick(() => refresh(true));
      return;
    }
    // 展开：先锁定方向并让主进程扩窗，再触发卡片高度过渡。
    // 向上展开时控制条会先贴在扩窗后的底部，列表再从它上方长出，避免锚点跳动。
    const openPanel = async (snapshot?: MiniPlayerSnapshot) => {
      if (requestSeq !== expandRequestSeq) return;
      if (snapshot) applySnapshot(snapshot);
      const direction = expandDirection.value;
      const shouldPrepaintCard = direction === 'up';
      holdShellDirection(direction);
      isPreparingExpand.value = shouldPrepaintCard;
      preparingExpandedMode.value = shouldPrepaintCard ? mode : null;
      if (shouldPrepaintCard) {
        await nextTick();
        if (requestSeq !== expandRequestSeq) return;
        const card = document.querySelector('.mini-card') as HTMLElement | null;
        if (card) void card.offsetHeight;
      }
      const finishOpen = (boundsSnapshot?: MiniPlayerSnapshot) => {
        if (requestSeq !== expandRequestSeq) return;
        if (boundsSnapshot) applySnapshot(boundsSnapshot);
        expandFrameTimer = setTimeout(
          () => {
            expandFrameTimer = null;
            if (requestSeq !== expandRequestSeq) return;
            expandedMode.value = mode;
            isPreparingExpand.value = false;
            preparingExpandedMode.value = null;
            shellDirectionHold.value = null;
            if (mode === 'queue') {
              void nextTick(() => {
                refresh(true);
                window.setTimeout(scrollQueueToCurrent, 260);
              });
            }
          },
          shouldPrepaintCard ? 16 : 32,
        );
      };
      try {
        finishOpen(await window.electron?.miniPlayer?.applyExpandBounds?.());
      } catch {
        finishOpen();
      }
    };
    const expandSnapshot = window.electron?.miniPlayer?.setExpanded(true);
    if (expandSnapshot) {
      void expandSnapshot.then((snapshot) => openPanel(snapshot)).catch(() => openPanel());
      return;
    }
    void openPanel();
    return;
  }
  // 收起
  const collapsingDirection = activeShellDirection.value;
  holdShellDirection(collapsingDirection);
  isPreparingExpand.value = false;
  preparingExpandedMode.value = null;
  if (collapsingDirection === 'up') {
    const finishCollapse = (snapshot?: MiniPlayerSnapshot) => {
      if (requestSeq !== expandRequestSeq) return;
      if (snapshot) applySnapshot(snapshot);
      expandedMode.value = null;
      releaseShellDirectionHoldSoon();
    };
    const collapseSnapshot = window.electron?.miniPlayer?.setExpanded(false);
    if (collapseSnapshot) {
      void collapseSnapshot.then(finishCollapse).catch(() => finishCollapse());
      return;
    }
    finishCollapse();
    return;
  }

  expandedMode.value = null;
  const collapseSnapshot = window.electron?.miniPlayer?.setExpanded(false);
  if (collapseSnapshot) {
    void collapseSnapshot.then(applySnapshot).catch(() => {
      // ignore
    });
  }
  releaseShellDirectionHoldSoon();
};

const toggleAlwaysOnTop = async () => {
  const nextAlwaysOnTop = !alwaysOnTop.value;
  alwaysOnTop.value = nextAlwaysOnTop;
  try {
    const nextSnapshot = await window.electron?.miniPlayer?.setAlwaysOnTop(nextAlwaysOnTop);
    if (nextSnapshot) applySnapshot(nextSnapshot);
  } catch {
    alwaysOnTop.value = !nextAlwaysOnTop;
  }
};

const toggleQueue = () => setQueueOpen(!isQueueOpen.value);
const toggleLyricPanel = () => {
  if (!playback.value) return;
  setExpandedMode(isLyricOpen.value ? null : 'lyric');
};

const playQueueTrack = (trackId: string) => {
  command({ type: 'playQueueTrack', trackId });
};

// 窗口被隐藏（关闭 mini / 回主窗口）时，主进程已折叠窗口，这里同步收起队列状态
// 窗口重新可见时重新获取最新 snapshot 确保主题/状态同步
const handleVisibility = async () => {
  const request = ++snapshotReadRevision;
  if (document.visibilityState === 'hidden') {
    expandRequestSeq += 1;
    cancelExpandFrame();
    isPreparingExpand.value = false;
    preparingExpandedMode.value = null;
    if (isExpanded.value) expandedMode.value = null;
    shellDirectionHold.value = null;
    clearShellDirectionHoldTimer();
    closeVolume(true);
  } else if (document.visibilityState === 'visible') {
    try {
      const eventRevision = snapshotEventRevision;
      const snapshot = await window.electron?.miniPlayer?.getSnapshot?.();
      if (
        disposeSnapshot &&
        request === snapshotReadRevision &&
        eventRevision === snapshotEventRevision
      ) {
        applySnapshot(snapshot);
      }
    } catch {
      // ignore
    }
  }
};

const requestShowMain = () => {
  expandRequestSeq += 1;
  cancelExpandFrame();
  isPreparingExpand.value = false;
  preparingExpandedMode.value = null;
  expandedMode.value = null;
  shellDirectionHold.value = null;
  clearShellDirectionHoldTimer();
  closeVolume(true);
  command('showMainWindow');
};

const requestClose = () => {
  expandRequestSeq += 1;
  cancelExpandFrame();
  isPreparingExpand.value = false;
  preparingExpandedMode.value = null;
  expandedMode.value = null;
  shellDirectionHold.value = null;
  clearShellDirectionHoldTimer();
  closeVolume(true);
  command('closeMiniPlayer');
};

// 通知主渲染进程歌词面板可见状态，用于动态调整同步频率
watch(isLyricOpen, (visible) => {
  window.electron?.miniPlayer?.notifyLyricVisibility?.(visible);
  if (visible) {
    // 面板打开瞬间立即对齐时间轴并重启时钟，避免首帧歌词位置滞后
    refreshLiveLyricIndex({ resetStable: true });
    syncLyricClockTimer();
  }
});

watch(
  () => [
    playback.value?.trackId ?? null,
    playback.value?.currentTime ?? 0,
    playback.value?.updatedAt ?? 0,
    playback.value?.seekTimestamp ?? 0,
    playback.value?.isPlaying ?? false,
    playback.value?.playbackRate ?? 1,
    lyric.value?.trackId ?? null,
    lyric.value?.currentIndex ?? -1,
    lyric.value?.timeOffset ?? 0,
    lyricLines.value.length,
  ],
  (next, previous) => {
    const resetStable =
      !previous ||
      next[0] !== previous[0] ||
      next[3] !== previous[3] ||
      next[4] === false ||
      next[6] !== previous[6] ||
      next[8] !== previous[8] ||
      next[9] !== previous[9];
    refreshLiveLyricIndex({ resetStable });
    syncLyricClockTimer();
  },
  { immediate: true },
);

onMounted(async () => {
  document.documentElement.classList.add('mini-player-window');
  const subscription = subscribeWithSnapshot({
    read: async () => (await window.electron?.miniPlayer?.getSnapshot?.()) ?? null,
    subscribe: (receive: (snapshot: MiniPlayerSnapshot) => void) =>
      window.electron?.miniPlayer?.onSnapshot((snapshot) => {
        snapshotEventRevision += 1;
        receive(snapshot);
      }) ?? (() => {}),
    applySnapshot,
    applyMessage: applySnapshot,
  });
  disposeSnapshot = subscription.dispose;
  try {
    await subscription.ready;
  } catch {
    /* Keep the live subscription after query failure. */
  }
  if (disposeSnapshot !== subscription.dispose) return;
  document.addEventListener('visibilitychange', handleVisibility);
});

onUnmounted(() => {
  document.documentElement.classList.remove('mini-player-window');
  document.documentElement.classList.remove('dark');
  document.removeEventListener('visibilitychange', handleVisibility);
  expandRequestSeq += 1;
  cancelExpandFrame();
  isPreparingExpand.value = false;
  preparingExpandedMode.value = null;
  clearVolumeCloseTimer();
  clearShellDirectionHoldTimer();
  if (lyricClockTimer) {
    clearInterval(lyricClockTimer);
    lyricClockTimer = null;
  }
  closeVolume(true);
  if (isExpanded.value) void window.electron?.miniPlayer?.setExpanded(false);
  disposeSnapshot?.();
  disposeSnapshot = null;
});
</script>

<template>
  <main
    class="mini-shell"
    :class="{
      'is-expanded': isExpanded,
      'is-queue-open': isQueueOpen,
      'is-lyric-open': isLyricOpen,
      'is-hovered': isHovered,
      'is-volume-open': isVolumeOpen,
      'is-preparing-expand': isPreparingExpand,
      'expand-up': activeShellDirection === 'up',
      'expand-down': activeShellDirection === 'down',
      'is-always-on-top': alwaysOnTop,
      'is-mac': isMac,
      'is-wayland': isWayland,
    }"
    @pointerenter="handlePointerEnter"
    @pointerleave="handlePointerLeave"
  >
    <section
      class="mini-card"
      @pointerdown="handleDragPointerDown"
      @pointermove="handleDragPointerMove"
      @pointerup="handleDragPointerUp"
      @pointercancel="handleDragPointerCancel"
      @pointerleave="handleDragPointerLeave"
    >
      <div class="mini-controls">
        <div class="mini-left-actions">
          <button
            type="button"
            class="mini-window-btn no-drag"
            aria-label="关闭 mini 播放器"
            @click="requestClose"
          >
            <Icon :icon="iconX" width="15" height="15" />
          </button>
          <button
            type="button"
            class="mini-window-btn no-drag"
            aria-label="回到主窗口"
            @click="requestShowMain"
          >
            <Icon :icon="iconSquare" width="12" height="12" />
          </button>
        </div>

        <button
          type="button"
          class="mini-window-btn mini-pin-btn no-drag"
          :class="{ active: alwaysOnTop }"
          :aria-label="alwaysOnTop ? '取消置顶' : '窗口置顶'"
          @click="toggleAlwaysOnTop"
        >
          <Icon :icon="iconPinned" width="13" height="13" />
        </button>

        <button
          type="button"
          class="mini-cover mini-cover-btn no-drag"
          :aria-expanded="isLyricOpen"
          :disabled="!playback"
          aria-label="显示歌词"
          @click.stop="toggleLyricPanel"
        >
          <Cover v-if="playback" :url="playback.coverUrl" :size="160" width="44px" height="44px" />
          <div v-else class="mini-cover-placeholder">
            <Icon :icon="iconMusic" width="22" height="22" />
          </div>
        </button>

        <div class="mini-center">
          <div class="mini-info">
            <div class="mini-title">{{ playback?.title || '未在播放' }}</div>
            <div class="mini-artist">{{ playback?.artist || 'EchoMusic' }}</div>
          </div>
          <div class="mini-hover-controls">
            <button
              type="button"
              class="mini-center-btn no-drag"
              :disabled="!playback"
              aria-label="上一首"
              @click="command('previousTrack')"
            >
              <Icon :icon="iconSkipBack" width="17" height="17" />
            </button>
            <button
              type="button"
              class="mini-center-btn mini-center-play no-drag"
              :class="{ playing: playback?.isPlaying }"
              :disabled="!playback"
              :aria-label="playback?.isPlaying ? '暂停' : '播放'"
              @click="command('togglePlayback')"
            >
              <Icon
                :icon="playback?.isPlaying ? iconPause : iconPlay"
                :width="playback?.isPlaying ? 18 : 16"
                :height="playback?.isPlaying ? 18 : 16"
                :class="{ 'play-offset': !playback?.isPlaying }"
              />
            </button>
            <button
              type="button"
              :disabled="!playback"
              class="mini-center-btn no-drag"
              aria-label="下一首"
              @click="command('nextTrack')"
            >
              <Icon :icon="iconSkipForward" width="17" height="17" />
            </button>
          </div>
        </div>

        <div class="mini-right-actions">
          <button
            type="button"
            class="mini-action-btn mini-fav-btn no-drag"
            :class="{ 'is-favorite': playback?.isFavorite }"
            :disabled="!playback"
            aria-label="收藏当前歌曲"
            @click="toggleFavorite"
          >
            <Icon
              :icon="playback?.isFavorite ? iconHeartFilled : iconHeart"
              width="19"
              height="19"
            />
          </button>
          <button
            type="button"
            class="mini-action-btn no-drag"
            :class="{ active: isQueueOpen }"
            aria-label="播放队列"
            @click="toggleQueue"
          >
            <Icon :icon="iconList" width="18" height="18" />
          </button>
          <button
            type="button"
            class="mini-action-btn no-drag"
            :class="{ active: lyric?.desktopLyricEnabled }"
            :aria-label="lyric?.desktopLyricEnabled ? '关闭桌面歌词' : '开启桌面歌词'"
            @click="command('toggleDesktopLyric')"
          >
            <Icon :icon="iconTypography" width="19" height="19" />
          </button>
          <div
            class="mini-volume no-drag"
            :class="{ open: isVolumeOpen }"
            @pointerenter="handleVolumeEnter"
            @pointerleave="handleVolumeLeave"
            @wheel.prevent="handleVolumeWheel"
          >
            <button
              type="button"
              class="mini-action-btn no-drag"
              :class="{ active: (playback?.volume ?? 0) <= 0 }"
              :disabled="!playback"
              :aria-label="(playback?.volume ?? 0) <= 0 ? '取消静音' : '静音'"
              @click="command('toggleMute')"
            >
              <Icon :icon="volumeIcon" width="19" height="19" />
            </button>
            <div class="mini-volume-slider no-drag">
              <SliderRoot
                class="mini-volume-track echo-slider"
                :model-value="[volumePercent]"
                :disabled="!playback"
                @pointerdown.capture="handleVolumePointerDown"
                @pointerup="handleVolumePointerUp"
                @pointercancel="handleVolumePointerUp"
                @update:model-value="handleVolumeValueUpdate"
              >
                <SliderTrack class="echo-slider-track">
                  <SliderRange class="echo-slider-range" />
                </SliderTrack>
                <SliderThumb class="echo-slider-thumb" aria-label="音量" />
              </SliderRoot>
              <span class="mini-volume-label">{{ volumePercent }}</span>
            </div>
          </div>
        </div>

        <!-- 直播流：无时长、不可 seek，进度条换成 LIVE 徽标（红=异常 黄=缓冲 绿=正常） -->
        <div v-if="isLiveStream" class="mini-live-row">
          <LiveStatusDot
            :display-state="playbackDisplayState"
            :busy-reason="playback?.progressBusyReason ?? null"
            :is-playing="Boolean(playback?.isPlaying)"
          />
        </div>
        <SliderRoot
          v-else
          class="mini-progress echo-slider echo-slider-progress no-drag"
          :model-value="miniProgressSliderValue"
          :max="playback?.duration || 100"
          :step="0.1"
          :disabled="!playback || playback.duration <= 0"
          :data-dragging="isDraggingSeek"
          :aria-busy="isProgressBusy"
          :aria-label="progressAriaLabel"
          @pointerdown.capture="handleSeekStart"
          @update:model-value="handleSeekUpdate"
          @value-commit="handleSeekCommitWithSnap"
          @pointerup="handleSeekPointerUp"
          @pointercancel="handleSeekCancel"
        >
          <SliderTrack class="echo-slider-track">
            <SliderRange class="echo-slider-range">
              <ProgressBusyOverlay v-if="isProgressBusy" />
            </SliderRange>
          </SliderTrack>
          <SliderThumb class="echo-slider-thumb" :aria-label="progressAriaLabel" />
          <AbLoopProgressOverlay
            :loop="playback?.abLoop ?? null"
            :duration="playback?.duration ?? 0"
          />
        </SliderRoot>
      </div>

      <MiniLyricPanel
        v-show="isLyricOpen"
        :lyric="displayLyric"
        :title="lyricTitle"
        :artist="lyricArtist"
        :cover-url="lyricCoverUrl"
        :played-color="appearance?.lyricPlayedColor"
        :unplayed-color="appearance?.lyricUnplayedColor"
        :lyric-style="appearance?.lyricStyle"
        :visible="isLyricOpen"
        :expand-direction="expandDirection"
        :timeline-source="liveLyricTimelineSource"
        :seek-timestamp="playback?.seekTimestamp ?? 0"
        :aria-hidden="!isLyricOpen"
      />

      <div
        v-show="isQueueOpen || (isPreparingExpand && preparingExpandedMode === 'queue')"
        class="mini-queue no-drag"
        :aria-hidden="!isQueueOpen"
      >
        <Scrollbar class="mini-queue-list" :content-props="queueScrollContentProps">
          <div ref="containerRef" :style="queueWrapperStyle">
            <div :style="queueOffsetStyle">
              <button
                v-for="entry in visibleQueueTracks"
                :key="entry.track.trackId"
                type="button"
                class="mini-queue-item no-drag"
                :class="{ active: entry.track.trackId === currentQueueTrackId }"
                :style="{ height: `${MINI_QUEUE_ITEM_HEIGHT}px` }"
                :tabindex="isQueueOpen ? 0 : -1"
                :aria-label="`${entry.track.title} - ${entry.track.artist}`"
                @click="playQueueTrack(entry.track.trackId)"
              >
                <div class="mini-queue-cover">
                  <Cover :url="entry.track.coverUrl" :size="80" width="30px" height="30px" />
                  <span
                    v-if="entry.track.trackId === currentQueueTrackId"
                    class="mini-queue-playing"
                  >
                    <Icon
                      :icon="playback?.isPlaying ? iconPause : iconPlay"
                      width="12"
                      height="12"
                    />
                  </span>
                </div>
                <div class="mini-queue-meta">
                  <div class="mini-queue-song">{{ entry.track.title }}</div>
                  <div class="mini-queue-artist">
                    {{ entry.track.artist }}
                  </div>
                </div>
              </button>
            </div>
          </div>
          <div v-if="!queueTracks.length" class="mini-queue-empty">队列为空</div>
        </Scrollbar>
      </div>
    </section>
  </main>
</template>

<style scoped>
.mini-shell {
  width: 100vw;
  height: 100vh;
  box-sizing: border-box;
  background: transparent;
  /* 不使用 -webkit-app-region: drag —— 它会吞掉拖拽区的 pointer 事件导致 hover 闪烁；
     改用 JS 自定义拖动（见 .mini-card 的 pointer 事件） */
  display: flex;
  /* 默认卡片锚定在顶部，向下增高；空间不足时主进程会切到向上展开 */
  align-items: flex-start;
  min-height: 0;
  /* 禁止文本选择/复制 */
  user-select: none;
  -webkit-user-select: none;
  cursor: default;
}

.mini-shell.expand-up {
  align-items: flex-end;
}

.mini-card {
  cursor: default;
  width: 100%;
  /* 折叠态仅控制条高度；展开时 CSS 过渡到「控制条 + 队列」高度，窗口已由主进程一次性放大，
     卡片在窗口内平滑下展，避免逐帧 setBounds 造成的闪烁 */
  height: v-bind(cardCollapsedHeight);
  min-width: 0;
  min-height: 0;
  position: relative;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  /* 客户端边界不占布局空间，控制条高度与原生窗口高度保持一致。 */
  border-radius: var(--radius-shell);
  border: 0;
  box-shadow: inset 0 0 0 1px var(--control-border);
  background: var(--surface-elevated-base);
  color: var(--text-main);
  overflow: hidden;
  transition: height 0.24s cubic-bezier(0.22, 1, 0.36, 1);
  will-change: height;
}

.mini-shell.is-mac .mini-card {
  /* macOS 由原生窗口裁切圆角，内容铺到边缘，避免两层轮廓叠加。 */
  border-radius: 0;
  box-shadow: none;
}

.mini-shell.is-wayland .mini-card {
  -webkit-app-region: drag;
}

.mini-shell.is-wayland .no-drag {
  -webkit-app-region: no-drag;
}

.mini-shell.expand-up .mini-card {
  flex-direction: column-reverse;
}

.mini-shell.is-expanded .mini-card {
  height: v-bind(cardExpandedHeight);
}

.mini-shell.is-preparing-expand .mini-card {
  height: v-bind(cardExpandedHeight);
  transition: none;
}

.mini-controls {
  position: relative;
  flex: 0 0 64px;
  height: 64px;
  display: grid;
  grid-template-columns: 18px 44px minmax(96px, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 0 24px 0 9px;
  box-sizing: border-box;
}

.mini-left-actions {
  width: 18px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  color: var(--icon-main);
}

.mini-window-btn,
.mini-action-btn,
.mini-center-btn {
  border-radius: var(--radius-control);
  border: 0;
  outline: none;
  background: transparent;
  color: inherit;
  padding: 0;
  cursor: pointer;
  transition:
    transform 0.16s ease,
    color 0.16s ease,
    opacity 0.16s ease;
}

.mini-window-btn {
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.mini-pin-btn {
  position: absolute;
  top: 6px;
  right: 7px;
  z-index: 4;
  color: var(--icon-main);
}

.mini-window-btn:hover,
.mini-action-btn:hover,
.mini-center-btn:hover {
  color: var(--text-main);
  opacity: 1;
}

.mini-window-btn.active,
.mini-window-btn.active:hover {
  color: var(--color-primary-text);
  opacity: 1;
}

.mini-window-btn:active,
.mini-action-btn:active,
.mini-center-btn:active {
  transform: scale(0.96);
}

button:disabled {
  opacity: 0.35;
  cursor: default;
  transform: none;
}

.mini-cover,
.mini-cover-placeholder {
  width: 44px;
  height: 44px;
  border-radius: var(--radius-media);
  overflow: hidden;
}

.mini-cover-btn {
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  transition:
    transform 0.16s ease,
    box-shadow 0.16s ease;
}

.mini-cover-btn:hover {
  transform: translateY(-1px);
}

/* Cover 组件默认用 -webkit-mask 径向渐变做圆角，在透明窗口 + 高度过渡的合成下会渲染出黑色条纹；
   这里关闭该 mask，圆角已由外层 border-radius + overflow:hidden 实现 */
.mini-cover :deep(.cover-container) {
  -webkit-mask-image: none;
  mask-image: none;
}

.mini-cover-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--control-muted-bg);
  color: var(--text-secondary);
}

.mini-center {
  min-width: 0;
  position: relative;
  height: 44px;
  display: flex;
  align-items: center;
  /* 仅中间信息/控制区上移，给贴底进度条留白；左侧按钮与封面保持居中不动 */
  margin-bottom: 8px;
}

.mini-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 18px;
  font-weight: 700;
  letter-spacing: 0;
}

.mini-artist {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 1px;
  font-size: 11px;
  line-height: 15px;
  font-weight: 600;
  color: var(--text-secondary);
}

.mini-info,
.mini-hover-controls {
  min-width: 0;
  position: absolute;
  inset: 0;
  transition: opacity 0.18s ease;
}

.mini-info {
  display: flex;
  flex-direction: column;
  justify-content: center;
}

.mini-hover-controls {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  opacity: 0;
  pointer-events: none;
  color: var(--icon-main);
}

.mini-shell.is-hovered .mini-info,
.mini-shell.is-expanded .mini-info {
  opacity: 0;
}

.mini-shell.is-hovered .mini-hover-controls,
.mini-shell.is-expanded .mini-hover-controls {
  opacity: 1;
  pointer-events: auto;
}

.mini-center-btn {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-control);
  /* 与主窗口一致：上一首/下一首默认中性色，hover 才跟随主题色 */
  color: var(--icon-main);
}

.mini-center-btn:hover {
  color: var(--color-primary-text);
  transform: translateY(-1px);
}

.mini-center-play {
  border-radius: 50%;
  width: 30px;
  height: 30px;
  /* 圆形背景用中性底色；图标默认中性、hover/播放时才主题色。 */
  background: var(--control-muted-bg);
  border: 0;
  color: var(--icon-main);
}

.mini-center-play:hover {
  color: var(--color-primary-text);
  transform: scale(1.06);
}

.mini-center-play.playing {
  color: var(--color-primary-text);
}

.play-offset {
  margin-left: 2px;
}

.mini-right-actions {
  display: flex;
  align-items: center;
  gap: 9px;
  color: var(--icon-main);
  /* 与中间区一致上移，给贴底进度条留白 */
  margin-bottom: 8px;
}

.mini-action-btn {
  width: 20px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.mini-action-btn.active {
  color: var(--color-primary-text);
}

.mini-fav-btn:hover {
  color: var(--color-primary-text);
}

.mini-fav-btn.is-favorite,
.mini-fav-btn.is-favorite:hover {
  color: var(--state-danger);
}

/* 音量：图标 + 内联横向滑块。保持在 mini 窗口内部，避免 hover 触发窗口尺寸变化。 */
.mini-volume {
  position: relative;
  display: flex;
  align-items: center;
}

.mini-volume-slider {
  position: absolute;
  right: 100%;
  top: 50%;
  transform: translateY(-50%);
  margin-right: 4px;
  display: flex;
  align-items: center;
  gap: 7px;
  width: 132px;
  padding: 7px 10px 7px 12px;
  border-radius: var(--radius-popover);
  background: var(--surface-elevated-base);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
  z-index: 6;
  opacity: 0;
  pointer-events: none;
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
}

.mini-volume.open .mini-volume-slider {
  opacity: 1;
  pointer-events: auto;
  cursor: pointer;
}

.mini-volume-track {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  height: 12px;
}

.mini-volume-label {
  flex: 0 0 auto;
  width: 24px;
  text-align: right;
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.mini-progress {
  position: absolute;
  left: 91px;
  right: 16px;
  bottom: 5px;
  height: 16px;
  border-radius: 999px;
  background: transparent;
  overflow: visible;
  cursor: pointer;
  display: flex;
  align-items: center;
}

/* 直播流的 LIVE 徽标占位与 mini-progress 同一足迹，整组居中 */
.mini-live-row {
  position: absolute;
  left: 91px;
  right: 16px;
  bottom: 5px;
  height: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.mini-queue {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 0;
  opacity: 0;
  transform: translateY(-8px);
  transition:
    opacity 0.18s ease,
    transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
}

.mini-shell.is-expanded .mini-queue {
  border-top: 1px solid var(--control-border);
  opacity: 1;
  transform: none;
}

.mini-shell.is-expanded.expand-up .mini-queue {
  border-top: 0;
  border-bottom: 1px solid var(--control-border);
  transform: none;
}

.mini-shell.expand-up .mini-queue {
  transform: translateY(8px);
}

.mini-queue-list {
  flex: 1 1 auto;
  min-height: 0;
}

.mini-queue-list :deep(.mini-queue-scroll-content) {
  padding: 6px;
}

.mini-queue-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 0 7px;
  border: 0;
  border-radius: var(--radius-item);
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
  box-sizing: border-box;
  transition: background 0.14s ease;
}

.mini-queue-item:hover {
  background: var(--row-hover-bg);
}

.mini-queue-item.active {
  background: var(--row-active-bg);
}

.mini-queue-cover {
  position: relative;
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  border-radius: var(--radius-media);
  overflow: hidden;
}

.mini-queue-cover :deep(.cover-container) {
  -webkit-mask-image: none;
  mask-image: none;
}

.mini-queue-playing {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.42);
  color: #fff;
}

.mini-queue-meta {
  min-width: 0;
  flex: 1 1 auto;
}

.mini-queue-song {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
  line-height: 16px;
}

.mini-queue-item.active .mini-queue-song {
  color: var(--color-primary-text);
}

.mini-queue-artist {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  line-height: 14px;
  color: var(--text-secondary);
}

.mini-queue-empty {
  padding: 24px 0;
  text-align: center;
  font-size: 12px;
  color: var(--text-secondary);
}

.dark .mini-volume-slider {
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4);
}
</style>
