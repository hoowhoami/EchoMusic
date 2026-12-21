import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import ts from 'typescript';
import * as object from '../src/shared/object.ts';

function compile(path, dependencies = {}) {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (id) => {
      assert.ok(id in dependencies, `Unexpected dependency: ${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
  );
  return module.exports;
}

const cover = compile('../src/renderer/utils/cover.ts', {
  '@/plugins/coverFallback': {},
  './themedCover': {},
});
const shared = compile('../src/renderer/utils/mappers/shared.ts', {
  '../cover': cover,
  '../../../shared/object': object,
});
const highlight = compile('../src/renderer/utils/highlight.ts');
const song = compile('../src/renderer/utils/mappers/song.ts', {
  './shared': shared,
  '../highlight': highlight,
});
const playlistTags = compile('../src/renderer/utils/playlistTags.ts');
const commentVip = compile('../src/renderer/utils/commentVip.ts', {
  '../../shared/object': object,
});
const playlist = compile('../src/renderer/utils/mappers/playlist.ts', {
  './shared': shared,
  './song': song,
  '../song': {},
  '../playlistTags': playlistTags,
  '../commentVip': commentVip,
});

test('新接口歌手信息映射出分类介绍与听众字段', () => {
  const raw = {
    singerid: 5826,
    singername: '孙燕姿',
    imgurl:
      'http://singerimg.kugou.com/uploadpic/softhead/{size}/20241015/20241015154004457027.jpg',
    profile: '孙燕姿（Stefanie Sun），新加坡人，华语流行女歌手',
    intro: '旧版短简介',
    alias: '十三姐',
    songcount: 904,
    albumcount: 55,
    mvcount: 749,
    month_listener: 13854791,
    year_listener: 252213310,
    month_listener_list: [
      { is_owner: 0, identity: 0, listener: 13854791, text: '演唱月听众数' },
      { is_owner: 0, identity: 1, listener: 2339257, text: '作词月听众数' },
      { is_owner: 0, identity: 2, listener: 719561, text: '作曲月听众数' },
    ],
    long_intro: [
      { title: '简介', content: '第一段简介' },
      { title: '基本资料', content: '外文名：Stefanie Sun\n国籍：新加坡' },
      { title: '演艺经历', content: '2000年签约华纳唱片' },
      { title: '主要作品', content: '热门歌曲：遇见' },
      { title: '荣誉记录', content: '第16届台湾金曲奖最佳国语女演唱人' },
    ],
  };
  const meta = playlist.mapArtistDetailMeta(raw);
  assert.equal(meta.id, 5826);
  assert.equal(meta.name, '孙燕姿');
  assert.equal(meta.songCount, 904);
  assert.equal(meta.albumCount, 55);
  assert.equal(meta.mvCount, 749);
  assert.equal(meta.pic.includes('{size}'), false);
  assert.equal(meta.profile, raw.profile);
  assert.equal(meta.alias, '十三姐');
  assert.equal(meta.monthListener, 13854791);
  assert.equal(meta.yearListener, 252213310);
  assert.deepEqual(meta.monthListenerList, [
    { text: '演唱月听众数', listener: 13854791, identity: 0 },
    { text: '作词月听众数', listener: 2339257, identity: 1 },
    { text: '作曲月听众数', listener: 719561, identity: 2 },
  ]);
  // long_intro 按接口返回顺序保留标题与正文
  assert.deepEqual(
    meta.introSections?.map(({ title, content }) => ({ title, content })),
    raw.long_intro,
  );
});

test('long_intro 不按固定分类顺序重排且跳过空正文', () => {
  const meta = playlist.mapArtistDetailMeta({
    singerid: 1,
    singername: '测试歌手',
    long_intro: [
      { title: '荣誉记录', content: '奖项' },
      { title: '空段落', content: '   ' },
      { title: '简介', content: '介绍' },
      { title: '基本资料', content: '国籍：中国' },
    ],
  });
  assert.deepEqual(
    meta.introSections?.map(({ title }) => title),
    ['荣誉记录', '简介', '基本资料'],
  );
});

test('旧接口歌手详情保持原有字段与简介拼接', () => {
  const meta = playlist.mapArtistDetailMeta({
    author_id: 123,
    author_name: '旧歌手',
    sizable_avatar: 'http://img.kugou.com/{size}/a.jpg',
    fansnums: 4321,
    birthday: '1990-01-01',
    album_count: 3,
    mv_count: 5,
    long_intro: [{ content: '第一段' }, { content: '第二段' }],
  });
  assert.equal(meta.id, 123);
  assert.equal(meta.name, '旧歌手');
  assert.equal(meta.fansCount, 4321);
  assert.equal(meta.birthday, '1990-01-01');
  assert.equal(meta.intro, '第一段\n\n第二段');
  assert.deepEqual(
    meta.introSections?.map(({ content }) => content),
    ['第一段', '第二段'],
  );
  assert.equal(meta.monthListener, undefined);
  assert.equal(meta.yearListener, undefined);
  assert.equal(meta.monthListenerList, undefined);
});

test('歌手主页详情映射星座、短简介与合作歌手并保持顺序', () => {
  const raw = {
    base: {
      author_id: 5826,
      author_name: '孙燕姿',
      is_publish: 1,
      avatar:
        'http://singerimg.kugou.com/uploadpic/softhead/{size}/20241015/20241015154004457027.jpg',
      identity: 103,
      type: 0,
      birthday: '1978-07-23',
    },
    extra: {
      othername: '',
      short_intro: '新加坡女歌手，亚洲歌后。',
      style: 5,
      grade: 1,
    },
    other: { debut: '', constellation: '狮子座' },
    author_cooperate: [
      {
        base: {
          author_id: 149624,
          author_name: '李偲菘',
          avatar: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/20260703/a.jpg',
          identity: 103,
          type: 1,
        },
        other: {
          cooperate_audio_total: 37,
          cooperate_audio_total_desc: '合作37首歌曲',
          identity_desc: '歌手、作词人、作曲人、制作人、编曲',
          singer_status: 4,
        },
      },
      {
        base: {
          author_id: 6378257,
          author_name: '廖莹如',
          avatar: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/20210514/b.jpg',
          identity: 3,
          type: 0,
        },
        other: { cooperate_audio_total: 23, cooperate_audio_total_desc: '合作23首歌曲' },
      },
    ],
    cooperate_author_total: 114,
  };
  const meta = playlist.mapArtistAuthorMeta(raw);
  assert.equal(meta.id, 5826);
  assert.equal(meta.name, '孙燕姿');
  assert.equal(meta.pic.includes('{size}'), false);
  assert.equal(meta.birthday, '1978-07-23');
  assert.equal(meta.constellation, '狮子座');
  assert.equal(meta.identity, 103);
  assert.equal(meta.shortIntro, '新加坡女歌手，亚洲歌后。');
  assert.equal(meta.style, 5);
  assert.equal(meta.grade, 1);
  assert.equal('othername' in meta, false);
  assert.equal('debut' in meta, false);
  assert.equal(meta.cooperateAuthorTotal, 114);
  assert.deepEqual(meta.cooperateAuthors, [
    {
      id: 149624,
      name: '李偲菘',
      pic: 'http://singerimg.kugou.com/uploadpic/softhead/400/20260703/a.jpg',
      identity: 103,
      type: 1,
      cooperateCount: 37,
      cooperateDesc: '合作37首歌曲',
      identityDesc: '歌手、作词人、作曲人、制作人、编曲',
    },
    {
      id: 6378257,
      name: '廖莹如',
      pic: 'http://singerimg.kugou.com/uploadpic/softhead/400/20210514/b.jpg',
      identity: 3,
      type: 0,
      cooperateCount: 23,
      cooperateDesc: '合作23首歌曲',
    },
  ]);
});

test('歌手主页详情空响应不产生覆盖字段', () => {
  assert.deepEqual(playlist.mapArtistAuthorMeta({ status: 0 }), {});
  assert.deepEqual(playlist.mapArtistAuthorMeta({}), {});
});

test('歌手记忆映射统计信息与歌曲收听标记', () => {
  const raw = {
    singer_info: {
      singer_id: 5826,
      name: '孙燕姿',
      avatar:
        'http://singerimg.kugou.com/uploadpic/softhead/{size}/20241015/20241015154004457027.jpg',
    },
    fans_num: 1829678,
    listen_percent: 0.2,
    follow_day: 0,
    listen_total: 2,
    song_total: 904,
    listen_duration: 6602,
    listened_song_infos: [
      { mixsongid: 32092078, name: '我不难过', hash: 'H1', listened: false },
      { mixsongid: 32078266, name: '遇见', hash: 'H2', listened: true },
    ],
    milestone: null,
    recommend_follow: null,
  };
  const memory = playlist.mapArtistMemoryMeta(raw);
  assert.equal(memory.singerId, 5826);
  assert.equal(memory.singerName, '孙燕姿');
  assert.equal(memory.singerAvatar.includes('{size}'), false);
  assert.equal(memory.fansNum, 1829678);
  assert.equal(memory.listenPercent, 0.2);
  assert.equal(memory.followDay, 0);
  assert.equal(memory.listenTotal, 2);
  assert.equal(memory.songTotal, 904);
  assert.equal(memory.listenDuration, 6602);
  assert.deepEqual(memory.songs, [
    { id: 32092078, name: '我不难过', hash: 'H1', listened: false },
    { id: 32078266, name: '遇见', hash: 'H2', listened: true },
  ]);
});

test('歌手记忆歌曲列表兼容空值与字符串布尔标记', () => {
  assert.deepEqual(
    playlist.mapArtistMemorySongs([
      { mixsongid: '1', name: 'A', hash: 'H1', listened: '1' },
      { mixsongid: 0, name: '', hash: '', listened: false },
      { mixsongid: 2, name: 'B', hash: 'H2' },
    ]),
    [
      { id: 1, name: 'A', hash: 'H1', listened: true },
      { id: 2, name: 'B', hash: 'H2', listened: false },
    ],
  );
  assert.deepEqual(playlist.mapArtistMemorySongs(undefined), []);
  assert.deepEqual(playlist.mapArtistMemorySongs({}), []);
});

test('歌手歌曲热词映射保持接口顺序并解析来源信息', () => {
  const meta = playlist.mapArtistHotwordMeta({
    singer: {
      name: '孙燕姿',
      source_cnt: 168,
      cover:
        'http://singerimg.kugou.com/uploadpic/softhead/{size}/20241015/20241015154004457027.jpg',
    },
    list: [
      { freq: 113, word: '世界' },
      { freq: 99, word: '时间' },
      { freq: 0, word: '' },
    ],
  });
  assert.equal(meta.singerName, '孙燕姿');
  assert.equal(meta.sourceCount, 168);
  assert.equal(meta.cover.includes('{size}'), false);
  assert.deepEqual(meta.list, [
    { word: '世界', freq: 113 },
    { word: '时间', freq: 99 },
  ]);
});

test('热词歌曲映射出可播放歌曲字段与音质哈希', () => {
  const mapped = song.mapArtistHotwordSong({
    hash: '30064E7AA008A320C2019DCB0CA2FB7D',
    author_name: '孙燕姿',
    privilege_flac: 10,
    audio_id: 82415,
    privilege_320: 10,
    privilege_128: 10,
    filename: '孙燕姿 - 终于',
    album_audio_id: 32161300,
    hash_flac: '935FBFF0BB6708AA9C0EAB8315694DC6',
    songname: '终于',
    timelength: 270785,
    album_id: 973684,
    hash_320: '88366370E0628796F87EF30F5C383299',
  });
  assert.equal(mapped.id, '32161300');
  assert.equal(mapped.songId, '82415');
  assert.equal(mapped.title, '终于');
  assert.equal(mapped.name, '终于');
  assert.equal(mapped.artist, '孙燕姿');
  assert.equal(mapped.albumId, '973684');
  assert.equal(mapped.albumAudioId, 32161300);
  assert.equal(mapped.duration, 270);
  assert.equal(mapped.hash, '30064E7AA008A320C2019DCB0CA2FB7D');
  assert.equal(mapped.mixSongId, 32161300);
  assert.equal(mapped.fileId, 82415);
  assert.equal(mapped.privilege, 10);
  assert.deepEqual(mapped.relateGoods, [
    { hash: '88366370E0628796F87EF30F5C383299', quality: '320', level: 4 },
    { hash: '935FBFF0BB6708AA9C0EAB8315694DC6', quality: 'flac', level: 5 },
  ]);
});

// 提取页面实际声明执行，不复制布局/分页算法，确保回归能覆盖模板使用的同一实现。
const artistDetailSource = readFileSync(
  new URL('../src/renderer/views/details/ArtistDetail.vue', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');
const artistDetailScript = ts.createSourceFile(
  'ArtistDetail.ts',
  artistDetailSource.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1],
  ts.ScriptTarget.Latest,
  true,
);

function createHotwordHarness(overrides = {}) {
  const names = [
    'HOTWORD_SONGS_PAGE_SIZE',
    'hotwords',
    'hotwordMeta',
    'hotwordsLoading',
    'hotwordsFetched',
    'selectedHotword',
    'hotwordSongs',
    'hotwordSongsTotal',
    'hotwordSongsLoading',
    'hotwordSongsPlaying',
    'hotwordSongsPage',
    'hotwordSongsHasMore',
    'hotwordSortField',
    'hotwordSortOrder',
    'hotwordsFetchToken',
    'hotwordSongsFetchToken',
    'hotwordPlayToken',
    'resetArtistHotwords',
    'hotwordSingerName',
    'hotwordCover',
    'hotwordMaxFreq',
    'hotwordMinFreq',
    'hotwordBubbleStyle',
    'hashHotwordText',
    'createHotwordRandom',
    'hottestHotword',
    'hotwordCloudRef',
    'hotwordCloudHeight',
    'hotwordCloudMaxWidth',
    'hotwordCloudPositions',
    'hotwordCloudReady',
    'hotwordCloudObserver',
    'hotwordCloudLastWidth',
    'layoutHotwordCloud',
    'hotwordBubbleItemStyle',
    'hotwordQueueOptions',
    'sortedHotwordSongs',
    'isRequestSuccessful',
    'mapHotwordSongs',
    'finalizeHotwordSongs',
    'selectHotword',
    'loadMoreHotwordSongs',
    'playAllHotwordSongs',
  ];
  const declarations = artistDetailScript.statements.filter(
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some((declaration) =>
        names.includes(declaration.name.getText()),
      ),
  );
  assert.equal(declarations.length, names.length, '所有测试入口都应来自页面实际声明');
  const unmount = artistDetailScript.statements.find((node) =>
    node.getText().startsWith('onUnmounted(() => {\n  disposed = true;'),
  );
  assert.ok(unmount, '执行实际卸载清理');
  let artistId = '5826';
  let cleanup;
  const requests = [];
  const queues = [];
  const failures = [];
  const ref = (value) => ({ value });
  const bindings = {
    ref,
    shallowRef: ref,
    computed: (getter) => ({
      get value() {
        return getter();
      },
    }),
    artist: ref({ id: 5826, name: '孙燕姿', pic: 'artist.jpg' }),
    getArtistId: () => artistId,
    disposed: false,
    detailFetchToken: 0,
    songFetchToken: 0,
    albumFetchToken: 0,
    mvFetchToken: 0,
    memoryFetchToken: 0,
    memoryMoreToken: 0,
    songLoader: null,
    loadMoreObserver: null,
    onUnmounted: (callback) => {
      cleanup = callback;
    },
    playlistStore: {},
    playerStore: {},
    toastStore: {
      loadFailed: (message) => failures.push(message),
      actionFailed: (message) => failures.push(message),
      unavailable: (message) => failures.push(message),
    },
    extractList: (response) => response.list,
    extractObject: (response) => response,
    mapArtistHotwordSong: (raw) => ({ ...raw }),
    completeSongMetadata: async (songs) => songs,
    sortSongs: (songs, field, order) =>
      field && order === 'desc' ? songs.slice().reverse() : songs,
    replaceQueueAndPlay: async (_playlist, _player, songs, _count, _first, options) => {
      queues.push({ songs, options });
      return true;
    },
    getArtistHotwordSongs: async (id, word, page, size) => {
      requests.push({ id, word, page, size });
      return overrides.fetch
        ? overrides.fetch(id, word, page, size)
        : { status: 1, total: 0, list: [] };
    },
    ...overrides.bindings,
  };
  const code = transformSync(
    declarations.map((node) => node.getText()).join('\n') + '\n' + unmount.getText(),
    { loader: 'ts' },
  ).code;
  const state = new Function(...Object.keys(bindings), `${code}\nreturn { ${names.join(', ')} };`)(
    ...Object.values(bindings),
  );
  return {
    ...state,
    requests,
    queues,
    failures,
    unmount: () => cleanup(),
    changeArtist: (id) => {
      artistId = id;
      state.resetArtistHotwords();
    },
  };
}

function hotwordCloud(width, count = 24, oversized = false) {
  const state = createHotwordHarness();
  const items = Array.from({ length: count }, (_, index) => ({
    word: `词${index}`,
    freq: count - index,
  }));
  const buttons = items.map((item, index) => ({
    dataset: { hotword: item.word },
    style: {},
    measurements: [],
    get offsetWidth() {
      const naturalWidth = oversized && index < 2 ? 950 : 96 + (index % 5) * 27;
      const maxWidth = Number.parseFloat(this.style.maxWidth);
      this.measurements.push(maxWidth);
      return Math.min(naturalWidth, maxWidth || naturalWidth);
    },
    get offsetHeight() {
      return 32 + (index % 4) * 8;
    },
  }));
  const container = { clientWidth: width, querySelectorAll: () => buttons };
  state.hotwords.value = items;
  state.hotwordCloudRef.value = container;
  return { state, buttons, container };
}

function assertHotwordCloud(state, buttons, width) {
  assert.equal(state.hotwordCloudReady.value, true);
  const boxes = buttons.map((button) => ({
    ...state.hotwordCloudPositions.value[button.dataset.hotword],
    width: button.offsetWidth,
    height: button.offsetHeight,
    word: button.dataset.hotword,
  }));
  for (const box of boxes) {
    assert.ok(box.left >= 0 && box.left + box.width <= width, `${box.word} 在横向边界内`);
    assert.ok(
      box.top >= 0 && box.top + box.height <= state.hotwordCloudHeight.value,
      `${box.word} 在纵向边界内`,
    );
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      assert.ok(
        a.left + a.width <= b.left ||
          b.left + b.width <= a.left ||
          a.top + a.height <= b.top ||
          b.top + b.height <= a.top,
        `${a.word} 与 ${b.word} 不能重叠`,
      );
    }
  }
  const hottest = boxes[0];
  assert.ok(Math.abs(hottest.left + hottest.width / 2 - width / 2) <= 0.5);
  assert.ok(Math.abs(hottest.top + hottest.height / 2 - state.hotwordCloudHeight.value / 2) <= 0.5);
}

for (const width of [600, 300, 80]) {
  test(`热词云实际执行 ${width}px、24 个按钮，两两无重叠且保留中心热词`, () => {
    const { state, buttons } = hotwordCloud(width);
    state.layoutHotwordCloud();
    assertHotwordCloud(state, buttons, width);
    if (width === 600) assert.ok(state.hotwordCloudHeight.value > 190, '允许增加行数与高度');
    const positions = structuredClone(state.hotwordCloudPositions.value);
    state.layoutHotwordCloud();
    assert.deepEqual(state.hotwordCloudPositions.value, positions, '同组热词保持稳定随机位置');
  });
}

test('超宽热词先限制实际 maxWidth 再测量，容器缩放后重新无碰撞排布', () => {
  const { state, buttons, container } = hotwordCloud(600, 24, true);
  state.layoutHotwordCloud();
  assert.equal(buttons[0].style.maxWidth, '584px');
  assert.equal(buttons[0].measurements[0], 584, '尺寸读取前已约束 DOM');
  assertHotwordCloud(state, buttons, 600);
  container.clientWidth = 240;
  state.layoutHotwordCloud();
  assert.equal(buttons[0].style.maxWidth, '224px');
  assert.equal(state.hotwordBubbleItemStyle(state.hotwords.value[0]).maxWidth, '224px');
  assertHotwordCloud(state, buttons, 240);
  container.clientWidth = 900;
  state.layoutHotwordCloud();
  assertHotwordCloud(state, buttons, 900);
});

test('热词合唱只为明确匹配的姓名补 ID 与对应头像，不污染其他歌手', () => {
  const state = createHotwordHarness();
  state.hotwordMeta.value = { singerName: 'Stefanie Sun', cover: 'hotword.jpg' };
  const entries = [
    { name: '孙燕姿' },
    { name: ' Stefanie Sun ' },
    { name: '陈奕迅' },
    { name: '孙燕姿合唱团' },
    { name: '' },
    { id: 99, name: '陈奕迅', pic: 'eason.jpg' },
    { id: 99, name: '孙燕姿' },
    { id: 5826, name: '孙燕姿', pic: 'existing.jpg' },
  ];
  const [result] = state.finalizeHotwordSongs([{ id: 'song', artists: entries }]);
  assert.deepEqual(result.artists, [
    { id: 5826, name: '孙燕姿', pic: 'artist.jpg' },
    { id: 5826, name: ' Stefanie Sun ', pic: 'hotword.jpg' },
    ...entries.slice(2),
  ]);
  assert.equal(result.singers, result.artists);
  assert.equal(result.coverUrl, 'hotword.jpg');
  assert.equal(entries[0].id, undefined, '不修改原始映射数据');
  const [singersOnly] = state.finalizeHotwordSongs([{ id: 'song', singers: [{ name: '陈奕迅' }] }]);
  assert.deepEqual(singersOnly.singers, [{ name: '陈奕迅' }]);
});

function pageSongs(start, count) {
  return Array.from({ length: count }, (_, index) => ({
    id: String(start + index),
    hash: `H${start + index}`,
  }));
}

function deferredHotwordPage() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('播放全部加载超过 100 首的全部分页后按当前排序建队列，防止连点重复请求', async () => {
  const gate = deferredHotwordPage();
  const state = createHotwordHarness({
    fetch: (_id, _word, page) => {
      if (page === 2) return gate.promise;
      return { status: 1, total: 237, list: page === 1 ? pageSongs(1, 100) : pageSongs(201, 37) };
    },
  });
  await state.selectHotword('世界');
  state.hotwordSortField.value = 'title';
  state.hotwordSortOrder.value = 'desc';
  const playing = state.playAllHotwordSongs();
  assert.equal(state.hotwordSongsPlaying.value, true);
  assert.equal(state.queues.length, 0, '分页完成前不能播放');
  await state.playAllHotwordSongs();
  gate.resolve({ status: 1, total: 237, list: pageSongs(101, 100) });
  await playing;
  assert.deepEqual(
    state.requests.map(({ page, size }) => [page, size]),
    [
      [1, 100],
      [2, 100],
      [3, 100],
    ],
  );
  assert.equal(state.queues.length, 1);
  assert.equal(state.queues[0].songs.length, 237);
  assert.equal(state.queues[0].songs[0].id, '237');
  assert.equal(state.queues[0].options.queueId, 'queue:artist:hotword:5826:世界');
  assert.equal(state.hotwordSongsHasMore.value, false);
  assert.equal(state.hotwordSongsPlaying.value, false);
  assert.deepEqual(state.failures, []);
});

for (const failure of ['重复页', '空页', '接口错误', '请求抛错', '元数据补齐抛错']) {
  test(`播放全部遇到${failure}立即停止并提示，不静默播放已加载页`, async () => {
    let metadataCalls = 0;
    const state = createHotwordHarness({
      fetch: (_id, _word, page) => {
        if (page === 1) return { status: 1, total: 250, list: pageSongs(1, 100) };
        if (failure === '请求抛错') throw new Error('network');
        if (failure === '接口错误') return { status: 0, list: [] };
        return { status: 1, total: 250, list: failure === '空页' ? [] : pageSongs(1, 100) };
      },
      bindings: {
        completeSongMetadata: async (songs) => {
          metadataCalls += 1;
          if (failure === '元数据补齐抛错' && metadataCalls === 2) throw new Error('metadata');
          return songs;
        },
      },
    });
    await state.selectHotword('世界');
    await state.playAllHotwordSongs();
    assert.equal(state.requests.length, 2, '不能对重复页无限循环');
    assert.equal(state.queues.length, 0);
    assert.deepEqual(state.failures, ['热词歌曲']);
    assert.equal(state.hotwordSongsPage.value, 1, '失败页可重试');
    assert.equal(state.hotwordSongsLoading.value, false);
    assert.equal(state.hotwordSongsPlaying.value, false);
  });
}

test('热词追加页内部重复歌曲只计一次，短页仍继续加载直到总数完整', async () => {
  const state = createHotwordHarness({
    fetch: (_id, _word, page) => ({
      status: 1,
      total: 103,
      list:
        page === 1
          ? pageSongs(1, 100)
          : page === 2
            ? [...pageSongs(101, 1), ...pageSongs(101, 1)]
            : pageSongs(102, 2),
    }),
  });
  await state.selectHotword('世界');
  await state.playAllHotwordSongs();
  assert.equal(state.requests.length, 3);
  assert.equal(state.queues[0].songs.length, 103);
  assert.equal(new Set(state.queues[0].songs.map(({ id }) => id)).size, 103);
});

for (const interruption of ['切词', '切词再切回', '切歌手路由', '卸载']) {
  test(`播放全部等待分页时${interruption}中止旧任务，不覆盖新词也不播放`, async () => {
    const gate = deferredHotwordPage();
    const state = createHotwordHarness({
      fetch: (_id, word, page) => {
        if (page === 2) return gate.promise;
        return {
          status: 1,
          total: word === '世界' ? 150 : 1,
          list: word === '世界' ? pageSongs(1, 100) : pageSongs(999, 1),
        };
      },
    });
    await state.selectHotword('世界');
    const playing = state.playAllHotwordSongs();
    if (interruption === '卸载') state.unmount();
    else if (interruption === '切歌手路由') {
      state.changeArtist('99');
      await state.selectHotword('时间');
    } else {
      await state.selectHotword('时间');
      if (interruption === '切词再切回') await state.selectHotword('世界');
    }
    const expected = state.hotwordSongs.value.slice();
    gate.resolve({ status: 1, total: 150, list: pageSongs(101, 50) });
    await playing;
    assert.equal(state.queues.length, 0);
    assert.deepEqual(state.hotwordSongs.value, expected);
    assert.equal(state.requests.filter(({ page }) => page > 1).length, 1);
    assert.deepEqual(state.failures, []);
    if (interruption !== '卸载') {
      assert.equal(state.hotwordSongsLoading.value, false);
      assert.equal(state.hotwordSongsPlaying.value, false);
    }
  });
}

test('切词发生在分页元数据补齐期间仍中止播放全部', async () => {
  const gate = deferredHotwordPage();
  let calls = 0;
  const state = createHotwordHarness({
    fetch: (_id, word, page) => ({
      status: 1,
      total: word === '世界' ? 150 : 1,
      list:
        word !== '世界'
          ? pageSongs(999, 1)
          : pageSongs(page === 1 ? 1 : 101, page === 1 ? 100 : 50),
    }),
    bindings: {
      completeSongMetadata: async (songs) => {
        calls += 1;
        return calls === 2 ? gate.promise : songs;
      },
    },
  });
  await state.selectHotword('世界');
  const playing = state.playAllHotwordSongs();
  await Promise.resolve();
  await state.selectHotword('时间');
  gate.resolve(pageSongs(101, 50));
  await playing;
  assert.equal(state.queues.length, 0);
  assert.equal(state.hotwordSongs.value[0].id, '999');
  assert.deepEqual(state.failures, []);
});

test('播放全部按钮保持全部 N 的文案并在批量加载期间禁用两个加载入口', () => {
  assert.match(artistDetailSource, /播放全部 \{\{ hotwordSongsTotal \|\| hotwordSongs.length \}\}/);
  assert.match(
    artistDetailSource,
    /:disabled="\s*hotwordSongs.length === 0 \|\| hotwordSongsLoading \|\| hotwordSongsPlaying\s*"/,
  );
  assert.match(artistDetailSource, /:disabled="hotwordSongsLoading \|\| hotwordSongsPlaying"/);
});
