import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

// 详情页延迟续播只做一件事：等音源就绪、跳进度，并且只在自己那次点播还活着时才跳。
// 这里直接用源码跑，避免把整个 player store 拖进单测。
const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, '../src/renderer/utils/deferredResume.ts'), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
const mod = { exports: {} };
const requireStub = (id) => {
  throw new Error('Unexpected dependency: ' + id);
};
new Function('module', 'exports', 'require', code)(mod, mod.exports, requireStub);
const { seekToResumePoint, RESUME_SEEK_TOLERANCE_SEC } = mod.exports;

const FAST = { attempts: 3, intervalMs: 0 };

const createPlayer = (patch = {}) => {
  const seeks = [];
  const player = {
    playbackRequestSeq: 1,
    currentTrackId: '42',
    duration: 240,
    currentTime: 0,
    seek(position) {
      seeks.push(position);
      this.currentTime = position;
    },
    ...patch,
  };
  return { player, seeks };
};

test('音源就绪且仍在自己的点播里：跳到记录点', async () => {
  const { player, seeks } = createPlayer();
  const seeked = await seekToResumePoint(player, '42', 1, 45, FAST);
  assert.equal(seeked, true);
  assert.deepEqual(seeks, [45]);
});

test('等待期间换了歌：不跳，别把别人正在放的歌拖走', async () => {
  const { player, seeks } = createPlayer({ currentTrackId: null, duration: 0 });
  const pending = seekToResumePoint(player, '42', 1, 45, FAST);
  player.currentTrackId = '99';
  player.playbackRequestSeq = 2;
  player.duration = 180;
  assert.equal(await pending, false);
  assert.deepEqual(seeks, []);
});

test('播放请求序号变了即使曲目 id 撞上也不跳', async () => {
  const { player, seeks } = createPlayer({ currentTrackId: null, duration: 0 });
  const pending = seekToResumePoint(player, '42', 1, 45, FAST);
  player.playbackRequestSeq = 5;
  assert.equal(await pending, false);
  assert.deepEqual(seeks, []);
});

test('记录点是 0 或已经在目标附近：不跳', async () => {
  const first = createPlayer();
  assert.equal(await seekToResumePoint(first.player, '42', 1, 0, FAST), false);
  assert.deepEqual(first.seeks, []);

  const near = createPlayer({ currentTime: 44 });
  assert.equal(await seekToResumePoint(near.player, '42', 1, 45, FAST), false);
  assert.deepEqual(near.seeks, []);
  assert.ok(RESUME_SEEK_TOLERANCE_SEC >= 5);
});

test('始终没就绪：等满窗口后放弃，不乱 seek', async () => {
  const { player, seeks } = createPlayer({ duration: 0 });
  assert.equal(await seekToResumePoint(player, '42', 1, 45, FAST), false);
  assert.deepEqual(seeks, []);
});
