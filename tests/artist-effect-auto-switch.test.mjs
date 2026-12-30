import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as pinia from 'pinia';
import * as vue from 'vue';
import * as persistence from '../src/shared/storePersistence.ts';
import * as audio from '../src/shared/audio.ts';
import * as audioSupport from '../src/shared/audioEffectSupport.ts';
import * as dspSettings from '../src/shared/dspProviderSettings.ts';
import * as artistAudioEffect from '../src/shared/artistAudioEffect.ts';
import * as objectSafety from '../src/shared/objectSafety.ts';

const compile = (path) =>
  transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;

const settingCode = compile('../src/renderer/stores/setting.ts');
const sqlitePersistCode = compile('../src/renderer/stores/sqlitePersist.ts');
const backupCode = compile('../src/shared/settingsBackup.ts');
const serviceCode = compile('../src/renderer/services/artistEffectAutoSwitch.ts');

const loadWith = (code, dependencies, globals = {}) => {
  const module = { exports: {} };
  const keys = Object.keys(globals);
  new Function('require', 'module', 'exports', ...keys, code)(
    (id) => (id in dependencies ? dependencies[id] : {}),
    module,
    module.exports,
    ...keys.map((key) => globals[key]),
  );
  return module.exports;
};

const settingDependencies = {
  pinia: { defineStore: (_id, options) => options },
  '../plugins/titlebar': { emptyTitlebarLayout: () => ({}) },
  '../layouts/playerBarActions': { emptyPlayerBarLayout: () => ({}) },
  '../layouts/sidebarLayout': { emptySidebarLayout: () => ({}) },
  '../../shared/miniPlayer': { DEFAULT_MINI_LYRIC_STYLE: {} },
  '../../shared/network': { DEFAULT_NETWORK_SETTINGS: {} },
  '../../shared/audio': audio,
  '../../shared/audioEffectSupport': audioSupport,
  '../../shared/dspProviderSettings': dspSettings,
  './theme': { useThemeStore: () => ({ updateGeneralPreferences() {} }) },
  '@/utils/logger': { warn() {}, info() {}, error() {}, configureRendererLogger() {} },
  '@/utils/windowBackground': { applyWindowBackground() {} },
};

const sharedElectronMock = {
  platform: 'win32',
  storage: {
    getKv: async () => null,
    setKv: async () => {},
  },
  audioEffects: {
    reconcileAudioEffects: async (files) => files,
    deleteAudioEffect: async () => {},
  },
};

const getSettingOptions = (electron = sharedElectronMock) =>
  loadWith(settingCode, settingDependencies, {
    window: { electron },
  }).useSettingStore;

const makeFile = (id, extra = {}) => ({
  id,
  name: id,
  size: 10,
  importedAt: 10,
  kind: 'community-ir',
  impulseResponsePath: `/${id}.wav`,
  ...extra,
});

const artistFile = (modelId, singerId, singerName, extra = {}) =>
  makeFile(`community-effect-${modelId}`, {
    kind: 'community-ir',
    source: 'artist',
    artistId: singerId,
    artistName: singerName,
    ...extra,
  });

const track = (id, singerId, name) => ({
  id,
  title: id,
  artist: name,
  artists: singerId ? [{ id: singerId, name }] : [{ name }],
});

/** 真实 Pinia setting store（不带持久化插件）用于控制器集成测试。 */
const createStore = (t, initialFiles = [], electron = sharedElectronMock) => {
  const instance = pinia.createPinia();
  const useStore = pinia.defineStore('setting', getSettingOptions(electron));
  vue.createApp({}).use(instance);
  const store = useStore(instance);
  store.impulseResponseFiles = initialFiles.map((item) => ({ ...item }));
  t.after(() => pinia.disposePinia(instance));
  return store;
};

const flush = async () => {
  await vue.nextTick();
  await Promise.resolve();
  await vue.nextTick();
};

