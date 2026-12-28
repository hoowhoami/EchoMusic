import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { compileScript, parse } from 'vue/compiler-sfc';

const { descriptor } = parse(
  readFileSync(
    new URL('../src/renderer/views/wallpaper/WallpaperPage.vue', import.meta.url),
    'utf8',
  ),
);
const code = transformSync(compileScript(descriptor, { id: 'wallpaper-lyrics-contract' }).content, {
  loader: 'ts',
  format: 'cjs',
}).code;
const MODE_EVENT = 'echomusic:wallpaper-mode';
const LYRICS_EVENT = 'echomusic:wallpaper-lyrics';

// 用虚拟时钟逐个执行到期任务，每次都刷新 Vue 监听，避免真实等待和计时抖动。
function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimeout(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const end = now + ms;
      await vue.nextTick();
      while (true) {
        const next = [...timers]
          .filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        const [id, timer] = next;
        timers.delete(id);
        now = timer.at;
        timer.callback();
        await vue.nextTick();
      }
      now = end;
      await vue.nextTick();
    },
  };
}

// 预热与歌词接管共用真实判据模块，不在测试桩里复制一份表达式。
function loadPaintMode() {
  const source = readFileSync(
    new URL('../src/renderer/wallpaper/paintMode.ts', import.meta.url),
    'utf8',
  );
  const module = { exports: {} };
  const js = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  new Function('module', 'exports', 'require', js)(module, module.exports, (id) => {
    throw new Error(`未登记的依赖：${id}`);
  });
  return module.exports;
}
const paintMode = loadPaintMode();

// 编译并执行完整页面 setup；仅替换无关的绘制与 Electron 桥，不复制接管状态机。
function fixture(t, mode = 'follow', respond = () => {}, options = {}) {
  const clock = createClock();
  const mounted = [];
  const unmounted = [];
  const classes = new Set();
  const questions = [];
  const runtime = vue.reactive({ records: [{ status: 'active' }] });
  const initial = {
    reason: options.reason ?? 'playing',
    frameRate: options.reason === 'paused' ? 0 : 60,
    settings: {
      contentMode: mode,
      frameRate: 60,
      pauseBehavior: options.pauseBehavior ?? 'freeze',
    },
  };
  // 页面里的自绘面（'iframe' 或 'canvas'）；空数组代表纯 DOM 皮肤（如 AMLL DOM 插件）。
  const surfaces = [...(options.surfaces ?? [])];
  const observers = [];
  const queriedSelectors = [];
  let frameGate = null;
  const initialFrameSupported = options.initialFrameSupported ?? true;
  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      this.observing = false;
      observers.push(this);
    }
    observe() {
      this.disconnected = false;
      this.observing = true;
    }
    disconnect() {
      this.disconnected = true;
      this.observing = false;
    }
  }
  const window = new EventTarget();
  const reply = (available) =>
    window.dispatchEvent(new CustomEvent(LYRICS_EVENT, { detail: { available } }));
  window.addEventListener(MODE_EVENT, (event) => {
    questions.push(event.detail.mode);
    respond({ reply, clock, count: questions.length, mode: event.detail.mode });
  });
  window.electron = {
    wallpaper: {
      onStateChange: () => () => {},
      getState: async () => initial,
    },
  };
  const document = {
    body: {
      classList: {
        toggle(name, present) {
          if (present) classes.add(name);
          else classes.delete(name);
        },
        remove: (name) => classes.delete(name),
      },
    },
    documentElement: null,
    getElementById: () => null,
    querySelector: (selector) => {
      queriedSelectors.push(selector);
      return surfaces.length ? { nodeName: surfaces[0] } : null;
    },
  };
  const deps = {
    vue: {
      ...vue,
      onMounted: (callback) => mounted.push(callback),
      onUnmounted: (callback) => unmounted.push(callback),
    },
    '@/views/lyric/LyricPage.vue': {},
    '@/wallpaper/sync': { connectWallpaperSync: () => () => {} },
    '@/views/lyric/portraitCollapseState': { portraitLyricCollapsed: vue.ref(false) },
    '@/utils/pageFreeze': { setPageFrozen() {} },
    '@/utils/frameBudget': { setRenderFrameRate() {} },
    '@/wallpaper/frameContract': { setWallpaperFrameMode() {} },
    '@/wallpaper/paintMode': paintMode,
    '@/wallpaper/pluginFrameGate': {
      startPluginFrameGate: (callbacks) => {
        frameGate = callbacks;
        if (initialFrameSupported !== undefined) callbacks.onSupportChange?.(initialFrameSupported);
        return () => {};
      },
    },
    '@/plugins/runtime': { pluginRuntimeState: runtime },
    './WallpaperDim.vue': {},
    './WallpaperParticles.vue': {},
    '@/utils/color': { hexColor() {}, mixRgbColor() {}, parseHexColor() {} },
    '../../../shared/wallpaper': {
      DEFAULT_WALLPAPER_SETTINGS: initial.settings,
      DEFAULT_WALLPAPER_TEXTURE: {},
      frameRateOf: () => 60,
      getWallpaperPalette: () => ({ dim: '#000000', particle: '#ffffff', lyric: '#ffffff' }),
    },
  };
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    'window',
    'document',
    'setTimeout',
    'clearTimeout',
    'MutationObserver',
    code,
  )(
    (name) => {
      assert.ok(name in deps, `未登记的依赖：${name}`);
      return deps[name];
    },
    module,
    module.exports,
    window,
    document,
    clock.setTimeout,
    clock.clearTimeout,
    MockMutationObserver,
  );
  const scope = vue.effectScope();
  const view = scope.run(() => module.exports.default.setup({}, { expose() {} }));
  view.state.value = initial;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    scope.stop();
    unmounted.forEach((callback) => callback());
  };
  t.after(dispose);
  return {
    view,
    runtime,
    classes,
    questions,
    observers,
    queriedSelectors,
    reply,
    clock,
    dispose,
    setSurfaces: async (next) => {
      surfaces.splice(0, surfaces.length, ...next);
      for (const observer of observers) {
        if (!observer.disconnected) observer.callback([], observer);
      }
      await vue.nextTick();
    },
    setFrameActive: async (active) => {
      frameGate?.onSupportChange?.(active);
      await vue.nextTick();
    },
    triggerFrameReload: async () => {
      frameGate?.onFrameReload?.();
      await vue.nextTick();
    },
    mount: async () => {
      await vue.nextTick();
      for (const callback of mounted) await callback();
      await vue.nextTick();
    },
  };
}

