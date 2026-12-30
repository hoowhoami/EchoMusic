# 壁纸帧率契约

> 平台支持：Windows 把窗口挂进 Explorer 的 WorkerW；macOS 与 Linux X11 使用 Electron 的 `desktop` 窗口类型（桌面背景层）；Linux 原生 Wayland 会话没有桌面背景层，壁纸不可用。
>
> Linux 上桌面窗口的堆叠由窗口管理器决定：KDE、Xfce 等会把 `_NET_WM_WINDOW_TYPE_DESKTOP` 放到图标之下；GNOME/Mutter 固定桌面层顺序，壁纸可能盖住桌面图标（客户端无法改变，需依赖 Shell 扩展）。

壁纸窗口的帧率不是固定值：每块屏各配一档（30–240 帧，上限由屏幕刷新率压住），这块屏的前台窗口最大化时整页冻结（这一项只在 Windows 判定；macOS / Linux 不监控前台窗口），其它遮挡（拖动窗口、普通窗口、贴靠半屏）不降帧。这些限制原先只作用在宿主自己的绘制循环（`src/renderer/utils/frameBudget.ts` 的 `scheduleDrawFrame`）上，插件自绘的画面走自己的循环，宿主碰不到。

从 2.3.3 起宿主把这份设定公开成契约，由插件自己遵守。

## 形态

```ts
interface WallpaperFrameMode {
  /** 目标帧率；0 表示不限（主窗口，或壁纸没设帧率）。 */
  fps: number;
  /** true 表示壁纸现在看不见，应当完全停止出帧。 */
  frozen: boolean;
}
```

- `fps` 是**上限**，不是保证值：屏幕刷新率更低时以刷新率为准，宿主也不会为插件补帧。
- `fps: 0` 与 `fps: 30` 含义不同，前者是「不限」，后者是「最多 30 帧」，不要用 0 表示暂停（暂停看 `frozen`）。
- 主窗口里的插件同样能读，拿到的是 `{ fps: 0, frozen: false }`。

## 读取方式

### 1. 歌词页插件上下文（推荐）

歌词页插件拿到的 `page` 上下文里带一份响应式设定：

```ts
const fps = computed(() => props.page.state.value.view.frame.fps);
const frozen = computed(() => props.page.state.value.view.frame.frozen);
```

`view.wallpaper`（是不是壁纸窗口）与 `view.clearBackground`（是不是仅歌词）也在同一处，可以一起判断。

### 2. window 事件（自绘循环、非歌词页插件）

```ts
const MODE_EVENT = 'echomusic:wallpaper-frame';

let mode = { fps: 0, frozen: false };
window.addEventListener(MODE_EVENT, (event) => {
  mode = (event as CustomEvent<typeof mode>).detail;
  // 冻结解除后要主动续上循环：这里就是恢复时机
});

function tick(now: number) {
  if (mode.frozen) return resumeLater(); // 冻结：彻底停住，等事件唤醒
  draw(now);
  const wait = mode.fps > 0 ? Math.max(0, 1000 / mode.fps - (performance.now() - now)) : 0;
  wait > 0 ? setTimeout(() => requestAnimationFrame(tick), wait) : requestAnimationFrame(tick);
}
```

### 3. `ctx.graphics` 动画循环

用 `ctx.graphics.createCanvas()` 拿到画布并调用 `start(draw)` 的插件**不需要做任何事**：宿主的托管循环已经按契约排帧（冻结时停住，解除后自动续上，`fps > 0` 时按目标帧率排队）。

## 注意事项

