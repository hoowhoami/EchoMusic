import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { parse } from 'vue/compiler-sfc';

const source = readFileSync(
  new URL('../src/renderer/views/lyric/AmllMode.vue', import.meta.url),
  'utf8',
);
const { descriptor } = parse(source);
const pressureCode = readFileSync(
  new URL('../src/renderer/views/lyric/composables/useCoverInteraction.ts', import.meta.url),
  'utf8',
);
const sharedCss = readFileSync(
  new URL('../src/renderer/views/lyric/coverInteraction.css', import.meta.url),
  'utf8',
);
const coverSource = readFileSync(
  new URL('../src/renderer/views/lyric/CoverMode.vue', import.meta.url),
  'utf8',
);
const { descriptor: coverDescriptor } = parse(coverSource);
const code = transformSync(pressureCode, { loader: 'ts', format: 'cjs' }).code;

function setup() {
  const properties = new Map();
  const attributes = new Map();
  const surface = {
    style: {
      setProperty: (name, value) => properties.set(name, value),
      removeProperty: (name) => properties.delete(name),
    },
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    // 视觉层不应参与几何换算，否则变形后会产生反馈抖动。
    getBoundingClientRect() {
      throw new Error('不应读取视觉层尺寸');
    },
  };
  const bounds = { left: 100, top: 200, width: 200, height: 200 };
  const host = { getBoundingClientRect: () => bounds };
  const windowListeners = new Map();
  const documentListeners = new Map();
  const hooks = {};
  let reduced = false;
  let now = 0;
  let displayedRotation;
  const document = {
    hidden: false,
    addEventListener: (name, callback) => documentListeners.set(name, callback),
    removeEventListener: (name, callback) => {
      if (documentListeners.get(name) === callback) documentListeners.delete(name);
    },
  };
  const module = { exports: {} };
  const api = runInNewContext(`${code}\nmodule.exports.useCoverInteraction()`, {
    module,
    exports: module.exports,
    require(name) {
      assert.equal(name, 'vue');
      return {
        ref: (value) => ({ value }),
        onMounted: (callback) => {
          hooks.mount = callback;
        },
        onUnmounted: (callback) => {
          hooks.unmount = callback;
        },
      };
    },
    performance: { now: () => now },
    getComputedStyle: () => ({
      rotate: displayedRotation ?? properties.get('--amll-cover-highlight-rotation') ?? '0deg',
    }),
    window: {
      matchMedia: () => ({ matches: reduced }),
      addEventListener: (name, callback) => windowListeners.set(name, callback),
      removeEventListener: (name, callback) => {
        if (windowListeners.get(name) === callback) windowListeners.delete(name);
      },
    },
    document,
  });
  api.coverSurfaceRef.value = surface;
  hooks.mount();
  const pointer = (clientX = 200, clientY = 300, pointerType = 'mouse') => ({
    clientX,
    clientY,
    pointerType,
    currentTarget: host,
    button: -1,
    buttons: 0,
    pressure: 0,
  });
  return {
    ...api,
    properties,
    attributes,
    bounds,
    pointer,
    hooks,
    document,
    windowListeners,
    documentListeners,
    setReduced: (value) => {
      reduced = value;
    },
    advance: (milliseconds) => {
      now += milliseconds;
    },
    setDisplayedRotation: (angle) => {
      displayedRotation = `${angle}deg`;
    },
  };
}

function assertRestored(e) {
  assert.equal(e.attributes.has('data-pressed'), false);
  assert.equal(e.attributes.has('data-pressure-phase'), false);
  assert.equal(e.attributes.has('data-left-pressed'), false);
  assert.equal(e.attributes.has('data-highlight-tracking'), false);
  // 保留最后朝向用于原方向淡出，其余压力与高光状态均已清空。
  assert.equal(
    [...e.properties.keys()].filter((key) => key !== '--amll-cover-highlight-rotation').length,
    0,
  );
}

test('鼠标进入即下压，无需按键或真实压力，中心位置也有效', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  assert.equal(e.attributes.has('data-pressed'), true);
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '0deg');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '0deg');
  assert.doesNotMatch(
    pressureCode,
    /OpeningLyricPlayer|initializePlayer/,
    '封面交互不依赖歌词引擎',
  );
  e.hooks.unmount();
});