function assertTakenOver(f) {
  assert.equal(f.view.pluginLyrics.value, true, '插件接管后不应重新显示内置歌词');
  assert.equal(f.classes.has('wallpaper-plugin-lyrics'), true);
  assert.equal(f.clock.timers.size, 0, '接管回执必须清掉本轮超时与重试');
}

for (const mode of ['follow', 'lyric']) {
  test(`${mode} 首次同步接管后超过 8 秒仍然让位`, async (t) => {
    const f = fixture(t, mode, ({ reply }) => reply(true));
    await f.mount();
    assert.equal(f.view.pluginLyrics.value, true);
    await f.clock.advance(2999);
    assert.equal(f.view.pluginLyrics.value, true);
    await f.clock.advance(1);
    assertTakenOver(f);
    await f.clock.advance(5000);
    assertTakenOver(f);
    assert.deepEqual(f.questions, [mode]);
  });

  test(`${mode} 超时重试时同步接管后不残留 3 秒回退`, async (t) => {
    const f = fixture(t, mode, ({ reply, count }) => {
      if (count === 2) reply(true);
    });
    await f.mount();
    await f.clock.advance(3000);
    assert.equal(f.view.pluginLyrics.value, false);
    assert.equal(f.questions.length, 1);
    await f.clock.advance(1000);
    assertTakenOver(f);
    await f.clock.advance(8000);
    assertTakenOver(f);
    assert.deepEqual(f.questions, [mode, mode]);
  });
}

