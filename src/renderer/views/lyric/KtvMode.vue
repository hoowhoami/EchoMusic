<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useLyricStore, type LyricLine } from '@/stores/lyric';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { usePlayerControls } from '@/composables/usePlayerControls';
import { createLyricTimeline, findLyricIndexAtTimeMs } from '@/composables/useLyricTimeline';
import { isLyricLineFiltered } from '@/utils/lyricFilter';
import { isPageFrozen, onPageFreezeChange } from '@/utils/pageFreeze';
import { cancelScheduledFrame, scheduleDrawFrame, type FrameHandle } from '@/utils/frameBudget';
import { extractStaticLyricLines } from '../../../shared/lyrics';
import { useLyricSkin } from './composables/useLyricSkin';
import { HOST_SKIN_KEYS, LYRIC_SKIN_KTV_DEFAULTS, type LyricSkinConfigKtv } from './skins/config';

const props = withDefaults(
  defineProps<{
    /** 壁纸窗口里只保留歌词画面，隐藏原声/伴奏切换等交互控件。 */
    interactive?: boolean;
  }>(),
  { interactive: true },
);

const lyricStore = useLyricStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const { currentTrack, isResolvedCloudSource, isAudioEffectPresetSelectionDisabled } =
  usePlayerControls();
const { settings } = useLyricSkin<LyricSkinConfigKtv>(HOST_SKIN_KEYS.ktv, LYRIC_SKIN_KTV_DEFAULTS);

const lyricFontFamily = computed(() => settingStore.buildLyricFontFamily());

const lyricFilterConfig = computed(() => ({
  enabled: settingStore.lyricFilterEnabled,
  pattern: settingStore.lyricFilterPattern,
}));

// 与其它歌词皮肤一致：先剔除过滤规则命中的行，再按可见行定位当前句
const visibleLines = computed(() => {
  const config = lyricFilterConfig.value;
  const lines = lyricStore.displayLines;
  if (!config.enabled) return lines;
  return lines.filter((line) => !isLyricLineFiltered(line, config));
});

// 与 AMLL 间奏点一致：前奏/句间空白达到 7 秒才进入等待提示，避免短停顿闪烁
const KTV_INTERLUDE_GAP_MS = 7000;

// 左右对唱：沿用桌面歌词 alignment='both' 的规则，偶数句靠左、奇数句靠右
const sideClass = (index: number) => (index % 2 === 0 ? 'is-left' : 'is-right');

const currentIndex = ref(-1);
const isInterlude = ref(false);
const interludeNextIndex = ref(-1);
const isInterludeLoading = computed(() => lyricStore.isLoading && visibleLines.value.length === 0);
const showInterludeDots = computed(() => isInterlude.value || isInterludeLoading.value);
let interludeSpan = { active: false, startMs: 0, endMs: 0, nextIndex: -1 };

const currentLine = computed<LyricLine | undefined>(() =>
  !isInterlude.value && currentIndex.value >= 0
    ? visibleLines.value[currentIndex.value]
    : undefined,
);
const nextLineIndex = computed(() => {
  if (isInterlude.value) return interludeNextIndex.value;
  if (currentIndex.value < 0) return visibleLines.value.length > 0 ? 0 : -1;
  const next = currentIndex.value + 1;
  return next < visibleLines.value.length ? next : -1;
});
const nextLine = computed<LyricLine | undefined>(() =>
  nextLineIndex.value >= 0 ? visibleLines.value[nextLineIndex.value] : undefined,
);
const currentSideClass = computed(() => sideClass(currentIndex.value < 0 ? 0 : currentIndex.value));
const nextSideClass = computed(() => sideClass(nextLineIndex.value < 0 ? 0 : nextLineIndex.value));
const interludeSideClass = computed(() =>
  sideClass(nextLineIndex.value < 0 ? 0 : nextLineIndex.value),
);

const lineText = (line: LyricLine | undefined) =>
  line ? line.text || (line.characters ?? []).map((char) => char.text).join('') : '';

const currentLineText = computed(() => lineText(currentLine.value));
const nextLineText = computed(() => lineText(nextLine.value));

