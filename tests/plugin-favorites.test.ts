import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  createPluginFavoriteExtensions,
  isPluginCustomSong,
  setPluginFavoriteNoticeHandler,
  stampPluginSongs,
  type PluginFavoriteProviderDefinition,
} from '../src/renderer/plugins/favorites.ts';
import type { Song } from '../src/renderer/models/song.ts';

const song = (overrides: Partial<Song> = {}): Song =>
  ({
    id: 'radio:one',
    title: '测试电台',
    name: '测试电台',
    artist: '宿主测试',
    duration: 0,
    coverUrl: '',
    audioUrl: '',
    hash: 'radio-one',
    mixSongId: 0,
    pluginSource: 'radio/station/one',
    ...overrides,
  }) as Song;

const waitFor = async (predicate: () => boolean, timeout = 1500) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

afterEach(() => setPluginFavoriteNoticeHandler(null));

const provider = (
  overrides: Partial<PluginFavoriteProviderDefinition> = {},
): PluginFavoriteProviderDefinition => ({
  sourcePrefix: 'radio/station/',
  getState: () => ({ favorite: false }),
  setState: ({ favorite }) => ({ favorite }),
  ...overrides,
});

test('插件入队歌曲由宿主盖章命名空间且不信任外来前缀', () => {
  // 插件以 sourceId 声明命名空间（next 契约字段），宿主拼接插件 ID 前缀
  assert.equal(
    stampPluginSongs('radio', [song({ sourceId: 'station/one', pluginSource: undefined })])[0]
      .pluginSource,
    'radio/station/one',
  );
  assert.equal(
    stampPluginSongs('radio', [song({ sourceId: 'radio/station/one', pluginSource: undefined })])[0]
      .pluginSource,
    'radio/station/one',
  );
  // 其它插件的前缀被重写，避免跨插件冒充来源
  assert.equal(
    stampPluginSongs('radio', [song({ sourceId: 'other/station/one', pluginSource: undefined })])[0]
      .pluginSource,
    'radio/other/station/one',
  );
  // 未提供 sourceId 时回退 pluginSource，并为纯插件级命名空间兜底
  assert.equal(
    stampPluginSongs('radio', [song({ pluginSource: undefined })])[0].pluginSource,
    'radio/',
  );
  assert.equal(
    stampPluginSongs('radio', [song({ pluginSource: 'station/one' })])[0].pluginSource,
    'radio/station/one',
  );
  assert.equal(
    stampPluginSongs('radio', [song({ pluginSource: 'radio/station/one' })])[0].pluginSource,
    'radio/station/one',
  );
  // 盖章使用浅拷贝，不修改插件侧传入的对象
  const original = song({ pluginSource: undefined });
  stampPluginSongs('radio', [original]);
  assert.equal(original.pluginSource, undefined);
  assert.equal(isPluginCustomSong(song({ hash: '' })), true);
  assert.equal(isPluginCustomSong(song({ hash: 'radio-one' })), true);
  // 曲库 hash（32 位十六进制）始终走宿主收藏流程。
  assert.equal(isPluginCustomSong(song({ hash: 'a'.repeat(32) })), false);
  assert.equal(isPluginCustomSong(song({ pluginSource: undefined, hash: '' })), false);
  assert.equal(isPluginCustomSong(null), false);
});

test('注册校验、命名空间隔离与同 ID 替换', () => {
  const registry = createPluginFavoriteExtensions();
  const report = () => {};
  // 参数无效一律返回 null
  assert.equal(
    registry.registerProvider('radio', 'a', provider({ sourcePrefix: '' }), report),
    null,
  );
  assert.equal(
    registry.registerProvider('radio', 'a', provider({ sourcePrefix: 'radio' }), report),
    null,
  );
  assert.equal(
    registry.registerProvider('radio', 'a', provider({ sourcePrefix: 'other/station/' }), report),
    null,
  );
  assert.equal(
    registry.registerProvider('radio', 'a', provider({ sourcePrefix: 'radio/站/' }), report),
    null,
  );
  assert.equal(
    registry.registerProvider(
      'radio',
      'a',
      { ...provider(), extra: true } as unknown as PluginFavoriteProviderDefinition,
      report,
    ),
    null,
  );
  assert.equal(
    registry.registerProvider(
      'radio',
      'a',
      {
        sourcePrefix: 'radio/station/',
        getState: () => ({ favorite: false }),
      } as PluginFavoriteProviderDefinition,
      report,
    ),
    null,
  );

  const first = registry.registerProvider('radio', 'a', provider(), report);
  assert.ok(first?.active);
  assert.equal(first.key, 'radio:a');

  // 同插件不同 ID 的前缀重叠不能同时生效
  const overlap = registry.registerProvider('radio', 'b', provider(), report);
  assert.equal(overlap, null);

  // 同 ID 重注册替换旧租约
  const second = registry.registerProvider('radio', 'a', provider(), report);
  assert.ok(second?.active);
  assert.equal(first.active, false);
  assert.notEqual(second.revision, first.revision);

  // 不同插件的前缀天然隔离
  const other = registry.registerProvider(
    'other',
    'a',
    provider({ sourcePrefix: 'other/station/' }),
    report,
  );
  assert.ok(other?.active);

  second.dispose();
  assert.equal(second.active, false);
  assert.equal(registry.stateForSong(song()).available, false);
  other.dispose();
});

