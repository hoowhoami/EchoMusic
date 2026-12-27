import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { transformSync } from 'esbuild';
const code = transformSync(
  readFileSync(new URL('../src/main/native/platform.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
function setup({ platform = 'win32', packaged = false, valid = true } = {}) {
  const module = { exports: {} },
    paths = [],
    warnings = [];
  const api = Object.fromEntries(
    [
      'setWindowComposition',
      'taskbarThumbnailEnable',
      'taskbarThumbnailDisable',
      'taskbarThumbnailSetCover',
      'TaskbarLyricSession',
      'getWindowsNetworkIdentity',
      'getMacNetworkIdentity',
      'getMacLocationPermissionStatus',
      'requestMacLocationPermission',
      'installWindowCaption',
      'updateWindowCaption',
      'uninstallWindowCaption',
    ].map((name) => [name, () => {}]),
  );
  runInNewContext(code, {
    module,
    __dirname: '/app/dist-electron/main',
    process: { platform, cwd: () => '/app', resourcesPath: '/app/resources' },
    require(name) {
      if (name === 'electron') return { app: { isPackaged: packaged } };
      if (name === 'node:path') return path;
      if (name === 'node:module')
        return {
          createRequire: () => (file) => {
            paths.push(file);
            return valid ? api : {};
          },
        };
      if (name === '../logger') return { warn: (...args) => warnings.push(args) };
      throw Error(name);
    },
  });
  return {
    get: module.exports.getNativePlatform,
    getLyric: module.exports.getNativeTaskbarLyric,
    getNetworkIdentity: module.exports.getNativeNetworkIdentity,
    getMacNetworkIdentity: module.exports.getNativeMacNetworkIdentity,
    getCaption: module.exports.getNativeWindowCaption,
    paths,
    warnings,
    api,
  };
}
test('platform addon is shared by composition and taskbar with one validated load', () => {
  const e = setup();
  assert.equal(e.get(), e.api);
  assert.equal(e.get(), e.api);
  // 源码使用 path.join 拼路径，Windows 上分隔符为反斜杠，用 path 归一化期望值
  assert.deepEqual(e.paths, [
    path.join('/app/native/echo-platform-adaptor/echo-platform-adaptor.node'),
  ]);
});
test('taskbar lyrics validate their native session independently of composition', () => {
  const e = setup();
  assert.equal(e.getLyric(), e.api);
  assert.equal(e.getLyric(), e.api);
  assert.equal(e.paths.length, 1);
  const missing = setup({ valid: false });
  assert.equal(missing.getLyric(), null);
  assert.equal(missing.getLyric(), null);
  assert.equal(missing.warnings.length, 1);
  assert.equal(setup({ platform: 'darwin' }).getLyric(), null);
});
test('packaged loading uses the Windows extraResources destination', () => {
  const e = setup({ packaged: true });
  e.get();
  assert.deepEqual(e.paths, [path.join('/app/resources/native/echo-platform-adaptor.node')]);
});
test('missing ABI surface degrades once and non-Windows never loads the DLL', () => {
  const e = setup({ valid: false });
  assert.equal(e.get(), null);
  assert.equal(e.get(), null);
  assert.equal(e.warnings.length, 1);
  const mac = setup({ platform: 'darwin' });
  assert.equal(mac.get(), null);
  assert.equal(mac.paths.length, 0);
});
test('Windows native network identity validates ABI independently and degrades once', () => {
  const e = setup();
  assert.equal(e.getNetworkIdentity(), e.api);
  assert.equal(e.getNetworkIdentity(), e.api);
  assert.equal(e.paths.length, 1);
  const missing = setup({ valid: false });
  assert.equal(missing.getNetworkIdentity(), null);
  assert.equal(missing.getNetworkIdentity(), null);
  assert.equal(missing.warnings.length, 1);
  assert.equal(setup({ platform: 'darwin' }).getNetworkIdentity(), null);
});
test('macOS native network identity validates ABI independently and degrades once', () => {
  const e = setup({ platform: 'darwin' });
  assert.equal(e.getMacNetworkIdentity(), e.api);
  assert.equal(e.getMacNetworkIdentity(), e.api);
  assert.equal(e.paths.length, 1);
  const missing = setup({ platform: 'darwin', valid: false });
  assert.equal(missing.getMacNetworkIdentity(), null);
  assert.equal(missing.getMacNetworkIdentity(), null);
  assert.equal(missing.warnings.length, 1);
  assert.equal(setup({ platform: 'win32' }).getMacNetworkIdentity(), null);
});

test('window caption addon validates ABI independently and degrades once on Windows only', () => {
  const e = setup();
  assert.equal(e.getCaption(), e.api);
  assert.equal(e.getCaption(), e.api);
  assert.equal(e.paths.length, 1);
  const missing = setup({ valid: false });
  assert.equal(missing.getCaption(), null);
  assert.equal(missing.getCaption(), null);
  assert.equal(missing.warnings.length, 1);
  assert.equal(setup({ platform: 'darwin' }).getCaption(), null);
  assert.equal(setup({ platform: 'linux' }).getCaption(), null);
});
