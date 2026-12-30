<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import LyricPage from '@/views/lyric/LyricPage.vue';
import { connectWallpaperSync } from '@/wallpaper/sync';
import { portraitLyricCollapsed } from '@/views/lyric/portraitCollapseState';
import { setPageFrozen } from '@/utils/pageFreeze';
import { setRenderFrameRate } from '@/utils/frameBudget';
import { setWallpaperFrameMode } from '@/wallpaper/frameContract';
import {
  resolvePaintFrame,
  shouldWarmUpWallpaper,
  WALLPAPER_PLUGIN_SURFACE_SELECTOR,
  type WallpaperPaintInput,
} from '@/wallpaper/paintMode';
import { startPluginFrameGate } from '@/wallpaper/pluginFrameGate';
import { pluginRuntimeState } from '@/plugins/runtime';
import WallpaperDim from './WallpaperDim.vue';
import { hexColor, mixRgbColor, parseHexColor } from '@/utils/color';
import WallpaperParticles from './WallpaperParticles.vue';
import {
  DEFAULT_WALLPAPER_SETTINGS,
  DEFAULT_WALLPAPER_TEXTURE,
  frameRateOf,
  getWallpaperPalette,
  type WallpaperSettings,
  type WallpaperState,
  type WallpaperTextureSettings,
} from '../../../shared/wallpaper';

defineOptions({ name: 'wallpaper-page' });

// 壁纸窗口：整页复用主界面的歌词页，只保留画面，不接受鼠标与键盘操作
const state = ref<WallpaperState | null>(null);
const settings = computed<WallpaperSettings>(
  () => state.value?.settings ?? DEFAULT_WALLPAPER_SETTINGS,
);
// 「仅歌词」的画面质感参数，由设置页实时改写，这里只读。
const texture = computed<WallpaperTextureSettings>(
  () => settings.value.texture ?? DEFAULT_WALLPAPER_TEXTURE,
);
// 整套配色：压暗底色、浮尘颜色、歌词颜色都从这里取，只在壁纸窗口生效。
const palette = computed(() => getWallpaperPalette(settings.value.palette));
// 底色层：每套配色各有一套底色，全部由该配色现有的压暗色与浮尘亮色派生，不新增色值。
// 壁纸穿透关闭时它铺满全屏，压在桌面壁纸之上、压暗层之下；开启时整层不渲染。
// 混合比例越小底色越接近压暗色本身（更深、更偏黑），0.15 保留一点浮尘色相不至于变成死黑。
const BASE_TINT_RATIO = 0.15;
const baseColor = computed(() => {
  const dim = parseHexColor(palette.value.dim);
  const tint = parseHexColor(palette.value.particle, { r: 255, g: 255, b: 255 });
  return hexColor(mixRgbColor(dim, tint, BASE_TINT_RATIO));
});
// 配色自带的歌词颜色只在「仅歌词」时生效；「跟随播放页」必须与播放页完全一致。
const lyricColor = computed(() =>
  settings.value.contentMode === 'lyric' ? palette.value.lyric : undefined,
);
// 壁纸看不见的时候整页冻结：停掉浮尘的绘制循环、歌词的逐帧刷新和全部 CSS 动画，
// 合成器没有新帧可画。三种情况 —— 前台窗口最大化（整块屏被盖住）、暂停且不显示
// 壁纸（画面停在最后一句）、暂停且关闭壁纸。只是有窗口遮挡不冻结。
const frozen = computed(() => {
  const reason = state.value?.reason;
  if (!reason || reason === 'disabled' || reason === 'detached') return true;
  // 前台窗口最大化：整块屏被盖住，冻在最后一帧。
  if (reason === 'maximized') return true;
  // 暂停：两种情况都要冻住 —— 'freeze' 是要把画面停在最后一句，'hide' 是窗口本就隐藏。
  if (reason === 'paused') return true;
  return false;
});

// 冻结/解冻：看不见时整页停画，连 rAF 都不再要帧。
watch(frozen, (value) => setPageFrozen(value), { immediate: true });