/** 可控假定时器（兼容 window 定时器语义，返回数字 id）。 */
const createFakeTimers = () => {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setTimer: (fn, delay) => {
      const id = nextId++;
      timers.set(id, { fn, delay, cancelled: false });
      return id;
    },
    clearTimer: (id) => {
      const item = timers.get(id);
      if (item) item.cancelled = true;
      timers.delete(id);
    },
    runAll: () => {
      const pending = [...timers.values()].filter((item) => !item.cancelled);
      for (const id of timers.keys()) timers.delete(id);
      for (const item of pending) item.fn();
    },
  };
};

test('setting store：开关默认关闭、持久化剔除运行时覆盖/锁存字段、reconcile 保留歌手元数据', async (t) => {
  const store = createStore(t, [
    artistFile(9, '6811', '张韶涵'),
    makeFile('base-ir', { source: 'market' }),
  ]);
  assert.equal(store.artistEffectAutoSwitchEnabled, false);
  assert.equal(store.artistAutoEffectOverrideId, null);

  store.artistEffectAutoSwitchEnabled = true;
  store.setArtistAutoEffectOverride('community-effect-9');
  assert.equal(store.getEffectiveSelectedImpulseResponse()?.id, 'community-effect-9');
  assert.equal(store.getEffectiveImpulseResponseEnabled(), true);
  // 底层用户选择不被改写。
  assert.equal(store.selectedImpulseResponseId, '');
  assert.equal(store.impulseResponseEnabled, false);

  // 手动选择清覆盖并递增 manualRevision。
  const revisionBefore = store.artistAutoEffectManualRevision;
  store.setSelectedImpulseResponse('base-ir');
  assert.equal(store.artistAutoEffectOverrideId, null);
  assert.equal(store.artistAutoEffectManualRevision, revisionBefore + 1);
  assert.equal(store.selectedImpulseResponseId, 'base-ir');
  assert.equal(store.impulseResponseEnabled, true);

  // 手动预设/原声同样清覆盖；系统回退 manual:false 不递增 revision。
  store.setArtistAutoEffectOverride('community-effect-9');
  store.dspProviderPresetJson = '';
  store.selectDspProviderPreset('{"presetId":"p1"}', 'engine');
  assert.equal(store.artistAutoEffectOverrideId, null);
  assert.equal(store.artistAutoEffectManualRevision, revisionBefore + 2);
  store.setArtistAutoEffectOverride('community-effect-9');
  const beforeSystem = store.artistAutoEffectManualRevision;
  store.selectOriginalSpatialAudio({ manual: false });
  assert.equal(store.artistAutoEffectOverrideId, null);
  assert.equal(store.artistAutoEffectManualRevision, beforeSystem);

  // setDspProviderPreset 只保存参数，不清覆盖也不设锁存。
  store.setArtistAutoEffectOverride('community-effect-9');
  store.setDspProviderPreset('{"presetId":"p2"}', 'engine');
  assert.equal(store.artistAutoEffectOverrideId, 'community-effect-9');

  // effective 在 override 文件被删除后回退底层。
  store.removeImpulseResponseFile('community-effect-9');
  assert.equal(store.artistAutoEffectOverrideId, null);
  assert.equal(store.getEffectiveSelectedImpulseResponse()?.id, 'base-ir');

  // 元数据补缺更新不覆盖已有值且替换数组引用。
  store.impulseResponseFiles = [
    makeFile('community-effect-10', { source: 'artist' }),
    artistFile(11, '77', '原歌手'),
  ];
  const prevRef = store.impulseResponseFiles;
  store.updateImpulseResponseArtistMetadata([
    { id: 'community-effect-10', artistId: '66', artistName: '补全歌手' },
    { id: 'community-effect-11', artistId: '999', artistName: '错误名字' },
  ]);
  assert.notEqual(store.impulseResponseFiles, prevRef);
  assert.equal(store.impulseResponseFiles[0].artistId, '66');
  assert.equal(store.impulseResponseFiles[0].artistName, '补全歌手');
  assert.equal(store.impulseResponseFiles[1].artistId, '77');
  assert.equal(store.impulseResponseFiles[1].artistName, '原歌手');

  // 持久化插件验证：开关持久化、override 等运行时字段不进 SQLite。
  let saved = { artistEffectAutoSwitchEnabled: true, artistAutoEffectOverrideId: 'stale-id' };
  const writes = [];
  const timers = new Map();
  let timerSeq = 0;
  const win = {
    setTimeout: (fn) => {
      const id = ++timerSeq;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    electron: {
      platform: 'win32',
      storage: {
        getKv: async () => saved,
        setKv: async (_key, value) => {
          saved = value;
          writes.push(value);
        },
      },
      audioEffects: {
        reconcileAudioEffects: async (files) => files.map((file) => ({ ...file, size: 99 })),
        deleteAudioEffect: async () => {},
      },
    },
  };
  const scopes = [];
  const instances = [];
  t.after(() => {
    scopes.forEach((scope) => scope.stop());
    instances.forEach((instance) => pinia.disposePinia(instance));
  });
  const persistPlugin = loadWith(
    sqlitePersistCode,
    {
      vue: {
        ...vue,
        effectScope: (detached) => {
          const scope = vue.effectScope(detached);
          scopes.push(scope);
          return scope;
        },
      },
      '../../shared/storePersistence': persistence,
      '@/utils/logger': { warn() {} },
      '@/utils/windowSurface': { isWallpaperSurface: () => false },
    },
    { window: win },
  );
  const usePersisted = pinia.defineStore('settingPersistTest', getSettingOptions(win.electron));

  const restart = async () => {
    const instance = pinia.createPinia().use(persistPlugin.sqlitePersistPlugin);
    instances.push(instance);
    vue.createApp({}).use(instance);
    const instanceStore = usePersisted(instance);
    await persistPlugin.waitForSqlitePersistHydration();
    return instanceStore;
  };
  let pstore = await restart();
  assert.equal(pstore.artistEffectAutoSwitchEnabled, true);
  assert.equal(pstore.artistAutoEffectOverrideId, null, '即便历史脏数据带 override id 也不恢复');

  pstore.impulseResponseFiles = [artistFile(9, '6811', '张韶涵', { size: 1 })];
  await pstore.reconcileSpatialAudioEffects();
  assert.equal(
    pstore.impulseResponseFiles[0].artistId,
    '6811',
    'toImpulseResponseFilePayload 必须透传 artistId',
  );
  assert.equal(pstore.impulseResponseFiles[0].artistName, '张韶涵');
  assert.equal(pstore.impulseResponseFiles[0].size, 99);

  // 修改开关并触发一次运行时覆盖/手动 revision，执行 120ms 防抖写盘。
  pstore.artistEffectAutoSwitchEnabled = false;
  pstore.setSelectedImpulseResponse('community-effect-9');
  pstore.setArtistAutoEffectOverride('community-effect-9');
  pstore.failArtistAutoEffectOverride('community-effect-9');
  pstore.setArtistAutoEffectOverride('community-effect-9');
  await vue.nextTick();
  for (const fn of [...timers.values()]) fn();
  timers.clear();
  await Promise.resolve();
  await Promise.resolve();

  assert.ok(writes.length > 0);
  assert.equal(saved.artistEffectAutoSwitchEnabled, false);
  for (const key of [
    'artistAutoEffectOverrideId',
    'artistAutoEffectManualRevision',
    'artistAutoEffectCooldownIds',
  ]) {
    assert.equal(Object.hasOwn(saved, key), false, `${key} 不应写入持久化`);
  }

  const backupModule = loadWith(backupCode, {
    './objectSafety': objectSafety,
    './portableNetworkSettings': { sanitizePortableNetworkSettings: (value) => value },
  });
  const portable = backupModule.sanitizePortableAppSettings({
    ...saved,
    artistAutoEffectOverrideId: 'x',
    artistAutoEffectManualRevision: 3,
    artistAutoEffectCooldownIds: ['y'],
  });
  assert.equal(portable.artistEffectAutoSwitchEnabled, false);
  assert.equal('artistAutoEffectOverrideId' in portable, false);

  const pstore2 = await restart();
  assert.equal(pstore2.artistEffectAutoSwitchEnabled, false);
  assert.equal(pstore2.artistAutoEffectOverrideId, null);
  assert.equal(pstore2.artistAutoEffectManualRevision, 0);
});

/** 组装控制器测试夹具：真实 Pinia store + 响应式 player 桩 + 可控 support/定时器。 */
const controllerFixture = (
  t,
  { initialFiles, supportStatus = {}, readyPromise, fetchArtistEffects } = {},
) => {
  const files = initialFiles ?? [
    makeFile('base-ir', { source: 'market' }),
    artistFile(101, '1', '歌手A'),
    artistFile(102, '2', '歌手B'),
  ];
  const settings = createStore(t, files);
  settings.selectedImpulseResponseId = 'base-ir';
  settings.impulseResponseEnabled = true;

  const supportMap = vue.reactive({ ...supportStatus });
  const player = vue.reactive({
    currentTrackId: 'song-a1',
    currentTrackSnapshot: track('song-a1', '1', '歌手A'),
    playbackEnded: false,
    enginePlayback: { status: 'playing' },
    playbackIntent: { phase: 'ready' },
    awaitingTrackLoad: false,
    getSpatialAudioEffectSupport(file) {
      return { status: supportMap[file.id] ?? 'supported', reason: '' };
    },
    whenSpatialAudioReady: () => readyPromise ?? Promise.resolve(),
  });
  const fakeTimers = createFakeTimers();
  const logs = [];
  const fetchCalls = [];
  const defaultFetch = async (page, pageSize) => {
    fetchCalls.push([page, pageSize]);
    return { items: [], total: 0, page, pageSize };
  };
  const service = loadWith(
    serviceCode,
    {
      vue,
      '@/api/audioEffect': { getArtistAudioEffects: defaultFetch },
      '@/utils/logger': { logger: { warn: (...args) => logs.push(args), info() {}, error() {} } },
      '../../shared/artistAudioEffect': artistAudioEffect,
    },
    { setTimeout: fakeTimers.setTimer, clearTimeout: fakeTimers.clearTimer },
  );
  const overrideHistory = [];
  const stopHistory = vue.watch(
    () => settings.artistAutoEffectOverrideId,
    (value) => overrideHistory.push(value),
    { flush: 'sync' },
  );
  t.after(stopHistory);

  let dispose = () => {};
  return {
    settings,
    player,
    supportMap,
    fakeTimers,
    logs,
    fetchCalls,
    overrideHistory,
    start: (overrides = {}) => {
      dispose = service.createArtistEffectAutoSwitchController({
        settings,
        player,
        setTimer: fakeTimers.setTimer,
        clearTimer: fakeTimers.clearTimer,
        fetchArtistEffects: overrides.fetchArtistEffects ?? fetchArtistEffects ?? defaultFetch,
      });
      return dispose;
    },
    stop: () => dispose(),
  };
};

test('控制器：默认关闭不启用；开启后匹配歌手下载即生效、同歌手保持、A→B 直换、离开恢复基线', async (t) => {
  const onlyA = [makeFile('base-ir'), artistFile(101, '1', '歌手A')];
  const f = controllerFixture(t, {
    initialFiles: [...onlyA, artistFile(102, '2', '歌手B')],
  });
  f.start();
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null, '开关默认关闭不自动套用');

  f.settings.artistEffectAutoSwitchEnabled = true;
  assert.equal(
    f.settings.artistAutoEffectOverrideId,
    'community-effect-101',
    '打开开关立即评估当前曲目',
  );
  assert.equal(f.settings.selectedImpulseResponseId, 'base-ir', '底层基线未被修改');

  // 切到同歌手下一首（模拟普通 playTrack 加载期 playbackEnded 仍为 true）：override 不中断。
  f.player.playbackEnded = true;
  f.player.enginePlayback.status = 'loading';
  f.player.playbackIntent.phase = 'loading';
  f.player.awaitingTrackLoad = true;
  f.player.currentTrackId = 'song-a2';
  f.player.currentTrackSnapshot = track('song-a2', '1', '歌手A');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');
  assert.deepEqual(f.overrideHistory, ['community-effect-101'], '同歌手连播不经历 null 闪切');

  // 正常加载完成。
  f.player.playbackEnded = false;
  f.player.enginePlayback.status = 'playing';
  f.player.playbackIntent.phase = 'ready';
  f.player.awaitingTrackLoad = false;
  await flush();

  // 普通暂停/继续不动 override。
  f.player.enginePlayback.status = 'paused';
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');
  f.player.enginePlayback.status = 'playing';
  await flush();

  // 切到已下载且支持的歌手 B：直接 A→B 原子替换，不经过 null。
  f.player.currentTrackId = 'song-b1';
  f.player.currentTrackSnapshot = track('song-b1', '2', '歌手B');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-102');
  assert.deepEqual(f.overrideHistory, ['community-effect-101', 'community-effect-102']);

  // 切到无已下载音效的其他歌手 C：清 override 回到底层 IR。
  f.player.currentTrackId = 'song-c1';
  f.player.currentTrackSnapshot = track('song-c1', '3', '歌手C');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  assert.equal(f.settings.getEffectiveSelectedImpulseResponse()?.id, 'base-ir');

  // 开关开启且当前正在播放歌手 A 歌曲时，新增已下载歌手音效文件立即自动套用。
  f.player.currentTrackId = 'song-a3';
  f.player.currentTrackSnapshot = track('song-a3', '1', '歌手A');
  f.settings.impulseResponseFiles = f.settings.impulseResponseFiles.filter(
    (item) => item.id !== 'community-effect-101',
  );
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  f.settings.addImpulseResponseFile(artistFile(101, '1', '歌手A'), { select: false });
  await flush();
  assert.equal(
    f.settings.artistAutoEffectOverrideId,
    'community-effect-101',
    '下载入库后当前匹配歌手立即自动启用',
  );

  f.stop();
});

