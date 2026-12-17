import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildSync, transformSync } from 'esbuild';
import { compileScript, parse } from 'vue/compiler-sfc';
import * as vue from 'vue';

const loadShared = () => {
  const module = { exports: {} };
  new Function(
    'module',
    'exports',
    buildSync({
      entryPoints: ['src/shared/lyricPageBackground.ts'],
      format: 'cjs',
      write: false,
    }).outputFiles[0].text,
  )(module, module.exports);
  return module.exports;
};
const shared = loadShared();

const rendererModule = { exports: {} };
new Function(
  'module',
  'exports',
  buildSync({
    entryPoints: ['src/renderer/views/lyric/lyricPageBackgroundRenderer.ts'],
    format: 'cjs',
    write: false,
  }).outputFiles[0].text,
)(rendererModule, rendererModule.exports);
const { LyricPageBackgroundRenderer, lyricPageBackgroundRenderSize } = rendererModule.exports;

function gpu() {
  const calls = [];
  const live = new Set();
  let id = 0;
  const gl = new Proxy(
    {},
    {
      get(_, name) {
        if (name.toUpperCase() === name) return name;
        if (name.startsWith('create'))
          return () => {
            const resource = { type: name, id: ++id };
            live.add(resource);
            calls.push([name, resource]);
            return resource;
          };
        if (name.startsWith('delete'))
          return (resource) => {
            live.delete(resource);
            calls.push([name]);
          };
        if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
        if (name === 'getUniformLocation') return () => ({});
        if (name === 'getExtension')
          return () => ({ loseContext: () => calls.push(['loseContext']) });
        return (...args) => calls.push([name, ...args]);
      },
    },
  );
  return { gl, calls, live };
}

