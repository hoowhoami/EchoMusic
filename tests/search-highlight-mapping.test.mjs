import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const compile = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, name);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};
const cover = compile('../src/renderer/utils/cover.ts', {
  '@/plugins/coverFallback': {},
  './themedCover': {},
});
const shared = compile('../src/renderer/utils/mappers/shared.ts', {
  '../cover': cover,
  '../../../shared/object': compile('../src/shared/object.ts'),
});
const { mapSearchSong } = compile('../src/renderer/utils/mappers/song.ts', { './shared': shared });

test('search tag=em markup is stripped from plain fields and kept for highlights', () => {
  const song = mapSearchSong({
    MixSongID: 108429523,
    SongName: '<em>寂静之声</em> (钢琴纯音乐)',
    FileName: '<em>Simon</em> & <em>Garfunkel</em> - 寂静之声',
    SingerName: '<em>Simon</em> & <em>Garfunkel</em>',
    Singers: [{ name: '<em>Simon & Garfunkel</em>', id: 101 }],
    AlbumName: 'Wednesday <em>Morning</em> 3AM',
    AlbumID: '12345',
    Auxiliary: '译名 : <em>寂静之声</em>',
    Duration: 183000,
    FileHash: 'ABC',
  });

  assert.equal(song.title, '寂静之声 (钢琴纯音乐)');
  assert.equal(song.artist, 'Simon & Garfunkel');
  assert.deepEqual(
    song.artists.map((item) => item.name),
    ['Simon & Garfunkel'],
  );
  assert.equal(song.album, 'Wednesday Morning 3AM');
  assert.equal(song.auxiliary, '译名 : <em>寂静之声</em>');
  assert.deepEqual(song.highlights, { album: 'Wednesday <em>Morning</em> 3AM' });
});

test('search without tag=em keeps plain auxiliary and omits highlights', () => {
  const song = mapSearchSong({
    MixSongID: 108429523,
    SongName: '寂静之声 (钢琴纯音乐)',
    SingerName: 'Simon & Garfunkel',
    Singers: [{ name: 'Simon & Garfunkel' }],
    AlbumName: 'Wednesday Morning 3AM',
    Auxiliary: '《机动战士高达ZZ》动画第26-47集OP',
    FileHash: 'ABC',
  });

  assert.equal(song.auxiliary, '《机动战士高达ZZ》动画第26-47集OP');
  assert.equal(song.highlights, undefined);
  assert.equal(song.album, 'Wednesday Morning 3AM');
});

test('non-译名 auxiliary keeps server emphasis markers', () => {
  const song = mapSearchSong({
    MixSongID: 1,
    SongName: 'Silent  <em>Night</em>',
    Singers: [],
    SingerName: 'Unknown',
    Auxiliary: '《<em>寂静</em>岭》动画 OP',
    FileHash: 'H',
  });

  assert.equal(song.auxiliary, '《<em>寂静</em>岭》动画 OP');
  assert.equal(song.highlights, undefined);
});
