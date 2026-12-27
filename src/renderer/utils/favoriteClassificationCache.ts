/**
 * 收藏歌曲智能分类持久化缓存（IndexedDB）。
 *
 * 对齐 EchoMusicNext FavoriteClassificationCache：
 * - scope = 0 仅存公开歌曲特征（单条不超过 4KB）；
 * - scope > 0 为账号 ID，存分类定义（key = 'definitions'）与服务端卡片歌曲列表（key = 'songs:...'，单条不超过 256KB）；
 * - 每次写入清理已过期条目，并维持全局最多 24000 条（按 expires 淘汰最旧）；
 * - 任何数据库不可用或读写异常均降级为缓存未命中，绝不阻塞主流程。
 */

export const FACT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const DB_NAME = 'echo-favorite-classifications-v1';
const DB_VERSION = 1;
const STORE_NAME = 'entries';
const MAX_TOTAL_ENTRIES = 24000;
const MAX_ACCOUNT_READ_LIMIT = 33;
const ACCOUNT_MAX_BYTES = 256 * 1024;
const PUBLIC_MAX_BYTES = 4096;

export interface ClassificationCacheEntry {
  key: string;
  expires: number;
  data: Record<string, unknown>;
}

interface StoredCacheRecord {
  scope: number;
  key: string;
  expires: number;
  data: Record<string, unknown>;
}

export interface ClassificationCacheStorage {
  read(account: number, missingIds: readonly string[]): Promise<ClassificationCacheEntry[]>;
  write(scope: number, entries: readonly ClassificationCacheEntry[]): Promise<void>;
}

// 复用单例数据库连接，避免高频批次写入反复 open/close；版本变更或连接关闭时清理缓存引用。
let cachedDb: IDBDatabase | null = null;
let openingDb: Promise<IDBDatabase | null> | null = null;
// 批次写入串行排队，避免并发 readwrite 事务相互阻塞或乱序覆盖。
let writeQueue: Promise<void> = Promise.resolve();

const forgetDatabase = (db: IDBDatabase) => {
  if (cachedDb === db) cachedDb = null;
};

// 异常事务、版本变更或重复连接时不仅丢弃缓存引用，也主动关闭句柄避免连接泄漏。
const closeDatabase = (db: IDBDatabase) => {
  forgetDatabase(db);
  try {
    db.close?.();
  } catch {
    // 忽略已关闭连接抛出的异常
  }
};

const openDatabase = (): Promise<IDBDatabase | null> => {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (cachedDb) return Promise.resolve(cachedDb);
  if (openingDb) return openingDb;
  const pendingOpen = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const settle = (db: IDBDatabase | null) => {
      if (settled) return false;
      settled = true;
      resolve(db);
      return true;
    };
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: ['scope', 'key'] });
          store.createIndex('scope', 'scope', { unique: false });
          store.createIndex('expires', 'expires', { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // onblocked 已提前以 null 结算后再迟到触发 onsuccess：直接关闭多余连接，不覆写现有实例。
        if (!settle(db)) {
          closeDatabase(db);
          return;
        }
        if (cachedDb && cachedDb !== db) {
          closeDatabase(cachedDb);
        }
        cachedDb = db;
        db.onversionchange = () => closeDatabase(db);
        db.onclose = () => forgetDatabase(db);
      };
      request.onerror = () => settle(null);
      request.onblocked = () => settle(null);
    } catch {
      settle(null);
    }
  }).finally(() => {
    if (openingDb === pendingOpen) openingDb = null;
  });
  openingDb = pendingOpen;
  return pendingOpen;
};

const estimateJsonBytes = (value: Record<string, unknown>): number => {
  try {
    const serialized = JSON.stringify(value);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(serialized).byteLength;
    }
    return serialized.length * 2;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const indexedDbClassificationCache: ClassificationCacheStorage = {
  async read(account: number, missingIds: readonly string[]): Promise<ClassificationCacheEntry[]> {
    const db = await openDatabase();
    if (!db) return [];
    const now = Date.now();
    try {
      return await new Promise<ClassificationCacheEntry[]>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const scopeIndex = store.index('scope');
          const results: ClassificationCacheEntry[] = [];

          // 1. 读取账号级缓存（definitions 优先，其余按 expires 降序最多 33 条）
          const accountRecords: StoredCacheRecord[] = [];
          const accountReq = scopeIndex.getAll(IDBKeyRange.only(account));
          accountReq.onsuccess = () => {
            const raw = Array.isArray(accountReq.result)
              ? (accountReq.result as StoredCacheRecord[])
              : [];
            for (const record of raw) {
              if (
                record &&
                record.expires > now &&
                record.data &&
                typeof record.data === 'object'
              ) {
                accountRecords.push(record);
              }
            }
            accountRecords.sort((left, right) => {
              const leftDef = left.key === 'definitions' ? 1 : 0;
              const rightDef = right.key === 'definitions' ? 1 : 0;
              if (leftDef !== rightDef) return rightDef - leftDef;
              return right.expires - left.expires;
            });
            for (const record of accountRecords.slice(0, MAX_ACCOUNT_READ_LIMIT)) {
              results.push({ key: record.key, expires: record.expires, data: record.data });
            }
          };

          // 2. 按需读取缺失的公开歌曲特征（scope = 0）
          for (const id of missingIds) {
            if (!id) continue;
            const req = store.get([0, id]);
            req.onsuccess = () => {
              const record = req.result as StoredCacheRecord | undefined;
              if (
                record &&
                record.expires > now &&
                record.data &&
                typeof record.data === 'object'
              ) {
                results.push({ key: record.key, expires: record.expires, data: record.data });
              }
            };
          }

          tx.oncomplete = () => resolve(results);
          tx.onerror = () => {
            closeDatabase(db);
            resolve(results);
          };
          tx.onabort = () => {
            closeDatabase(db);
            resolve(results);
          };
        } catch {
          closeDatabase(db);
          resolve([]);
        }
      });
    } catch {
      closeDatabase(db);
      return [];
    }
  },

  write(scope: number, entries: readonly ClassificationCacheEntry[]): Promise<void> {
    const task = writeQueue.then(() => writeEntriesNow(scope, entries));
    writeQueue = task.catch(() => {});
    return task;
  },
};

