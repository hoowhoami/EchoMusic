import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { computed, reactive } from 'vue';
import * as lyricSkinLeaf from '../src/shared/lyricSkin.ts';

const theme = { coverColor: '#123456', isDark: true };
const setting = { lyricPageAppearanceMode: 'dark' };

const loadConfigModule = () => {
  const { code } = transformSync(
    readFileSync(new URL('../src/renderer/views/lyric/skins/config.ts', import.meta.url), 'utf8'),
    { loader: 'ts', format: 'cjs' },
  );
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (id) => {
      if (id === '@/stores/theme') return { useThemeStore: () => theme };
      if (id === '@/stores/lyric') return { LYRIC_COVER_COLOR_VALUE: '__cover__' };
      if (id === '@/stores/setting') {
        return {
          LYRIC_PAGE_INK: '#1a1d22',
          resolveLyricPageIsDark: (mode, isDark) =>
            mode === 'light' ? false : mode === 'dark' ? true : isDark,
          useSettingStore: () => setting,
        };
      }
      if (id === '@/utils/color') {
        return {
          DEFAULT_ACCENT: '#0071e3',
          getNormalizedAccent: (color, isDark) => `${isDark ? 'dark' : 'light'}:${color}`,
        };
      }
      if (id === '../../../../shared/lyricSkin') return lyricSkinLeaf;
      return {};
    },
    module,
    module.exports,
  );
  return module.exports;
};

const config = loadConfigModule();

const settingStore = reactive({
  lyricsPageSkinConfigs: {},
  patchLyricSkinConfig(key, values) {
    this.lyricsPageSkinConfigs = {
      ...this.lyricsPageSkinConfigs,
      [key]: { ...values },
    };
  },
  resetLyricSkinConfig(key) {
    const next = { ...this.lyricsPageSkinConfigs };
    delete next[key];
    this.lyricsPageSkinConfigs = next;
  },
});

const loadUseLyricSkin = () => {
  const { code } = transformSync(
    readFileSync(
      new URL('../src/renderer/views/lyric/composables/useLyricSkin.ts', import.meta.url),
      'utf8',
    ),
    { loader: 'ts', format: 'cjs' },
  );
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (id) => {
      if (id === 'vue') return { computed };
      if (id === '@/stores/setting') return { useSettingStore: () => settingStore };
      if (id === '../skins/config') return config;
      return {};
    },
    module,
    module.exports,
  );
  return module.exports.useLyricSkin;
};

const { normalizeLyricSkinSettings } = config;
const defaultText = config.LYRIC_TEXT_STYLE_DEFAULTS;

