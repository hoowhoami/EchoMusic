import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const nodeRequire = createRequire(import.meta.url);
const realServerCrypto = nodeRequire('../server/util/crypto.js');

function loadModule(file, deps) {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'js',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in deps, `unexpected dependency: ${name}`);
      return deps[name];
    },
    module,
    module.exports,
  );
  return module.exports;
}

const jsonResponse = (body, { status = 200, headers = {} } = {}) => ({
  status,
  headers,
  data: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
});

function protocolFixture() {
  let respond = async () => jsonResponse({ status: 1, error_code: 0, data: {} });
  const calls = [];
  const fakeAxios = (config) => {
    calls.push(config);
    return Promise.resolve().then(() => respond(config));
  };
  fakeAxios.isCancel = (error) =>
    Boolean(error && (error.name === 'CanceledError' || error.code === 'ERR_CANCELED'));
  const protocol = loadModule('../server-upstream-modules/_cloudUploadProtocol.js', {
    'node:crypto': nodeRequire('crypto'),
    'node:path': nodeRequire('path'),
    'node:module': {
      createRequire: () => (name) => {
        if (name === 'axios') return fakeAxios;
        if (name.endsWith(`${nodeRequire('path').sep}util${nodeRequire('path').sep}runtime`)) {
          return { resolveProxy: () => null };
        }
        if (name.endsWith(`${nodeRequire('path').sep}util${nodeRequire('path').sep}crypto`)) {
          return realServerCrypto;
        }
        throw new Error(`unexpected upstream require: ${name}`);
      },
    },
  });
  const upload = loadModule('../server-upstream-modules/user_cloud_upload.js', {
    './_cloudUploadProtocol': protocol,
  });
  const match = loadModule('../server-upstream-modules/user_cloud_match.js', {
    './_cloudUploadProtocol': protocol,
  });
  const search = loadModule('../server-upstream-modules/user_cloud_search.js', {
    './_cloudUploadProtocol': protocol,
  });
  const params = (extra = {}) => ({
    cookie: {
      userid: '123',
      token: 'fixture-token',
      t1: 'fixture-t1',
      dfid: 'fixture-dfid',
      KUGOU_API_MID: 'fixture-mid',
      KUGOU_API_GUID: 'fixture-guid',
    },
    ...extra,
  });
  return {
    protocol,
    upload,
    match,
    search,
    params,
    calls,
    setRespond: (fn) => {
      respond = fn;
    },
  };
}

const HASH = '0123456789abcdef0123456789abcdef';

test('protocol primitives match Next vectors and envelope roundtrip', () => {
  const f = protocolFixture();
  const { protocol } = f;
  assert.equal(protocol.keyedTime(1700000000), 'bad0ee207bf429bd91402b77fc8f7a5b');
  const expectedSig = crypto
    .createHash('md5')
    .update(`${protocol.LITE_SALT}a=1b=2${protocol.LITE_SALT}`)
    .digest('hex');
  assert.equal(protocol.androidSignature({ b: '2', a: '1' }, null), expectedSig);
  const expectedBody = crypto
    .createHash('md5')
    .update(`${protocol.LITE_SALT}a=1b=2xyz${protocol.LITE_SALT}`)
    .digest('hex');
  assert.equal(protocol.androidSignature({ b: '2', a: '1' }, Buffer.from('xyz')), expectedBody);

  const envelope = protocol.createPlaylistEnvelope(
    { data: [{ name: 'x' }], list_ver: 0 },
    123,
    'fixture-token',
  );
  assert.equal(envelope.portrait.length, 256);
  assert.match(envelope.portrait, /^[0-9A-F]+$/);
  assert.notEqual(envelope.body.toString('utf8').includes('"name"'), true);
  assert.deepEqual(JSON.parse(envelope.decrypt(envelope.body).toString('utf8')), {
    data: [{ name: 'x' }],
    list_ver: 0,
  });
  assert.throws(
    () => envelope.decrypt(Buffer.from('not encrypted')),
    (error) => error.payload?.kind === 'decode',
  );
  assert.equal(protocol.textValue(123), '123');
  assert.equal(protocol.textValue(true), '');
  assert.equal(protocol.unsignedValue(' 42 '), 42);
  assert.equal(protocol.unsignedValue(-1), null);
  assert.deepEqual(protocol.listValue(null), []);
  assert.deepEqual(protocol.listValue({}), []);
  assert.equal(protocol.listValue('x'), null);
  assert.ok(protocol.authenticationExpiration({ error_code: '20018' }));
  assert.ok(protocol.authenticationExpiration({ msg: '用户登录已过期，请重新登录' }));
  assert.equal(protocol.authenticationExpiration({ error_code: 20010 }), null);
});

