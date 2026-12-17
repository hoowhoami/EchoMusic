import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const source = readFileSync(new URL('../src/main/ipc/pluginTouchpad.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'cjs' });

/** 在桩环境中加载主进程触控板模块：伪造 ipcRegistry、BrowserWindow 与原生监听。 */
function setup({ nativeAvailable = true, nativeThrows = false } = {}) {
  const handlers = new Map();
  const monitors = [];
  const focused = new Map();
  let revoked;
  const authorizeCalls = [];
  const denied = new Set();
  const imports = {
    electron: {
      app: { once() {} },
      BrowserWindow: {
        fromWebContents: (webContents) => ({
          isDestroyed: () => false,
          isFocused: () => focused.get(webContents.id) !== false,
        }),
      },
    },
    './registry': {
      ipcRegistry: { registerHandler: (channel, handler) => handlers.set(channel, handler) },
    },
    '../plugins/common': {
      normalizePluginId: (id) =>
        String(id || '')
          .trim()
          .toLowerCase(),
    },
    '../native/platform': {
      getNativeTouchpad: () =>
        nativeAvailable
          ? {
              hasPrecisionTouchpad: () => true,
              TouchpadMonitor: class {
                constructor(callback) {
                  if (nativeThrows) throw new Error('已有触控板监听在运行');
                  this.callback = callback;
                  this.stopped = false;
                  monitors.push(this);
                }
                stop() {
                  this.stopped = true;
                }
              },
            }
          : null,
    },
    '../logger': { __esModule: true, default: { info() {}, warn() {}, debug() {} } },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)((id) => imports[id], module, module.exports);
  module.exports.registerPluginTouchpadHandlers(
    (pluginId) => {
      authorizeCalls.push(pluginId);
      if (denied.has(pluginId)) throw new Error('插件未声明原生触控板能力');
    },
    (listener) => {
      revoked = listener;
    },
  );

  let nextId = 1;
  const createSender = () => {
    const sender = new EventEmitter();
    sender.id = nextId++;
    sender.sent = [];
    sender.destroyed = false;
    sender.isDestroyed = () => sender.destroyed;
    sender.send = (...args) => sender.sent.push(args);
    return sender;
  };
  const invoke = (channel, sender, ...args) => handlers.get(channel)({ sender }, ...args);
  return {
    handlers,
    monitors,
    focused,
    denied,
    authorizeCalls,
    createSender,
    invoke,
    revoke: (ids) => revoked(ids),
    diagnostics: () => module.exports.getPluginTouchpadDiagnostics(),
  };
}

const frame = (contacts = 2) => ({
  device: '7',
  contacts: Array.from({ length: contacts }, (_, id) => ({
    id,
    x: 0.5,
    y: 0.5,
    tip: true,
    confident: true,
  })),
  widthMm: 100,
  heightMm: 60,
});

test('未授权的插件订阅被拒绝且不启动原生监听', () => {
  const env = setup();
  env.denied.add('evil');
  const sender = env.createSender();
  const result = env.invoke('plugins:touchpad:subscribe', sender, {
    pluginId: 'Evil',
    subscriptionId: 's1',
  });
  assert.deepEqual(result, { ok: false, error: '插件未声明原生触控板能力' });
  assert.deepEqual(env.authorizeCalls, ['evil']);
  assert.equal(env.monitors.length, 0);
  const status = env.invoke('plugins:touchpad:status', sender, 'evil');
  assert.equal(status.supported, false);
});

test('首个订阅启动原生监听，帧只投递给对应订阅，最后一个退订即停止', () => {
  const env = setup();
  const a = env.createSender();
  const b = env.createSender();
  assert.deepEqual(
    env.invoke('plugins:touchpad:subscribe', a, { pluginId: 'p', subscriptionId: 's1' }),
    { ok: true },
  );
  assert.deepEqual(
    env.invoke('plugins:touchpad:subscribe', b, { pluginId: 'p', subscriptionId: 's2' }),
    { ok: true },
  );
  assert.equal(env.monitors.length, 1, '原生监听是进程级单例');
  env.monitors[0].callback(frame());
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0][0], 'plugins:touchpad:frame');
  assert.equal(a.sent[0][1], 's1');
  assert.equal(b.sent[0][1], 's2');

  env.invoke('plugins:touchpad:unsubscribe', a, { subscriptionId: 's1' });
  assert.equal(env.monitors[0].stopped, false);
  env.invoke('plugins:touchpad:unsubscribe', b, { subscriptionId: 's2' });
  assert.equal(env.monitors[0].stopped, true);
  assert.equal(env.diagnostics().running, false);
});

