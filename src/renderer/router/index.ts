import {
  createRouter,
  createWebHashHistory,
  type RouteLocationNormalized,
  type RouteRecordRaw,
} from 'vue-router';
import { openSettingsDialog, settingsDialogOpen } from '@/composables/useSettingsDialog';

const routes: RouteRecordRaw[] = [
  {
    path: '/',
    name: 'loading',
    component: () => import('@/views/Loading.vue'),
    meta: { skipHistory: true },
  },
  {
    path: '/login',
    name: 'login',
    component: () => import('@/views/Login.vue'),
    meta: { skipHistory: true },
  },
  {
    path: '/mini-player',
    name: 'mini-player',
    component: () => import('@/miniPlayer/MiniPlayerView.vue'),
    meta: { skipHistory: true },
  },
  {
    path: '/wallpaper',
    name: 'wallpaper',
    component: () => import('@/views/wallpaper/WallpaperPage.vue'),
    meta: { skipHistory: true },
  },
  {
    path: '/main',
    component: () => import('@/layouts/MainLayout.vue'),
    children: [
      {
        path: '',
        name: 'sidebar-home',
        component: () => import('@/views/SidebarHome.vue'),
        meta: { title: '首页' },
      },
      {
        path: 'themes',
        name: 'themes',
        component: () => import('@/theme/ThemeCenter.vue'),
        meta: { title: '主题中心' },
      },
      {
        path: 'home',
        name: 'home',
        component: () => import('@/views/Home.vue'),
      },
      {
        path: 'personal-fm',
        name: 'personal-fm',
        component: () => import('@/views/PersonalFm.vue'),
        meta: { title: '私人 FM', keepAlive: true },
      },
      {
        path: 'discover-flow',
        name: 'discover-flow',
        component: () => import('@/views/DiscoverFlow.vue'),
        meta: { title: '刷歌' },
      },
      {
        path: 'recommend',
        name: 'recommend-songs',
        component: () => import('@/views/RecommendSongs.vue'),
        meta: { title: '每日推荐' },
      },
      {
        path: 'explore',
        name: 'explore',
        component: () => import('@/views/Explore.vue'),
      },
      {
        path: 'playlist-categories',
        name: 'playlist-categories',
        component: () => import('@/views/PlaylistCategories.vue'),
        meta: { title: '分类歌单' },
      },
      {
        path: 'new-song',
        name: 'new-song',
        component: () => import('@/views/NewSongs.vue'),
        meta: { title: '新歌速递' },
      },
      {
        path: 'artist-recommendations',
        name: 'artist-recommendations',
        component: () => import('@/views/ArtistRecommendations.vue'),
        meta: { title: '歌手推荐' },
      },
      {
        path: 'recommendation-detail/:key',
        name: 'recommendation-detail',
        component: () => import('@/views/RecommendationDetail.vue'),
        meta: { title: '歌曲推荐' },
      },
      {
        path: 'free-listen',
        name: 'free-listen',
        component: () => import('@/views/FreeListen.vue'),
        meta: { title: '免费听', keepAlive: true },
      },
      {
        path: 'listen-together',
        name: 'listen-together',
        component: () => import('@/views/listenTogether/index.vue'),
        meta: { title: '一起听' },
      },
      {
        path: 'search',
        name: 'search',
        component: () => import('@/views/Search.vue'),
        meta: { tabQueryKeys: ['tab'], title: '搜索' },
      },
      {
        path: 'recognize',
        name: 'recognize',
        component: () => import('@/views/Recognize.vue'),
        meta: { title: '听歌识曲', keepAlive: true },
      },
      {
        path: 'ranking',
        name: 'ranking',
        component: () => import('@/views/Ranking.vue'),
      },
      {
        path: 'history',
        name: 'history',
        component: () => import('@/views/History.vue'),
        meta: { tabQueryKeys: ['tab', 'period'] },
      },
      {
        path: 'favorites',
        name: 'favorites',
        component: () => import('@/views/Favorites.vue'),
        meta: { tabQueryKeys: ['tab'], title: '我最喜爱' },
      },
      {
        path: 'cloud',
        name: 'cloud',
        component: () => import('@/views/Cloud.vue'),
      },
      {
        path: 'purchased',
        name: 'purchased',
        component: () => import('@/views/Purchased.vue'),
        meta: { tabQueryKeys: ['tab'] },
      },
      {
        path: 'profile',
        name: 'profile',
        component: () => import('@/views/Profile.vue'),
      },
      {
        path: 'settings',
        name: 'settings',
        component: () => import('@/views/Settings.vue'),
        meta: { title: '偏好设置' },
      },
      {
        path: 'settings/plugins',
        name: 'plugin-management',
        component: () => import('@/views/PluginManagement.vue'),
        meta: { tabQueryKeys: ['view'], title: '插件管理' },
      },
      {
        path: 'plugin/:pluginId/:pageId',
        name: 'plugin-page',
        component: () => import('@/plugins/PluginPageHost.vue'),
        meta: { title: '插件' },
      },
      {
        path: 'playlist/:id',
        name: 'playlist-detail',
        component: () => import('@/views/details/PlaylistDetail.vue'),
        meta: { tabQueryKeys: ['tab'], title: '歌单详情', resumeHintCardHost: true },
      },
      {
        path: 'artist/:id',
        name: 'artist-detail',
        component: () => import('@/views/details/ArtistDetail.vue'),
        meta: { tabQueryKeys: ['tab'], title: '歌手详情', resumeHintCardHost: true },
      },
      {
        path: 'album/:id',
        name: 'album-detail',
        component: () => import('@/views/details/AlbumDetail.vue'),
        meta: { tabQueryKeys: ['tab'], title: '专辑详情', resumeHintCardHost: true },
      },
      {
        path: 'detail/:id',
        name: 'song-detail',
        component: () => import('@/views/details/SongDetail.vue'),
        // 单曲页没有桶可挂常驻卡：标成卡宿主会让浮层卡也跳过它，整页没有任何续播提示。
        meta: { tabQueryKeys: ['tab', 'mainTab', 'commentTab'], title: '歌曲详情' },
      },
      {
        path: 'mv/:id',
        name: 'mv-detail',
        component: () => import('@/views/details/MvDetail.vue'),
        meta: { title: 'MV详情' },
      },
      {
        path: 'plugin-share',
        name: 'plugin-share-resolve',
        component: () => import('@/views/plugins/PluginShareResolve.vue'),
        meta: { title: '插件分享' },
      },
      {
        path: 'share',
        name: 'share-resolve',
        component: () => import('@/views/ShareResolve.vue'),
        meta: { title: '分享链接' },
      },
      {
        path: 'error',
        name: 'error',
        component: () => import('@/views/ErrorPage.vue'),
        meta: { title: '出错了' },
      },
    ],
  },
];

const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

const shouldSkipHistory = (route: RouteLocationNormalized): boolean => {
  return route.matched.some((record) => record.meta?.skipHistory === true);
};

router.beforeEach(async (to, from) => {
  if (to.path === '/main') {
    const { getSidebarHomeEntry } = await import('@/utils/sidebarHome');
    const entry = await getSidebarHomeEntry();
    if (entry.path && !entry.disabled) return { path: entry.path, replace: true };
  }
  if (to.name === 'settings') {
    openSettingsDialog();
    return from.matched.length ? false : { path: '/main', replace: true };
  }
  if (from.matched.length) settingsDialogOpen.value = false;
  const skipToHistory = shouldSkipHistory(to);
  const skipFromHistory = from.matched.length > 0 && shouldSkipHistory(from);

  if ((!skipToHistory && !skipFromHistory) || to.redirectedFrom) return true;

  return {
    path: to.path,
    query: to.query,
    hash: to.hash,
    replace: true,
  };
});

export default router;
