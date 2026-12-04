import { ipcRegistry } from './registry';
import type {
  StorageAppendQueueItemsPayload,
  StorageHistoryAccountPayload,
  StorageHistoryAddListenTimePayload,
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

  ipcRegistry.registerHandler('storage:kv:set', (_event, key: string, value: unknown) => {
    getKvStorage().set(String(key), value);
    return { ok: true };
  });

  ipcRegistry.registerHandler('storage:kv:delete', (_event, key: string) => {
    getKvStorage().delete(String(key));
    return { ok: true };
  });

  ipcRegistry.registerHandler('storage:reset-all', () => {
    getPlaybackQueueStorage().resetAll();
    return { ok: true };
  });
};
