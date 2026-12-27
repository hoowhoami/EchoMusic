import { ref, onMounted, onUnmounted } from 'vue';

export function useCoverInteraction() {
  // 外层保持固定命中区域，仅内层封面形变，避免边缘缩小后反复触发进出事件。
  const coverSurfaceRef = ref<HTMLElement | null>(null);
  const COVER_PRESSURE_ENTER_MS = 240;
  const COVER_PRESSURE_PRESS_MS = 300;
  let coverPressureFollowAt: number | null = null;
  let coverPressureLeftDown = false;

  const resetCoverPressure = () => {
    coverPressureFollowAt = null;
    coverPressureLeftDown = false;
    const surface = coverSurfaceRef.value;
    if (!surface) return;
    surface.removeAttribute('data-pressed');
    surface.removeAttribute('data-pressure-phase');
    surface.removeAttribute('data-left-pressed');
    for (const property of ['--amll-cover-rotate-x', '--amll-cover-rotate-y']) {
      surface.style.removeProperty(property);
    }
  };

  const updateCoverPressure = (event: PointerEvent, phase: 'enter' | 'move' | 'press') => {
    // 悬停本身即可模拟压力，左键再加深倾斜与少量下压，不依赖设备 pressure；触摸滚动不触发。
    if (
      event.pointerType !== 'mouse' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      resetCoverPressure();
      return;
    }
    const surface = coverSurfaceRef.value;
    const host = event.currentTarget as HTMLElement | null;
    if (!surface || !host) return;
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      resetCoverPressure();
      return;
    }
    const x = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1));
    const y = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1));
    const leftDown = (event.buttons & 1) !== 0;
    if (leftDown !== coverPressureLeftDown) {
      // 按下立即打断旧目标并柔和加深倾斜，松开仍快速恢复；不延迟写入目标姿态。
      coverPressureFollowAt = performance.now() + (leftDown ? COVER_PRESSURE_PRESS_MS : 0);
      phase = leftDown ? 'press' : 'move';
    }
    coverPressureLeftDown = leftDown;
    const maxTilt = leftDown ? 12 : 7;
    // 倾角与左键少量下压共用同一段 transform 过渡，从当前姿态连续重定向，无需排队；
    // 玻璃层读取实际显示矩阵同步计算压花高光与折射。
    surface.style.setProperty('--amll-cover-rotate-x', `${-y * maxTilt}deg`);
    surface.style.setProperty('--amll-cover-rotate-y', `${x * maxTilt}deg`);
    if (leftDown) surface.setAttribute('data-left-pressed', '');
    else surface.removeAttribute('data-left-pressed');
    surface.setAttribute('data-pressed', '');
    surface.setAttribute('data-pressure-phase', phase);
  };

  const handleCoverPointerEnter = (event: PointerEvent) => {
    coverPressureFollowAt = performance.now() + COVER_PRESSURE_ENTER_MS;
    updateCoverPressure(event, 'enter');
  };

  const handleCoverPointerMove = (event: PointerEvent) => {
    if (coverPressureFollowAt === null) {
      handleCoverPointerEnter(event);
      return;
    }
    // 坐标始终立即更新，但最初的移动不抢占进入或左键按下的慢速段；结束后再快速跟随。
    // 这里只区分过渡速率，没有延迟事件处理，也无需定时器或额外帧循环。
    const initialPhase = coverPressureLeftDown ? 'press' : 'enter';
    updateCoverPressure(event, performance.now() < coverPressureFollowAt ? initialPhase : 'move');
  };

  const handleCoverPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    updateCoverPressure(event, 'move');
  };

  const handleCoverPointerUp = (event: PointerEvent) => {
    if (event.button !== 0) return;
    updateCoverPressure(event, 'move');
  };

  const handleCoverVisibilityChange = () => {
    if (document.hidden) resetCoverPressure();
  };

  onMounted(() => {
    window.addEventListener('blur', resetCoverPressure);
    document.addEventListener('visibilitychange', handleCoverVisibilityChange);
  });

  onUnmounted(() => {
    window.removeEventListener('blur', resetCoverPressure);
    document.removeEventListener('visibilitychange', handleCoverVisibilityChange);
    resetCoverPressure();
  });

  return {
    coverSurfaceRef,
    handleCoverPointerEnter,
    handleCoverPointerMove,
    handleCoverPointerDown,
    handleCoverPointerUp,
    resetCoverPressure,
    handleCoverVisibilityChange,
  };
}
