<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Icon } from '@iconify/vue';
import Button from '@/components/ui/Button.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import Cover from '@/components/ui/Cover.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import { iconChevronRight, iconHeartOff, iconPause, iconPlay } from '@/icons';
import { usePersonalFmHero, type PersonalFmDisc } from '@/composables/usePersonalFmHero';
import PersonalFmContextMenu from '@/components/discovery/PersonalFmContextMenu.vue';

// 私人 FM 主视觉与播放逻辑与 PersonalFm 页面共用（对齐 Next PersonalFmRecommendation / PersonalFmHero）。
// 卡片仅在进入视口后才激活预览、尺寸观察与轮转动画；随首页被 KeepAlive 缓存时同样挂起。
const router = useRouter();
const root = ref<HTMLElement | null>(null);
const hero = usePersonalFmHero({ visibilityRoot: root });
const {
  personalFmLoading,
  errorMessage,
  personalFmVinylsRef,
  setPersonalFmDiscRowRef,
  fmReelAnimated,
  personalFmSpinKey,
  isLoggedIn,
  personalFmCurrentDisc,
  isPersonalFmPlaying,
  personalFmDiscs,
  personalFmDiscLabel,
  personalFmModeOptions,
  personalFmSongPoolOptions,
  selectedModeIndex,
  selectedSongPoolIndex,
  personalFmPresentation,
  personalFmSongPoolPresentation,
  onReelLeave,
  handlePlayPersonalFm,
  handlePersonalFmDiscClick,
  handleDislikePersonalFm,
  selectSongPoolTab,
  selectFmModeTab,
  retryPreview: retry,
} = hero;

const personalFmSubtitle = computed(() => {
  const track = personalFmCurrentDisc.value;
  if (track) return `${track.title || track.name || ''} · ${track.artist || ''}`;
  return `${personalFmPresentation.value.subtitle} · ${personalFmSongPoolPresentation.value.label}`;
});

const openPersonalFm = () => {
  void router.push({ name: 'personal-fm' });
};

const contextMenuRef = ref<InstanceType<typeof PersonalFmContextMenu> | null>(null);
const openButtonContextMenu = (event: MouseEvent) => {
  contextMenuRef.value?.openButtonMenu(personalFmCurrentDisc.value, event);
};
const openDiscContextMenu = (disc: PersonalFmDisc, event: MouseEvent) => {
  if (!disc.track) return;
  contextMenuRef.value?.openDiscMenu(disc.track, disc.current, event);
};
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
                  @contextmenu.prevent.stop="openButtonContextMenu"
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
          <TransitionGroup
            :ref="setPersonalFmDiscRowRef"
            tag="div"
            :name="fmReelAnimated ? 'fm-disc' : 'fm-disc-off'"
            class="radio-disc-row"
            @leave="onReelLeave"
          >
            <div
              v-for="(disc, index) in personalFmDiscs"
              :key="disc.key"
              :data-disc-key="disc.key"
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
                  @contextmenu.prevent.stop="openDiscContextMenu(disc, $event)"
                >
                  <div
                    class="radio-vinyl-core"
                    :data-spin-key="disc.key"
                    :class="{ 'is-spinning': personalFmSpinKey === disc.key }"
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
          </TransitionGroup>
        </div>
      </div>
      <PersonalFmContextMenu ref="contextMenuRef" @dislike-current="handleDislikePersonalFm" />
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
  /* 离场唱片以 absolute 回到旧位置后再做位移动画：不能在随内容收缩的行容器上裁剪，
     否则宽度收缩时末尾唱片旧位置落在新行宽之外，第一帧就被裁掉、看不到向右滑出动画。
     向左滚入海报的销毁动画由海报 z-index 遮挡，不需要这里裁切。 */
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

/* 轮转补位：稳定 key 让 TransitionGroup 把每张唱片从旧位置平滑移动到新位置。 */
.fm-disc-move,
.fm-disc-enter-active {
  transition:
    transform 480ms ease-in-out,
    opacity 480ms ease-in-out;
}

.fm-disc-enter-from {
  transform: translateX(40px) scale(0.82);
  opacity: 0;
}

/* 离场动画由 JS 钩子 onReelLeave 用 Web Animations API 播放（方向按批次判定），
   这里只保留脱离文档流所需的定位，避免 CSS transform 与 JS 动画冲突。 */
.fm-disc-leave-active {
  position: absolute;
  z-index: 0 !important;
  pointer-events: none;
}

@media (prefers-reduced-motion: reduce) {
  .fm-disc-move,
  .fm-disc-enter-active,
  .fm-disc-leave-active {
    transition: none;
  }

  /* 过渡已被禁用时，入场起始位移仍会闪一帧，直接清掉。 */
  .fm-disc-enter-from {
    transform: none;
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
