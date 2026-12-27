<script setup lang="ts">
import Tooltip from '@/components/ui/Tooltip.vue';
import { vTooltip } from '@/components/ui/tooltip';
import { computed } from 'vue';
import PluginCardOrigin from './PluginCardOrigin.vue';
import { getMarketplacePluginSourceNames } from '../../../shared/pluginSource';

import { Icon } from '@iconify/vue';
import Button from '@/components/ui/Button.vue';
import Tag from '@/components/ui/Tag.vue';
import {
  iconArrowBarToDown,
  iconCheck,
  iconExternalLink,
  iconPulse,
  iconRefreshCw,
  iconShare,
  iconTriangleAlert,
} from '@/icons';
import type { PluginMarketplacePlugin } from '../../../shared/plugins';
import { PLUGIN_PLATFORMS } from '../../../shared/plugins';

const props = defineProps<{
  plugin: PluginMarketplacePlugin;
  pluginKey: string;
  highlighted: boolean;
  busy: boolean;
  updatingAll: boolean;
  accentStyle: Record<string, string>;
  statusLabel: string;
  statusTitle: string;
  installLabel: string;
  installTitle: string;
  compatibilityMessage: string;
  canInstall: boolean;
  featureTags: string[];
}>();

const displayTags = computed(() => [...new Set([...props.plugin.tags, ...props.featureTags])]);

// 来源展示全部提供该 ID 的源名（按源优先级）；存在来源冲突时附加冲突说明
const sourceName = computed(() => getMarketplacePluginSourceNames(props.plugin).join('、'));
const sourceDescription = computed(() =>
  props.plugin.sourceConflict && props.plugin.sourceConflictMessage
    ? `${sourceName.value}\n${props.plugin.sourceConflictMessage}`
    : '',
);

// 仅在声明了部分平台时展示平台标签；未声明或全平台支持时无需提示。
// 按架构分包时即使覆盖全部系统也要展示，因为未必提供当前架构的包
const platformTag = computed(() => {
  const compatibility = props.plugin.compatibility;
  const platforms = compatibility.platforms ?? [];
  if (!platforms.length) return '';
  if (platforms.length >= PLUGIN_PLATFORMS.length && !compatibility.archDeclared) return '';
  return `仅 ${compatibility.platformLabel}`;
});

const versionLabel = computed(() => {
  const plugin = props.plugin;
  if (!plugin.installed) return `v${plugin.version}`;
  const installedVersion = plugin.installedVersion ? `v${plugin.installedVersion}` : '版本未知';
  if (plugin.reinstallAvailable) return installedVersion;
  return plugin.updateAvailable ? `${installedVersion} → v${plugin.version}` : installedVersion;
});

const emit = defineEmits<{
  (e: 'share', plugin: PluginMarketplacePlugin): void;
  (e: 'install', plugin: PluginMarketplacePlugin): void;
  (e: 'open-external', url: string): void;
}>();

const getInitial = (plugin: Pick<PluginMarketplacePlugin, 'name'>) =>
  plugin.name.trim()[0]?.toUpperCase() || 'E';

const formatCount = (value: number) =>
  new Intl.NumberFormat('zh-CN', {
    notation: value >= 10000 ? 'compact' : 'standard',
    maximumFractionDigits: 1,
  }).format(Math.max(0, Number(value) || 0));

const getVersionTitle = (plugin: PluginMarketplacePlugin) => {
  if (!plugin.installed) return `可安装版本 v${plugin.version}`;
  const installedVersion = plugin.installedVersion ? `v${plugin.installedVersion}` : '版本未知';
  if (plugin.updateAvailable) return `已安装 ${installedVersion}，可更新至 v${plugin.version}`;
  return `已安装 ${installedVersion}`;
};
</script>

