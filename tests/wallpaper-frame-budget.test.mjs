import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 桌面层壁纸窗口里，rAF 回调时间戳是合成器预测的呈现时间，会比 performance.now()
// 超前几十毫秒（实测约 68ms）。帧预算的「上次绘制时间」与「还要等多久」必须用
// 同一个时钟，否则「等 5ms 预算周期」会被算成「等 73ms」，非 0 预算下帧率掉到十几帧。
function load() {
  const source = transformSync(
    readFileSync(new URL('../src/renderer/utils/frameBudget.ts', import.meta.url), 'utf8'),
    { loader: 'ts', format: 'cjs' },
  ).code;
  let now = 1000;
  const rafQueue = [];
  const timers = [];
  const module = { exports: {} };
  const factory = new Function(
    'module',
    'exports',
    'require',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'setTimeout',
    'clearTimeout',
    'performance',
    source,
  );
  factory(
    module,
    module.exports,
    (id) => {
      assert.equal(id, './pageFreeze');
      return { isPageFrozen: () => false };
    },
    (callback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    },
    () => {},
    (callback, delay) => {
      timers.push({ callback, delay });
      return timers.length;
    },
    () => {},
    { now: () => now },
  );
  return {
    api: module.exports,
    rafQueue,
    timers,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('预算截止时间用 performance.now 记账，不受 rAF 时间戳超前影响', () => {
  const harness = load();
  harness.api.setRenderFrameRate(180);
  let frames = 0;
  const draw = () => {
    frames += 1;
    if (frames < 2) harness.api.scheduleDrawFrame('lyric', draw);
  };
  harness.api.scheduleDrawFrame('lyric', draw);
  // 首次没有历史记录：立即向合成器要一帧，不走定时器。
  assert.equal(harness.rafQueue.length, 1);
  assert.equal(harness.timers.length, 0);

  // 模拟真实窗口：rAF 时间戳比 performance.now() 超前 68ms。
  harness.rafQueue.shift()(harness.now() + 68);
  assert.equal(frames, 1);

  // 第二次排帧只等剩下的预算周期（1000/180 ≈ 5.56ms），而不是 68 + 5.56ms。
  assert.equal(harness.timers.length, 1);
  const delay = harness.timers[0].delay;
  assert.ok(delay > 4 && delay < 8, `预算等待应为 ~5.56ms，实际 ${delay}ms`);
});

test('预算为 0 时直接走 rAF，不经过定时器', () => {
  const harness = load();
  harness.api.setRenderFrameRate(0);
  harness.api.scheduleDrawFrame('lyric', () => {});
  assert.equal(harness.rafQueue.length, 1);
  assert.equal(harness.timers.length, 0);
});

test('已超过预算周期时立即要帧，不再额外等待', () => {
  const harness = load();
  harness.api.setRenderFrameRate(60);
  harness.api.scheduleDrawFrame('lyric', () => {});
  harness.rafQueue.shift()(harness.now());
  // 模拟中间隔了一整段时间（比如页面被冻结后解冻）：新的一帧应立刻排上。
  harness.advance(500);
  harness.api.scheduleDrawFrame('lyric', () => {});
  assert.equal(harness.timers.length, 0);
  assert.equal(harness.rafQueue.length, 1);
});
