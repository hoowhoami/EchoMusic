import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapKtvBgVideo, resolveKtvVideoTargetSec } from '../src/renderer/utils/ktvBgVideo.ts';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { parse, compileScript } from '@vue/compiler-sfc';
import { createRenderer, h, markRaw, nextTick, reactive, ref } from 'vue';

const require = createRequire(import.meta.url);
const root = resolve('.');
const fixture = {};
const stubs = {
  '@/stores/player': 'export const usePlayerStore = () => fixture.player;',
  '@/composables/usePlayerControls': 'export const usePlayerControls = () => fixture.controls;',
  './composables/useLyricSkin':
    'import { computed } from "vue"; export const useLyricSkin = () => ({ settings: computed(() => fixture.settings) });',
  './skins/config':
    'export const HOST_SKIN_KEYS = { ktv: "host:ktv" }, LYRIC_SKIN_KTV_DEFAULTS = {};',
  '@/services/ktvBgVideo': 'export const loadKtvBgVideo = (...args) => fixture.loader(...args);',
  '@/utils/albumDynamicCover': 'export const normalizeAlbumCoverId = (id) => String(id ?? "");',
  '@/utils/pageFreeze': `
    export const isPageFrozen = () => fixture.frozen;
    export const onPageFreezeChange = (callback) => {
      fixture.freezeCallback = callback;
      return () => { fixture.freezeCallback = null; };
    };
  `,
};
const bundle = await build({
  stdin: {
    contents:
      "export { default as KtvBackground } from './src/renderer/views/lyric/KtvBackground.vue';",
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
  plugins: [
    {
      name: 'ktv-background-fixture',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === 'vue') return { path: 'vue', external: true };
          if (stubs[args.path]) return { path: args.path, namespace: 'fixture' };
          if (args.path.endsWith('.vue'))
            return {
              path: resolve(args.resolveDir, args.path),
              namespace: 'sfc',
            };
        });
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents: stubs[args.path],
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'sfc' }, (args) => {
          const { descriptor } = parse(readFileSync(args.path, 'utf8'), { filename: args.path });
          return {
            contents: compileScript(descriptor, { id: args.path, inlineTemplate: true }).content,
            loader: 'ts',
            resolveDir: resolve(args.path, '..'),
          };
        });
      },
    },
  ],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', 'fixture', bundle.outputFiles[0].text)(
  require,
  module,
  module.exports,
  fixture,
);
const KtvBackground = module.exports.KtvBackground;
const node = (type, text = '') =>
  markRaw({
    type,
    text,
    children: [],
    props: {},
    parent: null,
    src: '',
    paused: true,
    currentTime: 0,
    duration: 10,
    playbackRate: 1,
    playCalls: 0,
    pauseCalls: 0,
    releases: 0,
    muted: false,
    volume: 1,
    play() {
      this.playCalls++;
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.pauseCalls++;
      this.paused = true;
    },
    removeAttribute(name) {
      if (name === 'src') this.src = '';
    },
    load() {
      this.releases++;
    },
  });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => node('#text', text),
  createComment: (text) => node('#comment', text),
  setText: (el, text) => {
    el.text = text;
  },
  setElementText: (el, text) => {
    el.text = text;
    el.children = [];
  },
  parentNode: (el) => el.parent,
  nextSibling: (el) => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  patchProp: (el, name, old, value) => {
    el.props[name] = value;
    if (name === 'src') el.src = value;
  },
  insert(el, parent, anchor = null) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
    el.parent = parent;
    const at = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(at < 0 ? parent.children.length : at, 0, el);
  },
  remove(el) {
    for (const child of flatten(el)) child.releasedAtRemoval = child.src === '';
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
    el.parent = null;
  },
});
const flatten = (tree) => [tree, ...tree.children.flatMap(flatten)];
const videoOf = (tree) => flatten(tree).find((item) => item.type === 'video');
const flush = async () => {
  for (let i = 0; i < 6; i++) await nextTick();
};
function setup(
  t,
  loader = async () => ({ urls: ['https://example.com/a.mp4', 'https://example.com/b.mp4'] }),
) {
  const oldDocument = globalThis.document;
  const oldWindow = globalThis.window;
  const listeners = new Map();
  const timers = new Map();
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name) => listeners.delete(name),
  };
  globalThis.window = {
    setInterval: (callback) => {
      const id = timers.size + 1;
      timers.set(id, callback);
      return id;
    },
    clearInterval: (id) => timers.delete(id),
  };
  fixture.frozen = false;
  fixture.loader = loader;
  fixture.settings = reactive({ backgroundVideo: true, videoQuality: 2 });
  fixture.player = reactive({
    isPlaying: true,
    currentTime: 3,
    playbackRate: 1,
    playbackClock: { positionMs: 3000, isAdvancing: true },
  });
  fixture.controls = { currentTrack: ref({ albumAudioId: '1' }) };
  const tree = node('root');
  const app = renderer.createApp({ render: () => h(KtvBackground) });
  app.mount(tree);
  let mounted = true;
  const unmount = () => {
    if (mounted) {
      mounted = false;
      app.unmount();
    }
  };
  t.after(() => {
    unmount();
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
  });
  return { tree, unmount, listeners, timers };
}
const readyVideo = async (tree) => {
  const video = videoOf(tree);
  assert.ok(video);
  video.props.onLoadeddata({ currentTarget: video });
  await flush();
  return video;
};