test('upload auth stage builds Next BSS request and converts response fields', async () => {
  const f = protocolFixture();
  f.setRespond(() =>
    jsonResponse({
      status: 1,
      error_code: 0,
      data: {
        authorization: 'AUTH',
        upload_id: 123,
        external_host: 'bss.example',
        'x-bss-hash': 'H',
        'x-bss-filename': 'FILE',
        partnumber: '2',
        total_length: 1048576,
      },
    }),
  );
  const result = await f.upload(f.params({ stage: 'auth', hash: HASH.toUpperCase() }), null, {});
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    authorization: 'AUTH',
    upload_id: '123',
    external_host: 'bss.example',
    'x-bss-hash': 'H',
    'x-bss-filename': 'FILE',
    partnumber: 2,
    total_length: 1048576,
  });
  assert.equal(f.calls.length, 1);
  const config = f.calls[0];
  assert.equal(config.method, 'GET');
  assert.equal(config.url, 'https://gateway.kugou.com/bsstrackercdngz/v1/upload/auth');
  assert.equal(config.responseType, 'arraybuffer');
  assert.equal(config.maxRedirects, 0);
  assert.equal(typeof config.validateStatus, 'function');
  const params = config.params;
  assert.equal(params.bucket, 'musicclound');
  assert.equal(params.filename, HASH);
  assert.equal(params.version, '11440');
  assert.equal(params.userid, '123');
  assert.equal(params.token, 'fixture-token');
  assert.equal(params.dfid, 'fixture-dfid');
  assert.equal(params.mid, 'fixture-mid');
  assert.equal(params.uuid, 'fixture-guid');
  assert.equal(params.appid, '3116');
  assert.equal(params.clientver, '11440');
  assert.equal(params.method, 'POST');
  assert.equal(params.loginType, '1');
  assert.equal(params.extranet, '1');
  assert.equal(
    params.buVerifyCode,
    crypto.createHash('md5').update('3116musicclound8ae10344e9738dcb').digest('hex'),
  );
  const { signature, ...unsigned } = params;
  assert.equal(signature, f.protocol.androidSignature(unsigned, null));
  assert.equal(config.headers['User-Agent'], 'Android15-1070-11440-201-0-wifi');
  assert.equal(config.headers['KG-RC'], '1');
  assert.equal(config.headers['KG-Rec'], '1');
  assert.match(config.headers['KG-THash'], /^[0-9a-f]{7}$/);
});

