import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { renderToString } from '@vue/server-renderer';

const require = createRequire(import.meta.url);
const { parse, compileScript, compileTemplate } = require('vue/compiler-sfc');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const evaluate = (source, dependencies = {}) => {
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
  )(
    (id) => {
      assert.ok(id in dependencies, `Unexpected dependency ${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
  );
  return module.exports;
};
const descriptor = parse(read('src/renderer/views/details/SongDetail.vue')).descriptor;
test('成就卡片按自身内容高度顶部对齐，不因同排日期而拉伸', () => {
  const styles = descriptor.styles.map((style) => style.content).join('\n');
  const listStyle = styles.match(/\.song-achievement-list\s*\{([^}]+)\}/)?.[1];
  assert.ok(listStyle);
  assert.match(listStyle, /align-items:\s*start\s*;/);
});
const script = compileScript(descriptor, { id: 'song-availability' }).content;
const render = evaluate(
  compileTemplate({
    source: descriptor.template.content,
    filename: 'SongDetail.vue',
    id: 'song-availability',
  }).code,
  { vue },
).render;
const Button = vue.defineComponent({
  setup(_, { attrs, slots }) {
    return () => vue.h('button', attrs, slots.default?.());
  },
});
const errorDescriptor = parse(read('src/renderer/components/music/DetailPageError.vue')).descriptor;
const errorComponent = evaluate(
  compileScript(errorDescriptor, {
    id: 'song-availability-error',
    inlineTemplate: true,
  }).content,
  {
    vue,
    '@/components/ui/Button.vue': Button,
    '@iconify/vue': { Icon: { render: () => null } },
    '@/icons': {},
  },
).default;
const songUtils = evaluate(read('src/renderer/utils/song.ts'));
const artistLinks = evaluate(read('src/renderer/utils/artistLinks.ts'));
const cover = evaluate(read('src/renderer/utils/cover.ts'), {
  '@/plugins/coverFallback': {},
  './themedCover': {},
});
const shared = evaluate(read('src/renderer/utils/mappers/shared.ts'), {
  '../cover': cover,
  '../../../shared/object': evaluate(read('src/shared/object.ts')),
});
const extractors = evaluate(read('src/renderer/utils/extractors.ts'), {
  '../../shared/object': evaluate(read('src/shared/object.ts')),
});
const albumAudios = evaluate(read('src/renderer/utils/albumAudios.ts'), {
  '../../shared/object': evaluate(read('src/shared/object.ts')),
});
const metadataMapping = evaluate(read('src/renderer/utils/mappers/songMetadata.ts'), {
  './shared': shared,
});
const shareUtils = evaluate(read('src/renderer/utils/share.ts'), {
  '@/stores/user': {},
  '@/utils/mappers/shared': shared,
  '../../shared/share': evaluate(read('src/shared/share.ts')),
});
const hash = 'A'.repeat(32);
const songRecord = { base: { album_audio_id: 123, songname: '真实歌曲' }, hash };

function fixture(t, query = {}, id = '123', routeName = 'song-detail') {
  const scope = vue.effectScope();
  const unmounts = [];
  t.after(() => {
    unmounts.forEach((fn) => fn());
    scope.stop();
  });
  const route = { name: routeName, params: { id }, query: { type: 'music', hash, ...query } };
  const api = {
    getSongPrivilegeLite: async () => ({ status: 1, data: [{}] }),
    getSongMetadata: async () => ({ status: 1, data: [] }),
    getSongRanking: async () => ({ status: 1, data: { info: [] } }),
    getSongRankingFilter: async () => ({ status: 1, data: { list: [] } }),
  };
  const pushes = [];
  const commentCalls = [];
  const commentResult = () => ({ status: 1, data: { list: [], count: 0 } });
  const commentApi = {
    getMusicComments: async (...args) => {
      commentCalls.push(['legacy', ...args]);
      return commentResult();
    },
    getMusicMainComments: async (...args) => {
      commentCalls.push(['main', ...args]);
      return commentResult();
    },
    getMusicTopLikedComments: async (...args) => {
      commentCalls.push(['hot', ...args]);
      return commentResult();
    },
    getMusicNewestComments: async (...args) => {
      commentCalls.push(['new', ...args]);
      return commentResult();
    },
    getPlaylistComments: async () => commentResult(),
    getAlbumComments: async () => commentResult(),
    getMusicClassifyComments: async () => commentResult(),
    getMusicHotwordComments: async () => commentResult(),
    getFavoriteCount: async () => ({ status: 1, data: { list: [] } }),
    getCommentCount: async () => ({ status: 1, data: {} }),
  };
  const commentTab = vue.ref('all');
  const dependencies = {
    vue: { ...vue, onMounted() {}, onBeforeUnmount: (fn) => unmounts.push(fn) },
    '@vueuse/core': {
      useElementSize: () => ({ width: vue.ref(0), height: vue.ref(0) }),
    },
    'vue-router': {
      useRoute: () => route,
      useRouter: () => ({ push: (value) => pushes.push(value) }),
    },
    '@/api/comment': commentApi,
    '@/api/music': api,
    '@/utils/mappers': { mapCommentItem: (item) => item },
    '@/utils/mappers/shared': shared,
    '@/utils/mappers/songMetadata': metadataMapping,
    '@/utils/commentVipCache': { enrichCommentsWithYoungVip: async (items) => items },
    '@/utils/song': songUtils,
    '@/utils/artistLinks': artistLinks,
    '@/utils/playback': {},
    '@/utils/share': { isSongHashId: (id) => /^[a-f\d]{32}$/i.test(id) },
    '@/icons': {},
    '@/composables/usePageScroll': { useScrollContainer: () => vue.ref(null) },
    '@/composables/useTabDoubleClickTop': {
      useTabDoubleClickTop: () => ({ onTabPointerDown() {}, onTabDoubleClick() {} }),
    },
    '@/composables/useStickyTabsLayout': {
      useStickyTabsLayout: () => ({ tabsTop: vue.ref(0), tabsMinHeight: vue.ref(0) }),
    },
    '@/composables/useRouteTabs': {
      useRouteTabs: () => ({
        state: { tab: vue.ref('detail'), commentTab },
        select: async (patch) => {
          if (typeof patch.commentTab === 'string') commentTab.value = patch.commentTab;
        },
        isActive: vue.ref(true),
      }),
    },
    '@/stores/setting': { useSettingStore: () => ({}) },
    '@/stores/toast': { useToastStore: () => ({ loadFailed() {} }) },
    '@/stores/playlist': {
      usePlaylistStore: () => ({ playbackQueueList: [], getCreatedPlaylists: () => [] }),
      isTransientPlaybackQueue: () => false,
    },
    '@/stores/player': { usePlayerStore: () => ({}) },
    '@/stores/user': { useUserStore: () => ({}) },
  };
  for (const name of script.matchAll(/from ['"]([^'"]+\.vue)['"]/g)) dependencies[name[1]] = {};
  const component = evaluate(script, dependencies).default;
  const view = scope.run(() => component.setup({}, { expose() {} }));
  return {
    view,
    api,
    pushes,
    commentApi,
    commentCalls,
    commentTab,
    unmount: () => unmounts.forEach((fn) => fn()),
  };
}

async function renderView(view) {
  const wrapper = vue.defineComponent({
    setup(_, { slots }) {
      return () => vue.h('div', slots.default?.());
    },
  });
  const header = vue.defineComponent({
    props: ['title'],
    setup(props, { slots }) {
      return () =>
        vue.h('header', { 'data-song-header': '' }, [
          props.title,
          slots.details?.(),
          slots.actions?.(),
        ]);
    },
  });
  const actions = { render: () => vue.h('div', { 'data-song-actions': '' }, '播放 添加到 分享') };
  const app = vue.createSSRApp({ setup: () => ({ ...view }), render });
  const visit = (node) => {
    if (node.type === 1 && /^[A-Z]/.test(node.tag))
      app.component(
        node.tag,
        node.tag === 'DetailPageError'
          ? errorComponent
          : node.tag === 'SliverHeader'
            ? header
            : node.tag === 'ActionRow'
              ? actions
              : node.tag === 'Button'
                ? Button
                : wrapper,
      );
    node.children?.forEach(visit);
  };
  visit(descriptor.template.ast);
  return renderToString(app);
}

for (const data of [undefined, null, [], {}, [{}], [{ privilege: 8 }]]) {
  test(`empty song detail ${JSON.stringify(data)} shows retry without a fabricated song`, async (t) => {
    const f = fixture(t);
    f.api.getSongPrivilegeLite = async () => ({ status: 1, data });
    await f.view.fetchDetailData();
    assert.equal(f.view.detailLoading.value, false);
    assert.equal(f.view.detailSong.value, null);
    assert.equal(f.view.actionSong.value, null);
    const html = await renderView(f.view);
    assert.ok(html.includes('暂时无法加载歌曲'));
    assert.ok(html.includes('重新加载'));
    assert.ok(!html.includes('data-song-header'));
    assert.ok(!html.includes('data-song-actions'));
    assert.ok(!html.includes('未知歌曲'));
  });
}

test('retry recovers real base.songname metadata without requiring quality or ranking data', async (t) => {
  const f = fixture(t);
  await f.view.fetchDetailData();
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
  await f.view.fetchDetailData();
  assert.equal(f.view.detailSong.value.name, '真实歌曲');
  assert.equal(f.view.canUseSongActions.value, true);
  assert.equal(f.view.hasDetailContent.value, false);
  const html = await renderView(f.view);
  assert.ok(html.includes('data-song-header'));
  assert.ok(html.includes('data-song-actions'));
  assert.ok(!html.includes('暂时无法加载歌曲'));
});

for (const response of [
  { status: 1, data: [{}] },
  { status: 1, data: [{ privilege: 8 }] },
]) {
  test(`an empty refresh preserves loaded song metadata: ${JSON.stringify(response)}`, async (t) => {
    const f = fixture(t);
    f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
    await f.view.fetchDetailData();
    const previous = f.view.detailSong.value;
    f.api.getSongPrivilegeLite = async () => response;
    await f.view.fetchDetailData();
    assert.equal(f.view.detailSong.value, previous);
    const html = await renderView(f.view);
    assert.ok(html.includes('真实歌曲'));
    assert.ok(html.includes('data-song-actions'));
    assert.ok(html.includes('暂时无法加载部分歌曲详情'));
  });
}

test('known route metadata remains available when supplemental detail is empty', async (t) => {
  const f = fixture(t, { title: '已知歌曲', artist: '歌手' });
  await f.view.fetchDetailData();
  assert.equal(f.view.canUseSongActions.value, true);
  const html = await renderView(f.view);
  assert.ok(html.includes('已知歌曲'));
  assert.ok(html.includes('data-song-header'));
  assert.ok(html.includes('暂时无法加载部分歌曲详情'));
});

test('numeric-ID-only navigation does not render an empty header after empty rankings', async (t) => {
  const f = fixture(t, { hash: undefined });
  await f.view.fetchDetailData();
  const html = await renderView(f.view);
  assert.ok(html.includes('暂时无法加载歌曲'));
  assert.ok(!html.includes('data-song-header'));
});

test('initial loading hides the empty header until metadata is available', async (t) => {
  const f = fixture(t);
  assert.equal(f.view.detailLoading.value, true);
  const html = await renderView(f.view);
  assert.ok(!html.includes('data-song-header'));
  assert.ok(!html.includes('重新加载'));
});

test('a failed optional ranking request preserves a valid song and offers partial retry', async (t) => {
  const f = fixture(t);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
  f.api.getSongRanking = async () => {
    throw new Error('offline');
  };
  await f.view.fetchDetailData();
  const html = await renderView(f.view);
  assert.ok(html.includes('真实歌曲'));
  assert.ok(html.includes('data-song-actions'));
  assert.ok(html.includes('暂时无法加载部分歌曲详情'));
});

test('whitespace titles do not make a song available', async (t) => {
  const f = fixture(t, { title: '   ' });
  await f.view.fetchDetailData();
  assert.equal(f.view.actionSong.value, null);
  assert.ok((await renderView(f.view)).includes('暂时无法加载歌曲'));
});

test('a blank route title does not hide a real name returned by the detail API', async (t) => {
  const f = fixture(t, { title: '  ' });
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
  await f.view.fetchDetailData();
  assert.equal(f.view.hasSongContent.value, true);
  assert.ok((await renderView(f.view)).includes('真实歌曲'));
});

test('unmount prevents an old response from replacing the unavailable state', async (t) => {
  const f = fixture(t);
  let resolve;
  f.api.getSongPrivilegeLite = () =>
    new Promise((r) => {
      resolve = r;
    });
  const pending = f.view.fetchDetailData();
  f.unmount();
  const ranking = t.mock.method(f.api, 'getSongRanking');
  resolve({ status: 1, data: [songRecord] });
  await pending;
  assert.equal(f.view.detailSong.value, null);
  assert.equal(ranking.mock.callCount(), 0);
});

test('song-detail 与 song-comments 省略或传空 query.type 时默认按单曲 music 处理', async (t) => {
  for (const routeName of ['song-detail', 'song-comments']) {
    for (const override of [{ type: '' }, { type: undefined }]) {
      const f = fixture(t, override, '123', routeName);
      assert.equal(f.view.type, 'music');
      assert.equal(f.view.isMusicType.value, true);
      f.commentCalls.length = 0;
      await f.view.fetchComments(true);
      assert.ok(
        f.commentCalls.some(([kind]) => kind === 'main'),
        `${routeName} 默认 type 应拉取音乐评论列表而非专辑评论`,
      );
      assert.ok(!f.commentCalls.some(([kind]) => kind === 'album' || kind === 'playlist'));
    }
  }
});

test('album and playlist comment routes retain their existing header', async (t) => {
  for (const type of ['album', 'playlist']) {
    const f = fixture(t, { type, title: '评论资源' });
    assert.ok((await renderView(f.view)).includes('data-song-header'));
  }
});

test('song comments default to the main list and switch between hot and newest orders', async (t) => {
  const f = fixture(t);
  assert.ok(descriptor.template.content.includes("['全部评论', '热度', '时间']"));
  assert.ok(descriptor.template.content.includes("['分类评论', '热词评论']"));

  await f.view.fetchComments(true);
  const mainCall = f.commentCalls.find(([kind]) => kind === 'main');
  assert.ok(mainCall);
  assert.equal(mainCall[1], '123');
  assert.equal(mainCall[4].hash, hash);

  f.view.activeCommentOrderIndex.value = 1;
  await new Promise((resolve) => setImmediate(resolve));
  const hotCall = f.commentCalls.find(([kind]) => kind === 'hot');
  assert.ok(hotCall);
  assert.deepEqual(hotCall.slice(1, 4), ['123', hash, 1]);

  f.view.activeCommentOrderIndex.value = 2;
  await new Promise((resolve) => setImmediate(resolve));
  const newCall = f.commentCalls.find(([kind]) => kind === 'new');
  assert.ok(newCall);
  assert.deepEqual(newCall.slice(1, 4), ['123', hash, 1]);

  // 切回分类评论时顺序页签不再高亮，点回「全部评论」恢复默认顺序
  f.commentTab.value = 'classify';
  assert.equal(f.view.activeCommentOrderIndex.value, -1);
  f.view.activeCommentOrderIndex.value = 0;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.commentTab.value, 'all');
  assert.equal(f.view.activeCommentOrderIndex.value, 0);
});

test('完整歌曲信息仍显式请求扩展字段并展示歌曲节奏', async (t) => {
  const f = fixture(t, {
    title: '海阔天空',
    artist: 'BEYOND',
    album: '乐与怒',
    albumId: '973001',
    artistId: '7249',
    cover: 'https://example.com/cover.jpg',
  });
  f.api.getSongPrivilegeLite = async () => ({
    status: 1,
    data: [
      {
        base: { album_audio_id: 123, songname: '海阔天空' },
        authors: [{ base: { author_id: 7249, author_name: 'BEYOND' } }],
        hash,
      },
    ],
  });
  const calls = [];
  f.api.getSongMetadata = async (...args) => {
    calls.push(args);
    return {
      status: 1,
      data: [
        {
          __status: 1,
          base: { album_audio_id: 123 },
          extra: { bpm: 76, bpm_type: '2', bpm_desc: '中(BPM 76)' },
        },
      ],
    };
  };
  await f.view.fetchDetailData();
  assert.deepEqual(calls, [[['123'], 'album_info,base,authors.base,extra,ips_full']]);
  assert.equal(f.view.songTempo.value, '中(BPM 76)');
  assert.equal(f.view.hasDetailContent.value, true);
  const html = await renderView(f.view);
  assert.ok(html.includes('歌曲节奏'));
  assert.ok(html.includes('中(BPM 76)'));
  assert.ok(!html.includes('暂无更多歌曲详情'));
});

for (const [extra, expected] of [
  [{ bpm: '115', bpm_desc: ' ' }, '115 BPM'],
  [{ bpm: 0, bpm_type: '3' }, ''],
  [{ bpm: -76 }, ''],
  [{ bpm: 'invalid', bpm_desc: {} }, ''],
  [null, ''],
]) {
  test(`节奏缺失时不猜测快慢：${JSON.stringify(extra)}`, async (t) => {
    const f = fixture(t);
    f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
    f.api.getSongMetadata = async () => ({
      status: 1,
      data: [{ base: { album_audio_id: 123 }, extra }],
    });
    await f.view.fetchDetailData();
    assert.equal(f.view.songTempo.value, expected);
    const html = await renderView(f.view);
    assert.equal(html.includes('歌曲节奏'), !!expected);
    assert.ok(!html.includes('[object Object]'));
  });
}

test('扩展信息失败或返回其他版本时保留已经展示的节奏', async (t) => {
  const f = fixture(t);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
  f.api.getSongMetadata = async () => ({
    status: 1,
    data: [{ base: { album_audio_id: 123 }, extra: { bpm_desc: '快(BPM 115)' } }],
  });
  await f.view.fetchDetailData();
  for (const response of [
    { status: 0, error_code: 20010 },
    { status: 1, data: [] },
    {
      status: 1,
      data: [{ __status: 0, base: { album_audio_id: 123 }, extra: { bpm_desc: '无效' } }],
    },
    { status: 1, data: [{ base: { album_audio_id: 456 }, extra: { bpm_desc: '其他版本' } }] },
  ]) {
    f.api.getSongMetadata = async () => response;
    await f.view.fetchDetailData();
    assert.equal(f.view.songTempo.value, '快(BPM 115)');
  }
  f.api.getSongMetadata = async () => {
    throw new Error('offline');
  };
  await f.view.fetchDetailData();
  assert.equal(f.view.songTempo.value, '快(BPM 115)');
  assert.equal(f.view.detailFailed.value, true);
  assert.equal(f.view.canUseSongActions.value, true);
});

// ips_full 名称及日期取自 2026-12-19 实测响应，覆盖有日期及占位日期条目。
const achievementRecords = [
  { publish_date: '2013-05-17', name: '《中国合伙人》电影插曲' },
  { publish_date: '0001-01-01', name: '《百听不厌》' },
  { publish_date: '0000-00-00', name: '《第16届十大中文金曲》奖项十大中文金曲' },
  { publish_date: '0000-00-00', name: '《TOP500上榜999+次》' },
];

test('成就日期仅在悬停提示中显示，隐藏占位日期并忽略无效条目', async (t) => {
  const f = fixture(t);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
  f.api.getSongMetadata = async () => ({
    status: 1,
    data: [
      {
        base: { album_audio_id: 123 },
        ips_full: [
          ...achievementRecords,
          achievementRecords[0],
          null,
          {},
          '无效',
          { name: {} },
          { name: ' ' },
        ],
      },
    ],
  });
  await f.view.fetchDetailData();
  assert.equal(f.view.songAchievements.value.length, 4);
  assert.equal(f.view.hasDetailContent.value, true);
  const html = await renderView(f.view);
  assert.ok(html.includes('歌曲成就'));
  for (const item of achievementRecords) assert.ok(html.includes(item.name));
  assert.ok(html.includes('title="2013-05-17"'));
  assert.ok(!html.includes('<time'));
  assert.ok(!html.replace(/title="[^"]*"/g, '').includes('2013-05-17'));
  const cards = [...html.matchAll(/<div class="song-achievement-item"([^>]*)>/g)];
  assert.equal(cards.length, 4);
  assert.match(cards[0][1], /title="2013-05-17"/);
  for (const card of cards.slice(1)) assert.ok(!card[1].includes('title='));
  assert.ok(!html.includes('0001-01-01'));
  assert.ok(!html.includes('0000-00-00'));
  assert.ok(!html.includes('[object Object]'));
  assert.ok(!html.includes('展开全部'));
  assert.ok(!html.includes('暂无更多歌曲详情'));
});

test('大量成就默认展示八项，支持展开全部和收起', async (t) => {
  const f = fixture(t);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
  f.api.getSongMetadata = async () => ({
    status: 1,
    data: [
      {
        base: { album_audio_id: 123 },
        ips_full: Array.from({ length: 20 }, (_, index) => ({ name: `成就第${index + 1}项` })),
      },
    ],
  });
  await f.view.fetchDetailData();
  assert.equal(f.view.visibleSongAchievements.value.length, 8);
  let html = await renderView(f.view);
  assert.ok(html.includes('展开全部 20 项成就'));
  assert.ok(!html.includes('成就第9项'));
  f.view.achievementsExpanded.value = true;
  assert.equal(f.view.visibleSongAchievements.value.length, 20);
  html = await renderView(f.view);
  assert.ok(html.includes('成就第20项'));
  assert.ok(html.includes('收起成就'));
  f.view.achievementsExpanded.value = false;
  assert.equal(f.view.visibleSongAchievements.value.length, 8);
});

for (const ips of [undefined, null, [], {}, [null, {}, { name: ' ' }]]) {
  test(`空或无效成就不展示区块：${JSON.stringify(ips)}`, async (t) => {
    const f = fixture(t);
    f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
    f.api.getSongMetadata = async () => ({
      status: 1,
      data: [{ base: { album_audio_id: 123 }, ips_full: ips }],
    });
    await f.view.fetchDetailData();
    assert.deepEqual(f.view.songAchievements.value, []);
    const html = await renderView(f.view);
    assert.ok(!html.includes('歌曲成就'));
    assert.equal(f.view.detailFailed.value, false);
  });
}

test('成就请求失败或错误版本不会清空已有内容，有效空列表可以清空', async (t) => {
  const f = fixture(t);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
  f.api.getSongMetadata = async () => ({
    status: 1,
    data: [{ base: { album_audio_id: 123 }, ips_full: achievementRecords }],
  });
  await f.view.fetchDetailData();
  const previous = f.view.songAchievements.value;
  for (const response of [
    { status: 0, error_code: 20010 },
    { status: 1, data: [] },
    { status: 1, data: [{ base: { album_audio_id: 456 }, ips_full: [] }] },
    { status: 1, data: [{ __status: 0, base: { album_audio_id: 123 }, ips_full: [] }] },
  ]) {
    f.api.getSongMetadata = async () => response;
    await f.view.fetchDetailData();
    assert.equal(f.view.songAchievements.value, previous);
  }
  f.api.getSongMetadata = async () => {
    throw new Error('offline');
  };
  await f.view.fetchDetailData();
  assert.equal(f.view.songAchievements.value, previous);
  assert.equal(f.view.detailFailed.value, true);
  f.api.getSongMetadata = async () => ({
    status: 1,
    data: [{ base: { album_audio_id: 123 }, ips_full: [] }],
  });
  await f.view.fetchDetailData();
  assert.deepEqual(f.view.songAchievements.value, []);
});

test('卸载后到达的成就响应不能回写页面', async (t) => {
  const f = fixture(t);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [songRecord] });
  let resolve;
  f.api.getSongMetadata = () =>
    new Promise((done) => {
      resolve = done;
    });
  const pending = f.view.fetchDetailData();
  while (!resolve) await Promise.resolve();
  f.unmount();
  resolve({ status: 1, data: [{ base: { album_audio_id: 123 }, ips_full: achievementRecords }] });
  await pending;
  assert.deepEqual(f.view.songAchievements.value, []);
});

// Selected fields from live /privilege/lite and /krm/audio responses, 2026-10-12.
const sharedSongRecord = {
  album_id: '0',
  album_audio_id: 573072668,
  hash: '550E95D9C5F2D96B9E12B837CD331ECD',
  name: '王新阳 - 每个人都有精神寄托',
  singername: '王新阳',
  albumname: '也许太久没有看过桃花',
  info: {
    duration: 361639,
    image: 'http://imge.kugou.com/stdmusic/{size}/20231124/20231124171001758251.jpg',
  },
};
const sharedSongMetadata = {
  __status: 1,
  base: { album_audio_id: 573072668, album_id: 80678641 },
  album_info: { album_id: 80678641, album_name: '也许太久没有看过桃花' },
  authors: [{ base: { author_id: 10002646, author_name: '王新阳' } }],
};

test('a hash-only share resolves real artist and album links through album_audio_id', async (t) => {
  const f = fixture(
    t,
    { hash: sharedSongRecord.hash, artistId: '0', albumId: '0', cover: '' },
    sharedSongRecord.hash,
  );
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [sharedSongRecord] });
  const requests = [];
  f.api.getSongMetadata = async (ids) => {
    requests.push(ids);
    return { status: 1, data: [sharedSongMetadata] };
  };
  await f.view.fetchDetailData();
  assert.deepEqual(requests, [['573072668']]);
  assert.equal(f.view.songArtistId.value, 10002646);
  assert.equal(f.view.songAlbumId.value, '80678641');
  assert.deepEqual(
    f.view.songArtistLinks.value.map(({ id, name }) => ({ id, name })),
    [{ id: '10002646', name: '王新阳' }],
  );
  assert.equal(f.view.canOpenAlbum.value, true);
  assert.equal(f.view.actionSong.value.albumAudioId, '573072668');
  assert.equal(f.view.actionSong.value.duration, 361);
  assert.ok(f.view.resourceCover.value.includes('/400/'));
  f.view.openArtistDetail('10002646');
  f.view.openAlbumDetail();
  assert.deepEqual(f.pushes, [
    { name: 'artist-detail', params: { id: '10002646' } },
    { name: 'album-detail', params: { id: '80678641' } },
  ]);
});

test('metadata supplies all authors even when privilege only has a combined singer name', async (t) => {
  const f = fixture(t, { hash: sharedSongRecord.hash }, sharedSongRecord.hash);
  f.api.getSongPrivilegeLite = async () => ({
    status: 1,
    data: [{ ...sharedSongRecord, singername: '歌手甲、歌手乙' }],
  });
  f.api.getSongMetadata = async () => ({
    status: 1,
    data: [
      {
        ...sharedSongMetadata,
        authors: [
          { base: { author_id: 111, author_name: '歌手甲' } },
          { base: { author_id: 222, author_name: '歌手乙' } },
        ],
      },
    ],
  });
  await f.view.fetchDetailData();
  assert.deepEqual(
    f.view.detailSong.value.artists.map(({ id, name }) => ({ id, name })),
    [
      { id: '111', name: '歌手甲' },
      { id: '222', name: '歌手乙' },
    ],
  );
  assert.equal(f.view.songArtistId.value, 111);
});

test('a missing metadata response preserves names, playback identity and known artists', async (t) => {
  const f = fixture(t, { hash: sharedSongRecord.hash }, sharedSongRecord.hash);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [sharedSongRecord] });
  f.api.getSongMetadata = async () => {
    throw new Error('offline');
  };
  await f.view.fetchDetailData();
  assert.equal(f.view.canUseSongActions.value, true);
  assert.equal(f.view.detailSong.value.hash, sharedSongRecord.hash);
  assert.equal(f.view.detailSong.value.mixSongId, '573072668');
  assert.equal(f.view.detailSong.value.artists[0].name, '王新阳');
  assert.equal(
    f.view.songArtistLinks.value.every((artist) => !artist.id),
    true,
  );
  assert.equal(f.view.canOpenAlbum.value, false);
});

test('ordinary audio_id is never used to join song metadata', async (t) => {
  const f = fixture(t);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [{ name: '歌曲', audio_id: 987 }] });
  const metadata = t.mock.method(f.api, 'getSongMetadata');
  await f.view.fetchDetailData();
  assert.equal(metadata.mock.callCount(), 0);
  assert.equal(f.view.songDataId.value, '');
});

test('数据标签页使用专辑歌曲身份与真实评论统计', async (t) => {
  const f = fixture(t, { hash: sharedSongRecord.hash }, sharedSongRecord.hash);
  assert.equal(f.view.songDataId.value, '');
  assert.equal(f.view.songDataCommentCount.value, null);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [sharedSongRecord] });
  await f.view.fetchDetailData();
  assert.equal(f.view.songDataId.value, '573072668');
  f.view.commentCountData.value = { status: 1, data: { [sharedSongRecord.hash]: 61488 } };
  assert.equal(f.view.songDataCommentCount.value, 61488);
  f.view.mainTab.value = 'data';
  const html = await renderView(f.view);
  assert.ok(html.includes('数据'));
  assert.ok(html.includes('value="data"'));
});

test('unmount rejects a late metadata completion', async (t) => {
  const f = fixture(t, { hash: sharedSongRecord.hash }, sharedSongRecord.hash);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [sharedSongRecord] });
  let resolve;
  f.api.getSongMetadata = () =>
    new Promise((done) => {
      resolve = done;
    });
  const pending = f.view.fetchDetailData();
  while (!resolve) await Promise.resolve();
  const original = f.view.detailSong.value;
  f.unmount();
  resolve({ status: 1, data: [sharedSongMetadata] });
  await pending;
  assert.equal(f.view.detailSong.value, original);
  assert.equal(
    f.view.songArtistLinks.value.every((artist) => !artist.id),
    true,
  );
  assert.equal(f.view.canOpenAlbum.value, false);
});

test('new song shares preserve album context and discard zero IDs', () => {
  const song = {
    hash,
    name: '歌曲',
    albumId: 80678641,
    albumAudioId: 573072668,
    mixSongId: 573072668,
  };
  const target = shareUtils.createSongShareTarget(song);
  assert.deepEqual(target.query, { albumId: '80678641', albumAudioId: '573072668' });
  const route = shareUtils.buildShareResolveRoute(target);
  assert.deepEqual(shareUtils.readShareDetailQuery(route.query), target.query);
  assert.equal(
    shareUtils.createSongShareTarget({ ...song, albumId: '0', albumAudioId: 0, mixSongId: 0 })
      .query,
    undefined,
  );
});

test('share resolution carries album_audio_id but never treats album_id zero as a real album', async (t) => {
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const descriptor = parse(read('src/renderer/views/ShareResolve.vue')).descriptor;
  const source = compileScript(descriptor, { id: 'shared-song-metadata' }).content;
  const replacements = [];
  const component = evaluate(source, {
    vue: { ...vue, onMounted() {}, onBeforeUnmount() {} },
    'vue-router': {
      useRoute: () => ({ query: { type: 'song', id: sharedSongRecord.hash } }),
      useRouter: () => ({ replace: (route) => replacements.push(route) }),
    },
    '@/api/album': {},
    '@/utils/albumAudios': albumAudios,
    '@/api/artist': {},
    '@/api/listenTogether': {},
    '@/api/playlist': {},
    '@/api/music': { getSongPrivilegeLite: async () => ({ status: 1, data: [sharedSongRecord] }) },
    '@/components/ui/Button.vue': {},
    '@/icons': {},
    '@/utils/extractors': extractors,
    '@/utils/mappers': {},
    '@/utils/mappers/shared': shared,
    '@/utils/share': shareUtils,
    '@/utils/listenTogether': {},
    '@/utils/logger': {},
    '../../shared/share': evaluate(read('src/shared/share.ts')),
    '../../shared/object': evaluate(read('src/shared/object.ts')),
  }).default;
  const view = scope.run(() => component.setup({}, { expose() {} }));
  assert.equal(await view.resolveSong(sharedSongRecord.hash), true);
  assert.equal(replacements[0].query.albumAudioId, '573072668');
  assert.equal(replacements[0].query.albumId, '');
  assert.equal(replacements[0].query.artistId, '');
  const f = fixture(t, replacements[0].query, replacements[0].params.id);
  f.api.getSongPrivilegeLite = async () => ({ status: 1, data: [sharedSongRecord] });
  f.api.getSongMetadata = async () => ({ status: 1, data: [sharedSongMetadata] });
  await f.view.fetchDetailData();
  assert.equal(f.view.songArtistId.value, 10002646);
  assert.equal(f.view.songAlbumId.value, '80678641');
  assert.equal(f.view.songTitle.value, '每个人都有精神寄托');
});

test('a removed song share enriches identity from lyrics and album songs', async (t) => {
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const removedHash = '7898F6BEEB0C7FF6EA33B9F96C0977D3';
  const removedRecord = {
    hash: removedHash,
    _errno: 6,
    _msg: 'Allow: the audio is not found.',
    album_id: '528463',
    album_audio_id: 0,
    id: 0,
    name: '',
    singername: '',
    relate_goods: [],
  };
  const albumSong = {
    base: {
      audio_name: '平淡日子里的刺',
      author_name: '宋冬野',
      album_audio_id: 27602112,
      album_id: 528463,
    },
    audio_info: { duration: 228257 },
    album_info: {
      album_name: '我想和你好好的 电影原声带',
      cover: 'http://imge.kugou.com/stdmusic/{size}/cover.jpg',
    },
    authors: [{ author_id: 85317, author_name: '宋冬野' }],
  };
  const replacements = [];
  const lyricCalls = [];
  const albumCalls = [];
  const descriptor = parse(read('src/renderer/views/ShareResolve.vue')).descriptor;
  const source = compileScript(descriptor, { id: 'share-removed-song' }).content;
  const component = evaluate(source, {
    vue: { ...vue, onMounted() {}, onBeforeUnmount() {} },
    'vue-router': {
      useRoute: () => ({
        query: { type: 'song', id: removedHash, 'q.albumId': '528463' },
      }),
      useRouter: () => ({ replace: (route) => replacements.push(route) }),
    },
    '@/api/album': {
      getAlbumAudios: async () => ({ status: 0 }),
      getAlbumSongs: async (id) => {
        albumCalls.push(id);
        return { status: 1, data: { total: 1, songs: [albumSong] } };
      },
    },
    '@/utils/albumAudios': albumAudios,
    '@/api/artist': {},
    '@/api/listenTogether': {},
    '@/api/playlist': {},
    '@/api/music': {
      getSongPrivilegeLite: async () => ({ status: 1, data: [removedRecord] }),
      searchLyric: async (query) => {
        lyricCalls.push(query);
        return {
          status: 200,
          candidates: [{ song: '平淡日子里的刺', singer: '宋冬野', duration: 226000 }],
        };
      },
    },
    '@/components/ui/Button.vue': {},
    '@/icons': {},
    '@/utils/extractors': extractors,
    '@/utils/mappers': {},
    '@/utils/mappers/shared': shared,
    '@/utils/share': shareUtils,
    '@/utils/listenTogether': {},
    '@/utils/logger': {},
    '../../shared/share': evaluate(read('src/shared/share.ts')),
    '../../shared/object': evaluate(read('src/shared/object.ts')),
  }).default;
  const view = scope.run(() => component.setup({}, { expose() {} }));
  // 空 candidates 必须让位给 info 后备数组，否则 enrich 会在该响应形态下静默失效。
  assert.equal(
    view.readLyricCandidate({ data: { candidates: [], info: [{ song: '后备候选' }] } })?.song,
    '后备候选',
  );
  assert.equal(await view.resolveSong(removedHash), true);
  assert.deepEqual(lyricCalls, [{ hash: removedHash, man: 'yes' }]);
  assert.deepEqual(albumCalls, ['528463']);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].name, 'song-detail');
  assert.equal(replacements[0].query.albumAudioId, '27602112');
  assert.equal(replacements[0].query.mixSongId, '27602112');
  assert.equal(replacements[0].query.title, '平淡日子里的刺');
  assert.equal(replacements[0].query.artist, '宋冬野');
  assert.equal(replacements[0].query.album, '我想和你好好的 电影原声带');
  assert.equal(replacements[0].query.albumId, '528463');
});

test('query.type 白名单校验：非法值、空值回退 music，合法 playlist/album 保留', async (t) => {
  for (const invalid of ['foo', 'Music', '', ' music', 'album;drop']) {
    const f = fixture(t, { type: invalid });
    assert.equal(f.view.type, 'music', `非法 type=${JSON.stringify(invalid)} 应回退 music`);
    assert.equal(f.view.isMusicType.value, true);
    await f.view.fetchComments(true);
  }
  const missing = fixture(t, { type: undefined });
  assert.equal(missing.view.type, 'music');
  const nullType = fixture(t, { type: null });
  assert.equal(nullType.view.type, 'music');
  const arrayInvalid = fixture(t, { type: ['foo'] });
  assert.equal(arrayInvalid.view.type, 'music');

  for (const valid of ['music', 'playlist', 'album']) {
    const f = fixture(t, { type: valid });
    assert.equal(f.view.type, valid);
    assert.equal(f.view.isMusicType.value, valid === 'music');
  }
});
