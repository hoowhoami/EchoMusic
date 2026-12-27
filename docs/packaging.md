# Desktop packaging dependencies

The renderer, desktop lyrics, and plugin window are bundled by Vite. Packages
used only by those entry points belong in the root `devDependencies`: their
runtime code is already included in `dist`. This includes Vue and the Vue API
exposed to plugins by the host.

electron-builder also collects production `node_modules`, even when `build.files`
only lists `dist` and `dist-electron`. Putting renderer-only packages in root
`dependencies` therefore ships an additional, unused copy of their source trees.

Keep main-process and preload dependencies in `dependencies`. In particular,
`font-list` and `music-metadata` are external in `vite.config.mts` and must remain
available at runtime. This optimization intentionally leaves the other
main-process dependencies in place, including updater and logging support.

`ieee754` (used by `music-metadata` through `token-types`) and `ms` (used by
`debug`) are explicit production dependencies as a packaging workaround. With
the current pnpm/electron-builder dependency collector, the comparison package
omitted these shared transitive dependencies. Keep them explicit until a packaged
dependency-resolution check confirms that the collector includes them reliably.

Before moving another dependency:

1. Check imports and dynamic loading in main, preload, shared code, and plugin
   host APIs, not just the main renderer.
2. Run `pnpm exec vue-tsc --noEmit` and `pnpm exec vite build`.
3. Inspect the generated main/preload imports and the packaged ASAR. Verify that
   external runtime packages are present and renderer-only source trees are absent.
4. Compare packages built from the same renderer/native artifacts, architecture,
   server dependencies, signing settings, and archive format. Report compressed
   archive size separately from installed application size.

The server submodule has its own runtime dependencies. CI replaces its pnpm
workspace links with an npm production install before packaging. When preparing
local comparison builds, use an equivalent flat production dependency directory;
copying workspace symlinks through `extraResources` can create broken links.

Bundled third-party code still has license obligations when its package is a
development dependency. Keep `LICENSES` and `THIRD_PARTY_NOTICES.md` in the package.

## Native CI artifact

`.github/workflows/build-native.yml` 提供只编译 Native addon 的手动 GitHub Actions 流程。运行 **Build Native Addons** 时可以选择任意一个或多个目标：macOS arm64/x64、Linux arm64/x64、Windows arm64/x64。选中的目标在独立矩阵任务中并行执行，未选中的目标不会构建。

该流程只上传 GitHub Actions artifact，不创建或更新 GitHub Release。每个平台上传一个以目标命名的 artifact，例如 `EchoMusic-native-windows-arm64`。GitHub Actions 会自动压缩 artifact，上传内容根为 `native`，文件布局固定如下：

```text
native/
├── echo-audio-capture/echo-audio-capture.node
├── echo-media-controls/echo-media-controls.node
├── echo-audio-player/echo-audio-player.node
├── echo-sqlite-store/echo-sqlite-store.node
├── echo-opencc/echo-opencc.node
├── echo-upnp/echo-upnp.node
├── echo-airplay/echo-airplay.node
└── echo-xiaomi-cast/echo-xiaomi-cast.node
```

Windows 和 macOS 还会包含 `native/echo-platform-adaptor/echo-platform-adaptor.node`；Linux 不构建也不包含该模块。下载对应架构的 artifact 后，将 GitHub Actions 自动生成的压缩包解压到仓库根目录即可恢复本地 Native 构建产物路径。x64 与 arm64 的 `.node` 文件不能互换。

该流程复用主桌面发布流程的 pnpm 依赖缓存、Rust toolchain 和 Rust workspace cache，但不同目标始终在独立 runner 中生成和上传产物。不要在不同架构任务之间共享工作区中的同名 `.node` 文件，也不要把 Native-only artifact 当作完整的 Electron 安装包。

## Windows 自动更新清单合并

