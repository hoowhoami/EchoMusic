// 云盘上传专用协议辅助（对齐 EchoMusicNext echo-api 的 user_cloud_upload /
// user_cloud_match / user_cloud_search）。
// 约定：所有辅助函数成功时返回数据；失败时抛出 CloudApiError，其 payload 即
// 前端可直接消费的接口错误体（kind / code / retry_after_seconds / message / challenge）。
// 上传相关协议固定使用概念版（lite）身份参数与签名盐，不受运行环境影响。
//
// 本文件位于 server-upstream-modules/，上游 server 子模块保持原样，不修改其代码。
// 上游 server 目录：主进程初始化时写入 ECHO_KUGOU_API_DIR（打包后为 resources/server），
// 独立加载（脚本/单测）时回落到工作目录下的 server。
const path = require('node:path');
const { createRequire } = require('node:module');
const crypto = require('node:crypto');

const serverDir = process.env.ECHO_KUGOU_API_DIR || path.join(process.cwd(), 'server');
// 按包名/绝对路径从上游目录解析依赖，复用上游依赖与其实例
const serverRequire = createRequire(path.join(serverDir, 'package.json'));
const axios = serverRequire('axios');
const { resolveProxy } = serverRequire(path.join(serverDir, 'util', 'runtime'));
const { publicLiteRasKey } = serverRequire(path.join(serverDir, 'util', 'crypto'));

const APPID = '3116';
const CLIENTVER = '11440';
const VERSION = '11440';
const LITE_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
const UPLOAD_UA = 'Android15-1070-11440-201-0-wifi';
const DEFAULT_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi';
const BSS_BUCKET = 'musicclound';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

class CloudApiError extends Error {
  constructor(payload) {
    super(payload.message || '');
    this.name = 'CloudApiError';
    this.payload = payload;
  }
}

/** 构造与 Rust ApiError 同形的错误体 */
const makeError = (kind, message, options = {}) => {
  const payload = {
    kind,
    code: options.code === undefined ? null : options.code,
  };
  if (options.retry_after_seconds !== undefined && options.retry_after_seconds !== null) {
    payload.retry_after_seconds = options.retry_after_seconds;
  }
  payload.message = message;
  if (options.challenge) payload.challenge = options.challenge;
  if (options.transport) payload.transport = options.transport;
  return new CloudApiError(payload);
};
const fail = (kind, message, options) => {
  throw makeError(kind, message, options);
};

const md5Hex = (value) => crypto.createHash('md5').update(value).digest('hex');

/** 与 Rust response.rs 的文本解析一致：接受字符串与数字，其余返回空串 */
const textValue = (value) => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Number.isInteger(value) ? String(value) : String(value);
  }
  return '';
};

/** 解析无符号整数（数字或数字字符串），失败返回 null */
const unsignedValue = (value) => {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Number.isInteger(value) && value >= 0 && Number.isSafeInteger(value)
      ? value
      : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
};

/** 解析有符号整数（响应标量字段），失败返回 null */
const signedValue = (value) => {
  const unsigned = unsignedValue(value);
  if (unsigned !== null) return unsigned;
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)) return value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^-?\d+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
};

/** response.rs 的 list 语义：null 或空对象视为空列表 */
const listValue = (value) => {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  if (typeof value === 'object' && Object.keys(value).length === 0) return [];
  return null;
};

/** JS 真值判断（对齐 verification.rs 的 truthy） */
const truthy = (value) => {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value.length > 0;
  return true;
};

/** 对齐 Rust verification.rs 的字符串化（数组逐项拼接） */
const stringifyChallenge = (value) => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((item) => (item === null || item === undefined ? '' : stringifyChallenge(item))).join(',');
  }
  if (value && typeof value === 'object') return '[object Object]';
  if (value === null || value === undefined) return '';
  return String(value);
};

/** 对齐 Rust verification.rs 的 Number 近似解析 */
const numberLike = (value) => {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'object') return Number.NaN;
  const text = stringifyChallenge(value).trim();
  if (!text) return 0;
  const lower = text.toLowerCase();
  if (lower.startsWith('0x')) return parseInt(text.slice(2), 16);
  if (lower.startsWith('0o')) return parseInt(text.slice(2), 8);
  if (lower.startsWith('0b')) return parseInt(text.slice(2), 2);
  return Number(text);
};

const parseJsonSafe = (bytes) => {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
};

