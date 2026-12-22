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

// 编译并执行完整页面 setup；仅替换无关的绘制与 Electron 桥，不复制接管状态机。
function fixture(t, mode = 'follow', respond = () => {}) {
  const clock = createClock();
  const mounted = [];
  const unmounted = [];
  const classes = new Set();
  const questions = [];
  const runtime = vue.reactive({ records: [{ status: 'active' }] });
  const initial = {
    reason: 'playing',
    frameRate: 60,
    settings: { contentMode: mode, frameRate: 60, pauseBehavior: 'freeze' },
  };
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
    '@/wallpaper/paintMode': { resolvePaintFrame: () => ({ fps: 60, frozen: false }) },
    '@/wallpaper/pluginFrameGate': { startPluginFrameGate: () => () => {} },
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
    reply,
    clock,
    dispose,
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
