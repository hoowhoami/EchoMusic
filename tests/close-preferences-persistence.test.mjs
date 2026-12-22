import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { transformSync } from 'esbuild';
import * as pinia from 'pinia';
import * as vue from 'vue';
import * as persistence from '../src/shared/storePersistence.ts';

const nodeRequire = createRequire(import.meta.url);
const compile = (path) =>
  transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
const compiled = {
  app: compile('../src/shared/app.ts'),
  storage: compile('../src/main/storage/settings.ts'),
  backup: compile('../src/main/settingsBackup.ts'),
  portable: compile('../src/shared/settingsBackup.ts'),
  network: compile('../src/shared/portableNetworkSettings.ts'),
  objectSafety: compile('../src/shared/objectSafety.ts'),
  persistence: compile('../src/shared/storePersistence.ts'),
  logging: compile('../src/shared/logging.ts'),
  renderer: compile('../src/renderer/stores/setting.ts'),
  sqlitePersist: compile('../src/renderer/stores/sqlitePersist.ts'),
};

function setup({ saved, imported = {}, platform = 'darwin' } = {}) {
  const data = new Map(
    saved
      ? [
          ['main:settings', saved],
          ['pinia:setting', saved],
        ]
      : [],
  );
  const writes = [];
  const kv = {
    get: (key) => data.get(key) ?? null,
    set: (key, value) => {
      data.set(key, value);
      writes.push({ key, value });
    },
  };
  const archive = gzipSync(
    JSON.stringify({
      format: 'echomusic-settings-backup',
      version: 1,
      includes: { settings: true, plugins: false },
      settings: imported,
    }),
  );
  const mocks = {
    '../windowSizing': { MAIN_WINDOW_DEFAULT_SIZE: { width: 1150, height: 750 } },
    // 设置存储依赖的调试端口工具，本测试只验证关闭偏好，给最小默认值桩
    '../../shared/devTools': {
      DEFAULT_DEVTOOLS_DEBUG_PORT: 9223,
      MIN_DEVTOOLS_DEBUG_PORT: 1024,
      MAX_DEVTOOLS_DEBUG_PORT: 65535,
      normalizeDevToolsDebugPort: (value) => Number(value) || 9223,
      parseDevToolsDebugPort: () => null,
    },
    '../../shared/windowBackground': { DEFAULT_WINDOW_BACKGROUND: {} },
    // 壁纸设置与关闭偏好无关，测试只需字段存在，给最小默认值桩。
    '../../shared/wallpaper': {
      DEFAULT_WALLPAPER_SETTINGS: {},
      normalizeWallpaperSettings: (value) => value ?? {},
    },
    // taskbar 歌词设置与关闭偏好无关，测试只需字段存在，给空默认值桩
    '../../shared/taskbar': {
      DEFAULT_TASKBAR_LYRIC_SETTINGS: {},
      normalizeTaskbarLyricSettings: (value) => value ?? {},
    },
    '../../shared/desktopLyric': { DEFAULT_DESKTOP_LYRIC_SETTINGS: {} },
    './kv': { getKvStorage: () => kv },
    './storage/kv': { getKvStorage: () => kv },
    './logger': { warn() {}, error() {} },
    // 备份模块改用 dialogHost 统一弹窗；这里直接返回测试预置的备份文件路径
    './ipc/dialogHost': {
      showOpenDialogSafely: async () => ({ canceled: false, filePaths: ['/test/backup'] }),
      showSaveDialogSafely: async () => ({ canceled: true }),
      showMessageBoxSafely: async () => ({ response: 0 }),
    },
    './plugins': {},
    './plugins/sqlite': {},
    './plugins/webServer': {},
    '../shared/settingsBackupValidation': {},
    electron: {
      app: {},
      BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
      dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: ['/test/backup'] }),
      },
    },
    'fs/promises': {
      stat: async () => ({ isFile: () => true, size: archive.byteLength }),
      readFile: async () => archive,
    },
  };
  const evaluate = (code) => {
    const module = { exports: {} };
    new Function('require', 'module', 'process', code)(
      (id) => {
        if (Object.hasOwn(mocks, id)) return mocks[id];
        if (['crypto', 'fs', 'path', 'util', 'zlib'].includes(id)) return nodeRequire(id);
        throw new Error(`Unexpected dependency: ${id}`);
      },
      module,
      { platform },
    );
    return module.exports;
  };
  mocks['../../shared/app'] = mocks['../shared/app'] = evaluate(compiled.app);
  mocks['../../shared/logging'] = mocks['../shared/logging'] = evaluate(compiled.logging);
  mocks['./objectSafety'] = mocks['../shared/objectSafety'] = evaluate(compiled.objectSafety);
  mocks['./portableNetworkSettings'] = evaluate(compiled.network);
  mocks['../shared/storePersistence'] = evaluate(compiled.persistence);
  mocks['../shared/settingsBackup'] = evaluate(compiled.portable);
  const storage = evaluate(compiled.storage);
  mocks['./storage/settings'] = storage;
  return {
    storage,
    backup: evaluate(compiled.backup),
    portable: mocks['../shared/settingsBackup'],
    data,
    writes,
  };
}

