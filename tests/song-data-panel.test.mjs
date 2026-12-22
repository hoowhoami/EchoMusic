import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { renderToString } from '@vue/server-renderer';

const require = createRequire(import.meta.url);
const { parse, compileScript, compileTemplate } = require('vue/compiler-sfc');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const evaluate = (source, dependencies = {}) => {
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
  )(
    (name) => {
      assert.ok(name in dependencies, name);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};
const utils = evaluate(read('src/renderer/utils/songExponent.ts'));
const descriptor = parse(read('src/renderer/components/music/SongDataPanel.vue')).descriptor;
const script = compileScript(descriptor, { id: 'song-data' }).content;
const render = evaluate(
  compileTemplate({
    source: descriptor.template.content,
    filename: 'SongDataPanel.vue',
    id: 'song-data',
  }).code,
  { vue },
).render;

function fixture(t, input = {}) {
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const state = {
    base: vue.ref({
      date: '2026-12-18',
      listenerNum: 55747109,
      exponent: 25454.05,
      exponentDiff: 1702.59,
      rank: 156,
    }),
    trend: vue.ref([
      { date: '2026-12-12', exponent: 27184.75 },
      { date: '2026-12-18', exponent: 25454.05 },
    ]),
    ranks: vue.ref([
      {
        key: '8888',
        name: '酷狗TOP500',
        highestRank: 9,
        rankTimes: 1330,
        history: [
          { key: '1', date: '2026-12-19', rank: 320 },
          { key: '2', date: '2026-12-18', rank: 330 },
          { key: '3', date: '2026-12-17', rank: 317 },
          { key: '4', date: '2026-12-16', rank: 290 },
        ],
      },
    ]),
    days: vue.ref(30),
    loadingBase: vue.ref(false),
    loadingRanks: vue.ref(false),
    loadingTrend: vue.ref(false),
    errorBase: vue.ref(false),
    errorRanks: vue.ref(false),
    errorTrend: vue.ref(false),
    selectDays(value) {
      state.days.value = value;
    },
    retryBase() {},
    retryRanks() {},
    retryTrend() {},
  };
  const props = vue.reactive({ songId: '312274678', enabled: true, commentCount: 61488, ...input });
  const component = evaluate(script, {
    vue: { ...vue, useId: () => 'test' },
    '@/components/ui/Button.vue': {},
    '@/composables/useSongExponent': { useSongExponent: () => state },
    '@/utils/songExponent': utils,
  }).default;
  const view = scope.run(() => component.setup(props, { expose() {} }));
  const html = async () => {
    const app = vue.createSSRApp({ setup: () => ({ ...view, ...props }), render });
    app.component(
      // eslint-disable-next-line vue/no-reserved-component-names -- 测试桩必须与生产模板的组件名一致。
      'Button',
      vue.defineComponent({
        setup(_, { slots, attrs }) {
          return () => vue.h('button', attrs, slots.default?.());
        },
      }),
    );
    return renderToString(app);
  };
  return { view, state, props, html };
}

test('数据面板显示实测基础指标、趋势和榜单记录，默认仅三条历史', async (t) => {
  const f = fixture(t);
  const html = await f.html();
  for (const text of [
    '5574.7 万',
    '61,488',
    '25,454.05',
    '较前一天上升 1,702.59',
    '酷狗TOP500',
    '1,330',
    '2026-12-19',
  ])
    assert.ok(html.includes(text));
  assert.ok(html.includes('近30日歌曲指数趋势，共2个数据点'));
  assert.deepEqual(f.view.dayOptions, [30, 90, 366]);
  assert.ok(!html.includes('近7日'));
  assert.ok(!html.includes('近365日'));
  assert.ok(!html.includes('近366日'));
  assert.ok(html.includes('近一年'));
  assert.ok(html.includes('class="chart-line"'));
  assert.ok(!html.includes('<circle'));
  assert.ok(!html.includes('<linearGradient'));
  assert.ok(!html.includes('2026-12-16'));
  f.view.toggleHistory('8888');
  assert.ok((await f.html()).includes('2026-12-16'));
  assert.ok((await f.html()).includes('收起记录'));
  f.view.toggleHistory('8888');
  assert.ok(!(await f.html()).includes('2026-12-16'));
});

const chartPointer = (x, y = 100, bounds = { left: 100, top: 50, width: 400, height: 140 }) => ({
  clientX: bounds.left + (x / 800) * bounds.width,
  clientY: bounds.top + (y / 280) * bounds.height,
  currentTarget: { getBoundingClientRect: () => bounds },
});

test('趋势图仅绘制折线，悬停仍展示具体指数和定位竖线', async (t) => {
  const f = fixture(t);
  assert.equal(f.view.activeChartPoint.value, null);
  assert.ok(!(await f.html()).includes('role="tooltip"'));
  f.view.onChartPointerMove(chartPointer(100));
  assert.equal(f.view.activeChartPoint.value.date, '2026-12-12');
  let html = await f.html();
  assert.ok(html.includes('role="tooltip"'));
  assert.ok(html.includes('音乐指数：27,184.75'));
  assert.ok(html.includes('class="chart-crosshair"'));
  assert.ok(!html.includes('<circle'));
  assert.ok(html.includes('aria-describedby="song-data-test-tooltip"'));
  f.view.onChartPointerMove(chartPointer(700, 200));
  assert.equal(f.view.activeChartPoint.value.date, '2026-12-18');
  html = await f.html();
  assert.ok(html.includes('音乐指数：25,454.05'));
  f.view.clearChartHover();
  assert.ok(!(await f.html()).includes('role="tooltip"'));
});

test('缩放后的 SVG 使用实际尺寸换算坐标，超出绘图区立即隐藏提示', async (t) => {
  const f = fixture(t);
  for (const bounds of [
    { left: 100, top: 50, width: 400, height: 140 },
    { left: 0, top: 0, width: 294, height: 240 },
    { left: 40, top: 120, width: 1000, height: 280 },
  ]) {
    f.view.onChartPointerMove(chartPointer(780, 240, bounds));
    assert.equal(f.view.activeChartPoint.value.date, '2026-12-18');
    for (const [x, y] of [
      [7, 100],
      [793, 100],
      [200, 19],
      [200, 241],
    ]) {
      f.view.onChartPointerMove(chartPointer(x, y, bounds));
      assert.equal(f.view.activeChartPoint.value, null);
    }
  }
});

test('切换窗口、歌曲、数据和标签页时清除旧悬停数据', async (t) => {
  const f = fixture(t);
  for (const change of [
    () => f.view.selectDays(90),
    () => {
      f.props.songId = '123';
    },
    () => {
      f.props.enabled = false;
    },
    () => {
      f.state.trend.value = [...f.state.trend.value];
    },
  ]) {
    f.view.activeChartDate.value = '2026-12-12';
    assert.ok(f.view.activeChartPoint.value);
    change();
    assert.equal(f.view.activeChartPoint.value, null);
  }
});

test('单点和零值可以悬停，空数据或隐藏尺寸不产生提示', async (t) => {
  const f = fixture(t);
  f.state.trend.value = [{ date: '2026-12-18', exponent: 0 }];
  f.view.onChartPointerMove(chartPointer(422));
  assert.equal(f.view.activeChartPoint.value.exponent, 0);
  assert.ok((await f.html()).includes('音乐指数：0'));
  assert.match(f.view.chartTooltipStyle.value.left, /^clamp\(/);
  assert.match(f.view.chartTooltipStyle.value.top, /- 88px/);
  f.view.onChartPointerMove(chartPointer(422, 100, { left: 0, top: 0, width: 0, height: 0 }));
  assert.equal(f.view.activeChartPoint.value, null);
  f.state.trend.value = [];
  f.view.onChartPointerMove(chartPointer(422));
  assert.equal(f.view.activeChartPoint.value, null);
});

test('单点趋势在未悬停时也绘制可见标记，零值与非零值都不遗漏', async (t) => {
  const f = fixture(t);
  for (const exponent of [0, 25454.05]) {
    f.state.trend.value = [{ date: '2026-12-18', exponent }];
    const point = f.view.chart.value.dots[0];
    assert.equal(f.view.activeChartPoint.value, null);
    assert.match(f.view.chart.value.line, /^M [\d.]+ [\d.]+$/);
    const html = await f.html();
    const marker = html.match(/<circle\b[^>]*class="chart-point"[^>]*>/)?.[0];
    assert.ok(marker, html);
    assert.ok(marker.includes(`cx="${point.x}"`));
    assert.ok(marker.includes(`cy="${point.y}"`));
    assert.ok(Number(marker.match(/\br="([\d.]+)"/)?.[1]) > 0);
    assert.ok(!html.includes('role="tooltip"'));
    assert.ok(html.includes('共1个数据点'));
    f.view.onChartFocus();
    assert.equal(f.view.activeChartPoint.value.exponent, exponent);
    assert.ok((await f.html()).includes('role="tooltip"'));
    f.view.clearChartHover();
  }
  const styles = descriptor.styles.map((style) => style.content).join('\n');
  assert.match(styles, /\.chart-point\s*\{[^}]*fill:\s*var\(--color-primary\)/);
  f.state.trend.value = [];
  assert.ok(!(await f.html()).includes('<circle'));
});

test('多点趋势保留真实日期折线路径，不额外绘制单点标记', async (t) => {
  const f = fixture(t);
  const points = f.view.chart.value.dots;
  const expected = points
    .map((point, index) => `${index ? 'L' : 'M'} ${point.x} ${point.y}`)
    .join(' ');
  assert.equal(f.view.chart.value.line, expected);
  const html = await f.html();
  assert.ok(html.includes(`d="${expected}"`));
  assert.ok(!html.includes('<circle'));
});

test('九十日趋势保留全部数据点、采样日期刻度并支持悬停', async (t) => {
  const f = fixture(t);
  f.view.selectDays(90);
  f.state.trend.value = Array.from({ length: 90 }, (_, index) => ({
    date: new Date(Date.UTC(2026, 8, 20 + index)).toISOString().slice(0, 10),
    exponent: index + 1,
  }));
  const point = f.view.chart.value.dots[44];
  f.view.onChartPointerMove(chartPointer(point.x));
  assert.equal(f.view.activeChartPoint.value.date, point.date);
  assert.equal(f.view.activeChartPoint.value.exponent, 45);
  assert.ok(f.view.chart.value.labels.length <= 7);
  const html = await f.html();
  assert.ok(html.includes('近90日歌曲指数趋势，共90个数据点'));
  assert.ok(html.includes('近90日'));
  assert.ok(html.includes('音乐指数：45'));
  assert.equal(f.view.chart.value.dots.length, 90);
  assert.ok(!html.includes('<circle'));
});

test('一年趋势请求三百六十六天，用户文案为近一年且只绘制折线', async (t) => {
  const f = fixture(t);
  f.view.selectDays(366);
  f.state.trend.value = Array.from({ length: 366 }, (_, index) => ({
    date: new Date(Date.UTC(2025, 11, 18 + index)).toISOString().slice(0, 10),
    exponent: index + 1,
  }));
  const point = f.view.chart.value.dots[200];
  f.view.onChartPointerMove(chartPointer(point.x));
  assert.equal(f.view.activeChartPoint.value.exponent, 201);
  assert.equal(f.view.chart.value.dots.length, 366);
  assert.ok(f.view.chart.value.labels.length <= 7);
  let html = await f.html();
  assert.ok(html.includes('近一年歌曲指数趋势，共366个数据点'));
  assert.ok(html.includes('音乐指数：201'));
  assert.ok(!html.includes('近366日'));
  assert.ok(!html.includes('<circle'));
  assert.ok(!html.includes('<linearGradient'));
  f.state.trend.value = [];
  html = await f.html();
  assert.ok(html.includes('暂无近一年指数数据'));
  assert.ok(!html.includes('近366日'));
});

test('折线图可通过键盘切换日期，提示自身不会遮挡鼠标命中', async (t) => {
  const f = fixture(t);
  f.view.onChartFocus();
  assert.equal(f.view.activeChartPoint.value.date, '2026-12-12');
  let prevented = 0;
  f.view.onChartKeyDown({
    key: 'ArrowRight',
    preventDefault() {
      prevented++;
    },
  });
  assert.equal(f.view.activeChartPoint.value.date, '2026-12-18');
  assert.equal(prevented, 1);
  assert.ok((await f.html()).includes('音乐指数：25,454.05'));
  for (const key of ['ArrowLeft', 'Home']) {
    f.view.onChartKeyDown({ key, preventDefault() {} });
    assert.equal(f.view.activeChartPoint.value.date, '2026-12-12');
  }
  f.view.onChartKeyDown({ key: 'End', preventDefault() {} });
  assert.equal(f.view.activeChartPoint.value.date, '2026-12-18');
  assert.match(descriptor.template.content, /@focus="onChartFocus"/);
  assert.match(descriptor.template.content, /@keydown="onChartKeyDown"/);
  assert.match(descriptor.template.content, /@pointerleave="clearChartHover"/);
  assert.match(descriptor.template.content, /@keydown\.esc="clearChartHover"/);
  const styles = descriptor.styles.map((style) => style.content).join('\n');
  assert.match(styles, /\.chart-tooltip\s*\{[^}]*pointer-events:\s*none/);
});

test('负指数差值展示下降，零值展示持平，缺失评论不显示伪造零值', async (t) => {
  const f = fixture(t, { commentCount: null });
  f.state.base.value.exponentDiff = -10;
  assert.ok((await f.html()).includes('较前一天下降 10'));
  f.state.base.value.exponentDiff = 0;
  assert.ok((await f.html()).includes('较前一天持平'));
  assert.ok(!(await f.html()).includes('61,488'));
});

test('有效空数据与区块错误分开显示，其他成功数据不被隐藏', async (t) => {
  const f = fixture(t);
  f.state.errorBase.value = true;
  f.state.trend.value = [];
  f.state.ranks.value = [];
  let html = await f.html();
  assert.ok(html.includes('基础数据更新失败，已保留上次数据'));
  assert.ok(html.includes('5574.7 万'));
  assert.ok(html.includes('暂无近30日指数数据'));
  assert.ok(html.includes('暂无榜单数据'));
  f.state.errorTrend.value = true;
  f.state.errorRanks.value = true;
  html = await f.html();
  assert.ok(html.includes('重试指数趋势'));
  assert.ok(html.includes('重试榜单数据'));
});

test('榜单使用多列瀑布流自然堆叠，完整卡片不跨列拆分', async (t) => {
  const f = fixture(t);
  const styles = descriptor.styles.map((style) => style.content).join('\n');
  const masonry = styles.match(/\.rank-masonry\s*\{([^}]+)\}/)?.[1];
  const card = styles.match(/\.rank-masonry\s*>\s*\.rank-card\s*\{([^}]+)\}/)?.[1];
  assert.ok(masonry);
  assert.match(masonry, /column-width:\s*300px/);
  assert.match(masonry, /column-gap:\s*16px/);
  assert.ok(!/display:\s*grid|grid-template-columns/.test(masonry));
  assert.ok(card);
  assert.match(card, /break-inside:\s*avoid/);
  assert.match(card, /margin-bottom:\s*16px/);
  const html = await f.html();
  assert.ok(html.includes('class="rank-masonry"'));
  assert.ok(html.includes('<details'));
  assert.ok(html.includes('酷狗TOP500'));
  f.view.toggleHistory('8888');
  assert.ok((await f.html()).includes('2026-12-16'));
});

test('无歌曲身份显示不可用提示，不渲染空统计与图表', async (t) => {
  const f = fixture(t, { songId: '' });
  const html = await f.html();
  assert.ok(html.includes('歌曲数据暂不可用'));
  assert.ok(!html.includes('累计听众'));
  assert.ok(!html.includes('<svg'));
});

test('切换时间范围更新图表说明，切换歌曲清空榜单展开状态', async (t) => {
  const f = fixture(t);
  f.view.selectDays(90);
  assert.ok((await f.html()).includes('近90日歌曲指数趋势'));
  f.view.toggleHistory('8888');
  f.props.songId = '123';
  await vue.nextTick();
  assert.deepEqual(f.view.expandedHistory.value, {});
});
