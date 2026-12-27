import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

const { parse, compileScript } = createRequire(import.meta.url)('vue/compiler-sfc');

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const rendererSource = read('../src/renderer/views/lyric/coverFrostedGlassRenderer.ts');
const componentSource = read('../src/renderer/views/lyric/CoverFrostedGlass.vue');

const rendererModule = { exports: {} };
runInNewContext(transformSync(rendererSource, { loader: 'ts', format: 'cjs' }).code, {
  module: rendererModule,
  exports: rendererModule.exports,
});
const {
  COVER_FROSTED_GLASS_DEFAULTS,
  COVER_GLARE_FADE_MS,
  COVER_GLASS_TILT_SCALE,
  COVER_GLASS_MAX_SIZE,
  coverGlassBasisFromTransform,
  coverGlassRenderSize,
  coverGlassCropUv,
  scaleCoverGlassTilt,
} = rendererModule.exports;

const { descriptor: glassDescriptor } = parse(componentSource);
const glassScript = transformSync(
  compileScript(glassDescriptor, { id: 'cover-glass-test' }).content,
  {
    loader: 'ts',
    format: 'cjs',
  },
).code;

class FakeImage {
  constructor(src, complete = true, size = 800) {
    this.src = src;
    this.currentSrc = src;
    this.complete = complete;
    this.naturalWidth = complete ? size : 0;
    this.naturalHeight = complete ? size : 0;
  }
}

class FakeVideo {
  constructor(src, currentTime = 0) {
    this.src = src;
    this.currentSrc = src;
    this.readyState = 2;
    this.videoWidth = 640;
    this.videoHeight = 640;
    this.width = 640;
    this.paused = false;
    this.ended = false;
    this.currentTime = currentTime;
    this.visibleClass = true;
  }
}

const near = (actual, expected, eps = 1e-6) => Math.abs(actual - expected) <= eps;
const nearVec = (actual, expected) => {
  assert.equal(actual.length, 3);
  for (let i = 0; i < 3; i++) assert.ok(near(actual[i], expected[i]), `${actual} ≈ ${expected}`);
};

function cssRotateMatrix(aDeg, bDeg) {
  const a = (aDeg * Math.PI) / 180;
  const b = (bDeg * Math.PI) / 180;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const cb = Math.cos(b);
  const sb = Math.sin(b);
  return `matrix3d(${[cb, sa * sb, -ca * sb, 0, 0, ca, sa, 0, sb, -sa * cb, ca * cb, 0, 0, 0, 0, 1].join(',')})`;
}

test('固定材质参数与倾角倍率已按调试定稿写入默认值', () => {
  const values = { ...COVER_FROSTED_GLASS_DEFAULTS };
  assert.deepEqual(values, {
    frost: 0,
    bumpStrength: 0.12,
    pebbleScale: 2,
    refract: 0.08,
    glare: 0.08,
  });
  assert.equal(COVER_GLASS_TILT_SCALE, 1.9);
  assert.ok(COVER_GLARE_FADE_MS > 0);
});

test('玻璃画布尺寸保持宽高比并限制最长边不超过像素预算', () => {
  const square = coverGlassRenderSize(380, 380, 2);
  assert.equal(square.width, 512);
  assert.equal(square.height, 512);
  const small = coverGlassRenderSize(200, 100, 1);
  assert.equal(small.width, 200);
  assert.equal(small.height, 100);
  const wide = coverGlassRenderSize(1024, 512, 1);
  assert.equal(wide.width, COVER_GLASS_MAX_SIZE);
  assert.equal(wide.height, 256);
  const tiny = coverGlassRenderSize(0, 0, 1);
  assert.ok(tiny.width >= 16 && tiny.height >= 16);
});

