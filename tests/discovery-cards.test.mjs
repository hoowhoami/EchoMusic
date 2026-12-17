import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);

const bundleTs = (path) => {
  const output = buildSync({
    entryPoints: [`src/renderer/${path}`],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    alias: { '@': resolve('src/renderer') },
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', output)(require, mod, mod.exports);
  return mod.exports;
};

const cards = bundleTs('utils/discoveryCards.ts');

const rawSong = (id, extra = {}) => ({
  mixsongid: String(id),
  songname: `Song ${id}`,
  author_name: 'Artist',
  audio_info: { hash: `H${id}`, timelength: 180000, privilege: 0, pay_type: 0 },
  album_info: { album_id: '9', album_name: 'Album', sizable_cover: 'https://cover/{size}.jpg' },
  ...extra,
});

test('card catalog and defaults match Next initialization order', () => {
  assert.deepEqual(
    cards.DISCOVERY_CARD_CATALOG.map((card) => card.key),
    [
      'fm',
      'daily',
      '3001',
      'style',
      'new',
      '3014',
      '3005',
      '3004',
      '3006',
      '3103',
      '3102',
      '3107',
      '3101',
    ],
  );
  assert.deepEqual(cards.DEFAULT_DISCOVERY_CARD_KEYS, ['fm', 'daily', '3001', 'style', 'new']);
  assert.equal(cards.DISCOVERY_CARD_DEFAULTS_VERSION, 1);
});

test('saved card order is filtered, deduplicated and falls back to defaults', () => {
  assert.deepEqual(cards.normalizeDiscoveryCardKeys([]), ['fm', 'daily', '3001', 'style', 'new']);
  assert.deepEqual(cards.normalizeDiscoveryCardKeys(undefined), [
    'fm',
    'daily',
    '3001',
    'style',
    'new',
  ]);
  assert.deepEqual(cards.normalizeDiscoveryCardKeys(['style', 'unknown', 'style', 'new']), [
    'style',
    'new',
  ]);
  assert.deepEqual(cards.normalizeDiscoveryCardKeys([3001, null, 'daily']), ['daily']);
});

test('previous default order migrates to the new defaults once', () => {
  const previousDefaults = [
    'daily',
    'style',
    '3001',
    '3004',
    '3005',
    '3006',
    '3014',
    '3101',
    '3102',
    '3103',
    '3105',
    '3106',
    'new',
  ];
  const migrated = cards.resolveDiscoveryCardConfig(previousDefaults, 0);
  assert.deepEqual(migrated.keys, ['fm', 'daily', '3001', 'style', 'new']);
  assert.equal(migrated.version, 1);
  assert.equal(migrated.changed, true);

  const custom = cards.resolveDiscoveryCardConfig(['new', 'daily'], 0);
  assert.deepEqual(custom.keys, ['new', 'daily']);
  assert.equal(custom.version, 1);
  assert.equal(custom.changed, true);

  const firstRun = cards.resolveDiscoveryCardConfig([], 0);
  assert.deepEqual(firstRun.keys, ['fm', 'daily', '3001', 'style', 'new']);
  assert.equal(firstRun.changed, true);

  const stable = cards.resolveDiscoveryCardConfig(['new', 'daily'], 1);
  assert.deepEqual(stable.keys, ['new', 'daily']);
  assert.equal(stable.changed, false);

  // 已迁移版本下即使等于旧默认顺序也不再次替换（只过滤已移除的 3105/3106）
  const legacyAtV1 = cards.resolveDiscoveryCardConfig(previousDefaults, 1);
  assert.deepEqual(
    legacyAtV1.keys,
    previousDefaults.filter((key) => key !== '3105' && key !== '3106'),
  );
  assert.equal(legacyAtV1.changed, true);
});

test('toggle keeps at least one card and ignores unknown keys; move reorders', () => {
  assert.deepEqual(cards.toggleDiscoveryCardKey(['fm'], 'fm'), ['fm']);
  assert.deepEqual(cards.toggleDiscoveryCardKey(['fm', 'daily'], 'fm'), ['daily']);
  assert.deepEqual(cards.toggleDiscoveryCardKey(['fm'], '3101'), ['fm', '3101']);
  assert.deepEqual(cards.toggleDiscoveryCardKey(['fm'], 'bogus'), ['fm']);

  assert.deepEqual(cards.moveDiscoveryCardKey(['fm', 'daily', 'new'], 0, 2), [
    'daily',
    'new',
    'fm',
  ]);
  assert.deepEqual(cards.moveDiscoveryCardKey(['fm', 'daily', 'new'], 2, 1), [
    'fm',
    'new',
    'daily',
  ]);
  assert.deepEqual(cards.moveDiscoveryCardKey(['fm', 'daily'], 0, 0), ['fm', 'daily']);
  assert.deepEqual(cards.moveDiscoveryCardKey(['fm', 'daily'], 0, 5), ['fm', 'daily']);
  assert.deepEqual(cards.moveDiscoveryCardKey(['fm', 'daily'], -1, 1), ['fm', 'daily']);
});

test('3103 tag card splits tag_list into grouped songs with previews', () => {
  const payload = {
    status: 1,
    data: {
      card_info: { card_title: '曲风盲盒·随机心动' },
      tag_list: [
        {
          label_id: 11,
          label_name: '欧美',
          label_desc: '走路带风',
          top_cover_pic: 'https://img/top-{size}.jpg',
          cover_pic: 'https://img/other-{size}.jpg',
          label_color: '#ff0000',
          song_list: [rawSong('a'), rawSong('b'), rawSong('c'), rawSong('d')],
        },
        {
          label_id: '22',
          label_name: '华语',
          label_desc: '华语精选',
          top_cover_pic: '',
          cover_pic: 'https://img/cover-{size}.jpg',
          label_color: '',
          song_list: [rawSong('e')],
        },
      ],
    },
  };
  const parsed = cards.parseDiscoveryCardPayload('3103', payload);
  assert.equal(parsed.providerTitle, '曲风盲盒·随机心动');
  assert.equal(parsed.subtitle, '欧美 · 华语');
  assert.equal(parsed.songs.length, 5);
  assert.equal(parsed.groups.length, 2);
  assert.deepEqual(
    parsed.groups.map((group) => ({
      id: group.id,
      title: group.title,
      description: group.description,
      cover: group.coverUrl,
      color: group.color,
      start: group.startIndex,
      count: group.songCount,
    })),
    [
      {
        id: '11',
        title: '欧美',
        description: '走路带风',
        cover: 'https://img/top-240.jpg',
        color: '#ff0000',
        start: 0,
        count: 4,
      },
      {
        id: '22',
        title: '华语',
        description: '华语精选',
        cover: 'https://img/cover-240.jpg',
        color: '',
        start: 4,
        count: 1,
      },
    ],
  );
  assert.equal(parsed.groups[0].preview.length, 3);
  assert.deepEqual(
    parsed.groups[0].preview.map((entry) => entry.title),
    ['Song a', 'Song b', 'Song c'],
  );
  assert.equal(parsed.groups[0].preview[0].artist, 'Artist');
  assert.equal(parsed.groups[1].preview.length, 1);
  assert.equal(parsed.groups[1].preview[0].id, 'e');
});

test('3107 uses list rows and 3102 projects card_info into a single group', () => {
  const ai = cards.parseDiscoveryCardPayload('3107', {
    data: {
      card_info: { card_title: 'AI免费听', label_name: '免费推荐' },
      song_list: [rawSong('ignored')],
      list: [rawSong('x'), rawSong('y')],
    },
  });
  assert.deepEqual(
    ai.songs.map((song) => song.id),
    ['x', 'y'],
  );
  assert.equal(ai.groups.length, 0);

  const tagCard = cards.parseDiscoveryCardPayload('3102', {
    data: {
      card_info: {
        card_title: '喜欢「摇滚」的TA也喜欢',
        label_id: '77',
        label_name: '摇滚',
        label_desc: '摇滚迷都在听',
      },
      song_list: [rawSong('r1'), rawSong('r2')],
    },
  });
  assert.equal(tagCard.providerTitle, '喜欢「摇滚」的TA也喜欢');
  assert.equal(tagCard.subtitle, '摇滚迷都在听');
  assert.equal(tagCard.groups.length, 1);
  assert.equal(tagCard.groups[0].id, '77');
  assert.equal(tagCard.groups[0].title, '摇滚');
  assert.equal(tagCard.groups[0].songCount, 2);
  assert.equal(tagCard.groups[0].preview.length, 2);
});

test('card description falls back to windows and tag names; subtitle falls back to songs', () => {
  const windowCard = cards.parseDiscoveryCardPayload('3101', {
    data: {
      card_info: { start_day: '2026-12-01', end_day: '2026-12-31' },
      song_list: [],
    },
  });
  assert.equal(windowCard.subtitle, '2026-12-01 — 2026-12-31');

  const derived = cards.parseDiscoveryCardPayload('3001', {
    data: {
      card_info: { card_title: '私人专属好歌' },
      song_list: [
        rawSong('1', { author_name: '歌手甲' }),
        rawSong('2', { author_name: '歌手甲' }),
        rawSong('3', { author_name: '歌手乙' }),
      ],
    },
  });
  assert.equal(derived.subtitle, '歌手：歌手甲 / 歌手乙');
  assert.equal(cards.resolveDiscoveryCardTitle('3001', derived.providerTitle), '私人专属好歌');

  const titles = cards.parseDiscoveryCardPayload('3001', {
    data: {
      card_info: { card_title: '私人专属好歌' },
      song_list: [rawSong('1', { author_name: '' })],
    },
  });
  assert.equal(titles.subtitle, '推荐：Song 1');
});

test('new song card prefers recommendation reasons and 3107 always uses catalog title', () => {
  const newCard = cards.parseDiscoveryCardPayload('new', {
    data: {
      song_list: [
        rawSong('1', {
          recommend_reason: '新歌首发推荐',
          rec_info: '编辑精选理由',
          nick_name: '小酷',
          user_pic: 'https://avatar/{size}.png',
          cover_pic: 'https://art/cover.jpg',
        }),
      ],
    },
  });
  assert.equal(newCard.subtitle, '新歌首发推荐');
  const song = newCard.songs[0];
  assert.equal(song.recommendation?.headline, '新歌首发推荐');
  assert.equal(song.recommendation?.detail, '编辑精选理由');
  assert.equal(song.recommendation?.artworkUrl, 'https://art/cover.jpg');
  assert.equal(song.recommendation?.curator?.name, '小酷');
  assert.equal(song.recommendation?.curator?.avatarUrl, 'https://avatar/400.png');

  assert.equal(cards.resolveDiscoveryCardTitle('3107', 'AI免费听'), '概念免费听');
  assert.equal(cards.resolveDiscoveryCardTitle('3107', ''), '概念免费听');
  assert.equal(cards.resolveDiscoveryCardTitle('3001', ''), '私人专属好歌');
});

test('new songs page and style/daily payloads normalize like Next discovery responses', () => {
  const page = cards.parseNewSongsPage({
    status: 1,
    total: 120,
    data: [rawSong('1'), rawSong('2')],
  });
  assert.equal(page.total, 120);
  assert.deepEqual(
    page.songs.map((song) => song.id),
    ['1', '2'],
  );
  // 超过总页数时 data 返回空对象
  assert.deepEqual(cards.parseNewSongsPage({ status: 1, total: 120, data: {} }), {
    songs: [],
    total: 120,
  });
  assert.deepEqual(
    cards.NEW_SONG_TABS.map((tab) => [tab.label, tab.rankId]),
    [
      ['全部', 0],
      ['华语', 21608],
      ['欧美', 28],
      ['韩国', 24045],
      ['日本', 24047],
    ],
  );

  const style = cards.parseStyleRecommendPayload({
    data: {
      tag_info: [
        {
          name: '语种',
          child: [
            { id: '1', name: '华语', default: 1 },
            { id: 2, name: '欧美', default: '1' },
            { id: '3', name: '日韩', default: 0 },
          ],
        },
        { name: '空分组', child: [] },
      ],
      song_list: [rawSong('s1')],
    },
  });
  assert.equal(style.groups.length, 1);
  assert.deepEqual(style.groups[0].child, [
    { id: '1', name: '华语', default: true },
    { id: '2', name: '欧美', default: true },
    { id: '3', name: '日韩', default: false },
  ]);
  assert.deepEqual(
    style.songs.map((song) => song.id),
    ['s1'],
  );

  const daily = cards.parseDailyRecommendPayload({
    data: {
      creation_date: '20261216',
      sub_title: ' 今日专属推荐 ',
      song_list: [rawSong('d1')],
    },
  });
  assert.equal(daily.date, '2026-12-16');
  assert.equal(daily.subtitle, '今日专属推荐');
  assert.deepEqual(
    daily.songs.map((song) => song.id),
    ['d1'],
  );
  assert.equal(cards.parseDailyRecommendPayload({ data: { creation_date: '' } }).date, '');
});

test('discovery card songs without songname fall back to ori_audio_name and suffix', () => {
  const raw = {
    mixsongid: '12345',
    author_name: '薛之谦',
    ori_audio_name: '天外来物',
    suffix_audio_name: '',
    hash: 'H12345',
    audio_info: { hash: 'H12345', timelength: 257000, timelength_128: 257252 },
    album_info: { album_id: '9', album_name: '专辑', sizable_cover: 'https://cover/{size}.jpg' },
  };
  const song = cards.mapDiscoverySong(raw);
  assert.equal(song.title, '天外来物');
  assert.equal(song.name, '天外来物');
  assert.equal(song.artist, '薛之谦');
  assert.equal(song.id, '12345');

  const withSuffix = cards.mapDiscoverySong({ ...raw, suffix_audio_name: 'Live' });
  assert.equal(withSuffix.title, '天外来物 (Live)');

  // 已有 songname 时保持原样
  assert.equal(cards.mapDiscoverySong({ ...raw, songname: '自带标题' }).title, '自带标题');

  const card = cards.parseDiscoveryCardPayload('3001', {
    data: {
      card_info: { card_title: '私人专属好歌' },
      song_list: [raw],
    },
  });
  assert.equal(card.songs[0].title, '天外来物');
});

test('discovery card songs pick a single usable cover from comma-separated pic lists', () => {
  const base = {
    mixsongid: '222',
    author_name: '王杰',
    ori_audio_name: '忘了你忘了我',
    cover_pic: 'https://youthimg.example/cover.jpg',
    pic: 'https://youthimg.example/1.jpg,https://youthimg.example/2.jpg',
    album_info: {
      album_id: '9',
      album_name: '爱你',
      sizable_cover: 'http://imge.kugou.com/stdmusic/{size}/20260626/a.jpg',
    },
  };
  // 对齐 Next：优先 album_info.sizable_cover，并规范为 https + 400 尺寸
  const song = cards.mapDiscoverySong(base);
  assert.equal(song.coverUrl, 'https://imge.kugou.com/stdmusic/400/20260626/a.jpg');
  assert.equal(song.cover, 'http://imge.kugou.com/stdmusic/400/20260626/a.jpg');
  assert.ok(!song.coverUrl.includes(','));

  // 无专辑封面时回退 cover_pic
  const withCoverPic = cards.mapDiscoverySong({
    ...base,
    album_info: { album_name: '无封面专辑' },
  });
  assert.equal(withCoverPic.coverUrl, 'https://youthimg.example/cover.jpg');

  // 仅剩多 URL 的 pic 时取第一段
  const picOnly = cards.mapDiscoverySong({
    ...base,
    cover_pic: '',
    album_info: { album_name: '无' },
  });
  assert.equal(picOnly.coverUrl, 'https://youthimg.example/1.jpg');

  // 正常单封面歌曲不被改写
  const normal = cards.mapDiscoverySong({
    ...base,
    songname: '正常封面',
    cover: 'https://normal.example/a.jpg',
    pic: '',
    cover_pic: '',
  });
  assert.equal(normal.coverUrl, 'https://normal.example/a.jpg');

  const card = cards.parseDiscoveryCardPayload('3001', {
    data: { card_info: { card_title: '私人专属好歌' }, song_list: [base] },
  });
  assert.equal(card.songs[0].coverUrl, 'https://imge.kugou.com/stdmusic/400/20260626/a.jpg');
});

test('overridden single card route supports 3103 detail feed and 3107 concept defaults', async () => {
  const singleModule = require('../server-upstream-modules/discovery_card_single.js');
  const calls = [];
  const useAxios = async (config) => {
    calls.push(config);
    return { status: 200, body: {} };
  };
  const cookie = { dfid: 'device', KUGOU_API_MID: 'mid', userid: '7' };

  await singleModule({ card_id: '3103', tagid: '9', cookie }, useAxios);
  assert.equal(calls[0].url, '/youth/v1/song/tag_card_recommend');
  assert.equal(calls[0].params.card_id, undefined);
  assert.equal(JSON.parse(calls[0].data).tagid, '9');

  await singleModule({ card_id: '3103', tagid: '9', detail: 'true', cookie }, useAxios);
  assert.equal(calls[1].url, '/youth/v1/song/single_card_recommend');
  assert.equal(calls[1].params.card_id, '3103');
  assert.equal(calls[1].params.pagesize, '30');
  assert.equal(JSON.parse(calls[1].data).tagid, '9');

  await singleModule({ card_id: '3107', page: '2', cookie }, useAxios);
  assert.equal(calls[2].url, '/concepts/v1/ai/recommend_song');
  const aiBody = JSON.parse(calls[2].data);
  assert.equal(aiBody.page, 2);
  assert.equal(aiBody.pagesize, 30);
  assert.equal(aiBody.source, 2);
  assert.equal(aiBody.userid, 7);
  assert.equal(aiBody.apiver, 2);
  await singleModule({ card_id: '3107', cookie }, useAxios);
  assert.equal(JSON.parse(calls[3].data).pagesize, 30);

  await singleModule({ card_id: '3004', cookie }, useAxios);
  assert.equal(calls[4].url, '/youth/v1/song/single_card_recommend');
  assert.equal(calls[4].params.card_id, '3004');
  assert.equal(calls[4].params.pagesize, '10');

  await assert.rejects(
    () => singleModule({ card_id: '9999', cookie }, useAxios),
    (error) => error.status === 502,
  );
});

test('overridden top_song route accepts rank_id while keeping tab and type precedence', async () => {
  const topSong = require('../server-upstream-modules/top_song.js');
  const topConfigs = [];
  const useAxios = async (config) => {
    topConfigs.push(config);
    return { status: 200, body: {} };
  };
  await topSong({ rank_id: '21608', page: '2', pagesize: '30', cookie: { userid: '3' } }, useAxios);
  assert.deepEqual(topConfigs[0].data, {
    show_video: 1,
    filter_original_remarks: 1,
    user_id: '3',
    page: 2,
    pagesize: 30,
    rank_id: 21608,
    area_code: '1',
  });
  await topSong({ tab: '华语', type: '28', rank_id: '24045' }, useAxios);
  assert.equal(topConfigs[1].data.rank_id, 21608, 'tab takes precedence');
  await topSong({ type: '28' }, useAxios);
  assert.equal(topConfigs[2].data.rank_id, 28, 'legacy type stays supported');
  await topSong({}, useAxios);
  assert.equal(topConfigs[3].data.rank_id, 0);
});
