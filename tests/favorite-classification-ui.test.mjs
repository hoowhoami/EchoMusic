import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const dialogSource = readFileSync(
  new URL('../src/renderer/components/music/FavoriteClassificationDialog.vue', import.meta.url),
  'utf8',
);
const pageSource = readFileSync(
  new URL('../src/renderer/views/Favorites.vue', import.meta.url),
  'utf8',
).replaceAll('\r\n', '\n');
const rows = (count, group = 1) =>
  Array.from({ length: count }, (_, index) => ({
    group,
    title: index === 0 ? '语种' : '',
    cards: [{ key: `card:${index}`, name: `分类${index}`, count: 10, first: String(index + 1) }],
  }));
const flush = async () => {
  await vue.nextTick();
  await vue.nextTick();
};
const setup = () => {
  const scope = vue.effectScope();
  const props = vue.reactive({ open: false, favoriteCount: 100 });
  const categories = vue.reactive({
    rows: rows(100),
    selectedName: '英语',
    selectedKey: 'card:2',
    selectedRow: 2,
    organizing: false,
    loading: false,
    processedCount: 100,
    totalCount: 100,
    pendingKey: '',
    failedKey: '',
    cardError: '',
    error: '',
    open() {},
    close() {},
    requestCover() {},
  });
  const script = dialogSource.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  const code = transformSync(
    script +
      '\nmodule.exports = { layout, visibleRows, currentName, positioned, scrollbar, bodyElement, dialogContentElement, chromeHeight, bodyHeightLimit, measureChrome, scrollTop, viewportHeight, positionOnOpen, updateViewport, setScrollTop };',
    { loader: 'ts', format: 'cjs' },
  ).code;
  const module = { exports: {} };
  const mocks = {
    vue: { ...vue, onBeforeUnmount() {} },
    '@vueuse/core': {
      useResizeObserver() {},
      useWindowSize: () => ({ width: vue.ref(1000), height: vue.ref(800) }),
    },
    '@/stores/favoriteClassifications': { useFavoriteClassificationsStore: () => categories },
    '@/icons': {},
  };
  scope.run(() =>
    new Function('require', 'module', 'exports', 'defineProps', 'defineEmits', code)(
      (name) => (name.endsWith('.vue') ? {} : mocks[name]),
      module,
      module.exports,
      () => props,
      () => () => {},
    ),
  );
  const api = module.exports;
  const element = {
    clientHeight: 150,
    scrollTop: 0,
    get scrollHeight() {
      return api.layout.value.height;
    },
  };
  api.scrollbar.value = {
    wrapRef: element,
    setScrollTop(value) {
      element.scrollTop = value;
    },
  };
  return { props, categories, api, element, dispose: () => scope.stop() };
};

test('分类弹窗只在打开时定位一次，后续选中位置变化不追踪跳动', async () => {
  const fixture = setup();
  try {
    fixture.props.open = true;
    await flush();
    const selectedRow = fixture.api.layout.value.rows[2];
    const expected = selectedRow.top + selectedRow.height / 2 - fixture.element.clientHeight / 2;
    assert.equal(fixture.element.scrollTop, expected);
    fixture.api.setScrollTop(800);
    fixture.categories.selectedRow = 80;
    fixture.api.positionOnOpen();
    assert.equal(fixture.element.scrollTop, 800);
    assert.ok(fixture.api.visibleRows.value.length < 8, '只挂可见行和紧邻一行');
  } finally {
    fixture.dispose();
  }
});

test('打开后的分类名称冻结，收藏总数继续跟随全收藏源变化', async () => {
  const fixture = setup();
  try {
    fixture.props.open = true;
    await flush();
    fixture.categories.selectedName = '日语';
    fixture.props.favoriteCount = 120;
    await flush();
    assert.equal(fixture.api.currentName.value, '英语');
    assert.match(dialogSource, /currentName \|\| `\$\{favoriteCount\} 首`/);
    fixture.props.open = false;
    await flush();
    assert.equal(fixture.api.currentName.value, '英语');
    fixture.props.open = true;
    await flush();
    assert.equal(fixture.api.currentName.value, '日语');
    assert.equal(fixture.props.favoriteCount, 120);
  } finally {
    fixture.dispose();
  }
});

test('分类组增长时保留当前视口锚点，原生滚动不作惯性结束补偿', async () => {
  const fixture = setup();
  try {
    fixture.props.open = true;
    await flush();
    fixture.api.setScrollTop(500);
    fixture.categories.rows = [
      { group: 0, title: '新增分组', cards: [{ key: 'new', name: '新增', count: 1, first: '1' }] },
      ...fixture.categories.rows,
    ];
    await flush();
    assert.equal(fixture.element.scrollTop, 500 + 72 + 35 + 10);
    fixture.element.scrollTop = 620;
    fixture.api.updateViewport();
    assert.equal(fixture.api.scrollTop.value, 620);
    assert.equal(fixture.element.scrollTop, 620);
  } finally {
    fixture.dispose();
  }
});

