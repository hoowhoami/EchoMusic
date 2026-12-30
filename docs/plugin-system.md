# 插件系统

EchoMusic 支持在线插件源和本地插件。插件可以注册页面、侧边栏入口、设置面板、播放器按钮、歌曲菜单、快捷键和后台任务，也可以接入音源、自定义曲目收藏、歌词、实时频谱、触控板原始输入、独立浮窗、本地文件、SQLite、网络请求、TCP 设备服务、本地 HTTP / WebSocket 服务与备份恢复。

声明 `favorites` 与 `audioSource` 能力的插件可通过 `ctx.player.favorites.registerProvider()` 让自定义曲目接入宿主红心：收藏数据仍由插件存储，宿主负责播放栏、歌词页、Mini、任务栏与 nowPlaying 快照的状态同步和操作反馈。

**自定义曲目收藏契约**

- 曲目身份：插件通过播放/队列 API 入队歌曲时，凡显式提供 `sourceId` 的曲目按插件自定义曲目处理：宿主盖章 `pluginSource = <插件ID>/<sourceId>`，并把 `id` 改写为宿主全局唯一 id `<插件ID>:<sourceId>`（插件侧原始身份保留在 `sourceId`）；播放定位、当前曲目、优先播放队列与队列移除都使用该宿主 id。未提供 `sourceId` 的入队曲目按宿主曲库歌曲处理，不盖章、不改写 `id`，始终沿用宿主酷狗收藏流程（即使 hash 是 32 位十六进制）。已盖章来源不会被改写，插件之间不能接管彼此的曲目；不同插件的自定义曲目即使原始 id/hash 相同也视为不同曲目。
- 注册：`registerProvider(id, { sourcePrefix, getState, setState })`。`sourcePrefix` 必须位于本插件命名空间内（以 `<插件ID>/` 开头，字符集 `[a-zA-Z0-9_.:/-]`，最长 256），按路径段匹配且不能与其它提供方重叠；同一 `(插件ID, id)` 重注册会替换旧租约，失败的注册不会破坏已生效的提供方；最多 128 个提供方。
- 回调：`getState({ track, request })` 与 `setState({ track, request, favorite })` 支持同步结果或 Promise，必须返回 `{ favorite: boolean }`。`track` 是队列曲目的快照拷贝（`sourceId` 保留插件声明的原始值，`id` 为宿主分配的全局唯一 id，`pluginSource` 为宿主限定命名空间），修改不会回写宿主；`request.signal` 为 AbortSignal，接入 `ctx.net`/`ctx.tcp` 等可取消 API 后，超时、切歌、账号切换或租约撤销会真正中止传输。
- 超时与错误：单次回调最长 5 秒；超时或失败会保留最近一次已确认值，显式操作提示错误、不自动重放写入。状态缓存最多 128 项 / 约 8MB，按需读取，不轮询。
- 句柄：`active/key/revision` 标识租约；`invalidate(sourceId?)` 让宿主重读指定来源（可传原始 `sourceId` 或完整 `pluginSource`，省略表示全部；写入期间到达的失效会在写入结束后重读）；`dispose()` 撤销注册。
- 状态与事件：`ctx.player.favoriteState` 提供 `available/known/favorite/loading/busy/error`（曲库收藏尚未加载完成时 `known` 为 false），`ctx.player.isFavorite`、`ctx.player.toggleFavorite()` 与宿主红心行为一致；`ctx.events.on('favoritechange', payload)` 在收藏值或可用、已知、加载、忙碌、错误状态变化以及当前曲目切换时派发完整播放器快照。
- 宿主收藏动作：宿主歌单 store 的 `isFavoriteSong`、`addToFavorites`、`removeFavoriteSong` 对插件自定义曲目统一路由到对应提供方，不会写入酷狗「我喜欢」；两个写入动作等待提供方结算后返回最终是否处于目标状态，随后同步读取 `isFavoriteSong` 即可拿到新值。直接使用这些动作的插件因此与宿主红心保持同一语义。

