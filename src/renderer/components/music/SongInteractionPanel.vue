<script setup lang="ts">
import { computed, useId } from 'vue';
import Button from '@/components/ui/Button.vue';
import { useSongInteraction } from '@/composables/useSongInteraction';
import { normalizeCoverUrl } from '@/utils/cover';
import { formatSongInteractionNumber, songInteractionMinutes } from '@/utils/songInteraction';
import { iconClock, iconHeadphones, iconHeart, iconPlayerPlay } from '@/icons';
import type { IconifyIcon } from '@iconify/types';

// 没有任何听歌回忆时随机展示一句引导文案，让第一次听歌也有合适的提示。
const EMPTY_HINTS = [
  '第一次听这首歌？先听听看',
  '你还没听过这位歌手的歌，试试看',
  '一首你没听过的歌，来自一位新歌手',
  '换个口味？这位歌手你还没接触过',
  '这首歌和你之前听的不太一样',
  '第一次遇见这首歌，慢慢听',
];

const props = defineProps<{
  songId: string;
  singerId: string;
  enabled: boolean;
  artist?: string;
}>();

const { data, loading, error, retry } = useSongInteraction({
  songId: () => props.songId,
  singerId: () => props.singerId,
  enabled: () => props.enabled,
});
const panelId = `song-interaction-${useId()}`;
const hasIds = computed(() => /^[1-9]\d*$/.test(props.songId) && /^[1-9]\d*$/.test(props.singerId));
const songMemory = computed(() => data.value?.songMemory ?? null);
const singerMemory = computed(() => data.value?.singerMemory ?? null);
const listeningCount = computed(() => data.value?.listeningCount ?? null);
const singerName = computed(() => singerMemory.value?.name || props.artist || '歌手');
const singerAvatarUrl = computed(() => normalizeCoverUrl(singerMemory.value?.avatar, 240));
// 听歌总数为 0 或时长为 0 属于没有有效听歌记录，不展示歌手回忆卡片。
const singerTotal = computed(() => {
  const total = singerMemory.value?.listenTotal;
  return total !== null && total !== undefined && total > 0 ? total : null;
});
const singerMinutes = computed(() => {
  const duration = singerMemory.value?.listenDuration;
  if (duration === null || duration === undefined || duration <= 0) return null;
  return songInteractionMinutes(duration);
});
const hasSingerStats = computed(() => singerTotal.value !== null || singerMinutes.value !== null);
const emptyHint = EMPTY_HINTS[Math.floor(Math.random() * EMPTY_HINTS.length)];

interface SongMetric {
  key: string;
  label: string;
  icon: IconifyIcon;
  value: string;
  note: string;
}

// 每项个人回忆独立判断，接口按用户与歌曲返回不同字段，缺失项不伪造占位数据。
const songMetrics = computed<SongMetric[]>(() => {
  const memory = songMemory.value;
  if (!memory) return [];
  const items: SongMetric[] = [];
  if (memory.firstListen) {
    items.push({
      key: 'firstListen',
      label: '首次收听',
      icon: iconHeadphones,
      value: memory.firstListen.date || '—',
      note: memory.firstListen.text,
    });
  }
  if (memory.meetDays) {
    items.push({
      key: 'meetDays',
      label: '相遇天数',
      icon: iconClock,
      value:
        memory.meetDays.days !== null
          ? `${formatSongInteractionNumber(memory.meetDays.days)} 天`
          : '—',
      note: memory.meetDays.text,
    });
  }
  if (memory.accumulatePlay) {
    const parts: string[] = [];
    if (memory.accumulatePlay.total !== null) {
      parts.push(`${formatSongInteractionNumber(memory.accumulatePlay.total)} 次`);
    }
    if (memory.accumulatePlay.duration !== null) {
      parts.push(`${formatSongInteractionNumber(memory.accumulatePlay.duration)} 分钟`);
    }
    items.push({
      key: 'accumulatePlay',
      label: '累计播放',
      icon: iconPlayerPlay,
      value: parts.join(' · ') || '—',
      note: memory.accumulatePlay.text,
    });
  }
  if (memory.firstLike) {
    items.push({
      key: 'firstLike',
      label: '首次红心',
      icon: iconHeart,
      value: memory.firstLike.date || '—',
      note: memory.firstLike.text,
    });
  }
  return items;
});
const showSongMemory = computed(() => songMetrics.value.length > 0);
</script>