// 当前句的副歌词（音译 / 翻译）：跟随全局歌词显示开关
const secondaryLines = computed(() => {
  const line = currentLine.value;
  if (!line) return [];
  const lines: string[] = [];
  const romanized = line.romanized?.trim();
  const translated = line.translated?.trim();
  if (lyricStore.showRomanization && romanized) lines.push(romanized);
  if (lyricStore.showTranslation && translated) lines.push(translated);
  return lines;
});

const staticLyricLines = computed(() => extractStaticLyricLines(lyricStore.rawLyric));
const hasStaticLyrics = computed(
  () =>
    visibleLines.value.length === 0 && !lyricStore.isLoading && staticLyricLines.value.length > 0,
);

// ── 原声 / 伴奏快捷切换：本质是伴唱混音开关与滑块的快捷入口，不再独立实现 ──
const stemMixingEnabled = computed(() => Boolean(settingStore.stemMixingEnabled));
const stemBalance = computed(() => {
  const value = Number(settingStore.stemBalance ?? 0);
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
});
const stemMixActive = computed(() => stemMixingEnabled.value && Boolean(playerStore.stemMixStream));
const presetEffectActive = computed(() => playerStore.audioEffect !== 'none');
const isAccompaniment = computed(
  () => !presetEffectActive.value && stemMixActive.value && stemBalance.value > 0.005,
);
const isOriginal = computed(
  () => !presetEffectActive.value && (!stemMixActive.value || Math.abs(stemBalance.value) <= 0.005),
);
const effectSwitching = computed(
  () => playerStore.audioEffectApplying || (stemMixingEnabled.value && playerStore.isLoading),
);
const effectDisabled = computed(
  () =>
    !currentTrack.value ||
    isResolvedCloudSource.value ||
    isAudioEffectPresetSelectionDisabled.value ||
    playerStore.audioEffectApplying ||
    playerStore.isLoading,
);
const selectEffect = (effect: 'none' | 'accompaniment') => {
  if (effectDisabled.value) return;
  if (effect === 'accompaniment') {
    if (stemMixingEnabled.value && stemMixActive.value && stemBalance.value >= 0.995) return;
    if (!stemMixingEnabled.value) playerStore.setStemMixingEnabled(true);
    playerStore.setStemBalance(1);
    return;
  }
  // 原声：有其他歌曲音效时先退回原声；混音开启时再把滑块拨回原声位置
  if (presetEffectActive.value) {
    playerStore.setAudioEffect('none');
    return;
  }
  if (!stemMixingEnabled.value || (stemMixActive.value && Math.abs(stemBalance.value) <= 0.005))
    return;
  playerStore.setStemBalance(0);
};

// ── 卡拉 OK 逐字进度：每个时间片独立填充，不把不同宽度的片段等分为整行比例 ──
const timeline = createLyricTimeline();
const currentLayoutRef = ref<HTMLElement | null>(null);
const textSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
let layoutObserver: ResizeObserver | null = null;
let segmentLayouts: Array<{
  width: number;
  fragments: Array<{ width: number; box: HTMLElement; fill: HTMLElement }>;
}> = [];

const getTimelineMs = () =>
  timeline.getTimelineMs({ clock: playerStore.playbackClock }, lyricStore.currentTimeOffset, 0);

const lineStartMs = (line: LyricLine) =>
  Number(line.characters?.[0]?.startTime) || Math.round((Number(line.time) || 0) * 1000);

const lineEndMs = (line: LyricLine, lines: LyricLine[], index: number) => {
  const start = lineStartMs(line);
  const chars = line.characters ?? [];
  const lastEnd = Number(chars[chars.length - 1]?.endTime) || 0;
  // 普通 LRC 的固定三秒只是占位值，不能作为真实句尾推导间奏或着色时长。
  if (!line.charactersEstimated && lastEnd > start) return lastEnd;
  const nextStart = lines[index + 1] ? lineStartMs(lines[index + 1]) : 0;
  return nextStart > start ? nextStart : start + 4000;
};