test('首次接触立即进入慢速段，紧随其后的移动不会覆盖进入速率', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 400));
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg', '进入时立即写入目标角度');
  e.handleCoverPointerMove(e.pointer(100, 200));
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '-7deg', '首帧移动也立即更新坐标');
  e.advance(239);
  e.handleCoverPointerMove(e.pointer());
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
  e.advance(1);
  e.handleCoverPointerMove(e.pointer(300, 400));
  assert.equal(e.attributes.get('data-pressure-phase'), 'move');
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '-7deg');
  e.hooks.unmount();
});

test('进入窗口不会因内部移动不断延长，移开后重新进入仍走慢速段', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  for (let i = 0; i < 4; i++) {
    e.advance(60);
    e.handleCoverPointerMove(e.pointer(260, 280));
  }
  assert.equal(e.attributes.get('data-pressure-phase'), 'move');
  e.resetCoverPressure();
  e.handleCoverPointerEnter(e.pointer());
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
  e.advance(120);
  e.handleCoverPointerMove(e.pointer());
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
  e.hooks.unmount();
});

test('失焦复位后只有移动事件也能重新开始慢速下压', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  e.advance(300);
  e.handleCoverPointerMove(e.pointer());
  assert.equal(e.attributes.get('data-pressure-phase'), 'move');
  e.windowListeners.get('blur')();
  e.handleCoverPointerMove(e.pointer(300, 400));
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
  e.hooks.unmount();
});

test('进入、内部跟随与离开使用不同速率，动画没有增加延迟', () => {
  const css = sharedCss;
  const entering = css.match(/\.lyric-cover-surface\[data-pressed\]\s*\{([^}]+)\}/)[1];
  const moving = css.match(
    /\.lyric-cover-surface\[data-pressed\]\[data-pressure-phase='move'\]\s*\{([^}]+)\}/,
  )[1];
  const resting = css.match(/\.lyric-cover-surface\s*\{([^}]+)\}/)[1];
  assert.match(entering, /transition-duration: 240ms/);
  assert.match(entering, /cubic-bezier\(0\.25, 0\.46, 0\.45, 0\.94\)/);
  assert.match(moving, /transition-duration: 120ms/);
  assert.match(resting, /transform 320ms/);
  assert.doesNotMatch(css, /transition-delay/);
  assert.doesNotMatch(pressureCode, /setTimeout|requestAnimationFrame/);
});

test('左键按下加深倾角，松开立即恢复悬停幅度', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 400));
  e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '-12deg');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '12deg');
  assert.equal(e.attributes.has('data-left-pressed'), true);
  e.handleCoverPointerUp({ ...e.pointer(300, 400), button: 0 });
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '-7deg');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg');
  assert.equal(e.attributes.has('data-left-pressed'), false);
  assert.equal(e.attributes.has('data-pressed'), true, '松开后仍保留悬停下压');
  e.hooks.unmount();
});

test('进入动画中按下与快速反复松按可以立即打断，不等待进入段结束', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 400));
  e.advance(40);
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
  for (let i = 0; i < 3; i++) {
    e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
    assert.equal(e.attributes.get('data-pressure-phase'), 'press');
    assert.equal(e.properties.get('--amll-cover-rotate-y'), '12deg');
    e.advance(10);
    e.handleCoverPointerUp({ ...e.pointer(300, 400), button: 0 });
    assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg');
    assert.equal(e.attributes.get('data-pressure-phase'), 'move');
    e.handleCoverPointerMove(e.pointer(300, 400));
    assert.equal(e.attributes.get('data-pressure-phase'), 'move', '后续移动不恢复旧进入段');
  }
  e.advance(1000);
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg', '没有旧动画完成回调覆盖新目标');
  e.hooks.unmount();
});

test('左键按下独立使用慢速过渡，初期移动不抢占速率且仍立即更新坐标', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 400));
  e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
  assert.equal(e.attributes.get('data-pressure-phase'), 'press');
  e.advance(100);
  e.handleCoverPointerMove({ ...e.pointer(100, 200), buttons: 1 });
  assert.equal(e.attributes.get('data-pressure-phase'), 'press');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '-12deg');
  e.advance(199);
  e.handleCoverPointerMove({ ...e.pointer(100, 200), buttons: 1 });
  assert.equal(e.attributes.get('data-pressure-phase'), 'press');
  e.advance(1);
  e.handleCoverPointerMove({ ...e.pointer(100, 200), buttons: 1 });
  assert.equal(e.attributes.get('data-pressure-phase'), 'move');
  e.hooks.unmount();
});