test('跟随播放页与仅歌词来回切换，各等待 8 秒保持接管', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true));
  await f.mount();
  for (const mode of ['lyric', 'follow']) {
    f.view.state.value.settings.contentMode = mode;
    await vue.nextTick();
    assertTakenOver(f);
    await f.clock.advance(8000);
    assertTakenOver(f);
  }
  assert.deepEqual(f.questions, ['follow', 'lyric', 'follow']);
});

test('同步拒绝后每秒重试，后续同步接管可取消超时', async (t) => {
  const f = fixture(t, 'follow', ({ reply, count }) => reply(count === 3));
  await f.mount();
  assert.equal(f.view.pluginLyrics.value, false);
  assert.equal(f.clock.timers.size, 1, '拒绝回执后只能留下重试定时器');
  await f.clock.advance(1000);
  assert.equal(f.questions.length, 2);
  assert.equal(f.clock.timers.size, 1);
  await f.clock.advance(1000);
  assertTakenOver(f);
  await f.clock.advance(8000);
  assertTakenOver(f);
  assert.equal(f.questions.length, 3);
});

test('异步接管同样取消本轮超时，不影响既有插件', async (t) => {
  const f = fixture(t, 'lyric', ({ reply, clock }) => clock.setTimeout(() => reply(true), 100));
  await f.mount();
  assert.equal(f.view.pluginLyrics.value, false);
  await f.clock.advance(100);
  assertTakenOver(f);
  await f.clock.advance(8000);
  assertTakenOver(f);
});

test('预热期间同步回执只暂存，超过 3 秒不丢失，结束后让位', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true));
  await f.mount();
  f.view.warmUpSession.value = true;
  f.view.requestPluginLyrics();
  await vue.nextTick();
  assert.equal(f.view.pluginLyrics.value, false);
  assert.equal(f.view.pendingPluginLyrics, true);
  assert.equal(f.clock.timers.size, 0);
  await f.clock.advance(8000);
  assert.equal(f.view.pluginLyrics.value, false);
  assert.equal(f.view.pendingPluginLyrics, true);
  f.view.warmUpSession.value = false;
  await vue.nextTick();
  assertTakenOver(f);
});

test('插件停用后旧接管作废，重新启用可同步接管', async (t) => {
  let available = true;
  const f = fixture(t, 'follow', ({ reply }) => reply(available));
  await f.mount();
  available = false;
  f.runtime.records[0].status = 'disabled';
  await vue.nextTick();
  assert.equal(f.view.pluginLyrics.value, false);
  assert.equal(f.classes.has('wallpaper-plugin-lyrics'), false);
  available = true;
  f.runtime.records[0].status = 'active';
  await vue.nextTick();
  assertTakenOver(f);
  await f.clock.advance(8000);
  assertTakenOver(f);
});

for (const response of ['false', 'missing', 'none']) {
  test(`回执 ${response} 保留内置歌词，最多重试 30 次`, async (t) => {
    const f = fixture(t, 'follow', ({ reply }) => {
      if (response !== 'none') reply(response === 'false' ? false : undefined);
    });
    await f.mount();
    await f.clock.advance(200000);
    assert.equal(f.questions.length, 31, '首次请求之外最多重试 30 次');
    assert.equal(f.view.pluginLyrics.value, false);
    assert.equal(f.classes.has('wallpaper-plugin-lyrics'), false);
    assert.equal(f.clock.timers.size, 0);
  });
}

for (const response of ['true', 'false', 'none']) {
  test(`卸载清理 ${response} 回执路径的监听、超时与重试`, async (t) => {
    const f = fixture(t, 'follow', ({ reply }) => {
      if (response !== 'none') reply(response === 'true');
    });
    await f.mount();
    f.dispose();
    assert.equal(f.clock.timers.size, 0);
    assert.equal(f.classes.has('wallpaper-plugin-lyrics'), false);
    f.reply(true);
    assert.equal(f.classes.has('wallpaper-plugin-lyrics'), false, '卸载后不再响应接管事件');
    await f.clock.advance(8000);
    assert.equal(f.questions.length, 1);
  });
}

