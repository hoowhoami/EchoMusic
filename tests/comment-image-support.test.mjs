import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync, transformSync } from 'esbuild';
import { fixture, flush, row } from './helpers/comment-component-fixture.mjs';

const require = createRequire(import.meta.url);
process.env.ECHO_KUGOU_API_DIR = fileURLToPath(new URL('../server', import.meta.url));

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

/* ---------------- 服务端：评论图片上传模块 ---------------- */

const createUploadProtocol = (responses) => {
  const calls = [];
  return {
    calls,
    APPID: '3116',
    CLIENTVER: '11440',
    UPLOAD_UA: 'test-ua',
    md5Hex: md5,
    textValue: (value) => (typeof value === 'string' ? value : value == null ? '' : String(value)),
    fail(kind, message, options = {}) {
      const error = new Error(message);
      error.name = 'CloudApiError';
      error.payload = { kind, message, ...options };
      throw error;
    },
    rawRequest: async (config) => {
      calls.push(config);
      const next = responses.shift();
      if (!next) throw new Error('unexpected upload request');
      return { status: 200, data: Buffer.from(JSON.stringify(next)) };
    },
    receiveResponse: (response) => response.data,
    decodeJsonBytes: (bytes) => JSON.parse(bytes.toString('utf8')),
    androidSignature: (params) => `sig-${md5(JSON.stringify(params))}`,
    randomTraceHash: () => 'trace',
  };
};

const loadUploadModule = (protocol) => {
  const module = { exports: {} };
  const source = readFileSync(
    new URL('../server-upstream-modules/comment_image_upload.js', import.meta.url),
    'utf8',
  );
  new Function('require', 'module', 'exports', source)(
    (name) => {
      assert.equal(name, './_cloudUploadProtocol');
      return protocol;
    },
    module,
    module.exports,
  );
  return module.exports;
};

const uploadParams = (extra = {}) => ({
  imgFile: `data:image/png;base64,${PNG_BASE64}`,
  cookie: {
    userid: '12345',
    token: 'fixture-token',
    dfid: 'fixture-dfid',
    KUGOU_API_MID: 'fixture-mid',
    uuid: 'fixture-uuid',
  },
  ...extra,
});

test('comment image upload requests cmtimg authorization then uploads bytes', async () => {
  const protocol = createUploadProtocol([
    { status: 1, error_code: 0, data: { authorization: 'AUTH' } },
    {
      status: 1,
      error_code: 0,
      data: { 'x-bss-bucket': 'cmtimg', 'x-bss-filename': 'abc.png' },
    },
  ]);
  const handler = loadUploadModule(protocol);
  const response = await handler(uploadParams(), null, {});
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    status: 1,
    err_code: 0,
    data: { url: 'https://cmtimgbssdl.kugou.com/abc.png', ext: 'png', mime: 'image/png' },
  });
  assert.equal(protocol.calls.length, 2);

  const auth = protocol.calls[0];
  assert.equal(auth.method, 'GET');
  assert.equal(auth.url, 'https://gateway.kugou.com/bsstrackercdngz/v1/upload/auth');
  assert.equal(auth.params.bucket, 'cmtimg');
  assert.equal(auth.params.loginType, '1');
  assert.equal(auth.params.extranet, '1');
  assert.equal(auth.params.buVerifyCode, md5('3116cmtimg7915f8a960727876'));
  assert.equal(auth.params.userid, '12345');
  assert.equal(auth.params.token, 'fixture-token');
  assert.equal(auth.params.appid, '3116');
  assert.equal(auth.params.clientver, '11440');
  assert.match(auth.params.signature, /^sig-/);

  const upload = protocol.calls[1];
  assert.equal(upload.method, 'POST');
  assert.equal(upload.url, 'https://bssul.service.kugou.com/v3/upload');
  assert.equal(upload.headers.Authorization, 'AUTH');
  assert.equal(upload.headers['Content-Type'], 'image/*');
  assert.equal(upload.data.toString('base64'), PNG_BASE64);
  assert.equal(upload.params.bucket, 'cmtimg');
  assert.equal(upload.params.authorization, 'AUTH');
  assert.equal(upload.params.extendname, 'png');
  assert.equal(upload.params.use_ext, '1');
  assert.equal(upload.params.body_empty, '1');
  assert.match(upload.params.signature, /^sig-/);
});