test('收藏页播放、搜索、排序和批量统一使用分类投影与独立队列', async () => {
  assert.match(
    pageSource,
    /const classificationSongs = computed\(\(\) => classificationStore\.filterSongs\(songs\.value\)\)/,
  );
  assert.match(pageSource, /sortSongs\(classificationSongs\.value/);
  assert.match(pageSource, /:songs="classificationSongs"/);
  assert.match(pageSource, /:queueOptions="classificationStore\.queueContext"/);
  assert.match(pageSource, /Badge :count="classificationSongs\.length"/);
  assert.match(pageSource, /:favorite-count="songs\.length"/);
  const source = pageSource.match(/const handlePlayAll = async \(\) => \{[\s\S]*?^\};/m)[0];
  const initial = [{ id: '1' }];
  const all = [{ id: '1' }, { id: '2' }, { id: '3' }];
  const writes = [];
  const classificationStore = {
    queueContext: { queueId: 'queue:favorites:25:', title: '我最喜爱 · 英语' },
    filterSongs: (songs) => songs.filter((song) => song.id !== '3'),
  };
  const moduleCode = transformSync(source + '\nreturn handlePlayAll;', { loader: 'ts' }).code;
  const play = new Function(
    'displayedSongs',
    'classificationStore',
    'playlistStore',
    'playerStore',
    'replaceQueueAndPlay',
    'sortSongs',
    'filterSongsByQuery',
    'sortField',
    'sortOrder',
    'searchQuery',
    moduleCode,
  )(
    vue.ref(initial),
    classificationStore,
    {
      waitForFavoritesLoaded: async () => all,
      setPlaybackQueueWithOptions: (songs, _index, options) => writes.push({ songs, options }),
    },
    {},
    async () => {},
    (songs) => songs,
    (songs) => songs,
    vue.ref(null),
    vue.ref(null),
    vue.ref(''),
  );
  await play();
  assert.deepEqual(
    writes[0].songs.map((song) => song.id),
    ['1', '2'],
  );
  assert.equal(writes[0].options.queueId, 'queue:favorites:25:');
});

test('弹窗关闭销毁旧节点并再次打开时，刷新 dialogContentElement 且按新节点计算 chromeHeight', async () => {
  const originalWindow = globalThis.window;
  const styles = new WeakMap();
  globalThis.window = {
    getComputedStyle: (el) =>
      styles.get(el) ?? {
        paddingTop: '0px',
        paddingBottom: '0px',
        marginTop: '0px',
        marginBottom: '0px',
      },
  };
  const makeDialogTree = ({
    headerHeight,
    footerHeight,
    padTop,
    padBottom,
    marginTop,
    marginBottom,
  }) => {
    const header = { offsetHeight: headerHeight };
    const footer = { offsetHeight: footerHeight };
    const content = vue.markRaw({
      querySelector(selector) {
        if (selector === '.dialog-header') return header;
        if (selector === '.dialog-footer') return footer;
        return null;
      },
    });
    const dialogBody = vue.markRaw({ parentElement: content });
    const body = vue.markRaw({ parentElement: dialogBody });
    styles.set(content, { paddingTop: `${padTop}px`, paddingBottom: `${padBottom}px` });
    styles.set(dialogBody, { marginTop: `${marginTop}px`, marginBottom: `${marginBottom}px` });
    return {
      body,
      dialogBody,
      content,
      detach() {
        header.offsetHeight = 0;
        footer.offsetHeight = 0;
        styles.set(content, { paddingTop: '0px', paddingBottom: '0px' });
        styles.set(dialogBody, { marginTop: '0px', marginBottom: '0px' });
      },
    };
  };

  const fixture = setup();
  try {
    // 第一次打开：挂载第一代 DialogContent
    const first = makeDialogTree({
      headerHeight: 56,
      footerHeight: 48,
      padTop: 20,
      padBottom: 16,
      marginTop: 8,
      marginBottom: 12,
    });
    fixture.props.open = true;
    fixture.api.bodyElement.value = first.body;
    await flush();
    assert.equal(fixture.api.dialogContentElement.value, first.content);
    assert.equal(fixture.api.chromeHeight.value, 160);

    // 关闭弹窗：旧 DialogContent 卸载，尺寸归零
    fixture.props.open = false;
    fixture.api.bodyElement.value = null;
    first.detach();
    await flush();
    assert.equal(fixture.api.dialogContentElement.value, null);

    // 第二次打开：挂载全新 DialogContent，不能命中已卸载旧节点
    const second = makeDialogTree({
      headerHeight: 60,
      footerHeight: 52,
      padTop: 24,
      padBottom: 24,
      marginTop: 10,
      marginBottom: 10,
    });
    fixture.props.open = true;
    fixture.api.bodyElement.value = second.body;
    await flush();
    assert.equal(fixture.api.dialogContentElement.value, second.content);
    assert.equal(fixture.api.chromeHeight.value, 180);
    assert.equal(fixture.api.bodyHeightLimit.value, 640 - 180);
  } finally {
    fixture.dispose();
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});
