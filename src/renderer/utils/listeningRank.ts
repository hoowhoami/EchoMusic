/**
 * 概念版听歌等级榜（/youth/listen/level/rank）数据规范化与展示口径。
 * 字段映射与显示规则对齐 EchoMusicNext ListeningRankService / ListeningRankModel。
 */

export interface ConceptListeningRankEntry {
  userId: string;
  rank: string;
  nickname: string;
  avatarUrl: string;
  speed: string;
  points: string;
}

export interface ConceptListeningRankSummary {
  userId: number | null;
  rankType: number | null;
  rank: number | null;
  rankPercent: number | null;
  rankDistance: number | null;
  periodPoints: number | null;
  listeningSpeed: number | null;
  grade: number | null;
  gradePoints: number | null;
  currentPoints: number | null;
  nextGrade: number | null;
  nextGradePoints: number | null;
  remainingMinutes: number | null;
  listeningMinutes: number | null;
  provinceName: string;
  cityName: string;
  total: number | null;
  registeredAt: string;
  speedTiers: Record<string, number | null>;
}

export interface ConceptListeningRankPage {
  summary: ConceptListeningRankSummary;
  entries: ConceptListeningRankEntry[];
}

export interface ConceptListeningRankGrowthView {
  known: boolean;
  level: string;
  progressKnown: boolean;
  progress: number;
  points: string;
  remaining: string;
  duration: string;
  age: string;
  boosted: boolean;
  speed: string;
  tiers: string;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const readText = (value: unknown): string =>
  value === undefined || value === null ? '' : String(value).trim();

const readOptionalNumber = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const readOptionalInt = (value: unknown): number | null => {
  const number = readOptionalNumber(value);
  return number !== null && Number.isInteger(number) ? number : null;
};

const localeNumber = (value: number | null): string =>
  value === null ? '—' : value.toLocaleString();

const formatGeneralNumber = (value: number, significantDigits: number): string =>
  String(Number(value.toPrecision(significantDigits)));

/** Next ListeningRankService speed()/ListeningRankModel: 正值输出 g3 倍率，加 × 后缀。 */
export const formatListeningSpeed = (value: unknown): string => {
  const number = readOptionalNumber(value);
  return number !== null && number > 0 ? `${formatGeneralNumber(number, 3)}×` : '';
};

const formatRankDuration = (minutes: number): string => {
  const hours = minutes / 60;
  const rounded = Number.isInteger(hours) ? hours : Number(hours.toFixed(0));
  return `${rounded.toLocaleString()} 小时`;
};

/** Next 概念版成长乐龄：按注册日期到当前日期的整月数，输出「X 年 Y 个月」。 */
export const formatListeningRankAge = (registeredAt: unknown, now = new Date()): string => {
  const text = readText(registeredAt);
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return '—';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    !Number.isFinite(now.getTime())
  )
    return '—';
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const registered = Date.UTC(year, month - 1, day);
  if (registered > today) return '—';
  const addMonths = (offset: number) => {
    const first = new Date(Date.UTC(year, month - 1 + offset, 1));
    const targetYear = first.getUTCFullYear();
    const targetMonth = first.getUTCMonth();
    const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    return Date.UTC(targetYear, targetMonth, Math.min(day, lastDay));
  };
  let months = (now.getFullYear() - year) * 12 + (now.getMonth() + 1 - month);
  if (addMonths(months) > today) months -= 1;
  const years = Math.floor(months / 12);
  const rest = months % 12;
  return `${years} 年 ${rest} 个月`;
};

