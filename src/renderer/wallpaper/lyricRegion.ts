/**
 * 歌词区域上报的判据：省电策略要知道「歌词那块地方有没有被别的窗口盖住」，
 * 页面负责测量，这里只决定「这次测出来的矩形要不要告诉主进程」。
 *
 * 拆成纯函数是为了能脱离 DOM 验证去重与强制重报，不必把整页组件拖进测试。
 */
export interface LyricRegionRect {
  left: number;
  top: number;
  width: number;
  height: number;
  dpr: number;
}

/** 去重键只认位置与尺寸：dpr 变了但布局没变时不需要重报。 */
export const lyricRegionKey = (region: LyricRegionRect): string =>
  [region.left, region.top, region.width, region.height]
    .map((value) => Math.round(value))
    .join(',');

/**
 * 该不该发。force 用于去重键不可信的时刻 —— 窗口尺寸变了、冻结启停：
 * 这时布局与上次可能算出同一个键，但主进程手里的矩形已经属于旧窗口，必须重报。
 */
export const shouldReportLyricRegion = (previousKey: string, key: string, force = false): boolean =>
  force || key !== previousKey;
