import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COMMENT_IMAGE_MAX_BYTES,
  prepareCommentImage,
} from '../src/renderer/utils/commentImages.ts';

const marker = 'echo-synthetic-meta';
// 原始尺寸 3×2，EXIF orientation=6，GPS 为合成坐标。
const taggedJpeg =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/4QC0RXhpZgAATU0AKgAAAAgAAwEOAAIAAAAUAAAAMgESAAMAAAABAAYAAIglAAQAAAAB' +
  'AAAARgAAAABlY2hvLXN5bnRoZXRpYy1tZXRhAAAEAAEAAgAAAAJOAAAAAAIABQAAAAMAAAB8AAMAAgAAAAJFAAAAAAQABQAA' +
  'AAMAAACUAAAAAAAAAAEAAAABAAAAAgAAAAEAAAADAAAAAQAAAAQAAAABAAAABQAAAAEAAAAGAAAAAf/bAEMAAwICAwICAwMD' +
  'AwQDAwQFCAUFBAQFCgcHBggMCgwMCwoLCw0OEhANDhEOCwsQFhARExQVFRUMDxcYFhQYEhQVFP/bAEMBAwQEBQQFCQUFCRQN' +
  'Cw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIAAIAAwMBIgACEQEDEQH/' +
  'xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEU' +
  'MoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoOE' +
  'hYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp6vHy8/T19vf4+fr/' +
  'xAAfAQADAQEBAQEBAQEBAAAAAAAAAQIDBAUGBwgJCgv/xAC1EQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIy' +
  'gQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqC' +
  'g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/' +
  '2gAMAwEAAhEDEQA/APmfQpHm0TT5JGLu1vGzMxySSoySaKKK/Gsf/vdb/FL82f6jYL/daX+Ffkj/2Q==';
const orientedJpeg =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEY' +
  'Gh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4e' +
  'Hh4eHh4eHh4eHh4eHh7/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAA' +
  'AgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6' +
  'Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG' +
  'x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREA' +
  'AgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5' +
  'OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPE' +
  'xcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDykYUBQqgDgfKKKKK+E+uYj/n4/vZ/YH1W' +
  'h/IvuR//2Q==';
// 2×1；一个像素是透明的，另一个像素半透明，含 tEXt 测试标记。
const taggedPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAG3RFWHRDb21tZW50AGVjaG8tc3ludGhldGljLW1ldGGTcrRy' +
  'AAAAEUlEQVR4nGP4z8DAwMDwvwIACncCd0rGODMAAAAASUVORK5CYII=';

// 2×1 的无损 WebP，与 PNG 透明度一致；XMP 只含测试标记。
const taggedWebp =
  'UklGRkwAAABXRUJQVlA4WAoAAAAUAAAAAQAAAAAAVlA4TBEAAAAvAQAAEA8QMf+DF4wKRPQ/AABYTVAgEwAAAGVjaG8tc3ludGhldGljLW1ldGEA';
const freshWebp = 'UklGRh4AAABXRUJQVlA4TBEAAAAvAQAAEA8QMf+DF4wKRPQ/AAA=';

