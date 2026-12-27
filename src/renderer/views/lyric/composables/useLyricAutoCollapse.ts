import { onScopeDispose, ref, watch, type ComputedRef } from 'vue';
import type { LyricAutoCollapseConfig } from '../skins/config';

export interface UseLyricAutoCollapseOptions {
  /**
   * 收起目标：
   * - 'lyric'（写真）：无操作后收起歌词本身到底部两行；
   * - 'controls'（其它内置皮肤）：无操作后仅隐藏底部控制栏，歌词本身不变。
   */
  mode: ComputedRef<'lyric' | 'controls'>;
  /** 当前内置皮肤的自动收起配置（按皮肤键隔离）。 */
  settings: ComputedRef<LyricAutoCollapseConfig>;
  /** 当前皮肤 key：切换皮肤时重置收起状态，再按新皮肤自己的配置重新计时。 */
  skinKey: ComputedRef<string>;
  /** 本地收起逻辑是否生效（主窗口内置皮肤展示中、非让位给插件页面时启用）。 */
  enabled: ComputedRef<boolean>;
  /** 外部强制歌词收起状态（动态壁纸窗口的写真皮肤由播放页广播下发）；有值时本地不计时。 */
  forcedCollapsed?: ComputedRef<boolean | undefined>;
  /** 歌词收起状态变化回调（主窗口写真借此同步到壁纸共享状态）；作用域销毁时回调一次 false。 */
  onCollapsedChange?: (collapsed: boolean) => void;
}

/**
 * 内置皮肤的自动收起逻辑（源自写真）：
 * - 写真（lyric 模式）：无操作延迟后歌词收拢为底部两行；鼠标移动在未收起时重排计时；
 *   滚轮展开后重新计时；点击按钮手动展开后保持展开（manualExpanded），直到再次点击手动收起。
 *   若写真收起时隐藏了底部控制栏，鼠标移动会先恢复控制栏显示（歌词保持收起），再次闲置后控制栏重隐藏。
 * - 其它皮肤（controls 模式）：歌词本身不动，无操作延迟后隐藏底部控制栏；
 *   鼠标移动立即恢复控制栏显示并重新计时，关闭开关立即恢复控制栏。
 */