test('upload validation and stage request shapes mirror Next', async () => {
  const f = protocolFixture();
  // 未登录
  const anonymous = await f.upload({ cookie: {}, stage: 'auth', hash: HASH }, null, {});
  assert.equal(anonymous.status, 502);
  assert.equal(anonymous.body.kind, 'authentication');
  assert.equal(anonymous.body.message, '请先登录');
  assert.equal(f.calls.length, 0);

  // 非法 hash
  const badHash = await f.upload(f.params({ stage: 'auth', hash: 'xyz' }), null, {});
  assert.deepEqual(badHash.body, { kind: 'input', code: null, message: '无效的音频指纹' });

  // initiate 校验
  const badExt = await f.upload(
    f.params({ stage: 'initiate', hash: HASH, ext: 'mp.3', authorization: 'A' }),
    null,
    {},
  );
  assert.equal(badExt.body.message, '上传格式或授权无效');
  f.setRespond(() =>
    jsonResponse({
      status: 1,
      error_code: 0,
      data: { upload_id: 'up', external_host: 'bss.kugou.com' },
    }),
  );
  const initiate = await f.upload(
    f.params({ stage: 'initiate', hash: HASH, ext: 'mp3', authorization: 'AUTH' }),
    null,
    {},
  );
  assert.equal(initiate.status, 200);
  const initConfig = f.calls[f.calls.length - 1];
  assert.equal(initConfig.method, 'POST');
  assert.equal(initConfig.url, 'https://bssulbig.kugou.com/v2/multipart/initiate/music');
  assert.equal(initConfig.params.ssl, '1');
  assert.equal(initConfig.params.extendname, 'mp3');
  assert.equal(initConfig.params.authorization, 'AUTH');
  assert.equal(initConfig.headers.Authorization, 'AUTH');
  assert.equal(initConfig.headers['Content-Length'], '0');

  // part 校验：编码 / 大小 / 序号 / 会话 / 主机
  const partBase = f.params({
    stage: 'part',
    hash: HASH,
    transfer_host: 'https://bss.kugou.com/',
    transfer_authorization: 'AUTH',
    transfer_upload_id: 'UP',
    part: 1,
    data: Buffer.from('abc').toString('base64'),
  });
  const badEncoding = await f.upload({ ...partBase, data: '!!!' }, null, {});
  assert.equal(badEncoding.body.message, '无效的上传分片编码');
  const emptyPart = await f.upload({ ...partBase, data: '' }, null, {});
  assert.equal(emptyPart.body.message, '无效的上传分片大小');
  const tooBig = await f.upload({ ...partBase, data: 'A'.repeat(1398104 + 4) }, null, {});
  assert.equal(tooBig.body.message, '无效的上传分片');
  const badIndex = await f.upload({ ...partBase, part: 101 }, null, {});
  assert.equal(badIndex.body.message, '无效的上传分片');
  const badSession = await f.upload({ ...partBase, transfer_upload_id: '' }, null, {});
  assert.deepEqual(badSession.body, { kind: 'input', code: null, message: '上传会话不完整' });
  for (const badHost of [
    'https://evil.example',
    'https://kugou.com.attacker.invalid',
    'https://evil.kugou.com',
    'https://gateway.kugou.com',
    'ftp://bss.kugou.com',
    'https://user:password@x.kugou.com',
    'https://bss.kugou.com/?token=x',
    'https://bss.kugou.com/extra',
  ]) {
    const badHostResult = await f.upload({ ...partBase, transfer_host: badHost }, null, {});
    assert.deepEqual(
      { kind: badHostResult.body.kind, message: badHostResult.body.message },
      { kind: 'decode', message: '无效的云盘上传地址' },
      badHost,
    );
  }
  f.setRespond(() => jsonResponse({ status: 1, error_code: 0, data: {} }));
  const part = await f.upload(partBase, null, {});
  assert.equal(part.status, 200);
  const partConfig = f.calls[f.calls.length - 1];
  assert.equal(partConfig.url, 'https://bss.kugou.com/v3/multipart/upload');
  assert.deepEqual(partConfig.data, Buffer.from('abc'));
  assert.equal(partConfig.params.partnumber, '1');
  assert.equal(partConfig.params.body_empty, '1');
  assert.equal(partConfig.params.upload_id, 'UP');
  assert.equal(partConfig.headers.Authorization, 'AUTH');
  assert.equal(partConfig.headers['Content-Type'], 'application/octet-stream');

  // 上游返回 http:// 或裸主机名时全部升级为 HTTPS
  const upgraded = await f.upload(
    { ...partBase, transfer_host: 'http://bssulbig.service.kugou.com/' },
    null,
    {},
  );
  assert.equal(upgraded.status, 200);
  assert.equal(
    f.calls[f.calls.length - 1].url,
    'https://bssulbig.service.kugou.com/v3/multipart/upload',
  );

  // complete
  const badParts = await f.upload(
    f.params({ stage: 'complete', hash: HASH, parts: 0, transfer_host: 'bss.kugou.com' }),
    null,
    {},
  );
  assert.equal(badParts.body.message, '无效的上传分片数');
  const complete = await f.upload(
    f.params({
      stage: 'complete',
      hash: HASH.toUpperCase(),
      parts: '2',
      transfer_host: 'bss.kugou.com',
      transfer_authorization: 'AUTH',
      transfer_upload_id: 'UP',
    }),
    null,
    {},
  );
  assert.equal(complete.status, 200);
  const completeConfig = f.calls[f.calls.length - 1];
  assert.equal(completeConfig.url, 'https://bss.kugou.com/v3/multipart/complete');
  assert.equal(completeConfig.params.md5, HASH);
  assert.equal(completeConfig.params.partnumber, '2');
  assert.equal(completeConfig.params.if_id3, '1');
  assert.equal(completeConfig.headers['Content-Length'], '0');
});

