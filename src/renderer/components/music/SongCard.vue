<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import Cover from '@/components/ui/Cover.vue';
import Tag from '@/components/ui/Tag.vue';
import { formatDuration } from '@/utils/format';
import type { Song, SongArtist } from '@/models/song';
import type { SetPlaybackQueueOptions } from '@/stores/playlist';
import { usePlaylistStore } from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import Button from '@/components/ui/Button.vue';
import HighlightedText from '@/components/ui/HighlightedText.vue';
import {
  iconMessageCircle,
  iconHeart,
  iconHeartFilled,
  iconPlay,
  iconPause,
  iconBrandYoutube,
} from '@/icons';
import { playSongInContext, queueAndPlaySong, replaceQueueAndPlay } from '@/utils/playback';
import { getSongDerivedState } from '@/utils/song';

interface Props {
  song: Song;
  class?: string;
  showAlbum?: boolean;
  showDuration?: boolean;
  showMore?: boolean;
  showCover?: boolean;
  showQuality?: boolean;
  active?: boolean;
  variant?: 'card' | 'list';
  parentPlaylistId?: string | number;
  enableRemoveFromPlaylist?: boolean;
  disableLinks?: boolean;
  queueContext?: Song[];
  queueOptions?: SetPlaybackQueueOptions;
  queueFilteredInvalidCount?: number;
  onDoubleTapPlay?: (song: Song) => void | Promise<void>;
  onCoverPlay?: (song: Song) => void | Promise<void>;
  onRemovedFromPlaylist?: (song: Song) => void;
  enableDefaultDoubleTapPlay?: boolean;
  showCoverPlayButton?: boolean;
  /** 是否展示搜索呈现（歌名括号后缀与副标题色块），仅搜索结果开启 */
  showAuxiliary?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  parentPlaylistId: '',
  enableRemoveFromPlaylist: false,
  showAlbum: true,
  showDuration: true,
  showMore: true,
  showCover: true,
  showQuality: true,
  active: false,
  variant: 'card',
  disableLinks: false,
  enableDefaultDoubleTapPlay: false,
  showCoverPlayButton: false,
  showAuxiliary: false,
  queueFilteredInvalidCount: 0,
});

const router = useRouter();
const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();

const baseClass = computed(() =>
  props.variant === 'list'
    ? 'song-card group flex items-center gap-3 p-0 rounded-none motion-control-feedback bg-transparent hover:bg-transparent cursor-default'
    : 'song-card song-card-surface group flex items-center gap-3 p-2 rounded-xl motion-control-feedback cursor-pointer',
);

const songPayload = computed(() => props.song);
const songId = computed(() => String(songPayload.value.id ?? ''));
const songTitle = computed(() => songPayload.value.name || '');
const songArtistText = computed(() => songPayload.value.artist || '');
const songArtists = computed(() => songPayload.value.artists ?? songPayload.value.singers ?? []);
const songAlbum = computed(() => songPayload.value.album ?? songPayload.value.albumName ?? '');
const songAlbumId = computed(() => songPayload.value.albumId);
const songCoverUrl = computed(() => songPayload.value.coverUrl ?? songPayload.value.cover ?? '');
const songDuration = computed(() => songPayload.value.duration ?? 0);
const songHash = computed(() => songPayload.value.hash ?? '');
const songMixSongId = computed(() => songPayload.value.mixSongId ?? songPayload.value.id ?? '');
const songMvHash = computed(() => songPayload.value.mvHash ?? '');
const songAlbumAudioId = computed(
  () =>
    resolveNumericId(songPayload.value.albumAudioId) ??
    resolveNumericId(songMixSongId.value) ??
    resolveNumericId(songId.value),
);
const songIsOriginal = computed(() => Boolean(songPayload.value.isOriginal));
const songAuxiliary = computed(() => {
  if (!props.showAuxiliary) return '';
  // 命中标记只在搜索结果里存在（查询上下文）；历史/队列即使残留旧数据也只显示纯文本
  const payload = songPayload.value;
  return (payload.highlights?.auxiliary ?? payload.auxiliary ?? '').trim();
});
// 与 Next 一致：搜索页把服务端返回的歌名主体（OriSongName）与后缀（版本等括号信息）
// 分开渲染；其他场景仍使用完整歌名，播放与详情等逻辑不受影响。
const songSearchTitle = computed(() =>
  props.showAuxiliary ? String(songPayload.value.searchTitle ?? '').trim() : '',
);
const songSearchSuffix = computed(() =>
  props.showAuxiliary ? String(songPayload.value.searchSuffix ?? '').trim() : '',
);
const songSearchSuffixMarkup = computed(() => {
  if (!songSearchSuffix.value) return '';
  return String(songPayload.value.highlights?.suffix ?? songSearchSuffix.value).trim();
});
const songDisplayTitle = computed(() => songSearchTitle.value || songTitle.value);

