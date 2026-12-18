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
  const bitmapSize = Math.max(1, width * height * 4);
  let toPngCalls = 0;
  const image = {
    width,
    height,
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.alloc(bitmapSize, seed),
    // 用尺寸+种子生成稳定且互不相同的伪 PNG 字节，验证比较逻辑不依赖位图。
    toPNG: () => {
      toPngCalls += 1;
      return Buffer.alloc(Math.max(1, width * height), seed);
    },
    toDataURL: () => 'data:image/png;base64,AAAA',
    pngCalls: () => toPngCalls,
    isEmpty: () => width <= 0 || height <= 0,
    crop: ({ width: cropWidth, height: cropHeight }) => makeImage(cropWidth, cropHeight, seed),
  };
  return image;
};

const loadShare = ({ captureImage, clipboard, nativeImage, net }) => {
  const handlers = new Map();
  const registry = {
    ipcRegistry: {
      registerHandler: (name, handler) => handlers.set(name, handler),
    },
  };
  const electron = {
    clipboard,
    nativeImage,
    net,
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
  const sender = {
    id: 1,
    isDestroyed: () => false,
    capturePage: async () => captureImage,
    getZoomFactor: () => 1,
  };
  const mainWindow = { webContents: sender, isDestroyed: () => false };
  module.exports.registerShareHandlers(() => mainWindow);

  const capture = (rect) => handlers.get('share:capture-rect-to-clipboard')({ sender }, rect);
  const copyImageToClipboard = (dataUrl, event = { sender }) =>
    handlers.get('share:copy-image-to-clipboard')(event, dataUrl);
  const copyImageUrlToClipboard = (url, event = { sender }) =>
    handlers.get('share:copy-image-url-to-clipboard')(event, url);
  const copyCommentContentToClipboard = (payload, event = { sender }) =>
    handlers.get('share:copy-comment-content-to-clipboard')(event, payload);
  return {
    capture,
    copyImageToClipboard,
    copyImageUrlToClipboard,
    copyCommentContentToClipboard,
    handlers,
    sender,
  };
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

test('回读校验使用 PNG 比较，不分配两份大位图', async () => {
  const strictImage = (width, height, seed) => {
    const image = makeImage(width, height, seed);
    image.toBitmap = () => {
      throw new Error('回读校验不应调用 toBitmap');
    };
    const crop = image.crop;
    image.crop = (rect) => {
      const cropped = crop(rect);
      cropped.toBitmap = image.toBitmap;
      return cropped;
    };
    return image;
  };
  const clipboard = { current: strictImage(40, 30, 0x11), writes: 0 };
  clipboard.writeImage = (image) => {
    clipboard.writes += 1;
    clipboard.current = image;
  };
  clipboard.readImage = () => clipboard.current;

  const { capture } = loadShare({ captureImage: strictImage(100, 80, 0x11), clipboard });
  assert.equal(await capture(captureRect), true);
  assert.equal(clipboard.writes, 1);
});

test('图片复制只接受主窗口 sender', async () => {
  let decodes = 0;
  let writes = 0;
  const { copyImageToClipboard } = loadShare({
    clipboard: { writeImage: () => (writes += 1) },
    nativeImage: {
      createFromBuffer: () => {
        decodes += 1;
        return makeImage(1, 1, 0x11);
      },
    },
  });
  assert.equal(await copyImageToClipboard(pngDataUrl, { sender: { id: 2 } }), false);
  assert.equal(decodes, 0);
  assert.equal(writes, 0);
});

const pngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const pngBuffer = Buffer.from(pngBase64, 'base64');
const pngDataUrl = `data:image/png;base64,${pngBase64}`;
const toPngDataUrl = (buffer) => `data:image/png;base64,${buffer.toString('base64')}`;

test('PNG 数据 URL 解码后直接复制，回读一致返回 true', async () => {
  const image = makeImage(1, 1, 0x11);
  const clipboard = { current: makeImage(1, 1, 0x99), writes: 0, reads: 0 };
  clipboard.writeImage = (value) => {
    clipboard.writes += 1;
    clipboard.current = value;
  };
  clipboard.readImage = () => {
    clipboard.reads += 1;
    return clipboard.current;
  };
  let decodes = 0;
  const nativeImage = {
    createFromBuffer: (buffer) => {
      decodes += 1;
      assert.deepEqual(buffer, pngBuffer);
      return image;
    },
  };

  const { copyImageToClipboard } = loadShare({ clipboard, nativeImage });
  assert.equal(await copyImageToClipboard(pngDataUrl), true);
  assert.equal(decodes, 1);
  assert.equal(clipboard.writes, 1);
  assert.equal(clipboard.reads, 1);
  assert.equal(clipboard.current, image);
});

test('PNG 复制回读到同尺寸旧图或读取抛错时重试', async () => {
  const image = makeImage(1, 1, 0x11);
  const clipboard = { current: makeImage(1, 1, 0x99), writes: 0, reads: 0 };
  clipboard.writeImage = (value) => {
    clipboard.writes += 1;
    if (clipboard.writes >= 3) clipboard.current = value;
  };
  clipboard.readImage = () => {
    clipboard.reads += 1;
    if (clipboard.reads === 2) throw new Error('剪贴板被占用');
    return clipboard.current;
  };
  let decodes = 0;
  const nativeImage = {
    createFromBuffer: () => {
      decodes += 1;
      return image;
    },
  };

  const { copyImageToClipboard } = loadShare({ clipboard, nativeImage });
  assert.equal(await copyImageToClipboard(pngDataUrl), true);
  assert.equal(decodes, 1);
  assert.equal(clipboard.writes, 3);
  assert.equal(clipboard.reads, 3);
  assert.equal(clipboard.current, image);
});

test('PNG 复制持续写入失败时返回 false 并保留旧图', async () => {
  const oldImage = makeImage(1, 1, 0x99);
  const clipboard = { writes: 0, reads: 0 };
  clipboard.writeImage = () => {
    clipboard.writes += 1;
    throw new Error('剪贴板被占用');
  };
  clipboard.readImage = () => {
    clipboard.reads += 1;
    return oldImage;
  };
  const nativeImage = { createFromBuffer: () => makeImage(1, 1, 0x11) };

  const { copyImageToClipboard } = loadShare({ clipboard, nativeImage });
  assert.equal(await copyImageToClipboard(pngDataUrl), false);
  assert.equal(clipboard.writes, 4);
  assert.equal(clipboard.reads, 5);
});

test('PNG 复制拒绝非法类型、数据 URL、base64 和 PNG 头部', async () => {
  let decodes = 0;
  let writes = 0;
  const { copyImageToClipboard } = loadShare({
    clipboard: { writeImage: () => (writes += 1) },
    nativeImage: {
      createFromBuffer: () => {
        decodes += 1;
        return makeImage(1, 1, 0x11);
      },
    },
  });
  const badSignature = Buffer.from(pngBuffer);
  badSignature[0] = 0;
  const badHeaderLength = Buffer.from(pngBuffer);
  badHeaderLength.writeUInt32BE(12, 8);
  const badHeaderType = Buffer.from(pngBuffer);
  badHeaderType.write('IDAT', 12, 'ascii');
  const cases = [
    ['未传参数', undefined],
    ['空值', null],
    ['数字', 42],
    ['对象', { dataUrl: pngDataUrl }],
    ['数组', [pngDataUrl]],
    ['二进制数据', pngBuffer],
    ['空字符串', ''],
    ['空数据', 'data:image/png;base64,'],
    ['文件路径', 'file:///share.png'],
    ['远程地址', 'https://example.com/share.png'],
    ['其他 MIME', `data:image/jpeg;base64,${pngBase64}`],
    ['附加参数', `data:image/png;charset=utf-8;base64,${pngBase64}`],
    ['非法字符', `data:image/png;base64,!${pngBase64}`],
    ['空白字符', `${pngDataUrl}\n`],
    ['缺少填充', pngDataUrl.slice(0, -1)],
    ['多余填充', `${pngDataUrl}=`],
    ['非规范填充位', `data:image/png;base64,${pngBase64.slice(0, -2)}J=`],
    ['非 PNG 内容', toPngDataUrl(Buffer.from('<svg></svg>'))],
    ['不完整头部', toPngDataUrl(pngBuffer.subarray(0, 32))],
    ['错误签名', toPngDataUrl(badSignature)],
    ['错误头部长度', toPngDataUrl(badHeaderLength)],
    ['错误头部类型', toPngDataUrl(badHeaderType)],
  ];

  for (const [label, input] of cases) {
    assert.equal(await copyImageToClipboard(input), false, label);
  }
  assert.equal(decodes, 0);
  assert.equal(writes, 0);
});

test('PNG 数据 URL 超过 32 MiB 字符或头部尺寸超限时在原生解码前返回 false', async () => {
  let decodes = 0;
  let writes = 0;
  const { copyImageToClipboard } = loadShare({
    clipboard: { writeImage: () => (writes += 1) },
    nativeImage: {
      createFromBuffer: () => {
        decodes += 1;
        return makeImage(1, 1, 0x11);
      },
    },
  });
  const oversizedDataUrl = pngDataUrl + 'A'.repeat(32 * 1024 * 1024 + 1 - pngDataUrl.length);
  assert.equal(await copyImageToClipboard(oversizedDataUrl), false);

  for (const [width, height] of [
    [0, 1],
    [1, 0],
    [8193, 1],
    [1, 8193],
    [4096, 4097],
    [8192, 8192],
    [0xffffffff, 0xffffffff],
  ]) {
    const buffer = Buffer.from(pngBuffer);
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    assert.equal(await copyImageToClipboard(toPngDataUrl(buffer)), false, `${width} × ${height}`);
  }
  assert.equal(decodes, 0);
  assert.equal(writes, 0);
});

test('PNG 解码失败、空图或解码尺寸与头部不一致时不写入剪贴板', async () => {
  const cases = [
    [
      '解码异常',
      () => {
        throw new Error('PNG 解码失败');
      },
    ],
    ['空图', () => makeImage(0, 0, 0)],
    ['宽度超限', () => makeImage(8193, 1, 0)],
    ['高度超限', () => makeImage(1, 8193, 0)],
    ['像素总数超限', () => makeImage(4096, 4097, 0)],
    ['尺寸不一致', () => makeImage(2, 1, 0)],
  ];

  for (const [label, decode] of cases) {
    let decodes = 0;
    let writes = 0;
    const { copyImageToClipboard } = loadShare({
      clipboard: { writeImage: () => (writes += 1) },
      nativeImage: {
        createFromBuffer: () => {
          decodes += 1;
          return decode();
        },
      },
    });
    assert.equal(await copyImageToClipboard(pngDataUrl), false, label);
    assert.equal(decodes, 1, label);
    assert.equal(writes, 0, label);
  }
});

test('评论图片地址只允许酷狗图片域名并写入校验通过', async () => {
  const clipboard = { current: null, writes: 0 };
  clipboard.writeImage = (image) => {
    clipboard.writes += 1;
    clipboard.current = image;
  };
  clipboard.readImage = () => clipboard.current;
  const fetched = [];
  const net = {
    fetch: async (url) => {
      fetched.push(url);
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name) =>
            name === 'content-type' ? 'image/jpeg' : name === 'content-length' ? '4' : null,
        },
        arrayBuffer: async () => Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]).buffer,
      };
    },
  };
  const { copyImageUrlToClipboard } = loadShare({
    clipboard,
    nativeImage: { createFromBuffer: () => makeImage(12, 8, 0x33) },
    net,
  });

  assert.equal(await copyImageUrlToClipboard('https://cmtimgbssdl.cloud.kugou.com/abc.jpg'), true);
  assert.equal(fetched.length, 1);
  assert.equal(clipboard.writes, 1);
  assert.equal(clipboard.current.width, 12);
  assert.equal(clipboard.current.height, 8);
});

