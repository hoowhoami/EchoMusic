import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { compileScript, parse, registerTS } from 'vue/compiler-sfc';

registerTS(() => createRequire(import.meta.url)('typescript'));

const filename = resolve('src/renderer/components/player/CastPanel.vue');
const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename });
const { code } = transformSync(
  compileScript(descriptor, { id: 'cast-panel-xiaomi-login-tip', inlineTemplate: true }).content,
  { loader: 'ts', format: 'cjs' },
);

const NullStub = vue.defineComponent({
  name: 'NullStub',
  render: () => null,
});
const ScrollbarStub = vue.defineComponent({
  name: 'ScrollbarStub',
  setup(_, { slots, attrs }) {
    return () => vue.h('div', attrs, slots.default?.());
  },
});
const ButtonStub = vue.defineComponent({
  name: 'ButtonStub',
  setup(_, { slots, attrs }) {
    return () => vue.h('button', attrs, slots.default?.());
  },
});

let currentOutput = null;
let currentSettings = null;
const dependencies = {
  vue,
  '@iconify/vue': { Icon: NullStub },
  '@/components/ui/tooltip': { vTooltip: {} },
  './CastDeviceInfo.vue': NullStub,
  '@/components/ui/Button.vue': ButtonStub,
  '@/components/ui/Input.vue': NullStub,
  '@/components/ui/Scrollbar.vue': ScrollbarStub,
  '@/components/ui/Switch.vue': NullStub,
  '@/composables/useSettingsDialog': { openSettingsDialog: () => {} },
  '@/icons': {
    iconCast: 'cast',
    iconLoader2: 'loader',
    iconRefreshCw: 'refresh',
    iconSettings: 'settings',
    iconX: 'x',
  },
  '@/stores/output': { useOutputStore: () => currentOutput },
  '@/stores/setting': { useSettingStore: () => currentSettings },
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
const CastPanel = module.exports.default;

const renderer = vue.createRenderer({
  createElement: (tag) => ({ tag, children: [] }),
  createText: (text) => ({ text }),
  createComment: (text) => ({ text }),
  setText: (node, text) => {
    node.text = text;
  },
  setElementText: (node, text) => {
    node.text = text;
  },
  patchProp: (node, key, _, value) => {
    node[key] = value;
  },
  insert(node, parent, anchor) {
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

const DISMISS_KEY = 'echo-music:xiaomi-cast-login-hint-dismissed';

function createLocalStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      store.set(key, String(value));
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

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

const textOf = (node) => {
  if (!node) return '';
  if (typeof node.text === 'string' && !node.children) return node.text;
  const own = typeof node.text === 'string' ? node.text : '';
  const children = (node.children ?? []).map(textOf).join(' ');
  return [own, children].filter(Boolean).join(' ');
};

const findByPredicate = (node, predicate) => {
  if (!node) return null;
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const found = findByPredicate(child, predicate);
    if (found) return found;
  }
  return null;
};

const findTip = (root) =>
  findByPredicate(root, (node) =>
    typeof node.class === 'string' ? node.class.split(/\s+/).includes('cast-xiaomi-tip') : false,
  );
const findCloseButton = (root) =>
  findByPredicate(root, (node) => node['aria-label'] === '关闭小米登录提示');

function mountPanel(t, { persistedDismissed = false, auth = {} } = {}) {
  const storage = createLocalStorage(persistedDismissed ? { [DISMISS_KEY]: '1' } : {});
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = storage;
  t.after(() => {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  });
  currentOutput = vue.reactive({
    visibleTargets: [],
    snapshot: null,
    error: '',
    searching: false,
    browsing: false,
    diagnostics: '',
    busy: false,
    switchingLocal: false,
    connectingTargetId: null,
    xiaomiAuth: makeAuth(auth),
    bind: () => {},
    setBrowsing: () => {},
    refresh: () => {},
    useLocal: () => {},
    connect: async () => ({ ok: true }),
  });
  currentSettings = vue.reactive({ networkPlaybackEnabled: true });
  const root = { children: [] };
  const app = renderer.createApp(CastPanel);
  app.mount(root);
  t.after(() => app.unmount());
  return { root, output: currentOutput, storage };
}

test('未登录且未关闭过：展示普通登录提示，点击关闭后持久化并隐藏', async (t) => {
  const { root, storage } = mountPanel(t);
  const tip = findTip(root);
  assert.ok(tip, '未登录时应展示登录提示');
  assert.match(textOf(tip), /小米音箱未登录/);
  assert.match(textOf(tip), /登录后可投放至小米 \/ 小爱音箱/);
  const close = findCloseButton(root);
  assert.ok(close);
  assert.equal(storage.getItem(DISMISS_KEY), null);
  close.onClick();
  await vue.nextTick();
  assert.equal(findTip(root), null);
  assert.equal(storage.getItem(DISMISS_KEY), '1');
});

test('从未登录且手动关闭过：即使存在普通登录错误也不再打扰', async (t) => {
  const closed = mountPanel(t, { persistedDismissed: true });
  assert.equal(findTip(closed.root), null);

  const qrError = mountPanel(t, {
    persistedDismissed: true,
    auth: { lastError: '获取二维码网络失败' },
  });
  assert.equal(findTip(qrError.root), null, '普通错误不得忽略持久化关闭标记');

  const passTokenError = mountPanel(t, {
    persistedDismissed: true,
    auth: { lastError: 'passToken 登录失败' },
  });
  assert.equal(findTip(passTokenError.root), null, 'passToken 错误不得忽略持久化关闭标记');
});

test('普通登录错误未关闭过时仍展示普通文案，不误判为登录失效', (t) => {
  const { root } = mountPanel(t, { auth: { lastError: '获取二维码网络失败' } });
  const tip = findTip(root);
  assert.ok(tip);
  assert.match(textOf(tip), /小米音箱未登录/);
  assert.doesNotMatch(textOf(tip), /小米登录已失效/);
});

for (const lastError of [
  '小米登录态已失效，请重新扫码登录',
  '小米登录已失效，请重新登录',
  'AUTH_EXPIRED: token expired',
]) {
  test(`登录失效（${lastError}）忽略持久化关闭标记重新提示，并可关闭本次提示`, async (t) => {
    const { root, storage } = mountPanel(t, {
      persistedDismissed: true,
      auth: { lastError },
    });
    const tip = findTip(root);
    assert.ok(tip, '登录失效时应忽略持久化关闭标记重新提示');
    assert.match(textOf(tip), /小米登录已失效/);
    assert.ok(textOf(tip).includes(lastError), '失效态应展示具体失效原因');
    assert.doesNotMatch(textOf(tip), /小米音箱未登录/);

    const close = findCloseButton(root);
    assert.ok(close);
    close.onClick();
    await vue.nextTick();
    assert.equal(findTip(root), null, '点击关闭按钮必须能关掉本次失效提示');
    assert.equal(storage.getItem(DISMISS_KEY), '1', '失效态关闭不破坏原有持久化标记');
  });
}

test('重新登录成功后复位失效关闭记忆，下一次登录失效仍会重新提示', async (t) => {
  const { root, output } = mountPanel(t, {
    persistedDismissed: true,
    auth: { lastError: '小米登录态已失效，请重新扫码登录' },
  });
  assert.ok(findTip(root));
  findCloseButton(root).onClick();
  await vue.nextTick();
  assert.equal(findTip(root), null);

  output.xiaomiAuth = makeAuth({ loggedIn: true, userId: '12345' });
  await vue.nextTick();
  assert.equal(findTip(root), null);

  output.xiaomiAuth = makeAuth({ lastError: '小米登录态已失效，请重新扫码登录' });
  await vue.nextTick();
  const tip = findTip(root);
  assert.ok(tip, '重新登录后再次失效应重新提示');
  assert.match(textOf(tip), /小米登录已失效/);
});
