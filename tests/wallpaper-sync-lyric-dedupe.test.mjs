import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 壁纸镜像的歌词行数组隔着 IPC 传过来，每次都是新数组（结构化克隆不保留引用身份）。
// 若照旧整份覆盖，下游歌词渲染每秒会把整首歌词行重建 1~4 次——长歌词在壁纸里掉到个位数帧率。
// 这里把 sync.ts 单独加载，喂进「同 revision 的重复快照」，确认行数组不会被换掉。

const createStores = () => ({
  lyric: {
    lines: [],
    displayLines: [],
    loadedHash: '',
    hasTranslation: false,
    hasRomanization: false,
    tips: '',
    isLoading: false,
    wantTranslation: false,
    wantRomanization: false,
    textConversionMode: '',
    lyricSyncWarning: false,
    globalTimeOffsetMs: 0,
    timeOffsetMap: {},
    rawLyric: '',
  },
  player: { applyNowPlayingMirror() {} },
  setting: {},
});

const createApi = () => {
  const listeners = new Set();
  return {
    onSnapshot(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async getSnapshot() {
      return null;
    },
    emit(snapshot) {
      for (const listener of [...listeners]) listener(snapshot);
    },
    count() {
      return listeners.size;
    },
  };
};

const loadSharedBackground = () => {
  const module = { exports: {} };
  const source = transformSync(
    readFileSync(new URL('../src/shared/lyricPageBackground.ts', import.meta.url), 'utf8'),
    { loader: 'ts', format: 'cjs' },
  ).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    throw new Error('Unexpected dependency: ' + id);
  });
  return module.exports;
};

const loadSync = (stores, api) => {
  const module = { exports: {} };
  const source = transformSync(
    readFileSync(new URL('../src/renderer/wallpaper/sync.ts', import.meta.url), 'utf8'),
    { loader: 'ts', format: 'cjs' },
  ).code;
  const stubs = {
    '@/stores/lyric': {
      lyricLinesFromPayload: (lines) => lines.map((line) => ({ ...line })),
      useLyricStore: () => stores.lyric,
    },
    '@/stores/player': { usePlayerStore: () => stores.player },
    '@/stores/setting': { useSettingStore: () => stores.setting },
    '@/views/lyric/portraitCollapseState': { portraitLyricCollapsed: { value: false } },
    '../../shared/lyricOffset': {
      mirrorOffsetPair: (trackOffsetMs, globalOffsetMs) => ({
        trackOffsetMs: Number(trackOffsetMs) || 0,
        globalOffsetMs: Number(globalOffsetMs) || 0,
      }),
    },
    '../../shared/lyricPageBackground': loadSharedBackground(),
  };
  globalThis.window = { electron: { nowPlaying: api } };
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    if (id in stubs) return stubs[id];
    throw new Error('Unexpected dependency: ' + id);
  });
  return module.exports;
};

const buildLines = (count) =>
  Array.from({ length: count }, (_, index) => ({ time: index * 1000, text: '第' + index + '行' }));

const lyricSnapshot = (revision, count, extra = {}) => ({
  playback: {},
  lyric: {
    trackId: 'TRACK-A',
    revision,
    lines: buildLines(count),
    currentIndex: 0,
    timeOffset: 0,
    trackTimeOffset: 0,
    globalTimeOffset: 0,
    wantTranslation: false,
    wantRomanization: false,
    textConversionMode: '',
    hasTranslation: false,
    hasRomanization: false,
    mode: 'none',
    isLoading: false,
    tips: '',
    syncWarning: false,
    ...extra,
  },
});

