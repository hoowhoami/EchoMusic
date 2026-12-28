import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as artistEffect from '../src/shared/artistAudioEffect.ts';
import * as audio from '../src/shared/audio.ts';

const {
  normalizeArtistId,
  normalizeArtistName,
  extractTrackArtists,
  buildTrackArtistSignature,
  rankArtistEffectsForTrack,
  trackMatchesArtistIdentity,
  artistIdentityKey,
  classifyArtistAutoSwitchPlayback,
  isMultiArtistTrack,
} = artistEffect;

test('歌手 ID 与名称规范化', () => {
  assert.equal(normalizeArtistId(6811), '6811');
  assert.equal(normalizeArtistId(' 006811 '), '6811');
  assert.equal(normalizeArtistId('900719925474099312345'), '900719925474099312345');
  assert.equal(normalizeArtistId(0), '');
  assert.equal(normalizeArtistId('0'), '');
  assert.equal(normalizeArtistId('000'), '');
  assert.equal(normalizeArtistId(-3), '');
  assert.equal(normalizeArtistId('-12'), '');
  assert.equal(normalizeArtistId('abc'), '');
  assert.equal(normalizeArtistId(1e21), '');
  assert.equal(normalizeArtistId(null), '');

  assert.equal(normalizeArtistName('  张  韶涵 \n'), '张 韶涵');
  assert.equal(normalizeArtistName('  A   B '), 'a b');
  assert.equal(normalizeArtistName(123), '');
});

test('曲目歌手提取合并同引用与缺 ID 项，并在结构化字段缺失时回退文本拆分', () => {
  const refs = [{ id: 6811, name: '张韶涵' }, { name: '吴青峰' }];
  const artists = extractTrackArtists({ artists: refs, singers: refs, artist: '张韶涵, 吴青峰' });
  assert.deepEqual(
    artists.map((item) => [item.id, item.name]),
    [
      ['6811', '张韶涵'],
      ['', '吴青峰'],
    ],
  );

  // 一处只有名字、另一处补齐 ID 时合并为同一位歌手并补入 ID。
  const merged = extractTrackArtists({
    artists: [{ name: ' 吴青峰 ' }],
    singers: [{ id: '20', name: '吴青峰' }],
  });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, '20');

  const fallback = extractTrackArtists({
    artist: 'A & B、C / D feat. E ft. F，G，H',
    artists: [],
  });
  assert.deepEqual(
    fallback.map((item) => item.name),
    ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
  );
  assert.deepEqual(extractTrackArtists({}), []);
  assert.notEqual(
    buildTrackArtistSignature({ artist: 'A' }),
    buildTrackArtistSignature({ artist: 'B' }),
  );
});

const file = (id, artistId, artistName, importedAt = 1, source = 'artist') => ({
  id,
  name: id,
  size: 1,
  importedAt,
  kind: 'community-ir',
  impulseResponsePath: `/${id}.wav`,
  source,
  ...(artistId ? { artistId } : {}),
  ...(artistName ? { artistName } : {}),
});

test('歌手匹配：双方有 ID 严格比 ID，任一方缺 ID 回退规范化名，非歌手分类不参与', () => {
  const aEffect = file('community-effect-1', '1', '歌手A');
  // 双方都有 ID 但不同：不能因为名字相同就误配。
  const sameNameDifferentId = { artist: '歌手A', artists: [{ id: 999, name: '歌手A' }] };
  assert.equal(rankArtistEffectsForTrack(sameNameDifferentId, [aEffect]).length, 0);

  const idMatched = { artist: '改名了', artists: [{ id: '1', name: '改名了' }] };
  assert.equal(rankArtistEffectsForTrack(idMatched, [aEffect])[0].matchedBy, 'id');

  // 任一方缺 ID 时按规范化名称匹配。
  const trackNoId = { artist: '歌手a', artists: [{ name: '歌手a' }] };
  assert.equal(rankArtistEffectsForTrack(trackNoId, [aEffect])[0].matchedBy, 'name');
  const effectNoId = file('community-effect-2', '', ' 歌手A ');
  assert.equal(rankArtistEffectsForTrack(trackNoId, [effectNoId])[0].matchedBy, 'name');

  // 市场/耳机音效即使带歌手名也不参与。
  assert.equal(
    rankArtistEffectsForTrack(trackNoId, [file('m1', '', '歌手A', 1, 'market')]).length,
    0,
  );
  assert.equal(
    rankArtistEffectsForTrack(trackNoId, [{ ...aEffect, artistId: '', artistName: '' }]).length,
    0,
  );
});

