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
const albumAudios = compile('../src/renderer/utils/albumAudios.ts', {
  '../../shared/object': object,
});
const albumDynamicCover = compile('../src/renderer/utils/albumDynamicCover.ts');

const albumInfo = {
  album_name: '微微',
  publish_date: '2009-08-18',
  category: 1,
  sizable_cover: 'http://imge.kugou.com/stdmusic/{size}/20241029/20241029161103543086.jpg',
  intro: '郭顶2009个人全新创作专辑《微微》',
  authors: [
    {
      author_name: '郭顶',
      author_id: 954,
      avatar: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/20230807/20230807095403214.jpg',
    },
  ],
  publish_company: 'Go East Music Entertainment Consulting Limited',
  album_id: 979601,
  grade: 8.6,
  grade_count: 59,
  language: '国语',
  type: '录音室专辑',
  // 顺序按接口原样：先年度爆款（type 3），再全景声（type 4）
  album_tags: [
    { type: 3, desc: '年度爆款', ip_id: 102106, is_theme_publish: 0, pid: 102151 },
    { type: 4, desc: '全景声', is_theme_publish: 0 },
  ],
  album_audios_timelength: 2189761,
  style_tag: '2009发行 · 流行 · 国语',
  short_intro_v2: '《微微》是郭顶四年磨一剑的杰作，其音乐风格多元且富有诗意。',
  dycover: {
    h264_url: 'http://kgv.stream.tencentmusic.com/a.mp4?x=1',
    h264_backup_url: ['http://kgv.stream.tencentmusic.com/a.mp4?x=1&isbak=1'],
  },
};
const songItem = {
  album_info: {
    album_name: '微微',
    cover: 'http://imge.kugou.com/stdmusic/{size}/20241029/20241029161103543086.jpg',
  },
  audio_info: {
    duration: 200280,
    hash: '5D5823BF6BC77E3556A92E79E4298DE9',
    hash_320: '7E4FB16AECE6A40D8F5E993D6198C4BB',
    hash_flac: '397E76C4AE42510F59B058D449B9F96B',
    hash_high: '',
  },
  authors: [{ author_id: 954, author_name: '郭顶' }],
  base: {
    album_audio_id: 32215696,
    album_id: 979601,
    audio_id: 20656,
    audio_name: '幸运大门',
    author_name: '郭顶',
    is_publish: 1,
  },
  copyright: { privilege: 10 },
  deprecated: { old_cpy: 0, pay_type: 3 },
  trans_param: {
    union_cover: 'http://imge.kugou.com/stdmusic/{size}/20241029/20241029161103543086.jpg',
  },
};
const payload = {
  status: 1,
  data: {
    song_data: { total: 10, song_list: [songItem] },
    album_info: albumInfo,
  },
};

