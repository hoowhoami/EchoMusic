import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { parse } from 'vue/compiler-sfc'

const source = readFileSync(
  new URL('../src/renderer/views/lyric/AmllMode.vue', import.meta.url),
  'utf8',
)
const { descriptor } = parse(source)
const pressureCode = source.slice(
  source.indexOf('const coverSurfaceRef ='),
  source.indexOf('// 与 LyricScroller 共用的全局歌词过滤配置'),
)
const lifecycleCode = source.slice(
  source.indexOf('onMounted(() => {'),
  source.indexOf('// 歌词行变化时重建'),
)
const code = transformSync(
  `${pressureCode}\n${lifecycleCode}\n({ coverSurfaceRef, handleCoverPointerEnter, handleCoverPointerMove, resetCoverPressure, handleCoverVisibilityChange })`,
  { loader: 'ts' },
).code

function setup() {
  const properties = new Map()
  const attributes = new Map()
  const surface = {
    style: {
      setProperty: (name, value) => properties.set(name, value),
      removeProperty: (name) => properties.delete(name),
    },
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    // 视觉层不应参与几何换算，否则变形后会产生反馈抖动。
    getBoundingClientRect() {
      throw new Error('不应读取视觉层尺寸')
    },
  }
  const bounds = { left: 100, top: 200, width: 200, height: 200 }
  const host = { getBoundingClientRect: () => bounds }
  const windowListeners = new Map()
  const documentListeners = new Map()
  const hooks = {}
  let reduced = false
  let initialized = 0
  let now = 0
  const document = {
    hidden: false,
    addEventListener: (name, callback) => documentListeners.set(name, callback),
    removeEventListener: (name, callback) => {
      if (documentListeners.get(name) === callback) documentListeners.delete(name)
    },
  }
  const api = runInNewContext(code, {
    ref: (value) => ({ value }),
    performance: { now: () => now },
    window: {
      matchMedia: () => ({ matches: reduced }),
      addEventListener: (name, callback) => windowListeners.set(name, callback),
      removeEventListener: (name, callback) => {
        if (windowListeners.get(name) === callback) windowListeners.delete(name)
      },
    },
    document,
    onMounted: (callback) => {
      hooks.mount = callback
    },
    onUnmounted: (callback) => {
      hooks.unmount = callback
    },
    playerAreaRef: { value: null },
    playerRef: { value: null },
    initializePlayer: () => {
      initialized++
    },
    openingOverlay: null,
    cancelInitialization: undefined,
    handleVisibilityChange() {},
    handleWindowResize() {},
    disposePageFreeze: null,
    cancelScheduledFrame() {},
    rafId: null,
    hostResizeObserver: null,
  })
  api.coverSurfaceRef.value = surface
  hooks.mount()
  const pointer = (clientX = 200, clientY = 300, pointerType = 'mouse') => ({
    clientX,
    clientY,
    pointerType,
    currentTarget: host,
    buttons: 0,
    pressure: 0,
  })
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
      reduced = value
    },
    initialized: () => initialized,
    advance: (milliseconds) => {
      now += milliseconds
    },
  }
}

function assertRestored(e) {
  assert.equal(e.attributes.has('data-pressed'), false)
  assert.equal(e.attributes.has('data-pressure-phase'), false)
  assert.equal(e.properties.size, 0)
}

test('鼠标进入即下压，无需按键或真实压力，中心位置也有效', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer())
  assert.equal(e.attributes.has('data-pressed'), true)
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '0deg')
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '0deg')
  assert.equal(e.initialized(), 1, '封面交互不应重新初始化歌词引擎')
  e.hooks.unmount()
})

test('首次接触立即进入慢速段，紧随其后的移动不会覆盖进入速率', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer(300, 400))
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter')
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg', '进入时立即写入目标角度')
  e.handleCoverPointerMove(e.pointer(100, 200))
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter')
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '-7deg', '首帧移动也立即更新坐标')
  e.advance(239)
  e.handleCoverPointerMove(e.pointer())
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter')
  e.advance(1)
  e.handleCoverPointerMove(e.pointer(300, 400))
  assert.equal(e.attributes.get('data-pressure-phase'), 'move')
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '-7deg')
  e.hooks.unmount()
})

test('进入窗口不会因内部移动不断延长，移开后重新进入仍走慢速段', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer())
  for (let i = 0; i < 4; i++) {
    e.advance(60)
    e.handleCoverPointerMove(e.pointer(260, 280))
  }
  assert.equal(e.attributes.get('data-pressure-phase'), 'move')
  e.resetCoverPressure()
  e.handleCoverPointerEnter(e.pointer())
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter')
  e.advance(120)
  e.handleCoverPointerMove(e.pointer())
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter')
  e.hooks.unmount()
})

