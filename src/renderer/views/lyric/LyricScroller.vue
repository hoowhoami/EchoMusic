<script setup lang="ts">
import {
  computed,
  ref,
  watch,
  nextTick,
  onMounted,
  onUnmounted,
  type ComponentPublicInstance,
} from 'vue';
import { useLyricStore, type LyricLine } from '@/stores/lyric';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { LYRIC_FONT_WEIGHTS } from './skins/config';
import { extractStaticLyricLines, hasWordByWordTiming } from '../../../shared/lyrics';
import { useLyricScroll } from './composables/useLyricScroll';
import { useYrcAnimation } from './composables/useYrcAnimation';
import { createStableLyricIndex } from '@/composables/useStableLyricIndex';
import { formatDuration } from '@/utils/format';
import { isPageFrozen, onPageFreezeChange } from '@/utils/pageFreeze';
import { cancelScheduledFrame, scheduleDrawFrame, type FrameHandle } from '@/utils/frameBudget';
import { buildFilteredLyricEntries, resolveVisibleLyricIndex } from '@/utils/lyricFilter';
import { iconPlay } from '@/icons';
import {
  getPluginLyricEffectClassNames,
  getPluginLyricEffectSummary,
  registerPluginLyricEffectHost,
  type PluginLyricEffectSnapshot,
} from '@/plugins/lyricEffects';

interface Props {
  collapsed?: boolean;
  /** 皮肤配置：字号 / 字重索引 / 已播色 / 未播色，缺省回退到歌词 store 的全局值。 */
  fontScale?: number;
  fontWeightIndex?: number;
  playedColor?: string;
  unplayedColor?: string;
  /** 相邻句间距倍率（0.5~2），缺省 1。 */
  lineSpacingScale?: number;
  /** 主副歌词间距倍率（0~2），缺省 1。 */
  secondarySpacingScale?: number;
  /** 已解析的自定义副行颜色；空值沿用既有已播/未播色叠加透明度。 */
  secondaryColor?: string;
}

const props = withDefaults(defineProps<Props>(), {
  collapsed: false,
});

const resolvedFontScale = computed(() =>
  typeof props.fontScale === 'number' ? props.fontScale : lyricStore.fontScale,
);
const resolvedFontWeightIndex = computed(() =>
  typeof props.fontWeightIndex === 'number' ? props.fontWeightIndex : lyricStore.fontWeightIndex,
);
const resolvedFontWeightValue = computed(
  () => LYRIC_FONT_WEIGHTS[Math.max(0, Math.min(8, resolvedFontWeightIndex.value))] ?? 900,
);
const resolvedLineSpacingScale = computed(() =>
  typeof props.lineSpacingScale === 'number' && Number.isFinite(props.lineSpacingScale)
    ? Math.min(2, Math.max(0.5, props.lineSpacingScale))
    : 1,
);
const resolvedSecondarySpacingScale = computed(() =>
  typeof props.secondarySpacingScale === 'number' && Number.isFinite(props.secondarySpacingScale)
    ? Math.min(2, Math.max(0, props.secondarySpacingScale))
    : 1,
);
const rowVerticalPadding = computed(
  () => `${(props.collapsed ? 3 : 16) * resolvedLineSpacingScale.value}px`,
);
const secondaryTopMargin = computed(() => `${4 * resolvedSecondarySpacingScale.value}px`);
const effectivePlayedColor = computed(() => props.playedColor || lyricStore.effectivePlayedColor);
const effectiveUnplayedColor = computed(
  () => props.unplayedColor || lyricStore.effectiveUnplayedColor,
);
const customSecondaryColor = computed(() => props.secondaryColor?.trim() || '');
const hasCustomSecondaryColor = computed(() => Boolean(customSecondaryColor.value));

const lyricStore = useLyricStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();

const lyricEffectRootRef = ref<HTMLElement | null>(null);
const lyricListRef = ref<HTMLElement | null>(null);
const lyricEffectOverlayRef = ref<HTMLElement | null>(null);
const scrollTargetIndex = ref(-1);
const reducedMotion = ref(false);
let lyricEffectHostRegistration: ReturnType<typeof registerPluginLyricEffectHost> | null = null;
let reducedMotionQuery: MediaQueryList | null = null;
let containerResizeObserver: ResizeObserver | null = null;

const collapsedRef = computed(() => props.collapsed);

// 主歌词页只提前滚动，不提前切换当前行，避免逐字进度听起来抢拍。
const LYRIC_SCROLL_LOOKAHEAD_MS = 100;

const lyricFilterConfig = computed(() => ({
  enabled: settingStore.lyricFilterEnabled,
  pattern: settingStore.lyricFilterPattern,
}));

const resolveVisibleIndex = (idx: number) =>
  resolveVisibleLyricIndex(lyricStore.displayLines, idx, lyricFilterConfig.value);

const rawCurrentIndex = ref(-1);
const currentIndex = ref(rawCurrentIndex.value);
const scrollIndex = computed(() => {
  const index = resolveVisibleIndex(scrollTargetIndex.value);
  return index >= 0 ? index : currentIndex.value;
});
const { scrollHighlightIndex, scrollToLine, handleWheel, dispose } = useLyricScroll(
  () => lyricListRef.value,
  collapsedRef,
  scrollIndex,
);

