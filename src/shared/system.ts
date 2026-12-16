/**
 * 系统运行状态与开机自启标记。
 *
 * 只暴露进程能直接拿到的事实，不做推断：
 * - uptimeSec 是 Node os.uptime() 的返回值，bootTimeMs 由它与当前时间换算；
 * - autoStartArgSupported 表示平台能力（Windows 为 true，未打包的开发态不实际注册登录项也会为 true）；
 * - autoStarted 只看当前进程参数是否包含 --autostart，旧版不带参数的自启动项首次升级启动时为 false。
 */

/** Windows 自启动项写给应用的标记参数，用来区分「被自启动项拉起」和「手动打开」。 */
export const AUTO_START_ARG = '--autostart';

export interface BootInfo {
  /** 系统已连续运行的秒数。 */
  uptimeSec: number;
  /** 本次开机的时刻（毫秒时间戳，按 uptimeSec 反推）。 */
  bootTimeMs: number;
  /** 当前平台是否支持用 --autostart 区分自启动（平台能力，目前仅 Windows 为 true；未打包开发态不实际注册）。 */
  autoStartArgSupported: boolean;
  /** 本次进程是否由带 --autostart 的自启动项拉起；平台不支持时恒为 false。旧版无参数自启动项首次升级启动为 false，登录项重写后下一次恢复。 */
  autoStarted: boolean;
}
