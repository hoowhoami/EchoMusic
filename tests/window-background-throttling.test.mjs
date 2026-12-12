import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  installWindowBackgroundThrottling,
  setWindowThrottlingOverride,
} from '../src/main/windowBackgroundThrottling.ts';

test('closed windows release policy listeners and ignore late visibility events', () => {
  const changes = [];
  let destroyed = false;
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => destroyed,
    isMinimized: () => false,
    isVisible: () => true,
    webContents: {
      isDestroyed: () => destroyed,
      setBackgroundThrottling: (value) => changes.push(value),
    },
  });
  installWindowBackgroundThrottling(win);
  assert.deepEqual(changes, [], 'installation must preserve the initial paint policy');
  win.emit('show');
  assert.deepEqual(changes, [false]);
  destroyed = true;
  win.emit('hide');
  assert.deepEqual(changes, [false], 'destroyed contents must not be accessed');
  win.emit('closed');
  for (const event of ['show', 'hide', 'minimize', 'restore']) {
    assert.equal(win.listenerCount(event), 0);
    win.emit(event);
  }
  assert.deepEqual(changes, [false]);
});

test('属主的 override 压过可见性推导，交回后恢复推导', () => {
  const changes = [];
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    webContents: {
      isDestroyed: () => false,
      setBackgroundThrottling: (value) => changes.push(value),
    },
  });
  installWindowBackgroundThrottling(win);
  setWindowThrottlingOverride(win, true);
  assert.deepEqual(changes, [true], '改 override 立刻写入，不用等下一个可见性事件');
  setWindowThrottlingOverride(win, true);
  assert.deepEqual(changes, [true], '同值不重复写');
  win.emit('hide');
  assert.deepEqual(changes, [true], 'override 期间忽略事件推导');
  setWindowThrottlingOverride(win, false);
  assert.deepEqual(changes, [true, false]);
  setWindowThrottlingOverride(win, null);
  assert.deepEqual(changes, [true, false, true], '交回后按推导值（隐藏 → 节流）');
  win.emit('show');
  assert.deepEqual(changes, [true, false, true, false]);
  win.emit('closed');
  setWindowThrottlingOverride(win, true);
  assert.deepEqual(changes, [true, false, true, false], '已关闭的窗口不再被写');
});

test('没装过节流策略的窗口调 override 什么也不做', () => {
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    webContents: {
      isDestroyed: () => false,
      setBackgroundThrottling: () => assert.fail('不该写入'),
    },
  });
  setWindowThrottlingOverride(win, true);
});