test('控制器：顺序播完 EOF 停在当前曲目立即恢复；stopped EOF 防抖确认且推进时取消定时器', async (t) => {
  const f = controllerFixture(t);
  f.settings.artistEffectAutoSwitchEnabled = true;
  f.start();
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');

  // 模拟顺序播放无下一首：status=paused, playbackEnded=true, currentTrackId 不变。
  f.player.playbackEnded = true;
  f.player.enginePlayback.status = 'paused';
  f.player.playbackIntent.phase = 'ready';
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null, '队列播完停在末尾立即切回底层');

  // stopped EOF（可能处于无缝/FM 连播等待）：先保持，500ms 确认后才切回。
  f.player.playbackEnded = false;
  f.player.enginePlayback.status = 'playing';
  f.player.currentTrackId = 'song-a2';
  f.player.currentTrackSnapshot = track('song-a2', '1', '歌手A');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');

  f.player.playbackEnded = true;
  f.player.enginePlayback.status = 'stopped';
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101', '防抖窗口内不提前切');
  f.fakeTimers.runAll();
  await flush();
  assert.equal(
    f.settings.artistAutoEffectOverrideId,
    null,
    '500ms 确认仍处于 stopped EOF 后恢复底层',
  );

  // 再次进入覆盖后，EOF 处于 stopped 但定时器触发前已开始推进下一首 -> 定时器取消不误切。
  f.player.playbackEnded = false;
  f.player.enginePlayback.status = 'playing';
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');
  f.player.playbackEnded = true;
  f.player.enginePlayback.status = 'stopped';
  await flush();
  assert.equal(f.fakeTimers.timers.size, 1);
  f.player.currentTrackId = 'song-a2-next';
  f.player.currentTrackSnapshot = track('song-a2-next', '1', '歌手A');
  f.player.enginePlayback.status = 'loading';
  f.player.playbackIntent.phase = 'loading';
  await flush();
  f.fakeTimers.runAll();
  await flush();
  assert.equal(
    f.settings.artistAutoEffectOverrideId,
    'community-effect-101',
    '推进中取消 EOF 确认定时器，不切走',
  );

  f.stop();
});