function stubCanvas(t, { width, height, encode, paint, expectedMime }) {
  let closed = 0;
  class Bitmap {
    constructor() {
      this.width = width;
      this.height = height;
    }
    close() {
      closed += 1;
    }
  }
  const bitmap = new Bitmap();
  const canvas = {
    getContext: () => ({
      drawImage(source, x, y, drawWidth, drawHeight) {
        assert.equal(source, bitmap);
        assert.deepEqual([x, y, drawWidth, drawHeight], [0, 0, canvas.width, canvas.height]);
        paint?.();
      },
      fillRect() {
        assert.fail('transparent pixels must not be flattened');
      },
    }),
    toDataURL: encode,
  };
  const originals = {
    ImageBitmap: globalThis.ImageBitmap,
    createImageBitmap: globalThis.createImageBitmap,
    document: globalThis.document,
    FileReader: globalThis.FileReader,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  globalThis.ImageBitmap = Bitmap;
  globalThis.createImageBitmap = async (file, options) => {
    if (expectedMime) assert.equal(file.type, expectedMime);
    assert.deepEqual(options, { imageOrientation: 'from-image' });
    return bitmap;
  };
  globalThis.document = {
    createElement(name) {
      assert.equal(name, 'canvas');
      return canvas;
    },
  };
  globalThis.FileReader = class {
    constructor() {
      assert.fail('the original image must never be read for upload');
    }
  };
  return () => closed;
}

test('comment JPEG uploads only newly encoded pixels, at the oriented dimensions', async (t) => {
  const original = Buffer.from(taggedJpeg, 'base64');
  assert.ok(original.includes(Buffer.from('Exif\0\0')));
  assert.ok(original.includes(Buffer.from(marker)));
  // Canvas 被模拟为一张尺寸 2×3、不含原始 EXIF 的有效 JPEG。
  const freshJpeg = Buffer.from(orientedJpeg, 'base64');
  let painted = false;
  const closed = stubCanvas(t, {
    width: 2,
    height: 3,
    paint: () => {
      painted = true;
    },
    encode(mime) {
      assert.ok(painted);
      assert.equal(mime, 'image/jpeg');
      return `data:${mime};base64,${freshJpeg.toString('base64')}`;
    },
  });
  const file = new File([original], 'fixture.jpg', { type: 'image/jpeg' });
  const draft = await prepareCommentImage(file);
  assert.equal(draft.previewUrl, draft.dataUrl);
  assert.deepEqual([draft.width, draft.height, draft.ext], [2, 3, 'jpg']);
  const upload = Buffer.from(draft.dataUrl.split(',')[1], 'base64');
  assert.deepEqual(upload, freshJpeg);
  assert.ok(!upload.includes(Buffer.from('Exif\0\0')));
  assert.ok(!upload.includes(Buffer.from(marker)));
  assert.equal(closed(), 1);
});

test('PNG with a wrong or missing file type keeps transparency without metadata', async (t) => {
  const original = Buffer.from(taggedPng, 'base64');
  const text = original.indexOf(Buffer.from('tEXt')) - 4;
  assert.ok(text >= 8 && original.includes(Buffer.from(marker)));
  const after = text + 12 + original.readUInt32BE(text);
  const freshPng = Buffer.concat([original.subarray(0, text), original.subarray(after)]);
  const closed = stubCanvas(t, {
    width: 2,
    height: 1,
    expectedMime: 'image/png',
    encode(mime) {
      assert.equal(mime, 'image/png');
      return `data:${mime};base64,${freshPng.toString('base64')}`;
    },
  });
  for (const type of ['image/jpeg', '', 'application/octet-stream']) {
    const file = new File([original], 'fixture.jpg', { type });
    const draft = await prepareCommentImage(file);
    assert.equal(draft.previewUrl, draft.dataUrl);
    assert.equal(draft.ext, 'png');
    const upload = Buffer.from(draft.dataUrl.split(',')[1], 'base64');
    assert.deepEqual(upload, freshPng);
    assert.equal(upload[25], 6); // PNG RGBA 色彩类型。
    assert.ok(!upload.includes(Buffer.from(marker)));
  }
  assert.equal(closed(), 3);
});

test('transparent WebP prefers WebP and drops the source metadata', async (t) => {
  const original = Buffer.from(taggedWebp, 'base64');
  assert.ok(original.includes(Buffer.from(marker)));
  const closed = stubCanvas(t, {
    width: 2,
    height: 1,
    expectedMime: 'image/webp',
    encode(mime) {
      assert.equal(mime, 'image/webp');
      return `data:${mime};base64,${freshWebp}`;
    },
  });
  const draft = await prepareCommentImage(new File([original], 'fixture.jpg', { type: '' }));
  assert.equal(draft.previewUrl, draft.dataUrl);
  assert.equal(draft.ext, 'webp');
  const upload = Buffer.from(draft.dataUrl.split(',')[1], 'base64');
  assert.deepEqual(upload, Buffer.from(freshWebp, 'base64'));
  assert.ok(!upload.includes(Buffer.from(marker)));
  assert.equal(closed(), 1);
});

test('WebP falls back to transparent PNG if the requested encoder is unavailable', async (t) => {
  const formats = [];
  stubCanvas(t, {
    width: 2,
    height: 1,
    expectedMime: 'image/webp',
    encode(mime) {
      formats.push(mime);
      // Chromium can return PNG when a requested encoder is unavailable.
      return 'data:image/png;base64,AAAA';
    },
  });
  const file = new File([Buffer.from(taggedWebp, 'base64')], 'fixture.webp');
  const draft = await prepareCommentImage(file);
  assert.deepEqual(formats, ['image/webp', 'image/webp', 'image/webp', 'image/webp', 'image/png']);
  assert.equal(draft.ext, 'png');
});

test('rejects arbitrary bytes even when labeled as a supported type', async () => {
  await assert.rejects(
    prepareCommentImage(new File(['not an image'], 'fake.png', { type: 'image/png' })),
    /仅支持 JPG、PNG、WebP 图片/,
  );
});

test('oversized encoded PNG uses WebP and the decoded pixels stay within 2048', async (t) => {
  const formats = [];
  const closed = stubCanvas(t, {
    width: 4096,
    height: 2048,
    encode(mime) {
      formats.push(mime);
      return mime === 'image/png'
        ? `data:${mime};base64,${'A'.repeat(Math.ceil((COMMENT_IMAGE_MAX_BYTES + 1) / 3) * 4)}`
        : 'data:image/webp;base64,RklGRg==';
    },
  });
  const original = new File([Buffer.from(taggedPng, 'base64')], 'fixture.png', {
    type: 'image/png',
  });
  const draft = await prepareCommentImage(original);
  assert.deepEqual(formats, ['image/png', 'image/webp']);
  assert.deepEqual([draft.width, draft.height, draft.ext], [2048, 1024, 'webp']);
  assert.equal(closed(), 1);
});

test('encoding failure rejects instead of falling back to the source file', async (t) => {
  const closed = stubCanvas(t, { width: 2, height: 1, encode: () => 'data:,' });
  const original = new File([Buffer.from(taggedPng, 'base64')], 'fixture.png', {
    type: 'image/png',
  });
  await assert.rejects(prepareCommentImage(original), /图片处理失败/);
  assert.equal(closed(), 1);
});
