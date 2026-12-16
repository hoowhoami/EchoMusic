import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 壁纸层依赖各平台的桌面窗口能力：Windows 要原生模块，macOS 用 desktop 窗口类型，
// Linux 只有 X11 可用（Wayland 需要 Layer Shell，Electron 窗口做不到）。
// 这四条钉住「支持 / 不支持」与给用户的原因，避免不支持的环境把开关写进配置。
function load(file) {
  const module = { exports: {} };
  const source = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    throw new Error('Unexpected dependency: ' + id);
  });
  return module.exports;
}

const { resolveWallpaperSupport } = load('../src/shared/wallpaper.ts');

const context = (patch = {}) => ({ wayland: false, nativeAvailable: true, ...patch });

test('Windows 依赖原生模块：加载成功才可用', () => {
  assert.deepEqual(resolveWallpaperSupport('win32', context()), { supported: true, hint: '' });
  const missing = resolveWallpaperSupport('win32', context({ nativeAvailable: false }));
  assert.equal(missing.supported, false);
  assert.match(missing.hint, /echo-platform-adaptor/);
});

test('macOS 交给 Electron 的 desktop 窗口类型，无需原生挂载', () => {
  assert.deepEqual(resolveWallpaperSupport('darwin', context({ nativeAvailable: false })), {
    supported: true,
    hint: '',
  });
});

test('Linux X11 可用，原生 Wayland 会话不支持并提示改用 X11', () => {
  assert.deepEqual(resolveWallpaperSupport('linux', context()), { supported: true, hint: '' });
  const wayland = resolveWallpaperSupport('linux', context({ wayland: true }));
  assert.equal(wayland.supported, false);
  assert.match(wayland.hint, /Wayland/);
  assert.match(wayland.hint, /X11/);
});

test('未知平台不支持壁纸层', () => {
  const other = resolveWallpaperSupport('freebsd', context());
  assert.equal(other.supported, false);
  assert.notEqual(other.hint, '');
});
