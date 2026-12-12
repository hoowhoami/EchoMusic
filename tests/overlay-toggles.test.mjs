import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

// 播放条 / 歌词页的桌面层现在是两个独立按钮：桌面歌词与动态歌词壁纸各自一按即开关。
// 两者互斥由主进程保证，渲染层只负责同步按钮状态与「打开一个先关另一个」。
async function load() {
  const module = { exports: {} };
  const source = transformSync(
    readFileSync(
      new URL('../src/renderer/composables/useOverlayToggles.ts', import.meta.url),
      'utf8',
    ),
    { loader: 'ts', format: 'cjs' },
  ).code;
  const lyric = { enabled: false };
  const store = {
    get settings() {
      return { enabled: lyric.enabled };
    },
    async setEnabled(value) {
      lyric.enabled = Boolean(value);
    },
    setLocal(patch) {
      if (typeof patch?.enabled === 'boolean') lyric.enabled = patch.enabled;
    },
  };
  const state = { taskbar: false, wallpaper: false };
  globalThis.window = {
    electron: {
      platform: 'win32',
      taskbarLyric: {
        getState: async () => ({ enabled: state.taskbar }),
        setEnabled: async (v) => {
          state.taskbar = Boolean(v);
          return { enabled: state.taskbar };
        },
        onStateChange() {},
      },
      wallpaper: {
        getState: async () => ({ enabled: state.wallpaper }),
        setEnabled: async (v) => {
          state.wallpaper = Boolean(v);
          // 主进程互斥：打开壁纸会关掉桌面歌词。
          if (state.wallpaper) lyric.enabled = false;
          return { enabled: state.wallpaper };
        },
        onStateChange() {},
      },
    },
  };
  const mocks = {
    vue: {
      ref: (value) => ({ value }),
      readonly: (value) => value,
      computed: (fn) => ({
        get value() {
          return fn();
        },
      }),
    },
    '@/desktopLyric/store': { useDesktopLyricStore: () => store },
  };
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    if (!(id in mocks)) throw new Error('Unexpected dependency: ' + id);
    return mocks[id];
  });
  const toggles = module.exports.useOverlayToggles();
  // 初始化会异步拉一次主进程状态，先让它落定，否则会和用例里的操作抢着写同一份标志。
  await new Promise((resolve) => setImmediate(resolve));
  return { toggles, state, lyric };
}

test('桌面歌词与壁纸是两个独立开关：初始都关，提示各自说「开启」', async () => {
  const { toggles } = await load();
  assert.equal(toggles.desktopLyricEnabled.value, false);
  assert.equal(toggles.wallpaperEnabled.value, false);
  assert.equal(toggles.desktopLyricHint.value, '开启桌面歌词');
  assert.equal(toggles.wallpaperHint.value, '开启动态歌词壁纸');
});

test('桌面歌词按钮：按一下开、再按一下关，提示跟着状态走', async () => {
  const { toggles, lyric } = await load();
  await toggles.toggleDesktopLyric();
  assert.equal(lyric.enabled, true);
  assert.equal(toggles.desktopLyricEnabled.value, true);
  assert.equal(toggles.desktopLyricHint.value, '关闭桌面歌词');
  await toggles.toggleDesktopLyric();
  assert.equal(lyric.enabled, false);
  assert.equal(toggles.desktopLyricHint.value, '开启桌面歌词');
});

test('壁纸按钮：按一下开、再按一下关，和其它按钮互不影响', async () => {
  const { toggles, state } = await load();
  await toggles.toggleWallpaper();
  assert.equal(state.wallpaper, true);
  assert.equal(toggles.wallpaperEnabled.value, true);
  assert.equal(toggles.wallpaperHint.value, '关闭动态歌词壁纸');
  assert.equal(toggles.desktopLyricEnabled.value, false, '开壁纸不该碰桌面歌词开关本身');
  await toggles.toggleWallpaper();
  assert.equal(state.wallpaper, false);
  assert.equal(toggles.wallpaperHint.value, '开启动态歌词壁纸');
});

test('打开壁纸会关掉桌面歌词：按钮状态立即同步，不等广播', async () => {
  const { toggles, lyric, state } = await load();
  await toggles.toggleDesktopLyric();
  assert.equal(lyric.enabled, true);
  await toggles.toggleWallpaper();
  assert.equal(state.wallpaper, true);
  assert.equal(lyric.enabled, false, '主进程互斥关掉了桌面歌词');
  assert.equal(toggles.desktopLyricEnabled.value, false);
});

test('从壁纸切回桌面歌词：先关壁纸再开歌词，两个状态不会同时亮', async () => {
  const { toggles, lyric, state } = await load();
  await toggles.toggleWallpaper();
  assert.equal(state.wallpaper, true);
  await toggles.toggleDesktopLyric();
  assert.equal(state.wallpaper, false, '打开桌面歌词前壁纸先让位');
  assert.equal(lyric.enabled, true);
  assert.equal(toggles.wallpaperEnabled.value, false);
});

test('任务栏歌词按钮保持原有的一按开关', async () => {
  const { toggles, state } = await load();
  await toggles.toggleTaskbar();
  assert.equal(state.taskbar, true);
  assert.equal(toggles.taskbarEnabled.value, true);
  await toggles.toggleTaskbar();
  assert.equal(state.taskbar, false);
});

test('播放条与歌词页都挂的是两个独立按钮，不再共用桌面层菜单', () => {
  for (const file of [
    new URL('../src/renderer/layouts/PlayerBar.vue', import.meta.url),
    new URL('../src/renderer/views/lyric/LyricPlayerControls.vue', import.meta.url),
  ]) {
    const source = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    assert.ok(source.includes("id: 'desktop-lyric'"), '缺少桌面歌词按钮：' + file.pathname);
    assert.ok(source.includes("id: 'desktop-wallpaper'"), '缺少壁纸按钮：' + file.pathname);
    assert.ok(!source.includes('desktopSurfaceMenu'), '不该再引用桌面层菜单：' + file.pathname);
    assert.ok(
      source.includes('toggleDesktopLyric') && source.includes('toggleWallpaper'),
      '两个按钮各走各的开关：' + file.pathname,
    );
  }
});

test('桌面层菜单组件与挂载已移除', () => {
  const app = readFileSync(new URL('../src/renderer/App.vue', import.meta.url), 'utf8');
  assert.ok(!app.includes('DesktopSurfaceMenu'), 'App 不再挂桌面层菜单');
  assert.throws(
    () =>
      readFileSync(
        new URL('../src/renderer/components/music/DesktopSurfaceMenu.vue', import.meta.url),
      ),
    '菜单组件应已删除',
  );
});
