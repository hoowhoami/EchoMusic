import { userSessionWatch } from './helpers/user-session.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { useVModel } from '@vueuse/core';
const { parse, compileScript } = createRequire(import.meta.url)('vue/compiler-sfc');
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
function load(path, dependencies) {
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(read(path), { loader: 'ts', format: 'cjs' }).code,
  )(
    (name) => {
      assert.ok(name in dependencies, `unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
}
const object = load('../src/shared/object.ts', {});
const session = load('../src/renderer/utils/userSession.ts', {});
const extractors = load('../src/renderer/utils/extractors.ts', { '../../shared/object': object });
const control = load('../src/renderer/tasks/taskControl.ts', {});
const scripts = Object.fromEntries(
  [['page', '../src/renderer/views/Cloud.vue']].map(([kind, path]) => {
    const { descriptor } = parse(read(path));
    return [
      kind,
      transformSync(compileScript(descriptor, { id: `cloud-${kind}` }).content, {
        loader: 'ts',
        format: 'cjs',
      }).code,
    ];
  }),
);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const flush = async () => {
  await vue.nextTick();
  await new Promise((r) => setImmediate(r));
};
const row = (id) => ({
  id: String(id),
  name: String(id),
  cloudFileId: String(id),
  hash: `hash-${id}`,
});
const page = (ids, total = ids.length) => ({
  status: 1,
  data: { list: ids.map(row), list_count: total, max_size: 100, availble_size: 40 },
});
const userState = () =>
  vue.reactive({ isLoggedIn: true, accountRevision: 0, info: { userid: 7, token: 'one' } });
const changeUser = (user, kind) => {
  if (kind === 'revision') user.accountRevision++;
  if (kind === 'token') user.info.token = 'two';
  if (kind === 'userid') user.info.userid = 8;
  if (kind === 'logout') user.isLoggedIn = false;
};
const log = { warn() {}, debug() {}, info() {}, error() {} };
function render(t, kind, deps, runtime = {}, props = {}) {
  const hooks = Object.fromEntries(
    ['onMounted', 'onActivated', 'onDeactivated', 'onBeforeUnmount'].map((key) => [key, []]),
  );
  const module = { exports: {} };
  const dependencies = {
    ...deps,
    // 列表页多了「双击 tab 回顶」，测试里不需要真实的滚动容器。
    '@/composables/useTabDoubleClickTop': {
      useTabDoubleClickTop: () => ({ onTabPointerDown() {}, onTabDoubleClick() {} }),
    },

    vue: {
      ...vue,
      ...Object.fromEntries(
        Object.entries(hooks).map(([key, list]) => [key, (fn) => list.push(fn)]),
      ),
    },
  };
  new Function(
    'require',
    'module',
    'exports',
    'window',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    scripts[kind],
  )(
    (name) => {
      if (name.endsWith('.vue')) return {};
      assert.ok(name in dependencies, `unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
    runtime,
    runtime.requestAnimationFrame,
    runtime.cancelAnimationFrame,
  );
  const scope = vue.effectScope();
  const view = scope.run(() =>
    module.exports.default.setup(props, {
      expose() {},
      emit: (_, value) => {
        props.open = value;
      },
    }),
  );
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    hooks.onBeforeUnmount.forEach((fn) => fn());
    scope.stop();
  };
  t.after(stop);
  return {
    view,
    stop,
    mount: () => hooks.onMounted.forEach((fn) => fn()),
    activate: () => hooks.onActivated.forEach((fn) => fn()),
    deactivate: () => hooks.onDeactivated.forEach((fn) => fn()),
  };
}
function pageFixture(t) {
  const user = userState(),
    notices = [],
    requests = [],
    deletes = [],
    indexCalls = [],
    progress = [];
  let metadata = async (rows) => rows;
  const metadataRequests = [];
  let get = async () => page([1]),
    remove = async () => ({ status: 1 });
  const upload = vue.reactive({
    status: 'idle',
    changedRevision: 0,
    openRequested: 0,
    requestAbort: () => {},
    dismiss: () => {},
    consumeOpenRequest: () => false,
    requestOpen: () => {},
  });
  const f = render(t, 'page', {
    '@/components/ui/tooltip': { vTooltip: {} },
    '@/api/user': {
      getUserCloud: (...args) => {
        requests.push(args);
        return get(...args);
      },
      deleteCloudSongs: (...args) => {
        deletes.push(args);
        return remove(...args);
      },
    },
    '@/stores/user': { useUserStore: () => user },
    '@/stores/cloudUpload': { useCloudUploadStore: () => upload },
    '@/stores/toast': {
      useToastStore: () =>
        new Proxy(
          {},
          {
            get:
              (_, method) =>
              (...args) =>
                notices.push([method, ...args]),
          },
        ),
    },
    ...Object.fromEntries(
      ['playlist', 'player', 'setting', 'theme'].map((key) => [
        `@/stores/${key}`,
        { [`use${key[0].toUpperCase() + key.slice(1)}Store`]: () => ({}) },
      ]),
    ),
    '@/utils/watchUserSession': userSessionWatch,
    '@/utils/userSession': session,
    '@/utils/logger': log,
    '@/services/songMetadata': {
      completeSongMetadata: (rows, isCurrent) => {
        metadataRequests.push({ rows, isCurrent });
        return metadata(rows, isCurrent);
      },
    },

    '@/utils/cover': { createThemedIconCoverUrl: () => '' },
    '@/utils/mappers': { mapCloudSong: (value) => value },
    '@/utils/playback': { replaceQueueAndPlay: async () => true },
    '@/utils/songList': { sortSongs: (value) => value, filterSongsByQuery: (value) => value },
    '@/composables/useStickyTabsLayout': { useStickyTabsLayout: () => ({}) },
    '@/icons': {},
    '@/services/cloudAudioIndex': {
      clearCloudAudioIndex: () => indexCalls.push('clear'),
      refreshCloudAudioIndex: async () => indexCalls.push('refresh'),
    },
  });
  return {
    ...f,
    user,
    upload,
    notices,
    requests,
    deletes,
    indexCalls,
    progress,
    metadataRequests,
    metadata: (fn) => {
      metadata = fn;
    },
    get: (fn) => {
      get = fn;
    },
    remove: (fn) => {
      remove = fn;
    },
  };
}
test('cloud artwork completes accepted pages in the background without blocking paging', async (t) => {
  const f = pageFixture(t);
  const gates = [];
  f.metadata((rows) => {
    const gate = deferred();
    gates.push({ gate, rows });
    return gate.promise;
  });
  f.get(async (n) => (n === 1 ? page([1], 3) : page([1, 2], 3)));
  await f.view.loadCloud();
  await flush();
  assert.equal(f.view.loading.value, false);
  assert.equal(f.view.hasMore.value, false);
  assert.equal(gates.length, 2);
  assert.equal(f.requests.length, 2);
  const original = f.view.songs.value[0];
  gates[1].gate.resolve(gates[1].rows.map((song) => ({ ...song, coverUrl: 'second' })));
  gates[0].gate.resolve(gates[0].rows.map((song) => ({ ...song, coverUrl: 'first' })));
  await flush();
  assert.deepEqual(
    f.view.songs.value.map((song) => [song.id, song.coverUrl]),
    [
      ['1', 'first'],
      ['1_2', 'second'],
      ['2', 'second'],
    ],
  );
  assert.notEqual(f.view.songs.value[0], original, 'shallowRef rows must invalidate card props');
});

