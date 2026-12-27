import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRouter, createMemoryHistory } = require('vue-router');

const evaluateBundle = (result) => {
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
};

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 打包宿主模块并处理 `@/` 别名：
 * virtualModules 中的精确路径替换为测试桩，其余 `@/`（如组件懒加载 import）保留为外部引用而不打包执行。
 */
const loadHostModule = async (
  relativePath,
  virtualModules = {},
  external = ['vue', 'vue-router'],
) => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external,
    plugins: [
      {
        name: 'host-module-aliases',
        setup(build) {
          for (const target of Object.keys(virtualModules)) {
            build.onResolve({ filter: new RegExp(`^${escapeRegExp(target)}$`) }, () => ({
              path: target,
              namespace: 'host-virtual',
            }));
          }
          build.onResolve({ filter: /\.vue$/ }, (args) => ({
            path: args.path,
            namespace: 'vue-stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'vue-stub' }, (args) => ({
            contents: `export default { name: 'RouteComponentStub', __componentPath: ${JSON.stringify(
              args.path,
            )} };`,
            loader: 'js',
          }));
          build.onLoad({ filter: /.*/, namespace: 'host-virtual' }, (args) => ({
            contents: virtualModules[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  return evaluateBundle(result);
};

const { createPluginNavigationApi, HOST_NAVIGATION_ROUTES } = await loadHostModule(
  '../src/renderer/plugins/runtime/navigation.ts',
);
const { useRouteTabs } = await loadHostModule('../src/renderer/composables/useRouteTabs.ts');
// 与生产路由完全一致的 routes 数组与 beforeEach 守卫（非手写路由副本/守卫副本）
const { routes: hostRoutes } = await loadHostModule('../src/renderer/router/routes.ts');
const { createMainRouteGuard } = await loadHostModule('../src/renderer/router/guards.ts', {
  '@/composables/useSettingsDialog':
    'export const settingsDialogOpen = { value: false }; export const openSettingsDialog = () => { settingsDialogOpen.value = true; };',
  '@/utils/sidebarHome': 'export const getSidebarHomeEntry = async () => ({ path: "/main/home" });',
});

/**
 * 用生产路由表 + 生产全局守卫构造内存路由，可控制用户首页入口与设置弹窗回调。
 */
const createHostRouter = ({ homeEntry = { path: '/main/home' } } = {}) => {
  let currentHomeEntry = homeEntry;
  const dialogCalls = [];
  const router = createRouter({
    history: createMemoryHistory(),
    routes: hostRoutes,
  });
  router.beforeEach(
    createMainRouteGuard({
      getSidebarHomeEntry: async () =>
        typeof currentHomeEntry === 'function' ? currentHomeEntry() : currentHomeEntry,
      openSettingsDialog: () => {
        dialogCalls.push(router.currentRoute.value.name);
      },
    }),
  );
  return {
    router,
    dialogCalls,
    setHomeEntry: (entry) => {
      currentHomeEntry = entry;
    },
  };
};

test('ui.navigation 开放 song-comments 并维持白名单、参数与可用性校验', async () => {
  const { router } = createHostRouter();
  const nav = createPluginNavigationApi(router);

  const available = nav.available();
  assert.ok(available.includes('song-comments'));
  assert.ok(available.includes('song-detail'));
  assert.ok(available.includes('settings'));
  assert.ok(!available.includes('plugin-page'));
  assert.ok(!available.includes('login'));
  assert.ok(
    available.every(
      (name, index) =>
        index === 0 ||
        HOST_NAVIGATION_ROUTES.indexOf(available[index - 1]) < HOST_NAVIGATION_ROUTES.indexOf(name),
    ),
    'available 按白名单顺序返回当前注册可用的子集',
  );

  // 对齐 Next 文档：name='song-comments' + resourceId + query（hash 可省略）。
  const snapshot = await nav.navigate({
    name: 'song-comments',
    resourceId: '32042818',
    query: { type: 'music', mixSongId: '32042818', hash: 'a'.repeat(32) },
  });
  assert.equal(snapshot.name, 'song-comments');
  assert.equal(snapshot.resourceId, '32042818');
  assert.equal(router.currentRoute.value.name, 'song-comments');
  assert.equal(router.currentRoute.value.path, '/main/comments/32042818');
  assert.equal(router.currentRoute.value.query.mixSongId, '32042818');
  assert.equal(router.currentRoute.value.query.type, 'music');

  // hash 未知时省略也能打开；_t 不允许由插件透传。
  const noHash = await nav.navigate({
    name: 'song-comments',
    resourceId: '123',
    query: { type: 'music', mixSongId: '123', _t: '123456' },
  });
  assert.deepEqual(noHash.query, { type: 'music', mixSongId: '123' });
  assert.equal(router.currentRoute.value.query._t, undefined);

  // 歌曲资料页走 song-detail。
  await nav.navigate({ name: 'song-detail', resourceId: '123' });
  assert.equal(router.currentRoute.value.name, 'song-detail');
  assert.equal(router.currentRoute.value.params.id, '123');

  // 缺 resourceId（:id 路由必填）返回 Unavailable，且不改变当前路由。
  await assert.rejects(
    nav.navigate({ name: 'song-comments', query: { type: 'music' } }),
    (error) => error.code === 'Unavailable',
  );
  assert.equal(router.currentRoute.value.name, 'song-detail');

  // 未开放白名单的路由名与非字符串 query 值拒绝为 InvalidArgument。
  for (const bad of [
    { name: 'plugin-page' },
    { name: 'login' },
    { name: 'private-login' },
    { name: 'song-comments', resourceId: '1', query: { mixSongId: 123 } },
    { name: 'song-comments', resourceId: '1', extra: true },
    { name: 'song-comments', resourceId: '1', replace: 'yes' },
    { name: 'search', query: { q: '   ' } },
  ]) {
    await assert.rejects(nav.navigate(bad), (error) => error.code === 'InvalidArgument');
  }

  // search 带 q、replace 覆盖当前历史项正常工作。
  await nav.navigate({ name: 'search', query: { q: '周杰伦' }, replace: true });
  assert.equal(router.currentRoute.value.name, 'search');
  assert.equal(router.currentRoute.value.query.q, '周杰伦');

  // 插件停用（isActive=false）后 available 为空、navigate 拒绝 NotActive。
  let active = false;
  const inactiveNav = createPluginNavigationApi(router, () => active);
  assert.deepEqual(inactiveNav.available(), []);
  await assert.rejects(
    inactiveNav.navigate({ name: 'song-comments', resourceId: '123' }),
    (error) => error.code === 'NotActive',
  );
});

test('真实守卫下 settings 打开设置对话框特判成功（return false 与初始重定向两种路径）', async () => {
  const { router, dialogCalls } = createHostRouter();
  await router.push('/main/detail/123?type=music');
  await router.isReady();

  const nav = createPluginNavigationApi(router);

  // 真实守卫打开设置对话框并 return false：push resolve cancelled failure，但对话框已打开，必须报成功。
  const pushSnapshot = await nav.navigate({ name: 'settings' });
  assert.equal(pushSnapshot.name, 'settings');
  assert.equal(dialogCalls.length, 1, '真实守卫应调用一次打开设置对话框');
  assert.equal(router.currentRoute.value.name, 'song-detail', '设置是弹窗，背景路由保持不变');

  // replace 模式同样按成功处理。
  const replaceSnapshot = await nav.navigate({ name: 'settings', replace: true });
  assert.equal(replaceSnapshot.name, 'settings');
  assert.equal(dialogCalls.length, 2);

  // 首次无来源页（from.matched 为空）：守卫打开对话框后重定向到配置首页入口，同样成功。
  const fresh = createHostRouter({ homeEntry: { path: '/main/explore' } });
  const freshNav = createPluginNavigationApi(fresh.router);
  const initialSnapshot = await freshNav.navigate({ name: 'settings' });
  assert.equal(initialSnapshot.name, 'settings');
  assert.equal(fresh.dialogCalls.length, 1, '初始导航 settings 也应打开设置对话框');
  assert.equal(fresh.router.currentRoute.value.name, 'explore');
});

test('真实守卫下 home 跳转到用户配置的首页入口并返回实际落地路由名', async () => {
  const { router, setHomeEntry } = createHostRouter({ homeEntry: { path: '/main/ranking' } });
  await router.push('/main/detail/123');
  await router.isReady();
  const nav = createPluginNavigationApi(router);

  // 首页入口是 ranking 而非 /main/home：页面跳转已落地，API 返回实际落地路由名而非误抛错。
  const rankingHome = await nav.navigate({ name: 'home' });
  assert.equal(rankingHome.name, 'ranking');
  assert.equal(router.currentRoute.value.path, '/main/ranking');

  // 首页入口本身就是 /main/home。
  setHomeEntry({ path: '/main/home' });
  const plainHome = await nav.navigate({ name: 'home' });
  assert.equal(plainHome.name, 'home');
  assert.equal(router.currentRoute.value.name, 'home');

  // 首页入口非路由型（如 onClick 动作）：/main 不重定向，落到 sidebar-home 子路由。
  setHomeEntry({ onClick() {} });
  const sidebarHome = await nav.navigate({ name: 'home' });
  assert.equal(sidebarHome.name, 'sidebar-home');
  assert.equal(router.currentRoute.value.path, '/main');

  // 已在 /main（sidebar-home）原地 push /main 时 vue-router 在守卫前短路 duplicated，返回当前实际路由名并视为成功。
  const sameMainHome = await nav.navigate({ name: 'home' });
  assert.equal(sameMainHome.name, 'sidebar-home');
  assert.equal(router.currentRoute.value.path, '/main');

  // 先离开首页到详情页，再调 home 由真实守卫重定向回配置的 ranking。
  setHomeEntry({ path: '/main/ranking' });
  await router.push('/main/detail/123');
  const backHome = await nav.navigate({ name: 'home' });
  assert.equal(backHome.name, 'ranking');
  assert.equal(router.currentRoute.value.path, '/main/ranking');

  // 当前已在 ranking（即首页入口）：push /main 重定向回当前页产生 duplicated failure，幂等成功。
  const repeatedHomeAgain = await nav.navigate({ name: 'home' });
  assert.equal(repeatedHomeAgain.name, 'ranking');
  assert.equal(router.currentRoute.value.path, '/main/ranking');
});

test('重复导航到已在的页面返回成功快照而非抛 Unavailable', async () => {
  const { router } = createHostRouter();
  await router.push('/main/comments/123?type=music&mixSongId=123');
  await router.isReady();
  const nav = createPluginNavigationApi(router);

  const repeated = await nav.navigate({
    name: 'song-comments',
    resourceId: '123',
    query: { type: 'music', mixSongId: '123' },
  });
  assert.equal(repeated.name, 'song-comments');
  assert.equal(repeated.resourceId, '123');
  assert.equal(router.currentRoute.value.name, 'song-comments');

  await nav.navigate({ name: 'search', query: { q: '周杰伦' } });
  const repeatedSearch = await nav.navigate({ name: 'search', query: { q: '周杰伦' } });
  assert.equal(repeatedSearch.name, 'search');
  const repeatedSearchReplace = await nav.navigate({
    name: 'search',
    query: { q: '周杰伦' },
    replace: true,
  });
  assert.equal(repeatedSearchReplace.name, 'search');
});

test('非特判页面的守卫中止或重定向仍拒绝为 Unavailable，不返回伪成功快照', async () => {
  const { router } = createHostRouter();
  await router.push('/main/detail/123?type=music');
  await router.isReady();
  // 在真实守卫之后追加拦截：模拟 ranking 被其他业务守卫中止或重定向到 home。
  let redirectRanking = false;
  router.beforeEach((to) => {
    if (to.name === 'ranking') return redirectRanking ? { name: 'home' } : false;
    return true;
  });

  const nav = createPluginNavigationApi(router);

  // 守卫 return false 中止普通路由跳转：仍拒绝 Unavailable。
  await assert.rejects(nav.navigate({ name: 'ranking' }), (error) => error.code === 'Unavailable');
  assert.equal(router.currentRoute.value.name, 'song-detail');

  // 守卫重定向到其它路由：即使页面跳走了，也不能把请求参数包装成目标页成功快照。
  redirectRanking = true;
  await assert.rejects(nav.navigate({ name: 'ranking' }), (error) => error.code === 'Unavailable');
  assert.equal(router.currentRoute.value.name, 'home');

  // 未被拦截的正常跳转仍返回真实落地快照。
  const ok = await nav.navigate({ name: 'song-comments', resourceId: '321' });
  assert.equal(ok.name, 'song-comments');
  assert.equal(ok.resourceId, '321');
  assert.equal(router.currentRoute.value.name, 'song-comments');
});

test('真实路由表注册 /main/comments/:id 为 song-comments 并复用 SongDetail 页面', async () => {
  const { router } = createHostRouter();
  const mainRoute = hostRoutes.find((route) => route.path === '/main');
  const children = mainRoute?.children ?? [];
  const commentsRoute = children.find((route) => route.name === 'song-comments');
  const detailRoute = children.find((route) => route.name === 'song-detail');
  assert.ok(commentsRoute, '生产路由表应注册 song-comments');
  assert.equal(commentsRoute.path, 'comments/:id');
  assert.deepEqual(commentsRoute.meta?.tabQueryKeys, detailRoute?.meta?.tabQueryKeys);
  const commentsModule = await commentsRoute.component();
  const detailModule = await detailRoute.component();
  assert.equal(commentsModule.default.__componentPath, '@/views/details/SongDetail.vue');
  assert.equal(commentsModule.default.__componentPath, detailModule.default.__componentPath);

  // 通过真实 matcher 解析路由记录，不依赖源码排版文本。
  const resolved = router.resolve({ name: 'song-comments', params: { id: '32042818' } });
  assert.equal(resolved.path, '/main/comments/32042818');
  assert.equal(resolved.name, 'song-comments');
  assert.equal(resolved.params.id, '32042818');

  // MainLayout 按组件名 song-detail-page 排除缓存：song-comments 与 Next 一样不缓存旧实例。
  const layoutSource = readFileSync(
    new URL('../src/renderer/layouts/MainLayout.vue', import.meta.url),
    'utf8',
  );
  assert.match(layoutSource, /'song-detail-page'/);
});

test('song-comments 默认落评论标签页，显式 tab/mainTab 仍可覆盖并回写 query', async () => {
  const { defineComponent, h, nextTick } = require('vue');
  const { router } = createHostRouter();
  await router.push('/main/detail/123?type=music');
  await router.isReady();

  const optionsFor = (isComments) => ({
    tab: isComments
      ? ['comment', 'detail', 'data', 'interaction']
      : ['detail', 'data', 'interaction', 'comment'],
    commentTab: ['all', 'classify', 'hotword'],
  });

  const { createRenderer } = require('vue');
  const node = (type) => ({ type, children: [], parent: null });
  const renderer = createRenderer({
    createElement: node,
    createText: node,
    createComment: node,
    setText() {},
    setElementText() {},
    patchProp() {},
    insert(child, parent) {
      child.parent = parent;
      parent.children.push(child);
    },
    remove(child) {
      if (!child.parent) return;
      const index = child.parent.children.indexOf(child);
      if (index >= 0) child.parent.children.splice(index, 1);
      child.parent = null;
    },
    parentNode: (child) => child.parent,
    nextSibling: () => null,
  });

  const mountAt = async (path, isComments) => {
    await router.push(path);
    await router.isReady();
    let tabs;
    const App = defineComponent({
      setup() {
        const result = useRouteTabs(optionsFor(isComments), { tab: 'mainTab' });
        tabs = result;
        return () => h('div');
      },
    });
    const app = renderer.createApp(App);
    app.use(router);
    app.mount(node('root'));
    return { tabs, stop: () => app.unmount() };
  };

  const commentsPage = await mountAt('/main/comments/123?type=music&mixSongId=123', true);
  assert.equal(commentsPage.tabs.state.tab.value, 'comment');
  assert.equal(commentsPage.tabs.state.commentTab.value, 'all');
  commentsPage.stop();

  const explicitTab = await mountAt('/main/comments/123?type=music&tab=detail', true);
  assert.equal(explicitTab.tabs.state.tab.value, 'detail');
  explicitTab.stop();

  const detailPage = await mountAt('/main/detail/123?type=music', false);
  assert.equal(detailPage.tabs.state.tab.value, 'detail');
  detailPage.stop();

  await nextTick();
});
