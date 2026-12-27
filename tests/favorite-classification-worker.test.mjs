import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { transformSync } from 'esbuild';

const source = readFileSync(
  new URL('../src/renderer/services/favoriteClassificationWorker.ts', import.meta.url),
  'utf8',
);
const code = transformSync(
  source.replaceAll(
    'import.meta.url',
    JSON.stringify(
      new URL('../src/renderer/services/favoriteClassificationWorker.ts', import.meta.url).href,
    ),
  ),
  {
    loader: 'ts',
    format: 'cjs',
  },
).code;
const setup = () => {
  const instances = [];
  class FakeWorker {
    messages = [];
    terminated = false;
    constructor(url, options) {
      this.url = url;
      this.options = options;
      instances.push(this);
    }
    postMessage(value) {
      this.messages.push(structuredClone(value));
    }
    terminate() {
      this.terminated = true;
    }
    reply(index, result) {
      this.onmessage({ data: { id: this.messages[index].id, result } });
    }
  }
  const module = { exports: {} };
  new Function('module', 'exports', 'Worker', code)(module, module.exports, FakeWorker);
  return { runtime: module.exports.createFavoriteClassificationWorker(), instances };
};
const result = () => ({
  cards: new Map(),
  rows: [],
  selectedKey: '',
  selectedIds: [],
  matched: new Map(),
});

test('智能分类使用同一模块 Worker，精简歌曲快照不携带音源或凭证', async () => {
  const { runtime, instances } = setup();
  const song = {
    id: '9007199254740993',
    mixSongId: 7,
    albumAudioId: '8',
    collectTime: 10,
    audioUrl: '敏感音源',
    token: '禁止跨线程',
  };
  const first = runtime.classify(
    [song],
    { version: 1 },
    new Map([['7', { id: '7', published: 1 }]]),
    '',
    100,
  );
  const second = runtime.classify([], {}, new Map(), '', 100);
  assert.equal(instances.length, 1);
  const worker = instances[0];
  assert.equal(worker.options.type, 'module');
  assert.ok(worker.url.href.endsWith('favoriteClassification.worker.ts'));
  assert.deepEqual(worker.messages[0].source, [
    { id: song.id, mixSongId: 7, albumAudioId: '8', collectTime: 10 },
  ]);
  assert.ok(worker.messages[0].facts instanceof Map);
  worker.reply(1, result());
  worker.reply(0, result());
  assert.deepEqual(await first, result());
  assert.deepEqual(await second, result());
  runtime.dispose();
});

test('重置终止 Worker，丢弃旧结果并允许下次重新创建', async () => {
  const { runtime, instances } = setup();
  const old = runtime.classify([], {}, new Map(), '', 1);
  const rejected = assert.rejects(old, /分类整理已取消/);
  runtime.dispose();
  await rejected;
  assert.equal(instances[0].terminated, true);
  instances[0].reply(0, result());
  const next = runtime.classify([], {}, new Map(), '', 2);
  assert.equal(instances.length, 2);
  instances[1].reply(0, result());
  await next;
  runtime.dispose();
});

test('Worker 崩溃释放全部等待任务并给出异常提示（区别于主动取消），不遗留整理状态', async () => {
  const { runtime, instances } = setup();
  const tasks = [
    runtime.classify([], {}, new Map(), '', 1),
    runtime.classify([], {}, new Map(), '', 1),
  ];
  const rejected = Promise.all(tasks.map((task) => assert.rejects(task, /后台服务异常/)));
  instances[0].onerror();
  await rejected;
  assert.equal(instances[0].terminated, true);
});

test('Worker 崩溃或构造失败时自动降级主线程整理，postMessage 抛错不误删其他任务', async () => {
  // 1. 运行中崩溃降级：主线程计算结果被返回，且不向用户抛「已取消」
  const { runtime, instances } = setup();
  const fallbackResult = { ...result(), selectedKey: 'fallback' };
  const fallbackInstances = [];
  class FallbackFakeWorker {
    constructor() {
      fallbackInstances.push(this);
    }
    postMessage() {}
    terminate() {}
  }
  const fallbackModule = { exports: {} };
  new Function('module', 'exports', 'Worker', code)(
    fallbackModule,
    fallbackModule.exports,
    FallbackFakeWorker,
  );
  const fallbackService = fallbackModule.exports.createFavoriteClassificationWorker(
    async () => fallbackResult,
  );
  const degraded = fallbackService.classify([], {}, new Map(), '', 1);
  fallbackInstances[0].onerror();
  assert.deepEqual(await degraded, fallbackResult);
  runtime.dispose();

  // 2. Worker 构造直接抛错：直接降级 fallback
  class FlakyWorker {
    constructor() {
      throw new Error('CSP 禁止 Worker');
    }
    postMessage() {}
    terminate() {}
  }
  const module = { exports: {} };
  new Function('module', 'exports', 'Worker', code)(module, module.exports, FlakyWorker);
  const constructorFallbackService = module.exports.createFavoriteClassificationWorker(
    async (_source, _def, _facts, _key, nowSeconds) => ({ ...fallbackResult, nowSeconds }),
  );
  assert.deepEqual(await constructorFallbackService.classify([], {}, new Map(), '', 42), {
    ...fallbackResult,
    nowSeconds: 42,
  });
});