test('纯 DOM 皮肤暂停冷启动：帧门控受控但不预热，异步回执后立即接管不重叠', async (t) => {
  // apple-music-style 类插件：无 iframe / ctx.graphics 画布，pluginFrameActive 实为 true，
  // 回执走 setTimeout(0) 异步派发。预热藏不住它，必须直接跳过预热立即接管。
  const f = fixture(t, 'follow', ({ reply, clock }) => clock.setTimeout(() => reply(true), 0), {
    reason: 'paused',
    pauseBehavior: 'freeze',
    surfaces: [],
  });
  await f.mount();
  await f.clock.advance(20);
  assert.equal(f.view.pluginFrameActive.value, true);
  assert.equal(f.view.warmUpPending.value, false);
  assert.equal(f.view.warmUpSession.value, false);
  assert.equal(f.view.pluginLyrics.value, true, '纯 DOM 插件回执后应立即卸载内置歌词');
  assert.equal(f.classes.has('wallpaper-plugin-lyrics'), true);
  assert.equal(f.classes.has('wallpaper-warming'), false);
  await f.clock.advance(20000);
  assert.equal(f.view.pluginLyrics.value, true);
  assert.equal(f.view.warmUpPending.value, false);
});

test('有自绘 iframe 时保留暂停冷启动预热：预热期藏画面暂缓接管，结束后自动让位', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true), {
    reason: 'paused',
    pauseBehavior: 'freeze',
    surfaces: ['iframe'],
  });
  await f.mount();
  await f.clock.advance(50);
  assert.equal(f.view.warmUpSession.value, true, 'iframe 自绘插件冷启动暂停仍应预热');
  assert.equal(f.view.pluginLyrics.value, false, '预热画面藏着时不让位，避免空白');
  await f.clock.advance(10900);
  assert.equal(f.view.pluginLyrics.value, false);
  await f.clock.advance(200);
  assert.equal(f.view.warmUpSession.value, false);
  assert.equal(f.view.pluginPainted.value, true);
  assert.equal(f.view.warmUpPending.value, false);
  assert.equal(f.view.pluginLyrics.value, true, '预热结束后无需点播放也应自动完成接管');
  assert.equal(f.classes.has('wallpaper-warming'), false);
});

test('有自绘 iframe 但帧门控转不受控（3 秒未回 ack）：停止预热并立即补接管不死锁', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true), {
    reason: 'paused',
    pauseBehavior: 'freeze',
    surfaces: ['iframe'],
    initialFrameSupported: true,
  });
  await f.mount();
  assert.equal(f.view.warmUpSession.value, true);
  assert.equal(f.view.pluginLyrics.value, false);
  // 3 秒内没有任何 iframe 回 ack，门控上报 false
  await f.clock.advance(3000);
  await f.setFrameActive(false);
  assert.equal(f.view.warmUpSession.value, false, '不受控后预热应结束');
  assert.equal(f.view.warmUpPending.value, false, '不再预热时 warmUpPending 必须同步解除');
  assert.equal(f.view.pluginLyrics.value, true, '攒着的插件接管应立即补上，无需等待点播放');
  assert.equal(f.classes.has('wallpaper-plugin-lyrics'), true);
});

test('初始帧门控不受控时暂停冷启动直接接管，不预热', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true), {
    reason: 'paused',
    pauseBehavior: 'freeze',
    surfaces: ['iframe'],
    initialFrameSupported: false,
  });
  await f.mount();
  assert.equal(f.view.warmUpPending.value, false);
  assert.equal(f.view.warmUpSession.value, false);
  assert.equal(f.view.pluginLyrics.value, true);
});

test('暂停行为为 hide（关闭壁纸）时不预热也不挂起接管，ack 恢复不强跑预热', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true), {
    reason: 'paused',
    pauseBehavior: 'hide',
    surfaces: ['iframe'],
    initialFrameSupported: false,
  });
  await f.mount();
  assert.equal(f.view.warmUpPending.value, false);
  assert.equal(f.view.pluginLyrics.value, true);
  await f.setFrameActive(true);
  assert.equal(
    f.view.warmUpSession.value,
    false,
    'pauseBehavior 非 freeze 时 active 恢复不得强跑预热',
  );
  assert.equal(f.view.warmUpPending.value, false);
  assert.equal(f.view.pluginLyrics.value, true);
});

