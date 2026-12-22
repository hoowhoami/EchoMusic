<script setup lang="ts">
/**
 * 歌词页换肤 Drawer（右侧抽屉）
 * 跟随主题的弹层配色，与歌词页沉浸式环境协调。
 * 挑选皮肤与对应设置由同一抽屉承接。
 */
import { computed, nextTick, ref, watch } from 'vue';
import { useSettingStore } from '@/stores/setting';
import Drawer from '@/components/ui/Drawer.vue';
import DrawerHeader from '@/components/ui/DrawerHeader.vue';
import Button from '@/components/ui/Button.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import SelectionBadge from '@/components/ui/SelectionBadge.vue';
import Select from '@/components/ui/Select.vue';
import LyricSkinSettingsPanel from './LyricSkinSettingsPanel.vue';
import {
  HOST_SKIN_PREFIX,
  lyricsPages,
  resolveLyricsPage,
  resolveLyricSkinKey,
  retryAndSelectLyricsPage,
} from '@/plugins/lyricsPage';
import type { LyricSkin } from '@/plugins/lyricsPage';
import { iconChevronLeft, iconMusic, iconSettings } from '@/icons';
import {
  LYRIC_PAGE_BACKGROUND_CONFLICT_HINT,
  LYRIC_PAGE_BACKGROUND_STYLE_OPTIONS,
  resolveLyricPageBackground,
  type LyricPageBackgroundStyle,
} from '../../../shared/lyricPageBackground';

type LyricViewMode = 'cover' | 'portrait' | 'lyric' | 'amll' | 'fullCover' | 'ktv';

interface SkinGroup {
  label: string;
  key: string;
  skins: LyricSkin[];
}

interface Props {
  open: boolean;
  view?: 'skins' | 'settings';
}

const props = withDefaults(defineProps<Props>(), {
  view: 'skins',
});
const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'update:view', value: 'skins' | 'settings'): void;
  (e: 'open-global-settings'): void;
}>();

const settingStore = useSettingStore();

const allSkins = computed(() =>
  lyricsPages.value.filter(
    (skin) => skin.key.startsWith(HOST_SKIN_PREFIX) || resolveLyricsPage(skin.key),
  ),
);
const isSkinAvailable = (skin: LyricSkin) =>
  skin.key.startsWith(HOST_SKIN_PREFIX) || resolveLyricsPage(skin.key) !== undefined;

const skinGroups = computed<SkinGroup[]>(() => {
  const builtins = allSkins.value.filter((skin) => skin.key.startsWith(HOST_SKIN_PREFIX));
  const plugins = allSkins.value.filter((skin) => !skin.key.startsWith(HOST_SKIN_PREFIX));
  const groups: SkinGroup[] = [{ label: '内置', key: 'builtin', skins: builtins }];
  if (plugins.length > 0) {
    groups.push({ label: '自定义', key: 'custom', skins: plugins });
  }
  return groups;
});

const activeSkinKey = computed(() =>
  resolveLyricSkinKey(settingStore.lyricsPageProvider, settingStore.lyricViewMode),
);

const activeSkin = computed(() => allSkins.value.find((skin) => skin.key === activeSkinKey.value));

const hasSkinSettings = (skin: LyricSkin) => Boolean(skin.settings?.component);

/** 正在配置设置的皮肤 key；为 null 时回落到当前选中皮肤（如从外部直接打开设置视图）。 */
const settingsSkinKey = ref<string | null>(null);
const settingsSkin = computed(() => {
  if (settingsSkinKey.value) {
    const skin = allSkins.value.find((item) => item.key === settingsSkinKey.value);
    if (skin) return skin;
  }
  return activeSkin.value;
});
const settingsScrollbar = ref<{ scrollTo?: (options: { top?: number }) => void } | null>(null);