test('非正方形封面按 object-fit: cover 居中裁切，正方形封面完整采样', () => {
  const square = [...coverGlassCropUv(800, 800, 512, 512)];
  assert.deepEqual(square, [1, 1, 0, 0]);
  const wide = coverGlassCropUv(1200, 600, 512, 512);
  assert.ok(near(wide[0], 0.5) && near(wide[1], 1));
  assert.ok(near(wide[2], 0.25) && wide[3] === 0);
  const tall = coverGlassCropUv(600, 1200, 512, 512);
  assert.ok(tall[0] === 1 && near(tall[1], 0.5));
  assert.ok(tall[2] === 0 && near(tall[3], 0.25));
});

test('由实际显示矩阵提取右手系基底：单位矩阵、CSS rotateX/rotateY 方向与透视缩放正交归一', () => {
  const identity = coverGlassBasisFromTransform('matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)');
  nearVec(identity.tangent, [1, 0, 0]);
  nearVec(identity.bitangent, [0, 1, 0]);
  nearVec(identity.normal, [0, 0, 1]);

  for (const input of ['none', '', 'matrix3d(NaN)']) {
    const b = coverGlassBasisFromTransform(input);
    nearVec(b.tangent, identity.tangent);
    nearVec(b.bitangent, identity.bitangent);
    nearVec(b.normal, identity.normal);
  }

  // CSS rotateY(90deg) = matrix3d(cos,0,-sin,0, 0,1,0,0, sin,0,cos,0, ...)：法线转向 +x（右）。
  const ry90 = coverGlassBasisFromTransform('matrix3d(0,0,-1,0,0,1,0,0,1,0,0,0,0,0,0,1)');
  nearVec(ry90.tangent, [0, 0, -1]);
  nearVec(ry90.bitangent, [0, 1, 0]);
  nearVec(ry90.normal, [1, 0, 0]);

  // CSS rotateX(90deg)：顶边推向 -z（远离观察者），法线转向 +y（上）。
  const rx90 = coverGlassBasisFromTransform('matrix3d(1,0,0,0,0,0,1,0,0,-1,0,0,0,0,0,1)');
  nearVec(rx90.tangent, [1, 0, 0]);
  nearVec(rx90.bitangent, [0, 0, -1]);
  nearVec(rx90.normal, [0, 1, 0]);

  // 固定倾角倍率放大 1.9 倍后两角确为原倾角 1.9 倍（反缩放一半可精确还原）。
  const source = coverGlassBasisFromTransform(cssRotateMatrix(-7, 9));
  const scaled = scaleCoverGlassTilt(source, COVER_GLASS_TILT_SCALE);
  nearVec(scaleCoverGlassTilt(scaled, 1 / COVER_GLASS_TILT_SCALE).normal, source.normal);
  const scaledHalf = scaleCoverGlassTilt(source, COVER_GLASS_TILT_SCALE / 2);
  assert.ok(
    Math.hypot(scaled.normal[0], scaled.normal[1]) >
      Math.hypot(scaledHalf.normal[0], scaledHalf.normal[1]),
  );

  // 倍率 0 锁定在静止单位姿态，不随鼠标倾角偏移。
  const zero = scaleCoverGlassTilt(source, 0);
  nearVec(zero.tangent, [1, 0, 0]);
  nearVec(zero.bitangent, [0, 1, 0]);
  nearVec(zero.normal, [0, 0, 1]);
});

test('玻璃材质着色器只含玻璃层算法：无夹丝网、无雨滴、无背景深度采样与深度模糊插值', () => {
  assert.doesNotMatch(rendererSource, /uWire|wireCore|wireSpace|wireOpacity/);
  assert.doesNotMatch(rendererSource, /DropsField|uRain|rainClear|dropGrad/);
  assert.doesNotMatch(rendererSource, /opticalDepth|dSharp|dNear|probeUv|uSplit|uViewMode/);
  assert.doesNotMatch(rendererSource, /uTime/);

  assert.match(rendererSource, /pebbleVoronoi/);
  assert.match(rendererSource, /valueNoisePeriodic/);
  assert.match(rendererSource, /rot37/);
  assert.match(rendererSource, /samplePyramid/);
  assert.match(rendererSource, /GOLDEN_ANGLE/);
  assert.match(rendererSource, /D_GGX\(ndh, broadRough\)/);
  assert.match(rendererSource, /D_GGX\(ndh, crispRough\)/);
  assert.match(rendererSource, /F_Schlick\(vdh, 0\.045\)/);
  assert.match(rendererSource, /lensCaustic/);
  assert.match(rendererSource, /finishColor\(finalColor\)/);
  assert.match(rendererSource, /-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1/);
});