const {
  getLyricTimelineMs,
  getTimelineRevision,
  updateYrcDom,
  syncSeekAnchor,
  registerMainChar,
  registerSubChar,
  resetCharRegistry,
} = useYrcAnimation(currentIndex);

type CharRefEl = Element | ComponentPublicInstance | null;
const toHtmlEl = (el: CharRefEl): HTMLElement | null => (el instanceof HTMLElement ? el : null);

const hasLyrics = computed(() => lyricStore.displayLines.length > 0);
const staticLyricLines = computed(() => extractStaticLyricLines(lyricStore.rawLyric));
const hasStaticLyrics = computed(
  () => !hasLyrics.value && !lyricStore.isLoading && staticLyricLines.value.length > 0,
);
const titleFontSize = computed(() => `${1.5 * resolvedFontScale.value}rem`);
const secondaryFontSize = computed(() => `${1.2 * resolvedFontScale.value}rem`);
const secondaryFontWeight = computed(() =>
  String(Math.max(500, resolvedFontWeightValue.value - 200)),
);
const lyricFontFamily = computed(() => settingStore.buildLyricFontFamily());
// 逐字渐变背景（已播色 → 未播色）
const activeYrcBgStyle = computed(
  () =>
    `linear-gradient(to right, ${effectivePlayedColor.value} 50%, ${effectiveUnplayedColor.value} 50%)`,
);
// 副行配置了自定义颜色时，已播使用该颜色、未播使用同色降低透明度，保留逐字扫色进度对比。
const secondaryYrcBgStyle = computed(() =>
  hasCustomSecondaryColor.value
    ? `linear-gradient(to right, ${customSecondaryColor.value} 50%, color-mix(in srgb, ${customSecondaryColor.value} 55%, transparent) 50%)`
    : activeYrcBgStyle.value,
);

// 判断行是否有逐字数据：只认源歌词自带的逐字时间戳，估算时间轴整行直显。
// 副歌词（音译/翻译）的逐字高亮同样以此为前提，与主行一并退回整行直显。
const isYrcLine = (line: Pick<LyricLine, 'characters' | 'charactersEstimated'>) =>
  hasWordByWordTiming(line);

// 注音标注（音译显示在每个字上方）所需的字号：比主歌词小一档
const rubyFontSize = computed(() => `${0.62 * 1.5 * resolvedFontScale.value}rem`);
// 是否以注音方式渲染该行的音译（需开启注音模式，否则音译作为独立副行显示）
// 注音把音译标在每个字正上方，只有该行真有逐字时间戳时才成立——否则每个字上方
// 该放哪个音也是估的。估算行退回整行直显 + 下方音译副行（见下方副行分支的
// !isRubyLine 兜底），内容不丢，只是不再逐字对齐。
const isRubyLine = (line: LyricLine) =>
  isYrcLine(line) &&
  lyricStore.showRomanization &&
  lyricStore.showRomanizationAsRuby &&
  (line.rubyUnits?.length ?? 0) > 0;

const handleLineClick = (time: number) => {
  playerStore.seek(time);
  if (!playerStore.isPlaying) {
    playerStore.togglePlay();
  }
  // seek 后立即更新当前行索引并滚动到对应位置
  nextTick(() => {
    rawCurrentIndex.value = resolveVisibleIndex(
      lyricStore.findIndexAtTimeMs(Math.round(time * 1000) + lyricStore.currentTimeOffset),
    );
    resetStableCurrentIndex(Math.round(time * 1000) + lyricStore.currentTimeOffset);
    scrollTargetIndex.value = lyricStore.findIndexAtTimeMs(
      Math.round(time * 1000) + lyricStore.currentTimeOffset + LYRIC_SCROLL_LOOKAHEAD_MS,
    );
    scrollToLine(scrollIndex.value, true);
    updateYrcDom();
    notifyLyricEffectHost();
  });
};

const handleLyricWheel = () => {
  handleWheel();
};

const lyricEntries = computed(() =>
  buildFilteredLyricEntries(lyricStore.displayLines, lyricFilterConfig.value).map((entry) => {
    const { line, index, filtered } = entry;
    const distance = currentIndex.value >= 0 ? index - currentIndex.value : 0;
    const scrollDistance = scrollIndex.value >= 0 ? index - scrollIndex.value : distance;
    return {
      line,
      index,
      distance,
      absDistance: Math.abs(distance),
      scrollDistance,
      filtered,
    };
  }),
);

const lyricEffectClassName = computed(() => getPluginLyricEffectClassNames('page').join(' '));
const lyricEffectSummary = computed(() => getPluginLyricEffectSummary('page'));

const getLineStartMs = (line: (typeof lyricStore.displayLines)[number]) =>
  line.characters?.[0]?.startTime ?? Math.round((Number(line.time) || 0) * 1000);

const stableLyricIndex = createStableLyricIndex();