/** 与 next 一致：换肤面板只给内置且非写真/背景视频皮肤提供背景样式入口。 */
const showBackgroundStyleRow = computed(() => {
  const skin = activeSkin.value;
  return (
    !!skin &&
    skin.key.startsWith(HOST_SKIN_PREFIX) &&
    skin.key !== `${HOST_SKIN_PREFIX}portrait` &&
    skin.key !== `${HOST_SKIN_PREFIX}ktv`
  );
});

const resolvedBackgroundStyle = computed(
  () =>
    resolveLyricPageBackground({
      style: settingStore.lyricPageBackgroundStyle,
      legacyBlur: settingStore.lyricPageBackgroundBlur,
      legacyRhythm: settingStore.lyricPageBackgroundRhythm,
    }).style,
);

const updateBackgroundStyle = (value: string | number | (string | number)[]) => {
  if (settingStore.lyricPageBackgroundStyleConflict) return;
  settingStore.lyricPageBackgroundStyle = value as LyricPageBackgroundStyle;
};

const applySkin = (key: string) => {
  if (key.startsWith(HOST_SKIN_PREFIX)) {
    settingStore.lyricViewMode = key.slice(HOST_SKIN_PREFIX.length) as LyricViewMode;
  }
  settingStore.lyricsPageProvider = key;
};

/** 打开指定皮肤的专属设置，不切换当前选中的皮肤。 */
const openSkinSettings = (skin: LyricSkin) => {
  if (!isSkinAvailable(skin) || !hasSkinSettings(skin)) return;
  settingsSkinKey.value = skin.key;
  emit('update:view', 'settings');
  void nextTick(() => settingsScrollbar.value?.scrollTo?.({ top: 0 }));
};

/** 皮肤卡交互：单击选中皮肤；已选中皮肤再次点击进入该皮肤的设置面板。 */
const selectSkin = (skin: LyricSkin) => {
  if (!isSkinAvailable(skin)) return;
  if (skin.key === activeSkinKey.value) {
    if (hasSkinSettings(skin)) openSkinSettings(skin);
    return;
  }
  settingsSkinKey.value = null;
  retryAndSelectLyricsPage(skin.key, applySkin);
};

const backToSkins = () => {
  settingsSkinKey.value = null;
  emit('update:view', 'skins');
};

const close = () => {
  emit('update:open', false);
};

// 退出设置视图或关闭抽屉时清空编辑目标，下次进入设置跟随当前选中皮肤
watch(
  () => [props.view, props.open] as const,
  ([view, open]) => {
    if (!open || view !== 'settings') settingsSkinKey.value = null;
  },
);

// 正在编辑的皮肤被卸载或失效时退出设置视图（对齐 Next 监听设置条目失效）
watch(
  () => [props.view, settingsSkinKey.value, allSkins.value] as const,
  () => {
    if (props.view !== 'settings' || !settingsSkinKey.value) return;
    if (!allSkins.value.some((skin) => skin.key === settingsSkinKey.value)) backToSkins();
  },
);

const skinDisplayTitle = (skin: LyricSkin) => skin.title;

const cardStyle = (skin: LyricSkin, index: number) => {
  if (skin.preview) return undefined;
  const palettes = [
    'linear-gradient(135deg, #274060, #141b2c)',
    'linear-gradient(135deg, #3b2e4d, #1a1626)',
    'linear-gradient(135deg, #244a3a, #141f1c)',
    'linear-gradient(135deg, #4d3a1f, #211a10)',
    'linear-gradient(135deg, #3a2345, #171020)',
    'linear-gradient(135deg, #1f3d4d, #101a20)',
  ];
  const hash = [...skin.key].reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  return { background: palettes[(hash + index) % palettes.length] };
};
</script>

