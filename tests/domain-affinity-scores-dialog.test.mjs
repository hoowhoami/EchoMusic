import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc';

const dialogFile = new URL(
  '../src/renderer/views/settings/components/DomainAffinityScoresDialog.vue',
  import.meta.url,
);

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  await vue.nextTick();
  await new Promise((resolve) => setImmediate(resolve));
  await vue.nextTick();
};

// 与 content-blacklist 测试相同：无 DOM 环境下挂载组件以提供当前实例（defineModel 需要）
const createRenderer = () =>
  vue.createRenderer({
    createElement: (tag) => ({ tag, children: [] }),
    createText: (text) => ({ text }),
    createComment: (text) => ({ text }),
    setText() {},
    setElementText() {},
    patchProp() {},
    insert(node, parent) {
      node.parent = parent;
      parent.children.push(node);
    },
    remove(node) {
      if (node.parent) node.parent.children = node.parent.children.filter((n) => n !== node);
    },
    parentNode: (node) => node.parent,
    nextSibling: () => null,
  });

const renderer = createRenderer();

function compileDialogTemplate(descriptor, script) {
  const compiled = compileTemplate({
    source: descriptor.template.content,
    filename: 'DomainAffinityScoresDialog.vue',
    id: 'domain-affinity-dialog-template',
    compilerOptions: { bindingMetadata: script.bindings },
  });
  assert.deepEqual(compiled.errors, []);
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    transformSync(compiled.code, { loader: 'js', format: 'cjs' }).code,
  )(
    (id) => {
      assert.equal(id, 'vue');
      return vue;
    },
    module,
    module.exports,
  );
  return module.exports.render;
}

const walkVNodes = (node, visit) => {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkVNodes(child, visit);
    return;
  }
  visit(node);
  if (node.children && typeof node.children === 'object' && !Array.isArray(node.children)) {
    for (const slot of Object.values(node.children)) {
      if (typeof slot === 'function') walkVNodes(slot(), visit);
    }
  } else if (node.children) {
    walkVNodes(node.children, visit);
  }
};

const vnodeText = (node) => {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(vnodeText).join('');
  if (typeof node === 'function') return vnodeText(node());
  if (node.children && typeof node.children === 'object' && !Array.isArray(node.children)) {
    return Object.values(node.children)
      .map((slot) => vnodeText(slot))
      .join('');
  }
  return vnodeText(node.children);
};

const findVNodes = (tree, predicate) => {
  const found = [];
  walkVNodes(tree, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
};

const hasClass = (node, name) => {
  const value = node.props?.class;
  if (Array.isArray(value)) return value.some((item) => String(item).split(/\s+/).includes(name));
  return String(value ?? '')
    .split(/\s+/)
    .includes(name);
};

function setupDialog(t, options = {}) {
  const source = readFileSync(dialogFile, 'utf8');
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: 'domain-affinity-dialog-test' });
  const render = compileDialogTemplate(descriptor, script);

  const hydrationCalls = [];
  const waitForSqlitePersistHydration = async () => {
    hydrationCalls.push(1);
    if (options.waitForHydration) await options.waitForHydration();
  };
  const resetCalls = [];
  const store = vue.reactive({
    scoreEntries: options.scoreEntries ?? [],
    async resetScores() {
      resetCalls.push(1);
      if (options.resetScores) return await options.resetScores(store);
      store.scoreEntries = [];
    },
  });

  const code = transformSync(script.content, { loader: 'ts', format: 'cjs' }).code;
  const module = { exports: {} };
  const deps = {
    vue,
    '@/stores/domainAffinity': { useDomainAffinityStore: () => store },
    '@/stores/sqlitePersist': { waitForSqlitePersistHydration },
    '@/components/ui/Dialog.vue': {},
    '@/components/ui/Button.vue': {},
  };
  new Function('require', 'module', 'exports', code)(
    (id) => {
      assert.ok(id in deps, id);
      return deps[id];
    },
    module,
    module.exports,
  );

  const hostProps = vue.reactive({ open: options.open ?? true });
  const updates = [];
  let view;
  const Component = {
    ...module.exports.default,
    setup(props, ctx) {
      view = module.exports.default.setup(props, ctx);
      return () => null;
    },
  };
  const app = renderer.createApp({
    setup() {
      return () =>
        vue.h(Component, {
          open: hostProps.open,
          'onUpdate:open': (value) => {
            updates.push(value);
            hostProps.open = value;
          },
        });
    },
  });
  app.mount({ children: [] });
  t.after(() => app.unmount());

  let cache = [];
  const renderView = () => {
    const setup = vue.proxyRefs({
      ...view,
      Dialog: { name: 'Dialog' },
      Button: { name: 'Button' },
    });
    return render({}, cache, {}, setup, {}, {});
  };
  const findDialog = (title) =>
    findVNodes(
      renderView(),
      (node) => node.type?.name === 'Dialog' && node.props?.title === title,
    )[0];
  const findButton = (tree, label) =>
    findVNodes(tree, (node) => node.type?.name === 'Button' && vnodeText(node).includes(label))[0];

  return {
    view,
    store,
    descriptor,
    source,
    render,
    renderView,
    findDialog,
    findButton,
    updates,
    hostProps,
    hydrationCalls,
    resetCalls,
  };
}