test('upload add stage encrypts body and posts mcloudservice params', async () => {
  const f = protocolFixture();
  f.setRespond(() => jsonResponse({ status: 1, error_code: 0, data: { list: [{ kv_id: 1 }] } }));
  const result = await f.upload(
    f.params({
      stage: 'add',
      file: {
        name: 'Song Title',
        ext: 'mp3',
        author_name: 'Artist',
        hash: HASH,
        hash_std: 'fedcba9876543210fedcba9876543210',
        audio_id: 123,
        album_audio_id: 456,
        size: 3,
        timelen: 60000,
      },
    }),
    null,
    {},
  );
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { list: [{ kv_id: 1 }] });
  const config = f.calls[f.calls.length - 1];
  assert.equal(config.method, 'POST');
  assert.equal(config.url, 'https://mcloudservice.kugou.com/v1/add_files');
  assert.equal(config.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(config.headers['kg-thash'], '5d816a0');
  assert.equal(config.headers['kg-rc'], '1');
  assert.equal(config.headers['kg-rec'], '1');
  assert.equal(config.headers['kg-rf'], 'B9EDA08A64250DEFFBCADDEE00F8F25F');
  assert.equal(config.params.appid, '3116');
  assert.equal(config.params.clientver, '11440');
  assert.equal(config.params.mid, 'fixture-mid');
  assert.equal(config.params.key, f.protocol.keyedTime(Number(config.params.clienttime)));
  assert.match(config.params.p, /^[0-9A-F]+$/);
  assert.equal(config.params.p.length, 256);
  assert.equal(Buffer.isBuffer(config.data), true);
  assert.equal(config.data.toString('utf8').includes('Song Title'), false);

  const badHash = await f.upload(
    f.params({
      stage: 'add',
      file: {
        name: 'x',
        ext: 'mp3',
        author_name: '',
        hash: 'bad',
        hash_std: '',
        size: 1,
        timelen: 0,
      },
    }),
    null,
    {},
  );
  assert.equal(badHash.body.message, '无效的音频指纹');
  const badStd = await f.upload(
    f.params({
      stage: 'add',
      file: {
        name: 'x',
        ext: 'mp3',
        author_name: '',
        hash: HASH,
        hash_std: 'bad',
        size: 1,
        timelen: 0,
      },
    }),
    null,
    {},
  );
  assert.equal(badStd.body.message, '无效的音频指纹');
  f.setRespond(() => jsonResponse({ status: 1, error_code: 0, data: null }));
  const nullData = await f.upload(
    f.params({
      stage: 'add',
      file: {
        name: 'x',
        ext: 'mp3',
        author_name: '',
        hash: HASH,
        hash_std: '',
        size: 1,
        timelen: 0,
      },
    }),
    null,
    {},
  );
  assert.equal(nullData.status, 200);
  assert.deepEqual(nullData.body, {});
});