test('parses new album audios payload and maps album meta fields', () => {
  const parsed = albumAudios.parseAlbumAudiosResponse(payload);
  assert.ok(parsed);
  assert.equal(parsed.total, 10);
  assert.equal(parsed.albumRaw.song_count, 10);
  assert.equal(parsed.songs.length, 1);

  const meta = playlist.mapAlbumDetailMeta(parsed.albumRaw);
  assert.equal(meta.id, 979601);
  assert.equal(meta.name, '微微');
  assert.equal(meta.publishTime, '2009-08-18');
  assert.equal(meta.songCount, 10);
  assert.equal(meta.shortIntroV2, albumInfo.short_intro_v2);
  assert.equal(meta.intro, albumInfo.intro);
  assert.equal(meta.styleTag, '2009发行 · 流行 · 国语');
  assert.equal(meta.grade, 8.6);
  assert.equal(meta.gradeCount, 59);
  assert.equal(meta.publishCompany, albumInfo.publish_company);
  assert.equal(meta.company, albumInfo.publish_company);
  assert.equal(meta.totalDuration, 2189.761);
  assert.equal(meta.category, '1');
  assert.equal(meta.language, '国语');
  assert.equal(meta.type, '录音室专辑');
  assert.equal(meta.singerName, '郭顶');
  assert.equal(meta.singerId, 954);
  assert.match(meta.pic, /stdmusic\/400\//);
  assert.deepEqual(meta.tags, [
    { desc: '年度爆款', type: 3, ipId: 102106, pid: 102151, isThemePublish: 0 },
    { desc: '全景声', type: 4, isThemePublish: 0 },
  ]);

  // 直接传嵌套的 data 结构也能得到同样的专辑字段
  const nestedMeta = playlist.mapAlbumDetailMeta(payload.data);
  assert.equal(nestedMeta.id, 979601);
  assert.equal(nestedMeta.songCount, 10);
  assert.equal(nestedMeta.shortIntroV2, albumInfo.short_intro_v2);
});

test('invalid or unsupported album audios payloads return null for legacy fallback', () => {
  assert.equal(albumAudios.parseAlbumAudiosResponse(null), null);
  assert.equal(albumAudios.parseAlbumAudiosResponse({ status: 0 }), null);
  assert.equal(albumAudios.parseAlbumAudiosResponse({ status: 1, data: {} }), null);
  assert.equal(
    albumAudios.parseAlbumAudiosResponse({ status: 1, data: { album_info: albumInfo } }),
    null,
  );
  assert.equal(
    albumAudios.parseAlbumAudiosResponse({ status: 1, data: { song_data: { song_list: [] } } }),
    null,
  );
  assert.equal(
    albumAudios.parseAlbumAudiosResponse({
      status: 1,
      data: { album_info: {}, song_data: { total: 0, song_list: [] } },
    }),
    null,
  );
});

test('new album audios pagination uses song_data total with a count fallback', () => {
  assert.equal(albumAudios.hasMoreAlbumAudios(1, 30, 10, 10), false);
  assert.equal(albumAudios.hasMoreAlbumAudios(1, 30, 30, 50), true);
  assert.equal(albumAudios.hasMoreAlbumAudios(2, 30, 20, 50), false);
  assert.equal(albumAudios.hasMoreAlbumAudios(2, 30, 30, 61), true);
  assert.equal(albumAudios.hasMoreAlbumAudios(1, 30, 30, 0), true);
  assert.equal(albumAudios.hasMoreAlbumAudios(1, 30, 10, 0), false);
});

test('maps album audio song items including base.audio_id and new hashes', () => {
  const mapped = song.mapAlbumSong(songItem);
  assert.equal(mapped.id, '32215696');
  assert.equal(mapped.mixSongId, 32215696);
  assert.equal(mapped.fileId, 20656);
  assert.equal(mapped.title, '幸运大门');
  assert.equal(mapped.name, '幸运大门');
  assert.equal(mapped.artist, '郭顶');
  assert.deepEqual(mapped.artists, [{ id: '954', name: '郭顶', pic: undefined }]);
  assert.equal(mapped.albumName, '微微');
  assert.equal(mapped.albumId, '979601');
  assert.equal(mapped.duration, 200);
  assert.equal(mapped.hash, '5D5823BF6BC77E3556A92E79E4298DE9');
  assert.equal(mapped.privilege, 10);
  assert.equal(mapped.payType, 3);
  assert.match(mapped.coverUrl, /stdmusic\/400\//);
  assert.deepEqual(
    mapped.relateGoods.map((good) => good.quality),
    ['320', 'flac'],
  );
});

test('maps album_info.dycover from the new aggregated response', () => {
  assert.deepEqual(albumDynamicCover.mapAlbumInfoDynamicCover(albumInfo, '979601'), {
    albumId: '979601',
    urls: [
      'http://kgv.stream.tencentmusic.com/a.mp4?x=1',
      'http://kgv.stream.tencentmusic.com/a.mp4?x=1&isbak=1',
    ],
  });
  assert.deepEqual(
    albumDynamicCover.mapAlbumInfoDynamicCover({ album_id: 979601, dycover: albumInfo.dycover }),
    {
      albumId: '979601',
      urls: [
        'http://kgv.stream.tencentmusic.com/a.mp4?x=1',
        'http://kgv.stream.tencentmusic.com/a.mp4?x=1&isbak=1',
      ],
    },
  );
  assert.equal(albumDynamicCover.mapAlbumInfoDynamicCover({ album_id: 979601 }), null);
  assert.equal(
    albumDynamicCover.mapAlbumInfoDynamicCover({
      album_id: 979601,
      dycover: { h264_url: 'javascript:alert(1)' },
    }),
    null,
  );
});