/** 登录过期检测（error_code=20018 或 msg 含“登录已过期”） */
const authenticationExpiration = (json) => {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const code = signedValue(json.error_code);
  const expiredMessage = typeof json.msg === 'string' && json.msg.includes('登录已过期');
  if (code !== 20018 && !expiredMessage) return null;
  return makeError('authentication', '账号认证无效，请重新登录', { code });
};

/** 验证挑战检测：事件 ID 优先级 body.ssaCode > 响应头 > data.event_id（对齐 verification.rs） */
const verificationChallenge = (headerEvent, json) => {
  if (!json || typeof json !== 'object' || Array.isArray(json)) json = {};
  let candidate = '';
  if (truthy(json.ssaCode)) {
    candidate = stringifyChallenge(json.ssaCode);
  } else if (typeof headerEvent === 'string' && headerEvent.length > 0) {
    candidate = headerEvent;
  } else if (truthy(json.data && json.data.event_id)) {
    candidate = stringifyChallenge(json.data.event_id);
  } else {
    return null;
  }
  const eventId = String(candidate).trim();
  if (!eventId) return null;
  if (!(numberLike(json.error_code) === 20028 || numberLike(json.status) === 0)) return null;
  return { event_id: eventId };
};

const headerValue = (headers, name) => {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  const found = headers[lower] ?? headers[name] ?? headers[name.toUpperCase()];
  if (Array.isArray(found)) return found.join(', ');
  return found === undefined || found === null ? undefined : String(found);
};

const parseRetryAfter = (value) => {
  if (value === undefined) return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const toBuffer = (data) => {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data === undefined || data === null) return Buffer.alloc(0);
  return Buffer.from(JSON.stringify(data), 'utf8');
};

const transportError = (error) => {
  const code = String(error && error.code ? error.code : '');
  const message = String(error && error.message ? error.message : '');
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout/i.test(message)) {
    return makeError('transport', '网络请求超时', { transport: 'timeout' });
  }
  // 对齐 Rust transport_error：连接建立失败归类为 connect，其余为 other
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)) {
    return makeError('transport', '网络请求失败', { transport: 'connect' });
  }
  return makeError('transport', '网络请求失败', { transport: 'other' });
};

/**
 * 发送原始 HTTP 请求：保留所有 HTTP 状态、响应头与原始字节，供统一解释。
 * 网络错误与取消分别归类为 transport / cancelled。
 */