function settingModule(platform) {
  const module = { exports: {} };
  const dependencies = {
    pinia: { defineStore: (_id, options) => options },
    '../plugins/titlebar': { emptyTitlebarLayout: () => ({}) },
    '../layouts/playerBarActions': { emptyPlayerBarLayout: () => ({}) },
    '../layouts/sidebarLayout': { emptySidebarLayout: () => ({}) },
    '../../shared/miniPlayer': { DEFAULT_MINI_LYRIC_STYLE: {} },
    '../../shared/network': { DEFAULT_NETWORK_SETTINGS: {} },
  };
  const win = platform ? { electron: { platform } } : undefined;
  // 只替换无关依赖，使用真实设置默认值和持久化配置。
  new Function('require', 'module', 'exports', 'window', compiled.renderer)(
    (id) => dependencies[id] ?? {},
    module,
    module.exports,
    win,
  );
  return module.exports;
}

function settingOptions(platform) {
  return settingModule(platform).useSettingStore;
}

test('域名亲和性在 Windows/Linux 默认开启、macOS 默认关闭，MV 音频回退仍默认关闭', () => {
  const mod = settingModule();
  assert.equal(mod.resolveDefaultDomainAffinityEnabled('win32'), true);
  assert.equal(mod.resolveDefaultDomainAffinityEnabled('linux'), true);
  assert.equal(mod.resolveDefaultDomainAffinityEnabled('darwin'), false);
  const defaults = settingOptions('win32').state();
  assert.equal(defaults.domainAffinityEnabled, true);
  assert.equal(defaults.mvAudioFallbackEnabled, false);
  const macDefaults = settingOptions('darwin').state();
  assert.equal(macDefaults.domainAffinityEnabled, false, 'macOS 默认关闭域名亲和性');
});

test('域名亲和性兼容旧设置并持久化开关的两种状态', async (t) => {
  let saved = { autoNext: true };
  const timers = new Map();
  const instances = [];
  const scopes = [];
  const window = {
    setTimeout: (fn) => {
      timers.set(1, fn);
      return 1;
    },
    clearTimeout: (id) => timers.delete(id),
    electron: {
      storage: {
        getKv: async (key) => {
          assert.equal(key, 'pinia:setting');
          return saved;
        },
        setKv: async (key, value) => {
          assert.equal(key, 'pinia:setting');
          saved = value;
        },
      },
    },
  };
  const dependencies = {
    vue: {
      ...vue,
      effectScope: (detached) => {
        const scope = vue.effectScope(detached);
        scopes.push(scope);
        return scope;
      },
    },
    '../../shared/storePersistence': persistence,
    '@/utils/logger': { warn() {} },
    '@/utils/windowSurface': { isWallpaperSurface: () => false },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', compiled.sqlitePersist)(
    (id) => dependencies[id] ?? {},
    module,
    module.exports,
    window,
  );
  const plugin = module.exports;
  const useStore = pinia.defineStore('setting', settingOptions());
  t.after(() => {
    scopes.forEach((scope) => scope.stop());
    instances.forEach((instance) => pinia.disposePinia(instance));
  });
  const restart = async () => {
    const instance = pinia.createPinia().use(plugin.sqlitePersistPlugin);
    instances.push(instance);
    vue.createApp({}).use(instance);
    const store = useStore(instance);
    await plugin.waitForSqlitePersistHydration();
    return store;
  };
  let store = await restart();
  assert.equal(store.domainAffinityEnabled, true, '旧设置缺少新字段时保留默认开启');
  assert.equal(store.autoNext, true, '保留旧设置');
  for (const enabled of [false, true]) {
    store.domainAffinityEnabled = enabled;
    await vue.nextTick();
    const pending = [...timers.values()];
    timers.clear();
    pending.forEach((fn) => fn());
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(saved.domainAffinityEnabled, enabled);
    store = await restart();
    assert.equal(store.domainAffinityEnabled, enabled, '重建设置存储后恢复用户选择');
  }
  store.domainAffinityEnabled = false;
  store.$reset();
  assert.equal(store.domainAffinityEnabled, true, '重置设置后恢复默认开启');
});