const applyStableCurrentIndex = (timelineMs: number) => {
  const index = stableLyricIndex.apply(rawCurrentIndex.value, timelineMs);
  if (currentIndex.value !== index) currentIndex.value = index;

  return index;
};

const resetStableCurrentIndex = (timelineMs: number) => {
  const index = stableLyricIndex.reset(rawCurrentIndex.value, timelineMs);
  if (currentIndex.value !== index) currentIndex.value = index;
  return index;
};

const buildLyricEffectSnapshot = (): PluginLyricEffectSnapshot => {
  const timelineMs = getLyricTimelineMs(0);
  const index = currentIndex.value;
  const time = Math.max(0, (timelineMs - lyricStore.currentTimeOffset) / 1000);

  return {
    scope: 'page',
    lines: lyricStore.displayLines,
    currentIndex: index,
    scrollIndex: scrollIndex.value,
    currentLine: index >= 0 ? (lyricStore.displayLines[index] ?? null) : null,
    currentTime: time,
    duration: playerStore.duration,
    playbackRate: playerStore.playbackRate,
    isPlaying: playerStore.isPlaying,
    timelineMs,
    clock: playerStore.playbackClock,
    seekTimestamp: playerStore.seekTimestamp,
    lyricOffsetMs: lyricStore.currentTimeOffset,
    lyricsMode: lyricStore.lyricsMode,
    collapsed: props.collapsed,
    hasLyrics: hasLyrics.value,
    reducedMotion: reducedMotion.value,
    appearance: {
      playedColor: effectivePlayedColor.value,
      unplayedColor: effectiveUnplayedColor.value,
      fontFamily: lyricFontFamily.value,
      fontScale: resolvedFontScale.value,
      fontWeight: resolvedFontWeightValue.value,
    },
  };
};

// 上次写入歌词特效根元素的离散状态，避免每帧重复写 DOM 触发整片歌词区重绘（内存泄漏根因）。
const lastEffectRootState = {
  currentIndex: Number.NaN,
  scrollIndex: Number.NaN,
  playing: '',
  collapsed: '',
  reducedMotion: '',
};

const syncLyricEffectLineCurrentState = (root: HTMLElement, index: number) => {
  const rows = root.querySelectorAll<HTMLElement>('[data-echo-lyric-row][data-echo-lyric-index]');
  rows.forEach((row) => {
    const rowIndex = Number(row.dataset.echoLyricIndex);
    const isCurrent = Number.isFinite(rowIndex) && rowIndex === index;
    const value = isCurrent ? 'true' : 'false';
    const distance = index >= 0 && Number.isFinite(rowIndex) ? rowIndex - index : 0;

    row.dataset.echoLyricCurrent = value;
    row.dataset.echoLyricDistance = String(distance);
    row.dataset.echoLyricAbsDistance = String(Math.abs(distance));
    row.style.setProperty('--echo-lyric-distance', String(distance));
    row.style.setProperty('--echo-lyric-abs-distance', String(Math.abs(distance)));

    row.querySelectorAll<HTMLElement>('[data-echo-lyric-line]').forEach((line) => {
      line.dataset.echoLyricCurrent = value;
    });
  });
};

// 同步歌词特效根元素状态。
// 注意：timelineMs / currentTime / playbackRate 等每帧变化的高频数据「不再写成 CSS 变量」，
// 因为把它们逐帧写到带 mask-image/isolation/contain 的歌词根上会触发整片歌词区重绘，
// 渲染进程光栅缓存持续堆积导致内存泄漏。插件统一通过 host.subscribe 的快照获取这些数据
// （PluginLyricEffectSnapshot 已包含 timelineMs/currentTime/playbackRate）。
// 这里只写「离散、低频」状态，且仅在值真正变化时才写，确保稳定播放时每帧零 DOM 写入。
const syncLyricEffectRootState = (snapshot: PluginLyricEffectSnapshot) => {
  const root = lyricEffectRootRef.value;
  if (!root) return;

  if (lastEffectRootState.currentIndex !== snapshot.currentIndex) {
    lastEffectRootState.currentIndex = snapshot.currentIndex;
    root.style.setProperty('--echo-lyric-current-index', String(snapshot.currentIndex));
    lyricListRef.value?.setAttribute(
      'data-echo-lyric-current-index',
      String(snapshot.currentIndex),
    );
    syncLyricEffectLineCurrentState(root, snapshot.currentIndex);
  }
  if (lastEffectRootState.scrollIndex !== scrollIndex.value) {
    lastEffectRootState.scrollIndex = scrollIndex.value;
    root.style.setProperty('--echo-lyric-scroll-index', String(scrollIndex.value));
  }

  const playing = playerStore.isPlaying ? 'true' : 'false';
  if (lastEffectRootState.playing !== playing) {
    lastEffectRootState.playing = playing;
    root.dataset.echoLyricPlaying = playing;
  }
  const collapsed = props.collapsed ? 'true' : 'false';
  if (lastEffectRootState.collapsed !== collapsed) {
    lastEffectRootState.collapsed = collapsed;
    root.dataset.echoLyricCollapsed = collapsed;
  }
  const reduced = reducedMotion.value ? 'true' : 'false';
  if (lastEffectRootState.reducedMotion !== reduced) {
    lastEffectRootState.reducedMotion = reduced;
    root.dataset.echoLyricReducedMotion = reduced;
  }
};

