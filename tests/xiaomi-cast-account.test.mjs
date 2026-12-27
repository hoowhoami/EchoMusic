import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { renderToString } from '@vue/server-renderer';
import { compileScript, parse, registerTS } from 'vue/compiler-sfc';

registerTS(() => createRequire(import.meta.url)('typescript'));

const filename = resolve('src/renderer/components/player/XiaomiCastAccount.vue');
const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename });
const { code } = transformSync(
  compileScript(descriptor, { id: 'xiaomi-cast-account-test', inlineTemplate: true }).content,
  { loader: 'ts', format: 'cjs' },
);

const BoxStub = vue.defineComponent({
  name: 'BoxStub',
  setup(_, { slots, attrs }) {
    return () => vue.h('div', attrs, slots.default?.());
  },
});
const NullStub = vue.defineComponent({
  name: 'NullStub',
  render: () => null,
});
const DevPrefsStub = vue.defineComponent({
  name: 'XiaomiCastDevPrefsStub',
  render: () => vue.h('div', { class: 'dev-prefs-stub' }),
});
const IconStub = vue.defineComponent({
  name: 'IconStub',
  render: () => null,
});

let currentOutputStore = null;
const dependencies = {
  vue,
  '@iconify/vue': { Icon: IconStub },
  '@/components/ui/Button.vue': BoxStub,
  '@/components/ui/Input.vue': NullStub,
  './XiaomiCastDevPrefs.vue': DevPrefsStub,
  '@/icons': {
    iconChevronDown: 'chevron-down',
    iconChevronUp: 'chevron-up',
    iconLoader2: 'loader',
    iconRefreshCw: 'refresh',
    iconQrCode: 'qr',
  },
  '@/stores/output': { useOutputStore: () => currentOutputStore },
};

const module = { exports: {} };
new Function('require', 'module', 'exports', code)(
  (id) => {
    assert.ok(id in dependencies, `Unexpected dependency: ${id}`);
    return dependencies[id];
  },
  module,
  module.exports,
);
const AccountComponent = module.exports.default;

const makeAuth = (overrides = {}) => ({
  available: true,
  loggedIn: false,
  userId: null,
  authMode: null,
  hasPassToken: false,
  obtainedAt: null,
  lockRemainingSec: 0,
  persistentStorage: true,
  lastError: null,
  ...overrides,
});

const renderAccount = async (variant, auth) => {
  currentOutputStore = vue.reactive({ xiaomiAuth: auth });
  const app = vue.createSSRApp(AccountComponent, { variant });
  return await renderToString(app);
};

const countClass = (html, className) =>
  [...html.matchAll(/class="([^"]*)"/g)].reduce(
    (count, match) => count + (match[1].split(/\s+/).includes(className) ? 1 : 0),
    0,
  );

test('XiaomiCastAccount 渲染严格互斥：未构建模块只显示提示，不渲染二维码或已登录行', async () => {
  for (const variant of ['popover', 'settings']) {
    const html = await renderAccount(variant, makeAuth({ available: false }));
    assert.match(html, /小米音箱模块未构建/);
    assert.doesNotMatch(html, /xiaomi-qr-block/);
    assert.doesNotMatch(html, /xiaomi-signed-row/);
    assert.doesNotMatch(html, /xiaomi-more/);
    assert.doesNotMatch(html, /已登录小米账号/);
    assert.doesNotMatch(html, /扫码登录小米账号/);
  }
});

test('XiaomiCastAccount 已登录态仅显示已登录信息，settings 变体保留更多选项且不显示二维码', async () => {
  const popover = await renderAccount('popover', makeAuth({ loggedIn: true, userId: '12345' }));
  assert.equal(countClass(popover, 'xiaomi-signed-row'), 1);
  assert.match(popover, /已登录小米账号/);
  assert.match(popover, /12345/);
  assert.doesNotMatch(popover, /xiaomi-qr-block/);
  assert.doesNotMatch(popover, /扫码登录小米账号/);
  assert.doesNotMatch(popover, /xiaomi-more/);
  assert.doesNotMatch(popover, /小米音箱模块未构建/);

  const settings = await renderAccount('settings', makeAuth({ loggedIn: true, userId: '12345' }));
  assert.match(settings, /is-settings/);
  assert.equal(countClass(settings, 'xiaomi-signed-row'), 1);
  assert.equal(countClass(settings, 'xiaomi-more'), 1);
  assert.match(settings, /更多选项/);
  assert.doesNotMatch(settings, /xiaomi-qr-block/);
  assert.doesNotMatch(settings, /扫码登录小米账号/);
  assert.doesNotMatch(settings, /xiaomi-dev-hint/);
  assert.doesNotMatch(settings, /小米音箱模块未构建/);
});