`electron-builder` 在 Windows 上的更新清单文件名不区分架构（只有 Linux 才追加 `-linux-<arch>` 后缀），x64 与 ARM64 两个构建任务都会生成同名的 `latest.yml`。`electron-updater` 的 `Provider.findFile` 会在 `files` 里挑选 URL 包含 `process.arch` 的安装包，没有匹配项时回退到第一个 `.exe`，因此单架构清单会让 ARM64 客户端静默下载 x64 安装包。

发布链路依赖以下三个环节，修改任意一个都会影响双架构更新，必须一起改：

1. `.github/workflows/build.yml` 的矩阵 `artifact_glob`：x64 任务上传 `release/latest.yml`，ARM64 任务上传 `release/latest-win-arm64.yml`（由 `Stage Windows ARM64 update metadata` 步骤从 `release/latest.yml` 复制，避免发布任务 `merge-multiple` 下载时被同名清单覆盖）。
2. 同一工作流的 `Verify Windows update metadata` 步骤：断言清单指向的安装包以 `-x64.exe` / `-arm64.exe` 结尾，且架构标识为小写（`electron-updater` 的匹配区分大小写）。
3. 发布任务的 `Merge Windows update metadata` 步骤：`scripts/merge-windows-update-metadata.mjs` 合并两份清单，校验版本一致、安装包 url 是裸文件名、安装包存在且大小与 sha512 匹配，输出同时列出双架构安装包的 `latest.yml`（x64 在前，作为未知架构的回退项）。

合并脚本只按 `electron-builder` 当前的输出形态做严格解析，因此发布链路还有三条不变量，触碰任意一条都会让 `Merge Windows update metadata` 步骤直接失败：

1. 构建资源目录（`build/`）下不要出现 `release-notes*.md`，也不要配置 `releaseInfo.releaseNotes` 或 `releaseInfo.releaseNotesFile`。`electron-builder` 会把带换行的发布说明以块标量（`releaseNotes: |`）写进 `latest.yml`，合并脚本无法完整保留块标量，直接抛错（有意的 fail-loud，避免静默丢字段）；构建阶段的 `Verify Windows update metadata` 只校验 `files[0]`，拦不住它。更新说明只进 Release 正文（发布任务从 `CHANGELOG.md` 提取），不进更新清单。
2. 不要把 `win.target` 从 `nsis` 改成 `nsis-web`：它会在 `latest.yml` 顶层写出 `packages` 嵌套块（列出各架构的应用包），合并脚本同样拒绝解析。
3. 不要给 Windows 安装包的 `artifactName`（或清单里的 `files[].url`）加目录或绝对路径。Release 资产是扁平上传的，带目录的 url 原样写进清单后客户端只会拿到 404，所以合并脚本要求它是裸文件名。

合并逻辑由 `tests/windows-update-metadata-merge.test.mjs` 覆盖（随 `pnpm test` 执行），其中按架构选包的用例直接加载 `node_modules` 里真实的 `electron-updater`（`Provider` 的 `parseUpdateInfo` / `resolveFiles` / `findFile`），升级 `electron-updater` 后选包语义若有变化，`pnpm test` 会失败。工作流接线本身没有自动校验，发版后需确认 Release 的 `latest.yml` 含两条 `files`，并用 ARM64 客户端实际检查一次更新。

## Electron upgrade regression checks

Windows background effects depend on Electron's compositor internals, not just
whether the native API returns success. Before shipping an Electron upgrade:

