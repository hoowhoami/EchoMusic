import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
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
const api = load('../src/main/nowPlaying.ts', {
  electron: { BrowserWindow: { getAllWindows: () => [] } },
  './ipc/registry': {},
  './window': {},
  './storage/settings': {},
  '../shared/nowPlaying': load('../src/shared/nowPlaying.ts', {}),
  '../shared/playback': load('../src/shared/playback.ts', {}),
  '../shared/abLoop': load('../src/shared/abLoop.ts', {}),
  '../shared/opencc': load('../src/shared/opencc.ts', {}),
  '../shared/lyricPageBackground': load('../src/shared/lyricPageBackground.ts', {}),
  './taskbarThumbnail': { isCoverPreviewEnabled: () => false, setTaskbarCardPlayback() {} },
  './taskbarProgress': {},
  './thumbar': { updateThumbarPlayback() {} },
});
test('main appearance snapshot retains theme surfaces and frosted floats across IPC sanitization', () => {
  const appearance = {
    isDark: true,
    accentColor: '#8d9deb',
    fontFamily: 'Test',
    floatingSurfaceFrosted: true,
    colors: {
      '--surface-main-base': '#1b2230',
      '--surface-dialog-base': '#2a3446',
      '--text-main': '#ffe3a3',
      '--floating-text-main': '#f3f5fb',
      '--floating-text-secondary': '#b8bfcb',
      '--floating-card-base': '#343943',
      '--floating-border': '#676767',
      '--floating-tone': '#ffffff',
      '--content-tone': '#000000',
      '--floating-accent-text': '#187db3',
    },
  };
  const snapshot = api.syncNowPlayingSnapshot({ appearance });
  assert.deepEqual(snapshot.appearance, appearance);
  const unchanged = api.syncNowPlayingSnapshot({ playback: null });
  assert.deepEqual(unchanged.appearance, appearance);
});
test('appearance color snapshot accepts semantic hex tokens only', () => {
  const snapshot = api.syncNowPlayingSnapshot({
    appearance: {
      isDark: false,
      accentColor: '#0071e3',
      colors: {
        '--surface-main-base': '#ffffff',
        '--surface-card-base': 'url(file:///bad)',
        '--unrelated': '#123456',
      },
    },
  });
  assert.deepEqual(snapshot.appearance.colors, { '--surface-main-base': '#ffffff' });
  assert.equal(snapshot.appearance.floatingSurfaceFrosted, false);
});

test('playback background appearance passes whitelist sanitization for wallpaper mirroring', () => {
  const snapshot = api.syncNowPlayingSnapshot({
    appearance: {
      isDark: true,
      accentColor: '#8d9deb',
      lyricPageBackgroundStyle: 'dunes',
      lyricPageBackgroundFps: 30,
      lyricPageBackgroundFreezeOnPause: true,
      lyricPageBackgroundBassPulse: true,
    },
  });
  assert.equal(snapshot.appearance.lyricPageBackgroundStyle, 'dunes');
  assert.equal(snapshot.appearance.lyricPageBackgroundFps, 30);
  assert.equal(snapshot.appearance.lyricPageBackgroundFreezeOnPause, true);
  assert.equal(snapshot.appearance.lyricPageBackgroundBassPulse, true);

  const sanitized = api.syncNowPlayingSnapshot({
    appearance: {
      isDark: true,
      accentColor: '#8d9deb',
      lyricPageBackgroundStyle: 'url(javascript:alert(1))',
      lyricPageBackgroundFps: 'fast',
    },
  });
  assert.equal(sanitized.appearance.lyricPageBackgroundStyle, undefined);
  assert.equal(sanitized.appearance.lyricPageBackgroundFps, undefined);
  // 未传冻结/脉动开关时不要伪造 false 字段
  assert.equal('lyricPageBackgroundFreezeOnPause' in sanitized.appearance, false);
  assert.equal('lyricPageBackgroundBassPulse' in sanitized.appearance, false);
});

test('纯文本歌词的静态兜底行过白名单，缺省时沿用上一条', () => {
  const withStatic = api.syncNowPlayingSnapshot({
    lyric: {
      trackId: 'HASH-A',
      revision: 1,
      lines: [],
      staticLines: ['第一句', '', '   ', 42],
    },
  });
  assert.deepEqual(withStatic.lyric.staticLines, ['第一句', '42']);

  // 进度快照不带该字段：沿用上一条，否则壁纸里的纯文本歌词会被抹成空白
  const progress = api.syncNowPlayingSnapshot({ lyric: { trackId: 'HASH-A', revision: 2 } });
  assert.deepEqual(progress.lyric.staticLines, ['第一句', '42']);

  // 非数组按空处理，上一首的文本不能残留到新曲目
  const cleared = api.syncNowPlayingSnapshot({
    lyric: { trackId: 'HASH-B', revision: 3, staticLines: '第一句' },
  });
  assert.deepEqual(cleared.lyric.staticLines, []);
});

test('曲目标识变化或清空时不继承上一首的静态歌词', () => {
  for (const trackId of ['HASH-B', null, '']) {
    api.syncNowPlayingSnapshot({
      lyric: { trackId: 'HASH-A', lines: [], staticLines: ['上一首的歌词'] },
    });
    const next = api.syncNowPlayingSnapshot({ lyric: { trackId, lines: [] } });
    assert.equal(next.lyric.trackId, trackId || null);
    assert.deepEqual(next.lyric.staticLines, []);
  }
});
