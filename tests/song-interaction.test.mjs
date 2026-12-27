import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { renderToString } from '@vue/server-renderer';

const require = createRequire(import.meta.url);
const { parse, compileScript, compileTemplate } = require('vue/compiler-sfc');
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const evaluate = (source, dependencies = {}) => {
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
  )(
    (name) => {
      if (!(name in dependencies)) throw new Error(`未提供依赖：${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};

const utils = evaluate(read('src/renderer/utils/songInteraction.ts'));

const fullPayload = {
  status: 1,
  errcode: 0,
  errmsg: '',
  data: {
    singer_memory: {
      singer_info: {
        singer_id: 637509,
        name: '任嘉伦',
        avatar: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/a.jpg',
      },
      follow_day: 0,
      listen_total: 2,
      listen_duration: 16232,
    },
    song_memory: {
      song_info: {
        mixsongid: 442394162,
        name: '吾',
        cover: 'http://imge.kugou.com/stdmusic/{size}/c.jpg',
        singer_name: '任嘉伦',
        hash: '7D7E3654927D4FE11DD35BC9A1ACF800',
      },
      first_listen: { date: '2022.10.16', text: '晚秋的下午' },
      accumulate_play: { total: 62, duration: 267, text: '旋律里刻下的都是你的回忆' },
      first_like: { date: '2022.10.06', text: '热爱在晚秋悄然生长' },
      meet_days: { days: 1527, text: '岁月漫长，音乐陪你走过' },
    },
    realtime: { count_result: [{ mixsongid: 442394162, count: 40 }] },
    realtime_show: 1,
  },
};

const partialPayload = {
  status: 1,
  errcode: 0,
  data: {
    singer_memory: {
      singer_info: {
        singer_id: 6398310,
        name: 'Sasablue',
        avatar: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/b.jpg',
      },
      follow_day: 0,
      listen_total: 2,
      listen_duration: 831,
    },
    song_memory: {
      song_info: {
        mixsongid: 388887785,
        name: '恋爱频率',
        cover: 'http://imge.kugou.com/stdmusic/{size}/d.jpg',
        singer_name: 'Sasablue',
        hash: '02079228650999775C1AD585D8B320EE',
      },
      first_listen: null,
      accumulate_play: null,
      first_like: { date: '2026.12.16', text: '热爱在冬季悄然生长' },
      meet_days: null,
    },
    realtime: { count_result: [{ mixsongid: 388887785, count: 1322 }] },
    realtime_show: 1,
  },
};

const guestPayload = {
  status: 1,
  errcode: 0,
  data: { singer_memory: null, song_memory: null, realtime: { count_result: [] } },
};

test('解析完整歌曲互动数据，包含歌曲回忆、歌手回忆与实时在听人数', () => {
  const parsed = utils.parseSongInteraction(fullPayload);
  assert.equal(parsed.listeningCount, 40);
  assert.deepEqual(parsed.songMemory, {
    name: '吾',
    cover: 'http://imge.kugou.com/stdmusic/{size}/c.jpg',
    singerName: '任嘉伦',
    firstListen: { date: '2022.10.16', text: '晚秋的下午' },
    accumulatePlay: { total: 62, duration: 267, text: '旋律里刻下的都是你的回忆' },
    firstLike: { date: '2022.10.06', text: '热爱在晚秋悄然生长' },
    meetDays: { days: 1527, text: '岁月漫长，音乐陪你走过' },
  });
  assert.deepEqual(parsed.singerMemory, {
    singerId: '637509',
    name: '任嘉伦',
    avatar: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/a.jpg',
    followDay: 0,
    listenTotal: 2,
    listenDuration: 16232,
  });
  assert.equal(utils.songInteractionMinutes(parsed.singerMemory.listenDuration), 271);
  assert.equal(utils.formatSongInteractionNumber(1527), '1,527');
});

test('接口按用户与歌曲返回不同字段，缺失项保持空值不伪造占位', () => {
  const parsed = utils.parseSongInteraction(partialPayload);
  assert.equal(parsed.songMemory?.firstListen, null);
  assert.equal(parsed.songMemory?.accumulatePlay, null);
  assert.equal(parsed.songMemory?.meetDays, null);
  assert.deepEqual(parsed.songMemory?.firstLike, {
    date: '2026.12.16',
    text: '热爱在冬季悄然生长',
  });
  assert.equal(parsed.singerMemory?.listenTotal, 2);
  assert.equal(utils.songInteractionMinutes(parsed.singerMemory.listenDuration), 14);
  assert.equal(parsed.listeningCount, 1322);
});

test('未登录空数据返回空回忆，业务错误抛出异常', () => {
  assert.deepEqual(utils.parseSongInteraction(guestPayload), {
    songMemory: null,
    singerMemory: null,
    listeningCount: null,
  });
  // 只有歌曲信息没有个人记录时，组件不展示歌曲回忆卡片。
  const infoOnly = utils.parseSongInteraction({
    status: 1,
    errcode: 0,
    data: {
      song_info: {},
      song_memory: {
        song_info: {
          name: '安渡',
          cover: 'http://imge.kugou.com/stdmusic/{size}/f.jpg',
          singer_name: '潘修宇',
        },
        first_listen: null,
        accumulate_play: null,
        first_like: null,
        meet_days: null,
      },
      singer_memory: null,
      realtime_show: 0,
    },
  });
  assert.equal(infoOnly.songMemory?.firstListen, null);
  assert.equal(infoOnly.songMemory?.firstLike, null);
  assert.equal(utils.songInteractionMinutes(1), 1);
  for (const payload of [
    undefined,
    null,
    {},
    { status: 0, data: {} },
    { status: 1, errcode: 20006, data: {} },
  ]) {
    assert.throws(() => utils.parseSongInteraction(payload), /歌曲互动数据加载失败/);
  }
  // 关闭实时展示时不返回旧的在听人数，空对象不生成空卡片。
  const hidden = utils.parseSongInteraction({
    status: 1,
    errcode: 0,
    data: {
      song_memory: {},
      singer_memory: { singer_info: {} },
      realtime: { count_result: [{ mixsongid: 1, count: 99 }] },
      realtime_show: 0,
    },
  });
  assert.deepEqual(hidden, { songMemory: null, singerMemory: null, listeningCount: null });
});

const flushInteraction = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await vue.nextTick();
};

function interactionFixture(t, initiallyEnabled = true) {
  const scope = vue.effectScope();
  const unmounts = [];
  t.after(() => {
    unmounts.forEach((fn) => fn());
    scope.stop();
  });
  const songId = vue.ref('442394162');
  const singerId = vue.ref('637509');
  const enabled = vue.ref(initiallyEnabled);
  const userStore = vue.reactive({ accountRevision: 0 });
  const calls = [];
  const request = (...args) => {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const pending = { args, promise, resolve, reject };
    calls.push(pending);
    return promise;
  };
  const { useSongInteraction } = evaluate(read('src/renderer/composables/useSongInteraction.ts'), {
    vue: { ...vue, onBeforeUnmount: (fn) => unmounts.push(fn) },
    '@/api/music': { getPlayPageRelated: request },
    '@/stores/user': { useUserStore: () => userStore },
    '@/utils/songInteraction': utils,
  });
  const view = scope.run(() =>
    useSongInteraction({
      songId: () => songId.value,
      singerId: () => singerId.value,
      enabled: () => enabled.value,
    }),
  );
  return { view, calls, songId, singerId, enabled, userStore, unmounts };
}

test('互动数据按歌曲与歌手身份请求，离开或切换后拒绝迟到响应', async (t) => {
  const { view, calls, songId, singerId, enabled, unmounts } = interactionFixture(t);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['442394162', '637509']);
  assert.equal(view.loading.value, true);
  calls[0].resolve(fullPayload);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(view.error.value, false);
  assert.equal(view.loading.value, false);
  assert.equal(view.data.value.songMemory.name, '吾');

  // 同一歌曲与歌手组合禁用后重新启用不重复请求
  enabled.value = false;
  enabled.value = true;
  await vue.nextTick();
  assert.equal(calls.length, 1);

  // 切换歌曲后清空旧数据，旧请求迟到不能写回
  songId.value = '388887785';
  singerId.value = '6398310';
  await vue.nextTick();
  assert.equal(calls.length, 2);
  assert.equal(view.data.value, null);
  assert.equal(view.loading.value, true);
  calls[1].resolve(partialPayload);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(view.data.value.songMemory.name, '恋爱频率');

  // 无有效歌手标识不请求；失败后可重试
  singerId.value = '';
  await vue.nextTick();
  assert.equal(calls.length, 2);
  assert.equal(view.data.value, null);
  singerId.value = '6398310';
  await vue.nextTick();
  assert.equal(calls.length, 3);
  calls[2].reject(new Error('offline'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(view.error.value, true);
  assert.equal(view.loading.value, false);
  const retry = view.retry();
  assert.equal(calls.length, 4);
  calls[3].resolve(partialPayload);
  await retry;
  assert.equal(view.error.value, false);
  assert.equal(view.data.value.songMemory.name, '恋爱频率');
  unmounts.forEach((fn) => fn());
});

test('同一歌曲切换账号立即清空数据与成功缓存，切回原账号也重新请求', async (t) => {
  const { view, calls, userStore } = interactionFixture(t);
  calls[0].resolve(fullPayload);
  await flushInteraction();
  assert.equal(view.data.value.songMemory.name, '吾');

  userStore.accountRevision++;
  assert.equal(view.data.value, null, '切账号不能等到下一次渲染才清空个人回忆');
  assert.equal(view.loading.value, false);
  assert.equal(view.error.value, false);
  await vue.nextTick();
  assert.equal(calls.length, 2, '同一歌曲在新账号下不能命中旧账号缓存');
  assert.deepEqual(calls[1].args, calls[0].args);
  calls[1].resolve(partialPayload);
  await flushInteraction();
  assert.equal(view.data.value.songMemory.name, '恋爱频率');

  userStore.accountRevision++;
  assert.equal(view.data.value, null);
  await vue.nextTick();
  assert.equal(calls.length, 3, '重新登录原账号也属于新会话');
  calls[2].resolve(guestPayload);
  await flushInteraction();
  assert.deepEqual(view.data.value, utils.parseSongInteraction(guestPayload));
});

for (const outcome of ['resolve', 'reject']) {
  test(`旧账号请求迟到${outcome === 'resolve' ? '成功' : '失败'}不覆盖新账号数据或加载状态`, async (t) => {
    const { view, calls, userStore } = interactionFixture(t);
    userStore.accountRevision++;
    await vue.nextTick();
    assert.equal(calls.length, 2);
    assert.equal(view.loading.value, true);

    calls[0][outcome](outcome === 'resolve' ? fullPayload : new Error('旧账号请求失败'));
    await flushInteraction();
    assert.equal(view.data.value, null);
    assert.equal(view.error.value, false);
    assert.equal(view.loading.value, true, '旧请求 finally 不能结束新请求的加载状态');
    calls[1].resolve(partialPayload);
    await flushInteraction();
    assert.equal(view.data.value.songMemory.name, '恋爱频率');
    assert.equal(view.loading.value, false);
    assert.equal(view.error.value, false);

    // 已显示的数据刷新途中切账号，旧响应晚于新响应也不能回写。
    const retry = view.retry();
    userStore.accountRevision++;
    assert.equal(view.data.value, null);
    await vue.nextTick();
    calls[3].resolve(guestPayload);
    await flushInteraction();
    calls[2][outcome](outcome === 'resolve' ? fullPayload : new Error('迟到的刷新失败'));
    await retry;
    assert.deepEqual(view.data.value, utils.parseSongInteraction(guestPayload));
    assert.equal(view.loading.value, false);
    assert.equal(view.error.value, false);
  });
}

test('旧账号响应先入微任务队列再切账号，也不能恢复旧数据', async (t) => {
  const { view, calls, userStore } = interactionFixture(t);
  calls[0].resolve(fullPayload);
  userStore.accountRevision++;
  assert.equal(view.data.value, null);
  await flushInteraction();
  assert.equal(calls.length, 2);
  assert.equal(view.data.value, null);
  assert.equal(view.loading.value, true);
  calls[1].resolve(guestPayload);
  await flushInteraction();
  assert.deepEqual(view.data.value, utils.parseSongInteraction(guestPayload));
});

test('未启用时切账号只清空数据和错误，不请求；启用后按最新账号加载', async (t) => {
  const { view, calls, userStore, enabled } = interactionFixture(t, false);
  userStore.accountRevision++;
  await vue.nextTick();
  await view.retry();
  assert.equal(calls.length, 0);

  enabled.value = true;
  await vue.nextTick();
  calls[0].resolve(fullPayload);
  await flushInteraction();
  assert.ok(view.data.value);
  const retry = view.retry();
  calls[1].reject(new Error('当前账号刷新失败'));
  await retry;
  assert.equal(view.error.value, true);

  enabled.value = false;
  await vue.nextTick();
  userStore.accountRevision++;
  assert.equal(view.data.value, null);
  assert.equal(view.error.value, false);
  assert.equal(view.loading.value, false);
  await vue.nextTick();
  await view.retry();
  assert.equal(calls.length, 2);
  enabled.value = true;
  await vue.nextTick();
  assert.equal(calls.length, 3);

  enabled.value = false;
  calls[2].resolve(partialPayload);
  await flushInteraction();
  assert.equal(view.data.value, null, '隐藏标签页后不能写入进行中的响应');
  assert.equal(view.loading.value, false);
  enabled.value = true;
  await vue.nextTick();
  assert.equal(calls.length, 4);
  calls[3].resolve(guestPayload);
  await flushInteraction();
  assert.deepEqual(view.data.value, utils.parseSongInteraction(guestPayload));
});

const descriptor = parse(read('src/renderer/components/music/SongInteractionPanel.vue')).descriptor;
const script = compileScript(descriptor, { id: 'song-interaction' }).content;
const render = evaluate(
  compileTemplate({
    source: descriptor.template.content,
    filename: 'SongInteractionPanel.vue',
    id: 'song-interaction',
  }).code,
  { vue },
).render;

function componentFixture(
  t,
  {
    data = vue.ref(null),
    loading = vue.ref(false),
    error = vue.ref(false),
    props: overrides = {},
  } = {},
) {
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const state = {
    data,
    loading,
    error,
    retry() {},
  };
  const props = vue.reactive({
    songId: '442394162',
    singerId: '637509',
    enabled: true,
    artist: '任嘉伦',
    ...overrides,
  });
  const component = evaluate(script, {
    vue: { ...vue, useId: () => 'test' },
    '@/components/ui/Button.vue': {},
    '@/composables/useSongInteraction': { useSongInteraction: () => state },
    '@/utils/cover': {
      normalizeCoverUrl: (url, size = 400) =>
        String(url || '')
          .replace('http://', 'https://')
          .replaceAll('{size}', String(size)),
    },
    '@/utils/songInteraction': utils,
    '@/icons': { iconClock: {}, iconHeadphones: {}, iconHeart: {}, iconPlayerPlay: {} },
  }).default;
  const view = scope.run(() => component.setup(props, { expose() {} }));
  const html = async () => {
    const app = vue.createSSRApp({ setup: () => ({ ...view, ...props }), render });
    app.component(
      // eslint-disable-next-line vue/no-reserved-component-names -- 测试桩必须与生产模板的组件名一致。
      'Button',
      vue.defineComponent({
        setup(_, { slots, attrs }) {
          return () => vue.h('button', attrs, slots.default?.());
        },
      }),
    );
    app.component(
      'Icon',
      vue.defineComponent({
        setup() {
          return () => vue.h('span');
        },
      }),
    );
    return renderToString(app);
  };
  return { view, state, props, html };
}

test('互动面板展示歌曲回忆、歌手回忆与共同点文案', async (t) => {
  const parsed = utils.parseSongInteraction(fullPayload);
  const f = componentFixture(t, { data: vue.ref(parsed) });
  const html = await f.html();
  for (const text of [
    '歌曲回忆',
    '40 人在听',
    '任嘉伦',
    '首次收听',
    '2022.10.16',
    '晚秋的下午',
    '相遇天数',
    '1,527 天',
    '岁月漫长，音乐陪你走过',
    '累计播放',
    '62 次 · 267 分钟',
    '旋律里刻下的都是你的回忆',
    '首次红心',
    '2022.10.06',
    '热爱在晚秋悄然生长',
    '我与任嘉伦的听歌回忆',
    '听歌总数',
    '2',
    '听歌时长',
    '271',
    '分钟',
  ]) {
    assert.ok(html.includes(text), text);
  }
  // 页面头部已展示封面与歌名，互动卡片不再重复渲染。
  assert.ok(!html.includes('吾'));
  assert.ok(!html.includes('https://imge.kugou.com/stdmusic/400/c.jpg'));
  assert.ok(html.includes('https://singerimg.kugou.com/uploadpic/softhead/240/a.jpg'));
  // 去掉头像旁边的歌手名与副标题文案。
  assert.ok(!html.includes('你的听歌回忆'));
  // 同时存在歌曲回忆时，歌手回忆卡片不附加独立顶部留白类。
  assert.ok(!html.includes('singer-memory-card--standalone'));
});

test('仅有歌手回忆无歌曲回忆时为溢出卡片上方的头像预留顶部空间', async (t) => {
  const singerOnly = {
    songMemory: null,
    singerMemory: {
      singerId: '888',
      name: 'Alan Walker',
      avatar: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/aw.jpg',
      followDay: 0,
      listenTotal: 5,
      listenDuration: 9060,
    },
    listeningCount: null,
  };
  const f = componentFixture(t, { data: vue.ref(singerOnly) });
  const html = await f.html();
  assert.ok(!html.includes('歌曲回忆'));
  assert.ok(html.includes('我与Alan Walker的听歌回忆'));
  assert.ok(html.includes('singer-memory-card--standalone'));

  const styleContent = descriptor.styles.map((style) => style.content).join('\n');
  assert.match(styleContent, /\.singer-memory-card--standalone\s*\{[^}]*margin-top:\s*max\(/);
});

test('部分字段返回时只展示存在的个人回忆，无个人数据时随机展示引导文案', async (t) => {
  const partial = utils.parseSongInteraction(partialPayload);
  const partialFixture = componentFixture(t, { data: vue.ref(partial) });
  let html = await partialFixture.html();
  assert.ok(html.includes('首次红心'));
  assert.ok(html.includes('2026.12.16'));
  assert.ok(!html.includes('首次收听'));
  assert.ok(!html.includes('相遇天数'));
  assert.ok(!html.includes('累计播放'));
  assert.ok(!html.includes('恋爱频率'));
  assert.ok(html.includes('我与Sasablue的听歌回忆'));
  assert.ok(html.includes('14'));

  const emptyHints = [
    '第一次听这首歌？先听听看',
    '你还没听过这位歌手的歌，试试看',
    '一首你没听过的歌，来自一位新歌手',
    '换个口味？这位歌手你还没接触过',
    '这首歌和你之前听的不太一样',
    '第一次遇见这首歌，慢慢听',
  ];
  for (const data of [
    { songMemory: null, singerMemory: null, listeningCount: null },
    // 歌手听歌总数为 0、时长为 0 属于没有有效记录，不展示空回忆卡片。
    {
      songMemory: {
        name: '安渡',
        cover: '',
        singerName: '潘修宇',
        firstListen: null,
        accumulatePlay: null,
        firstLike: null,
        meetDays: null,
      },
      singerMemory: {
        singerId: '123',
        name: '潘修宇',
        avatar: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/e.jpg',
        followDay: 0,
        listenTotal: 0,
        listenDuration: 0,
      },
      listeningCount: 30,
    },
  ]) {
    const f = componentFixture(t, { data: vue.ref(data) });
    html = await f.html();
    assert.ok(
      emptyHints.some((hint) => html.includes(hint)),
      html,
    );
    assert.ok(!html.includes('歌曲回忆'));
    assert.ok(!html.includes('我与'));
    assert.ok(!html.includes('听歌总数'));
    assert.ok(!html.includes('听歌时长'));
  }
});

test('无效身份、加载中与错误状态分别展示对应提示', async (t) => {
  const invalid = componentFixture(t, { props: { singerId: '' } });
  assert.ok((await invalid.html()).includes('歌曲互动数据暂不可用'));
  assert.ok(!(await invalid.html()).includes('歌曲回忆'));

  const loading = componentFixture(t, { loading: vue.ref(true) });
  const loadingHtml = await loading.html();
  assert.ok(loadingHtml.includes('正在加载互动数据…'));
  assert.ok(!loadingHtml.includes('歌曲回忆'));

  const error = componentFixture(t, { error: vue.ref(true) });
  const errorHtml = await error.html();
  assert.ok(errorHtml.includes('互动数据加载失败'));
  assert.ok(errorHtml.includes('重试互动数据'));
});

test('单曲详情页注册互动标签页并在激活时按歌曲与歌手身份加载', () => {
  const source = read('src/renderer/views/details/SongDetail.vue');
  // song-comments 路由默认首项为 comment，普通 song-detail 默认首项为 detail，两种顺序均包含这四个标签页。
  assert.match(source, /\['detail', 'data', 'interaction', 'comment'\]/);
  assert.match(source, /\['comment', 'detail', 'data', 'interaction'\]/);
  assert.match(source, /<TabsTrigger value="interaction"[^>]*>互动<\/TabsTrigger>/);
  assert.match(
    source,
    /<TabsContent value="interaction" force-mount v-show="mainTab === 'interaction'">/,
  );
  assert.match(
    source,
    /<SongInteractionPanel[\s\S]*?:song-id="songDataId"[\s\S]*?:singer-id="songArtistIdFromQuery"[\s\S]*?:enabled="isActive && mainTab === 'interaction'"/,
  );
});

test('互动接口封装与 server/module 真实实现使用正确的路由、歌曲与歌手参数', async () => {
  const calls = [];
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(read('src/renderer/api/music.ts'), { loader: 'ts', format: 'cjs' }).code,
  )(
    (name) => {
      if (name === '@/utils/request') {
        return {
          get: async (...args) => {
            calls.push(args);
          },
        };
      }
      return {};
    },
    module,
    module.exports,
  );
  await module.exports.getPlayPageRelated('442394162', '637509');
  assert.deepEqual(calls[0], [
    '/play/page/related',
    { params: { mixsongid: '442394162', singerid: '637509' } },
  ]);

  const upstream = require(path.join(root, 'server', 'module', 'play_page_related.js'));
  const options = await upstream(
    { mixsongid: '442394162', singerid: '637509' },
    async (value) => value,
  );
  assert.equal(options.url, '/listeningc/play_page_left/v1/related_data');
  assert.equal(options.method, 'GET');
  assert.equal(options.encryptType, 'web');
  assert.equal(options.params.mixsongid, '442394162');
  assert.equal(options.params.singerid, '637509');
  assert.ok(options.params.srcappid);
  assert.equal(typeof options.params.clienttime, 'number');
});
