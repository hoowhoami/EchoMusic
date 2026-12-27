import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';

const read = (path) => readFileSync(`src/renderer/${path}`, 'utf8');
const v = (component) => ({ __esModule: true, default: component });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const flush = async () => {
  await vue.nextTick();
  await new Promise((resolve) => setImmediate(resolve));
};

const evaluateTs = (path, deps) => {
  const code = transformSync(read(path), { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (key) => {
      if (key in deps) return deps[key];
      return deps[key.replace(/^\.\.\//, '')] ?? {};
    },
    mod,
    mod.exports,
  );
  return mod.exports;
};

// shared/object.ts 位于 src/shared，不在 src/renderer 下，单独读取
const sharedObject = (() => {
  const code = transformSync(readFileSync('src/shared/object.ts', 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(() => ({}), mod, mod.exports);
  return mod.exports;
})();
const extractors = evaluateTs('utils/extractors.ts', { '../../shared/object': sharedObject });

const songItem = (id, name = `歌曲${id}`) => ({
  album_audio_id: id,
  songname: name,
  hash: `hash-${id}`,
  time_length: 180,
  singerinfo: [{ name: '歌手' }],
});

function createPage({ mapTopSong } = {}) {
  const dailyCalls = [];
  const moreCalls = [];
  const historyCalls = [];
  const warnings = [];
  const infos = [];
  const successes = [];
  const playCalls = [];
  const mountedHooks = [];
  let sessionCallback = null;
  let topScrolls = 0;

  const mapSong =
    mapTopSong ??
    ((item) => ({
      id: String(item.album_audio_id ?? ''),
      name: item.songname ?? '',
      title: item.songname ?? '',
      hash: item.hash ?? '',
    }));

  const stubComponent = vue.defineComponent({
    setup(_, { slots }) {
      return () => vue.h('div', slots.default?.());
    },
  });

  const source = compileScript(parse(read('views/RecommendSongs.vue')).descriptor, {
    id: 'recommend-songs-history-test',
  }).content;
  const code = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  const deps = {
    vue: { ...vue, onMounted: (fn) => mountedHooks.push(fn) },
    '@/api/music': {
      getEverydayRecommend: () => {
        const d = deferred();
        dailyCalls.push(d);
        return d.promise;
      },
      getEverydayMore: () => {
        const d = deferred();
        moreCalls.push(d);
        return d.promise;
      },
      getEverydayHistory: (params) => {
        const d = deferred();
        historyCalls.push({ params, ...d });
        return d.promise;
      },
    },
    '@/utils/extractors': extractors,
    '../../shared/object': sharedObject,
    '@/stores/playlist': {
      usePlaylistStore: () => ({}),
    },
    '@/stores/player': { usePlayerStore: () => ({ currentTrackId: null }) },
    '@/stores/setting': { useSettingStore: () => ({ playbackQueueMode: 'context' }) },
    '@/stores/theme': { useThemeStore: () => ({ sourceColor: '#123456' }) },
    '@/stores/user': { useUserStore: () => ({}) },
    '@/stores/toast': {
      useToastStore: () => ({
        warning: (message) => warnings.push(message),
        info: (message) => infos.push(message),
        success: (message) => successes.push(message),
      }),
    },
    '@/utils/themedCover': {
      createThemedDateCoverUrl: (_color, day) => `cover:${day}`,
    },
    '@/utils/watchUserSession': {
      watchUserSession: (_user, cb) => {
        sessionCallback = cb;
      },
    },
    '@/components/music/DetailPageSliverHeader.vue': v(stubComponent),
    '@/components/music/DetailPageActionRow.vue': v(stubComponent),
    '@/components/music/SongList.vue': v(stubComponent),
    '@/components/music/SongListHeader.vue': v(stubComponent),
    '@/components/music/SongSearchInput.vue': v(stubComponent),
    '@/components/music/BatchActionDrawer.vue': v(stubComponent),
    '@/utils/mappers': { mapTopSong: mapSong },
    '@/utils/playback': {
      replaceQueueAndPlay: async (...args) => {
        playCalls.push(args);
        return true;
      },
    },
    '@/components/ui/Button.vue': v(stubComponent),
    '@/components/ui/Badge.vue': v(stubComponent),
    '@/components/ui/Select.vue': v(stubComponent),
    '@/components/ui/Tabs.vue': v(stubComponent),
    '@/components/ui/TabsList.vue': v(stubComponent),
    '@/components/ui/TabsTrigger.vue': v(stubComponent),
    '@/components/ui/PageScrollContainer.vue': v(stubComponent),
    '@/composables/useStickyTabsLayout': {
      useStickyTabsLayout: () => ({ tabsTop: vue.ref(0), tabsMinHeight: vue.ref(0) }),
    },
    '@/composables/useTabDoubleClickTop': {
      useTabDoubleClickTop: () => ({ onTabPointerDown() {}, onTabDoubleClick() {} }),
    },
    '@/utils/songList': {
      filterSongsByQuery: (songs) => songs,
      sortSongs: (songs) => songs,
    },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (id) => deps[id] ?? (id === '@/icons' ? new Proxy({}, { get: () => ({}) }) : v(stubComponent)),
    mod,
    mod.exports,
  );

  const scope = vue.effectScope();
  const api = scope.run(() => mod.exports.default.setup({}, { expose() {}, emit() {} }));
  api.pageScrollRef.value = { scrollToTop: () => topScrolls++ };
  const mount = () => mountedHooks.forEach((fn) => fn());

  return {
    api,
    dailyCalls,
    moreCalls,
    historyCalls,
    warnings,
    infos,
    successes,
    playCalls,
    mount,
    stop: () => scope.stop(),
    get sessionCallback() {
      return sessionCallback;
    },
    get topScrolls() {
      return topScrolls;
    },
  };
}

test('历史推荐：按需加载日期目录、过滤无效/当天/重复项并在展开失败后可重试', async (t) => {
  const p = createPage();
  t.after(() => p.stop());
  p.mount();
  assert.equal(p.dailyCalls.length, 1);
  assert.equal(p.historyCalls.length, 0);

  p.dailyCalls[0].resolve({
    status: 1,
    data: {
      creation_date: '20261222',
      sub_title: '今天的推荐',
      song_list: [songItem(1, '今日歌曲')],
    },
  });
  await flush();
  assert.equal(p.api.songs.value.length, 1);
  assert.equal(p.api.recommendDate.value, '2026-12-22');
  assert.equal(p.api.headerSubtitle.value, '今天的推荐');
  assert.equal(p.api.historySelectDisplayText.value, '历史推荐');
  assert.equal(p.api.historyOptions.value[0].value, '');
  assert.equal(p.api.historyOptions.value[1].label, '正在加载…');
  assert.equal(p.api.historyOptions.value[1].disabled, true);

  // 首次展开请求 list，失败时不影响当天推荐并提示，再次展开重试
  p.api.handleHistorySelectOpen();
  assert.equal(p.historyCalls.length, 1);
  assert.deepEqual(p.historyCalls[0].params, { mode: 'list', platform: 'ios' });
  p.historyCalls[0].reject(new Error('日期加载失败'));
  await flush();
  assert.equal(p.warnings.length, 1);
  assert.equal(p.api.historyOptions.value[1].label, '加载失败，重新展开以重试');
  assert.equal(p.api.todaySongs.value.length, 1);
  assert.equal(p.api.selectedHistoryDate.value, '');

  p.api.handleHistorySelectOpen();
  assert.equal(p.historyCalls.length, 2);
  // loading 中重复展开不会并发请求
  p.api.handleHistorySelectOpen();
  assert.equal(p.historyCalls.length, 2);

  p.historyCalls[1].resolve({
    status: 1,
    data: {
      lists: [
        { date: '20261222', history_name: 'today_key', history_title: '今天' },
        { date: '20261221', history_name: 'first', history_title: '周一' },
        { date: '20261221', history_name: 'dup' },
        { date: '20261220', history_name: '   ' },
        { date: '2026-12-19', history_name: 'bad_fmt' },
        { date: '20260230', history_name: 'bad_calendar' },
        { date: '20261220', history_name: 'second', history_title: '周日' },
      ],
    },
  });
  await flush();
  assert.deepEqual(p.api.historyDates.value, ['2026-12-21', '2026-12-20']);
  assert.deepEqual(
    p.api.historyOptions.value.map((option) => [option.label, option.value]),
    [
      ['今天', ''],
      ['2026-12-21', '2026-12-21'],
      ['2026-12-20', '2026-12-20'],
    ],
  );
});

test('历史推荐：切换日期、拒绝迟到响应、错误重试、队列参数与切回当天不重新请求', async (t) => {
  const seenRaw = [];
  const p = createPage({
    mapTopSong: (item) => {
      seenRaw.push(item);
      return { id: String(item.album_audio_id), name: item.songname, hash: item.hash };
    },
  });
  t.after(() => p.stop());
  p.mount();
  p.dailyCalls[0].resolve({
    status: 1,
    data: {
      creation_date: '20261222',
      sub_title: '今天的推荐',
      song_list: [songItem(1, '今日歌曲')],
    },
  });
  await flush();
  p.api.handleHistorySelectOpen();
  p.historyCalls[0].resolve({
    status: 1,
    data: {
      lists: [
        { date: '20261221', history_name: 'first' },
        { date: '20261220', history_name: 'second' },
      ],
    },
  });
  await flush();

  p.api.selectDailyDate('2026-12-21');
  assert.equal(p.historyCalls.length, 2);
  assert.deepEqual(p.historyCalls[1].params, {
    mode: 'song',
    history_name: 'first',
    date: '20261221',
    platform: 'ios',
  });
  assert.equal(p.api.songs.value.length, 0);
  assert.equal(p.api.loading.value, true);
  assert.equal(p.api.headerSubtitle.value, '历史推荐');
  assert.equal(p.api.recommendationDate.value, '2026-12-21');
  assert.equal(p.api.recommendCoverUrl.value, 'cover:21');
  assert.equal(p.api.historySelectDisplayText.value, '2026-12-21');
  assert.equal(p.api.queueOptions.value.queueId, 'queue:daily-recommend:2026-12-21');
  assert.equal(p.api.queueOptions.value.title, '每日推荐 · 2026-12-21');

  // 未加载完成时拒绝旧日期迟到响应
  p.api.selectDailyDate('2026-12-20');
  assert.equal(p.historyCalls.length, 3);
  assert.equal(p.topScrolls, 2);
  p.historyCalls[1].resolve({
    status: 1,
    data: { lists: [{ song_list: [songItem(99, '迟到歌曲')] }] },
  });
  await flush();
  assert.equal(p.api.historySongs.value.length, 0);
  assert.equal(p.api.loading.value, true);

  // 当前日期歌曲加载失败后可通过重试再次请求同一日期
  p.historyCalls[2].reject(new Error('歌曲加载失败'));
  await flush();
  assert.equal(p.api.currentErrorMessage.value, '歌曲加载失败');
  assert.equal(p.api.todaySongs.value.length, 1);

  p.api.retryCurrentSongs();
  assert.equal(p.historyCalls.length, 4);
  assert.deepEqual(p.historyCalls[3].params, p.historyCalls[2].params);
  const rawA = songItem(2, '往期歌曲 A');
  const rawB = songItem(3, '往期歌曲 B');
  p.historyCalls[3].resolve({
    status: 1,
    data: { lists: [{ song_list: [rawA] }, { song_list: [rawB] }] },
  });
  await flush();
  assert.equal(p.api.songs.value.length, 2);
  assert.equal(p.api.currentErrorMessage.value, '');
  assert.deepEqual(seenRaw.slice(-2), [rawA, rawB]);
  assert.equal(p.api.recommendationDate.value, '2026-12-20');
  assert.equal(p.api.recommendCoverUrl.value, 'cover:20');
  // 当天日期与列表未被历史响应改写
  assert.equal(p.api.recommendDate.value, '2026-12-22');
  assert.equal(p.api.todaySongs.value.length, 1);

  await p.api.handlePlayAll();
  assert.equal(p.playCalls.length, 1);
  assert.equal(p.playCalls[0][2].length, 2);
  assert.deepEqual(p.playCalls[0][5], {
    queueId: 'queue:daily-recommend:2026-12-20',
    title: '每日推荐 · 2026-12-20',
    subtitle: '',
    type: 'daily-recommend',
    dynamic: false,
  });

  // 切回今天：不发新请求、恢复当天列表与封面日期，播放队列不被替换
  p.api.selectDailyDate('');
  await flush();
  assert.equal(p.dailyCalls.length, 1);
  assert.equal(p.historyCalls.length, 4);
  assert.equal(p.api.songs.value[0].name, '今日歌曲');
  assert.equal(p.api.historySelectDisplayText.value, '历史推荐');
  assert.equal(p.api.headerSubtitle.value, '今天的推荐');
  assert.equal(p.api.recommendationDate.value, '2026-12-22');
  assert.equal(p.api.recommendCoverUrl.value, 'cover:22');
  assert.equal(p.api.queueOptions.value.queueId, 'queue:daily-recommend');
  assert.equal(p.api.queueOptions.value.title, '每日推荐');
  assert.equal(p.playCalls.length, 1);

  // 再次选择已看过的历史日期仍重新拉取；空列表属于正常空态而非错误
  p.api.selectDailyDate('2026-12-21');
  assert.equal(p.historyCalls.length, 5);
  p.historyCalls[4].resolve({ status: 1, data: { lists: [{ song_list: [] }] } });
  await flush();
  assert.equal(p.api.songs.value.length, 0);
  assert.equal(p.api.currentErrorMessage.value, '');
  assert.equal(p.api.historySongsState.value, 'ready');

  // 账号会话变化重置历史选择并刷新当天推荐
  p.sessionCallback();
  assert.equal(p.api.selectedHistoryDate.value, '');
  assert.deepEqual(p.api.historyDates.value, []);
  assert.equal(p.api.historySongs.value.length, 0);
  assert.equal(p.dailyCalls.length, 2);
  p.dailyCalls[1].resolve({
    status: 1,
    data: { creation_date: '20261222', song_list: [songItem(10)] },
  });
  await flush();
  assert.equal(p.api.todaySongs.value.length, 1);
});

test('历史推荐：空目录显示「暂无历史推荐」禁用项；status 非 1 按失败处理', async (t) => {
  const p = createPage();
  t.after(() => p.stop());
  p.mount();
  p.dailyCalls[0].resolve({
    status: 1,
    data: { creation_date: '20261222', song_list: [] },
  });
  await flush();

  p.api.handleHistorySelectOpen(true);
  p.historyCalls[0].resolve({ status: 0, error_code: 123 });
  await flush();
  assert.equal(p.api.historyDatesState.value, 'error');
  assert.equal(p.warnings.length, 1);

  // 错误态下关闭下拉菜单（open=false）不会误触发重试与重复提示
  p.api.handleHistorySelectOpen(false);
  assert.equal(p.historyCalls.length, 1);
  assert.equal(p.warnings.length, 1);

  p.api.handleHistorySelectOpen(true);
  p.historyCalls[1].resolve({ status: 1, data: { lists: [] } });
  await flush();
  assert.equal(p.api.historyOptions.value.length, 2);
  assert.equal(p.api.historyOptions.value[1].label, '暂无历史推荐');
  assert.equal(p.api.historyOptions.value[1].disabled, true);
});

test('历史推荐：先于当天推荐返回时在当天日期落定后动态去重；当天业务错误进入错误态；切日期和切号收口批量抽屉', async (t) => {
  const p = createPage();
  t.after(() => p.stop());
  p.mount();

  // 当天推荐尚未返回时先展开历史目录
  p.api.handleHistorySelectOpen(true);
  p.historyCalls[0].resolve({
    status: 1,
    data: {
      lists: [
        { date: '20261222', history_name: 'today_key' },
        { date: '20261221', history_name: 'yesterday_key' },
      ],
    },
  });
  await flush();
  assert.deepEqual(p.api.historyDates.value, ['2026-12-22', '2026-12-21']);

  // 当天推荐业务错误（status !== 1）进入错误态而非静默展示 0 首
  p.dailyCalls[0].resolve({ status: 0, error_msg: '请先登录' });
  await flush();
  assert.equal(p.api.todayState.value, 'error');
  assert.equal(p.api.currentErrorMessage.value, '请先登录');

  // 重试当天推荐成功后，已加载的历史目录自动剔除重复的当天日期
  p.api.retryCurrentSongs();
  p.dailyCalls[1].resolve({
    status: 1,
    data: {
      creation_date: '20261222',
      song_list: [songItem(1, '今日歌曲')],
    },
  });
  await flush();
  assert.equal(p.api.todayState.value, 'ready');
  assert.deepEqual(p.api.historyDates.value, ['2026-12-21']);
  assert.deepEqual(
    p.api.historyOptions.value.map((option) => option.value),
    ['', '2026-12-21'],
  );

  // 打开批量操作抽屉后切换日期或切换账号会自动关闭抽屉
  p.api.openBatchDrawer();
  assert.equal(p.api.showBatchDrawer.value, true);
  p.api.selectDailyDate('2026-12-21');
  assert.equal(p.api.showBatchDrawer.value, false);

  p.historyCalls[1].resolve({
    status: 1,
    data: { lists: [{ song_list: [songItem(2, '历史歌曲')] }] },
  });
  await flush();
  p.api.openBatchDrawer();
  assert.equal(p.api.showBatchDrawer.value, true);
  p.sessionCallback();
  assert.equal(p.api.showBatchDrawer.value, false);
});

test('VIP 追加：仅当天就绪且非历史视图可用，追加、失败重试与历史日期切换隔离', async (t) => {
  const p = createPage();
  t.after(() => p.stop());
  p.mount();
  assert.equal(p.api.offerDailyMore.value, false);
  assert.equal(p.api.dailyMoreDisabled.value, false);
  // 当天推荐尚未就绪时拒绝追加
  void p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 0);

  p.dailyCalls[0].resolve({
    status: 1,
    data: {
      creation_date: '20261223',
      sub_title: '今天的推荐',
      song_list: [songItem(1, '今日歌曲')],
    },
  });
  await flush();
  assert.equal(p.api.offerDailyMore.value, true);
  assert.equal(p.api.dailyMoreDisabled.value, false);
  assert.equal(p.api.dailyMoreState.value, 'idle');

  // 加载中重复触发只发一次请求并禁用按钮
  const first = p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 1);
  assert.equal(p.api.dailyMoreState.value, 'loading');
  assert.equal(p.api.dailyMoreLoading.value, true);
  assert.equal(p.api.dailyMoreDisabled.value, true);
  void p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 1);

  // 历史目录就绪后切换日期会取消在途追加，迟到响应不污染当天或历史列表
  p.api.handleHistorySelectOpen();
  p.historyCalls[0].resolve({
    status: 1,
    data: { lists: [{ date: '20261222', history_name: 'prior' }] },
  });
  await flush();
  p.api.selectDailyDate('2026-12-22');
  assert.equal(p.api.dailyMoreState.value, 'idle');
  assert.equal(p.api.offerDailyMore.value, false);
  assert.equal(p.historyCalls.length, 2);
  p.moreCalls[0].resolve({
    status: 1,
    data: { song_list: [songItem(99, '迟到追加')] },
  });
  await first;
  await flush();
  assert.equal(p.api.todaySongs.value.length, 1);
  assert.equal(p.api.songs.value.length, 0);
  void p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 1);

  p.historyCalls[1].resolve({
    status: 1,
    data: { lists: [{ song_list: [songItem(50, '历史歌曲')] }] },
  });
  await flush();
  assert.equal(p.api.songs.value.length, 1);
  assert.equal(p.api.offerDailyMore.value, false);

  // 切回今天不重新请求当天推荐，按钮可用；成功追加后禁用但保持可见
  p.api.selectDailyDate('');
  await flush();
  assert.equal(p.dailyCalls.length, 1);
  assert.equal(p.api.todaySongs.value.length, 1);
  assert.equal(p.api.offerDailyMore.value, true);
  assert.equal(p.api.dailyMoreDisabled.value, false);
  const append = p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 2);
  p.moreCalls[1].resolve({
    status: 1,
    data: { song_list: [songItem(2, '追加 A'), songItem(3, '追加 B')] },
  });
  await append;
  await flush();
  assert.deepEqual(
    p.api.todaySongs.value.map((song) => song.id),
    ['1', '2', '3'],
  );
  assert.equal(p.api.dailyMoreState.value, 'ready');
  assert.equal(p.api.offerDailyMore.value, true);
  assert.equal(p.api.dailyMoreDisabled.value, true);
  assert.equal(p.api.todayState.value, 'ready');
  assert.equal(p.api.recommendDate.value, '2026-12-23');
  assert.equal(p.api.recommendSubtitle.value, '今天的推荐');
  void p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 2);

  // 播放全部使用追加后的当天列表
  await p.api.handlePlayAll();
  assert.equal(p.playCalls.length, 1);
  assert.equal(p.playCalls[0][2].length, 3);

  // 切到历史日期再切回今天：追加结果与已就绪禁用状态保持，不与历史列表混用
  p.api.selectDailyDate('2026-12-22');
  assert.equal(p.api.offerDailyMore.value, false);
  p.api.selectDailyDate('');
  await flush();
  assert.equal(p.api.dailyMoreState.value, 'ready');
  assert.equal(p.api.dailyMoreDisabled.value, true);
  assert.equal(p.api.todaySongs.value.length, 3);

  // 重新加载当天快照会重置追加状态并丢弃已追加歌曲
  p.api.retryCurrentSongs();
  assert.equal(p.dailyCalls.length, 2);
  assert.equal(p.api.offerDailyMore.value, false);
  p.dailyCalls[1].resolve({
    status: 1,
    data: {
      creation_date: '20261223',
      sub_title: '今天的推荐',
      song_list: [songItem(1, '今日歌曲')],
    },
  });
  await flush();
  assert.equal(p.api.todaySongs.value.length, 1);
  assert.equal(p.api.dailyMoreState.value, 'idle');
  assert.equal(p.api.dailyMoreDisabled.value, false);

  // 追加失败只更新批次状态并提示，不覆盖当天快照，且可重试
  const failing = p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 3);
  p.moreCalls[2].reject(new Error('额外歌曲加载失败'));
  await failing;
  assert.equal(p.api.dailyMoreState.value, 'error');
  assert.equal(p.api.todayState.value, 'ready');
  assert.equal(p.api.todaySongs.value.length, 1);
  assert.equal(p.api.recommendDate.value, '2026-12-23');
  assert.equal(p.api.currentErrorMessage.value, '');
  assert.deepEqual(p.warnings, ['额外歌曲加载失败']);
  assert.equal(p.api.dailyMoreDisabled.value, false);

  // 业务错误按失败处理并使用兜底提示
  const rejected = p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 4);
  p.moreCalls[3].resolve({ status: 0 });
  await rejected;
  assert.equal(p.api.dailyMoreState.value, 'error');
  assert.deepEqual(p.warnings, ['额外歌曲加载失败', '加载 VIP 推荐失败']);
  assert.equal(p.api.todaySongs.value.length, 1);

  // 空批次提示暂无更多并保持当天列表不变，按钮禁用
  const empty = p.api.loadDailyMore();
  assert.equal(p.moreCalls.length, 5);
  p.moreCalls[4].resolve({ status: 1, data: { song_list: [] } });
  await empty;
  assert.equal(p.api.dailyMoreState.value, 'ready');
  assert.equal(p.api.offerDailyMore.value, true);
  assert.equal(p.api.dailyMoreDisabled.value, true);
  assert.deepEqual(p.infos, ['今天暂无更多 VIP 推荐']);
  assert.equal(p.api.todaySongs.value.length, 1);

  // 切换账号重置追加状态并刷新当天推荐
  p.sessionCallback();
  assert.equal(p.api.dailyMoreState.value, 'idle');
  assert.equal(p.api.todaySongs.value.length, 0);
  assert.equal(p.dailyCalls.length, 3);
  p.dailyCalls[2].resolve({
    status: 1,
    data: { creation_date: '20261223', song_list: [songItem(1)] },
  });
  await flush();
  assert.equal(p.api.todaySongs.value.length, 1);
});

