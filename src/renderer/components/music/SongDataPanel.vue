<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import Button from '@/components/ui/Button.vue';
import { useSongExponent } from '@/composables/useSongExponent';
import {
  createSongExponentChart,
  formatSongExponentNumber,
  formatSongListenerCount,
} from '@/utils/songExponent';

const props = defineProps<{
  songId: string;
  enabled: boolean;
  commentCount: number | null;
}>();

const {
  base,
  ranks,
  trend,
  days,
  loadingBase,
  loadingRanks,
  loadingTrend,
  errorBase,
  errorRanks,
  errorTrend,
  selectDays,
  retryBase,
  retryRanks,
  retryTrend,
} = useSongExponent({ songId: () => props.songId, enabled: () => props.enabled });

const panelId = `song-data-${useId()}`;
const hasSongId = computed(() => /^[1-9]\d*$/.test(props.songId));
const chart = computed(() => createSongExponentChart(trend.value));
// 绘图区在 viewBox 中的边界，与 songExponent.ts 中的坐标保持一致。
const chartBounds = { left: 8, right: 792, top: 20, bottom: 240 };
// 纵轴标签列宽取最长刻度文本，避免刻度较长时换行或遮挡曲线。
const widestTickLabel = computed(() =>
  chart.value.ticks.reduce((widest, tick) => {
    const label = formatSongExponentNumber(tick.value, 2);
    return label.length > widest.length ? label : widest;
  }, ''),
);
const activeChartDate = ref<string | null>(null);
const activeChartPoint = computed(
  () => chart.value.dots.find((point) => point.date === activeChartDate.value) ?? null,
);
const chartTooltipStyle = computed(() => {
  const point = activeChartPoint.value;
  if (!point) return {};
  // 提示始终留在图表范围内，靠近底部的数据点把提示放到上方。
  return {
    left: `clamp(8px, calc(${(point.x / 800) * 100}% + 12px), calc(100% - 188px))`,
    top: `clamp(8px, calc(${(point.y / 280) * 100}% ${point.y > 180 ? '- 88px' : '+ 12px'}), calc(100% - 84px))`,
  };
});
const clearChartHover = () => {
  activeChartDate.value = null;
};
const onChartPointerMove = (event: PointerEvent) => {
  const bounds = (event.currentTarget as SVGSVGElement).getBoundingClientRect();
  if (!bounds.width || !bounds.height || !chart.value.dots.length) {
    clearChartHover();
    return;
  }
  // SVG 非等比缩放，鼠标坐标先还原到 viewBox；按横向距离吸附最近的自然日。
  const x = ((event.clientX - bounds.left) / bounds.width) * 800;
  const y = ((event.clientY - bounds.top) / bounds.height) * 280;
  if (
    x < chartBounds.left ||
    x > chartBounds.right ||
    y < chartBounds.top ||
    y > chartBounds.bottom
  ) {
    clearChartHover();
    return;
  }
  const closest = chart.value.dots.reduce((previous, point) =>
    Math.abs(point.x - x) < Math.abs(previous.x - x) ? point : previous,
  );
  activeChartDate.value = closest.date;
};
// 多点趋势只绘制折线，键盘直接在图表上按自然日切换数据提示。
const onChartFocus = () => {
  if (!activeChartPoint.value) activeChartDate.value = chart.value.dots[0]?.date ?? null;
};
const onChartKeyDown = (event: KeyboardEvent) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const points = chart.value.dots;
  if (!points.length) return;
  const current = points.findIndex((point) => point.date === activeChartDate.value);
  const index =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? points.length - 1
        : event.key === 'ArrowRight'
          ? Math.min(current + 1, points.length - 1)
          : current < 0
            ? points.length - 1
            : Math.max(current - 1, 0);
  activeChartDate.value = points[index].date;
};
watch([trend, days, () => props.songId, () => props.enabled], clearChartHover, { flush: 'sync' });
const expandedHistory = ref<Record<string, boolean>>({});
const dayOptions = [30, 90, 366] as const;
const trendWindowLabel = computed(() => (days.value === 366 ? '近一年' : `近${days.value}日`));