test('左键按下的慢速段可被松开立即打断，再次按下重新柔和过渡', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 400));
  e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
  e.advance(50);
  e.handleCoverPointerUp({ ...e.pointer(300, 400), button: 0 });
  assert.equal(e.attributes.get('data-pressure-phase'), 'move');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg');
  e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
  e.advance(299);
  e.handleCoverPointerMove({ ...e.pointer(300, 400), buttons: 1 });
  assert.equal(e.attributes.get('data-pressure-phase'), 'press');
  e.hooks.unmount();
});

test('按下速率放慢但悬停、内部跟随与松开速率不变，也未增加延迟', () => {
  const css = sharedCss;
  const pressing = css.match(
    /\.lyric-cover-surface\[data-pressed\]\[data-pressure-phase='press'\]\s*\{([^}]+)\}/,
  )[1];
  assert.match(pressing, /transition-duration: 300ms/);
  assert.match(pressing, /cubic-bezier\(0\.25, 0\.46, 0\.45, 0\.94\)/);
  assert.doesNotMatch(pressing, /transform:|box-shadow:/);
  assert.doesNotMatch(css, /transition-delay/);
});

test('按住左键移动按位置加深倾斜，按钮位掩码兼容左右键同时按住', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
  e.handleCoverPointerMove({ ...e.pointer(100, 200), buttons: 3 });
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '12deg');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '-12deg');
  e.handleCoverPointerMove({ ...e.pointer(100, 200), buttons: 2 });
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '7deg', '左键松开但右键仍按住也恢复');
  assert.equal(e.attributes.has('data-left-pressed'), false);
  e.hooks.unmount();
});

test('右键与中键不加深倾斜或打断慢速进入', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 400));
  for (const [button, buttons] of [
    [1, 4],
    [2, 2],
  ]) {
    e.handleCoverPointerDown({ ...e.pointer(300, 400), button, buttons });
    e.handleCoverPointerUp({ ...e.pointer(300, 400), button });
    assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg');
    assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
    assert.equal(e.attributes.has('data-left-pressed'), false);
  }
  e.hooks.unmount();
});

test('按住时移开、失焦、取消或卸载清除加深状态，重新进入无残留', () => {
  const e = setup();
  for (const reset of [e.resetCoverPressure, e.windowListeners.get('blur')]) {
    e.handleCoverPointerEnter(e.pointer(300, 400));
    e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
    reset();
    assertRestored(e);
    e.handleCoverPointerEnter(e.pointer(300, 400));
    assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg');
    assert.equal(e.attributes.get('data-pressure-phase'), 'enter');
  }
  e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
  e.hooks.unmount();
  assertRestored(e);
});

test('触摸按下与减弱动态效果不会启用左键倾斜', () => {
  const e = setup();
  e.handleCoverPointerDown({ ...e.pointer(300, 400, 'touch'), button: 0, buttons: 1 });
  assertRestored(e);
  e.setReduced(true);
  e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
  assertRestored(e);
  e.hooks.unmount();
});

test('左键轻微增加整体下压并共用倾斜过渡，CSS 原生过渡可以从当前姿态重定向', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 400));
  const hoverKeys = [...e.properties.keys()];
  e.handleCoverPointerDown({ ...e.pointer(300, 400), button: 0, buttons: 1 });
  assert.deepEqual([...e.properties.keys()], hoverKeys);
  const css = sharedCss;
  const pressed = css.match(/\.lyric-cover-surface\[data-pressed\]\s*\{([^}]+)\}/)[1];
  assert.match(pressed, /translateZ\(-12px\)/);
  assert.match(pressed, /scale\(0\.97\)/);
  const leftPressed = css.match(
    /\.lyric-cover-surface\[data-pressed\]\[data-left-pressed\]\s*\{([^}]+)\}/,
  )[1];
  assert.match(leftPressed, /translateZ\(-16px\)/);
  assert.match(leftPressed, /scale\(0\.965\)/);
  assert.match(leftPressed, /rotateX\(var\(--amll-cover-rotate-x, 0deg\)\)/);
  assert.match(leftPressed, /rotateY\(var\(--amll-cover-rotate-y, 0deg\)\)/);
  assert.doesNotMatch(leftPressed, /transition/, '下压和倾斜共用同一段 transform 过渡');
  assert.doesNotMatch(pressureCode, /\.animate\(|transitionend|setTimeout|setPointerCapture/);
  e.hooks.unmount();
});

