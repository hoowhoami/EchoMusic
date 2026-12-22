// 仅使用 import type，保持本模块在 Node --experimental-strip-types 直接 ESM 导入时零运行时相对依赖。
import type { LyricLinePayload } from './lyrics';
import type { LyricTextConversionMode } from './opencc';
import type { AbLoopSnapshot } from './abLoop';
import type { PlaybackClockSnapshot } from './playback';
import type { ShortcutCommand } from './shortcuts';

export type NowPlayingLyricsMode = 'none' | 'translation' | 'romanization' | 'both';

export type NowPlayingCommand =
  | ShortcutCommand
  | 'toggleTranslation'
  | 'toggleRomanization'
  | 'lyricOffsetBackward'
  | 'lyricOffsetForward'
  | 'lyricOffsetReset'
  | 'seekForward'
  | 'seekBackward'
  // 带参数的播放控制命令：让插件浮窗、独立窗口等场景能精确控制播放位置与音量。
  // seek/setVolume 的 value 为绝对目标值；adjustVolume 的 delta 为相对增量，
  // 与 MiniPlayerCommand（./miniPlayer）的 adjustVolume 语义一致——两者是独立通道，字段名保持统一。
  | { type: 'seek'; value: number }
  | { type: 'setVolume'; value: number }
  | { type: 'adjustVolume'; delta: number }
  | {
      type: 'abLoop';
      startMs: number;
      endMs: number;
      enabled: boolean;
      revision?: string | number;
    };

/** 所有合法的字符串形式 NowPlayingCommand（来自快捷键与 nowPlaying 扩展命令） */
export const NOW_PLAYING_COMMANDS = new Set<string>([
  'togglePlayback',
  'previousTrack',
  'nextTrack',
  'seekForward',
  'seekBackward',
  'toggleMainLyric',
  'toggleDesktopLyric',
  'toggleLyricsMode',
  'cycleLyricsMode',
  'openLyricSource',
  'volumeUp',
  'volumeDown',
  'toggleMute',
  'toggleFavorite',
  'togglePlayMode',
  'toggleMiniPlayer',
  'toggleWindow',
  'toggleSidebar',
  'toggleTranslation',
  'toggleRomanization',
  'lyricOffsetBackward',
  'lyricOffsetForward',
  'lyricOffsetReset',
]);

/** 对象命令的参数形态：value 类为绝对目标值，delta 类为相对增量 */
const VALUE_COMMAND_TYPES = new Set(['seek', 'setVolume']);
const DELTA_COMMAND_TYPES = new Set(['adjustVolume']);

/** 判断传入值是否为有效的 NowPlayingCommand（字符串或合法对象命令） */
export const isNowPlayingCommand = (value: unknown): value is NowPlayingCommand => {
  if (typeof value === 'string') return NOW_PLAYING_COMMANDS.has(value);
  if (!value || typeof value !== 'object') return false;
  const cmd = value as { type?: unknown; value?: unknown; delta?: unknown };
  if (
    typeof cmd.type === 'string' &&
    VALUE_COMMAND_TYPES.has(cmd.type) &&
    typeof cmd.value === 'number' &&
    Number.isFinite(cmd.value)
  ) {
    return true;
  }
  if (
    typeof cmd.type === 'string' &&
    DELTA_COMMAND_TYPES.has(cmd.type) &&
    typeof cmd.delta === 'number' &&
    Number.isFinite(cmd.delta)
  ) {
    return true;
  }
  if (cmd.type === 'abLoop') {
    const range = value as {
      startMs?: unknown;
      endMs?: unknown;
      enabled?: unknown;
      revision?: unknown;
    };
    const isTimestamp = (input: unknown) =>
      typeof input === 'number' && Number.isInteger(input) && input >= -1 && input <= 1e12;
    return (
      isTimestamp(range.startMs) &&
      isTimestamp(range.endMs) &&
      typeof range.enabled === 'boolean' &&
      (range.revision === undefined ||
        typeof range.revision === 'string' ||
        (typeof range.revision === 'number' && Number.isFinite(range.revision)))
    );
  }
  return false;
};

export interface NowPlayingPlaybackPayload {
  trackId: string;
  /** 曲库 album_audio_id：KTV 等需要曲库关联 ID 的镜像窗口使用 */
  albumAudioId?: string;
  lyricHash: string;
  title: string;
  artist: string;
  album?: string;
  coverUrl?: string;
  duration: number;
  currentTime: number;
  isPlaying: boolean;
  isFavorite: boolean;
  isPersonalFM: boolean;
  playbackRate: number;
  updatedAt: number;
  seekTimestamp?: number;
  clock?: PlaybackClockSnapshot;
  /** AB 循环只读镜像状态（主窗口快照写入；插件在壁纸等镜像窗口可读不可写）。 */
  abLoop?: AbLoopSnapshot;
}

