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
const personalFmSync = load('../../src/renderer/stores/playlist/personalFmSync.ts');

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

export function createFmStore({
  queue,
  buffer,
  fetch,
  timers,
  user: initialUser,
  clientPlaylist,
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
  // 构造器之外的真实导出（DEFAULT_HISTORY_LIMIT 等）始终沿用，避免桩与实现脱节
  const clientPlaylistModule = load(
    '../../src/renderer/stores/playlist/personalFmClientPlaylist.ts',
  );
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
        useHistoryStore: () => ({ getAllEntries: () => [] }),
      },
      '@/utils/mappers': { mapTopSong: (song) => song },
      '@/utils/logger': { warn: noop },
      '@/utils/song': songUtils,
      './constants': constants,
      './helpers': helpers,
      // 现有用例只断言请求参数：默认把构造器替换成可注入的固定结果，
      // realClientPlaylist 时改用真实构造器
      './personalFmClientPlaylist': realClientPlaylist
        ? clientPlaylistModule
        : {
            ...clientPlaylistModule,
            buildPersonalFmClientPlaylist: () => clientPlaylist ?? [],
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
    kv,
  };
}