export function useLyricAutoCollapse(options: UseLyricAutoCollapseOptions) {
  const isLyricCollapsed = ref(false);
  const isControlsHidden = ref(false);
  /** 写真歌词保持收起期间，鼠标活动临时把底部控制栏重新展开；再次闲置后复位。 */
  const isControlsRevealed = ref(false);
  const manualExpanded = ref(false);
  let collapseTimer: ReturnType<typeof setTimeout> | null = null;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let lastMouseMoveAt = 0;

  const clearCollapseTimer = () => {
    if (collapseTimer !== null) {
      clearTimeout(collapseTimer);
      collapseTimer = null;
    }
  };

  const clearInitialTimer = () => {
    if (initialTimer !== null) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
  };

  const clearAllTimers = () => {
    clearCollapseTimer();
    clearInitialTimer();
  };

  const canRunLocalTimer = () =>
    options.enabled.value && options.forcedCollapsed?.value === undefined;

  const scheduleCollapse = () => {
    clearCollapseTimer();
    clearInitialTimer();
    if (!canRunLocalTimer()) return;
    if (!options.settings.value.autoCollapseEnabled) return;
    if (options.mode.value === 'lyric' && !isLyricCollapsed.value && manualExpanded.value) return;
    const delay = Math.max(options.settings.value.autoCollapseDelay || 5, 5) * 1000;
    collapseTimer = setTimeout(() => {
      collapseTimer = null;
      if (options.mode.value === 'lyric') {
        if (isLyricCollapsed.value) isControlsRevealed.value = false;
        else isLyricCollapsed.value = true;
      } else {
        isControlsHidden.value = true;
      }
    }, delay);
  };

  const scheduleInitialCollapse = () => {
    clearInitialTimer();
    if (!canRunLocalTimer()) return;
    initialTimer = setTimeout(() => {
      initialTimer = null;
      scheduleCollapse();
    }, 500);
  };

  const handleCollapseClick = () => {
    // 只有歌词收起模式提供手动收起/展开按钮
    if (
      options.mode.value !== 'lyric' ||
      !options.enabled.value ||
      options.forcedCollapsed?.value !== undefined
    )
      return;
    clearInitialTimer();
    isControlsRevealed.value = false;
    if (!isLyricCollapsed.value) {
      manualExpanded.value = false;
      clearCollapseTimer();
      isLyricCollapsed.value = true;
      return;
    }
    // 点开就保持展开，不再按定时器自己缩回去。
    manualExpanded.value = true;
    clearCollapseTimer();
    isLyricCollapsed.value = false;
  };

  const handleMouseMove = () => {
    if (!canRunLocalTimer()) return;
    // 控制栏隐藏时鼠标一动立即恢复显示，不节流，保证手感跟手
    if (options.mode.value === 'controls' && isControlsHidden.value) {
      isControlsHidden.value = false;
    }
    if (options.mode.value === 'lyric' && isLyricCollapsed.value) {
      isControlsRevealed.value = true;
    }
    const now = Date.now();
    if (now - lastMouseMoveAt < 200) return;
    lastMouseMoveAt = now;
    scheduleCollapse();
  };

  const handleWheel = () => {
    if (!canRunLocalTimer()) return;
    if (options.mode.value === 'controls') {
      isControlsHidden.value = false;
      scheduleCollapse();
      return;
    }
    isControlsRevealed.value = false;
    if (isLyricCollapsed.value) {
      isLyricCollapsed.value = false;
    }
    scheduleCollapse();
  };

  watch(
    isLyricCollapsed,
    (collapsed) => {
      options.onCollapsedChange?.(collapsed);
    },
    { immediate: true },
  );

  if (options.forcedCollapsed) {
    watch(
      options.forcedCollapsed,
      (collapsed) => {
        if (collapsed === undefined) return;
        clearAllTimers();
        manualExpanded.value = !collapsed;
        isLyricCollapsed.value = collapsed;
        isControlsHidden.value = false;
        isControlsRevealed.value = false;
      },
      { immediate: true },
    );
  }

  // 切换皮肤/模式或切换为插件接管页面时恢复展开，避免上一皮肤的收起状态串到新皮肤。
  watch(
    [options.mode, options.skinKey, options.enabled],
    ([mode, key, isEnabled], [previousMode, previousKey, previousEnabled]) => {
      if (mode === previousMode && key === previousKey && isEnabled === previousEnabled) return;
      clearAllTimers();
      manualExpanded.value = false;
      isLyricCollapsed.value = options.forcedCollapsed?.value ?? false;
      isControlsHidden.value = false;
      isControlsRevealed.value = false;
      if (isEnabled) scheduleInitialCollapse();
    },
  );

  // 开关或延迟调整即时生效：关闭时清掉未触发的定时器并恢复控制栏；开启/改延迟时未收起则按新参数重排。
  // 皮肤切换引起的配置变化交给上方 watch 统一按 500ms 缓冲排期，避免重复计时。
  let settingsOwnerToken = `${options.skinKey.value}:${options.mode.value}`;
  watch(
    () =>
      [
        options.settings.value.autoCollapseEnabled,
        options.settings.value.autoCollapseDelay,
      ] as const,
    ([autoEnabled], [previousAutoEnabled]) => {
      const currentToken = `${options.skinKey.value}:${options.mode.value}`;
      if (currentToken !== settingsOwnerToken) {
        settingsOwnerToken = currentToken;
        return;
      }
      if (!autoEnabled) {
        clearAllTimers();
        isControlsHidden.value = false;
        isControlsRevealed.value = false;
        return;
      }
      if (previousAutoEnabled === false) manualExpanded.value = false;
      scheduleCollapse();
    },
  );

  // 初始 500ms 后启动第一次倒计时（与原写真皮肤一致，留出页面入场时间）。
  scheduleInitialCollapse();

  onScopeDispose(() => {
    clearAllTimers();
    options.onCollapsedChange?.(false);
  });

  return {
    isLyricCollapsed,
    isControlsHidden,
    isControlsRevealed,
    manualExpanded,
    handleCollapseClick,
    handleMouseMove,
    handleWheel,
    scheduleCollapse,
  };
}