function createGlassHarness(options = {}) {
  const hooks = {};
  const rafQueue = new Map();
  let rafId = 1;
  let now = 1000;
  let currentTransform = 'none';
  let pageFrozen = false;
  const observers = [];
  const resizeObservers = [];
  const surfaceListeners = new Map();
  const canvasListeners = new Map();
  const documentListeners = new Map();
  const rendererInstances = [];

  class FakeRenderer {
    constructor(canvas) {
      if (options.failOnCreate) throw new Error('WebGL unavailable');
      this.canvas = canvas;
      this.disposed = false;
      this.draws = [];
      this.drawParams = [];
      this.sources = [];
      this.resizes = [];
      rendererInstances.push(this);
    }
    resize(w, h) {
      this.resizes.push([w, h]);
    }
    setCoverSource(source, w, h) {
      if (options.failOnUpload) throw new Error('SecurityError');
      this.sources.push([source, w, h]);
    }
    draw(basis, params) {
      if (options.failOnDraw && !this.threwOnce) {
        this.threwOnce = true;
        throw new Error('draw failed');
      }
      this.draws.push(basis);
      this.drawParams.push({ ...params });
    }
    dispose() {
      this.disposed = true;
    }
  }

  const state = { img: options.img ?? null, video: options.video ?? null, animations: [] };
  const attributes = new Set();
  const surface = {
    getAnimations: () => state.animations,
    hasAttribute: (name) => attributes.has(name),
    setAttribute: (name) => attributes.add(name),
    removeAttribute: (name) => attributes.delete(name),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 380, height: 380 }),
    querySelector: (selector) => {
      if (selector.includes('video.dynamic-cover-video')) {
        return state.video && state.video.visibleClass ? state.video : null;
      }
      if (selector.includes('img.cover-img')) return state.img;
      return null;
    },
    addEventListener: (type, cb) => {
      if (!surfaceListeners.has(type)) surfaceListeners.set(type, []);
      surfaceListeners.get(type).push(cb);
    },
    removeEventListener: (type, cb) => {
      const list = surfaceListeners.get(type) || [];
      surfaceListeners.set(
        type,
        list.filter((item) => item !== cb),
      );
    },
  };
  const canvas = {
    parentElement: surface,
    addEventListener: (type, cb) => canvasListeners.set(type, cb),
    removeEventListener: (type, cb) => {
      if (canvasListeners.get(type) === cb) canvasListeners.delete(type);
    },
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, opts) {
      this.target = target;
      this.options = opts;
    }
    disconnect() {
      this.disconnected = true;
    }
  }
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const documentStub = {
    hidden: false,
    addEventListener: (type, cb) => documentListeners.set(type, cb),
    removeEventListener: (type, cb) => {
      if (documentListeners.get(type) === cb) documentListeners.delete(type);
    },
  };

  const vueMock = {
    ref: (value) => ({ value }),
    onMounted: (cb) => {
      hooks.mounted = cb;
    },
    onUnmounted: (cb) => {
      hooks.unmounted = cb;
    },
    _defineComponent: (opts) => opts,
    defineComponent: (opts) => opts,
  };

  const module = { exports: {} };
  runInNewContext(transformSync(glassScript, { loader: 'ts', format: 'cjs' }).code, {
    module,
    exports: module.exports,
    require(name) {
      if (name === 'vue') return vueMock;
      if (name === './coverFrostedGlassRenderer') {
        return {
          CoverFrostedGlassRenderer: FakeRenderer,
          COVER_FROSTED_GLASS_DEFAULTS,
          COVER_GLARE_FADE_MS,
          COVER_GLASS_TILT_SCALE,
          coverGlassBasisFromTransform,
          coverGlassRenderSize,
          scaleCoverGlassTilt,
        };
      }
      if (name === '@/utils/pageFreeze') {
        return {
          isPageFrozen: () => pageFrozen,
          onPageFreezeChange: (cb) => {
            hooks.freeze = cb;
            return () => {
              if (hooks.freeze === cb) hooks.freeze = null;
            };
          },
        };
      }
      throw new Error(`Unexpected dependency: ${name}`);
    },
    performance: { now: () => now },
    window: { devicePixelRatio: 2 },
    document: documentStub,
    getComputedStyle: () => ({ transform: currentTransform }),
    requestAnimationFrame: (cb) => {
      const id = rafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => rafQueue.delete(id),
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    HTMLImageElement: FakeImage,
    HTMLVideoElement: FakeVideo,
  });

  const setupResult = module.exports.default.setup({}, { expose: () => {} });
  const runBatch = () => {
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of batch) cb(now);
  };
  const drainFrames = (limit = 60) => {
    let count = 0;
    while (rafQueue.size > 0 && count < limit) {
      now += 1000 / 60; // drain 时按 60Hz 推进墙钟，避免基于时间的高光过渡原地踏步
      runBatch();
      count++;
    }
    if (rafQueue.size > 0) throw new Error('rAF loop did not settle within limit');
  };
  const stepFrames = (count) => {
    for (let i = 0; i < count; i++) runBatch();
  };
  const lastGlare = () => {
    const params = rendererInstances[0].drawParams;
    return params[params.length - 1].glare;
  };

  return {
    api: setupResult,
    state,
    surface,
    attributes,
    hooks,
    rafQueue,
    observers,
    resizeObservers,
    canvasListeners,
    documentListeners,
    rendererInstances,
    documentStub,
    drainFrames,
    stepFrames,
    lastGlare,
    advance: (ms) => {
      now += ms;
    },
    fireSurface: (type, extra = {}) => {
      for (const cb of surfaceListeners.get(type) || []) cb({ type, ...extra });
    },
    setTransform: (value) => {
      currentTransform = value;
    },
    setFrozen: (value) => {
      pageFrozen = value;
      hooks.freeze?.(value);
    },
    mount: () => {
      setupResult.canvasRef.value = canvas;
      hooks.mounted();
    },
    unmount: () => hooks.unmounted(),
  };
}

