import * as embeddedTags from '../src/shared/embeddedMetadata.ts';
import * as searchHighlight from '../src/shared/searchHighlight.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const compile = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const constants = compile('../src/renderer/stores/playlist/constants.ts');
const songUtils = compile('../src/renderer/utils/song.ts');
const helpers = compile('../src/renderer/stores/playlist/helpers.ts', {
  '../../../shared/embeddedMetadata': embeddedTags,
  '../../../shared/searchHighlight': searchHighlight,
  vue,
  '@/utils/song': songUtils,
  './constants': constants,
});
const accountScope = { captureCollectionScope: () => ({ isCurrent: () => true }) };
const { userActions } = compile('../src/renderer/stores/playlist/userActions.ts', {
  '@/api/playlist': {
    addPlaylist: async () => ({}),
    deletePlaylist: async () => ({}),
    getUserPlaylists: async () => ({}),
  },
  '@/utils/logger': logger,
  '@/utils/mappers': { mapPlaylistMeta: (value) => value },
  './helpers': helpers,
  './accountScope': accountScope,
});

const defaults = {
  id: '11',
  listid: 11,
  name: '默认收藏',
  type: 0,
  source: 0,
  isDefault: true,
  listCreateUserid: 0,
};
const liked = { id: '12', listid: 12, name: '我喜欢的音乐', type: 1, listCreateUserid: 7 };
const others = { id: '13', listid: 13, name: '别人的歌单', type: 0, listCreateUserid: 8 };
const album = {
  id: '14',
  listid: 14,
  name: '收藏的专辑',
  source: 2,
  isDefault: true,
  listCreateUserid: 7,
};

const store = (userPlaylists) => ({
  userPlaylists,
  userCollectionsGeneration: 1,
  findPlaylistByIdentity: userActions.findPlaylistByIdentity,
  canManagePlaylistSongs: userActions.canManagePlaylistSongs,
  fetchLikedPlaylistSongs: async () => true,
  fetchUserPlaylists: async () => {},
  resolveNumericListId: () => null,
});

test('默认收藏里的歌可以移除，即使这个歌单不是当前用户创建的', () => {
  const lists = store([defaults, liked, others, album]);
  assert.equal(lists.canManagePlaylistSongs('11', 7), true);
  assert.equal(helpers.canRemoveSongsFromPlaylist(defaults, 7), true);
});

test('没有登录用户 id 时一律不许移除', () => {
  const lists = store([defaults, liked]);
  assert.equal(lists.canManagePlaylistSongs('11', undefined), false);
  assert.equal(helpers.canRemoveSongsFromPlaylist(defaults, 0), false);
});

test('自己创建的歌单可移除，别人的歌单不行', () => {
  const lists = store([defaults, liked, others]);
  assert.equal(lists.canManagePlaylistSongs('12', 7), true);
  assert.equal(lists.canManagePlaylistSongs('13', 7), false);
});

test('收藏的专辑（source 2）即使带 isDefault 也不许移除', () => {
  const lists = store([album]);
  assert.equal(lists.canManagePlaylistSongs('14', 7), false);
  assert.equal(helpers.canRemoveSongsFromPlaylist(album, 7), false);
});

test('找不到歌单时不许移除', () => {
  const lists = store([defaults]);
  assert.equal(lists.canManagePlaylistSongs('999', 7), false);
  assert.equal(lists.canManagePlaylistSongs(undefined, 7), false);
  assert.equal(helpers.canRemoveSongsFromPlaylist(undefined, 7), false);
});
