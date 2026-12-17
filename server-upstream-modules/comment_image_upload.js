/**
 * 评论图片上传（下游扩展，路由 /comment/image/upload）。
 *
 * 对齐酷狗安卓客户端评论图片上传流程（bucket=cmtimg）：
 *   1. 获取 BSS 上传授权；
 *   2. 直传 https://bssul.service.kugou.com/v3/upload；
 *   3. 返回可写入评论 images 字段的图片地址。
 *
 * 上游 KuGouMusicApi 暂未提供评论图片上传接口，本文件临时承载；
 * 后续上游补齐后迁移回上游模块并删除本文件。
 */
const {
  APPID,
  CLIENTVER,
  UPLOAD_UA,
  md5Hex,
  textValue,
  fail,
  rawRequest,
  receiveResponse,
  decodeJsonBytes,
  androidSignature,
  randomTraceHash,
} = require('./_cloudUploadProtocol');

const COMMENT_IMAGE_BUCKET = 'cmtimg';
// 来自客户端评论图片上传流程的固定校验密钥（bucket=cmtimg）
const COMMENT_IMAGE_VERIFY_KEY = '7915f8a960727876';
const AUTH_URL = 'https://gateway.kugou.com/bsstrackercdngz/v1/upload/auth';
const UPLOAD_URL = 'https://bssul.service.kugou.com/v3/upload';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_BASE64_INPUT_CHARS = MAX_BASE64_CHARS + 1024 * 1024;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const unixSeconds = () => Math.floor(Date.now() / 1000);

const readIdentity = (params) => {
  const cookie = (params && params.cookie) || {};
  const userid = textValue(cookie.userid ?? (params && params.userid));
  const token = textValue(cookie.token ?? (params && params.token));
  const dfid = textValue(cookie.dfid ?? (params && params.dfid)) || '-';
  const mid = textValue(cookie.KUGOU_API_MID ?? cookie.mid ?? (params && params.mid));
  const uuid = textValue(cookie.uuid ?? (params && params.uuid)) || '-';
  if (!userid || userid === '0' || !token) {
    fail('authentication', '请先登录后再上传图片');
  }
  return { userid, token, dfid, mid, uuid };
};

const detectImage = (bytes) => {
  if (!bytes || bytes.length < 12) return null;
  const hex = bytes.subarray(0, 12).toString('hex').toLowerCase();
  if (hex.startsWith('ffd8ff')) return { ext: 'jpg', mime: 'image/jpeg' };
  if (hex.startsWith('89504e47')) return { ext: 'png', mime: 'image/png' };
  if (hex.startsWith('52494646') && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
};

const decodeImage = (params) => {
  let bytes;
  if (Buffer.isBuffer(params && params.data)) {
    bytes = params.data;
  } else {
    const raw = typeof (params && params.imgFile) === 'string' ? params.imgFile : '';
    if (!raw || raw.length > MAX_BASE64_INPUT_CHARS) fail('input', '图片数据无效');
    const comma = raw.startsWith('data:') ? raw.indexOf(',') : -1;
    if (raw.startsWith('data:') && comma < 0) fail('input', '图片数据无效');
    const base64 = (comma >= 0 ? raw.slice(comma + 1) : raw).replace(/\s/g, '');
    if (
      !base64 ||
      base64.length > MAX_BASE64_CHARS ||
      base64.length % 4 !== 0 ||
      !BASE64_RE.test(base64)
    ) {
      fail('input', '图片数据无效');
    }
    bytes = Buffer.from(base64, 'base64');
  }
  if (!bytes || bytes.length === 0) fail('input', '图片数据无效');
  if (bytes.length > MAX_IMAGE_BYTES) fail('input', '图片不能超过 10MB');
  const info = detectImage(bytes);
  if (!info) fail('input', '仅支持 JPG、PNG、WebP 图片');
  return { bytes, ...info };
};

const parseEnvelope = (bytes, defaultMessage) => {
  const json = decodeJsonBytes(bytes);
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    fail('decode', '无法解码图片上传响应');
  }
  const status = Number(json.status);
  const rawErrorCode = json.error_code;
  const errorCode = rawErrorCode === undefined || rawErrorCode === null ? 0 : Number(rawErrorCode);
  if (status !== 1 || (Number.isFinite(errorCode) && errorCode !== 0)) {
    const message =
      textValue(json.message) ||
      textValue(json.msg) ||
      textValue(json.error_msg) ||
      defaultMessage;
    fail('business', message, {
      code: Number.isFinite(errorCode) ? errorCode : null,
    });
  }
  return json;
};