test('error classification covers business, auth expiration, challenge, http and transport', async () => {
  const f = protocolFixture();
  const run = () => f.upload(f.params({ stage: 'auth', hash: HASH }), null, {});

  f.setRespond(() => jsonResponse({ status: 0, error_code: 1234 }));
  assert.deepEqual((await run()).body, {
    kind: 'business',
    code: 1234,
    message: '请求失败',
  });

  f.setRespond(() => jsonResponse({ status: 0, error_code: 20017 }));
  assert.deepEqual((await run()).body, {
    kind: 'authentication',
    code: 20017,
    message: '账号认证无效，请重新登录',
  });

  f.setRespond(() => jsonResponse({ status: 0, error_code: 20018 }));
  assert.deepEqual((await run()).body, {
    kind: 'authentication',
    code: 20018,
    message: '账号认证无效，请重新登录',
  });

  f.setRespond(() => jsonResponse({ status: 1, error_code: 0, msg: '登录已过期，请重新登录' }));
  assert.equal((await run()).body.kind, 'authentication');
  assert.equal((await run()).body.code, 0);

  f.setRespond(() =>
    jsonResponse(
      { status: 0, error_code: 60045, ssaCode: 'body-event' },
      { headers: { 'ssa-code': 'header-event' } },
    ),
  );
  assert.deepEqual((await run()).body, {
    kind: 'challenge',
    code: 60045,
    message: '需要完成账号安全验证',
    challenge: { event_id: 'body-event' },
  });

  f.setRespond(() =>
    jsonResponse({ status: 0, error_code: 0 }, { headers: { 'ssa-code': 'header-event' } }),
  );
  assert.equal((await run()).body.challenge.event_id, 'header-event');

  f.setRespond(() => jsonResponse({ status: 1, error_code: 0, ssaCode: 'not-challenge' }));
  assert.equal((await run()).body.kind, 'decode');

  f.setRespond(() =>
    jsonResponse({
      status: 1,
      error_code: 0,
      data: { authorization: 'A' },
      ssaCode: 'not-challenge',
    }),
  );
  assert.equal((await run()).status, 200);

  f.setRespond(() =>
    jsonResponse({ message: 'too many' }, { status: 429, headers: { 'retry-after': '120' } }),
  );
  assert.deepEqual((await run()).body, {
    kind: 'http',
    code: 429,
    retry_after_seconds: 120,
    message: '音乐服务 HTTP 请求失败',
  });

  f.setRespond(() =>
    jsonResponse({ message: 'err' }, { status: 500, headers: { 'retry-after': 'abc' } }),
  );
  assert.equal((await run()).body.kind, 'http');
  assert.equal('retry_after_seconds' in (await run()).body, false);

  f.setRespond(() => {
    throw { code: 'ECONNABORTED' };
  });
  assert.deepEqual((await run()).body, {
    kind: 'transport',
    code: null,
    message: '网络请求超时',
    transport: 'timeout',
  });

  f.setRespond(() => {
    throw { code: 'ECONNREFUSED' };
  });
  assert.deepEqual((await run()).body, {
    kind: 'transport',
    code: null,
    message: '网络请求失败',
    transport: 'connect',
  });

  f.setRespond(() => {
    throw { name: 'CanceledError', code: 'ERR_CANCELED' };
  });
  assert.deepEqual((await run()).body, { kind: 'cancelled', code: null, message: '' });

  f.setRespond(() =>
    jsonResponse({ status: 1, error_code: 0 }, { headers: { 'content-length': '20000000' } }),
  );
  assert.deepEqual((await run()).body, {
    kind: 'limit',
    code: null,
    message: '接口报文过大',
  });
});

test('upload request forwards abort signal to axios config', async () => {
  const f = protocolFixture();
  const controller = new AbortController();
  f.setRespond(() => jsonResponse({ status: 1, error_code: 0, data: { authorization: 'A' } }));
  await f.upload(f.params({ stage: 'auth', hash: HASH }), null, { signal: controller.signal });
  assert.equal(f.calls[0].signal, controller.signal);
});

