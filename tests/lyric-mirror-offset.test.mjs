import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

function load(file) {
  const module = { exports: {} };
  const source = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    throw new Error('Unexpected dependency: ' + id);
  });
  return module.exports;
}

const { mirrorOffsetPair, normalizeLyricOffsetMs, normalizeGlobalLyricOffsetMs } = load(
  '../src/shared/lyricOffset.ts',
);

// 快照按「事实」送：单曲微调与全局校准各一份，镜像各存各的。
// 旧实现只送合计值、由镜像做减法反推，镜像手里的全局校准一过期就错位。
test('镜像各存两份偏移，不做换算', () => {
  assert.deepEqual(mirrorOffsetPair(700, 500), { trackOffsetMs: 700, globalOffsetMs: 500 });
  // 合计 1200 不会被反推成 700
  assert.deepEqual(mirrorOffsetPair(1200, 500), { trackOffsetMs: 1200, globalOffsetMs: 500 });
  assert.deepEqual(mirrorOffsetPair(-300, -800), { trackOffsetMs: -300, globalOffsetMs: -800 });
});

test('镜像里相加一次即主窗口的有效偏移', () => {
  const pair = mirrorOffsetPair(700, 500);
  assert.equal(pair.globalOffsetMs + pair.trackOffsetMs, 1200);
  const onlyGlobal = mirrorOffsetPair(0, -600);
  assert.equal(onlyGlobal.globalOffsetMs + onlyGlobal.trackOffsetMs, -600);
});

test('脏数据按 0 处理', () => {
  assert.deepEqual(mirrorOffsetPair(undefined, undefined), { trackOffsetMs: 0, globalOffsetMs: 0 });
  assert.deepEqual(mirrorOffsetPair('700', {}), { trackOffsetMs: 0, globalOffsetMs: 0 });
  assert.deepEqual(mirrorOffsetPair(Number.NaN, Number.POSITIVE_INFINITY), {
    trackOffsetMs: 0,
    globalOffsetMs: 0,
  });
});

test('各自守住自己的 ±20 秒上限', () => {
  assert.deepEqual(mirrorOffsetPair(30000, -30000), {
    trackOffsetMs: 20000,
    globalOffsetMs: -20000,
  });
  assert.deepEqual(mirrorOffsetPair(-9e9, 9e9), {
    trackOffsetMs: -20000,
    globalOffsetMs: 20000,
  });
});

test('两个归一化函数本身仍守住 ±20 秒', () => {
  assert.equal(normalizeLyricOffsetMs(30000), 20000);
  assert.equal(normalizeGlobalLyricOffsetMs(-30000), -20000);
});