test('同一 revision 的重复快照不换行数组，标量照常镜像', () => {
  const stores = createStores();
  const api = createApi();
  const { connectWallpaperSync } = loadSync(stores, api);
  const dispose = connectWallpaperSync();
  assert.equal(api.count(), 1);

  // 壁纸不会自己拉歌词；若仍有早期残留的 rawLyric，歌词变化时必须清掉，
  // 否则无歌词时静态兜底会把上一首的原始歌词显示出来。
  stores.lyric.rawLyric = '[ti:残留歌词]';
  api.emit(lyricSnapshot(7, 20));
  const firstLines = stores.lyric.displayLines;
  assert.equal(stores.lyric.rawLyric, '');
  assert.equal(firstLines.length, 20);
  assert.equal(stores.lyric.lines, firstLines);

  for (let round = 0; round < 5; round += 1) {
    api.emit(lyricSnapshot(7, 20, { tips: '提示' + round, wantTranslation: true }));
  }
  // 行数组引用不变 = 下游不会重建整首歌词
  assert.equal(stores.lyric.displayLines, firstLines);
  // 标量仍然逐字段覆盖
  assert.equal(stores.lyric.tips, '提示4');
  assert.equal(stores.lyric.wantTranslation, true);
  dispose();
  assert.equal(api.count(), 0);
});

test('revision 前进时才换行数组', () => {
  const stores = createStores();
  const api = createApi();
  const { connectWallpaperSync } = loadSync(stores, api);
  const dispose = connectWallpaperSync();

  api.emit(lyricSnapshot(3, 12));
  const firstLines = stores.lyric.displayLines;
  api.emit(lyricSnapshot(4, 13));
  assert.notEqual(stores.lyric.displayLines, firstLines);
  assert.equal(stores.lyric.displayLines.length, 13);

  // 再回到同一 revision：仍然是新的那一份，不会被重建回去
  const secondLines = stores.lyric.displayLines;
  api.emit(lyricSnapshot(4, 13));
  assert.equal(stores.lyric.displayLines, secondLines);
  dispose();
});

test('换了曲目但 revision 未变也要换行数组', () => {
  const stores = createStores();
  const api = createApi();
  const { connectWallpaperSync } = loadSync(stores, api);
  const dispose = connectWallpaperSync();

  api.emit(lyricSnapshot(9, 30));
  const firstLines = stores.lyric.displayLines;
  api.emit(lyricSnapshot(9, 30, { trackId: 'TRACK-B' }));
  assert.notEqual(stores.lyric.displayLines, firstLines);
  assert.equal(stores.lyric.loadedHash, 'TRACK-B');
  dispose();
});

test('纯文本歌词的静态兜底随行数组一起镜像，切歌即清空', () => {
  const stores = createStores();
  const api = createApi();
  const { connectWallpaperSync } = loadSync(stores, api);
  const dispose = connectWallpaperSync();

  // 没有带时间轴的行：静态兜底只能靠快照下发的行还原，否则壁纸里是空白
  api.emit(lyricSnapshot(4, 0, { staticLines: ['第一句', '第二句'] }));
  assert.equal(stores.lyric.displayLines.length, 0);
  assert.equal(stores.lyric.rawLyric, '第一句\n第二句');

  // 同 revision 的进度快照不重建行数组，静态兜底同样保持不变
  api.emit(lyricSnapshot(4, 0, { staticLines: ['第一句', '第二句'], tips: '使用内嵌文本歌词' }));
  assert.equal(stores.lyric.rawLyric, '第一句\n第二句');

  // 切到没有歌词的新曲目：随新行数组一起清掉，不残留上一首的文本
  api.emit(lyricSnapshot(5, 0, { trackId: 'TRACK-B', staticLines: [] }));
  assert.equal(stores.lyric.rawLyric, '');
  assert.equal(stores.lyric.loadedHash, 'TRACK-B');

  // 有带时间轴的行时不接受静态兜底
  api.emit(lyricSnapshot(6, 3, { staticLines: ['不该出现的旧文本'] }));
  assert.equal(stores.lyric.rawLyric, '');
  dispose();
});

test('没有歌词快照时不清空行数组', () => {
  const stores = createStores();
  const api = createApi();
  const { connectWallpaperSync } = loadSync(stores, api);
  const dispose = connectWallpaperSync();

  api.emit(lyricSnapshot(2, 8));
  const firstLines = stores.lyric.displayLines;
  api.emit({ playback: {} });
  assert.equal(stores.lyric.displayLines, firstLines);
  dispose();
});
