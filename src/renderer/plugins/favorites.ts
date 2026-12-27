import { ref, type Ref } from 'vue';
import type { Song } from '@/models/song';
import { positiveDecimalText } from '../../shared/historyStats';

/**
 * 插件自定义曲目收藏注册表。
 *
 * 曲目身份：插件通过播放/队列 API 入队自定义曲目时（歌曲带 sourceId），宿主
 * 在 Song.pluginSource 上盖章 `<插件ID>/<sourceId>`，并把 Song.id 改写为宿主
 * 全局唯一 id `<插件ID>:<sourceId>`——插件曲目 id 是插件内局部值，必须在入队
 * 时命名空间化，播放定位、当前曲目、优先播放队列与队列移除等按 id 的既有链路
 * 才能区分不同插件的同 id 曲目。未声明 sourceId 的入队曲目按宿主曲库歌曲处理，
 * 不盖章也不改写 id。收藏数据与持久化仍由插件拥有；宿主只缓存有界的状态投影
 * 并负责播放栏、歌词页、Mini、任务栏等入口的状态与操作。
 *
 * 自定义曲目判定使用显式信号：宿主已盖章来源（pluginSource）且插件声明了
 * sourceId；不再按 hash 格式推断归属，避免本地文件 MD5 曲目被误判为曲库歌曲。
 *
 * 宿主歌单 store 的 isFavoriteSong/addToFavorites/removeFavoriteSong 同样经由
 * 本注册表路由（插件常直接调用这些动作），setFavorite 负责以目标值写入并等待
 * 提供方结算，保证写入后的同步读取能拿到新状态。
 *
 * 线程/宿主约束：本模块只运行在渲染进程；provider 回调在渲染进程内异步调用，
 * 取消通过 AbortSignal 表达（与 ctx.net / ctx.tcp 的取消语义一致）。
 */

/** 每次 provider 调用（读取或保存）的最长等待时间。 */
const DEFAULT_CALL_TIMEOUT_MS = 5000;
/** 提供方容量与状态缓存上限，与 next 版宿主保持一致。 */
const MAX_PROVIDERS = 128;
const MAX_ENTRIES = 128;
const ENTRY_BUDGET_BYTES = 8 * 1024 * 1024;

const SOURCE_PREFIX_PATTERN = /^[a-zA-Z0-9_.:/-]{1,256}$/;

/**
 * 命名空间前缀按路径段匹配：`radio/station` 匹配 `radio/station/x` 与
 * `radio/station/`，但不匹配 `radio/station2/x`，避免吞并相邻命名空间。
 */
const matchesPrefix = (id: string, prefix: string): boolean =>
  id === prefix || id.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);

/** 回调上下文中的曲目是队列曲目的拷贝；pluginSource 为宿主限定命名空间。 */
export type PluginFavoriteTrack = Song & { pluginSource: string; sourceId: string };

export interface PluginFavoriteCallbackContext {
  track: PluginFavoriteTrack;
  request: { signal: AbortSignal };
}

export interface PluginFavoriteStateResult {
  favorite: boolean;
}

export interface PluginFavoriteProviderDefinition {
  sourcePrefix: string;
  getState: (
    context: PluginFavoriteCallbackContext,
  ) => PluginFavoriteStateResult | Promise<PluginFavoriteStateResult>;
  setState: (
    context: PluginFavoriteCallbackContext & { favorite: boolean },
  ) => PluginFavoriteStateResult | Promise<PluginFavoriteStateResult>;
}

export interface PluginFavoriteProviderHandle {
  readonly active: boolean;
  readonly key: string;
  readonly revision: string;
  invalidate: (sourceId?: string) => boolean;
  dispose: () => void;
}

export interface PluginFavoriteViewState {
  available: boolean;
  known: boolean;
  favorite: boolean;
  loading: boolean;
  busy: boolean;
  error: string;
}

const emptyView = (): PluginFavoriteViewState => ({
  available: false,
  known: false,
  favorite: false,
  loading: false,
  busy: false,
  error: '',
});

interface RegisteredProvider {
  key: string;
  pluginId: string;
  id: string;
  revision: string;
  sourcePrefix: string;
  definition: PluginFavoriteProviderDefinition;
  reportError: (source: string, error: unknown) => void;
  alive: boolean;
}