const derivedState = computed(() => getSongDerivedState(songPayload.value));
// const isVip = computed(() => derivedState.value.isVip);
// const isPaid = computed(() => derivedState.value.isPaid);
// const isNoCopyright = computed(() => derivedState.value.isNoCopyright);
// const isUnavailable = computed(() => derivedState.value.isUnavailable);
const isPlayable = computed(() => derivedState.value.isPlayable);
// const unavailableMessage = computed(() => derivedState.value.unavailableMessage);
const contentOpacity = computed(() => {
  if (props.variant === 'list') return 1;
  return isPlayable.value ? 1 : 0.45;
});

const qualityTag = computed(() => derivedState.value.qualityTag);

const privilegeTags = computed(() => derivedState.value.privilegeTags);

const isFavorite = computed(() => playlistStore.isFavoriteSong(songPayload.value));
const isCoverPlayPending = computed(
  () => playerStore.playbackIsLoading && playerStore.playbackTargetTrackId === songId.value,
);
const isCurrentCoverSong = computed(
  () => String(playerStore.currentTrackId ?? '') === songId.value,
);
const isCoverPlaying = computed(
  () => !isCoverPlayPending.value && isCurrentCoverSong.value && playerStore.isPlaying,
);
const coverPlayTitle = computed(() => {
  if (isCoverPlayPending.value) return '加载中';
  return isCoverPlaying.value ? '暂停' : '播放';
});

const artistList = computed(() => {
  if (songArtists.value && songArtists.value.length > 0) return songArtists.value;
  if (!songArtistText.value) return [] as SongArtist[];
  const names = songArtistText.value
    .split(/[,/，]/)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 1) {
    return [{ id: songArtists.value?.[0]?.id, name: names[0] }];
  }
  return names.map((name) => ({ name }));
});

const resolveNumericId = (value?: string | number) => {
  if (value === undefined || value === null) return null;
  const parsed = Number.parseInt(String(value), 10);
  if (Number.isNaN(parsed) || parsed <= 0) return null;
  return parsed;
};

const albumDetailId = computed(() => resolveNumericId(songAlbumId.value));
const hasAlbumDetail = computed(() => {
  if (!albumDetailId.value) return false;
  return Boolean(songAlbum.value.trim());
});

const isArtistClickable = (artist: SongArtist) => {
  if (props.disableLinks) return false;
  return resolveNumericId(artist.id) !== null;
};

const isAlbumClickable = computed(() => {
  if (props.disableLinks) return false;
  const albumId = albumDetailId.value;
  return Boolean(albumId && hasAlbumDetail.value);
});

const goToArtist = (artist: SongArtist) => {
  const artistId = resolveNumericId(artist.id);
  if (!artistId) return;
  router.push({
    name: 'artist-detail',
    params: { id: String(artistId) },
  });
};

const goToAlbum = () => {
  const albumId = albumDetailId.value;
  if (!albumId || !hasAlbumDetail.value) return;
  router.push({
    name: 'album-detail',
    params: { id: String(albumId) },
  });
};

const goToSongDetail = () => {
  const commentId =
    resolveNumericId(songMixSongId.value) ?? resolveNumericId(songId.value) ?? songId.value;
  router.push({
    name: 'song-detail',
    params: { id: String(commentId) },
    query: {
      mainTab: 'detail',
      type: 'music',
      title: songTitle.value,
      artist: songArtistText.value,
      artistId: songArtists.value?.[0]?.id ?? '',
      album: songAlbum.value,
      cover: songCoverUrl.value,
      albumId: songAlbumId.value ?? '',
      hash: songHash.value,
      mixSongId: songMixSongId.value,
    },
  });
};

const hasMv = computed(() => Boolean(songAlbumAudioId.value));

const goToMvDetail = () => {
  const mvHash = String(songMvHash.value ?? '').trim();
  const albumAudioId = songAlbumAudioId.value;
  if (!albumAudioId) return;
  router.push({
    name: 'mv-detail',
    params: { id: String(albumAudioId) },
    query: {
      hash: mvHash,
      albumAudioId,
      title: songTitle.value,
      artist: songArtistText.value,
      cover: songCoverUrl.value,
      album: songAlbum.value,
      songId: songId.value,
      mixSongId: songMixSongId.value,
      from: router.currentRoute.value.fullPath,
    },
  });
};

