import request from '@/utils/request';

export interface ClassificationCardDefinition {
  type: number;
  name: string;
  artist_id?: string;
  count?: number;
  minimum?: number;
  version?: number;
  first_id?: string;
  first_scid?: string;
}

export interface ClassificationGroupDefinition {
  title: string;
  types: number[];
  limit?: number;
}

export interface ClassificationDefinitionData {
  cards?: ClassificationCardDefinition[];
  groups?: ClassificationGroupDefinition[];
  version?: number;
  sync_seconds?: number;
  visible?: boolean;
  minimum?: number;
  /** 本地缓存附加：下次需要向服务端条件同步的截止毫秒时间戳 */
  sync_until?: number;
}

export interface ClassificationSongItem {
  id: string;
  scid?: string;
}

export interface ClassificationSongsData {
  items: ClassificationSongItem[];
  version?: number;
  name?: string;
  subtitle?: string;
}

export interface SongClassificationArtist {
  id: string;
  name: string;
}

export interface SongClassificationFact {
  id: string;
  published?: number;
  language?: string;
  year?: number;
  genre?: string;
  attributes?: string;
  bpm?: number;
  artists?: SongClassificationArtist[];
  status?: number;
}

export interface AudioExtendData {
  items: SongClassificationFact[];
}

export interface AudioCoverData {
  cover_url: string;
}

type RawRecord = Record<string, unknown>;
const recordOf = (value: unknown): RawRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as RawRecord) : {};
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const idOf = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isInteger(value) && value >= 0
      ? String(value)
      : '';
const numberOf = (value: unknown): number | undefined => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value)))
    return undefined;
  const number = Number(value);
  return Number.isFinite(number) && Number.isInteger(number) && number >= 0 ? number : undefined;
};
/** 允许负数的有符号整数（错误码、单曲状态码等可能为负值，不能折叠为成功）。 */
const signedIntOf = (value: unknown): number | undefined => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+$/.test(value))) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) && Number.isInteger(number) ? number : undefined;
};
/** BPM 允许有限正小数（如 128.5），非正数或非数值回退 undefined。 */
const bpmOf = (value: unknown): number | undefined => {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** 将上游业务错误保留为统一请求层的错误形态，便于弹窗显示服务端说明。 */
const classificationError = (message: string, body: RawRecord = {}) => {
  const error = new Error(message) as Error & { response?: { body: RawRecord } };
  error.response = { body: { ...body, error: message } };
  return error;
};
const throwIfCanceled = (signal?: AbortSignal) => {
  if (signal?.aborted) {
    const error = new Error('请求已取消') as Error & { code?: string };
    error.name = 'CanceledError';
    error.code = 'ERR_CANCELED';
    throw error;
  }
};

/** 新版上游返回原始协议包，业务校验与页面字段投影在渲染层完成。 */
const unwrapData = (response: unknown, classify = false): unknown => {
  const body = recordOf(response);
  const code = signedIntOf(body.errcode ?? body.error_code) ?? 0;
  if (signedIntOf(body.status) !== 1 || code !== 0) {
    throw classificationError(
      textOf(body.error) || textOf(body.errmsg) || textOf(body.msg) || '智能分类请求失败',
      body,
    );
  }
  const data = body.data;
  const downgrade = signedIntOf(recordOf(data).downgrade);
  if (classify && downgrade !== undefined && downgrade !== 0) {
    throw classificationError('智能分类暂不可用，请稍后重试', body);
  }
  return data ?? {};
};

/** 从接口异常对象中提取用户可读错误提示 */
export const extractClassificationErrorMessage = (error: unknown, fallback: string): string => {
  if (error && typeof error === 'object') {
    const responseBody = (error as { response?: { body?: Record<string, unknown> } }).response
      ?.body;
    if (responseBody && typeof responseBody === 'object') {
      for (const field of ['error', 'errmsg', 'msg'] as const) {
        const value = responseBody[field];
        if (typeof value === 'string' && value.trim()) {
          return value.trim();
        }
      }
    }
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim() && !/^API Error:\s*\d+$/i.test(message)) {
      return message.trim();
    }
  }
  return fallback;
};