interface FavoriteEntry {
  key: string;
  /** 宿主限定后的来源命名空间（即 Song.pluginSource）。 */
  sourceId: string;
  providerKey: string;
  providerRevision: string;
  track: PluginFavoriteTrack;
  state: PluginFavoriteViewState;
  abort: AbortController | null;
  timer: ReturnType<typeof setTimeout> | null;
  generation: number;
  used: number;
  cost: number;
  currentScoped: boolean;
  dirty: boolean;
  toggleAfterRead: boolean;
  /** 等待下一次结算的调用方（setFavorite 的 Promise 返回值）。 */
  waiters: Array<(favorite: boolean | null) => void>;
}

export interface PluginFavoriteExtensionsOptions {
  timeoutMs?: number;
}

export interface PluginFavoriteExtensions {
  readonly revision: Ref<number>;
  registerProvider: (
    pluginId: string,
    id: string,
    definition: PluginFavoriteProviderDefinition,
    reportError: (source: string, error: unknown) => void,
  ) => PluginFavoriteProviderHandle | null;
  removeProvidersByPlugin: (pluginId: string) => void;
  setCurrent: (song: Song | null | undefined) => void;
  stateForSong: (song: Song) => PluginFavoriteViewState;
  toggle: (song: Song, requireCurrent?: boolean) => void;
  /** 写入目标收藏值并等待插件结算；返回最终是否处于目标状态。 */
  setFavorite: (song: Song, favorite: boolean, requireCurrent?: boolean) => Promise<boolean>;
  reset: () => void;
}

/**
 * 插件入参顶层 `songId` 语义不保证是 MixSongID（宿主 mapper 可能写入 audio_id），
 * 入队盖章不再把它转写为 `song_id`：
 * - 仅当插件显式传入 `song_id`（含 '0'）时保留，正值十进制做去前导零规范化，
 *   其余原样保留交由 songVersionId 按 '0'/非法值回退规则处理；
 * - 需要按曲库版本归并最近播放/云端历史时，插件应显式传十进制 `song_id`
 *  （最高优先级，支持超 2^53 的十进制字符串）或有效 `mixSongId`（songVersionId 原生读取）；
 * - 不把宿主 `songId`、插件私有 `id`/`sourceId` 或 `plugin_data` 内的编号塞进 `song_id`。
 */
const songVersionPatch = (song: Song): Pick<Song, 'song_id'> | Record<string, never> => {
  if (song.song_id === undefined || song.song_id === null) return {};
  return { song_id: positiveDecimalText(song.song_id) || song.song_id };
};

const stampSingle = (pluginId: string, song: Song): Song => {
  const version = songVersionPatch(song);
  const existing = typeof song.pluginSource === 'string' ? song.pluginSource.trim() : '';
  // 已盖章来源一律保留：插件 A 转发/重入队插件 B 的曲目时不得改写 B 的
  // 命名空间，否则收藏会路由到错误的 provider。
  if (existing) return { ...song, ...version };
  const prefix = `${pluginId}/`;
  const declared = typeof song.sourceId === 'string' ? song.sourceId.trim() : '';
  // 未声明 sourceId 的入队曲目按宿主曲库歌曲处理：不盖章、不改写 id，
  // 队列/收藏身份与宿主原曲一致（避免同一首歌出现两个身份）。
  if (!declared) return { ...song, ...version };
  // 已带本插件前缀时保持原样；其它插件前缀会被当前插件前缀包住，防止冒充。
  const pluginSource = declared.startsWith(prefix) ? declared : prefix + declared;
  // id 是插件内局部值，入队时改写为宿主全局唯一 id，播放/当前曲目/优先队列/
  // 移除等按 id 的链路因此天然区分命名空间；插件侧原始身份保留在 sourceId。
  return { ...song, ...version, id: `${pluginId}:${declared}`, pluginSource };
};

/** 插件入队曲目时由宿主盖章来源命名空间；已盖章的来源保持不变。 */
export const stampPluginSongs = (pluginId: string, songs: Song[]): Song[] =>
  songs.map((song) => stampSingle(pluginId, song));

/**
 * 插件自定义曲目：宿主已盖章来源，且插件显式声明了 sourceId。
 * sourceId 是插件侧的显式信号（next 契约中无 hash 曲目必须提供），
 * 不按 hash 格式推断，避免本地文件 MD5 曲目被误判为曲库歌曲。
 */