test('HOST_SKIN_PREFIX 来自零依赖叶子模块，插件注册层不反向依赖皮肤视图配置', () => {
  assert.equal(config.HOST_SKIN_PREFIX, 'host:');
  assert.equal(config.HOST_SKIN_PREFIX, lyricSkinLeaf.HOST_SKIN_PREFIX);
  const registrySource = readFileSync(
    new URL('../src/renderer/plugins/lyricsPage.ts', import.meta.url),
    'utf8',
  );
  assert.match(registrySource, /from ['"]\.\.\/\.\.\/shared\/lyricSkin['"]/);
  assert.doesNotMatch(registrySource, /skins\/config['"]/);
});

test('新增分皮肤默认值与 Next 口径一致', () => {
  assert.equal(defaultText.lineSpacingScale, 1);
  assert.equal(defaultText.secondarySpacingScale, 1);
  assert.equal(defaultText.secondaryTextColor, '');
  assert.equal(defaultText.secondaryUseCoverColor, false);

  for (const defaults of [
    config.LYRIC_SKIN_COVER_DEFAULTS,
    config.LYRIC_SKIN_LYRIC_DEFAULTS,
    config.LYRIC_SKIN_PORTRAIT_DEFAULTS,
  ]) {
    assert.equal(defaults.lineSpacingScale, 1);
    assert.equal(defaults.secondarySpacingScale, 1);
    assert.equal(defaults.secondaryTextColor, '');
    assert.equal(defaults.secondaryUseCoverColor, false);
  }

  const ktv = config.LYRIC_SKIN_KTV_DEFAULTS;
  assert.equal(ktv.videoFit, false);
  assert.equal(ktv.fontWeightIndex, 8);
  assert.equal(ktv.playedColor, '');
  assert.equal(ktv.unplayedColor, '');
  assert.equal(ktv.secondaryTextColor, '');
  assert.equal(ktv.secondaryUseCoverColor, false);
  assert.equal(ktv.lineSpacingScale, 1);
  assert.equal(ktv.secondarySpacingScale, 1);
  assert.equal(ktv.highRefreshRate, false);
  assert.equal(ktv.wordFadeWidth, 0.05);

  assert.equal(config.LYRIC_SKIN_AMLL_DEFAULTS.wordFadeWidth, 0.5);
  assert.equal(config.LYRIC_SKIN_AMLL_DEFAULTS.alignPosition, 0.5);
  assert.equal(config.LYRIC_SKIN_AMLL_DEFAULTS.highRefreshRate, false);
});

test('全部内置皮肤自动收起开关默认关闭、延迟夹取 5~60 且按皮肤键独立持久化', () => {
  const defaultsFor = {
    'host:cover': config.LYRIC_SKIN_COVER_DEFAULTS,
    'host:portrait': config.LYRIC_SKIN_PORTRAIT_DEFAULTS,
    'host:lyric': config.LYRIC_SKIN_LYRIC_DEFAULTS,
    'host:amll': config.LYRIC_SKIN_AMLL_DEFAULTS,
    'host:fullCover': config.LYRIC_SKIN_FULL_COVER_DEFAULTS,
    'host:ktv': config.LYRIC_SKIN_KTV_DEFAULTS,
  };
  const keys = Object.keys(defaultsFor);
  assert.deepEqual(keys.slice().sort(), Object.values(config.HOST_SKIN_KEYS).slice().sort());

  for (const [key, defaults] of Object.entries(defaultsFor)) {
    assert.equal(defaults.autoCollapseEnabled, false);
    assert.equal(defaults.autoCollapseDelay, 5);

    const normalized = normalizeLyricSkinSettings(defaults, {
      autoCollapseEnabled: 'yes',
      autoCollapseDelay: 120.6,
      collapseHideControls: true,
    });
    assert.equal(normalized.autoCollapseEnabled, false);
    assert.equal(normalized.autoCollapseDelay, 60);
    if (key === 'host:portrait') {
      assert.equal(defaults.collapseHideControls, false);
      assert.equal(normalized.collapseHideControls, true);
    } else {
      // 非写真皮肤只有隐藏控制栏能力，不声明写真专用的「收起时隐藏控制栏」字段
      assert.equal('collapseHideControls' in defaults, false);
      assert.equal('collapseHideControls' in normalized, false);
    }
    assert.equal(
      normalizeLyricSkinSettings(defaults, { autoCollapseDelay: 1 }).autoCollapseDelay,
      5,
    );
  }

  const useLyricSkin = loadUseLyricSkin();
  // 模拟 AutoCollapseSkinSettings 的 preserveExtraFields 局部读写：不覆盖同皮肤其它字段
  settingStore.lyricsPageSkinConfigs = { 'host:cover': { dynamicAlbumCover: true } };
  keys.forEach((key, index) => {
    const handle = useLyricSkin(key, defaultsFor[key], { preserveExtraFields: true });
    handle.patch({
      autoCollapseEnabled: index % 2 === 0,
      autoCollapseDelay: 10 + index,
    });
  });
  keys.forEach((key, index) => {
    const handle = useLyricSkin(key, defaultsFor[key]);
    assert.equal(handle.settings.value.autoCollapseEnabled, index % 2 === 0);
    assert.equal(handle.settings.value.autoCollapseDelay, 10 + index);
  });
  assert.equal(settingStore.lyricsPageSkinConfigs['host:cover'].dynamicAlbumCover, true);

  // 关闭封面自己的开关不影响写真；写真的 collapseHideControls 只存在写真自己的配置里
  useLyricSkin('host:cover', defaultsFor['host:cover'], { preserveExtraFields: true }).patch({
    autoCollapseEnabled: false,
  });
  assert.equal(
    useLyricSkin('host:cover', defaultsFor['host:cover']).settings.value.autoCollapseEnabled,
    false,
  );
  assert.equal(
    useLyricSkin('host:cover', defaultsFor['host:cover']).settings.value.dynamicAlbumCover,
    true,
  );
  const portraitHandle = useLyricSkin('host:portrait', defaultsFor['host:portrait'], {
    preserveExtraFields: true,
  });
  portraitHandle.patch({ collapseHideControls: true });
  assert.equal(
    useLyricSkin('host:cover', defaultsFor['host:cover']).settings.value.collapseHideControls,
    undefined,
  );
  assert.equal(portraitHandle.settings.value.collapseHideControls, true);
  settingStore.lyricsPageSkinConfigs = {};
});

test('配置规范化按 Next 范围夹取数值并回退非法输入', () => {
  const n = (stored) => normalizeLyricSkinSettings(config.LYRIC_SKIN_KTV_DEFAULTS, stored);
  assert.equal(n({ fontScale: 9 }).fontScale, 1.4);
  assert.equal(n({ fontScale: 0.1 }).fontScale, 0.7);
  assert.equal(n({ fontScale: 'oops' }).fontScale, 1);
  assert.equal(n({ fontWeightIndex: 99 }).fontWeightIndex, 8);
  assert.equal(n({ fontWeightIndex: -3 }).fontWeightIndex, 0);
  assert.equal(n({ fontWeightIndex: 4.6 }).fontWeightIndex, 5);
  assert.equal(n({ lineSpacingScale: 0.1 }).lineSpacingScale, 0.5);
  assert.equal(n({ lineSpacingScale: 5 }).lineSpacingScale, 2);
  assert.equal(n({ secondarySpacingScale: -1 }).secondarySpacingScale, 0);
  assert.equal(n({ secondarySpacingScale: 3 }).secondarySpacingScale, 2);
  assert.equal(n({ wordFadeWidth: 0 }).wordFadeWidth, 0.05);
  assert.equal(n({ wordFadeWidth: 2 }).wordFadeWidth, 1);
  assert.equal(n({ videoQuality: 9 }).videoQuality, 4);
  assert.equal(n({ videoQuality: 0 }).videoQuality, 1);
  assert.equal(n({ videoQuality: 2.4 }).videoQuality, 2);
  assert.equal(n({ fontScale: Number.NaN }).fontScale, 1);
  assert.equal(n({ wordFadeWidth: Number.POSITIVE_INFINITY }).wordFadeWidth, 0.05);

  const amll = normalizeLyricSkinSettings(config.LYRIC_SKIN_AMLL_DEFAULTS, {
    alignPosition: 2,
  });
  assert.equal(amll.alignPosition, 1);
  assert.equal(
    normalizeLyricSkinSettings(config.LYRIC_SKIN_AMLL_DEFAULTS, { alignPosition: -1 })
      .alignPosition,
    0,
  );
});

test('颜色校验过滤脏值并保留旧版 __cover__ 哨兵', () => {
  const coverDefaults = config.LYRIC_SKIN_COVER_DEFAULTS;
  const normalized = normalizeLyricSkinSettings(coverDefaults, {
    playedColor: ' #AbC ',
    unplayedColor: 'rgb(10 20 30 / 50%)',
    secondaryTextColor: 'rgba(1, 2, 3, 0.5)',
    secondaryUseCoverColor: false,
  });
  assert.equal(normalized.playedColor, '#AbC');
  assert.equal(normalized.unplayedColor, 'rgb(10 20 30 / 50%)');
  assert.equal(normalized.secondaryTextColor, 'rgba(1, 2, 3, 0.5)');

  for (const color of ['#123', '#1234', '#123456', '#12345678', 'hsl(120 50% 50%)']) {
    assert.equal(
      normalizeLyricSkinSettings(coverDefaults, { playedColor: color }).playedColor,
      color,
    );
  }
  for (const bad of [
    'red',
    'javascript:alert(1)',
    '#12',
    'rgb(',
    'rgb(foo)',
    'rgba(1, 2)',
    'rgb(1, 2, 3, 4, 5)',
    'rgb(10 20 30 / foo)',
    'hsl(foo 50% 50%)',
    'hsl(120, 50, 50)',
    123,
  ]) {
    assert.equal(
      normalizeLyricSkinSettings(coverDefaults, { playedColor: bad }).playedColor,
      '',
      `非法颜色 ${String(bad)} 应回退为空（跟随全局）`,
    );
  }

  // played/unplayed 的 __cover__ 是现有持久化哨兵，必须原样保留
  const legacyPlayed = normalizeLyricSkinSettings(coverDefaults, {
    playedColor: '__cover__',
    unplayedColor: '__cover__',
  });
  assert.equal(legacyPlayed.playedColor, '__cover__');
  assert.equal(legacyPlayed.unplayedColor, '__cover__');

  // 旧版 secondaryTextColor='__cover__' 迁移为封面取色开关 + 空颜色
  const migrated = normalizeLyricSkinSettings(coverDefaults, {
    secondaryTextColor: '__cover__',
  });
  assert.equal(migrated.secondaryTextColor, '');
  assert.equal(migrated.secondaryUseCoverColor, true);

  // 封面取色开关优先于显式颜色（对齐 Next）
  const coverPriority = normalizeLyricSkinSettings(coverDefaults, {
    secondaryTextColor: '#ff0000',
    secondaryUseCoverColor: true,
  });
  assert.equal(coverPriority.secondaryTextColor, '');
  assert.equal(coverPriority.secondaryUseCoverColor, true);
});

test('仅保留 defaults 声明字段且布尔字段不接受错误类型', () => {
  const normalized = normalizeLyricSkinSettings(config.LYRIC_SKIN_KTV_DEFAULTS, {
    videoFit: 'yes',
    highRefreshRate: 1,
    secondaryUseCoverColor: 'true',
    unknownKey: 123,
  });
  assert.equal(normalized.videoFit, false);
  assert.equal(normalized.highRefreshRate, false);
  assert.equal(normalized.secondaryUseCoverColor, false);
  assert.equal('unknownKey' in normalized, false);
});

test('副行颜色解析遵循封面取色优先与旧版哨兵兼容', () => {
  const fallback = 'rgba(255,255,255,0.3)';
  assert.equal(
    config.resolveLyricSkinSecondaryColor(
      { secondaryTextColor: '__cover__', secondaryUseCoverColor: false },
      fallback,
    ),
    'dark:#123456',
  );
  assert.equal(
    config.resolveLyricSkinSecondaryColor(
      { secondaryTextColor: '#ff0000', secondaryUseCoverColor: true },
      fallback,
    ),
    'dark:#123456',
  );
  assert.equal(
    config.resolveLyricSkinSecondaryColor(
      { secondaryTextColor: '#ff0000', secondaryUseCoverColor: false },
      fallback,
    ),
    '#ff0000',
  );
  assert.equal(
    config.resolveLyricSkinSecondaryColor(
      { secondaryTextColor: '', secondaryUseCoverColor: false },
      fallback,
    ),
    fallback,
  );
  assert.equal(
    config.hasCustomLyricSkinSecondaryColor({
      secondaryTextColor: '',
      secondaryUseCoverColor: false,
    }),
    false,
  );
  assert.equal(
    config.hasCustomLyricSkinSecondaryColor({
      secondaryTextColor: '',
      secondaryUseCoverColor: true,
    }),
    true,
  );
});

test('useLyricSkin 持久化剔除默认值并兼容旧 __cover__ 配置读写', () => {
  const useLyricSkin = loadUseLyricSkin();
  const handle = useLyricSkin('host:cover', config.LYRIC_SKIN_COVER_DEFAULTS);

  handle.patch({ lineSpacingScale: 1.5, secondarySpacingScale: 1.5 });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs['host:cover'], {
    lineSpacingScale: 1.5,
    secondarySpacingScale: 1.5,
  });

  handle.patch({ lineSpacingScale: 1 });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs['host:cover'], {
    secondarySpacingScale: 1.5,
  });
  handle.patch({ secondarySpacingScale: 1 });
  assert.equal(settingStore.lyricsPageSkinConfigs['host:cover'], undefined);

  handle.patch({ fontScale: 9 });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs['host:cover'], { fontScale: 1.4 });
  handle.reset();

  handle.patch({ playedColor: '__cover__' });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs['host:cover'], { playedColor: '__cover__' });
  handle.reset();

  handle.patch({ secondaryTextColor: '__cover__' });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs['host:cover'], {
    secondaryUseCoverColor: true,
  });
  assert.equal(handle.settings.value.secondaryTextColor, '');
  assert.equal(handle.settings.value.secondaryUseCoverColor, true);
  handle.reset();

  // 旧存储直接读取时同样完成迁移
  settingStore.lyricsPageSkinConfigs = {
    'host:cover': { secondaryTextColor: '__cover__', lineSpacingScale: 9 },
  };
  const legacy = useLyricSkin('host:cover', config.LYRIC_SKIN_COVER_DEFAULTS);
  assert.equal(legacy.settings.value.secondaryTextColor, '');
  assert.equal(legacy.settings.value.secondaryUseCoverColor, true);
  assert.equal(legacy.settings.value.lineSpacingScale, 2);
  settingStore.lyricsPageSkinConfigs = {};

  // 局部文本样式组件显式开启 preserveExtraFields 时保留同皮肤的其它字段（封面动态封面、写真轮播等）
  settingStore.lyricsPageSkinConfigs = {
    'host:cover': { dynamicAlbumCover: true, fontScale: 1.2 },
  };
  const textStyles = useLyricSkin('host:cover', config.LYRIC_TEXT_STYLE_DEFAULTS, {
    preserveExtraFields: true,
  });
  assert.equal(textStyles.settings.value.dynamicAlbumCover, true);
  textStyles.patch({ lineSpacingScale: 1.5 });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs['host:cover'], {
    dynamicAlbumCover: true,
    fontScale: 1.2,
    lineSpacingScale: 1.5,
  });
  textStyles.patch({ ...config.LYRIC_TEXT_STYLE_DEFAULTS });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs['host:cover'], {
    dynamicAlbumCover: true,
  });

  // 全量皮肤默认关闭 preserveExtraFields：读取与写入均清理未知脏键，不透传进运行态与持久化
  settingStore.lyricsPageSkinConfigs = {
    'host:cover': { fontScale: 1.2, legacyDirtyKey: 'stale' },
  };
  const fullCover = useLyricSkin('host:cover', config.LYRIC_SKIN_COVER_DEFAULTS);
  assert.equal('legacyDirtyKey' in fullCover.settings.value, false);
  fullCover.patch({ lineSpacingScale: 1.5 });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs['host:cover'], {
    fontScale: 1.2,
    lineSpacingScale: 1.5,
  });
  settingStore.lyricsPageSkinConfigs = {};
});