<template>
  <div class="song-interaction-panel">
    <p v-if="!hasIds" class="empty-state unavailable-state" role="status">歌曲互动数据暂不可用</p>

    <template v-else>
      <div v-if="error" class="section-status error-status" role="status">
        <p>{{ data ? '互动数据更新失败，已保留上次数据。' : '互动数据加载失败。' }}</p>
        <Button variant="secondary" size="compact" type="button" :disabled="loading" @click="retry">
          重试互动数据
        </Button>
      </div>
      <p v-else-if="loading && !data" class="section-status" role="status">正在加载互动数据…</p>
      <p v-else-if="loading && data" class="section-status" role="status">正在更新互动数据…</p>

      <template v-if="data">
        <section
          v-if="showSongMemory"
          class="memory-card song-memory-card"
          :aria-labelledby="`${panelId}-song`"
        >
          <header class="section-header">
            <h2 :id="`${panelId}-song`">歌曲回忆</h2>
            <p v-if="listeningCount !== null" class="section-note">
              {{ formatSongInteractionNumber(listeningCount) }} 人在听
            </p>
          </header>

          <dl class="memory-metrics">
            <div v-for="metric in songMetrics" :key="metric.key" class="memory-metric">
              <dt class="memory-metric-label">
                <span class="memory-metric-icon" aria-hidden="true">
                  <Icon :icon="metric.icon" width="15" height="15" />
                </span>
                <span>{{ metric.label }}</span>
              </dt>
              <dd class="memory-metric-value">{{ metric.value }}</dd>
              <dd v-if="metric.note" class="memory-metric-note">{{ metric.note }}</dd>
            </div>
          </dl>
        </section>

        <section
          v-if="hasSingerStats"
          class="memory-card singer-memory-card"
          :class="{ 'singer-memory-card--standalone': !showSongMemory }"
          :aria-labelledby="`${panelId}-singer`"
        >
          <header class="section-header singer-memory-header">
            <div class="singer-memory-profile">
              <img
                v-if="singerAvatarUrl"
                class="singer-memory-avatar"
                :src="singerAvatarUrl"
                :alt="singerName"
                loading="lazy"
              />
              <span
                v-else
                class="singer-memory-avatar singer-memory-avatar--fallback"
                aria-hidden="true"
              >
                {{ singerName.slice(0, 1) }}
              </span>
              <h2 :id="`${panelId}-singer`">我与{{ singerName }}的听歌回忆</h2>
            </div>

            <dl class="singer-memory-metrics">
              <div v-if="singerTotal !== null" class="singer-memory-metric">
                <dt>听歌总数</dt>
                <dd>
                  <strong>{{ formatSongInteractionNumber(singerTotal) }}</strong>
                  <span class="value-unit">首</span>
                </dd>
              </div>
              <div v-if="singerMinutes !== null" class="singer-memory-metric">
                <dt>听歌时长</dt>
                <dd>
                  <strong>{{ formatSongInteractionNumber(singerMinutes) }}</strong>
                  <span class="value-unit">分钟</span>
                </dd>
              </div>
            </dl>
          </header>
        </section>

        <p v-if="!showSongMemory && !hasSingerStats" class="empty-state" role="status">
          {{ emptyHint }}
        </p>
      </template>
    </template>
  </div>
</template>

<style scoped>
.song-interaction-panel {
  container: song-interaction / inline-size;
  display: grid;
  width: 100%;
  min-width: 0;
  gap: 20px;
  color: var(--color-text-main);
  font-variant-numeric: tabular-nums;
}

.song-interaction-panel *,
.song-interaction-panel *::before,
.song-interaction-panel *::after {
  box-sizing: border-box;
}