export const normalizeListeningRankPage = (payload: unknown): ConceptListeningRankPage => {
  const body = asRecord(payload);
  const data = asRecord(body.data !== undefined && body.data !== null ? body.data : payload);
  const speedTiers: Record<string, number | null> = {};
  for (const [key, value] of Object.entries(asRecord(data.p_speed_info))) {
    speedTiers[key] = readOptionalNumber(value);
  }
  const rows = Array.isArray(data.rank_list) ? data.rank_list : [];
  const entries: ConceptListeningRankEntry[] = rows.map((row) => {
    const entry = asRecord(row);
    const rank = readOptionalInt(entry.rank);
    const points = readOptionalInt(entry.point);
    return {
      userId: readText(entry.userid),
      rank: rank !== null ? String(rank) : '—',
      nickname: readText(entry.nickname) || '未提供昵称',
      avatarUrl: readText(entry.pic),
      speed: formatListeningSpeed(entry.p_speed),
      points: localeNumber(points),
    };
  });
  return {
    summary: {
      userId: readOptionalInt(data.userid),
      rankType: readOptionalInt(data.rank_type),
      rank: readOptionalInt(data.rank),
      rankPercent: readOptionalNumber(data.rank_percent),
      rankDistance: readOptionalInt(data.rank_distance),
      periodPoints: readOptionalInt(data.point),
      listeningSpeed: readOptionalNumber(data.p_speed),
      grade: readOptionalInt(data.p_grade),
      gradePoints: readOptionalInt(data.p_grade_point),
      currentPoints: readOptionalInt(data.p_current_point),
      nextGrade: readOptionalInt(data.p_next_grade),
      nextGradePoints: readOptionalInt(data.p_next_grade_point),
      remainingMinutes: readOptionalInt(data.p_remain_grade_min),
      listeningMinutes: readOptionalInt(data.duration),
      provinceName: readText(data.province_name),
      cityName: readText(data.city_name),
      total: readOptionalInt(data.total),
      registeredAt: readText(data.reg_time),
      speedTiers,
    },
    entries,
  };
};

/** 概念版排行榜三个分类标签：全球年榜 / {省}月榜 / {市}周榜。 */
export const listeningRankLabels = (growth: ConceptListeningRankSummary | null): string[] => {
  const province = growth?.provinceName ?? '';
  const city = growth?.cityName ?? '';
  return ['全球年榜', province ? `${province}月榜` : '省月榜', city ? `${city}周榜` : '市周榜'];
};

export const listeningRankOwnRank = (summary: ConceptListeningRankSummary | null): string => {
  if (!summary) return '—';
  if (summary.rank !== null && summary.rank > 0) {
    return `第 ${summary.rank.toLocaleString()} 名`;
  }
  if (summary.rankPercent !== null) {
    return `TOP ${formatGeneralNumber(summary.rankPercent, 5)}%`;
  }
  return '—';
};

export const listeningRankOwnPoints = (summary: ConceptListeningRankSummary | null): string =>
  localeNumber(summary?.periodPoints ?? null);

export const buildListeningRankGrowth = (
  summary: ConceptListeningRankSummary | null,
  now = new Date(),
): ConceptListeningRankGrowthView => {
  if (!summary) {
    return {
      known: false,
      level: '—',
      progressKnown: false,
      progress: 0,
      points: '— / —',
      remaining: '',
      duration: '—',
      age: '—',
      boosted: false,
      speed: '',
      tiers: '',
    };
  }
  const known = summary.grade !== null;
  const points = summary.currentPoints;
  const start = summary.gradePoints;
  const target = summary.nextGradePoints;
  const progressKnown = points !== null && start !== null && target !== null && target > start;
  const progress = progressKnown
    ? Math.min(1, Math.max(0, (points - start) / (target - start)))
    : 0;
  const tiers = Object.values(summary.speedTiers)
    .map((value) => formatListeningSpeed(value))
    .filter(Boolean)
    .join(' / ');
  return {
    known,
    level: known ? `Lv.${summary.grade!.toLocaleString()}` : '—',
    progressKnown,
    progress,
    points: `${localeNumber(points)} / ${localeNumber(target)}`,
    remaining:
      summary.remainingMinutes !== null && summary.nextGrade !== null
        ? `再听 ${summary.remainingMinutes.toLocaleString()} 分钟升至 Lv.${summary.nextGrade.toLocaleString()}`
        : '',
    duration:
      summary.listeningMinutes !== null ? formatRankDuration(summary.listeningMinutes) : '—',
    age: formatListeningRankAge(summary.registeredAt, now),
    boosted: (summary.listeningSpeed ?? 0) > 1,
    speed: formatListeningSpeed(summary.listeningSpeed),
    tiers,
  };
};

export const listeningRankHasNext = (
  summary: ConceptListeningRankSummary | null,
  page: number,
  lastCount: number,
): boolean => {
  if (!lastCount) return false;
  if (summary?.total !== null && summary?.total !== undefined) {
    return page * 30 < summary.total;
  }
  return lastCount === 30;
};