/** 推导当前时间是否处于前奏或句间长空白（间奏），返回锚定的等待区间。 */
const resolveInterludeSpan = (lines: LyricLine[], index: number, timelineMs: number) => {
  if (lines.length > 0) {
    const firstStart = lineStartMs(lines[0]);
    if (timelineMs < firstStart) {
      return {
        active: firstStart >= KTV_INTERLUDE_GAP_MS,
        startMs: 0,
        endMs: firstStart,
        nextIndex: 0,
      };
    }
  }
  if (index >= 0 && index < lines.length - 1) {
    const end = lineEndMs(lines[index], lines, index);
    const nextStart = lineStartMs(lines[index + 1]);
    if (nextStart > end && timelineMs >= end && timelineMs < nextStart) {
      return {
        active: nextStart - end >= KTV_INTERLUDE_GAP_MS,
        startMs: end,
        endMs: nextStart,
        nextIndex: index + 1,
      };
    }
  }
  return { active: false, startMs: 0, endMs: 0, nextIndex: -1 };
};

const currentSegments = computed(() => {
  const line = currentLine.value;
  if (!line) return [];
  const chars = line.characters ?? [];
  const hasWordTiming =
    !line.charactersEstimated && chars.some((char) => char.endTime > char.startTime);
  const slices = hasWordTiming
    ? chars
    : [
        {
          text: lineText(line),
          startTime: lineStartMs(line),
          endTime: lineEndMs(line, visibleLines.value, currentIndex.value),
        },
      ];
  return slices.map((slice) => ({
    startTime: Number(slice.startTime) || 0,
    endTime: Number(slice.endTime) || Number(slice.startTime) || 0,
    // 不 trim 空白；换行保留为独立 br，字素可自然折行，不能让覆盖层横跨多行裁剪。
    fragments: Array.from(textSegmenter.segment(slice.text), ({ segment }) => ({
      text: segment,
      breakLine: /^(?:\r\n|\r|\n)$/.test(segment),
    })),
  }));
});

const measureSegments = () => {
  segmentLayouts = Array.from(
    currentLayoutRef.value?.querySelectorAll<HTMLElement>('.ktv-segment') ?? [],
    (segment) => {
      const fragments = Array.from(segment.querySelectorAll<HTMLElement>('.ktv-fragment')).map(
        (fragment) => ({
          width: fragment.getBoundingClientRect().width,
          box: fragment,
          fill: fragment.querySelector<HTMLElement>('.ktv-line-fill')!,
        }),
      );
      return { width: fragments.reduce((sum, fragment) => sum + fragment.width, 0), fragments };
    },
  );
};

const applyProgress = (timelineMs: number) => {
  currentSegments.value.forEach((segment, index) => {
    const layout = segmentLayouts[index];
    if (!layout) return;
    const { startTime: start, endTime: end } = segment;
    const progress =
      timelineMs >= end ? 1 : timelineMs <= start ? 0 : (timelineMs - start) / (end - start);
    let remaining = layout.width * progress;
    for (const fragment of layout.fragments) {
      // 一个时间片可能包含多字、多空格或跨行：按真实排版宽度填充，而非按字数估宽。
      const filled = fragment.width > 0 ? Math.min(1, Math.max(0, remaining / fragment.width)) : 0;
      fragment.fill.style.setProperty('--ktv-progress', `${(filled * 100).toFixed(2)}%`);
      remaining -= fragment.width;
    }
  });
};

// ── 间奏三点：参考 AMLL 间奏点，三颗圆点按等待时长依次点亮，容器呼吸式缩放 ──
const interludeRef = ref<HTMLElement | null>(null);

const applyInterludeDots = (timelineMs: number) => {
  const el = interludeRef.value;
  if (!el || !interludeSpan.active) return;
  const gap = Math.max(1, interludeSpan.endMs - interludeSpan.startMs);
  const elapsed = Math.min(Math.max(timelineMs - interludeSpan.startMs, 0), gap);
  const fadeIn = Math.min(1, elapsed / 180);
  const fadeOut = Math.min(1, Math.max(0, (gap - elapsed) / 300));
  el.style.opacity = String(Math.min(fadeIn, fadeOut));
  const hold = Math.min(500, gap * 0.1);
  const reserve = Math.min(1000, gap * 0.15);
  const body = Math.max(0, gap - hold - reserve);
  const internal = Math.max(0, elapsed - hold);
  const segment = body / 3;
  const dots = el.children;
  for (let i = 0; i < dots.length; i += 1) {
    const dot = dots[i] as HTMLElement;
    let progress = 1;
    if (body > 0) {
      const t = Math.min(1, Math.max(0, (internal - i * segment) / Math.max(1, segment)));
      progress = t * t * (3 - 2 * t);
    }
    dot.style.opacity = String(0.2 + 0.7 * progress);
  }
};

