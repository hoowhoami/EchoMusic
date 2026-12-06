import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFmProfile, helpers } from './helpers/personal-fm.mjs';

// 「我喜欢」歌单的判定：官方 client_playlist 只在它命中时置 f=32，FM 会话启动还会用实时红心
// 整份替换它的成员，所以误判（例如把“我喜欢的爵士”当成红心歌单）会直接污染画像。
// 以服务端标志 is_def=2 为准；只有没有任何歌单带标志时才按名称兜底，口径复用收藏 store 的 findLikedPlaylist。

const playlist = (listid, name, extra = {}) => ({
  listid,
  name,
  count: 1,
  update_time: listid,
  source: 1,
  ...extra,
});
const likedIds = (cache) =>
  cache.playlists.filter((item) => item.isLiked).map((item) => item.listid);

test('名称里含“我喜欢的”自建歌单不再被当成“我喜欢”', async () => {
  const f = createFmProfile({
    playlists: [playlist(2, '我喜欢', { is_def: 2 }), playlist(6, '我喜欢的爵士')],
  });

  const cache = await f.profile.refreshPersonalFmProfile('42');

  // 两个歌单都照常拉取成员，只有带服务端标志的那个是“我喜欢”
  assert.deepEqual(
    cache.playlists.map((item) => [item.listid, item.isLiked, item.tracks.length]),
    [
      [6, false, 1],
      [2, true, 1],
    ],
  );
});

test('服务端标志优先于名称：is_def=2 的歌单改名为“珍藏”仍是“我喜欢”，同名的其它歌单不算', async () => {
  const f = createFmProfile({
    playlists: [playlist(6, '我喜欢的音乐'), playlist(2, '珍藏', { is_def: 2 })],
  });

  const cache = await f.profile.refreshPersonalFmProfile('42');

  assert.deepEqual(likedIds(cache), [2]);
});

test('没有任何歌单带 is_def=2 时才按名称兜底，选中的就是 findLikedPlaylist 选中的那一个', async () => {
  const lists = [
    // 多个名称都像红心歌单：只取 findLikedPlaylist 的那一个（名称精确匹配优先）
    [playlist(6, '我喜欢的爵士'), playlist(2, '我喜欢的音乐'), playlist(8, '默认收藏')],
    // 名称都不带“喜欢”：退到 findLikedPlaylist 后面的等级
    [playlist(5, '常听'), playlist(8, '默认收藏')],
    [playlist(9, '随便听听', { type: 1 })],
    // 完全对不上：没有“我喜欢”
    [playlist(5, '常听'), playlist(6, '通勤')],
  ];
  const expected = [[2], [8], [9], []];

  for (const [index, playlists] of lists.entries()) {
    const f = createFmProfile({ playlists });
    const cache = await f.profile.refreshPersonalFmProfile('42');

    assert.deepEqual(likedIds(cache), expected[index], `第 ${index + 1} 组`);
    // 与收藏 store 的判定是同一份口径：收藏 store 认哪个，画像就认哪个
    const likedByStore = helpers.findLikedPlaylist(playlists.map(f.mappers.mapPlaylistMeta));
    assert.deepEqual(likedIds(cache), likedByStore ? [likedByStore.listid] : []);
  }
});