const makeEntry = ({
  albumAudioId = 64656859,
  h264,
  h265,
  backup = 0,
  videoId = 0,
  mvName = '',
  duration = 0,
  stepInfo,
} = {}) => ({
  song_info: {
    base: { album_audio_id: albumAudioId, songname: `歌曲${albumAudioId}` },
  },
  mv_info: {
    base: {
      video_id: videoId,
      mv_name: mvName,
      duration,
    },
  },
  ...(stepInfo ? { step_info: stepInfo } : {}),
  is_backup_video: backup,
  tracker_info: {
    ...(h264 ? { h264: { quality: 2, info: h264 } } : {}),
    ...(h265 ? { h265: { quality: 2, info: h265 } } : {}),
  },
});

test('匹配目标歌曲并优先收集 h264 主/备用地址', () => {
  const payload = {
    status: 1,
    data: [
      makeEntry({
        albumAudioId: 100,
        h264: { downurl: 'http://cdn.example/100.mp4' },
        videoId: 1,
      }),
      makeEntry({
        albumAudioId: 200,
        h264: {
          downurl: 'http://cdn.example/200.mp4',
          backupdownurl: ['http://backup.example/200.mp4', 'https://cdn.example/200.mp4'],
        },
        h265: { downurl: 'http://cdn.example/200-h265.mp4' },
        videoId: 2,
        mvName: '目标 MV',
        duration: 303680,
      }),
    ],
  };

  const resource = mapKtvBgVideo(payload, '200');
  assert.deepEqual(resource, {
    albumAudioId: '200',
    urls: [
      'http://cdn.example/200.mp4',
      'http://backup.example/200.mp4',
      'https://cdn.example/200.mp4',
      'http://cdn.example/200-h265.mp4',
    ],
    videoId: '2',
    mvName: '目标 MV',
    isBackupVideo: false,
    durationMs: 303680,
    alignment: null,
  });
});

test('没有 h264 时回退 h265，并保留兜底背景视频标记', () => {
  const payload = {
    data: [
      makeEntry({
        albumAudioId: 245296580,
        h265: { downurl: 'http://cdn.example/fallback.mp4' },
        backup: 1,
      }),
    ],
  };
  const resource = mapKtvBgVideo(payload, 245296580);
  assert.deepEqual(resource, {
    albumAudioId: '245296580',
    urls: ['http://cdn.example/fallback.mp4'],
    videoId: '0',
    mvName: '歌曲245296580',
    isBackupVideo: true,
    durationMs: 0,
    alignment: null,
  });
});

test('过滤非法地址与带凭证地址，没有可用地址时返回 null', () => {
  const payload = {
    data: [
      makeEntry({
        h264: {
          downurl: 'javascript:alert(1)',
          url: 'http://user:pass@cdn.example/v.mp4',
          backupdownurl: ['not-a-url', 'https://cdn.example/ok.mp4'],
        },
      }),
    ],
  };
  assert.deepEqual(mapKtvBgVideo(payload, '64656859')?.urls, ['https://cdn.example/ok.mp4']);
  assert.equal(
    mapKtvBgVideo(
      { data: [makeEntry({ h264: { downurl: 'ftp://cdn.example/v.mp4' } })] },
      '64656859',
    ),
    null,
  );
  assert.equal(mapKtvBgVideo({ status: 1, data: [] }, '64656859'), null);
  assert.equal(mapKtvBgVideo(null, '64656859'), null);
});

test('背景视频在播放时钟停滞时暂停，恢复/暂停 seek/倍速时重新同步', async (t) => {
  const { tree, timers } = setup(t);
  await flush();
  const video = await readyVideo(tree);
  assert.equal(video.currentTime, 3);
  assert.equal(video.paused, false);
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0);
  fixture.player.playbackClock = { positionMs: 5000, isAdvancing: false };
  await flush();
  assert.equal(video.paused, true, 'isPlaying 保持 true 也不能让视频自行前进');
  assert.equal(video.currentTime, 5);
  const plays = video.playCalls;
  timers.values().next().value();
  assert.equal(video.playCalls, plays, '定时兜底不能恢复停滞中的视频');
  fixture.player.playbackClock.isAdvancing = true;
  await flush();
  assert.equal(video.paused, false);
  fixture.player.isPlaying = false;
  fixture.player.playbackClock = { positionMs: 17000, isAdvancing: false };
  fixture.player.playbackRate = 2;
  await flush();
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 7, '暂停 seek 也同步循环视频位置');
  assert.equal(video.playbackRate, 2);
  fixture.player.isPlaying = true;
  fixture.player.playbackClock = { positionMs: 8000 };
  await flush();
  assert.equal(video.paused, false, '兼容没有 isAdvancing 字段的旧时钟快照');
  assert.equal(video.currentTime, 8);
});

