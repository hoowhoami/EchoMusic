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

test('toBlob 完成前被 abort 时不创建对象 URL 并回退原图', async () => {
  const width = 64;
  const height = 100;
  const imageData = makeImage(width, height, (x, y) => {
    if (y < 20 || y >= 80) return [0, 0, 0];
    return [(x * 7 + y * 13) % 256, (x * 3 + y * 29) % 256, (x * 11 + y * 17) % 256];
  });
  const controller = new AbortController();
  const originalImage = globalThis.Image;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let createdUrls = 0;
  const canvases = [];
  class FakeImage {
    naturalWidth = width;
    naturalHeight = height;
    crossOrigin = '';
    decoding = '';
    onload = null;
    onerror = null;
    set src(value) {
      this._src = value;
      queueMicrotask(() => this.onload?.());
    }
    get src() {
      return this._src;
    }
  }
  globalThis.Image = FakeImage;
  globalThis.window = {
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
  };
  globalThis.document = {
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage() {},
          getImageData: () => ({ data: imageData }),
        }),
        toBlob: (callback) => {
          // 模拟 toBlob 异步完成期间组件卸载/切换触发了 abort；回调仍会拿到 Blob。
          controller.abort();
          callback({ size: 1 });
        },
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  URL.createObjectURL = () => {
    createdUrls++;
    return 'blob:trimmed';
  };
  URL.revokeObjectURL = () => {};
  try {
    const result = await resolveTrimmedCoverUrl('https://example.com/cover.jpg', {
      signal: controller.signal,
    });
    assert.deepEqual(result, { url: 'https://example.com/cover.jpg', objectUrl: false });
    assert.equal(createdUrls, 0);
    assert.deepEqual(
      canvases.map((canvas) => [canvas.width, canvas.height]),
      [
        [0, 0],
        [0, 0],
      ],
    );
  } finally {
    globalThis.Image = originalImage;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

test('裁切成功时返回上下裁切比例供动态封面复用相同缩放', async () => {
  const width = 64;
  const height = 100;
  const imageData = makeImage(width, height, (x, y) => {
    if (y < 20 || y >= 80) return [0, 0, 0];
    return [(x * 7 + y * 13) % 256, (x * 3 + y * 29) % 256, (x * 11 + y * 17) % 256];
  });
  const originalImage = globalThis.Image;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  class FakeImage {
    naturalWidth = width;
    naturalHeight = height;
    crossOrigin = '';
    decoding = '';
    onload = null;
    onerror = null;
    set src(value) {
      this._src = value;
      queueMicrotask(() => this.onload?.());
    }
    get src() {
      return this._src;
    }
  }
  globalThis.Image = FakeImage;
  globalThis.window = {
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
  };
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage() {},
        getImageData: () => ({ data: imageData }),
      }),
      toBlob: (callback) => callback({ size: 1 }),
    }),
  };
  URL.createObjectURL = () => 'blob:trimmed-ratio';
  URL.revokeObjectURL = () => {};
  try {
    const result = await resolveTrimmedCoverUrl('https://example.com/cover.jpg');
    assert.deepEqual(result, {
      url: 'blob:trimmed-ratio',
      objectUrl: true,
      trim: { top: 0.2, bottom: 0.2 },
    });
  } finally {
    globalThis.Image = originalImage;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});