const sampleEntries = () => [
  {
    networkKey: 'aaaaaaaabbbbcccc',
    domain: 'high.example.com',
    score: 120,
    failures: 2,
    willDeduct: true,
  },
  {
    networkKey: 'dddddddddeeeeeee',
    domain: 'zero.example.com',
    score: 0,
    failures: 0,
    willDeduct: false,
  },
];

test('左右分栏按网络隔离域名，所选网络内高分优先并实时更新状态', async (t) => {
  const entries = sampleEntries();
  const low = {
    ...entries[0],
    domain: 'low.example.com',
    score: 5,
    failures: 0,
    willDeduct: false,
  };
  const dialog = setupDialog(t, { scoreEntries: [low, entries[1], entries[0]] });
  await flush();

  assert.equal(dialog.view.loading.value, false);
  assert.equal(dialog.view.loadError.value, '');
  assert.equal(dialog.view.networkEntries.value.length, 2);
  assert.equal(dialog.view.selectedNetworkKey.value, entries[0].networkKey);
  assert.deepEqual(
    dialog.view.visibleScoreEntries.value.map((entry) => entry.domain),
    ['high.example.com', 'low.example.com'],
  );
  assert.equal(dialog.view.networkLabel(dialog.view.networkEntries.value[0]), '网络 · aaaaaaaa');
  assert.equal(dialog.view.networkEntries.value[0].domainCount, 2);
  assert.equal(dialog.view.networkEntries.value[0].totalScore, 125);

  let tree = dialog.renderView();
  let rows = findVNodes(tree, (node) => hasClass(node, 'affinity-score-row'));
  assert.equal(rows.length, 2, '右侧仅展示所选网络的两个域名');
  assert.doesNotMatch(rows.map(vnodeText).join(''), /zero\.example\.com/);
  const networkButtons = findVNodes(
    tree,
    (node) => node.type === 'button' && node.props?.['data-network-key'],
  );
  assert.equal(networkButtons.length, 2);
  assert.equal(networkButtons[0].props['aria-pressed'], true);
  assert.equal(networkButtons[1].props['aria-pressed'], false);
  const columns = findVNodes(tree, (node) => hasClass(node, 'affinity-scores-columns'))[0];
  assert.ok(columns);
  assert.ok(hasClass(columns.children[0], 'affinity-networks'), '左侧为网络列表');
  assert.ok(hasClass(columns.children[1], 'affinity-domains'), '右侧为所选网络域名');
  assert.match(vnodeText(rows[0]), /high\.example\.com/);
  assert.match(vnodeText(rows[0]), /120 分/);
  assert.doesNotMatch(vnodeText(rows[0]), /网络 · dddddddd/);
  assert.match(vnodeText(rows[0]), /连续失败 2 次/);
  assert.match(vnodeText(rows[0]), /下次失败扣 1 分/);
  assert.ok(
    findVNodes(rows[0], (node) => hasClass(node, 'is-danger')).length > 0,
    '即将扣分状态应使用红色危险样式',
  );
  assert.doesNotMatch(vnodeText(rows[0]), /下次失败仅记录/);

  assert.match(vnodeText(rows[1]), /low\.example\.com/);
  networkButtons[1].props.onClick();
  await vue.nextTick();
  assert.equal(dialog.view.selectedNetworkKey.value, entries[1].networkKey);
  tree = dialog.renderView();
  rows = findVNodes(tree, (node) => hasClass(node, 'affinity-score-row'));
  assert.equal(rows.length, 1, '切换网络后不能混入其他网络域名');
  assert.match(vnodeText(rows[0]), /zero\.example\.com/);
  assert.doesNotMatch(vnodeText(rows[0]), /high\.example\.com|low\.example\.com/);
  assert.match(vnodeText(rows[0]), /0 分/);
  assert.match(vnodeText(rows[0]), /下次失败仅记录/);
  assert.match(vnodeText(rows[0]), /已是最低 0 分，不会变成负数/);
  assert.equal(findVNodes(rows[0], (node) => hasClass(node, 'is-danger')).length, 0);

  // store 条目变化时 computed 实时跟随
  dialog.store.scoreEntries = [
    {
      networkKey: 'aaaaaaaabbbbcccc',
      domain: 'high.example.com',
      score: 150,
      failures: 0,
      willDeduct: false,
    },
    low,
    entries[1],
  ];
  await vue.nextTick();
  assert.equal(
    dialog.view.selectedNetworkKey.value,
    entries[1].networkKey,
    '其他网络积分更新不改变当前选择',
  );
  dialog.view.selectNetwork(entries[0].networkKey);
  await vue.nextTick();
  assert.equal(dialog.view.visibleScoreEntries.value[0].score, 150);
  assert.equal(dialog.view.visibleScoreEntries.value[0].willDeduct, false);
  tree = dialog.renderView();
  rows = findVNodes(tree, (node) => hasClass(node, 'affinity-score-row'));
  assert.match(vnodeText(rows[0]), /150 分/);
  assert.match(vnodeText(rows[0]), /下次失败仅记录/);

  // 左右分栏兼容窄屏；列表可滚动，长域名省略时带 title
  const mainDialog = dialog.findDialog('域名亲和性分数');
  assert.match(String(mainDialog.props.contentStyle.width), /760px/);
  assert.match(
    dialog.descriptor.styles[0].content,
    /grid-template-columns:\s*minmax\(130px, 180px\) minmax\(0, 1fr\)/,
  );
  assert.match(dialog.descriptor.styles[0].content, /@media\s*\(max-width:\s*640px\)/);
  assert.match(String(mainDialog.props.contentStyle.width), /92vw/);
  assert.match(dialog.descriptor.template.content, /:title="entry\.domain"/);
  assert.notEqual(mainDialog.props.noScroll, true, '复用 Dialog 内置滚动区域并保持页脚固定');
  assert.doesNotMatch(
    dialog.descriptor.styles[0].content,
    /overflow-y:\s*auto/,
    '不叠加内层滚动条',
  );
  assert.match(dialog.descriptor.styles[0].content, /text-overflow:\s*ellipsis/);
});

