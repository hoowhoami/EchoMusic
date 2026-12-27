import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc';

const filename = 'src/renderer/views/settings/components/TaskbarLyricSettingsSection.vue';
const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename });
const script = compileScript(descriptor, { id: 'taskbar-single-line-settings' });
const compiledTemplate = compileTemplate({
  source: descriptor.template.content,
  filename,
  id: 'taskbar-single-line-settings',
  compilerOptions: { bindingMetadata: script.bindings },
});
assert.deepEqual(compiledTemplate.errors, []);

const loadTs = (path, imports = {}) => {
  const module = { exports: {} };
  runInNewContext(transformSync(readFileSync(path, 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module,
    exports: module.exports,
    console,
    require: (id) => imports[id] ?? {},
  });
  return module.exports;
};
const sharedTaskbar = loadTs('src/shared/taskbar.ts');

const evaluate = (code, imports, windowObject, mountedHooks = []) => {
  const module = { exports: {} };
  runInNewContext(transformSync(code, { loader: 'ts', format: 'cjs' }).code, {
    module,
    exports: module.exports,
    console,
    window: windowObject,
    require: (id) => {
      if (id === 'vue')
        return {
          ...vue,
          onMounted: (callback) => mountedHooks.push(callback),
          onUnmounted() {},
        };
      if (id in imports) return imports[id];
      throw new Error(`Unexpected dependency: ${id}`);
    },
  });
  return module.exports;
};

const renderTemplate = evaluate(compiledTemplate.code, {}).render;

const mountSection = async (initialSettings = {}) => {
  const calls = [];
  const mountedHooks = [];
  const state = {
    enabled: true,
    visible: true,
    settings: { ...sharedTaskbar.DEFAULT_TASKBAR_LYRIC_SETTINGS, ...initialSettings },
  };
  const windowObject = {
    electron: {
      platform: 'win32',
      taskbarLyric: {
        onStateChange: () => () => {},
        getState: async () => state,
        setEnabled: async () => state,
        setSettings: async (patch) => {
          calls.push(patch);
          state.settings = sharedTaskbar.normalizeTaskbarLyricSettings({
            ...state.settings,
            ...patch,
          });
          return state;
        },
      },
    },
  };
  const scriptModule = evaluate(
    script.content,
    {
      '@iconify/vue': { Icon: {} },
      '@/components/ui/Select.vue': { default: {} },
      '@/components/ui/Switch.vue': { default: {} },
      '@/components/ui/Slider.vue': { default: {} },
      '../../../../shared/taskbar': sharedTaskbar,
      '../constants': { sectionTitles: { taskbarLyric: { label: '任务栏歌词', icon: {} } } },
      './SettingsSectionShell.vue': { default: {} },
    },
    windowObject,
    mountedHooks,
  );
  const context = scriptModule.default.setup({}, { expose() {} });
  // 执行组件注册的 onMounted，模拟真实挂载时从主进程读取当前任务栏歌词状态。
  for (const hook of mountedHooks) await hook();
  context.barEnabled.value = true;
  // setup 返回的是 ref 容器，模拟 Vue 对 <script setup> 绑定对象的 proxyRefs 解包。
  const setupBindings = vue.proxyRefs(context);
  const renderTree = () => renderTemplate(setupBindings, [], setupBindings, setupBindings, {}, {});
  const findNodes = () => {
    const result = [];
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      result.push(node);
      if (Array.isArray(node.children)) visit(node.children);
      else if (node.children?.default) visit(node.children.default());
    };
    visit(renderTree());
    return result;
  };
  const collectText = () => {
    let text = '';
    const visit = (node) => {
      if (typeof node === 'string') {
        text += node;
        return;
      }
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      if (typeof node.children === 'string') text += node.children;
      else if (Array.isArray(node.children)) visit(node.children);
      else if (node.children?.default) visit(node.children.default());
    };
    visit(renderTree());
    return text;
  };
  return {
    context,
    calls,
    control: (label) => findNodes().find((node) => node.props?.['aria-label'] === label),
    hasText: (text) => collectText().includes(text),
  };
};