function canvasDocument() {
  const saved = globalThis.document;
  const canvases = [];
  globalThis.document = {
    createElement() {
      const canvas = {
        width: 0,
        height: 0,
        getContext: (kind) =>
          kind === '2d'
            ? {
                drawImage() {},
                getImageData(_x, _y, width, height) {
                  return { data: new Uint8ClampedArray(width * height * 4) };
                },
                putImageData() {},
              }
            : null,
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  return {
    canvases,
    restore() {
      globalThis.document = saved;
    },
  };
}

test('渲染分辨率按样式设上限：mesh/flow 192、soft 128、景观 640', () => {
  for (const [w, h] of [
    [1920, 1080],
    [3840, 2160],
    [2160, 3840],
    [1, 1],
  ]) {
    for (const [style, limit] of [
      ['mesh', 192],
      ['flow', 192],
      ['soft', 128],
      ['sand', 640],
      ['aurora', 640],
      ['water', 640],
      ['galaxy', 640],
      ['dunes', 640],
    ]) {
      const size = lyricPageBackgroundRenderSize(style, w, h);
      assert.ok(size.width > 0 && size.height > 0);
      assert.ok(Math.max(size.width, size.height) <= limit, `${style} ${w}x${h}`);
      assert.ok(Math.abs(size.width / size.height - w / h) < 0.02);
    }
  }
  const hidpi = lyricPageBackgroundRenderSize('sand', 1920, 1080, 2);
  assert.equal(Math.max(hidpi.width, hidpi.height), 640);
});

test('每种样式都能建管线、上传封面并稳定出帧，释放后不残留资源', (t) => {
  const doc = canvasDocument();
  t.after(() => doc.restore());
  for (const style of ['mesh', 'flow', 'soft', 'sand', 'aurora', 'water', 'galaxy', 'dunes']) {
    const g = gpu();
    const canvas = { width: 1, height: 1, getContext: () => g.gl };
    const renderer = new LyricPageBackgroundRenderer(canvas, style);
    renderer.resize(1920, 1080);
    renderer.setCover({ naturalWidth: 400, naturalHeight: 300, width: 400, height: 300 }, 'a');
    renderer.draw(1.5, 0.2);
    assert.ok(
      g.calls.some(([name]) => name === 'drawArrays' || name === 'drawElements'),
      style,
    );
    const before = g.calls.length;
    for (let i = 0; i < 30; i++) renderer.draw(i / 30, 0.1);
    const steady = g.calls.slice(before);
    assert.ok(
      steady.every(
        ([name]) => !name.startsWith('create') && name !== 'texImage2D' && name !== 'bufferData',
      ),
      style,
    );
    renderer.dispose();
    assert.equal(g.live.size, 0, style);
    assert.equal(canvas.width, 1);
    const disposed = g.calls.length;
    renderer.dispose();
    renderer.draw(1);
    renderer.resize(800, 600);
    assert.equal(g.calls.length, disposed);
  }
});

function lifecycle(t, { style = 'flow', playing = true, freezeOnPause = false, fps = 30 } = {}) {
  let now = 0;
  const savedPerformance = globalThis.performance;
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => now },
  });
  const timers = new Map(),
    frames = new Map(),
    listeners = new Map();
  const hooks = { mounted: [], unmounted: [], activated: [], deactivated: [] };
  const images = [],
    instances = [],
    events = [];
  let next = 1;
  const clock = {
    setTimeout(fn) {
      const id = next++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    requestAnimationFrame(fn) {
      const id = next++;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
    task() {
      const jobs = [...timers.values()];
      timers.clear();
      jobs.forEach((fn) => fn());
    },
    frame(time) {
      now = time;
      const jobs = [...frames.values()];
      frames.clear();
      jobs.forEach((fn) => fn(time));
    },
    advance(ms) {
      now += ms;
    },
  };
  const document = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
  };
  const window = {
    ...clock,
    innerWidth: 1920,
    innerHeight: 1080,
    devicePixelRatio: 1,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
  };
  const frameMode = vue.ref({ fps: 0, frozen: false });
  class Renderer {
    draws = [];
    resizes = [];
    uploads = [];
    disposed = false;
    constructor(canvas, renderStyle) {
      instances.push({ canvas, style: renderStyle, renderer: this });
    }
    resize(...size) {
      this.resizes.push(size);
    }
    setCover(image, url) {
      this.uploads.push(url);
    }
    draw(time, pulse) {
      this.draws.push([time, pulse]);
    }
    dispose() {
      this.disposed = true;
    }
  }
  class Image {
    onload = null;
    onerror = null;
    src = '';
    constructor() {
      images.push(this);
    }
  }
  const descriptor = parse(
    readFileSync('src/renderer/views/lyric/LyricPageBackground.vue', 'utf8'),
  ).descriptor;
  const script = compileScript(descriptor, { id: 'background-test' });
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    'window',
    'document',
    'Image',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'performance',
    transformSync(script.content, { loader: 'ts', format: 'cjs' }).code,
  )(
    (name) =>
      name === 'vue'
        ? {
            ...vue,
            onMounted: (fn) => hooks.mounted.push(fn),
            onUnmounted: (fn) => hooks.unmounted.push(fn),
            onActivated: (fn) => hooks.activated.push(fn),
            onDeactivated: (fn) => hooks.deactivated.push(fn),
          }
        : name === '@/utils/pageFreeze'
          ? {
              isPageFrozen: () => false,
              onPageFreezeChange: () => () => {},
            }
          : name === '@/wallpaper/frameContract'
            ? { wallpaperFrameMode: frameMode }
            : name === '../../../shared/lyricPageBackground'
              ? shared
              : name === './lyricPageBackgroundRenderer'
                ? { LyricPageBackgroundRenderer: Renderer }
                : (() => {
                    throw new Error('Unexpected dependency: ' + name);
                  })(),
    module,
    module.exports,
    window,
    document,
    Image,
    clock.requestAnimationFrame,
    clock.cancelAnimationFrame,
    { now: () => now },
  );
  const props = vue.reactive({
    backgroundStyle: style,
    coverUrl: 'a',
    playing,
    freezeOnPause,
    fps,
    bassPulse: false,
  });
  const scope = vue.effectScope();
  const api = scope.run(() =>
    module.exports.default.setup(props, { expose() {}, emit: (...event) => events.push(event) }),
  );
  api.canvas.value = {};
  hooks.mounted.forEach((fn) => fn());
  t.after(() => {
    hooks.unmounted.forEach((fn) => fn());
    scope.stop();
    Object.defineProperty(globalThis, 'performance', {
      configurable: true,
      value: savedPerformance,
    });
    assert.equal(frames.size + timers.size + listeners.size, 0);
  });
  const load = () => {
    clock.task();
    images.at(-1).onload();
  };
  const hide = (value) => {
    document.hidden = value;
    document.visibilityState = value ? 'hidden' : 'visible';
    listeners.get('visibilitychange')();
  };
  return {
    api,
    props,
    clock,
    images,
    instances,
    events,
    frames,
    timers,
    listeners,
    window,
    document,
    frameMode,
    load,
    hide,
    hooks,
  };
}

test('切换样式时关闭 mesh 遗留的 aUv 属性槽，避免 drawArrays 报 INVALID_OPERATION', (t) => {
  const doc = canvasDocument();
  t.after(() => doc.restore());
  const g = gpu();
  const canvas = { width: 1, height: 1, getContext: () => g.gl };
  // 复现真实链路：同一 canvas/上下文先跑 mesh（启用属性 1），再切到其它样式。
  const mesh = new LyricPageBackgroundRenderer(canvas, 'mesh');
  mesh.resize(800, 600);
  mesh.setCover({ naturalWidth: 400, naturalHeight: 300, width: 400, height: 300 }, 'a');
  mesh.draw(0, 0);
  mesh.dispose();
  for (const style of ['soft', 'sand', 'water']) {
    const renderer = new LyricPageBackgroundRenderer(canvas, style);
    renderer.resize(800, 600);
    renderer.setCover({ naturalWidth: 400, naturalHeight: 300, width: 400, height: 300 }, 'a');
    const before = g.calls.length;
    renderer.draw(0, 0);
    const drawCalls = g.calls.slice(before);
    assert.ok(
      drawCalls.some(([name, index]) => name === 'disableVertexAttribArray' && index === 1),
      style,
    );
    assert.deepEqual(drawCalls.filter(([name]) => name === 'drawArrays').length, 1, style);
    renderer.dispose();
  }
});