// 帧预算：把主进程算出的目标帧率交给页面侧的绘制循环（冻结由 frameBudget 自己判断）。
watch(
  // 冻结由 frameBudget 自己按 pageFreeze 判断；这里只下发预算，不能拿 0 兼职
  // 「冻结」（0 的语义是不限，会把预算整个放开）。
  () => state.value?.frameRate ?? 0,
  (fps) => setRenderFrameRate(fps),
  { immediate: true },
);

// 冻结预热：冻结会让自绘壁纸的插件立刻停下循环，可冷启动时它连第一帧都还没画过 ——
// 桌面上就只剩底色，看着像「壁纸没画出来」。暂停这种「把画面停在最后一句给人看」的
// 冻结先放开一小会儿，让插件把当前这帧画完再冻住；被窗口盖住、窗口本身隐藏时没人看，
// 直接冻，不多烧这一秒。
// 插件自绘的画面在冻结时根本不排帧，冷启动时它要等自己的引擎与素材就绪才画得出内容 ——
// 头一秒画出来的还是一片空场景（实测：帧确实在出，桌面上什么都没有）。所以不是「放开
// 一次」就够，而是按逐渐拉长的间隔补几次唤醒，每次只放开一小会儿；最后一次冻住的
// 就是有内容的那一帧。
const WARM_UP_PULSE_MS = 1000;
const WARM_UP_GAPS_MS = [0, 1000, 2000, 4000];
const warmingUp = ref(false);
// 整轮预热（含中间那几段间隔）。间隔里 warmingUp 是 false，但画面还没露出来：
// 这时候把插件画面显示出来只会看到它一跳一跳地换帧，所以藏与让位都按整轮算。
const warmUpSession = ref(false);
// 插件是否已接上帧率契约：由下面的 startPluginFrameGate 回填。
const pluginFrameActive = ref(false);
// 这个窗口里的插件画出过画面没有。只有「从没画出来过」才值得预热：正常暂停时最后
// 一帧就停在屏幕上，再放开一次只会让画面动一下停一下。
const pluginPainted = ref(false);
// 页面上是否有会被预热样式藏起来的自绘画面。纯 DOM 皮肤不在自绘面选择器内、挂载即有内容，
// 预热藏不住它，只会让它平白叠加内置歌词一整轮。自绘面口径统一在 paintMode.ts（CSS 由单测比对）。
const hasWarmUpSurface = ref(false);
let warmUpSurfaceObserver: MutationObserver | null = null;
const syncWarmUpSurface = () => {
  hasWarmUpSurface.value = Boolean(document.querySelector(WALLPAPER_PLUGIN_SURFACE_SELECTOR));
};
const stopWarmUpSurfaceObserver = () => {
  warmUpSurfaceObserver?.disconnect();
  warmUpSurfaceObserver = null;
};
const startWarmUpSurfaceObserver = () => {
  if (warmUpSurfaceObserver || typeof MutationObserver === 'undefined' || !document.body) return;
  syncWarmUpSurface();
  warmUpSurfaceObserver = new MutationObserver(syncWarmUpSurface);
  warmUpSurfaceObserver.observe(document.body, { childList: true, subtree: true });
};
// 自绘面增删只在还没画出画面时影响预热：画出后立即断开，不常驻监听 body 子树；
// 文档重载把 pluginPainted 置回 false 时再恢复监听（该 watch 随 setup 作用域自动停止）。
watch(
  pluginPainted,
  (painted) => {
    if (painted) stopWarmUpSurfaceObserver();
    else startWarmUpSurfaceObserver();
  },
  { immediate: true },
);
// 这一轮暂停迟早要预热（与预热 watch 同一判据 shouldWarmUpWallpaper，确保只在真会预热时为真）。
// 接管歌词要等它走完：预热期间插件自绘面是藏着的，这时候把宿主歌词让出去就是整整一段空白。
const warmUpPending = computed(() =>
  shouldWarmUpWallpaper({
    frozen: frozen.value,
    reason: state.value?.reason,
    pauseBehavior: settings.value.pauseBehavior,
    frameActive: pluginFrameActive.value,
    hasSurface: hasWarmUpSurface.value,
    painted: pluginPainted.value,
  }),
);
// 预热期间插件已经声明要接管歌词：先记下来，等画面露出来再切，免得中途出现空白。
let pendingPluginLyrics = false;
let warmUpTimer: ReturnType<typeof setTimeout> | null = null;
let warmUpGapTimer: ReturnType<typeof setTimeout> | null = null;
const clearWarmUpTimers = () => {
  if (warmUpTimer) clearTimeout(warmUpTimer);
  if (warmUpGapTimer) clearTimeout(warmUpGapTimer);
  warmUpTimer = null;
  warmUpGapTimer = null;
};
// 醒够了：画面已经有内容，冻在这一帧上，以后不再预热。
const finishWarmUp = () => {
  clearWarmUpTimers();
  warmingUp.value = false;
  warmUpSession.value = false;
  pluginPainted.value = true;
};
// 预热被打断（开始播放、窗口被盖住、插件掉了）：不再当作画好了，下次暂停再来。
const endWarmUp = () => {
  clearWarmUpTimers();
  warmingUp.value = false;
  warmUpSession.value = false;
};
const runWarmUpStep = (step: number) => {
  if (step === 0) warmUpSession.value = true;
  const gap = WARM_UP_GAPS_MS[step];
  if (gap === undefined) {
    finishWarmUp();
    return;
  }
  warmUpGapTimer = setTimeout(() => {
    warmUpGapTimer = null;
    warmingUp.value = true;
    warmUpTimer = setTimeout(() => {
      warmUpTimer = null;
      warmingUp.value = false;
      runWarmUpStep(step + 1);
    }, WARM_UP_PULSE_MS);
  }, gap);
};
// 'warming' 是「还没冻住」的过渡态：帧率按设置值放行，冻结标志先不下发。
// 判据在 @/wallpaper/paintMode 里，页面只负责把状态喂进去。
const paintInput = computed<WallpaperPaintInput>(() => ({
  frozen: frozen.value,
  warmingUp: warmingUp.value,
  frameRate: state.value?.frameRate ?? 0,
  // 预热脉冲按「这块屏自己的设定」放行：多屏各屏 frameRates 不同时，全局 frameRate
  // 与所在屏的实际档位对不上，按全局值放行就是按错误帧率跑。主窗口的全局面貌没有
  // displayId（state 是按屏上报的），拿不到才回落全局 frameRate。
  configuredFrameRate: state.value?.displayId
    ? frameRateOf(settings.value, state.value.displayId)
    : settings.value.frameRate,
}));
// 帧率契约：同一份设定也下发给插件（插件自绘循环走自己的 rAF，宿主碰不到）。
// 冻结时仍然带上原来的帧率，让插件知道恢复后该按多少帧跑。
watch(
  paintInput,
  (input) => {
    const plan = resolvePaintFrame(input);
    setWallpaperFrameMode(plan.fps, plan.frozen);
  },
  { immediate: true },
);
watch(
  () =>
    [
      frozen.value,
      state.value?.reason,
      settings.value.pauseBehavior,
      pluginFrameActive.value,
      hasWarmUpSurface.value,
      pluginPainted.value,
    ] as const,
  ([isFrozen, reason, pauseBehavior, frameActive, hasSurface, painted]) => {
    // 播过就说明插件画得出来：之后暂停直接冻住最后那帧，不再预热。
    if (reason === 'playing' && !painted) pluginPainted.value = true;
    // 只有「有自绘面且没画出过画面」的暂停才预热（冷启动那一刻）；其余暂停直接冻住。
    // 判据与 warmUpPending 共用 shouldWarmUpWallpaper，保证「不预热」与「不挂起接管」一致。
    if (
      !shouldWarmUpWallpaper({
        frozen: isFrozen,
        reason,
        pauseBehavior,
        frameActive,
        hasSurface,
        painted,
      })
    ) {
      endWarmUp();
      return;
    }
    clearWarmUpTimers();
    runWarmUpStep(0);
  },
  { immediate: true },
);
// 预热只由上面同一个 watch 驱动：插件文档真正重载（load）时由 onFrameReload 把 pluginPainted
// 置回 false 触发补一轮唤醒；而帧门控 ack 抖动（active 短暂 true→false→true）不代表文档换过，
// 已画过画面（painted 为 true）时不再重跑整轮预热，pauseBehavior 非 freeze 时也不强跑。
// 预热期间插件照常排帧，但画面先藏起来：暂停时不该让人看到它反复动一下停一下。
// 藏起来不影响绘制（实测 opacity:0 时插件仍按 60 帧在排 rAF）。
watch(warmUpSession, (on) => document.body.classList.toggle('wallpaper-warming', on), {
  immediate: true,
});

