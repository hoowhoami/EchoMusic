// 手动运行：node tests/history-share-electron-smoke.mjs
// 真实组件、样式、导出函数和 Electron 截图；仅主题仓库与剪贴板桥接使用替身。
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { parse, compileScript, compileStyleAsync } from 'vue/compiler-sfc';
import { compile as compileTailwind } from 'tailwindcss';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererRoot = path.join(root, 'src/renderer');
const historyPath = path.join(rendererRoot, 'views/History.vue');
const historySource = await readFile(historyPath, 'utf8');
const history = parse(historySource, { filename: historyPath }).descriptor;
const scopeId = (filename) =>
  `data-v-${createHash('sha256').update(path.relative(root, filename)).digest('hex').slice(0, 8)}`;
const historyScope = scopeId(historyPath);

const styles = new Map();
const candidates = new Set();
const collectCandidates = (source) => {
  for (const token of source.match(/[^\s<>"'`]+/g) || []) candidates.add(token);
};
async function collectStyles(descriptor, filename) {
  const css = [];
  for (const block of descriptor.styles) {
    assert.ok(!block.lang && !block.module, `尚未支持的样式类型：${filename}`);
    // 当前统计依赖使用普通 CSS；不能把未编译的工具类指令静默交给浏览器。
    assert.doesNotMatch(block.content, /@apply\b/, `需要补充工具类展开：${filename}`);
    const result = await compileStyleAsync({
      source: block.content.replace(/@reference\s+[^;]+;/g, ''),
      filename,
      id: scopeId(filename),
      scoped: Boolean(block.scoped),
    });
    assert.deepEqual(result.errors, [], `样式编译失败：${filename}`);
    css.push(result.code);
  }
  styles.set(filename, css.join('\n'));
}
await collectStyles(history, historyPath);

const vuePlugin = {
  name: 'history-smoke-sfc',
  setup(builder) {
    builder.onResolve({ filter: /^@\/stores\/theme$/ }, () => ({
      path: 'theme',
      namespace: 'smoke',
    }));
    builder.onLoad({ filter: /.*/, namespace: 'smoke' }, () => ({
      contents: `import { reactive } from 'vue';
        export const theme = reactive({ isDark: false, accentColor: '#00cc65', accentColorRgb: '0, 204, 101' });
        export const useThemeStore = () => theme;`,
      loader: 'js',
      resolveDir: rendererRoot,
    }));
    builder.onResolve({ filter: /^@\// }, (args) =>
      builder.resolve(path.join(rendererRoot, args.path.slice(2)), {
        resolveDir: rendererRoot,
        kind: args.kind,
      }),
    );
    builder.onLoad({ filter: /\.vue$/ }, async ({ path: filename }) => {
      const source = await readFile(filename, 'utf8');
      collectCandidates(source);
      const { descriptor, errors } = parse(source, { filename });
      assert.deepEqual(errors, []);
      const id = scopeId(filename);
      const compiled = compileScript(descriptor, {
        id,
        genDefaultAs: '__sfc__',
        inlineTemplate: true,
        templateOptions: { scoped: descriptor.styles.some((style) => style.scoped) },
      });
      await collectStyles(descriptor, filename);
      return {
        contents: `${compiled.content}\n__sfc__.__scopeId = ${JSON.stringify(id)}; export default __sfc__;`,
        loader: 'ts',
        resolveDir: path.dirname(filename),
      };
    });
    builder.onLoad({ filter: /\.css$/ }, async ({ path: filename }) => {
      styles.set(filename, await readFile(filename, 'utf8'));
      return { contents: '', loader: 'js' };
    });
  },
};

// 浏览器断言与观测保留实际 DOM；故障只在明确指定的补充分支中注入。
async function browserTests(deps) {
  const {
    createApp,
    h,
    ref,
    nextTick,
    Icon,
    Stats,
    theme,
    bindCapture,
    rasterize,
    prepare,
    waitImages,
    historyScope,
  } = deps;
  const check = (value, message) => {
    if (!value) throw new Error(message);
  };
  const warnings = [];
  const state = {
    calls: [],
    notices: [],
    scenario: {},
    result: null,
    metadata: null,
    xml: '',
    fetchCalls: [],
    rootWidth: 0,
  };
  const historyStatsRef = ref(null);
  const stats = {
    totalSongs: 500,
    totalPlays: 4533,
    totalPlaysLabel: '4,533',
    listenedMs: 950400000,
    dateRangeLabel: '2026.10.01 — 2026.11.04',
    calendarLabel: '最近 35 天',
    calendarSongs: 500,
    peakHourLabel: '20:00',
    replayPercent: 37,
    datedSongs: 500,
    latestPlayedLabel: '11月4日 20:45',
    statCards: [
      { label: '累计播放', value: '4,533', unit: '次', caption: '500 首歌曲' },
      { label: '已记录时长', value: '11', unit: '天', caption: '实际收听' },
      { label: '活跃天数', value: '15', unit: '天', caption: '最近 35 天' },
      { label: '复听占比', value: '37', unit: '%', caption: '重复播放' },
    ],
    calendarDays: Array.from({ length: 35 }, (_, i) => ({
      date: `2026-10-${i + 1}`,
      day: (i % 31) + 1,
      count: i % 5,
      ratio: (i % 5) / 4,
      today: i === 30,
      future: i > 30,
    })),
    hourlyFootprint: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      count: hour % 7,
      ratio: (hour % 7) / 6,
    })),
    topArtists: Array.from({ length: 6 }, (_, i) => ({
      name: `测试歌手 ${i + 1}`,
      songs: 12 - i,
      plays: 374 - i * 40,
      ratio: 1 - i / 6,
    })),
    topSongs: Array.from({ length: 6 }, (_, i) => ({
      key: String(i),
      id: String(i + 1),
      title: `测试歌曲 ${i + 1}`,
      artist: `测试歌手 ${i + 1}`,
      plays: 269 - i * 20,
      lastPlayedLabel: '11月4日 20:45',
      cover: `/cover.svg?song=${i}`,
    })),
    topAlbum: { name: '测试专辑', plays: 269, songs: 12, cover: '/cover.svg?album' },
  };
  const app = createApp({
    __scopeId: historyScope,
    render: () => h(Stats, { ref: historyStatsRef, stats, animate: true, interactive: true }),
  });
  app.component('Icon', Icon);
  app.config.warnHandler = (message) => warnings.push(message);
  app.mount('#app');
  const paint = async () => {
    await nextTick();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  };

  const inspect = (stage) => {
    const root = stage.querySelector('.stats-content');
    check(root, '没有挂载真实统计根节点');
    check(root.hasAttribute(historyScope), '缺少 History 父级作用域，分享样式不会生效');
    const expectedStageWidth = Math.round(state.rootWidth) + 32;
    check(
      Math.abs(stage.offsetWidth - expectedStageWidth) <= 1,
      `导出舞台宽度 ${stage.offsetWidth} 与真实统计宽度 ${state.rootWidth} 不匹配`,
    );
    check(
      Math.abs(root.getBoundingClientRect().width - state.rootWidth) <= 1,
      '克隆节点宽度未还原真实容器宽度',
    );
    check(
      root.querySelector('.portrait-grid')?.classList.contains('narrow') === state.rootWidth < 760,
      '概览并排断点与真实容器宽度不一致',
    );
    const activity = root.querySelector('.stats-activity');
    check(
      activity?.classList.contains('stacked') === state.rootWidth < 700,
      '活动区并排断点与真实容器宽度不一致',
    );
    const rankings = root.querySelector('.stats-rankings');
    check(
      rankings?.classList.contains('stacked') === state.rootWidth < 700,
      '榜单区并排断点与真实容器宽度不一致',
    );
    const expectedMetricColumns = state.rootWidth >= 640 ? 4 : state.rootWidth >= 300 ? 2 : 1;
    check(
      root
        .querySelector('.metrics-grid')
        ?.style.gridTemplateColumns.startsWith(`repeat(${expectedMetricColumns}`),
      '指标卡列数与真实容器宽度不一致',
    );
    check(root.querySelectorAll('.calendar-day').length === 35, '热力图没有真实渲染');
    check(root.querySelectorAll('.hour-spoke').length === 24, '音乐时钟没有真实渲染');
    check(
      root.querySelectorAll('.artist-row').length === 6 &&
        root.querySelectorAll('.song-tile').length === 6,
      '榜单没有真实渲染',
    );
    check(getComputedStyle(root).display === 'flex', '统计组件 scoped CSS 未生效');
    check(
      getComputedStyle(root.querySelector('.calendar-grid')).gridTemplateColumns.split(' ')
        .length === 7,
      '日历样式未生效',
    );
    check(
      getComputedStyle(root.querySelector('.hero-play')).display === 'none',
      '父级 :deep 分享样式未生效',
    );
    check(
      getComputedStyle(root.querySelector('.stats-enter')).animationName === 'none',
      '克隆动画未停用',
    );
    check(
      getComputedStyle(root.querySelector('.hour-bar-fill')).animationName === 'none',
      '时钟克隆动画未停用',
    );
    const numbers = [...root.querySelectorAll('.rolling-number')].map((node) => node.textContent);
    check(
      JSON.stringify(numbers) ===
        JSON.stringify(['4,533 次播放', '4,533 次', '11 天', '15 天', '37 %']),
      '滚动数字没有替换为最终值：' + numbers.join('|'),
    );
    check(
      !root.querySelector('.rolling-number .sr-only, .rolling-number number-flow-vue'),
      '数字克隆仍依赖无障碍隐藏节点或影子树',
    );
    for (const image of root.querySelectorAll('img')) {
      check(
        image.loading === 'eager' && image.complete && image.naturalWidth > 0,
        '离屏图片未 eager 加载',
      );
      check(getComputedStyle(image).opacity === '1', '封面仍被透明样式隐藏');
    }
    const bounds = stage.getBoundingClientRect();
    const boxes = {};
    for (const selector of [
      '.head-title',
      '.metric-value',
      '.calendar-grid',
      '.clock-dial',
      '.artist-name',
      '.song-gallery',
      '.hero-cover img',
      '.resource-background',
    ]) {
      const element = stage.querySelector(selector);
      const rect = element.getBoundingClientRect();
      check(rect.width > 0 && rect.height > 0, `内容未布局：${selector}`);
      boxes[selector] = {
        x: rect.x - bounds.x,
        y: rect.y - bounds.y,
        width: rect.width,
        height: rect.height,
      };
    }
    return {
      width: stage.offsetWidth,
      height: stage.offsetHeight,
      boxes,
      numbers,
      dark: theme.isDark,
    };
  };
  const rasterizeStatsStage = async (stage) => {
    state.calls.push('rasterize');
    check(
      stage.style.left === '-100000px' && stage.style.top === '0px',
      '主导出不应移动到可视窗口',
    );
    check(
      stage.style.visibility === 'visible' && getComputedStyle(stage).boxSizing === 'border-box',
      '离屏布局状态错误',
    );
    state.metadata = inspect(stage);
    const serialize = XMLSerializer.prototype.serializeToString;
    const toDataURL = HTMLCanvasElement.prototype.toDataURL;
    XMLSerializer.prototype.serializeToString = function (node) {
      const xml = serialize.call(this, node);
      if (node.classList?.contains('history-share-capture-stage')) state.xml = xml;
      return xml;
    };
    if (state.scenario.canvasFailure) {
      HTMLCanvasElement.prototype.toDataURL = function (...args) {
        if (this.height > 1000) throw new Error('注入画布导出失败');
        return toDataURL.apply(this, args);
      };
    }
    try {
      state.result = await rasterize(stage);
      check(state.xml.includes('data:image/'), '未观察到内联资源');
      check(!/url\([^)]*(?:http:|\/background\.svg)/.test(state.xml), 'CSS 背景仍依赖外部资源');
      const parsed = new DOMParser().parseFromString(state.xml, 'application/xhtml+xml');
      check(
        [...parsed.querySelectorAll('img')].every((img) => img.src.startsWith('data:image/')),
        '封面未全部内联',
      );
      const metric = parsed.querySelector('.metric-value');
      check(
        metric.style.fontSize === getComputedStyle(stage.querySelector('.metric-value')).fontSize,
        '数字字号未固化',
      );
      check(
        metric.style.color === getComputedStyle(stage.querySelector('.metric-value')).color &&
          !metric.style.color.includes('var('),
        '主题文字颜色未固化',
      );
      return state.result;
    } finally {
      XMLSerializer.prototype.serializeToString = serialize;
      HTMLCanvasElement.prototype.toDataURL = toDataURL;
    }
  };
  const capture = bindCapture({
    historyStatsRef,
    themeStore: theme,
    rasterizeStatsStage: async (stage) => {
      try {
        return await rasterizeStatsStage(stage);
      } catch (error) {
        state.error = error.stack || String(error);
        throw error;
      }
    },
    toastStore: Object.fromEntries(
      ['unavailable', 'actionCompleted', 'actionFailed'].map((name) => [
        name,
        () => state.notices.push(name),
      ]),
    ),
  });
  const { sharingStats } = capture;
  const baseFetch = window.fetch.bind(window);
  const configure = async (dark, scenario = {}) => {
    state.calls = [];
    state.notices = [];
    state.result = null;
    state.metadata = null;
    state.xml = '';
    state.error = '';
    state.fetchCalls = [];
    state.scenario = scenario;
    // 记录分享导出期间的资源请求，用于断言非白名单协议不会发起 fetch。
    window.fetch = (...args) => {
      state.fetchCalls.push(String(args[0]));
      return baseFetch(...args);
    };
    theme.isDark = dark;
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.style.setProperty(
      '--surface-main-base',
      dark ? 'rgba(35,35,40,.65)' : 'rgba(250,250,250,.65)',
    );
    await paint();
    await paint();
    const realRoot = historyStatsRef.value.$el;
    check(realRoot.querySelector('img[loading="lazy"]'), '真实 Cover 的 lazy 属性没有保留');
    check(
      realRoot.querySelector('.rolling-number .sr-only')?.textContent === '4,533 次播放',
      '真实数字组件未挂载',
    );
    check(
      realRoot.querySelector('.rolling-number [aria-hidden]')?.querySelector('*')?.shadowRoot ||
        [...realRoot.querySelectorAll('.rolling-number *')].some((node) => node.shadowRoot),
      '没有渲染真实数字影子树',
    );
    realRoot.querySelector('.resource-background')?.remove();
    const background = document.createElement('div');
    background.className = 'resource-background';
    background.style.cssText =
      'width:96px;height:32px;flex:none;background-image:url("/background.svg");background-size:100% 100%';
    realRoot.append(background);
    if (scenario.resourceFailure) background.style.backgroundImage = 'url("/invalid-image")';
    if (scenario.disallowedResource)
      background.style.backgroundImage = 'url("file:///C:/share-secret.png")';
    state.rootWidth = realRoot.getBoundingClientRect().width;
    const share = {};
    if (!scenario.noCopy)
      share.copyImageToClipboard = async (dataUrl) => {
        state.calls.push('copy');
        check(dataUrl.startsWith('data:image/png;base64,'), '桥接收到的不是 PNG');
        if (scenario.copyThrows) throw new Error('注入图片桥接异常');
        return !scenario.copyFalse;
      };
    if (!scenario.noCapture)
      share.captureRectToClipboard = async (rect) => {
        state.calls.push('capture');
        if (scenario.captureThrows) throw new Error('注入截图桥接异常');
        await window.smokeCapture(rect);
        return !scenario.captureFalse;
      };
    window.electron = { share };
    check(warnings.length === 0, 'Vue 组件警告：' + warnings.join('\n'));
  };
  window.smoke = {
    configure,
    serialized: () => state.xml,
    async share(twice = false) {
      const promise = capture.handleShareStats();
      if (twice) await capture.handleShareStats();
      await promise;
      check(
        document.querySelectorAll('.history-share-capture-stage').length === 0,
        'handleShareStats 没有清理 stage',
      );
      check(!sharingStats.value, '分享忙碌状态未复位');
      return {
        calls: state.calls,
        notices: state.notices,
        result: state.result,
        metadata: state.metadata,
        error: state.error,
        fetchCalls: state.fetchCalls,
        rootWidth: state.rootWidth,
        xml: state.xml,
      };
    },
    async missingRoot() {
      const saved = historyStatsRef.value;
      historyStatsRef.value = null;
      try {
        return await this.share();
      } finally {
        historyStatsRef.value = saved;
      }
    },
    async fixtures() {
      // 此小型夹具仅补充倍率上限、延迟加载及零尺寸失败，不替代真实统计组件。
      const stage = document.createElement('div');
      stage.style.cssText =
        'position:fixed;left:-100000px;top:0;width:400px;height:800px;background:#fff;color:#111;box-sizing:border-box';
      stage.innerHTML =
        '<span class="rolling-number"><span class="sr-only">9,876 天 23 小时</span><span aria-hidden="true">0</span></span><div class="cover-container" style="width:64px;height:64px"><div>加载中</div><img loading="lazy" style="width:64px;height:64px;opacity:0" src="/slow-cover.svg"></div><div style="width:96px;height:32px;background-image:url(/background.svg)"></div>';
      document.body.append(stage);
      try {
        check(!stage.querySelector('img').complete, '延迟图片夹具未保持未加载状态');
        prepare(stage);
        await waitImages(stage);
        check(
          stage.querySelector('.rolling-number').textContent === '9,876 天 23 小时',
          '复合数字最终文本错误',
        );
        check(
          stage.querySelector('img').naturalWidth === 32 &&
            stage.querySelector('img').style.opacity === '1',
          '延迟图片未完成',
        );
        check(
          stage.querySelector('.cover-container > div').style.display === 'none',
          '加载占位层未隐藏',
        );
        const target = await rasterize(stage);
        check(target.height === 2048 && target.width === 1024, '2048 目标倍率错误');
        // 模拟等待已超时但网络补取成功，验证透明加载态不会被固化到 PNG。
        const pendingImage = stage.querySelector('img');
        pendingImage.style.opacity = '0';
        stage.querySelector('.cover-container > div').style.display = 'block';
        Object.defineProperty(pendingImage, 'complete', { value: false, configurable: true });
        const recovered = await rasterize(stage);
        delete pendingImage.complete;
        pendingImage.style.opacity = '1';
        stage.querySelector('.cover-container > div').style.display = 'none';
        stage.style.height = '100px';
        const capped = await rasterize(stage);
        check(capped.height === 300 && capped.width === 1200, '三倍倍率上限错误');
        stage.style.width = '0px';
        let rejected = false;
        try {
          await rasterize(stage);
        } catch {
          rejected = true;
        }
        check(rejected, '零尺寸导出应拒绝');
        const broken = document.createElement('img');
        broken.src = '/missing-image';
        stage.append(broken);
        await waitImages(stage);
        check(broken.complete && !broken.naturalWidth, '损坏图片等待未结束');
        return { target, capped, recovered };
      } finally {
        stage.remove();
      }
    },
  };
  await paint();
  return true;
}

const rendererEntry = `
import { createApp, h, ref, nextTick } from 'vue';
import { Icon } from '@iconify/vue';
import Stats from '@/components/history/stats/HistoryStatsContent.vue';
import { theme } from '@/stores/theme';
import { prepareStatsClone, waitForStatsImages, rasterizeStatsStage as realRasterize } from '@/utils/historyStatsShare';
import { createHistoryStatsShare } from '@/composables/useHistoryStatsShare';
function bindCapture({ historyStatsRef, themeStore, rasterizeStatsStage, toastStore }) {
  return createHistoryStatsShare({
    historyStatsRef,
    themeStore,
    rasterizeStatsStage,
    toastStore,
    getSharerName: () => '测试用户',
    formatTimestamp: () => '2026-11-04 20:45',
    prepareStatsClone,
    waitForStatsImages,
  });
}
window.smokeReady = (${browserTests.toString()})({ createApp, h, ref, nextTick, Icon, Stats, theme, bindCapture,
  rasterize: realRasterize, prepare: prepareStatsClone, waitImages: waitForStatsImages,
  historyScope: ${JSON.stringify(historyScope)} });
`;
const bundle = await build({
  absWorkingDir: root,
  stdin: { contents: rendererEntry, resolveDir: rendererRoot, loader: 'ts' },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  plugins: [vuePlugin],
  define: {
    'process.env.NODE_ENV': '"development"',
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
  },
});
// 使用已在 devDependencies 声明的 tailwindcss compile API，避免额外依赖 @tailwindcss/node。
// tailwindcss 的 compile 不内置文件加载，需要按 base 解析 @import 并读取样式表。
const tailwind = await compileTailwind(
  await readFile(path.join(rendererRoot, 'style.css'), 'utf8'),
  {
    base: rendererRoot,
    loadStylesheet: async (id, base) => {
      const file =
        id === 'tailwindcss' || id === 'tailwindcss/index.css'
          ? require.resolve('tailwindcss/index.css')
          : path.resolve(base || rendererRoot, id);
      return { path: file, base: path.dirname(file), content: await readFile(file, 'utf8') };
    },
  },
);
const css = tailwind.build([...candidates]) + '\n' + [...styles.values()].join('\n');
const html =
  '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"></head><body><div id="app" style="padding:24px"></div><script src="/bundle.js"></script></body></html>';
const coverSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><path fill="#e62938" d="M0 0h16v32H0z"/><path fill="#246ee9" d="M16 0h16v32H16z"/></svg>';
const backgroundSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><path fill="#19dc6b" d="M0 0h16v32H0z"/><path fill="#e81acb" d="M16 0h16v32H16z"/></svg>';
const requests = new Map();
const server = createServer((request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  requests.set(pathname, (requests.get(pathname) || 0) + 1);
  response.setHeader('Cache-Control', 'no-store');
  const send = (type, body) => {
    response.setHeader('Content-Type', type);
    response.end(body);
  };
  if (pathname === '/') return send('text/html; charset=utf-8', html);
  if (pathname === '/bundle.js')
    return send('text/javascript; charset=utf-8', bundle.outputFiles[0].contents);
  if (pathname === '/style.css') return send('text/css; charset=utf-8', css);
  if (pathname === '/cover.svg') return send('image/svg+xml', coverSvg);
  if (pathname === '/background.svg') return send('image/svg+xml', backgroundSvg);
  if (pathname === '/slow-cover.svg') return setTimeout(() => send('image/svg+xml', coverSvg), 150);
  if (pathname === '/invalid-image') return send('text/plain', '故意返回非图片资源');
  response.statusCode = 404;
  send('text/plain', '不存在的测试资源');
});

// 此函数在独立 Electron 主进程内执行；从未导入或调用系统剪贴板 API。
async function electronTests(config) {
  const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  app.setPath('userData', path.join(config.directory, 'profile'));
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  let win;
  try {
    await app.whenReady();
    win = new BrowserWindow({
      show: false,
      useContentSize: true,
      width: 1440,
      height: 1000,
      webPreferences: {
        preload: config.preload,
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const execute = (code) => win.webContents.executeJavaScript(code, true);
    const unexpectedRequests = [];
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      const allowed =
        details.url.startsWith(config.origin + '/') ||
        details.url.startsWith('data:') ||
        details.url.startsWith('devtools:');
      if (!allowed) unexpectedRequests.push(details.url);
      callback({ cancel: !allowed });
    });
    let testName = '';
    let captures = 0;
    let captureErrors = [];
    const png = (dataUrl, name) => {
      assert.match(dataUrl, /^data:image\/png;base64,/);
      const image = nativeImage.createFromDataURL(dataUrl);
      assert.ok(!image.isEmpty(), `${name} PNG 为空`);
      fs.writeFileSync(path.join(config.artifacts, name + '.png'), image.toPNG());
      const data = image.toBitmap();
      const size = image.getSize();
      assert.equal(data.length, size.width * size.height * 4);
      let transparent = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) transparent++;
      assert.equal(
        transparent,
        0,
        `${name} 非不透明像素 ${transparent}/${size.width * size.height}`,
      );
      assert.ok(image.toPNG().length > 1000, `${name} PNG 没有足够内容`);
      return { image, data, ...size };
    };
    const region = (image, box, scale, name) => {
      const colors = new Set();
      let colored = 0;
      let pixels = 0;
      const x0 = Math.max(0, Math.ceil(box.x * scale));
      const y0 = Math.max(0, Math.ceil(box.y * scale));
      const x1 = Math.min(image.width, Math.floor((box.x + box.width) * scale));
      const y1 = Math.min(image.height, Math.floor((box.y + box.height) * scale));
      assert.ok(x1 > x0 && y1 > y0, `${name} 区域超出 PNG`);
      for (let y = y0; y < y1; y += 2)
        for (let x = x0; x < x1; x += 2) {
          const i = (y * image.width + x) * 4;
          const [b, g, r] = image.data.subarray(i, i + 3);
          colors.add(`${r >> 4},${g >> 4},${b >> 4}`);
          if (Math.max(r, g, b) - Math.min(r, g, b) > 70) colored++;
          pixels++;
        }
      assert.ok(colors.size >= 8, `${name} 缺少可见图文，仅有 ${colors.size} 种颜色`);
      return colored / pixels;
    };
    ipcMain.handle('history-smoke-capture', async (_event, rect) => {
      captures++;
      try {
        const [width, height] = win.getContentSize();
        assert.ok(
          rect.x >= 16 && rect.y >= 16 && rect.width > 20 && rect.height > 20,
          '兜底截图矩形无效',
        );
        assert.ok(
          rect.x + rect.width <= width - 15 && rect.y + rect.height <= height - 15,
          '兜底截图超出视口',
        );
        const take = async (background) => {
          await execute(
            `document.body.style.background=${JSON.stringify(background)}; new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`,
          );
          return win.webContents.capturePage(rect);
        };
        const first = await take('#ff00ff');
        const second = await take('#00ff00');
        assert.ok(first.toBitmap().equals(second.toBitmap()), '原页面背景透入兜底截图');
        const image = png(second.toDataURL(), testName + '-fallback');
        region(image, { x: 0, y: 0, width: image.width, height: image.height }, 1, '兜底统计内容');
        return true;
      } catch (error) {
        captureErrors.push(error.message);
        throw error;
      }
    });
    await win.loadURL(config.origin + '/');
    await execute('window.smokeReady');
    const configure = async (name, dark, width, height, scenario = {}) => {
      testName = name;
      captures = 0;
      captureErrors = [];
      win.setContentSize(width, height);
      await execute(`window.smoke.configure(${dark},${JSON.stringify(scenario)})`);
    };
    const failures = [];
    const runCase = async (name, test) => {
      try {
        await test();
      } catch (error) {
        failures.push(error);
        console.error(`FAIL ${name}: ${error.message}`);
        const xml = await execute('window.smoke.serialized()');
        fs.writeFileSync(path.join(config.artifacts, name + '-failed-stage.xml'), xml);
      }
    };
    let targetCount = 0;
    const themePixels = new Map();
    for (const [size, width, height] of [
      ['small', 640, 480],
      ['large', 1440, 1000],
    ]) {
      for (const dark of [false, true]) {
        const name = `${size}-${dark ? 'dark' : 'light'}`;
        await runCase(name, async () => {
          await configure(name, dark, width, height);
          const observation = await execute('window.smoke.share(true)');
          assert.deepEqual(
            observation.calls,
            ['rasterize', 'copy'],
            '成功路径不应截图；并发点击不应重复导出：' + observation.error,
          );
          assert.deepEqual(observation.notices, ['actionCompleted']);
          assert.equal(captures, 0);
          const { result, metadata } = observation;
          const image = png(result.dataUrl, name);
          assert.equal(image.width, result.width);
          assert.equal(image.height, result.height);
          const ratio = Math.min(3, Math.max(1, 2048 / metadata.height));
          assert.equal(image.height, Math.round(metadata.height * ratio));
          assert.equal(image.width, Math.round(metadata.width * ratio));
          if (Math.abs(image.height - 2048) <= 1) targetCount++;
          assert.ok(image.height > height, '主导出不应受小窗口截图分辨率限制');
          const scale = image.width / metadata.width;
          for (const [selector, box] of Object.entries(metadata.boxes)) {
            if (selector === '.hero-cover img' || selector === '.resource-background') continue;
            region(image, box, scale, `${name} ${selector}`);
          }
          // 资源使用不同于主题的确定颜色，像素抽样可以发现仅有布局但封面未画出的情况。
          for (const [selector, expected] of [
            ['.hero-cover img', [230, 41, 56]],
            ['.resource-background', [25, 220, 107]],
          ]) {
            const box = metadata.boxes[selector];
            const x = Math.floor((box.x + box.width * 0.25) * scale);
            const y = Math.floor((box.y + box.height * 0.5) * scale);
            const i = (y * image.width + x) * 4;
            const actual = [image.data[i + 2], image.data[i + 1], image.data[i]];
            assert.ok(
              actual.every((value, index) => Math.abs(value - expected[index]) <= 3),
              `${selector} 未画出内联资源：${actual}`,
            );
          }
          themePixels.set(name, image.data[0]);
          console.log(
            `PASS ${name} 真实组件 PNG ${image.width}x${image.height}，数字、热力图、时钟、榜单及内联资源`,
          );
        });
      }
      if (themePixels.has(`${size}-light`) && themePixels.has(`${size}-dark`)) {
        await runCase(size + '-theme', async () => {
          assert.ok(
            themePixels.get(`${size}-light`) - themePixels.get(`${size}-dark`) > 100,
            '深浅主题没有体现在导出像素中',
          );
        });
      }
    }
    if (!failures.length) assert.ok(targetCount >= 2, '真实统计未覆盖 2048 目标高度');

    const branches = [
      ['copy-false', { copyFalse: true }, ['rasterize', 'copy', 'capture'], 'actionCompleted', 1],
      ['copy-throws', { copyThrows: true }, ['rasterize', 'copy', 'capture'], 'actionCompleted', 1],
      [
        'resource-failure',
        { resourceFailure: true },
        ['rasterize', 'capture'],
        'actionCompleted',
        1,
      ],
      [
        'canvas-failure',
        { canvasFailure: true, captureFalse: true },
        ['rasterize', 'capture'],
        'actionFailed',
        1,
      ],
      [
        'capture-false',
        { copyFalse: true, captureFalse: true },
        ['rasterize', 'copy', 'capture'],
        'actionFailed',
        1,
      ],
      [
        'capture-throws',
        { copyFalse: true, captureThrows: true },
        ['rasterize', 'copy', 'capture'],
        'actionFailed',
        0,
      ],
      ['copy-only', { noCapture: true }, ['rasterize', 'copy'], 'actionCompleted', 0],
      [
        'disallowed-resource',
        { disallowedResource: true, noCapture: true },
        ['rasterize', 'copy'],
        'actionCompleted',
        0,
      ],
      ['capture-only', { noCopy: true }, ['capture'], 'actionCompleted', 1],
      [
        'no-fallback',
        { copyFalse: true, noCapture: true },
        ['rasterize', 'copy'],
        'actionFailed',
        0,
      ],
      ['unavailable', { noCopy: true, noCapture: true }, [], 'unavailable', 0],
    ];
    for (const [i, [name, scenario, calls, notice, expectedCaptures]] of branches.entries()) {
      await runCase(name, async () => {
        await configure(name, i % 2 === 1, i % 2 ? 1440 : 640, i % 2 ? 1000 : 480, scenario);
        const observation = await execute('window.smoke.share()');
        assert.deepEqual(captureErrors, [], `${name} 的截图断言被业务异常处理吞掉`);
        assert.deepEqual(observation.calls, calls, name);
        assert.deepEqual(observation.notices, [notice], name);
        assert.equal(captures, expectedCaptures, name);
        if (scenario.disallowedResource) {
          assert.ok(
            observation.fetchCalls.every((url) => !url.startsWith('file:')),
            `${name} 不应请求非白名单协议：${observation.fetchCalls.join(',')}`,
          );
          assert.ok(
            !observation.xml.includes('file:'),
            `${name} 导出 XML 不应残留非白名单协议地址`,
          );
        }
        console.log(`PASS ${name} 桥接分支、通知及 stage 清理`);
      });
    }
    await runCase('missing-root', async () => {
      await configure('missing-root', false, 1440, 1000);
      const missing = await execute('window.smoke.missingRoot()');
      assert.deepEqual(missing.calls, []);
      assert.deepEqual(missing.notices, ['actionFailed']);
      console.log('PASS missing-root 空组件引用及忙碌状态清理');
    });
    await runCase('fixtures', async () => {
      const fixtures = await execute('window.smoke.fixtures()');
      const target = png(fixtures.target.dataUrl, 'fixture-target-2048');
      const recovered = png(fixtures.recovered.dataUrl, 'fixture-recovered-cover');
      // PNG 与内联 SVG 的缩放边缘插值略有不同，只比较两块封面颜色的可见面积。
      // 不让断言库格式化整个像素缓冲区，否则失败报告本身可能耗尽内存。
      const countColor = (data, rgb) => {
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (rgb.every((value, index) => Math.abs(data[i + 2 - index] - value) <= 3)) count++;
        }
        return count;
      };
      for (const color of [
        [230, 41, 56],
        [36, 110, 233],
      ]) {
        const expected = countColor(target.data, color);
        const actual = countColor(recovered.data, color);
        assert.ok(expected > 1000, '正常封面夹具必须包含足量彩色像素');
        assert.ok(
          Math.abs(actual - expected) / expected < 0.03,
          `补取封面颜色 ${color} 的可见面积错误：${actual}/${expected}`,
        );
      }
      png(fixtures.capped.dataUrl, 'fixture-ratio-cap');
      console.log(
        'PASS 补充夹具：2048 目标、三倍上限、复合数字、离屏延迟图片、封面补取、损坏图片、零尺寸拒绝',
      );
    });
    assert.deepEqual(unexpectedRequests, [], '测试不应访问外部网络');
    if (failures.length)
      throw new AggregateError(
        failures,
        `${failures.length} 项冒烟失败，产物位于 ${config.artifacts}`,
      );
    console.log('PASS 全部完成；系统剪贴板未调用。PNG：' + config.artifacts);
    win.destroy();
    app.quit();
  } catch (error) {
    console.error(error);
    if (win && !win.isDestroyed()) {
      try {
        const xml = await win.webContents.executeJavaScript('window.smoke?.serialized() || ""');
        fs.writeFileSync(path.join(config.artifacts, 'failed-stage.xml'), xml);
      } catch {
        /* 页面失效时不掩盖最初的断言错误。 */
      }
      win.destroy();
    }
    app.exit(1);
  }
}

const directory = await mkdtemp(path.join(tmpdir(), 'echo-history-smoke-'));
const artifacts = path.join(tmpdir(), 'echo-history-share-smoke');
try {
  await mkdir(artifacts, { recursive: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const preload = path.join(directory, 'preload.cjs');
  const entry = path.join(directory, 'electron.cjs');
  await writeFile(
    preload,
    `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('smokeCapture', rect => ipcRenderer.invoke('history-smoke-capture', rect));`,
  );
  await writeFile(
    entry,
    `(${electronTests.toString()})(${JSON.stringify({ directory, artifacts, origin, preload })});`,
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn(require('electron'), [entry], { env, stdio: 'inherit', cwd: directory });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 180000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('Electron 冒烟超过 180 秒'));
      else resolve(code ?? 1);
    });
  });
  if (process.exitCode === 0) {
    for (const url of [
      '/cover.svg',
      '/background.svg',
      '/slow-cover.svg',
      '/invalid-image',
      '/missing-image',
    ]) {
      assert.ok(requests.get(url) > 0, `未覆盖本地资源请求：${url}`);
    }
    console.log('PASS 本地 HTTP 资源请求覆盖完整');
  }
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