export const isPluginCustomSong = (song: Song | null | undefined): boolean =>
  !!song &&
  typeof song.pluginSource === 'string' &&
  song.pluginSource.length > 0 &&
  typeof song.sourceId === 'string' &&
  song.sourceId.trim().length > 0;

const identityOf = (song: Song): string =>
  `${String(song.pluginSource ?? '')}\n${String(song.id ?? '')}`;

const projectTrack = (song: Song): PluginFavoriteTrack =>
  ({
    ...song,
    pluginSource: String(song.pluginSource ?? ''),
    sourceId: String(song.sourceId ?? ''),
  }) as PluginFavoriteTrack;

const readErrorMessage = (error: unknown): string => {
  if (error instanceof Error && error.message) return error.message;
  const text = String(error ?? '').trim();
  return text;
};

const readResultFavorite = (result: unknown): boolean | null => {
  if (!result || typeof result !== 'object') return null;
  const value = (result as { favorite?: unknown }).favorite;
  return typeof value === 'boolean' ? value : null;
};

let noticeHandler: ((message: string, warning: boolean) => void) | null = null;

/** UI 层注册一次性提示出口（toast）；注册表自身不依赖任何 store。 */
export const setPluginFavoriteNoticeHandler = (
  handler: ((message: string, warning: boolean) => void) | null,
): void => {
  noticeHandler = handler;
};