// 插件自绘的壁纸（3D 皮肤那类）跑在自己的文档里，上面那条 watch 送不进它：这里
// 把同一份设定 postMessage 过去，并等它回 ack。一直等不到就说明这个插件不接契约，
// 交给主进程把窗口一起收起来 —— 隐藏窗口 Chromium 不出帧，插件也就停住了。
let stopPluginFrameGate: (() => void) | null = null;
onMounted(() => {
  syncWarmUpSurface();
  stopPluginFrameGate = startPluginFrameGate({
    onSupportChange: (supported) => {
      pluginFrameActive.value = supported;
      void window.electron?.wallpaper?.reportPluginFrameSupport?.(supported);
    },
    // 「已画过」只随真正的文档重载重置：load 事件才是「这份文档被换掉了」的信号；
    // onSupportChange 只是 ack 的短暂失效（抖动），文档没换，不该当重载跑整轮预热。
    onFrameReload: () => {
      syncWarmUpSurface();
      pluginPainted.value = false;
    },
  });
});
onUnmounted(() => {
  stopWarmUpSurfaceObserver();
  stopPluginFrameGate?.();
  stopPluginFrameGate = null;
});

let disposeState: (() => void) | null = null;
let disposeSync: (() => void) | null = null;

// 壁纸窗口是桌面层上的一层画面：html/body/#app 必须透明，
// 否则「仅歌词」的样式再透也透不出桌面。与桌面歌词、Mini 播放器同一套做法。
const WALLPAPER_WINDOW_CLASS = 'desktop-wallpaper-window';
const setWindowClass = (present: boolean) => {
  const nodes = [document.documentElement, document.body, document.getElementById('app')];
  for (const node of nodes) node?.classList.toggle(WALLPAPER_WINDOW_CLASS, present);
};

