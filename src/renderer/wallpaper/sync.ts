import { lyricLinesFromPayload, useLyricStore } from '@/stores/lyric';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import type { NowPlayingAppearancePayload, NowPlayingSnapshot } from '../../shared/nowPlaying';
import { portraitLyricCollapsed } from '@/views/lyric/portraitCollapseState';
import { mirrorOffsetPair } from '../../shared/lyricOffset';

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

  // 皮肤与视图模式跟主窗口保持一致，主窗口一换肤桌面壁纸立即跟着变。
  const applyAppearance = (appearance: NowPlayingAppearancePayload) => {
    if (appearance.lyricsPageProvider)
      settingStore.lyricsPageProvider = appearance.lyricsPageProvider;
    if (appearance.lyricViewMode)
      settingStore.lyricViewMode = appearance.lyricViewMode as typeof settingStore.lyricViewMode;
    portraitLyricCollapsed.value = appearance.portraitLyricCollapsed === true;
  };

  /**
   * 快照走到这里已经是「合并后的完整态」：preload 把增量 patch 合进上一条，未变化的行数组沿用旧值。
   * 行数组与标量是两条独立的更新线——主窗口改歌词偏移、切译文时只发标量，revision 不动。
   * 所以这里逐字段覆盖，不按 revision 去重整包；去重会让壁纸里的偏移与译文滞后到下一次歌词刷新。
   * 写入同值不会触发响应式更新，重复覆盖没有代价。
   */
  const applyLyric = (lyric: NowPlayingSnapshot['lyric']) => {
    const lines = lyricLinesFromPayload(lyric.lines ?? []);
    lyricStore.lines = lines;
    lyricStore.displayLines = lines;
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