```js
const provider = ctx.player.favorites.registerProvider('stations', {
  sourcePrefix: `${ctx.id}/station/`,
  getState: ({ track, request }) => radioFavorites.read(track.sourceId, request.signal),
  setState: ({ track, favorite, request }) =>
    radioFavorites.save(track.sourceId, favorite, request.signal),
});
// 页内直接修改存储后通知宿主重读
await radioFavorites.save(sourceId, desired, pageSignal);
provider?.invalidate(sourceId);
ctx.events.on('favoritechange', (snapshot) => {
  showCurrentFavorite(snapshot.favorite, snapshot.favoriteKnown, snapshot.favoriteBusy);
});
```

旧版本已持久化的插件队列曲目没有 `pluginSource`，重新入队后才会接入插件收藏。

**曲库版本号与最近播放归并**

曲库歌曲的队列 `id` 可用稳定的自定义字符串。宿主入参顶层的 `songId` 可能来自上游 mapper 的 audio_id，不保证是 MixSongID，入队盖章不会把它转写为 `song_id`。已知酷狗歌曲版本号时，请在曲目顶层显式传入十进制 `mixSongId` 或 `song_id`（均按 MixSongID 口径；`song_id` 优先级最高，支持超出 2^53 的十进制字符串）。最近播放据此合并本机与云端记录，移除时按同一版本号处理云端记录；不要把宿主 `songId` 或插件私有编号放入 `song_id`/`mixSongId`。宿主内部快照以 `song_id`（十进制字符串）保存这一版本号并跨队列/历史往返保留；声明了 `sourceId` 的私有插件源（宿主盖章 `pluginSource`，持久化形态为 `metadata.plugin_source`）与本地文件（`local_path`/`localPath` 非空）不对应云端曲库条目，不会按目录版本号合并到云端记录，也不会对其发送云端历史删除墓碑。`pluginSource`、`metadata.plugin_source`、`metadata.cloud_source.song_id` 通常由宿主在入队/入库时自动维护，插件一般无需手工构造。

**宿主导航与歌曲评论页**

`ctx.ui.navigation` 提供与 EchoMusicNext 对齐的白名单宿主导航（与已暴露的 `ctx.router` 并存，无需额外 capability）：

- `ctx.ui.navigation.available()` 返回当前可用的宿主路由 name 列表，包含 `song-comments` 与 `song-detail` 等内置页（不含登录页、插件自定义页等未开放路由）。
- `ctx.ui.navigation.navigate(target)` 返回 Promise，成功解析为 `{ name, resourceId, query, canGoBack, canGoForward }`。`target` 仅接受 `name`（白名单内字符串）、`resourceId`（可选字符串，最长 512，含 `:id` 参数的路由必填）、`query`（可选键值均为字符串的对象，最多 32 项，键长 ≤128、值长 ≤4096）和 `replace`（可选布尔）；`name: 'search'` 要求 `query.q` 非空。非法参数抛出带 `code: 'InvalidArgument'` 的错误；路由不可用、缺少 `resourceId` 时抛出 `code: 'Unavailable'`。
- 落地与成功判定：重复导航到当前目标页（vue-router duplicated）按幂等成功返回快照；`name: 'settings'` 由宿主打开设置对话框而不切换背景路由，守卫中止路由切换属正常路径，特判为成功并返回 `name: 'settings'`；`name: 'home'` 跳转到用户配置的首页入口，只要导航无失败即视为成功，快照 `name` 为实际落地的路由名（如 `ranking`、`home` 或 `sidebar-home`）。其余白名单页面仅在无失败且真正落到目标路由名时成功；被守卫 `return false` 中止或重定向到其它路由时抛出 `code: 'Unavailable'`，不返回伪成功快照。
- 打开歌曲评论页前先检查 `ctx.ui.navigation.available().includes('song-comments')`（或 `ctx.router.hasRoute('song-comments')`）。使用 `ctx.ui.navigation.navigate({ name: 'song-comments', resourceId: songId, query: { type: 'music', mixSongId: songId, hash } })`，其中 `songId` 为十进制 MixSongID 字符串，未知的 `hash` 可省略。歌曲资料页使用 `song-detail`（同样传 `resourceId: songId`；`song-detail` 与 `song-comments` 的 `query.type` 仅接受 `music`/`playlist`/`album`，省略、为空或非法值均回退按单曲 `music` 处理）。页面落在评论标签页，使用与主界面相同的评论筛选（`commentTab`：`all`/`classify`/`hotword` 及热度/时间顺序）和歌曲操作，可通过 `query.tab` 或 `query.mainTab` 显式切换其他标签页。
- 也可以直接用 vue-router 跳转同一个路由：`ctx.router.push({ name: 'song-comments', params: { id: songId }, query: { type: 'music', mixSongId: songId, hash } })`（path 为 `/main/comments/:id`）。