test('鼠标不在封面时 glare 恒为 0 且静止自停；移入后线性淡入至 0.08、移出后线性归零', () => {
  const img = new FakeImage('https://example.com/cover-a.jpg');
  const e = createGlassHarness({ img });
  e.mount();
  e.drainFrames();

  assert.equal(e.api.ready.value, true);
  assert.equal(e.observers[0].options.attributeFilter.includes('data-pressed'), true);
  const r = e.rendererInstances[0];
  assert.ok(
    r.drawParams.every((p) => p.glare === 0),
    '未悬停时所有绘制 glare 均为 0',
  );
  assert.equal(e.rafQueue.size, 0, '静止后没有常驻 rAF');

  // 鼠标移入：打 data-pressed（与 useCoverInteraction 一致）
  e.surface.setAttribute('data-pressed', '');
  e.observers[0].cb();
  e.stepFrames(1); // t = start，glare 从 0 开始
  assert.equal(e.lastGlare(), 0);

  e.advance(COVER_GLARE_FADE_MS * 0.25);
  e.stepFrames(1);
  assert.ok(near(e.lastGlare(), 0.08 * 0.25), `25% 时刻应为 0.02，实际 ${e.lastGlare()}`);

  e.advance(COVER_GLARE_FADE_MS * 0.25);
  e.stepFrames(1);
  assert.ok(near(e.lastGlare(), 0.08 * 0.5), `50% 时刻应为 0.04，实际 ${e.lastGlare()}`);

  e.advance(COVER_GLARE_FADE_MS * 0.5);
  e.drainFrames();
  assert.equal(e.lastGlare(), 0.08, '淡入结束精确到达目标 0.08');
  assert.equal(e.rafQueue.size, 0, '高光到顶后帧循环自停');

  // 鼠标移出：目标归零，同样线性过渡。
  e.surface.removeAttribute('data-pressed');
  e.observers[0].cb();
  e.stepFrames(1);
  e.advance(COVER_GLARE_FADE_MS * 0.5);
  e.stepFrames(1);
  assert.ok(near(e.lastGlare(), 0.04), `移出 50% 时刻应为 0.04，实际 ${e.lastGlare()}`);

  e.advance(COVER_GLARE_FADE_MS * 0.5);
  e.drainFrames();
  assert.equal(e.lastGlare(), 0, '淡出结束精确归零');
  assert.equal(e.rafQueue.size, 0);
  e.unmount();
});