test('visibility 与 page freeze 暂停视频，恢复时重新对齐播放器', async (t) => {
  const { tree, listeners } = setup(t);
  await flush();
  const video = await readyVideo(tree);
  globalThis.document.visibilityState = 'hidden';
  listeners.get('visibilitychange')();
  assert.equal(video.paused, true);
  fixture.player.playbackClock = { positionMs: 6000, isAdvancing: true };
  await flush();
  globalThis.document.visibilityState = 'visible';
  listeners.get('visibilitychange')();
  assert.equal(video.paused, false);
  assert.equal(video.currentTime, 6);
  fixture.frozen = true;
  fixture.freezeCallback(true);
  assert.equal(video.paused, true);
  fixture.frozen = false;
  fixture.freezeCallback(false);
  assert.equal(video.paused, false);
});

test('keyed video 替换立即释放旧节点，旧事件不影响新节点，卸载只释放一次且无定时器/监听残留', async (t) => {
  const { tree, unmount, timers, listeners } = setup(t);
  await flush();
  const first = await readyVideo(tree);
  first.props.onError({ currentTarget: first });
  await flush();
  const second = videoOf(tree);
  assert.notEqual(second, first, '模板 key 随视频地址改变而替换节点');
  assert.equal(first.src, '');
  assert.equal(first.paused, true);
  assert.equal(first.releases, 1);
  assert.equal(first.releasedAtRemoval, true, '旧节点从 DOM 移除前已释放');
  assert.equal(second.src, 'https://example.com/b.mp4');
  assert.equal(second.releases, 0, '释放只针对 previous，不清理新节点');
  first.props.onLoadeddata({ currentTarget: first });
  first.props.onCanplay({ currentTarget: first });
  first.props.onError({ currentTarget: first });
  await flush();
  assert.equal(second.playCalls, 0, '旧 ready 事件不能使新节点提前播放');
  assert.equal(videoOf(tree), second, '旧 error 事件不能推进新节点的备用地址');
  await readyVideo(tree);
  assert.equal(second.paused, false);
  const timer = timers.values().next().value;
  unmount();
  assert.equal(first.releases, 1);
  assert.equal(second.src, '');
  assert.equal(second.paused, true);
  assert.equal(second.releases, 1, 'beforeUnmount 与 ref 清空不会重复 load');
  assert.equal(second.releasedAtRemoval, true, 'beforeUnmount 时 videoRef 尚未清空');
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
  assert.equal(fixture.freezeCallback, null);
  const plays = second.playCalls;
  second.props.onCanplay({ currentTarget: second });
  timer();
  assert.equal(second.playCalls, plays, '迟到事件/已排队定时回调不能重启已释放节点');
});

test('关闭背景视频释放当前节点，卸载后迟到请求不能重新挂载资源', async (t) => {
  const pending = new Map();
  const { tree, unmount, timers, listeners } = setup(
    t,
    (id) => new Promise((resolve) => pending.set(id, resolve)),
  );
  await flush();
  pending.get('1')({ urls: ['https://example.com/a.mp4'] });
  await flush();
  const video = await readyVideo(tree);
  fixture.settings.backgroundVideo = false;
  await flush();
  assert.equal(videoOf(tree), undefined);
  assert.equal(video.src, '');
  assert.equal(video.releases, 1);
  fixture.settings.backgroundVideo = true;
  fixture.controls.currentTrack.value = { albumAudioId: '2' };
  await flush();
  unmount();
  pending.get('2')({ urls: ['https://example.com/late.mp4'] });
  await flush();
  assert.equal(videoOf(tree), undefined);
  assert.equal(video.releases, 1);
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
});

test('目标 ID 不存在时回退第一条结果', () => {
  const payload = {
    data: [makeEntry({ albumAudioId: 1, h264: { downurl: 'http://cdn.example/1.mp4' } })],
  };
  assert.equal(mapKtvBgVideo(payload, '999')?.albumAudioId, '1');
});

