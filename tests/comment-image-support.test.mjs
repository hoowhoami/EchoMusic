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

const createUploadModule = (responses) => {
  const calls = [];
  const axios = async (config) => {
    calls.push(config);
    const next = responses.shift();
    if (!next) throw new Error('unexpected upload request');
    return { status: 200, data: Buffer.from(JSON.stringify(next)) };
  };
  const util = {
    appid: '3116',
    clientver: '11440',
    cryptoMd5: md5,
    signatureAndroidParams: (params) => `sig-${md5(JSON.stringify(params))}`,
    resolveProxy: () => null,
  };
  const module = { exports: {} };
  const source = readFileSync(
    new URL('../server/module/comment_image_upload.js', import.meta.url),
    'utf8',
  );
  new Function('require', 'module', 'exports', source)(
    (name) => {
      if (name === 'axios') return axios;
      if (name === '../util') return util;
      throw new Error(`unexpected dependency: ${name}`);
    },
    module,
    module.exports,
  );
  return { handler: module.exports, calls };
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
  const { handler, calls } = createUploadModule([
    { status: 1, error_code: 0, data: { authorization: 'AUTH' } },
    {
      status: 1,
      error_code: 0,
      data: { 'x-bss-bucket': 'cmtimg', 'x-bss-filename': 'abc.png' },
    },
  ]);
  const response = await handler(uploadParams());
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    status: 1,
    err_code: 0,
    data: { url: 'https://cmtimgbssdl.kugou.com/abc.png', ext: 'png', mime: 'image/png' },
  });
  assert.equal(calls.length, 2);

  const auth = calls[0];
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

  const upload = calls[1];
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
  const noLogin = createUploadModule([]);
  await assert.rejects(
    noLogin.handler({ imgFile: `data:image/png;base64,${PNG_BASE64}` }),
    (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.body.status, 0);
      assert.match(error.body.msg, /登录/);
      return true;
    },
  );

  const invalid = createUploadModule([]);
  await assert.rejects(
    invalid.handler(
      uploadParams({
        imgFile: `data:image/png;base64,${Buffer.from('hello world!!').toString('base64')}`,
      }),
    ),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.body.status, 0);
      assert.match(error.body.msg, /JPG/);
      return true;
    },
  );

  const failed = createUploadModule([
    { status: 1, error_code: 0, data: { authorization: 'AUTH' } },
    { status: 0, error_code: 123, msg: '图片内容不合规' },
  ]);
  await assert.rejects(failed.handler(uploadParams()), (error) => {
    assert.equal(error.status, 502);
    assert.equal(error.body.status, 0);
    assert.equal(error.body.error_code, 123);
    assert.equal(error.body.msg, '图片内容不合规');
    return true;
  });
});

/* ---------------- 服务端：评论发送模块 ---------------- */

test('comment send modules allow image-only comments and sanitize images', async () => {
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
    const handler = require(`../server/module/${file}`);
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
  assert.match(preview.template.content, /@wheel\.prevent="handleWheel"/);
  assert.match(preview.template.content, /@dblclick="resetZoom"/);
  assert.match(preview.template.content, /:style="imageStyle"/);
  // 平移边界依赖图片实际渲染尺寸，放大时显示倍率角标
  assert.match(preview.template.content, /<img[\s\S]*?ref="imageRef"/);
  assert.match(preview.template.content, /class="comment-image-scale"/);
});

