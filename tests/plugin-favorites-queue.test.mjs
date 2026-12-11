import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildSync, transformSync } from 'esbuild';

// helpers.ts / queueActions.ts 依赖渲染层相对模块别名与扩展名约定，用 esbuild 打包后执行。
const require = createRequire(import.meta.url);
const bundle = (entryPoints) => {
  const result = buildSync({
    entryPoints,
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
  return module.exports;
};

const helpers = bundle(['src/renderer/stores/playlist/helpers.ts']);
const songUtils = bundle(['src/renderer/utils/song.ts']);
const { queueActions } = bundle(['src/renderer/stores/playlist/queueActions.ts']);
const {
  buildPlaybackQueueState,
  buildSongMatchKeySet,
  mergeQueueSongs,
  resolveSongQueueKey,
  songMatchesKeySet,
} = helpers;

// utils/playback.ts 只从 playlist barrel 取常数与 toRawSongList，直接注入真实实现，
// 避免把 Pinia store 一并拉进测试。
const playbackCode = transformSync(
  readFileSync(new URL('../src/renderer/utils/playback.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const playbackModule = { exports: {} };
new Function('require', 'module', 'exports', playbackCode)(
  (id) => {
    if (id === '@/stores/playlist') return { MANUAL_PLAYBACK_QUEUE_ID: 'queue:manual' };
    if (id === '@/stores/playlist/helpers') return helpers;
    if (id === '@/utils/song') return songUtils;
    if (id === '@/utils/resumeHint') return { maybeShowResumeHint: () => {} };
    throw new Error(`Unexpected dependency: ${id}`);
  },
  playbackModule,
  playbackModule.exports,
);
const { queueAndPlaySong } = playbackModule.exports;

const song = (overrides = {}) => ({
  id: 'radio:one',
  name: '测试电台',
  artist: '宿主测试',
  hash: 'shared-hash',
  mixSongId: 0,
  duration: 0,
  ...overrides,
});

/** 已按新契约盖章的插件曲目：id 为宿主唯一 id，sourceId 保留插件原始身份。 */
const pluginSong = (pluginId, sourceId) =>
  song({
    id: `${pluginId}:${sourceId}`,
    sourceId,
    pluginSource: `${pluginId}/${sourceId}`,
  });

test('插件命名空间纳入队列身份，不同插件的同 id/hash 可共存', () => {
  const songA = pluginSong('plugin-a', 'a/x');
  const songB = pluginSong('plugin-b', 'b/x');
  const catalog = song({ id: 'same-id' });

  assert.notEqual(resolveSongQueueKey(songA), resolveSongQueueKey(songB));
  assert.notEqual(resolveSongQueueKey(songA), resolveSongQueueKey(catalog));
  assert.equal(resolveSongQueueKey(songA), resolveSongQueueKey(pluginSong('plugin-a', 'a/x')));
  // 未盖章队列项保持旧键格式，不需要数据迁移
  assert.equal(resolveSongQueueKey(catalog), 'hash:shared-hash');
  // 旧版本给曲库歌曲留下的 pluginSource 没有 sourceId：不参与命名空间隔离
  assert.equal(
    resolveSongQueueKey(song({ id: 'same-id', pluginSource: 'plugin-a/' })),
    'hash:shared-hash',
  );
});

test('合并队列时跨插件同 id/hash 不再互相顶掉，同命名空间仍去重', () => {
  const songA = pluginSong('plugin-a', 'a/x');
  const songB = pluginSong('plugin-b', 'b/x');
  const merged = mergeQueueSongs([], [songA, songB]);
  assert.equal(merged.length, 2);

  const deduped = mergeQueueSongs(merged, [
    pluginSong('plugin-a', 'a/x'),
    pluginSong('plugin-b', 'b/x'),
  ]);
  assert.equal(deduped.length, 2);
});

test('批量匹配键集按命名空间隔离，曲库键保持旧语义', () => {
  const songA = pluginSong('plugin-a', 'a/x');
  const songB = pluginSong('plugin-b', 'b/x');
  const keys = buildSongMatchKeySet([songA], true);
  assert.equal(songMatchesKeySet(songA, keys), true);
  assert.equal(songMatchesKeySet(songB, keys), false);
  // 曲库歌曲与插件自定义曲目即使 hash 相同也不是同一首
  assert.equal(songMatchesKeySet(song({ id: 'same-id' }), keys), false);

  const catalogKeys = buildSongMatchKeySet([song({ id: 'same-id' })], true);
  assert.equal(songMatchesKeySet(song({ id: 'same-id', hash: 'other-hash' }), catalogKeys), true);
  assert.equal(
    songMatchesKeySet(song({ id: 'another-id', hash: 'other-hash' }), catalogKeys),
    false,
  );
});

const createQueueFixture = () => {
  const queue = buildPlaybackQueueState({ queueId: 'queue:default', title: '播放列表' }, [], 0);
  const appended = [];
  const store = {
    activeQueueId: 'queue:default',
    lastNonFmQueueId: 'queue:default',
    playbackQueues: [queue],
    defaultList: queue.songs,
    personalFmBuffer: [],
    personalFmSessionEpoch: 0,
    queueFilteredInvalidCount: 0,
    queuedNextTrackIds: [],
    ensurePlaybackQueue: () => queue,
    getPreferredManualQueueOptions: (options) => options,
    markLastNonFmQueue() {},
    removePersonalFmQueue() {},
    syncLegacyPlaybackState() {},
    trimPlaybackQueues() {},
    persistQueueAppendToStorage: (_queue, songs) => appended.push(...songs),
    persistQueueMetaToStorage() {},
    persistQueueToStorage() {},
    persistQueueClearToStorage() {},
    persistQueueCurrentTrackToStorage() {},
    persistQueueItemRemovalToStorage() {},
    persistQueueRemovalToStorage() {},
    persistQueueReorderToStorage() {},
  };
  return { store, queue, appended };
};

test('主追加路径：跨插件同 hash 的曲目都保留，同命名空间重复仍去重', () => {
  const { store, queue } = createQueueFixture();
  const added = queueActions.appendToPlaybackQueue.call(
    store,
    [pluginSong('plugin-a', 'a/x'), pluginSong('plugin-b', 'b/x')],
    { queueId: 'queue:default' },
  );
  assert.equal(added, 2);
  assert.deepEqual(
    queue.songs.map((item) => item.id),
    ['plugin-a:a/x', 'plugin-b:b/x'],
  );

  // 同一插件的同 sourceId 再次入队仍是重复项
  const again = queueActions.appendToPlaybackQueue.call(store, [pluginSong('plugin-a', 'a/x')], {
    queueId: 'queue:default',
  });
  assert.equal(again, 0);
  assert.equal(queue.songs.length, 2);

  // 曲库歌曲按旧的多键语义去重（相同 id 兜底）
  const catalogAdded = queueActions.appendToPlaybackQueue.call(
    store,
    [song({ id: '123456', hash: 'catalog-hash' })],
    { queueId: 'queue:default' },
  );
  assert.equal(catalogAdded, 1);
  const catalogAgain = queueActions.appendToPlaybackQueue.call(
    store,
    [song({ id: '123456', hash: 'different-hash' })],
    { queueId: 'queue:default' },
  );
  assert.equal(catalogAgain, 0);
});

test('按宿主唯一 id 播放：同 hash 的插件曲目不会错播另一首', async () => {
  const songA = pluginSong('plugin-a', 'a/x');
  const songB = pluginSong('plugin-b', 'b/x');
  const queueSongs = [songA];
  const played = [];
  const playlistStore = {
    getPreferredManualQueueOptions: (options = {}) => options,
    ensurePlaybackQueueSongsLoaded: async () => ({ id: 'queue:default', songs: queueSongs }),
    getPlaybackQueueSongs: () => queueSongs.slice(),
    setPlaybackQueueWithOptions: (songs) => {
      queueSongs.splice(0, queueSongs.length, ...songs);
    },
    setActiveQueue: () => {},
    defaultList: [],
  };
  const playerStore = {
    currentTrackId: '',
    isPlaying: true,
    playTrack: (id, list) => {
      played.push({ id, ids: list.map((item) => item.id) });
    },
  };

  const queued = await queueAndPlaySong(playlistStore, playerStore, songB, {
    queueId: 'queue:default',
  });
  assert.equal(queued, true);
  assert.deepEqual(
    queueSongs.map((item) => item.id),
    ['plugin-a:a/x', 'plugin-b:b/x'],
  );
  assert.equal(played.length, 1);
  assert.equal(played[0].id, 'plugin-b:b/x');
  assert.deepEqual(played[0].ids, ['plugin-a:a/x', 'plugin-b:b/x']);
});
