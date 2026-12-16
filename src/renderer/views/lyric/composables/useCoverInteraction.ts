import { ref, onMounted, onUnmounted } from 'vue';

export function useCoverInteraction() {
  // 外层保持固定命中区域，仅内层封面形变，避免边缘缩小后反复触发进出事件。
  const coverSurfaceRef = ref<HTMLElement | null>(null);
  const COVER_PRESSURE_ENTER_MS = 240;
  const COVER_PRESSURE_PRESS_MS = 300;
  let coverPressureFollowAt: number | null = null;
  let coverPressureLeftDown = false;
  let coverHighlightRotation = 0;
  let coverHighlightTracking = false;

  const resetCoverPressure = () => {
    coverPressureFollowAt = null;
    coverPressureLeftDown = false;
    coverHighlightTracking = false;
    // 保留光斑最后的朝向，离开时只淡出，避免从左上角等大角度反向转回零度。
    const surface = coverSurfaceRef.value;
    if (!surface) return;
    // 仅在退出边界读取一次当前角度；旋转尚未结束时也从实际显示朝向淡出，不跳到旧目标。
    const displayedRotation = Number.parseFloat(getComputedStyle(surface, '::after').rotate);
    if (Number.isFinite(displayedRotation)) {
      coverHighlightRotation = displayedRotation;
      surface.style.setProperty('--amll-cover-highlight-rotation', `${displayedRotation}deg`);
    }
    surface.removeAttribute('data-pressed');
    surface.removeAttribute('data-pressure-phase');
    surface.removeAttribute('data-left-pressed');
    surface.removeAttribute('data-highlight-tracking');
    for (const property of [
      '--amll-cover-rotate-x',
      '--amll-cover-rotate-y',
      '--amll-cover-highlight-x',
      '--amll-cover-highlight-y',
      '--amll-cover-highlight-scale-x',
      '--amll-cover-highlight-scale-y',
      '--amll-cover-highlight-opacity',
    ]) {
      surface.style.removeProperty(property);
    }
  };

  const updateCoverPressure = (
    event: PointerEvent,
    phase: 'enter' | 'move' | 'press',
    trackHighlight = false,
  ) => {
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
    // 倾角与左键少量下压共用同一段 transform 过渡，从当前姿态连续重定向，无需排队。
    surface.style.setProperty('--amll-cover-rotate-x', `${-y * maxTilt}deg`);
    surface.style.setProperty('--amll-cover-rotate-y', `${x * maxTilt}deg`);
    // 用同一组倾角归一化折射强度，高光偏向抬起的一侧；左键加深倾斜时自然增强。
    const tiltX = (x * maxTilt) / 12;
    const tiltY = (y * maxTilt) / 12;
    const highlightStrength = Math.min(1, Math.hypot(tiltX, tiltY));
    surface.style.setProperty('--amll-cover-highlight-x', `${-tiltX * 18}%`);
    surface.style.setProperty('--amll-cover-highlight-y', `${-tiltY * 18}%`);
    if (highlightStrength > 0.02) {
      // 由倾斜向量求完整方向，以最短角差连续旋转，跨越 ±180° 不会反向绕一整圈。
      // 接近中心时保留方向并淡出，避免微小坐标噪声让光斑突然翻转。
      const direction = (Math.atan2(tiltY, tiltX) * 180) / Math.PI;
      const delta = ((((direction - coverHighlightRotation + 180) % 360) + 360) % 360) - 180;
      coverHighlightRotation += delta;
    }
    surface.style.setProperty('--amll-cover-highlight-rotation', `${coverHighlightRotation}deg`);
    surface.style.setProperty('--amll-cover-highlight-scale-x', `${1 + highlightStrength * 0.22}`);
    surface.style.setProperty('--amll-cover-highlight-scale-y', `${1 - highlightStrength * 0.12}`);
    surface.style.setProperty('--amll-cover-highlight-opacity', `${highlightStrength * 0.6}`);
    if (leftDown) surface.setAttribute('data-left-pressed', '');
    else surface.removeAttribute('data-left-pressed');
    surface.setAttribute('data-pressed', '');
    surface.setAttribute('data-pressure-phase', phase);
    if (phase === 'move' || trackHighlight) coverHighlightTracking = true;
    if (coverHighlightTracking) surface.setAttribute('data-highlight-tracking', '');
    else surface.removeAttribute('data-highlight-tracking');
  };

  const handleCoverPointerEnter = (event: PointerEvent) => {
    coverHighlightTracking = false;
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
    updateCoverPressure(event, 'move', true);
  };

  const handleCoverPointerUp = (event: PointerEvent) => {
    if (event.button !== 0) return;
    updateCoverPressure(event, 'move', true);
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