1. On Windows 10 and early Windows 11 (builds below 22621), both clear and frost
   use `transparent: true`, without a constructor background material. Entering
   or leaving effects requires restart; clear/frost switches are live. Verify
   saved tint/opacity and restoration of native frame behavior after selecting
   off and restarting. Both effects have the disclosed native snap/animation
   limitations. Rebuild the platform addon for modes 10/11: they enable/clear
   Accent without resetting Electron's DWM alpha or margins. Older addons must
   fail explicitly. Test clear → frost → clear, drag/resize suspension and restore,
   cold starts, show/hide and fullscreen on actual Windows. Electron clears
   `thickFrame` for transparent windows and emulates fullscreen/maximize with
   `SetBounds`: `isFullScreen()` stays false and the WCO caption buttons stay
   visible in fullscreen. Without `WS_CAPTION`/`WS_MAXIMIZEBOX` the OS never turns
   a caption double-click into `SC_MAXIMIZE`. Emulated maximize and fullscreen
   also share one `restore_bounds_`, so fullscreen from a maximized window loses
   the normal rectangle. `window/fullscreen.ts` tracks the emulated state and
   snapshots/restores the pre-fullscreen window (hiding the maximize and minimize
   buttons meanwhile; close can only be disabled, so it stays), `window/pointer.ts` toggles maximize on `WM_NCLBUTTONDBLCLK` and
   the preload keeps the caption safe area; re-verify F11, the fullscreen button,
   fullscreen from maximized, restore afterwards and caption double-click after
   an upgrade.
2. On Windows 11 22H2+, verify clear remains unblurred after theme changes,
   zoom, resize, maximize/restore and page reload. Electron prepares its surface
   as Acrylic, then native mode 5 sets the DWM backdrop to `NONE` and enables DWM alpha. Repeated
   updates must not re-enable blur; leaving clear must reset both states.
3. Check window animations, edge resizing, native controls and lyric-page button
   contrast, including light theme. Test a nonzero clear transparency setting.
4. Verify missing/outdated native addons and failed composition calls fall back
   to a solid background with a message. Repeat with system transparency disabled,
   energy-saving settings and remote desktop where available; record OS build,
   Electron version and visible results separately from API success.

Review `native/echo-platform-adaptor/README.md` alongside Electron's constructor,
`IsTranslucent`, `ShouldWindowContentsBeTransparent` and `SetBackgroundMaterial`
implementations. Automated state tests and cross-compilation do not replace these
Windows visual checks. `thickFrame` is a Windows-only option in Electron 43.6.0;
Linux resize behavior must be tested through its actual frame/WCO/compositor path.

## Size comparison (2026-09-07)

Local macOS arm64 comparison for 2.3.1-beta.25 / Electron 43.6.0, using identical
renderer/main/preload artifacts and native binaries, the same temporary flat
server production install, ad-hoc signing, and electron-builder's ZIP target:

| Measurement                    |     Before |      After |         Reduction |
| ------------------------------ | ---------: | ---------: | ----------------: |
| ZIP download                   | 128.59 MiB | 124.88 MiB |   3.71 MiB (2.9%) |
| Application regular-file bytes | 337.74 MiB | 316.67 MiB |  21.07 MiB (6.2%) |
| app.asar                       |  29.78 MiB |   8.71 MiB | 21.07 MiB (70.8%) |

Application size above excludes symlinks and filesystem allocation overhead;
it is not a `du` measurement. Results include the two explicit transitive runtime
dependencies noted above. No dependency versions were upgraded.

Validation: TypeScript checking and Vite production builds passed; the root
lockfile passed an isolated offline frozen-lockfile check. The optimized ASAR
omits all 13 renderer-only package directories, resolves the nine declared runtime
dependencies and generated static main/preload imports, loads `font-list`, and
parses a WAV with the packaged `music-metadata`. App code and native binaries
match the comparison package byte for byte. Full application interaction and
Windows/Linux packaging were not tested in this comparison.

## Native platform addon

Windows additionally builds `native/echo-platform-adaptor` for DWM background
composition and taskbar previews. Its `.node` file is listed in `win.extraResources`
and verified by the release workflow. It is not a dependency of
`echo-media-controls` and is not packaged on macOS/Linux. See
[window shell build instructions](../native/echo-platform-adaptor/README.md).

When a packaged Windows build still appears opaque, collect `复制窗口诊断信息`
from Appearance settings before changing the compositor implementation again.
Include whether Acrylic works and the visible result. Rebuild the platform addon
for native DWM/Accent readback; an older binary produces a partial report with
`nativeDiagnosticsAvailable: false`. API acceptance, readback and visible output
are distinct observations and must not be reported as interchangeable test results.
