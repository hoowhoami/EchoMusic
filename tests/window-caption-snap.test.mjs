import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { parse } from 'vue/compiler-sfc';
import { supportsWindowSnapLayouts } from '../src/shared/windowFrame.ts';

// 在宿主 realm 求值，避免 vm 上下文不同原型导致 deepStrictEqual 误判。
const loadTsModule = (relativePath, mocks) => {
  const code = transformSync(readFileSync(new URL(relativePath, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  const module = { exports: {} };
  const requireMock = (name) => {
    if (name in mocks) return mocks[name];
    throw new Error(`Unexpected dependency: ${name}`);
  };
  new Function('require', 'module', 'exports', 'process', code)(
    requireMock,
    module,
    module.exports,
    { platform: 'win32' },
  );
  return module.exports;
};

const mainMocksBase = () => {
  const listeners = new Map();
  return {
    listeners,
    mocks: {
      electron: {
        BrowserWindow: {
          fromWebContents: (webContents) => webContents?.__browserWindow ?? null,
        },
        screen: {
          dipToScreenPoint: (point) => ({
            x: Math.round(point.x),
            y: Math.round(point.y),
          }),
        },
      },
      '../logger': { default: { warn() {} }, warn() {} },
      '../ipc/registry': {
        ipcRegistry: {
          registerListener: (channel, fn) => listeners.set(channel, fn),
        },
      },
      '../native/platform': { getNativeWindowCaption: () => null },
      '../native/handle': { nativeWindowHandle: () => '987654' },
    },
  };
};

const loadMainModule = () => {
  const base = mainMocksBase();
  const mod = loadTsModule('../src/main/window/captionSupport.ts', base.mocks, {
    log: { warn() {} },
  });
  return { mod, listeners: base.listeners };
};

test('supportsWindowSnapLayouts matches Next Win11 build threshold and Windows scope', () => {
  assert.equal(supportsWindowSnapLayouts('win32', 19045), false);
  assert.equal(supportsWindowSnapLayouts('win32', 21999), false);
  assert.equal(supportsWindowSnapLayouts('win32', 22000), true);
  assert.equal(supportsWindowSnapLayouts('win32', 22631), true);
  assert.equal(supportsWindowSnapLayouts('win32', 26100), true);
  assert.equal(supportsWindowSnapLayouts('win32', NaN), false);
  assert.equal(supportsWindowSnapLayouts('linux', 26100), false);
  assert.equal(supportsWindowSnapLayouts('darwin', 26100), false);
});

test('sanitizeCaptionSnapPayload keeps only finite positive rects and caps count', () => {
  const { mod } = loadMainModule();
  assert.equal(mod.sanitizeCaptionSnapPayload(null), null);
  assert.equal(mod.sanitizeCaptionSnapPayload({}), null);
  assert.equal(mod.sanitizeCaptionSnapPayload({ rects: 'bad' }), null);

  const rects = [
    { left: 1, top: 2, right: 5, bottom: 8 },
    { left: 10, top: 2, right: 5, bottom: 8 }, // right < left
    { left: 1, top: 2, right: 5, bottom: 2 }, // bottom == top
    { left: 0, top: 0, right: NaN, bottom: 5 },
    { left: 0, top: 0, right: Infinity, bottom: 5 },
    { left: '1', top: 0, right: 5, bottom: 5 },
    ...Array.from({ length: 20 }, (_, i) => ({
      left: i * 20,
      top: 0,
      right: i * 20 + 10,
      bottom: 10,
    })),
  ];
  const parsed = mod.sanitizeCaptionSnapPayload({ rects, interactionSuspended: true });
  assert.equal(parsed.interactionSuspended, true);
  assert.equal(parsed.rects.length, 16);
  assert.deepEqual(parsed.rects[0], { left: 1, top: 2, right: 5, bottom: 8 });
  assert.equal(parsed.rects[1].left, 0);
  assert.equal(parsed.rects[2].left, 20);
  assert.equal(mod.sanitizeCaptionSnapPayload({ rects: [] }).interactionSuspended, false);
});

test('computeCaptionPhysicalRects applies content origin and zoom before dipToScreen', () => {
  const { mod } = loadMainModule();
  const physical = mod.computeCaptionPhysicalRects(
    { x: 100, y: 200, width: 800, height: 600 },
    1.5,
    [{ left: 10, top: 4, right: 34, bottom: 38 }],
    (point) => ({ x: Math.round(point.x * 1.25), y: Math.round(point.y * 1.25) }),
  );
  // screenDip.x = 100 + 10*1.5 = 115, right = 100 + 34*1.5 = 151；y = 200+6=206, bottom = 200+57=257
  assert.deepEqual(physical, [{ left: 144, top: 258, right: 189, bottom: 321 }]);
  // 非法 zoom 回退为 1
  const fallback = mod.computeCaptionPhysicalRects(
    { x: 10, y: 20, width: 400, height: 300 },
    0,
    [{ left: 1, top: 2, right: 11, bottom: 22 }],
    (point) => ({ x: point.x, y: point.y }),
  );
  assert.deepEqual(fallback, [{ left: 11, top: 22, right: 21, bottom: 42 }]);
});

class FakeMainWindow extends EventEmitter {
  constructor(id = 77) {
    super();
    this.id = id;
    this.destroyed = false;
    this.maximized = false;
    this.maximizable = true;
    this.fullscreen = false;
    this.zoom = 1;
    this.maximizeCalls = 0;
    this.unmaximizeCalls = 0;
    this.mainFrame = { frameId: 1 };
    this.webContents = new EventEmitter();
    this.webContents.__browserWindow = this;
    this.webContents.mainFrame = this.mainFrame;
    this.webContents.isDestroyed = () => this.destroyed;
    this.webContents.getZoomFactor = () => this.zoom;
  }
  isDestroyed() {
    return this.destroyed;
  }
  isMaximized() {
    return this.maximized;
  }
  isMaximizable() {
    return this.maximizable;
  }
  isFullScreen() {
    return this.fullscreen;
  }
  getContentBounds() {
    return { x: 100, y: 50, width: 800, height: 600 };
  }
  maximize() {
    this.maximizeCalls++;
    this.maximized = true;
  }
  unmaximize() {
    this.unmaximizeCalls++;
    this.maximized = false;
  }
}

test('main controller installs native subclass, bridges menu commands and cleans up without blocking native menus', () => {
  const { mod, listeners } = loadMainModule();
  const native = {
    installs: [],
    updates: [],
    uninstalls: [],
    menuCallback: null,
    installWindowCaption(handle, snapLayouts, emulatedMaximize, onSysMaximize) {
      this.installs.push([handle, snapLayouts, emulatedMaximize]);
      this.menuCallback = onSysMaximize;
      return true;
    },
    updateWindowCaption(handle, rects, maximized, fullscreen, interactionSuspended) {
      this.updates.push({ handle, rects, maximized, fullscreen, interactionSuspended });
      return true;
    },
    uninstallWindowCaption(handle) {
      this.uninstalls.push(handle);
      return true;
    },
  };
  let fullscreen = false;
  const win = new FakeMainWindow(123);
  win.webContents.__browserWindow = win;

  const controller = mod.installWindowCaptionSupport(win, {
    native,
    isFullscreen: () => fullscreen,
    snapLayouts: true,
  });

  assert.deepEqual(native.installs, [['987654', true, false]]);
  // 能力只在原生安装成功后登记，供 window:frame-state 下发
  assert.equal(mod.isWindowCaptionSnapLayoutsActive(win), true);
  assert.equal(native.updates.length, 1);
  assert.equal(listeners.has('window:caption-snap-state'), true);
  // 绝不注册会拦截系统右键菜单的 system-context-menu 监听。
  assert.equal(win.listenerCount('system-context-menu'), 0);

  controller.updateFromRenderer({
    rects: [{ left: 10, top: 5, right: 44, bottom: 39 }],
    interactionSuspended: false,
  });
  let last = native.updates.at(-1);
  assert.deepEqual(last.rects, [{ left: 110, top: 55, right: 144, bottom: 89 }]);
  assert.equal(last.maximized, false);

  // 非法 IPC 负载不触发原生更新
  const updateCount = native.updates.length;
  controller.updateFromRenderer({ rects: [{ left: 0, top: 0, right: -1, bottom: 5 }] });
  assert.equal(native.updates.length, updateCount + 1); // 过滤非法项后传空数组
  assert.deepEqual(native.updates.at(-1).rects, []);
  const validCount = native.updates.length;
  controller.updateFromRenderer('garbage');
  assert.equal(native.updates.length, validCount);

  // IPC sender 与 mainFrame 校验
  const ipcListener = listeners.get('window:caption-snap-state');
  ipcListener(
    { sender: win.webContents, senderFrame: win.mainFrame },
    { rects: [{ left: 1, top: 1, right: 5, bottom: 6 }], interactionSuspended: true },
  );
  assert.equal(native.updates.at(-1).interactionSuspended, true);
  const beforeForeign = native.updates.length;
  const otherWin = new FakeMainWindow(456);
  ipcListener(
    { sender: otherWin.webContents, senderFrame: otherWin.mainFrame },
    { rects: [{ left: 1, top: 1, right: 5, bottom: 6 }], interactionSuspended: false },
  );
  ipcListener(
    { sender: win.webContents, senderFrame: {} },
    { rects: [{ left: 1, top: 1, right: 5, bottom: 6 }], interactionSuspended: false },
  );
  assert.equal(native.updates.length, beforeForeign);

  // 菜单最大化/还原回调：调用 Electron API 一次；error 参数非空时不动作
  native.menuCallback(null, false);
  assert.equal(win.maximizeCalls, 1);
  native.menuCallback(null, false); // 已最大化时不重复 maximize
  assert.equal(win.maximizeCalls, 1);
  native.menuCallback(null, true);
  assert.equal(win.unmaximizeCalls, 1);
  native.menuCallback(new Error('boom'), false);
  assert.equal(win.maximizeCalls, 1);

  // 透明窗口没有 WS_MAXIMIZEBOX，isMaximizable 为 false 时菜单「最大化」仍走模拟最大化
  win.maximizable = false;
  native.menuCallback(null, false);
  assert.equal(win.maximizeCalls, 2);
  win.maximizable = true;

  // 主进程窗口状态变化与全屏函数值变化同步原生
  win.maximized = true;
  fullscreen = true;
  win.emit('enter-full-screen');
  last = native.updates.at(-1);
  assert.equal(last.maximized, true);
  assert.equal(last.fullscreen, true);

  // 同文档导航（哈希路由 pushState / replaceState / 后退）不清空：渲染层对相同负载去重，不会重发
  controller.updateFromRenderer({
    rects: [{ left: 10, top: 5, right: 44, bottom: 39 }],
    interactionSuspended: false,
  });
  const beforeInPlace = native.updates.length;
  win.webContents.emit('did-start-navigation', {}, '#/search', true, true);
  win.webContents.emit('did-start-navigation', {}, 'https://frame', false, false);
  assert.equal(native.updates.length, beforeInPlace);
  assert.deepEqual(native.updates.at(-1).rects, [{ left: 110, top: 55, right: 144, bottom: 89 }]);

  // 整页重新加载才清空旧页面按钮缓存
  win.webContents.emit('did-start-navigation', {}, 'index.html', false, true);
  assert.deepEqual(native.updates.at(-1).rects, []);

  controller.dispose();
  assert.deepEqual(native.uninstalls, ['987654']);
  assert.equal(mod.isWindowCaptionSnapLayoutsActive(win), false);
  assert.equal(win.listenerCount('resize'), 0);
  assert.equal(win.webContents.listenerCount('did-start-navigation'), 0);
  controller.dispose();
  assert.deepEqual(native.uninstalls, ['987654']);
  const afterDisposeUpdates = native.updates.length;
  controller.updateFromRenderer({
    rects: [{ left: 10, top: 5, right: 44, bottom: 39 }],
    interactionSuspended: false,
  });
  assert.equal(native.updates.length, afterDisposeUpdates);
});

test('toggleWindowMaximize is the shared switch for caption button and native menu commands', () => {
  const { mod } = loadMainModule();
  const win = new FakeMainWindow(314);
  win.maximizable = false;
  // 省略 restore：按当前状态切换；透明窗口 isMaximizable 为 false 也照样最大化
  mod.toggleWindowMaximize(win);
  assert.equal(win.maximized, true);
  assert.equal(win.maximizeCalls, 1);
  mod.toggleWindowMaximize(win);
  assert.equal(win.maximized, false);
  assert.equal(win.unmaximizeCalls, 1);
  // 显式 restore：与最大化状态一致时不重复调用
  mod.toggleWindowMaximize(win, false);
  assert.equal(win.maximizeCalls, 2);
  mod.toggleWindowMaximize(win, false);
  assert.equal(win.maximizeCalls, 2);
  mod.toggleWindowMaximize(win, true);
  assert.equal(win.unmaximizeCalls, 2);
  // 已销毁窗口不动作
  win.destroyed = true;
  mod.toggleWindowMaximize(win);
  assert.equal(win.maximizeCalls, 2);
});

test('窗口 closed 与菜单异步回调竞态遇到 Object has been destroyed 时绝不向外抛异常', () => {
  const { mod } = loadMainModule();
  const native = {
    installs: [],
    uninstalls: [],
    menuCallback: null,
    installWindowCaption(handle, _snap, _emulated, cb) {
      this.installs.push(handle);
      this.menuCallback = cb;
      return true;
    },
    updateWindowCaption() {
      return true;
    },
    uninstallWindowCaption(handle) {
      this.uninstalls.push(handle);
      return true;
    },
  };

  // 场景 1：closed 时 win.webContents getter、win.id、webContents.off 全部失效抛错。
  const win = new FakeMainWindow(789);
  const webContents = win.webContents;
  mod.installWindowCaptionSupport(win, { native, snapLayouts: true });

  // 菜单已关闭、异步回调执行前窗口正在销毁：isMaximized / maximize 抛销毁错误也应被吞掉。
  win.isMaximized = () => {
    throw new Error('Object has been destroyed');
  };
  win.maximize = () => {
    throw new Error('Object has been destroyed');
  };
  assert.doesNotThrow(() => native.menuCallback(null, false));
  win.maximize = FakeMainWindow.prototype.maximize.bind(win);
  assert.doesNotThrow(() => native.menuCallback(null, true));

  win.isDestroyed = () => true;
  webContents.isDestroyed = () => true;
  webContents.off = () => {
    throw new Error('Object has been destroyed');
  };
  win.getContentBounds = () => {
    throw new Error('Object has been destroyed');
  };
  Object.defineProperty(win, 'webContents', {
    get() {
      throw new Error('Object has been destroyed');
    },
  });
  Object.defineProperty(win, 'id', {
    get() {
      throw new Error('Object has been destroyed');
    },
  });

  assert.doesNotThrow(() => win.emit('move'));
  assert.doesNotThrow(() => win.emit('resize'));
  assert.doesNotThrow(() => win.emit('closed'));
  assert.doesNotThrow(() => win.emit('closed'));
  assert.equal(native.uninstalls.length, 0);

  // 场景 2：isDestroyed 短暂为 false 但 webContents.off 抛错，dispose 依然不抛并尽力卸载原生侧。
  const win2 = new FakeMainWindow(790);
  mod.installWindowCaptionSupport(win2, { native, snapLayouts: true });
  win2.webContents.off = () => {
    throw new Error('Object has been destroyed');
  };
  assert.doesNotThrow(() => win2.emit('closed'));
  assert.deepEqual(native.uninstalls, ['987654']);
});

test('installWindowCaptionSupport degrades cleanly without native module or on non-Windows default', () => {
  const { mod } = loadMainModule();
  const win = new FakeMainWindow(99);
  const controller = mod.installWindowCaptionSupport(win, { native: null, snapLayouts: true });
  assert.doesNotThrow(() => controller.updateFromRenderer({ rects: [] }));
  assert.doesNotThrow(() => controller.dispose());
  assert.equal(win.eventNames().length, 0);
  // 原生能力缺失时不得向渲染层报告贴靠可用
  assert.equal(mod.isWindowCaptionSnapLayoutsActive(win), false);
});

test('原生 install 返回 false 时走无操作回退且可安全释放', () => {
  const { mod, listeners } = loadMainModule();
  const native = {
    installWindowCaption: () => false,
    updateWindowCaption: () => true,
    uninstallWindowCaption: () => true,
  };
  const win = new FakeMainWindow(321);
  const controller = mod.installWindowCaptionSupport(win, { native, snapLayouts: true });
  // 原生 install 返回 false 时走无操作回退，不挂窗口事件也不注册 IPC。
  assert.equal(win.eventNames().length, 0);
  assert.equal(listeners.has('window:caption-snap-state'), false);
  assert.equal(mod.isWindowCaptionSnapLayoutsActive(win), false);
  controller.dispose();
});

// ---------------- 渲染层纯函数与 DOM 采样 ----------------

const loadRendererModule = (dialogStackOpen = { value: false }) =>
  loadTsModule('../src/renderer/layouts/windowCaptionSnap.ts', {
    vue: { watch: () => () => {} },
    '@/components/ui/dialogStack': { dialogStackOpen },
  });

test('renderer isVisibleStyleChain and buildCaptionSnapState follow visibility/enabled/exposure rules', () => {
  const mod = loadRendererModule();
  const baseStyle = { display: 'block', visibility: 'visible', opacity: '1' };
  assert.equal(mod.isVisibleStyleChain([baseStyle]), true);
  assert.equal(mod.isVisibleStyleChain([{ ...baseStyle, display: 'none' }]), false);
  assert.equal(mod.isVisibleStyleChain([{ ...baseStyle, visibility: 'hidden' }]), false);
  assert.equal(mod.isVisibleStyleChain([{ ...baseStyle, visibility: 'collapse' }]), false);
  assert.equal(mod.isVisibleStyleChain([{ ...baseStyle, opacity: '0' }]), false);
  assert.equal(mod.isVisibleStyleChain([{ ...baseStyle, opacity: '0.4' }]), true);

  const rect = { left: 10, top: 5, right: 44, bottom: 39 };
  const candidates = [
    { rect, visible: true, enabled: true, exposedAtCenter: true },
    { rect, visible: true, enabled: true, exposedAtCenter: true }, // 去重
    {
      rect: { ...rect, left: 100, right: 134 },
      visible: false,
      enabled: true,
      exposedAtCenter: true,
    },
    {
      rect: { ...rect, left: 200, right: 234 },
      visible: true,
      enabled: false,
      exposedAtCenter: true,
    },
    {
      rect: { ...rect, left: 300, right: 334 },
      visible: true,
      enabled: true,
      exposedAtCenter: false,
    },
    {
      rect: { left: 10, top: 10, right: 5, bottom: 30 },
      visible: true,
      enabled: true,
      exposedAtCenter: true,
    },
  ];
  assert.deepEqual(mod.buildCaptionSnapState(candidates, false), {
    rects: [rect],
    interactionSuspended: false,
  });
  assert.deepEqual(mod.buildCaptionSnapState(candidates, true), {
    rects: [rect],
    interactionSuspended: true,
  });
});

function makeMockElement(rect, { disabled = false, parentElement = null, children = [] } = {}) {
  const element = {
    disabled,
    parentElement,
    children,
    getBoundingClientRect: () => ({
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
    }),
    getClientRects: () => (rect.right > rect.left && rect.bottom > rect.top ? [{}] : []),
    hasAttribute: (name) => name === 'disabled' && disabled,
    contains(target) {
      let node = target;
      while (node) {
        if (node === element) return true;
        node = node.parentElement ?? null;
      }
      return false;
    },
  };
  return element;
}

test('readWindowCaptionSnapState picks unobscured maximize buttons and respects modal suspension', () => {
  const mod = loadRendererModule();
  const body = { style: { pointerEvents: '' }, parentElement: null };
  const mainButton = makeMockElement(
    { left: 800, top: 6, right: 834, bottom: 40 },
    { parentElement: body },
  );
  const mainIcon = makeMockElement(
    { left: 808, top: 12, right: 826, bottom: 34 },
    { parentElement: mainButton },
  );
  mainButton.children.push(mainIcon);

  const overlayButton = makeMockElement(
    { left: 850, top: 6, right: 884, bottom: 40 },
    { parentElement: body },
  );
  const hiddenButton = makeMockElement(
    { left: 890, top: 6, right: 924, bottom: 40 },
    { parentElement: body },
  );
  const disabledButton = makeMockElement(
    { left: 930, top: 6, right: 964, bottom: 40 },
    { parentElement: body, disabled: true },
  );

  const overlay = makeMockElement({ left: 0, top: 0, right: 1920, bottom: 1080 });
  const styleMap = new Map([
    [body, { display: 'block', visibility: 'visible', opacity: '1' }],
    [hiddenButton, { display: 'none', visibility: 'visible', opacity: '1' }],
  ]);
  const getStyle = (el) =>
    styleMap.get(el) ?? { display: 'block', visibility: 'visible', opacity: '1' };

  // 主按钮中心被 overlay 覆盖 -> 不暴露；overlayButton 中心命中自身 -> 暴露；hidden/disabled 排除。
  const hits = new Map([
    ['817,23', overlay],
    ['867,23', overlayButton],
    ['907,23', hiddenButton],
    ['947,23', disabledButton],
  ]);
  const doc = {
    documentElement: { parentElement: null },
    body,
    querySelectorAll: (selector) =>
      selector === '[data-window-maximize]'
        ? [mainButton, overlayButton, hiddenButton, disabledButton]
        : [],
    elementFromPoint: (x, y) => hits.get(`${x},${y}`) ?? null,
  };

  let state = mod.readWindowCaptionSnapState(doc, false, getStyle);
  assert.deepEqual(state, {
    rects: [{ left: 850, top: 6, right: 884, bottom: 40 }],
    interactionSuspended: false,
  });

  // 无遮挡时主按钮中心命中子图标（button.contains(icon)）也算暴露
  hits.set('817,23', mainIcon);
  state = mod.readWindowCaptionSnapState(doc, false, getStyle);
  assert.equal(state.rects.length, 2);

  // 模态挂起标志与 body pointer-events:none 都会进入 interactionSuspended
  assert.equal(mod.readWindowCaptionSnapState(doc, true, getStyle).interactionSuspended, true);
  body.style.pointerEvents = 'none';
  assert.equal(mod.readWindowCaptionSnapState(doc, false, getStyle).interactionSuspended, true);
});

test('acquireWindowCaptionSnapSync is a safe no-op outside supported Win11 context', () => {
  const mod = loadRendererModule();
  const release = mod.acquireWindowCaptionSnapSync();
  assert.doesNotThrow(() => release());
});

test('pointer sampling only re-checks occlusion near a maximize button', () => {
  const mod = loadRendererModule();
  const rects = [{ left: 800, top: 6, right: 834, bottom: 40 }];
  assert.equal(mod.isPointerNearCaptionRect(rects, 817, 23), true);
  assert.equal(
    mod.isPointerNearCaptionRect(rects, 834 + mod.CAPTION_POINTER_SAMPLE_MARGIN, 40),
    true,
  );
  assert.equal(
    mod.isPointerNearCaptionRect(rects, 800 - mod.CAPTION_POINTER_SAMPLE_MARGIN - 1, 6),
    false,
  );
  assert.equal(mod.isPointerNearCaptionRect([], 817, 23), false);
  assert.equal(mod.isPointerNearCaptionRect(rects, 400, 500), false);
});

test('mutation throttle runs immediately once, keeps a minimum interval and never drops the last change', () => {
  const mod = loadRendererModule();
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  const throttle = mod.createTrailingThrottle(
    () => runs.push(now),
    mod.CAPTION_MUTATION_SYNC_INTERVAL_MS,
    () => now,
    (callback, delay) => {
      timers.set(nextId, { callback, delay });
      return nextId++;
    },
    (id) => timers.delete(id),
  );
  const runs = [];

  // 首次变更立即排队，间隔内后续变更合并到同一次
  throttle.schedule();
  throttle.schedule();
  assert.equal(timers.size, 1);
  assert.equal(timers.get(1).delay, 0);
  timers.get(1).callback();
  timers.delete(1);
  assert.deepEqual(runs, [1000]);

  // 间隔内的变更等到间隔期满才执行，不丢最后一次
  now = 1050;
  throttle.schedule();
  now = 1100;
  throttle.schedule();
  assert.equal(timers.size, 1);
  assert.equal(timers.get(2).delay, 150);
  timers.get(2).callback();
  timers.delete(2);
  assert.deepEqual(runs, [1000, 1100]);

  // 距上次执行已超过间隔时再次立即排队；cancel 丢弃未执行的排队
  now = 1400;
  throttle.schedule();
  assert.equal(timers.get(3).delay, 0);
  throttle.cancel();
  assert.equal(timers.size, 0);
  throttle.cancel();
});

/** 按模板 AST 收集静态 class 与标记属性，避免对源码文本做正则在重排属性、换行时误报。 */
const collectTemplateClasses = (filename) => {
  const { descriptor } = parse(
    readFileSync(new URL(`../src/renderer/layouts/${filename}`, import.meta.url), 'utf8'),
  );
  const classes = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (node.type === 1) {
      for (const prop of node.props ?? []) {
        if (prop.type !== 6) continue;
        if (prop.name === 'class') {
          for (const name of (prop.value?.content ?? '').split(/\s+/)) {
            if (name) classes.add(`.${name}`);
          }
        } else if (prop.name === 'data-window-maximize') {
          classes.add('[data-window-maximize]');
        }
      }
    }
    visit(node.children);
  };
  visit(descriptor.template.ast?.children ?? []);
  return classes;
};

test('caption surfaces keep native HTCAPTION drag regions and exclude caption control gaps', () => {
  for (const layout of ['TitleBar.vue', 'OverlayHeader.vue', 'Sidebar.vue']) {
    assert.ok(collectTemplateClasses(layout).has('.drag-region'), `${layout} 需要拖动区域`);
  }
  const controls = collectTemplateClasses('WindowControls.vue');
  assert.ok(controls.has('.window-caption-controls'));
  assert.ok(controls.has('.no-drag'));
  assert.ok(controls.has('[data-window-maximize]'));
});

test('原生标题栏子类绝不改写窗口 GWL_STYLE，避免补 WS_SYSMENU 触发 DWM 叠加原生按钮', () => {
  // 只检查 extern 块里实际声明的函数名，注释里提及这些 API 不会误报
  const rustSource = readFileSync(
    new URL('../native/echo-platform-adaptor/src/windows/window_caption.rs', import.meta.url),
    'utf8',
  )
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const declared = new Set();
  for (const [, block] of rustSource.matchAll(/extern\s+"system"\s*\{([^}]*)\}/g)) {
    for (const [, name] of block.matchAll(/\bfn\s+(\w+)/g)) declared.add(name);
  }
  assert.ok(declared.size > 0, '应能解析出原生函数声明');
  for (const name of declared) {
    assert.doesNotMatch(name, /^SetWindowLong(?:Ptr)?[AW]?$/);
    assert.doesNotMatch(name, /^SetWindowPos$/);
  }
});