.memory-card {
  min-width: 0;
  padding: 22px;
  border: 1px solid var(--content-panel-border);
  border-radius: var(--radius-card);
  background: var(--content-panel-bg);
  box-shadow: var(--shadow-card);
}

.section-header {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
}

.section-header h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  line-height: 1.5;
}

.section-note,
.section-status {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.section-status {
  margin-top: 16px;
}

.error-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  padding: 10px 12px;
  gap: 8px 12px;
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
}

.error-status p {
  min-width: 0;
  margin: 0;
}

.empty-state {
  display: grid;
  min-height: 180px;
  margin: 0;
  padding: 24px 12px;
  place-items: center;
  color: var(--color-text-secondary);
  font-size: 16px;
  line-height: 1.7;
  text-align: center;
  overflow-wrap: anywhere;
}

.unavailable-state {
  min-height: 240px;
}

.memory-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  margin: 20px 0 0;
  gap: 18px;
}

.memory-metric {
  min-width: 0;
}

.memory-metric-label {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.memory-metric-icon {
  display: inline-flex;
  flex-shrink: 0;
}

.memory-metric-value {
  margin: 6px 0 0;
  color: var(--color-primary-text);
  font-size: clamp(20px, 2.6cqi, 26px);
  font-weight: 650;
  line-height: 1.3;
  overflow-wrap: anywhere;
}

.memory-metric-note {
  margin: 6px 0 0;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

/* 头像大幅放大，底部贴近卡片下边缘、顶部越过上边界，标题位于头像右侧；卡片高度与卡片间距保持不变。 */
.singer-memory-card {
  position: relative;
  display: flex;
  flex-direction: column;
  --singer-avatar-size: 180px;
  --singer-avatar-gap: 16px;
  --singer-avatar-bottom: 4px;
  --singer-card-min-height: 164px;
  min-height: var(--singer-card-min-height);
}

/* 仅有歌手回忆、上方没有歌曲回忆卡片时，为越过卡片上边界的头像预留顶部空间，避免与上方标签栏重合。 */
.singer-memory-card--standalone {
  margin-top: max(
    0px,
    calc(
      var(--singer-avatar-size) + var(--singer-avatar-bottom) - var(--singer-card-min-height) + 2px
    )
  );
}

.singer-memory-header {
  flex: 1;
  align-items: flex-end;
  padding-left: calc(var(--singer-avatar-size) + var(--singer-avatar-gap));
  gap: 16px 24px;
}

.singer-memory-profile {
  display: flex;
  align-self: flex-start;
  min-width: 0;
}

.singer-memory-profile h2 {
  min-width: 0;
  overflow-wrap: anywhere;
}

.singer-memory-avatar {
  position: absolute;
  left: 22px;
  bottom: var(--singer-avatar-bottom);
  width: var(--singer-avatar-size);
  height: var(--singer-avatar-size);
  border-radius: 50%;
  object-fit: cover;
}

.singer-memory-avatar--fallback {
  display: grid;
  place-items: center;
  background: var(--control-muted-bg);
  color: var(--color-text-secondary);
  font-size: 64px;
  font-weight: 650;
}

.singer-memory-metrics {
  display: grid;
  grid-template-columns: repeat(2, minmax(120px, auto));
  align-self: flex-end;
  margin: 0;
  gap: 12px 32px;
}

.singer-memory-metric {
  min-width: 0;
}

.singer-memory-metric dt {
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.singer-memory-metric dd {
  margin: 4px 0 0;
  color: var(--color-primary-text);
  font-size: clamp(22px, 2.8cqi, 28px);
  font-weight: 650;
  line-height: 1.3;
  white-space: nowrap;
}

.value-unit {
  margin-left: 4px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 600;
}

@container song-interaction (max-width: 420px) {
  .memory-card {
    padding: 16px;
  }

  .singer-memory-card {
    --singer-avatar-size: 148px;
    --singer-avatar-gap: 12px;
    --singer-card-min-height: 132px;
  }

  .singer-memory-avatar {
    left: 16px;
    bottom: var(--singer-avatar-bottom);
    font-size: 40px;
  }

  .singer-memory-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    width: 100%;
    gap: 12px 16px;
  }
}
</style>
