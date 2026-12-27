<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { usePlayerControls } from '@/composables/usePlayerControls';
import { useLyricSkin } from './composables/useLyricSkin';
import { HOST_SKIN_KEYS, LYRIC_SKIN_KTV_DEFAULTS, type LyricSkinConfigKtv } from './skins/config';
import { loadKtvBgVideo } from '@/services/ktvBgVideo';
import { resolveKtvVideoTargetSec, type KtvBgVideoResource } from '@/utils/ktvBgVideo';
import { normalizeAlbumCoverId } from '@/utils/albumDynamicCover';
import { isPageFrozen, onPageFreezeChange } from '@/utils/pageFreeze';

/**
 * KTV 模式背景视频层：按当前歌曲的 album_audio_id 请求 /ktv/bg/video，
 * 无正式 MV 时播放服务端返回的兜底背景视频。
 * 视频静音播放并与播放器进度保持同步；正式 MV 按接口 step_info 的区间偏移跳过片头对齐，
 * 兜底背景视频按视频时长循环。失败或无资源时保持透明，由下方普通歌词页背景兜底。
 */
const playerStore = usePlayerStore();
const { currentTrack } = usePlayerControls();
const { settings } = useLyricSkin<LyricSkinConfigKtv>(HOST_SKIN_KEYS.ktv, LYRIC_SKIN_KTV_DEFAULTS);

const videoRef = ref<HTMLVideoElement | null>(null);
const urls = ref<string[]>([]);
const videoResource = ref<KtvBgVideoResource | null>(null);
const sourceIndex = ref(0);
const ready = ref(false);

let loadSeq = 0;
let syncTimer: number | null = null;
let disposePageFreeze: (() => void) | null = null;

const albumAudioId = computed(() =>
  normalizeAlbumCoverId(currentTrack.value?.albumAudioId ?? currentTrack.value?.mixSongId),
);
const videoQuality = computed(() => {
  const value = Math.round(Number(settings.value.videoQuality) || 2);
  return Math.min(4, Math.max(1, value));
});
const resourceKey = computed(() =>
  settings.value.backgroundVideo && albumAudioId.value
    ? `${albumAudioId.value}:${videoQuality.value}`
    : '',
);
const videoUrl = computed(() => urls.value[sourceIndex.value] ?? '');

// keyed video 替换和卸载都可能触发清理；只释放传入的旧节点，且每个节点仅释放一次。
const releasedVideos = new WeakSet<HTMLVideoElement>();
const releaseVideo = (video: HTMLVideoElement | null) => {
  if (!video || releasedVideos.has(video)) return;
  releasedVideos.add(video);
  video.pause();
  video.removeAttribute('src');
  video.load();
};

watch(
  videoRef,
  (_video, previous) => {
    releaseVideo(previous);
    ready.value = false;
  },
  { flush: 'sync' },
);

watch(
  resourceKey,
  async (key, _previous, onCleanup) => {
    const seq = ++loadSeq;
    urls.value = [];
    videoResource.value = null;
    sourceIndex.value = 0;
    ready.value = false;
    if (!key) return;
    let canceled = false;
    onCleanup(() => {
      canceled = true;
    });
    const resource = await loadKtvBgVideo(albumAudioId.value, videoQuality.value);
    if (canceled || seq !== loadSeq) return;
    videoResource.value = resource ?? null;
    urls.value = resource?.urls ?? [];
  },
  { immediate: true },
);

watch(
  videoUrl,
  () => {
    ready.value = false;
  },
  { flush: 'sync' },
);

const shouldPlay = () =>
  playerStore.isPlaying &&
  (playerStore.playbackClock?.isAdvancing ?? true) &&
  document.visibilityState !== 'hidden' &&
  !isPageFrozen();