test('useLyricSkin options 对象同时支持 validate 与 preserveExtraFields', () => {
  const useLyricSkin = loadUseLyricSkin();
  settingStore.lyricsPageSkinConfigs = {};

  const calls = [];
  const validate = (values) => {
    calls.push({ ...values });
    if (values.fontScale < 0.8) return { errors: ['字号过小'] };
    return true;
  };

  // 仅传 validate：校验失败不落盘，默认不透传额外字段
  const strict = useLyricSkin('host:cover', config.LYRIC_TEXT_STYLE_DEFAULTS, { validate });
  const rejected = strict.patch({ fontScale: 0.5 });
  assert.equal(rejected.ok, false);
  assert.deepEqual(rejected.errors, ['字号过小']);
  assert.equal(settingStore.lyricsPageSkinConfigs['host:cover'], undefined);
  assert.equal(strict.patch({ fontScale: 1.2, extraPrivate: 'dropped' }).ok, true);
  assert.equal('extraPrivate' in strict.settings.value, false);

  // 同时传 validate 与 preserveExtraFields：额外字段保留，patch 前 validate 能拿到合并后的完整视图
  settingStore.lyricsPageSkinConfigs = { 'host:cover': { extraPrivate: 'kept' } };
  const shared = useLyricSkin('host:cover', config.LYRIC_TEXT_STYLE_DEFAULTS, {
    validate,
    preserveExtraFields: true,
  });
  calls.length = 0;
  assert.equal(shared.patch({ fontScale: 1.3 }).ok, true);
  assert.equal(calls.at(-1).extraPrivate, 'kept');
  assert.equal(shared.settings.value.extraPrivate, 'kept');
  assert.equal(settingStore.lyricsPageSkinConfigs['host:cover'].extraPrivate, 'kept');
  settingStore.lyricsPageSkinConfigs = {};
});