test('控制器：手动优先锁存当前歌手，离开后再命中以新底层为基线；控制器自操作不误锁', async (t) => {
  const f = controllerFixture(t, {
    initialFiles: [
      makeFile('base-ir'),
      makeFile('other-ir', { source: 'local' }),
      artistFile(101, '1', '歌手A'),
    ],
  });
  f.settings.artistEffectAutoSwitchEnabled = true;
  f.start();
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');

  // 手动点原声：底层清成原声、override 清掉、锁存歌手 A。
  f.settings.selectOriginalSpatialAudio();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);

  // 同歌手后续曲目仍不自动覆盖。
  f.player.currentTrackId = 'song-a2';
  f.player.currentTrackSnapshot = track('song-a2', '1', '歌手A');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);

  // 手动点其他 IR 时同样手动优先，不立即重套歌手音效。
  f.player.currentTrackId = 'song-a3';
  f.player.currentTrackSnapshot = track('song-a3', '1', '歌手A');
  await flush();

  // 切到非匹配歌手 C 解锁，再切回 A 时以当前底层（原声）为基线重新自动套用。
  f.player.currentTrackId = 'song-c1';
  f.player.currentTrackSnapshot = track('song-c1', '3', '歌手C');
  await flush();
  f.player.currentTrackId = 'song-a4';
  f.player.currentTrackSnapshot = track('song-a4', '1', '歌手A');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');

  // 手动选其他 IR：新底层成为新基线，旧基线不恢复。
  f.settings.setSelectedImpulseResponse('other-ir');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  assert.equal(f.settings.getEffectiveSelectedImpulseResponse()?.id, 'other-ir');

  f.player.currentTrackId = 'song-c2';
  f.player.currentTrackSnapshot = track('song-c2', '3', '歌手C');
  await flush();
  assert.equal(f.settings.getEffectiveSelectedImpulseResponse()?.id, 'other-ir');

  // 控制器自己清 override（切走再切回）不递增 manualRevision，也不产生锁存。
  const revBefore = f.settings.artistAutoEffectManualRevision;
  f.player.currentTrackId = 'song-a5';
  f.player.currentTrackSnapshot = track('song-a5', '1', '歌手A');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');
  f.player.currentTrackId = 'song-c3';
  f.player.currentTrackSnapshot = track('song-c3', '3', '歌手C');
  await flush();
  f.player.currentTrackId = 'song-a6';
  f.player.currentTrackSnapshot = track('song-a6', '1', '歌手A');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');
  assert.equal(
    f.settings.artistAutoEffectManualRevision,
    revBefore,
    '控制器改 override 不递增手动 revision',
  );

  // 关闭再打开总开关清除手动锁存并立即重估。
  f.settings.setSelectedImpulseResponse('base-ir'); // 手动优先锁存歌手 A
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  f.settings.artistEffectAutoSwitchEnabled = false;
  f.settings.artistEffectAutoSwitchEnabled = true;
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');

  f.stop();
});