const propValue = (node, name) =>
  node.props?.[name] ?? node.props?.[name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)];
const triggerChange = (node, value) =>
  (node.props['onUpdate:modelValue'] ?? node.props['onUpdate:model-value'])(value);
const triggerCommit = (node, value) =>
  (node.props.onValueCommit ?? node.props['onValueCommit'])(value);

test('单行模式默认关闭；开启后下发设置、禁用显示翻译开关，关闭后恢复翻译偏好', async () => {
  const section = await mountSection({ showTranslation: true });
  assert.equal(section.context.barSettings.value.singleLine, false);
  const singleSwitch = section.control('单行模式');
  assert.ok(singleSwitch, '存在单行模式开关');
  assert.equal(propValue(singleSwitch, 'modelValue'), false);

  const beforeSingle = section.control('显示翻译');
  assert.equal(propValue(beforeSingle, 'disabled'), false);
  assert.equal(propValue(beforeSingle, 'modelValue'), true);
  assert.equal(propValue(section.control('任务栏歌词字号'), 'max'), 22);

  await triggerChange(singleSwitch, true);
  assert.deepEqual({ ...section.calls[0] }, { singleLine: true });
  assert.equal(propValue(section.control('单行模式'), 'modelValue'), true);
  const duringSingle = section.control('显示翻译');
  assert.equal(propValue(duringSingle, 'disabled'), true, '单行模式开启后禁用显示翻译开关');
  assert.equal(propValue(duringSingle, 'modelValue'), false, '单行模式下显示翻译开关呈关闭态');
  const singleSlider = section.control('任务栏歌词字号');
  assert.equal(propValue(singleSlider, 'max'), 48, '单行模式字号上限放宽到 48');
  assert.equal(section.hasText('单行模式可设置更大字号'), true, '单行生效时展示字号提示');

  await triggerCommit(singleSlider, 36);
  assert.equal(section.context.barSettings.value.fontSize, 36);
  assert.equal(propValue(section.control('任务栏歌词字号'), 'modelValue'), 36);

  await triggerChange(section.control('单行模式'), false);
  assert.deepEqual({ ...section.calls.at(-1) }, { singleLine: false });
  const afterSingle = section.control('显示翻译');
  assert.equal(propValue(afterSingle, 'disabled'), false);
  assert.equal(propValue(afterSingle, 'modelValue'), true, '关闭单行后恢复原显示翻译偏好');
  const doubleSlider = section.control('任务栏歌词字号');
  assert.equal(propValue(doubleSlider, 'max'), 22, '关闭单行后滑杆上限恢复 22');
  assert.equal(propValue(doubleSlider, 'modelValue'), 22, '关闭单行后滑杆显示值不超出上限');
  assert.equal(section.context.barSettings.value.fontSize, 36, '大字号偏好保留，不被截断丢失');
  assert.equal(section.hasText('单行模式可设置更大字号'), false, '两行模式不展示单行字号提示');

  await triggerChange(section.control('单行模式'), true);
  assert.equal(
    propValue(section.control('任务栏歌词字号'), 'modelValue'),
    36,
    '重开单行恢复大字号',
  );
  assert.equal(section.hasText('单行模式可设置更大字号'), true);
});