// ===== 插件歌词回退契约 =====
// 壁纸窗口同时会加载皮肤插件（例如 3D 歌词页）。插件只有在能自己画出歌词时才回
// 'echomusic:wallpaper-lyrics' 且 detail.available === true；宿主收到声明才隐藏自带歌词。
// 没声明、声明 false、或者 3 秒内没回应，都退回宿主自带歌词，避免出现「一片空白」。
const PLUGIN_MODE_EVENT = 'echomusic:wallpaper-mode';
const PLUGIN_LYRICS_EVENT = 'echomusic:wallpaper-lyrics';
const PLUGIN_LYRICS_TIMEOUT = 3000;
// 插件就绪得比宿主问话晚是常态（引擎、素材、iframe 都在加载）：一次问不到不能就
// 永远当作「插件不画歌词」，隔一秒再问，最多问这么多次。
const PLUGIN_LYRICS_RETRY_MS = 1000;
const PLUGIN_LYRICS_RETRY_MAX = 30;
const pluginLyrics = ref(false);
let pluginLyricsTimer: ReturnType<typeof setTimeout> | null = null;
let pluginLyricsRetryTimer: ReturnType<typeof setTimeout> | null = null;
let pluginLyricsRetryCount = 0;
// body 类名留给插件自己的样式表按需让位；宿主自己怎么让位由 LyricPage 的 prop 决定，
// 不在这里整页隐藏（插件页就挂在歌词页内部，整页隐藏会把它一起藏掉）。
const setPluginLyrics = (present: boolean) => {
  pluginLyrics.value = present;
  document.body.classList.toggle('wallpaper-plugin-lyrics', present);
};
const clearPluginLyricsTimer = () => {
  if (!pluginLyricsTimer) return;
  clearTimeout(pluginLyricsTimer);
  pluginLyricsTimer = null;
};
const clearPluginLyricsRetry = () => {
  if (pluginLyricsRetryTimer) clearTimeout(pluginLyricsRetryTimer);
  pluginLyricsRetryTimer = null;
  pluginLyricsRetryCount = 0;
};
const askPluginLyrics = () => {
  window.dispatchEvent(
    new CustomEvent(PLUGIN_MODE_EVENT, { detail: { mode: settings.value.contentMode } }),
  );
};
// 问完等回话：超时或回 false 都算这一轮没问到，隔一会儿再问，直到接管或次数用尽。
const schedulePluginLyricsRetry = () => {
  if (pluginLyricsRetryTimer) return;
  if (pluginLyrics.value || pendingPluginLyrics) return;
  if (pluginLyricsRetryCount >= PLUGIN_LYRICS_RETRY_MAX) return;
  pluginLyricsRetryTimer = setTimeout(() => {
    pluginLyricsRetryTimer = null;
    pluginLyricsRetryCount += 1;
    if (pluginLyrics.value || pendingPluginLyrics) return;
    // 重试也先登记超时，确保插件同步回执能取消本轮计时器。
    pluginLyricsTimer = setTimeout(() => {
      pluginLyricsTimer = null;
      setPluginLyrics(false);
      schedulePluginLyricsRetry();
    }, PLUGIN_LYRICS_TIMEOUT);
    askPluginLyrics();
  }, PLUGIN_LYRICS_RETRY_MS);
};
// 插件回话：只有明确声明 available 为真才接管歌词。
const handlePluginLyrics = (event: Event) => {
  const detail = (event as CustomEvent<{ available?: boolean }>).detail;
  if (detail?.available !== true) {
    clearPluginLyricsTimer();
    pendingPluginLyrics = false;
    setPluginLyrics(false);
    schedulePluginLyricsRetry();
    return;
  }
  clearPluginLyricsTimer();
  clearPluginLyricsRetry();
  // 预热还没走完：等画面露出来再让位，否则中间会空一段。
  if (warmUpSession.value || warmUpPending.value) {
    pendingPluginLyrics = true;
    return;
  }
  setPluginLyrics(true);
};
// 预热一结束就把攒着的接管补上。
watch(
  () => [warmUpSession.value, warmUpPending.value, pendingPluginLyrics] as const,
  ([warming, pendingWarmUp, pending]) => {
    if (warming || pendingWarmUp || !pending) return;
    pendingPluginLyrics = false;
    setPluginLyrics(true);
  },
);
// 每次切换内容模式都重新询问插件；超时按「插件没有歌词」处理，并继续重问。
const requestPluginLyrics = () => {
  clearPluginLyricsTimer();
  clearPluginLyricsRetry();
  pendingPluginLyrics = false;
  setPluginLyrics(false);
  // 派发事件会同步触发插件回执，必须先登记超时，避免接管后又补建回退计时器。
  pluginLyricsTimer = setTimeout(() => {
    pluginLyricsTimer = null;
    setPluginLyrics(false);
    schedulePluginLyricsRetry();
  }, PLUGIN_LYRICS_TIMEOUT);
  askPluginLyrics();
};