test('左键整体下压使用 300ms，松开与倾斜同步使用 120ms 并可中途打断', () => {
  const e = setup();
  // 中心没有倾角，仍通过左键状态触发少量整体下压。
  e.handleCoverPointerEnter(e.pointer());
  e.handleCoverPointerDown({ ...e.pointer(), button: 0, buttons: 1 });
  assert.equal(e.attributes.has('data-left-pressed'), true);
  assert.equal(e.attributes.get('data-pressure-phase'), 'press');
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '0deg');
  e.advance(50);
  e.handleCoverPointerUp({ ...e.pointer(), button: 0 });
  assert.equal(e.attributes.has('data-left-pressed'), false);
  assert.equal(e.attributes.has('data-pressed'), true);
  assert.equal(e.attributes.get('data-pressure-phase'), 'move');
  const css = sharedCss;
  const pressing = css.match(
    /\.lyric-cover-surface\[data-pressed\]\[data-pressure-phase='press'\]\s*\{([^}]+)\}/,
  )[1];
  const moving = css.match(
    /\.lyric-cover-surface\[data-pressed\]\[data-pressure-phase='move'\]\s*\{([^}]+)\}/,
  )[1];
  assert.match(pressing, /transition-duration: 300ms/);
  assert.match(moving, /transition-duration: 120ms/);
  assert.match(css, /transform 320ms/);
  assert.doesNotMatch(css, /transition-delay/);
  e.hooks.unmount();
});

test('减弱动态效果覆盖左键下压样式，避免更高优先级的 transform 残留', () => {
  const css = sharedCss;
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /\.lyric-cover-surface\[data-pressed\]\[data-left-pressed\]\s*\{/);
  assert.match(reduced, /transform: none/);
  assert.match(reduced, /transition: none/);
});

test('高光强度取决于倾斜率，中心无高光，偏离中心时增强并向抬起侧偏移', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  assert.equal(Number(e.properties.get('--amll-cover-highlight-opacity')), 0);
  e.handleCoverPointerMove(e.pointer(250, 300));
  const mild = Number(e.properties.get('--amll-cover-highlight-opacity'));
  assert.ok(mild > 0);
  e.handleCoverPointerMove(e.pointer(300, 300));
  const strong = Number(e.properties.get('--amll-cover-highlight-opacity'));
  assert.ok(strong > mild);
  assert.ok(Math.abs(strong - (7 / 12) * 0.6) < 1e-8);
  assert.equal(e.properties.get('--amll-cover-highlight-x'), '-10.5%');
  assert.equal(e.properties.get('--amll-cover-highlight-y'), '0%');
  e.handleCoverPointerMove(e.pointer(100, 300));
  assert.equal(e.properties.get('--amll-cover-highlight-x'), '10.5%');
  assert.equal(Number(e.properties.get('--amll-cover-highlight-opacity')), strong);
  e.hooks.unmount();
});

test('左键加深倾斜时同步增强折射，松开立即恢复目标并支持连续打断', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 300));
  const hover = Number(e.properties.get('--amll-cover-highlight-opacity'));
  for (let i = 0; i < 3; i++) {
    e.handleCoverPointerDown({ ...e.pointer(300, 300), button: 0, buttons: 1 });
    assert.equal(Number(e.properties.get('--amll-cover-highlight-opacity')), 0.6);
    assert.equal(e.properties.get('--amll-cover-highlight-x'), '-18%');
    assert.equal(e.attributes.get('data-pressure-phase'), 'press');
    e.advance(30);
    e.handleCoverPointerUp({ ...e.pointer(300, 300), button: 0 });
    assert.equal(Number(e.properties.get('--amll-cover-highlight-opacity')), hover);
    assert.equal(e.properties.get('--amll-cover-highlight-x'), '-10.5%');
    assert.equal(e.attributes.get('data-pressure-phase'), 'move');
  }
  e.resetCoverPressure();
  assertRestored(e);
  e.hooks.unmount();
});