test('cloud match module mirrors Next request, groups and errors', async () => {
  const f = protocolFixture();
  f.setRespond(() =>
    jsonResponse({
      status: 1,
      error_code: 0,
      data: [
        [
          {
            album_audio_id: '38232532',
            audio_id: '978806',
            author_name: 'Author',
            songname: 'Song',
            audio_info: { hash: 'STDHASH', filesize: 123 },
            authors: [{ name: 'Author' }],
          },
        ],
        { ignored: true },
      ],
    }),
  );
  const result = await f.match(f.params({ hash: HASH.toUpperCase() }), null, {});
  assert.equal(result.status, 200);
  assert.equal(result.body.matches.length, 1);
  const match = result.body.matches[0];
  assert.equal(match.album_audio_id, 38232532);
  assert.equal(match.audio_id, 978806);
  assert.equal(match.author_name, 'Author');
  assert.equal(match.songname, 'Song');
  assert.deepEqual(match.audio_info, { hash: 'STDHASH', filesize: 123 });
  assert.deepEqual(match.authors, [{ name: 'Author' }]);
  assert.deepEqual(result.body.extensions, [{ ignored: true }]);

  const config = f.calls[0];
  assert.equal(config.method, 'POST');
  assert.equal(config.url, 'https://gateway.kugou.com/v2/album_audio/audio');
  assert.equal(config.headers['x-router'], 'kmr.service.kugou.com');
  assert.equal(config.headers['Content-Type'], 'application/json;charset=utf-8');
  assert.equal(
    config.headers.clienttime,
    String(JSON.parse(config.data.toString('utf8')).clienttime),
  );
  assert.equal(config.headers['kg-thash'], '5d816a0');
  assert.equal(config.headers.dfid, 'fixture-dfid');
  assert.equal(config.headers.mid, 'fixture-mid');
  assert.equal(config.params, undefined);
  const body = JSON.parse(config.data.toString('utf8'));
  assert.equal(body.appid, 3116);
  assert.equal(body.clientver, 11440);
  assert.equal(body.dfid, 'fixture-dfid');
  assert.equal(body.mid, 'fixture-mid');
  assert.equal(body.key, f.protocol.keyedTime(body.clienttime));
  assert.deepEqual(body.data, [{ hash: HASH }]);
  assert.equal(body.show_privilege, 0);
  assert.equal(body.show_author_alias, 0);
  assert.equal(body.show_rel_album_audio_info, 0);
  assert.equal(body.show_remarks, 0);

  // 未知 hash：单个空对象进入 extensions
  f.setRespond(() => jsonResponse({ status: 1, error_code: 0, data: {} }));
  const unknown = await f.match(f.params({ hash: HASH }), null, {});
  assert.deepEqual(unknown.body, { matches: [], extensions: [{}] });

  const badHash = await f.match(f.params({ hash: 'x' }), null, {});
  assert.equal(badHash.body.kind, 'input');
  assert.equal(badHash.body.message, '无效的音频指纹');

  const anonymous = await f.match({ cookie: {}, hash: HASH }, null, {});
  assert.equal(anonymous.body.kind, 'authentication');
  assert.equal(anonymous.body.message, '请先登录');

  const incomplete = await f.match(
    f.params({ hash: HASH, cookie: { userid: '1', token: 't' } }),
    null,
    {},
  );
  assert.equal(incomplete.body.kind, 'input');
  assert.equal(incomplete.body.message, '账号或设备上下文不完整');

  f.setRespond(() => jsonResponse({ status: 0, error_code: 20017 }));
  const auth = await f.match(f.params({ hash: HASH }), null, {});
  assert.equal(auth.body.kind, 'authentication');
  assert.equal(auth.body.code, 20017);
});