// 只在指数和差值都有效时描述变化，零差值表示持平，不补造缺失值。
const exponentChange = computed(() => {
  const difference = base.value?.exponentDiff;
  if (base.value?.exponent == null || difference == null) return null;
  if (difference === 0) return '较前一天持平';
  const direction = difference > 0 ? '上升' : '下降';
  return `较前一天${direction} ${formatSongExponentNumber(Math.abs(difference), 2)}`;
});

const toggleHistory = (key: string) => {
  expandedHistory.value[key] = !expandedHistory.value[key];
};

// 展开状态属于当前歌曲，不能沿用到另一首歌曲的同名榜单。
watch(
  () => props.songId,
  () => {
    expandedHistory.value = {};
  },
);
</script>

<template>
  <div class="song-data-panel">
    <p v-if="!hasSongId" class="empty-state unavailable-state" role="status">歌曲数据暂不可用</p>

    <template v-else>
      <section class="data-card" :aria-labelledby="`${panelId}-base`" :aria-busy="loadingBase">
        <header class="section-header">
          <h2 :id="`${panelId}-base`">基础数据</h2>
          <p class="section-note">
            最近更新：<time v-if="base?.date" :datetime="base.date">{{ base.date }}</time>
            <span v-else>暂无日期</span>
          </p>
        </header>

        <dl class="metrics-grid">
          <div class="metric">
            <dt>累计听众</dt>
            <dd class="metric-value">{{ formatSongListenerCount(base?.listenerNum ?? null) }}</dd>
          </div>
          <div class="metric">
            <dt>歌曲评论</dt>
            <dd class="metric-value">{{ formatSongExponentNumber(commentCount) }}</dd>
          </div>
          <div class="metric">
            <dt>歌曲指数</dt>
            <dd class="metric-value">{{ formatSongExponentNumber(base?.exponent ?? null, 2) }}</dd>
            <dd class="metric-note">{{ exponentChange ?? '较前一天：暂无数据' }}</dd>
          </div>
          <div class="metric">
            <dt>指数排名</dt>
            <dd class="metric-value">
              <span v-if="base?.rank != null" class="value-prefix">TOP</span>
              {{ formatSongExponentNumber(base?.rank ?? null) }}
            </dd>
          </div>
        </dl>

        <div v-if="errorBase" class="section-status error-status" role="status">
          <p>{{ base ? '基础数据更新失败，已保留上次数据。' : '基础数据加载失败。' }}</p>
          <Button
            variant="secondary"
            size="compact"
            type="button"
            :disabled="loadingBase"
            @click="retryBase"
          >
            重试基础数据
          </Button>
        </div>
        <p v-else-if="loadingBase" class="section-status" role="status">
          {{ base ? '正在更新基础数据…' : '正在加载基础数据…' }}
        </p>
        <p v-else-if="!base" class="section-status" role="status">暂无歌曲基础数据</p>
      </section>

      <section class="data-card" :aria-labelledby="`${panelId}-trend`" :aria-busy="loadingTrend">
        <header class="section-header">
          <h2 :id="`${panelId}-trend`">指数趋势</h2>
          <div class="day-switch" role="group" aria-label="指数趋势时间范围">
            <Button
              v-for="option in dayOptions"
              :key="option"
              type="button"
              size="compact"
              :variant="days === option ? 'soft-primary' : 'ghost'"
              :aria-pressed="days === option"
              @click="selectDays(option)"
            >
              {{ option === 366 ? '近一年' : `近${option}日` }}
            </Button>
          </div>
        </header>

        <div v-if="errorTrend" class="section-status error-status" role="status">
          <p>{{ trend.length ? '指数趋势更新失败，已保留上次数据。' : '指数趋势加载失败。' }}</p>
          <Button
            variant="secondary"
            size="compact"
            type="button"
            :disabled="loadingTrend"
            @click="retryTrend"
          >
            重试指数趋势
          </Button>
        </div>
        <p v-else-if="loadingTrend" class="section-status" role="status">
          {{ trend.length ? '正在更新指数趋势…' : '正在加载指数趋势…' }}
        </p>

        <!-- 坐标轴使用独立文本，避免窄幅时随 SVG 缩放到不可读；曲线使用真实日期间隔。 -->
        <div v-if="trend.length" class="chart-frame">
          <div class="chart-axis" aria-hidden="true">
            <span class="chart-tick-sizer">{{ widestTickLabel }}</span>
            <span
              v-for="tick in chart.ticks"
              :key="tick.value"
              class="chart-tick"
              :style="{ top: `${(tick.y / 280) * 100}%` }"
            >
              {{ formatSongExponentNumber(tick.value, 2) }}
            </span>
          </div>
          <div class="chart-plot">
            <svg
              class="trend-chart"
              viewBox="0 0 800 280"
              preserveAspectRatio="none"
              role="img"
              :aria-label="`${trendWindowLabel}歌曲指数趋势，共${trend.length}个数据点`"
              :aria-describedby="activeChartPoint ? `${panelId}-tooltip` : undefined"
              tabindex="0"
              @focus="onChartFocus"
              @blur="clearChartHover"
              @keydown="onChartKeyDown"
              @pointermove="onChartPointerMove"
              @pointerdown="onChartPointerMove"
              @pointerleave="clearChartHover"
              @pointercancel="clearChartHover"
              @keydown.esc="clearChartHover"
            >
              <!-- 透明命中区覆盖整个绘图区，鼠标无需精确落在曲线上。 -->
              <rect
                :x="chartBounds.left"
                :y="chartBounds.top"
                :width="chartBounds.right - chartBounds.left"
                :height="chartBounds.bottom - chartBounds.top"
                fill="transparent"
                aria-hidden="true"
              />
              <g aria-hidden="true" class="chart-grid">
                <line
                  v-for="tick in chart.ticks"
                  :key="tick.value"
                  :x1="chartBounds.left"
                  :x2="chartBounds.right"
                  :y1="tick.y"
                  :y2="tick.y"
                />
              </g>
              <path
                class="chart-line"
                :d="chart.line"
                vector-effect="non-scaling-stroke"
                aria-hidden="true"
              />
              <!-- 单点路径只有 M 命令，不会产生笔画；仅此时补可见标记，避免误判为无数据。 -->
              <circle
                v-if="chart.dots.length === 1"
                class="chart-point"
                :cx="chart.dots[0].x"
                :cy="chart.dots[0].y"
                r="4"
                aria-hidden="true"
              />
              <line
                v-if="activeChartPoint"
                class="chart-crosshair"
                :x1="activeChartPoint.x"
                :x2="activeChartPoint.x"
                :y1="chartBounds.top"
                :y2="chartBounds.bottom"
                vector-effect="non-scaling-stroke"
                aria-hidden="true"
              />
            </svg>
            <div
              v-if="activeChartPoint"
              :id="`${panelId}-tooltip`"
              role="tooltip"
              class="chart-tooltip"
              :style="chartTooltipStyle"
            >
              <div>
                时间：<time :datetime="activeChartPoint.date">{{ activeChartPoint.date }}</time>
              </div>
              <div>音乐指数：{{ formatSongExponentNumber(activeChartPoint.exponent, 2) }}</div>
            </div>
            <span
              v-for="(point, index) in chart.labels"
              :key="point.date"
              class="chart-date"
              :class="{
                'date-first': index === 0 && chart.labels.length > 1,
                'date-last': index === chart.labels.length - 1 && chart.labels.length > 1,
              }"
              :style="{ left: `${(point.x / 800) * 100}%` }"
              aria-hidden="true"
            >
              {{ point.date.slice(5) }}
            </span>
          </div>
        </div>
        <p v-else-if="!loadingTrend && !errorTrend" class="empty-state" role="status">
          暂无{{ trendWindowLabel }}指数数据
        </p>
      </section>

      <section class="rank-section" :aria-labelledby="`${panelId}-ranks`" :aria-busy="loadingRanks">
        <header class="section-header">
          <h2 :id="`${panelId}-ranks`">榜单表现</h2>
          <p class="section-note">仅展示接口提供的近期上榜记录</p>
        </header>

        <div v-if="errorRanks" class="section-status error-status" role="status">
          <p>{{ ranks.length ? '榜单数据更新失败，已保留上次数据。' : '榜单数据加载失败。' }}</p>
          <Button
            variant="secondary"
            size="compact"
            type="button"
            :disabled="loadingRanks"
            @click="retryRanks"
          >
            重试榜单数据
          </Button>
        </div>
        <p v-else-if="loadingRanks" class="section-status" role="status">
          {{ ranks.length ? '正在更新榜单数据…' : '正在加载榜单数据…' }}
        </p>

        <div v-if="ranks.length" class="rank-masonry">
          <details
            v-for="(rank, index) in ranks"
            :key="`${songId}:${rank.key}`"
            class="rank-card"
            open
          >
            <summary>
              <h3>{{ rank.name }}</h3>
              <span class="summary-chevron" aria-hidden="true"></span>
            </summary>
            <div class="rank-content">
              <dl class="rank-metrics">
                <div>
                  <dt>历史最高排名</dt>
                  <dd class="rank-value">
                    <span v-if="rank.highestRank != null" class="value-prefix">TOP</span>
                    {{ formatSongExponentNumber(rank.highestRank) }}
                  </dd>
                </div>
                <div>
                  <dt>上榜次数</dt>
                  <dd class="rank-value">
                    {{ formatSongExponentNumber(rank.rankTimes) }}
                    <span v-if="rank.rankTimes != null" class="value-unit">次</span>
                  </dd>
                </div>
              </dl>
              <h4 class="history-heading">近期上榜记录</h4>
              <!-- 上榜次数不等于已返回的记录数，查看更多只展开当前接口返回的记录。 -->
              <ul
                v-if="rank.history.length"
                :id="`${panelId}-history-${index}`"
                class="history-list"
              >
                <li
                  v-for="entry in expandedHistory[rank.key]
                    ? rank.history
                    : rank.history.slice(0, 3)"
                  :key="entry.key"
                >
                  <time :datetime="entry.date">{{ entry.date }}</time>
                  <span class="history-rank">TOP {{ formatSongExponentNumber(entry.rank) }}</span>
                </li>
              </ul>
              <p v-else class="history-empty">暂无近期上榜记录</p>
              <Button
                v-if="rank.history.length > 3"
                class="history-toggle"
                variant="ghost"
                size="compact"
                type="button"
                :aria-expanded="!!expandedHistory[rank.key]"
                :aria-controls="`${panelId}-history-${index}`"
                :aria-label="`${expandedHistory[rank.key] ? '收起' : '查看更多'}${rank.name}的近期上榜记录`"
                @click="toggleHistory(rank.key)"
              >
                {{ expandedHistory[rank.key] ? '收起记录' : '查看更多' }}
              </Button>
            </div>
          </details>
        </div>
        <p v-else-if="!loadingRanks && !errorRanks" class="empty-state" role="status">
          暂无榜单数据
        </p>
      </section>
    </template>
  </div>