test('CommentImagePreview supports wheel zoom, pan and reset on switch', async (t) => {
  const images = [
    { url: 'https://cmtimgbssdl.kugou.com/a.jpg', label: '图1' },
    { url: 'https://cmtimgbssdl.kugou.com/b.jpg', label: '图2' },
  ];
  const f = fixture(t, 'CommentImagePreview', { open: true, images, startIndex: 0 });
  f.view.stageRef.value = {
    clientWidth: 800,
    clientHeight: 600,
    focus() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  };
  f.view.imageRef.value = { offsetWidth: 1000, offsetHeight: 800 };
  assert.equal(f.view.zoomScale.value, 1);

  // 以鼠标位置为锚点放大：指针相对舞台中心 (100, 0)
  f.view.handleWheel({ deltaY: -100, clientX: 500, clientY: 300 });
  assert.ok(Math.abs(f.view.zoomScale.value - 1.2) < 1e-6);
  assert.ok(Math.abs(f.view.offsetX.value - -20) < 1e-6);
  assert.ok(Math.abs(f.view.offsetY.value - 0) < 1e-6);

  // 缩小回到 1 倍时位移归零
  f.view.handleWheel({ deltaY: 100, clientX: 500, clientY: 300 });
  assert.equal(f.view.zoomScale.value, 1);
  assert.equal(f.view.offsetX.value, 0);
  assert.equal(f.view.offsetY.value, 0);

  // 最小/最大倍率限制（档数取整，约 0.48 倍到 6.19 倍）
  for (let i = 0; i < 30; i++) f.view.handleWheel({ deltaY: 100, clientX: 400, clientY: 300 });
  assert.equal(f.view.zoomScale.value, Number(Math.pow(1.2, -4).toFixed(4)));
  for (let i = 0; i < 40; i++) f.view.handleWheel({ deltaY: -100, clientX: 400, clientY: 300 });
  assert.equal(f.view.zoomScale.value, Number(Math.pow(1.2, 10).toFixed(4)));

  // 双击/手动还原
  f.view.resetZoom();
  assert.equal(f.view.zoomScale.value, 1);

  // 放大后左键拖拽平移，松开后停止拖拽
  f.view.handleWheel({ deltaY: -100, clientX: 400, clientY: 300 });
  f.view.handlePointerDown({ button: 0, clientX: 100, clientY: 100, preventDefault() {} });
  assert.equal(f.view.isDragging.value, true);
  f.windowMock.dispatch('pointermove', { clientX: 150, clientY: 130 });
  assert.equal(f.view.offsetX.value, 50);
  assert.equal(f.view.offsetY.value, 30);
  f.windowMock.dispatch('pointerup', {});
  assert.equal(f.view.isDragging.value, false);

  // 1 倍（缩小态）不进入拖拽
  f.view.resetZoom();
  f.view.handleWheel({ deltaY: 100, clientX: 400, clientY: 300 });
  f.view.handlePointerDown({ button: 0, clientX: 100, clientY: 100, preventDefault() {} });
  assert.equal(f.view.isDragging.value, false);

  // 切换图片自动重置缩放与位移
  f.view.handleWheel({ deltaY: -100, clientX: 500, clientY: 300 });
  f.view.go(1);
  await flush();
  assert.equal(f.view.currentIndex.value, 1);
  assert.equal(f.view.zoomScale.value, 1);
  assert.equal(f.view.offsetX.value, 0);

  // 重新打开弹窗同样重置缩放
  f.view.handleWheel({ deltaY: -100, clientX: 400, clientY: 300 });
  f.props.open = false;
  await flush();
  f.props.open = true;
  await flush();
  assert.equal(f.view.zoomScale.value, 1);
});

