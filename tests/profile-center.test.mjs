import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildMembershipGrowth,
  buildProfileMemberships,
  findBatchPaymentMarker,
  formatVipDateTime,
  formatVipExpiryDate,
  parseBatchVipProducts,
} from '../src/renderer/utils/accountVip.ts';
import {
  buildListeningRankGrowth,
  formatListeningRankAge,
  formatListeningSpeed,
  listeningRankHasNext,
  listeningRankLabels,
  listeningRankOwnPoints,
  listeningRankOwnRank,
  normalizeListeningRankPage,
} from '../src/renderer/utils/listeningRank.ts';

const batchResponse = (rows) => ({
  status: 1,
  data: { busi_vip: { 900001: rows } },
});

test('batch vip products keep concept active/paid codes and unknown values', () => {
  const products = parseBatchVipProducts(
    batchResponse([
      {
        busi_type: 'concept',
        product_type: 'svip',
        is_vip: 1,
        is_paid_vip: 1,
        y_type: 1,
      },
      { busi_type: 'concept', product_type: 'tvip', is_vip: '1', is_paid_vip: 0 },
      { busi_type: 'other', product_type: 'svip', is_vip: 1, is_paid_vip: 99 },
    ]),
    '900001',
  );
  assert.deepEqual(products, [
    {
      business: 'concept',
      product: 'svip',
      active: true,
      activeCode: 1,
      paid: true,
      paidCode: 1,
      yearCode: 1,
    },
    {
      business: 'concept',
      product: 'tvip',
      active: true,
      activeCode: 1,
      paid: false,
      paidCode: 0,
      yearCode: null,
    },
    {
      business: 'other',
      product: 'svip',
      active: true,
      activeCode: 1,
      paid: null,
      paidCode: 99,
      yearCode: null,
    },
  ]);
  assert.equal(findBatchPaymentMarker(products, 'svip'), true);
  assert.equal(findBatchPaymentMarker(products, 'tvip'), false);
  assert.equal(parseBatchVipProducts({ data: { busi_vip: { 2: [] } } }, '1').length, 0);
});

test('membership cards follow Next annual/paid/expiry display rules', () => {
  const vip = {
    user_type: 29,
    vip_type: 6,
    user_y_type: 13,
    su_vip_begin_time: '2026-01-06T00:00:00',
    su_vip_end_time: '2028-01-06T00:00:00',
    vip_begin_time: '2025-01-02 08:30:00',
    vip_end_time: '2030-01-02T00:00:00',
    busi_vip: [
      {
        busi_type: 'concept',
        product_type: 'svip',
        is_vip: 1,
        y_type: 1,
        vip_begin_time: '2025-04-09T01:57:58',
        vip_end_time: '2029-04-09T01:57:58',
      },
      { busi_type: 'concept', product_type: 'tvip', is_vip: 1, y_type: 0 },
      { busi_type: 'concept', product_type: 'tvip', is_vip: 0 },
    ],
  };
  const cards = buildProfileMemberships(vip, [
    {
      business: 'concept',
      product: 'svip',
      active: true,
      activeCode: 1,
      paid: true,
      paidCode: 1,
      yearCode: 1,
    },
    {
      business: 'concept',
      product: 'tvip',
      active: true,
      activeCode: 1,
      paid: false,
      paidCode: 0,
      yearCode: 0,
    },
  ]);
  assert.deepEqual(
    cards.map((card) => card.kind),
    ['super', 'deluxe', 'concept', 'music'],
  );
  const byKind = Object.fromEntries(cards.map((card) => [card.kind, card]));
  assert.equal(byKind.super.annualLabel, '非年费');
  assert.equal(byKind.super.annual, false);
  assert.equal(byKind.super.expires, '2028-01-06 到期');
  assert.equal(byKind.super.beginsAt, '2026-01-06 00:00');
  assert.equal(byKind.deluxe.annualLabel, '年费');
  assert.equal(byKind.deluxe.annual, true);
  assert.equal(byKind.deluxe.beginsAt, '2025-01-02 08:30');
  assert.equal(byKind.concept.annualLabel, '年费');
  assert.equal(byKind.concept.paidLabel, '付费会员');
  assert.equal(byKind.concept.expiresAt, '2029-04-09 01:57');
  assert.equal(byKind.music.annualLabel, '非年费');
  assert.equal(byKind.music.paidLabel, '试用 / 赠送');
  assert.equal(byKind.music.expires, '已开通');
  assert.equal(byKind.music.beginsAt, '--');

  const superAnnual = buildProfileMemberships(
    { user_type: 16, user_y_type: 21, su_vip_end_time: 'invalid' },
    [],
  );
  assert.equal(superAnnual[0].annualLabel, '年费');
  assert.equal(superAnnual[0].expires, '已开通');
  assert.equal(superAnnual[0].expiresAt, 'invalid');

  const nonConcept = buildProfileMemberships(
    { busi_vip: [{ busi_type: 'other', product_type: 'svip', is_vip: 1 }] },
    [],
  );
  assert.deepEqual(nonConcept, []);
});

