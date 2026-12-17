import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

// 无歌词 / 歌词解析失败时的静态兜底与壁纸只读镜像边界。
// 1. 静态兜底不能把 LRC/KRC 元信息与逐字时间标签原样渲染出来；
// 2. 壁纸窗口不能在插件刷新时自己拉歌词，否则会在壁纸进程留下旧 rawLyric，
//    切到无歌词歌曲时静态兜底会把上一首的原文当成当前歌词显示。

const load = (file, mocks) => {
  const module = { exports: {} };
  const source = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    if (id in mocks) return mocks[id];
    throw new Error('Unexpected dependency: ' + id);
  });
  return module.exports;
};

const { extractStaticLyricLines } = load('../src/shared/lyrics.ts', {});

test('静态兜底剔除 LRC/KRC 元信息行与逐字时间标签', () => {
  const raw = [
    '\uFEFF[id:$00000000]',
    '[ar:Imagine Dragons/Broiler]',
    '[ti:Shots (Broiler Remix)]',
    '[by:]',
    '[hash:90511eb7f14a8b6354a7c7e68324703c]',
    '[sign:]',
    '[qq:]',
    '[total:0]',
    '[offset:41]',
    '[language:eyJjb250ZW50IjpbXX0=]',
    '[116,153]<0,51,0>Imagine <51,0,0>Dragons、<51,51,0>Broiler <102,51,0>- <153,0,0>Shots',
    '[2114,237]<0,0,0>Lyrics <0,0,0>by：<0,33,0>Dan <33,0,0>Reynolds',
  ].join('\r\n');

  assert.deepEqual(extractStaticLyricLines(raw), [
    'Imagine Dragons、Broiler - Shots',
    'Lyrics by：Dan Reynolds',
  ]);
});

test('静态兜底剔除标准与增强 LRC 行首时间戳，保留普通纯文本行', () => {
  const raw = [
    '[00:47.38]<00:47.38>锁<00:47.65>着<00:47.97>她',
    '[00:53.02]允许我离开',
    '[Chorus]',
    '',
    '纯文本歌词第一行',
  ].join('\n');

  assert.deepEqual(extractStaticLyricLines(raw), [
    '锁着她',
    '允许我离开',
    '[Chorus]',
    '纯文本歌词第一行',
  ]);
});

test('静态兜底清除相邻元信息与行尾残缺时间标签，保留括号正文', () => {
  const raw = [
    '[ar:A][ti:B]',
    '[ar:A] [ti:B] [offset:0]',
    '[00:12.34]',
    '[00:12.34',
    '[1200,300',
    '[00:12.34][ar:A][ti:B]',
    '歌词<00:12.34',
    '正文<0,300,0',
    '[Chorus]',
    '[Verse 1] 歌词正文',
    '保留 <3 和 [2026] 等普通文本',
  ].join('\n');
  assert.deepEqual(extractStaticLyricLines(raw), [
    '歌词',
    '正文',
    '[Chorus]',
    '[Verse 1] 歌词正文',
    '保留 <3 和 [2026] 等普通文本',
  ]);
});

test('只剩元信息标签时静态兜底为空，不会渲染原始标记', () => {
  const raw = '[sign:]\n[qq:]\n[total:0]\n[ti:某首歌]\n';
  assert.deepEqual(extractStaticLyricLines(raw), []);
});

const loadPlaybackRefresh = (isWallpaper, calls) =>
  load('../src/renderer/plugins/runtime/playbackRefresh.ts', {
    '@/stores/lyric': {
      useLyricStore: () => ({
        fetchLyrics: (hash, options) => {
          calls.push({ type: 'fetchLyrics', hash, options });
          return Promise.resolve();
        },
      }),
    },
    '@/stores/player': {
      usePlayerStore: () => ({
        currentTrackId: 'track-1',
        currentTrackSnapshot: { hash: 'HASH-1', duration: 200 },
      }),
    },
    '@/utils/logger': { logger: { warn() {} } },
    '@/utils/windowSurface': { isWallpaperSurface: () => isWallpaper },
  });

test('壁纸窗口插件刷新时不重新拉取歌词', () => {
  const calls = [];
  const { refreshCurrentPlaybackState } = loadPlaybackRefresh(true, calls);
  refreshCurrentPlaybackState();
  assert.deepEqual(calls, []);
});

test('主窗口插件刷新时仍会强制刷新当前歌词', () => {
  const calls = [];
  const { refreshCurrentPlaybackState } = loadPlaybackRefresh(false, calls);
  refreshCurrentPlaybackState();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'fetchLyrics');
  assert.equal(calls[0].hash, 'HASH-1');
  assert.equal(calls[0].options.force, true);
});