const bssHeaders = (extra = {}) => ({
  'User-Agent': UPLOAD_UA,
  'KG-RC': '1',
  'KG-Rec': '1',
  'KG-THash': randomTraceHash(),
  ...extra,
});

const requestAuthorization = async (identity, signal) => {
  const params = {
    bucket: COMMENT_IMAGE_BUCKET,
    filename: '',
    method: 'POST',
    loginType: '1',
    extranet: '1',
    buVerifyCode: md5Hex(`${APPID}${COMMENT_IMAGE_BUCKET}${COMMENT_IMAGE_VERIFY_KEY}`),
    userid: identity.userid,
    token: identity.token,
    version: CLIENTVER,
    dfid: identity.dfid,
    mid: identity.mid,
    uuid: identity.uuid,
    appid: APPID,
    clientver: CLIENTVER,
    clienttime: String(unixSeconds()),
  };
  params.signature = androidSignature(params, null);
  const response = await rawRequest({
    method: 'GET',
    url: AUTH_URL,
    params,
    headers: bssHeaders(),
    signal,
  });
  const json = parseEnvelope(receiveResponse(response), '获取图片上传授权失败');
  const authorization = textValue(json.data && json.data.authorization);
  if (!authorization) fail('decode', '获取图片上传授权失败');
  return authorization;
};

const uploadToBss = async (identity, image, authorization, signal) => {
  const params = {
    bucket: COMMENT_IMAGE_BUCKET,
    extendname: image.ext,
    authorization,
    use_ext: '1',
    body_empty: '1',
    userid: identity.userid,
    token: identity.token,
    dfid: identity.dfid,
    mid: identity.mid,
    uuid: identity.uuid,
    appid: APPID,
    clientver: CLIENTVER,
    clienttime: String(unixSeconds()),
  };
  params.signature = androidSignature(params, null);
  const response = await rawRequest({
    method: 'POST',
    url: UPLOAD_URL,
    params,
    headers: bssHeaders({
      Authorization: authorization,
      // 与安卓客户端评论图片上传请求一致，使用通用图片类型
      'Content-Type': 'image/*',
      'Content-Length': String(image.bytes.length),
    }),
    data: image.bytes,
    signal,
  });
  const json = parseEnvelope(receiveResponse(response), '图片上传失败');
  const data = json.data && typeof json.data === 'object' ? json.data : {};
  const bucket = textValue(data['x-bss-bucket']);
  const filename = textValue(data['x-bss-filename']);
  if (!bucket || !filename) fail('decode', '图片上传失败');
  return {
    url: `https://${bucket}bssdl.kugou.com/${filename}`,
    ext: image.ext,
    mime: image.mime,
  };
};

module.exports = async (params, useAxios, context = {}) => {
  void useAxios;
  try {
    const identity = readIdentity(params || {});
    const image = decodeImage(params || {});
    const authorization = await requestAuthorization(identity, context && context.signal);
    const uploaded = await uploadToBss(identity, image, authorization, context && context.signal);
    return {
      status: 200,
      body: {
        status: 1,
        err_code: 0,
        data: uploaded,
      },
    };
  } catch (error) {
    if (error && error.name === 'CloudApiError' && error.payload) {
      const payload = error.payload;
      return {
        status: 502,
        body: {
          status: 0,
          err_code: payload.code == null ? 1 : payload.code,
          msg: payload.message || '图片上传失败',
        },
      };
    }
    return {
      status: 502,
      body: {
        status: 0,
        msg: '图片上传失败',
      },
    };
  }
};
