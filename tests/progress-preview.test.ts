import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ref, shallowRef } from 'vue';
import { useProgressPreview } from '../src/renderer/composables/useProgressPreview.ts';

// 渲染器用 instanceof HTMLElement 判断 anchor 是元素还是组件实例；
// Node 测试环境没有该全局，这里提供最小替身。
class FakeHTMLElement {
  rect = { left: 0, top: 0, width: 0, height: 16 };

  getBoundingClientRect() {
    const { left, top, width, height } = this.rect;
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
  }
}

(globalThis as Record<string, unknown>).HTMLElement = FakeHTMLElement;

const createAnchor = (left: number, width: number): HTMLElement => {
  const el = new FakeHTMLElement();
  el.rect = { left, top: 0, width, height: 16 };
  return el as unknown as HTMLElement;
};

/** 只带 clientX 的指针事件替身，composable 仅读取该字段 */
const pointer = (clientX: number) => ({ clientX }) as PointerEvent;

const createPreview = () => {
  const duration = ref(100);
  const anchorSource = ref<HTMLElement | null>(createAnchor(100, 200));
  const pendingSeekTime = ref<number | null>(null);
  const isDragging = ref(false);
  const preview = useProgressPreview({
    anchorSource,
    getDuration: () => duration.value,
    pendingSeekTime,
    isDragging,
  });
  return { preview, duration, anchorSource, pendingSeekTime, isDragging };
};

test('指针位置按滑轨宽度换算比例与预览时间，越界收拢到两端', () => {
  const { preview } = createPreview();

  preview.handlePointerEnter(pointer(150));
  assert.equal(preview.visible.value, true);
  assert.equal(preview.previewPercent.value, 0.25);
  assert.equal(preview.previewTime.value, 25);
  assert.equal(preview.hoverClientX.value, 150);

  preview.handlePointerMove(pointer(400));
  assert.equal(preview.previewPercent.value, 1);
  assert.equal(preview.previewTime.value, 100);
  // 指针超出滑轨右端时位置收拢到右端
  assert.equal(preview.hoverClientX.value, 300);

  preview.handlePointerMove(pointer(0));
  assert.equal(preview.previewPercent.value, 0);
  assert.equal(preview.previewTime.value, 0);
  // 指针超出滑轨左端时位置收拢到左端
  assert.equal(preview.hoverClientX.value, 100);
});

test('pointerleave 只隐藏预览，保留最后位置用于原地淡出', () => {
  const { preview } = createPreview();

  preview.handlePointerMove(pointer(180));
  assert.equal(preview.previewTime.value, 40);
  preview.handlePointerLeave();

  assert.equal(preview.visible.value, false);
  // 位置与时间保持不变，避免隐藏时跳回滑轨起点
  assert.equal(preview.previewTime.value, 40);
  assert.equal(preview.hoverClientX.value, 180);
});

test('拖动中优先使用待提交的 seek 时间，离轨仍可见', () => {
  const { preview, pendingSeekTime, isDragging } = createPreview();

  preview.handlePointerEnter(pointer(150));
  isDragging.value = true;
  pendingSeekTime.value = 42;
  assert.equal(preview.previewTime.value, 42);
  assert.equal(preview.previewPercent.value, 0.42);

  preview.handlePointerLeave();
  assert.equal(preview.visible.value, true);

  // 拖动中尚无可用的待提交值时回落到指针比例
  pendingSeekTime.value = null;
  assert.equal(preview.visible.value, true);
  assert.equal(preview.previewTime.value, 25);
});

test('未悬停且未拖动时预览不可见', () => {
  const { preview } = createPreview();
  assert.equal(preview.visible.value, false);
});

test('总时长无效时预览隐藏且时间归零', () => {
  const { preview, duration } = createPreview();

  preview.handlePointerEnter(pointer(150));
  assert.equal(preview.visible.value, true);

  duration.value = 0;
  assert.equal(preview.visible.value, false);
  assert.equal(preview.previewTime.value, 0);
  assert.equal(preview.previewPercent.value, 0);
});

test('组件实例 anchor 取 $el 作为测量元素', () => {
  const el = createAnchor(0, 100);
  // 模板 ref 持有的组件实例不会被深层响应式代理，这里同样用 shallowRef 还原
  const anchorSource = shallowRef<object | null>({ $el: el });
  const preview = useProgressPreview({
    anchorSource,
    getDuration: () => 100,
    pendingSeekTime: ref(null),
    isDragging: ref(false),
  });

  assert.equal(preview.anchorEl.value, el);
});

test('按 reka-ui contain 对齐换算：拇指两端各内缩半个拇指宽', () => {
  const globals = globalThis as Record<string, unknown>;
  const originalGetComputedStyle = globals.getComputedStyle;
  globals.getComputedStyle = () => ({
    getPropertyValue: (name: string) => (name === '--slider-thumb-size' ? '12px' : ''),
  });
  try {
    // anchor：left 100、width 200，拇指 12px → 可用区间 [106, 294]
    const { preview } = createPreview();

    preview.handlePointerEnter(pointer(100));
    assert.equal(preview.previewPercent.value, 0);
    preview.handlePointerMove(pointer(106));
    assert.equal(preview.previewPercent.value, 0);

    // 中点 200 → (200 - 106) / 188 = 0.5
    preview.handlePointerMove(pointer(200));
    assert.equal(preview.previewPercent.value, 0.5);

    // 越过右端时位置收拢到拇指中心可到达的最右点
    preview.handlePointerMove(pointer(320));
    assert.equal(preview.previewPercent.value, 1);
    assert.equal(preview.hoverClientX.value, 294);
  } finally {
    if (originalGetComputedStyle === undefined) delete globals.getComputedStyle;
    else globals.getComputedStyle = originalGetComputedStyle;
  }
});

test('歌词吸附：悬停与拖动都把预览时间/行换成吸附目标，拖动锚点跟随吸附后的拇指', () => {
  const duration = ref(100);
  const anchorSource = ref<HTMLElement | null>(createAnchor(100, 200));
  const pendingSeekTime = ref<number | null>(null);
  const isDragging = ref(false);
  const snapEnabled = ref(true);
  const preview = useProgressPreview({
    anchorSource,
    getDuration: () => duration.value,
    pendingSeekTime,
    isDragging,
    resolveSnap: (time) =>
      snapEnabled.value && time > 10 && time < 40 ? { time: 20, row: 2 } : null,
  });

  // 悬停 25% → 原始 25s，吸附到 20s；提示卡仍以指针为锚
  preview.handlePointerEnter(pointer(150));
  assert.equal(preview.previewTime.value, 20);
  assert.equal(preview.previewRow.value, 2);
  assert.equal(preview.previewPercent.value, 0.2);
  assert.equal(preview.previewAnchorX.value, 150);

  // 拖动到原始 25s → 吸附到 20s；锚点换到按拇指行程换算的吸附位置
  isDragging.value = true;
  pendingSeekTime.value = 25;
  assert.equal(preview.previewTime.value, 20);
  assert.equal(preview.previewRow.value, 2);
  assert.equal(preview.previewAnchorX.value, 100 + 0.2 * 200);

  // 吸附关闭或未命中时回到原始时间与指针锚点
  snapEnabled.value = false;
  assert.equal(preview.previewTime.value, 25);
  assert.equal(preview.previewRow.value, -1);
  assert.equal(preview.previewAnchorX.value, 150);
  snapEnabled.value = true;
  pendingSeekTime.value = 60;
  assert.equal(preview.previewTime.value, 60);
  assert.equal(preview.previewRow.value, -1);
  assert.equal(preview.previewAnchorX.value, 150);
});