test('帧门控 ack 抖动恢复时已画过的插件不重跑预热；文档真正重载才补预热', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true), {
    reason: 'paused',
    pauseBehavior: 'freeze',
    surfaces: ['iframe'],
  });
  await f.mount();
  await f.clock.advance(11500);
  assert.equal(f.view.pluginPainted.value, true);
  assert.equal(f.view.pluginLyrics.value, true);

  // ack 短暂失效再恢复：文档没换、已画过画面，不应再启动整轮预热
  await f.setFrameActive(false);
  await f.setFrameActive(true);
  assert.equal(f.view.warmUpSession.value, false, '已画过画面的 ack 抖动不应触发预热');
  assert.equal(f.view.warmUpPending.value, false);
  assert.equal(f.view.pluginLyrics.value, true);
  assert.equal(f.classes.has('wallpaper-warming'), false);

  // iframe 真正 load 重载换文档：onFrameReload 重置已画标记，重新预热画首帧
  await f.triggerFrameReload();
  await vue.nextTick();
  assert.equal(f.view.pluginPainted.value, false);
  assert.equal(f.view.warmUpSession.value, true, '文档重载后应重新预热');
});

test('卸载时断开自绘面 MutationObserver，不再响应 DOM 变化', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true), {
    reason: 'paused',
    pauseBehavior: 'freeze',
    surfaces: [],
  });
  await f.mount();
  assert.equal(f.observers.length, 1);
  assert.equal(f.observers[0].observing, true);
  assert.ok(f.queriedSelectors.length > 0);
  assert.ok(
    f.queriedSelectors.every(
      (selector) => selector === paintMode.WALLPAPER_PLUGIN_SURFACE_SELECTOR,
    ),
    '自绘面查询统一使用 paintMode 导出的选择器常量',
  );
  f.dispose();
  assert.equal(f.observers[0].disconnected, true);
  assert.equal(f.observers[0].observing, false);
});

test('自绘面 MutationObserver 只在未画出画面时监听，画出即断开、文档重载再恢复', async (t) => {
  const f = fixture(t, 'follow', ({ reply }) => reply(true), {
    reason: 'paused',
    pauseBehavior: 'freeze',
    surfaces: ['iframe'],
  });
  await f.mount();
  assert.equal(f.view.warmUpSession.value, true);
  assert.equal(f.observers.filter((observer) => observer.observing).length, 1);

  await f.clock.advance(11500);
  assert.equal(f.view.pluginPainted.value, true);
  assert.equal(
    f.observers.filter((observer) => observer.observing).length,
    0,
    'pluginPainted 置真后不再监听 body 子树',
  );

  // 未监听期间自绘面移除不会驱动 hasWarmUpSurface 变化；重载置回未画时会立即同步最新 DOM 结果。
  await f.setSurfaces([]);
  assert.equal(f.view.hasWarmUpSurface.value, true);
  await f.triggerFrameReload();
  assert.equal(f.view.pluginPainted.value, false);
  assert.equal(f.view.hasWarmUpSurface.value, false);
  assert.equal(f.observers.filter((observer) => observer.observing).length, 1);

  f.dispose();
  assert.ok(f.observers.every((observer) => observer.disconnected && !observer.observing));
});

test('预热隐藏 CSS 的自绘面选择器列表与 paintMode 常量保持一致', () => {
  const source = readFileSync(
    new URL('../src/renderer/views/wallpaper/WallpaperPage.vue', import.meta.url),
    'utf8',
  );
  const match = source.match(/body\.wallpaper-warming\s*:is\(([^)]+)\)\s*\{\s*opacity:\s*0/);
  assert.ok(match, '缺少 body.wallpaper-warming :is(...) 自绘面隐藏规则');
  const cssSelectorList = match[1]
    .split(',')
    .map((item) => item.trim())
    .join(', ');
  assert.equal(cssSelectorList, paintMode.WALLPAPER_PLUGIN_SURFACE_SELECTOR);
});