test('comment image upload rejects missing login, invalid images and business failures', async () => {
  const noLogin = loadUploadModule(createUploadProtocol([]));
  const missing = await noLogin({ imgFile: `data:image/png;base64,${PNG_BASE64}` }, null, {});
  assert.equal(missing.status, 502);
  assert.equal(missing.body.status, 0);
  assert.match(missing.body.msg, /登录/);

  const invalid = loadUploadModule(createUploadProtocol([]));
  const notImage = await invalid(
    uploadParams({
      imgFile: `data:image/png;base64,${Buffer.from('hello world!!').toString('base64')}`,
    }),
    null,
    {},
  );
  assert.equal(notImage.status, 502);
  assert.equal(notImage.body.status, 0);
  assert.match(notImage.body.msg, /JPG/);

  const failed = loadUploadModule(
    createUploadProtocol([
      { status: 1, error_code: 0, data: { authorization: 'AUTH' } },
      { status: 0, error_code: 123, msg: '图片内容不合规' },
    ]),
  );
  const rejected = await failed(uploadParams(), null, {});
  assert.equal(rejected.status, 502);
  assert.equal(rejected.body.status, 0);
  assert.equal(rejected.body.err_code, 123);
  assert.equal(rejected.body.msg, '图片内容不合规');
});

/* ---------------- 服务端：覆盖的评论发送模块 ---------------- */

test('comment send overrides allow image-only comments and sanitize images', async () => {
  for (const [file, identity, code] of [
    [
      'comment_music_send.js',
      { mixsongid: '42', special_id: 'sp', name: 'song' },
      'fc4be23b4e972707f36b8a828a93ba8a',
    ],
    [
      'comment_album_send.js',
      { id: 'album', name: 'album-name' },
      '94f1792ced1df89aa68a7939eaf2efca',
    ],
    [
      'comment_playlist_send.js',
      { id: 'playlist', name: 'playlist-name' },
      'ca53b96fe5a1d9c22d71c8f522ef7c4f',
    ],
  ]) {
    const handler = require(`../server-upstream-modules/${file}`);
    const calls = [];
    const result = await handler(
      {
        content: '',
        ...identity,
        cookie: { userid: '123', token: 'token' },
        images: [
          {
            url: 'https://cmtimgbssdl.kugou.com/a.jpg',
            width: '120',
            height: 90,
            mark: 2,
            localPath: '/tmp/local.jpg',
          },
          { url: 'javascript:alert(1)' },
          { url: '' },
        ],
      },
      async (config) => {
        calls.push(config);
        return { status: 200, body: { status: 1, err_code: 0 } };
      },
    );
    assert.equal(result.body.status, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.r, 'commentsv3/add');
    assert.equal(calls[0].params.code, code);
    const payload = JSON.parse(calls[0].data);
    assert.equal(payload.data.content, '');
    assert.deepEqual(payload.data.images, [
      {
        url: 'https://cmtimgbssdl.kugou.com/a.jpg',
        width: 120,
        height: 90,
        mark: 1,
        scalable: true,
      },
    ]);

    const blank = await handler(
      { content: '   ', ...identity, cookie: { userid: '123', token: 'token' }, images: [] },
      () => assert.fail('blank comment must not reach network'),
    );
    assert.equal(blank.status, 400);
  }
});

/* ---------------- 渲染层：评论 API 与映射 ---------------- */

const apiSource = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/renderer/api/comment.ts', import.meta.url))],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  external: ['@/utils/request'],
}).outputFiles[0].text;

function createCommentApi(mock) {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', apiSource)(() => mock, module, module.exports);
  return module.exports;
}

test('sendComment submits images and uploadCommentImage returns uploaded url', async () => {
  const calls = [];
  const api = createCommentApi({
    post: async (url, body) => {
      calls.push([url, body]);
      if (url === '/comment/image/upload') {
        return { status: 1, err_code: 0, data: { url: 'https://cmtimgbssdl.kugou.com/up.jpg' } };
      }
      return { status: 1, err_code: 0 };
    },
  });
  const url = await api.uploadCommentImage({
    imgFile: `data:image/png;base64,${PNG_BASE64}`,
    width: 10,
    height: 20,
  });
  assert.equal(url, 'https://cmtimgbssdl.kugou.com/up.jpg');
  assert.equal(calls[0][0], '/comment/image/upload');
  assert.equal(calls[0][1].imgFile, `data:image/png;base64,${PNG_BASE64}`);

  await api.sendComment({ type: 'music', id: '42' }, '', [
    { url: 'https://cmtimgbssdl.kugou.com/a.jpg', width: 10, height: 20, mark: 5 },
  ]);
  assert.equal(calls[1][0], '/comment/music/send');
  assert.equal(calls[1][1].content, '');
  assert.equal(calls[1][1].mixsongid, '42');
  assert.deepEqual(calls[1][1].images, [
    {
      url: 'https://cmtimgbssdl.kugou.com/a.jpg',
      width: 10,
      height: 20,
      mark: 1,
      scalable: true,
    },
  ]);

  const before = calls.length;
  await assert.rejects(api.sendComment({ type: 'music', id: '42' }, '   '), /不能同时为空/);
  assert.equal(calls.length, before);

  const failed = createCommentApi({
    post: async () => ({ status: 0, msg: '请先登录后再上传图片' }),
  });
  await assert.rejects(
    failed.uploadCommentImage({ imgFile: `data:image/png;base64,${PNG_BASE64}` }),
    /请先登录/,
  );
});

