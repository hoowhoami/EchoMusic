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

const track = (overrides = {}) => ({
  hash: 'ABCDEF',
  mixSongId: 123,
  collectTime: BASE + WEEK * 428,
  ...overrides,
});

const historyTrack = (overrides = {}) => ({
  hash: 'ABCDEF',
  mixSongId: 123,
  lastPlayedAt: BASE + WEEK * 428,
  listenedMs: 180000,
  source: 128,
  ...overrides,
});

// App 端周数：2018-01-01 起算
assert.equal(personalFmWeekOf(BASE), 0);
assert.equal(personalFmWeekOf(BASE + WEEK), 1);
assert.equal(personalFmWeekOf(BASE + WEEK * 428), 428);
assert.equal(personalFmWeekOf(BASE - WEEK), 0);

// A=1 基础映射：hash 小写、mixsongid、T/C/f/s
assert.deepEqual(
  buildPersonalFmClientPlaylist({
    playlists: [{ listid: 2, tracks: [track()] }],
    now,
  }),
  [{ A: 1, T: 428, C: 1, f: 0, h: 'abcdef', m: 123, s: 0 }],
);

// collectTime 为秒时按毫秒归一
assert.equal(
  buildPersonalFmClientPlaylist({
    playlists: [{ listid: 2, tracks: [track({ collectTime: (BASE + WEEK * 400) / 1000 })] }],
    now,
  })[0].T,
  400,
);

// 缺少 collectTime 时用当前时间兜底
assert.equal(
  buildPersonalFmClientPlaylist({
    playlists: [{ listid: 2, tracks: [track({ collectTime: undefined })] }],
    now,
  })[0].T,
  428,
);

// 同一首歌出现在多个歌单：C 累加；只在“我喜欢”出现时 f=32
const multi = buildPersonalFmClientPlaylist({
  playlists: [
    { listid: 2, isLiked: true, tracks: [track({ hash: 'aaa', collectTime: BASE + WEEK * 10 })] },
    { listid: 3, tracks: [track({ hash: 'AAA', collectTime: BASE + WEEK * 20 })] },
    { listid: 4, tracks: [track({ hash: 'aaa', collectTime: BASE + WEEK * 30 })] },
  ],
  now,
});
assert.deepEqual(multi, [{ A: 1, T: 30, C: 3, f: 32, h: 'aaa', m: 123, s: 0 }]);

// 实时“我喜欢”替换缓存中的 liked 歌单：不会重复计数
const likedLive = buildPersonalFmClientPlaylist({
  playlists: [
    { listid: 2, isLiked: true, tracks: [track({ hash: 'aaa', collectTime: BASE + WEEK * 10 })] },
    { listid: 3, tracks: [track({ hash: 'aaa', collectTime: BASE + WEEK * 20 })] },
  ],
  likedTracks: [track({ hash: 'bbb', collectTime: BASE + WEEK * 5 })],
  now,
});
assert.deepEqual(
  likedLive.map((item) => [item.h, item.C, item.f]),
  [
    ['aaa', 1, 0],
    ['bbb', 1, 32],
  ],
);

// 空 hash / mixsongid 缺失
assert.deepEqual(
  buildPersonalFmClientPlaylist({
    playlists: [
      {
        listid: 2,
        tracks: [track({ hash: '' }), track({ hash: 'eee', mixSongId: 0 })],
      },
    ],
    now,
  }),
  [{ A: 1, T: 428, C: 1, f: 0, h: 'eee', s: 0 }],
);

// A=3 完整播放（>=120s）保留官方来源位 s；A=4 未完整
const history = buildPersonalFmClientPlaylist({
  history: [
    historyTrack({ hash: 'aaa', lastPlayedAt: BASE + WEEK * 30, listenedMs: 180000, source: 128 }),
    historyTrack({ hash: 'bbb', lastPlayedAt: BASE + WEEK * 20, listenedMs: 30000, source: 2048 }),
  ],
  now,
});
assert.deepEqual(history, [
  { A: 3, T: 30, C: 1, f: 1, h: 'aaa', m: 123, s: 128 },
  { A: 4, T: 20, C: 1, f: 0, h: 'bbb', m: 123, s: 2048 },
]);

// listenedMs 是跨多次播放的累计值：按“单次平均实听”判定完整播放
const averaged = buildPersonalFmClientPlaylist({
  history: [
    // 累计 180 秒但播放 3 次：平均每次 60 秒，未完整
    historyTrack({ hash: 'aaa', listenedMs: 180000, playCount: 3 }),
    // 90 秒短曲完整听一次：阈值取 min(120s, 歌曲时长)
    historyTrack({ hash: 'bbb', listenedMs: 90000, playCount: 1, durationMs: 90000 }),
    // 播放次数与时长未知：退回“累计实听 >= 120s”的原判定
    historyTrack({ hash: 'ccc', listenedMs: 180000 }),
    // 短曲没听完同样算未完整
    historyTrack({ hash: 'ddd', listenedMs: 30000, playCount: 1, durationMs: 90000 }),
  ],
  now,
});
assert.deepEqual(
  averaged.map((item) => [item.h, item.A, item.f]),
  [
    ['aaa', 4, 0],
    ['bbb', 3, 1],
    ['ccc', 3, 1],
    ['ddd', 4, 0],
  ],
);

// A=5 垃圾桶
const garbage = buildPersonalFmClientPlaylist({
  garbage: [{ hash: 'ccc', mixSongId: 9, removedAt: BASE + WEEK * 25 }],
  now,
});
assert.deepEqual(garbage, [{ A: 5, T: 25, C: 1, f: 0, h: 'ccc', m: 9, s: 0 }]);

// 各来源额度与总量兜底
const manyCollect = Array.from({ length: 5 }, (_, index) =>
  track({ hash: `c${index}`, collectTime: BASE + WEEK * (400 + index) }),
);
const manyHistory = Array.from({ length: 5 }, (_, index) =>
  historyTrack({ hash: `h${index}`, lastPlayedAt: BASE + WEEK * (300 + index) }),
);
const manyGarbage = Array.from({ length: 5 }, (_, index) => ({
  hash: `g${index}`,
  removedAt: BASE + WEEK * (200 + index),
}));
const limited = buildPersonalFmClientPlaylist({
  playlists: [{ listid: 2, tracks: manyCollect }],
  history: manyHistory,
  garbage: manyGarbage,
  now,
  collectLimit: 2,
  historyLimit: 2,
  garbageLimit: 1,
  totalLimit: 4,
});
assert.deepEqual(
  limited.map((item) => [item.A, item.h]),
  [
    [1, 'c4'],
    [1, 'c3'],
    [3, 'h4'],
    [3, 'h3'],
  ],
);

console.log('personal fm client playlist ok');