test('设置备份导出和导入保留域名亲和性开关', async () => {
  for (const enabled of [false, true]) {
    const e = setup({ imported: { domainAffinityEnabled: enabled } });
    assert.deepEqual(e.portable.sanitizePortableAppSettings({ domainAffinityEnabled: enabled }), {
      domainAffinityEnabled: enabled,
    });
    const inspection = await e.backup.inspectSettingsBackup();
    assert.equal(inspection.ok, true, inspection.error);
    const result = await e.backup.importSettingsBackup({
      token: inspection.token,
      settings: true,
      plugins: false,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(e.data.get('pinia:setting').domainAffinityEnabled, enabled);
  }
});

const pickPreferences = ({ closeBehavior, hideDockInBackground, hideMenuBarInBackground }) => ({
  closeBehavior,
  hideDockInBackground,
  hideMenuBarInBackground,
});

test('main storage defaults missing flags and rejects malformed saved values', () => {
  const e = setup({
    saved: { closeBehavior: 'unknown', hideDockInBackground: 'true', hideMenuBarInBackground: 1 },
  });
  assert.deepEqual(pickPreferences(e.storage.getMainAppSettings()), {
    closeBehavior: 'tray',
    hideDockInBackground: false,
    hideMenuBarInBackground: false,
  });
  assert.deepEqual(pickPreferences(setup().storage.getMainAppSettings()), {
    closeBehavior: 'tray',
    hideDockInBackground: false,
    hideMenuBarInBackground: false,
  });
});

test('main storage writes all close preferences atomically without replacing unrelated settings', () => {
  const e = setup({ saved: { theme: 'dark', rememberWindowSize: false } });
  const preferences = {
    closeBehavior: 'tray',
    hideDockInBackground: true,
    hideMenuBarInBackground: false,
  };
  e.storage.setMainClosePreferences(preferences);
  assert.equal(e.writes.length, 1);
  assert.deepEqual(pickPreferences(e.storage.getMainAppSettings()), preferences);
  assert.equal(e.storage.getMainAppSettings().theme, 'dark');
  assert.equal(e.storage.getMainAppSettings().rememberWindowSize, false);
});

test('renderer normalizes preferences and sends both icon switches with the close behavior', () => {
  const shared = { exports: {} };
  new Function('module', compiled.app)(shared);
  const renderer = { exports: {} };
  const sends = [];
  new Function('require', 'module', 'window', compiled.renderer)(
    (id) => {
      if (id === 'pinia') return { defineStore: (_name, options) => options };
      if (id === '../../shared/app') return shared.exports;
      return {};
    },
    renderer,
    { electron: { ipcRenderer: { send: (...args) => sends.push(args) } } },
  );
  const store = {
    closeBehavior: 'tray',
    hideDockInBackground: true,
    hideMenuBarInBackground: 'true',
    $patch(preferences) {
      Object.assign(this, preferences);
    },
  };
  renderer.exports.useSettingStore.actions.syncCloseBehavior.call(store);
  assert.deepEqual(pickPreferences(store), {
    closeBehavior: 'tray',
    hideDockInBackground: true,
    hideMenuBarInBackground: false,
  });
  assert.deepEqual(sends, [
    [
      'update-close-behavior',
      'tray',
      { hideDockInBackground: true, hideMenuBarInBackground: false },
    ],
  ]);
});

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`backup restores all four icon combinations to both stores on ${platform}`, async () => {
    for (const hideDockInBackground of [false, true]) {
      for (const hideMenuBarInBackground of [false, true]) {
        const preferences = {
          closeBehavior: 'tray',
          hideDockInBackground,
          hideMenuBarInBackground,
        };
        const e = setup({ imported: preferences, platform });
        const inspection = await e.backup.inspectSettingsBackup();
        assert.equal(inspection.ok, true, inspection.error);
        const result = await e.backup.importSettingsBackup({
          token: inspection.token,
          settings: true,
          plugins: false,
        });
        assert.equal(result.ok, true, result.error);
        assert.deepEqual(pickPreferences(e.data.get('pinia:setting')), preferences);
        assert.deepEqual(pickPreferences(e.storage.getMainAppSettings()), preferences);
      }
    }
  });
}

test('partial backup restores retain omitted preferences and normalize malformed flags', async () => {
  const e = setup({
    saved: { closeBehavior: 'exit', hideDockInBackground: true, hideMenuBarInBackground: true },
    imported: { hideDockInBackground: 'false' },
  });
  const inspection = await e.backup.inspectSettingsBackup();
  assert.equal(inspection.ok, true, inspection.error);
  const result = await e.backup.importSettingsBackup({
    token: inspection.token,
    settings: true,
    plugins: false,
  });
  assert.equal(result.ok, true, result.error);
  const preferences = {
    closeBehavior: 'exit',
    hideDockInBackground: false,
    hideMenuBarInBackground: true,
  };
  assert.deepEqual(pickPreferences(e.data.get('pinia:setting')), preferences);
  assert.deepEqual(pickPreferences(e.storage.getMainAppSettings()), preferences);
});
