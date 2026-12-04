import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

const code = transformSync(
  readFileSync(
    new URL('../src/renderer/stores/playlist/personalFmClientPlaylist.ts', import.meta.url),
    'utf8',
  ),
  { loader: 'ts', format: 'cjs' },
).code;
const module = { exports: {} };
new Function('require', 'module', code)(() => {
  throw new Error('unexpected require');
}, module);
const { buildPersonalFmClientPlaylist, personalFmWeekOf } = module.exports;

const WEEK = 604800000;
const BASE = 1514736000000;
const now = BASE + WEEK * 428;

const song = (overrides = {}) => ({
  id: '1',
  title: 't',
  artist: 'a',
  duration: 1,
  coverUrl: '',
  audioUrl: '',
  hash: 'ABCDEF',
  mixSongId: 123,
  ...overrides,
});

// App 端周数：2018-01-01 起算
assert.equal(personalFmWeekOf(BASE), 0);
assert.equal(personalFmWeekOf(BASE + WEEK), 1);
assert.equal(personalFmWeekOf(BASE + WEEK * 428), 428);
assert.equal(personalFmWeekOf(BASE - WEEK), 0);

// 基础映射：hash 小写、mixsongid、A/C/s 常量
assert.deepEqual(buildPersonalFmClientPlaylist([song()], { now }), [
  { A: 1, T: 428, C: 1, f: 0, h: 'abcdef', m: 123, s: 0 },
]);

// collectTime 为秒时按毫秒归一
const collectSeconds = (BASE + WEEK * 400) / 1000;
assert.equal(
  buildPersonalFmClientPlaylist([song({ collectTime: collectSeconds })], { now })[0].T,
  400,
);

// lastPlayedAt 兜底
assert.equal(
  buildPersonalFmClientPlaylist([song({ lastPlayedAt: BASE + WEEK * 10 })], { now })[0].T,
  10,
);

// 我喜欢：f=32，且队列中重复的收藏只出现一次
const withFavorites = buildPersonalFmClientPlaylist([song({ hash: 'aaa', mixSongId: 1 })], {
  now,
  favoriteSongs: [song({ hash: 'AAA' }), song({ hash: 'bbb', mixSongId: 2 })],
});
assert.deepEqual(
  withFavorites.map((item) => [item.h, item.f]),
  [
    ['aaa', 32],
    ['bbb', 32],
  ],
);

// 去重、忽略空 hash / 插件歌，mixsongid 缺失时只带 h
const filtered = buildPersonalFmClientPlaylist(
  [
    song({ hash: 'AAA' }),
    song({ hash: 'aaa', mixSongId: 999 }),
    song({ hash: '' }),
    song({ sourceId: 'plugin', hash: 'ccc' }),
    song({ pluginSource: 'plugin/x', hash: 'ddd' }),
    song({ hash: 'eee', mixSongId: 0 }),
  ],
  { now },
);
assert.deepEqual(filtered, [
  { A: 1, T: 428, C: 1, f: 0, h: 'aaa', m: 123, s: 0 },
  { A: 1, T: 428, C: 1, f: 0, h: 'eee', s: 0 },
]);

// limit
assert.equal(
  buildPersonalFmClientPlaylist(
    Array.from({ length: 5 }, (_, index) => song({ hash: `h${index}` })),
    { now, limit: 3 },
  ).length,
  3,
);

console.log('personal fm client playlist ok');