test('mapCommentItem parses comment images and filters invalid entries', () => {
  const mapperSource = buildSync({
    entryPoints: [
      fileURLToPath(new URL('../src/renderer/utils/mappers/playlist.ts', import.meta.url)),
    ],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
  }).outputFiles[0].text;
  const module = { exports: {} };
  new Function('module', 'exports', mapperSource)(module, module.exports);
  const comment = module.exports.mapCommentItem({
    comment_id: 9,
    content: '',
    images: [
      {
        url: 'http://webimg.bssdl.kugou.com/abc.jpg',
        width: '1280',
        height: '1706',
        label: '查看图片',
        mark: '1',
      },
      { url: '' },
      { url: 'ftp://invalid' },
      'not-an-object',
    ],
  });
  assert.deepEqual(comment.images, [
    {
      url: 'http://webimg.bssdl.kugou.com/abc.jpg',
      width: 1280,
      height: 1706,
      label: '查看图片',
      mark: 1,
    },
  ]);
  assert.equal(module.exports.mapCommentItem({ comment_id: 10, images: [] }).images, undefined);
});

/* ---------------- 渲染层：评论提交生命周期 ---------------- */

test('CommentComposer uploads selected images before sending and clears them on success', async (t) => {
  const f = fixture(t, 'CommentComposer', { resource: { type: 'music', id: 'A', name: 'song' } });
  const draft = {
    id: 'img-1',
    previewUrl: `data:image/png;base64,${PNG_BASE64}`,
    dataUrl: `data:image/png;base64,${PNG_BASE64}`,
    width: 100,
    height: 80,
    ext: 'png',
    mime: 'image/png',
  };
  f.view.images.value.push(draft);
  await f.view.submit();
  assert.deepEqual(f.calls, [
    ['upload', { imgFile: draft.dataUrl, width: 100, height: 80 }],
    [
      'send',
      { type: 'music', id: 'A', name: 'song' },
      '',
      [
        {
          url: 'https://cmtimgbssdl.kugou.com/uploaded.jpg',
          width: 100,
          height: 80,
          mark: 1,
          scalable: true,
        },
      ],
    ],
  ]);
  assert.equal(f.view.images.value.length, 0);
  assert.equal(f.view.content.value, '');
  assert.equal(f.notices.length, 1);
  assert.equal(f.emitted.length, 1);
});

test('image copy falls back to renderer fetch when the main bridge rejects', async (t) => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalBitmap = globalThis.createImageBitmap;
  const notices = [];
  let copiedDataUrl = '';
  const toast = {
    actionSucceeded: (message) => notices.push(['ok', message]),
    actionFailed: (message) => notices.push(['fail', message]),
    success: (message) => notices.push(['success', message]),
  };
  const module = { exports: {} };
  const code = transformSync(
    readFileSync(
      new URL('../src/renderer/composables/useCommentImageMenu.ts', import.meta.url),
      'utf8',
    ),
    { loader: 'ts', format: 'cjs' },
  ).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      if (name === 'vue') return require('vue');
      if (name === '@/stores/toast') return { useToastStore: () => toast };
      throw new Error(`unexpected dependency: ${name}`);
    },
    module,
    module.exports,
  );
  globalThis.window = {
    electron: {
      share: {
        copyImageUrlToClipboard: async () => false,
        copyImageToClipboard: async (dataUrl) => {
          copiedDataUrl = dataUrl;
          return true;
        },
      },
    },
  };
  globalThis.fetch = async () => ({
    ok: true,
    blob: async () => ({ size: 4, type: 'image/jpeg' }),
  });
  globalThis.createImageBitmap = async () => ({
    width: 10,
    height: 20,
    close() {},
  });
  globalThis.document = {
    createElement: () => ({
      getContext: () => ({ drawImage() {} }),
      toDataURL: () => 'data:image/png;base64,AAAA',
    }),
  };
  t.after(() => {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
    globalThis.createImageBitmap = originalBitmap;
  });

  const menu = module.exports.useCommentImageMenu(() => ({
    url: 'https://cmtimgbssdl.cloud.kugou.com/a.jpg',
  }));
  await menu.copyImage();
  assert.equal(copiedDataUrl, 'data:image/png;base64,AAAA');
  assert.deepEqual(notices, [['ok', '复制图片']]);
});