test('同一歌手多个音效按导入时间最新优先并提供锁存辅助；多歌手曲目候选恒为空', () => {
  const soloTrack = { artists: [{ id: '1', name: '歌手A' }] };
  const ranked = rankArtistEffectsForTrack(soloTrack, [
    file('a-b', '1', '歌手A', 100),
    file('a-c', '1', '歌手A', 100),
    file('a-old', '1', '歌手A', 10),
  ]);
  assert.deepEqual(
    ranked.map((item) => item.file.id),
    ['a-b', 'a-c', 'a-old'],
  );

  const artists = extractTrackArtists(soloTrack);
  const identity = { id: '1', normName: '歌手a' };
  assert.equal(trackMatchesArtistIdentity(artists, identity), true);
  assert.equal(
    trackMatchesArtistIdentity([{ id: '', name: '', normName: '歌手a' }], identity),
    true,
  );
  assert.equal(
    trackMatchesArtistIdentity([{ id: '2', name: '歌手A', normName: '歌手a' }], identity),
    false,
  );
  assert.equal(artistIdentityKey(identity), 'id:1');
  assert.equal(artistIdentityKey({ id: '', normName: '歌手a' }), 'name:歌手a');
});

test('播放相位分类区分普通暂停、连播推进、顺序播完与 stopped 过渡', () => {
  const base = {
    hasTrack: true,
    playbackEnded: false,
    engineStatus: 'playing',
    intentPhase: 'ready',
    awaitingTrackLoad: false,
  };
  assert.equal(classifyArtistAutoSwitchPlayback(base), 'active');
  assert.equal(
    classifyArtistAutoSwitchPlayback({ ...base, engineStatus: 'paused' }),
    'active',
    '普通暂停（playbackEnded=false）不切回音效',
  );
  assert.equal(classifyArtistAutoSwitchPlayback({ ...base, hasTrack: false }), 'no-track');
  assert.equal(
    classifyArtistAutoSwitchPlayback({
      ...base,
      playbackEnded: true,
      engineStatus: 'loading',
      intentPhase: 'loading',
      awaitingTrackLoad: true,
    }),
    'advancing',
    '切歌加载期 playbackEnded 尚未清零时属于推进中',
  );
  assert.equal(
    classifyArtistAutoSwitchPlayback({
      ...base,
      playbackEnded: true,
      engineStatus: 'paused',
    }),
    'ended-steady',
  );
  assert.equal(
    classifyArtistAutoSwitchPlayback({
      ...base,
      playbackEnded: true,
      engineStatus: 'stopped',
    }),
    'eof-pending',
  );
});

test('歌手音效接口归一化提取 singerid 为 artistId', async () => {
  const source = readFileSync(
    new URL('../src/renderer/api/audioEffect.ts', import.meta.url),
    'utf8',
  );
  const code = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  const module = { exports: {} };
  const calls = [];
  const request = {
    get: async (url, options) => {
      calls.push([url, options]);
      return {
        status: 1,
        total: 2,
        data: [
          { id: 11, name: 'A音效', singerid: '06811', singername: '张韶涵', classify: 1 },
          { id: 12, name: '无ID音效', singerid: 0, singername: '无名', classify: 1 },
        ],
      };
    },
  };
  new Function('require', 'module', 'exports', code)(
    (name) => {
      if (name === '@/utils/request') return { __esModule: true, default: request };
      if (name === '../../shared/audio') return audio;
      if (name === '../../shared/artistAudioEffect') return artistEffect;
      throw new Error(`Unexpected dependency: ${name}`);
    },
    module,
    module.exports,
  );
  const page = await module.exports.getArtistAudioEffects(1, 20);
  assert.deepEqual(calls, [['/effects/artist', { params: { page: 1, pagesize: 20 } }]]);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].artistId, '6811');
  assert.equal(page.items[0].artistName, '张韶涵');
  assert.equal(page.items[1].artistId, undefined);
});

