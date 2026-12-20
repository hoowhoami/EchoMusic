export interface SongExponentBase {
  date: string;
  rank: number | null;
  rankDiff: number | null;
  exponent: number | null;
  exponentDiff: number | null;
  listenerNum: number | null;
  listenerNumIncr: number | null;
}

export interface SongExponentRank {
  key: string;
  name: string;
  highestRank: number | null;
  rankTimes: number | null;
  history: Array<{ key: string; date: string; rank: number }>;
}

export interface SongExponentPoint {
  date: string;
  exponent: number;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const number = (value: unknown): number | null => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
};
const nonnegative = (value: unknown) => {
  const result = number(value);
  return result !== null && result >= 0 ? result : null;
};
const positive = (value: unknown) => {
  const result = number(value);
  return result !== null && result > 0 ? result : null;
};

/** 业务错误与有效空数据分开处理，不能把缺失值显示成零。 */
const responseData = (value: unknown): Record<string, unknown> => {
  const payload = record(value);
  const code = payload?.errcode ?? payload?.error_code ?? payload?.err_code;
  if (!payload || Number(payload.status) !== 1 || (code != null && Number(code) !== 0)) {
    throw new Error('歌曲指数数据加载失败');
  }
  return record(payload.data) ?? {};
};

/** 指数的时间戳按北京时间的自然日转换，避免客户端时区改变曲线日期。 */
export const songExponentDate = (value: unknown): string => {
  const raw = text(value);
  if (/^[1-9]\d{3}-\d{2}-\d{2}/.test(raw)) {
    const date = raw.slice(0, 10);
    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
      ? date
      : '';
  }
  const timestamp = number(value);
  if (timestamp === null || timestamp <= 0) return '';
  const date = new Date((timestamp < 1e12 ? timestamp * 1000 : timestamp) + 8 * 60 * 60 * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
};

export const parseSongExponentBase = (payload: unknown): SongExponentBase | null => {
  const data = responseData(payload);
  const result: SongExponentBase = {
    date: songExponentDate(data.date),
    rank: positive(data.rank),
    rankDiff: number(data.rank_diff),
    exponent: nonnegative(data.exponent),
    exponentDiff: number(data.exponent_diff),
    listenerNum: nonnegative(data.listener_num),
    listenerNumIncr: number(data.listener_num_incr),
  };
  return result.rank !== null || result.exponent !== null || result.listenerNum !== null
    ? result
    : null;
};

export const parseSongExponentTrend = (payload: unknown): SongExponentPoint[] => {
  const data = responseData(payload);
  const points = new Map<string, SongExponentPoint>();
  for (const value of list(data.lists)) {
    const item = record(value);
    const date = songExponentDate(item?.date);
    const exponent = nonnegative(item?.exponent);
    if (date && exponent !== null) points.set(date, { date, exponent });
  }
  return [...points.values()].sort((a, b) => a.date.localeCompare(b.date));
};

export const parseSongExponentRanks = (payload: unknown): SongExponentRank[] => {
  const data = responseData(payload);
  // 自定义统计组没有有效榜单时不生成空卡片；只读取与普通榜单相同的公开字段。
  const custom = list(data.custom_list).flatMap((value) => {
    const item = record(value);
    return item?.rank_name ? [item] : list(item?.stats_list);
  });
  const ranks = new Map<string, SongExponentRank>();
  for (const value of [...list(data.normal_list), ...custom]) {
    const item = record(value);
    const name = text(item?.rank_name);
    if (!item || !name) continue;
    const key = `${item.rank_id ?? ''}:${name}`;
    const history = new Map<string, SongExponentRank['history'][number]>();
    for (const value of list(item.rank_sort_list)) {
      const entry = record(value);
      const date = songExponentDate(entry?.publish_date);
      const rank = positive(entry?.sort);
      if (!date || rank === null) continue;
      const key = `${entry?.cid ?? ''}:${date}:${rank}`;
      history.set(key, { key, date, rank });
    }
    ranks.set(key, {
      key,
      name,
      highestRank: positive(item.highest_rank),
      rankTimes: nonnegative(item.rank_times),
      history: [...history.values()].sort((a, b) => b.date.localeCompare(a.date)),
    });
  }
  return [...ranks.values()];
};

export const formatSongExponentNumber = (value: number | null, decimals = 0): string =>
  value === null ? '—' : value.toLocaleString('zh-CN', { maximumFractionDigits: decimals });

export const formatSongListenerCount = (value: number | null): string => {
  if (value === null) return '—';
  if (value >= 1e8) return `${(value / 1e8).toFixed(1)} 亿`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)} 万`;
  return formatSongExponentNumber(value);
};

/** SVG 使用真实日期间隔；零值、单点和等值曲线都保持有限坐标。 */
export const createSongExponentChart = (points: readonly SongExponentPoint[]) => {
  // 绘图区占满整个图表宽度，左右各留 8 避免端点描边被裁切。
  const left = 8;
  const right = 792;
  const top = 20;
  const bottom = 240;
  const max = Math.max(1, ...points.map((point) => point.exponent));
  const magnitude = 10 ** Math.floor(Math.log10(max / 4));
  const step = Math.ceil(max / 4 / magnitude) * magnitude;
  const ceiling = step * 4;
  const start = points.length ? Date.parse(points[0].date) : 0;
  const end = points.length ? Date.parse(points[points.length - 1].date) : 0;
  const dots = points.map((point) => ({
    ...point,
    x:
      start === end
        ? (left + right) / 2
        : left + ((Date.parse(point.date) - start) / (end - start)) * (right - left),
    y: bottom - (point.exponent / ceiling) * (bottom - top),
  }));
  const line = dots.map((point, index) => `${index ? 'L' : 'M'} ${point.x} ${point.y}`).join(' ');
  const area = dots.length
    ? `${line} L ${dots[dots.length - 1].x} ${bottom} L ${dots[0].x} ${bottom} Z`
    : '';
  const ticks = Array.from({ length: 5 }, (_, index) => ({
    value: step * index,
    y: bottom - (index / 4) * (bottom - top),
  }));
  const labels = dots.filter(
    (_, index) =>
      dots.length <= 7 ||
      index === dots.length - 1 ||
      index % Math.ceil((dots.length - 1) / 6) === 0,
  );
  return { dots, line, area, ticks, labels };
};