test('多任务排队时 postMessage 抛错终止 Worker 并结算全部在途任务，避免 Promise 永久挂起', async () => {
  // 1. 无 fallback：当前任务按原始错误 reject，先前在途任务同步 reject 并允许重建新 Worker
  const instances = [];
  class SelectiveWorker {
    messages = [];
    terminated = false;
    constructor() {
      instances.push(this);
    }
    postMessage(value) {
      if (value.nowSeconds === 999) throw new Error('克隆失败');
      this.messages.push(value);
    }
    reply(index, resultValue) {
      if (this.terminated) return;
      this.onmessage({ data: { id: this.messages[index].id, result: resultValue } });
    }
    terminate() {
      this.terminated = true;
    }
  }
  const module = { exports: {} };
  new Function('module', 'exports', 'Worker', code)(module, module.exports, SelectiveWorker);
  const runtime = module.exports.createFavoriteClassificationWorker();
  const first = runtime.classify([], {}, new Map(), '', 1);
  const firstRejected = assert.rejects(first, /后台服务异常/);
  await assert.rejects(runtime.classify([], {}, new Map(), '', 999), /克隆失败/);
  await firstRejected;
  assert.equal(instances[0].terminated, true);
  // 后续再次请求应自动重建新 Worker
  const recovered = runtime.classify([], {}, new Map(), '', 2);
  assert.equal(instances.length, 2);
  instances[1].reply(0, result());
  assert.deepEqual(await recovered, result());
  runtime.dispose();

  // 2. 有 fallback：postMessage 抛错时，先前在途任务与当前任务全部降级主线程并成功返回
  const fallbackInstances = [];
  class FallbackSelectiveWorker {
    terminated = false;
    constructor() {
      fallbackInstances.push(this);
    }
    postMessage(value) {
      if (value.nowSeconds === 999) throw new Error('克隆失败');
    }
    terminate() {
      this.terminated = true;
    }
  }
  const fallbackModule = { exports: {} };
  new Function('module', 'exports', 'Worker', code)(
    fallbackModule,
    fallbackModule.exports,
    FallbackSelectiveWorker,
  );
  const fallbackRuntime = fallbackModule.exports.createFavoriteClassificationWorker(
    async (_source, _def, _facts, _key, nowSeconds) => ({
      ...result(),
      selectedKey: `fb:${nowSeconds}`,
    }),
  );
  const queued = fallbackRuntime.classify([], {}, new Map(), '', 10);
  const failed = fallbackRuntime.classify([], {}, new Map(), '', 999);
  assert.equal(fallbackInstances[0].terminated, true);
  assert.equal((await queued).selectedKey, 'fb:10');
  assert.equal((await failed).selectedKey, 'fb:999');
  fallbackRuntime.dispose();
});

const withTimeout = (promise, ms = 500) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Promise 未在限定时间内结算')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

test('降级任务 fallback 同步抛错时所有排队任务仍在有限时间内独立结算', async () => {
  // 1. postMessage 在第 3 个任务抛错，第 2 个任务（已在 pending 中）fallback 同步 throw
  const instances = [];
  class MixedFailureWorker {
    terminated = false;
    constructor() {
      instances.push(this);
    }
    postMessage(value) {
      if (value.nowSeconds === 3) throw new Error('第 3 个任务克隆失败');
    }
    terminate() {
      this.terminated = true;
    }
  }
  const module = { exports: {} };
  new Function('module', 'exports', 'Worker', code)(module, module.exports, MixedFailureWorker);
  const runtime = module.exports.createFavoriteClassificationWorker(
    (_source, _def, _facts, _key, nowSeconds) => {
      if (nowSeconds === 2) throw new Error('第 2 个任务降级同步失败');
      return { ...result(), selectedKey: `fb:${nowSeconds}` };
    },
  );
  const tasks = [
    runtime.classify([], {}, new Map(), '', 1),
    runtime.classify([], {}, new Map(), '', 2),
    runtime.classify([], {}, new Map(), '', 3),
  ];
  const settled = await withTimeout(Promise.allSettled(tasks));
  assert.deepEqual(
    settled.map((item) => item.status),
    ['fulfilled', 'rejected', 'fulfilled'],
    '三个任务都必须结算，不能永久 pending',
  );
  assert.equal(settled[0].value.selectedKey, 'fb:1');
  assert.equal(settled[1].reason.message, '第 2 个任务降级同步失败');
  assert.equal(settled[2].value.selectedKey, 'fb:3', '新任务不能被其它任务的 fallback 错误 reject');
  assert.equal(instances[0].terminated, true, '故障 Worker 应已终止');
  runtime.dispose();

  // 2. Worker onerror 直接触发故障降级：中间任务同步抛错也不影响前后任务
  const onerrorInstances = [];
  class CrashWorker {
    constructor() {
      onerrorInstances.push(this);
    }
    postMessage() {}
    terminate() {}
  }
  const onerrorModule = { exports: {} };
  new Function('module', 'exports', 'Worker', code)(
    onerrorModule,
    onerrorModule.exports,
    CrashWorker,
  );
  const onerrorRuntime = onerrorModule.exports.createFavoriteClassificationWorker(
    (_source, _def, _facts, _key, nowSeconds) => {
      if (nowSeconds === 20) throw new Error('中间任务降级异常');
      return { ...result(), selectedKey: `err-fb:${nowSeconds}` };
    },
  );
  const crashTasks = [
    onerrorRuntime.classify([], {}, new Map(), '', 10),
    onerrorRuntime.classify([], {}, new Map(), '', 20),
    onerrorRuntime.classify([], {}, new Map(), '', 30),
  ];
  onerrorInstances[0].onerror();
  const crashSettled = await withTimeout(Promise.allSettled(crashTasks));
  assert.deepEqual(
    crashSettled.map((item) => item.status),
    ['fulfilled', 'rejected', 'fulfilled'],
  );
  assert.equal(crashSettled[0].value.selectedKey, 'err-fb:10');
  assert.equal(crashSettled[1].reason.message, '中间任务降级异常');
  assert.equal(crashSettled[2].value.selectedKey, 'err-fb:30');
  onerrorRuntime.dispose();
});
