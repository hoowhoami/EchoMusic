import { lyricLinesFromPayload, useLyricStore } from '@/stores/lyric';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import type { NowPlayingAppearancePayload, NowPlayingSnapshot } from '../../shared/nowPlaying';
import { portraitLyricCollapsed } from '@/views/lyric/portraitCollapseState';
import { mirrorOffsetPair } from '../../shared/lyricOffset';
import {
  normalizeLyricPageBackgroundFps,
  normalizeLyricPageBackgroundStyle,
} from '../../shared/lyricPageBackground';

/**
 * 壁纸窗口没有自己的播放引擎，画面所需的播放进度与歌词全部来自主窗口广播的快照。
 * 这里把快照写回本地 store，让歌词页（与主界面同一套皮肤和视图）照常渲染。
 */
export function connectWallpaperSync(): () => void {
  const api = window.electron?.nowPlaying;
  if (!api) return () => {};

  const playerStore = usePlayerStore();
  const lyricStore = useLyricStore();
  const settingStore = useSettingStore();
  let disposed = false;
  // 上一次写进 store 的歌词行对应的快照版本与曲目，用来判断行数组是否需要重建。
  let lastLineRevision = -1;
  let lastLineTrackId = '';

  // 皮肤与视图模式跟主窗口保持一致，主窗口一换肤桌面壁纸立即跟着变。
  const applyAppearance = (appearance: NowPlayingAppearancePayload) => {
    if (appearance.lyricsPageProvider)
      settingStore.lyricsPageProvider = appearance.lyricsPageProvider;
    if (appearance.lyricViewMode)
      settingStore.lyricViewMode = appearance.lyricViewMode as typeof settingStore.lyricViewMode;
    // 播放页背景（样式与动态背景参数）同样跟随主窗口：壁纸窗口是只读镜像。
    const backgroundStyle = normalizeLyricPageBackgroundStyle(appearance.lyricPageBackgroundStyle);
    if (backgroundStyle) settingStore.lyricPageBackgroundStyle = backgroundStyle;
    if (typeof appearance.lyricPageBackgroundFps === 'number')
      settingStore.lyricPageBackgroundFps = normalizeLyricPageBackgroundFps(
        appearance.lyricPageBackgroundFps,
      );
    if (typeof appearance.lyricPageBackgroundFreezeOnPause === 'boolean')
      settingStore.lyricPageBackgroundFreezeOnPause = appearance.lyricPageBackgroundFreezeOnPause;
    if (typeof appearance.lyricPageBackgroundBassPulse === 'boolean')
      settingStore.lyricPageBackgroundBassPulse = appearance.lyricPageBackgroundBassPulse;
    portraitLyricCollapsed.value = appearance.portraitLyricCollapsed === true;
  };

  /**
   * 快照走到这里已经是「合并后的完整态」：主进程把增量 patch 合进上一条，未变化的行数组沿用旧值。
   * 标量与行数组分开处理：标量逐字段覆盖（写入同值不会触发响应式更新，重复覆盖没有代价），
   * 只有行数组要按 revision 去重——它每次都是新数组，见下面的说明。
   */
  const applyLyric = (lyric: NowPlayingSnapshot['lyric']) => {
    // 行数组隔着 IPC 传过来，每次都是新建的（结构化克隆不保留引用身份），
    // 所以「主窗口有没有改歌词」只能看 revision：主窗口只在歌词本身变化时抬它，
    // 播放进度快照带的 lyric 不会抬。若照旧每次整份覆盖，displayLines 每秒会被
    // 换成 1~4 个新数组，下游 AMLL 就把整首歌词行重建同样多次——长歌词在壁纸里
    // 直接掉到个位数帧率。标量仍逐字段覆盖（同值写入不会触发更新）。
    const trackId = lyric.trackId ?? '';
    if (lyric.revision !== lastLineRevision || trackId !== lastLineTrackId) {
      const lines = lyricLinesFromPayload(lyric.lines ?? []);
      lyricStore.lines = lines;
      lyricStore.displayLines = lines;
      // 纯文本歌词在歌词页靠 rawLyric 走静态兜底；壁纸不自己解析文本，只还原快照带来的行。
      // 有带时间轴的行时保持为空，避免残留的原始文本被当成当前歌词（上一首的文本就靠这一步清掉）。
      lyricStore.rawLyric = lines.length > 0 ? '' : (lyric.staticLines ?? []).join('\n');
      lastLineRevision = lyric.revision;
      lastLineTrackId = trackId;
    }
    lyricStore.loadedHash = lyric.trackId ?? '';
    lyricStore.hasTranslation = Boolean(lyric.hasTranslation);
    lyricStore.hasRomanization = Boolean(lyric.hasRomanization);
    lyricStore.tips = lyric.tips ?? '';
    lyricStore.isLoading = Boolean(lyric.isLoading);
    // 译/音译/文字转换也要镜像：少一样，壁纸里的歌词就和主界面不一致。
    lyricStore.wantTranslation = Boolean(lyric.wantTranslation);
    lyricStore.wantRomanization = Boolean(lyric.wantRomanization);
    lyricStore.textConversionMode = lyric.textConversionMode;
    lyricStore.lyricSyncWarning = lyric.syncWarning === true;
    // 偏移是两份事实：单曲微调与全局校准，镜像各存各的，不做加减换算。
    // 拿「有效值」反推单曲那一份时，用的是镜像启动时读到的全局校准，主窗口改过它就一定错。
    const offsets = mirrorOffsetPair(lyric.trackTimeOffset, lyric.globalTimeOffset);
    lyricStore.globalTimeOffsetMs = offsets.globalOffsetMs;
    const offsetHash = lyric.trackId ?? '';
    if (offsetHash && lyricStore.timeOffsetMap[offsetHash] !== offsets.trackOffsetMs) {
      lyricStore.timeOffsetMap[offsetHash] = offsets.trackOffsetMs;
    }
  };

  const apply = (snapshot: NowPlayingSnapshot | null) => {
    if (disposed || !snapshot) return;
    if (snapshot.appearance) applyAppearance(snapshot.appearance);
    playerStore.applyNowPlayingMirror(snapshot.playback);
    if (snapshot.lyric) applyLyric(snapshot.lyric);
  };

  // 先订阅再取基线，两步之间播出的快照不会丢。
  const dispose = api.onSnapshot(apply);
  void api
    .getSnapshot()
    .then(apply)
    .catch(() => {});

  return () => {
    disposed = true;
    dispose();
  };
}
