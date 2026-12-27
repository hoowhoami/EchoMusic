export interface WindowFrameState {
  visible: boolean;
  radius: number;
  clientCorners?: boolean;
  maximized: boolean;
  fullscreen: boolean;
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
