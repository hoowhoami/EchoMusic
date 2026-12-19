import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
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