export const getFavoriteClassificationVersion = async (
  version: number,
  signal?: AbortSignal,
): Promise<ClassificationDefinitionData> => {
  throwIfCanceled(signal);
  const res = await request.get('/youth/classify/version', {
    params: { total_ver: Math.max(0, Math.trunc(version)) },
    signal,
  });
  throwIfCanceled(signal);
  const data = recordOf(unwrapData(res, true));
  const visible = numberOf(data.is_show_catagory);
  return {
    cards: Array.isArray(data.list)
      ? data.list.map((value) => {
          const card = recordOf(value);
          const first = recordOf(card.first_song);
          return {
            type: numberOf(card.cid) ?? 0,
            name: textOf(card.name),
            artist_id: idOf(card.sid),
            count: numberOf(card.count) ?? 0,
            minimum: numberOf(recordOf(card.condition).count) ?? 0,
            version: numberOf(card.list_ver) ?? 0,
            first_id: idOf(first.mixsongid),
            first_scid: idOf(first.scid),
          };
        })
      : undefined,
    groups: Array.isArray(data.list2)
      ? data.list2.map((value) => {
          const group = recordOf(value);
          return {
            title: textOf(group.name),
            types: listOf(group.cids).map((type) => numberOf(type) ?? 0),
            limit: numberOf(group.max_card_count),
          };
        })
      : undefined,
    version: numberOf(data.total_ver) ?? 0,
    sync_seconds: numberOf(data.next_sync_time) ?? 0,
    visible: visible === undefined ? undefined : visible !== 0,
    minimum: numberOf(data.min_card_count) ?? 0,
  };
};

export const getFavoriteClassificationSongs = async (
  cid: number,
  name: string,
  signal?: AbortSignal,
): Promise<ClassificationSongsData> => {
  let offset = 0;
  let version: number | undefined;
  const items: ClassificationSongItem[] = [];
  // 上游单页接口负责签名；这里保留 Next 的跨页版本校验与整张卡片原子发布。
  // 不用 all=true：上游全页模式不能检测混合版本，达到分页上限也会返回未完成前缀。
  for (let page = 0; page < 199; page += 1) {
    throwIfCanceled(signal);
    const res = await request.get('/youth/classify/songs', {
      params: { cid: Math.trunc(cid), name, offset, pagesize: 100 },
      signal,
    });
    throwIfCanceled(signal);
    const data = recordOf(unwrapData(res, true));
    const pageVersion = numberOf(data.list_ver);
    if (version !== undefined && pageVersion !== undefined && version !== pageVersion) {
      throw classificationError('分类歌曲已更新，请重试');
    }
    version ??= pageVersion;
    for (const value of listOf(data.songs)) {
      const song = recordOf(value);
      items.push({ id: idOf(song.mixsongid), scid: idOf(song.scid) });
    }
    if (numberOf(data.has_more) !== 1) {
      return {
        items,
        version: version ?? 0,
        name: textOf(data.name),
        subtitle: textOf(data.name2),
      };
    }
    const next = numberOf(data.offset);
    if (next === undefined || next <= offset) {
      throw classificationError('分类歌曲分页未前进，请重试');
    }
    offset = next;
  }
  throw classificationError('分类歌曲超出分页上限');
};

export const getFavoriteAudioExtend = async (
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<AudioExtendData> => {
  if (ids.length === 0 || ids.length > 50) {
    throw classificationError('歌曲扩展信息每次需要 1 至 50 个歌曲 ID');
  }
  throwIfCanceled(signal);
  const res = await request.get('/youth/audio/extend', {
    params: { ids: ids.join(',') },
    signal,
  });
  throwIfCanceled(signal);
  const data = unwrapData(res);
  return {
    items: listOf(data).map((value) => {
      const row = recordOf(value);
      const base = recordOf(row.base);
      const yearText = textOf(base.publish_date).split('-')[0];
      return {
        id: idOf(base.album_audio_id),
        published: numberOf(base.is_publish) ?? 0,
        language: textOf(base.language),
        year: numberOf(yearText) ?? 0,
        genre: idOf(recordOf(row.tagmap).genre0) || '0',
        attributes: idOf(recordOf(row.ipmap).attr0) || '0',
        bpm: bpmOf(recordOf(row.extra).bpm) ?? 0,
        artists: listOf(row.authors).map((author) => {
          const artist = recordOf(recordOf(author).base);
          return { id: idOf(artist.author_id), name: textOf(artist.author_name) };
        }),
        status: signedIntOf(row.__status) ?? 1,
      };
    }),
  };
};

export const getFavoriteAudioCover = async (
  id: string,
  signal?: AbortSignal,
): Promise<AudioCoverData> => {
  throwIfCanceled(signal);
  const res = await request.get('/youth/audio/cover', {
    params: { album_audio_id: id },
    signal,
  });
  throwIfCanceled(signal);
  const data = recordOf(unwrapData(res));
  const albumCover = textOf(recordOf(data.album).cover);
  const artistCover = listOf(data.authors)
    .map((author) => textOf(recordOf(author).avatar))
    .find(Boolean);
  return { cover_url: albumCover || artistCover || '' };
};