const notifyLyricEffectHost = () => {
  const snapshot = buildLyricEffectSnapshot();
  syncLyricEffectRootState(snapshot);
  lyricEffectHostRegistration?.notify(snapshot);
};

const setupLyricEffectHost = () => {
  if (lyricEffectHostRegistration) return;
  const root = lyricEffectRootRef.value;
  const scroller = lyricListRef.value;
  const overlay = lyricEffectOverlayRef.value;
  if (!root || !scroller || !overlay) return;

  lyricEffectHostRegistration = registerPluginLyricEffectHost({
    scope: 'page',
    root,
    scroller,
    overlay,
    getSnapshot: buildLyricEffectSnapshot,
  });
  notifyLyricEffectHost();
};

const updateReducedMotion = () => {
  reducedMotion.value = Boolean(reducedMotionQuery?.matches);
  notifyLyricEffectHost();
};

let lastTimelineRevision = -1;
const refreshLyricIndexes = (options?: { resetStable?: boolean }) => {
  const lyricTimelineMs = getLyricTimelineMs(0);
  rawCurrentIndex.value = resolveVisibleIndex(lyricStore.findIndexAtTimeMs(lyricTimelineMs));
  const revision = getTimelineRevision();
  if (options?.resetStable || revision !== lastTimelineRevision) {
    resetStableCurrentIndex(lyricTimelineMs);
  } else {
    applyStableCurrentIndex(lyricTimelineMs);
  }
  lastTimelineRevision = revision;
  scrollTargetIndex.value = lyricStore.findIndexAtTimeMs(
    lyricTimelineMs + LYRIC_SCROLL_LOOKAHEAD_MS,
  );
  notifyLyricEffectHost();
};

// 逐字歌词 RAF 更新
let rafId: FrameHandle | null = null;
let lastRafTime = 0;

// 逐字刷新交给预算调度器排帧：壁纸设定了更低帧率时出帧数真的降到目标值，
// 而不是每个刷新周期都把合成器叫醒只为了跳过一次绘制。
const rafLoop = (timestamp: number) => {
  rafId = null;
  if (timestamp - lastRafTime >= 33) {
    lastRafTime = timestamp;
    refreshLyricIndexes();
    updateYrcDom();
  }
  rafId = scheduleDrawFrame('lyric', rafLoop);
};

const startRaf = () => {
  if (rafId !== null) return;
  lastRafTime = performance.now();
  rafId = scheduleDrawFrame('lyric', rafLoop);
};

const stopRaf = () => {
  if (rafId !== null) {
    cancelScheduledFrame(rafId);
    rafId = null;
  }
};

/**
 * 逐字歌词只在「正在播放且窗口可见」时需要逐帧刷新。
 * 窗口隐藏（最小化/被遮挡）时停表：此时没有任何像素会被绘制，
 * 继续跑 rAF 只会白烧主线程并挤占插件与频谱的帧预算。
 * 重新可见时立即补一次全量刷新，避免回到前台看到错位的歌词。
 */
const isPageVisible = () => document.visibilityState !== 'hidden' && !isPageFrozen();

const syncRaf = () => {
  if (playerStore.isPlaying && isPageVisible()) startRaf();
  else stopRaf();
};

const handleVisibilityChange = () => {
  if (!isPageVisible()) {
    stopRaf();
    return;
  }
  // 回到前台：先用当前播放位置纠正索引，再决定是否继续逐帧刷新。
  refreshLyricIndexes();
  updateYrcDom();
  syncRaf();
};

// 壁纸窗口冻结时同样停表：桌面被盖住或暂停且不显示壁纸，屏幕上没有观众，
// 逐帧刷新只是白烧 CPU。解冻后补一次全量刷新，避免停在冻结那一刻的错位歌词。
const handlePageFreeze = (frozen: boolean) => {
  if (frozen) {
    stopRaf();
    return;
  }
  refreshLyricIndexes();
  updateYrcDom();
  syncRaf();
};

watch(
  () => playerStore.playbackClock,
  () => {
    // 33ms rAF 循环运行期间本 watch（250ms 节流的 playbackClock）属重复劳动，
    // 仅跳过补帧刷新；但仍须调用 syncRaf()：暂停/隐藏时循环要靠它停表，
    // 否则 rafId 一直非空，stopRaf 永远不会执行。
    if (rafId !== null) {
      syncRaf();
      return;
    }
    refreshLyricIndexes();
    updateYrcDom();
    syncRaf();
  },
);

let disposePageFreeze: (() => void) | null = null;

