import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import * as pinia from 'pinia';
import { userSession, userSessionWatch } from './helpers/user-session.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

function load(path, dependencies, runtime = {}) {
  const module = { exports: {} };
  const code = transformSync(read(path), { loader: 'ts', format: 'cjs' }).code;
  new Function('require', 'module', 'exports', 'window', code)(
    (name) => {
      assert.ok(name in dependencies, `unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
    runtime.window,
  );
  return module.exports;
}

const matching = load('../src/renderer/utils/cloudUploadMatching.ts', {});
const HASH = '0123456789abcdef0123456789abcdef';
const STD_HASH = 'fedcba9876543210fedcba9876543210';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};

const flush = async (rounds = 24) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  await vue.nextTick();
};

const scanRow = (overrides = {}) => ({
  path: '/uploads/a.mp3',
  name: 'a.mp3',
  title: 'Song',
  artist: 'Artist',
  album: '',
  ext: 'mp3',
  size: 3,
  modified: 1,
  duration: 60000,
  hash: HASH,
  state: 'pending',
  error: '',
  ...overrides,
});

const searchCandidate = (overrides = {}) => ({
  title: 'Song',
  hash: 'candidatehash',
  artists: [{ id: 1, name: 'Artist' }],
  album_title: 'Album',
  duration_ms: 60000,
  audio_id: 555,
  id: '666',
  ...overrides,
});

function fixture(t) {
  try {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  } catch {
    // 同一测试内创建第二个 fixture：重置后重新启用
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  }
  t.after(() => t.mock.timers.reset());

  const notices = [];
  const tasks = [];
  const searchCalls = [];
  const matchCalls = [];
  const stageCalls = [];
  const partCalls = [];
  const checkCalls = [];
  const cancelScanCalls = [];
  const cancelledRequests = [];
  const verificationCalls = [];
  const routerPushes = [];
  const scanRequests = [];
  let requestSeq = 0;
  let authExpiredCount = 0;

  let scanImpl = async () => ({ canceled: false, files: [], truncated: false });
  let checkImpl = async () => ({ ok: true });
  let partImpl = async () => ({ ok: true, data: '' });
  let searchImpl = async () => ({ ok: false, error: { kind: 'internal', message: 'unset' } });
  let matchImpl = async () => ({ ok: true, body: { matches: [], extensions: [] } });
  let stageImpl = async () => ({ ok: false, error: { kind: 'internal', message: 'unset' } });
  let verificationImpl = async () => {};

  const user = vue.reactive({
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: 7, token: 'one' },
  });
  const router = {
    currentRoute: vue.ref({ name: 'home' }),
    push: async (target) => {
      routerPushes.push(target);
    },
  };
  const toastStore = {
    warning: (message) => notices.push(['warning', message]),
    success: (message) => notices.push(['success', message]),
    info: (message) => notices.push(['info', message]),
    danger: (message) => notices.push(['danger', message]),
  };
  const authStore = {
    showSessionExpiredDialog: () => {
      authExpiredCount += 1;
    },
  };
  const plugin = {
    BUILTIN_PLUGIN_ID: 'echo:main',
    createTaskOwner: () => ({}),
    registerTask: (owner, registration) => {
      const handle = {
        registration,
        active: true,
        updates: [],
        finishStatus: null,
        update(patch) {
          if (!handle.active) return false;
          handle.registration = { ...handle.registration, ...patch };
          handle.updates.push(patch);
          return true;
        },
        finish(status, patch = {}) {
          if (!handle.active) return false;
          handle.finishStatus = status;
          handle.registration = { ...handle.registration, ...patch };
          return true;
        },
        dismiss() {
          handle.active = false;
          return true;
        },
        cancel: () => true,
        start: () => true,
      };
      tasks.push(handle);
      return handle;
    },
  };
  const cloudApi = {
    createCloudRequestId: () => `req-${++requestSeq}`,
    cancelCloudRequest: (id) => {
      cancelledRequests.push(id);
    },
    searchCloudUploadSongs: (keyword, pageSize, requestId) => {
      searchCalls.push({ keyword, pageSize, requestId });
      return searchImpl(keyword, pageSize, requestId);
    },
    matchCloudUploadHash: (hash, requestId) => {
      matchCalls.push({ hash, requestId });
      return matchImpl(hash, requestId);
    },
    requestCloudUploadStage: (params, requestId) => {
      stageCalls.push({ params, requestId });
      return stageImpl(params, requestId);
    },
    requestCloudUploadVerificationApi: async () => ({}),
  };
  const window = {
    electron: {
      cloud: {
        scanUploadFiles: (paths, folder, manual, jobId) => {
          scanRequests.push({ paths, folder, manual, jobId });
          return scanImpl(paths, folder, manual, jobId);
        },
        cancelUploadScan: async (jobId) => {
          cancelScanCalls.push(jobId);
          return { ok: true };
        },
        checkUploadFile: (request) => {
          checkCalls.push(request);
          return checkImpl(request);
        },
        readUploadPart: (request) => {
          partCalls.push(request);
          return partImpl(request);
        },
      },
    },
  };

  const { useCloudUploadStore } = load(
    '../src/renderer/stores/cloudUpload.ts',
    {
      vue,
      pinia,
      '@/router': router,
      '@/icons': {},
      '@/stores/user': { useUserStore: () => user },
      '@/stores/toast': { useToastStore: () => toastStore },
      '@/stores/auth': { useAuthStore: () => authStore },
      '@/utils/userSession': userSession,
      '@/utils/watchUserSession': userSessionWatch,
      '@/utils/kugouVerification': {
        requestKugouVerification: (challenge, requester, options) => {
          verificationCalls.push({ challenge, options });
          return verificationImpl(challenge, options);
        },
      },
      '@/plugins/taskPanel': plugin,
      '@/utils/cloudUploadMatching': matching,
      '@/api/cloudUpload': cloudApi,
    },
    { window },
  );
  const p = pinia.createPinia();
  pinia.setActivePinia(p);
  const store = useCloudUploadStore();

  const f = {
    store,
    user,
    router,
    notices,
    tasks,
    scanRequests,
    searchCalls,
    matchCalls,
    stageCalls,
    partCalls,
    checkCalls,
    cancelScanCalls,
    cancelledRequests,
    verificationCalls,
    routerPushes,
    get authExpiredCount() {
      return authExpiredCount;
    },
    setScan: (fn) => {
      scanImpl = fn;
    },
    setCheck: (fn) => {
      checkImpl = fn;
    },
    setReadPart: (fn) => {
      partImpl = fn;
    },
    setSearch: (fn) => {
      searchImpl = fn;
    },
    setMatch: (fn) => {
      matchImpl = fn;
    },
    setStage: (fn) => {
      stageImpl = fn;
    },
    setVerification: (fn) => {
      verificationImpl = fn;
    },
    tick: async (ms) => {
      t.mock.timers.tick(ms);
      await flush();
    },
    flush,
    deferred,
  };
  t.after(() => {
    try {
      store.reset();
    } catch {
      // ignore
    }
  });
  return f;
}

const pathsOf = (files) => files.map((row) => row.path);

async function startAutoScan(f, { files = [scanRow()], truncated = false } = {}) {
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles(pathsOf(files));
  assert.equal(f.store.phase, 'scanning');
  assert.equal(f.store.step, 'progress');
  scan.resolve({ canceled: false, files, truncated });
  await flush();
  return scan;
}

/**
 * 驱动自动匹配到首个上传阶段（auth）：
 * 扫描 → 自动搜索(接受候选) → 进入 uploading → 文件检查 → hash 匹配 → 文件检查 → auth 请求挂起
 */
async function driveToAuthStage(f, t, options = {}) {
  const {
    candidate = searchCandidate(),
    files = [scanRow()],
    hashMatch = {
      audio_id: 123,
      album_audio_id: 456,
      author_name: 'Artist',
      audio_info: { hash: STD_HASH },
    },
  } = options;
  const search = deferred();
  f.setSearch(() => search.promise);
  const match = deferred();
  f.setMatch(() => match.promise);
  await startAutoScan(f, { files });
  await f.tick(1); // 自动匹配首个关键词：延迟 0 的查询计时器
  assert.equal(f.searchCalls.length, 1);
  search.resolve({ ok: true, body: { page: { items: candidate ? [candidate] : [] } } });
  await flush();
  await f.tick(1); // matchNext 结束匹配 → uploading → checkUploadFile → 安排 hash 查询
  assert.equal(f.store.phase, 'uploading');
  assert.equal(f.matchCalls.length, 0);
  await f.tick(2000); // hash 查询触发
  assert.equal(f.matchCalls.length, 1);
  match.resolve({ ok: true, body: { matches: hashMatch ? [hashMatch] : [], extensions: [] } });
  await flush(); // hash 结果 → 文件检查 → auth 阶段（或直接处理 auth 结果）
}

test('scan stage registers task, shows scanning status and emits empty notice', async (t) => {
  const f = fixture(t);
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles(['/uploads/a.mp3']);
  assert.equal(f.store.phase, 'scanning');
  assert.equal(f.store.step, 'progress');
  assert.equal(f.store.busy, true);
  assert.equal(f.store.statusLabel, '正在读取音频文件...');
  assert.equal(f.scanRequests.length, 1);
  assert.equal(f.scanRequests[0].folder, false);
  assert.equal(f.scanRequests[0].manual, false);
  assert.equal(f.tasks.length, 1);
  assert.equal(f.tasks[0].registration.name, '云盘上传');
  assert.equal(f.tasks[0].registration.retention, 'action-required');
  assert.ok(f.tasks[0].registration.actions.some((action) => action.id === 'stop'));
  assert.equal(
    f.tasks[0].registration.actions.find((action) => action.id === 'view').label,
    '查看进度',
  );

  scan.resolve({ canceled: false, files: [], truncated: false });
  await flush();
  assert.equal(f.store.phase, 'done');
  assert.equal(f.store.step, 'pick');
  assert.equal(f.store.errorMessage, '没有可上传的音频文件');
  assert.deepEqual(f.notices, [['warning', '没有可上传的音频文件']]);
  assert.equal(f.tasks[0].active, false);
});

test('scan notices skipped files and truncation; manual scan enters manual step', async (t) => {
  const f = fixture(t);
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles(['/uploads/a.mp3', '/uploads/b.mp3']);
  scan.resolve({
    canceled: false,
    truncated: true,
    files: [
      scanRow(),
      scanRow({
        path: '/uploads/b.mp3',
        name: 'b.mp3',
        state: 'failed',
        error: '文件为空或超过 100 MB',
        hash: '',
      }),
    ],
  });
  await flush();
  assert.equal(f.store.step, 'progress');
  assert.equal(f.store.phase, 'matching');
  assert.deepEqual(f.notices, [
    ['warning', '文件数量超过扫描上限，已截断'],
    ['warning', '1 个文件被跳过（超出大小限制或读取失败）'],
  ]);

  const f2 = fixture(t);
  const manualScan = deferred();
  f2.setScan(() => manualScan.promise);
  f2.store.selectFiles(['/uploads/m.mp3'], true);
  manualScan.resolve({
    canceled: false,
    truncated: false,
    files: [
      scanRow({
        path: '/uploads/m.mp3',
        name: 'm.mp3',
        title: 'Manual Title',
        artist: 'Manual Artist',
        album: 'Manual Album',
      }),
    ],
  });
  await flush();
  assert.equal(f2.store.step, 'manual');
  assert.equal(f2.store.phase, 'idle');
  assert.equal(f2.store.busy, false);
  assert.equal(f2.tasks[0].active, false);
  assert.deepEqual(f2.store.manualFile, {
    title: 'Manual Title',
    artist: 'Manual Artist',
    album: 'Manual Album',
    name: 'm.mp3',
    size: 3,
  });
});

test('manual scan first failed row stops in progress view with error', async (t) => {
  const f = fixture(t);
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles(['/uploads/m.mp3'], true);
  scan.resolve({
    canceled: false,
    truncated: false,
    files: [
      scanRow({
        path: '/uploads/m.mp3',
        name: 'm.mp3',
        state: 'failed',
        error: '文件为空或超过 100 MB',
        hash: '',
      }),
    ],
  });
  await flush();
  assert.equal(f.store.step, 'progress');
  assert.equal(f.store.phase, 'done');
  assert.equal(f.store.errorMessage, '文件为空或超过 100 MB');
  assert.deepEqual(f.notices, [['warning', '文件为空或超过 100 MB']]);
  assert.equal(f.tasks[0].finishStatus, 'error');
});

test('automatic matching, hash lookup and five-stage upload produce Next add fields', async (t) => {
  const f = fixture(t);
  const parts = [deferred(), deferred(), deferred(), deferred(), deferred()];
  let stageIndex = 0;
  f.setStage((params) => {
    assert.equal(params.stage, ['auth', 'initiate', 'part', 'complete', 'add'][stageIndex]);
    return parts[stageIndex++].promise;
  });

  await startAutoScan(f);
  assert.equal(f.store.phase, 'matching');
  assert.equal(f.store.statusLabel, '正在匹配歌曲信息 0/1');
  assert.equal(f.store.files[0].state, 'matching');

  f.setMatch(async () => ({
    ok: true,
    body: {
      matches: [
        {
          audio_id: 123,
          album_audio_id: 456,
          author_name: 'Artist',
          audio_info: { hash: STD_HASH },
        },
      ],
      extensions: [],
    },
  }));

  const search = deferred();
  f.setSearch(() => search.promise);
  await f.tick(1);
  assert.equal(f.searchCalls.length, 1);
  assert.deepEqual(
    { keyword: f.searchCalls[0].keyword, pageSize: f.searchCalls[0].pageSize },
    { keyword: 'Song Artist', pageSize: 3 },
  );
  search.resolve({ ok: true, body: { page: { items: [searchCandidate()] } } });
  await flush();
  assert.equal(f.store.files[0].match.title, 'Song');

  await f.tick(1); // matchNext：结束匹配进入上传，触发首次文件检查
  assert.equal(f.store.phase, 'uploading');
  assert.equal(f.checkCalls.length, 1);
  assert.equal(f.matchCalls.length, 0);
  await f.tick(1998);
  assert.equal(f.matchCalls.length, 0);
  await f.tick(1);
  assert.equal(f.matchCalls.length, 1);
  assert.equal(f.matchCalls[0].hash, HASH);
  await flush();
  assert.equal(f.store.files[0].standardHash, STD_HASH);
  assert.equal(f.store.files[0].hashChecked, true);
  assert.equal(f.store.isFileMatched(f.store.files[0]), true);
  assert.equal(f.checkCalls.length, 2);
  assert.equal(f.stageCalls.length, 1);
  assert.deepEqual(f.stageCalls[0].params, { stage: 'auth', hash: HASH });

  parts[0].resolve({ ok: true, body: { authorization: 'auth-token' } });
  await flush();
  assert.equal(f.stageCalls.length, 2);
  assert.deepEqual(f.stageCalls[1].params, {
    stage: 'initiate',
    hash: HASH,
    ext: 'mp3',
    authorization: 'auth-token',
  });

  const partResult = deferred();
  f.setReadPart(() => partResult.promise);
  parts[1].resolve({
    ok: true,
    body: { upload_id: 'upload-1', external_host: 'https://bss.kugou.com' },
  });
  await flush();
  assert.equal(f.partCalls.length, 1);
  assert.deepEqual(f.partCalls[0], {
    path: '/uploads/a.mp3',
    size: 3,
    modified: 1,
    part: 1,
  });
  const partData = Buffer.from('abc').toString('base64');
  partResult.resolve({ ok: true, data: partData });
  await flush();
  assert.equal(f.stageCalls.length, 3);
  assert.equal(f.stageCalls[2].params.stage, 'part');
  assert.equal(f.stageCalls[2].params.part, 1);
  assert.equal(f.stageCalls[2].params.data, partData);
  assert.equal(f.stageCalls[2].params.transfer_host, 'https://bss.kugou.com');
  assert.equal(f.stageCalls[2].params.transfer_upload_id, 'upload-1');
  assert.equal(f.store.files[0].sent, 0);
  assert.equal(f.store.progress, 0.2);

  parts[2].resolve({ ok: true, body: {} });
  await flush();
  assert.equal(f.store.files[0].sent, 3);
  assert.equal(f.store.progress, 1);
  assert.equal(f.stageCalls.length, 4);
  assert.equal(f.stageCalls[3].params.stage, 'complete');
  assert.equal(f.stageCalls[3].params.parts, 1);
  assert.equal(f.stageCalls[3].params.transfer_upload_id, 'upload-1');

  parts[3].resolve({ ok: true, body: { 'x-bss-filename': 'stored-hash' } });
  await flush();
  assert.equal(f.stageCalls.length, 5);
  // 搜索候选自带 audio_id/id，hash 匹配不覆盖已有关联
  assert.deepEqual(f.stageCalls[4].params, {
    stage: 'add',
    file: {
      name: 'a.mp3',
      ext: 'mp3',
      author_name: 'Artist',
      hash: 'stored-hash',
      hash_std: STD_HASH,
      audio_id: 555,
      album_audio_id: 666,
      size: 3,
      timelen: 60000,
    },
  });

  parts[4].resolve({ ok: true, body: { list: [], counters: {} } });
  await flush();
  assert.equal(f.store.files[0].state, 'success');
  assert.equal(f.store.files[0].instant, false);
  assert.equal(f.store.files[0].sent, 3);
  await f.tick(1);
  assert.equal(f.store.phase, 'done');
  assert.equal(f.store.step, 'progress');
  assert.equal(f.store.statusLabel, '上传完成，成功 1，失败 0，秒传 0');
  assert.equal(f.store.changedRevision, 1);
  assert.equal(f.store.progress, 1);
  assert.deepEqual(f.notices, [['success', '上传完成，成功 1，失败 0，秒传 0']]);
  assert.equal(f.tasks[0].finishStatus, 'completed');
  assert.equal(
    f.tasks[0].registration.actions.find((action) => action.id === 'view').label,
    '查看结果',
  );
});

test('instant upload skips parts, fills ids from hash match and reports 秒传', async (t) => {
  const f = fixture(t);
  const auth = deferred();
  const initiate = deferred();
  const add = deferred();
  let stageIndex = 0;
  const stageParams = [];
  f.setStage((params) => {
    stageParams.push(params);
    return [auth.promise, initiate.promise, add.promise][stageIndex++];
  });
  await driveToAuthStage(f, t, {
    candidate: searchCandidate({ audio_id: null, id: '' }),
    hashMatch: { audio_id: 77, album_audio_id: 88, audio_info: { hash: STD_HASH } },
  });
  assert.equal(f.store.phase, 'uploading');
  assert.equal(f.stageCalls[f.stageCalls.length - 1].params.stage, 'auth');
  assert.equal(f.store.files[0].match.audio_id, 77);
  assert.equal(f.store.files[0].match.id, '88');
  assert.equal(f.store.files[0].standardHash, STD_HASH);

  auth.resolve({ ok: true, body: { authorization: 'auth' } });
  await flush();
  initiate.resolve({ ok: true, body: { upload_id: '', 'x-bss-hash': 'server-hash' } });
  await flush();
  assert.equal(f.partCalls.length, 0);
  assert.equal(f.store.files[0].instant, true);
  assert.equal(stageParams[2].stage, 'add');
  assert.equal(stageParams[2].file.hash, 'server-hash');
  assert.equal(stageParams[2].file.audio_id, 77);
  assert.equal(stageParams[2].file.album_audio_id, 88);
  add.resolve({ ok: true, body: {} });
  await flush();
  await f.tick(1);
  assert.equal(f.store.phase, 'done');
  assert.equal(f.store.statusLabel, '上传完成，成功 1，失败 0，秒传 1');
  assert.equal(f.store.isFileMatched(f.store.files[0]), true);
});

test('instant upload keeps original filename and suffix in add stage', async (t) => {
  const f = fixture(t);
  const name = '歌手 - Song.v2.FLAC';
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles([`/uploads/${name}`], true);
  scan.resolve({
    canceled: false,
    truncated: false,
    files: [
      scanRow({
        path: `/uploads/${name}`,
        name,
        title: 'Song.v2',
        artist: '歌手',
        ext: 'flac',
      }),
    ],
  });
  await flush();
  assert.equal(f.store.step, 'manual');
  assert.equal(f.store.manualFile.title, 'Song.v2');

  const search = deferred();
  f.setSearch(() => search.promise);
  f.store.searchManual('Song.v2', '歌手');
  await f.tick(1);
  search.resolve({
    ok: true,
    body: { page: { items: [searchCandidate({ title: 'Song.v2', artists: [{ name: '歌手' }] })] } },
  });
  await flush();
  assert.equal(f.store.candidates.length, 1);

  f.setMatch(async () => ({ ok: true, body: { matches: [], extensions: [] } }));
  const auth = deferred();
  const initiate = deferred();
  const add = deferred();
  const stages = [];
  f.setStage((params) => {
    stages.push(params);
    return [auth.promise, initiate.promise, add.promise][stages.length - 1];
  });
  f.store.uploadMatch(0);
  assert.equal(f.store.phase, 'uploading');
  await flush();
  await f.tick(2000);
  assert.equal(f.matchCalls.length, 1);
  await flush();
  assert.equal(stages[0].stage, 'auth');
  auth.resolve({ ok: true, body: { authorization: 'test-proof' } });
  await flush();
  assert.equal(stages[1].stage, 'initiate');
  initiate.resolve({
    ok: true,
    body: { upload_id: '', 'x-bss-hash': '0123456789abcdef0123456789abcdef' },
  });
  await flush();
  assert.equal(stages[2].stage, 'add');
  assert.deepEqual(stages[2].file, {
    name,
    ext: 'flac',
    author_name: '歌手',
    hash: '0123456789abcdef0123456789abcdef',
    hash_std: HASH,
    audio_id: 555,
    album_audio_id: 666,
    size: 3,
    timelen: 60000,
  });
  add.resolve({ ok: true, body: {} });
  await flush();
  await f.tick(1);
  assert.equal(f.store.phase, 'done');
  assert.equal(f.store.statusLabel, '上传完成，成功 1，失败 0，秒传 1');
});

test('automatic matching prefers the closest duration for same-name songs', async (t) => {
  const f = fixture(t);
  const files = [
    scanRow({
      path: '/uploads/6/Artist - Song.wav',
      name: 'Artist - Song.wav',
      title: 'Song',
      artist: 'Artist',
      ext: 'wav',
      duration: 6000,
      hash: '6'.repeat(32),
    }),
    scanRow({
      path: '/uploads/10/Artist - Song.wav',
      name: 'Artist - Song.wav',
      title: 'Song',
      artist: 'Artist',
      ext: 'wav',
      duration: 10000,
      hash: '10'.repeat(32),
    }),
  ];
  const search = deferred();
  f.setSearch(() => search.promise);
  await startAutoScan(f, { files });
  await f.tick(1);
  assert.equal(f.searchCalls.length, 1);
  const longer = {
    id: '101',
    audio_id: 11,
    hash: 'candidate-long',
    title: 'Song (Live)',
    duration_ms: 10000,
    artists: [{ name: 'Artist' }],
  };
  const shorter = {
    id: '102',
    audio_id: 12,
    hash: 'candidate-short',
    title: 'Song',
    duration_ms: 7000,
    artists: [{ name: 'Artist' }],
  };
  // 两个文件共用同一关键词缓存页，各自按自身时长挑选最接近的版本
  search.resolve({ ok: true, body: { page: { items: [longer, shorter] } } });
  await flush();
  for (let i = 0; i < 4; i += 1) await f.tick(1);
  assert.equal(f.store.phase, 'uploading');
  assert.equal(f.store.files[0].match.id, '102');
  assert.equal(f.store.files[1].match.id, '101');
  f.store.stop();
});

test('business failure pauses with cooldown, resume continues after expiry', async (t) => {
  const f = fixture(t);
  const auth = deferred();
  f.setStage((params) =>
    params.stage === 'auth' ? auth.promise : Promise.resolve({ ok: true, body: {} }),
  );
  await driveToAuthStage(f, t, { candidate: searchCandidate({ audio_id: null, id: '' }) });
  auth.resolve({ ok: false, error: { kind: 'business', code: 30, message: '请求失败' } });
  await flush();
  assert.equal(f.store.phase, 'paused');
  assert.equal(f.store.errorMessage, '上传请求失败（错误码 30）');
  assert.equal(f.store.files[0].state, 'failed');
  assert.equal(f.store.files[0].error, '上传请求失败（错误码 30）');
  assert.equal(f.store.canResume, false);
  const resumeAction = f.tasks[0].registration.actions.find((action) => action.id === 'resume');
  assert.equal(resumeAction.label, '继续上传');
  assert.equal(resumeAction.disabled, true);
  assert.equal(
    f.tasks[0].registration.actions.find((action) => action.id === 'stop').label,
    '取消上传',
  );

  await f.tick(59999);
  assert.equal(f.store.canResume, false);
  await f.tick(1);
  assert.equal(f.store.canResume, true);
  assert.equal(
    f.tasks[0].registration.actions.find((action) => action.id === 'resume').disabled,
    false,
  );

  f.store.resume();
  await flush();
  assert.equal(f.store.phase, 'done');
  assert.equal(f.store.changedRevision, 0);
  assert.deepEqual(f.notices, [['warning', '上传完成，成功 0，失败 1，秒传 0']]);
  assert.equal(f.tasks[0].finishStatus, 'error');
});

test('429 and transport errors use Next pause wording and cooldown rules', async (t) => {
  const f = fixture(t);
  const first = deferred();
  f.setStage(() => first.promise);
  await driveToAuthStage(f, t);
  first.resolve({
    ok: false,
    error: { kind: 'http', code: 429, message: '音乐服务 HTTP 请求失败' },
  });
  await flush();
  assert.equal(f.store.phase, 'paused');
  assert.equal(f.store.errorMessage, '请求过于频繁，上传已暂停，请稍后继续');
  assert.equal(f.store.files[0].state, 'failed');
  assert.equal(f.store.canResume, false);
  await f.tick(60000);
  assert.equal(f.store.canResume, true);

  const f2 = fixture(t);
  const auth2 = deferred();
  f2.setStage(() => auth2.promise);
  await driveToAuthStage(f2, t);
  auth2.resolve({ ok: false, error: { kind: 'transport', message: '网络连接中断' } });
  await flush();
  assert.equal(f2.store.phase, 'paused');
  assert.equal(f2.store.errorMessage, '网络连接中断；当前文件未重试，请先刷新云盘核对');
  assert.equal(f2.store.canResume, true);
});

test('input errors fail the current row without pausing and finish to done', async (t) => {
  const f = fixture(t);
  const firstAuth = deferred();
  f.setStage(() => firstAuth.promise);
  await driveToAuthStage(f, t);
  firstAuth.resolve({ ok: false, error: { kind: 'input', message: '无效的上传分片' } });
  await flush();
  assert.equal(f.store.files[0].state, 'failed');
  assert.equal(f.store.files[0].error, '无效的上传分片');
  assert.equal(f.store.errorMessage, '无效的上传分片');
  assert.equal(f.store.phase, 'uploading');
  await f.tick(1);
  assert.equal(f.store.phase, 'done');
  assert.deepEqual(f.notices, [['warning', '上传完成，成功 0，失败 1，秒传 0']]);
});

test('verification challenge suspends request, completes without replay, and resume requires cooldown', async (t) => {
  const f = fixture(t);
  const verification = deferred();
  f.setVerification(() => verification.promise);
  let authAttempts = 0;
  const secondAuth = deferred();
  f.setStage((params) => {
    if (params.stage === 'auth') {
      authAttempts += 1;
      if (authAttempts === 1) {
        return Promise.resolve({
          ok: false,
          error: {
            kind: 'challenge',
            code: 20028,
            message: '需要完成账号安全验证',
            challenge: { event_id: 'evt-1' },
          },
        });
      }
      return secondAuth.promise;
    }
    return Promise.resolve({ ok: true, body: {} });
  });
  await driveToAuthStage(f, t);
  await flush();
  assert.equal(f.store.phase, 'paused');
  assert.equal(f.store.errorMessage, '请完成账号安全验证，再确认继续上传');
  assert.equal(f.store.files[0].state, 'uploading');
  assert.equal(f.store.canResume, false);
  assert.equal(f.verificationCalls.length, 1);
  assert.equal(f.verificationCalls[0].challenge.eventId, 'evt-1');
  assert.ok(f.verificationCalls[0].options.signal);
  assert.equal(f.store.activeRequest !== null, true);

  verification.resolve();
  await flush();
  assert.equal(f.store.errorMessage, '安全验证已完成，请确认后继续上传');
  assert.equal(f.store.files[0].state, 'pending');
  assert.equal(f.store.activeRequest, null);
  assert.equal(f.store.phase, 'paused');
  await f.tick(59999);
  assert.equal(f.store.canResume, false);
  await f.tick(1);
  assert.equal(f.store.canResume, true);
  f.store.resume();
  await flush();
  assert.equal(authAttempts, 2);
  assert.equal(f.store.files[0].state, 'uploading');
  assert.equal(f.store.phase, 'uploading');
});

test('verification rejection fails current row and keeps existing cooldown', async (t) => {
  const f = fixture(t);
  const verification = deferred();
  f.setVerification(() => verification.promise);
  f.setStage(() =>
    Promise.resolve({
      ok: false,
      error: {
        kind: 'challenge',
        message: '需要完成账号安全验证',
        challenge: { event_id: 'evt-2' },
      },
    }),
  );
  await driveToAuthStage(f, t);
  verification.reject(new Error('已取消安全验证'));
  await flush();
  assert.equal(f.store.phase, 'paused');
  assert.equal(f.store.errorMessage, '上传请求失败');
  assert.equal(f.store.files[0].state, 'failed');
  assert.equal(f.store.files[0].error, '上传请求失败');
  await f.tick(60000);
  assert.equal(f.store.canResume, true);
  f.store.resume();
  await flush();
  assert.equal(f.store.phase, 'done');
});

test('stop during add stage cancels in-flight request and marks uncertain add as changed', async (t) => {
  const f = fixture(t);
  const addPending = deferred();
  f.setStage((params) => {
    if (params.stage === 'auth')
      return Promise.resolve({ ok: true, body: { authorization: 'auth' } });
    if (params.stage === 'initiate') {
      return Promise.resolve({
        ok: true,
        body: { upload_id: 'u', external_host: 'https://bss.kugou.com' },
      });
    }
    if (params.stage === 'part') return Promise.resolve({ ok: true, body: {} });
    if (params.stage === 'complete') {
      return Promise.resolve({ ok: true, body: { 'x-bss-filename': 'stored' } });
    }
    return addPending.promise;
  });
  f.setReadPart(async () => ({ ok: true, data: Buffer.from('abc').toString('base64') }));
  await driveToAuthStage(f, t);
  await flush();
  assert.equal(f.store.files[0].state, 'uploading');
  assert.equal(f.store.phase, 'uploading');
  assert.equal(f.stageCalls[f.stageCalls.length - 1].params.stage, 'add');
  const inFlightId = f.stageCalls[f.stageCalls.length - 1].requestId;
  f.store.stop();
  assert.equal(f.store.phase, 'stopped');
  assert.equal(f.store.statusLabel, '上传已取消');
  assert.equal(f.store.files[0].state, 'cancelled');
  assert.equal(f.store.activeRequest, null);
  assert.deepEqual(f.cancelledRequests, [inFlightId]);
  assert.equal(f.store.changedRevision, 1);
  assert.equal(f.tasks[0].finishStatus, 'aborted');
  addPending.resolve({ ok: true, body: {} });
  await flush();
  assert.equal(f.store.phase, 'stopped');
  assert.equal(f.store.files[0].state, 'cancelled');
});

test('stop during scanning cancels the scan job and ignores its late result', async (t) => {
  const f = fixture(t);
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles(['/uploads/a.mp3']);
  const jobId = f.scanRequests[0].jobId;
  f.store.stop();
  assert.equal(f.store.phase, 'stopped');
  assert.equal(f.store.statusLabel, '上传已取消');
  assert.deepEqual(f.cancelScanCalls, [jobId]);
  assert.equal(f.tasks[0].finishStatus, 'aborted');
  scan.resolve({ canceled: false, files: [scanRow()], truncated: false });
  await flush();
  assert.equal(f.store.phase, 'stopped');
  assert.equal(f.store.files.length, 0);
});

test('manual search uses page size 30, dedupes artist text and enforces hash gate', async (t) => {
  const f = fixture(t);
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles(['/uploads/m.mp3'], true);
  scan.resolve({
    canceled: false,
    truncated: false,
    files: [
      scanRow({ path: '/uploads/m.mp3', name: 'm.mp3', title: 'Orig', artist: 'OrigArtist' }),
    ],
  });
  await flush();
  assert.equal(f.store.step, 'manual');
  const result = deferred();
  f.setSearch(() => result.promise);
  f.store.searchManual('Hello', 'World');
  assert.equal(f.store.searching, true);
  await f.tick(1);
  assert.equal(f.searchCalls.length, 1);
  assert.equal(f.searchCalls[0].keyword, 'Hello World');
  assert.equal(f.searchCalls[0].pageSize, 30);
  result.resolve({
    ok: true,
    body: {
      page: {
        items: [
          {
            title: 'Hello',
            hash: 'candidate-hash',
            artists: [{ id: 1, name: 'A' }, { name: 'B' }],
            album_title: 'Album',
            duration_ms: 61000,
            audio_id: 11,
            id: '22',
          },
          { title: 'No Hash', hash: '', artists: [] },
        ],
      },
    },
  });
  await flush();
  assert.equal(f.store.searching, false);
  assert.equal(f.store.candidates.length, 2);
  assert.equal(f.store.candidates[0].artist, 'A / B');
  f.store.uploadMatch(1);
  assert.equal(f.store.phase, 'idle');
  assert.equal(f.store.step, 'manual');
  f.store.uploadMatch(0);
  assert.equal(f.store.phase, 'uploading');
  assert.equal(f.store.step, 'progress');
  assert.equal(f.store.files[0].match.hash, 'candidate-hash');
  assert.equal(f.store.files[0].match.audio_id, 11);
  assert.equal(f.store.files[0].match.id, '22');
  assert.equal(f.tasks.length, 2);
  assert.equal(f.tasks[1].active, true);
});

test('manual search cache serves repeated keyword without a second request', async (t) => {
  const f = fixture(t);
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles(['/uploads/m.mp3'], true);
  scan.resolve({
    canceled: false,
    truncated: false,
    files: [scanRow({ path: '/uploads/m.mp3', name: 'm.mp3' })],
  });
  await flush();
  const result = deferred();
  f.setSearch(() => result.promise);
  f.store.searchManual('Same', 'Artist');
  await f.tick(1);
  result.resolve({ ok: true, body: { page: { items: [{ title: 'Same', hash: 'h' }] } } });
  await flush();
  assert.equal(f.searchCalls.length, 1);
  f.setSearch(async () => {
    throw new Error('cache should avoid request');
  });
  f.store.searchManual('Same', 'Artist');
  await f.tick(1);
  await flush();
  assert.equal(f.searchCalls.length, 1);
  assert.equal(f.store.candidates.length, 1);
});

test('session change resets state, cancels requests and bumps invalidation', async (t) => {
  const f = fixture(t);
  const search = deferred();
  f.setSearch(() => search.promise);
  await startAutoScan(f);
  await f.tick(1);
  assert.equal(f.searchCalls.length, 1);
  f.store.requestOpen('detail');
  assert.equal(f.store.consumeOpenRequest(), true);
  f.user.accountRevision += 1;
  await flush();
  assert.equal(f.store.phase, 'idle');
  assert.equal(f.store.step, 'pick');
  assert.equal(f.store.files.length, 0);
  assert.equal(f.store.candidates.length, 0);
  assert.equal(f.store.activeRequest, null);
  assert.equal(f.store.lookupKind, null);
  assert.equal(f.cancelledRequests.length, 1);
  assert.equal(f.store.accountInvalidatedRevision, 1);
  assert.equal(f.tasks[0].active, false);
  assert.equal(f.store.consumeOpenRequest(), false);
});

test('task view action navigates to cloud page and requests dialog open', async (t) => {
  const f = fixture(t);
  await startAutoScan(f);
  assert.equal(f.router.currentRoute.value.name, 'home');
  const viewAction = f.tasks[0].registration.actions.find((action) => action.id === 'view');
  viewAction.onClick();
  await flush();
  assert.deepEqual(f.routerPushes, [{ name: 'cloud' }]);
  assert.equal(f.store.consumeOpenRequest(), true);
  assert.equal(f.store.openRequestMode, 'detail');
});

test('requestOpen start resets idle manual state', async (t) => {
  const f = fixture(t);
  const scan = deferred();
  f.setScan(() => scan.promise);
  f.store.selectFiles(['/uploads/m.mp3'], true);
  scan.resolve({ canceled: false, truncated: false, files: [scanRow()] });
  await flush();
  assert.equal(f.store.step, 'manual');
  f.store.requestOpen('start');
  assert.equal(f.store.step, 'pick');
  assert.equal(f.store.files.length, 0);
  assert.equal(f.store.consumeOpenRequest(), true);
  assert.equal(f.store.openRequestMode, 'start');
});

test('auth expiration error triggers session expired dialog', async (t) => {
  const f = fixture(t);
  const auth = deferred();
  f.setStage(() => auth.promise);
  await driveToAuthStage(f, t);
  auth.resolve({
    ok: false,
    error: { kind: 'authentication', code: 20017, message: '账号认证无效，请重新登录' },
  });
  await flush();
  assert.equal(f.store.phase, 'paused');
  assert.equal(f.authExpiredCount, 1);
  assert.equal(f.store.errorMessage, '账号认证无效，请重新登录（错误码 20017）');
});

test('pure matching rules mirror Next keywords, rank and thresholds', () => {
  assert.deepEqual(matching.buildUploadKeywords({ title: 'Song', artist: 'Artist' }), [
    'Song Artist',
    'Song',
    'Artist Song',
  ]);
  assert.deepEqual(matching.buildUploadKeywords({ title: 'Song', artist: '' }), ['Song']);
  const exact = {
    hash: 'candidate',
    title: 'song',
    artists: [{ name: 'Artist' }],
    duration_ms: 60000,
  };
  assert.deepEqual(
    matching.bestUploadMatch({ title: 'Song (Live)', artist: 'Artist', duration: 60000 }, [exact]),
    exact,
  );
  assert.equal(
    matching.bestUploadMatch({ title: 'Song A', artist: 'Artist', duration: 60000 }, [
      {
        hash: 'other',
        title: 'Totally Different',
        artists: [{ name: 'Other' }],
        duration_ms: 180000,
      },
    ]),
    null,
  );
  assert.equal(
    matching.bestUploadMatch({ title: 'Song', artist: 'Artist', duration: 60000 }, [
      { title: 'Song', artists: [{ name: 'Artist' }], duration_ms: 60000 },
    ]),
    null,
  );
  assert.equal(
    matching.cloudApiErrorMessage(
      { kind: 'business', code: 30, message: '请求失败' },
      '上传请求失败',
    ),
    '上传请求失败（错误码 30）',
  );
  assert.equal(
    matching.cloudApiErrorMessage(
      { kind: 'challenge', message: '需要完成账号安全验证' },
      '上传请求失败',
    ),
    '需要完成账号安全验证',
  );
  assert.equal(matching.clampRetryAfter(999999), 86400);
  assert.equal(matching.clampRetryAfter(-5), 0);
});

test('cloud upload request channel injects account and device authorization', async () => {
  const requests = [];
  const api = load(
    '../src/renderer/api/cloudUpload.ts',
    {
      '@/utils/cloudUploadMatching': {},
      '@/utils/request': { buildAuthHeader: () => 'token=one; userid=7; dfid=D; KUGOU_API_MID=M' },
    },
    {
      window: {
        electron: {
          api: {
            request: async (config) => {
              requests.push(config);
              return { status: 200, body: { status: 1 } };
            },
            cancel: async () => ({ ok: true }),
          },
        },
      },
    },
  );
  await api.searchCloudUploadSongs('Song', 3, 'req-1');
  await api.matchCloudUploadHash(HASH, 'req-2');
  await api.requestCloudUploadStage({ stage: 'auth', hash: HASH }, 'req-3');
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.headers.Authorization, 'token=one; userid=7; dfid=D; KUGOU_API_MID=M');
    assert.equal(request.method, 'POST');
  }
});

test('pure matching prefers closest duration and respects identity and ties', () => {
  const target = { title: 'Song', artist: 'Artist', duration: 200000 };
  const song = (ms, artist = 'Artist') => ({
    hash: 'test',
    title: 'Song',
    duration_ms: ms,
    artists: [{ name: artist }],
  });
  const first = song(204000);
  const second = song(196000);
  const pick = (items) => matching.bestUploadMatch(target, items);
  assert.deepEqual(pick([song(200000, 'Artist & Guest'), first]), first);
  assert.deepEqual(pick([song(0), first]), first);
  assert.deepEqual(pick([first, second]), first);
  assert.deepEqual(pick([second, first]), second);
  assert.deepEqual(pick([song(244000), song(221000)]), song(221000));
  assert.equal(matching.bestUploadMatch({ ...target, duration: 0 }, [first, song(200000)]), first);
});
