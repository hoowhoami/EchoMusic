// 云盘上传专用歌曲搜索（对齐 EchoMusicNext echo-api 的 search song 转换）。
// 返回 { page: { page, page_size, total, items } }，候选字段与 Next SearchSong 对齐。
const {
  APPID,
  CLIENTVER,
  DEFAULT_UA,
  CloudApiError,
  makeError,
  fail,
  textValue,
  unsignedValue,
  listValue,
  decodeEnvelope,
  assertSuccess,
  validateDeviceIdentity,
  androidSignature,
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

/**
 * 对齐 search_text.rs 的 parse：仅剥除服务端 <em> 标记并解码常见实体，
 * 其余文本（含未知标签）原样保留。
 */
const parseSearchText = (input) => {
  let rest = String(input || '');
  let output = '';
  while (rest.length > 0) {
    if (rest.startsWith('<em>')) {
      rest = rest.slice(4);
      continue;
    }
    if (rest.startsWith('</em>')) {
      rest = rest.slice(5);
      continue;
    }
    if (rest.startsWith('&')) {
      const tail = rest.slice(1);
      const end = tail.indexOf(';');
      if (end > 0) {
        const value = tail.slice(0, end);
        let decoded = null;
        if (value === 'amp') decoded = '&';
        else if (value === 'lt') decoded = '<';
        else if (value === 'gt') decoded = '>';
        else if (value === 'quot') decoded = '"';
        else if (value === 'apos' || value === '#39') decoded = "'";
        else if (value === 'nbsp') decoded = '\u00a0';
        else if (/^#x[0-9a-fA-F]+$/.test(value)) {
          const code = parseInt(value.slice(2), 16);
          if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) decoded = String.fromCodePoint(code);
        } else if (/^#[0-9]+$/.test(value)) {
          const code = parseInt(value.slice(1), 10);
          if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) decoded = String.fromCodePoint(code);
        }
        if (decoded !== null) {
          output += decoded;
          rest = tail.slice(end + 1);
          continue;
        }
      }
    }
    const codePoint = rest.codePointAt(0);
    const char = String.fromCodePoint(codePoint);
    output += char;
    rest = rest.slice(char.length);
  }
  return output;
};

/** 分页列表转换（WirePage：lists 支持 null/空对象视为空数组） */
const readWirePage = (data) => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail('decode', '无法解码接口返回的数据');
  }
  const lists = listValue(data.lists);
  if (lists === null) fail('decode', '无法解码接口返回的数据');
  return {
    page: unsignedValue(data.page),
    pageSize: unsignedValue(data.pagesize),
    total: unsignedValue(data.total),
    lists,
  };
};

/** 单条搜索结果转换（对齐 SearchSong / SongSummary 字段与宽松缺省） */
const convertSong = (row) => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    fail('decode', '无法解码接口返回的数据');
  }
  const singersRaw = listValue(row.Singers);
  if (singersRaw === null) fail('decode', '无法解码接口返回的数据');
  const artists = singersRaw.map((singer) => {
    if (!singer || typeof singer !== 'object' || Array.isArray(singer)) {
      fail('decode', '无法解码接口返回的数据');
    }
    return { id: unsignedValue(singer.id), name: parseSearchText(textValue(singer.name)) };
  });
  const durationSeconds = unsignedValue(row.Duration);
  const durationMs =
    durationSeconds !== null && Number.isSafeInteger(durationSeconds * 1000)
      ? durationSeconds * 1000
      : null;
  return {
    id: textValue(row.MixSongID),
    hash: textValue(row.FileHash),
    title: parseSearchText(textValue(row.SongName)),
    artists,
    album_id: textValue(row.AlbumID),
    album_title: parseSearchText(textValue(row.AlbumName)),
    duration_ms: durationMs,
    audio_id: unsignedValue(row.Audioid),
    cover_url: '',
    privilege: null,
  };
};

const convertSearch = (bytes) => {
  const wire = decodeEnvelope(bytes);
  assertSuccess(wire.status, wire.errorCode);
  const page = readWirePage(wire.data);
  return {
    page: page.page,
    page_size: page.pageSize,
    total: page.total,
    items: page.lists.map(convertSong),
  };
};

module.exports = async (params, useAxios, context = {}) => {
  try {
    const keyword = textValue(params && params.keyword);
    const page = Number(params && params.page);
    const pageSize = Number(params && params.page_size);
    if (
      !keyword.trim() ||
      !Number.isInteger(page) ||
      page < 1 ||
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 100
    ) {
      fail('input', '搜索关键词或分页参数无效');
    }
    const identity = identityFrom(params);
    validateDeviceIdentity(identity);

    const timestamp = String(unixSeconds());
    // 对齐 send_endpoint(cloud=false, clear_defaults=false)：默认参数 + 端点参数覆盖
    const query = {
      appid: APPID,
      clienttime: timestamp,
      dfid: identity.dfid,
      mid: identity.mid,
      uuid: '-',
      ...(identity.token ? { token: identity.token } : {}),
      keyword,
      page: String(page),
      pagesize: String(pageSize),
      platform: 'AndroidFilter',
      iscorrection: '1',
      userid: String(identity.userid),
      clientver: '201',
      privilegefilter: '0',
      area_code: '1',
      dopicfull: '1',
      tag: 'em',
    };
    query.signature = androidSignature(query, null);
    const response = await rawRequest({
      method: 'GET',
      url: 'https://gateway.kugou.com/v2/search/song',
      params: query,
      headers: {
        'User-Agent': DEFAULT_UA,
        dfid: identity.dfid,
        mid: identity.mid,
        clienttime: timestamp,
        'x-router': 'complexsearch.kugou.com',
      },
      signal: context && context.signal,
    });
    const bytes = receiveResponse(response);
    return { status: 200, body: convertSearch(bytes) };
  } catch (error) {
    if (error instanceof CloudApiError) {
      return { status: 502, body: error.payload };
    }
    console.log(error);
    const internal = makeError('internal', '请求失败', { code: null });
    return { status: 502, body: internal.payload };
  }
};