const syncVideo = () => {
  const video = videoRef.value;
  if (!video || !ready.value || releasedVideos.has(video)) return;
  const positionMs = Number(
    playerStore.playbackClock?.positionMs ?? playerStore.currentTime * 1000,
  );
  // 跟随播放器倍速，避免变速播放时反复修正进度造成画面卡顿
  const rate = Number(playerStore.playbackRate) || 1;
  const safeRate = Math.min(4, Math.max(0.25, rate));
  if (video.playbackRate !== safeRate) video.playbackRate = safeRate;
  const alignment = videoResource.value?.alignment ?? null;
  const safePositionMs = Number.isFinite(positionMs) && positionMs > 0 ? positionMs : 0;
  // 负偏移表示音频片头长于 MV：在歌曲走到 MV 起点前停留在首帧，避免播放越过 0.6s 后反复回跳
  const waitingForVideoStart =
    alignment !== null &&
    Number.isFinite(alignment.offsetMs) &&
    safePositionMs + alignment.offsetMs < 0;
  const duration = Number(video.duration);
  if (Number.isFinite(duration) && duration > 0) {
    // 正式 MV 按 step_info 偏移对齐歌曲进度；兜底视频或缺失对齐信息时按视频时长循环
    const target = resolveKtvVideoTargetSec(safePositionMs, duration, alignment);
    if (
      Math.abs(video.currentTime - target) > 0.6 ||
      (waitingForVideoStart && video.currentTime > 0)
    ) {
      try {
        video.currentTime = target;
      } catch {
        // 元数据尚未就绪时忽略，下次同步再纠正
      }
    }
  }
  if (!waitingForVideoStart && shouldPlay()) {
    if (video.paused) void video.play().catch(() => {});
  } else if (!video.paused) {
    video.pause();
  }
};

const handleReady = (event: Event) => {
  const video = event.currentTarget as HTMLVideoElement;
  if (video !== videoRef.value || releasedVideos.has(video)) return;
  // 背景视频只负责画面，声音统一来自播放器
  video.muted = true;
  video.volume = 0;
  ready.value = true;
  syncVideo();
};

const handleError = (event: Event) => {
  const video = event.currentTarget as HTMLVideoElement;
  if (video !== videoRef.value || releasedVideos.has(video)) return;
  ready.value = false;
  // 主地址失败时切换到备用地址；全部失败则退回普通背景
  if (sourceIndex.value + 1 < urls.value.length) {
    sourceIndex.value += 1;
  } else {
    urls.value = [];
    sourceIndex.value = 0;
  }
};

const handleVisibilityChange = () => syncVideo();
const handlePageFreeze = () => syncVideo();

watch(
  [
    () => playerStore.isPlaying,
    () => playerStore.playbackClock,
    () => playerStore.playbackClock?.isAdvancing,
    () => playerStore.playbackRate,
    ready,
    videoUrl,
  ],
  () => syncVideo(),
);

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibilityChange);
  disposePageFreeze = onPageFreezeChange(handlePageFreeze);
  // 定时兜底：视频缓冲卡住或 seek 后没有新时钟样本时重新对齐进度
  syncTimer = window.setInterval(syncVideo, 1000);
});

onBeforeUnmount(() => {
  loadSeq += 1;
  if (syncTimer !== null) {
    window.clearInterval(syncTimer);
    syncTimer = null;
  }
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  disposePageFreeze?.();
  disposePageFreeze = null;
  releaseVideo(videoRef.value);
});
</script>

<template>
  <div
    v-if="videoUrl"
    class="lyric-ktv-bg"
    :class="{ 'is-ready': ready, 'is-contain': settings.videoFit === true }"
    aria-hidden="true"
  >
    <video
      ref="videoRef"
      :key="videoUrl"
      :src="videoUrl"
      class="lyric-ktv-bg-video"
      muted
      playsinline
      loop
      preload="auto"
      disablepictureinpicture
      @loadeddata="handleReady"
      @canplay="handleReady"
      @error="handleError"
    ></video>
    <div class="lyric-ktv-bg-shade"></div>
  </div>
</template>

<style scoped>
.lyric-ktv-bg {
  position: absolute;
  inset: 0;
  z-index: 1;
  overflow: hidden;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.5s ease;
}

.lyric-ktv-bg.is-ready {
  opacity: 1;
}

.lyric-ktv-bg-video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  background: #000;
  filter: brightness(0.78) saturate(0.92);
}

/* videoFit = true（完整显示）：按 Next AlbumVideo.fit 语义保留完整画面，空余区域露出底色 */
.lyric-ktv-bg.is-contain .lyric-ktv-bg-video {
  object-fit: contain;
  background: transparent;
}

/* 压暗层：保证 KTV 白色/蓝色描边歌词在亮画面上仍有足够对比度 */
.lyric-ktv-bg-shade {
  position: absolute;
  inset: 0;
  background:
    linear-gradient(
      180deg,
      rgb(0 0 0 / 42%) 0%,
      rgb(0 0 0 / 18%) 34%,
      rgb(0 0 0 / 26%) 64%,
      rgb(0 0 0 / 72%) 100%
    ),
    radial-gradient(ellipse at center, transparent 42%, rgb(0 0 0 / 26%) 100%);
}

@media (prefers-reduced-motion: reduce) {
  .lyric-ktv-bg {
    transition: none;
  }
}
</style>