<template>
  <Drawer
    :open="open"
    side="right"
    overlay-class="lyric-settings-overlay"
    panel-class="lyric-settings-panel"
    :title="view === 'settings' ? '皮肤设置' : '换肤'"
    @update:open="emit('update:open', $event)"
  >
    <div class="settings-drawer">
      <!-- 头部 -->
      <DrawerHeader class="settings-header" close-label="关闭皮肤设置" @close="close">
        <template #title
          ><h2 class="settings-title">{{ view === 'settings' ? '皮肤设置' : '换肤' }}</h2></template
        >
        <template v-if="view === 'settings'" #description
          ><p class="settings-subtitle">
            {{ settingsSkin ? skinDisplayTitle(settingsSkin) : '当前皮肤' }}
          </p></template
        >
        <template #actions>
          <Button
            v-if="view === 'settings'"
            variant="unstyled"
            size="icon"
            class="action-icon settings-header-action"
            tooltip="返回换肤"
            aria-label="返回换肤"
            @click="backToSkins"
            ><Icon :icon="iconChevronLeft" width="17" height="17"
          /></Button>
          <Button
            variant="unstyled"
            size="icon"
            class="action-icon settings-header-action"
            tooltip="全局设置"
            aria-label="全局设置"
            @click="emit('open-global-settings')"
            ><Icon :icon="iconSettings" width="17" height="17"
          /></Button>
        </template>
      </DrawerHeader>

      <!-- 内容 -->
      <Scrollbar ref="settingsScrollbar" class="settings-scrollbar">
        <div class="settings-body">
          <!-- 换肤：皮肤列表 -->
          <template v-if="view === 'skins'">
            <div v-if="showBackgroundStyleRow" class="background-style-section">
              <div class="background-style-row">
                <span class="background-style-label">背景样式</span>
                <Select
                  :model-value="resolvedBackgroundStyle"
                  :options="LYRIC_PAGE_BACKGROUND_STYLE_OPTIONS"
                  :disabled="settingStore.lyricPageBackgroundStyleConflict"
                  aria-label="背景样式"
                  class="background-style-select"
                  @update:model-value="updateBackgroundStyle($event)"
                />
              </div>
              <p
                v-if="settingStore.lyricPageBackgroundStyleConflict"
                class="background-style-conflict"
                role="status"
              >
                {{ LYRIC_PAGE_BACKGROUND_CONFLICT_HINT }}
              </p>
            </div>
            <div class="skin-groups">
              <div v-for="group in skinGroups" :key="group.key" class="skin-group">
                <div class="skin-group-label">{{ group.label }}</div>
                <div class="skin-grid">
                  <div
                    v-for="(skin, index) in group.skins"
                    :key="skin.key"
                    class="skin-card card-hover card-hover-border"
                    :class="{
                      active: skin.key === activeSkinKey,
                      unavailable: !isSkinAvailable(skin),
                      'has-settings': isSkinAvailable(skin) && hasSkinSettings(skin),
                    }"
                  >
                    <button
                      type="button"
                      class="skin-card-main"
                      :aria-pressed="skin.key === activeSkinKey"
                      @click="selectSkin(skin)"
                    >
                      <div class="skin-card-preview">
                        <img v-if="skin.preview" :src="skin.preview" alt="" />
                        <!-- 内置皮肤：用 CSS 绘制能体现各自特征的缩略图 -->
                        <div
                          v-else-if="skin.pluginId === 'host'"
                          class="skin-thumb"
                          :class="`skin-thumb--${skin.id}`"
                        >
                          <template v-if="skin.id === 'cover'">
                            <div class="thumb-cover-art"></div>
                            <div class="thumb-cover-lines">
                              <span></span><span></span><span></span>
                            </div>
                          </template>
                          <template v-else-if="skin.id === 'portrait'">
                            <div class="thumb-portrait-img"></div>
                            <div class="thumb-portrait-lines"><span></span><span></span></div>
                          </template>
                          <template v-else-if="skin.id === 'lyric'">
                            <div class="thumb-lyric-lines">
                              <span></span>
                              <span class="is-current"></span>
                              <span></span>
                              <span></span>
                            </div>
                          </template>
                          <template v-else-if="skin.id === 'amll'">
                            <div class="thumb-amll-lines">
                              <span></span>
                              <span class="is-current"></span>
                              <span></span>
                            </div>
                          </template>
                          <template v-else-if="skin.id === 'fullCover'">
                            <div class="thumb-full-cover-lines">
                              <span></span>
                              <span></span>
                              <span></span>
                            </div>
                          </template>
                          <template v-else-if="skin.id === 'ktv'">
                            <div class="thumb-ktv-lines">
                              <span class="is-current"></span>
                              <span class="is-next"></span>
                            </div>
                          </template>
                        </div>
                        <!-- 插件皮肤：渐变背景 + 音符图标 -->
                        <div v-else class="skin-card-placeholder" :style="cardStyle(skin, index)">
                          <Icon :icon="iconMusic" width="26" height="26" class="skin-card-icon" />
                        </div>
                        <SelectionBadge v-if="skin.key === activeSkinKey" class="skin-card-check" />
                      </div>
                      <div class="skin-card-title">{{ skinDisplayTitle(skin) }}</div>
                      <div v-if="!isSkinAvailable(skin)" class="skin-card-unavailable-label">
                        不可用
                      </div>
                    </button>
                    <Button
                      v-if="isSkinAvailable(skin) && hasSkinSettings(skin)"
                      variant="unstyled"
                      size="none"
                      class="skin-card-settings"
                      :tooltip="`${skinDisplayTitle(skin)}设置`"
                      @click="openSkinSettings(skin)"
                    >
                      <Icon :icon="iconSettings" width="14" height="14" />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </template>

          <!-- 皮肤设置 -->
          <template v-else>
            <div v-if="settingsSkin?.settings?.component" class="skin-settings-wrap">
              <LyricSkinSettingsPanel :skin="settingsSkin" :key="settingsSkin.key" />
            </div>
            <div v-else class="skin-settings-empty">
              当前皮肤没有可用的自定义设置。
              <br />
              可前往「全局设置 → 歌词设置 → 播放页」调整外观选项。
            </div>
          </template>
        </div>
      </Scrollbar>
    </div>
  </Drawer>
