// 云盘上传阶段接口（对齐 EchoMusicNext echo-api 的 user_cloud_upload）。
// 由前端按 stage 分步调用：auth → initiate → part → complete → add。
// 每个阶段只发一个上游请求，可取消；写请求不做隐式重试。
// 上传凭据随 query 与 Authorization 头发送，所有阶段强制 HTTPS。
const {
  APPID,
  CLIENTVER,
  VERSION,
  UPLOAD_UA,
  DEFAULT_UA,
  BSS_BUCKET,
  CloudApiError,
  makeError,
  fail,
  md5Hex,
  textValue,
  unsignedValue,
  rawRequest,
  receiveResponse,
  decodeEnvelope,
  assertSuccess,
  cloudlistAccount,
  validateHash,
  androidSignature,
  keyedTime,
  randomTraceHash,
  createPlaylistEnvelope,
} = require('./_cloudUploadProtocol');

const PART_BYTES = 1024 * 1024;
const MAX_PARTS = 100;
const MAX_BASE64_LENGTH = Math.ceil(PART_BYTES / 3) * 4;

const unixSeconds = () => Math.floor(Date.now() / 1000);

/** 从服务端合并后的 cookie 中提取账号与设备身份 */
const identityFrom = (params) => {
  const cookie = (params && params.cookie) || {};
  const rawUserid = cookie.userid ?? (params && params.userid) ?? 0;
  const userid = Number(rawUserid);
  return {
    userid: Number.isFinite(userid) && userid >= 0 ? Math.trunc(userid) : 0,
    token: textValue(cookie.token ?? (params && params.token)),
    t1: textValue(cookie.t1 ?? (params && params.t1)),
    dfid: textValue(cookie.dfid ?? (params && params.dfid)),
    mid: textValue(cookie.KUGOU_API_MID ?? cookie.mid ?? (params && params.mid)),
    guid: textValue(cookie.KUGOU_API_GUID ?? cookie.uuid ?? (params && params.uuid)),
  };
};

const bssHeaders = (extra = {}) => ({
  'User-Agent': UPLOAD_UA,
  'KG-RC': '1',
  'KG-Rec': '1',
  'KG-THash': randomTraceHash(),
  ...extra,
});

/** BSS 公共参数（对应 Rust user_cloud_upload::params） */
const baseParams = (identity, hash) => ({
  bucket: BSS_BUCKET,
  filename: hash.toLowerCase(),
  version: VERSION,
  userid: String(identity.userid),
  token: identity.token,
  dfid: identity.dfid,
  mid: identity.mid,
  uuid: identity.guid,
  appid: APPID,
  clientver: CLIENTVER,
  clienttime: String(unixSeconds()),
});

const readTransfer = (params) => {
  const nested =
    params && params.transfer && typeof params.transfer === 'object' ? params.transfer : {};
  const host = textValue(
    (params && params.transfer_host) ?? nested.host ?? '',
  );
  const authorization = textValue(
    (params && params.transfer_authorization) ?? nested.authorization ?? '',
  );
  const uploadId = textValue(
    (params && params.transfer_upload_id) ?? nested.upload_id ?? '',
  );
  return { host, authorization, uploadId };
};

/** BSS 上传地址校验：仅允许 *.kugou.com 的 BSS 上传子域，统一升级为 HTTPS */
const validateTransferHost = (value) => {
  const raw = textValue(value).trim();
  const candidate = raw.includes('://') ? raw : `https://${raw}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    fail('decode', '无效的云盘上传地址');
  }
  const labels = url.hostname.split('.');
  const prefix = labels.slice(0, -2);
  if (prefix.length > 1 && prefix[prefix.length - 1] === 'service') prefix.pop();
  const valid =
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    labels.length >= 3 &&
    labels[labels.length - 2] === 'kugou' &&
    labels[labels.length - 1] === 'com' &&
    prefix.length === 1 &&
    /^bss[a-z0-9-]*$/.test(prefix[0]) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname === '/';
  if (!valid) fail('decode', '无效的云盘上传地址');
  return `https://${url.host}`;
};