test('高光淡入中途移开从当前值线性回落，不跳变也不反向绕路', () => {
  const img = new FakeImage('https://example.com/cover.jpg');
  const e = createGlassHarness({ img });
  e.mount();
  e.drainFrames();

  e.surface.setAttribute('data-pressed', '');
  e.observers[0].cb();
  e.stepFrames(1);
  e.advance(COVER_GLARE_FADE_MS * 0.5);
  e.stepFrames(1);
  assert.ok(near(e.lastGlare(), 0.04));

  // 立即移开：回落从当前 0.04 开始线性过渡。
  e.surface.removeAttribute('data-pressed');
  e.observers[0].cb();
  e.stepFrames(1);
  assert.ok(near(e.lastGlare(), 0.04), '反向起点保持当前值');
  e.advance(COVER_GLARE_FADE_MS * 0.25);
  e.stepFrames(1);
  assert.ok(near(e.lastGlare(), 0.03), `从 0.04 回落 25% 应为 0.03，实际 ${e.lastGlare()}`);

  e.advance(COVER_GLARE_FADE_MS);
  e.drainFrames();
  assert.equal(e.lastGlare(), 0);
  assert.equal(e.rafQueue.size, 0);
  e.unmount();
});

test('玻璃绘制传入固定倾角倍率缩放后的光照基底，跟随实际显示矩阵', () => {
  const img = new FakeImage('https://example.com/cover.jpg');
  const e = createGlassHarness({ img });
  e.mount();
  e.drainFrames();
  const r = e.rendererInstances[0];

  const transform = 'matrix3d(0.99,0,-0.12,0,0,1,0,0,0.12,0,0.99,0,0,0,0,1)';
  e.setTransform(transform);
  e.observers[0].cb();
  e.drainFrames();
  const expected = scaleCoverGlassTilt(
    coverGlassBasisFromTransform(transform),
    COVER_GLASS_TILT_SCALE,
  );
  nearVec(r.draws[r.draws.length - 1].normal, expected.normal);
  assert.equal(e.rafQueue.size, 0);
  assert.ok(!componentSource.includes('coverGlassTuning'));
  assert.ok(!componentSource.includes('CoverGlassDebugPanel'));
  e.unmount();
});

test('切歌时新封面未加载完成先隐藏玻璃层且不空转等待，load 事件后恢复', () => {
  const imgA = new FakeImage('https://example.com/a.jpg');
  const e = createGlassHarness({ img: imgA });
  e.mount();
  e.drainFrames();
  assert.equal(e.api.ready.value, true);
  const r = e.rendererInstances[0];

  const imgB = new FakeImage('https://example.com/b.jpg', false);
  e.state.img = imgB;
  e.observers[0].cb();
  e.drainFrames();
  assert.equal(e.api.ready.value, false, '加载期间撤下旧玻璃层露出原封面加载态');
  assert.equal(e.rafQueue.size, 0, '等待网络图片期间不常驻轮询');
  assert.ok(!r.sources.some(([src]) => src === imgB));

  imgB.complete = true;
  imgB.naturalWidth = 800;
  imgB.naturalHeight = 800;
  e.fireSurface('load');
  e.drainFrames();
  assert.equal(e.api.ready.value, true);
  assert.equal(r.sources[r.sources.length - 1][0], imgB);
  e.unmount();
});