test('CommentImagePreview pans within the image bounds, scales by wheel delta and returns exactly to 100%', async (t) => {
  const images = [{ url: 'https://cmtimgbssdl.kugou.com/tall.jpg', label: '竖图' }];
  const f = fixture(t, 'CommentImagePreview', { open: true, images, startIndex: 0 });
  f.view.stageRef.value = {
    clientWidth: 800,
    clientHeight: 600,
    focus() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  };
  // 竖图：295px 宽、撑满舞台高度
  f.view.imageRef.value = { offsetWidth: 295, offsetHeight: 600 };
  const wheel = (deltaY, extra = {}) =>
    f.view.handleWheel({ deltaY, clientX: 400, clientY: 300, ...extra });
  const pointer = (clientX, clientY) => ({ clientX, clientY, button: 0, preventDefault() {} });
  const drag = (clientX, clientY) => f.windowMock.dispatch('pointermove', { clientX, clientY });

  // 横向滚动（触控板横滑、Shift+滚轮）deltaY 为 0，不缩放
  wheel(0, { deltaX: 40 });
  assert.equal(f.view.zoomScale.value, 1);

  // 触控板细碎滚动按滚动量累计：10 次 -10 相当于鼠标一格，不再每条事件放大一整档
  for (let i = 0; i < 10; i++) wheel(-10);
  assert.ok(Math.abs(f.view.zoomScale.value - 1.2) < 1e-3);
  // 单条小幅滚动只缩小相应比例，不再直接退回上一整档
  wheel(10);
  assert.ok(f.view.zoomScale.value > 1.15 && f.view.zoomScale.value < 1.2);

  // 放大到 1.73 倍（三格）：竖图仍窄于舞台，不能横向拖动，但可以纵向平移
  f.view.resetZoom();
  wheel(-100);
  wheel(-100);
  wheel(-100);
  assert.ok(Math.abs(f.view.zoomScale.value - 1.728) < 1e-3);
  f.view.handlePointerDown(pointer(400, 300));
  drag(-5000, 300);
  assert.equal(f.view.offsetX.value, 0);
  drag(400, 5000);
  const verticalLimit = (600 * 1.728 - 600) / 2;
  assert.ok(Math.abs(f.view.offsetY.value - verticalLimit) < 1e-6);
  drag(400, -5000);
  assert.ok(Math.abs(f.view.offsetY.value + verticalLimit) < 1e-6);
  f.windowMock.dispatch('pointerup', {});

  // 宽图放大后横向可平移、纵向不可
  f.view.resetZoom();
  f.view.imageRef.value = { offsetWidth: 800, offsetHeight: 200 };
  wheel(-100);
  wheel(-100);
  assert.ok(Math.abs(f.view.zoomScale.value - 1.44) < 1e-3);
  f.view.handlePointerDown(pointer(400, 300));
  drag(5000, 300);
  assert.equal(f.view.offsetX.value, (800 * 1.44 - 800) / 2);
  drag(400, 5000);
  assert.equal(f.view.offsetY.value, 0);
  f.windowMock.dispatch('pointerup', {});

  // 放到最大再逐格缩回：档数对称，精确回到 100%，而不是停在 0.969 倍
  f.view.imageRef.value = { offsetWidth: 1000, offsetHeight: 800 };
  for (let i = 0; i < 40; i++) wheel(-100);
  assert.equal(f.view.zoomScale.value, Number(Math.pow(1.2, 10).toFixed(4)));
  for (let i = 0; i < 10; i++) wheel(100);
  assert.equal(f.view.zoomScale.value, 1);
  assert.equal(f.view.offsetX.value, 0);
  assert.equal(f.view.offsetY.value, 0);
});

test('CommentImagePreview zooms from the keyboard and reset ends an active drag', async (t) => {
  const f = fixture(t, 'CommentImagePreview', {
    open: true,
    images: [{ url: 'https://cmtimgbssdl.kugou.com/a.jpg' }],
  });
  f.view.stageRef.value = {
    clientWidth: 800,
    clientHeight: 600,
    focus() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  };
  f.view.imageRef.value = { offsetWidth: 1000, offsetHeight: 800 };
  const key = (keyName, extra = {}) =>
    f.windowMock.dispatch('keydown', { key: keyName, preventDefault() {}, ...extra });
  const near = (scale) => Math.abs(f.view.zoomScale.value - scale) < 1e-6;

  key('+');
  assert.ok(near(1.2));
  key('=');
  assert.ok(near(1.44));
  key('-');
  assert.ok(near(1.2));
  // Ctrl/Cmd 组合键不触发缩放
  key('+', { ctrlKey: true });
  assert.ok(near(1.2));
  key('0');
  assert.equal(f.view.zoomScale.value, 1);

  // 拖拽中双击或按 0 还原：立即结束拖拽，后续移动不再改变位移
  key('+');
  f.view.handlePointerDown({ button: 0, clientX: 100, clientY: 100, preventDefault() {} });
  f.windowMock.dispatch('pointermove', { clientX: 300, clientY: 200 });
  assert.equal(f.view.offsetX.value, 200);
  f.view.resetZoom();
  assert.equal(f.view.isDragging.value, false);
  assert.equal(f.view.offsetX.value, 0);
  f.windowMock.dispatch('pointermove', { clientX: 400, clientY: 300 });
  assert.equal(f.view.offsetX.value, 0);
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