test('flow 首帧后 ready，144Hz 刷新下按 30fps 预算出帧', (t) => {
  const f = lifecycle(t);
  f.hooks.activated.forEach((fn) => fn());
  f.load();
  assert.equal(f.images.length, 1);
  assert.equal(f.images[0].src, '');
  assert.equal(f.images[0].onload, null);
  assert.deepEqual(f.instances[0].renderer.uploads, ['a']);
  for (let i = 1; i <= 144; i++) f.clock.frame((i * 1000) / 144);
  assert.ok(f.instances[0].renderer.draws.length <= 31);
  assert.ok(f.instances[0].renderer.draws.length >= 28);
  assert.deepEqual(f.events, [['ready', true]]);
});

test('暂停冻结时停帧，恢复播放后从冻结帧继续；隐藏页面同样停帧', async (t) => {
  const f = lifecycle(t, { playing: true, freezeOnPause: true });
  f.load();
  for (let i = 1; i <= 30; i++) f.clock.frame(i * 33);
  const frozenAt = f.instances[0].renderer.draws.at(-1)[0];
  assert.ok(frozenAt > 0);

  f.props.playing = false;
  await vue.nextTick();
  assert.equal(f.frames.size, 0, '暂停冻结后不再排帧');
  const draws = f.instances[0].renderer.draws.length;
  f.clock.frame(100000);
  assert.equal(f.instances[0].renderer.draws.length, draws, '冻结期间没有新帧');

  f.props.playing = true;
  await vue.nextTick();
  const drawsBeforeResume = f.instances[0].renderer.draws.length;
  // 恢复后的第一帧只重新对上时钟，不推进时间；第二帧才开始继续。
  f.clock.advance(33);
  f.clock.frame(200000);
  const epochDraws = f.instances[0].renderer.draws.length;
  assert.equal(epochDraws, drawsBeforeResume + 1, '恢复播放后应有新帧');
  assert.equal(f.instances[0].renderer.draws.at(-1)[0], frozenAt, '第一帧保持冻结画面');
  f.clock.advance(40);
  f.clock.frame(200040);
  const resumed = f.instances[0].renderer.draws.at(-1)[0];
  assert.ok(resumed > frozenAt && resumed < frozenAt + 1, '暂停期间不推进动画时间');

  f.hide(true);
  assert.equal(f.frames.size, 0);
  f.hide(false);
  f.clock.advance(40);
  f.clock.frame(300000);
  f.clock.advance(40);
  f.clock.frame(300040);
  assert.ok(f.instances[0].renderer.draws.at(-1)[0] < resumed + 1);
});

test('mesh / soft 是静态画面：只画一帧，不启动动画循环', async (t) => {
  const f = lifecycle(t, { style: 'mesh' });
  f.load();
  assert.equal(f.instances[0].renderer.draws.length, 1);
  assert.equal(f.frames.size, 0);
  assert.deepEqual(f.events, [['ready', true]]);

  f.props.backgroundStyle = 'soft';
  await vue.nextTick();
  f.load();
  assert.equal(f.instances.length, 2);
  assert.deepEqual(f.instances[1].renderer.uploads, ['a']);
  assert.equal(f.instances[1].renderer.draws.length, 1);
  assert.equal(f.frames.size, 0);
});

test('快速切歌只剩最新封面生效，切样式会重建画布并先收起 ready', async (t) => {
  const f = lifecycle(t);
  f.clock.task();
  const old = f.images[0];
  const staleLoad = old.onload;
  f.props.coverUrl = 'b';
  await vue.nextTick();
  assert.equal(old.src, '');
  assert.equal(old.onload, null);
  f.props.coverUrl = 'c';
  await vue.nextTick();
  staleLoad();
  assert.deepEqual(f.instances[0].renderer.uploads, []);
  f.load();
  assert.deepEqual(f.instances[0].renderer.uploads, ['c']);

  f.props.backgroundStyle = 'dunes';
  await vue.nextTick();
  assert.deepEqual(f.events.at(-1), ['ready', false]);
  assert.equal(f.instances.at(-1).style, 'dunes');
  f.load();
  assert.deepEqual(f.events.at(-1), ['ready', true]);
});

test('关闭页面冻结或卸载时释放渲染器与监听器', async (t) => {
  const f = lifecycle(t);
  f.load();
  f.frameMode.value = { fps: 60, frozen: true };
  await vue.nextTick();
  assert.equal(f.frames.size, 0);
  f.hooks.unmounted.forEach((fn) => fn());
  assert.equal(f.instances[0].renderer.disposed, true);
  assert.equal(f.frames.size + f.timers.size + f.listeners.size, 0);
});