test('membership growth maps annual type, status precedence and quota', () => {
  const growth = (vip, batch = []) => buildMembershipGrowth(vip, batch);
  assert.equal(growth({}).conceptMembershipStatus, '未确认');
  assert.equal(growth({}).annualMembershipType, '未确认');
  assert.equal(growth({ user_y_type: 0 }).annualMembershipType, '非年费');
  assert.equal(growth({ user_y_type: 5 }).annualMembershipType, '年费VIP');
  assert.equal(growth({ user_y_type: 13 }).annualMembershipType, '年费VIP');
  assert.equal(growth({ user_y_type: 21 }).annualMembershipType, '年费超级VIP');

  const product = (overrides = {}) => ({
    user_y_type: 13,
    svip_level: 4,
    svip_score: 11238,
    busi_vip: [
      {
        busi_type: 'concept',
        product_type: 'svip',
        is_vip: 1,
        y_type: 1,
        vip_limit_quota: { total: 500 },
        ...overrides,
      },
    ],
  });
  const paid = (value) => [
    {
      business: 'concept',
      product: 'svip',
      active: true,
      activeCode: 1,
      paid: value,
      paidCode: value === true ? 1 : value === false ? 0 : null,
      yearCode: 1,
    },
  ];
  assert.deepEqual(growth(product(), paid(true)), {
    membershipGrade: 4,
    membershipScore: 11238,
    conceptMembershipStatus: '付费会员 · 年费',
    conceptDailyQuota: 500,
    annualMembershipType: '年费VIP',
  });
  assert.equal(
    growth(product({ y_type: 0 }), paid(true)).conceptMembershipStatus,
    '付费会员 · 非年费',
  );
  assert.equal(growth(product({ y_type: null }), paid(true)).conceptMembershipStatus, '付费会员');
  assert.equal(growth(product(), paid(false)).conceptMembershipStatus, '试用 / 赠送会员');
  assert.equal(growth(product(), paid(null)).conceptMembershipStatus, '已开通');
  assert.equal(growth(product({ is_vip: 0 }), paid(true)).conceptMembershipStatus, '未开通');
  assert.equal(growth(product({ is_vip: 9 }), paid(true)).conceptMembershipStatus, '未确认');
  assert.equal(growth(product({ is_vip: 0 })).conceptDailyQuota, 500);
  assert.equal(growth({ busi_vip: [] }).conceptDailyQuota, -1);
  assert.equal(growth({ svip_level: null, svip_score: null }).membershipGrade, -1);
  assert.equal(growth({ svip_level: null, svip_score: null }).membershipScore, -1);
});

test('vip date helpers match Next formatting and keep unknown raw values', () => {
  assert.equal(formatVipDateTime('2029-04-09T01:57:58'), '2029-04-09 01:57');
  assert.equal(formatVipDateTime('2029-04-09 01:57:58'), '2029-04-09 01:57');
  assert.equal(formatVipDateTime(''), '--');
  assert.equal(formatVipDateTime('bad'), 'bad');
  assert.equal(formatVipExpiryDate('2029-04-09T01:57:58'), '2029-04-09 到期');
  assert.equal(formatVipExpiryDate(''), '已开通');
  assert.equal(formatVipExpiryDate('2026-13-40'), '已开通');
});

