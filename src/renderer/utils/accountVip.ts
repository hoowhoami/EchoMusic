export interface VipProduct {
  product_type?: string;
  busi_type?: string;
  is_vip?: number | string | boolean;
  is_paid_vip?: number | string | boolean;
  y_type?: number | string;
  vip_begin_time?: string | number;
  vip_end_time?: string | number;
  vip_limit_quota?: unknown;
  [key: string]: unknown;
}

export interface AccountVipInfo {
  vip_type?: number | string;
  user_type?: number | string;
  svip_level?: number | string | null;
  svip_score?: number | string | null;
  user_y_type?: number | string | null;
  vip_begin_time?: string | number;
  vip_end_time?: string | number;
  su_vip_begin_time?: string | number;
  su_vip_end_time?: string | number;
  busi_vip?: VipProduct[];
  [key: string]: unknown;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const readText = (value: unknown): string =>
  value === undefined || value === null ? '' : String(value).trim();

const readOptionalInt = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) && Number.isInteger(number) ? number : null;
};

/** Next/Rust numeric::boolean: 0=false, 1=true, other codes stay unknown. */
const readOptionalFlag = (value: unknown): boolean | null => {
  if (value === true || value === false) return value;
  const number = readOptionalInt(value);
  return number === 0 ? false : number === 1 ? true : null;
};

export type ProfileMembershipKind = 'super' | 'deluxe' | 'concept' | 'music';

export interface ProfileMembershipEntry {
  kind: ProfileMembershipKind;
  label: string;
  annualLabel: string;
  annual: boolean | null;
  paidLabel: string;
  beginsAt: string;
  expiresAt: string;
  expires: string;
}

export interface BatchVipProduct {
  business: string;
  product: string;
  active: boolean | null;
  activeCode: number | null;
  paid: boolean | null;
  paidCode: number | null;
  yearCode: number | null;
}

export interface MembershipGrowthState {
  membershipGrade: number;
  membershipScore: number;
  conceptMembershipStatus: string;
  conceptDailyQuota: number;
  annualMembershipType: string;
}

const DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/;

const parseDateParts = (value: unknown) => {
  const text = readText(value);
  const match = DATE_TIME_PATTERN.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  )
    return null;
  const pad = (part: number) => String(part).padStart(2, '0');
  return {
    date: `${year}-${pad(month)}-${pad(day)}`,
    time: `${pad(hour)}:${pad(minute)}`,
  };
};

/** 对齐 Next AccountService：ISO 时间输出 yyyy-MM-dd HH:mm，缺失为 --。 */
export const formatVipDateTime = (value: unknown): string => {
  const raw = readText(value);
  const parts = parseDateParts(raw);
  if (parts) return `${parts.date} ${parts.time}`;
  return raw || '--';
};

/** 对齐 Next AccountService：可解析的到期日输出 yyyy-MM-dd 到期，否则视为已开通。 */
export const formatVipExpiryDate = (value: unknown): string => {
  const parts = parseDateParts(value);
  return parts ? `${parts.date} 到期` : '已开通';
};

export const parseBatchVipProducts = (
  payload: unknown,
  userId: string | number,
): BatchVipProduct[] => {
  const target = readText(userId);
  if (!target) return [];
  const body = record(payload);
  const data = body.data !== undefined && body.data !== null ? body.data : body;
  let rows: unknown[] = [];
  if (Array.isArray(data)) {
    const entry = data.find((item) => readText(record(item).user_id) === target);
    const products = entry ? record(entry).products : undefined;
    rows = Array.isArray(products) ? products : [];
  } else {
    const dataRecord = record(data);
    const busi = dataRecord.busi_vip ?? body.busi_vip;
    const busiRecord = record(busi);
    const value = busiRecord[target];
    rows = Array.isArray(value) ? value : [];
  }
  return rows.map((item) => {
    const product = record(item);
    const activeCode = readOptionalInt(product.is_vip);
    const paidCode = readOptionalInt(product.is_paid_vip);
    const yearCode = readOptionalInt(product.y_type);
    return {
      business: readText(product.busi_type ?? product.business),
      product: readText(product.product_type ?? product.product),
      active: readOptionalFlag(product.is_vip ?? product.active),
      activeCode,
      paid: readOptionalFlag(product.is_paid_vip ?? product.paid),
      paidCode,
      yearCode: yearCode ?? readOptionalInt(product.year_code),
    };
  });
};

