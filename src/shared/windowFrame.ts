export interface WindowFrameState {
  visible: boolean;
  radius: number;
  clientCorners?: boolean;
  maximized: boolean;
  fullscreen: boolean;
  /**
   * 贴靠布局当前是否真正可用：Win11 且窗口非透明、原生子类安装成功时为 true。
   * 渲染层以此决定是否隐藏最大化按钮的自定义 tooltip，是能力的唯一结论。
   */
  snapLayouts?: boolean;
}

/** Win11 首个版本（21H2）的 build 号；贴靠布局自该版本起支持。 */
export const WINDOWS_11_SNAP_LAYOUT_MIN_BUILD = 22000;

export function supportsWindowSnapLayouts(platform: string, buildNumber: number): boolean {
  return (
    platform === 'win32' &&
    Number.isFinite(buildNumber) &&
    buildNumber >= WINDOWS_11_SNAP_LAYOUT_MIN_BUILD
  );
}