test('控制器：support checking 不抢套、ready 后自动生效；应用失败冷却防循环且离开歌手后重置', async (t) => {
  const f = controllerFixture(t, {
    supportStatus: { 'community-effect-101': 'checking' },
  });
  f.settings.artistEffectAutoSwitchEnabled = true;
  f.start();
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null, 'checking 期间不下发也不弹 toast');

  f.supportMap['community-effect-101'] = 'supported';
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');

  // 模拟引擎下发失败：进入冷却，同一歌手期间不重试坏文件，切到无候选歌手后清冷却。
  f.settings.failArtistAutoEffectOverride('community-effect-101');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  assert.deepEqual(f.settings.artistAutoEffectCooldownIds, ['community-effect-101']);
  // 触发一次无关重估仍不重套冷却项。
  f.player.currentTrackId = 'song-a1-again';
  f.player.currentTrackSnapshot = track('song-a1-again', '1', '歌手A');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);

  f.player.currentTrackId = 'song-b1';
  f.player.currentTrackSnapshot = track('song-b1', '2', '歌手B');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-102');
  assert.deepEqual(f.settings.artistAutoEffectCooldownIds, []);

  f.stop();
});

test('元数据回填：等待空间音效就绪、分页凑齐即停、单飞失败静默且不写非歌手项', async (t) => {
  let resolveReady;
  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });
  const legacy = artistFile(501, undefined, undefined);
  delete legacy.artistId;
  delete legacy.artistName;
  const market = makeFile('community-effect-502', { source: 'market' });
  const f = controllerFixture(t, {
    initialFiles: [legacy, market],
    readyPromise,
    fetchArtistEffects: async (page, pageSize) => {
      f.fetchCalls.push([page, pageSize]);
      if (page === 1) {
        return {
          page: 1,
          pageSize,
          total: 40,
          items: [{ id: 501, artistId: 88, artistName: '老歌手' }],
        };
      }
      return { page, pageSize, total: 40, items: [] };
    },
  });
  f.start();
  await flush();
  assert.equal(f.fetchCalls.length, 0, '未等启动 reconcile 完成前不发网络请求');

  resolveReady();
  await flush();
  await flush();
  assert.deepEqual(f.fetchCalls, [[1, 20]], '缺失 modelId 已全部找到则提前终止不再拉第 2 页');
  const updated = f.settings.impulseResponseFiles.find(
    (item) => item.id === 'community-effect-501',
  );
  assert.equal(updated.artistId, '88');
  assert.equal(updated.artistName, '老歌手');
  assert.equal(
    f.settings.impulseResponseFiles.find((item) => item.id === market.id).artistId,
    undefined,
  );

  // 新歌手元数据入库后，若当前歌曲正好是“老歌手”且开关开启，自动套用生效。
  f.settings.artistEffectAutoSwitchEnabled = true;
  f.player.currentTrackId = 'old-singer-song';
  f.player.currentTrackSnapshot = track('old-singer-song', '88', '老歌手');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-501');
  f.stop();

  // 接口失败场景：内部吞掉并只记日志，不抛未处理异常、不写垃圾字段。
  const legacy2 = artistFile(601, undefined, undefined);
  delete legacy2.artistId;
  delete legacy2.artistName;
  const failFixture = controllerFixture(t, {
    initialFiles: [legacy2],
    fetchArtistEffects: async () => {
      throw new Error('network down');
    },
  });
  failFixture.start();
  await flush();
  await flush();
  assert.equal(failFixture.logs.length, 1);
  assert.equal(failFixture.settings.impulseResponseFiles[0].artistId, undefined);
  failFixture.stop();
});

