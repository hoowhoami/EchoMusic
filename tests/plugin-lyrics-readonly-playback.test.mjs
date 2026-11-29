import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const { computed, effectScope, ref } = vue;

// 壁纸窗口是主窗口的只读镜像：它跟着显示，但不拥有播放控制权。
// 播放动作必须明确抛错（而不是静默忽略），插件才能发现壁纸态并收起控件。
function load(file, mocks) {
  const module = { exports: {} };
  const source = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    if (!(id in mocks)) throw new Error('Unexpected dependency: ' + id);
    return mocks[id];
  });
  return module.exports;
}

const lyric = {
  displayLines: [],
  currentIndex: 0,
  currentTimeOffset: 0,
  hasTranslation: false,
  hasRomanization: false,
  wantTranslation: false,
  wantRomanization: false,
  textConversionMode: 'none',
  lyricSyncWarning: '',
  copyableText: '',
  adjustTimeOffset() {},
  resetTimeOffset() {},
  updateCurrentIndex() {},
};
const { useLyricsPageContext } = load(
  '../src/renderer/views/lyric/composables/useLyricsPageContext.ts',
  {
    vue,
    '@/stores/lyric': { useLyricStore: () => lyric },
    '@/composables/useLyricTimeline': { createLyricTimeline: () => ({ getTimelineMs: () => 0 }) },
    './useLyricAppearance': { useLyricPageIsDark: () => ref(false) },
    '@/wallpaper/frameContract': { wallpaperFrameMode: ref({ fps: 60, frozen: false }) },
  },
);

const build = (wallpaper) => {
  const calls = [];
  const player = {
    togglePlay: () => calls.push(['togglePlay']),
    next: () => calls.push(['next']),
    prev: () => calls.push(['prev']),
    seek: (value) => calls.push(['seek', value]),
    setVolume: (value) => calls.push(['setVolume', value]),
    setPlayMode: (value) => calls.push(['setPlayMode', value]),
    playTrack: () => calls.push(['playTrack']),
    isPlaying: false,
    playbackIsLoading: false,
    currentTime: 0,
    playbackClock: 0,
    duration: 200,
    volume: 80,
    playbackRate: 1,
    playMode: 'list',
    audioEffect: 'none',
  };
  const controls = {
    player,
    playlist: { removeFromQueue() {} },
    currentTrack: ref(null),
    currentPlaybackQueue: ref(null),
    playModeLabel: ref('列表循环'),
    isFavorite: ref(false),
    canAddToPlaylist: ref(true),
    canShareCurrentTrack: ref(true),
    effectiveAudioQuality: ref('320'),
    isAudioQualityHidden: () => false,
    isAudioQualityDisabled: () => false,
    isAudioEffectPresetSelectionDisabled: ref(false),
    isAudioSourceSwitching: ref(false),
    isResolvedCloudSource: ref(false),
    hasCloudAudioSourceOption: ref(false),
    toggleMute: () => calls.push(['toggleMute']),
    setPlaybackRate: (value) => calls.push(['setPlaybackRate', value]),
    cyclePlayMode: () => calls.push(['cyclePlayMode']),
    ensureCurrentTrackCatalogQualities: () => {},
    setAudioQuality: () => {},
    setCloudAudioSource: () => {},
    setAudioEffect: () => {},
    handleShareCurrentTrack: () => {},
    toggleDesktopLyric: () => {},
    toggleFavorite: async () => {},
  };
  const scope = effectScope();
  const context = scope.run(() =>
    useLyricsPageContext(
      controls,
      computed(() => 'host'),
      () => {},
      () => {},
      { enabled: ref(true), send() {} },
      { wallpaper: computed(() => wallpaper), clearBackground: computed(() => false) },
    ),
  );
  return { context, calls, scope };
};

test('壁纸窗口里九个播放动作全部抛错，错误里带动作名', () => {
  const { context, calls, scope } = build(true);
  const names = Object.keys(context.playback).sort();
  assert.deepEqual(names, [
    'cycleMode',
    'next',
    'prev',
    'seek',
    'setMode',
    'setPlaybackRate',
    'setVolume',
    'toggle',
    'toggleMute',
  ]);
  for (const name of names) {
    assert.throws(
      () => context.playback[name](0),
      { message: '壁纸窗口是只读镜像，不能控制播放（playback.' + name + '）' },
      name + ' 在壁纸窗口里必须抛错',
    );
  }
  assert.deepEqual(calls, [], '抛错之外不能真的碰到播放器');
  scope.stop();
});

test('非壁纸窗口照旧转发给播放器', () => {
  const { context, calls, scope } = build(false);
  context.playback.toggle();
  context.playback.next();
  context.playback.seek(120);
  context.playback.seek(-5);
  context.playback.setVolume(300);
  assert.deepEqual(calls, [
    ['togglePlay'],
    ['next'],
    ['seek', 120],
    ['seek', 0],
    ['setVolume', 100],
  ]);
  scope.stop();
});

test('页面销毁后即使壁纸窗口也先报「已关闭」', () => {
  const { context, scope } = build(true);
  scope.stop();
  assert.throws(() => context.playback.toggle(), { message: '歌词页已关闭' });
});