const addTransfer = (paramsMap, transfer) => {
  if (!transfer.authorization || !transfer.uploadId) {
    fail('input', '上传会话不完整');
  }
  paramsMap.authorization = transfer.authorization;
  paramsMap.upload_id = transfer.uploadId;
  return validateTransferHost(transfer.host);
};

/** 严格 base64 解码分片并校验 1MiB / 100 片边界 */
const decodePart = (data, part) => {
  if (!Number.isInteger(part) || part < 1 || part > MAX_PARTS) {
    fail('input', '无效的上传分片');
  }
  if (typeof data !== 'string' || data.length > MAX_BASE64_LENGTH) {
    fail('input', '无效的上传分片');
  }
  if (
    data.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
  ) {
    fail('input', '无效的上传分片编码');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length === 0 || bytes.length > PART_BYTES) {
    fail('input', '无效的上传分片大小');
  }
  return bytes;
};

/** BSS 响应转换（对应 Rust convert_bss） */
const convertBss = (bytes) => {
  const wire = decodeEnvelope(bytes);
  if (wire.errorCode === 20017) {
    fail('authentication', '账号认证无效，请重新登录', { code: 20017 });
  }
  assertSuccess(wire.status, wire.errorCode);
  const data = wire.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail('decode', '无法解码接口返回的数据');
  }
  return {
    authorization: textValue(data.authorization),
    upload_id: textValue(data.upload_id),
    external_host: textValue(data.external_host),
    'x-bss-hash': textValue(data['x-bss-hash']),
    'x-bss-filename': textValue(data['x-bss-filename']),
    partnumber: unsignedValue(data.partnumber),
    total_length: unsignedValue(data.total_length),
  };
};

/** add_files 响应转换（对应 Rust convert_add） */
const convertAdd = (bytes) => {
  const wire = decodeEnvelope(bytes);
  if (wire.errorCode === 20017) {
    fail('authentication', '账号认证无效，请重新登录', { code: 20017 });
  }
  assertSuccess(wire.status, wire.errorCode);
  if (wire.data === null || wire.data === undefined) return {};
  if (typeof wire.data !== 'object' || Array.isArray(wire.data)) {
    fail('decode', '无法解码接口返回的数据');
  }
  return wire.data;
};

