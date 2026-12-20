import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const serverDir = path.join(root, 'server');

for (const [name, url, method, encryption] of [
  ['song_exponent', '/count/v1/rank_audio/exponent', 'GET', 'android'],
  ['song_exponent_rank', '/ocean/v6/song/rank_data', 'POST', 'web'],
  ['song_exponent_trend', '/count/v1/audio/exponent', 'GET', 'web'],
]) {
  test(`${name} 覆盖模块经宿主目录加载，兼容两种歌曲参数`, async (t) => {
    const previous = process.env.ECHO_KUGOU_API_DIR;
    process.env.ECHO_KUGOU_API_DIR = serverDir;
    t.after(() => {
      if (previous === undefined) delete process.env.ECHO_KUGOU_API_DIR;
      else process.env.ECHO_KUGOU_API_DIR = previous;
    });
    const module = require(path.join(root, 'server-upstream-modules', `${name}.js`));
    for (const input of [{ mixsongid: '312274678' }, { album_audio_id: '312274678' }]) {
      const result = await module(input, async (options) => options);
      assert.equal(result.url, url);
      assert.equal(result.method, method);
      assert.equal(result.encryptType, encryption);
      assert.equal(result.params.mixsongid ?? result.params.album_audio_id, '312274678');
      if (name !== 'song_exponent') assert.ok(result.params.srcappid);
      if (name === 'song_exponent_rank') {
        assert.equal(result.params.is_get_all, 1);
        assert.deepEqual(result.data, { stats_keys: 'song_kg_rank_cn_style' });
      }
      if (name === 'song_exponent_trend') {
        assert.equal(result.params.lastday, 30);
        for (const lastday of [90, 366]) {
          const extended = await module({ ...input, lastday }, async (options) => options);
          assert.equal(extended.params.lastday, lastday);
        }
      }
    }
  });
}

test('前端歌曲指数封装保持接口路径、歌曲 ID 及趋势天数', async () => {
  const source = readFileSync(path.join(root, 'src/renderer/api/music.ts'), 'utf8');
  const calls = [];
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
  )(
    (name) => {
      if (name === '@/utils/request')
        return {
          get: async (...args) => {
            calls.push(args);
          },
        };
      return {};
    },
    module,
    module.exports,
  );
  const api = module.exports;
  await api.getSongExponent('312274678');
  await api.getSongExponentRank('312274678');
  await api.getSongExponentTrend('312274678');
  await api.getSongExponentTrend('312274678', 90);
  await api.getSongExponentTrend('312274678', 366);
  assert.deepEqual(calls, [
    ['/song/exponent', { params: { mixsongid: '312274678' } }],
    ['/song/exponent/rank', { params: { album_audio_id: '312274678' } }],
    ['/song/exponent/trend', { params: { mixsongid: '312274678', lastday: 30 } }],
    ['/song/exponent/trend', { params: { mixsongid: '312274678', lastday: 90 } }],
    ['/song/exponent/trend', { params: { mixsongid: '312274678', lastday: 366 } }],
  ]);
});
