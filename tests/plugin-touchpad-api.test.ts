import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { EchoPluginDescriptor } from '../src/shared/plugins.ts';
import type { TouchpadFrame, TouchpadSubscribeResult } from '../src/shared/touchpad.ts';
import { createPluginTouchpadApi } from '../src/renderer/plugins/runtime/touchpad.ts';

const originals = new Map<string, PropertyDescriptor | undefined>();
function globalValue(name: string, value: unknown) {
  if (!originals.has(name)) originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  originals.clear();
});

type Record = {
  pluginId: string;
  emit: (frame: TouchpadFrame) => void;
  paused: boolean[];
  disposed: boolean;
};

/** 伪造 preload 的 plugins.touchpad 与 document 可见性。 */
function setup({
  capability = true,
  result = { ok: true } as TouchpadSubscribeResult,
  bridge = true,
  hidden = false,
} = {}) {
  const records: Record[] = [];
  const statusCalls: string[] = [];
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: hidden ? 'hidden' : 'visible',
    addEventListener: (_name: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_name: string, listener: () => void) => listeners.delete(listener),
  };
  globalValue('document', doc);
  globalValue('window', {
    electron: {
      plugins: bridge
        ? {
            touchpad: {
              getStatus: async (pluginId: string) => {
                statusCalls.push(pluginId);
                return { supported: true, present: true };
              },
              subscribe: (pluginId: string, emit: (frame: TouchpadFrame) => void) => {
                const record: Record = { pluginId, emit, paused: [], disposed: false };
                records.push(record);
                return {
                  ready: Promise.resolve(result),
                  setPaused: (paused: boolean) => record.paused.push(paused),
                  dispose: () => {
                    record.disposed = true;
                  },
                };
              },
            },
          }
        : undefined,
    },
  });
  const disposers: Array<() => void> = [];
  const errors: string[] = [];
  const descriptor = {
    id: 'folia-style',
    manifest: { capabilities: { nativeTouchpad: capability } },
  } as unknown as EchoPluginDescriptor;
  const api = createPluginTouchpadApi(descriptor, {
    addDisposable: (dispose) => {
      disposers.push(dispose);
      return dispose;
    },
    runCallback: (_source, callback) => {
      try {
        callback();
      } catch (error) {
        errors.push(String(error));
      }
    },
  });
  const setHidden = (value: boolean) => {
    doc.visibilityState = value ? 'hidden' : 'visible';
    listeners.forEach((listener) => listener());
  };
  return {
    api,
    records,
    statusCalls,
    errors,
    listeners,
    setHidden,
    disposeAll: () => disposers.forEach((dispose) => dispose()),
  };
}

const frame: TouchpadFrame = {
  device: '1',
  contacts: [{ id: 0, x: 0.5, y: 0.5, tip: true, confident: true }],
};

test('未声明 nativeTouchpad 能力时 getStatus 与 subscribe 同步抛错且不触达宿主', () => {
  const env = setup({ capability: false });
  assert.throws(() => env.api.getStatus(), /nativeTouchpad/);
  assert.throws(() => env.api.subscribe(() => {}), /nativeTouchpad/);
  assert.equal(env.records.length, 0);
  assert.equal(env.statusCalls.length, 0);
});

test('声明能力后按插件 id 订阅并投递帧，回调异常被隔离', async () => {
  const env = setup();
  const received: TouchpadFrame[] = [];
  env.api.subscribe((value) => {
    received.push(value);
    throw new Error('插件回调炸了');
  });
  assert.equal(env.records[0].pluginId, 'folia-style');
  env.records[0].emit(frame);
  assert.deepEqual(received, [frame]);
  assert.equal(env.errors.length, 1);
  assert.deepEqual(await env.api.getStatus(), { supported: true, present: true });
  assert.deepEqual(env.statusCalls, ['folia-style']);
});

test('窗口隐藏时暂停、显示时恢复，退订后移除可见性监听', () => {
  const env = setup();
  const stop = env.api.subscribe(() => {});
  env.setHidden(true);
  env.setHidden(false);
  assert.deepEqual(env.records[0].paused, [true, false]);
  stop();
  assert.equal(env.records[0].disposed, true);
  assert.equal(env.listeners.size, 0);
  stop();
});

test('订阅诞生于隐藏窗口时立即暂停', () => {
  const env = setup({ hidden: true });
  env.api.subscribe(() => {});
  assert.deepEqual(env.records[0].paused, [true]);
});

test('插件停用时由 disposable 统一退订', () => {
  const env = setup();
  env.api.subscribe(() => {});
  env.disposeAll();
  assert.equal(env.records[0].disposed, true);
});

test('主进程拒绝或桥不可用时经 onError 回报原因而不抛错', async () => {
  const rejected = setup({ result: { ok: false, error: '插件未启用' } });
  const reasons: string[] = [];
  rejected.api.subscribe(() => {}, { onError: (reason) => reasons.push(reason) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(reasons, ['插件未启用']);

  const missing = setup({ bridge: false });
  const missingReasons: string[] = [];
  missing.api.subscribe(() => {}, { onError: (reason) => missingReasons.push(reason) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(missingReasons.length, 1);
  assert.equal((await missing.api.getStatus()).supported, false, '桥缺失时状态应为不支持');
});
