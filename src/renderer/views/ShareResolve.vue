<script setup lang="ts">
defineOptions({ name: 'share-resolve-page' });

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getAlbumAudios, getAlbumDetail, getAlbumSongs } from '@/api/album';
import { parseAlbumAudiosResponse } from '@/utils/albumAudios';
import { getArtistDetail } from '@/api/artist';
import {
  getListenTogetherRoomDetail,
  getListenTogetherRoomState,
  ListenTogetherApiError,
} from '@/api/listenTogether';
import { getSongPrivilegeLite, searchLyric } from '@/api/music';
import { getPlaylistDetail } from '@/api/playlist';
import Button from '@/components/ui/Button.vue';
import { iconArrowLeft, iconHome, iconRefreshCw, iconShare, iconTriangleAlert } from '@/icons';
import { extractFirstObject, extractList } from '@/utils/extractors';
import { mapAlbumDetailMeta, mapArtistDetailMeta, mapPlaylistMeta } from '@/utils/mappers';
import { readPositiveId } from '@/utils/mappers/shared';
import { isSongHashId, readShareDetailQuery } from '@/utils/share';
import { mapListenTogetherRoom } from '@/utils/listenTogether';
import { logger } from '@/utils/logger';
import { getShareResourceLabel, type ShareResourceType } from '../../shared/share';
import { isRecord } from '../../shared/object';

type ResolveState = 'loading' | 'failed';
type FailureReason = 'invalid' | 'not-found' | 'load-failed';

const route = useRoute();
const router = useRouter();

const state = ref<ResolveState>('loading');
const reason = ref<FailureReason>('load-failed');
const resolving = ref(false);
const showLoadingSpinner = ref(false);
let resolveToken = 0;
let loadingSpinnerTimer: number | null = null;

const clearLoadingSpinnerTimer = () => {
  if (loadingSpinnerTimer === null) return;
  window.clearTimeout(loadingSpinnerTimer);
  loadingSpinnerTimer = null;
};

const scheduleLoadingSpinner = () => {
  clearLoadingSpinnerTimer();
  showLoadingSpinner.value = false;
  loadingSpinnerTimer = window.setTimeout(() => {
    loadingSpinnerTimer = null;
    showLoadingSpinner.value = true;
  }, 220);
};

const stopLoadingSpinner = () => {
  clearLoadingSpinnerTimer();
  showLoadingSpinner.value = false;
};

const readText = (value: unknown) => {
  if (Array.isArray(value)) return String(value[0] ?? '').trim();
  return String(value ?? '').trim();
};

const isShareResourceType = (value: string): value is ShareResourceType =>
  value === 'song' ||
  value === 'playlist' ||
  value === 'artist' ||
  value === 'album' ||
  value === 'listen-together';

const targetType = computed(() => {
  const value = readText(route.query.type);
  return isShareResourceType(value) ? value : null;
});
const targetId = computed(() => readText(route.query.id));
const targetTitle = computed(() => readText(route.query.title));
const detailQuery = computed(() => readShareDetailQuery(route.query));
const resourceLabel = computed(() =>
  targetType.value ? getShareResourceLabel(targetType.value) : '内容',
);

const hasFailedStatus = (payload: unknown) =>
  isRecord(payload) && 'status' in payload && Number(payload.status) !== 1;

const getFirstPayloadRecord = (payload: unknown) => {
  if (!isRecord(payload) || hasFailedStatus(payload)) return null;
  const first = extractFirstObject(payload);
  return first && isRecord(first) ? first : null;
};

/** 专辑歌曲查询优先走新版聚合接口，不可用时回退旧歌曲接口。 */
const readAlbumSongs = async (albumId: string) => {
  try {
    const parsed = parseAlbumAudiosResponse(await getAlbumAudios(albumId, 1, 50));
    if (parsed) return parsed.songs;
  } catch (error) {
    logger.debug('ShareResolve', 'New album audios lookup failed, falling back:', error);
  }
  return extractList(await getAlbumSongs(albumId, 1, 50));
};