for (const kind of ['revision', 'token', 'logout', 'unmount', 'deactivate', 'refresh', 'remove']) {
  test(`cloud metadata cannot patch stale or deleted rows after ${kind}`, async (t) => {
    const f = pageFixture(t),
      gate = deferred();
    let original;
    f.metadata((rows) => {
      original ??= rows;
      return rows === original ? gate.promise : Promise.resolve(rows);
    });
    await f.view.loadCloud();
    if (kind === 'unmount') f.stop();
    else if (kind === 'deactivate') f.deactivate();
    else if (kind === 'refresh') {
      f.get(async () => page([9]));
      await f.view.loadCloud();
    } else if (kind === 'remove') f.view.songs.value = [];
    else changeUser(f.user, kind);
    gate.resolve(original.map((song) => ({ ...song, coverUrl: 'stale' })));
    await flush();
    assert.equal(
      f.view.songs.value.some((song) => song.coverUrl === 'stale'),
      false,
    );
    if (kind === 'remove') assert.equal(f.view.songs.value.length, 0);
  });
}

test('optional cloud metadata failure preserves the loaded list and error state', async (t) => {
  const f = pageFixture(t);
  f.metadata(async () => {
    throw new Error('metadata unavailable');
  });
  await f.view.loadCloud();
  await flush();
  assert.equal(f.view.songs.value[0].id, '1');
  assert.equal(f.view.loadError.value, '');
});

