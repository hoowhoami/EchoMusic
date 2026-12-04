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

export function createFmStore({
  queue,
  buffer,
  fetch,
  timers,
  user: initialUser,
  clientPlaylist,
} = {}) {
  const user = vue.reactive(
    initialUser ?? { isLoggedIn: true, accountRevision: 0, info: { userid: 7, token: 'one' } },
  );
  const requests = [];
  const persisted = [];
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
      // 现有用例只断言请求参数，client_playlist 由独立单测覆盖
      './personalFmClientPlaylist': {
        buildPersonalFmClientPlaylist: () => clientPlaylist ?? [],
        toPersonalFmCollectTracks: (songs) => songs,
      },
      './personalFmProfile': {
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
  return { store, user, requests, persisted, helpers };
}