// 模式变化后重新询问一次插件。
watch(
  () => settings.value.contentMode,
  () => requestPluginLyrics(),
);

// 插件运行时跟着开关重建后，之前那次问话的答复就作废了：插件被停用不会有人回话，
// 宿主不能一直等着它，必须先把歌词还给自己再重新问一次。
watch(
  () => pluginRuntimeState.records.filter((record) => record.status === 'active').length,
  () => requestPluginLyrics(),
);

onMounted(async () => {
  setWindowClass(true);
  window.addEventListener(PLUGIN_LYRICS_EVENT, handlePluginLyrics);
  requestPluginLyrics();
  disposeSync = connectWallpaperSync();
  // 先订阅再取基线：反过来的话，两者之间发生的那一次状态变化会永久丢掉，
  // 这块屏就一直停在初始帧率/初始冻结态，直到下一次策略变化才恢复。
  let receivedLiveState = false;
  disposeState = window.electron.wallpaper.onStateChange((next) => {
    receivedLiveState = true;
    state.value = next;
  });
  try {
    const initial = await window.electron.wallpaper.getState();
    if (!receivedLiveState) state.value = initial;
  } catch {
    // 读取失败时按默认设置渲染，不影响画面
  }
});

onUnmounted(() => {
  window.removeEventListener(PLUGIN_LYRICS_EVENT, handlePluginLyrics);
  clearPluginLyricsTimer();
  clearPluginLyricsRetry();
  pendingPluginLyrics = false;
  document.body.classList.remove('wallpaper-plugin-lyrics');
  document.body.classList.remove('wallpaper-warming');
  clearWarmUpTimers();
  setPageFrozen(false);
  setWindowClass(false);
  disposeState?.();
  disposeState = null;
  disposeSync?.();
  disposeSync = null;
});
</script>

