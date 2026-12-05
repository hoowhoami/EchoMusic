import * as embeddedTags from '../../src/shared/embeddedMetadata.ts';
import * as searchHighlight from '../../src/shared/searchHighlight.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const noop = () => {};
function load(path, dependencies = {}, timers = { setTimeout, clearTimeout }) {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'setTimeout', 'clearTimeout', code)(
    (id) => {
      assert.ok(id in dependencies, `unexpected dependency: ${id}`);
      return dependencies[id];
    },
    module,
    timers.setTimeout,
    timers.clearTimeout,
  );
  return module.exports;
}

const object = load('../../src/shared/object.ts');
const extractors = load('../../src/renderer/utils/extractors.ts', {
  '../../shared/object': object,
});
const session = load('../../src/renderer/utils/userSession.ts');
export const personalFmSync = load('../../src/renderer/stores/playlist/personalFmSync.ts');
// personalFmClientPlaylist.ts 没有运行时依赖，直接加载真实模块；画像与 actions 共用同一份导出
const clientPlaylistModule = load('../../src/renderer/stores/playlist/personalFmClientPlaylist.ts');

/**
 * 只镜像 mapPlaylistMeta / parsePlaylistTracks 里画像与 findLikedPlaylist 会读到的字段；
 * name / listid / count / updateTime / source / type / isDefault 的取值方式与真实 mapper 一致。
 */
const playlistMappers = {
  mapPlaylistMeta: (item) => ({
    listid: Number(item.listid),
    name: String(item.name ?? ''),
    count: Number(item.count ?? 0),
    updateTime: Number(item.update_time ?? 0),
    source: Number(item.source ?? 1),
    type: item.type === undefined ? undefined : Number(item.type),
    isDefault: item.is_def === 1 || item.is_default === 1 || item.is_def === 2,
  }),
  parsePlaylistTracks: (response) => ({
    songs: (response?.data?.info ?? []).map((item) => ({
      hash: item.hash,
      mixSongId: item.mixsongid,
      collectTime: item.collecttime,
    })),
    filteredCount: 0,
  }),
};

export const constants = load('../../src/renderer/stores/playlist/constants.ts');
export const songUtils = load('../../src/renderer/utils/song.ts');
export const helpers = load('../../src/renderer/stores/playlist/helpers.ts', {
  '../../../shared/embeddedMetadata': embeddedTags,
  '../../../shared/searchHighlight': searchHighlight,
  vue,
  '@/utils/song': songUtils,
  './constants': constants,
});
export const queuePolicy = load('../../src/renderer/stores/player/queueAdvancePolicy.ts', {
  '../../../shared/playbackQueueDecision':
    await import('../../src/shared/playbackQueueDecision.ts'),
  '../playlist/constants': constants,
});

/**
 * 为真实的 personalFmProfile 模块准备 window.electron.storage：
 * 用内存 Map 模拟 IPC 的结构化克隆语义（函数与 undefined 属性不会原样保留）。
 */
const installKvStub = () => {
  const kv = new Map();
  globalThis.window = {
    electron: {
      storage: {
        getKv: async (key) => (kv.has(key) ? structuredClone(kv.get(key)) : null),
        setKv: async (key, value) => {
          kv.set(key, structuredClone(value));
          return { ok: true };
        },
      },
    },
  };
  return kv;
};

/**
 * 单独加载真实的 personalFmProfile 模块（不经过 actions），用来测画像的选取规则与保护性限额。
 * 歌单列表与每页成员由调用方给出，API 桩记录调用；账号会话沿用真实的 userSession。
 */
export function createFmProfile({
  // 歌单列表接口第一页的原始条目
  playlists = [],
  // 每页成员的原始条目：(playlist, page) => info；缺省每个歌单一首
  trackPage,
  // 歌单列表接口的完整响应（注入故障用），给出时优先于 playlists
  listResponse,
  user: initialUser,
} = {}) {
  const kv = installKvStub();
  const user = initialUser ?? {
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: 42, token: 't' },
  };
  const calls = { playlists: [], tracks: [] };
  const warnings = [];
  const api = {
    getUserPlaylists: async (page, pagesize) => {
      calls.playlists.push({ page, pagesize });
      return listResponse
        ? listResponse(page)
        : { status: 1, data: { info: page === 1 ? playlists : [] } };
    },
    getPlaylistTracksNew: async (listid, page, pagesize) => {
      const playlist = playlists.find((item) => Number(item.listid) === listid);
      calls.tracks.push({ listid, page, pagesize });
      const info = trackPage
        ? await trackPage(playlist, page)
        : [{ hash: `H-${listid}`, mixsongid: listid, collecttime: 1514736000 }];
      return { status: 1, data: { info, count: playlist?.count } };
    },
  };
  const profile = load('../../src/renderer/stores/playlist/personalFmProfile.ts', {
    '@/api/playlist': api,
    '@/utils/mappers/playlist': playlistMappers,
    '@/utils/userSession': session,
    '@/stores/user': { useUserStore: () => user },
    '@/utils/logger': { warn: (...args) => warnings.push(args) },
    './personalFmClientPlaylist': clientPlaylistModule,
    './helpers': helpers,
  });
  return { profile, kv, user, calls, warnings, mappers: playlistMappers };
}