test('同名域名在不同网络中独立展示，右侧只显示选中网络的分数', async (t) => {
  const entries = [
    { ...sampleEntries()[1], domain: 'same.example.com', score: 99 },
    { ...sampleEntries()[0], domain: 'same.example.com', score: 10 },
  ];
  const dialog = setupDialog(t, { scoreEntries: entries });
  await flush();
  assert.equal(dialog.view.visibleScoreEntries.value.length, 1);
  assert.equal(dialog.view.visibleScoreEntries.value[0].score, 10);
  let rows = findVNodes(dialog.renderView(), (node) => hasClass(node, 'affinity-score-row'));
  assert.equal(rows.length, 1);
  assert.match(vnodeText(rows[0]), /10 分/);
  assert.doesNotMatch(vnodeText(rows[0]), /99 分/);
  dialog.view.selectNetwork(entries[0].networkKey);
  await vue.nextTick();
  rows = findVNodes(dialog.renderView(), (node) => hasClass(node, 'affinity-score-row'));
  assert.equal(rows.length, 1);
  assert.match(vnodeText(rows[0]), /99 分/);
  assert.doesNotMatch(vnodeText(rows[0]), /10 分/);
});

test('网络实时增删保持已有选择，所选网络删除或全部重置后正确回落', async (t) => {
  const entries = sampleEntries();
  const dialog = setupDialog(t, { scoreEntries: entries });
  await flush();
  dialog.view.selectNetwork(entries[1].networkKey);
  const added = {
    ...entries[0],
    networkKey: 'eeeeeeeeffffff',
    domain: 'new.example.com',
    score: 999,
  };
  dialog.store.scoreEntries = [added, ...entries];
  await vue.nextTick();
  assert.equal(dialog.view.selectedNetworkKey.value, entries[1].networkKey);
  assert.deepEqual(
    dialog.view.visibleScoreEntries.value.map((entry) => entry.domain),
    ['zero.example.com'],
  );
  dialog.view.selectNetwork('unknown-network');
  assert.equal(dialog.view.selectedNetworkKey.value, entries[1].networkKey, '不能选择不存在的网络');
  dialog.store.scoreEntries = [added, entries[0]];
  await vue.nextTick();
  assert.equal(
    dialog.view.selectedNetworkKey.value,
    entries[0].networkKey,
    '原网络消失后选择剩余第一个网络',
  );
  assert.deepEqual(
    dialog.view.visibleScoreEntries.value.map((entry) => entry.domain),
    ['high.example.com'],
  );
  dialog.store.scoreEntries = [];
  await vue.nextTick();
  assert.equal(dialog.view.selectedNetworkKey.value, '');
  assert.deepEqual(dialog.view.networkEntries.value, []);
  assert.deepEqual(dialog.view.visibleScoreEntries.value, []);
  assert.match(vnodeText(dialog.renderView()), /暂无域名分数记录/);
  dialog.store.scoreEntries = [added];
  await vue.nextTick();
  assert.equal(dialog.view.selectedNetworkKey.value, added.networkKey);
  assert.equal(dialog.view.visibleScoreEntries.value[0].domain, added.domain);
});