test('comment text menu copies selection only or offers mixed text and image when nothing selected', async (t) => {
  const f = fixture(t, 'CommentList', {
    comments: [row(1)],
    resourceId: 'A',
    fallbackMixSongId: 'mix-A',
  });
  const comment = {
    ...row(1),
    content: '完整评论文字',
    images: [{ url: 'https://cmtimgbssdl.kugou.com/a.jpg' }],
  };
  const element = { contains: () => true };
  const event = { preventDefault() {}, clientX: 12, clientY: 24, currentTarget: element };

  globalThis.window.getSelection = () => ({ isCollapsed: true, rangeCount: 0 });
  f.view.openTextMenu(event, comment);
  assert.equal(f.view.textMenuOpen.value, true);
  assert.equal(f.view.textMenuText.value, '完整评论文字');
  assert.equal(f.view.textMenuImage.value?.url, 'https://cmtimgbssdl.kugou.com/a.jpg');
  await f.view.copyTextAndImageFromMenu();
  assert.deepEqual(f.notices.at(-1), ['actionSucceeded', '复制文字和图片']);

  globalThis.window.getSelection = () => ({
    isCollapsed: false,
    rangeCount: 1,
    toString: () => ' 完整评论 ',
    getRangeAt: () => ({ commonAncestorContainer: {} }),
  });
  f.view.openTextMenu(event, comment);
  assert.equal(f.view.textMenuText.value, '完整评论');
  assert.equal(f.view.textMenuImage.value, null);
  assert.equal(f.view.textMenuOpen.value, true);

  let copiedText = '';
  globalThis.window.electron = {
    share: {
      copy: async (text) => {
        copiedText = text;
        return true;
      },
    },
  };
  await f.view.copyTextFromMenu();
  assert.equal(copiedText, '完整评论');
  assert.deepEqual(f.notices.at(-1), ['actionSucceeded', '复制文字']);
});

test('CommentList template wires image grid and preview dialog', () => {
  const { parse } = require('@vue/compiler-sfc');
  const descriptor = parse(
    readFileSync(
      new URL('../src/renderer/components/music/CommentList.vue', import.meta.url),
      'utf8',
    ),
  ).descriptor;
  const template = descriptor.template.content;
  assert.match(template, /<CommentImageGrid[\s\S]*?@preview="\(index\) => openImagePreview/);
  assert.match(template, /<CommentImagePreview[\s\S]*?v-model:open="imagePreviewOpen"/);
  assert.match(template, /@contextmenu="openTextMenu\(\$event, comment\)"/);
  assert.match(template, /@contextmenu="openTextMenu\(\$event, reply\)"/);
  assert.match(template, /复制文字/);
  assert.match(template, /复制文字和图片/);
  assert.match(template, /v-if="textMenuImage && textMenuText"/);
  const grid = parse(
    readFileSync(
      new URL('../src/renderer/components/music/CommentImageGrid.vue', import.meta.url),
      'utf8',
    ),
  ).descriptor;
  assert.match(grid.template.content, /<img[\s\S]*?:src="image\.url"/);
  assert.match(grid.template.content, /@contextmenu="openContextMenu\(\$event, index\)"/);
  assert.match(grid.template.content, /复制图片/);
  assert.match(grid.template.content, /复制图片地址/);
  const preview = parse(
    readFileSync(
      new URL('../src/renderer/components/music/CommentImagePreview.vue', import.meta.url),
      'utf8',
    ),
  ).descriptor;
  assert.match(preview.template.content, /@contextmenu="openMenu"/);
  assert.match(preview.template.content, /@keydown="handleImageKeydown"/);
  assert.match(preview.template.content, /tabindex="0"/);
  assert.match(preview.template.content, /复制图片/);
});

test('CommentComposer keeps images and draft when image upload fails', async (t) => {
  const f = fixture(t, 'CommentComposer', { resource: { type: 'music', id: 'A' } });
  const draft = {
    id: 'img-2',
    previewUrl: `data:image/png;base64,${PNG_BASE64}`,
    dataUrl: `data:image/png;base64,${PNG_BASE64}`,
    width: 100,
    height: 80,
    ext: 'png',
    mime: 'image/png',
  };
  f.view.images.value.push(draft);
  f.view.content.value = '带图评论';
  f.api.uploadCommentImage = async () => {
    throw new Error('上传失败，请重试');
  };
  await f.view.submit();
  await flush();
  assert.equal(f.view.images.value.length, 1);
  assert.equal(f.view.content.value, '带图评论');
  assert.deepEqual(f.notices, [['show', '上传失败，请重试', 'danger']]);
  assert.equal(f.emitted.length, 0);

  // 重试成功时复用已取消的 upload 桩并清空草稿
  f.api.uploadCommentImage = async () => 'https://cmtimgbssdl.kugou.com/uploaded.jpg';
  await f.view.submit();
  assert.equal(f.view.images.value.length, 0);
  assert.equal(f.view.content.value, '');
  assert.equal(f.notices.length, 2);
});