</template>

<style scoped>
.song-data-panel {
  container: song-data / inline-size;
  display: grid;
  width: 100%;
  min-width: 0;
  gap: 20px;
  color: var(--color-text-main);
  font-variant-numeric: tabular-nums;
}

.song-data-panel *,
.song-data-panel *::before,
.song-data-panel *::after {
  box-sizing: border-box;
}

.data-card,
.rank-card {
  min-width: 0;
  border: 1px solid var(--content-panel-border);
  border-radius: var(--radius-card);
  background: var(--content-panel-bg);
  box-shadow: var(--shadow-card);
}

.data-card {
  padding: 22px;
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
.metric-note,
.section-status,
.history-empty {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.metrics-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin: 24px 0 0;
  gap: 20px;
}

.metric,
.rank-metrics > div {
  min-width: 0;
}

.metrics-grid dt,
.rank-metrics dt {
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.metric-value,
.rank-value {
  margin: 6px 0 0;
  color: var(--color-primary-text);
  font-weight: 650;
  line-height: 1.3;
  overflow-wrap: anywhere;
}

.metric-value {
  font-size: clamp(24px, 3.4cqi, 32px);
}

.metric-note {
  margin-top: 8px;
}

.value-prefix,
.value-unit {
  font-size: 12px;
  font-weight: 600;
}

.section-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin-top: 16px;
}

.section-status p {
  min-width: 0;
  margin: 0;
}

.error-status {
  padding: 10px 12px;
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
}

.empty-state {
  display: grid;
  min-height: 180px;
  margin: 0;
  padding: 24px 12px;
  place-items: center;
  color: var(--color-text-secondary);
  font-size: 13px;
  text-align: center;
  overflow-wrap: anywhere;
}

.unavailable-state {
  min-height: 240px;
}

.day-switch {
  display: flex;
  max-width: 100%;
  flex-wrap: wrap;
  padding: 3px;
  gap: 3px;
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
}

.chart-frame {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: 10px;
  height: 280px;
  min-width: 0;
  margin: 20px 0 0;
}

.chart-axis {
  position: relative;
  height: 100%;
}

.chart-tick-sizer {
  display: block;
  font-size: 11px;
  line-height: 1.4;
  visibility: hidden;
  white-space: nowrap;
}

.chart-plot {
  position: relative;
  height: 100%;
  min-width: 0;
}

.trend-chart {
  display: block;
  width: 100%;
  height: 100%;
  overflow: visible;
}

.chart-grid line {
  stroke: var(--border-subtle);
  stroke-dasharray: 4 6;
  vector-effect: non-scaling-stroke;
}

.chart-line {
  fill: none;
  stroke: var(--color-primary);
  stroke-width: 2.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.chart-point {
  fill: var(--color-primary);
  pointer-events: none;
}

.trend-chart:focus-visible {
  outline: 2px solid var(--color-primary-text);
  outline-offset: 4px;
}

.chart-crosshair {
  stroke: var(--color-text-secondary);
  stroke-width: 1.5;
  stroke-dasharray: 5 5;
  pointer-events: none;
}

.chart-tooltip {
  position: absolute;
  z-index: 2;
  width: 176px;
  max-width: calc(100% - 16px);
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--surface-main-base);
  box-shadow: var(--shadow-card);
  color: var(--color-text-main);
  font-size: 12px;
  line-height: 1.75;
  overflow-wrap: anywhere;
  pointer-events: none;
}

.chart-tick,
.chart-date {
  position: absolute;
  pointer-events: none;
  color: var(--color-text-secondary);
  font-size: 11px;
  line-height: 1.4;
}

.chart-tick {
  right: 0;
  text-align: right;
  white-space: nowrap;
  transform: translateY(-50%);
}

.chart-date {
  top: calc(85.714% + 16px);
  white-space: nowrap;
  transform: translateX(-50%);
}

.date-first {
  transform: none;
}

.date-last {
  transform: translateX(-100%);
}

.rank-section {
  min-width: 0;
}

.rank-section > .section-header {
  padding: 0 2px;
}

.rank-masonry {
  /* 多列自然堆叠，不按行留白；卡片展开和收起后由浏览器重新排布。 */
  column-width: 300px;
  column-gap: 16px;
  margin-top: 16px;
}

.rank-masonry > .rank-card {
  width: 100%;
  margin-bottom: 16px;
  /* 保持每张榜单卡片完整，禁止跨列拆分标题和近期记录。 */
  break-inside: avoid;
}

.rank-card summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px;
  gap: 14px;
  border-radius: var(--radius-card);
  cursor: pointer;
  list-style: none;
}

