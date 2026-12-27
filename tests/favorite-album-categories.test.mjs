import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectScope, nextTick, ref } from 'vue';
import { useFavoriteAlbumCategories } from '../src/renderer/composables/useFavoriteAlbumCategories.ts';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  await nextTick();
};

const album = (id) => ({ listCreateListid: id, id });

const setup = (initialAlbums = []) => {
  const albums = ref(initialAlbums);
  const requests = [];
  const fetchCategories = (ids) => {
    const item = deferred();
    requests.push({ ids, ...item });
    return item.promise;
  };
  const scope = effectScope();
  const state = scope.run(() => useFavoriteAlbumCategories({ albums, fetchCategories }));
  return { albums, requests, state, dispose: () => scope.stop() };
};

test('初始空占位列表不提前置首轮落定，非空首轮与真空列表分别正确收敛徽标', async () => {
  const { albums, requests, state, dispose } = setup([]);
  assert.equal(state.albumCategoriesSettled.value, false);
  assert.equal(state.albumsBadgeLoaded.value, false);
  assert.equal(requests.length, 0, '空占位列表不应发起请求');

  // 非空列表先到达：即使类别先返回，也要等 albumsListLoaded 才显示徽标
  albums.value = [album('a1'), album('a2')];
  await nextTick();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].ids, ['a1', 'a2']);
  assert.equal(state.albumsBadgeLoaded.value, false);
  requests[0].resolve(
    new Map([
      ['a1', '2'],
      ['a2', '1'],
    ]),
  );
  await flush();
  assert.equal(state.albumCategoriesSettled.value, true);
  assert.equal(state.albumCategoriesLoading.value, false);
  assert.equal(state.albumsBadgeLoaded.value, false, '收藏列表未拉完前徽标仍隐藏');
  state.markAlbumsListLoaded();
  assert.equal(state.albumsBadgeLoaded.value, true);
  assert.equal(state.isAudiobookAlbum(album('a1')), true);
  assert.equal(state.isAudiobookAlbum(album('a2')), false);
  dispose();

  // 用户确实没有收藏专辑：列表加载完成后空 ids 分支将首轮标记落定
  const empty = setup([]);
  empty.state.markAlbumsListLoaded();
  await flush();
  assert.equal(empty.state.albumCategoriesSettled.value, true);
  assert.equal(empty.state.albumsBadgeLoaded.value, true);
  assert.equal(empty.requests.length, 0);
  empty.dispose();
});

test('跨账号回查竞态：旧慢请求不吞新请求、不关闭新 loading，迟到不污染新代次', async () => {
  const { albums, requests, state, dispose } = setup([album('old-1')]);
  assert.equal(requests.length, 1);
  assert.equal(state.albumCategoriesLoading.value, true);
  state.markAlbumsListLoaded();
  assert.equal(state.albumsBadgeLoaded.value, false);

  // 账号 A 请求未完成时切到账号 B：代次递增立即放开 loading，B 的收藏列表先触发回查
  state.resetAlbumCategories();
  assert.equal(state.albumCategoriesLoading.value, false, '切代次时必须重置 loading');
  albums.value = [album('new-1')];
  await nextTick();
  assert.equal(requests.length, 2, 'B 的回查不应被仍在途的 A 请求挡住');
  assert.deepEqual(requests[1].ids, ['new-1']);
  assert.equal(state.albumCategoriesLoading.value, true);
  state.markAlbumsListLoaded();

  // 旧请求 A 在新请求 B 仍在途时迟到：不能关闭 B 的 loading，也不能置 B 的 settled 或写入 A 的类别
  requests[0].resolve(new Map([['old-1', '2']]));
  await flush();
  assert.equal(state.albumCategoriesLoading.value, true, '旧请求 finally 不能关闭新代次 loading');
  assert.equal(state.albumCategoriesSettled.value, false);
  assert.equal(state.albumsBadgeLoaded.value, false);
  assert.deepEqual(state.albumCategories.value, {});

  // 新请求 B 落定：类别、首轮标记与徽标正常收敛
  requests[1].resolve(new Map([['new-1', '2']]));
  await flush();
  assert.equal(state.albumCategoriesLoading.value, false);
  assert.equal(state.albumCategoriesSettled.value, true);
  assert.equal(state.albumsBadgeLoaded.value, true);
  assert.deepEqual(state.albumCategories.value, { 'new-1': '2' });
  assert.equal(state.isAudiobookAlbum(album('new-1')), true);
  dispose();
});

test('首轮落定后的增量补查期间徽标保持可见，仅平滑更新归类与数量', async () => {
  const { albums, requests, state, dispose } = setup([album('m1')]);
  state.markAlbumsListLoaded();
  requests[0].resolve(new Map([['m1', '1']]));
  await flush();
  assert.equal(state.albumsBadgeLoaded.value, true);

  // 新增收藏专辑触发后台补查：loading 变化但徽标与 settled 不再闪隐
  albums.value = [album('m1'), album('new-audiobook')];
  await nextTick();
  assert.equal(requests.length, 2);
  assert.equal(state.albumCategoriesLoading.value, true);
  assert.equal(state.albumCategoriesSettled.value, true);
  assert.equal(state.albumsBadgeLoaded.value, true, '增量补查期间徽标不得隐藏');

  // 并发重复调用被合并到当前补查循环，不并发打同一批请求
  void state.fetchMissingAlbumCategories();
  state.markAlbumsListLoaded();
  assert.equal(requests.length, 2);

  // 请求期间又新增的专辑由同一循环尾部继续补齐，loading 不在两轮之间闪断
  albums.value = [album('m1'), album('new-audiobook'), album('extra')];
  requests[1].resolve(new Map([['new-audiobook', '2']]));
  await flush();
  assert.equal(requests.length, 3, '成功后应自动补查请求期间新增的缺失专辑');
  assert.deepEqual(requests[2].ids, ['extra']);
  assert.equal(state.albumCategoriesLoading.value, true);
  assert.equal(state.albumsBadgeLoaded.value, true);

  requests[2].resolve(new Map([['extra', '1']]));
  await flush();
  assert.equal(state.albumCategoriesLoading.value, false);
  assert.equal(state.albumsBadgeLoaded.value, true);
  assert.deepEqual(state.albumCategories.value, {
    m1: '1',
    'new-audiobook': '2',
    extra: '1',
  });
  dispose();
});

test('首轮回查失败仍放开徽标且不空转，后续列表变化可重新补查缺失类别', async () => {
  const { albums, requests, state, dispose } = setup([album('fail-1')]);
  state.markAlbumsListLoaded();
  requests[0].reject(new Error('网络异常'));
  await flush();
  assert.equal(requests.length, 1, '失败后不立即递归重试');
  assert.equal(state.albumCategoriesLoading.value, false);
  assert.equal(state.albumCategoriesSettled.value, true);
  assert.equal(state.albumsBadgeLoaded.value, true);
  assert.equal(state.isAudiobookAlbum(album('fail-1')), false);

  albums.value = [album('fail-1'), album('ok-1')];
  await nextTick();
  assert.equal(requests.length, 2);
  assert.equal(state.albumsBadgeLoaded.value, true);
  requests[1].resolve(
    new Map([
      ['fail-1', '2'],
      ['ok-1', '1'],
    ]),
  );
  await flush();
  assert.equal(state.albumCategories.value['fail-1'], '2');
  assert.equal(state.isAudiobookAlbum(album('fail-1')), true);
  dispose();
});