/** 专辑详情查询优先走新版聚合接口，不可用时回退旧详情接口。 */
const readAlbumRaw = async (id: string) => {
  try {
    const parsed = parseAlbumAudiosResponse(await getAlbumAudios(id, 1, 1));
    if (parsed) {
      const meta = mapAlbumDetailMeta(parsed.albumRaw);
      if (meta.name || meta.id) return parsed.albumRaw;
    }
  } catch (error) {
    logger.debug('ShareResolve', 'New album detail lookup failed, falling back:', error);
  }
  return getFirstPayloadRecord(await getAlbumDetail(id));
};

const readRecord = (record: Record<string, unknown>, key: string) =>
  isRecord(record[key]) ? (record[key] as Record<string, unknown>) : {};

const readArray = (...values: unknown[]) => {
  for (const value of values) {
    if (Array.isArray(value)) return value;
  }
  return [];
};

const readFirstText = (...values: unknown[]) => {
  for (const value of values) {
    const text = readText(value);
    if (text) return text;
  }
  return '';
};

const normalizeCover = (value: string) => {
  if (!value) return '';
  const resolved = value.replaceAll('{size}', '400');
  return resolved.startsWith('//') ? `https:${resolved}` : resolved;
};

const readArtistsFromPrivilege = (record: Record<string, unknown>) => {
  const audioInfo = readRecord(record, 'audio_info');
  const authors = readArray(record.authors, record.singerinfo, audioInfo.singerinfo);
  const artists = authors
    .map((item) => {
      if (!isRecord(item)) return null;
      const base = readRecord(item, 'base');
      const source = Object.keys(base).length > 0 ? base : item;
      const name = readFirstText(
        source.name,
        source.author_name,
        source.AuthorName,
        source.singername,
        source.singer,
      );
      if (!name) return null;
      const id = readFirstText(
        source.id,
        source.author_id,
        source.AuthorId,
        source.singerid,
        source.singer_id,
      );
      return { name, id };
    })
    .filter((item): item is { name: string; id: string } => Boolean(item));

  if (artists.length > 0) return artists;

  const name = readFirstText(
    record.author_name,
    record.AuthorName,
    record.singername,
    record.singer,
    audioInfo.author_name,
    audioInfo.AuthorName,
    audioInfo.singername,
  );
  if (!name) return [];
  const id = readFirstText(
    record.author_id,
    record.AuthorId,
    record.singerid,
    record.singer_id,
    audioInfo.author_id,
    audioInfo.AuthorId,
    audioInfo.singerid,
    audioInfo.singer_id,
  );
  return [{ name, id }];
};

const getSongPrivilegeRecord = (payload: unknown) => {
  if (!isRecord(payload) || hasFailedStatus(payload)) return null;
  const list = Array.isArray(payload.data) ? payload.data : [];
  const first = list[0];
  return first && isRecord(first) ? first : null;
};

const buildSongDetailQuery = (hash: string, record: Record<string, unknown>) => {
  const base = readRecord(record, 'base');
  const audioInfo = readRecord(record, 'audio_info');
  const albumInfo = readRecord(record, 'album_info');
  const transParam = readRecord(record, 'trans_param');
  const artists = readArtistsFromPrivilege(record);
  const firstArtist = artists[0];
  const query = detailQuery.value;

  const mixSongId = readPositiveId(
    query.mixSongId,
    query.albumAudioId,
    base.mixsongid,
    base.album_audio_id,
    record.mixsongid,
    record.album_audio_id,
    base.audio_id,
    record.audio_id,
  );
  const title = readFirstText(
    query.title,
    targetTitle.value,
    base.audio_name,
    record.audio_name,
    record.songname,
    record.name,
    record.filename,
  );
  const processedTitle = title.includes(' - ') ? title.split(' - ').slice(1).join(' - ') : title;
  const album = readFirstText(
    query.album,
    albumInfo.album_name,
    albumInfo.albumname,
    record.album_name,
    record.albumname,
  );
  const albumId = readPositiveId(
    query.albumId,
    base.album_id,
    base.albumid,
    albumInfo.album_id,
    albumInfo.albumid,
    record.album_id,
    record.albumid,
  );
  const albumAudioId = readPositiveId(
    query.albumAudioId,
    base.album_audio_id,
    record.album_audio_id,
    base.mixsongid,
    record.mixsongid,
  );
  const cover = normalizeCover(
    readFirstText(
      query.cover,
      record.pic,
      record.img,
      audioInfo.img,
      albumInfo.sizable_cover,
      albumInfo.cover,
      transParam.union_cover,
    ),
  );

  return {
    ...query,
    mainTab: 'detail',
    type: 'music',
    hash,
    ...(processedTitle ? { title: processedTitle } : {}),
    ...(artists.length > 0 ? { artist: artists.map((item) => item.name).join(', ') } : {}),
    artistId: readPositiveId(query.artistId, firstArtist?.id),
    ...(album ? { album } : {}),
    albumId,
    ...(albumAudioId ? { albumAudioId } : {}),
    ...(cover ? { cover } : {}),
    ...(mixSongId ? { mixSongId } : {}),
  };
};

