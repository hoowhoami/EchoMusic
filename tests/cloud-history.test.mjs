import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const compileModule = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(read(path), { loader: 'ts', format: 'cjs' }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected import ${name} for ${path}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};
const historyStats = compileModule('../src/shared/historyStats.ts');
const cloudHistory = compileModule('../src/renderer/utils/cloudHistory.ts', {
  '../../shared/historyStats': historyStats,
});

test('云端历史行按协议规整：ot 秒转毫秒、op=0 墓碑保留、缺失时间记为 -1', () => {
  const page = cloudHistory.normalizeYouthHistoryPage({
    status: 1,
    error_code: 0,
    data: {
      bp: 'next-cursor',
      has_more: true,
      userid: 12345,
      songs: [
        {
          mxid: '9007199254741',
          ot: 1700000000,
          pc: 7,
          op: 1,
          info: {
            name: '云端歌曲',
            singername: '歌手甲',
            hash: 'a'.repeat(32),
            cover: 'http://c1.kgimg.com/cover/{size}.jpg',
            album_id: 55,
            timelen: 240000,
            privilege: 8,
            albuminfo: { name: '云端专辑' },
            singerinfo: [
              { id: 1, name: '歌手甲' },
              { id: 2, name: '歌手乙' },
            ],
            hash_320: 'b'.repeat(32),
            hash_sq: 'c'.repeat(32),
            relate_goods: [{ hash: 'd'.repeat(32), level: 5, quality: 'flac' }],
          },
        },
        { mxid: '456', op: 0, pc: 0 },
        { mxid: '789', ot: 1700000002, info: { name: '无 op 字段' } },
      ],
    },
  });
  assert.equal(page.cursor, 'next-cursor');
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.summary, {
    user_id: '12345',
    cursor: 'next-cursor',
    has_more: true,
  });
  assert.equal(page.items.length, 3);
  const [first, tombstone, implicit] = page.items;
  assert.equal(first.id, '9007199254741');
  assert.equal(first.playedAt, 1700000000000);
  assert.equal(first.playCount, 7);
  assert.equal(first.operation, 1);
  assert.equal(first.song.title, '云端歌曲');
  assert.equal(first.song.artist, '歌手甲');
  assert.equal(first.song.albumName, '云端专辑');
  assert.equal(first.song.albumId, '55');
  assert.equal(first.song.duration, 240);
  assert.equal(first.song.hash, 'a'.repeat(32));
  assert.equal(first.song.mixSongId, 9007199254741);
  assert.equal(first.song.coverUrl, 'https://imge.kugou.com/cover/400.jpg');
  assert.deepEqual(
    first.song.artists.map((item) => item.name),
    ['歌手甲', '歌手乙'],
  );
  assert.ok(first.song.relateGoods.some((item) => item.quality === '320'));
  assert.ok(first.song.relateGoods.some((item) => item.quality === 'flac'));

  assert.equal(tombstone.operation, 0);
  assert.equal(tombstone.playedAt, -1);
  assert.equal(implicit.operation, 1);
  assert.equal(implicit.playedAt, 1700000002000);
});

test('业务失败响应抛错并优先使用上游文案', () => {
  assert.throws(
    () =>
      cloudHistory.normalizeYouthHistoryPage({
        status: 0,
        error_code: 20017,
        error_message: '账号登录态失效',
      }),
    /账号登录态失效/,
  );
  assert.throws(
    () => cloudHistory.normalizeYouthHistoryPage({ status: 1, error_code: 12 }),
    /读取云端播放历史失败/,
  );
  assert.equal(
    cloudHistory.extractCloudErrorMessage(
      { response: { body: { status: 0, msg: '上游拒绝' } } },
      '兜底',
    ),
    '上游拒绝',
  );
  assert.equal(
    cloudHistory.extractCloudErrorMessage(new Error('删除被拒绝'), '兜底'),
    '删除被拒绝',
  );
  assert.equal(cloudHistory.extractCloudErrorMessage(new Error('API Error: 502'), '兜底'), '兜底');
  assert.equal(cloudHistory.extractCloudErrorMessage(null, '兜底'), '兜底');
});

