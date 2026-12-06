import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFmProfile } from './helpers/personal-fm.mjs';

// personalFmProfile 的保护性限额与缓存时效。官方本地库没有上限，这些数字是工程兜底：
// 任何一项失效，一次 FM 会话启动就可能拉取上万首，或者让一份画像永久不更新。

const HOUR = 60 * 60 * 1000;
const BASE = 1514736000000;
const PAGE_SIZE = 300;
const playlist = (listid, extra = {}) => ({
  listid,
  name: `歌单${listid}`,
  count: 1,
  update_time: listid,
  source: 1,
  ...extra,
});
/** 一页 300 首的原始成员；配 count > 1000 的歌单即可无限翻页 */
const pageOf = (listid, page) =>
  Array.from({ length: PAGE_SIZE }, (_, index) => ({
    hash: `p${listid}-${page}-${index}`,
    mixsongid: page * 1000 + index,
    collecttime: BASE / 1000,
  }));
/** 歌单被保留下来时第 position 首应当是谁（按页顺序、无缺口） */
const hashAt = (listid, position) =>
  `p${listid}-${Math.floor(position / PAGE_SIZE) + 1}-${position % PAGE_SIZE}`;

test('最多保留 50 个歌单：按 update_time 倒序优先，被排除的歌单不占名额', async () => {
  const playlists = [
    // 60 个自建歌单 + 2 个被排除的（系统生成的每日推荐、收藏的专辑）
    ...Array.from({ length: 60 }, (_, index) => playlist(index + 1)),
    playlist(900, { name: '每日歌曲推荐 2026-12-06' }),
    playlist(901, { name: '收藏的专辑', source: 2 }),
  ];
  const f = createFmProfile({ playlists });

  const cache = await f.profile.refreshPersonalFmProfile('42');

  assert.equal(cache.playlists.length, 50);
  // 留下 update_time 最新的 50 个（listid 11..60），结果按 update_time 倒序
  assert.deepEqual(
    cache.playlists.map((item) => item.listid),
    Array.from({ length: 50 }, (_, index) => 60 - index),
  );
  // 被挤出限额的 10 个与被排除的 2 个都不发成员请求
  const fetched = f.calls.tracks.map((call) => call.listid).sort((a, b) => a - b);
  assert.deepEqual(
    fetched,
    Array.from({ length: 50 }, (_, index) => 11 + index),
  );
});

test('单个歌单最多 1000 首：拉到上限即停，不再翻页', async () => {
  const f = createFmProfile({
    playlists: [playlist(7, { count: 1500 })],
    trackPage: (_playlist, page) => pageOf(7, page),
  });

  const cache = await f.profile.refreshPersonalFmProfile('42');

  const { tracks } = cache.playlists[0];
  assert.equal(tracks.length, 1000);
  // 每页 300 首：第 4 页只取前 100 首就到上限，第 5 页不再请求
  assert.deepEqual(
    f.calls.tracks.map((call) => call.page),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    [tracks[0].hash, tracks[299].hash, tracks[300].hash, tracks[999].hash],
    [hashAt(7, 0), hashAt(7, 299), hashAt(7, 300), hashAt(7, 999)],
  );
});

test('总量最多 6000 首：超出的部分按歌单顺序裁掉，保留的都是各自最前面的成员', async () => {
  // 10 个歌单各能拉到 1000 首，远超总量上限；update_time 让 listid 1..10 依次排前
  const f = createFmProfile({
    playlists: Array.from({ length: 10 }, (_, index) =>
      playlist(index + 1, { count: 1500, update_time: 10 - index }),
    ),
    trackPage: ({ listid }, page) => pageOf(listid, page),
  });

  const cache = await f.profile.refreshPersonalFmProfile('42');

  const sizes = cache.playlists.map((item) => item.tracks.length);
  assert.deepEqual(
    cache.playlists.map((item) => item.listid),
    Array.from({ length: 10 }, (_, index) => index + 1),
  );
  assert.equal(
    sizes.reduce((sum, size) => sum + size, 0),
    6000,
  );
  assert.ok(
    sizes.every((size) => size <= 1000),
    '单歌单限额同样成立',
  );
  // 被裁空的歌单只出现在尾部，保留的歌单是连续的前缀
  const firstEmpty = sizes.indexOf(0);
  assert.ok(firstEmpty === -1 || sizes.slice(firstEmpty).every((size) => size === 0));
  for (const { listid, tracks } of cache.playlists) {
    assert.ok(
      tracks.every((track, position) => track.hash === hashAt(listid, position)),
      `歌单 ${listid} 保留的应是各自最前面的成员（无缺口）`,
    );
  }
});

test('歌单成员最多 3 路并发', async () => {
  let inFlight = 0;
  let peak = 0;
  const f = createFmProfile({
    playlists: Array.from({ length: 8 }, (_, index) => playlist(index + 1)),
    trackPage: async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // 让出一个宏任务，保证同一批请求能重叠在一起
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return [{ hash: 'x', mixsongid: 1, collecttime: BASE / 1000 }];
    },
  });

  await f.profile.refreshPersonalFmProfile('42');

  assert.equal(peak, 3);
  assert.equal(f.calls.tracks.length, 8, '每个歌单各一页');
});

/** 在可控的时钟里跑：Date.now 由用例推进，结束后恢复 */
const withClock = async (run) => {
  const realNow = Date.now;
  let now = BASE;
  Date.now = () => now;
  try {
    return await run({
      advance: (ms) => {
        now += ms;
      },
      now: () => now,
    });
  } finally {
    Date.now = realNow;
  }
};

test('缓存 12 小时内不过期：ensure 不触发重新拉取', async () => {
  await withClock(async (clock) => {
    const f = createFmProfile();
    const first = await f.profile.refreshPersonalFmProfile('42');
    assert.equal(first.fetchedAt, clock.now());
    const listCalls = f.calls.playlists.length;

    clock.advance(12 * HOUR - 1);
    const cache = await f.profile.ensurePersonalFmProfile('42');
    // 等后台任务跑完，确认没有发起刷新
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(cache, first, '未过期时直接复用同一份缓存');
    assert.equal(f.calls.playlists.length, listCalls);
  });
});

test('缓存满 12 小时即过期：ensure 立即返回旧缓存，并在后台重新刷新', async () => {
  await withClock(async (clock) => {
    const f = createFmProfile();
    const first = await f.profile.refreshPersonalFmProfile('42');
    const listCalls = f.calls.playlists.length;

    clock.advance(12 * HOUR);
    const cache = await f.profile.ensurePersonalFmProfile('42');
    assert.equal(cache, first, '过期时也先返回已有缓存，不阻塞 FM 会话启动');
    // ensure 只等待 KV 读取、不等网络：等后台刷新跑完再核对，期间不再主动调用刷新
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(f.calls.playlists.length, listCalls + 1, '后台只补一次刷新');
    const refreshed = f.profile.getPersonalFmProfileSnapshot('42');
    assert.notEqual(refreshed, first);
    assert.equal(refreshed.fetchedAt, clock.now());
  });
});
