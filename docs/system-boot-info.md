# 系统启动信息（`system:get-boot-info`）

## 它是做什么的

给渲染层一个「这台机器什么时刻开机的 / 已经连续运行多久」的读数。它回答的是**操作系统**层面的问题，
不是应用自己的启动耗时；想知道应用启动多久，用进程内的 `performance.now()` 之类，不要拿这个接口凑。

## 调用链

| 位置                         | 说明                                                                       |
| ---------------------------- | -------------------------------------------------------------------------- |
| `src/main/ipc/system.ts`     | `ipcRegistry.registerHandler('system:get-boot-info', ...)`，唯一实现在这里 |
| `src/preload/index.ts`       | `getBootInfo: () => ipcRenderer.invoke('system:get-boot-info')`            |
| `src/renderer/electron.d.ts` | `getBootInfo: () => Promise<BootInfo>`                                     |
| `src/shared/system.ts`       | `BootInfo` 类型定义（主进程、preload、渲染层共用同一份）                   |

## 返回字段

```ts
interface BootInfo {
  /** 系统已连续运行的秒数。 */
  uptimeSec: number;
  /** 本次开机的时刻（毫秒时间戳，按 uptimeSec 反推）。 */
  bootTimeMs: number;
  /** 当前平台是否支持用 --autostart 区分自启动（目前仅 Windows）。 */
  autoStartArgSupported: boolean;
  /** 本次进程是否由带 --autostart 的自启动项拉起；平台不支持时恒为 false。 */
  autoStarted: boolean;
}
```

- `uptimeSec` 直接来自 Node 的 `os.uptime()`，**整数秒**，向下取整。
- `bootTimeMs` 是 `Date.now() - uptimeSec * 1000`，用秒级 uptime 反推出来的近似值：**最多可能差一秒**，
  而且系统休眠/时钟调整期间它不会重新对齐，所以它只适合做「大概什么时候开的机」这种粗粒度展示，
  **不要拿它算时间差、也不要当定时依据**。
- `autoStartArgSupported`：表示**平台能力**——Windows 为 `true`，其它平台为 `false`；未打包的开发态虽然不实际注册登录项，该字段仍按平台返回 `true`。
- `autoStarted`：Windows 上检查当前进程的 `process.argv` 是否包含 `--autostart`。应用在 `src/main/window/index.ts` 注册开机自启动时会写入该参数（`AUTO_START_ARG`），所以从自启动项拉起为 `true`、用户手动打开为 `false`；非 Windows 忽略该参数，恒为 `false`。插件据此判断"是不是开机自启"，不再受开机后多久才启动的影响。
  - 升级边界：旧版本已开启自启的注册项不带 `--autostart`，升级后首次由自启拉起时该字段仍为 `false`；同次启动会把登录项重写为带参数版本，之后的自启动即可正确识别。
- 四个值都是采样当时的事实，不做缓存；接口本身不返回约定之外的字段，新增字段要同步改 `src/shared/system.ts`。

## 为什么不做成推断

主进程能直接拿到的只有 uptime，除此之外任何「上次休眠了多久」「时钟被调过没有」都是猜的。
接口只暴露能直接读到的事实，判断交给调用方。
