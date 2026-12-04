import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as pinia from 'pinia';
import * as vue from 'vue';
import * as object from '../src/shared/object.ts';
import * as source from '../src/renderer/utils/playlistTrackSource.ts';
import * as tags from '../src/renderer/utils/playlistTags.ts';
import * as order from '../src/renderer/utils/playlistOrder.ts';

function compile(path, dependencies) {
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
const helpers = compile('../src/renderer/utils/playlistCover.ts', {
  '../../shared/object': object,
  './mappers/song': song,
  './playlistTrackSource': source,
});
const maps = compile('../src/renderer/utils/mappers/playlist.ts', {
  './shared': shared,
  './song': song,
  '../song': {},
  '../playlistTags': tags,
  '../commentVip': compile('../src/renderer/utils/commentVip.ts', {
    '../../shared/object': object,
  }),
});

test('playlist tags display names for both user and public metadata responses', () => {
  for (const identity of [{ listid: 12, list_create_userid: 7 }, { specialid: 12 }]) {
    assert.equal(
      maps.mapPlaylistMeta({
        ...identity,
        tags: [{ name: '流行' }, { tag_name: '粤语' }, { name: '流行' }, { tag_id: 9 }],
      }).tags,
      '流行,粤语',
    );
    assert.equal(
      maps.mapPlaylistMeta({ ...identity, tags: ' 流行， 粤语,流行 ' }).tags,
      '流行,粤语',
    );
  }
});
const { buildPlaylistCoverEntry } = helpers;
const playlist = { id: 12, listid: 12, listCreateUserid: 7, source: 1, type: 0, pic: 'server.jpg' };
const track = (time, url, sort) => ({
  collecttime: time,
  cover: url,
  sort,
  name: 'Song',
  fileid: time,
});
const page = (rows, count = rows.length, listVer = 9) => ({
  status: 1,
  data: { info: rows, count, list_ver: listVer },
});

const loulan = {
  name: '云朵 - 我的楼兰.mp3',
  hash: '208D789BD23B987FBAFCD99E24A75308',
  mixsongid: 64323384,
  fileid: 2418,
  album_id: '2603117',
  cover: '',
  sort: 0,
};
const completedLoulan = {
  ...song.mapPlaylistSong(loulan),
  coverUrl: 'https://imge.kugou.com/stdmusic/400/20240628/20240628181912160687.jpg',
};
test('automatic cover selection uses enriched artwork for the first sorted song, joined by file and hash', () => {
  const later = track(2, 'https://img.test/later', 1);
  const pages = [page([later, loulan])];
  assert.equal(buildPlaylistCoverEntry(pages).coverUrl, later.cover);
  assert.equal(
    buildPlaylistCoverEntry(pages, [completedLoulan]).coverUrl,
    completedLoulan.coverUrl,
  );
  for (const mismatched of [
    { ...completedLoulan, fileId: 9999 },
    { ...completedLoulan, hash: 'another-version' },
  ])
    assert.equal(buildPlaylistCoverEntry(pages, [mismatched]).coverUrl, later.cover);
  assert.equal(buildPlaylistCoverEntry([page([loulan], 2)], [completedLoulan]), null);
  assert.equal(
    buildPlaylistCoverEntry([page([loulan], 2), page([later], 2, 10)], [completedLoulan]),
    null,
  );
});
function createStore(storage) {
  const mod = compile('../src/renderer/stores/playlistCovers.ts', {
    pinia,
    vue,
    '@/utils/playlistCover': helpers,
    '../../shared/object': object,
    '@/utils/logger': { warn() {} },
  });
  globalThis.window = { electron: { storage } };
  return mod.usePlaylistCoversStore(pinia.createPinia());
}

test('enriched artwork repairs a same-version sidebar cover once and does not overwrite newer or manual covers', async () => {
  let writes = 0;
  const pages = [page([loulan, track(2, 'https://img.test/later', 1)])];
  const covers = createStore({
    getKv: async () => ({
      '7:12': { listVer: 9, selection: 'sort', coverUrl: 'https://img.test/later' },
    }),
    setKv: async () => {
      writes++;
    },
  });
  await covers.hydrate();
  const sidebarCover = vue.computed(() => covers.coverFor(playlist, 7));
  assert.equal(sidebarCover.value, 'https://img.test/later');
  await covers.updateFromPages(playlist, 7, pages, () => true);
  assert.equal(writes, 0);
  await covers.updateFromPages(playlist, 7, pages, () => true, [completedLoulan]);
  assert.equal(sidebarCover.value, completedLoulan.coverUrl);
  assert.equal(writes, 1);
  await covers.updateFromPages(playlist, 7, pages, () => true, [completedLoulan]);
  assert.equal(writes, 1);
  await covers.updateFromPages(
    playlist,
    7,
    [page([track(3, 'https://img.test/newer', 0)], 1, 10)],
    () => true,
  );
  await covers.updateFromPages(playlist, 7, pages, () => true, [completedLoulan]);
  assert.equal(sidebarCover.value, 'https://img.test/newer');
  await covers.setManualCover({ ...playlist, pic: 'https://img.test/manual' }, 7, () => true);
  await covers.updateFromPages(playlist, 7, pages, () => true, [completedLoulan]);
  assert.equal(sidebarCover.value, 'https://img.test/manual');
});

test('recent playlist candidates and saved cards react to the shared cover cache without extra page loads', async () => {
  const shortcuts = compile('../src/renderer/layouts/sidebarShortcutResources.ts', {});
  const covers = createStore({ getKv: async () => ({}), setKv: async () => {} });
  const meta = { ...playlist, globalCollectionId: '12345', name: '歌单' };
  const snapshot = { kind: 'playlist', id: '12345', title: '旧名称', image: 'old-snapshot' };
  const queues = [
    {
      id: 'queue:playlist:12',
      type: 'playlist',
      title: '队列',
      coverUrl: 'old-queue',
      songs: [{}],
      updatedAt: 1,
      // “最近常听”按账号过滤：匿名账号（"0"）必须真正使用过该队列
      usageByAccount: { 0: 1 },
    },
  ];
  const resolve = (entry) =>
    shortcuts.resolvePlaylistShortcut(entry, [meta], (item) => covers.coverFor(item, 7));
  const candidate = vue.computed(() =>
    resolve(shortcuts.recentPlaylistShortcuts(queues, [meta])[0]),
  );
  const saved = vue.computed(() => resolve(snapshot));
  await covers.updateFromPages(
    meta,
    7,
    [page([track(1, 'https://img.test/first', 0)])],
    () => true,
  );
  assert.equal(candidate.value.image, 'https://img.test/first');
  assert.equal(saved.value.image, candidate.value.image);
  await covers.updateFromPages(
    meta,
    7,
    [page([track(2, 'https://img.test/reordered', 0)], 1, 10)],
    () => true,
  );
  assert.equal(candidate.value.image, 'https://img.test/reordered');
  assert.equal(saved.value.image, candidate.value.image);
  await covers.setManualCover({ ...meta, pic: 'https://img.test/manual' }, 7, () => true);
  assert.equal(candidate.value.image, 'https://img.test/manual');
  assert.equal(saved.value.image, candidate.value.image);
  const cleared = { ...meta, id: 13, listid: 13 };
  await covers.updateFromPages(cleared, 7, [page([], 0)], () => true);
  assert.equal(
    shortcuts.resolvePlaylistShortcut(snapshot, [cleared], (item) => covers.coverFor(item, 7))
      .image,
    '',
  );
  assert.equal(snapshot.image, 'old-snapshot');
});

test('favorites refresh updates the shared cover from the same complete song pages after reordering', async () => {
  const covers = createStore({ getKv: async () => ({}), setKv: async () => {} });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const loader = compile('../src/renderer/utils/PagedSongLoader.ts', { '@/utils/logger': logger });
  let version = 9;
  let fail = false;
  const requests = [];
  const rows = Array.from({ length: 301 }, (_, index) => ({
    ...track(1000 - index, `https://img.test/${index}.jpg`, index),
    hash: `hash-${index}`,
  }));
  const { favoritesActions } = compile('../src/renderer/stores/playlist/favoritesActions.ts', {
    '@/services/songMetadata': { completeSongMetadata: async (songs) => songs },
    './accountScope': compile('../src/renderer/stores/playlist/accountScope.ts', {
      '@/utils/userSession': compile('../src/renderer/utils/userSession.ts'),
      '@/stores/user': { useUserStore: () => ({ info: { userid: 7 } }) },
    }),
    '@/api/playlist': {
      getPlaylistTracksNew: async (listid, number, size) => {
        assert.equal(listid, 2);
        assert.equal(size, 300);
        requests.push(number);
        if (fail) throw new Error('Network error');
        // 真实 new 接口：并发预取的越界页返回 info:null，不是空数组。
        return page(
          number > 2 ? null : rows.slice((number - 1) * size, number * size),
          rows.length,
          version,
        );
      },
    },
    '@/utils/mappers': {
      parsePlaylistTracks: (response) => ({
        songs: (response.data.info ?? []).map(song.mapPlaylistSong),
        filteredCount: 0,
      }),
    },
    '@/utils/PagedSongLoader': loader,
    '@/utils/song': {},
    '@/plugins/favorites': {
      isPluginCustomSong: () => false,
      pluginFavoriteStateForSong: () => ({ favorite: false }),
      setPluginFavoriteForSong: async () => false,
    },
    '@/utils/playlistOrder': order,
    '@/utils/logger': logger,
    '@/stores/user': { useUserStore: () => ({ info: { userid: 7 } }) },
    '@/stores/playlistCovers': { usePlaylistCoversStore: () => covers },
    './constants': { FAVORITES_PAGE_SIZE: 300 },
    './helpers': { dedupeSongs: (songs) => songs },
  });
  const liked = { ...playlist, id: 2, listid: 2, name: '我喜欢' };
  const store = {
    favorites: [],
    favoritesLoading: false,
    favoritesLoaded: false,
    userCollectionsGeneration: 1,
    likedPlaylist: liked,
    likedPlaylistListId: 2,
  };
  await favoritesActions.fetchLikedPlaylistSongs.call(store);
  assert.equal(covers.coverFor(liked, 7), 'https://img.test/0.jpg');
  const initialPages = requests.splice(0);
  assert.equal(initialPages.filter((number) => number === 1).length, 1);
  rows[0].sort = 300;
  rows[300].sort = 0;
  version++;
  await favoritesActions.fetchLikedPlaylistSongs.call(store, true);
  assert.deepEqual(
    requests,
    initialPages,
    'Cover update must not request another copy of the pages',
  );
  assert.equal(covers.entries['7:2'].listVer, 10);
  assert.equal(covers.coverFor(liked, 7), 'https://img.test/300.jpg');
  assert.equal(store.favorites[0].coverUrl, 'https://img.test/300.jpg');
  fail = true;
  await favoritesActions.fetchLikedPlaylistSongs.call(store, true);
  assert.equal(covers.coverFor(liked, 7), 'https://img.test/300.jpg');
});

test('chooses the first cover by global sort across raw pages, regardless of collection time', () => {
  const pages = [
    page([track(20, '', 0), track(19, 'http://img.test/old.jpg', 99)], 3),
    page([track(10, 'http://img.test/{size}/new.jpg', 1)], 3),
  ];
  const original = JSON.stringify(pages);
  assert.deepEqual(buildPlaylistCoverEntry(pages), {
    listVer: 9,
    coverUrl: 'https://img.test/400/new.jpg',
  });
  assert.equal(JSON.stringify(pages), original);
});

test('ties retain page order; missing positions fall back to the first cover', () => {
  assert.equal(
    buildPlaylistCoverEntry([
      page([
        track(undefined, 'https://img.test/fallback'),
        track(3, 'https://img.test/first', 1),
        track(3, 'https://img.test/second', 1),
      ]),
    ]).coverUrl,
    'https://img.test/first',
  );
  assert.equal(
    buildPlaylistCoverEntry([page([track(undefined, 'https://img.test/fallback')])]).coverUrl,
    'https://img.test/fallback',
  );
});

test('a new list version refreshes the cover after sorting, with collection times unchanged', async () => {
  const store = createStore({ getKv: async () => ({}), setKv: async () => {} });
  await store.updateFromPages(
    playlist,
    7,
    [page([track(20, 'https://img.test/newest', 0), track(10, 'https://img.test/moved', 1)])],
    () => true,
  );
  assert.equal(store.coverFor(playlist, 7), 'https://img.test/newest');
  await store.updateFromPages(
    playlist,
    7,
    [
      page(
        [track(20, 'https://img.test/newest', 1), track(10, 'https://img.test/moved', 0)],
        2,
        10,
      ),
    ],
    () => true,
  );
  assert.equal(store.coverFor(playlist, 7), 'https://img.test/moved');
  assert.equal(store.entries['7:12'].listVer, 10);
});

test('legacy collection-time cache is recalculated once even if the version is unchanged', async () => {
  const writes = [];
  const store = createStore({
    getKv: async () => ({ '7:12': { listVer: 9, coverUrl: 'https://img.test/newest' } }),
    setKv: async (_key, value) => writes.push(value),
  });
  const pages = [
    page([track(20, 'https://img.test/newest', 1), track(10, 'https://img.test/first', 0)]),
  ];
  await store.updateFromPages(playlist, 7, pages, () => true);
  assert.equal(store.coverFor(playlist, 7), 'https://img.test/first');
  await store.updateFromPages(playlist, 7, pages, () => true);
  assert.equal(writes.length, 1);
});

test('empty or coverless complete lists clear stale covers; incomplete and changed responses cannot publish', () => {
  assert.deepEqual(buildPlaylistCoverEntry([page([])]), { listVer: 9, coverUrl: '' });
  assert.deepEqual(buildPlaylistCoverEntry([page(null, 0)]), { listVer: 9, coverUrl: '' });
  assert.equal(buildPlaylistCoverEntry([page(null, 1)]), null);
  assert.deepEqual(buildPlaylistCoverEntry([page([track(1, '')])]), { listVer: 9, coverUrl: '' });
  assert.equal(buildPlaylistCoverEntry([page([track(1, 'https://img.test/a')], 2)]), null);
  assert.equal(buildPlaylistCoverEntry([page([], 0, null)]), null);
  assert.equal(
    buildPlaylistCoverEntry([{ status: 0, data: { info: [], count: 0, list_ver: 9 } }]),
    null,
  );
  assert.equal(
    buildPlaylistCoverEntry([page([track(1, '')], 2), page([track(2, '')], 2, 10)]),
    null,
  );
  assert.equal(buildPlaylistCoverEntry([page([track(1, '')], 2), page([track(2, '')], 3)]), null);
});

test('metadata mapper retains custom cover flags and versions', () => {
  const result = maps.mapPlaylistMeta({
    listid: 12,
    list_create_userid: 7,
    list_ver: 19,
    is_custom_pic: 1,
  });
  assert.equal(result.listVer, 19);
  assert.equal(result.hasCustomCover, true);
  assert.equal(
    maps.mapPlaylistMeta({ specialid: 12, list_ver: 20, is_custom_pic: 0 }).hasCustomCover,
    false,
  );
});

test('cache restores across restart, survives list refresh, skips same version, and changes only after valid completion', async () => {
  let saved = { '7:12': { listVer: 8, coverUrl: 'https://img.test/cached' } };
  const writes = [];
  const storage = {
    getKv: async () => saved,
    setKv: async (_key, value) => {
      writes.push(value);
      saved = value;
    },
  };
  const store = createStore(storage);
  await store.hydrate();
  assert.equal(store.coverFor({ ...playlist, listVer: 9 }, 7), 'https://img.test/cached');
  await store.updateFromPages(playlist, 7, [page([], 5, 8)], () => true);
  await store.updateFromPages(playlist, 7, [page([], 5, 9)], () => true);
  assert.equal(writes.length, 0);
  await store.updateFromPages(playlist, 7, [page([track(9, 'https://img.test/new')])], () => true);
  assert.equal(
    store.coverFor({ ...playlist, pic: 'outdated-server.jpg' }, 7),
    'https://img.test/new',
  );
  assert.equal(writes.length, 1);
  const restarted = createStore(storage);
  await restarted.hydrate();
  assert.equal(restarted.coverFor(playlist, 7), 'https://img.test/new');
  await restarted.updateFromPages(playlist, 7, [page([], 0, 10)], () => true);
  assert.equal(restarted.coverFor(playlist, 7), '');
});

test('custom covers, other accounts, collected playlists and albums bypass the automatic cache', async () => {
  const store = createStore({
    getKv: async () => ({ '7:12': { listVer: 9, coverUrl: 'auto' } }),
    setKv: async () => assert.fail('Unexpected write'),
  });
  await store.hydrate();
  for (const meta of [
    { ...playlist, hasCustomCover: true },
    { ...playlist, type: 1 },
    { ...playlist, source: 2 },
  ]) {
    assert.equal(store.coverFor(meta, 7), 'server.jpg');
    await store.updateFromPages(meta, 7, [page([])], () => true);
  }
  assert.equal(store.coverFor(playlist, 8), 'server.jpg');
  assert.equal(store.coverFor(playlist, undefined), 'server.jpg');
});

test('account or page change while hydration is pending prevents cache writes', async () => {
  let release;
  const store = createStore({
    getKv: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    setKv: async () => assert.fail('Stale result was saved'),
  });
  let current = true;
  const pending = store.updateFromPages(
    playlist,
    7,
    [page([track(2, 'https://img.test/new')])],
    () => current,
  );
  current = false;
  release({});
  await pending;
  assert.equal(store.coverFor(playlist, 7), 'server.jpg');
});

test('manual cover persists and is not replaced by later automatic selection', async () => {
  let saved = {};
  const storage = {
    getKv: async () => saved,
    setKv: async (_key, value) => {
      saved = value;
    },
  };
  const store = createStore(storage);
  await store.setManualCover({ ...playlist, pic: 'https://img.test/manual' }, 7, () => true);
  await store.updateFromPages(
    playlist,
    7,
    [page([track(99, 'https://img.test/auto')], 1, 20)],
    () => true,
  );
  assert.equal(store.coverFor(playlist, 7), 'https://img.test/manual');
  const restarted = createStore(storage);
  await restarted.hydrate();
  assert.equal(restarted.coverFor(playlist, 7), 'https://img.test/manual');
  assert.equal(restarted.coverFor(playlist, 8), 'server.jpg');
});

test('serial cache writes retain updates from different playlists', async () => {
  let saved;
  const store = createStore({
    getKv: async () => ({}),
    setKv: async (_key, value) => {
      saved = value;
    },
  });
  await Promise.all([
    store.updateFromPages(playlist, 7, [page([track(1, 'https://img.test/a')])], () => true),
    store.updateFromPages(
      { ...playlist, id: 13, listid: 13 },
      7,
      [page([track(1, 'https://img.test/b')])],
      () => true,
    ),
  ]);
  assert.deepEqual(Object.keys(saved).sort(), ['7:12', '7:13']);
});