</template>

<style>
/* Drawer 面板样式：与其他抽屉保持一致的安全区与边距（不遮挡标题栏 / 播放器，不贴边），跟随主题 */
.drawer-panel.lyric-settings-panel {
  top: var(--drawer-safe-top) !important;
  right: 12px !important;
  bottom: var(--drawer-safe-bottom) !important;
  width: min(360px, calc(100vw - 24px)) !important;
  border-radius: var(--radius-popover) !important;
  border-color: var(--surface-outline);
  box-shadow: var(--shadow-dialog) !important;
  overflow: hidden !important;
}

@media (max-width: 420px) {
  .drawer-panel.lyric-settings-panel {
    --drawer-top-gap: 4px;
    --drawer-bottom-gap: 8px;
    right: 8px !important;
    width: min(360px, calc(100vw - 16px)) !important;
  }
}

.lyric-settings-overlay {
  background: var(--surface-scrim-bg) !important;
}
</style>

<style scoped>
.settings-drawer {
  --lyric-settings-divider-border: var(--border-strong);

  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  color: var(--color-text-main);
  user-select: none;
  -webkit-user-select: none;
}

.settings-header {
  border-bottom: 1px solid var(--lyric-settings-divider-border);
}

.settings-title {
  font-size: 16px;
  font-weight: 800;
  color: var(--color-text-main);
}

.settings-subtitle {
  font-size: 11px;
  line-height: 1.4;
  color: var(--color-text-secondary);
}

.settings-header-action {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-control);
  color: var(--icon-main);
}

.settings-header-action:hover {
  color: var(--color-primary-text);
  background: var(--control-hover-bg);
}

.settings-scrollbar {
  flex: 1;
  min-height: 0;
}

.settings-body {
  padding: 16px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* 换肤面板 */
.background-style-section {
  padding-bottom: 12px;
}

.background-style-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 2px 2px 0;
}

