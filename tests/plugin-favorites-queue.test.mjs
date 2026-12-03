import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';

// helpers.ts 依赖渲染层相对模块别名与扩展名约定，用 esbuild 打包后执行。
const require = createRequire(import.meta.url);
const result = buildSync({
  entryPoints: ['src/renderer/stores/playlist/helpers.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
});
const module = { exports: {} };
new Function('require', 'module', 'exports', result.outputFiles[0].text)(
  require,
  module,
  module.exports,
);
const { resolveSongQueueKey, mergeQueueSongs } = module.exports;

const song = (overrides = {}) => ({
  id: 'radio:one',
  name: '测试电台',
  artist: '宿主测试',
  hash: 'shared-hash',
  mixSongId: 0,
  duration: 0,
  ...overrides,
});

test('插件命名空间纳入队列身份，不同插件的同 id/hash 可共存', () => {
  const songA = song({ id: 'same-id', pluginSource: 'plugin-a/a/x' });
  const songB = song({ id: 'same-id', pluginSource: 'plugin-b/b/x' });
  const catalog = song({ id: 'same-id' });

  assert.notEqual(resolveSongQueueKey(songA), resolveSongQueueKey(songB));
  assert.notEqual(resolveSongQueueKey(songA), resolveSongQueueKey(catalog));
  assert.equal(
    resolveSongQueueKey(songA),
    resolveSongQueueKey(song({ id: 'same-id', pluginSource: 'plugin-a/a/x' })),
  );
  // 未盖章队列项保持旧键格式，不需要数据迁移
  assert.equal(resolveSongQueueKey(catalog), 'hash:shared-hash');
});

test('合并队列时跨插件同 id/hash 不再互相顶掉，同命名空间仍去重', () => {
  const songA = song({ id: 'same-id', pluginSource: 'plugin-a/a/x' });
  const songB = song({ id: 'same-id', pluginSource: 'plugin-b/b/x' });
  const merged = mergeQueueSongs([], [songA, songB]);
  assert.equal(merged.length, 2);

  const deduped = mergeQueueSongs(merged, [
    song({ id: 'same-id', pluginSource: 'plugin-a/a/x' }),
    song({ id: 'same-id', pluginSource: 'plugin-b/b/x' }),
  ]);
  assert.equal(deduped.length, 2);
});