const writeEntriesNow = async (
  scope: number,
  entries: readonly ClassificationCacheEntry[],
): Promise<void> => {
  if (entries.length === 0) return;
  const db = await openDatabase();
  if (!db) return;
  const now = Date.now();
  const maxBytes = scope ? ACCOUNT_MAX_BYTES : PUBLIC_MAX_BYTES;
  const validEntries = entries.filter(
    (entry) =>
      entry.key &&
      entry.expires > now &&
      entry.data &&
      typeof entry.data === 'object' &&
      estimateJsonBytes(entry.data) <= maxBytes,
  );
  if (validEntries.length === 0) return;

  try {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const expiresIndex = store.index('expires');

        const writeAndPrune = () => {
          // 过期记录清理完毕后再写入新记录
          for (const entry of validEntries) {
            const record: StoredCacheRecord = {
              scope,
              key: entry.key,
              expires: entry.expires,
              data: entry.data,
            };
            store.put(record);
          }

          // 若超过 24000 条上限，按 expires 升序淘汰最旧记录
          const countReq = store.count();
          countReq.onsuccess = () => {
            let overflow = countReq.result - MAX_TOTAL_ENTRIES;
            if (overflow <= 0) return;
            const pruneCursor = expiresIndex.openKeyCursor();
            pruneCursor.onsuccess = () => {
              const cursor = pruneCursor.result;
              if (!cursor || overflow <= 0) return;
              store.delete(cursor.primaryKey);
              overflow -= 1;
              cursor.continue();
            };
          };
        };

        // 游标的 delete/continue 在 onsuccess 中异步追加进事务队列；
        // 必须等过期游标遍历结束（cursor 为空）后再执行写入与 count，否则未删完的过期记录会被计入超限数。
        const expiredCursor = expiresIndex.openKeyCursor(IDBKeyRange.upperBound(now));
        expiredCursor.onsuccess = () => {
          const cursor = expiredCursor.result;
          if (!cursor) {
            writeAndPrune();
            return;
          }
          store.delete(cursor.primaryKey);
          cursor.continue();
        };

        tx.oncomplete = () => resolve();
        tx.onerror = () => {
          closeDatabase(db);
          resolve();
        };
        tx.onabort = () => {
          closeDatabase(db);
          resolve();
        };
      } catch {
        closeDatabase(db);
        resolve();
      }
    });
  } catch {
    closeDatabase(db);
  }
};

/**
 * 内存型缓存适配器（供单测验证读写、过期、体积上限与 24000 条淘汰语义）。
 */
export const createMemoryClassificationCache = (
  maxTotalEntries = MAX_TOTAL_ENTRIES,
): ClassificationCacheStorage & { size: () => number } => {
  const table = new Map<string, StoredCacheRecord>();
  const rowKey = (scope: number, key: string) => `${scope}\0${key}`;

  return {
    size: () => table.size,
    async read(account, missingIds) {
      const now = Date.now();
      const results: ClassificationCacheEntry[] = [];
      const accountRows: StoredCacheRecord[] = [];
      for (const record of table.values()) {
        if (record.scope === account && record.expires > now) {
          accountRows.push(record);
        }
      }
      accountRows.sort((left, right) => {
        const leftDef = left.key === 'definitions' ? 1 : 0;
        const rightDef = right.key === 'definitions' ? 1 : 0;
        if (leftDef !== rightDef) return rightDef - leftDef;
        return right.expires - left.expires;
      });
      for (const record of accountRows.slice(0, MAX_ACCOUNT_READ_LIMIT)) {
        results.push({ key: record.key, expires: record.expires, data: record.data });
      }
      for (const id of missingIds) {
        const record = table.get(rowKey(0, id));
        if (record && record.expires > now) {
          results.push({ key: record.key, expires: record.expires, data: record.data });
        }
      }
      return results;
    },
    async write(scope, entries) {
      const now = Date.now();
      const maxBytes = scope ? ACCOUNT_MAX_BYTES : PUBLIC_MAX_BYTES;
      for (const [k, record] of table.entries()) {
        if (record.expires <= now) table.delete(k);
      }
      for (const entry of entries) {
        if (!entry.key || entry.expires <= now) continue;
        if (estimateJsonBytes(entry.data) > maxBytes) continue;
        table.set(rowKey(scope, entry.key), {
          scope,
          key: entry.key,
          expires: entry.expires,
          data: structuredClone(entry.data),
        });
      }
      if (table.size > maxTotalEntries) {
        const sorted = Array.from(table.entries()).sort(
          ([, left], [, right]) => left.expires - right.expires,
        );
        const overflow = table.size - maxTotalEntries;
        for (let i = 0; i < overflow; i += 1) {
          table.delete(sorted[i][0]);
        }
      }
    },
  };
};