.background-style-conflict {
  margin: 6px 2px 0;
  color: var(--state-warning);
  font-size: 11px;
  line-height: 1.5;
}

.background-style-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--color-text-secondary);
}

/* Select 的触发器位于子组件内部，scoped 样式需要 :deep 才能命中 */
.background-style-row :deep(.background-style-select) {
  width: 160px;
  flex-shrink: 0;
}

.skin-groups {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.skin-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.skin-group-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  font-weight: 700;
  color: var(--color-text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.skin-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 12px;
}

.skin-card {
  position: relative;
  min-width: 0;
  border-radius: var(--radius-card);
  background: var(--content-panel-bg);
  border: 1px solid transparent;
}

.skin-card-main {
  display: flex;
  flex-direction: column;
  gap: 7px;
  width: 100%;
  height: 100%;
  min-width: 0;
  padding: 10px;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-align: left;
}

.skin-card-main:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.skin-card.unavailable {
  opacity: 0.45;
}

.skin-card.unavailable .skin-card-main {
  cursor: default;
}

.skin-card-preview {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  border-radius: var(--radius-control);
  overflow: hidden;
  background: #1a1d22;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, white 8%, transparent);
}

.skin-card-preview img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.skin-card-preview::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: linear-gradient(180deg, color-mix(in srgb, white 10%, transparent), transparent 32%);
  pointer-events: none;
}

.skin-card-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
}

.skin-card-icon {
  color: rgba(255, 255, 255, 0.7);
  filter: drop-shadow(0 1px 8px rgba(0, 0, 0, 0.35));
}

/* ===== 内置皮肤 CSS 缩略图 ===== */
.skin-thumb {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #121418;
}