test('VIP 追加：按歌曲 ID 去重交集与批内重复、提示成功首数并读取 error/errmsg 错误原因', async (t) => {
  const p = createPage();
  t.after(() => p.stop());
  p.mount();
  p.dailyCalls[0].resolve({
    status: 1,
    data: { creation_date: '20261224', song_list: [songItem(1, '基础1'), songItem(2, '基础2')] },
  });
  await flush();

  const append = p.api.loadDailyMore();
  p.moreCalls[0].resolve({
    status: 1,
    data: {
      song_list: [songItem(2, '交集重复'), songItem(3, '新歌'), songItem(3, '批内重复')],
    },
  });
  await append;
  await flush();
  assert.deepEqual(
    p.api.todaySongs.value.map((song) => song.id),
    ['1', '2', '3'],
  );
  assert.deepEqual(p.successes, ['已追加 1 首 VIP 推荐']);
  assert.equal(p.api.dailyMoreButtonLabel.value, '已追加');

  // 非 VIP 等业务拒绝：透传上游 error / errmsg 字段
  p.api.retryCurrentSongs();
  p.dailyCalls[1].resolve({
    status: 1,
    data: { creation_date: '20261224', song_list: [songItem(1)] },
  });
  await flush();
  const denied = p.api.loadDailyMore();
  p.moreCalls[1].resolve({ status: 0, error: '仅 VIP 会员可用' });
  await denied;
  assert.deepEqual(p.warnings, ['仅 VIP 会员可用']);

  const deniedMsg = p.api.loadDailyMore();
  p.moreCalls[2].resolve({ status: 0, errmsg: '今日追加次数已达上限' });
  await deniedMsg;
  assert.deepEqual(p.warnings, ['仅 VIP 会员可用', '今日追加次数已达上限']);
});