const resetInterludeStyles = () => {
  const el = interludeRef.value;
  if (!el) return;
  el.style.opacity = '';
  for (const dot of Array.from(el.children)) {
    (dot as HTMLElement).style.opacity = '';
  }
};

watch(
  [isInterlude, isInterludeLoading],
  ([interludeActive]) => {
    if (interludeActive) applyInterludeDots(getTimelineMs());
    else resetInterludeStyles();
  },
  { flush: 'post' },
);

const refresh = () => {
  const lines = visibleLines.value;
  const timelineMs = getTimelineMs();
  const index = findLyricIndexAtTimeMs(lines, timelineMs);
  if (index !== currentIndex.value) currentIndex.value = index;
  interludeSpan = resolveInterludeSpan(lines, index, timelineMs);
  if (interludeSpan.active !== isInterlude.value) isInterlude.value = interludeSpan.active;
  if (interludeSpan.active) {
    if (interludeSpan.nextIndex !== interludeNextIndex.value) {
      interludeNextIndex.value = interludeSpan.nextIndex;
    }
    applyInterludeDots(timelineMs);
  } else {
    applyProgress(timelineMs);
  }
};

// 只在换行/布局变化时读尺寸，33ms 刷新仅写 DOM 样式；暂停 seek 也要补写新节点。
watch(
  [currentSegments, currentLayoutRef],
  async () => {
    await nextTick();
    layoutObserver?.disconnect();
    measureSegments();
    if (currentLayoutRef.value) layoutObserver?.observe(currentLayoutRef.value);
    // 容器被最大宽度约束时换字体可能不改变容器尺寸，仍需观察字素盒的实际宽度。
    for (const layout of segmentLayouts) {
      for (const fragment of layout.fragments) layoutObserver?.observe(fragment.box);
    }
    applyProgress(getTimelineMs());
  },
  { flush: 'post' },
);

// ── 33ms 逐帧刷新：只在播放且页面可见时运行 ──
let rafId: FrameHandle | null = null;
let lastRafTime = 0;

const rafLoop = (timestamp: number) => {
  rafId = null;
  if (timestamp - lastRafTime >= 33) {
    lastRafTime = timestamp;
    refresh();
  }
  rafId = scheduleDrawFrame('ktv', rafLoop);
};

const isPageVisible = () => document.visibilityState !== 'hidden' && !isPageFrozen();

const startRaf = () => {
  if (rafId !== null) return;
  lastRafTime = performance.now();
  rafId = scheduleDrawFrame('ktv', rafLoop);
};

const stopRaf = () => {
  if (rafId === null) return;
  cancelScheduledFrame(rafId);
  rafId = null;
};

const syncRaf = () => {
  if (playerStore.isPlaying && isPageVisible()) startRaf();
  else stopRaf();
};

const handleVisibilityChange = () => {
  if (!isPageVisible()) {
    stopRaf();
    return;
  }
  refresh();
  syncRaf();
};

const handlePageFreeze = (frozen: boolean) => {
  if (frozen) {
    stopRaf();
    return;
  }
  refresh();
  syncRaf();
};

let disposePageFreeze: (() => void) | null = null;

watch(
  () => playerStore.playbackClock,
  () => {
    refresh();
    syncRaf();
  },
);

watch(
  () => playerStore.isPlaying,
  () => {
    refresh();
    syncRaf();
  },
);

watch(
  () => lyricStore.currentTimeOffset,
  () => refresh(),
);

watch(
  [
    visibleLines,
    () => lyricStore.lyricsMode,
    () => lyricStore.showTranslation,
    () => lyricStore.showRomanization,
  ],
  () => {
    currentIndex.value = -1;
    refresh();
  },
);