test('KTV 字色公共解析与全量字段校验', () => {
  assert.equal(config.resolveKtvPlayedColor('', '', ''), config.KTV_DEFAULT_PLAYED_COLOR);
  assert.equal(config.resolveKtvPlayedColor('', '#ff0000', '#ee0000'), '#ee0000');
  assert.equal(config.resolveKtvPlayedColor('__cover__', '#ff0000', '#ee0000'), 'dark:#123456');
  assert.equal(config.resolveKtvUnplayedColor('', '', ''), config.KTV_DEFAULT_UNPLAYED_COLOR);
  assert.equal(config.resolveKtvUnplayedColor('#abcdef', '#111111', '#222222'), '#abcdef');

  assert.equal(config.validateKtvSettings({ videoQuality: 2, fontScale: 1 }).errors, undefined);
  assert.ok(config.validateKtvSettings({ videoQuality: 5, fontScale: 1 }).errors?.length);
  assert.ok(config.validateKtvSettings({ videoQuality: 2, fontScale: 1.5 }).errors?.length);
  assert.ok(
    config.validateKtvSettings({ videoQuality: 2, fontScale: 1, fontWeightIndex: 9 }).errors
      ?.length,
  );
  assert.ok(
    config.validateKtvSettings({ videoQuality: 2, fontScale: 1, lineSpacingScale: 3 }).errors
      ?.length,
  );
  assert.ok(
    config.validateKtvSettings({ videoQuality: 2, fontScale: 1, secondarySpacingScale: -0.1 })
      .errors?.length,
  );
  assert.ok(
    config.validateKtvSettings({ videoQuality: 2, fontScale: 1, wordFadeWidth: 0.01 }).errors
      ?.length,
  );
  assert.ok(
    config.validateKtvSettings({ videoQuality: 2, fontScale: 1, playedColor: 'rgb(foo)' }).errors
      ?.length,
  );
  assert.equal(
    config.validateKtvSettings({
      ...config.LYRIC_SKIN_KTV_DEFAULTS,
      playedColor: '#2442ff',
      wordFadeWidth: 0.5,
    }).errors,
    undefined,
  );
});