**AB 循环**

播放器支持 AB 循环：`ctx.player.abLoop`（computed，读取 `.value`）提供当前歌曲的 `available/enabled/startMs/endMs`，时间使用原曲整数毫秒，未设置为 `-1`。通过 `ctx.player.setAbLoop({ startMs, endMs, enabled })` 一次提交区间和开关；开启时要求 `0 <= startMs < endMs <= durationMs`，传原区间并关闭以保留打点，两点传 `-1` 并关闭以清空，当前歌曲不可用或区间无效时会抛错。`ctx.events.on('abloopchange', payload)`（或 `onAbLoopChange`）在状态变化时派发最新 `payload.abLoop`。当前歌曲切换会清空打点；开启时从 A 点开始，暂停状态保持不变；循环期间暂停跨曲过渡，关闭后沿用用户的歌曲过渡设置。插件歌词页上下文通过 `state.abLoop` 与 `playback.setAbLoop(range)` 提供同样能力，壁纸只读；nowPlaying 快照的 `playback.abLoop` 同步镜像只读状态，对象命令 `{ type: 'abLoop', startMs, endMs, enabled }` 可经 nowPlaying 命令通道提交。

插件可以通过 `ctx.lyrics.registerCandidateProvider(id, { source, list, load })` 向「选择歌词」添加多个版本。需声明 `lyrics` capability，仅主窗口运行时生效。默认只提供候选，不改变智能推荐。打开列表时 `list({ hash, track, duration, request })` 返回带稳定 `id`（`[A-Za-z0-9_.-]`，最长 128）和显示标题 `title` 的数组，可选 `wordTimed` / `scrollable` 布尔提示，最多 64 项且不得携带正文；任一项不合法时整份作废。选中时 `load({ hash, track, candidateId, request })` 返回歌词文本或 `{ content }`。版本列在宿主候选之后，从不被隐式选中，预览时才读取。用户应用后，宿主按曲目、插件、提供方和版本 ID 记住选择；之后播放该曲目时会重新 `list` 确认版本仍在再 `load`，版本不可用时提示并保留选择，不会回退到其它歌词，点击「恢复智能推荐」即可解除。`request.signal` 在超时（单次回调 2.5 秒）、切歌或宿主改用其它歌词、关闭弹窗、切换预览版本、插件停用或重新注册同 id 提供方时中止，弹窗预览、恢复已选版本与自动匹配三条路径一致。回调上下文中的 `preserveCurrent` 表示宿主是否在读取期间保留当前显示的歌词，仅供参考。

例如在线播放时，插件可在用户授权的本地目录中匹配「歌手 - 歌名.lrc」和同名逐字歌词，预览时才读文件，文件访问另需 `localFiles` 能力。注册时显式设置 `automatic: true` 才会让首个版本按 `order` 与 `registerResolver` 一起参与自动匹配：参与自动匹配的提供方会同时开始 `list` + `load`，两步合计 2.5 秒预算，宿主按 `order` 取第一份有效歌词，其余在途读取随即中止，不会逐家串行拖慢在线兜底。原有 `registerResolver` 仍用于直接返回单份歌词。