/** Next AccountService paymentMarker：仅批量会员接口提供概念版付费分类。 */
export const findBatchPaymentMarker = (
  products: readonly BatchVipProduct[],
  productType: string,
): boolean | null => {
  for (const product of products) {
    if (
      product.business === 'concept' &&
      product.product === productType &&
      product.active === true
    ) {
      return typeof product.paid === 'boolean' ? product.paid : null;
    }
  }
  return null;
};

/** KugouYoung 5.1.9: n.b(user_type) is Super VIP; UserInfoFragment.ee(vip_type=6) is Deluxe VIP. */
export const getAccountVipStatus = (value: unknown) => {
  const info = record(value);
  const userType = Number(info.user_type);
  const products = Array.isArray(info.busi_vip) ? info.busi_vip.map(record) : [];
  const activeProduct = (type: string): VipProduct | undefined =>
    products.find((product) => product.product_type === type && Number(product.is_vip) === 1) as
      VipProduct | undefined;
  return {
    superVip: Number.isInteger(userType) && userType >= 0 && (userType & 16) !== 0,
    deluxeVip: Number(info.vip_type) === 6,
    conceptVip: activeProduct('svip'),
    musicVip: activeProduct('tvip'),
  };
};

export const getPrimaryVipBadge = (status: ReturnType<typeof getAccountVipStatus>) => {
  if (status.superVip) return { kind: 'super', label: '超级VIP' };
  if (status.deluxeVip) return { kind: 'deluxe', label: '豪华VIP' };
  if (status.conceptVip) return { kind: 'concept', label: '概念VIP' };
  if (status.musicVip) return { kind: 'music', label: '畅听VIP' };
  return null;
};

const vipProductList = (info: Record<string, unknown>) => {
  const items = Array.isArray(info.busi_vip) ? info.busi_vip : [];
  return items.map(record).map((raw) => {
    const business = readText(raw.busi_type ?? raw.business);
    return {
      raw,
      // get_union_vip 查询本身限定 busi_type=concept，缺字段时按概念版处理以兼容旧响应。
      business: business || 'concept',
      product: readText(raw.product_type ?? raw.product),
    };
  });
};

const productQuotaTotal = (raw: Record<string, unknown>): number | null => {
  const quota = raw.vip_limit_quota;
  if (quota !== undefined && quota !== null && typeof quota === 'object' && !Array.isArray(quota)) {
    const total = record(quota).total;
    if (total !== undefined && total !== null) return readOptionalInt(total);
  }
  const direct = readOptionalInt(quota);
  if (direct !== null) return direct;
  return readOptionalInt(raw.daily_quota);
};