export function createFmStore({
  queue,
  buffer,
  fetch,
  timers,
  user: initialUser,
  clientPlaylist,
  // historyStore.getAllEntries() 的返回值；传可变数组即可模拟切号后历史随账号切换
  history,
  // 收藏与加载状态：会话启动时实时“我喜欢”的来源
  favorites,
  favoritesLoaded = false,
  // 用真实模块替换默认的空桩：垃圾桶记录、client_playlist 装配这类跨模块接缝
  // 只有在真实实现下才测得到，否则桩会把接线错误一起吞掉。
  realProfile = false,
  realClientPlaylist = false,
} = {}) {
  const user = vue.reactive(
    initialUser ?? { isLoggedIn: true, accountRevision: 0, info: { userid: 7, token: 'one' } },
  );
  const requests = [];
  const persisted = [];
  const kv = realProfile ? installKvStub() : null;
  // 构造器桩收到的入参：画像/红心/历史/垃圾桶这几个跨模块接缝只能在这里观测
  const clientPlaylistCalls = [];
  const profileModule = realProfile
    ? load('../../src/renderer/stores/playlist/personalFmProfile.ts', {
        '@/api/playlist': {
          getUserPlaylists: async () => ({ status: 1, data: { info: [] } }),
          getPlaylistTracksNew: async () => ({ status: 1, data: { info: [] } }),
        },
        '@/utils/mappers/playlist': {
          mapPlaylistMeta: (item) => item,
          parsePlaylistTracks: () => ({ songs: [], filteredCount: 0 }),
        },
        '@/utils/userSession': session,
        '@/stores/user': { useUserStore: () => user },
        '@/utils/logger': { warn: noop },
        './personalFmClientPlaylist': clientPlaylistModule,
        './helpers': helpers,
      })
    : null;
  const actions = load(
    '../../src/renderer/stores/playlist/personalFmActions.ts',
    {
      '@/api/music': {
        getPersonalFm: (params) => {
          requests.push(params);
          return fetch ? fetch(params) : Promise.resolve([]);
        },
      },
      '@/utils/extractors': extractors,

      '@/utils/userSession': session,
      '@/stores/user': { useUserStore: () => user },
      '@/stores/historyStore': {
        useHistoryStore: () => ({ getAllEntries: () => history ?? [] }),
      },
      '@/utils/mappers': { mapTopSong: (song) => song },
      '@/utils/logger': { warn: noop },
      '@/utils/song': songUtils,
      './constants': constants,
      './helpers': helpers,
      // 现有用例只断言请求参数：默认把构造器替换成可注入的固定结果，
      // realClientPlaylist 时改用真实构造器。
      // 构造器之外的真实导出（DEFAULT_HISTORY_LIMIT 等）始终沿用，避免桩与实现脱节
      './personalFmClientPlaylist': realClientPlaylist
        ? clientPlaylistModule
        : {
            ...clientPlaylistModule,
            buildPersonalFmClientPlaylist: (options) => {
              clientPlaylistCalls.push(options);
              return clientPlaylist ?? [];
            },
            toPersonalFmCollectTracks: (songs) => songs,
          },
      './personalFmProfile': profileModule ?? {
        ensurePersonalFmProfile: async () => null,
        getPersonalFmProfileSnapshot: () => null,
        getPersonalFmCollectPlaylists: () => [],
        getPersonalFmGarbageSnapshot: () => [],
        loadPersonalFmGarbage: async () => [],
        updatePersonalFmGarbage: async () => {},
      },
      './personalFmSync': personalFmSync,
    },
    timers,
  );
  const store = vue.reactive({
    personalFmSessionEpoch: 0,
    personalFmMode: 'normal',
    personalFmSongPoolId: 0,
    personalFmBuffer: buffer ?? [
      { id: 'b', hash: 'b', duration: 100 },
      { id: 'c', hash: 'c', duration: 100 },
    ],
    personalFmSync: { scope: '', markList: '', syncPoint: 0, likedHashes: [] },
    favorites: favorites ?? [],
    favoritesLoaded,
    playbackQueues: [
      queue ?? {
        id: constants.PERSONAL_FM_QUEUE_ID,
        songs: [{ id: 'a', hash: 'a', duration: 100 }],
        currentTrackId: 'a',
        queuedNextTrackIds: [],
        playbackRevision: 0,
        meta: {},
      },
    ],
    activeQueueId: constants.PERSONAL_FM_QUEUE_ID,
    get activeQueue() {
      return this.getQueueById(this.activeQueueId);
    },
    getQueueById(id) {
      return this.playbackQueues.find((queue) => queue.id === id);
    },
    ensurePlaybackQueue(id, options) {
      const existing = this.getQueueById(id);
      if (existing) return existing;
      this.playbackQueues.push({
        id,
        songs: [],
        queuedNextTrackIds: [],
        playbackRevision: 0,
        meta: options?.meta ?? {},
      });
      return this.getQueueById(id);
    },
    setActiveQueue(id) {
      this.activeQueueId = id;
    },
    ensurePlaybackQueueSongsLoaded: async () => {},
    syncLegacyPlaybackState: noop,
    syncQueuedNextTrackIds: noop,
    consumeQueuedNextTrackIds(ids, queueId) {
      const queue = this.getQueueById(queueId);
      queue.queuedNextTrackIds = queue.queuedNextTrackIds.filter((id) => !ids.includes(id));
    },
    consumeQueuedNextTrackId(id, queueId) {
      this.consumeQueuedNextTrackIds([id], queueId);
    },
    updateQueueCurrentTrack(id, queueId) {
      const queue = this.getQueueById(queueId);
      if (queue) queue.currentTrackId = id;
    },
    removeFromQueue(id, queueId) {
      const queue = this.getQueueById(queueId);
      queue.songs = queue.songs.filter((song) => song.id !== id);
    },
    persistPersonalFmPreferences: noop,
    persistQueueAppendToStorage: (_queue, songs) => persisted.push(...songs),
    ...actions.personalFmActions,
  });
  return {
    store,
    user,
    requests,
    persisted,
    helpers,
    profile: profileModule,
    clientPlaylist: clientPlaylistModule,
    clientPlaylistCalls,
    kv,
  };
}