```js
ctx.lyrics.registerCandidateProvider('local', {
  source: '本地歌词',
  order: 5,
  list: async ({ track, request }) => {
    const files = await findLyricFiles(`${track.artist} - ${track.title}`, request.signal);
    return files.map((file) => ({ id: file.ext, title: file.name, wordTimed: file.ext === 'krc' }));
  },
  load: ({ track, candidateId, request }) =>
    readLyricFile(`${track.artist} - ${track.title}.${candidateId}`, request.signal),
});
```

插件还可以提供完整播放页歌词界面。在「设置 → 歌词设置 → 播放页 → 歌词页界面」或歌词页设置中选择；注册不会自动替换当前选择。插件可保留原生歌词页标题栏（并非主窗口搜索导航栏），或自行绘制整个歌词页。切歌、音量、收藏、播放模式、队列以及歌词、音质、音效、评论、添加歌单等操作仍复用宿主能力。插件不可用或渲染失败时切回封面皮肤；设置中的选择会一并重置，需要重新选中该皮肤才会重试。可运行示例见 [歌词页替换示例](../examples/lyrics-page-plugin/README.md)。

## 安装与安全

插件是受用户信任的本地代码，不采用 Chrome 扩展的安全沙盒。Manifest 中的 capability 用于能力声明、兼容性检查和宿主 API 开关，不能代替代码审查或来源信任。