test('动态封面视频优先采样并按 currentTime 换帧，暂停或切走后就绪恢复静态海报', () => {
  const img = new FakeImage('https://example.com/poster.jpg');
  const video = new FakeVideo('https://example.com/dyn.mp4', 1);
  const e = createGlassHarness({ img, video });
  e.mount();
  e.stepFrames(6);
  const r = e.rendererInstances[0];
  assert.equal(r.sources[r.sources.length - 1][0], video);

  const uploadsBefore = r.sources.length;
  video.currentTime = 1.5;
  e.stepFrames(3);
  assert.ok(r.sources.length > uploadsBefore, '视频换帧触发重新采样');

  video.paused = true;
  e.drainFrames();
  assert.equal(e.rafQueue.size, 0, '视频暂停后帧循环停止');

  video.visibleClass = false;
  e.observers[0].cb();
  e.drainFrames();
  assert.equal(r.sources[r.sources.length - 1][0], img);
  e.unmount();
});

test('页面隐藏、壁纸冻结或组件卸载时停止绘制并清理监听与 GPU 资源', () => {
  const img = new FakeImage('https://example.com/cover.jpg');
  const e = createGlassHarness({ img });
  e.mount();
  e.drainFrames();

  // 高光过渡途中隐藏页面：立即停表，恢复后按经过时间推进并自停。
  e.surface.setAttribute('data-pressed', '');
  e.observers[0].cb();
  e.stepFrames(1);
  e.documentStub.hidden = true;
  e.documentListeners.get('visibilitychange')();
  assert.equal(e.rafQueue.size, 0);
  e.observers[0].cb();
  assert.equal(e.rafQueue.size, 0, '隐藏期间不调度新帧');

  e.advance(COVER_GLARE_FADE_MS * 2);
  e.documentStub.hidden = false;
  e.documentListeners.get('visibilitychange')();
  e.drainFrames();
  assert.equal(e.lastGlare(), COVER_FROSTED_GLASS_DEFAULTS.glare);
  assert.ok(e.rafQueue.size === 0);

  e.setFrozen(true);
  assert.equal(e.rafQueue.size, 0);

  const r = e.rendererInstances[0];
  e.unmount();
  assert.equal(r.disposed, true);
  assert.equal(e.observers[0].disconnected, true);
  assert.equal(e.resizeObservers[0].disconnected, true);
  assert.equal(e.canvasListeners.size, 0);
  assert.equal(e.documentListeners.size, 0);
});

