import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapKtvBgVideo } from '../src/renderer/utils/ktvBgVideo.ts';

const makeEntry = ({
  albumAudioId = 64656859,
  h264,
  h265,
  backup = 0,
  videoId = 0,
  mvName = '',
  duration = 0,
} = {}) => ({
  song_info: {
    base: { album_audio_id: albumAudioId, songname: `歌曲${albumAudioId}` },
  },
  mv_info: {
    base: {
      video_id: videoId,
      mv_name: mvName,
      duration,
    },
  },
  is_backup_video: backup,
  tracker_info: {
    ...(h264 ? { h264: { quality: 2, info: h264 } } : {}),
    ...(h265 ? { h265: { quality: 2, info: h265 } } : {}),
  },
});

test('匹配目标歌曲并优先收集 h264 主/备用地址', () => {
  const payload = {
    status: 1,
    data: [
      makeEntry({
        albumAudioId: 100,
        h264: { downurl: 'http://cdn.example/100.mp4' },
        videoId: 1,
      }),
      makeEntry({
        albumAudioId: 200,
        h264: {
          downurl: 'http://cdn.example/200.mp4',
          backupdownurl: ['http://backup.example/200.mp4', 'https://cdn.example/200.mp4'],
        },
        h265: { downurl: 'http://cdn.example/200-h265.mp4' },
        videoId: 2,
        mvName: '目标 MV',
        duration: 303680,
      }),
    ],
  };

  const resource = mapKtvBgVideo(payload, '200');
  assert.deepEqual(resource, {
    albumAudioId: '200',
    urls: [
      'http://cdn.example/200.mp4',
      'http://backup.example/200.mp4',
      'https://cdn.example/200.mp4',
      'http://cdn.example/200-h265.mp4',
    ],
    videoId: '2',
    mvName: '目标 MV',
    isBackupVideo: false,
    durationMs: 303680,
  });
});

test('没有 h264 时回退 h265，并保留兜底背景视频标记', () => {
  const payload = {
    data: [
      makeEntry({
        albumAudioId: 245296580,
        h265: { downurl: 'http://cdn.example/fallback.mp4' },
        backup: 1,
      }),
    ],
  };
  const resource = mapKtvBgVideo(payload, 245296580);
  assert.deepEqual(resource, {
    albumAudioId: '245296580',
    urls: ['http://cdn.example/fallback.mp4'],
    videoId: '0',
    mvName: '歌曲245296580',
    isBackupVideo: true,
    durationMs: 0,
  });
});

test('过滤非法地址与带凭证地址，没有可用地址时返回 null', () => {
  const payload = {
    data: [
      makeEntry({
        h264: {
          downurl: 'javascript:alert(1)',
          url: 'http://user:pass@cdn.example/v.mp4',
          backupdownurl: ['not-a-url', 'https://cdn.example/ok.mp4'],
        },
      }),
    ],
  };
  assert.deepEqual(mapKtvBgVideo(payload, '64656859')?.urls, ['https://cdn.example/ok.mp4']);
  assert.equal(
    mapKtvBgVideo(
      { data: [makeEntry({ h264: { downurl: 'ftp://cdn.example/v.mp4' } })] },
      '64656859',
    ),
    null,
  );
  assert.equal(mapKtvBgVideo({ status: 1, data: [] }, '64656859'), null);
  assert.equal(mapKtvBgVideo(null, '64656859'), null);
});

test('目标 ID 不存在时回退第一条结果', () => {
  const payload = {
    data: [makeEntry({ albumAudioId: 1, h264: { downurl: 'http://cdn.example/1.mp4' } })],
  };
  assert.equal(mapKtvBgVideo(payload, '999')?.albumAudioId, '1');
});
