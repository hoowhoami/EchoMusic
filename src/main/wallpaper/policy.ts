/**
 * 壁纸的绘制策略：把「是否在放歌、这块屏的前台窗口是否最大化、以及暂停时怎么处理」
 * 换算成每块屏的目标帧率与可见性。这里是纯函数，便于单元测试。
 *
 * 停画只看「前台窗口是否在这块屏上最大化」：最大化窗口把整块屏盖住，桌面壁纸
 * 没有观众；只是有窗口遮挡（拖动、普通窗口、贴靠半屏）不触发任何降帧。
 */
import type { WallpaperPauseBehavior } from '../../shared/wallpaper';

/**
 * 'fullscreen' 不是这里算出来的：独占全屏时主进程已经把窗口销毁了，
 * 只是拿它当状态页上的展示原因，判定链里没有这一档。
 */
export type WallpaperFrameReason =
  'disabled' | 'detached' | 'fullscreen' | 'maximized' | 'paused' | 'playing';

export interface WallpaperFrameInput {
  enabled: boolean;
  attached: boolean;
  playing: boolean;
  /** 前台窗口是否就在这块屏上最大化：是的话整块屏被盖住，停画。 */
  foregroundMaximized: boolean;
  pauseBehavior: WallpaperPauseBehavior;
  /** 正常渲染时的目标帧率。 */
  playingFps: number;
}

export interface WallpaperFramePolicy {
  frameRate: number;
  visible: boolean;
  reason: WallpaperFrameReason;
}

export const resolveWallpaperFrame = (input: WallpaperFrameInput): WallpaperFramePolicy => {
  if (!input.enabled) return { frameRate: 0, visible: false, reason: 'disabled' };
  if (!input.attached) return { frameRate: 0, visible: false, reason: 'detached' };
  // 「暂停」先于「前台最大化」判定：pauseBehavior==='hide' 说的是「没在放歌就把壁纸藏起来」，
  // 这个语义与前台窗口是什么状态无关，不能被最大化分支顶掉。
  if (!input.playing) {
    if (input.pauseBehavior === 'hide') {
      return { frameRate: 0, visible: false, reason: 'paused' };
    }
    // 暂停且保留画面：画面本来就不动，整页冻结即可。
    return { frameRate: 0, visible: true, reason: 'paused' };
  }
  // 前台窗口最大化：整块屏被盖住，画面冻在原地，窗口留着，切回来立即续上。
  // 这里不隐藏窗口——隐藏会让恢复时多一次重显示与复摆。
  if (input.foregroundMaximized) {
    return { frameRate: 0, visible: true, reason: 'maximized' };
  }
  return { frameRate: Math.max(1, Math.round(input.playingFps)), visible: true, reason: 'playing' };
};