test('dispose 后所有 watch 与定时器停止，不再修改 override', async (t) => {
  const f = controllerFixture(t);
  f.settings.artistEffectAutoSwitchEnabled = true;
  const dispose = f.start();
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');

  f.player.playbackEnded = true;
  f.player.enginePlayback.status = 'stopped';
  await flush();
  assert.equal(f.fakeTimers.timers.size, 1);
  dispose();
  assert.equal(f.fakeTimers.timers.size, 0);

  f.player.currentTrackId = 'song-b-after-dispose';
  f.player.currentTrackSnapshot = track('song-b-after-dispose', '2', '歌手B');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101', 'dispose 后不再重估');
  dispose(); // 幂等
});

test('控制器：多歌手/合唱歌曲不激活歌手音效并维持用户设置，切回独唱歌手后再自动套用', async (t) => {
  const f = controllerFixture(t, {
    initialFiles: [
      makeFile('base-ir'),
      makeFile('manual-ir', { source: 'local' }),
      artistFile(101, '1', '歌手A'),
      artistFile(102, '2', '歌手B'),
    ],
  });
  f.settings.artistEffectAutoSwitchEnabled = true;
  f.start();
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-101');

  // 独唱 A 正在自动套用 -> 切到 A+B 合唱：清 override 回到底层 base-ir。
  f.player.currentTrackId = 'duet-1';
  f.player.currentTrackSnapshot = {
    id: 'duet-1',
    artist: '歌手A, 歌手B',
    artists: [
      { id: '1', name: '歌手A' },
      { id: '2', name: '歌手B' },
    ],
  };
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  assert.equal(f.settings.getEffectiveSelectedImpulseResponse()?.id, 'base-ir');
  assert.equal(f.settings.impulseResponseEnabled, true);

  // 兜底单个 artists 项、name 为组合串的合唱：不被主歌手 ID 误配。
  f.player.currentTrackId = 'duet-2';
  f.player.currentTrackSnapshot = {
    id: 'duet-2',
    artist: '歌手A/歌手B',
    artists: [{ id: '1', name: '歌手A/歌手B' }],
  };
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);

  // 合唱上用户手动切换音效：维持手动选择，不套用任何歌手音效。
  f.settings.setSelectedImpulseResponse('manual-ir');
  f.player.currentTrackId = 'duet-3';
  f.player.currentTrackSnapshot = {
    id: 'duet-3',
    artist: '歌手B, 歌手A',
    artists: [
      { id: '2', name: '歌手B' },
      { id: '1', name: '歌手A' },
    ],
  };
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  assert.equal(f.settings.getEffectiveSelectedImpulseResponse()?.id, 'manual-ir');

  // 切到独唱歌手 B：恢复正常自动套用 B 音效；底层 manual-ir 仍保留，离开 B 后回到 manual-ir。
  f.player.currentTrackId = 'solo-b';
  f.player.currentTrackSnapshot = track('solo-b', '2', '歌手B');
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-102');
  assert.equal(f.settings.selectedImpulseResponseId, 'manual-ir');

  f.player.currentTrackId = 'duet-4';
  // artists 为空时按 artist 文本拆分识别多歌手。
  f.player.currentTrackSnapshot = {
    id: 'duet-4',
    artist: '歌手B & 歌手A',
    artists: [],
  };
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  assert.equal(f.settings.getEffectiveSelectedImpulseResponse()?.id, 'manual-ir');

  f.stop();
});