test('读取、写入、失败保留已确认值与失败通知', async () => {
  const registry = createPluginFavoriteExtensions();
  const notices: Array<[string, boolean]> = [];
  setPluginFavoriteNoticeHandler((message, warning) => notices.push([message, warning]));
  let saved = false;
  let mode: 'normal' | 'error' = 'normal';
  const writes: boolean[] = [];
  const handle = registry.registerProvider(
    'radio',
    'a',
    provider({
      getState: () => ({ favorite: saved }),
      setState: ({ favorite }) => {
        if (mode === 'error') throw new Error('storage refused');
        writes.push(favorite);
        saved = favorite;
        return { favorite: saved };
      },
    }),
    () => {},
  );
  assert.ok(handle?.active);

  const target = song();
  const initial = registry.stateForSong(target);
  assert.equal(initial.available, true);
  assert.equal(initial.known, false);
  assert.equal(initial.loading, true);
  await waitFor(() => registry.stateForSong(target).known);
  assert.equal(registry.stateForSong(target).favorite, false);

  registry.toggle(target);
  assert.equal(registry.stateForSong(target).busy, true);
  await waitFor(() => !registry.stateForSong(target).busy);
  assert.deepEqual(writes, [true]);
  assert.equal(registry.stateForSong(target).favorite, true);

  // 写入失败：保留已确认值，记录错误并给出反馈
  mode = 'error';
  registry.toggle(target);
  await waitFor(() => registry.stateForSong(target).error !== '');
  assert.equal(registry.stateForSong(target).favorite, true);
  assert.ok(notices.some(([message]) => message.includes('storage refused')));
  assert.equal(notices.at(-1)?.[1], true);
});

test('加载中切换收藏会在读取完成后补写', async () => {
  const registry = createPluginFavoriteExtensions();
  const pending: { resolve?: (value: { favorite: boolean }) => void } = {};
  let saved = false;
  registry.registerProvider(
    'radio',
    'a',
    provider({
      getState: () => new Promise((resolve) => (pending.resolve = resolve)),
      setState: ({ favorite }) => {
        saved = favorite;
        return { favorite: saved };
      },
    }),
    () => {},
  );
  const target = song();
  registry.stateForSong(target);
  registry.toggle(target);
  assert.equal(registry.stateForSong(target).loading, true);
  await waitFor(() => pending.resolve !== undefined);
  pending.resolve?.({ favorite: false });
  await waitFor(
    () => !registry.stateForSong(target).busy && !registry.stateForSong(target).loading,
  );
  assert.equal(saved, true);
  assert.equal(registry.stateForSong(target).favorite, true);
});

test('超时中止回调并在迟到结果返回后仍保持失败状态', async () => {
  const registry = createPluginFavoriteExtensions({ timeoutMs: 120 });
  const pending: { resolve?: (value: { favorite: boolean }) => void } = {};
  let seenSignal: AbortSignal | null = null;
  let notices = 0;
  setPluginFavoriteNoticeHandler((_message, warning) => {
    if (warning) notices += 1;
  });
  registry.registerProvider(
    'radio',
    'a',
    provider({
      getState: () => ({ favorite: false }),
      setState: ({ request }) => {
        seenSignal = request.signal;
        return new Promise((resolve) => (pending.resolve = resolve));
      },
    }),
    () => {},
  );
  const target = song();
  await waitFor(() => registry.stateForSong(target).known);
  registry.toggle(target);
  await waitFor(() => registry.stateForSong(target).error.includes('超时'), 1000);
  assert.equal(seenSignal?.aborted, true);
  assert.equal(notices, 1);
  // 超时结算后插件才完成：结果必须被丢弃
  pending.resolve?.({ favorite: true });
  await tick();
  assert.equal(registry.stateForSong(target).favorite, false);
  assert.equal(registry.stateForSong(target).known, true);
});

test('切歌取消当前曲目的在途读取并丢弃迟到结果', async () => {
  const registry = createPluginFavoriteExtensions();
  const pending = new Map<string, (value: { favorite: boolean }) => void>();
  registry.registerProvider(
    'radio',
    'a',
    provider({
      getState: ({ track }) => new Promise((resolve) => pending.set(track.id, resolve)),
    }),
    () => {},
  );
  const first = song({ id: 'radio:one' });
  const second = song({ id: 'radio:two', pluginSource: 'radio/station/two' });
  registry.setCurrent(first);
  assert.equal(registry.stateForSong(first).loading, true);
  await waitFor(() => pending.has('radio:one'));
  const lateFirst = pending.get('radio:one');
  assert.ok(lateFirst);
  registry.setCurrent(second);
  // 旧曲目的读取被取消：迟到的读取结果不再写入
  lateFirst({ favorite: true });
  await tick();
  assert.equal(registry.stateForSong(first).known, false);
  assert.equal(registry.stateForSong(first).favorite, false);
  await waitFor(() => pending.has('radio:two'));
  pending.get('radio:two')?.({ favorite: true });
  await waitFor(() => registry.stateForSong(second).known);
  assert.equal(registry.stateForSong(second).favorite, true);
});