- 优先使用已知插件源，并在安装前检查仓库、作者和更新内容。
- 插件异常时可在“插件管理”中启用安全模式；安全模式会暂时停止加载第三方插件，但保留原启用状态。
- 插件可以独立发起网络请求。核心音乐请求的数据路径与第三方插件的数据行为应分别判断。
- 声明 `tcp` 能力的插件可以直接连接本机、内网或公网的 TCP 服务，例如 OpenRGB SDK Server；此连接不使用应用的 HTTP 代理，也不提供 TLS。禁用插件、安全模式或关闭所属窗口时，宿主会释放连接。
- TCP 支持连接生命周期及单次 read/write/end 的 `AbortSignal`（进行中取消会中止整条连接）、排空发送队列后保留读取能力的 `end()`，以及连接选项 `keepAlive` / `keepAliveInitialDelayMs`。keepalive 默认关闭；end 沿用写入超时。接口定义见 `src/shared/pluginTcp.ts`，用法见下方 TCP 网络 API 文档。
- 宿主在内存中维护插件清单、启用状态和安全模式，业务 API 的权限检查不会扫描插件目录。启动和刷新插件列表时异步读取清单；安装、更新、卸载及备份恢复/回滚会自动失效并重建对应记录。直接编辑清单或替换插件目录后，需要刷新插件列表或重启应用；失效期间不允许用旧记录继续申请能力。
- 声明 `backups` 能力的插件可以通过 `ctx.backups` 创建、检查和恢复备份，也可以用 `registerProvider()` 将插件提供的存储位置接入主程序“备份与恢复”界面；创建与恢复均需用户在宿主确认框中授权，备份内容本身不加密。
- 声明 `capabilities.dspInstall: true` 且 `requires.features` 包含 `"audio.dsp.install"` 的插件，可在激活后调用 `await ctx.audio.installDspEngine(relativePath, sha256)` 安装包内原生音效引擎。参数与权限口径：
  - `capabilities.dspInstall` 必须是布尔值；声明它为 `true` 时 `requires.features` 必须包含 `"audio.dsp.install"`。可选声明 `"audio.dsp.removeOnUninstall"`（前提是已声明 `dspInstall`），只影响卸载弹窗中删除独占引擎选项的默认勾选状态，不改变用户手动选择。未知 feature 字符串仅做格式校验，不判无效。
  - 第一层门禁在插件上下文同步检查 `capabilities.dspInstall`，未声明时同步抛错、不触达宿主 IPC；主进程再按安全模式、插件存在/有效、版本兼容、已启用、已声明能力的顺序二次校验。未声明能力时返回/抛出错误 `code: 'CapabilityDenied'`。
  - `relativePath` 必须是插件安装目录内的干净 POSIX 相对路径（长度 1–512，不含反斜杠 `\`、`:`、控制或格式字符，规范化后与原串完全一致），后缀须为当前平台动态库（Windows `.dll`、macOS `.dylib`、Linux `.so`），真实文件必须仍在插件目录内且大小在 1 字节至 256 MiB 之间；`sha256` 必须是 64 位十六进制摘要。
  - 首次安装按「插件 id + 包内相对路径」弹原生确认框（按钮「允许并记住 / 取消」，默认取消），授权记录绑定插件版本、相对路径和 SHA-256；插件版本、路径或摘要变化后重新询问。卸载插件时清除该插件的全部音效引擎授权记录。等待确认期间若插件被停用、卸载、版本变化或安全模式开启，确认结果不会写入授权也不会继续安装。
  - 安装过程复制到受管 `dsp-providers` 目录、核对实际 SHA-256（不一致报 `InstallFailed`）并在播放器进程加载检查 ABI 与 manifest，**不会自动切换当前播放音效**。成功 resolve 的对象键集合固定为 `{ id, name, version }`（失败 reject 带 `code` 与可选 `canceled` 的 Error）。若当前正在运行的同一 `providerId` 引擎与新文件内容哈希不同，拒绝在背后替换运行库并返回 `Busy`；同文件重复安装去重并复用授权。
  - 停用插件保留已安装引擎；引擎安装与卸载后都不需要插件持续在线。
- 声明 `nativeTouchpad` 能力的插件可以通过 `ctx.input.touchpad` 读取 Windows 精确式触控板的原始触点（主窗口与插件浮窗均可用）。未声明时 `getStatus()` / `subscribe()` 直接抛错，主进程订阅时还会再核对安全模式、启用状态、兼容性和能力声明。数据来自 Raw Input，绕过 Chromium 触控板滚动的轴向锁定，能拿到斜向与细微位移；只读不拦截，系统手势与页面滚动照常。只在订阅所属窗口处于焦点时推送，失焦、窗口隐藏或插件停用时补发一帧空触点结束手势；最后一个订阅退出即停止读取设备。帧结构见 `src/shared/touchpad.ts`：坐标归一化到 0..1，附带触点 ID、接触位、防误触位与触控板物理尺寸（毫米，描述符提供时）。抬手以最后一帧中 `tip: false` 的触点标记，设备之后通常直接停报、不发空帧，手势结束应按「没有 `tip` 为真的触点」判断。非 Windows 平台、未接精确式触控板或原生模块缺失时订阅经 `onError` 回报原因，插件应回退到 wheel / pointer 事件。

```js
const stop = ctx.input.touchpad.subscribe(
  (frame) => {
    const fingers = frame.contacts.filter((contact) => contact.tip && contact.confident);
    if (fingers.length === 2) panBy(centroidDelta(fingers, frame));
    else endGesture();
  },
  { onError: (reason) => useWheelFallback(reason) },
);
```

- IPC 通道 `system:get-boot-info` 有意对所有渲染层（含插件窗口）开放，无发送方限制；返回系统运行秒数、开机时刻以及开机自启识别字段（`autoStartArgSupported`、`autoStarted`），不含机器名、用户名、路径等本机信息。字段语义见 [系统启动信息契约](system-boot-info.md)。

## 音效引擎的插件归属与卸载删除

- 注册表元数据 `provider.json` 记录可选 `pluginOwners`（安装过该引擎的插件 `id` 列表）。`pluginOwners` 缺省或为空表示手动导入或未被插件认领的独立引擎。
- 插件首次安装一个新引擎时写入 `[plugin.id]`；另一插件安装同一引擎（按内容哈希/providerId 识别）时追加为共享归属。若该引擎此前已由用户手动导入（无归属），后来的插件安装**不会认领**它；用户手动导入或手动重新导入同一引擎会清除 `pluginOwners`，把引擎恢复为独立引擎（重导后插件卸载不再有删除权）。
- 「独占音效引擎」指且仅指 `pluginOwners` 数组精确等于 `[当前插件 id]` 的已安装引擎（按引擎维度判断，不是预设或目录独占）。
- 卸载确认框仅在该插件存在独占引擎时显示「同时删除音效引擎「名称1、名称2」」复选框，默认不勾选（除非声明了 `audio.dsp.removeOnUninstall` feature）。私有数据复选框与该复选框互不影响。
- 卸载提交顺序：先在 KV 写入持久化 `plugins:pending-dsp-releases[pluginId] = removeEngines`（写失败中止且不触碰归属），删除插件目录失败会回滚该 pending 记录且不消耗归属；目录删除与插件元数据刷新完成后执行归属释放：
  - 若 `removeEngines=false`，或引擎还有其他插件所有者，只把当前插件从 `pluginOwners` 移除并保留引擎文件与播放状态；
  - 若 `removeEngines=true` 且移除后无其他归属，若该引擎正在音频图中运行则先切回内置图（`setAudioEffect(null)`，失败保留 pending 下次启动重试），再删除逻辑元数据并按 Windows 文件占用重试机制回收二进制；
  - 释放成功后清除 pending 记录；崩溃或失败残留的 pending 在下次启动插件元数据加载完成后重放，仍处于已安装列表中的插件对应的旧 pending 会被直接清除，绝不误删其引擎。渲染层卸载成功后若发现本地仍选中已退役的引擎会同步执行 `disableDspProvider()` 回退内置原声。

## 分包分发的宿主语义与边界

带原生二进制或平台特定资源的插件可以在 `manifest.json` 中声明 `requires.platforms` 与 `distribution`，让插件市场按当前宿主平台与处理器架构选择安装包；作者侧完整字段说明见 [插件开发指南](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/plugin-development.md)。

- `requires.platforms` 取值为 `windows`、`macos`、`linux` 的非空数组（不重复），省略表示不限平台。平台本身不被声明支持时按“平台不支持”拦截。
- `distribution` 仅在 `requires.platforms` 非空时激活：未声明 `requires.platforms` 时不生效也不做格式校验，仍按索引 `downloadUrl`、manifest `downloadUrl`、仓库源码归档的原优先级安装。`distribution.targets` 形如 `{ "windows": { "x64": true, "arm64": false } }`，值为 `false` 或未列出的架构表示不提供；未提供 `templateUrl` 时只用 `targets` 约束已列出平台的架构兼容性，下载地址仍沿用上述默认来源。
- `distribution.templateUrl` 为可选下载模板，必须是合法的 `http(s)` URL，占位符限定为 `{$plugins.id}`、`{$plugins.version}`、`{$plugins.platform}`、`{$plugins.arch}`（可重复，填入值做 URL 编码）。提供模板时 `targets` 必须覆盖 `requires.platforms` 中的每个平台，每个列出的声明平台至少要有一个已知架构为 `true`；启用多个不同架构包时模板必须包含 `{$plugins.arch}`。模板地址仅在该平台与架构确实有包、宿主通过版本兼容检查且填充结果合法时生成，否则下载地址置空并禁止安装。
- 兼容性声明中未知的 `distribution` 字段与 `targets` 内的未知架构键（如 `ia32`、`riscv64`）会被忽略，不会导致插件从市场列表消失；未知的平台名（如 `win32`）或非布尔值的已知架构开关仍判为无效清单。若平台在 `targets` 中列出的所有已知与未知架构值全为 `false` 属于矛盾声明，会被拒绝；若平台只启用了当前宿主不认识的架构（如 `linux: { "riscv64": true }`），清单仍然合法，只视为该平台未提供本宿主架构的适配包（不显示该平台支持标签、该平台架构判定不兼容且不拼模板地址）。
- 下载地址解析位置：目录缓存只保存与宿主无关的默认下载地址与校验值，分包模板地址只在展示/安装前的 `hydrate` 阶段按当前宿主与规范化后的 `manifest.id` 解析一次，不会写回缓存；因此目录缓存可在不同架构宿主间复用。
- 支持范围标签：声明覆盖全部三个平台且每个平台都提供 `x64` 与 `arm64`（或不限平台/未激活分包且声明三平台）时不显示“仅 …”标签；只覆盖部分平台或架构时显示具体支持列表。
- 安装目标记录与跨架构重装：安装时宿主会把安装来源的 `platform` 与 `arch` 写入安装来源记录。仅对于带 `templateUrl` 的 `distribution` 分包插件，若记录的平台/架构与当前宿主不一致（例如从 x64 构建宿主换到 arm64 构建宿主，或迁移了插件目录），宿主会判定已装包不兼容、禁止启用与加载（避免原生 `.node` 模块加载失败），已安装卡片显示“需重新安装”及原因（本地安装提示重新安装本地适配包，市场安装提示在插件市场重新安装），市场提供同版本“重新安装”按钮；重装成功后提示与标记清除。只有 `targets` 没有 `templateUrl` 的插件各架构下载同一个默认包，换架构不做此拦截；本改动之前写入的安装记录没有 `platform`/`arch`，也不做猜测性拦截；未激活 `distribution` 的纯 JS 插件不受换架构影响。
- 发布顺序与旧版宿主兼容：分包能力由新版本宿主引入，不支持 `distribution` 的旧版宿主会忽略该字段并按旧 `downloadUrl`/归档地址安装，因此采用分包的插件必须同时把 `requires.echoMusicVersion` 抬高到支持分包的首个宿主版本；发布新版本时先上传各平台各架构安装包并确认可下载，再提交/发布索引与仓库中的 manifest 版本号，避免目录已指向新版本而分包尚未上传。

## 壁纸帧率契约

壁纸窗口的每屏帧率、前台最大化时的冻结由宿主决定。插件自绘的画面不会自动受这些限制，宿主把设定公开成契约（`page.state.view.frame` 与 `echomusic:wallpaper-frame` 事件）由插件遵守；用 `ctx.graphics` 托管动画循环的插件已自动生效。字段与接入方式见 [壁纸帧率契约](wallpaper-frame-contract.md)。

壁纸里的歌词归属同样由契约决定：宿主派发 `echomusic:wallpaper-mode` 询问当前内容模式，插件用 `echomusic:wallpaper-lyrics` 回 `{ available: true }` 才算接管；不回话、回 `false` 或 3 秒内没回应，宿主都保留自己的歌词页。契约细节见 [歌词接管契约](wallpaper-frame-contract.md#歌词接管契约)。

壁纸窗口是播放状态的**只读镜像**：它跟着主窗口显示当前歌曲与歌词，但不拥有播放控制权。所以在 `page.state.view.wallpaper` 为真时，`page.playback.*` 的每一个动作都会直接抛错（错误文案里带具体动作名，例如 `playback.toggle`），而不是静默忽略——插件应当在检测到壁纸视图后隐藏或禁用播放控件，不要靠捕获异常来猜。画歌词的插件同样只渲染、不发起播放。

## 开发入口

插件 API、Manifest、生命周期、能力声明和完整示例由 EchoMusicPlugins 仓库维护：

- [插件开发指南](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/plugin-development.md)
- [独立浮窗与 Now Playing](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/floating-windows.md)
- [标题栏 API](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/titlebar.md)
- [文件授权与下载 API](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/files-and-downloads.md)
- [任务中心 API](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/tasks.md)
- [Graphics 插件绘图 API](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/graphics.md)
- [本地 Web 服务与 WebSocket](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/web-server.md)
- [TCP 网络 API](https://github.com/hoowhoami/EchoMusicPlugins/blob/main/docs/tcp.md)
- [官方插件源与示例插件](https://github.com/hoowhoami/EchoMusicPlugins)

宿主与插件仓库各自维护职责范围内的文档：EchoMusic 只说明插件系统的用户语义和宿主边界，具体 API 以 EchoMusicPlugins 的开发指南为准。