test('折射强度和位移限制在安全范围，斜角与越界不会过曝或产生无效值', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  e.handleCoverPointerDown({ ...e.pointer(900, -500), button: 0, buttons: 1 });
  assert.equal(Number(e.properties.get('--amll-cover-highlight-opacity')), 0.6);
  assert.equal(e.properties.get('--amll-cover-highlight-x'), '-18%');
  assert.equal(e.properties.get('--amll-cover-highlight-y'), '18%');
  assert.equal(e.properties.get('--amll-cover-highlight-rotation'), '-45deg');
  e.hooks.unmount();
  assertRestored(e);
});

test('各象限进入时直接定向，退出保留方向，不会大幅转回零度', () => {
  const e = setup();
  for (const [x, y, expected] of [
    [100, 200, -135],
    [300, 200, -45],
    [300, 400, 45],
    [100, 400, 135],
  ]) {
    e.handleCoverPointerEnter(e.pointer(x, y));
    const angle = parseFloat(e.properties.get('--amll-cover-highlight-rotation'));
    assert.ok(Math.abs(angle - expected) < 1e-8);
    assert.equal(e.attributes.has('data-highlight-tracking'), false);
    e.handleCoverPointerMove(e.pointer(x, y));
    assert.equal(
      e.attributes.has('data-highlight-tracking'),
      false,
      '紧随进入的移动不触发大幅旋转',
    );
    e.resetCoverPressure();
    assert.equal(parseFloat(e.properties.get('--amll-cover-highlight-rotation')), angle);
    assertRestored(e);
  }
  e.hooks.unmount();
});

test('内部旋转被离开打断时冻结实际显示角度，而不是跳到目标角度', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 300));
  e.advance(240);
  e.handleCoverPointerMove(e.pointer(100, 400));
  assert.equal(e.attributes.has('data-highlight-tracking'), true);
  assert.equal(parseFloat(e.properties.get('--amll-cover-highlight-rotation')), 135);
  e.setDisplayedRotation(42);
  e.resetCoverPressure();
  assert.equal(parseFloat(e.properties.get('--amll-cover-highlight-rotation')), 42);
  assertRestored(e);
  e.hooks.unmount();
});

test('按住左键进入也直接定向，内部左键交互仍可平滑旋转', () => {
  const e = setup();
  e.handleCoverPointerEnter({ ...e.pointer(100, 200), buttons: 1 });
  assert.equal(e.attributes.get('data-pressure-phase'), 'press');
  assert.equal(e.attributes.has('data-highlight-tracking'), false);
  e.advance(50);
  e.handleCoverPointerMove({ ...e.pointer(100, 200), buttons: 1 });
  assert.equal(e.attributes.has('data-highlight-tracking'), false);
  e.handleCoverPointerUp({ ...e.pointer(100, 200), button: 0 });
  assert.equal(e.attributes.has('data-highlight-tracking'), true);
  e.hooks.unmount();
});

test('方向独立于位置和形状，只有内部跟随样式启用角度过渡', () => {
  const css = sharedCss;
  const base = css.match(/\.lyric-cover-surface::after\s*\{([\s\S]*?)\n\}/)[1];
  const properties = base.match(/transition-property:([^;]+);/)[1];
  assert.doesNotMatch(properties, /rotate|transform/);
  assert.match(base, /rotate: var\(--amll-cover-highlight-rotation, 0deg\)/);
  const tracking = css.match(/\[data-highlight-tracking\]::after\s*\{([^}]+)\}/)[1];
  assert.match(tracking, /transition-property: translate, scale, opacity, rotate/);
  assert.doesNotMatch(css, /transition-delay/);
});

test('高光随完整倾斜方向变化，不再局限于固定斜线角度', () => {
  const e = setup();
  for (const [x, y, direction] of [
    [300, 300, 0],
    [300, 400, 45],
    [200, 400, 90],
    [100, 400, 135],
    [100, 300, 180],
  ]) {
    e.handleCoverPointerMove(e.pointer(x, y));
    const actual = parseFloat(e.properties.get('--amll-cover-highlight-rotation'));
    assert.ok(Math.abs(actual - direction) < 1e-8);
  }
  e.hooks.unmount();
});