test('多歌手/合唱判定覆盖多数组、拼接串与单 name 组合兜底，主歌手 ID 命中也不激活', () => {
  const effectA = file('community-effect-a', '1', '歌手A');
  const effectB = file('community-effect-b', '2', '歌手B');
  const multiTracks = [
    {
      artist: '歌手A, 歌手B',
      artists: [
        { id: '1', name: '歌手A' },
        { id: '2', name: '歌手B' },
      ],
    },
    { artist: '歌手A & 歌手B' },
    // buildArtists 兜底：只有单个 artists 项，name 为组合串，id 是主歌手 id。
    { artist: '歌手A/歌手B', artists: [{ id: '1', name: '歌手A/歌手B' }] },
    { artist: '歌手A, 歌手B', artists: [{ id: '1', name: '歌手A' }] },
    { artist: '歌手A feat. 歌手B' },
  ];
  for (const track of multiTracks) {
    assert.equal(isMultiArtistTrack(track), true, JSON.stringify(track));
    assert.equal(
      rankArtistEffectsForTrack(track, [effectA, effectB]).length,
      0,
      JSON.stringify(track),
    );
  }

  // artists 与 singers 同一单人重复引用合并后仍是独唱。
  assert.equal(
    isMultiArtistTrack({
      artist: '歌手A',
      artists: [{ id: '1', name: '歌手A' }],
      singers: [{ id: '1', name: '歌手A' }],
    }),
    false,
  );
  // 歌手信息完全缺失不算多歌手，但同样无候选。
  assert.equal(isMultiArtistTrack({}), false);
  assert.equal(rankArtistEffectsForTrack({}, [effectA]).length, 0);
});

test('本名含分隔符的单一歌手在整名与音效歌手名相等时放行，其它合唱仍拦截且候选无 artistOrder', () => {
  const acdcEffect = file('community-effect-acdc', '99', 'AC/DC');
  const simonEffect = file('community-effect-simon', '88', 'Simon & Garfunkel');
  const artistAEffect = file('community-effect-a', '1', '歌手A');

  const cases = [
    { track: { artist: 'AC/DC' }, effect: acdcEffect },
    { track: { artist: 'AC/DC', artists: [{ id: '99', name: 'AC/DC' }] }, effect: acdcEffect },
    { track: { artist: 'ac/dc', artists: [{ name: 'AC/DC' }] }, effect: acdcEffect },
    {
      track: {
        artist: 'Simon & Garfunkel',
        artists: [{ name: 'Simon' }, { name: 'Garfunkel' }],
      },
      effect: simonEffect,
    },
  ];
  for (const { track, effect } of cases) {
    const ranked = rankArtistEffectsForTrack(track, [effect, artistAEffect]);
    assert.equal(ranked.length, 1, JSON.stringify(track));
    assert.equal(ranked[0].file.id, effect.id);
    assert.equal(ranked[0].matchedBy, 'name');
    assert.equal(ranked[0].trackArtist.normName, effect.artistName.toLowerCase());
    assert.equal('artistOrder' in ranked[0], false, '候选不再携带恒为 0 的 artistOrder');
  }

  // 整名不相等时，即便带主歌手 ID 也不放行真合唱。
  assert.equal(
    rankArtistEffectsForTrack({ artist: 'AC/DC & 歌手A' }, [acdcEffect, artistAEffect]).length,
    0,
  );
  assert.equal(
    rankArtistEffectsForTrack(
      { artist: '歌手A/歌手B', artists: [{ id: '1', name: '歌手A/歌手B' }] },
      [artistAEffect],
    ).length,
    0,
  );
});