onMounted(() => {
  reducedMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
  updateReducedMotion();
  reducedMotionQuery?.addEventListener?.('change', updateReducedMotion);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  disposePageFreeze = onPageFreezeChange(handlePageFreeze);
  syncSeekAnchor();
  refreshLyricIndexes({ resetStable: true });
  updateYrcDom();
  syncRaf();
  nextTick(() => {
    setupLyricEffectHost();
    scrollToLine(scrollIndex.value, false);
  });
  // 收起态下容器高度变化（如底部控制栏显隐过渡、窗口缩放）时实时重新贴底定位，
  // 避免容器底边上移而滚动位置未更新导致歌词被控制栏遮挡。
  if (typeof ResizeObserver !== 'undefined' && lyricListRef.value) {
    containerResizeObserver = new ResizeObserver(() => {
      if (props.collapsed) scrollToLine(scrollIndex.value, false, true);
    });
    containerResizeObserver.observe(lyricListRef.value);
  }
});

onUnmounted(() => {
  containerResizeObserver?.disconnect();
  containerResizeObserver = null;
  stopRaf();
  dispose();
  lyricEffectHostRegistration?.dispose();
  lyricEffectHostRegistration = null;
  reducedMotionQuery?.removeEventListener?.('change', updateReducedMotion);
  reducedMotionQuery = null;
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  disposePageFreeze?.();
  disposePageFreeze = null;
});

// 收起/展开时重新定位（瞬间跳转，不用动画）
watch(
  () => props.collapsed,
  (collapsed) => {
    nextTick(() => {
      scrollToLine(scrollIndex.value, false, collapsed);
      notifyLyricEffectHost();
    });
  },
);

watch(
  () => lyricStore.lyricsMode,
  async () => {
    await nextTick();
    scrollToLine(scrollIndex.value, false);
    notifyLyricEffectHost();
  },
);

watch(
  () => lyricStore.currentTimeOffset,
  async () => {
    refreshLyricIndexes({ resetStable: true });
    await nextTick();
    updateYrcDom();
    notifyLyricEffectHost();
    scrollToLine(scrollIndex.value, false, props.collapsed);
  },
);

watch(
  () => [lyricStore.loadedHash, lyricStore.displayLines],
  async () => {
    resetCharRegistry();
    refreshLyricIndexes({ resetStable: true });
    await nextTick();
    updateYrcDom();
    notifyLyricEffectHost();
    scrollToLine(scrollIndex.value, false, props.collapsed);
  },
);
</script>

