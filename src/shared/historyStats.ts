/**
 * 听歌统计快照计算。
 *
 * 逐行移植自 EchoMusicNext `HistoryService.cpp` 的 `buildStats()`（117-302 行），
 * 统计口径完全对齐：每首歌只按「最后播放」的日期/时刻计入足迹，
 * 绝不伪造事件时间线。
 *
 * 「已记录时长」优先取本地独立聚合的终身累计（不受历史裁剪/删除影响）；
 * 未提供聚合值时回退为逐条累加条目内的实听毫秒（兼容旧 IPC）。
 * 历史老数据无时长从 0 起算。
 */

/** 计算所需的播放历史条目结构（与 renderer 的 LocalHistoryEntry 结构兼容） */
export interface HistoryStatsEntrySong {
  id?: number | string;
  song_id?: number | string;
  fileId?: number | string;
  mixSongId?: number | string;
  name?: string;
  artist?: string;
  artists?: Array<{ name?: string }>;
  singers?: Array<{ name?: string }>;
  albumName?: string;
  album?: string;
  coverUrl?: string;
  cover?: string;
}

export interface HistoryStatsEntry {
  song: HistoryStatsEntrySong;
  /** 最后播放时间戳（ms） */
  lastPlayedAt: number;
  /** 本地累计播放次数 */
  playCount: number;
  /** 本地累计实听时长（ms，老数据缺省按 0） */
  listenedMs?: number;
  /** 去重键 */
  historyKey: string;
}

export interface HistoryStatCard {
  label: string;
  value: string;
  unit: string;
  caption: string;
}

export interface HistoryCalendarDay {
  /** 日号（月内第几天） */
  day: number;
  /** yyyy-MM-dd */
  date: string;
  count: number;
  /** count / 35 天窗口内最大值 */
  ratio: number;
  today: boolean;
  future: boolean;
}

export interface HistoryHourFootprint {
  hour: number;
  count: number;
  /** count / 24 小时内最大值 */
  ratio: number;
}

export interface HistoryTopArtist {
  name: string;
  songs: number;
  plays: number;
  ratio: number;
}

export interface HistoryTopAlbum {
  name: string;
  cover: string;
  plays: number;
  songs: number;
}

export interface HistoryTopSong {
  key: string;
  id: string;
  title: string;
  artist: string;
  cover: string;
  plays: number;
  lastPlayedLabel: string;
}

export interface HistoryStats {
  totalSongs: number;
  totalPlays: number;
  totalPlaysLabel: string;
  listenedMs: number;
  statCards: HistoryStatCard[];
  topArtists: HistoryTopArtist[];
  topAlbum: HistoryTopAlbum;
  topSongs: HistoryTopSong[];
  calendarDays: HistoryCalendarDay[];
  calendarSongs: number;
  calendarLabel: string;
  hourlyFootprint: HistoryHourFootprint[];
  peakHourLabel: string;
  replayPercent: number;
  datedSongs: number;
  dateRangeLabel: string;
  latestPlayedLabel: string;
}

const UNKNOWN_ARTIST = '未知歌手';
const UNKNOWN_ALBUM = '未知专辑';
const UNKNOWN_SONG = '未知歌曲';
const CALENDAR_DAY_COUNT = 35;

const compact = (value: number) => new Intl.NumberFormat('zh-CN').format(value);

/** 结算收听时长的展示文案；分钟 <60、小时 <100、天封顶，>10 时取整 */
const listenDuration = (seconds: number) => {
  if (seconds <= 0) return '0 分钟';
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = seconds / 3600;
  if (hours < 100) return `${hours >= 10 ? hours.toFixed(0) : hours.toFixed(1)} 小时`;
  const days = hours / 24;
  return `${days >= 10 ? days.toFixed(0) : days.toFixed(1)} 天`;
};