test('validateKtvSettings 与规范化数值语义一致：undefined 回退默认、null 不误判为 0', () => {
  for (const key of [
    'videoQuality',
    'fontScale',
    'fontWeightIndex',
    'lineSpacingScale',
    'secondarySpacingScale',
    'wordFadeWidth',
  ]) {
    assert.equal(
      config.validateKtvSettings({ [key]: undefined }).errors,
      undefined,
      `${key}: undefined 应跳过校验`,
    );
    for (const invalid of [null, '', '   ', false, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.ok(
        config.validateKtvSettings({ [key]: invalid }).errors?.length,
        `${key}: ${String(invalid)} 不应被 Number() 强转为合法数值`,
      );
    }
  }

  const useLyricSkin = loadUseLyricSkin();
  settingStore.lyricsPageSkinConfigs = {};
  const handle = useLyricSkin('host:ktv', config.LYRIC_SKIN_KTV_DEFAULTS, {
    validate: config.validateKtvSettings,
  });
  assert.equal(handle.patch({ fontScale: 1.2, fontWeightIndex: 3 }).ok, true);

  const undefinedPatch = handle.patch({
    fontScale: undefined,
    videoQuality: undefined,
    fontWeightIndex: undefined,
  });
  assert.equal(undefinedPatch.ok, true);
  assert.equal(handle.settings.value.fontScale, config.LYRIC_SKIN_KTV_DEFAULTS.fontScale);
  assert.equal(handle.settings.value.videoQuality, config.LYRIC_SKIN_KTV_DEFAULTS.videoQuality);
  assert.equal(
    handle.settings.value.fontWeightIndex,
    config.LYRIC_SKIN_KTV_DEFAULTS.fontWeightIndex,
  );

  const beforeNull = settingStore.lyricsPageSkinConfigs['host:ktv'];
  const nullPatch = handle.patch({ fontWeightIndex: null });
  assert.equal(nullPatch.ok, false, 'null 字重不能被当作 0 通过校验');
  assert.equal(settingStore.lyricsPageSkinConfigs['host:ktv'], beforeNull);
  assert.equal(
    handle.settings.value.fontWeightIndex,
    config.LYRIC_SKIN_KTV_DEFAULTS.fontWeightIndex,
  );
  assert.equal(handle.patch({ videoQuality: '2', fontScale: '1.1' }).ok, true);
  settingStore.lyricsPageSkinConfigs = {};
});

test('插件皮肤 fontScale/alignPosition 不按内置范围钳制，patch 不污染未改字段且可恢复默认', () => {
  const useLyricSkin = loadUseLyricSkin();
  // apple-music-style 类插件：百分比单位 fontScale(50~200，默认 100)、alignPosition(0~100，默认 48)
  const defaults = { fontScale: 100, alignPosition: 48, fontWeight: 850 };
  const pluginKey = JSON.stringify(['apple-music-style', 'default']);
  const validate = (values) => {
    if (values.fontScale < 50 || values.fontScale > 200) return { errors: ['字号超范围'] };
    if (values.alignPosition < 0 || values.alignPosition > 100) return false;
    return true;
  };

  settingStore.lyricsPageSkinConfigs = {
    [pluginKey]: { fontScale: 106, alignPosition: 35 },
  };
  const handle = useLyricSkin(pluginKey, defaults, { validate });
  assert.equal(handle.settings.value.fontScale, 106);
  assert.equal(handle.settings.value.alignPosition, 35);

  // patch 其它字段时，存储里未改的 fontScale=106 必须原样保留，不被读坏的中间值污染
  assert.equal(handle.patch({ fontWeight: 700 }).ok, true);
  assert.deepEqual(settingStore.lyricsPageSkinConfigs[pluginKey], {
    fontScale: 106,
    alignPosition: 35,
    fontWeight: 700,
  });

  assert.equal(handle.patch({ fontScale: 120, alignPosition: 65 }).ok, true);
  assert.deepEqual(handle.settings.value, { fontScale: 120, alignPosition: 65, fontWeight: 700 });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs[pluginKey], handle.settings.value);

  // 插件 validate 仍生效（校验拿到的是未经宿主钳制的原始值）
  const beforeReject = settingStore.lyricsPageSkinConfigs[pluginKey];
  assert.equal(handle.patch({ fontScale: 30 }).ok, false);
  assert.equal(handle.patch({ alignPosition: 120 }).ok, false);
  assert.equal(settingStore.lyricsPageSkinConfigs[pluginKey], beforeReject);

  // defaults 超出内置钳制范围（100 > 1.4）时，恢复默认仍能剔除覆盖项并在全默认时清空存储
  assert.equal(handle.patch({ fontScale: 100, alignPosition: 48, fontWeight: 850 }).ok, true);
  assert.deepEqual(handle.settings.value, defaults);
  assert.equal(pluginKey in settingStore.lyricsPageSkinConfigs, false);

  // 单独恢复一个超出内置范围的默认值字段，不应被钳成 1.4 而留在 overrides 里
  settingStore.lyricsPageSkinConfigs = { [pluginKey]: { fontScale: 106 } };
  handle.patch({ fontScale: 100 });
  assert.equal(pluginKey in settingStore.lyricsPageSkinConfigs, false);
  settingStore.lyricsPageSkinConfigs = {};
});