<template>
  <div class="wallpaper-root" aria-hidden="true">
    <div v-if="settings.contentMode !== 'lyric'" class="wallpaper-backdrop"></div>
    <LyricPage
      presentation="wallpaper"
      :clear-background="settings.contentMode === 'lyric'"
      :portrait-collapsed="portraitLyricCollapsed"
      :lyric-color="lyricColor"
      :yield-lyrics-to-plugin="pluginLyrics"
    />
    <!-- 「仅歌词」：贴边压暗 + 浮尘粒子，让画面有层次 -->
    <template v-if="settings.contentMode === 'lyric'">
      <!-- 底色层：壁纸穿透关闭时铺在壁纸与压暗层之间 -->
      <div
        v-if="!texture.passthroughEnabled"
        class="wallpaper-base"
        :style="{ background: baseColor }"
        aria-hidden="true"
      ></div>
      <WallpaperDim
        v-if="texture.dimEnabled"
        :center-dim="texture.centerDim"
        :edge-dim="texture.edgeDim"
        :curve="texture.curve"
        :color="palette.dim"
      />
      <WallpaperParticles
        v-if="texture.particleEnabled"
        :density="texture.particleDensity"
        :size="texture.particleSize"
        :speed="texture.particleSpeed"
        :color="palette.particle"
        :frozen="frozen"
      />
    </template>
  </div>
</template>

<style scoped>
.wallpaper-root {
  position: fixed;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

/* 跟随播放页：给不自绘背景的皮肤（插件皮肤）垫一层主界面底色，
   与在应用窗口里看到的效果保持一致。 */
.wallpaper-backdrop {
  position: fixed;
  inset: 0;
  background: var(--surface-main-base, #1a1d22);
}

/* 底色层：桌面壁纸之上、歌词与压暗之下。与压暗层同一色相（同一配色的压暗色派生），
   两层之间只有明度过渡，不会出现色块边界或分层感。 */
.wallpaper-base {
  position: fixed;
  inset: 0;
  z-index: 1290;
  pointer-events: none;
}

/* 歌词页：压在底色层（1290）与压暗层（1295）之上，壁纸里只有歌词是内容。 */
.wallpaper-root :deep(.lyric-page) {
  z-index: 1300;
}

/* 兜底：歌词页里所有可操作元素在壁纸中不显示 */
.wallpaper-root :deep(button),
.wallpaper-root :deep([role='button']),
.wallpaper-root :deep([role='slider']),
.wallpaper-root :deep(input),
.wallpaper-root :deep(textarea),
.wallpaper-root :deep(select),
.wallpaper-root :deep(.no-drag) {
  display: none !important;
}
</style>

<style>
/* 冻结时的兜底：壁纸窗口被冻结后，页面里任何动画与过渡都停住，
   合成器不再产生新帧。这个类只在壁纸窗口暂停时挂上，不影响主窗口。 */
html.wallpaper-frozen *,
html.wallpaper-frozen *::before,
html.wallpaper-frozen *::after {
  animation-play-state: paused !important;
  transition: none !important;
}

/* 预热期间插件自绘面照常排帧，但画面先不露出来（含 iframe 与 ctx.graphics 插件画布）：
   只在壁纸窗口里挂这个类，不影响主窗口。:is(...) 内选择器列表须与
   paintMode.ts 的 WALLPAPER_PLUGIN_SURFACE_SELECTOR 一致（单测强校验，防止两处口径漂移）。 */
body.wallpaper-warming :is(iframe, [data-echo-plugin-graphics]) {
  opacity: 0;
}
</style>
