import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const compileModule = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(read(path), { loader: 'ts', format: 'cjs' }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected import ${name} for ${path}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};

const flushAsync = async () => {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const uploadCalls = [];
let uploadHandler = async () => ({ status: 1 });
const user = {
  isLoggedIn: true,
  accountRevision: 0,
  info: { userid: '101', token: 'token-101' },
};
const logs = [];
const historyModule = compileModule('../src/renderer/stores/player/history.ts', {
  '@/api/user': {
    uploadYouthPlayHistory: (songId, playedAt) => {
      uploadCalls.push({ songId, playedAt });
      return uploadHandler(songId, playedAt);
    },
  },
  '@/stores/user': { useUserStore: () => user },
  '@/utils/userSession': {
    captureUserSession: () => () => true,
  },
  '@/utils/logger': {
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
  },
  './utils': {
    resolveTrackMxid: (track) => {
      if (!track) return null;
      for (const candidate of [track.mixSongId, track.fileId, track.id]) {
        const parsed = Number.parseInt(String(candidate ?? ''), 10);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
      return null;
    },
    summarizeSong: (track) => ({ id: track?.id }),
  },
});

const catalogTrack = (id, title = `歌曲${id}`) => ({
  id: String(id),
  mixSongId: Number(id),
  title,
  name: title,
  artist: '歌手',
});

const makeState = (track, extra = {}) => ({
  currentTrackSnapshot: track,
  currentTrackId: track ? String(track.id) : null,
  currentResolvedSourceKind: 'catalog',
  enginePlayback: { status: 'playing' },
  playbackIntent: { phase: 'ready' },
  awaitingTrackLoad: false,
  historyUploadCommitted: false,
  historyUploadTrackId: null,
  ...extra,
});

const resetFixture = () => {
  uploadCalls.length = 0;
  uploadHandler = async () => ({ status: 1 });
  user.isLoggedIn = true;
  user.info = { userid: '101', token: 'token-101' };
};

test('歌曲实际起播后立即上传一次云端历史，同一 occurrence 不重复', async () => {
  resetFixture();
  const track = catalogTrack(123);
  const state = makeState(track);
  const manager = historyModule.createHistoryManager(state);
  manager.resetHistoryUploadState(track);
  const before = Math.floor(Date.now() / 1000);
  manager.observeCloudHistory();
  manager.observeCloudHistory();
  manager.observeCloudHistory();
  await flushAsync();
  const after = Math.floor(Date.now() / 1000);
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].songId, 123);
  assert.ok(uploadCalls[0].playedAt >= before && uploadCalls[0].playedAt <= after);
  assert.equal(state.historyUploadCommitted, true);
  assert.equal(state.historyUploadTrackId, '123');
});

test('重新起播或切换歌曲后开启新的上传 occurrence', async () => {
  resetFixture();
  const first = catalogTrack(123);
  const state = makeState(first);
  const manager = historyModule.createHistoryManager(state);
  manager.resetHistoryUploadState(first);
  manager.observeCloudHistory();
  manager.resetHistoryUploadState(first);
  manager.observeCloudHistory();
  const second = catalogTrack(456);
  state.currentTrackSnapshot = second;
  state.currentTrackId = '456';
  manager.resetHistoryUploadState(second);
  manager.observeCloudHistory();
  await flushAsync();
  assert.deepEqual(
    uploadCalls.map((call) => call.songId),
    [123, 123, 456],
  );
});

test('未登录、非曲库音源或快照身份不匹配时不上报也不占用提交标记', async () => {
  resetFixture();
  const track = catalogTrack(123);

  user.isLoggedIn = false;
  const loggedOutState = makeState(track);
  const loggedOut = historyModule.createHistoryManager(loggedOutState);
  loggedOut.resetHistoryUploadState(track);
  loggedOut.observeCloudHistory();
  assert.equal(loggedOutState.historyUploadCommitted, false);

  resetFixture();
  const mvState = makeState(track, { currentResolvedSourceKind: 'mv' });
  const mv = historyModule.createHistoryManager(mvState);
  mv.resetHistoryUploadState(track);
  mv.observeCloudHistory();
  assert.equal(mvState.historyUploadCommitted, false);

  const localTrack = { id: 'local:track', mixSongId: 0, fileId: 0, title: '本地文件' };
  const localState = makeState(localTrack);
  const local = historyModule.createHistoryManager(localState);
  local.resetHistoryUploadState(localTrack);
  local.observeCloudHistory();
  assert.equal(localState.historyUploadCommitted, false);

  const mismatchState = makeState(track, { currentTrackId: '999' });
  const mismatch = historyModule.createHistoryManager(mismatchState);
  mismatch.resetHistoryUploadState(track);
  mismatch.observeCloudHistory();
  assert.equal(mismatchState.historyUploadCommitted, false);

  await flushAsync();
  assert.equal(uploadCalls.length, 0);
});

test('引擎未确认起播或仍在加载时不上报，也不占用提交标记', async () => {
  resetFixture();
  const track = catalogTrack(123);
  const pausedState = makeState(track, { enginePlayback: { status: 'paused' } });
  const paused = historyModule.createHistoryManager(pausedState);
  paused.resetHistoryUploadState(track);
  paused.observeCloudHistory();
  assert.equal(pausedState.historyUploadCommitted, false);

  const loadingState = makeState(track, {
    enginePlayback: { status: 'loading' },
    playbackIntent: { phase: 'loading' },
  });
  const loading = historyModule.createHistoryManager(loadingState);
  loading.resetHistoryUploadState(track);
  loading.observeCloudHistory();
  assert.equal(loadingState.historyUploadCommitted, false);

  const awaitingState = makeState(track, { awaitingTrackLoad: true });
  const awaiting = historyModule.createHistoryManager(awaitingState);
  awaiting.resetHistoryUploadState(track);
  awaiting.observeCloudHistory();
  assert.equal(awaitingState.historyUploadCommitted, false);

  await flushAsync();
  assert.equal(uploadCalls.length, 0);
});

test('上传提交后即时失败也不自动重放', async () => {
  resetFixture();
  uploadHandler = async () => {
    throw new Error('network failed');
  };
  const track = catalogTrack(321);
  const state = makeState(track);
  const manager = historyModule.createHistoryManager(state);
  manager.resetHistoryUploadState(track);
  manager.observeCloudHistory();
  await flushAsync();
  assert.equal(uploadCalls.length, 1);
  assert.equal(state.historyUploadCommitted, true);
  assert.ok(logs.some((entry) => entry[0] === 'warn'));
  manager.observeCloudHistory();
  await flushAsync();
  assert.equal(uploadCalls.length, 1);
});