test('WebGL 创建失败、纹理上传失败、绘制失败或上下文丢失时回落原 DOM 封面', () => {
  const img = new FakeImage('https://example.com/cover.jpg');
  for (const opts of [{ failOnCreate: true }, { failOnUpload: true }, { failOnDraw: true }]) {
    const e = createGlassHarness({ img, ...opts });
    assert.doesNotThrow(() => {
      e.mount();
      e.drainFrames();
    });
    assert.equal(e.api.ready.value, false);
    assert.equal(e.rafQueue.size, 0);
    e.unmount();
  }

  const e = createGlassHarness({ img });
  e.mount();
  e.drainFrames();
  assert.equal(e.api.ready.value, true);
  let prevented = false;
  e.canvasListeners.get('webglcontextlost')({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  assert.equal(e.api.ready.value, false);
  assert.equal(e.rafQueue.size, 0);

  e.canvasListeners.get('webglcontextrestored')();
  e.drainFrames();
  assert.equal(e.rendererInstances.length, 2);
  assert.equal(e.api.ready.value, true);
  e.unmount();
});

test('回归：悬停收敛后原地按下左键，首帧矩阵未变也不会提前停表，跟画整个按压过渡直至结束', () => {
  const img = new FakeImage('https://example.com/cover.jpg');
  const e = createGlassHarness({ img });
  e.mount();
  e.drainFrames();

  // 先进入悬停并让高光亮度和悬停倾角全部收敛、帧循环自停。
  e.attributes.add('data-pressed');
  e.observers[0].cb();
  e.advance(500);
  e.drainFrames();
  assert.equal(e.rafQueue.size, 0);

  const r = e.rendererInstances[0];
  const drawsBeforePress = r.draws.length;

  // 原地按下左键：glare 已在目标值不变，CSS transform 过渡刚触发首帧矩阵仍是旧值。
  e.setTransform(cssRotateMatrix(-7, 7));
  e.surface.setAttribute('data-left-pressed', '');
  e.state.animations = [
    { transitionProperty: 'transform', playState: 'running' },
    { transitionProperty: 'box-shadow', playState: 'running' },
  ];
  e.observers[0].cb();

  // 模拟前 3 帧 computed transform 仍为旧值（合成器未同步/首帧进度 0），随后 300ms 内平滑变化。
  for (let frameIndex = 1; frameIndex <= 20; frameIndex++) {
    e.advance(15);
    if (frameIndex > 3) {
      const ratio = Math.min(1, (frameIndex * 15 - 45) / 255);
      const deg = -7 + (-12 - -7) * ratio;
      e.setTransform(cssRotateMatrix(deg, -deg));
    }
    e.stepFrames(1);
  }
  assert.ok(r.draws.length - drawsBeforePress >= 10, '整个按压过渡期间持续绘制，而不是停在首帧');
  assert.ok(e.rafQueue.size > 0, '过渡未结束时帧循环仍在运行');

  // 过渡结束：transitionend 后补齐最终矩阵并自停；box-shadow 过渡不续命。
  e.setTransform(cssRotateMatrix(-12, 12));
  e.state.animations = [
    { transitionProperty: 'transform', playState: 'finished' },
    { transitionProperty: 'box-shadow', playState: 'running' },
  ];
  e.fireSurface('transitionend', { propertyName: 'transform' });
  e.drainFrames();
  assert.equal(e.rafQueue.size, 0, 'transition 结束后自停，box-shadow 过渡不导致常驻 rAF');

  const lastBasis = r.draws[r.draws.length - 1];
  const expected = scaleCoverGlassTilt(
    coverGlassBasisFromTransform(cssRotateMatrix(-12, 12)),
    COVER_GLASS_TILT_SCALE,
  );
  nearVec(lastBasis.normal, expected.normal);
  const settledDraws = r.draws.length;
  e.advance(500);
  assert.equal(r.draws.length, settledDraws, '停表后鼠标不动不再重绘');
  e.unmount();
});

test('无 getAnimations 环境下回退 transition 事件标记，且不受 box-shadow 过渡干扰', () => {
  const img = new FakeImage('https://example.com/cover.jpg');
  const e = createGlassHarness({ img });
  e.surface.getAnimations = undefined;
  e.mount();
  e.drainFrames();

  const r = e.rendererInstances[0];
  const before = r.draws.length;
  e.fireSurface('transitionrun', { propertyName: 'box-shadow' });
  e.drainFrames();
  assert.equal(e.rafQueue.size, 0, 'box-shadow transitionrun 不触发持续绘制');

  e.fireSurface('transitionrun', { propertyName: 'transform' });
  // 连续 10 帧矩阵字符串完全相同，只要 transition 未 end 帧循环就不能停（矩阵没变的帧跳过重复绘制是允许的）。
  for (let i = 0; i < 10; i++) {
    e.advance(16);
    e.stepFrames(1);
    assert.ok(e.rafQueue.size > 0, `第 ${i + 1} 帧矩阵未变但循环不应停表`);
  }
  const changedTransform = cssRotateMatrix(-10, 11);
  e.setTransform(changedTransform);
  e.stepFrames(1);
  assert.ok(r.draws.length - before >= 2, '矩阵更新时立即绘制新姿态');
  e.fireSurface('transitionend', { propertyName: 'transform' });
  e.drainFrames();
  assert.equal(e.rafQueue.size, 0, 'transitionend 后帧循环停止');
  e.unmount();
});
