import type {
  StorageHistoryAccountPayload,
  StorageHistoryAddListenTimePayload,
  StorageHistoryAddListenTimeResult,
  StorageHistoryEntry,
  StorageHistoryFindGroupKeysPayload,
  StorageHistoryGetEntriesPayload,
  StorageHistoryGroupKeyItem,
  StorageHistoryListenTotalResult,
  StorageHistoryRecordPlayPayload,
  StorageHistoryRemoveEntriesPayload,
  StorageResetResult,
} from '../../shared/storage';
import { getNativeStorage } from './native';

const parseJson = <T>(value: string | null, fallback: T): T => {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

const writeResult = (value: string): StorageResetResult =>
  parseJson<StorageResetResult>(value, { ok: true });

export class HistoryStorage {
  getEntries(payload: StorageHistoryGetEntriesPayload = {}): StorageHistoryEntry[] {
    return parseJson<StorageHistoryEntry[]>(
      getNativeStorage().historyGetEntries(JSON.stringify(payload)),
      [],
    );
  }

  /** 按合并分组键定向查询本地 historyKey，避免全量拉取历史 payload */
  findGroupKeys(payload: StorageHistoryFindGroupKeysPayload): StorageHistoryGroupKeyItem[] {
    return parseJson<StorageHistoryGroupKeyItem[]>(
      getNativeStorage().historyFindGroupKeys(JSON.stringify(payload)),
      [],
    );
  }

  recordPlay(payload: StorageHistoryRecordPlayPayload): StorageHistoryEntry | null {
    return parseJson<StorageHistoryEntry | null>(
      getNativeStorage().historyRecordPlay(JSON.stringify(payload)),
      null,
    );
  }

  /** 累加本地实听时长；条目不存在时返回 updated: 0，不重建条目 */
  addListenTime(payload: StorageHistoryAddListenTimePayload): StorageHistoryAddListenTimeResult {
    return parseJson<StorageHistoryAddListenTimeResult>(
      getNativeStorage().historyAddListenTime(JSON.stringify(payload)),
      { ok: false, updated: 0 },
    );
  }

  /** 读取指定账号的终身累计实听时长（独立于播放历史条目，历史裁剪/删除不影响） */
  getListenTotal(payload: StorageHistoryAccountPayload): StorageHistoryListenTotalResult {
    return parseJson<StorageHistoryListenTotalResult>(
      getNativeStorage().historyGetListenTotal(JSON.stringify(payload)),
      {
        ok: false,
        listenedMs: 0,
      },
    );
  }

  removeEntries(payload: StorageHistoryRemoveEntriesPayload): StorageResetResult {
    return writeResult(getNativeStorage().historyRemoveEntries(JSON.stringify(payload)));
  }

  /** 只清空指定账号的历史条目；终身累计按既有语义保留 */
  clear(payload: StorageHistoryAccountPayload): StorageResetResult {
    return writeResult(getNativeStorage().historyClear(JSON.stringify(payload)));
  }

  /** 升级迁移：把旧版未归属的历史与累计过户给首次访问的账号 */
  adoptLegacy(payload: StorageHistoryAccountPayload): StorageResetResult {
    return writeResult(getNativeStorage().historyAdoptLegacy(JSON.stringify(payload)));
  }
}

let historyStorage: HistoryStorage | null = null;

export const getHistoryStorage = () => {
  if (!historyStorage) historyStorage = new HistoryStorage();
  return historyStorage;
};
