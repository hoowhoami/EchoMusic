// Run after building echo-audio-player on a machine with a local audio output.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

const loadAddon = createRequire(import.meta.url);
const audio = loadAddon(process.env.ECHO_AUDIO_TEST_ADDON || '../echo-audio-player.node');

function silence(dir, duration, rate) {
  const file = join(dir, duration + '.wav');
  const length = rate * duration * 4;
  const buffer = Buffer.alloc(44 + length);
  buffer.write('RIFF');
  buffer.writeUInt32LE(36 + length, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 4, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(length, 40);
  writeFileSync(file, buffer);
  return file;
}

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for audio output');
    await wait(10);
  }
}

test('one output clock controls all lanes, including short and long stems', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echo-lane-test-'));
  const a = silence(dir, 3, 48000);
  const b = silence(dir, 1, 44100);
  const c = silence(dir, 5, 32000);
  audio.initialize();
  try {
    assert.throws(() => audio.loadLanes([a], 1));
    const providerPath = process.env.ECHO_LANE_TEST_DSP;
    if (providerPath) {
      const effect = (limitToTwo) =>
        audio.setAudioEffect({
          providerPath,
          providerPresetJson: JSON.stringify({ presetId: 'gain', limitToTwo }),
        });
      await effect(true);
      await assert.rejects(audio.loadLanes([a, b, c], 1), /lane 2 DSP/);
      assert.equal(audio.getLaneState(0), null);
      await effect(false);
    }
    await audio.loadLanes([a, b, c], 2, 0.25);
    assert.equal(audio.getState().duration, 3);
    assert.equal(audio.getLaneState(1).duration, 1);
    assert.equal(audio.getLaneState(2).duration, 5);
    // 多路会话现已支持歌曲过渡；仅探测准备入口，随即取消，避免挂起后续 EOF/seek。
    const preparation = audio.beginNextSourcePreparation();
    assert.ok(preparation > 0);
    assert.equal(audio.cancelNextSourcePreparation(preparation), true);
    assert.throws(() => audio.setAirplayTap(1, true), /AirPlay/);
    assert.throws(() => audio.setStemBalance(1.1));
    for (const [position, expected] of [
      [-1, [0, 100, 0]],
      [-0.375, [62.5, 37.5, 0]],
      [0, [100, 0, 0]],
      [0.25, [75, 0, 25]],
      [1, [0, 0, 100]],
      [0, [100, 0, 0]],
    ]) {
      audio.setStemBalance(position);
      assert.deepEqual(
        [0, 1, 2].map((slot) => audio.laneVolume(slot)),
        expected,
      );
    }
    audio.setLaneVolume(1, 150);
    assert.equal(audio.laneVolume(1), 150);
    assert.equal(audio.laneVolume(0), 100);
    await audio.setSpeed(1.25);
    await audio.seek(1.5);
    await until(() => audio.getLaneState(1).ended);
    assert.equal(audio.getLaneState(2).ended, false);
    assert.equal(audio.getLaneState(0).paused, true);
    await audio.replaceLane(1, c, 2);
    assert.equal(audio.getLaneState(1).duration, 5);
    await audio.play();
    await until(() => audio.getState().timePos > 1.6);
    audio.setLaneVolume(1, 0);
    assert.equal(audio.laneVolume(1), 0);
    audio.pause();
    await audio.replaceLane(0, c, 2);
    assert.equal(audio.getState().duration, 5);
    audio.setLoopFile(true);
    await audio.seek(4.8);
    await audio.play();
    // The clock resets before the async restart has acknowledged all readers.
    await until(() => {
      const state = audio.getState();
      return state.playing && state.timePos > 0.05 && state.timePos < 1;
    });
    assert.equal(audio.getLaneState(1).ended, false);
    audio.setLoopFile(false);
    audio.pause();
    // mode=none 强制走无 transition plan 的 prepared 提交，主轨与 B 分轨必须一起交接。
    audio.setTransitionSettings({ mode: 'none' });
    const next = audio.beginNextSourcePreparation();
    assert.ok(next > 0);
    await audio.prepareNextSource(a, null, 3, next, 0, [b, c], [0, 0]);
    assert.equal(await audio.commitPreparedNextSource(0), true);
    await until(() => audio.getState().duration === 3 && audio.getState().timePos > 0.05);
    assert.equal(audio.getLaneState(1).duration, 1, '辅助轨不能保留上一首的五秒音源');
    assert.equal(audio.getLaneState(2).duration, 5);
    audio.pause();
    if (process.env.ECHO_STEM_MKV) {
      const mkv = process.env.ECHO_STEM_MKV;
      await audio.loadLanes([a, mkv, mkv], 4, 0, [0, 2, 1]);
      await audio.seek(0.25);
      await until(() => [1, 2].every((slot) => audio.getLaneState(slot).bufferedFrames > 0));
      await audio.play();
      await until(() => audio.getState().timePos > 0.35);
      const start = audio.getState().timePos;
      for (let i = 0; i <= 400; ++i) {
        const value = i <= 200 ? i - 100 : 300 - i;
        audio.setStemBalance(value / 100);
        assert.deepEqual(
          [0, 1, 2].map((slot) => audio.laneVolume(slot)),
          [100 - Math.abs(value), Math.max(0, -value), Math.max(0, value)],
        );
        await wait(2);
      }
      assert.ok(audio.getState().timePos > start + 0.5);
      for (let slot = 0; slot < 3; ++slot) {
        const state = audio.getLaneState(slot);
        assert.equal(state.failed, false);
        assert.equal(state.paused, false);
        assert.ok(state.bufferedFrames > 0);
      }
      audio.pause();
    }
    await audio.loadLanes([a, b], 5);
    assert.equal(audio.getLaneState(2), null);
    await audio.loadFile(c, 6);
    assert.equal(audio.getLaneState(0), null);
    assert.ok(audio.beginNextSourcePreparation() > 0);
    audio.stop();
  } finally {
    audio.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