test('窗口失焦时只补发一次空帧，之后静默', () => {
  const env = setup();
  const sender = env.createSender();
  env.invoke('plugins:touchpad:subscribe', sender, { pluginId: 'p', subscriptionId: 's1' });
  env.monitors[0].callback(frame());
  env.focused.set(sender.id, false);
  env.monitors[0].callback(frame());
  env.monitors[0].callback(frame());
  assert.equal(sender.sent.length, 2);
  assert.deepEqual(sender.sent[1][2].contacts, []);
  assert.equal(sender.sent[1][2].widthMm, 100);
});

test('暂停的订阅不收帧，全部暂停时停止原生监听、恢复后重启', () => {
  const env = setup();
  const sender = env.createSender();
  env.invoke('plugins:touchpad:subscribe', sender, { pluginId: 'p', subscriptionId: 's1' });
  env.monitors[0].callback(frame());
  env.invoke('plugins:touchpad:set-paused', sender, { subscriptionId: 's1', paused: true });
  assert.deepEqual(sender.sent.at(-1)[2].contacts, [], '暂停时结束进行中的手势');
  assert.equal(env.monitors[0].stopped, true);
  env.invoke('plugins:touchpad:set-paused', sender, { subscriptionId: 's1', paused: false });
  assert.equal(env.monitors.length, 2);
  assert.equal(env.monitors[1].stopped, false);
});

test('插件访问被撤销时移除其订阅，其他插件不受影响', () => {
  const env = setup();
  const sender = env.createSender();
  env.invoke('plugins:touchpad:subscribe', sender, { pluginId: 'a', subscriptionId: 's1' });
  env.invoke('plugins:touchpad:subscribe', sender, { pluginId: 'b', subscriptionId: 's2' });
  env.revoke(['A']);
  assert.equal(env.diagnostics().subscribers, 1);
  env.monitors[0].callback(frame());
  assert.deepEqual(
    sender.sent.map((args) => args[1]),
    ['s2'],
  );
  env.revoke(['b']);
  assert.equal(env.monitors[0].stopped, true);
});

test('所属窗口销毁时清理订阅并停止监听', () => {
  const env = setup();
  const sender = env.createSender();
  env.invoke('plugins:touchpad:subscribe', sender, { pluginId: 'p', subscriptionId: 's1' });
  sender.destroyed = true;
  sender.emit('destroyed');
  assert.equal(env.diagnostics().subscribers, 0);
  assert.equal(env.monitors[0].stopped, true);
});

test('原生模块缺失或启动失败时订阅返回原因并回滚', () => {
  const missing = setup({ nativeAvailable: false });
  const sender = missing.createSender();
  const result = missing.invoke('plugins:touchpad:subscribe', sender, {
    pluginId: 'p',
    subscriptionId: 's1',
  });
  assert.equal(result.ok, false);
  assert.equal(missing.diagnostics().subscribers, 0);
  assert.equal(missing.invoke('plugins:touchpad:status', sender, 'p').supported, false);

  const failing = setup({ nativeThrows: true });
  const other = failing.createSender();
  assert.deepEqual(
    failing.invoke('plugins:touchpad:subscribe', other, { pluginId: 'p', subscriptionId: 's1' }),
    { ok: false, error: '已有触控板监听在运行' },
  );
  assert.equal(failing.diagnostics().subscribers, 0);
});

test('非法订阅 id 被拒绝', () => {
  const env = setup();
  const sender = env.createSender();
  assert.equal(
    env.invoke('plugins:touchpad:subscribe', sender, { pluginId: 'p', subscriptionId: '' }).ok,
    false,
  );
  assert.equal(
    env.invoke('plugins:touchpad:subscribe', sender, {
      pluginId: 'p',
      subscriptionId: 'x'.repeat(300),
    }).ok,
    false,
  );
});
