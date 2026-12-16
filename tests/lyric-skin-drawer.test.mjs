import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { build } from 'esbuild';
import { parse, compileScript } from '@vue/compiler-sfc';
import { createRenderer, defineComponent, h, nextTick, reactive, ref } from 'vue';

const require = createRequire(import.meta.url);
const root = resolve('.');
const fixture = {};
const stubs = {
  '@/stores/setting': 'export const useSettingStore = () => fixture.settings;',
  '@/plugins/lyricsPage': `
    export const HOST_SKIN_PREFIX = 'host:';
    export const lyricsPages = { get value() { return fixture.skins; } };
    export const resolveLyricsPage = (key) => fixture.skins.find((skin) => skin.key === key);
    export const resolveLyricSkinKey = (provider, viewMode) => {
      if (String(provider).startsWith('host:')) return provider;
      if (provider === 'host') {
        const mode = ['portrait', 'lyric', 'amll', 'fullCover'].includes(viewMode)
          ? viewMode
          : 'cover';
        return 'host:' + mode;
      }
      return provider;
    };
    export const retryAndSelectLyricsPage = (key, apply) => apply(key);
  `,
  '@/icons': 'export const iconChevronLeft = {}, iconMusic = {}, iconSettings = {};',
};
const bundle = await build({
  stdin: {
    contents: `export { default as Drawer } from './src/renderer/views/lyric/LyricSettingsDrawer.vue';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
  plugins: [
    {
      name: 'skin-drawer-fixture',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === 'vue') return { path: 'vue', external: true };
          if (stubs[args.path]) return { path: args.path, namespace: 'fixture' };
          if (args.path.endsWith('.vue')) {
            const file = args.path.startsWith('@/')
              ? resolve(root, 'src/renderer', args.path.slice(2))
              : resolve(args.resolveDir, args.path);
            return {
              path: file,
              namespace: basename(file) === 'LyricSettingsDrawer.vue' ? 'sfc' : 'component',
            };
          }
        });
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents: stubs[args.path],
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'component' }, (args) => {
          const name = basename(args.path, '.vue');
          return {
            contents: `
              const { h } = require('vue');
              const flatten = (slots) => Object.values(slots).flatMap((slot) => {
                if (!slot) return [];
                const out = slot();
                if (Array.isArray(out)) return out;
                return out == null || typeof out === 'boolean' ? [] : [out];
              });
              module.exports = { name: ${JSON.stringify(name)}, inheritAttrs: false,
                setup(_, { attrs, slots }) {
                  return () => h(${JSON.stringify(name)}, attrs, flatten(slots));
                } };
            `,
            loader: 'js',
          };
        });
        builder.onLoad({ filter: /.*/, namespace: 'sfc' }, (args) => {
          const { descriptor } = parse(readFileSync(args.path, 'utf8'), { filename: args.path });
          return {
            contents: compileScript(descriptor, { id: args.path, inlineTemplate: true }).content,
            loader: 'ts',
            resolveDir: resolve(args.path, '..'),
          };
        });
      },
    },
  ],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', 'fixture', bundle.outputFiles[0].text)(
  require,
  module,
  module.exports,
  fixture,
);
const Drawer = module.exports.Drawer;

const node = (type, text = '') => ({ type, text, children: [], props: {}, parent: null });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => node('#text', text),
  createComment: (text) => node('#comment', text),
  setText: (el, text) => {
    el.text = text;
  },
  setElementText: (el, text) => {
    el.text = text;
    el.children = [];
  },
  parentNode: (el) => el.parent,
  nextSibling: (el) => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  patchProp: (el, name, old, value) => {
    el.props[name] = value;
  },
  insert(el, parent, anchor = null) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
    el.parent = parent;
    const at = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(at < 0 ? parent.children.length : at, 0, el);
  },
  remove(el) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
    el.parent = null;
  },
});
const flatten = (tree) => [tree, ...tree.children.flatMap(flatten)];
const findAll = (tree, predicate) => flatten(tree).filter(predicate);
const textOf = (tree) =>
  flatten(tree)
    .filter((item) => item.type !== '#comment')
    .map((item) => item.text || '')
    .join('');
const hasClass = (node, name) =>
  String(node.props.class ?? '')
    .split(/\s+/)
    .includes(name);
const gear = (tree, title) =>
  findAll(
    tree,
    (item) =>
      item.type === 'Button' &&
      hasClass(item, 'skin-card-settings') &&
      String(item.props.tooltip) === `${title}设置`,
  )[0];
const cardMain = (tree, title) =>
  findAll(tree, (item) => item.type === 'button' && hasClass(item, 'skin-card-main')).find(
    (item) => textOf(item).trim() === title,
  );
const backButton = (tree) =>
  findAll(tree, (item) => item.type === 'Button' && item.props.tooltip === '返回换肤')[0];
const click = (item) => {
  assert.equal(typeof item?.props?.onClick, 'function', `missing onClick on ${item?.type}`);
  item.props.onClick();
};
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await nextTick();
};

const makeSkin = ({
  key,
  title,
  pluginId = 'host',
  id = key.replace(/^host:/, ''),
  settings = { defaults: {}, component: {} },
}) => ({
  pluginId,
  id,
  key,
  title,
  component: {},
  titlebar: 'host',
  tools: 'host',
  ...(settings ? { settings } : {}),
});

function setup(t) {
  fixture.settings = reactive({
    lyricsPageProvider: 'host:cover',
    lyricViewMode: 'cover',
    lyricPageBackgroundStyle: 'solid',
    lyricPageBackgroundBlur: false,
    lyricPageBackgroundRhythm: false,
    lyricPageBackgroundStyleConflict: false,
  });
  fixture.skins = reactive([
    makeSkin({ key: 'host:cover', title: '封面' }),
    makeSkin({ key: 'host:portrait', title: '写真', id: 'portrait' }),
    makeSkin({ key: 'host:lyric', title: '简洁歌词', id: 'lyric' }),
    makeSkin({ key: 'host:amll', title: 'Apple Music', id: 'amll' }),
    makeSkin({ key: 'host:fullCover', title: '全屏封面', id: 'fullCover' }),
    makeSkin({
      key: '["p","custom"]',
      title: '插件皮肤',
      pluginId: 'p',
      id: 'custom',
    }),
    makeSkin({
      key: '["p","plain"]',
      title: '无设置插件',
      pluginId: 'p',
      id: 'plain',
      settings: null,
    }),
  ]);
  const tree = node('root');
  const open = ref(true);
  const view = ref('skins');
  const Root = defineComponent({
    setup() {
      return () =>
        h(Drawer, {
          open: open.value,
          view: view.value,
          'onUpdate:open': (value) => {
            open.value = value;
          },
          'onUpdate:view': (value) => {
            view.value = value;
          },
          onOpenGlobalSettings: () => {},
        });
    },
  });
  const app = renderer.createApp(Root);
  app.component('Icon', { render: () => h('Icon') });
  app.mount(tree);
  t.after(() => app.unmount());
  return { tree, open, view };
}

afterEach(() => {
  fixture.skins = [];
  fixture.settings = {};
});

test('背景样式在透明度过高或开启毛玻璃时禁用并提示功能冲突', async (t) => {
  const { tree } = setup(t);
  await flush();
  const styleSelect = () =>
    findAll(tree, (item) => item.type === 'Select' && item.props['aria-label'] === '背景样式')[0];
  assert.equal(styleSelect().props.disabled, false);
  assert.equal(textOf(tree).includes('功能冲突'), false);

  fixture.settings.lyricPageBackgroundStyleConflict = true;
  await flush();
  assert.equal(styleSelect().props.disabled, true, '冲突时背景样式下拉应禁用');
  assert.equal(textOf(tree).includes('功能冲突'), true, '冲突时应展示提示');

  // 禁用期间即使触发更新也不能改写样式
  fixture.settings.lyricPageBackgroundStyle = 'solid';
  styleSelect().props['onUpdate:modelValue']('flow');
  assert.equal(fixture.settings.lyricPageBackgroundStyle, 'solid');
});

test('gears open any skin settings without switching the selected skin', async (t) => {
  const { tree, view } = setup(t);
  const gears = findAll(
    tree,
    (item) => item.type === 'Button' && hasClass(item, 'skin-card-settings'),
  );
  assert.equal(gears.length, 6);
  assert.equal(
    gears.some((item) => String(item.props.tooltip) === '无设置插件设置'),
    false,
  );
  assert.equal(findAll(tree, (item) => item.type === 'LyricSkinSettingsPanel').length, 0);

  // 点击未选中写真皮肤的齿轮：仅打开其设置，不改变当前选中的封面皮肤
  click(gear(tree, '写真'));
  await flush();
  assert.equal(view.value, 'settings');
  assert.equal(fixture.settings.lyricsPageProvider, 'host:cover');
  assert.equal(fixture.settings.lyricViewMode, 'cover');
  let panel = findAll(tree, (item) => item.type === 'LyricSkinSettingsPanel')[0];
  assert.equal(panel.props.skin.key, 'host:portrait');
  const subtitle = findAll(tree, (item) => hasClass(item, 'settings-subtitle'))[0];
  assert.equal(textOf(subtitle).trim(), '写真');

  click(backButton(tree));
  await flush();
  assert.equal(view.value, 'skins');

  // 点击未选中的皮肤卡只切换皮肤，不自动进入设置
  click(cardMain(tree, '写真'));
  await flush();
  assert.equal(fixture.settings.lyricsPageProvider, 'host:portrait');
  assert.equal(fixture.settings.lyricViewMode, 'portrait');
  assert.equal(view.value, 'skins');

  // 已选中的皮肤再次点击进入其设置
  click(cardMain(tree, '写真'));
  await flush();
  assert.equal(view.value, 'settings');
  panel = findAll(tree, (item) => item.type === 'LyricSkinSettingsPanel')[0];
  assert.equal(panel.props.skin.key, 'host:portrait');

  // 未选中的插件皮肤同样可以直接打开设置，选中状态保持不变
  click(backButton(tree));
  await flush();
  click(gear(tree, '插件皮肤'));
  await flush();
  assert.equal(view.value, 'settings');
  assert.equal(fixture.settings.lyricsPageProvider, 'host:portrait');
  panel = findAll(tree, (item) => item.type === 'LyricSkinSettingsPanel')[0];
  assert.equal(panel.props.skin.key, '["p","custom"]');

  // 外部直接打开设置视图时展示当前选中皮肤
  view.value = 'skins';
  await flush();
  view.value = 'settings';
  await flush();
  panel = findAll(tree, (item) => item.type === 'LyricSkinSettingsPanel')[0];
  assert.equal(panel.props.skin.key, 'host:portrait');
});

test('skin without settings stays on skins and editing skin removal exits settings', async (t) => {
  const { tree, view } = setup(t);
  click(cardMain(tree, '无设置插件'));
  await flush();
  assert.equal(fixture.settings.lyricsPageProvider, '["p","plain"]');
  assert.equal(view.value, 'skins');
  click(cardMain(tree, '无设置插件'));
  await flush();
  assert.equal(view.value, 'skins');
  assert.equal(findAll(tree, (item) => item.type === 'LyricSkinSettingsPanel').length, 0);

  // 打开插件皮肤设置后卸载该皮肤：自动退回换肤列表，且不改变当前选中
  click(gear(tree, '插件皮肤'));
  await flush();
  assert.equal(view.value, 'settings');
  fixture.skins.splice(
    fixture.skins.findIndex((skin) => skin.key === '["p","custom"]'),
    1,
  );
  await flush();
  assert.equal(view.value, 'skins');
  assert.equal(fixture.settings.lyricsPageProvider, '["p","plain"]');
});
