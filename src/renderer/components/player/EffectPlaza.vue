<script setup lang="ts">
import { vTooltip } from '@/components/ui/tooltip';
import { computed, ref, watch } from 'vue';
import { Icon } from '@iconify/vue';
import { iconArrowLeft, iconHeadphones, iconLoader2, iconRefreshCw } from '@/icons';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import Tabs from '@/components/ui/Tabs.vue';
import TabsList from '@/components/ui/TabsList.vue';
import TabsTrigger from '@/components/ui/TabsTrigger.vue';
import Input from '@/components/ui/Input.vue';
import Switch from '@/components/ui/Switch.vue';
import OnlineAudioEffectCard from './OnlineAudioEffectCard.vue';
import type { AudioEffectPlazaState, EffectPlazaCategory } from '@/composables/useAudioEffectPlaza';
import type { CommunityAudioEffectSort } from '@/api/audioEffect';

const props = defineProps<{ plaza: AudioEffectPlazaState }>();
const categories: { id: EffectPlazaCategory; label: string; description: string }[] = [
  { id: 'artist', label: '歌手音效', description: '为歌声量身调校，发现熟悉旋律的另一面' },
  { id: 'headphone', label: '耳机专属', description: '选择耳机品牌与型号，找到适合设备的调音' },
  { id: 'market', label: '音效市场', description: '发现创作者的调音作品，收藏不同的听感' },
];
const sorts: { value: CommunityAudioEffectSort; label: string }[] = [
  { value: 2, label: '推荐' },
  { value: 3, label: '最热' },
  { value: 4, label: '最新' },
];
const selectCategoryTab = (index: number) => {
  const category = categories[index];
  if (category) props.plaza.selectCategory(category.id);
};
const selectSortTab = (value: string | number) => {
  const sort = sorts.find((item) => item.value === Number(value));
  if (sort) props.plaza.selectSort(sort.value);
};
const description = computed(
  () => categories.find((item) => item.id === props.plaza.category)?.description,
);
const loading = computed(() =>
  props.plaza.isBrandDirectory
    ? props.plaza.brands.loading || props.plaza.common.loading
    : props.plaza.category === 'market'
      ? props.plaza.plazaSyncState.active
      : props.plaza.currentPage.loading,
);
// 音效市场计数：同步中显示进度，完成后显示缓存条目数。
const marketStatusText = computed(() =>
  props.plaza.plazaSyncState.active
    ? props.plaza.plazaSyncState.label
    : `${props.plaza.marketList.length} 个音效`,
);
const scroll = ref<InstanceType<typeof Scrollbar> | null>(null);
watch(
  () => props.plaza.pageKey,
  () => scroll.value?.setScrollTop(0),
);
const refresh = () => {
  scroll.value?.setScrollTop(0);
  if (props.plaza.isBrandDirectory) {
    void props.plaza.loadBrands(true);
    void props.plaza.loadCommon();
  } else if (props.plaza.category === 'market') {
    // 音效市场强制重新全量同步；时长与位次在后台补齐。
    props.plaza.refreshMarket();
  } else void props.plaza.loadEffects(true);
};
</script>

