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
 */
export function readWindowCaptionSnapState(
  doc: Document,
  modalOpen: boolean,
  getStyle?: (element: Element) => ComputedStyleLike,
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
  const elements = doc.querySelectorAll('[data-window-maximize]');
  for (let i = 0; i < elements.length; i++) {
    const element = elements[i];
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

let activeRefs = 0;
let teardownActive: (() => void) | null = null;

function startCaptionSnapSync(): () => void {
  const ipc = window.electron.ipcRenderer;
  let rafId: number | null = null;
  let disposed = false;
  let lastPayloadKey = '';
  const observedButtons = new Set<Element>();

  const sendState = (state: WindowCaptionSnapPayload) => {
    const key = JSON.stringify(state);
    if (key === lastPayloadKey) return;
    lastPayloadKey = key;
    ipc.send('window:caption-snap-state', state);
  };

  function syncNow() {
    if (disposed) return;
    if (resizeObserver) {
      const current = new Set(Array.from(document.querySelectorAll('[data-window-maximize]')));
      for (const old of observedButtons) {
        if (!current.has(old)) {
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
    sendState(readWindowCaptionSnapState(document, dialogStackOpen.value));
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

  const mutationObserver =
    typeof MutationObserver !== 'undefined' ? new MutationObserver(schedule) : null;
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

  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('pointermove', schedule, { passive: true });
  const stopWatch = watch(dialogStackOpen, schedule);

  syncNow();

  return () => {
    if (disposed) return;
    disposed = true;
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', schedule, { capture: true });
    window.removeEventListener('pointermove', schedule);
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