const runStage = async (identity, params, signal) => {
  const stage = String((params && params.stage) || '');
  const hash = textValue(params && params.hash);

  if (stage === 'auth') {
    validateHash(hash);
    const p = {
      ...baseParams(identity, hash),
      method: 'POST',
      loginType: '1',
      extranet: '1',
      buVerifyCode: md5Hex(`${APPID}${BSS_BUCKET}8ae10344e9738dcb`),
    };
    p.signature = androidSignature(p, null);
    const response = await rawRequest({
      method: 'GET',
      url: 'https://gateway.kugou.com/bsstrackercdngz/v1/upload/auth',
      params: p,
      headers: bssHeaders(),
      signal,
    });
    return convertBss(receiveResponse(response));
  }

  if (stage === 'initiate') {
    validateHash(hash);
    const ext = textValue(params && params.ext);
    const authorization = textValue(params && params.authorization);
    if (!ext || !/^[A-Za-z0-9]+$/.test(ext) || !authorization) {
      fail('input', '上传格式或授权无效');
    }
    const p = {
      ...baseParams(identity, hash),
      ssl: '1',
      extendname: ext,
      authorization,
    };
    p.signature = androidSignature(p, null);
    const response = await rawRequest({
      method: 'POST',
      url: 'https://bssulbig.kugou.com/v2/multipart/initiate/music',
      params: p,
      headers: bssHeaders({
        Authorization: authorization,
        'Content-Length': '0',
      }),
      data: Buffer.alloc(0),
      signal,
    });
    return convertBss(receiveResponse(response));
  }

  if (stage === 'part') {
    validateHash(hash);
    const part = Number(params && params.part);
    const transfer = readTransfer(params);
    const p = baseParams(identity, hash);
    const host = addTransfer(p, transfer);
    p.partnumber = String(part);
    p.body_empty = '1';
    const body = decodePart(params && params.data, part);
    p.signature = androidSignature(p, null);
    const response = await rawRequest({
      method: 'POST',
      url: `${host}/v3/multipart/upload`,
      params: p,
      headers: bssHeaders({
        Authorization: transfer.authorization,
        'Content-Type': 'application/octet-stream',
      }),
      data: body,
      signal,
    });
    return convertBss(receiveResponse(response));
  }

  if (stage === 'complete') {
    const parts = Number(params && params.parts);
    if (!Number.isInteger(parts) || parts < 1 || parts > MAX_PARTS) {
      fail('input', '无效的上传分片数');
    }
    validateHash(hash);
    const transfer = readTransfer(params);
    const p = baseParams(identity, hash);
    const host = addTransfer(p, transfer);
    p.partnumber = String(parts);
    p.md5 = hash.toLowerCase();
    p.if_id3 = '1';
    p.signature = androidSignature(p, null);
    const response = await rawRequest({
      method: 'POST',
      url: `${host}/v3/multipart/complete`,
      params: p,
      headers: bssHeaders({
        Authorization: transfer.authorization,
        'Content-Length': '0',
      }),
      data: Buffer.alloc(0),
      signal,
    });
    return convertBss(receiveResponse(response));
  }

  if (stage === 'add') {
    const file = params && params.file;
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      fail('input', '上传文件参数无效');
    }
    validateHash(textValue(file.hash));
    const hashStd = textValue(file.hash_std);
    if (hashStd) validateHash(hashStd);
    const value = {
      name: textValue(file.name),
      ext: textValue(file.ext),
      author_name: textValue(file.author_name),
      hash: textValue(file.hash),
      hash_std: hashStd,
      audio_id: unsignedValue(file.audio_id) ?? 0,
      album_audio_id: unsignedValue(file.album_audio_id) ?? 0,
      size: unsignedValue(file.size) ?? 0,
      timelen: unsignedValue(file.timelen) ?? 0,
      bitrate: 4,
    };
    const envelope = createPlaylistEnvelope(
      { data: [value], list_ver: 0 },
      identity.userid,
      identity.token,
    );
    const time = unixSeconds();
    const response = await rawRequest({
      method: 'POST',
      url: 'https://mcloudservice.kugou.com/v1/add_files',
      params: {
        appid: APPID,
        clienttime: String(time),
        clientver: CLIENTVER,
        key: keyedTime(time),
        mid: identity.mid,
        p: envelope.portrait,
      },
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'kg-rc': '1',
        'kg-thash': '5d816a0',
        'kg-rec': '1',
        'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
        'User-Agent': DEFAULT_UA,
        dfid: identity.dfid,
        mid: identity.mid,
      },
      data: envelope.body,
      signal,
    });
    const bytes = receiveResponse(response);
    let decrypted = bytes;
    try {
      decrypted = envelope.decrypt(bytes);
    } catch (error) {
      // 与 Rust 一致：解密失败但明文可解析为 JSON 时按明文处理
      if (parseJsonSafeBytes(bytes) === undefined) throw error;
      decrypted = bytes;
    }
    return convertAdd(decrypted);
  }

  fail('input', '未知的上传阶段');
};

const parseJsonSafeBytes = (bytes) => {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
};

module.exports = async (params, useAxios, context = {}) => {
  try {
    const identity = identityFrom(params);
    cloudlistAccount(identity);
    const payload = await runStage(identity, params || {}, context && context.signal);
    return { status: 200, body: payload };
  } catch (error) {
    if (error instanceof CloudApiError) {
      return { status: 502, body: error.payload };
    }
    console.log(error);
    const internal = makeError('internal', '上传请求失败', { code: null });
    return { status: 502, body: internal.payload };
  }
};