const handleQueueAndPlayCurrentSong = async (payload = songPayload.value) => {
  if (!isPlayable.value) return false;
  if ((props.queueContext?.length ?? 0) > 0 && props.queueOptions?.queueId) {
    return playSongInContext(
      playlistStore,
      playerStore,
      payload,
      props.queueContext ?? [],
      props.queueFilteredInvalidCount ?? 0,
      props.queueOptions,
    );
  }
  return queueAndPlaySong(playlistStore, playerStore, payload, props.queueOptions);
};

const handleDoubleClick = async () => {
  if (!isPlayable.value) return;
  const payload = songPayload.value;

  if (props.onDoubleTapPlay) {
    await props.onDoubleTapPlay(payload);
    return;
  }

  if (props.enableDefaultDoubleTapPlay) {
    await handleQueueAndPlayCurrentSong(payload);
    return;
  }

  await handleQueueAndPlayCurrentSong(payload);
};

const handleCoverPlay = async () => {
  const payload = songPayload.value;
  if (props.onCoverPlay) {
    await props.onCoverPlay(payload);
    return;
  }
  if (!isPlayable.value) return;
  if ((props.queueContext?.length ?? 0) > 0 && props.queueOptions?.queueId) {
    if (settingStore.playbackQueueMode === 'context') {
      await replaceQueueAndPlay(
        playlistStore,
        playerStore,
        props.queueContext ?? [],
        props.queueFilteredInvalidCount ?? 0,
        payload,
        props.queueOptions,
      );
    } else {
      await playSongInContext(
        playlistStore,
        playerStore,
        payload,
        props.queueContext ?? [],
        props.queueFilteredInvalidCount ?? 0,
        props.queueOptions,
      );
    }
    return;
  }
  if (isCurrentCoverSong.value && playerStore.isPlaying) {
    await playerStore.togglePlay();
    return;
  }
  await handleQueueAndPlayCurrentSong(payload);
};

const handleFavorite = () => {
  const payload = songPayload.value;
  if (isFavorite.value) {
    void playlistStore.removeFavoriteSong(payload);
    return;
  }

  void playlistStore.addToFavorites(payload);
};
</script>

