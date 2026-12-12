import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

// 播放条 / 歌词页的桌面层现在是两个独立按钮：桌面歌词与动态歌词壁纸各自一按即开关，
// 互不影响（两个都开时桌面歌词浮动在壁纸之上）。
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

test('桌面歌词与壁纸可以同时开着，互不关闭', async () => {
  const { toggles, lyric, state } = await load();
  await toggles.toggleDesktopLyric();
  assert.equal(lyric.enabled, true);
  await toggles.toggleWallpaper();
  assert.equal(state.wallpaper, true);
  assert.equal(lyric.enabled, true, '开壁纸不再关掉桌面歌词');
  assert.equal(toggles.desktopLyricEnabled.value, true);
  assert.equal(toggles.wallpaperEnabled.value, true);
});

test('关掉其中一个不影响另一个', async () => {
  const { toggles, lyric, state } = await load();
  await toggles.toggleDesktopLyric();
  await toggles.toggleWallpaper();
  await toggles.toggleDesktopLyric();
  assert.equal(lyric.enabled, false);
  assert.equal(state.wallpaper, true, '关桌面歌词不该动壁纸');
  await toggles.toggleDesktopLyric();
  await toggles.toggleWallpaper();
  assert.equal(state.wallpaper, false);
  assert.equal(lyric.enabled, true, '关壁纸不该动桌面歌词');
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