test('XiaomiCastAccount 未登录可用态仅显示二维码登录区，settings 变体保留 passToken 更多选项', async () => {
  const popover = await renderAccount('popover', makeAuth());
  assert.equal(countClass(popover, 'xiaomi-qr-block'), 1);
  assert.match(popover, /扫码登录小米账号/);
  assert.doesNotMatch(popover, /xiaomi-signed-row/);
  assert.doesNotMatch(popover, /已登录小米账号/);
  assert.doesNotMatch(popover, /xiaomi-more/);
  assert.doesNotMatch(popover, /小米音箱模块未构建/);

  const settings = await renderAccount('settings', makeAuth());
  assert.equal(countClass(settings, 'xiaomi-qr-block'), 1);
  assert.equal(countClass(settings, 'xiaomi-more'), 1);
  assert.match(settings, /更多选项/);
  assert.doesNotMatch(settings, /xiaomi-signed-row/);
  assert.doesNotMatch(settings, /已登录小米账号/);
  assert.doesNotMatch(settings, /小米音箱模块未构建/);
});

const createNode = (tag, text = '') => ({
  tag,
  text,
  children: [],
  props: {},
  parent: null,
});
const renderer = vue.createRenderer({
  createElement: (tag) => createNode(tag),
  createText: (text) => createNode('#text', text),
  createComment: (text) => createNode('#comment', text),
  setText(node, text) {
    node.text = text;
  },
  setElementText(node, text) {
    node.text = text;
    node.children = [];
  },
  patchProp(node, key, _previous, value) {
    node.props[key] = value;
  },
  insert(node, parent, anchor = null) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
  },
  remove(node) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = null;
  },
  parentNode: (node) => node.parent,
  nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
});

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    await vue.nextTick();
  }
};

const withMountedAccount = async (
  { initialAuth = null, statusAuth, bridge: bridgeOverrides = {} },
  check,
) => {
  const calls = { status: 0, start: 0, cancel: [] };
  const bridge = {
    xiaomiAuthStatus: async () => {
      calls.status += 1;
      return statusAuth;
    },
    xiaomiQrStart: async () => {
      calls.start += 1;
      return { ok: false, error: 'test-stop' };
    },
    xiaomiQrPoll: async () => {
      throw new Error('二维码启动失败时不应进入轮询');
    },
    xiaomiQrCancel: async (sessionId) => {
      calls.cancel.push(sessionId);
    },
    ...bridgeOverrides,
  };
  const previousWindow = globalThis.window;
  globalThis.window = { electron: { output: bridge } };
  currentOutputStore = vue.reactive({ xiaomiAuth: initialAuth });
  const root = createNode('root');
  const app = renderer.createApp(AccountComponent, { variant: 'popover' });
  try {
    app.mount(root);
    await flush();
    await check(calls, root);
  } finally {
    app.unmount();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
};

const collectText = (node) => {
  if (!node) return '';
  const own = node.text || '';
  return `${own}${(node.children ?? []).map(collectText).join('')}`;
};

test('XiaomiCastAccount 挂载时仅在可用且未登录状态启动二维码', async () => {
  await withMountedAccount(
    { initialAuth: null, statusAuth: makeAuth({ available: false }) },
    (calls) => {
      assert.equal(calls.status, 1);
      assert.equal(calls.start, 0, '模块未构建时不得请求二维码');
    },
  );

  await withMountedAccount(
    { initialAuth: makeAuth({ available: false }), statusAuth: null },
    (calls) => {
      assert.equal(calls.status, 1);
      assert.equal(calls.start, 0, '模块未构建时不得请求二维码');
    },
  );

  await withMountedAccount(
    { initialAuth: null, statusAuth: makeAuth({ loggedIn: true, userId: '12345' }) },
    (calls) => {
      assert.equal(calls.status, 1);
      assert.equal(calls.start, 0, '已登录时不得请求二维码');
    },
  );

  await withMountedAccount(
    { initialAuth: makeAuth({ loggedIn: true, userId: '12345' }), statusAuth: null },
    (calls) => {
      assert.equal(calls.status, 1);
      assert.equal(calls.start, 0, '已登录时不得请求二维码');
    },
  );

  await withMountedAccount(
    { initialAuth: null, statusAuth: makeAuth({ available: true, loggedIn: false }) },
    (calls) => {
      assert.equal(calls.status, 1);
      assert.equal(calls.start, 1, '可用且未登录时应启动二维码');
    },
  );
});

test('XiaomiCastAccount 等待扫码时展示真实的米家 App 扫码提示文案', async () => {
  let pollCount = 0;
  await withMountedAccount(
    {
      initialAuth: null,
      statusAuth: makeAuth({ available: true, loggedIn: false }),
      bridge: {
        xiaomiQrStart: async () => ({
          ok: true,
          sessionId: 'qr-tip',
          qrDataUrl: 'data:image/png;base64,AAA',
        }),
        xiaomiQrPoll: () => {
          pollCount += 1;
          return new Promise(() => {});
        },
      },
    },
    (calls, root) => {
      assert.equal(calls.status, 1);
      assert.equal(pollCount, 1, '进入等待扫码后应开始长轮询');
      const text = collectText(root);
      assert.match(text, /可使用米家 App 扫码，或小米手机进入「设置 › 小米账号」扫码/);
      assert.doesNotMatch(text, /官方扫码提示/);
    },
  );
});