test('空态与加载等待持久化恢复，打开时重新等待恢复', async (t) => {
  const hydration = deferred();
  const loadingFixture = setupDialog(t, {
    scoreEntries: [],
    waitForHydration: () => hydration.promise,
  });
  await vue.nextTick();
  assert.equal(loadingFixture.view.loading.value, true);
  assert.match(vnodeText(loadingFixture.renderView()), /正在加载分数/);
  assert.equal(loadingFixture.hydrationCalls.length, 1);

  hydration.resolve();
  await flush();
  assert.equal(loadingFixture.view.loading.value, false);
  assert.match(vnodeText(loadingFixture.renderView()), /暂无域名分数记录/);

  // 重新打开弹窗会再次等待持久化恢复
  loadingFixture.view.open.value = false;
  await flush();
  loadingFixture.view.open.value = true;
  await flush();
  assert.equal(loadingFixture.hydrationCalls.length, 2);
  assert.equal(loadingFixture.view.loading.value, false);

  const failedHydration = setupDialog(t, {
    scoreEntries: [],
    waitForHydration: async () => {
      throw new Error('数据库未就绪');
    },
  });
  await flush();
  assert.equal(failedHydration.view.loading.value, false);
  assert.equal(failedHydration.view.loadError.value, '数据库未就绪');
  assert.match(vnodeText(failedHydration.renderView()), /数据库未就绪/);
});