<template>
  <section class="effect-plaza" aria-label="音效广场">
    <header class="plaza-header">
      <div>
        <h2>音效广场</h2>
        <p>{{ description }}</p>
      </div>
      <button
        v-tooltip="'刷新当前分类'"
        type="button"
        class="action-icon plaza-refresh echo-button-sized echo-button-icon"
        :disabled="loading"
        aria-label="刷新音效广场"
        @click="refresh"
      >
        <Icon :icon="iconRefreshCw" width="15" :class="{ 'plaza-spin': loading }" />
      </button>
    </header>
    <CustomTabBar
      class="plaza-tabs"
      size="sm"
      :tabs="categories.map((item) => item.label)"
      :model-value="categories.findIndex((item) => item.id === plaza.category)"
      aria-label="音效分类"
      @update:model-value="selectCategoryTab"
    />
    <div v-if="plaza.category === 'market'" class="plaza-tools">
      <Tabs class="plaza-sorts" :model-value="plaza.marketSort" @update:model-value="selectSortTab">
        <TabsList variant="equal" aria-label="音效市场排序">
          <TabsTrigger v-for="sort in sorts" :key="sort.value" :value="sort.value">
            {{ sort.label }}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <span class="plaza-sync-hint" :class="{ 'is-active': plaza.plazaSyncState.active }">
        {{ marketStatusText }}
      </span>
    </div>
    <div v-if="plaza.category === 'market'" class="plaza-search">
      <Input
        :model-value="plaza.searchQuery"
        size="compact"
        type="search"
        placeholder="搜索音效名称 / 作者 / 标签"
        aria-label="搜索音效"
        @update:model-value="plaza.setSearch"
      />
    </div>
    <div v-else-if="plaza.category === 'headphone' && plaza.selectedBrand" class="plaza-tools">
      <button
        type="button"
        class="plaza-back soft-secondary-action app-focus-ring-soft echo-button-sized echo-button-standard"
        @click="plaza.selectBrand(null)"
      >
        <Icon :icon="iconArrowLeft" width="13" />全部品牌
      </button>
      <strong
        >{{ plaza.selectedBrand.name
        }}<span v-if="plaza.currentPage.loaded"> · {{ plaza.currentPage.total }} 款</span></strong
      >
    </div>
    <div v-else-if="plaza.category === 'artist'" class="plaza-auto-switch">
      <div class="plaza-auto-switch-copy">
        <strong>歌手音效自动切换</strong>
        <span>匹配歌手自动启用（多歌手歌曲除外），离开或停止后恢复原音效</span>
      </div>
      <Switch
        size="sm"
        :model-value="plaza.artistEffectAutoSwitchEnabled"
        aria-label="歌手音效自动切换"
        @update:model-value="plaza.setArtistEffectAutoSwitchEnabled"
      />
    </div>
    <Scrollbar ref="scroll" class="plaza-scroll">
      <div class="plaza-body" :aria-busy="loading">
        <template v-if="plaza.isBrandDirectory">
          <div class="plaza-section-heading">
            <strong>通用耳机</strong><span>找不到型号？试试通用调音</span>
          </div>
          <OnlineAudioEffectCard
            v-if="plaza.common.effect"
            :effect="plaza.common.effect"
            :plaza="plaza"
          />
          <div v-else-if="plaza.common.loading" class="plaza-inline-state">
            <Icon :icon="iconLoader2" width="14" class="plaza-spin" />正在加载通用音效…
          </div>
          <div v-if="plaza.common.error" class="plaza-inline-state" role="status">
            {{ plaza.common.error
            }}<button
              type="button"
              class="soft-neutral-action echo-button-sized echo-button-standard"
              @click="plaza.loadCommon"
            >
              重试
            </button>
          </div>
          <div v-else-if="plaza.common.loaded && !plaza.common.effect" class="plaza-inline-state">
            暂无通用耳机音效
          </div>
          <div class="plaza-section-heading">
            <strong>按品牌查找</strong
            ><span v-if="plaza.brands.loaded">{{ plaza.brands.total }} 个品牌</span>
          </div>
          <div v-if="plaza.brands.items.length" class="brand-grid">
            <button
              v-for="brand in plaza.brands.items"
              :key="brand.id"
              type="button"
              class="brand-card"
              @click="plaza.selectBrand(brand)"
            >
              <Icon :icon="iconHeadphones" width="19" />
              <span
                ><strong>{{ brand.name }}</strong
                ><small>{{ brand.modelCount }} 款耳机</small></span
              >
            </button>
          </div>
          <div v-if="plaza.brands.error" class="plaza-inline-state" role="status">
            {{ plaza.brands.error
            }}<button
              type="button"
              class="soft-neutral-action echo-button-sized echo-button-standard"
              @click="plaza.loadBrands(plaza.brands.retryReset)"
            >
              重试
            </button>
          </div>
          <div v-else-if="plaza.brands.loading && !plaza.brands.items.length" class="plaza-state">
            <Icon :icon="iconLoader2" width="18" class="plaza-spin" />正在加载耳机品牌…
          </div>
          <div v-else-if="plaza.brands.loaded && !plaza.brands.items.length" class="plaza-state">
            暂无耳机品牌
          </div>
          <button
            v-if="plaza.brands.hasMore && !plaza.brands.error"
            type="button"
            class="plaza-more soft-secondary-action echo-button-sized echo-button-standard"
            :disabled="plaza.brands.loading"
            @click="plaza.loadBrands()"
          >
            {{ plaza.brands.loading ? '加载中…' : '更多品牌' }}
          </button>
        </template>

        <template v-else>
          <template v-if="plaza.category === 'market'">
            <OnlineAudioEffectCard
              v-for="effect in plaza.marketList"
              :key="effect.id"
              :effect="effect"
              :plaza="plaza"
            />
            <div v-if="plaza.searchQuery && !plaza.marketList.length" class="plaza-state">
              <Icon :icon="iconHeadphones" width="24" /><span>没有匹配的音效</span>
            </div>
            <div
              v-else-if="!plaza.marketList.length && plaza.plazaSyncState.active"
              class="plaza-state"
            >
              <Icon :icon="iconLoader2" width="20" class="plaza-spin" />{{
                plaza.plazaSyncState.label
              }}
            </div>
            <div v-else-if="!plaza.marketList.length" class="plaza-state">
              <Icon :icon="iconHeadphones" width="24" /><span>音效列表尚未同步</span
              ><button
                type="button"
                class="soft-neutral-action echo-button-sized echo-button-standard"
                @click="plaza.refreshMarket()"
              >
                重新同步
              </button>
            </div>
            <div v-else-if="plaza.plazaSyncState.active" class="plaza-inline-state" role="status">
              <Icon :icon="iconLoader2" width="13" class="plaza-spin" />{{
                plaza.plazaSyncState.label
              }}
            </div>
            <p v-else-if="!plaza.searchQuery" class="plaza-end">已展示全部音效</p>
          </template>
          <template v-else>
            <OnlineAudioEffectCard
              v-for="effect in plaza.currentPage.items"
              :key="effect.id"
              :effect="effect"
              :plaza="plaza"
            />
            <div v-if="plaza.currentPage.error" class="plaza-state" role="status">
              <span>{{ plaza.currentPage.error }}</span
              ><button
                type="button"
                class="soft-neutral-action echo-button-sized echo-button-standard"
                @click="plaza.loadEffects(plaza.currentPage.retryReset)"
              >
                重试
              </button>
            </div>
            <div
              v-else-if="plaza.currentPage.loading && !plaza.currentPage.items.length"
              class="plaza-state"
            >
              <Icon :icon="iconLoader2" width="20" class="plaza-spin" />正在加载音效…
            </div>
            <div
              v-else-if="plaza.currentPage.loaded && !plaza.currentPage.items.length"
              class="plaza-state"
            >
              <Icon :icon="iconHeadphones" width="24" /><span
                >暂无{{ plaza.category === 'artist' ? '歌手音效' : '该品牌的耳机音效' }}</span
              ><button
                type="button"
                class="soft-neutral-action echo-button-sized echo-button-standard"
                @click="refresh"
              >
                重新加载
              </button>
            </div>
            <button
              v-if="plaza.currentPage.hasMore && !plaza.currentPage.error"
              type="button"
              class="plaza-more soft-secondary-action echo-button-sized echo-button-standard"
              :disabled="plaza.currentPage.loading"
              @click="plaza.loadEffects()"
            >
              {{ plaza.currentPage.loading ? '加载中…' : '加载更多' }}
            </button>
            <p
              v-else-if="
                plaza.currentPage.items.length &&
                !plaza.currentPage.loading &&
                !plaza.currentPage.error
              "
              class="plaza-end"
            >
              已展示全部音效
            </p>
          </template>
        </template>
      </div>
    </Scrollbar>
    <footer class="plaza-footer">下载后可在「音效 · 我的音效」中使用；歌手音效支持自动切换</footer>
  </section>
