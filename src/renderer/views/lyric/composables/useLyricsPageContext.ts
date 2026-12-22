import { computed, onScopeDispose, readonly, ref } from 'vue';
import type { ComputedRef, WritableComputedRef } from 'vue';
import type { usePlayerControls } from '@/composables/usePlayerControls';
import { useLyricStore } from '@/stores/lyric';
import type { AudioQualityValue, AudioEffectValue, PlayMode } from '@/types';
import { createLyricTimeline } from '@/composables/useLyricTimeline';
import { useLyricPageIsDark } from './useLyricAppearance';
import { wallpaperFrameMode } from '@/wallpaper/frameContract';
import { parseAbLoopRangeInput } from '../../../../shared/abLoop';

export type LyricsPagePanel =
  | 'queue'
  | 'lyrics-picker'
  | 'quality-picker'
  | 'audio-effects'
  | 'comments'
  | 'add-to-playlist'
  | 'settings';

export function useLyricsPageContext(
  controls: ReturnType<typeof usePlayerControls>,
  titlebar: ComputedRef<'host' | 'none'>,
  openPanel: (panel: LyricsPagePanel) => void | Promise<void>,
  closePanel: () => void,
  barrage: {
    enabled: WritableComputedRef<boolean>;
    send: (content: string) => void;
  },
  // 壁纸窗口里的歌词页：插件皮肤自绘背景，需要知道现在是不是壁纸、是不是「仅歌词」，
  // 否则会铺一层不透明底色把系统桌面壁纸盖住。
  view: {
    wallpaper: ComputedRef<boolean>;
    clearBackground: ComputedRef<boolean>;
  } = { wallpaper: computed(() => false), clearBackground: computed(() => false) },
) {
  const { player, playlist, currentTrack, currentPlaybackQueue } = controls;
  const lyric = useLyricStore();
  const lyricIsDark = useLyricPageIsDark();
  const timeline = createLyricTimeline();
  const favoriteBusy = ref(false);
  let disposed = false;
  onScopeDispose(() => {
    disposed = true;
  });
  const qualityValues: AudioQualityValue[] = [
    '128',
    '320',
    'flac',
    'high',
    'viper_tape',
    'viper_clear',
    'viper_atmos',
  ];
  const effectValues: AudioEffectValue[] = [
    'none',
    'piano',
    'vocal',
    'accompaniment',
    'subwoofer',
    'ancient',
    'surnay',
    'dj',
  ];
  const state = readonly(
    computed(() => ({
      track: currentTrack.value ?? null,
      isPlaying: player.isPlaying,
      isLoading: player.playbackIsLoading,
      currentTime: player.currentTime,
      playbackClock: player.playbackClock,
      duration: player.duration,
      volume: player.volume,
      playbackRate: player.playbackRate,
      playMode: player.playMode,
      playModeLabel: controls.playModeLabel.value,
      abLoop: {
        ...(player.abLoop ?? { available: false, enabled: false, startMs: -1, endMs: -1 }),
      },
      isFavorite: controls.isFavorite.value,
      favoriteBusy: favoriteBusy.value,
      canAddToPlaylist: controls.canAddToPlaylist.value,
      canShare: controls.canShareCurrentTrack.value,
      queue: currentPlaybackQueue.value,
      audioQuality: controls.effectiveAudioQuality.value,
      qualityOptions: qualityValues
        .filter((value) => !controls.isAudioQualityHidden(value))
        .map((value) => ({
          value,
          disabled: controls.isAudioQualityDisabled(value),
        })),
      audioEffect: player.audioEffect,
      audioEffectOptions: effectValues,
      audioEffectDisabled: controls.isAudioEffectPresetSelectionDisabled.value,
      isAudioSourceSwitching: controls.isAudioSourceSwitching.value,
      isCloudSource: controls.isResolvedCloudSource.value,
      hasCloudSource: controls.hasCloudAudioSourceOption.value,
      titlebar: titlebar.value,
      view: {
        wallpaper: view.wallpaper.value,
        clearBackground: view.clearBackground.value,
        // 壁纸帧率契约：插件自绘循环按这个节奏出帧，宿主不再另开一套限制。
        frame: {
          fps: wallpaperFrameMode.value.fps,
          frozen: wallpaperFrameMode.value.frozen,
        },
      },
      /** 歌词页当前是否深色（外观模式设置 + 主程序主题共同决定）。 */
      isDark: lyricIsDark.value,
      lyrics: {
        lines: lyric.displayLines,
        currentIndex: lyric.currentIndex,
        timeOffset: lyric.currentTimeOffset,
        hasTranslation: lyric.hasTranslation,
        hasRomanization: lyric.hasRomanization,
        wantTranslation: lyric.wantTranslation,
        wantRomanization: lyric.wantRomanization,
        textConversionMode: lyric.textConversionMode,
        syncWarning: lyric.lyricSyncWarning,
      },
    })),
  );
  const assertActive = () => {
    if (disposed) throw new Error('歌词页已关闭');
  };
  // Retained plugin callbacks must not open orphan panels after the page has unmounted.
  const action =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R => {
      assertActive();
      return fn(...args);
    };
  // 壁纸窗口是主窗口的只读镜像：这里打出去的播放动作只会改到主窗口，自己的画面
  // 下一秒又被镜像覆盖回去。不做静默忽略 —— 明确抛错，插件才能发现壁纸态并收起控件。
  const readOnlyPlayback = (actions: Record<string, (...args: never[]) => unknown>) =>
    Object.fromEntries(
      Object.keys(actions).map((name) => [
        name,
        () => {
          assertActive();
          throw new Error(`壁纸窗口是只读镜像，不能控制播放（playback.${name}）`);
        },
      ]),
    ) as typeof actions;
  const playbackActions = {
    toggle: action(() => player.togglePlay()),
    next: action(() => player.next()),
    prev: action(() => player.prev()),
    seek: action((seconds: number) => {
      if (!Number.isFinite(seconds)) throw new Error('播放位置必须是有限数值');
      player.seek(Math.max(0, Math.min(seconds, player.duration || 0)));
    }),
    setVolume: action((volume: number) => {
      if (!Number.isFinite(volume)) throw new Error('音量必须是有限数值');
      player.setVolume(Math.max(0, Math.min(volume, 100)));
    }),
    toggleMute: action(controls.toggleMute),
    setPlaybackRate: action((rate: number) => {
      if (!Number.isFinite(rate) || rate <= 0) throw new Error('播放速度必须为正数');
      controls.setPlaybackRate(rate);
    }),
    cycleMode: action(controls.cyclePlayMode),
    setMode: action((mode: PlayMode) => {
      if (!['sequential', 'list', 'random', 'single'].includes(mode))
        throw new Error('无效的播放模式');
      player.setPlayMode(mode);
    }),
    setAbLoop: action((range: unknown) => {
      const parsed = parseAbLoopRangeInput(range);
      if (!parsed) throw new Error('AB 循环需要整数 startMs、endMs 和布尔 enabled');
      if (
        parsed.revision !== undefined &&
        String(parsed.revision) !== String(player.playbackRequestSeq)
      )
        throw new Error('播放曲目已切换');
      if (!player.abLoop?.available) throw new Error('当前歌曲不支持 AB 循环');
      if (!player.configureAbLoop(parsed.startMs, parsed.endMs, parsed.enabled))
        throw new Error('AB 循环区间无效');
      return true;
    }),
  };
  return {
    state,
    close: action(() => player.toggleLyricView(false)),
    panels: { open: action(openPanel), close: action(closePanel) },
    playback: view.wallpaper.value ? readOnlyPlayback(playbackActions) : playbackActions,
    favorite: {
      toggle: action(async () => {
        if (favoriteBusy.value || !currentTrack.value) return;
        favoriteBusy.value = true;
        try {
          await controls.toggleFavorite();
        } finally {
          favoriteBusy.value = false;
        }
      }),
    },
    queue: {
      play: action((id: string | number) => {
        const queue = currentPlaybackQueue.value;
        if (!queue?.songs.some((song) => String(song.id) === String(id)))
          throw new Error('歌曲不在当前队列中');
        return player.playTrack(String(id), queue.songs, { sourceQueueId: queue.id });
      }),
      remove: action((id: string | number) => {
        const queue = currentPlaybackQueue.value;
        if (queue) playlist.removeFromQueue(id, queue.id);
      }),
    },
    audio: {
      refreshQualities: action(controls.ensureCurrentTrackCatalogQualities),
      setQuality: action((quality: AudioQualityValue) => {
        if (
          !qualityValues.includes(quality) ||
          controls.isAudioQualityHidden(quality) ||
          controls.isAudioQualityDisabled(quality)
        )
          throw new Error('当前音质不可用');
        controls.setAudioQuality(quality);
      }),
      useCloudSource: action(controls.setCloudAudioSource),
      setEffect: action((effect: AudioEffectValue) => {
        if (!effectValues.includes(effect)) throw new Error('无效的音效');
        if (controls.isAudioEffectPresetSelectionDisabled.value)
          throw new Error('当前不能切换音效');
        controls.setAudioEffect(effect);
      }),
    },
    lyrics: {
      getTimelineMs: action(() =>
        timeline.getTimelineMs({ clock: player.playbackClock }, lyric.currentTimeOffset, 0),
      ),
      setTranslation: action((enabled: boolean) => {
        lyric.wantTranslation = enabled;
      }),
      setRomanization: action((enabled: boolean) => {
        lyric.wantRomanization = enabled;
      }),
      adjustOffset: action((milliseconds: number) => {
        if (!Number.isFinite(milliseconds)) throw new Error('歌词偏移必须是有限数值');
        lyric.adjustTimeOffset(milliseconds);
        lyric.updateCurrentIndex(player.currentTime);
      }),
      resetOffset: action(() => {
        lyric.resetTimeOffset();
        lyric.updateCurrentIndex(player.currentTime);
      }),
      copy: action(() => navigator.clipboard.writeText(lyric.copyableText)),
    },
    share: action(controls.handleShareCurrentTrack),
    toggleDesktopLyric: action(controls.toggleDesktopLyric),
    barrage: {
      get enabled() {
        return barrage.enabled.value;
      },
      set enabled(value: boolean) {
        barrage.enabled.value = value;
      },
      send: action((content: string) => barrage.send(content)),
    },
  };
}

export type LyricsPageContext = ReturnType<typeof useLyricsPageContext>;
