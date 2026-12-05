// 私人 FM 会话同步态：只负责“账号会话 + FM 会话世代”内的 mark_list / sync_point / 红心 hash。
// 与上游 KuGouMusicApi 的字段语义保持一致：mark_list 回传上一次响应值，
// new_sync_point 仅在 action=login 且大于 0 时上报，hash_like_list 以 "-" 连接。
export type PersonalFmSyncState = {
  /** 绑定“账号会话 + FM 会话世代”；不一致说明已切号或重置 FM 会话，整份状态作废。 */
  scope: string;
  /** 上一次 /personal/fm 响应的 data.mark_list。 */
  markList: string;
  /** 上一次响应的 data.sync_point，用于下次 action=login 的 new_sync_point。 */
  syncPoint: number;
  /** 本 FM 会话内通过 click_red 红心、尚未 cancel_red 的歌曲 hash。 */
  likedHashes: string[];
};

export const createPersonalFmSyncState = (): PersonalFmSyncState => ({
  scope: '',
  markList: '',
  syncPoint: 0,
  likedHashes: [],
});

type PersonalFmSyncUser = {
  isLoggedIn?: boolean;
  accountRevision?: number;
  info?: {
    userid?: string | number;
    userId?: string | number;
    token?: string;
  } | null;
};

type PersonalFmSyncTrack = {
  hash?: string | number | null;
};

type PersonalFmSyncStore = {
  personalFmSessionEpoch: number;
  personalFmSync?: PersonalFmSyncState;
};

export const resolvePersonalFmSyncScope = (
  user: PersonalFmSyncUser,
  sessionEpoch: number,
): string =>
  // 字段口径与 captureUserSession 一致，并叠加 FM 会话世代，切号/同账号重登/会话重置都会换 scope。
  JSON.stringify([
    Boolean(user?.isLoggedIn),
    Number(user?.accountRevision ?? 0),
    String(user?.info?.userid ?? user?.info?.userId ?? ''),
    String(user?.info?.token ?? ''),
    sessionEpoch,
  ]);

/** 显式清空（账号切换、FM 会话重置时调用）；下一次 ensure 会按当前身份重新建立。 */
export const resetPersonalFmSyncState = (store: PersonalFmSyncStore) => {
  store.personalFmSync = createPersonalFmSyncState();
};

/**
 * 读取当前会话的同步态；scope 不一致说明状态属于旧账号/旧会话，先整体清空再返回新状态。
 * 作为兜底，即使调用方漏了显式 reset，也不会把上一账号的 mark_list / 红心串到当前账号。
 */
export const ensurePersonalFmSyncState = (
  store: PersonalFmSyncStore,
  user: PersonalFmSyncUser,
): PersonalFmSyncState => {
  const scope = resolvePersonalFmSyncScope(user, store.personalFmSessionEpoch);
  const current = store.personalFmSync;
  if (current?.scope === scope) return current;
  const next = createPersonalFmSyncState();
  next.scope = scope;
  store.personalFmSync = next;
  return next;
};

const readRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** 从 /personal/fm 响应中提取 data.mark_list / data.sync_point（兼容 data/info 包裹）。 */
export const applyPersonalFmSyncResponse = (
  state: PersonalFmSyncState,
  response: unknown,
): void => {
  const payload = readRecord(response);
  if (!payload) return;
  const data = readRecord(payload.data) ?? readRecord(payload.info) ?? payload;
  if (!data) return;

  const markList = data.mark_list;
  if (typeof markList === 'string') state.markList = markList;
  else if (typeof markList === 'number') state.markList = String(markList);

  if (data.sync_point !== undefined && data.sync_point !== null && data.sync_point !== '') {
    const syncPoint = Number(data.sync_point);
    if (Number.isFinite(syncPoint)) state.syncPoint = syncPoint;
  }
};

/**
 * 更新会话内红心 hash 集合。调用方必须先确认歌曲属于当前 FM 队列，
 * 普通歌单页的收藏/取消收藏不应计入 hash_like_list。
 * hash 与 client_playlist 的 h 同一口径（小写去空白），否则大小写不同时去重与取消都会失效。
 */
export const applyPersonalFmFeedback = (
  state: PersonalFmSyncState,
  action: string,
  track?: PersonalFmSyncTrack | null,
): void => {
  if (action !== 'click_red' && action !== 'cancel_red') return;
  const hash = String(track?.hash ?? '')
    .trim()
    .toLowerCase();
  if (!hash) return;
  if (action === 'click_red') {
    if (!state.likedHashes.includes(hash)) state.likedHashes = [...state.likedHashes, hash];
    return;
  }
  state.likedHashes = state.likedHashes.filter((item) => item !== hash);
};

/**
 * 把会话同步态合并进请求参数（返回新对象，避免改动调用方传入的参数）：
 * - mark_list 有值才覆盖，首次拉取继续沿用本地默认的空串；
 * - hash_like_list 为空时不上报，交由本地默认值处理，非空时用 "-" 连接；
 * - new_sync_point 仅在 action=login 且 syncPoint > 0 时上报。
 */
export const withPersonalFmSyncParams = <T extends object>(
  params: T,
  state: PersonalFmSyncState,
): T => {
  const next: Record<string, unknown> = { ...(params as Record<string, unknown>) };
  if (state.markList) next.mark_list = state.markList;
  if (state.likedHashes.length > 0) next.hash_like_list = state.likedHashes.join('-');
  if (next.action === 'login' && state.syncPoint > 0) next.new_sync_point = state.syncPoint;
  return next as T;
};
