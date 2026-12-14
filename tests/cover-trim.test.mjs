import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSync } from 'esbuild';

const module = { exports: {} };
new Function(
  'module',
  'exports',
  buildSync({
    entryPoints: ['src/renderer/utils/coverTrim.ts'],
    format: 'cjs',
    write: false,
  }).outputFiles[0].text,
)(module, module.exports);
const { detectCoverTopBottomTrim, resolveTrimmedCoverUrl } = module.exports;

/** 生成一张 RGBA 测试图：setPixel(x, y) 返回 [r, g, b]。 */
function makeImage(width, height, setPixel) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = setPixel(x, y);
      const index = (y * width + x) * 4;
      data[index] = r;
      data[index + 1] = g;
      data[index + 2] = b;
      data[index + 3] = 255;
    }
  }
  return data;
}

test('纯色上下黑边会被识别并裁掉', () => {
  const width = 64;
  const height = 100;
  const data = makeImage(width, height, (x, y) => {
    if (y < 20 || y >= 80) return [0, 0, 0];
    return [(x * 7 + y * 13) % 256, (x * 3 + y * 29) % 256, (x * 11 + y * 17) % 256];
  });
  assert.deepEqual(detectCoverTopBottomTrim(data, width, height), { top: 20, bottom: 20 });
});

test('逐行相同的渐变留白条带同样会被裁掉', () => {
  const width = 64;
  const height = 80;
  const data = makeImage(width, height, (x, y) => {
    if (y < 10) return [x * 3, 100 + x, 180];
    return [(x * 7 + y * 13) % 256, (x * 3 + y * 29) % 256, (x * 11 + y * 17) % 256];
  });
  const trim = detectCoverTopBottomTrim(data, width, height);
  assert.equal(trim.top, 10);
  assert.equal(trim.bottom, 0);
});

test('平滑渐变背景与细描边不算留白，不会误裁', () => {
  const width = 64;
  const height = 100;
  const data = makeImage(width, height, () => [100, 100, 100]);
  // 前 30 行纯色，第 30 行是略深的细描边，之后回到与边缘行接近的浅色背景
  for (let y = 0; y < height; y++) {
    const value = y < 30 ? 200 : y === 30 ? 175 : 188;
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      data[index] = data[index + 1] = data[index + 2] = value;
    }
  }
  assert.equal(detectCoverTopBottomTrim(data, width, height), null);
});

test('边界跳变较弱但确实从留白进入内容时也会裁切', () => {
  const width = 64;
  const height = 100;
  const data = makeImage(width, height, () => [100, 80, 200]);
  // 上 30 行纯色留白，随后是与留白颜色相近的纹理内容（边界跳变约 17，内容平均差约 17）
  for (let y = 30; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      data[index] = 117;
      data[index + 1] = 97;
      data[index + 2] = 217;
    }
  }
  assert.deepEqual(detectCoverTopBottomTrim(data, width, height), { top: 30, bottom: 0 });
});

test('有强边界但画面内容与边缘近似时不会误裁', () => {
  const width = 64;
  const height = 100;
  const data = makeImage(width, height, (x, y) => {
    const value = y < 30 ? 200 : y === 30 ? 182 : 190;
    return [value, value, value];
  });
  assert.equal(detectCoverTopBottomTrim(data, width, height), null);
});

test('超出单侧最大裁切比例的留白不做裁切', () => {
  const width = 64;
  const height = 60;
  const data = makeImage(width, height, (x, y) => {
    if (y < 40) return [0, 0, 0];
    return [(x * 7 + y * 13) % 256, (x * 3 + y * 29) % 256, (x * 11 + y * 17) % 256];
  });
  assert.equal(detectCoverTopBottomTrim(data, width, height), null);
});

test('只有左右留白时不会裁切上下', () => {
  const width = 64;
  const height = 80;
  const data = makeImage(width, height, (x, y) => {
    if (x < 10 || x >= 54) return [0, 0, 0];
    return [(x * 7 + y * 13) % 256, (x * 3 + y * 29) % 256, (x * 11 + y * 17) % 256];
  });
  assert.equal(detectCoverTopBottomTrim(data, width, height), null);
});

test('非浏览器环境下裁边直接回退原图地址', async () => {
  assert.deepEqual(await resolveTrimmedCoverUrl('https://example.com/a.jpg'), {
    url: 'https://example.com/a.jpg',
    objectUrl: false,
  });
});
