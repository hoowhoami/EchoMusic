# 续播记录与续播卡

听长内容时「上次听到哪」比「上次听了什么」更重要。这里记的是**每个桶听到哪**，不是每首歌听到哪：同一首歌从专辑页、歌单页各起播一次，会分别留下两条记录，回来时各读各的。

## 记什么

```ts
// src/renderer/stores/player/state.ts
resumePositions: Record<trackId, Record<entry, ResumePosition>>;
resumeScopes: ResumeScopeRef[]; // { kind, id, trackId, name, cover, updatedAt }
```

- `entry` 是记录线的名字：`single`（单曲线）或 `<kind>:<id>`（`album:193367568`、`artist:2259902`、`playlist:2`、`audiobook:193367568`）。
- 旧快照里 `resumePositions` 只有「曲目 → 进度」一层，读到时由 `src/renderer/stores/player/resume.ts` 就地升级成两层（`upgradeLegacyPositions`），所以类型上两种形状都算合法值。
- 桶列表每种最多 20 条（`RESUME_MAX_PER_KIND = HISTORY_MAX_ENTRIES`，与播放历史共用容量），顺序即 LRU。

几个常量（`resume.ts` 顶部）：

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `RESUME_MIN_DURATION_SEC` | 30 | 时长不足 30 秒的内容不记，普通歌与长音频同一条线，不按类型区分 |
| `RESUME_REWIND_SEC` | 3 | 接着播时往回倒 3 秒，免得正好卡在上一句结尾 |
| `RESUME_END_GUARD_SEC` | 1 | 离结尾不到 1 秒算听完了，从头放 |

## 记在哪条线

只有**详情页点播**才认领桶（`resumeClaim`）：详情页起播时把归属写在队列上（`resumeScope`），之后重启恢复、队列里切歌、上一首下一首都靠它写回对的桶。搜索、收藏、歌词搜索、歌词行双击、推荐、历史一律记单曲线 —— 否则卡片上原来的记录会被别处的播放顶掉。播放模式（顺序/随机）不影响认领：随机播放只要归属校验通过，照样写回该详情页的桶。

归属校验 `scopeOwnsTrack`：专辑/有声看曲目的 `albumId`，歌手看 `artists`+`singers` 的 id，歌单要求队列 id 是 `queue:playlist:<id>`。一次播放同时命中多个桶时按 `RESUME_SCOPE_PRIORITY` 取：**有声 > 歌手 > 专辑 > 歌单**。

一条线只记「最后一次在这个桶里播到哪」：在同一个专辑里换一集，这条线立刻改指向新曲目并从 0 起算（`scope.trackId` 更新、`updatedAt` 前移）。有声桶出现时同 id 的专辑桶会被删掉（`dedupeAlbumAudiobookScopes`，单向）。

## 什么时候写

- 播放中每秒一次 + 暂停时补记一次（`src/renderer/stores/player.ts` 的 `init()`）。
- 位置不足 1 秒不写；位置差不到 3 秒、时长差不到 1 秒时**连 `updatedAt` 都不动**，变了才写时间和 LRU 前移。
- `registerResumeScope` 只登记元数据（名字、封面），不建桶；真正播起来才按寄存的元数据建。
- 位置为 0 的桶（`pruneEmptyScopes`）与播放历史里已经不存在的曲目（`pruneResumeAgainstHistory`）会被清掉。历史裁剪同时比对曲目 `song.id` 与历史身份 `resolveSongId`（`mixSongId` 优先），两者任一命中都保留。

## 怎么读

`resolveResumePosition` 取该线的记录：往回倒 3 秒，倒完不足 1 秒或已在结尾 1 秒内就当从头开始。卡上读的是 `resumeRecordForScope`，即**这条线自己记的位置**，不跟随正在播放的实时进度 —— 卡说的是「上次听到哪」。

## 续播卡

两种卡，同一套绘制：

- **提示卡**（临时）：起播那一刻判一次，命中桶就画，最多 7 张（`RESUME_HINT_MAX_CARDS`），默认 10 秒收起。悬停不收；展开竖列表时按住不收（`setResumeHintHeld`），收起后按剩余时限重新计时。右键露出删除按钮，删掉即 `forgetResumeScope`。
- **详情卡**（常驻）：进入专辑/歌手/歌单详情页时画，跟着页面走，离开页面即收。

有对话框开着时先不画（对话框层级更高，卡让位），10 秒照常计时，关掉弹窗时若还在时限内会重新上屏。

点卡走一次请求-认领：`requestResumeHintPlay` 记下要播哪张，目标页面 `takeResumeHintRequest` 认领后滚到那一行并定位（`src/renderer/utils/deferredResume.ts`，40 次 × 150ms 重试、容差 5 秒、按请求序号校验归属），定位后是否直接播由「定位后自动续播」决定。

## 设置

界面在「设置 → 播放」（`PlaybackSettingsSection.vue`）：

| 设置项 | 键 | 默认 |
| --- | --- | --- |
| 续播卡 | `resumeHintEnabled` | 开 |
| 搜索卡（搜索词命中关键词时提示） | `resumeHintDeckEnabled` | 开 |
| 详情卡 | `resumeHintPageEnabled` | 开 |
| 提示卡（播放中命中时提示） | `resumeHintPopupEnabled` | 开 |
| 提示卡停留时间 | `resumeHintVisibleSecs` | 10 秒（3–60） |
| 定位后自动续播 | `resumeAutoPlayOnLocate` | 关 |

关掉「续播卡」会立刻收起当前卡片；停留时间改小会按新值重新计时。

## 边界

- 只有超过 30 秒的内容才记；短音频不留记录。
- 壁纸窗口是只读镜像（见 `plugin-system.md`），不写任何记录。
- 记录不随歌单内容变化失效：歌从歌单里移走后卡仍在，位置照旧，直到删卡或该线被新的播放覆盖。