<template>
  <div
    ref="lyricEffectRootRef"
    class="lyric-scroller-wrap echo-lyric-effect-host"
    :class="lyricEffectClassName"
    data-echo-lyric-host="page"
    :data-echo-lyric-effect-count="lyricEffectSummary.count"
    :data-echo-lyric-effect-decorator="lyricEffectSummary.hasDecorator ? 'true' : 'false'"
  >
    <div
      ref="lyricListRef"
      class="lyric-scroller"
      :class="{ 'is-collapsed': props.collapsed }"
      :style="{ fontFamily: lyricFontFamily }"
      data-echo-lyric-scroller="page"
      :data-echo-lyric-current-index="currentIndex"
      :data-echo-lyric-scroll-index="scrollIndex"
      @wheel.passive="handleLyricWheel"
    >
      <template v-if="hasLyrics">
        <div
          :style="{
            paddingTop: props.collapsed ? '60vh' : '40vh',
            paddingBottom: props.collapsed ? '10px' : '40vh',
          }"
        >
          <div
            v-for="entry in lyricEntries"
            :key="`${entry.index}-${entry.line.time}`"
            :hidden="entry.filtered"
            class="lyric-row"
            :data-lyric-index="entry.index"
            data-echo-lyric-row
            :data-echo-lyric-index="entry.index"
            :data-echo-lyric-current="currentIndex === entry.index ? 'true' : 'false'"
            :data-echo-lyric-filtered="entry.filtered ? 'true' : 'false'"
            :data-echo-lyric-distance="entry.distance"
            :data-echo-lyric-abs-distance="entry.absDistance"
            :data-echo-lyric-scroll-distance="entry.scrollDistance"
            :style="{
              '--echo-lyric-index': String(entry.index),
              '--echo-lyric-line-start-ms': String(getLineStartMs(entry.line)),
              '--echo-lyric-distance': String(entry.distance),
              '--echo-lyric-abs-distance': String(entry.absDistance),
              '--echo-lyric-scroll-distance': String(entry.scrollDistance),
              paddingTop: rowVerticalPadding,
              paddingBottom: rowVerticalPadding,
              opacity: props.collapsed
                ? entry.index === currentIndex || entry.index === currentIndex + 1
                  ? 1
                  : 0
                : undefined,
              transition: 'opacity 0.5s cubic-bezier(0.4,0,0.2,1)',
            }"
          >
            <div
              :class="[
                'lyric-line',
                currentIndex === entry.index ? 'is-current' : 'is-idle',
                scrollHighlightIndex === entry.index ? 'is-scroll-highlight' : '',
              ]"
              data-echo-lyric-line
              :data-echo-lyric-index="entry.index"
              :data-echo-lyric-current="currentIndex === entry.index ? 'true' : 'false'"
              :data-echo-lyric-scroll-highlight="
                scrollHighlightIndex === entry.index ? 'true' : 'false'
              "
              @dblclick.prevent.stop="handleLineClick(entry.line.time)"
            >
              <!-- 主歌词 -->
              <span
                class="block leading-[1.24] tracking-[0.01em]"
                data-echo-lyric-primary
                :style="{
                  fontSize: titleFontSize,
                  fontWeight: String(resolvedFontWeightValue),
                }"
              >
                <!-- 注音模式：音译逐字标注在每个字上方 -->
                <template v-if="isRubyLine(entry.line)">
                  <span class="lyric-ruby-wrap" data-echo-lyric-ruby-line>
                    <span
                      v-for="(unit, ui) in entry.line.rubyUnits"
                      :key="ui"
                      class="lyric-ruby-unit"
                      data-echo-lyric-ruby-unit
                    >
                      <span
                        class="lyric-ruby-text"
                        data-echo-lyric-secondary
                        data-echo-lyric-secondary-kind="romanized"
                        :style="{
                          fontSize: rubyFontSize,
                          fontWeight: secondaryFontWeight,
                          opacity: hasCustomSecondaryColor ? 1 : undefined,
                        }"
                      >
                        <span
                          v-if="unit.ruby"
                          :ref="(el) => registerSubChar(entry.index, 'romanized', ui, toHtmlEl(el))"
                          class="lyric-yrc-char lyric-ruby-char"
                          data-echo-lyric-char
                          :data-echo-lyric-char-index="ui"
                          data-echo-lyric-secondary-kind="romanized"
                          :style="{ backgroundImage: secondaryYrcBgStyle }"
                          >{{ unit.ruby }}</span
                        >
                      </span>
                      <span class="lyric-ruby-base">
                        <span
                          v-for="(char, ci) in unit.chars"
                          :key="ci"
                          :ref="
                            (el) => registerMainChar(entry.index, unit.charStart + ci, toHtmlEl(el))
                          "
                          class="lyric-yrc-char"
                          data-echo-lyric-char
                          :data-echo-lyric-char-index="unit.charStart + ci"
                          :style="{ backgroundImage: activeYrcBgStyle }"
                          >{{ char.text }}</span
                        >
                      </span>
                    </span>
                  </span>
                </template>
                <!-- 逐字歌词 -->
                <template v-else-if="isYrcLine(entry.line)">
                  <span class="lyric-yrc-line-wrap">
                    <span
                      v-for="(char, ci) in entry.line.characters"
                      :key="ci"
                      :ref="(el) => registerMainChar(entry.index, ci, toHtmlEl(el))"
                      class="lyric-yrc-char"
                      data-echo-lyric-char
                      :data-echo-lyric-char-index="ci"
                      :style="{
                        backgroundImage: activeYrcBgStyle,
                      }"
                      >{{ char.text }}</span
                    >
                  </span>
                </template>
                <!-- 普通歌词 -->
                <template v-else>
                  <span
                    :style="{
                      color:
                        currentIndex === entry.index
                          ? effectivePlayedColor
                          : effectiveUnplayedColor,
                    }"
                    >{{ entry.line.text }}</span
                  >
                </template>
              </span>

              <!-- 音译/翻译 -->
              <template v-if="lyricStore.lyricsMode === 'both' && lyricStore.secondaryEnabled">
                <span
                  v-if="entry.line.romanized?.trim() && !isRubyLine(entry.line)"
                  class="lyric-subline block max-w-full truncate"
                  data-echo-lyric-secondary
                  data-echo-lyric-secondary-kind="romanized"
                  :style="{
                    marginTop: secondaryTopMargin,
                    fontSize: secondaryFontSize,
                    fontWeight: secondaryFontWeight,
                    color: hasCustomSecondaryColor
                      ? customSecondaryColor
                      : currentIndex === entry.index && !isYrcLine(entry.line)
                        ? effectivePlayedColor
                        : effectiveUnplayedColor,
                    opacity: hasCustomSecondaryColor ? 1 : 0.7,
                  }"
                >
                  <!-- 音译逐字高亮 -->
                  <template
                    v-if="
                      isYrcLine(entry.line) &&
                      entry.line.romanizedCharacters &&
                      entry.line.romanizedCharacters.length > 1
                    "
                  >
                    <span class="lyric-yrc-sub-wrap">
                      <span
                        v-for="(char, ci) in entry.line.romanizedCharacters"
                        :key="ci"
                        :ref="(el) => registerSubChar(entry.index, 'romanized', ci, toHtmlEl(el))"
                        class="lyric-yrc-sub-char"
                        data-echo-lyric-char
                        :data-echo-lyric-char-index="ci"
                        data-echo-lyric-secondary-kind="romanized"
                        :style="{
                          backgroundImage: secondaryYrcBgStyle,
                        }"
                        >{{ char.text }}</span
                      >
                    </span>
                  </template>
                  <template v-else>
                    {{ entry.line.romanized.trim() }}
                  </template>
                </span>
                <span
                  v-if="entry.line.translated?.trim()"
                  class="lyric-subline block max-w-full truncate"
                  data-echo-lyric-secondary
                  data-echo-lyric-secondary-kind="translated"
                  :style="{
                    marginTop: secondaryTopMargin,
                    fontSize: secondaryFontSize,
                    fontWeight: secondaryFontWeight,
                    color: hasCustomSecondaryColor
                      ? customSecondaryColor
                      : currentIndex === entry.index && !isYrcLine(entry.line)
                        ? effectivePlayedColor
                        : effectiveUnplayedColor,
                    opacity: hasCustomSecondaryColor ? 1 : 0.55,
                  }"
                >
                  <!-- 翻译逐字高亮 -->
                  <template
                    v-if="
                      isYrcLine(entry.line) &&
                      entry.line.translatedCharacters &&
                      entry.line.translatedCharacters.length > 1
                    "
                  >
                    <span class="lyric-yrc-sub-wrap">
                      <span
                        v-for="(char, ci) in entry.line.translatedCharacters"
                        :key="ci"
                        :ref="(el) => registerSubChar(entry.index, 'translated', ci, toHtmlEl(el))"
                        class="lyric-yrc-sub-char"
                        data-echo-lyric-char
                        :data-echo-lyric-char-index="ci"
                        data-echo-lyric-secondary-kind="translated"
                        :style="{
                          backgroundImage: secondaryYrcBgStyle,
                        }"
                        >{{ char.text }}</span
                      >
                    </span>
                  </template>
                  <template v-else>
                    {{ entry.line.translated.trim() }}
                  </template>
                </span>
              </template>
              <template v-else>
                <span
                  v-if="lyricStore.lineSecondaryText(entry.line) && !isRubyLine(entry.line)"
                  class="lyric-subline block max-w-full truncate"
                  data-echo-lyric-secondary
                  :data-echo-lyric-secondary-kind="lyricStore.lyricsMode"
                  :style="{
                    marginTop: secondaryTopMargin,
                    fontSize: secondaryFontSize,
                    fontWeight: secondaryFontWeight,
                    color: hasCustomSecondaryColor
                      ? customSecondaryColor
                      : currentIndex === entry.index && !isYrcLine(entry.line)
                        ? effectivePlayedColor
                        : effectiveUnplayedColor,
                    opacity: hasCustomSecondaryColor ? 1 : 0.7,
                  }"
                >
                  <!-- 单模式逐字高亮（音译） -->
                  <template
                    v-if="
                      isYrcLine(entry.line) &&
                      lyricStore.lyricsMode === 'romanization' &&
                      entry.line.romanizedCharacters &&
                      entry.line.romanizedCharacters.length > 1
                    "
                  >
                    <span class="lyric-yrc-sub-wrap">
                      <span
                        v-for="(char, ci) in entry.line.romanizedCharacters"
                        :key="ci"
                        :ref="(el) => registerSubChar(entry.index, 'romanized', ci, toHtmlEl(el))"
                        class="lyric-yrc-sub-char"
                        data-echo-lyric-char
                        :data-echo-lyric-char-index="ci"
                        data-echo-lyric-secondary-kind="romanized"
                        :style="{
                          backgroundImage: secondaryYrcBgStyle,
                        }"
                        >{{ char.text }}</span
                      >
                    </span>
                  </template>
                  <!-- 单模式逐字高亮（翻译） -->
                  <template
                    v-else-if="
                      isYrcLine(entry.line) &&
                      lyricStore.lyricsMode === 'translation' &&
                      entry.line.translatedCharacters &&
                      entry.line.translatedCharacters.length > 1
                    "
                  >
                    <span class="lyric-yrc-sub-wrap">
                      <span
                        v-for="(char, ci) in entry.line.translatedCharacters"
                        :key="ci"
                        :ref="(el) => registerSubChar(entry.index, 'translated', ci, toHtmlEl(el))"
                        class="lyric-yrc-sub-char"
                        data-echo-lyric-char
                        :data-echo-lyric-char-index="ci"
                        data-echo-lyric-secondary-kind="translated"
                        :style="{
                          backgroundImage: secondaryYrcBgStyle,
                        }"
                        >{{ char.text }}</span
                      >
                    </span>
                  </template>
                  <template v-else>
                    {{ lyricStore.lineSecondaryText(entry.line) }}
                  </template>
                </span>
              </template>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="hasStaticLyrics">
        <div class="static-lyric-list">
          <div
            v-for="(line, index) in staticLyricLines"
            :key="`${line}-${index}`"
            class="static-lyric-row"
            data-echo-lyric-static-row
            :data-echo-lyric-index="index"
            :style="{
              color: effectiveUnplayedColor,
              fontSize: titleFontSize,
              fontWeight: String(resolvedFontWeightValue),
            }"
          >
            {{ line }}
          </div>
        </div>
      </template>

      <!-- 空状态 -->
      <div v-else class="flex h-full items-center justify-center text-center">
        <div class="space-y-3">
          <p class="text-[28px] font-semibold opacity-80">
            {{ lyricStore.isLoading ? '歌词加载中…' : '暂无歌词' }}
          </p>
        </div>
      </div>
    </div>

    <div
      ref="lyricEffectOverlayRef"
      class="echo-lyric-effect-overlay"
      data-echo-lyric-effect-overlay
      aria-hidden="true"
    ></div>

    <!-- 固定位置时间标签：滚轮停止后显示在右侧中心（在 scroller 外面，不被 mask 裁剪） -->
    <button
      v-if="scrollHighlightIndex >= 0 && hasLyrics"
      class="lyric-time-tag-fixed"
      @click.stop="handleLineClick(lyricStore.displayLines[scrollHighlightIndex]?.time ?? 0)"
    >
      <Icon :icon="iconPlay" width="9" height="9" class="lyric-time-tag-icon" />
      <span>{{ formatDuration(lyricStore.displayLines[scrollHighlightIndex]?.time ?? 0) }}</span>
    </button>
  </div>