test('听歌排行行规整：去掉歌手前缀、听歌次数单列、summary 保留总数', () => {
  const page = cloudHistory.normalizeYouthRankPage({
    status: 1,
    error_code: 0,
    data: {
      listen_total: 1077,
      total_week: 12,
      total_history: 345,
      lists: [
        {
          album_audio_id: 50001,
          id: 88,
          name: '云朵 Music - 我的楼兰',
          singername: '云朵 Music',
          album_name: '长专辑名称',
          hash: 'h'.repeat(32),
          image: 'http://c1.kgimg.com/rank/{size}.png',
          duration: 240000,
          privilege: 10,
          listen_count: 127,
          hash_128: '1'.repeat(32),
          hash_320: '2'.repeat(32),
          hash_sq: '3'.repeat(32),
        },
      ],
    },
  });
  assert.equal(page.summary.listen_total, 1077);
  assert.equal(page.summary.total_week, 12);
  assert.equal(page.summary.total_history, 345);
  assert.equal('lists' in page.summary, false);
  assert.equal(page.items.length, 1);
  const [first] = page.items;
  assert.equal(first.id, '50001');
  assert.equal(first.listenCount, 127);
  assert.equal(first.song.title, '我的楼兰');
  assert.equal(first.song.artist, '云朵 Music');
  assert.equal(first.song.albumName, '长专辑名称');
  assert.equal(first.song.duration, 240);
  assert.equal(first.song.mixSongId, 50001);
  assert.equal(first.song.coverUrl, 'https://imge.kugou.com/rank/400.png');
  assert.equal(first.song.listenCount, 127);
  const qualities = first.song.relateGoods.map((item) => item.quality);
  assert.ok(qualities.includes('128') && qualities.includes('320') && qualities.includes('flac'));

  const total = cloudHistory.normalizeYouthRankTotal({
    status: 1,
    data: { listen_total: 1077, cover: 'a,b,c' },
  });
  assert.deepEqual(total, { listen_total: 1077, cover: 'a,b,c' });
});

test('合并本机与云端历史：按曲目 id 归并、同名不同 id 不合并、按最近时间倒序', () => {
  const local123 = {
    song: { id: '123', mixSongId: 123, title: '同名歌曲', hash: 'local123' },
    lastPlayedAt: 1000,
    historyKey: '123:1000',
  };
  const local456 = {
    song: { id: '456', mixSongId: 456, title: '同名歌曲', hash: 'local456' },
    lastPlayedAt: 3000,
    historyKey: '456:3000',
  };
  const cloudRecords = [
    {
      id: '123',
      song: { id: '123', mixSongId: 123, title: '云端歌曲', hash: 'cloud123' },
      playedAt: 5000,
      sequence: 1,
    },
    {
      id: '789',
      song: { id: '789', mixSongId: 789, title: '同名歌曲', hash: 'cloud789' },
      playedAt: 10000,
      sequence: 2,
    },
  ];
  const merged = cloudHistory.mergeRecentHistory([local123, local456], cloudRecords);
  assert.deepEqual(
    merged.map((entry) => entry.id),
    ['789', '123', '456'],
  );
  const merged123 = merged.find((entry) => entry.id === '123');
  assert.equal(merged123.lastPlayedAt, 5000);
  assert.equal(merged123.hasLocal, true);
  assert.equal(merged123.hasCloud, true);
  assert.deepEqual(merged123.localKeys, ['123:1000']);
  // 本机与云端同时存在时展示本机歌曲快照，但取较新的播放时间
  assert.equal(merged123.song.title, '同名歌曲');
  assert.equal(merged123.song.hash, 'local123');
  assert.equal(merged123.song.historyKey, '123:1000');
  assert.equal(merged123.song.lastPlayedAt, 5000);

  const cloudOnly = merged.find((entry) => entry.id === '789');
  assert.equal(cloudOnly.hasLocal, false);
  assert.equal(cloudOnly.hasCloud, true);
  assert.equal(cloudOnly.song.historyKey, 'cloud:789');
  assert.equal(cloudOnly.lastPlayedAt, 10000);

  const localOnly = merged.find((entry) => entry.id === '456');
  assert.equal(localOnly.hasLocal, true);
  assert.equal(localOnly.hasCloud, false);
  assert.equal(localOnly.song.historyKey, '456:3000');

  // 云端记录时间更旧时不回退本机时间
  const olderCloud = cloudHistory.mergeRecentHistory(
    [local123],
    [{ id: '123', song: local123.song, playedAt: 500, sequence: 1 }],
  );
  assert.equal(olderCloud[0].lastPlayedAt, 1000);

  // 同一播放时间按 id 升序
  const sameTime = cloudHistory.mergeRecentHistory(
    [],
    [
      { id: '20', song: { id: '20', mixSongId: 20, title: 'B' }, playedAt: 100, sequence: 2 },
      { id: '10', song: { id: '10', mixSongId: 10, title: 'A' }, playedAt: 100, sequence: 1 },
    ],
  );
  assert.deepEqual(
    sameTime.map((entry) => entry.id),
    ['10', '20'],
  );
});

