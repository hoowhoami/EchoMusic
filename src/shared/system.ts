/**
 * 系统运行状态。
 *
 * 只暴露进程能直接拿到的事实，不做推断：uptimeSec 是 Node os.uptime() 的返回值，
 * bootTimeMs 由它与当前时间换算，调用方自己决定怎么用。
 */
/** Windows 自启动项写给应用的标记参数，用来区分"被自启动项拉起"和"手动打开"。 */
export const AUTO_START_ARG = '--autostart';

export interface BootInfo {
  /** 系统已连续运行的秒数。 */
  uptimeSec: number;
  /** 本次开机的时刻（毫秒时间戳，按 uptimeSec 反推）。 */
  bootTimeMs: number;
  /** 当前平台是否支持用 --autostart 区分自启动（目前仅 Windows）。 */
  autoStartArgSupported: boolean;
  /** 本次进程是否由带 --autostart 的自启动项拉起；平台不支持时恒为 false。 */
  autoStarted: boolean;
}