test('插件皮肤自定义颜色与 __cover__ 不被宿主改写，patch 其它字段不丢颜色', () => {
  const useLyricSkin = loadUseLyricSkin();
  const defaults = { fontScale: 100, textColor: '', secondaryTextColor: '' };
  const pluginKey = JSON.stringify(['third-party-skin', 'main']);
  settingStore.lyricsPageSkinConfigs = {
    [pluginKey]: {
      fontScale: 110,
      textColor: 'oklch(0.7 0.1 200)',
      secondaryTextColor: '__cover__',
    },
  };
  const handle = useLyricSkin(pluginKey, defaults);
  assert.equal(handle.settings.value.textColor, 'oklch(0.7 0.1 200)');
  assert.equal(handle.settings.value.secondaryTextColor, '__cover__');
  assert.equal('secondaryUseCoverColor' in handle.settings.value, false);

  // patchLyricSkinConfig 在真实 store 中是整体替换：未改的自定义颜色必须随 diff 一起保留写回
  handle.patch({ fontScale: 120 });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs[pluginKey], {
    fontScale: 120,
    textColor: 'oklch(0.7 0.1 200)',
    secondaryTextColor: '__cover__',
  });
  settingStore.lyricsPageSkinConfigs = {};
});

test('插件皮肤仍遵守 defaults 键白名单与 preserveExtraFields 契约', () => {
  const useLyricSkin = loadUseLyricSkin();
  const defaults = { fontScale: 100 };
  const pluginKey = JSON.stringify(['third-party-skin', 'whitelist']);
  settingStore.lyricsPageSkinConfigs = {
    [pluginKey]: { fontScale: 120, legacyDirty: 'stale', otherOption: 7 },
  };
  // preserveExtraFields 开启时透传额外字段，但 defaults 字段仍不做内置钳制（在严格模式写入前断言）
  const preserveHandle = useLyricSkin(pluginKey, defaults, { preserveExtraFields: true });
  assert.deepEqual(preserveHandle.settings.value, {
    fontScale: 120,
    legacyDirty: 'stale',
    otherOption: 7,
  });

  const strictHandle = useLyricSkin(pluginKey, defaults);
  assert.deepEqual(strictHandle.settings.value, { fontScale: 120 });
  strictHandle.patch({ extraField: 1 });
  assert.deepEqual(settingStore.lyricsPageSkinConfigs[pluginKey], { fontScale: 120 });

  // undefined 值回退 defaults
  settingStore.lyricsPageSkinConfigs = { [pluginKey]: { fontScale: undefined } };
  assert.equal(useLyricSkin(pluginKey, defaults).settings.value.fontScale, 100);
  settingStore.lyricsPageSkinConfigs = {};
});

test('内置 host: 皮肤仍按原规则钳制数值与颜色', () => {
  const useLyricSkin = loadUseLyricSkin();
  const defaults = { fontScale: 1, alignPosition: 0.48, textColor: '' };
  const handle = useLyricSkin('host:amll', defaults);
  settingStore.lyricsPageSkinConfigs = {
    'host:amll': { fontScale: 106, alignPosition: 35, textColor: 'oklch(0.7 0.1 200)' },
  };
  assert.deepEqual(handle.settings.value, { fontScale: 1.4, alignPosition: 1, textColor: '' });
  handle.patch({ fontScale: 2 });
  assert.equal(handle.settings.value.fontScale, 1.4);
  settingStore.lyricsPageSkinConfigs = {};
});