test('高光跨越正负 180 度走最短方向，接近中心保留方向并淡出', () => {
  const e = setup();
  const atAngle = (angle) =>
    e.pointer(
      200 + Math.cos((angle * Math.PI) / 180) * 80,
      300 + Math.sin((angle * Math.PI) / 180) * 80,
    );
  e.handleCoverPointerEnter(atAngle(179));
  const before = parseFloat(e.properties.get('--amll-cover-highlight-rotation'));
  e.handleCoverPointerMove(atAngle(-179));
  const after = parseFloat(e.properties.get('--amll-cover-highlight-rotation'));
  assert.ok(Math.abs(after - before - 2) < 1e-8);
  e.handleCoverPointerMove(e.pointer());
  assert.equal(parseFloat(e.properties.get('--amll-cover-highlight-rotation')), after);
  assert.equal(Number(e.properties.get('--amll-cover-highlight-opacity')), 0);
  e.handleCoverPointerMove(e.pointer(200.01, 299.99));
  assert.equal(parseFloat(e.properties.get('--amll-cover-highlight-rotation')), after);
  e.hooks.unmount();
});

test('倾斜率改变光斑形状，保留用户设置的 0.60 强度并正确复位', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  assert.equal(Number(e.properties.get('--amll-cover-highlight-scale-x')), 1);
  assert.equal(Number(e.properties.get('--amll-cover-highlight-scale-y')), 1);
  e.handleCoverPointerDown({ ...e.pointer(300, 300), button: 0, buttons: 1 });
  assert.equal(Number(e.properties.get('--amll-cover-highlight-scale-x')), 1.22);
  assert.equal(Number(e.properties.get('--amll-cover-highlight-scale-y')), 0.88);
  assert.equal(Number(e.properties.get('--amll-cover-highlight-opacity')), 0.6);
  e.resetCoverPressure();
  assertRestored(e);
  e.hooks.unmount();
});

test('折射层覆盖静态与动态封面、不拦截指针，并继承倾斜过渡速率与缓动', () => {
  const css = sharedCss;
  const highlight = css.match(/\.lyric-cover-surface::after\s*\{([\s\S]*?)\n\}/)[1];
  assert.match(highlight, /position: absolute/);
  assert.match(highlight, /z-index: 1/);
  assert.match(highlight, /pointer-events: none/);
  assert.match(highlight, /radial-gradient/);
  assert.equal((highlight.match(/radial-gradient/g) || []).length, 3);
  assert.doesNotMatch(highlight, /linear-gradient/);
  assert.match(highlight, /scale: var\(--amll-cover-highlight-scale-x/);
  assert.match(highlight, /rotate: var\(--amll-cover-highlight-rotation/);
  assert.match(highlight, /mix-blend-mode: screen/);
  assert.match(highlight, /transition-property: translate, scale, opacity;/);
  assert.match(highlight, /transition-duration: inherit/);
  assert.match(highlight, /transition-timing-function: inherit/);
  assert.match(css, /opacity: var\(--amll-cover-highlight-opacity, 0\)/);
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /\.lyric-cover-surface\[data-pressed\]::after\s*\{\s*opacity: 0;/);
  assert.doesNotMatch(pressureCode, /requestAnimationFrame|setTimeout/);
});

test('随鼠标位置向对应边缘下压，倾角收拢到七度', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(300, 400));
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '-7deg');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg');
  e.handleCoverPointerEnter(e.pointer(100, 200));
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '7deg');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '-7deg');
  e.handleCoverPointerEnter(e.pointer(900, -500));
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '7deg');
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg');
  e.hooks.unmount();
});

test('移开后清空压力与倾角，再次进入可重新触发', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer(280, 220));
  e.resetCoverPressure();
  assertRestored(e);
  e.handleCoverPointerEnter(e.pointer());
  assert.equal(e.attributes.has('data-pressed'), true);
  e.hooks.unmount();
});

test('触摸与减弱动态效果不触发下压，并清除旧状态', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  e.handleCoverPointerEnter(e.pointer(200, 300, 'touch'));
  assertRestored(e);
  e.handleCoverPointerEnter(e.pointer());
  e.setReduced(true);
  e.handleCoverPointerEnter(e.pointer());
  assertRestored(e);
  e.hooks.unmount();
});