test('invalidate 在写入期间延后到写入结束后重读', async () => {
  const registry = createPluginFavoriteExtensions();
  let saved = false;
  let reads = 0;
  const pending: { resolve?: (value: { favorite: boolean }) => void } = {};
  const handle = registry.registerProvider(
    'radio',
    'a',
    provider({
      getState: () => {
        reads += 1;
        return { favorite: saved };
      },
      setState: () =>
        new Promise((resolve) => {
          pending.resolve = (value) => {
            saved = value.favorite;
            resolve(value);
          };
        }),
    }),
    () => {},
  );
  const target = song();
  await waitFor(() => registry.stateForSong(target).known);
  const readsBefore = reads;
  registry.toggle(target);
  await waitFor(() => pending.resolve !== undefined);
  assert.equal(handle?.invalidate('radio/station/one'), true);
  // 写入期间收到失效通知：不打断写入
  assert.equal(registry.stateForSong(target).busy, true);
  pending.resolve?.({ favorite: true });
  await waitFor(() => !registry.stateForSong(target).busy);
  await waitFor(() => reads > readsBefore);
  assert.equal(registry.stateForSong(target).favorite, true);
  // 其它命名空间不接受失效
  assert.equal(handle?.invalidate('radio/other/one'), false);
});

test('提供方替换与账号重置只作废旧结果，不注销注册', async () => {
  const registry = createPluginFavoriteExtensions();
  const pending: { resolve?: (value: { favorite: boolean }) => void } = {};
  let saved = false;
  const first = registry.registerProvider(
    'radio',
    'a',
    provider({
      getState: () => ({ favorite: false }),
      setState: () => new Promise((resolve) => (pending.resolve = resolve)),
    }),
    () => {},
  );
  const target = song();
  await waitFor(() => registry.stateForSong(target).known);
  registry.toggle(target);
  await waitFor(() => pending.resolve !== undefined);
  assert.equal(registry.stateForSong(target).busy, true);

  // 同 ID 重注册：旧写入被取消，新提供方继续可用
  const second = registry.registerProvider(
    'radio',
    'a',
    provider({
      getState: () => ({ favorite: saved }),
      setState: ({ favorite }) => {
        saved = favorite;
        return { favorite: saved };
      },
    }),
    () => {},
  );
  assert.ok(second?.active);
  assert.equal(first?.active, false);
  pending.resolve?.({ favorite: true });
  await tick();
  await waitFor(() => registry.stateForSong(target).known);
  assert.equal(registry.stateForSong(target).favorite, false);
  registry.toggle(target);
  await waitFor(() => registry.stateForSong(target).favorite);
  assert.equal(saved, true);

  // 账号切换：清空缓存与在途操作，provider 注册保留
  const accountProvider = registry.registerProvider(
    'radio',
    'b',
    provider({
      sourcePrefix: 'radio/account/',
      getState: () => new Promise(() => {}),
    }),
    () => {},
  );
  assert.ok(accountProvider?.active);
  const accountTrack = song({ id: 'radio:account', pluginSource: 'radio/account/one' });
  assert.equal(registry.stateForSong(accountTrack).loading, true);
  registry.reset();
  assert.equal(registry.stateForSong(accountTrack).loading, true); // 重置后重新预读
  assert.equal(accountProvider.active, true);
  assert.equal(second?.active, true);
});

test('状态读取与回调参数使用快照副本', async () => {
  const registry = createPluginFavoriteExtensions();
  let receivedTrack: { id?: string; sourceId?: string } | null = null;
  let seenState: unknown = null;
  const target = song();
  registry.registerProvider(
    'radio',
    'a',
    provider({
      getState: (context) => {
        receivedTrack = context.track;
        if (seenState === null) seenState = { ...context.track };
        return { favorite: false };
      },
    }),
    () => {},
  );
  const first = registry.stateForSong(target);
  await waitFor(() => registry.stateForSong(target).known);
  const second = registry.stateForSong(target);
  // 下游 computed 依赖引用变化传播，状态读取必须返回新对象
  assert.notEqual(first, second);
  assert.equal(receivedTrack?.sourceId, 'radio/station/one');
  if (receivedTrack) receivedTrack.id = 'mutated';
  // 回调拿到的曲目拷贝被修改不影响注册表缓存
  assert.equal(registry.stateForSong(target).favorite, false);
  assert.equal((seenState as { id?: string }).id, 'radio:one');
});

test('提供方移除后曲目回退为不可收藏', async () => {
  const registry = createPluginFavoriteExtensions();
  const notices: string[] = [];
  setPluginFavoriteNoticeHandler((message) => notices.push(message));
  registry.registerProvider('radio', 'a', provider(), () => {});
  registry.removeProvidersByPlugin('radio');
  const target = song();
  assert.equal(registry.stateForSong(target).available, false);
  registry.toggle(target);
  assert.ok(notices.some((message) => message.includes('不支持收藏')));
});