<template>
  <div :class="[baseClass, props.class]" @dblclick="handleDoubleClick">
    <!-- 封面 -->
    <div
      v-if="showCover"
      class="song-cover-frame relative w-[46px] h-[46px] shrink-0 rounded-media"
      :class="{
        'has-cover-play': showCoverPlayButton,
        'is-cover-loading': isCoverPlayPending,
        'is-cover-active': isCoverPlaying,
      }"
      :style="{ opacity: contentOpacity }"
    >
      <Cover :url="songCoverUrl" :size="160" class="w-full h-full" />
      <Button
        v-if="showCoverPlayButton"
        variant="unstyled"
        size="icon"
        class="action-icon song-cover-play"
        :class="{ 'is-loading': isCoverPlayPending, 'is-playing': isCoverPlaying }"
        :tooltip="coverPlayTitle"
        :aria-busy="isCoverPlayPending"
        @click.stop="handleCoverPlay"
        @dblclick.stop
      >
        <span v-if="isCoverPlayPending" class="song-cover-spinner" aria-hidden="true"></span>
        <Icon v-else-if="isCoverPlaying" :icon="iconPause" width="15" height="15" />
        <Icon v-else :icon="iconPlay" width="14" height="14" />
      </Button>
    </div>

    <!-- 信息 -->
    <div
      class="song-content flex-1 min-w-0 flex flex-col gap-0.5"
      :style="{ opacity: contentOpacity }"
    >
      <div class="song-title-row flex items-center min-w-0 gap-1.5">
        <h3
          class="song-title text-[13px] font-semibold truncate"
          :class="props.active ? 'text-primary-text' : 'text-text-main'"
        >
          {{ songDisplayTitle }}
        </h3>
        <Tag v-for="tag in privilegeTags" :key="tag.label" class="song-tag" :color="tag.color">
          {{ tag.label }}
        </Tag>
        <Tag v-if="qualityTag && showQuality" class="song-tag" color="#06B6D4">
          {{ qualityTag }}
        </Tag>
        <Tag v-if="songIsOriginal" class="song-tag" color="#F59E0B"> 原唱 </Tag>
        <!-- 搜索歌名的括号后缀（如版本信息）单独用次要色小字紧随主标题 -->
        <span
          v-if="songSearchSuffix"
          class="song-title-suffix text-[12px] font-normal truncate"
          :class="props.active ? 'text-primary-text' : 'text-text-secondary'"
        >
          <HighlightedText :text="songSearchSuffixMarkup" />
        </span>
      </div>
      <div
        class="song-subline text-[12px] flex items-center gap-1 min-w-0 overflow-hidden whitespace-nowrap"
        :class="props.active ? 'text-primary-text' : 'text-text-secondary'"
      >
        <span class="song-artist-list">
          <span
            v-for="(artistItem, index) in artistList"
            :key="`${artistItem.name}-${index}`"
            :class="isArtistClickable(artistItem) ? 'song-artist song-link' : 'song-artist'"
            @click.stop="isArtistClickable(artistItem) && goToArtist(artistItem)"
          >
            {{ artistItem.name }}
            <span v-if="index < artistList.length - 1" class="mx-1">/</span>
          </span>
        </span>
        <!-- 搜索结果副标题（译名/曲目说明等）在歌手后方以色块展示 -->
        <span v-if="songAuxiliary" class="song-auxiliary-chip">
          <HighlightedText :text="songAuxiliary" />
        </span>
        <Button
          variant="unstyled"
          size="none"
          v-if="showAlbum && songAlbum"
          type="button"
          :class="isAlbumClickable ? 'song-album song-link' : 'song-album'"
          @click.stop="isAlbumClickable && goToAlbum()"
        >
          • {{ songAlbum }}
        </Button>
      </div>
    </div>

    <!-- 详情及评论 / 收藏 -->
    <div v-if="showMore" class="song-actions ml-3 mr-[10px]" @click.stop>
      <Button
        v-if="hasMv"
        variant="unstyled"
        size="icon"
        type="button"
        class="action-icon song-action song-action-hover-only"
        tooltip="播放 MV"
        @click.stop="goToMvDetail"
      >
        <Icon :icon="iconBrandYoutube" width="16" height="16" />
      </Button>
      <Button
        variant="unstyled"
        size="icon"
        type="button"
        class="action-icon song-action song-action-hover-only"
        tooltip="详情及评论"
        @click.stop="goToSongDetail"
      >
        <Icon :icon="iconMessageCircle" width="16" height="16" />
      </Button>
      <Button
        variant="unstyled"
        size="icon"
        type="button"
        class="action-icon song-action song-action-favorite"
        :class="{ 'is-active': isFavorite }"
        :tooltip="isFavorite ? '已收藏' : '收藏'"
        :aria-pressed="isFavorite"
        @click.stop="handleFavorite"
      >
        <Icon
          :icon="isFavorite ? iconHeartFilled : iconHeart"
          width="16"
          height="16"
          class="text-red-500"
        />
      </Button>
    </div>

    <!-- 时长 -->
    <div
      v-if="showDuration && songDuration"
      class="text-[11px] text-text-secondary px-2 motion-control-feedback"
    >
      {{ formatDuration(songDuration) }}
    </div>
  </div>
</template>

<style scoped>
@reference "@/style.css";

.song-card {
  user-select: none;
}

.song-card-surface:hover {
  background: var(--row-hover-bg);
}

.song-cover-frame {
  overflow: hidden;
}

.song-cover-frame.has-cover-play::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 1;
  border-radius: inherit;
  background: rgba(0, 0, 0, 0.36);
  opacity: 0;
  transition: opacity var(--motion-duration-fast) var(--motion-ease-standard);
  pointer-events: none;
}

.song-card:hover .song-cover-frame.has-cover-play::after,
.song-card:focus-within .song-cover-frame.has-cover-play::after,
.song-cover-frame.has-cover-play.is-cover-loading::after,
.song-cover-frame.has-cover-play.is-cover-active::after {
  opacity: 1;
}

.song-cover-play {
  --button-height: var(--control-height-small);
  position: absolute;
  inset: 0;
  z-index: 2;
  margin: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  background: transparent;
  opacity: 0;
  transform: scale(0.92);
  pointer-events: none;
  transition:
    opacity var(--motion-duration-fast) var(--motion-ease-standard),
    transform var(--motion-duration-fast) var(--motion-ease-standard);
  filter: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.55));
}

.song-card:hover .song-cover-play,
.song-card:focus-within .song-cover-play,
.song-cover-play.is-loading,
.song-cover-play.is-playing {
  opacity: 1;
  transform: scale(1);
  pointer-events: auto;
}

.song-cover-play.is-loading {
  pointer-events: none;
}

.song-cover-play:hover {
  background: transparent;
  transform: scale(1.08);
}

.song-cover-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid currentColor;
  border-top-color: transparent;
  border-radius: 999px;
  animation: song-cover-spin 0.8s linear infinite;
}

@keyframes song-cover-spin {
  to {
    transform: rotate(360deg);
  }
}