export const createPluginFavoriteExtensions = (
  options: PluginFavoriteExtensionsOptions = {},
): PluginFavoriteExtensions => {
  const timeoutMs = Math.max(100, Number(options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS));
  const revision = ref(0);
  const providers: RegisteredProvider[] = [];
  const entries = new Map<string, FavoriteEntry>();
  let currentKey = '';
  let revisionSeq = 0;
  let usedSeq = 0;
  let totalCost = 0;

  const bump = () => {
    revision.value += 1;
  };
  const notify = (message: string, warning: boolean) => {
    try {
      noticeHandler?.(message, warning);
    } catch {
      // 通知失败不影响收藏状态机
    }
  };

  const providerFor = (sourceId: string): RegisteredProvider | null => {
    for (const provider of providers) {
      if (provider.alive && matchesPrefix(sourceId, provider.sourcePrefix)) return provider;
    }
    return null;
  };

  const providerByKey = (key: string, revisionValue: string): RegisteredProvider | null => {
    for (const provider of providers) {
      if (provider.alive && provider.key === key && provider.revision === revisionValue) {
        return provider;
      }
    }
    return null;
  };

  const cancel = (entry: FavoriteEntry) => {
    entry.generation += 1;
    if (entry.abort) {
      entry.abort.abort();
      entry.abort = null;
    }
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.state.loading = false;
    entry.state.busy = false;
    entry.toggleAfterRead = false;
    entry.dirty = false;
    // 被取消的请求没有可信结果，等待方按失败处理。
    const waiters = entry.waiters.splice(0);
    for (const resolve of waiters) resolve(null);
  };

  const dropEntry = (entry: FavoriteEntry) => {
    if (entries.get(entry.key) !== entry) return;
    cancel(entry);
    totalCost -= entry.cost;
    entries.delete(entry.key);
  };

  const request = (entry: FavoriteEntry, write: boolean, favorite = false): boolean => {
    const provider = providerFor(entry.sourceId);
    if (
      !provider ||
      provider.key !== entry.providerKey ||
      provider.revision !== entry.providerRevision
    ) {
      return false;
    }
    if (entry.abort) entry.abort.abort();
    if (entry.timer !== null) clearTimeout(entry.timer);
    const generation = ++entry.generation;
    const controller = new AbortController();
    entry.abort = controller;
    entry.state.loading = !write;
    entry.state.busy = write;
    entry.state.error = '';
    const settle = (success: boolean, result: unknown, error: string) => {
      if (entry.generation !== generation) return;
      // 结算即作废本次请求的迟到回调（超时后插件才完成也会被丢弃）。
      entry.generation += 1;
      entry.abort = null;
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.state.loading = false;
      entry.state.busy = false;
      const saved = success ? readResultFavorite(result) : null;
      if (saved !== null) {
        entry.state.known = true;
        entry.state.favorite = saved;
        entry.state.error = '';
      } else {
        entry.state.error = error || '读取或保存收藏状态失败';
        if (write || entry.toggleAfterRead) notify(entry.state.error, true);
      }
      const toggle = entry.toggleAfterRead;
      const dirty = entry.dirty;
      entry.toggleAfterRead = false;
      entry.dirty = false;
      if (saved !== null && toggle) request(entry, true, !entry.state.favorite);
      else if (dirty) request(entry, false);
      // 本轮请求的等待方只看本轮结果：后续补写/重读由新一轮结算负责。
      const waiters = entry.waiters.splice(0);
      for (const resolve of waiters) resolve(saved);
      bump();
    };
    // 与 QML 宿主一致：不在属性读取的同步路径里调用插件代码。
    setTimeout(() => {
      if (entry.generation !== generation) return;
      entry.timer = setTimeout(() => {
        controller.abort();
        settle(false, null, '收藏操作超时，请重试');
      }, timeoutMs);
      const context: PluginFavoriteCallbackContext = {
        // 回调拿到队列曲目的拷贝，插件修改不会污染宿主缓存。
        track: { ...entry.track },
        request: { signal: controller.signal },
      };
      let invoke: PluginFavoriteStateResult | Promise<PluginFavoriteStateResult>;
      try {
        invoke = write
          ? provider.definition.setState({ ...context, favorite })
          : provider.definition.getState(context);
      } catch (error) {
        provider.reportError(write ? '收藏: 保存状态' : '收藏: 读取状态', error);
        settle(false, null, readErrorMessage(error));
        return;
      }
      Promise.resolve(invoke).then(
        (result) => settle(true, result, ''),
        (error) => {
          if (controller.signal.aborted) return;
          provider.reportError(write ? '收藏: 保存状态' : '收藏: 读取状态', error);
          settle(false, null, readErrorMessage(error));
        },
      );
    }, 0);
    return true;
  };

  const evictUntilFits = (cost: number): boolean => {
    while (entries.size >= MAX_ENTRIES || totalCost + cost > ENTRY_BUDGET_BYTES) {
      let oldest: FavoriteEntry | null = null;
      for (const candidate of entries.values()) {
        if (candidate.state.busy || candidate.key === currentKey) continue;
        if (!oldest || candidate.used < oldest.used) oldest = candidate;
      }
      if (!oldest) return false;
      dropEntry(oldest);
    }
    return true;
  };

  const ensure = (song: Song): FavoriteEntry | null => {
    if (!isPluginCustomSong(song)) return null;
    const sourceId = String(song.pluginSource ?? '');
    const provider = providerFor(sourceId);
    if (!provider) return null;
    const key = identityOf(song);
    const existing = entries.get(key);
    if (existing) {
      existing.used = ++usedSeq;
      if (
        !existing.state.known &&
        !existing.state.loading &&
        !existing.state.busy &&
        existing.state.error === ''
      ) {
        existing.currentScoped = key === currentKey;
        request(existing, false);
      }
      return existing;
    }
    const track = projectTrack(song);
    const cost = JSON.stringify(track).length;
    if (cost > ENTRY_BUDGET_BYTES) return null;
    if (!evictUntilFits(cost)) return null;
    const entry: FavoriteEntry = {
      key,
      sourceId,
      providerKey: provider.key,
      providerRevision: provider.revision,
      track,
      state: { ...emptyView(), available: true },
      abort: null,
      timer: null,
      generation: 0,
      used: ++usedSeq,
      cost,
      currentScoped: key === currentKey,
      dirty: false,
      toggleAfterRead: false,
      waiters: [],
    };
    totalCost += cost;
    entries.set(key, entry);
    request(entry, false);
    return entry;
  };

  const stateForSong = (song: Song): PluginFavoriteViewState => {
    // 读取 revision 以让调用方的 computed 跟踪状态变化。
    void revision.value;
    if (!isPluginCustomSong(song)) return emptyView();
    const entry = ensure(song);
    // 返回快照副本：调用方 computed 依赖返回值引用变化传播，
    // 直接共享可变的 entry.state 会让下游 computed 收不到更新。
    if (entry) return { ...entry.state };
    return providerFor(String(song.pluginSource ?? ''))
      ? { ...emptyView(), available: true }
      : emptyView();
  };

  const toggle = (song: Song, requireCurrent = true): void => {
    const entry = ensure(song);
    if (!entry) {
      notify('此曲目不支持收藏', true);
      return;
    }
    if (entry.state.busy) return;
    entry.currentScoped = requireCurrent;
    if (entry.state.loading) {
      entry.toggleAfterRead = true;
      bump();
      return;
    }
    if (!entry.state.known) {
      entry.toggleAfterRead = true;
      request(entry, false);
    } else {
      request(entry, true, !entry.state.favorite);
    }
    bump();
  };

  /**
   * 写入明确的收藏目标值并等待 provider 结算。
   * 宿主 store 的 addToFavorites/removeFavoriteSong 使用目标值语义（不依赖先前读取），
   * 返回最终是否处于目标状态；超时、取消或 provider 拒绝返回 false。
   */
  const setFavorite = (song: Song, favorite: boolean, requireCurrent = false): Promise<boolean> => {
    const entry = ensure(song);
    if (!entry) return Promise.resolve(false);
    const target = favorite === true;
    if (requireCurrent) entry.currentScoped = true;
    // 已确认目标值且没有在途请求：直接返回，避免多余的插件调用。
    if (!entry.state.loading && !entry.state.busy && entry.state.known) {
      if (entry.state.favorite === target) return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter = (value: boolean | null) => resolve(value === target);
      entry.waiters.push(waiter);
      if (!request(entry, true, target)) {
        const index = entry.waiters.indexOf(waiter);
        if (index >= 0) entry.waiters.splice(index, 1);
        resolve(false);
      }
    });
  };

  const invalidate = (key: string, revisionValue: string, sourceId = ''): boolean => {
    const provider = providerByKey(key, revisionValue);
    if (!provider) return false;
    // sourceId 允许传插件声明的原始值或完整 pluginSource；统一限定后再比对。
    let target = sourceId.trim();
    if (target) {
      const prefix = `${provider.pluginId}/`;
      if (!target.startsWith(prefix)) target = prefix + target;
      if (!matchesPrefix(target, provider.sourcePrefix)) return false;
    }
    for (const entry of Array.from(entries.values())) {
      if (entry.providerKey !== key || entry.providerRevision !== revisionValue) continue;
      if (target && entry.sourceId !== target) continue;
      if (entry.state.busy) {
        entry.dirty = true;
        continue;
      }
      cancel(entry);
      entry.currentScoped = entry.key === currentKey;
      request(entry, false);
    }
    bump();
    return true;
  };

  const removeProvider = (key: string, revisionValue?: string) => {
    for (let index = providers.length - 1; index >= 0; index -= 1) {
      const provider = providers[index];
      if (provider.key !== key) continue;
      if (revisionValue !== undefined && provider.revision !== revisionValue) continue;
      provider.alive = false;
      providers.splice(index, 1);
      for (const entry of Array.from(entries.values())) {
        if (entry.providerKey === key && entry.providerRevision === provider.revision) {
          dropEntry(entry);
        }
      }
    }
  };

  const registerProvider = (
    pluginId: string,
    id: string,
    definition: PluginFavoriteProviderDefinition,
    reportError: (source: string, error: unknown) => void,
  ): PluginFavoriteProviderHandle | null => {
    if (!pluginId || !definition || typeof definition !== 'object' || Array.isArray(definition)) {
      return null;
    }
    for (const field of Object.keys(definition)) {
      if (field !== 'sourcePrefix' && field !== 'getState' && field !== 'setState') return null;
    }
    const sourcePrefix = String(definition.sourcePrefix ?? '');
    if (
      !sourcePrefix.startsWith(`${pluginId}/`) ||
      !SOURCE_PREFIX_PATTERN.test(sourcePrefix) ||
      typeof definition.getState !== 'function' ||
      typeof definition.setState !== 'function'
    ) {
      return null;
    }
    const entryId = String(id || 'default').trim() || 'default';
    const key = `${pluginId}:${entryId}`;
    // 先校验后替换：重注册失败（容量/前缀冲突）必须保留旧的可用提供方。
    if (providers.length >= MAX_PROVIDERS && !providers.some((provider) => provider.key === key)) {
      return null;
    }
    for (const provider of providers) {
      if (provider.key === key) continue;
      if (
        matchesPrefix(provider.sourcePrefix, sourcePrefix) ||
        matchesPrefix(sourcePrefix, provider.sourcePrefix)
      ) {
        return null;
      }
    }
    removeProvider(key);
    const revisionValue = String(++revisionSeq);
    providers.push({
      key,
      pluginId,
      id: entryId,
      revision: revisionValue,
      sourcePrefix,
      definition,
      reportError,
      alive: true,
    });
    bump();
    return {
      get active() {
        return providerByKey(key, revisionValue) !== null;
      },
      key,
      revision: revisionValue,
      invalidate: (sourceId?: string) => invalidate(key, revisionValue, sourceId ?? ''),
      dispose: () => {
        removeProvider(key, revisionValue);
        bump();
      },
    };
  };

  const removeProvidersByPlugin = (pluginId: string) => {
    const removed = providers.filter((provider) => provider.pluginId === pluginId);
    if (removed.length === 0) return;
    for (const provider of removed) removeProvider(provider.key, provider.revision);
    bump();
  };

  const reset = () => {
    for (const entry of Array.from(entries.values())) dropEntry(entry);
    totalCost = 0;
    // provider 是激活租约：账号切换只作废在途操作与旧账号状态，
    // 不复活其它账号的缓存，也不注销注册本身。
    bump();
  };

  const setCurrent = (song: Song | null | undefined) => {
    const key = song && isPluginCustomSong(song) ? identityOf(song) : '';
    if (key === currentKey) return;
    currentKey = key;
    for (const entry of Array.from(entries.values())) {
      if (entry.currentScoped && entry.key !== key) {
        cancel(entry);
        entry.state.known = false;
      }
    }
    if (song && key) ensure(song);
  };

  return {
    revision,
    registerProvider,
    removeProvidersByPlugin,
    setCurrent,
    stateForSong,
    toggle,
    setFavorite,
    reset,
  };
};

