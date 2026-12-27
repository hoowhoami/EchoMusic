import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const require = createRequire(import.meta.url);
const { parse, compileScript } = require('vue/compiler-sfc');
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const flush = async () => {
  await vue.nextTick();
  await new Promise((resolve) => setImmediate(resolve));
};

const renderer = vue.createRenderer({
  createElement: (tag) => ({ tag, props: {}, children: [] }),
  createText: (text) => ({ text }),
  createComment: (text) => ({ text }),
  setText(node, text) {
    node.text = text;
  },
  setElementText(el, text) {
    el.text = text;
    el.children = [];
  },
  patchProp(el, key, _prev, next) {
    el.props[key] = next;
  },
  insert(node, parent) {
    if (node.parent) {
      node.parent.children = node.parent.children.filter((child) => child !== node);
    }
    node.parent = parent;
    parent.children.push(node);
  },
  remove(node) {
    if (node.parent) {
      node.parent.children = node.parent.children.filter((child) => child !== node);
      node.parent = null;
    }
  },
  parentNode: (node) => node.parent,
  nextSibling: (node) => {
    const siblings = node.parent?.children ?? [];
    return siblings[siblings.indexOf(node) + 1] ?? null;
  },
});

const ContextMenuPanelStub = vue.defineComponent({
  props: { open: { type: Boolean, default: false } },
  emits: ['close'],
  setup(props, { slots }) {
    return () =>
      props.open ? vue.h('div', { class: 'song-context-menu' }, slots.default?.()) : null;
  },
});

const collectNodes = (node, result = []) => {
  if (!node) return result;
  if (node.tag) result.push(node);
  for (const child of node.children ?? []) collectNodes(child, result);
  return result;
};

const nodeText = (node) =>
  [
    node.text ?? '',
    ...(node.children ?? []).map((child) => (child.tag ? nodeText(child) : (child.text ?? ''))),
  ].join('');

const song = (overrides = {}) => ({
  id: '101',
  title: '歌名甲',
  name: '歌名甲',
  artist: '歌手甲',
  artists: [{ id: 55, name: '歌手甲' }],
  album: '专辑A',
  albumId: '66',
  coverUrl: 'https://cover.example/1.jpg',
  hash: 'A'.repeat(32),
  mixSongId: '9001',
  duration: 180,
  ...overrides,
});