</template>

<style scoped>
.lyric-scroller-wrap {
  position: relative;
  height: 100%;
  width: 100%;
}

.echo-lyric-effect-host {
  isolation: isolate;
  --echo-lyric-current-index: -1;
  --echo-lyric-scroll-index: -1;
  --echo-lyric-current-time: 0;
  --echo-lyric-timeline-ms: 0;
  --echo-lyric-playback-rate: 1;
}

.lyric-scroller {
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: none;
  -ms-overflow-style: none;
  position: relative;
  mask-image: linear-gradient(180deg, transparent 0%, black 10%, black 90%, transparent 100%);
  -webkit-mask-image: linear-gradient(
    180deg,
    transparent 0%,
    black 10%,
    black 90%,
    transparent 100%
  );
  z-index: 1;
}

.lyric-scroller.is-collapsed {
  mask-image: none;
  -webkit-mask-image: none;
}

.lyric-scroller::-webkit-scrollbar {
  display: none;
}

.echo-lyric-effect-overlay {
  position: absolute;
  inset: 0;
  z-index: 2;
  overflow: hidden;
  pointer-events: none;
}

.lyric-row {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px 8px;
}

.lyric-line {
  min-width: 0;
  max-width: 100%;
  padding: 6px 16px;
  border-radius: var(--radius-control);
  cursor: default;
  transition: opacity 0.22s ease;
  position: relative;
  text-align: center;
}

