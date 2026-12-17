import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';

const read = (path) => readFileSync(`src/renderer/${path}`, 'utf8');

const passthrough = vue.defineComponent({
  setup(_, { slots }) {
    return () => vue.h('div', slots.default?.());
  },
});

// esbuild 的 __toESM 互操作要求模块带 __esModule，默认导入才能落到 stub 组件本身
const v = (component) => ({ __esModule: true, default: component });

const compile = (path, deps) => {
  const descriptor = parse(read(path)).descriptor;
  const source = compileScript(descriptor, { id: path, inlineTemplate: true }).content;
  const code = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  const table = { vue, ...deps };
  const iconsProxy = new Proxy({ __esModule: true }, { get: () => ({}) });
  const resolve = (key) => {
    if (key in table) return table[key];
    if (key === '@/icons') return iconsProxy;
    if (key === '@iconify/vue') return { __esModule: true, Icon: passthrough };
    if (typeof key === 'string' && key.endsWith('.vue')) return v(passthrough);
    return {};
  };
  const requireProxy = new Proxy((id) => resolve(id), {
    has: () => true,
    get(target, key) {
      return resolve(key);
    },
  });
  new Function('require', 'module', 'exports', code)(requireProxy, mod, mod.exports);
  return mod.exports.default;
};

// 求值 .ts 源码模块（共享 composable 等），依赖按与 compile 相同的规则解析。
const evaluateTs = (path, deps) => {
  const code = transformSync(read(path), { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  const table = { vue, ...deps };
  new Function('require', 'module', 'exports', code)((key) => table[key] ?? {}, mod, mod.exports);
  return mod.exports;
};

test('Home renders the recommendation header and configured card panels', async () => {
  const settings = vue.reactive({
    recommendationCardOrder: [],
    recommendationCardDefaultsVersion: 1,
    userAgreementAccepted: true,
    resolveRecommendationCardOrder() {},
    acceptUserAgreement() {},
  });
  const user = vue.reactive({ isLoggedIn: false, info: null, fetchUserInfoOnce() {} });
  let entered = 0;
  const comp = compile('views/Home.vue', {
    'vue-router': { useRouter: () => ({ push() {} }) },
    '@/stores/user': { useUserStore: () => user },
    '@/stores/setting': { useSettingStore: () => settings },
    '@/stores/discoveryCards': {
      useDiscoveryCardsStore: () => ({
        enterHome() {
          entered += 1;
        },
      }),
    },
    '@/utils/discoveryCards': {
      normalizeDiscoveryCardKeys: (keys) =>
        keys && keys.length ? keys : ['fm', 'daily', '3001', 'style', 'new'],
    },
    '@/components/ui/PageScrollContainer.vue': v(passthrough),
    '@/components/app/UserAgreementDialog.vue': v(passthrough),
    '@/components/discovery/RecommendationPanel.vue': v(
      vue.defineComponent({
        props: ['cardKey'],
        setup: (props) => () => vue.h('section', { 'data-panel': props.cardKey }),
      }),
    ),
    '@/components/discovery/PersonalFmRecommendation.vue': v(
      vue.defineComponent({
        setup: () => () => vue.h('section', { 'data-panel': 'fm' }),
      }),
    ),
    '@/components/discovery/RecommendationConfigDialog.vue': v(passthrough),
  });
  const html = await renderToString(vue.createSSRApp(comp));
  assert.equal(entered, 1);
  assert.match(html, />歌曲推荐<\/h1>/);
  assert.match(html, /发现下一首心动好歌/);
  assert.match(html, /aria-label="管理推荐"/);
  for (const key of ['fm', 'daily', '3001', 'style', 'new']) {
    assert.match(html, new RegExp(`data-panel="${key}"`));
  }
});

test('Explore renders three playlist collection sections with switchers', async () => {
  const comp = compile('views/Explore.vue', {
    'vue-router': { useRouter: () => ({ push() {} }) },
    '@/api/playlist': {
      getPlaylistByCategory: async () => [],
      getTopIP: async () => [],
    },
    '@/api/music': { getAlbumTop: async () => ({}) },
    '@/utils/extractors': { extractList: () => [], extractAlbumGroups: () => ({}) },
    '@/utils/mappers': { mapPlaylistMeta: (value) => value, mapAlbumMeta: (value) => value },
    '../../shared/object': { isRecord: (value) => typeof value === 'object' && value !== null },
    '@/components/ui/PageScrollContainer.vue': v(passthrough),
    '@/components/ui/Select.vue': v(
      vue.defineComponent({
        props: ['modelValue', 'options'],
        setup: (props) => () =>
          vue.h('span', {
            'data-select': String(props.modelValue),
            'data-options': (props.options ?? []).map((option) => option.label).join('/'),
          }),
      }),
    ),
    '@/components/discovery/PlaylistCollectionSection.vue': v(
      vue.defineComponent({
        props: ['heading', 'stateKey', 'items', 'loading', 'errorMessage'],
        setup:
          (props, { slots }) =>
          () =>
            vue.h('section', { 'data-section': props.heading }, [
              vue.h('span', props.heading),
              slots.actions?.(),
            ]),
      }),
    ),
  });
  const html = await renderToString(vue.createSSRApp(comp));
  assert.match(html, />推荐歌单<\/h1>/);
  assert.match(html, /为每一种心情，找到合拍的歌单/);
  assert.match(html, /分类歌单/);
  for (const heading of ['推荐歌单', '编辑精选', '新碟上架']) {
    assert.match(html, new RegExp(`data-section="${heading}"`));
  }
  assert.match(html, /data-select="0"/);
  assert.match(html, /data-select="all"/);
  assert.match(html, /data-options="推荐\/Hi-Res"/);
  assert.match(html, /data-options="全部\/华语\/欧美\/日本\/韩国"/);
});

test('RecommendationPanel renders title, count badge, songs and more action', async () => {
  const songs = [
    { id: '1', name: '第一首歌', title: '第一首歌', artist: '歌手甲', coverUrl: '', duration: 180 },
    { id: '2', name: '第二首歌', title: '第二首歌', artist: '歌手乙', coverUrl: '', duration: 180 },
  ];
  const record = vue.reactive({
    key: '3001',
    status: 2,
    error: '',
    providerTitle: '私人专属好歌',
    subtitle: '歌手：歌手甲 / 歌手乙',
    songs,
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
  });
  const comp = compile('components/discovery/RecommendationPanel.vue', {
    'vue-router': { useRouter: () => ({ push() {} }) },
    '@vueuse/core': { useElementSize: () => ({ width: vue.ref(720), height: vue.ref(400) }) },
    '@/stores/discoveryCards': {
      CARD_ERROR: 3,
      CARD_IDLE: 0,
      CARD_LOADING: 1,
      CARD_READY: 2,
      useDiscoveryCardsStore: () => ({
        cards: { 3001: record },
        ensureCard() {},
        card: () => record,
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
    '@/components/ui/Dialog.vue': v(passthrough),
    '@/components/ui/Skeleton.vue': v(passthrough),
    './RecommendationSongRow.vue': v(
      vue.defineComponent({
        props: ['song', 'openOnClick', 'customPlayback'],
        setup: (props) => () => vue.h('div', { 'data-song-row': props.song.id }, props.song.name),
      }),
    ),
  });
  const html = await renderToString(vue.createSSRApp(comp, { cardKey: '3001' }));
  assert.match(html, /私人专属好歌/);
  assert.match(html, />2<\/span>/);
  assert.match(html, /data-song-row="1"/);
  assert.match(html, /data-song-row="2"/);
  assert.match(html, /aria-label="更多"/);
  assert.match(html, /aria-label="播放"/);
});

test('PersonalFmRecommendation reuses the FM hero when signed in and shows sign-in CTA otherwise', async () => {
  const trace = () => ({ currentSourceQueueId: null, currentTrackId: null });
  const makeStores = (signedIn) => {
    const track = {
      id: 'fm-1',
      title: '第一首 FM',
      name: '第一首 FM',
      artist: '歌手甲',
      coverUrl: '',
      duration: 180,
    };
    const playlist = vue.reactive({
      playbackQueues: [],
      personalFmBuffer: [],
      personalFmMode: 'normal',
      personalFmSongPoolId: 0,
      activeQueueId: null,
      getPersonalFmPreviewTrack: () => track,
      isPersonalFmSessionResetPending: () => false,
      resetPersonalFmPreview: async () => track,
      startPersonalFm: async () => true,
      getQueueById: () => null,
      activatePersonalFmTrack: () => [],
    });
    const player = vue.reactive({
      playbackRequestSeq: 0,
      currentSourceQueueId: null,
      currentTrackId: null,
      isPlaying: false,
      lastError: null,
      ...trace(),
    });
    const user = vue.reactive({ isLoggedIn: signedIn, info: { userid: 1 } });
    return { playlist, player, user };
  };
  const compileCard = (signedIn) => {
    const { playlist, player, user } = makeStores(signedIn);
    const stores = {
      'vue-router': { useRouter: () => ({ push() {} }) },
      '@/utils/watchUserSession': { watchUserSession: () => {} },
      '@/utils/userSession': { captureUserSession: () => () => true },
      '@/stores/playlist': {
        PERSONAL_FM_QUEUE_ID: 'queue:personal-fm',
        getPersonalFmModePresentation: (mode) => ({
          mode,
          title: '红心 Radio',
          subtitle: '猜你喜欢',
          label: '红心 Radio',
        }),
        getPersonalFmSongPoolPresentation: () => ({ songPoolId: 0, label: '根据口味' }),
        resolveSongQueueKey: (song) => `id:${song.id}`,
        usePlaylistStore: () => playlist,
      },
      '@/stores/player': { usePlayerStore: () => player },
      '@/stores/setting': { useSettingStore: () => ({ sidebarCollapsed: false }) },
      '@/stores/user': { useUserStore: () => user },
    };
    return compile('components/discovery/PersonalFmRecommendation.vue', {
      ...stores,
      // 卡片的 FM 主视觉逻辑在共享 composable 里，用同一组 store 桩求值真实模块。
      '@/composables/usePersonalFmHero': evaluateTs('composables/usePersonalFmHero.ts', stores),
      '@/components/ui/Button.vue': v(
        vue.defineComponent({
          setup:
            (_, { slots }) =>
            () =>
              vue.h('button', slots.default?.()),
        }),
      ),
      '@/components/ui/CustomTabBar.vue': v(passthrough),
      '@/components/ui/Cover.vue': v(passthrough),
      '@/components/ui/Skeleton.vue': v(passthrough),
    });
  };

  const signedOut = await renderToString(vue.createSSRApp(compileCard(false)));
  assert.match(signedOut, /登录后，开启你的私人 FM/);
  assert.match(signedOut, /前往私人 FM/);
  assert.doesNotMatch(signedOut, /radio-hero/);

  const signedIn = await renderToString(vue.createSSRApp(compileCard(true)));
  assert.match(signedIn, /私人 FM/);
  assert.match(signedIn, /红心 Radio/);
  assert.match(signedIn, /第一首 FM · 歌手甲/);
  assert.match(signedIn, /radio-hero/);
  assert.match(signedIn, /radio-disc-row/);
  assert.match(signedIn, /aria-label="播放 第一首 FM"/);
});
