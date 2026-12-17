import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { useVModel } from '@vueuse/core';

const { parse, compileScript } = createRequire(import.meta.url)('vue/compiler-sfc');

function compileDialogScript() {
  const source = readFileSync(
    new URL('../src/renderer/components/music/CloudUploadDialog.vue', import.meta.url),
    'utf8',
  );
  const { descriptor } = parse(source);
  return transformSync(compileScript(descriptor, { id: 'cloud-upload-dialog' }).content, {
    loader: 'ts',
    format: 'cjs',
  }).code;
}

const dialogScript = compileDialogScript();
const flush = async () => {
  await vue.nextTick();
  await Promise.resolve();
};

function fixture(t, storeOverrides = {}) {
  const hooks = Object.fromEntries(['onBeforeUnmount'].map((key) => [key, []]));
  const calls = {
    dismiss: 0,
    reset: 0,
    stop: 0,
    resume: 0,
    selectFiles: [],
    selectFolder: [],
    searchManual: [],
    uploadMatch: [],
  };
  const user = vue.reactive({ isLoggedIn: true });
  const setting = vue.reactive({ cloudUploadBackgroundConfirmDismissed: false });
  const notices = [];
  const store = vue.reactive({
    step: 'pick',
    phase: 'idle',
    busy: false,
    paused: false,
    canResume: true,
    searching: false,
    files: [],
    candidates: [],
    manualFile: { title: '', artist: '', album: '', name: '', size: 0 },
    errorMessage: '',
    statusLabel: '',
    progress: 0,
    completedCount: 0,
    total: 0,
    accountInvalidatedRevision: 0,
    isFileMatched: () => false,
    dismiss() {
      calls.dismiss += 1;
    },
    reset() {
      calls.reset += 1;
    },
    stop() {
      calls.stop += 1;
    },
    resume() {
      calls.resume += 1;
    },
    selectFiles(paths, manual) {
      calls.selectFiles.push({ paths, manual });
    },
    selectFolder(folder) {
      calls.selectFolder.push(folder);
    },
    searchManual(title, artist) {
      calls.searchManual.push({ title, artist });
    },
    uploadMatch(index) {
      calls.uploadMatch.push(index);
    },
    ...storeOverrides,
  });
  const cloud = {
    pickUploadFiles: async (mode, multi) => {
      calls.pick = { mode, multi };
      return { canceled: false, paths: ['/uploads/a.mp3'] };
    },
  };
  const runtime = {
    window: { electron: { cloud } },
  };
  const dependencies = {
    vue: {
      ...vue,
      onBeforeUnmount: (fn) => hooks.onBeforeUnmount.push(fn),
    },
    '@vueuse/core': { useVModel },
    '@iconify/vue': {},
    '@/icons': {},
    '@/stores/user': { useUserStore: () => user },
    '@/stores/setting': { useSettingStore: () => setting },
    '@/stores/toast': {
      useToastStore: () => ({
        danger: (message) => notices.push(['danger', message]),
        warning: (message) => notices.push(['warning', message]),
      }),
    },
    '@/stores/cloudUpload': { useCloudUploadStore: () => store },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', dialogScript)(
    (name) => {
      if (name.endsWith('.vue')) return {};
      assert.ok(name in dependencies, `unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
    runtime.window,
  );
  const props = vue.reactive({ open: true });
  const scope = vue.effectScope();
  const view = scope.run(() =>
    module.exports.default.setup(props, {
      expose() {},
      emit: (_event, value) => {
        props.open = value;
      },
    }),
  );
  t.after(() => scope.stop());
  return { view, props, store, setting, calls, notices };
}

test('closing while busy asks for background confirmation unless muted', async (t) => {
  const f = fixture(t);
  f.store.busy = true;
  f.store.phase = 'uploading';
  f.view.requestLeave();
  await flush();
  assert.equal(f.view.showBackgroundConfirm.value, true);
  assert.equal(f.props.open, true);
  assert.equal(f.calls.dismiss, 0);

  // 留在本页
  f.view.cancelBackgroundUpload();
  await flush();
  assert.equal(f.view.showBackgroundConfirm.value, false);
  assert.equal(f.props.open, true);

  // 再次打开确认，勾选后确认
  f.view.requestLeave();
  f.view.backgroundDraft.value = true;
  f.view.confirmBackgroundUpload();
  await flush();
  assert.equal(f.setting.cloudUploadBackgroundConfirmDismissed, true);
  assert.equal(f.view.showBackgroundConfirm.value, false);
  assert.equal(f.props.open, false);
  assert.equal(f.calls.dismiss, 1);
});

test('closing when muted or idle closes immediately and dismisses store', async (t) => {
  const f = fixture(t);
  f.setting.cloudUploadBackgroundConfirmDismissed = true;
  f.store.busy = true;
  f.view.requestLeave();
  await flush();
  assert.equal(f.view.showBackgroundConfirm.value, false);
  assert.equal(f.props.open, false);
  assert.equal(f.calls.dismiss, 1);

  const f2 = fixture(t);
  f2.store.busy = false;
  f2.view.requestLeave();
  await flush();
  assert.equal(f2.props.open, false);
  assert.equal(f2.calls.dismiss, 1);
});

test('account invalidation force closes main and background dialogs', async (t) => {
  const f = fixture(t);
  f.store.busy = true;
  f.view.requestLeave();
  await flush();
  assert.equal(f.view.showBackgroundConfirm.value, true);
  f.store.accountInvalidatedRevision += 1;
  await flush();
  assert.equal(f.view.showBackgroundConfirm.value, false);
  assert.equal(f.props.open, false);
});

test('manual step seeds form fields and keeps results hidden after edits', async (t) => {
  const f = fixture(t);
  assert.equal(f.store.step, 'pick');
  f.store.step = 'manual';
  f.store.manualFile = {
    title: 'Seeded Title',
    artist: 'Seeded Artist',
    album: 'Seeded Album',
    name: 'song.mp3',
    size: 1024 * 1024,
  };
  await flush();
  assert.equal(f.view.manualTitle.value, 'Seeded Title');
  assert.equal(f.view.manualArtist.value, 'Seeded Artist');
  assert.equal(f.view.manualAlbum.value, 'Seeded Album');

  f.view.handleManualSearch();
  assert.deepEqual(f.calls.searchManual, [{ title: 'Seeded Title', artist: 'Seeded Artist' }]);
  assert.equal(f.view.manualShowResults.value, true);
  f.view.handleManualInput();
  assert.equal(f.view.manualShowResults.value, false);
  assert.equal(f.view.manualEditable.value, true);

  f.store.paused = true;
  assert.equal(f.view.manualEditable.value, false);
});

test('pick handlers call picker and delegate to store selection actions', async (t) => {
  const f = fixture(t);
  await f.view.pickAndStart('file');
  assert.deepEqual(f.calls.pick, { mode: 'file', multi: true });
  assert.deepEqual(f.calls.selectFiles, [{ paths: ['/uploads/a.mp3'], manual: false }]);

  await f.view.pickAndStart('manual');
  assert.deepEqual(f.calls.pick, { mode: 'file', multi: false });
  assert.deepEqual(f.calls.selectFiles[1], { paths: ['/uploads/a.mp3'], manual: true });

  await f.view.pickAndStart('folder');
  assert.deepEqual(f.calls.pick, { mode: 'folder', multi: false });
  assert.deepEqual(f.calls.selectFolder, ['/uploads/a.mp3']);
});

test('row labels mirror Next upload states', (t) => {
  const f = fixture(t, { isFileMatched: () => true });
  const row = (state) => ({ state, instant: false, error: '', title: '', name: '' });
  assert.equal(
    f.view.rowStateLabel({ ...row('success'), instant: false, match: {} }),
    '成功 · 已关联曲库',
  );
  assert.equal(
    f.view.rowStateLabel({ ...row('success'), instant: true, match: {} }),
    '秒传成功 · 已关联曲库',
  );
  assert.equal(f.view.rowStateLabel(row('failed')), '失败');
  assert.equal(f.view.rowStateLabel(row('matching')), '匹配中');
  assert.equal(f.view.rowStateLabel(row('uploading')), '上传中');
  assert.equal(f.view.rowStateLabel(row('cancelled')), '已取消');
  assert.equal(f.view.rowStateLabel(row('pending')), '等待中');
  assert.equal(f.view.formatDurationMs(61000), '1:01');
  assert.equal(f.view.formatDurationMs(0), '--:--');
});
