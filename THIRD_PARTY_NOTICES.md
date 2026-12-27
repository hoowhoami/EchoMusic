# Third-Party Notices

EchoMusic is distributed under the GNU General Public License v3.0. See [LICENSE](LICENSE).

This file summarizes important third-party components used by EchoMusic, especially components that are bundled with the application or affect redistribution terms. It is not a full dependency lockfile. For complete dependency trees, see [pnpm-lock.yaml](pnpm-lock.yaml) and the Cargo lockfiles under `native/`.

## Bundled And License-Relevant Components

| Component         | Use                                                            | License                                                              | Source / Notice                                                                                                                                  |
| ----------------- | -------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ffmpeg-audio`    | FFmpeg-based audio decoding in `echo-audio-player`             | GPL-3.0-only                                                         | Vendored at `native/echo-audio-player/vendor/ffmpeg-audio`; upstream: https://github.com/apoint123/ffmpeg-audio                                  |
| `soundtouch-rs`   | Tempo and playback-speed processing in `echo-audio-player`     | LGPL-2.1                                                             | Vendored at `native/echo-audio-player/vendor/soundtouch-rs`; upstream: https://github.com/apoint123/soundtouch-rs; see `LICENSES/LGPL-2.1.txt`   |
| `rupnp`           | DLNA / UPnP device description, SOAP action and GENA support   | MIT OR Apache-2.0                                                    | Vendored at `native/echo-upnp/vendor/rupnp`; upstream: https://github.com/jakobhellermann/rupnp; see vendored `LICENSE-MIT` and `LICENSE-APACHE` |
| `airplay2-rs`     | AirPlay discovery, pairing, RTSP/RTP session and PCM streaming | GPL-3.0-or-later                                                     | Vendored at `native/echo-upnp/vendor/airplay2-rs`; upstream: https://github.com/lmcgartland/airplay2-rs; see vendored `LICENSE`                  |
| FFmpeg            | Audio demuxing, decoding and resampling through `ffmpeg-audio` | LGPL-2.1-or-later / GPL-2.0-or-later depending on enabled components | https://ffmpeg.org/; see `LICENSES/LGPL-2.1.txt`                                                                                                 |
| Electron          | Desktop runtime                                                | MIT                                                                  | https://www.electronjs.org/                                                                                                                      |
| Vue               | Renderer UI framework                                          | MIT                                                                  | https://vuejs.org/                                                                                                                               |
| `yzs-keep-alive-v3` 0.1.4 | Source of the locally maintained `RouteKeepAlive` component | MIT | Adapted from the npm release by hnwangzhenwei; see `src/renderer/components/app/RouteKeepAlive.ts` and `LICENSES/yzs-keep-alive-v3-MIT.txt` |
| Vite              | Build tooling                                                  | MIT                                                                  | https://vite.dev/                                                                                                                                |
| OpenCC dictionaries | Chinese lyric character and phrase conversion | Apache-2.0 | https://github.com/BYVoid/OpenCC; see `native/echo-opencc/dicts/README.md` and `LICENSES/OpenCC-Apache-2.0.txt` |
| napi-rs           | Native Node addon framework                                    | MIT                                                                  | https://napi.rs/                                                                                                                                 |
| cpal              | Native audio input/output and system loopback abstraction      | Apache-2.0 OR MIT                                                    | https://github.com/RustAudio/cpal                                                                                                                |
| rubato            | Sample-rate conversion for captured PCM audio                  | MIT                                                                  | https://github.com/HEnquist/rubato                                                                                                               |
| rusqlite / SQLite | Local persistent storage                                       | MIT for `rusqlite`; SQLite is public domain                          | https://github.com/rusqlite/rusqlite / https://sqlite.org/                                                                                       |

## Native Modules

- `native/echo-audio-player` embeds the playback engine and depends on vendored `ffmpeg-audio` and `soundtouch-rs`.
- `native/echo-audio-capture` captures system output and microphone/input-device audio through native platform APIs.
- `native/echo-media-controls` integrates platform media controls.
- `native/echo-sqlite-store` provides local SQLite-backed storage.
- `native/echo-upnp` provides the DLNA / UPnP control bridge and depends on vendored `rupnp` 3.0.0 with EchoMusic hardening patches.
- `native/echo-airplay` provides AirPlay sender support and depends on vendored `airplay2-rs` crates through `native/echo-upnp/vendor/airplay2-rs`.
- `native/echo-xiaomi-cast` provides Xiaomi / Xiaoai speaker cloud casting via MiNA ubus. Its protocol flow (QR / passToken login and speaker URL playback control) was independently implemented in Rust/TypeScript with reference to XiaoaiCast-Pro (MIT, https://github.com/dawuZZZ/XiaoaiCast-Pro), miservice (MIT, https://github.com/yihong0618/miservice), and songloft-plugin-miot (Apache-2.0, https://github.com/songloft-org/songloft-plugin-miot).

## GPLv3 Distribution Note

Because EchoMusic links and distributes GPL-licensed playback components, EchoMusic distribution builds are provided under GPLv3-compatible terms, with the project license set to GNU GPL v3.0.

When redistributing EchoMusic binaries, provide the corresponding source code, this notice file, and the full GPLv3 license text.
