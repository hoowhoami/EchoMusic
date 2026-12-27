import { ipcRegistry } from './registry';
import type {
  StorageAppendQueueItemsPayload,
  StorageHistoryAccountPayload,
  StorageHistoryAddListenTimePayload,
  StorageHistoryFindGroupKeysPayload,
  StorageHistoryGetEntriesPayload,
  StorageHistoryRecordPlayPayload,
  StorageHistoryRemoveEntriesPayload,
  StorageQueueIdPayload,
  StorageReplaceQueuePayload,
  StorageRemoveQueueItemPayload,
  StorageReorderQueueItemsPayload,
  StorageSetQueueCurrentTrackPayload,
  StorageUpdateQueueMetaPayload,
} from '../../shared/storage';
import { isWallpaperSender } from '../wallpaper/route';
import { getPlaybackQueueStorage } from '../storage/playbackQueues';
import { getHistoryStorage } from '../storage/history';
import { getKvStorage } from '../storage/kv';

/**
 * 历史类接口的账号键收口：缺省或空白一律按匿名账号 "0" 处理，
 * 与 native 侧 `account_from_payload` 的口径一致，避免用空串冒充账号。
 */
const normalizeHistoryAccount = (payload: unknown): StorageHistoryAccountPayload => {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const accountId = String(record.accountId ?? '').trim();
  return { accountId: accountId || '0' };
};

export const registerStorageHandlers = () => {
  ipcRegistry.registerHandler('storage:playback:get-snapshot', () =>
    getPlaybackQueueStorage().getSnapshot(),
  );

  ipcRegistry.registerHandler(
    'storage:playback:get-queue',
    (_event, payload: StorageQueueIdPayload) => getPlaybackQueueStorage().getQueue(payload),
  );

  ipcRegistry.registerHandler(
    'storage:playback:replace-queue',
    (_event, payload: StorageReplaceQueuePayload) =>
      getPlaybackQueueStorage().replaceQueue(payload),
  );

  ipcRegistry.registerHandler(
    'storage:playback:append-items',
    (_event, payload: StorageAppendQueueItemsPayload) =>
      getPlaybackQueueStorage().appendQueueItems(payload),
  );

  ipcRegistry.registerHandler(
    'storage:playback:update-queue-meta',
    (_event, payload: StorageUpdateQueueMetaPayload) =>
      getPlaybackQueueStorage().updateQueueMeta(payload),
  );

  ipcRegistry.registerHandler(
    'storage:playback:clear-queue',
    (_event, payload: StorageUpdateQueueMetaPayload) =>
      getPlaybackQueueStorage().clearQueue(payload),
  );

  ipcRegistry.registerHandler(
    'storage:playback:remove-queue',
    (_event, payload: StorageQueueIdPayload) => getPlaybackQueueStorage().removeQueue(payload),
  );

  ipcRegistry.registerHandler(
    'storage:playback:remove-item',
    (_event, payload: StorageRemoveQueueItemPayload) =>
      getPlaybackQueueStorage().removeQueueItem(payload),
  );

  ipcRegistry.registerHandler(
    'storage:playback:reorder-items',
    (_event, payload: StorageReorderQueueItemsPayload) =>
      getPlaybackQueueStorage().reorderQueueItems(payload),
  );

  ipcRegistry.registerHandler(
    'storage:playback:set-current-track',
    (_event, payload: StorageSetQueueCurrentTrackPayload) =>
      getPlaybackQueueStorage().setQueueCurrentTrack(payload),
  );

  ipcRegistry.registerHandler('storage:playback:set-active-queue', (_event, queueId: string) =>
    getPlaybackQueueStorage().setActiveQueue(queueId),
  );

  ipcRegistry.registerHandler(
    'storage:history:get-entries',
    (_event, payload: StorageHistoryGetEntriesPayload) =>
      getHistoryStorage().getEntries(payload ?? {}),
  );

  ipcRegistry.registerHandler(
    'storage:history:find-group-keys',
    (_event, payload: StorageHistoryFindGroupKeysPayload) =>
      getHistoryStorage().findGroupKeys(payload ?? { groups: [] }),
  );

  ipcRegistry.registerHandler(
    'storage:history:record-play',
    (_event, payload: StorageHistoryRecordPlayPayload) => getHistoryStorage().recordPlay(payload),
  );

  ipcRegistry.registerHandler(
    'storage:history:add-listen-time',
    (_event, payload: StorageHistoryAddListenTimePayload) =>
      getHistoryStorage().addListenTime(payload),
  );

  ipcRegistry.registerHandler(
    'storage:history:get-listen-total',
    (_event, payload: StorageHistoryAccountPayload) =>
      getHistoryStorage().getListenTotal(normalizeHistoryAccount(payload)),
  );

  ipcRegistry.registerHandler(
    'storage:history:remove-entries',
    (_event, payload: StorageHistoryRemoveEntriesPayload) =>
      getHistoryStorage().removeEntries(payload),
  );

  ipcRegistry.registerHandler(
    'storage:history:clear',
    (_event, payload: StorageHistoryAccountPayload) =>
      getHistoryStorage().clear(normalizeHistoryAccount(payload)),
  );

  ipcRegistry.registerHandler(
    'storage:history:adopt-legacy',
    (_event, payload: StorageHistoryAccountPayload) =>
      getHistoryStorage().adoptLegacy(normalizeHistoryAccount(payload)),
  );

  ipcRegistry.registerHandler('storage:kv:get', (_event, key: string) =>
    getKvStorage().get(String(key)),
  );

  // 壁纸窗口是主窗口的只读镜像：它手里那份状态是打开那一刻的快照，写回来只会用旧值
  // 整份盖掉主窗口刚写下的新值（set 是整值覆盖，不合并）。闸门放在这里而不是每个 store
  // 里，是因为「镜像窗口不许写盘」是存储层的事实：以后新加的 store、直写 setKv 的逻辑
  // 都自动被挡住，不需要再各自记得加判断。渲染进程那边也有同一判断，用于干脆不建
  // 写入订阅（少一个常驻定时器），两层判断口径一致（见 wallpaper/route.ts）。
  ipcRegistry.registerHandler('storage:kv:set', (event, key: string, value: unknown) => {
    if (isWallpaperSender(event.sender)) return { ok: false };
    getKvStorage().set(String(key), value);
    return { ok: true };
  });

  ipcRegistry.registerHandler('storage:kv:delete', (event, key: string) => {
    if (isWallpaperSender(event.sender)) return { ok: false };
    getKvStorage().delete(String(key));
    return { ok: true };
  });

  ipcRegistry.registerHandler('storage:reset-all', (event) => {
    if (isWallpaperSender(event.sender)) return { ok: false };
    getPlaybackQueueStorage().resetAll();
    return { ok: true };
  });
};