for (const batch of [false, true]) {
  test(`metadata replacement preserves ${batch ? 'batch selection' : 'open deletion dialog'} ownership`, async (t) => {
    const f = pageFixture(t),
      gate = deferred();
    let rows;
    f.metadata((songs) => {
      rows = songs;
      return gate.promise;
    });
    await f.view.loadCloud();
    const selected = f.view.songs.value[0];
    if (!batch) f.view.openDeleteCloudSongDialog(selected);
    gate.resolve(rows.map((song) => ({ ...song, coverUrl: 'new' })));
    await flush();
    if (batch) await f.view.handleBatchDeleteCloudSongs([selected]);
    else await f.view.confirmDeleteCloudSong();
    assert.equal(f.deletes.length, 1);
  });
}
for (const kind of ['revision', 'token', 'userid', 'logout', 'unmount', 'deactivate']) {
  test(`round16: cloud initial page discards results after ${kind}`, async (t) => {
    const f = pageFixture(t),
      old = deferred();
    f.get(() => old.promise);
    const operation = f.view.loadCloud();
    f.get(async () => page([9]));
    if (kind === 'unmount') f.stop();
    else if (kind === 'deactivate') f.deactivate();
    else changeUser(f.user, kind);
    old.resolve(page([1], 2));
    await operation;
    await flush();
    const reloaded = ['revision', 'token', 'userid'].includes(kind);
    assert.deepEqual(
      f.view.songs.value.map((v) => v.id),
      reloaded ? ['9'] : [],
    );
    assert.equal(f.indexCalls.filter((v) => v === 'refresh').length, reloaded ? 1 : 0);
  });
  test(`round16: cloud background paging yields to ${kind} before requesting another page`, async (t) => {
    const f = pageFixture(t),
      old = deferred();
    f.get((pageNumber) => (pageNumber === 1 ? Promise.resolve(page([1], 3)) : old.promise));
    await f.view.loadCloud();
    f.get(async () => page([9]));
    if (kind === 'unmount') f.stop();
    else if (kind === 'deactivate') f.deactivate();
    else changeUser(f.user, kind);
    old.resolve(page([2], 3));
    await flush();
    assert.equal(f.requests.length, ['revision', 'token', 'userid'].includes(kind) ? 3 : 2);
    assert.equal(
      f.view.songs.value.some((v) => v.id === '2'),
      false,
    );
  });
}
test('round16: current successful cloud load deduplicates IDs and fills remaining pages', async (t) => {
  const f = pageFixture(t);
  f.get(async (n) => (n === 1 ? page([1], 3) : page([1, 2], 3)));
  await f.view.loadCloud();
  await flush();
  assert.deepEqual(
    f.view.songs.value.map((v) => v.id),
    ['1', '1_2', '2'],
  );
  assert.equal(f.view.hasMore.value, false);
});
test('round16: stale cloud refresh success or error cannot replace a newer snapshot', async (t) => {
  for (const error of [false, true]) {
    const f = pageFixture(t),
      old = deferred();
    f.get(() => old.promise);
    const first = f.view.loadCloud();
    f.get(async () => page([2]));
    await f.view.loadCloud();
    if (error) old.reject(new Error('old'));
    else old.resolve(page([1]));
    await first;
    assert.deepEqual(
      f.view.songs.value.map((v) => v.id),
      ['2'],
    );
  }
});
test('round16: background failure preserves page and retries the same next page', async (t) => {
  const f = pageFixture(t);
  f.get(async (n) => {
    if (n === 1) return page([1], 2);
    throw new Error('offline');
  });
  await f.view.loadCloud();
  await flush();
  assert.equal(f.view.currentPage.value, 1);
  assert.equal(f.view.hasMore.value, true);
  f.get(async () => page([2], 2));
  assert.equal(typeof f.view.retryCloud, 'function');
  f.view.retryCloud();
  await flush();
  assert.deepEqual(
    f.requests.map((v) => v[0]),
    [1, 2, 2],
  );
  assert.deepEqual(
    f.view.songs.value.map((v) => v.id),
    ['1', '2'],
  );
});
test('round16: an empty later cloud page terminates outdated total without looping', async (t) => {
  const f = pageFixture(t);
  f.get(async (n) => (n === 1 ? page([1], 10) : page([], 10)));
  await f.view.loadCloud();
  await flush();
  assert.equal(f.requests.length, 2);
  assert.equal(f.view.hasMore.value, false);
});
test('round16: cloud profile object replacement keeps cache and in-flight work', async (t) => {
  const f = pageFixture(t),
    read = deferred();
  f.get(() => read.promise);
  const operation = f.view.loadCloud();
  f.user.info = { ...f.user.info, nickname: 'profile' };
  read.resolve(page([1]));
  await operation;
  await flush();
  assert.equal(f.requests.length, 1);
  assert.equal(f.view.songs.value.length, 1);
});
test('round16: cloud session replacement reloads once and old finally cannot release fresh loading', async (t) => {
  const f = pageFixture(t),
    old = deferred(),
    current = deferred();
  f.get(() => old.promise);
  const operation = f.view.loadCloud();
  f.get(() => current.promise);
  changeUser(f.user, 'revision');
  await flush();
  old.resolve(page([1]));
  await operation;
  assert.equal(f.view.loading.value, true);
  current.resolve(page([2]));
  await flush();
  assert.equal(f.requests.length, 2);
  assert.equal(f.view.loading.value, false);
});
for (const kind of ['revision', 'token', 'logout', 'unmount', 'deactivate']) {
  for (const batch of [false, true]) {
    test(`round16: ${batch ? 'batch' : 'single'} cloud deletion cannot update a replaced ${kind} view`, async (t) => {
      const f = pageFixture(t);
      await f.view.loadCloud();
      const read = deferred();
      f.remove(() => read.promise);
      const song = f.view.songs.value[0];
      let operation;
      if (batch)
        operation = f.view.handleBatchDeleteCloudSongs([song], (...args) => f.progress.push(args));
      else {
        f.view.openDeleteCloudSongDialog(song);
        operation = f.view.confirmDeleteCloudSong();
      }
      if (kind === 'unmount') f.stop();
      else if (kind === 'deactivate') f.deactivate();
      else changeUser(f.user, kind);
      read.resolve({ status: 1 });
      await operation;
      assert.deepEqual(f.notices, []);
      assert.equal(f.requests.length, ['revision', 'token'].includes(kind) ? 2 : 1);
      if (batch) assert.equal(f.progress.length, 1);
    });
  }
}
test('round16: cloud single delete uses actual file ID, removes a reactive target and refreshes', async (t) => {
  const f = pageFixture(t);
  await f.view.loadCloud();
  f.view.openDeleteCloudSongDialog(f.view.songs.value[0]);
  f.get(async () => page([]));
  await f.view.confirmDeleteCloudSong();
  await flush();
  assert.equal(f.deletes[0][0][0].cloudFileId, '1');
  assert.equal(f.view.songs.value.length, 0);
  assert.equal(f.notices.length, 1);
  assert.equal(f.view.deletingCloudSong.value, false);
});
test('round16: hash-only and stale retained cloud rows cannot submit deletion', async (t) => {
  const f = pageFixture(t);
  await f.view.loadCloud();
  const old = f.view.songs.value[0];
  assert.equal(f.view.canDeleteCloudSong({ hash: 'old' }), false);
  f.view.songs.value = [row(2)];
  f.view.openDeleteCloudSongDialog(old);
  await f.view.confirmDeleteCloudSong();
  await assert.rejects(f.view.handleBatchDeleteCloudSongs([old]));
  assert.equal(f.deletes.length, 0);
});
function apiFixture() {
  const calls = [];
  let reply = async () => ({ status: 1 });
  const request = {
    get: (...args) => {
      calls.push(['get', ...args]);
      return reply(...args);
    },
    post: (...args) => {
      calls.push(['post', ...args]);
      return reply(...args);
    },
  };
  const api = load('../src/renderer/api/user.ts', {
    '@/utils/request': request,
  });
  return {
    api,
    calls,
    reply: (fn) => {
      reply = fn;
    },
  };
}
test('round16: cloud deletion API sends only supported file IDs and aligns album IDs', async () => {
  const f = apiFixture();
  await f.api.deleteCloudSongs([
    { cloudFileId: '12', albumAudioId: '22' },
    { hash: 'unsupported' },
    { cloudFileId: 13 },
    { cloudFileId: '00' },
  ]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], [
    'get',
    '/user/cloud/del',
    { params: { fileids: ['12', '13'], album_audio_ids: ['22', 0] } },
  ]);
});
test('round16: hash-only cloud deletion fails before sending a request', async () => {
  const f = apiFixture();
  await assert.rejects(f.api.deleteCloudSongs([{ hash: 'unsupported' }]), /文件标识/);
  assert.equal(f.calls.length, 0);
});
test('round16: cloud API errors retain upstream readable messages', async () => {
  const f = apiFixture();
  f.reply(async () => ({ status: 0, msg: 'quota reached' }));
  await assert.rejects(f.api.deleteCloudSongs([{ cloudFileId: '1' }]), /quota reached/);
});
function indexFixture() {
  const user = userState(),
    calls = [];
  let reply = async () => ({ status: 1, data: { list: [], list_count: 0 } });
  const api = load('../src/renderer/services/cloudAudioIndex.ts', {
    '@/api/user': {
      getUserCloud: (...args) => {
        calls.push(args);
        return reply(...args);
      },
    },
    '@/stores/user': { useUserStore: () => user },

    '@/utils/mappers': { mapCloudSong: (value) => value },
    '@/utils/logger': log,
  });
  const body = (hash, total = 1) => ({
    status: 1,
    data: { list: [{ cloudAudioSource: { hash } }], list_count: total },
  });
  return {
    user,
    api,
    calls,
    body,
    reply: (fn) => {
      reply = fn;
    },
  };
}
test('round16: a failed later index page does not replace the old complete index', async () => {
  const f = indexFixture();
  f.reply(async () => f.body('old'));
  await f.api.refreshCloudAudioIndex();
  f.reply(async (page) =>
    page === 1 ? f.body('partial', 2) : Promise.reject(new Error('network')),
  );
  await f.api.refreshCloudAudioIndex(true);
  assert.equal((await f.api.getCloudAudioSourceForSong({ hash: 'old' }))?.hash, 'old');
  assert.equal(await f.api.getCloudAudioSourceForSong({ hash: 'partial' }), null);
});
for (const stage of ['success', 'failure', 'delay', 'before']) {
  test(`round16: automatic matching stops stale keyword searches after ${stage}`, async () => {
    const pending = deferred();
    let current = stage !== 'before';
    const calls = [],
      timers = [];
    const module = { exports: {} };
    const code = transformSync(read('../src/renderer/utils/songMatching.ts'), {
      loader: 'ts',
      format: 'cjs',
    }).code;
    const deps = {
      '@/api/search': {
        search: async (...args) => {
          calls.push(args);
          if (stage === 'delay') return { data: { lists: [] } };
          return pending.promise;
        },
      },
      '@/utils/mappers': { mapSearchSong: (value) => value },
      '@/utils/logger': log,
    };
    new Function('require', 'module', 'exports', 'setTimeout', code)(
      (name) => {
        assert.ok(name in deps, name);
        return deps[name];
      },
      module,
      module.exports,
      (fn) => {
        timers.push(fn);
        return 1;
      },
    );
    const operation = module.exports.findBestMatch(
      { title: 'Song', artist: 'Artist', duration: 60 },
      { isCurrent: () => current, delayBetweenSearches: true },
    );
    await flush();
    current = false;
    if (stage === 'failure') pending.reject(new Error('old'));
    else pending.resolve({ data: { lists: [] } });
    for (let i = 0; i < 12; i++) {
      await flush();
      timers.splice(0).forEach((fn) => fn());
    }
    assert.equal(await operation, null);
    assert.equal(calls.length, stage === 'before' ? 0 : 1);
  });
}