test('控制器：本名含分隔符的 AC/DC 整名放行自动套用，手动抑制在整名内保持、切歌后释放', async (t) => {
  const f = controllerFixture(t, {
    initialFiles: [
      makeFile('base-ir'),
      artistFile(201, '99', 'AC/DC'),
      artistFile(202, '88', 'Simon & Garfunkel'),
    ],
  });
  // 纯 artist 文本无结构化 artists：会被分隔符拆成 AC、DC，靠整名放行恢复自动切换。
  f.player.currentTrackId = 'acdc-1';
  f.player.currentTrackSnapshot = { id: 'acdc-1', title: 'Back In Black', artist: 'AC/DC' };
  f.settings.artistEffectAutoSwitchEnabled = true;
  f.start();
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-201');

  // 手动选原声后，在同一首 AC/DC 内触发状态重估，抑制锁存不应因拆分列表不匹配而提前释放。
  f.settings.selectOriginalSpatialAudio();
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null);
  f.player.enginePlayback.status = 'paused';
  await flush();
  f.player.enginePlayback.status = 'playing';
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, null, '同一整名歌手内保持手动抑制');

  // 切到 Simon & Garfunkel（同样含分隔符）：解除旧抑制并自动套用对应音效。
  f.player.currentTrackId = 'simon-1';
  f.player.currentTrackSnapshot = {
    id: 'simon-1',
    title: 'The Sound of Silence',
    artist: 'Simon & Garfunkel',
  };
  await flush();
  assert.equal(f.settings.artistAutoEffectOverrideId, 'community-effect-202');

  f.stop();
});
