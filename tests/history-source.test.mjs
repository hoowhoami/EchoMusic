import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

const code = transformSync(
  readFileSync(new URL('../src/renderer/utils/historySource.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const module = { exports: {} };
new Function('require', 'module', code)(() => {
  throw new Error('unexpected require');
}, module);
const { HISTORY_SOURCE_BIT, resolveHistorySourceBit } = module.exports;

// 与官方 323 解包的来源位保持一致
assert.equal(HISTORY_SOURCE_BIT.search, 1);
assert.equal(HISTORY_SOURCE_BIT.recentPlay, 8);
assert.equal(HISTORY_SOURCE_BIT.favorite, 16);
assert.equal(HISTORY_SOURCE_BIT.personalFm, 128);
assert.equal(HISTORY_SOURCE_BIT.dailyRecommend, 256);
assert.equal(HISTORY_SOURCE_BIT.musicLibrary, 512);
assert.equal(HISTORY_SOURCE_BIT.playlist, 2048);
assert.equal(HISTORY_SOURCE_BIT.discover, 4096);

assert.equal(resolveHistorySourceBit('search'), 1);
assert.equal(resolveHistorySourceBit('playlist'), 2048);
assert.equal(resolveHistorySourceBit('playlist', 'queue:favorites'), 16);
assert.equal(resolveHistorySourceBit('album'), 512);
assert.equal(resolveHistorySourceBit('home-discover'), 4096);
assert.equal(resolveHistorySourceBit('cloud'), 4);
assert.equal(resolveHistorySourceBit('fm'), 128);
assert.equal(resolveHistorySourceBit('default'), 0);
assert.equal(resolveHistorySourceBit(null), 0);

console.log('history source ok');