const rawRequest = async ({ method, url, params, headers, data, signal, responseType = 'arraybuffer' }) => {
  const proxyConfig = resolveProxy();
  try {
    return await axios({
      method,
      url,
      params,
      headers,
      data,
      responseType,
      validateStatus: () => true,
      maxRedirects: 0,
      ...(proxyConfig ? { proxy: proxyConfig } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (
      axios.isCancel?.(error) ||
      (error && (error.code === 'ERR_CANCELED' || error.name === 'CanceledError'))
    ) {
      throw makeError('cancelled', '');
    }
    throw transportError(error);
  }
};

/**
 * 统一解释上游响应（对齐 Rust ApiClient::receive + 各 convert 前的前置检测）：
 * 依次执行 报文大小限制 → 登录过期 → 验证挑战 → HTTP 状态，返回原始字节。
 */
const receiveResponse = (response) => {
  const headers = (response && response.headers) || {};
  const bytes = toBuffer(response ? response.data : undefined);
  const contentLength = Number(headerValue(headers, 'content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    fail('limit', '接口报文过大');
  }
  if (bytes.length > MAX_RESPONSE_BYTES) fail('limit', '接口报文过大');
  const retryAfterSeconds = parseRetryAfter(headerValue(headers, 'retry-after'));
  const event = headerValue(headers, 'ssa-code');
  const json = parseJsonSafe(bytes);
  const expired = authenticationExpiration(json);
  if (expired) throw expired;
  const challenge = verificationChallenge(event, json);
  if (challenge) {
    const rawCode =
      json && typeof json === 'object' && typeof json.error_code === 'number' && Number.isInteger(json.error_code)
        ? json.error_code
        : null;
    throw makeError('challenge', '需要完成账号安全验证', { challenge, code: rawCode });
  }
  const status = Number(response ? response.status : 0);
  if (!(status >= 200 && status < 300)) {
    throw makeError('http', '音乐服务 HTTP 请求失败', {
      code: Number.isFinite(status) ? status : null,
      retry_after_seconds: retryAfterSeconds === null ? undefined : retryAfterSeconds,
    });
  }
  return bytes;
};

/** 解码响应字节（先检查登录过期，再解析 JSON） */
const decodeJsonBytes = (bytes) => {
  const parsed = parseJsonSafe(bytes);
  const expired = authenticationExpiration(parsed);
  if (expired) throw expired;
  if (parsed === undefined) fail('decode', '无法解码接口返回的数据');
  return parsed;
};

/** 解码业务信封：要求 status/error_code 为可解析的整数标量 */
const decodeEnvelope = (bytes) => {
  const json = decodeJsonBytes(bytes);
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    fail('decode', '无法解码接口返回的数据');
  }
  const status = unsignedValue(json.status);
  const errorCode = signedValue(json.error_code);
  if (status === null || errorCode === null) fail('decode', '无法解码接口返回的数据');
  return { status, errorCode, data: json.data };
};

/** 对齐 request::success：仅 status=1 且 error_code=0 视为成功 */
const assertSuccess = (status, errorCode) => {
  if (status === 1 && errorCode === 0) return;
  throw makeError('business', '请求失败', { code: errorCode });
};

const cloudlistAccount = (identity) => {
  if (!identity || !identity.userid || !identity.token) {
    fail('authentication', '请先登录', { code: null });
  }
};

const validateDeviceIdentity = (identity) => {
  if (
    !identity ||
    !identity.mid ||
    !identity.dfid ||
    (identity.userid === 0) !== !identity.token ||
    (identity.userid === 0 && Boolean(identity.t1))
  ) {
    fail('input', '账号或设备上下文不完整');
  }
};

const validateHash = (hash) => {
  if (typeof hash !== 'string' || hash.length !== 32 || !/^[0-9a-fA-F]{32}$/.test(hash)) {
    fail('input', '无效的音频指纹');
  }
};

/** BSS 上传请求使用固定的概念版签名盐；参数按字典序拼接后 MD5 */
const androidSignature = (params, body) => {
  const hash = crypto.createHash('md5');
  hash.update(LITE_SALT);
  for (const key of Object.keys(params).sort()) {
    hash.update(key);
    hash.update('=');
    hash.update(String(params[key]));
  }
  if (body && body.length) hash.update(body);
  hash.update(LITE_SALT);
  return hash.digest('hex');
};

/** mcloudservice 参数 key：MD5(appid + salt + clientver + clienttime) */
const keyedTime = (time) => md5Hex(`${APPID}${LITE_SALT}${CLIENTVER}${time}`);

const randomTraceHash = () =>
  crypto.randomInt(0, 0x0fffffff).toString(16).padStart(7, '0');

/** 生成与 Rust PlaylistEnvelope 等价的 AES-CBC 信封与 RSA 会话串 */
const createPlaylistEnvelope = (value, userid, token) => {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let seed = '';
  while (seed.length < 6) {
    const byte = crypto.randomBytes(1)[0];
    if (byte < 248) seed += alphabet[byte % 62];
  }
  const hash = md5Hex(seed);
  const key = Buffer.from(hash.slice(0, 16), 'ascii');
  const iv = Buffer.from(hash.slice(16, 32), 'ascii');
  const plain = Buffer.from(JSON.stringify(value), 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const portraitJson = JSON.stringify({ aes: seed, uid: userid, token });
  const encrypted = crypto.publicEncrypt(
    { key: publicLiteRasKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(portraitJson, 'utf8'),
  );
  const decrypt = (bytes) => {
    const input = toBuffer(bytes);
    try {
      const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([decipher.update(input), decipher.final()]);
    } catch {
      fail('decode', '无法解码接口返回的数据');
    }
  };
  return {
    body,
    portrait: encrypted.toString('hex').toUpperCase(),
    decrypt,
  };
};

module.exports = {
  APPID,
  CLIENTVER,
  VERSION,
  LITE_SALT,
  UPLOAD_UA,
  DEFAULT_UA,
  BSS_BUCKET,
  CloudApiError,
  makeError,
  fail,
  md5Hex,
  textValue,
  unsignedValue,
  signedValue,
  listValue,
  parseJsonSafe,
  authenticationExpiration,
  verificationChallenge,
  headerValue,
  rawRequest,
  receiveResponse,
  decodeJsonBytes,
  decodeEnvelope,
  assertSuccess,
  cloudlistAccount,
  validateDeviceIdentity,
  validateHash,
  androidSignature,
  keyedTime,
  randomTraceHash,
  createPlaylistEnvelope,
};