function mountMenu(t, options = {}) {
  const state = {
    pushes: [],
    garbageCalls: [],
    dislikeCurrentCalls: 0,
    blacklistAdds: [],
    ensureCalls: 0,
    notices: [],
  };
  const userStore = vue.reactive({
    isLoggedIn: options.isLoggedIn ?? true,
    info: { userid: 7, token: 'token-one' },
    accountRevision: 0,
  });
  const queue = vue.reactive({
    id: 'queue:personal-fm',
    currentTrackId: '101',
    songs: [
      song(),
      song({ id: '102', hash: 'b'.repeat(32), name: '歌名乙', title: '歌名乙', mixSongId: '9002' }),
    ],
    songCount: 2,
  });
  const playlistStore = vue.reactive({
    personalFmBuffer: [
      song({ id: '102', hash: 'b'.repeat(32), name: '歌名乙', title: '歌名乙', mixSongId: '9002' }),
      song({ id: '103', hash: 'c'.repeat(32), name: '歌名丙', title: '歌名丙', mixSongId: '9003' }),
    ],
    getQueueById: (id) => (id === 'queue:personal-fm' ? queue : undefined),
  });
  const blacklistStore = {
    song: { error: '', entries: [] },
    status: options.status ?? (() => 'absent'),
    ensureFullyLoaded: async () => {
      state.ensureCalls += 1;
      return options.ensureResult ?? true;
    },
    addSong: async (target) => {
      state.blacklistAdds.push(target);
      return options.addResult ?? true;
    },
  };
  const toastStore = {
    actionCompleted: (message) => state.notices.push(['completed', message]),
    info: (message) => state.notices.push(['info', message]),
    warning: (message) => state.notices.push(['warning', message]),
    loginRequired: (action) => state.notices.push(['loginRequired', action]),
    unavailable: (target) => state.notices.push(['unavailable', target]),
  };

  const deps = {
    vue,
    'vue-router': {
      useRouter: () => ({
        push: (target) => {
          state.pushes.push(target);
          return Promise.resolve();
        },
      }),
    },
    '@/components/music/ContextMenuPanel.vue': ContextMenuPanelStub,
    '@/stores/contentBlacklist': { useContentBlacklistStore: () => blacklistStore },
    '@/stores/playlist': {
      PERSONAL_FM_QUEUE_ID: 'queue:personal-fm',
      usePlaylistStore: () => playlistStore,
    },
    '@/stores/playlist/helpers': {
      resolveSongQueueKey: (item) =>
        item.mixSongId ? `mx:${item.mixSongId}` : `hash:${String(item.hash).toLowerCase()}`,
    },
    '@/stores/playlist/personalFmProfile': {
      updatePersonalFmGarbage: async (item, removed) => {
        state.garbageCalls.push([item.hash, removed]);
      },
    },
    '@/stores/toast': { useToastStore: () => toastStore },
    '@/stores/user': { useUserStore: () => userStore },
    '@/utils/share': { isSongHashId: (value) => /^[0-9a-f]{32}$/.test(String(value)) },
    '@/utils/userSession': { captureUserSession: () => () => true },
  };

  const descriptor = parse(
    read('../src/renderer/components/discovery/PersonalFmContextMenu.vue'),
  ).descriptor;
  const script = compileScript(descriptor, { id: 'fm-context-menu', inlineTemplate: true }).content;
  const code = transformSync(script, { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in deps, `未登记的依赖: ${name}`);
      return deps[name];
    },
    mod,
    mod.exports,
  );
  const Comp = mod.exports.default;

  const rootNode = { tag: 'root', props: {}, children: [] };
  const exposedRef = vue.ref(null);
  const Root = vue.defineComponent({
    setup: () => () =>
      vue.h(Comp, {
        ref: exposedRef,
        onDislikeCurrent: () => {
          state.dislikeCurrentCalls += 1;
        },
      }),
  });
  const app = renderer.createApp(Root);
  app.mount(rootNode);
  t.after(() => app.unmount());

  const api = () => exposedRef.value;
  const menuRoot = () => collectNodes(rootNode)[0];
  const actionButton = (action) =>
    collectNodes(menuRoot()).find((node) => node.props?.['data-action'] === action);
  const menuButtons = () => collectNodes(menuRoot()).filter((node) => node.tag === 'button');
  const hasSeparator = () =>
    collectNodes(menuRoot()).some((node) => node.props?.class === 'song-context-separator');

  return {
    ...state,
    userStore,
    playlistStore,
    queue,
    state,
    openButtonMenu: async (target, x = 30, y = 40) => {
      api().openButtonMenu(target, { clientX: x, clientY: y, preventDefault() {} });
      await flush();
    },
    openDiscMenu: async (target, isCurrent, x = 30, y = 40) => {
      api().openDiscMenu(target, isCurrent, { clientX: x, clientY: y, preventDefault() {} });
      await flush();
    },
    click: async (action) => {
      const node = actionButton(action);
      assert.ok(node, `找不到菜单项 ${action}`);
      assert.equal(Boolean(node.props.disabled), false, `菜单项 ${action} 不应为禁用态`);
      node.props.onClick?.({ stopPropagation() {} });
      await flush();
    },
    actionButton,
    menuLabels: () => menuButtons().map((node) => nodeText(node).trim()),
    isOpen: () => Boolean(actionButton('dislike')),
    hasSeparator,
  };
}

test('按钮右键只显示「标记不喜欢」与「加入黑名单」，单击不加入黑名单', async (t) => {
  const ctx = mountMenu(t);
  assert.equal(ctx.isOpen(), false);
  await ctx.openButtonMenu(song());
  assert.deepEqual(ctx.menuLabels(), ['标记不喜欢', '加入黑名单']);
  assert.equal(ctx.hasSeparator(), false);

  await ctx.click('dislike');
  assert.equal(ctx.state.dislikeCurrentCalls, 1);
  assert.equal(ctx.state.blacklistAdds.length, 0);
  assert.equal(ctx.isOpen(), false);
});

test('唱片右键在两项基础上提供「查看详情」与「评论」', async (t) => {
  const ctx = mountMenu(t);
  await ctx.openDiscMenu(song(), true);
  assert.deepEqual(ctx.menuLabels(), ['标记不喜欢', '加入黑名单', '查看详情', '评论']);
  assert.equal(ctx.hasSeparator(), true);

  await ctx.click('detail');
  assert.equal(ctx.state.pushes.length, 1);
  const detailPush = ctx.state.pushes[0];
  assert.equal(detailPush.name, 'song-detail');
  assert.equal(detailPush.params.id, '9001');
  assert.equal(detailPush.query.mainTab, 'detail');
  assert.equal(detailPush.query.hash, 'A'.repeat(32));
  assert.equal(detailPush.query.mixSongId, '9001');
  assert.equal(detailPush.query.title, '歌名甲');
  assert.equal(detailPush.query.artist, '歌手甲');
  assert.equal(ctx.isOpen(), false);
  assert.equal(ctx.state.blacklistAdds.length, 0);

  await ctx.openDiscMenu(song(), true, 80, 90);
  await ctx.click('comment');
  assert.equal(ctx.state.pushes.length, 2);
  assert.equal(ctx.state.pushes[1].query.mainTab, 'comment');
  assert.equal(ctx.state.pushes[1].name, 'song-detail');
  assert.equal(ctx.state.pushes[1].params.id, '9001');
});

