// 桌面歌词顶部工具栏的响应式布局计算。
// 宽窗口完整展示；变窄时按优先级隐藏次要按钮并收进「更多」菜单，
// 保证任何宽度下中间播放控制与两侧按钮组都不会互相重叠。

export interface DesktopLyricToolbarLayoutInput {
  /** 是否为竖排布局 */
  vertical: boolean;
  /** 当前是否有歌词（决定偏移按钮是否可用） */
  hasLyrics: boolean;
  /** 当前是否有翻译或音译（决定翻译/音译开关是否可用） */
  hasSecondary: boolean;
  /** 是否有歌名可显示 */
  hasTrackName: boolean;
}

export interface DesktopLyricToolbarLayout {
  /** 工具栏内边距（同时用于定位「更多」菜单） */
  inset: number;
  /** 是否使用紧凑尺寸 */
  compact: boolean;
  /** 左右两侧剩余宽度不足以放下单个按钮时，改用两端对齐排布 */
  split: boolean;
  buttonSize: number;
  gap: number;
  /** 中间播放控制组宽度 */
  centerWidth: number;
  /** 左右每侧可用宽度 */
  sideSize: number;
  /** 是否显示上一首/下一首 */
  skips: boolean;
  showTitle: boolean;
  offsets: boolean;
  texts: boolean;
  source: boolean;
  settings: boolean;
  lock: boolean;
  close: boolean;
  /** 是否显示「更多」按钮 */
  more: boolean;
  /** 「更多」菜单是否改用纯图标网格（窗口极窄时） */
  menuIconGrid: boolean;
}

// 完整布局所需的最小工具栏内容宽度：
// 播放控制组 108 + 左右两侧各 222 + 两列间隙 24 + 窗口左右内边距 24。
const FULL_TOOLBAR_CONTENT_WIDTH = 576;
const TITLE_MINIMUM_WIDTH = 64;

export function computeDesktopLyricToolbarLayout(
  width: number,
  input: DesktopLyricToolbarLayoutInput,
): DesktopLyricToolbarLayout {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 0;

  // 竖排布局使用固定侧栏，由纵向排布承载全部按钮，不参与横向收缩。
  if (input.vertical) {
    const buttonSize = 30;
    const gap = 6;
    return {
      inset: 10,
      compact: false,
      split: false,
      buttonSize,
      gap,
      centerWidth: 3 * buttonSize + 2 * gap,
      sideSize: buttonSize,
      skips: true,
      showTitle: false,
      offsets: input.hasLyrics,
      texts: input.hasSecondary,
      source: true,
      settings: true,
      lock: true,
      close: true,
      more: false,
      menuIconGrid: false,
    };
  }

  const inset = safeWidth < 240 ? 8 : 12;
  const extent = Math.max(0, safeWidth - inset * 2);
  const compact = extent < FULL_TOOLBAR_CONTENT_WIDTH;
  const buttonSize = compact ? 30 : 32;
  const gap = compact ? 2 : 6;
  const headerGap = compact ? 6 : 12;
  const clearance = headerGap;
  // 中间播放控制组内部间距固定为 6px。
  const transportWidth = 3 * buttonSize + 12;
  const skips =
    extent >= transportWidth + 2 * (clearance + Math.max(TITLE_MINIMUM_WIDTH, buttonSize));
  const centerWidth = skips ? transportWidth : buttonSize;
  const sideSize = Math.floor((extent - centerWidth) / 2) - clearance;
  const split = sideSize < buttonSize;

  const buttons = (count: number) => count * buttonSize + Math.max(0, count - 1) * gap;
  // 翻译/音译两个槽位始终按两格预算，避免切换歌曲出现按钮跳动。
  const languageSize = 2 * buttonSize + gap;
  const offsetSize = 3 * buttonSize + 2 * gap;
  const rightFullWidth = buttons(4) + languageSize;
  const allFit =
    skips && sideSize >= rightFullWidth && sideSize >= TITLE_MINIMUM_WIDTH + offsetSize + gap;

  const showTitle = !split && input.hasTrackName && sideSize >= TITLE_MINIMUM_WIDTH;
  const offsets = input.hasLyrics && allFit;
  const texts =
    input.hasLyrics && input.hasSecondary && (allFit || sideSize >= languageSize + buttons(3));
  const source = allFit;
  const settings = allFit;
  const lock = sideSize >= buttons(3);
  const close = sideSize >= buttons(2);
  const more = !allFit;

  return {
    inset,
    compact,
    split,
    buttonSize,
    gap,
    centerWidth,
    sideSize,
    skips,
    showTitle,
    offsets,
    texts,
    source,
    settings,
    lock,
    close,
    more,
    menuIconGrid: safeWidth < 220,
  };
}
