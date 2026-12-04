import { computed, ref, toValue, type MaybeRefOrGetter, type Ref } from 'vue';

// 组件实例的具体类型（带具体 $emit 重载）不满足 ComponentPublicInstance 的通用签名，
// 这里按「DOM 元素或带 $el 的组件实例」做宽松接收，运行时再取 $el。
type ProgressPreviewAnchorSource = MaybeRefOrGetter<HTMLElement | object | null | undefined>;

interface ProgressPreviewOptions {
  /** 进度条根元素（或其组件实例），用于把指针横坐标换算成进度比例。 */
  anchorSource: ProgressPreviewAnchorSource;
  /** 当前曲目总时长（秒），0 或无效值时预览整体关闭。 */
  getDuration: () => number;
  /** 拖动中的预览时间（useDeferredSeek 提供）。 */
  pendingSeekTime: Ref<number | null>;
  isDragging: Ref<boolean>;
}

/**
 * 进度条 hover 预览状态：把指针横坐标实时换算成预览时间。
 *
 * 预览位置以指针为准（行业惯例的「悬停预览」），拖动进度条时改用
 * useDeferredSeek 的待提交时间，保证卡片与滑块目标位置一致。
 */
export function useProgressPreview(options: ProgressPreviewOptions) {
  const anchorEl = computed<HTMLElement | null>(() => {
    const source = toValue(options.anchorSource);
    if (!source) return null;
    if (source instanceof HTMLElement) return source;
    const el = (source as { $el?: unknown }).$el;
    return el instanceof HTMLElement ? el : null;
  });

  // 指针比例与视口横坐标分开保存：指针离开滑轨后仍保留最后位置，
  // 让预览卡在原地淡出，而不是回退到滑轨起点。
  const isPointerInside = ref(false);
  const hoverRatio = ref<number | null>(null);
  const hoverClientX = ref<number | null>(null);

  // 与 reka-ui SliderRoot 的默认 contain 对齐保持一致：拇指中心只能在
  // [left + thumb/2, right - thumb/2] 之间移动，值映射到 width - thumb 的区间。
  // 预览必须用同一套公式，否则滑轨两端会出现最多半个拇指宽（约 1%~2% 时长）的偏差。
  const thumbSizeCache = new WeakMap<HTMLElement, number>();
  const readThumbSize = (el: HTMLElement): number => {
    const cached = thumbSizeCache.get(el);
    if (cached !== undefined) return cached;
    let size = 0;
    try {
      const raw =
        typeof getComputedStyle === 'function'
          ? getComputedStyle(el).getPropertyValue('--slider-thumb-size').trim()
          : '';
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed) && parsed > 0) size = parsed;
    } catch {
      // 样式不可读（测试环境/非浏览器）时退回整宽映射
    }
    thumbSizeCache.set(el, size);
    return size;
  };

  const syncFromPointer = (event: PointerEvent) => {
    const el = anchorEl.value;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const thumb = Math.min(readThumbSize(el), rect.width);
    const usableWidth = rect.width - thumb;
    // 指针可能移出滑轨（拖动中），位置与比例都收拢到拇指可到达的范围
    const start = rect.left + thumb / 2;
    const offset = Math.min(usableWidth, Math.max(0, event.clientX - start));
    isPointerInside.value = true;
    hoverClientX.value = start + offset;
    hoverRatio.value = usableWidth > 0 ? offset / usableWidth : 0;
  };

  const handlePointerEnter = (event: PointerEvent) => syncFromPointer(event);
  const handlePointerMove = (event: PointerEvent) => syncFromPointer(event);
  const handlePointerLeave = () => {
    // 只标记离开，保留最后的位置用于淡出
    isPointerInside.value = false;
  };

  const visible = computed(
    () => options.getDuration() > 0 && (isPointerInside.value || options.isDragging.value),
  );

  const previewTime = computed(() => {
    if (options.isDragging.value && options.pendingSeekTime.value !== null) {
      return options.pendingSeekTime.value;
    }
    const duration = options.getDuration();
    if (hoverRatio.value === null || duration <= 0) return 0;
    return hoverRatio.value * duration;
  });

  const previewPercent = computed(() => {
    const duration = options.getDuration();
    if (duration <= 0) return 0;
    return Math.min(1, Math.max(0, previewTime.value / duration));
  });

  return {
    anchorEl,
    hoverClientX,
    visible,
    previewTime,
    previewPercent,
    handlePointerEnter,
    handlePointerMove,
    handlePointerLeave,
  };
}