</template>

<style scoped>
.effect-plaza {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  min-width: 0;
}
.plaza-header {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 14px 14px 10px;
}
.plaza-header h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--color-text-main);
}
.plaza-header p {
  margin: 5px 0 0;
  font-size: 10px;
  line-height: 1.4;
  color: var(--color-text-secondary);
}
.plaza-refresh {
  --button-height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 var(--button-height);
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
}
.plaza-refresh:hover {
  background: var(--control-muted-bg);
  color: var(--color-primary-text);
}
.plaza-refresh:disabled {
  opacity: 0.5;
  cursor: wait;
}
.plaza-tabs {
  --custom-tab-width: calc(100% - 24px);
  flex-shrink: 0;
  margin: 0 12px 9px;
}
.plaza-tools {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  min-height: 25px;
  gap: 8px;
  padding: 0 12px 9px;
  font-size: 10px;
  color: var(--color-text-secondary);
}
.plaza-tools strong {
  color: var(--color-text-main);
  font-size: 11px;
}
.plaza-tools strong span {
  font-weight: 500;
  color: var(--color-text-secondary);
}
.plaza-sorts {
  width: 220px;
  max-width: 100%;
}
.plaza-sync-hint {
  flex-shrink: 0;
  font-size: 9px;
  white-space: nowrap;
}
.plaza-sync-hint.is-active {
  color: var(--color-primary-text);
}
.plaza-search {
  flex-shrink: 0;
  margin: 0 12px 9px;
}
.plaza-back {
  --button-height: var(--control-height-small);
  --button-padding-x: 8px;
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: var(--radius-control);
  border: 0;
  font-size: 10px;
  cursor: pointer;
}
.plaza-auto-switch {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 14px 9px;
}
.plaza-auto-switch-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}
.plaza-auto-switch-copy strong {
  color: var(--color-text-main);
  font-size: 11px;
  font-weight: 600;
}
.plaza-auto-switch-copy span {
  color: var(--color-text-secondary);
  font-size: 10px;
  line-height: 1.4;
}
.plaza-scroll {
  flex: 1;
  min-height: 0;
}
.plaza-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 0 12px 12px;
}
.plaza-section-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin: 5px 0 0;
}
.plaza-section-heading strong {
  font-size: 11px;
  color: var(--color-text-main);
}
.plaza-section-heading span {
  font-size: 9px;
  color: var(--color-text-secondary);
}
.brand-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
}
.brand-card {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 10px 8px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-card);
  background: var(--control-muted-bg);
  color: var(--color-text-secondary);
  cursor: pointer;
  text-align: left;
}
.brand-card svg {
  flex-shrink: 0;
  color: var(--color-primary-text);
}
.brand-card > span {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 3px;
}
.brand-card strong {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 11px;
  color: var(--color-text-main);
}
.brand-card small {
  font-size: 9px;
}
.brand-card:hover {
  border-color: var(--color-primary);
  background: color-mix(in srgb, var(--color-primary) 7%, transparent);
}
.plaza-state {
  display: flex;
  min-height: 130px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--color-text-secondary);
  font-size: 11px;
  text-align: center;
}
.plaza-inline-state {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 12px 4px;
  color: var(--color-text-secondary);
  font-size: 10px;
}
.plaza-state button,
.plaza-inline-state button {
  --button-height: var(--control-height-small);
  --button-padding-x: 8px;
  border: 0;
  border-radius: var(--radius-control);
  cursor: pointer;
}
.plaza-more {
  --button-height: var(--control-height-compact);
  --button-padding-x: 10px;
  border: 0;
  border-radius: var(--radius-control);
  font-size: 11px;
  cursor: pointer;
}
.plaza-more:disabled {
  opacity: 0.6;
  cursor: wait;
}
.plaza-end {
  margin: 4px 0;
  text-align: center;
  font-size: 9px;
  color: var(--color-text-secondary);
}
.plaza-footer {
  flex-shrink: 0;
  padding: 9px 12px;
  border-top: 1px solid var(--control-border);
  color: var(--color-text-secondary);
  font-size: 9px;
  text-align: center;
}
.effect-plaza button:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}
.plaza-spin {
  animation: plaza-spin 0.8s linear infinite;
}
@keyframes plaza-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