test('加入黑名单只写账号黑名单，不触发 FM 不喜欢与切歌链路', async (t) => {
  const ctx = mountMenu(t);
  const target = song();
  await ctx.openButtonMenu(target);
  await ctx.click('blacklist');

  assert.equal(ctx.state.blacklistAdds.length, 1);
  assert.deepEqual(ctx.state.blacklistAdds[0], {
    hash: 'a'.repeat(32),
    mixSongId: '9001',
    name: '歌手甲 - 歌名甲',
  });
  assert.equal(ctx.state.dislikeCurrentCalls, 0);
  assert.equal(ctx.state.garbageCalls.length, 0);
  assert.equal(ctx.playlistStore.personalFmBuffer.length, 2);
  assert.ok(ctx.state.notices.some(([, text]) => text === '已加入黑名单'));
});

test('加入黑名单在已在列表时提示且不重复提交；缺少 hash 时禁用', async (t) => {
  const ctx = mountMenu(t, { status: () => 'present' });
  await ctx.openButtonMenu(song());
  await ctx.click('blacklist');
  assert.equal(ctx.state.blacklistAdds.length, 0);
  assert.ok(ctx.state.notices.some(([, text]) => text === '该歌曲已在黑名单中'));

  await ctx.openDiscMenu(song({ hash: '' }), true);
  assert.equal(ctx.actionButton('blacklist').props.disabled, true);
  assert.equal(Boolean(ctx.actionButton('detail').props.disabled), false);
});

test('当前唱片右键「标记不喜欢」走当前曲目反馈，侧边唱片只记本地垃圾桶并移出待播', async (t) => {
  const ctx = mountMenu(t);
  await ctx.openDiscMenu(song(), true);
  await ctx.click('dislike');
  assert.equal(ctx.state.dislikeCurrentCalls, 1);
  assert.equal(ctx.state.garbageCalls.length, 0);
  assert.equal(ctx.state.blacklistAdds.length, 0);

  // 侧边唱片（不在当前播放位）：不打断当前播放，写入本地垃圾桶并移出 buffer 与队列非当前位置
  ctx.playlistStore.personalFmBuffer = [
    song(),
    song({ id: '102', hash: 'b'.repeat(32), name: '歌名乙', title: '歌名乙', mixSongId: '9002' }),
  ];
  const side = song({
    id: '102',
    hash: 'b'.repeat(32),
    name: '歌名乙',
    title: '歌名乙',
    mixSongId: '9002',
  });
  await ctx.openDiscMenu(side, false);
  await ctx.click('dislike');

  assert.equal(ctx.state.dislikeCurrentCalls, 1);
  assert.equal(ctx.state.blacklistAdds.length, 0);
  assert.deepEqual(ctx.state.garbageCalls, [['b'.repeat(32), false]]);
  assert.equal(
    ctx.playlistStore.personalFmBuffer.some((item) => item.mixSongId === '9002'),
    false,
  );
  assert.equal(
    ctx.queue.songs.some((item) => item.mixSongId === '9002'),
    false,
  );
  assert.equal(ctx.queue.currentTrackId, '101');
  assert.equal(ctx.queue.songCount, ctx.queue.songs.length);
  assert.ok(ctx.state.notices.some(([, text]) => text === '已标记不喜欢'));
});

test('未登录时右键不打开菜单', async (t) => {
  const ctx = mountMenu(t, { isLoggedIn: false });
  await ctx.openButtonMenu(song());
  assert.equal(ctx.isOpen(), false);
  await ctx.openDiscMenu(song(), true);
  assert.equal(ctx.isOpen(), false);
});

test('首页推荐卡片与 FM 页保持单击原逻辑并绑定按钮/唱片右键', () => {
  for (const path of [
    '../src/renderer/components/discovery/PersonalFmRecommendation.vue',
    '../src/renderer/views/PersonalFm.vue',
  ]) {
    const source = read(path);
    const dislikeBlock =
      source.match(/<Button[\s\S]*?tooltip="不喜欢"[\s\S]*?<\/Button>/)?.[0] ?? '';
    assert.ok(dislikeBlock, `${path} 缺少不喜欢按钮`);
    assert.match(dislikeBlock, /@click="handleDislikePersonalFm"/);
    assert.match(dislikeBlock, /@contextmenu\.prevent\.stop="openButtonContextMenu"/);
    assert.match(
      source,
      /class="radio-vinyl"[\s\S]*?@contextmenu\.prevent\.stop="openDiscContextMenu\(disc, \$event\)"/,
    );
  }
});
