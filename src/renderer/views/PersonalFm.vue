<script setup lang="ts">
import { vTooltip } from '@/components/ui/tooltip';

defineOptions({ name: 'personal-fm' });
import { computed, ref } from 'vue';
import { useThemeStore } from '@/stores/theme';
import { createThemedIconCoverUrl } from '@/utils/cover';
import { iconHeartFilled, iconHeartOff, iconPause, iconPlay, iconPulse } from '@/icons';
import Button from '@/components/ui/Button.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import Cover from '@/components/ui/Cover.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import SliverHeader from '@/components/music/DetailPageSliverHeader.vue';
import { getSongQualityTags } from '@/utils/song';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import PersonalFmContextMenu from '@/components/discovery/PersonalFmContextMenu.vue';
import { usePersonalFmHero, type PersonalFmDisc } from '@/composables/usePersonalFmHero';

const themeStore = useThemeStore();
// 私人 FM 主视觉的状态、守卫与动画逻辑与首页推荐卡片共用（见 usePersonalFmHero）。
const hero = usePersonalFmHero();
const {
  personalFmLoading,
  personalFmVinylsRef,
  setPersonalFmDiscRowRef,
  fmReelAnimated,
  personalFmSpinKey,
  isLoggedIn,
  personalFmCurrentDisc,
  isPersonalFmPlaying,
  isPersonalFmInitialLoading,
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
} = hero;

const contextMenuRef = ref<InstanceType<typeof PersonalFmContextMenu> | null>(null);
const openButtonContextMenu = (event: MouseEvent) => {
  contextMenuRef.value?.openButtonMenu(personalFmCurrentDisc.value, event);
};
const openDiscContextMenu = (disc: PersonalFmDisc, event: MouseEvent) => {
  if (!disc.track) return;
  contextMenuRef.value?.openDiscMenu(disc.track, disc.current, event);
};

const personalFmCurrentTrackReason = computed(() => personalFmCurrentDisc.value?.recDesc || '');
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
              :model-value="selectedSongPoolIndex"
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
              :model-value="selectedSongPoolIndex"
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
            <div ref="personalFmVinylsRef" class="radio-hero">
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
                      v-tooltip="personalFmDiscLabel(disc)"
                      type="button"
                      class="radio-vinyl"
                      :aria-label="personalFmDiscLabel(disc)"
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
                          class="w-full h-full"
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
    <PersonalFmContextMenu ref="contextMenuRef" @dislike-current="handleDislikePersonalFm" />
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
  --radio-disc-start: 160px;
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

/* 场记板式轮转：稳定 key 让 TransitionGroup 把每张唱片从旧位置平滑移动到新位置。 */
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
