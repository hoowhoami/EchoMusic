import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 壁纸绘制策略是纯函数：钉住「只在当前台窗口最大化时停画」这条规则，
// 有窗口遮挡（拖动、普通窗口、贴靠半屏）不影响帧率。
function load(file, mocks = {}) {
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

const policy = load('../src/main/wallpaper/policy.ts', {
  '../../shared/wallpaper': {},
});

const base = {
  enabled: true,
  attached: true,
  playing: true,
  foregroundMaximized: false,
  pauseBehavior: 'freeze',
  playingFps: 60,
};

const frame = (patch) => policy.resolveWallpaperFrame({ ...base, ...patch });

test('关掉开关或没挂上时既不可见也不画', () => {
  assert.deepEqual(frame({ enabled: false }), { frameRate: 0, visible: false, reason: 'disabled' });
  assert.deepEqual(frame({ attached: false }), {
    frameRate: 0,
    visible: false,
    reason: 'detached',
  });
});

test('暂停先于前台最大化判定：暂停时永远算 paused', () => {
  // 回归：判定链把最大化放前面时，pauseBehavior='hide' 在前台最大化时会永远不生效。
  assert.deepEqual(frame({ playing: false, pauseBehavior: 'hide', foregroundMaximized: true }), {
    frameRate: 0,
    visible: false,
    reason: 'paused',
  });
  assert.deepEqual(frame({ playing: false, pauseBehavior: 'freeze', foregroundMaximized: true }), {
    frameRate: 0,
    visible: true,
    reason: 'paused',
  });
});

test('前台窗口最大化时停画，但窗口留着', () => {
  assert.deepEqual(frame({ foregroundMaximized: true }), {
    frameRate: 0,
    visible: true,
    reason: 'maximized',
  });
});

test('有窗口遮挡但前台未最大化：保持设定帧率，不降帧', () => {
  assert.deepEqual(frame({ foregroundMaximized: false }), {
    frameRate: 60,
    visible: true,
    reason: 'playing',
  });
  assert.deepEqual(frame({ foregroundMaximized: false, playingFps: 144 }), {
    frameRate: 144,
    visible: true,
    reason: 'playing',
  });
});

test('播放档至少 1 帧', () => {
  assert.equal(frame({ playingFps: 0.2 }).frameRate, 1);
});