/** 「M月D日 HH:mm」；时间戳无效时显示「未知」 */
const playDate = (timestamp: number | undefined) => {
  if (!timestamp) return '未知';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '未知';
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(
    date.getMinutes(),
  ).padStart(2, '0')}`;
};

const formatDateKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const formatShortDate = (date: Date) =>
  `${String(date.getMonth() + 1).padStart(2, '0')}.${String(date.getDate()).padStart(2, '0')}`;

/** yyyy.MM.dd */
const formatRangeDate = (timestamp: number) => {
  const date = new Date(timestamp);
  return `${date.getFullYear()}.${String(date.getMonth() + 1).padStart(2, '0')}.${String(date.getDate()).padStart(2, '0')}`;
};

/** 歌手名解析：结构化字段优先，否则按分隔符切分原始串（对齐 Next artistNames） */
const artistNames = (song: HistoryStatsEntrySong): string[] => {
  const names: string[] = [];
  // 本项目 mapper 会在同一歌曲对象上把 artists/singers 设为同一数组，
  // 拼接后必须按名去重，否则每位歌手的 plays/songs 被双倍计入
  const seen = new Set<string>();
  for (const ref of [...(song.artists ?? []), ...(song.singers ?? [])]) {
    const name = ref.name?.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  if (names.length > 0) return names;
  const text = song.artist ?? '';
  const parts = text
    .split(/\s*(?:,|，|、|\/|&| feat\.?| ft\.?)\s*/i)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (parts.length > 0) return parts;
  names.push(UNKNOWN_ARTIST);
  return names;
};

/**
 * 规范化正的十进制整数文本（无前导零）；非法、负数或 0 返回 ''。
 * 字符串纯文本处理（不经 Number 转换），保证超出 JS 安全整数范围的 uint64 版本号不丢精度；
 * 数字仅接受有限正整数且 String 结果必须是纯十进制（拒绝 1e21 等科学计数法）。
 */
export const positiveDecimalText = (value: unknown): string => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return '';
    const text = String(value);
    if (!/^\d+$/.test(text)) return '';
    return text.replace(/^0+/, '');
  }
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!/^\d+$/.test(text)) return '';
  return text.replace(/^0+/, '');
};

const asIdentityRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** 本地文件路径（`local_path` 优先，其次 `localPath`）：仅接受非空字符串并返回去空白后的文本 */
const localPathText = (song: unknown): string => {
  const obj = asIdentityRecord(song);
  for (const key of ['local_path', 'localPath'] as const) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
};

/** 私有插件源标记（`pluginSource` 或持久化的 `metadata.plugin_source`）非空即视为私有源 */
const pluginSourceText = (song: unknown): string => {
  const obj = asIdentityRecord(song);
  const metadata = asIdentityRecord(obj.metadata);
  for (const value of [obj.pluginSource, metadata.plugin_source]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
};

/**
 * 对齐 Next `SongIdentity.h` 的 `songVersionId`（返回无前导零十进制字符串，空串等价 quint64(0)）：
 * 1. 显式版本字段 `song_id`（字符串保持 uint64 全精度）；
 * 2. `metadata.cloud_source.song_id`；
 * 3. EchoMusic 曲库版本字段 `mixSongId`（对应 Next PlaybackTrack.songId）；
 * 4. 纯十进制数字 `id`。
 *
 * 刻意不读取 `song.songId`：EchoMusic 部分上游 mapper 会把 audio_id/songid 写进 `songId`，
 * 直接当作 MixSongID 会污染分组并误发云端墓碑。插件需在入参曲目顶层显式提供 `song_id`
 * （最高优先级，支持超 2^53 的十进制字符串）或 `mixSongId`；插件入队盖章不再把 `song.songId` 转写为 `song_id`。
 */
export const songVersionId = (song: unknown): string => {
  const obj = asIdentityRecord(song);
  const explicit = positiveDecimalText(obj.song_id);
  if (explicit) return explicit;
  const cloudSource = asIdentityRecord(asIdentityRecord(obj.metadata).cloud_source);
  const cloudId = positiveDecimalText(cloudSource.song_id);
  if (cloudId) return cloudId;
  const mixId = positiveDecimalText(obj.mixSongId);
  if (mixId) return mixId;
  return positiveDecimalText(obj.id);
};

/**
 * 对齐 Next `SongMetadataService::completionId`（内部 `catalogId`）：
 * 本地文件与私有插件源（`pluginSource` 或 `metadata.plugin_source` 非空）不对应公开曲库条目，
 * 返回空串——私有编号或数字巧合不得参与云端归组，也不得作为云端历史删除的 mxid 提交。
 */
export const catalogCompletionId = (song: unknown): string => {
  if (pluginSourceText(song)) return '';
  if (localPathText(song)) return '';
  return songVersionId(song);
};

/**
 * 歌曲唯一查找 ID（历史 store / 统计 / 移除选择共用）：
 * 显式版本 song_id 优先，其次非零 mixSongId、非零 fileId、非空 id，兜底 '0'。
 * 字符串 '0' 视为未设置（旧实现把真值字符串 '0' 直接拼进 key，导致所有 mixSongId='0' 曲目互相顶掉）。
 */
export const resolveSongId = (song: HistoryStatsEntrySong) => {
  const explicit = positiveDecimalText(song.song_id);
  if (explicit) return explicit;
  if (song.mixSongId !== undefined && song.mixSongId !== null) {
    const text = String(song.mixSongId).trim();
    if (text && text !== '0') return String(song.mixSongId);
  }
  if (song.fileId !== undefined && song.fileId !== null) {
    const text = String(song.fileId).trim();
    if (text && text !== '0') return String(song.fileId);
  }
  if (song.id !== undefined && song.id !== null && String(song.id).trim() !== '') {
    return String(song.id);
  }
  return '0';
};

/**
 * 合并/内存去重分组键（对齐 Next HistoryRecentSource::groupKey）：
 * 优先 `catalog:<公开曲库 MixSongID>`（显式版本号，排除私有插件源与本地文件），
 * 不同版本绝不因 hash 相同而合并；无目录版本号时依次按 `audio:<hash>`、`file:<path>`、`identity:<id>` 兜底。
 * `fallbackId` 仅在曲目没有任何可用身份字段时兜底，调用方不传时保持空串（不隐式回退 resolveSongId）。
 */
export const historyGroupKey = (
  song: unknown,
  fallbackId = '',
  catalogOverride?: string,
): string => {
  const obj = asIdentityRecord(song);
  const catalog =
    catalogOverride !== undefined ? String(catalogOverride ?? '') : catalogCompletionId(obj);
  if (catalog) return `catalog:${catalog}`;
  const hashValue = obj.hash;
  const hash =
    typeof hashValue === 'string' || (typeof hashValue === 'number' && Number.isFinite(hashValue))
      ? String(hashValue).trim().toLowerCase()
      : '';
  if (hash) return `audio:${hash}`;
  const path = localPathText(obj);
  if (path) return `file:${path}`;
  const idValue = obj.id;
  const idText =
    typeof idValue === 'string' || (typeof idValue === 'number' && Number.isFinite(idValue))
      ? String(idValue).trim()
      : '';
  return `identity:${idText || fallbackId}`;
};

const startOfDay = (timestamp: number) => {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 从播放历史条目聚合出统计快照。
 * `listenedTotalMs` 为独立聚合的终身累计实听毫秒；缺省/非法时回退为条目求和。
 * 排序规则与 Next 一致：歌手/专辑按 plays→songs→名称（UTF-16 码点序），歌曲按 plays→最后播放时间。
 */
export const buildHistoryStats = (
  entries: HistoryStatsEntry[],
  listenedTotalMs: number | null = null,
): HistoryStats => {
  let totalPlays = 0;
  // 条目维度求和：仅在拿不到独立聚合值时作为回退口径
  let entryListenedMs = 0;
  let replayed = 0;
  let latestAt = 0;
  let oldestAt = 0;

  interface ArtistAgg {
    name: string;
    plays: number;
    songs: number;
  }
  interface AlbumAgg {
    name: string;
    cover: string;
    coverPlays: number;
    plays: number;
    songs: number;
  }
  interface SongAgg {
    key: string;
    id: string;
    title: string;
    artist: string;
    cover: string;
    plays: number;
    at: number;
  }

  const artists = new Map<string, ArtistAgg>();
  const albums = new Map<string, AlbumAgg>();
  const songs: SongAgg[] = [];
  const playedAts: number[] = [];

  for (const entry of entries) {
    const song = entry.song;
    const plays = Math.max(1, Number(entry.playCount) || 0);
    const listened = Number(entry.listenedMs);
    if (Number.isFinite(listened) && listened > 0) entryListenedMs += listened;
    const at = entry.lastPlayedAt > 0 ? entry.lastPlayedAt : 0;
    totalPlays += plays;
    if (plays > 1) replayed += 1;
    if (at > 0) {
      playedAts.push(at);
      if (latestAt === 0 || at > latestAt) latestAt = at;
      if (oldestAt === 0 || at < oldestAt) oldestAt = at;
    }
    for (const name of artistNames(song)) {
      const artist = artists.get(name) ?? { name, plays: 0, songs: 0 };
      artist.plays += plays;
      artist.songs += 1;
      artists.set(name, artist);
    }
    const albumName = (song.albumName || song.album || '').trim() || UNKNOWN_ALBUM;
    const album = albums.get(albumName) ?? {
      name: albumName,
      cover: '',
      coverPlays: -1,
      plays: 0,
      songs: 0,
    };
    album.plays += plays;
    album.songs += 1;
    const cover = song.coverUrl || song.cover || '';
    if (cover && plays > album.coverPlays) {
      album.cover = cover;
      album.coverPlays = plays;
    }
    albums.set(albumName, album);
    songs.push({
      key: entry.historyKey,
      id: resolveSongId(song),
      title: song.name || UNKNOWN_SONG,
      artist: song.artist || UNKNOWN_ARTIST,
      cover,
      plays,
      at,
    });
  }

  const totalSongs = entries.length;
  const replayPercent = totalSongs > 0 ? Math.round((replayed * 100.0) / totalSongs) : 0;
  // 终身累计优先；null/缺省/非法值回退条目求和
  const listenedMs =
    typeof listenedTotalMs === 'number' && Number.isFinite(listenedTotalMs) && listenedTotalMs >= 0
      ? listenedTotalMs
      : entryListenedMs;

  const statCards: HistoryStatCard[] = [
    {
      label: '听过的歌曲',
      value: compact(totalSongs),
      unit: '首',
      caption: '每首歌，都是一次相遇',
    },
    {
      label: '已记录时长',
      value: listenDuration(listenedMs / 1000),
      unit: '',
      caption: '本机实际播放累计',
    },
    {
      label: '常听歌手',
      value: compact(artists.size),
      unit: '位',
      caption: '不同的声音，同样的喜欢',
    },
    {
      label: '复听歌曲占比',
      value: String(replayPercent),
      unit: '%',
      caption: `${replayed} 首歌曲不止听过一次`,
    },
  ];

  const artistList = Array.from(artists.values()).sort(
    (a, b) =>
      b.plays - a.plays || b.songs - a.songs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const maxArtistPlays = artistList.length > 0 ? artistList[0].plays : 1;
  const topArtists: HistoryTopArtist[] = artistList.slice(0, 12).map((artist) => ({
    name: artist.name,
    songs: artist.songs,
    plays: artist.plays,
    ratio: artist.plays / maxArtistPlays,
  }));

  songs.sort((a, b) => b.plays - a.plays || b.at - a.at);
  const albumList = Array.from(albums.values()).sort(
    (a, b) =>
      b.plays - a.plays || b.songs - a.songs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const topAlbum: HistoryTopAlbum = albumList[0]
    ? {
        name: albumList[0].name,
        cover: albumList[0].cover,
        plays: albumList[0].plays,
        songs: albumList[0].songs,
      }
    : { name: '', cover: '', plays: 0, songs: 0 };

  const topSongs: HistoryTopSong[] = songs.slice(0, 6).map((song) => ({
    key: song.key,
    id: song.id,
    title: song.title,
    artist: song.artist,
    cover: song.cover,
    plays: song.plays,
    lastPlayedLabel: playDate(song.at),
  }));

  // 足迹视图：只呈现每首歌最后出现的日期/时刻（存储层语义），非事件时间线
  const dateCounts = new Map<number, number>();
  const hourCounts: number[] = new Array(24).fill(0);
  for (const at of playedAts) {
    const dayStart = startOfDay(at);
    dateCounts.set(dayStart, (dateCounts.get(dayStart) ?? 0) + 1);
    hourCounts[new Date(at).getHours()] += 1;
  }

  // 日历窗口：以本周日结尾、回溯 35 天（对齐 Next 的 Qt dayOfWeek 语义，周一=1 … 周日=7）
  const today = new Date();
  const todayStart = startOfDay(today.getTime());
  const todayQDay = today.getDay() === 0 ? 7 : today.getDay();
  const calendarEndStart = todayStart + (7 - todayQDay) * DAY_MS;
  const calendarStartStart = calendarEndStart - (CALENDAR_DAY_COUNT - 1) * DAY_MS;

  let calendarMax = 1;
  let calendarSongs = 0;
  for (let i = 0; i < CALENDAR_DAY_COUNT; i += 1) {
    const dayCount = dateCounts.get(calendarStartStart + i * DAY_MS) ?? 0;
    if (dayCount > calendarMax) calendarMax = dayCount;
  }
  const calendarDays: HistoryCalendarDay[] = [];
  for (let i = 0; i < CALENDAR_DAY_COUNT; i += 1) {
    const dayStart = calendarStartStart + i * DAY_MS;
    const date = new Date(dayStart);
    const count = dateCounts.get(dayStart) ?? 0;
    calendarSongs += count;
    calendarDays.push({
      day: date.getDate(),
      date: formatDateKey(date),
      count,
      ratio: count / calendarMax,
      today: dayStart === todayStart,
      future: dayStart > todayStart,
    });
  }

  let maxHour = 1;
  let peakHour = -1;
  for (let i = 0; i < 24; i += 1) {
    if (hourCounts[i] > (peakHour < 0 ? 0 : hourCounts[peakHour])) peakHour = i;
    if (hourCounts[i] > maxHour) maxHour = hourCounts[i];
  }
  const hourlyFootprint: HistoryHourFootprint[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    count: hourCounts[hour],
    ratio: hourCounts[hour] / maxHour,
  }));

  const calendarStartDate = new Date(calendarStartStart);
  return {
    totalSongs,
    totalPlays,
    totalPlaysLabel: compact(totalPlays),
    listenedMs,
    statCards,
    topArtists,
    topAlbum,
    topSongs,
    calendarDays,
    calendarSongs,
    calendarLabel: `${formatShortDate(calendarStartDate)} — ${formatShortDate(today)}`,
    hourlyFootprint,
    peakHourLabel: peakHour < 0 ? '—' : `${String(peakHour).padStart(2, '0')}:00`,
    replayPercent,
    datedSongs: playedAts.length,
    dateRangeLabel:
      oldestAt > 0 ? `${formatRangeDate(oldestAt)} — ${formatRangeDate(latestAt)}` : '',
    latestPlayedLabel: playDate(latestAt),
  };
};
