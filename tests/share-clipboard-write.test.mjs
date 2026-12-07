import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

/**
 * 回归背景：Windows 上剪贴板被其它进程占用时，clipboard.writeImage 会静默失败。
 * 分享图写入后若不回读校验，界面会提示“已复制”，但用户粘贴到的仍是上一次的旧图
 * （听歌统计分享曾因此偶尔粘贴出整窗截图等无关内容）。
 */

const code = transformSync(
  readFileSync(new URL('../src/main/ipc/share.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;

const makeImage = (width, height, seed) => {
  const size = Math.max(1, width * height * 4);
  return {
    width,
    height,
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.alloc(size, seed),
    isEmpty: () => width <= 0 || height <= 0,
    crop: ({ width: cropWidth, height: cropHeight }) => makeImage(cropWidth, cropHeight, seed),
  };
};

const loadShare = ({ captureImage, clipboard }) => {
  const handlers = new Map();
  const registry = {
    ipcRegistry: {
      registerHandler: (name, handler) => handlers.set(name, handler),
    },
  };
  const electron = {
    clipboard,
    screen: { getDisplayMatching: () => ({ scaleFactor: 1 }) },
    BrowserWindow: {
      fromWebContents: () => ({ getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }) }),
    },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (name) => {
      if (name === 'electron') return electron;
      if (name === './registry') return registry;
      throw new Error(`unexpected dependency: ${name}`);
    },
    module,
    module.exports,
  );
  module.exports.registerShareHandlers();

  const sender = {
    isDestroyed: () => false,
    capturePage: async () => captureImage,
    getZoomFactor: () => 1,
  };
  const capture = (rect) => handlers.get('share:capture-rect-to-clipboard')({ sender }, rect);
  return { capture, handlers };
};

const captureRect = { x: 0, y: 0, width: 40, height: 30 };

test('写入成功且回读一致时返回 true', async () => {
  const clipboard = { current: makeImage(8, 8, 0x99), writes: 0 };
  clipboard.writeImage = (image) => {
    clipboard.writes += 1;
    clipboard.current = image;
  };
  clipboard.readImage = () => clipboard.current;

  const { capture } = loadShare({ captureImage: makeImage(100, 80, 0x11), clipboard });
  assert.equal(await capture(captureRect), true);
  assert.equal(clipboard.writes, 1);
  assert.equal(clipboard.current.width, 40);
  assert.equal(clipboard.current.height, 30);
});

test('写入被旧图顶替时重试，后续成功返回 true', async () => {
  const clipboard = {
    current: makeImage(64, 64, 0xee),
    writes: 0,
    failuresLeft: 2,
  };
  clipboard.writeImage = (image) => {
    clipboard.writes += 1;
    if (clipboard.failuresLeft > 0) {
      clipboard.failuresLeft -= 1;
      return; // 模拟 OpenClipboard 失败：不写入也不抛错
    }
    clipboard.current = image;
  };
  clipboard.readImage = () => clipboard.current;

  const { capture } = loadShare({ captureImage: makeImage(100, 80, 0x11), clipboard });
  assert.equal(await capture(captureRect), true);
  assert.equal(clipboard.writes, 3);
  assert.equal(clipboard.current.width, 40);
});

test('剪贴板持续被占用时不得谎报成功', async () => {
  const clipboard = {
    current: makeImage(64, 64, 0xee),
    writes: 0,
  };
  clipboard.writeImage = () => {
    clipboard.writes += 1;
    // 一直失败：保持旧图
  };
  clipboard.readImage = () => {
    throw new Error('剪贴板被占用');
  };

  const { capture } = loadShare({ captureImage: makeImage(100, 80, 0x11), clipboard });
  assert.equal(await capture(captureRect), false);
  assert.equal(clipboard.writes, 4);
  assert.equal(clipboard.current.width, 64, '旧图必须保持原样');
});

test('回读内容与目标不一致时同样判失败', async () => {
  const clipboard = {
    current: makeImage(40, 30, 0x00),
    writes: 0,
  };
  clipboard.writeImage = () => {
    clipboard.writes += 1;
    // 写入后剪贴板仍是同尺寸但不同内容的旧图
  };
  clipboard.readImage = () => clipboard.current;

  const { capture } = loadShare({ captureImage: makeImage(100, 80, 0x11), clipboard });
  assert.equal(await capture(captureRect), false);
  assert.equal(clipboard.writes, 4);
});
