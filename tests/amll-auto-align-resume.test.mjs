import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSync } from 'esbuild';

// 回归：core 恢复自动对齐时要求新激活行仍在渲染范围内，当句被滚出视野后，
// 自然推进到下一句不会把视图带回播放位置。OpeningLyricPlayer 覆盖了
// setCurrentTime 放宽该条件。这里用桩引擎模拟时间线快照与滚动状态验证调度。

const code = buildSync({
  entryPoints: ['src/renderer/views/lyric/amll/OpeningLyricPlayer.ts'],
  bundle: true,
  external: ['@applemusic-like-lyrics/core'],
  platform: 'node',
  format: 'cjs',
  write: false,
}).outputFiles[0].text;

class Engine {
  calls = [];
  resetCount = 0;
  timeline = {
    scrollToIndex: 3,
    isFocusOnInterlude: false,
    playingGroups: new Set([3]),
  };
  timelineController = { getSnapshot: () => this.timeline };
  scrollState = { isAutoAlignSuspended: true, isTouchScrolled: false };
  scrollEngine = { canResumeAutoAlign: true };
  // 模拟 core 在 setCurrentTime 内推进时间线：把换行结果写进快照。
  nextScrollToIndex = undefined;
  calcLayout(reason) {
    this.calls.push(reason);
  }
  resetScroll() {
    this.resetCount += 1;
    this.scrollState.isAutoAlignSuspended = false;
  }
  setCurrentTime() {
    if (this.nextScrollToIndex === undefined) return;
    this.timeline.scrollToIndex = this.nextScrollToIndex;
    this.timeline.playingGroups = new Set([this.nextScrollToIndex]);
  }
}

const module = { exports: {} };
new Function('require', 'module', 'exports', code)(
  () => ({ LyricPlayer: Engine }),
  module,
  module.exports,
);
const { OpeningLyricPlayer } = module.exports;

const createPlayer = () => {
  const player = new OpeningLyricPlayer();
  player.finishOpeningLayout();
  return player;
};

test('激活行滚出视野后自然换行，恢复自动对齐并重新排版', () => {
  const player = createPlayer();
  player.nextScrollToIndex = 4;
  player.setCurrentTime(1000);
  assert.equal(player.resetCount, 1, '换行后应恢复自动对齐');
  assert.deepEqual(player.calls, ['playback-tick'], '恢复后应按播放推进重新排版');
});

test('用户仍在滚动（未到恢复延迟）时换行不打断', () => {
  const player = createPlayer();
  player.scrollEngine.canResumeAutoAlign = false;
  player.nextScrollToIndex = 4;
  player.setCurrentTime(1000);
  assert.equal(player.resetCount, 0);
});

test('显式跳转不接管 core 的滚动策略', () => {
  const player = createPlayer();
  player.nextScrollToIndex = 4;
  player.setCurrentTime(1000, true);
  assert.equal(player.resetCount, 0);
});

test('未发生换行时不触发恢复', () => {
  const player = createPlayer();
  player.setCurrentTime(1000);
  assert.equal(player.resetCount, 0);
});

test('自动对齐未被挂起时不做多余重置', () => {
  const player = createPlayer();
  player.scrollState.isAutoAlignSuspended = false;
  player.nextScrollToIndex = 4;
  player.setCurrentTime(1000);
  assert.equal(player.resetCount, 0);
});