const normalizeSongTitle = (value: string) =>
  value.toLowerCase().replace(/[\s\-—–_·・,，.。!！?？'"“”‘’()（）[\]【】《》<>]/g, '');

type LyricCandidate = {
  song: string;
  singer: string;
  duration: number;
};

const readLyricCandidate = (payload: unknown): LyricCandidate | null => {
  if (!isRecord(payload)) return null;
  const data = isRecord(payload.data) ? payload.data : null;
  // 与 lyric store 的候选解析保持一致：空 candidates 要让位给 info 等后备数组。
  const list = [data?.candidates, payload.candidates, data?.info, payload.info].find(
    (value) => Array.isArray(value) && value.length > 0,
  ) as unknown[] | undefined;
  for (const item of list ?? []) {
    if (!isRecord(item)) continue;
    const song = readFirstText(item.song, item.songname);
    if (!song) continue;
    return {
      song,
      singer: readFirstText(item.singer, item.singername),
      duration: Number(item.duration) || 0,
    };
  }
  return null;
};

/**
 * 上游已移除的资源在 mediastore 里没有歌名和 album_audio_id，分享页因此无法打开。
 * 用按 hash 的歌词候选补出歌名/歌手，再按歌名从专辑曲目映射回保留的 album_audio_id，
 * 播放端就能用 tracker 重发现现存文件。
 */
const enrichRemovedSongRecord = async (
  hash: string,
  albumId: string,
  record: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const base = readRecord(record, 'base');
  const existingTitle = readFirstText(
    record.name,
    record.songname,
    record.audio_name,
    base.audio_name,
    base.songname,
  );
  const existingAlbumAudioId = readPositiveId(
    record.album_audio_id,
    record.mixsongid,
    base.album_audio_id,
    base.mixsongid,
  );
  // 身份完整时不做额外请求；只缺 album_audio_id 时仍尝试按专辑映射。
  if (existingTitle && existingAlbumAudioId) return record;

  let title = existingTitle;
  let singer = readFirstText(
    record.singername,
    record.author_name,
    base.author_name,
    base.singername,
  );
  let candidate: LyricCandidate | null = null;
  if (!title) {
    try {
      candidate = readLyricCandidate(await searchLyric({ hash, man: 'yes' }));
    } catch (error) {
      logger.debug('ShareResolve', 'Removed song lyric lookup failed:', error);
    }
    if (!candidate) return record;
    title = candidate.song;
    singer = singer || candidate.singer;
  }

  const enriched: Record<string, unknown> = {
    ...record,
    name: title,
    base: {
      ...base,
      audio_name: title,
      ...(singer ? { author_name: singer } : {}),
    },
    ...(singer ? { singername: singer, author_name: singer } : {}),
  };
  if (!albumId || existingAlbumAudioId) return enriched;

  try {
    const songs = await readAlbumSongs(albumId);
    const targetTitle = normalizeSongTitle(title);
    let matched: Record<string, unknown> | null = null;
    let matchedDurationDelta = Number.POSITIVE_INFINITY;
    for (const item of songs) {
      if (!isRecord(item)) continue;
      const itemBase = readRecord(item, 'base');
      const itemTitle = normalizeSongTitle(
        readFirstText(itemBase.audio_name, itemBase.songname, item.audio_name),
      );
      if (!itemTitle || itemTitle !== targetTitle) continue;
      // 同名曲目用时长挑最接近的一条（预告版/现场版常与正式版同名）。
      const duration =
        Number(readFirstText(readRecord(item, 'audio_info').duration, itemBase.duration)) || 0;
      const delta =
        candidate && candidate.duration > 0 && duration > 0
          ? Math.abs(duration - candidate.duration)
          : 0;
      if (!matched || delta < matchedDurationDelta) {
        matched = item;
        matchedDurationDelta = delta;
      }
    }
    if (matched) {
      const matchedBase = readRecord(matched, 'base');
      const albumAudioId = readPositiveId(
        matchedBase.album_audio_id,
        matchedBase.mixsongid,
        matched.album_audio_id,
      );
      const matchedAlbumId = readPositiveId(matchedBase.album_id, matched.album_id);
      if (albumAudioId) {
        enriched.base = {
          ...readRecord(enriched, 'base'),
          album_audio_id: albumAudioId,
          ...(matchedAlbumId ? { album_id: matchedAlbumId } : {}),
        };
        enriched.album_audio_id = albumAudioId;
      }
      const matchedAlbumInfo = readRecord(matched, 'album_info');
      if (Object.keys(matchedAlbumInfo).length > 0) enriched.album_info = matchedAlbumInfo;
      if (Array.isArray(matched.authors)) enriched.authors = matched.authors;
    }
  } catch (error) {
    logger.debug('ShareResolve', 'Removed song album mapping failed:', error);
  }
  return enriched;
};

const resolveSong = async (id: string) => {
  if (!isSongHashId(id)) return false;
  const record = getSongPrivilegeRecord(await getSongPrivilegeLite(id, detailQuery.value.albumId));
  if (!record) return false;
  let query = buildSongDetailQuery(id, record);
  if (!query.albumAudioId || !query.title) {
    const base = readRecord(record, 'base');
    const albumId = readPositiveId(
      detailQuery.value.albumId,
      record.album_id,
      record.albumid,
      base.album_id,
      base.albumid,
    );
    const enriched = await enrichRemovedSongRecord(id, albumId, record);
    if (enriched !== record) query = buildSongDetailQuery(id, enriched);
  }
  const removedResource = Number(record._errno) === 6;
  if (!query.mixSongId || !query.title || (removedResource && !query.albumAudioId)) return false;
  router.replace({
    name: 'song-detail',
    params: { id },
    query,
  });
  return true;
};

const resolvePlaylist = async (id: string) => {
  const raw = getFirstPayloadRecord(await getPlaylistDetail(id));
  if (!raw) return false;
  const meta = mapPlaylistMeta(raw);
  if (!meta.name && !meta.id && !meta.globalCollectionId && !meta.listCreateGid) return false;
  router.replace({ name: 'playlist-detail', params: { id }, query: detailQuery.value });
  return true;
};

const resolveArtist = async (id: string) => {
  const raw = getFirstPayloadRecord(await getArtistDetail(id));
  if (!raw) return false;
  const meta = mapArtistDetailMeta(raw);
  if (!meta.name && !meta.id) return false;
  router.replace({ name: 'artist-detail', params: { id }, query: detailQuery.value });
  return true;
};

const resolveAlbum = async (id: string) => {
  const raw = await readAlbumRaw(id);
  if (!raw) return false;
  const meta = mapAlbumDetailMeta(raw);
  if (!meta.name && !meta.id) return false;
  router.replace({ name: 'album-detail', params: { id }, query: detailQuery.value });
  return true;
};

const readRoomState = (payload: unknown, depth = 0): number | undefined => {
  if (depth > 6 || !isRecord(payload)) return undefined;
  if ('room_state' in payload) {
    const state = Number(payload.room_state);
    return Number.isFinite(state) ? state : undefined;
  }
  for (const value of Object.values(payload)) {
    const nested = readRoomState(value, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
};

const resolveListenTogether = async (id: string) => {
  const query = detailQuery.value;
  if (query.roomType && query.roomType !== '0') return false;
  const roomType = 0;
  const [statePayload, detailPayload] = await Promise.all([
    getListenTogetherRoomState(id, roomType),
    getListenTogetherRoomDetail(id, roomType),
  ]);
  if (readRoomState(statePayload) !== 1) return false;

  const room = mapListenTogetherRoom(
    (detailPayload as { data?: unknown })?.data ?? detailPayload,
    null,
    roomType,
  );
  if (!room.id || room.closed) return false;
  router.replace({
    name: 'listen-together',
    query: {
      roomId: room.id,
      roomType: String(roomType),
      roomName: room.name || query.roomName || targetTitle.value || '一起听房间',
    },
  });
  return true;
};

const isMissingListenTogetherRoom = (error: unknown) =>
  error instanceof ListenTogetherApiError &&
  (error.code === 55006 ||
    error.code === 20005 ||
    (error.code === 20002 && /(?:群组|房间)(?:不存在|已解散)/.test(error.message)));

const fail = (nextReason: FailureReason) => {
  stopLoadingSpinner();
  reason.value = nextReason;
  state.value = 'failed';
};

const resolveShare = async () => {
  const type = targetType.value;
  const id = targetId.value;
  const forcedReason = readText(route.query.reason);
  const token = ++resolveToken;

  if (forcedReason === 'invalid') {
    fail('invalid');
    return;
  }
  if (!type || !id) {
    fail('invalid');
    return;
  }

  state.value = 'loading';
  resolving.value = true;
  scheduleLoadingSpinner();
  try {
    const ok =
      type === 'song'
        ? await resolveSong(id)
        : type === 'playlist'
          ? await resolvePlaylist(id)
          : type === 'artist'
            ? await resolveArtist(id)
            : type === 'album'
              ? await resolveAlbum(id)
              : await resolveListenTogether(id);
    if (token !== resolveToken) return;
    if (!ok) fail('not-found');
  } catch (error) {
    if (token !== resolveToken) return;
    if (type === 'listen-together' && isMissingListenTogetherRoom(error)) {
      fail('not-found');
      return;
    }
    logger.warn('ShareResolve', 'Failed to resolve share target', { type, id, error });
    fail('load-failed');
  } finally {
    if (token === resolveToken) {
      resolving.value = false;
      stopLoadingSpinner();
    }
  }
};

const titleText = computed(() => {
  if (targetTitle.value) return `分享的${resourceLabel.value}「${targetTitle.value}」打不开`;
  return `分享的${resourceLabel.value}打不开`;
});

const reasonText = computed(() => {
  if (reason.value === 'invalid') return '这个分享链接格式不正确，无法识别目标内容。';
  if (reason.value === 'not-found') {
    return `分享的${resourceLabel.value}可能已被删除、权限不可见，或当前数据源没有返回。`;
  }
  return `暂时没能获取到分享的${resourceLabel.value}，可能是网络或数据源异常。`;
});

const handleRetry = () => {
  void resolveShare();
};

const handleGoHome = () => {
  router.replace('/main');
};

const handleGoBack = () => {
  if (window.history.length > 1) {
    router.back();
    return;
  }
  handleGoHome();
};

onMounted(() => {
  void resolveShare();
});

onBeforeUnmount(() => {
  stopLoadingSpinner();
});

watch(
  () => route.fullPath,
  () => {
    if (route.name === 'share-resolve') void resolveShare();
  },
);
</script>

<template>
  <div class="share-resolve-page">
    <section class="share-resolve-shell">
      <div class="share-resolve-kicker">
        <Icon :icon="iconShare" width="15" height="15" />
        分享链接
      </div>

      <template v-if="state === 'loading'">
        <div class="share-resolve-loading">
          <div v-if="showLoadingSpinner" class="share-resolve-spinner"></div>
          <div v-else class="share-resolve-spinner-placeholder"></div>
          <div>
            <h1>正在打开分享的{{ resourceLabel }}</h1>
            <p>正在确认分享内容是否可用。</p>
          </div>
        </div>
      </template>

      <template v-else>
        <div class="share-resolve-main">
          <div class="share-resolve-icon">
            <Icon :icon="iconTriangleAlert" width="30" height="30" />
          </div>

          <div class="share-resolve-copy">
            <h1>{{ titleText }}</h1>
            <p>{{ reasonText }}</p>
          </div>
        </div>

        <div class="share-resolve-meta">
          <div class="share-resolve-meta-item">
            <span>类型</span>
            <strong>{{ resourceLabel }}</strong>
          </div>
          <div v-if="targetId" class="share-resolve-meta-item">
            <span>ID</span>
            <strong>{{ targetId }}</strong>
          </div>
        </div>

        <div class="share-resolve-actions">
          <Button
            variant="primary"
            size="default"
            class="share-resolve-action"
            :disabled="resolving"
            @click="handleRetry"
          >
            <Icon :icon="iconRefreshCw" width="15" height="15" />
            重新打开
          </Button>
          <Button
            variant="secondary"
            size="default"
            class="share-resolve-action"
            @click="handleGoHome"
          >
            <Icon :icon="iconHome" width="15" height="15" />
            回到首页
          </Button>
          <Button
            variant="secondary"
            size="default"
            class="share-resolve-action"
            @click="handleGoBack"
          >
            <Icon :icon="iconArrowLeft" width="15" height="15" />
            返回上页
          </Button>
        </div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.share-resolve-page {
  min-height: calc(100vh - 140px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 24px 72px;
  background: transparent;
}

.share-resolve-shell {
  width: min(680px, 100%);
  padding: 28px;
  border: 1px solid var(--content-panel-border);
  border-radius: var(--radius-card);
  background: var(--content-panel-bg);
  box-shadow: var(--shadow-card);
}

.share-resolve-kicker {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-control);
  color: var(--color-primary-text);
  background: color-mix(in srgb, var(--color-primary) 10%, transparent);
  font-size: 12px;
  font-weight: 700;
}

.share-resolve-loading,
.share-resolve-main {
  display: flex;
  gap: 20px;
  align-items: flex-start;
  margin-top: 20px;
}

.share-resolve-spinner {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 3px solid color-mix(in srgb, var(--color-primary) 18%, transparent);
  border-top-color: var(--color-primary);
  animation: share-resolve-spin 0.85s linear infinite;
  margin: 4px 10px 0 10px;
}

.share-resolve-spinner-placeholder {
  flex: 0 0 auto;
  width: 44px;
  height: 32px;
}

.share-resolve-icon {
  flex: 0 0 auto;
  width: 64px;
  height: 64px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-card);
  color: var(--state-warning);
  background: color-mix(in srgb, var(--state-warning) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--state-warning) 24%, transparent);
}

.share-resolve-copy,
.share-resolve-loading > div {
  min-width: 0;
  flex: 1;
}

.share-resolve-copy h1,
.share-resolve-loading h1 {
  margin: 0;
  color: var(--color-text-main);
  font-size: 26px;
  line-height: 1.2;
  font-weight: 800;
}

.share-resolve-copy p,
.share-resolve-loading p {
  margin: 10px 0 0;
  color: var(--color-text-secondary);
  font-size: 14px;
  line-height: 1.7;
}

.share-resolve-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-top: 24px;
}

.share-resolve-meta-item {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px;
  border-radius: var(--radius-item);
  background: var(--control-muted-bg);
}

.share-resolve-meta-item span {
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 700;
}

.share-resolve-meta-item strong {
  min-width: 0;
  color: var(--color-text-main);
  font-size: 13px;
  font-weight: 700;
  overflow-wrap: anywhere;
}

.share-resolve-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 24px;
}

.share-resolve-action {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

@keyframes share-resolve-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 640px) {
  .share-resolve-page {
    align-items: flex-start;
    padding: 24px 16px 56px;
  }

  .share-resolve-shell {
    padding: 22px;
    border-radius: var(--radius-card);
  }

  .share-resolve-loading,
  .share-resolve-main {
    flex-direction: column;
  }

  .share-resolve-copy h1,
  .share-resolve-loading h1 {
    font-size: 22px;
  }

  .share-resolve-meta {
    grid-template-columns: 1fr;
  }

  .share-resolve-actions {
    flex-direction: column;
  }

  .share-resolve-action {
    width: 100%;
    justify-content: center;
  }
}
</style>