test('解析 step_info 得到正式 MV 与歌曲的区间偏移', () => {
  const payload = {
    data: [
      makeEntry({
        albumAudioId: 51942177,
        h264: { downurl: 'http://cdn.example/end.mp4' },
        videoId: 1083020,
        duration: 321080,
        stepInfo: {
          audio_start_time: 1600,
          audio_end_time: 256640,
          hmv_start_time: 20224,
          hmv_end_time: 275264,
          not_minitv: false,
          is_aitv: false,
        },
      }),
    ],
  };
  assert.deepEqual(mapKtvBgVideo(payload, '51942177')?.alignment, {
    offsetMs: 18624,
    audioStartMs: 1600,
    audioEndMs: 256640,
    videoStartMs: 20224,
    videoEndMs: 275264,
  });
});

test('兜底视频或无效 step_info 不产生对齐信息', () => {
  const base = { h264: { downurl: 'http://cdn.example/a.mp4' }, videoId: 1 };
  const validStep = {
    audio_start_time: 1000,
    audio_end_time: 9000,
    hmv_start_time: 3000,
    hmv_end_time: 11000,
  };
  // 兜底背景视频即使携带 step_info 也不对齐
  const backup = mapKtvBgVideo(
    { data: [makeEntry({ ...base, backup: 1, stepInfo: validStep })] },
    '64656859',
  );
  assert.equal(backup?.alignment, null);
  // 区间全为 0
  const zeroStep = mapKtvBgVideo(
    {
      data: [
        makeEntry({
          ...base,
          stepInfo: { audio_start_time: 0, audio_end_time: 0, hmv_start_time: 0, hmv_end_time: 0 },
        }),
      ],
    },
    '64656859',
  );
  assert.equal(zeroStep?.alignment, null);
  // 两段区间长度明显不一致
  const mismatched = mapKtvBgVideo(
    { data: [makeEntry({ ...base, stepInfo: { ...validStep, hmv_end_time: 20000 } })] },
    '64656859',
  );
  assert.equal(mismatched?.alignment, null);
  // null 或空字符串不能隐式转为 0ms
  for (const dirty of [null, '', '   ', false]) {
    const dirtyStep = mapKtvBgVideo(
      {
        data: [
          makeEntry({
            ...base,
            stepInfo: {
              audio_start_time: dirty,
              audio_end_time: 10000,
              hmv_start_time: 0,
              hmv_end_time: 10000,
            },
          }),
        ],
      },
      '64656859',
    );
    assert.equal(dirtyStep?.alignment, null);
  }
});

test('resolveKtvVideoTargetSec 按偏移平移，负偏移钳到 0，无对齐时循环', () => {
  const alignment = {
    offsetMs: 18624,
    audioStartMs: 1600,
    audioEndMs: 256640,
    videoStartMs: 20224,
    videoEndMs: 275264,
  };
  assert.equal(resolveKtvVideoTargetSec(3000, 321, alignment), 21.624);
  assert.equal(resolveKtvVideoTargetSec(0, 321, alignment), 18.624);
  assert.equal(
    resolveKtvVideoTargetSec(1000, 100, { ...alignment, offsetMs: -5000 }),
    0,
    '负偏移不能得到负时间',
  );
  assert.equal(resolveKtvVideoTargetSec(3000, 10, null), 3);
  assert.equal(resolveKtvVideoTargetSec(17000, 10), 7, '无对齐时按视频时长取模');
  assert.equal(resolveKtvVideoTargetSec(3000, 0, alignment), 0, '视频时长未知时返回 0');
  assert.equal(resolveKtvVideoTargetSec(-100, 10, null), 0);
});

test('正式 MV 按区间偏移对齐视频进度', async (t) => {
  const { tree } = setup(t, async () => ({
    urls: ['https://example.com/a.mp4'],
    alignment: {
      offsetMs: 2000,
      audioStartMs: 1000,
      audioEndMs: 9000,
      videoStartMs: 3000,
      videoEndMs: 11000,
    },
  }));
  await flush();
  const video = await readyVideo(tree);
  assert.equal(video.currentTime, 5, '歌曲 3 秒加上偏移 2 秒应对齐到视频第 5 秒');
});

test('正式 MV 负偏移片头区间暂停在首帧，到达 MV 起点后自动起播', async (t) => {
  const { tree } = setup(t, async () => ({
    urls: ['https://example.com/a.mp4'],
    alignment: {
      offsetMs: -5000,
      audioStartMs: 6000,
      audioEndMs: 16000,
      videoStartMs: 1000,
      videoEndMs: 11000,
    },
  }));
  await flush();
  const video = await readyVideo(tree);
  // 初始歌曲在 3 秒，加偏移 -5 秒 < 0，应停留在 0 秒且暂停，不反复起播回跳
  assert.equal(video.currentTime, 0);
  assert.equal(video.paused, true);
  // 推进到 6 秒后进入 MV 有效区间（目标 1 秒），自动起播并精准对齐
  fixture.player.playbackClock = { positionMs: 6000, isAdvancing: true };
  await flush();
  assert.equal(video.currentTime, 1);
  assert.equal(video.paused, false);
});