test('cloud search module mirrors Next song conversion and validation', async () => {
  const f = protocolFixture();
  f.setRespond(() =>
    jsonResponse({
      status: 1,
      error_code: 0,
      data: {
        page: '1',
        pagesize: 3,
        total: '10',
        lists: [
          {
            Audioid: '978806',
            MixSongID: 38232532,
            FileHash: 'HASH1',
            SongName: '<em>Song</em> &amp; More',
            Singers: [{ id: 1, name: '<em>Artist</em>' }, { name: 'Other' }],
            AlbumID: '9',
            AlbumName: 'Album &#x1f3b5;',
            Duration: 240,
          },
          {
            MixSongID: '77',
            FileHash: 'HASH2',
            SongName: 'Plain',
            Singers: null,
            Duration: 'x',
            Audioid: null,
          },
        ],
      },
    }),
  );
  const result = await f.search(
    f.params({ keyword: 'Song Artist', page: '1', page_size: 3 }),
    null,
    {},
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.page, 1);
  assert.equal(result.body.page_size, 3);
  assert.equal(result.body.total, 10);
  assert.equal(result.body.items.length, 2);
  assert.deepEqual(result.body.items[0], {
    id: '38232532',
    hash: 'HASH1',
    title: 'Song & More',
    artists: [
      { id: 1, name: 'Artist' },
      { id: null, name: 'Other' },
    ],
    album_id: '9',
    album_title: 'Album 🎵',
    duration_ms: 240000,
    audio_id: 978806,
    cover_url: '',
    privilege: null,
  });
  assert.equal(result.body.items[1].id, '77');
  assert.equal(result.body.items[1].duration_ms, null);
  assert.equal(result.body.items[1].audio_id, null);
  assert.deepEqual(result.body.items[1].artists, []);

  const config = f.calls[0];
  assert.equal(config.method, 'GET');
  assert.equal(config.url, 'https://gateway.kugou.com/v2/search/song');
  assert.equal(config.headers['x-router'], 'complexsearch.kugou.com');
  assert.equal(config.headers.dfid, 'fixture-dfid');
  assert.equal(config.headers.mid, 'fixture-mid');
  assert.equal(config.headers.clienttime, config.params.clienttime);
  assert.equal(config.params.appid, '3116');
  assert.equal(config.params.clientver, '201');
  assert.equal(config.params.keyword, 'Song Artist');
  assert.equal(config.params.page, '1');
  assert.equal(config.params.pagesize, '3');
  assert.equal(config.params.platform, 'AndroidFilter');
  assert.equal(config.params.iscorrection, '1');
  assert.equal(config.params.userid, '123');
  assert.equal(config.params.privilegefilter, '0');
  assert.equal(config.params.area_code, '1');
  assert.equal(config.params.dopicfull, '1');
  assert.equal(config.params.tag, 'em');
  assert.equal(config.params.token, 'fixture-token');
  assert.equal(config.params.dfid, 'fixture-dfid');
  assert.equal(config.params.mid, 'fixture-mid');
  assert.equal(config.params.uuid, '-');
  const { signature, ...unsigned } = config.params;
  assert.equal(signature, f.protocol.androidSignature(unsigned, null));

  const emptyKeyword = await f.search(f.params({ keyword: '  ', page: 1, page_size: 3 }), null, {});
  assert.equal(emptyKeyword.body.message, '搜索关键词或分页参数无效');
  const badPage = await f.search(f.params({ keyword: 'x', page: 0, page_size: 3 }), null, {});
  assert.equal(badPage.body.message, '搜索关键词或分页参数无效');
  const badSize = await f.search(f.params({ keyword: 'x', page: 1, page_size: 101 }), null, {});
  assert.equal(badSize.body.message, '搜索关键词或分页参数无效');
  const noDevice = await f.search(
    { cookie: { userid: '0', token: '', dfid: '', mid: '' }, keyword: 'x', page: 1, page_size: 3 },
    null,
    {},
  );
  assert.equal(noDevice.body.kind, 'input');
  assert.equal(noDevice.body.message, '账号或设备上下文不完整');

  f.setRespond(() => jsonResponse({ status: 0, error_code: 0, ssaCode: 'evt' }));
  const challenge = await f.search(f.params({ keyword: 'x', page: 1, page_size: 3 }), null, {});
  assert.equal(challenge.body.kind, 'challenge');
  assert.equal(challenge.body.challenge.event_id, 'evt');

  f.setRespond(() => jsonResponse({ status: 0, error_code: 9 }));
  const business = await f.search(f.params({ keyword: 'x', page: 1, page_size: 3 }), null, {});
  assert.deepEqual(business.body, { kind: 'business', code: 9, message: '请求失败' });
});