/** 对齐 Next AccountService::applyMembership 的会员卡列表与展示口径。 */
export const buildProfileMemberships = (
  vipInfo: unknown,
  batchProducts: readonly BatchVipProduct[],
): ProfileMembershipEntry[] => {
  const info = record(vipInfo);
  const entries: ProfileMembershipEntry[] = [];
  const append = (
    kind: ProfileMembershipKind,
    label: string,
    begin: unknown,
    expiry: unknown,
    annualLabel: string,
    paidLabel = '',
  ) => {
    entries.push({
      kind,
      label,
      annualLabel,
      annual: annualLabel ? annualLabel === '年费' : null,
      paidLabel,
      beginsAt: formatVipDateTime(begin),
      expiresAt: formatVipDateTime(expiry),
      expires: formatVipExpiryDate(expiry),
    });
  };
  const annualCode = readOptionalInt(info.user_y_type) ?? -1;
  const superAnnual =
    annualCode === 21
      ? '年费'
      : annualCode === 0 || annualCode === 5 || annualCode === 13
        ? '非年费'
        : '';
  const deluxeAnnual =
    annualCode === 5 || annualCode === 13 ? '年费' : annualCode === 0 ? '非年费' : '';
  const userType = readOptionalInt(info.user_type) ?? 0;
  if ((userType & 16) !== 0) {
    append('super', '超级VIP', info.su_vip_begin_time, info.su_vip_end_time, superAnnual);
  }
  if (readOptionalInt(info.vip_type) === 6) {
    append('deluxe', '豪华VIP', info.vip_begin_time, info.vip_end_time, deluxeAnnual);
  }
  for (const { raw, business, product } of vipProductList(info)) {
    if (business !== 'concept') continue;
    if (readOptionalFlag(raw.is_vip ?? raw.active) !== true) continue;
    const yearCode = readOptionalInt(raw.y_type ?? raw.year_code);
    const yearLabel = yearCode === 1 ? '年费' : yearCode === 0 ? '非年费' : '';
    const paid = findBatchPaymentMarker(batchProducts, product);
    const paidLabel = typeof paid === 'boolean' ? (paid ? '付费会员' : '试用 / 赠送') : '';
    const begin = raw.vip_begin_time ?? raw.begins_at;
    const expiry = raw.vip_end_time ?? raw.expires_at;
    if (product === 'svip') {
      append('concept', '概念会员', begin, expiry, yearLabel, paidLabel);
    } else if (product === 'tvip') {
      append('music', '畅听会员', begin, expiry, yearLabel, paidLabel);
    }
  }
  return entries;
};

/** 对齐 Next AccountService::applyMembershipGrowth 的成长值/会员状态口径。 */
export const buildMembershipGrowth = (
  vipInfo: unknown,
  batchProducts: readonly BatchVipProduct[],
): MembershipGrowthState => {
  const info = record(vipInfo);
  const annualCode = readOptionalInt(info.user_y_type);
  let annualMembershipType = '';
  if (annualCode === 0) annualMembershipType = '非年费';
  else if (annualCode === 5 || annualCode === 13) annualMembershipType = '年费VIP';
  else if (annualCode === 21) annualMembershipType = '年费超级VIP';

  let conceptMembershipStatus = '';
  let conceptDailyQuota = -1;
  for (const { raw, business, product } of vipProductList(info)) {
    if (business !== 'concept' || product !== 'svip') continue;
    conceptDailyQuota = productQuotaTotal(raw) ?? -1;
    const paid = findBatchPaymentMarker(batchProducts, 'svip');
    const active = readOptionalFlag(raw.is_vip ?? raw.active);
    if (active === false) conceptMembershipStatus = '未开通';
    else if (active === null) conceptMembershipStatus = '未确认';
    else if (typeof paid !== 'boolean') conceptMembershipStatus = '已开通';
    else if (!paid) conceptMembershipStatus = '试用 / 赠送会员';
    else {
      const yearCode = readOptionalInt(raw.y_type ?? raw.year_code);
      if (yearCode === 1) conceptMembershipStatus = '付费会员 · 年费';
      else if (yearCode === 0) conceptMembershipStatus = '付费会员 · 非年费';
      else conceptMembershipStatus = '付费会员';
    }
    break;
  }
  return {
    membershipGrade: readOptionalInt(info.svip_level) ?? -1,
    membershipScore: readOptionalInt(info.svip_score) ?? -1,
    conceptMembershipStatus: conceptMembershipStatus || '未确认',
    conceptDailyQuota,
    annualMembershipType: annualMembershipType || '未确认',
  };
};