test('getEverydayMore 以 POST 请求 /everyday/more 并携带 iOS 平台', async () => {
  const calls = [];
  const code = transformSync(read('api/music.ts'), { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (id) =>
      id === '@/utils/request'
        ? {
            __esModule: true,
            default: {
              post: async (url, data) => {
                calls.push({ url, data });
                return { status: 1, data: { song_list: [] } };
              },
            },
          }
        : {},
    mod,
    mod.exports,
  );
  const { getEverydayMore } = mod.exports;
  await getEverydayMore();
  assert.deepEqual(calls, [{ url: '/everyday/more', data: { platform: 'ios' } }]);
});

test('Select：displayText 覆盖触发器显示但保留 modelValue 对应选项选中态', async () => {
  const descriptor = parse(read('components/ui/Select.vue')).descriptor;
  const source = compileScript(descriptor, {
    id: 'select-display-text-test',
    inlineTemplate: true,
  }).content;
  const code = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  const popover = vue.defineComponent({
    setup(_, { slots }) {
      return () => vue.h('div', [slots.trigger?.(), slots.default?.()]);
    },
  });
  const passthrough = vue.defineComponent({
    setup(_, { slots }) {
      return () => vue.h('div', slots.default?.());
    },
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (id) => {
      if (id === 'vue') return vue;
      if (id.endsWith('Popover.vue')) return v(popover);
      if (id.endsWith('Tag.vue')) return v(passthrough);
      if (id === '@/components/ui/tooltip') return { vTooltip: {} };
      return { iconChevronDown: {}, iconCheckMark: {}, iconX: {} };
    },
    mod,
    mod.exports,
  );

  const app = vue.createSSRApp(mod.exports.default, {
    modelValue: '',
    options: [
      { label: '今天', value: '' },
      { label: '2026-12-21', value: '2026-12-21' },
    ],
    displayText: '历史推荐',
  });
  const html = await renderToString(app);
  assert.match(html, /echo-select-value[^>]*>历史推荐<\/span>/);
  assert.match(html, /is-selected[^>]*>.*?今天/s);
});

test('getEverydayHistory 请求 /everyday/history 并透传 mode/history_name/date/platform', async () => {
  const calls = [];
  const code = transformSync(read('api/music.ts'), { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (id) =>
      id === '@/utils/request'
        ? {
            __esModule: true,
            default: {
              get: async (url, config) => {
                calls.push({ url, params: config?.params });
                return { status: 1, data: { lists: [] } };
              },
            },
          }
        : {},
    mod,
    mod.exports,
  );
  const { getEverydayHistory } = mod.exports;
  await getEverydayHistory({ mode: 'list' });
  await getEverydayHistory({
    mode: 'song',
    history_name: 'RT_abc_20261221',
    date: '20261221',
    platform: 'android',
  });
  assert.deepEqual(calls, [
    { url: '/everyday/history', params: { mode: 'list', platform: 'ios' } },
    {
      url: '/everyday/history',
      params: {
        mode: 'song',
        platform: 'android',
        history_name: 'RT_abc_20261221',
        date: '20261221',
      },
    },
  ]);
});

test('推荐面板 openDetail 对齐 Next：daily 跳专属每日推荐页，其余卡片跳通用详情', () => {
  const source = compileScript(
    parse(read('components/discovery/RecommendationPanel.vue')).descriptor,
    { id: 'recommendation-panel-open-detail-test' },
  ).content;
  const code = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  const loadPanel = (cardKey) => {
    const pushed = [];
    const storeRecord = {
      key: cardKey,
      status: 2,
      error: '',
      providerTitle: '',
      subtitle: '',
      songs: [],
      groups: [],
      count: undefined,
      hasMore: false,
      loadingMore: false,
      tab: 0,
      tabs: {},
      styleGroups: [],
      selectedTags: [],
      dailyDate: '',
      dailySubtitle: '',
    };
    const deps = {
      vue: { ...vue, onMounted() {} },
      'vue-router': { useRouter: () => ({ push: (target) => pushed.push(target) }) },
      '@vueuse/core': { useElementSize: () => ({ width: vue.ref(720), height: vue.ref(400) }) },
      '@/stores/discoveryCards': {
        CARD_ERROR: 3,
        CARD_IDLE: 0,
        CARD_LOADING: 1,
        CARD_READY: 2,
        useDiscoveryCardsStore: () => ({
          cards: { [cardKey]: storeRecord },
          ensureCard() {},
          card: () => storeRecord,
          cardTitle: (key, item) => item?.providerTitle || key,
          activateCard() {},
          refreshCard() {},
          toggleStyleTag() {},
        }),
      },
      '@/stores/playlist': {
        DISCOVER_QUEUE_ID: 'queue:home-discover',
        usePlaylistStore: () => ({}),
      },
      '@/stores/player': { usePlayerStore: () => ({ currentTrackId: null }) },
      '@/stores/toast': { useToastStore: () => ({}) },
      '@/utils/playback': { replaceQueueAndPlay: async () => true },
      './RecommendationSongRow.vue': v({ setup: () => () => null }),
    };
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', code)(
      (id) => deps[id] ?? v({ setup: () => () => null }),
      mod,
      mod.exports,
    );
    const api = mod.exports.default.setup({ cardKey }, { expose() {}, emit() {} });
    return { api, pushed };
  };

  const daily = loadPanel('daily');
  daily.api.openDetail();
  assert.deepEqual(daily.pushed, [{ name: 'recommend-songs' }]);

  const expected = {
    3107: { name: 'discover-flow' },
    new: { name: 'new-song' },
    3004: { name: 'recommendation-detail', params: { key: '3004' } },
  };
  for (const [cardKey, target] of Object.entries(expected)) {
    const other = loadPanel(cardKey);
    other.api.openDetail();
    assert.deepEqual(other.pushed, [target]);
  }
});