onMounted(() => {
  layoutObserver = new ResizeObserver(() => {
    measureSegments();
    applyProgress(getTimelineMs());
  });
  if (currentLayoutRef.value) layoutObserver.observe(currentLayoutRef.value);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  disposePageFreeze = onPageFreezeChange(handlePageFreeze);
  refresh();
  syncRaf();
});

onUnmounted(() => {
  layoutObserver?.disconnect();
  layoutObserver = null;
  segmentLayouts = [];
  stopRaf();
  disposePageFreeze?.();
  disposePageFreeze = null;
  document.removeEventListener('visibilitychange', handleVisibilityChange);
});
</script>

<template>
  <div
    class="ktv-mode"
    :style="{
      fontFamily: lyricFontFamily,
      '--ktv-font-scale': String(settings.fontScale || 1),
    }"
  >
    <div class="ktv-lyrics">
      <!-- 前奏/间奏或歌词加载等待：类似 AMLL 的三点等待提示 -->
      <div
        v-if="showInterludeDots"
        ref="interludeRef"
        class="ktv-line-current ktv-interlude"
        :class="[
          interludeSideClass,
          { 'is-loading': !isInterlude, 'is-paused': !playerStore.isPlaying },
        ]"
        role="status"
        :aria-label="isInterlude ? '间奏中' : '歌词加载中'"
      >
        <span class="ktv-interlude-dot"></span>
        <span class="ktv-interlude-dot"></span>
        <span class="ktv-interlude-dot"></span>
      </div>

      <!-- 当前句：按桌面歌词左右对唱规则交替靠左/靠右，已唱部分蓝色白描边，未唱白色 -->
      <div v-else-if="currentLine" class="ktv-line-current" :class="currentSideClass">
        <div ref="currentLayoutRef" class="ktv-line-stack" :aria-label="currentLineText">
          <span v-for="(segment, index) in currentSegments" :key="index" class="ktv-segment">
            <template v-for="(fragment, fragmentIndex) in segment.fragments" :key="fragmentIndex">
              <br v-if="fragment.breakLine" />
              <span v-else class="ktv-fragment">
                <span class="ktv-line-layer ktv-line-base">{{ fragment.text }}</span>
                <span class="ktv-line-layer ktv-line-fill" aria-hidden="true">
                  {{ fragment.text }}
                </span>
              </span>
            </template>
          </span>
        </div>
        <div v-if="secondaryLines.length" class="ktv-line-secondary">
          <p v-for="(text, index) in secondaryLines" :key="index">{{ text }}</p>
        </div>
      </div>

      <div v-else-if="hasStaticLyrics" class="ktv-static-lines">
        <p v-for="(line, index) in staticLyricLines" :key="`${index}-${line}`">{{ line }}</p>
      </div>

      <div v-else-if="!visibleLines.length" class="ktv-empty">
        {{ lyricStore.isLoading ? '歌词加载中…' : '暂无歌词' }}
      </div>

      <!-- 下一句：按对唱规则位于当前句对侧 -->
      <div v-if="nextLineText" class="ktv-line-next" :class="nextSideClass">
        <span class="ktv-next-text">{{ nextLineText }}</span>
      </div>
    </div>

    <!-- 原声 / 伴奏一键切换 -->
    <div
      v-if="props.interactive"
      class="ktv-effect-switch no-drag"
      role="group"
      aria-label="原声与伴奏切换"
    >
      <div class="ktv-effect-pill">
        <button
          type="button"
          class="ktv-effect-btn"
          :class="{ 'is-active': isOriginal }"
          :aria-pressed="isOriginal"
          :disabled="effectDisabled"
          title="切换为原声"
          @click="selectEffect('none')"
        >
          原声
        </button>
        <button
          type="button"
          class="ktv-effect-btn"
          :class="{ 'is-active': isAccompaniment }"
          :aria-pressed="isAccompaniment"
          :disabled="effectDisabled"
          title="切换为伴奏"
          @click="selectEffect('accompaniment')"
        >
          伴奏
        </button>
      </div>
      <span v-if="effectSwitching" class="ktv-effect-status" role="status">正在切换…</span>
      <span
        v-else-if="playerStore.audioEffectError"
        class="ktv-effect-status is-error"
        role="status"
        :title="playerStore.audioEffectError"
      >
        {{ playerStore.audioEffectError }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.ktv-mode {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  color: #fff;
}

.ktv-lyrics {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  user-select: none;
}

/* 当前句：偏下，留出底部播放控制栏空间；左右对唱按句序奇偶切换靠边 */
.ktv-line-current {
  position: absolute;
  bottom: clamp(120px, 21%, 320px);
  display: flex;
  flex-direction: column;
  max-width: min(74vw, 1400px);
}

.ktv-line-current.is-left {
  left: clamp(24px, 6vw, 140px);
  right: auto;
  align-items: flex-start;
  text-align: left;
  transform-origin: left center;
}

.ktv-line-current.is-right {
  right: clamp(24px, 6vw, 140px);
  left: auto;
  align-items: flex-end;
  text-align: right;
  transform-origin: right center;
}

.ktv-line-stack {
  position: relative;
  display: inline-block;
  max-width: 100%;
  font-size: calc(clamp(34px, 4vw, 84px) * var(--ktv-font-scale, 1));
  font-weight: 900;
  line-height: 1.18;
  letter-spacing: 0.02em;
  white-space: pre-wrap;
}

.ktv-segment {
  display: inline;
}

/* 字素盒的宽度来自真实字体排版；底字决定尺寸，覆盖层不参与换行，空格也保留宽度。 */
.ktv-fragment {
  position: relative;
  display: inline-block;
  white-space: pre;
}

.ktv-line-layer {
  display: block;
}

/* 未唱文字：白字 + 深色描边与投影 */
.ktv-line-base {
  position: relative;
  color: #fff;
  -webkit-text-stroke: 0.045em rgb(0 0 0 / 55%);
  paint-order: stroke fill;
  text-shadow:
    0 0.06em 0.18em rgb(0 0 0 / 85%),
    0 0.02em 0.04em rgb(0 0 0 / 90%);
}

/* 已唱覆盖层：蓝色字 + 白色描边，通过裁剪宽度模拟 KTV 划词进度 */
.ktv-line-fill {
  position: absolute;
  inset: 0;
  color: #2442ff;
  -webkit-text-stroke: 0.06em #fff;
  paint-order: stroke fill;
  text-shadow: 0 0.06em 0.18em rgb(0 0 0 / 85%);
  clip-path: inset(0 calc(100% - var(--ktv-progress, 0%)) 0 0);
  pointer-events: none;
}

.ktv-line-secondary {
  display: flex;
  flex-direction: column;
  gap: 0.12em;
  margin-top: 0.14em;
  max-width: 100%;
}

.ktv-line-current.is-right .ktv-line-secondary {
  align-items: flex-end;
  text-align: right;
}

.ktv-line-secondary p {
  margin: 0;
  font-size: calc(clamp(16px, 1.5vw, 30px) * var(--ktv-font-scale, 1));
  font-weight: 600;
  line-height: 1.35;
  color: rgb(255 255 255 / 90%);
  text-shadow: 0 0.08em 0.25em rgb(0 0 0 / 85%);
  white-space: pre-wrap;
  word-break: break-word;
}

/* 下一句：位于当前句对侧的白字预告 */
.ktv-line-next {
  position: absolute;
  bottom: clamp(48px, 7%, 120px);
  max-width: min(68vw, 1200px);
}

.ktv-line-next.is-left {
  left: clamp(24px, 5vw, 140px);
  right: auto;
  text-align: left;
}

.ktv-line-next.is-right {
  right: clamp(24px, 5vw, 140px);
  left: auto;
  text-align: right;
}

/* 前奏/间奏等待提示：三点依次点亮 + 容器呼吸缩放（对齐 AMLL 间奏点观感） */
.ktv-line-current.ktv-interlude {
  flex-direction: row;
  align-items: center;
  gap: 0.18em;
  padding: 0.4em 0;
  font-size: calc(clamp(34px, 4vw, 84px) * var(--ktv-font-scale, 1));
  opacity: 0;
  animation: ktv-interlude-breathe 4s ease-in-out infinite;
}

.ktv-line-current.ktv-interlude.is-paused {
  animation-play-state: paused;
}

.ktv-interlude-dot {
  display: inline-block;
  width: 0.3em;
  height: 0.3em;
  border-radius: 50%;
  background: #fff;
  opacity: 0.2;
  box-shadow: 0 0.04em 0.12em rgb(0 0 0 / 60%);
}

/* 歌词加载中：三点循环等待动画 */
.ktv-line-current.ktv-interlude.is-loading {
  opacity: 1;
  animation: none;
}

.ktv-interlude.is-loading .ktv-interlude-dot {
  animation: ktv-interlude-dot-wave 1.2s ease-in-out infinite;
}

.ktv-interlude.is-loading .ktv-interlude-dot:nth-child(2) {
  animation-delay: 0.16s;
}

.ktv-interlude.is-loading .ktv-interlude-dot:nth-child(3) {
  animation-delay: 0.32s;
}

@keyframes ktv-interlude-breathe {
  0%,
  100% {
    transform: scale(1);
  }
  50% {
    transform: scale(1.25);
  }
}

@keyframes ktv-interlude-dot-wave {
  0%,
  100% {
    opacity: 0.2;
    transform: scale(1);
  }
  40% {
    opacity: 0.9;
    transform: scale(1.12);
  }
}

.ktv-next-text {
  display: inline-block;
  font-size: calc(clamp(26px, 2.9vw, 60px) * var(--ktv-font-scale, 1));
  font-weight: 800;
  line-height: 1.2;
  letter-spacing: 0.02em;
  color: #fff;
  -webkit-text-stroke: 0.04em rgb(0 0 0 / 50%);
  paint-order: stroke fill;
  text-shadow: 0 0.06em 0.18em rgb(0 0 0 / 85%);
  white-space: pre-wrap;
  word-break: break-word;
}

.ktv-static-lines {
  position: absolute;
  left: 0;
  right: 0;
  bottom: clamp(120px, 22%, 300px);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.5em;
  padding: 0 8vw;
}

.ktv-static-lines p {
  margin: 0;
  font-size: calc(clamp(24px, 2.6vw, 52px) * var(--ktv-font-scale, 1));
  font-weight: 800;
  line-height: 1.25;
  text-align: center;
  color: #fff;
  text-shadow: 0 0.06em 0.18em rgb(0 0 0 / 85%);
  white-space: pre-wrap;
}

.ktv-empty {
  position: absolute;
  left: 50%;
  bottom: 24%;
  transform: translateX(-50%);
  font-size: 22px;
  font-weight: 600;
  color: rgb(255 255 255 / 82%);
  text-shadow: 0 2px 12px rgb(0 0 0 / 80%);
  white-space: nowrap;
}

/* 原声 / 伴奏切换：左上角悬浮胶囊 */
.ktv-effect-switch {
  position: absolute;
  top: 12px;
  left: clamp(12px, 1.6vw, 24px);
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 10px;
  pointer-events: auto;
}

.ktv-effect-pill {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 999px;
  background: rgb(14 15 20 / 62%);
  border: 1px solid rgb(255 255 255 / 16%);
  box-shadow: 0 6px 24px rgb(0 0 0 / 32%);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
}

.ktv-effect-btn {
  min-width: 64px;
  height: 32px;
  padding: 0 18px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: rgb(255 255 255 / 78%);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    background-color 0.18s ease,
    color 0.18s ease,
    opacity 0.18s ease;
}

.ktv-effect-btn:hover:not(:disabled):not(.is-active) {
  color: #fff;
  background: rgb(255 255 255 / 10%);
}

.ktv-effect-btn.is-active {
  background: #fff;
  color: #12141a;
  font-weight: 700;
}

.ktv-effect-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.ktv-effect-status {
  max-width: 240px;
  overflow: hidden;
  font-size: 12px;
  font-weight: 500;
  color: rgb(255 255 255 / 82%);
  text-shadow: 0 1px 6px rgb(0 0 0 / 80%);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ktv-effect-status.is-error {
  color: #ffd166;
}

@media (prefers-reduced-motion: reduce) {
  .ktv-effect-btn {
    transition: none;
  }
  .ktv-line-current.ktv-interlude,
  .ktv-interlude.is-loading .ktv-interlude-dot {
    animation: none;
  }
}
</style>