test('窗口失焦、页面隐藏与卸载恢复封面并清理监听', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  e.windowListeners.get('blur')();
  assertRestored(e);
  e.handleCoverPointerEnter(e.pointer());
  e.document.hidden = true;
  e.documentListeners.get('visibilitychange')();
  assertRestored(e);
  e.document.hidden = false;
  e.handleCoverPointerEnter(e.pointer());
  e.hooks.unmount();
  assertRestored(e);
  assert.equal(e.windowListeners.size, 0);
  assert.equal(e.documentListeners.size, 0);
});

test('不可测量尺寸与尚未挂载的视觉层安全跳过', () => {
  const e = setup();
  e.handleCoverPointerEnter(e.pointer());
  e.bounds.width = 0;
  e.handleCoverPointerEnter(e.pointer());
  assertRestored(e);
  e.coverSurfaceRef.value = null;
  assert.doesNotThrow(() => e.handleCoverPointerEnter(e.pointer()));
  assert.doesNotThrow(() => e.hooks.unmount());
});

test('普通封面和 AM 共用同一套交互与高光样式，绑定全部指针事件', () => {
  for (const [componentSource, currentDescriptor, hostClass, surfaceClass] of [
    [source, descriptor, 'amll-cover-wrapper', 'amll-cover-surface'],
    [coverSource, coverDescriptor, 'cover-wrapper', 'cover-surface'],
  ]) {
    assert.match(
      componentSource,
      /import\s+\{\s*useCoverInteraction\s*\}\s+from '\.\/composables\/useCoverInteraction'/,
    );
    assert.match(componentSource, /import '\.\/coverInteraction\.css'/);
    assert.match(componentSource, /\}\s*=\s*useCoverInteraction\(\)/);
    const template = currentDescriptor.template.content;
    assert.ok(template.includes(`class="${hostClass}"`));
    assert.match(template, /data-lyric-cover/);
    assert.ok(template.includes(`class="${surfaceClass} lyric-cover-surface"`));
    assert.match(template, /ref="coverSurfaceRef"/);
    for (const [event, handler] of [
      ['pointerenter', 'handleCoverPointerEnter'],
      ['pointermove', 'handleCoverPointerMove'],
      ['pointerdown', 'handleCoverPointerDown'],
      ['pointerup', 'handleCoverPointerUp'],
      ['pointerleave', 'resetCoverPressure'],
      ['pointercancel', 'resetCoverPressure'],
    ]) {
      assert.ok(template.includes(`@${event}="${handler}"`));
    }
    const localCss = currentDescriptor.styles[0].content;
    const hostStyle = localCss.match(new RegExp(`\\.${hostClass}\\s*\\{([^}]+)\\}`))[1];
    assert.doesNotMatch(hostStyle, /transform|overflow|box-shadow/);
    assert.match(hostStyle, /aspect-ratio: 1/);
    assert.doesNotMatch(localCss, /\.lyric-cover-surface\s*\{/);
    assert.match(template, /<DynamicAlbumCover/);
    assert.match(template, /:enabled="settings.dynamicAlbumCover"/);
    assert.match(template, /:active="playerStore.isPlaying"/);
  }
});

test('模板在固定外层绑定进出与取消事件，形变仅作用于内层封面', () => {
  const template = descriptor.template.content;
  assert.match(template, /class="amll-cover-wrapper"\s+data-lyric-cover/);
  assert.match(template, /@pointerenter="handleCoverPointerEnter"/);
  assert.match(template, /@pointermove="handleCoverPointerMove"/);
  assert.match(template, /@pointerleave="resetCoverPressure"/);
  assert.match(template, /@pointercancel="resetCoverPressure"/);
  assert.match(template, /@pointerdown="handleCoverPointerDown"/);
  assert.match(template, /@pointerup="handleCoverPointerUp"/);
  assert.doesNotMatch(template, /@mousedown/);
  assert.match(
    template,
    /<div ref="coverSurfaceRef" class="amll-cover-surface lyric-cover-surface">\s*<DynamicAlbumCover/,
  );
  const css = sharedCss;
  const hostStyle = descriptor.styles[0].content.match(/\.amll-cover-wrapper\s*\{([^}]+)\}/)[1];
  assert.doesNotMatch(hostStyle, /transform|overflow|box-shadow/);
  assert.match(css, /pointer-events: none/);
  assert.match(css, /translateZ\(-12px\)/);
  assert.match(css, /scale\(0\.97\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});
