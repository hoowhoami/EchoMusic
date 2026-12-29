import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { readAudioMetadata } from '../src/main/media/audioMetadata.ts';

// 使用真实解析器读取生成的 MP3：其余测试都会替换 audioMetadata，无法发现字段名变化。
const SAMPLE_RATE = 44100;
const SAMPLES_PER_FRAME = 1152;
const BITRATES = { 9: 128, 11: 192 };

const mp3Frame = (bitrateIndex) => {
  const size = Math.floor((144 * BITRATES[bitrateIndex] * 1000) / SAMPLE_RATE);
  const frame = Buffer.alloc(size);
  // MPEG-1 Layer III，无 CRC，44.1 kHz，立体声
  frame.set([0xff, 0xfb, bitrateIndex << 4, 0x00]);
  return frame;
};

const id3v2 = (frames) => {
  const body = Buffer.concat(
    Object.entries(frames).map(([id, text]) => {
      const value = Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')]);
      const header = Buffer.alloc(10);
      header.write(id, 'latin1');
      header.writeUInt32BE(value.length, 4);
      return Buffer.concat([header, value]);
    }),
  );
  assert.ok(body.length < 128 * 128);
  const header = Buffer.from([
    0x49,
    0x44,
    0x33,
    4,
    0,
    0,
    0,
    0,
    body.length >> 7,
    body.length & 127,
  ]);
  return Buffer.concat([header, body]);
};

const FRAME_COUNT = 12000;
let directory;
let file;
let fileSize;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'echo-audio-metadata-'));
  file = path.join(directory, 'vbr-without-xing.mp3');
  const low = mp3Frame(9);
  const high = mp3Frame(11);
  const audio = Array.from({ length: FRAME_COUNT }, (_, index) => (index % 2 ? high : low));
  const tag = id3v2({
    TIT2: '标题',
    TPE1: '歌手',
    TALB: '专辑',
    TDRC: '2024',
    TRCK: '3/12',
    TPOS: '1/2',
    TCON: 'Pop',
  });
  const content = Buffer.concat([tag, ...audio]);
  fileSize = content.length;
  await writeFile(file, content);
});

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('读取标签并映射到本地音频元数据字段', async () => {
  const { duration, ...tags } = await readAudioMetadata(file);
  assert.deepEqual(tags, {
    title: '标题',
    artist: '歌手',
    album: '专辑',
    year: 2024,
    track: 3,
    disk: 1,
    genre: ['Pop'],
  });
  const expected = (FRAME_COUNT * SAMPLES_PER_FRAME) / SAMPLE_RATE;
  assert.ok(Math.abs(duration - expected) / expected < 0.03, `${duration} ≈ ${expected}`);
});

test('无 Xing 头的 VBR MP3 不会为计算时长读取整个文件', async (t) => {
  const probe = await open(file);
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const original = prototype.read;
  let bytes = 0;
  t.mock.method(prototype, 'read', async function (...args) {
    const result = await original.apply(this, args);
    bytes += result.bytesRead;
    return result;
  });
  await readAudioMetadata(file);
  assert.ok(bytes > 0);
  assert.ok(bytes < fileSize / 4, `读取 ${bytes} / ${fileSize} 字节`);
});