test('查看重置按钮只打开二次确认，取消不调用重置且不能绕过确认', async (t) => {
  const dialog = setupDialog(t, { scoreEntries: sampleEntries() });
  await flush();
  assert.equal(dialog.view.showResetConfirm.value, false);

  // 没有确认标记时直接调用确认不会触发重置
  await dialog.view.confirmReset();
  assert.equal(dialog.resetCalls.length, 0);
  assert.equal(dialog.store.scoreEntries.length, 2);

  const mainDialog = dialog.findDialog('域名亲和性分数');
  const resetButton = dialog.findButton(mainDialog, '重置全部分数');
  assert.ok(resetButton, '列表底部应有重置全部分数按钮');
  assert.equal(resetButton.props.variant, 'danger');
  resetButton.props.onClick();
  await vue.nextTick();
  assert.equal(dialog.view.showResetConfirm.value, true);
  assert.equal(dialog.resetCalls.length, 0, '点击按钮只应打开确认弹窗');
  assert.equal(dialog.store.scoreEntries.length, 2);
  assert.equal(dialog.view.open.value, true);

  const confirmDialog = dialog.findDialog('重置全部分数');
  assert.ok(confirmDialog, '应显示二次确认弹窗');
  const description = confirmDialog.props.description;
  assert.match(description, /所有网络/);
  assert.match(description, /连续失败记录/);
  assert.match(description, /不可撤销/);
  assert.match(description, /继续正常计分/);
  assert.equal(confirmDialog.props.showClose, true);
  assert.equal(confirmDialog.props.closeOnEscape, true);
  assert.equal(confirmDialog.props.closeOnInteractOutside, true);

  const confirmButton = dialog.findButton(confirmDialog, '确认重置');
  assert.ok(confirmButton);
  assert.equal(confirmButton.props.variant, 'danger');
  assert.equal(confirmButton.props.disabled, false);

  const cancelButton = dialog.findButton(confirmDialog, '取消');
  assert.ok(cancelButton);
  assert.equal(cancelButton.props.variant, 'outline');
  cancelButton.props.onClick();
  await vue.nextTick();
  assert.equal(dialog.view.showResetConfirm.value, false);
  assert.equal(dialog.resetCalls.length, 0, '取消不应调用重置');
  assert.equal(dialog.store.scoreEntries.length, 2);
});

test('确认重置只调用一次 resetScores，忙碌时拦截重入与关闭，成功后保留列表显示空态', async (t) => {
  const resetTask = deferred();
  const dialog = setupDialog(t, {
    scoreEntries: sampleEntries(),
    resetScores: (store) =>
      resetTask.promise.then(() => {
        store.scoreEntries = [];
      }),
  });
  await flush();

  dialog.view.openResetConfirm();
  await vue.nextTick();
  const confirmDialog = dialog.findDialog('重置全部分数');
  const confirmButton = dialog.findButton(confirmDialog, '确认重置');
  const first = confirmButton.props.onClick();

  assert.equal(dialog.resetCalls.length, 1);
  assert.equal(dialog.view.resetting.value, true);
  assert.equal(dialog.view.showResetConfirm.value, true);

  // 忙碌期间禁止重入
  await dialog.view.confirmReset();
  dialog.view.openResetConfirm();
  dialog.view.cancelReset();
  dialog.view.resetConfirmOpen.value = false;
  assert.equal(dialog.resetCalls.length, 1, '重置进行中不得重复调用');
  assert.equal(dialog.view.showResetConfirm.value, true, '重置进行中不得关闭确认弹窗');

  // 忙碌期间禁用关闭入口与按钮
  const busyDialog = dialog.findDialog('重置全部分数');
  assert.equal(busyDialog.props.showClose, false);
  assert.equal(busyDialog.props.closeOnEscape, false);
  assert.equal(busyDialog.props.closeOnInteractOutside, false);
  const busyConfirm = dialog.findButton(busyDialog, '确认重置');
  const busyCancel = dialog.findButton(busyDialog, '取消');
  assert.equal(busyConfirm.props.disabled, true);
  assert.equal(busyConfirm.props.loading, true);
  assert.equal(busyCancel.props.disabled, true);

  resetTask.resolve();
  await first;
  await flush();

  assert.equal(dialog.resetCalls.length, 1);
  assert.equal(dialog.view.resetting.value, false);
  assert.equal(dialog.view.showResetConfirm.value, false, '成功后关闭确认弹窗');
  assert.equal(dialog.view.open.value, true, '成功后保留分数列表弹窗');
  assert.equal(dialog.store.scoreEntries.length, 0);
  assert.match(vnodeText(dialog.renderView()), /暂无域名分数记录/);
});