const extensions = createPluginFavoriteExtensions();

/** 模块级单例；测试使用 createPluginFavoriteExtensions 构造独立实例。 */
export const favoriteExtensionsRevision = extensions.revision;
export const registerPluginFavoriteProvider = extensions.registerProvider;
export const removePluginFavoriteProvidersByPlugin = extensions.removeProvidersByPlugin;
export const setPluginFavoriteCurrentTrack = extensions.setCurrent;
export const resetPluginFavoriteExtensions = extensions.reset;

export const pluginFavoriteStateForSong = (song: Song): PluginFavoriteViewState =>
  extensions.stateForSong(song);

export const togglePluginFavoriteForSong = (song: Song, requireCurrent = true): void =>
  extensions.toggle(song, requireCurrent);

/**
 * 设定插件自定义曲目的收藏目标值并等待 provider 结算，供宿主收藏动作复用；
 * 返回最终是否处于目标状态（超时、取消或 provider 拒绝为 false）。
 */
export const setPluginFavoriteForSong = (
  song: Song,
  favorite: boolean,
  requireCurrent = false,
): Promise<boolean> => extensions.setFavorite(song, favorite, requireCurrent);

/**
 * 统一收藏视图：插件自定义曲目走注册表，其余曲目沿用宿主的酷狗收藏判断。
 * 调用方传入的 catalogFavorite/catalogLoaded 用于避免本模块依赖 Pinia store；
 * 曲库收藏尚未加载完成时返回 known:false，插件不应把此时的值当作确定答案。
 */
export const resolveTrackFavoriteView = (
  song: Song | null | undefined,
  catalogFavorite: (song: Song) => boolean,
  catalogLoaded = true,
): PluginFavoriteViewState => {
  if (!song) return emptyView();
  if (isPluginCustomSong(song)) return pluginFavoriteStateForSong(song);
  return {
    available: true,
    known: catalogLoaded,
    favorite: catalogFavorite(song),
    loading: false,
    busy: false,
    error: '',
  };
};

/**
 * favoritechange 事件的去重键：包含曲目身份，切换到同状态的其他曲目也必须派发。
 * 供播放器 store 计算事件差异；放在此处便于单测。
 */
export const buildFavoriteViewEventKey = (
  song: Song | null | undefined,
  view: PluginFavoriteViewState,
): string =>
  [
    song ? identityOf(song) : '',
    view.available,
    view.known,
    view.favorite,
    view.loading,
    view.busy,
    view.error,
  ].join('\u001f');