- 事件只在设定**真正变化**时派发，不要指望它每帧都来；首帧之前先按 `{ fps: 0, frozen: false }` 处理。
- 冻结期间宿主仍会让 `html` 带上 `wallpaper-frozen` 类（CSS 动画会停），但 Canvas / WebGL / Web Animations 不会自己停，必须按契约处理。
- 插件如果把画面放进 iframe（例如自带前端应用的皮肤），父窗口收到事件后需要自己 `postMessage` 转进去，跨窗口事件不会自动送达。
- 能替插件回 ack 的只有**本地来源**的 iframe：包内文件（`file://`）、`blob:`，以及插件用 webServer 能力起的 `127.0.0.1`/`localhost` 服务。指向其它 http(s) 地址的 iframe（内嵌的统计、第三方视频之类）照常收得到设定广播，但宿主不认它的 ack —— 插件自绘面的 ack 必须来自自己可控的本地页面，否则一个远端脚本就能把没接契约的壁纸伪造成受控。
- 只有**这块屏的前台窗口最大化**时宿主才冻结页面；有窗口遮挡但前台窗口没有最大化时仍按设定帧率跑，插件不要把普通遮挡当作停画信号。
- 没接契约的插件的取舍：宿主识别不到它是否停住，前台窗口最大化、整块屏被盖住时会把窗口整个隐藏来止住它；但「暂停 + 保留画面」时窗口保持可见（否则整张壁纸会从桌面消失），这类插件在暂停期间会继续动画、继续占用 GPU/CPU。接了契约（回 ack）的插件没有这个问题。
- 「暂停时把画面留在桌面上」（`pauseBehavior` 为 `'freeze'`）这种冻结，在**插件还没画出过画面**时（冷启动就处于暂停）会按退避补几次短暂唤醒（`frozen: false`，各约 1 秒，累计约 11 秒）再冻住：引擎与素材还没就绪，头一次放开画出来的常常是空场景，最后一次冻住的才是带内容的那一帧。整轮唤醒期间（含中间的间隔）宿主把插件画面藏起来（`body.wallpaper-warming` 下的 `iframe` 与 `ctx.graphics` 画布 `opacity: 0`），插件照常排帧但用户看不到，露出来的直接是冻住的那一帧；这期间插件若声明接管歌词，也只记下来，等这一轮结束再让位，免得中途露出空白。**预热只作用于有上述自绘画面且帧门控受控的插件**：纯 DOM 皮肤（画面是宿主文档内的 DOM 节点，不在隐藏选择器内、挂载即有内容）不进入预热，声明接管后立即让位、不经历预热等待；预热途中若插件变为不受控（如 iframe 3 秒未回 ack）或条件不再满足，会提前结束预热并立即补上已声明的接管。播过一次之后暂停不再预热，画面立即停在最后一帧（文档真正重载换了一份文档除外，且仍只在满足上述条件时补预热）。插件不需要为此做特殊处理。

## 歌词接管契约

壁纸窗口里的歌词有两种来源：宿主自己的歌词页，或者皮肤插件自己画的歌词。宿主默认**不隐藏**自己的歌词页，只有插件明确声明「这一屏我能画歌词」才让位，避免出现「插件没画、宿主也藏了」的空白桌面。

### 1. 宿主问：`echomusic:wallpaper-mode`

```ts
window.addEventListener('echomusic:wallpaper-mode', (event) => {
  const { mode } = (event as CustomEvent<{ mode: 'follow' | 'lyric' }>).detail;
  // 'follow'：内容跟随主界面歌词页；'lyric'：只把歌词铺在桌面上
});
```

宿主在三种时机发问：壁纸页挂载后、内容模式切换后、插件运行时被重建或停用后（旧答复作废，需要重新应答）。插件就绪通常晚于挂载那一刻，所以一次问不到不会就此作罢：超时或答 `available: false` 后，宿主每秒再问一次，最多 30 次，直到插件接管。

### 2. 插件答：`echomusic:wallpaper-lyrics`

```ts
window.dispatchEvent(
  new CustomEvent('echomusic:wallpaper-lyrics', { detail: { available: true } }),
);
```

- 只有 `available === true` 才会接管；`false`、缺字段或不回话都按「插件不画歌词」处理。
- 宿主每轮等 3 秒；超时就先用自己的歌词页，并在之后每秒重问（最多 30 次）。插件在任意一轮答 `available: true` 都能立刻接管，不需要额外触发；唯一例外是自绘面插件的冷启动预热那一轮——那时插件画面还藏着，接管会推迟到预热结束（见「注意事项」中的暂停预热说明）。
- 接管后宿主**卸载**内置版式（工具栏与歌词主体整块 `v-if` 掉），不隐藏整个歌词页——插件页就挂在歌词页内部，整页隐藏会把它一起藏掉。这里必须卸载而不是 `visibility: hidden`：内置歌词用 AMLL 那套逐字遮罩，元素留在文档里就会继续每帧算遮罩、改样式，占掉主线程近三成 CPU（实测壁纸窗口只有 16 帧、画面一顿一顿的），插件自绘的画面再快也被拖住。
- 接管期间 `body` 会带上 `wallpaper-plugin-lyrics` 类，插件可以用它调整自己的样式（例如去掉重复的留白）；这个类名只表示「歌词归插件画」，不表示宿主该不该显示页面。

### 3. 与只读镜像的关系

壁纸窗口是主窗口画面的只读副本：歌词、播放进度、外观全部来自快照，它自己不会再发歌词请求，也不会写回持久化状态。插件在壁纸窗口里不要依赖「写设置立即生效」这类副作用，那类写入在镜像窗口里会被丢掉。