/* 封面模式：左专辑封面 + 右歌词行 */
.skin-thumb--cover {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 12px;
  background: linear-gradient(135deg, #1b1f27, #101216);
}
.thumb-cover-art {
  flex-shrink: 0;
  width: 34px;
  height: 34px;
  border-radius: var(--radius-media);
  background: linear-gradient(135deg, #5b8def, #8b5cf6 55%, #ec4899);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
}
.thumb-cover-lines {
  display: flex;
  flex-direction: column;
  gap: 5px;
  flex: 1;
}
.thumb-cover-lines span {
  height: 4px;
  border-radius: var(--radius-micro);
  background: rgba(255, 255, 255, 0.22);
}
.thumb-cover-lines span:nth-child(1) {
  width: 80%;
}
.thumb-cover-lines span:nth-child(2) {
  width: 55%;
  background: rgba(255, 255, 255, 0.4);
}
.thumb-cover-lines span:nth-child(3) {
  width: 65%;
}

/* 写真模式：竖版大图 + 底部歌词 */
.skin-thumb--portrait {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
  padding: 8px;
  gap: 6px;
  background: linear-gradient(160deg, #2a2230, #14111a);
}
.thumb-portrait-img {
  width: 30px;
  height: 38px;
  border-radius: var(--radius-detail);
  background: linear-gradient(160deg, #f472b6, #a78bfa 50%, #60a5fa);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
}
.thumb-portrait-lines {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 100%;
}
.thumb-portrait-lines span {
  height: 3px;
  border-radius: var(--radius-micro);
  background: rgba(255, 255, 255, 0.28);
}
.thumb-portrait-lines span:nth-child(1) {
  width: 70%;
}
.thumb-portrait-lines span:nth-child(2) {
  width: 45%;
}

/* 歌词模式：居中多行歌词，当前行高亮 */
.skin-thumb--lyric {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  background: radial-gradient(circle at 50% 40%, #1f2937, #0d1117);
}
.thumb-lyric-lines {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 0 10px;
}
.thumb-lyric-lines span {
  height: 5px;
  border-radius: var(--radius-micro);
  background: rgba(255, 255, 255, 0.18);
}
.thumb-lyric-lines span:nth-child(1) {
  width: 50%;
}
.thumb-lyric-lines span.is-current {
  width: 78%;
  height: 6px;
  background: linear-gradient(90deg, #fff, rgba(255, 255, 255, 0.7));
  box-shadow: 0 0 10px rgba(255, 255, 255, 0.35);
}
.thumb-lyric-lines span:nth-child(3) {
  width: 60%;
}
.thumb-lyric-lines span:nth-child(4) {
  width: 40%;
}

/* Apple Music 模式：渐变背景 + 发光大字歌词 */
.skin-thumb--amll {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 7px;
  background: linear-gradient(135deg, #ec4899 0%, #8b5cf6 45%, #3b82f6 100%);
}
.thumb-amll-lines {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 0 12px;
}
.thumb-amll-lines span {
  height: 6px;
  border-radius: var(--radius-micro);
  background: rgba(255, 255, 255, 0.5);
}
.thumb-amll-lines span:nth-child(1) {
  width: 55%;
}
.thumb-amll-lines span.is-current {
  width: 85%;
  height: 7px;
  background: #fff;
  box-shadow: 0 0 14px rgba(255, 255, 255, 0.7);
}
.thumb-amll-lines span:nth-child(3) {
  width: 65%;
}

/* 全屏封面：左封面暖色渐变 + 右侧歌词行（对齐 next 的 fullCover 皮肤卡片） */
.skin-thumb--fullCover {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0 12px;
  background: linear-gradient(90deg, #bf5838 0%, #101216 100%);
}
.thumb-full-cover-lines {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 48%;
}
.thumb-full-cover-lines span {
  height: 4px;
  border-radius: var(--radius-micro);
  background: rgba(255, 255, 255, 0.22);
}
.thumb-full-cover-lines span:nth-child(1) {
  width: 80%;
}
.thumb-full-cover-lines span:nth-child(2) {
  width: 55%;
  background: rgba(255, 255, 255, 0.4);
}
.thumb-full-cover-lines span:nth-child(3) {
  width: 65%;
}

/* KTV 模式：深色视频舞台底 + 左下蓝白划词当前句 + 右下预告句 */
.skin-thumb--ktv {
  position: relative;
  background:
    radial-gradient(circle at 30% 20%, rgba(56, 86, 160, 0.55), transparent 55%),
    linear-gradient(160deg, #1b2238, #090b12 70%);
}
.thumb-ktv-lines span {
  position: absolute;
  height: 7px;
  border-radius: 2px;
}
.thumb-ktv-lines .is-current {
  left: 10px;
  bottom: 16px;
  width: 44px;
  background: linear-gradient(90deg, #3d5cff 0 52%, #ffffff 52% 100%);
  box-shadow:
    0 0 0 1px rgba(255, 255, 255, 0.4),
    0 2px 6px rgba(0, 0, 0, 0.5);
}
.thumb-ktv-lines .is-next {
  right: 10px;
  bottom: 7px;
  width: 30px;
  background: rgba(255, 255, 255, 0.85);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.5);
}

.skin-card-check {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 1;
  transition: opacity 0.15s ease;
}

/* 皮肤卡片标题行右侧的设置按钮：有设置项的皮肤常驻显示 */
.skin-card-settings {
  position: absolute;
  right: 6px;
  bottom: 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: var(--radius-detail);
  color: var(--color-text-secondary);
  transition:
    color 0.15s ease,
    background-color 0.15s ease;
}

.skin-card-settings:hover {
  color: var(--color-text-main);
  background: var(--control-hover-bg);
}

.skin-card-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-main);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.skin-card.has-settings .skin-card-title {
  padding-right: 22px;
}

.skin-card-unavailable-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--color-text-secondary);
  line-height: 1;
}

/* 皮肤设置视图 */
.skin-settings-wrap {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.skin-settings-empty {
  padding: 24px 16px;
  text-align: center;
  font-size: 13px;
  line-height: 1.6;
  color: var(--color-text-secondary);
}
</style>