.song-card .song-title {
  color: var(--color-text-main);
  letter-spacing: -0.2px;
}

.song-card .song-title.text-primary-text {
  color: var(--color-primary-text);
}

.song-card .song-subline {
  color: var(--color-text-secondary);
  font-weight: 500;
}

.song-card .song-subline.text-primary-text {
  color: var(--color-primary-text);
}

/* 注释字段色块：主色淡底，紧随歌手名之后；空间不足时自身可省略截断 */
.song-auxiliary-chip {
  flex: 0 0 auto;
  box-sizing: border-box;
  max-width: 62%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--control-active-bg);
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
}

.song-content {
  min-width: 0;
}

.song-tag {
  margin-left: 4px;
  flex-shrink: 0;
}

.song-artist {
  white-space: nowrap;
  display: inline;
}

.song-subline {
  flex-wrap: nowrap;
}

.song-artist-list {
  display: block;
  /* 不抢占剩余空间：让注释色块紧贴歌手名，而不是被推到行尾 */
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.song-subline .song-artist {
  max-width: none;
}

.song-album {
  white-space: nowrap;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.song-link {
  cursor: pointer;
}

.song-link:hover {
  color: var(--color-primary-text);
}

.song-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  opacity: 1;
}

.song-action-hover-only {
  opacity: 0;
  transition:
    opacity var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard),
    scale var(--motion-duration-fast) var(--motion-ease-standard);
}

.song-card:hover .song-action-hover-only,
.song-card:focus-within .song-action-hover-only {
  opacity: 1;
}

.song-action {
  border-radius: var(--radius-control);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  /* 按钮位于行网格 1fr 标题列之后，x 坐标非整数。hover 缩放会为按钮新建
     合成层，层原点吸附到整数像素，与按小数位置绘制的内容相差约 1px，
     表现为 hover 进入/退出时按钮「跳一下」。will-change 常驻预建层，
     让缩放在既有层内完成，不再建层/销层。缩放实际走独立 scale 属性
     （见下方 :hover 规则），故声明 will-change: scale 精确匹配，
     避免大列表每行常驻无用的 transform 合成层。 */
  will-change: scale;
  transition:
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard),
    opacity var(--motion-duration-fast) var(--motion-ease-standard),
    scale var(--motion-duration-fast) var(--motion-ease-standard);
}

/* 缩放走独立 scale 属性并显式 transform: none —— 与 playerBarActionStrip
   的播放控制按钮同一套反馈写法，不进 transform 合成链。 */
.song-action:hover {
  color: var(--color-primary-text);
  transform: none;
  scale: 1.1;
}

.song-action.is-active {
  color: var(--color-primary-text);
  background: color-mix(in srgb, var(--color-primary) 12%, transparent);
}

.song-action-favorite {
  color: #ef4444;
  background: transparent;
}

.song-action-favorite:hover {
  color: #dc2626;
  background: transparent;
}

.song-action-favorite.is-active {
  color: #ef4444;
  background: transparent;
}

.song-action-favorite.is-active:hover {
  background: transparent;
}

:deep(.song-context-menu) {
  min-width: 172px;
  padding: 6px;
  border-radius: var(--radius-popover);
  background: var(--floating-surface-bg);
  -webkit-backdrop-filter: var(--floating-surface-filter);
  backdrop-filter: var(--floating-surface-filter);
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-elevated);
  display: flex;
  flex-direction: column;
  gap: 4px;
  z-index: 1200;
}

:deep(.song-context-item) {
  width: 100%;
  text-align: left;
  padding: 6px 10px;
  border-radius: var(--radius-item);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  user-select: none;
  color: var(--color-text-main);
  transition:
    background-color var(--motion-duration-fast) var(--motion-ease-standard),
    color var(--motion-duration-fast) var(--motion-ease-standard);
}

:deep(.song-context-item:hover) {
  background-color: var(--row-hover-bg);
  color: var(--color-primary-text);
}

:deep(.song-context-separator) {
  border: none;
  border-top: 1px solid var(--border-subtle);
  margin: 4px 6px;
}

.song-title-row {
  min-width: 0;
  flex-wrap: nowrap;
}

.song-title {
  flex: 0 1 auto;
  min-width: 0;
}

/* 搜索歌名后缀与主标题同排：自身可收缩省略，不把主标题挤出可用宽度 */
.song-title-suffix {
  flex: 0 1 auto;
  min-width: 0;
}

.song-tag {
  margin-left: 0;
}
@media (prefers-reduced-motion: reduce) {
  .song-cover-play,
  .song-cover-play:hover,
  .song-action:hover {
    transform: none;
  }
}
</style>
