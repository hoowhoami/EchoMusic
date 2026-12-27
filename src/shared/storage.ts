export type StorageSong = {
  id: string;
  songId?: string | number;
  /** 显式 MixSongID 版本号（十进制字符串或正整数），仅作曲库版本身份，不存放 AudioID */
  song_id?: string | number;
  title: string;
  name?: string;
  artist: string;
  language?: string;
  albumName?: string;
  artists?: Array<{ id?: string | number; name: string }>;
  singers?: Array<{ id?: string | number; name: string }>;
  album?: string;
  albumId?: string | number;
  duration: number;
  coverUrl: string;
  cover?: string;
  audioUrl: string;
  hash: string;
  mvHash?: string;
  albumAudioId?: string | number;
  mixSongId: string | number;
  fileId?: string | number;
  source?: string;
  lyric?: string;
  lyricSnippet?: string;
  privilege?: number;
  payType?: number;
  oldCpy?: number;
  relateGoods?: Array<{ hash?: string; quality?: string; level?: number }>;
  isOriginal?: boolean;
  recDesc?: string;
  similarDesc?: string;
  playCount?: number;
  lastPlayedAt?: number;
  historyKey?: string;
};

export type StoragePlaybackQueueType =
  | 'default'
  | 'daily-recommend'
  | 'home-discover'
  | 'style-recommend'
  | 'playlist'
  | 'ranking'
  | 'album'
  | 'artist'
  | 'search'
  | 'history'
  | 'cloud'
  | 'fm'
  | 'listen-together'
  | 'manual'
  | 'purchased'
  | 'free-listen'
  | 'recommendation';

export interface StoragePlaybackQueueMetaValueMap {
  [key: string]: string | number | boolean | null | undefined;
}

export interface StoragePlaybackQueueState {
  id: string;
  title: string;
  subtitle: string;
  coverUrl: string;
  type: StoragePlaybackQueueType;
  songs: StorageSong[];
  songCount?: number;
  filteredInvalidCount: number;
  queuedNextTrackIds: string[];
  currentTrackId: string | null;
  createdAt: number;
  updatedAt: number;
  dynamic: boolean;
  meta: StoragePlaybackQueueMetaValueMap;
  /**
   * 按账号记录的最后使用序号（账号键为字符串，匿名账号为 "0"）。
   * 队列内容共享，只有这份使用记录按账号隔离，用于“最近常听”的归属与排序。
   */
  usageByAccount?: Record<string, number>;
}

export interface StoragePlaybackSnapshot {
  queues: StoragePlaybackQueueState[];
  activeQueueId: string;
  lastNonFmQueueId: string;
}

export interface StorageSetQueueCurrentTrackPayload {
  queueId?: string | null;
  trackId?: string | number | null;
}

export interface StorageQueueIdPayload {
  queueId: string;
}

export interface StorageReplaceQueuePayload {
  queue: StoragePlaybackQueueState;
  activeQueueId: string;
  lastNonFmQueueId: string;
}

export interface StorageAppendQueueItemsPayload {
  queue: Omit<StoragePlaybackQueueState, 'songs'> & { songs?: StorageSong[] };
  songs: StorageSong[];
  activeQueueId: string;
  lastNonFmQueueId: string;
}

export interface StorageRemoveQueueItemPayload {
  queueId: string;
  songId: string | number;
  queuedNextTrackIds?: string[];
  currentTrackId?: string | null;
  updatedAt?: number;
}

export interface StorageReorderQueueItemsPayload {
  queueId: string;
  songs: StorageSong[];
  updatedAt?: number;
}

export interface StorageUpdateQueueMetaPayload {
  queue: Omit<StoragePlaybackQueueState, 'songs'> & { songs?: StorageSong[] };
  activeQueueId: string;
  lastNonFmQueueId: string;
}

export interface StorageHistoryEntry {
  song: StorageSong;
  lastPlayedAt: number;
  playCount: number;
  historyKey: string;
  /** 本地累计实听毫秒（老库/老 IPC 可能缺省，按 0 处理） */
  listenedMs?: number;
  /** 官方私 FM 播放入口来源位（s 字段）；老数据/未知来源为 0 */
  source?: number;
}

/**
 * 本地历史/累计的账号键：登录账号为 userid 字符串，匿名账号为 "0"。
 * 旧版未归属数据在存储层用空串标记，仅由 adopt 迁移触达。
 */
export type StorageAccountId = string;

export interface StorageHistoryGetEntriesPayload {
  accountId?: StorageAccountId;
  offset?: number;
  limit?: number;
}

export interface StorageHistoryRecordPlayPayload {
  accountId?: StorageAccountId;
  song: StorageSong;
  playedAt?: number;
  maxEntries?: number;
  /** 官方私 FM 播放入口来源位（s 字段）；缺省 0 表示未知来源 */
  source?: number;
}

export interface StorageHistoryAddListenTimePayload {
  accountId?: StorageAccountId;
  song: StorageSong;
  listenedMs: number;
}

export interface StorageHistoryAddListenTimeResult {
  ok: boolean;
  /** 受影响的条目数：0 表示该歌曲已不在历史中（不重建条目） */
  updated: number;
  /** 条目维度的权威总时长（ms）；updated 为 0 时为 0 */
  listenedMs?: number;
  /** 终身累计实听毫秒（独立于条目，不受裁剪/删除/清空影响） */
  totalListenedMs?: number;
}

export interface StorageHistoryListenTotalResult {
  ok: boolean;
  /** 终身累计实听毫秒 */
  listenedMs: number;
}

export interface StorageHistoryFindGroupKeysPayload {
  accountId?: StorageAccountId;
  /** 合并历史分组键（catalog:/audio:/file:/identity:），只回传这些分组的本地 historyKey */
  groups: string[];
}

export interface StorageHistoryGroupKeyItem {
  group: string;
  historyKey: string;
}

export interface StorageHistoryRemoveEntriesPayload {
  accountId?: StorageAccountId;
  historyKeys: string[];
}

export interface StorageHistoryAccountPayload {
  accountId: StorageAccountId;
}

export interface StorageResetResult {
  ok: true;
}

export type StorageWriteResult = StorageResetResult;
