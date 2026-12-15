// 云盘上传前 hash 曲库匹配（对齐 EchoMusicNext echo-api 的 user_cloud_match）。
// 响应统一转换为 { matches: [...], extensions: [...] }，错误由 cloudUploadProtocol 分类。
const {
  APPID,
  CLIENTVER,
  DEFAULT_UA,
  CloudApiError,
  makeError,
  fail,
  textValue,
  unsignedValue,
  decodeEnvelope,
  assertSuccess,
  cloudlistAccount,
  validateDeviceIdentity,
  validateHash,
  keyedTime,
  rawRequest,
  receiveResponse,
} = require('./_cloudUploadProtocol');

const unixSeconds = () => Math.floor(Date.now() / 1000);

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

/** 单条匹配记录转换（对齐 Match / Audio 字段与非空校验） */
const convertMatch = (row) => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    fail('decode', '无法解码接口返回的数据');
  }
  let audioInfo = null;
  if (row.audio_info !== null && row.audio_info !== undefined) {
    if (typeof row.audio_info !== 'object' || Array.isArray(row.audio_info)) {
      fail('decode', '无法解码接口返回的数据');
    }
    const { hash, ...rest } = row.audio_info;
    audioInfo = { hash: textValue(hash), ...rest };
  }
  return {
    ...row,
    album_audio_id: unsignedValue(row.album_audio_id),
    audio_id: unsignedValue(row.audio_id),
    author_name: textValue(row.author_name),
    songname: textValue(row.songname),
    audio_info: audioInfo,
  };
};

/** 对齐 Rust convert：data 既可能是分组数组，也可能是单条对象/空对象 */
const convertMatches = (bytes) => {
  const wire = decodeEnvelope(bytes);
  if (wire.errorCode === 20017) {
    fail('authentication', '账号认证无效，请重新登录', { code: 20017 });
  }
  assertSuccess(wire.status, wire.errorCode);
  const groups = Array.isArray(wire.data) ? wire.data : [wire.data];
  const matches = [];
  const extensions = [];
  for (const group of groups) {
    if (Array.isArray(group)) {
      for (const row of group) matches.push(convertMatch(row));
    } else {
      extensions.push(group);
    }
  }
  return { matches, extensions };
};

module.exports = async (params, useAxios, context = {}) => {
  try {
    const identity = identityFrom(params);
    cloudlistAccount(identity);
    const hash = textValue(params && params.hash);
    validateHash(hash);
    validateDeviceIdentity(identity);

    const time = unixSeconds();
    const body = {
      appid: Number(APPID),
      clienttime: time,
      clientver: Number(CLIENTVER),
      data: [{ hash: hash.toLowerCase() }],
      dfid: identity.dfid,
      key: keyedTime(time),
      mid: identity.mid,
      show_privilege: 0,
      show_author_alias: 0,
      show_rel_album_audio_info: 0,
      show_remarks: 0,
    };
    const response = await rawRequest({
      method: 'POST',
      url: 'https://gateway.kugou.com/v2/album_audio/audio',
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        clienttime: String(time),
        'kg-rc': '1',
        'kg-thash': '5d816a0',
        'kg-rec': '1',
        'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
        dfid: identity.dfid,
        mid: identity.mid,
        'User-Agent': DEFAULT_UA,
        'x-router': 'kmr.service.kugou.com',
      },
      data: Buffer.from(JSON.stringify(body), 'utf8'),
      signal: context && context.signal,
    });
    const bytes = receiveResponse(response);
    return { status: 200, body: convertMatches(bytes) };
  } catch (error) {
    if (error instanceof CloudApiError) {
      return { status: 502, body: error.payload };
    }
    console.log(error);
    const internal = makeError('internal', '请求失败', { code: null });
    return { status: 502, body: internal.payload };
  }
};