test('失焦复位后只有移动事件也能重新开始慢速下压', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer())
  e.advance(300)
  e.handleCoverPointerMove(e.pointer())
  assert.equal(e.attributes.get('data-pressure-phase'), 'move')
  e.windowListeners.get('blur')()
  e.handleCoverPointerMove(e.pointer(300, 400))
  assert.equal(e.attributes.get('data-pressure-phase'), 'enter')
  e.hooks.unmount()
})

test('进入、内部跟随与离开使用不同速率，动画没有增加延迟', () => {
  const css = descriptor.styles[0].content
  const entering = css.match(/\.amll-cover-surface\[data-pressed\]\s*\{([^}]+)\}/)[1]
  const moving = css.match(
    /\.amll-cover-surface\[data-pressed\]\[data-pressure-phase='move'\]\s*\{([^}]+)\}/,
  )[1]
  const resting = css.match(/\.amll-cover-surface\s*\{([^}]+)\}/)[1]
  assert.match(entering, /transition-duration: 240ms/)
  assert.match(entering, /cubic-bezier\(0\.25, 0\.46, 0\.45, 0\.94\)/)
  assert.match(moving, /transition-duration: 120ms/)
  assert.match(resting, /transform 320ms/)
  assert.doesNotMatch(css, /transition-delay/)
  assert.doesNotMatch(pressureCode, /setTimeout|requestAnimationFrame/)
})

test('随鼠标位置向对应边缘下压，倾角收拢到七度', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer(300, 400))
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '-7deg')
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg')
  e.handleCoverPointerEnter(e.pointer(100, 200))
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '7deg')
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '-7deg')
  e.handleCoverPointerEnter(e.pointer(900, -500))
  assert.equal(e.properties.get('--amll-cover-rotate-x'), '7deg')
  assert.equal(e.properties.get('--amll-cover-rotate-y'), '7deg')
  e.hooks.unmount()
})

test('移开后清空压力与倾角，再次进入可重新触发', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer(280, 220))
  e.resetCoverPressure()
  assertRestored(e)
  e.handleCoverPointerEnter(e.pointer())
  assert.equal(e.attributes.has('data-pressed'), true)
  e.hooks.unmount()
})

test('触摸与减弱动态效果不触发下压，并清除旧状态', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer())
  e.handleCoverPointerEnter(e.pointer(200, 300, 'touch'))
  assertRestored(e)
  e.handleCoverPointerEnter(e.pointer())
  e.setReduced(true)
  e.handleCoverPointerEnter(e.pointer())
  assertRestored(e)
  e.hooks.unmount()
})

test('窗口失焦、页面隐藏与卸载恢复封面并清理监听', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer())
  e.windowListeners.get('blur')()
  assertRestored(e)
  e.handleCoverPointerEnter(e.pointer())
  e.document.hidden = true
  e.documentListeners.get('visibilitychange')()
  assertRestored(e)
  e.document.hidden = false
  e.handleCoverPointerEnter(e.pointer())
  e.hooks.unmount()
  assertRestored(e)
  assert.equal(e.windowListeners.size, 0)
  assert.equal(e.documentListeners.size, 0)
})

test('不可测量尺寸与尚未挂载的视觉层安全跳过', () => {
  const e = setup()
  e.handleCoverPointerEnter(e.pointer())
  e.bounds.width = 0
  e.handleCoverPointerEnter(e.pointer())
  assertRestored(e)
  e.coverSurfaceRef.value = null
  assert.doesNotThrow(() => e.handleCoverPointerEnter(e.pointer()))
  assert.doesNotThrow(() => e.hooks.unmount())
})

test('模板在固定外层绑定进出与取消事件，形变仅作用于内层封面', () => {
  const template = descriptor.template.content
  assert.match(template, /class="amll-cover-wrapper"\s+data-lyric-cover/)
  assert.match(template, /@pointerenter="handleCoverPointerEnter"/)
  assert.match(template, /@pointermove="handleCoverPointerMove"/)
  assert.match(template, /@pointerleave="resetCoverPressure"/)
  assert.match(template, /@pointercancel="resetCoverPressure"/)
  assert.doesNotMatch(template, /@pointerdown|@mousedown/)
  assert.match(
    template,
    /<div ref="coverSurfaceRef" class="amll-cover-surface">\s*<DynamicAlbumCover/,
  )
  const css = descriptor.styles[0].content
  const hostStyle = css.match(/\.amll-cover-wrapper\s*\{([^}]+)\}/)[1]
  assert.doesNotMatch(hostStyle, /transform|overflow|box-shadow/)
  assert.match(css, /pointer-events: none/)
  assert.match(css, /translateZ\(-12px\)/)
  assert.match(css, /scale\(0\.97\)/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)
})