test('云端删除曲目 id 仅接受有限正整数，非曲库歌曲返回 0', () => {
  assert.equal(cloudHistory.resolveCloudSongId({ id: '123', mixSongId: 123 }), 123);
  assert.equal(cloudHistory.resolveCloudSongId({ id: '456', mixSongId: 0 }), 456);
  assert.equal(cloudHistory.resolveCloudSongId({ id: 'local:track', mixSongId: 0 }), 0);
  assert.equal(cloudHistory.resolveCloudSongId({ id: '0', mixSongId: 0 }), 0);
  assert.equal(cloudHistory.resolveCloudSongId(null), 0);
});

test('songVersionId 优先级与 uint64 十进制字符串精度对齐 Next SongIdentity', () => {
  const { songVersionId, catalogCompletionId } = historyStats;
  assert.equal(songVersionId({ id: 'kugou:x', song_id: '9007199254740993' }), '9007199254740993');
  assert.equal(songVersionId({ id: '42', song_id: '007' }), '7');
  assert.equal(songVersionId({ id: '42', song_id: '0' }), '42');
  assert.equal(
    songVersionId({ id: '42', song_id: '0', metadata: { cloud_source: { song_id: 77 } } }),
    '77',
  );
  assert.equal(
    songVersionId({ id: '42', song_id: '100', metadata: { cloud_source: { song_id: 77 } } }),
    '100',
  );
  // EchoMusic 原生 mixSongId 在缺省 song_id 时代表曲库 MixSongID，优先于数字 id。
  assert.equal(songVersionId({ id: '42', mixSongId: 123 }), '123');
  assert.equal(songVersionId({ id: '42', mixSongId: '0' }), '42');
  assert.equal(
    songVersionId({ id: 'kugou:hash', mixSongId: 0, plugin_data: { song_id: '999' } }),
    '',
  );
  // song.songId（部分 mapper 写入 audio_id）不得被误当成 MixSongID。
  assert.equal(songVersionId({ id: 'abc-hash', mixSongId: 0, songId: 888 }), '');

  assert.equal(catalogCompletionId({ id: 'custom', song_id: '123' }), '123');
  assert.equal(catalogCompletionId({ id: '123', mixSongId: 123, pluginSource: 'p/src' }), '');
  assert.equal(
    catalogCompletionId({ id: '123', mixSongId: 123, metadata: { plugin_source: 'p/src' } }),
    '',
  );
  assert.equal(catalogCompletionId({ id: '123', local_path: '/music/a.flac' }), '');
  assert.equal(catalogCompletionId({ id: '123', localPath: 'C:\a.flac' }), '');
});