.lyric-line > span {
  cursor: pointer;
}

.is-collapsed .lyric-line > span {
  cursor: default;
}

.lyric-line.is-idle {
  opacity: 0.6;
}

.lyric-line.is-current {
  opacity: 1;
}

.lyric-line.is-scroll-highlight {
  opacity: 1;
}

.lyric-time-tag-fixed {
  position: fixed;
  right: 16px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 60;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 5px 12px;
  border-radius: var(--radius-item);
  background: var(--control-muted-bg);
  border: 1px solid var(--control-border);
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
  cursor: pointer;
  transition: all 0.2s ease;
  white-space: nowrap;
}

.lyric-time-tag-fixed:hover {
  background: var(--control-hover-bg);
  color: var(--color-primary-text);
}

.lyric-yrc-char {
  display: inline;
  background-clip: text;
  -webkit-background-clip: text;
  color: transparent;
  background-size: 200% 100%;
  background-repeat: no-repeat;
  background-position-x: 100%;
}

.lyric-yrc-line-wrap {
  display: inline;
  contain: layout paint;
  isolation: isolate;
}

.lyric-yrc-sub-char {
  display: inline;
  background-clip: text;
  -webkit-background-clip: text;
  color: transparent;
  background-size: 200% 100%;
  background-repeat: no-repeat;
  background-position-x: 100%;
}

.lyric-yrc-sub-wrap {
  display: inline;
  contain: layout paint;
  isolation: isolate;
}

.lyric-subline {
  opacity: 0.6;
}

.lyric-line.is-current .lyric-subline {
  opacity: 0.75;
}

/* ── 注音标注（音译显示在每个字上方，类似汉字注音 / 日文振假名） ── */
.lyric-ruby-wrap {
  display: inline;
  contain: layout paint;
  isolation: isolate;
}

/* 每个注音单元是一个纵向的「读音在上、原词在下」的小列 */
.lyric-ruby-unit {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
  vertical-align: baseline;
  /* 避免单元内部换行，换行发生在单元之间 */
  white-space: nowrap;
}

.lyric-ruby-text {
  display: block;
  line-height: 1.1;
  /* 读音比原词窄时不撑开列宽，靠 padding 留出与原词的呼吸空间 */
  padding: 0 0.06em;
  opacity: 0.75;
  /* 即使该单元没有读音也占位，保证同一行内基线对齐 */
  min-height: 1.1em;
  /* 保留读音内部的音节空格 */
  white-space: pre;
}

.lyric-line.is-current .lyric-ruby-text {
  opacity: 0.9;
}

.lyric-ruby-char {
  display: inline;
}

.lyric-ruby-base {
  display: block;
  line-height: 1.24;
  /* 保留原词中的空格（flex 列内单独的空格会被折叠） */
  white-space: pre;
}

.static-lyric-list {
  min-height: 100%;
  padding: 20vh 8px;
}

.static-lyric-row {
  padding: 10px 16px;
  text-align: center;
  line-height: 1.32;
  opacity: 0.86;
}
</style>
