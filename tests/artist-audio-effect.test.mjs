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

test('多候选优先级：曲目歌手顺序 > importedAt 最新 > id 字典序，并提供锁存判定辅助', () => {
  const track = {
    artists: [
      { id: '2', name: '合唱B' },
      { id: '1', name: '合唱A' },
    ],
  };
  const ranked = rankArtistEffectsForTrack(track, [
    file('a-new', '1', '合唱A', 100),
    file('a-old', '1', '合唱A', 10),
    file('b', '2', '合唱B', 999),
  ]);
  assert.deepEqual(
    ranked.map((item) => item.file.id),
    ['b', 'a-new', 'a-old'],
  );

  const artists = extractTrackArtists({ artists: [{ id: '1', name: '歌手A' }] });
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