test('两行模式高字号按两行上限显示；封面隐藏单行开关时上限与提示仍按两行', async () => {
  const double = await mountSection({ fontSize: 36, singleLine: false, playingDisplay: 'both' });
  const doubleSlider = double.control('任务栏歌词字号');
  assert.equal(propValue(doubleSlider, 'max'), 22, '两行模式上限为 22');
  assert.equal(
    propValue(doubleSlider, 'modelValue'),
    22,
    '两行模式即使外部传入较高字号，滑杆显示值也按两行上限夹取',
  );
  assert.equal(double.hasText('单行模式可设置更大字号'), false, '两行模式不显示单行字号提示');

  const cover = await mountSection({ fontSize: 36, singleLine: true, playingDisplay: 'cover' });
  assert.equal(cover.control('单行模式'), undefined, '封面态隐藏单行开关');
  const coverSlider = cover.control('任务栏歌词字号');
  assert.equal(propValue(coverSlider, 'max'), 22, '封面态字号上限按两行');
  assert.equal(propValue(coverSlider, 'modelValue'), 22, '封面态滑杆显示值按两行上限夹取');
  assert.equal(
    cover.hasText('单行模式可设置更大字号'),
    false,
    '封面态即使持久化 singleLine=true 也不显示单行字号提示',
  );
  assert.equal(cover.hasText('单行模式下禁止显示翻译和音译'), false, '封面态隐藏单行相关提示');

  await triggerCommit(coverSlider, 36);
  assert.equal(cover.context.barSettings.value.fontSize, 36, '封面态持久化仍保留大字号偏好');
  assert.equal(
    propValue(cover.control('任务栏歌词字号'), 'modelValue'),
    22,
    '封面态持久化保留 36 后，滑杆显示值仍按生效字号夹取为 22',
  );
  assert.equal(
    sharedTaskbar.taskbarLyricEffectiveFontSize(cover.context.barSettings.value),
    22,
    '封面态实际生效字号按两行上限夹取',
  );

  // 共享判定的唯一口径与持久化范围校验规则。
  assert.equal(
    sharedTaskbar.isTaskbarSingleLineEffective({ singleLine: true, playingDisplay: 'cover' }),
    false,
  );
  assert.equal(
    sharedTaskbar.isTaskbarSingleLineEffective({ singleLine: true, playingDisplay: 'lyrics' }),
    true,
  );
  assert.equal(
    sharedTaskbar.isTaskbarSingleLineEffective({ singleLine: false, playingDisplay: 'both' }),
    false,
  );
  assert.equal(
    sharedTaskbar.taskbarLyricFontSizeMax({ singleLine: true, playingDisplay: 'both' }),
    48,
  );
  assert.equal(
    sharedTaskbar.taskbarLyricFontSizeMax({ singleLine: true, playingDisplay: 'cover' }),
    22,
  );
  assert.equal(
    sharedTaskbar.normalizeTaskbarLyricSettings({
      fontSize: 36,
      singleLine: true,
      playingDisplay: 'cover',
    }).fontSize,
    36,
    '封面态持久化字号保留 11–48 内的原值',
  );
  assert.equal(
    sharedTaskbar.normalizeTaskbarLyricSettings({ fontSize: 999 }).fontSize,
    48,
    '持久化字号超出 48 时夹取到 48',
  );
  assert.equal(
    sharedTaskbar.normalizeTaskbarLyricSettings({ fontSize: 5 }).fontSize,
    11,
    '持久化字号低于 11 时夹取到 11',
  );
  assert.equal(
    sharedTaskbar.normalizeTaskbarLyricSettings({
      fontSize: 36,
      singleLine: true,
      playingDisplay: 'lyrics',
    }).fontSize,
    36,
    '单行生效时允许保留 48 以内大字号',
  );
  assert.equal(sharedTaskbar.MAX_TASKBAR_LYRIC_FONT_SIZE, 48);
  assert.equal(sharedTaskbar.TASKBAR_TWO_LINE_MAX_FONT_SIZE, 22);
});

test('开启单行前翻译已关闭时，关闭单行后仍保持关闭', async () => {
  const section = await mountSection({ showTranslation: false });
  await triggerChange(section.control('单行模式'), true);
  assert.equal(propValue(section.control('显示翻译'), 'modelValue'), false);
  await triggerChange(section.control('单行模式'), false);
  assert.equal(propValue(section.control('显示翻译'), 'modelValue'), false);
});