test('listening rank pages normalize entries, summaries and display labels', () => {
  const page = normalizeListeningRankPage({
    status: 1,
    data: {
      rank_type: 2,
      rank: 12,
      rank_percent: 43.5,
      point: 1234,
      p_speed: 2,
      p_grade: 15,
      p_grade_point: 1000,
      p_current_point: 2500,
      p_next_grade: 16,
      p_next_grade_point: 3000,
      p_remain_grade_min: 17,
      duration: 900,
      reg_time: '2024-05-18 00:00:00',
      province_name: '江苏',
      city_name: '南京',
      total: 1000,
      p_speed_info: { p0: '1', p1: '1.5', p2: '2', p3: '2.5' },
      rank_list: [
        {
          userid: 11,
          rank: 1,
          nickname: '甲',
          pic: 'https://example.com/a.jpg',
          p_speed: 2,
          point: 999,
        },
        { userid: 12, rank: null, nickname: '', pic: '', p_speed: 0, point: null },
      ],
    },
  });
  assert.equal(page.summary.grade, 15);
  assert.equal(page.summary.periodPoints, 1234);
  assert.equal(page.summary.listeningSpeed, 2);
  assert.deepEqual(page.summary.speedTiers, { p0: 1, p1: 1.5, p2: 2, p3: 2.5 });
  assert.deepEqual(page.entries, [
    {
      userId: '11',
      rank: '1',
      nickname: '甲',
      avatarUrl: 'https://example.com/a.jpg',
      speed: '2×',
      points: '999',
    },
    {
      userId: '12',
      rank: '—',
      nickname: '未提供昵称',
      avatarUrl: '',
      speed: '',
      points: '—',
    },
  ]);
  assert.deepEqual(listeningRankLabels(page.summary), ['全球年榜', '江苏月榜', '南京周榜']);
  assert.deepEqual(listeningRankLabels(null), ['全球年榜', '省月榜', '市周榜']);
  assert.equal(listeningRankOwnRank(page.summary), '第 12 名');
  assert.equal(listeningRankOwnRank({ ...page.summary, rank: 0 }), 'TOP 43.5%');
  assert.equal(listeningRankOwnRank(null), '—');
  assert.equal(listeningRankOwnPoints(page.summary), (1234).toLocaleString());
  assert.equal(listeningRankOwnPoints(null), '—');

  const growth = buildListeningRankGrowth(page.summary, new Date(2026, 11, 15));
  assert.equal(growth.known, true);
  assert.equal(growth.level, 'Lv.15');
  assert.equal(growth.progressKnown, true);
  assert.equal(growth.progress, 0.75);
  assert.equal(growth.points, `${(2500).toLocaleString()} / ${(3000).toLocaleString()}`);
  assert.equal(growth.remaining, '再听 17 分钟升至 Lv.16');
  assert.equal(growth.duration, '15 小时');
  assert.equal(growth.age, '2 年 6 个月');
  assert.equal(growth.boosted, true);
  assert.equal(growth.speed, '2×');
  assert.equal(growth.tiers, '1× / 1.5× / 2× / 2.5×');
  assert.equal(listeningRankHasNext(page.summary, 1, 2), true);
  assert.equal(listeningRankHasNext({ ...page.summary, total: 30 }, 1, 2), false);
  assert.equal(listeningRankHasNext({ ...page.summary, total: null }, 1, 30), true);
  assert.equal(listeningRankHasNext({ ...page.summary, total: null }, 1, 2), false);
  assert.equal(formatListeningSpeed(2.5), '2.5×');
  assert.equal(formatListeningSpeed(0), '');
  assert.equal(formatListeningRankAge('2024-01-31', new Date(2026, 1, 28)), '2 年 1 个月');
  assert.equal(formatListeningRankAge('2026-02-28', new Date(2026, 1, 28)), '0 年 0 个月');
  assert.equal(formatListeningRankAge('invalid'), '—');
});
