import { watch } from 'vue';
import { dialogStackOpen } from '@/components/ui/dialogStack';

export interface CaptionCssRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface WindowCaptionSnapPayload {
  rects: CaptionCssRect[];
  interactionSuspended: boolean;
}

export interface SnapButtonCandidate {
  rect: CaptionCssRect;
  visible: boolean;
  enabled: boolean;
  exposedAtCenter: boolean;
}

interface ComputedStyleLike {
  display: string;
  visibility: string;
  opacity: string;
}

/** 与 Next 沿祖先链检查 opacity<=0、隐藏/裁剪的口径对应。 */
export function isVisibleStyleChain(styles: ReadonlyArray<ComputedStyleLike>): boolean {
  for (const style of styles) {
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    const opacity = Number(style.opacity);
    if (Number.isFinite(opacity) && opacity <= 0) return false;
  }
  return true;
}

/** 纯函数：按可见、可用、中心点未被其它元素遮挡筛选最大化按钮矩形。 */
export function buildCaptionSnapState(
  candidates: ReadonlyArray<SnapButtonCandidate>,
  interactionSuspended: boolean,
): WindowCaptionSnapPayload {
  const rects: CaptionCssRect[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const { rect } = candidate;
    if (
      !candidate.visible ||
      !candidate.enabled ||
      !candidate.exposedAtCenter ||
      rect.right <= rect.left ||
      rect.bottom <= rect.top
    )
      continue;
    const key = `${rect.left},${rect.top},${rect.right},${rect.bottom}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rects.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
  }
  return { rects, interactionSuspended: Boolean(interactionSuspended) };
}

/**
 * 扫描当前 DOM 中所有宿主最大化按钮（主标题栏、播放页 OverlayHeader 等）。
 * 顶层遮挡在按钮中心采样：被弹窗/浮层/其它顶栏盖住时不向系统暴露该按钮。
 * elements 可传入已查询好的按钮列表，与外层共用一次查询结果。
 */
export function readWindowCaptionSnapState(
  doc: Document,
  modalOpen: boolean,
  getStyle?: (element: Element) => ComputedStyleLike,
  elements?: ArrayLike<Element>,
): WindowCaptionSnapPayload {
  const resolveStyle =
    getStyle ??
    ((element: Element): ComputedStyleLike => {
      const view = doc.defaultView ?? globalThis;
      const computed = view.getComputedStyle(element);
      return {
        display: computed.display,
        visibility: computed.visibility,
        opacity: computed.opacity,
      };
    });

  const candidates: SnapButtonCandidate[] = [];
  const buttons = elements ?? doc.querySelectorAll('[data-window-maximize]');
  for (let i = 0; i < buttons.length; i++) {
    const element = buttons[i];
    const rect = element.getBoundingClientRect();
    const chain: ComputedStyleLike[] = [];
    let node: Element | null = element;
    while (node && node !== doc.documentElement) {
      chain.push(resolveStyle(node));
      node = node.parentElement;
    }
    const left = rect.left;
    const top = rect.top;
    const right = rect.right;
    const bottom = rect.bottom;
    const centerX = left + (right - left) / 2;
    const centerY = top + (bottom - top) / 2;
    const hit = doc.elementFromPoint(centerX, centerY);
    candidates.push({
      rect: { left, top, right, bottom },
      visible:
        right > left &&
        bottom > top &&
        isVisibleStyleChain(chain) &&
        element.getClientRects().length > 0,
      enabled: !(element as HTMLButtonElement).disabled && !element.hasAttribute('disabled'),
      exposedAtCenter: Boolean(hit && (hit === element || element.contains(hit))),
    });
  }

  const suspended = modalOpen || Boolean(doc.body && doc.body.style.pointerEvents === 'none');
  return buildCaptionSnapState(candidates, suspended);
}

/** 指针进入按钮矩形外扩这一范围后才重新采样遮挡关系，覆盖悬停浮层的出现与消失。 */
export const CAPTION_POINTER_SAMPLE_MARGIN = 32;

/** DOM 变更触发的重采样最小间隔，避免歌词、封面动画等逐帧样式变更导致逐帧采样。 */
export const CAPTION_MUTATION_SYNC_INTERVAL_MS = 200;

export function isPointerNearCaptionRect(
  rects: ReadonlyArray<CaptionCssRect>,
  x: number,
  y: number,
  margin: number = CAPTION_POINTER_SAMPLE_MARGIN,
): boolean {
  return rects.some(
    (rect) =>
      x >= rect.left - margin &&
      x <= rect.right + margin &&
      y >= rect.top - margin &&
      y <= rect.bottom + margin,
  );
}

/**
 * 低频尾部节流：首次立即排队，之后保证两次执行间隔不小于 intervalMs，且期间的变更不丢失。
 * setTimer / clearTimer 仅供测试注入。
 */
export function createTrailingThrottle(
  run: () => void,
  intervalMs: number,
  now: () => number = () => Date.now(),
  setTimer: (callback: () => void, delay: number) => number = (callback, delay) =>
    window.setTimeout(callback, delay),
  clearTimer: (id: number) => void = (id) => window.clearTimeout(id),
): { schedule: () => void; cancel: () => void } {
  let timerId: number | null = null;
  let lastRunAt = 0;
  const schedule = () => {
    if (timerId !== null) return;
    const wait = Math.max(0, intervalMs - (now() - lastRunAt));
    timerId = setTimer(() => {
      timerId = null;
      lastRunAt = now();
      run();
    }, wait);
  };
  const cancel = () => {
    if (timerId !== null) clearTimer(timerId);
    timerId = null;
  };
  return { schedule, cancel };
}

let activeRefs = 0;
let teardownActive: (() => void) | null = null;

function startCaptionSnapSync(): () => void {
  const ipc = window.electron.ipcRenderer;
  let rafId: number | null = null;
  let disposed = false;
  let lastPayloadKey = '';
  const observedButtons = new Set<Element>();
  // 当前可见且可用的按钮矩形（不含遮挡判定），供指针采样做就近判断
  let sampleRects: CaptionCssRect[] = [];

  const sendState = (state: WindowCaptionSnapPayload) => {
    const key = JSON.stringify(state);
    if (key === lastPayloadKey) return;
    lastPayloadKey = key;
    ipc.send('window:caption-snap-state', state);
  };

  function syncNow() {
    if (disposed) return;
    // 一次查询结果同时用于 ResizeObserver 登记与状态采样
    const elements = document.querySelectorAll('[data-window-maximize]');
    if (resizeObserver) {
      // NodeList 不提供 includes，按数组化后比对
      const current = Array.from(elements);
      for (const old of observedButtons) {
        if (!current.includes(old)) {
          resizeObserver.unobserve(old);
          observedButtons.delete(old);
        }
      }
      for (const element of current) {
        if (!observedButtons.has(element)) {
          resizeObserver.observe(element);
          observedButtons.add(element);
        }
      }
    }
    sampleRects = [];
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i];
      if ((element as HTMLButtonElement).disabled || element.hasAttribute('disabled')) continue;
      const rect = element.getBoundingClientRect();
      if (rect.right > rect.left && rect.bottom > rect.top) {
        sampleRects.push({
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
        });
      }
    }
    sendState(readWindowCaptionSnapState(document, dialogStackOpen.value, undefined, elements));
  }

  const schedule = () => {
    if (disposed || rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      syncNow();
    });
  };

  const resizeObserver =
    typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
  resizeObserver?.observe(document.documentElement);
  if (document.body) resizeObserver?.observe(document.body);

  // 全文档变更（含逐帧样式变更）只做低频尾部节流采样，不逐帧同步
  const mutationThrottle = createTrailingThrottle(syncNow, CAPTION_MUTATION_SYNC_INTERVAL_MS);
  const mutationObserver =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(mutationThrottle.schedule)
      : null;
  mutationObserver?.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [
      'class',
      'style',
      'open',
      'data-state',
      'aria-hidden',
      'inert',
      'disabled',
      'hidden',
    ],
  });

  // 指针只有在按钮附近才可能改变遮挡关系（悬停浮层），其余移动不触发采样
  const onPointerMove = (event: PointerEvent) => {
    if (disposed || !sampleRects.length) return;
    if (isPointerNearCaptionRect(sampleRects, event.clientX, event.clientY)) schedule();
  };

  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  const stopWatch = watch(dialogStackOpen, schedule);

  syncNow();

  return () => {
    if (disposed) return;
    disposed = true;
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    mutationThrottle.cancel();
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', schedule, { capture: true });
    window.removeEventListener('pointermove', onPointerMove);
    stopWatch();
    ipc.send('window:caption-snap-state', { rects: [], interactionSuspended: false });
  };
}

/** 引用计数共享一份监听器，多组 WindowControls 同时挂载时不重复同步。 */
export function acquireWindowCaptionSnapSync(): () => void {
  // 是否具备贴靠能力由调用方按 window:frame-state 的 snapLayouts 判定，这里只拦非 Windows。
  if (typeof window === 'undefined' || window.electron?.platform !== 'win32') return () => {};

  activeRefs++;
  if (!teardownActive) teardownActive = startCaptionSnapSync();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeRefs = Math.max(0, activeRefs - 1);
    if (activeRefs === 0 && teardownActive) {
      const dispose = teardownActive;
      teardownActive = null;
      dispose();
    }
  };
}