<template>
  <article
    :data-marketplace-plugin-key="pluginKey"
    class="plugin-card card-hover card-hover-border marketplace-card"
    :class="{
      'is-disabled': !plugin.compatibility.compatible,
      'is-warning': !plugin.compatibility.compatible,
      'is-shared-target': highlighted,
    }"
  >
    <div class="plugin-card-main">
      <div class="plugin-card-media" :class="{ 'has-icon': plugin.iconUrl }" :style="accentStyle">
        <img
          v-if="plugin.iconUrl"
          :src="plugin.iconUrl"
          :alt="plugin.name"
          class="plugin-card-icon"
        />
        <span v-else class="plugin-card-initial">
          {{ getInitial(plugin) }}
        </span>
      </div>

      <div class="plugin-card-header">
        <Tooltip :content="plugin.name"
          ><h3 class="plugin-card-name">
            {{ plugin.name }}
          </h3></Tooltip
        >
        <Tag
          as-child
          v-if="
            plugin.updateAvailable || plugin.reinstallAvailable || !plugin.compatibility.compatible
          "
          size="sm"
          class="plugin-status-badge is-warning"
          ><span v-tooltip="statusTitle !== statusLabel ? statusTitle : undefined">
            {{ statusLabel }}
          </span></Tag
        >
      </div>

      <div class="plugin-card-byline">
        <div v-if="plugin.author" class="plugin-card-meta">{{ plugin.author }}</div>
        <span v-tooltip="getVersionTitle(plugin)" class="plugin-card-version">{{
          versionLabel
        }}</span>
      </div>
    </div>

    <Tooltip :content="plugin.description || '暂无描述'"
      ><p class="plugin-card-description">
        {{ plugin.description || '暂无描述' }}
      </p></Tooltip
    >

    <div v-if="compatibilityMessage" class="plugin-card-error is-warning">
      <Icon :icon="iconTriangleAlert" width="14" height="14" />
      <span>{{ compatibilityMessage }}</span>
    </div>

    <div v-if="platformTag || displayTags.length" class="plugin-feature-tags">
      <Tag v-if="platformTag" size="sm">{{ platformTag }}</Tag>
      <Tag v-for="tag in displayTags" :key="tag" size="sm">{{ tag }}</Tag>
    </div>

    <div class="plugin-card-details">
      <PluginCardOrigin
        :id="plugin.id"
        :source-name="sourceName"
        :source-conflict="Boolean(plugin.sourceConflict)"
        :source-description="sourceDescription"
      />
      <div class="marketplace-stats">
        <span v-tooltip="'安装和更新总量'" class="marketplace-stat-item">
          <Icon :icon="iconArrowBarToDown" width="13" height="13" />
          <span class="marketplace-stat-value">{{
            formatCount(plugin.stats.installCount + plugin.stats.updateCount)
          }}</span>
        </span>
        <span v-tooltip="'更新量'" class="marketplace-stat-item">
          <Icon :icon="iconRefreshCw" width="13" height="13" />
          <span class="marketplace-stat-value">{{ formatCount(plugin.stats.updateCount) }}</span>
        </span>
        <span v-tooltip="'热度'" class="marketplace-stat-item">
          <Icon :icon="iconPulse" width="13" height="13" />
          <span class="marketplace-stat-value">{{ formatCount(plugin.stats.score) }}</span>
        </span>
      </div>
    </div>

    <div class="plugin-card-actions">
      <div class="plugin-card-primary-actions">
        <Button
          variant="secondary"
          size="default"
          class="plugin-share-btn"
          tooltip="复制插件分享链接"
          @click="emit('share', plugin)"
        >
          <Icon :icon="iconShare" width="14" height="14" />
          分享
        </Button>
        <Button
          variant="secondary"
          size="default"
          class="plugin-settings-btn"
          :disabled="!plugin.repo"
          @click="emit('open-external', plugin.repo || plugin.homepage)"
        >
          <Icon :icon="iconExternalLink" width="14" height="14" />
          仓库
        </Button>
      </div>

      <Button
        variant="primary"
        size="default"
        class="marketplace-install-btn"
        :tooltip="installTitle !== installLabel ? installTitle : undefined"
        :loading="busy"
        :disabled="!canInstall || updatingAll || busy"
        @click="emit('install', plugin)"
      >
        <Icon
          v-if="plugin.installed && !plugin.updateAvailable && !plugin.replacementAvailable"
          :icon="iconCheck"
          width="14"
          height="14"
        />
        <Icon v-else :icon="iconArrowBarToDown" width="14" height="14" />
        {{ installLabel }}
      </Button>
    </div>
  </article>
</template>