export interface NowPlayingLyricPayload {
  trackId: string | null;
  revision: number;
  lines: LyricLinePayload[];
  /**
   * 纯文本歌词（无时间轴，例如内嵌文本歌词）的静态兜底行，与 lines 同属 trackId。
   * 壁纸等镜像窗口不自己解析原始文本（那会把上一首的残留当成当前歌词），
   * 只能靠这里下发的行还原静态兜底；有带时间轴的歌词时恒为空数组。
   */
  staticLines?: string[];
  currentIndex: number;
  timeOffset: number;
  /**
   * 偏移按两件事随快照走：单曲微调与全局校准。
   * 只送相加后的合计值时，镜像窗口必须反推单曲那一份，而它手里的全局校准是启动时读的库值，
   * 主窗口运行中改了它收不到，反推出来的值一定是错的；两份各存各的就不会重复叠加。
   */
  trackTimeOffset: number;
  globalTimeOffset: number;
  wantTranslation: boolean;
  wantRomanization: boolean;
  textConversionMode: LyricTextConversionMode;
  hasTranslation: boolean;
  hasRomanization: boolean;
  mode: NowPlayingLyricsMode;
  /** 进度条歌词吸附开关，与主窗口「歌词吸附」设置同步 */
  snapToLyric?: boolean;
  /** 歌词过滤配置：吸附时跳过被隐藏的行，与主窗口规则一致 */
  filterEnabled?: boolean;
  filterPattern?: string;
  isLoading?: boolean;
  tips?: string;
  syncWarning?: boolean;
}

export interface NowPlayingAppearancePayload {
  floatingSurfaceFrosted?: boolean;
  colors?: Record<string, string>;
  isDark: boolean;
  accentColor: string;
  fontFamily?: string;
  /** 歌词页皮肤（host:cover 等）；壁纸窗口据此跟随主窗口换肤。 */
  lyricsPageProvider?: string;
  /** 歌词页视图模式（cover/portrait/lyric/amll）。 */
  lyricViewMode?: string;
  /** 播放页背景样式（solid/mesh/soft/flow/sand/aurora/water/galaxy/dunes）。 */
  lyricPageBackgroundStyle?: string;
  /** 背景帧率（0 为不限）。 */
  lyricPageBackgroundFps?: number;
  /** 暂停时是否冻结动态背景。 */
  lyricPageBackgroundFreezeOnPause?: boolean;
  /** 律动样式是否随低频脉动。 */
  lyricPageBackgroundBassPulse?: boolean;
  /** 写真皮肤歌词是否收起；壁纸窗口据此与播放页保持一致。 */
  portraitLyricCollapsed?: boolean;
}

export interface NowPlayingSnapshot {
  playback: NowPlayingPlaybackPayload | null;
  lyric: NowPlayingLyricPayload;
  appearance: NowPlayingAppearancePayload;
  updatedAt: number;
}

export type NowPlayingSnapshotPatch = Partial<
  Pick<NowPlayingSnapshot, 'playback' | 'appearance'>
> & {
  lyric?: Partial<NowPlayingLyricPayload>;
};

/**
 * 主进程 → 窗口广播消息：相对上次广播的增量。
 * 首条消息与窗口 show 补发为完整快照；后续仅携带引用变化的部分。
 * 约定：patch.lyric.lines === undefined 表示行数组引用未变，接收端沿用上次值，
 * 避免播放期间每次进度同步都随 IPC 结构化克隆整份歌词行（可达数千个子对象）。
 */
export type NowPlayingBroadcastPatch = Partial<
  Pick<NowPlayingSnapshot, 'playback' | 'appearance'>
> & {
  lyric?: Omit<NowPlayingLyricPayload, 'lines'> & {
    lines?: NowPlayingLyricPayload['lines'];
  };
  /** 该 patch 对应的主进程快照时间戳；首包等待全量基线时可据此丢弃过期 patch。 */
  updatedAt?: number;
};

export const DEFAULT_NOW_PLAYING_LYRIC: NowPlayingLyricPayload = {
  trackId: null,
  revision: 0,
  lines: [],
  staticLines: [],
  currentIndex: -1,
  timeOffset: 0,
  trackTimeOffset: 0,
  globalTimeOffset: 0,
  wantTranslation: false,
  wantRomanization: false,
  textConversionMode: 'none',
  hasTranslation: false,
  hasRomanization: false,
  mode: 'none',
  snapToLyric: true,
  filterEnabled: false,
  filterPattern: '',
  tips: '暂无歌词',
};

export const DEFAULT_NOW_PLAYING_APPEARANCE: NowPlayingAppearancePayload = {
  isDark: false,
  // A renderer-free startup snapshot; aligned with the default host theme.
  accentColor: '#00cc65',
};