test('评论图片地址拒绝非酷狗域名、非图片响应和非主窗口调用', async () => {
  let fetchCount = 0;
  const net = {
    fetch: async () => {
      fetchCount += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/html' },
        arrayBuffer: async () => new ArrayBuffer(4),
      };
    },
  };
  const { copyImageUrlToClipboard } = loadShare({
    clipboard: { writeImage: () => assert.fail('must not write') },
    nativeImage: { createFromBuffer: () => assert.fail('must not decode') },
    net,
  });

  assert.equal(await copyImageUrlToClipboard('https://example.com/a.jpg'), false);
  assert.equal(fetchCount, 0);
  assert.equal(await copyImageUrlToClipboard('ftp://cmtimgbssdl.kugou.com/a.jpg'), false);
  assert.equal(fetchCount, 0);
  assert.equal(
    await copyImageUrlToClipboard('https://cmtimgbssdl.cloud.kugou.com/a.jpg', {
      sender: { id: 2 },
    }),
    false,
  );
  assert.equal(fetchCount, 0);
  assert.equal(await copyImageUrlToClipboard('https://cmtimgbssdl.cloud.kugou.com/a.jpg'), false);
  assert.equal(fetchCount, 1);
});

test('评论文字和图片混合复制写入 text 与内嵌图片 HTML 并回读校验', async () => {
  const clipboard = {
    text: '',
    html: '',
    write: ({ text, html }) => {
      clipboard.text = text;
      clipboard.html = html;
    },
    readText: () => clipboard.text,
    readHTML: () => clipboard.html,
  };
  const net = {
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name) =>
          name === 'content-type' ? 'image/jpeg' : name === 'content-length' ? '4' : null,
      },
      arrayBuffer: async () => Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]).buffer,
    }),
  };
  const { copyCommentContentToClipboard } = loadShare({
    clipboard,
    nativeImage: { createFromBuffer: () => makeImage(12, 8, 0x44) },
    net,
  });
  assert.equal(
    await copyCommentContentToClipboard({
      text: '  <好听>\n👍  ',
      imageUrl: 'https://cmtimgbssdl.cloud.kugou.com/a.jpg',
    }),
    true,
  );
  assert.equal(clipboard.text, '<好听>\n👍');
  assert.match(clipboard.html, /&lt;好听&gt;<br>👍/);
  assert.match(clipboard.html, /<img src="data:image\/png;base64,AAAA"/);
});