test('重置失败保留确认弹窗并显示错误，随后可重试成功', async (t) => {
  let attempt = 0;
  const dialog = setupDialog(t, {
    scoreEntries: sampleEntries(),
    resetScores: async (store) => {
      attempt++;
      if (attempt === 1) throw new Error('存储写入失败');
      store.scoreEntries = [];
    },
  });
  await flush();

  dialog.view.openResetConfirm();
  await dialog.view.confirmReset();
  await flush();

  assert.equal(dialog.resetCalls.length, 1);
  assert.equal(dialog.view.resetting.value, false);
  assert.equal(dialog.view.showResetConfirm.value, true, '失败时应保留确认弹窗');
  assert.equal(dialog.view.open.value, true);
  assert.equal(dialog.view.resetError.value, '存储写入失败');
  const tree = dialog.renderView();
  const errorNode = findVNodes(tree, (node) => hasClass(node, 'affinity-reset-error'))[0];
  assert.ok(errorNode, '确认弹窗中应显示错误提示');
  assert.equal(errorNode.props.role, 'alert');
  assert.match(vnodeText(errorNode), /存储写入失败/);
  assert.equal(dialog.store.scoreEntries.length, 2, '失败时不清空已有分数');

  await dialog.view.confirmReset();
  await flush();
  assert.equal(dialog.resetCalls.length, 2);
  assert.equal(dialog.view.resetting.value, false);
  assert.equal(dialog.view.showResetConfirm.value, false);
  assert.equal(dialog.view.resetError.value, '');
  assert.equal(dialog.view.open.value, true);
  assert.equal(dialog.store.scoreEntries.length, 0);
  assert.match(vnodeText(dialog.renderView()), /暂无域名分数记录/);
});

test('分数弹窗状态展示与入口开关无关，空态与滚动列表均有中文提示', (t) => {
  const fixture = setupDialog(t, { scoreEntries: sampleEntries() });
  const source = fixture.source;
  assert.doesNotMatch(source, /domainAffinityEnabled/);
  assert.doesNotMatch(source, /useSettingStore/);
  assert.match(source, /defineModel<boolean>\('open', \{ default: false \}\)/);
  assert.match(source, /左侧选择网络，右侧仅显示该网络的 CDN 域名分数，高分优先显示/);
  assert.match(source, /v-for="entry in visibleScoreEntries"/);
  assert.doesNotMatch(source, /v-for="entry in scoreEntries"/);
  assert.match(source, /var\(--control-danger-text\)/);
  assert.doesNotMatch(source, /var\(--color-danger\)/);
  assert.match(source, /分数最低为 0 分，不会变成负数/);
  assert.match(source, /下次失败扣 1 分/);
  assert.match(source, /下次失败仅记录/);
  assert.match(source, /连续失败 \{\{ entry\.failures \}\} 次/);
  assert.match(source, /网络 · \$\{entry\.networkKey\.slice\(0, 8\)\}/);
  assert.match(source, /暂无域名分数记录/);
});