.rank-card summary::-webkit-details-marker {
  display: none;
}

.rank-card summary:hover {
  background: var(--row-hover-bg);
}

.rank-card summary:focus-visible {
  outline: 2px solid var(--color-primary-text);
  outline-offset: -2px;
}

.rank-card h3 {
  min-width: 0;
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.summary-chevron {
  width: 8px;
  height: 8px;
  flex-shrink: 0;
  border-right: 1.5px solid var(--color-text-secondary);
  border-bottom: 1.5px solid var(--color-text-secondary);
  transform: rotate(45deg);
}

.rank-card[open] .summary-chevron {
  transform: rotate(225deg);
}

.rank-content {
  min-width: 0;
  padding: 0 18px 16px;
}

.rank-metrics {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  margin: 4px 0 20px;
  gap: 12px;
}

.rank-value {
  font-size: 24px;
}

.history-heading {
  margin: 0 0 8px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.6;
}

.history-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.history-list li {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  padding: 9px 0;
  gap: 4px 12px;
  border-top: 1px solid var(--border-subtle);
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.history-rank {
  color: var(--color-text-main);
  font-weight: 600;
}

.history-toggle {
  max-width: 100%;
  margin-top: 10px;
}

@container song-data (max-width: 720px) {
  .metrics-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@container song-data (max-width: 420px) {
  .data-card {
    padding: 16px;
  }

  .chart-frame {
    height: 240px;
  }

  .chart-date {
    font-size: 10px;
  }
}

@container song-data (max-width: 280px) {
  .metrics-grid,
  .rank-metrics {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