test('最近播放分组：不同显式版本不因同 hash 合并，同版本本地残留行合并成一组', () => {
  const hash = 'ABCDEF0123456789ABCDEF0123456789';
  const localA1 = {
    song: {
      id: 'kugou:' + hash,
      song_id: '123',
      mixSongId: 0,
      title: '版本123',
      hash,
      playCount: 2,
    },
    lastPlayedAt: 1000,
    historyKey: '123:1000',
  };
  const localA2 = {
    song: { id: 'alias:' + hash, song_id: '123', mixSongId: 0, title: '版本123旧别名', hash },
    lastPlayedAt: 500,
    historyKey: 'alias:500',
  };
  const localB = {
    song: { id: 'other:' + hash, song_id: '456', mixSongId: '0', title: '版本456', hash },
    lastPlayedAt: 3000,
    historyKey: '456:3000',
  };
  const cloud123 = {
    id: '123',
    song: { id: '123', mixSongId: 123, title: '云端123', hash, playCount: 90 },
    playedAt: 2000,
    sequence: 1,
    playCount: 90,
  };
  const merged = cloudHistory.mergeRecentHistory([localA1, localA2, localB], [cloud123]);
  assert.equal(merged.length, 2, '版本123与版本456各自成组，123与云端mxid=123合并');
  const group123 = merged.find((entry) => entry.group === 'catalog:123');
  assert.ok(group123);
  assert.equal(group123.songId, 123);
  assert.equal(group123.hasLocal, true);
  assert.equal(group123.hasCloud, true);
  assert.deepEqual([...group123.localKeys].sort(), ['123:1000', 'alias:500']);
  assert.equal(group123.lastPlayedAt, 2000);
  assert.equal(group123.song.playCount, 2, '云端 play_count=90 不覆盖本机播放次数账本');

  const group456 = merged.find((entry) => entry.group === 'catalog:456');
  assert.ok(group456);
  assert.equal(group456.songId, 456);
  assert.deepEqual(group456.localKeys, ['456:3000']);

  // 无显式版本（无 song_id、mixSongId=0、非数字 id）时仍按 Next groupKey 回退 audio:<hash> 归并。
  const noVersion1 = {
    song: { id: 'cloud:' + hash, mixSongId: 0, hash },
    lastPlayedAt: 100,
    historyKey: 'k1',
  };
  const noVersion2 = {
    song: { id: 'legacy:' + hash, mixSongId: 0, hash: hash.toLowerCase() },
    lastPlayedAt: 200,
    historyKey: 'k2',
  };
  const fallback = cloudHistory.mergeRecentHistory([noVersion1, noVersion2], []);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].group, `audio:${hash.toLowerCase()}`);
  assert.equal(fallback[0].songId, 0, '非目录组不提交云端删除');
});

test('resolveCloudSongId 排除私有插件源、本地文件与 AudioID 误用', () => {
  assert.equal(cloudHistory.resolveCloudSongId({ id: 'custom', song_id: '123', hash: 'h' }), 123);
  assert.equal(
    cloudHistory.resolveCloudSongId({ id: 'custom', songId: '123', mixSongId: 0, hash: 'h' }),
    0,
    'songVersionId 只认内部 song_id，未盖章的原始 songId 不直接当目录 mxid',
  );
  assert.equal(
    cloudHistory.resolveCloudSongId({ id: '123', mixSongId: 123, pluginSource: 'p/s' }),
    0,
  );
  assert.equal(
    cloudHistory.resolveCloudSongId({ id: 'custom', song_id: '123', local_path: '/x' }),
    0,
  );
  assert.equal(
    cloudHistory.resolveCloudSongId({ id: 'abcd-hash', mixSongId: 0, albumAudioId: 456 }),
    0,
    'albumAudioId 不再单独充当云端历史删除 mxid',
  );
});
