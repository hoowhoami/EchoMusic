import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 上游 KuGouMusicApi 只负责字段透传，App 端默认值由本地 getPersonalFm 注入
const calls = [];
const dependencies = {
  '@/utils/request': {
    __esModule: true,
    default: {
      get(url, config) {
        calls.push({ url, config });
        return { url, config };
      },
    },
  },
  './user': { getUserVerify: () => ({}) },
  '@/stores/user': { useUserStore: () => ({}) },
  '@/utils/userSession': { captureUserSession: () => ({}) },
  '@/utils/serverInterceptors': {
    getCurrentRequestOrigin: () => '',
    runWithRequestOrigin: (_origin, run) => run(),
  },
};

const code = transformSync(
  readFileSync(new URL('../src/renderer/api/music.ts', import.meta.url), 'utf8'),
  {
    loader: 'ts',
    format: 'cjs',
  },
).code;
const module = { exports: {} };
new Function('require', 'module', code)((id) => {
  assert.ok(id in dependencies, `unexpected dependency: ${id}`);
  return dependencies[id];
}, module);

const { getPersonalFm } = module.exports;

const base = getPersonalFm({ action: 'login', song_pool_id: 2 }).config.params;
assert.deepEqual(
  {
    platform: base.platform,
    m_type: base.m_type,
    vip_flags: base.vip_flags,
    area_code: base.area_code,
    callerid: base.callerid,
    recommend_source_locked: base.recommend_source_locked,
    uuid: base.uuid,
    playlist_ver: base.playlist_ver,
    mark_list: base.mark_list,
    hash_like_list: base.hash_like_list,
    active_swtich: base.active_swtich,
    action: base.action,
    song_pool_id: base.song_pool_id,
  },
  {
    platform: 'android',
    m_type: 0,
    vip_flags: 3,
    area_code: '1',
    callerid: '0',
    recommend_source_locked: '0',
    uuid: '-',
    playlist_ver: 2,
    mark_list: '',
    hash_like_list: '',
    active_swtich: 'on',
    action: 'login',
    song_pool_id: 2,
  },
);

const overridden = getPersonalFm({
  platform: 'ios',
  m_type: 1,
  vip_flags: 0,
  mark_list: 'mark',
  active_swtich: 'off',
}).config.params;
assert.equal(overridden.platform, 'ios');
assert.equal(overridden.m_type, 1);
assert.equal(overridden.vip_flags, 0);
assert.equal(overridden.mark_list, 'mark');
assert.equal(overridden.active_swtich, 'off');
assert.equal(overridden.uuid, '-');

// 官方客户端的 client_playlist 原样透传：数组直接透传，JSON 字符串由 server 模块解析
const officialPlaylist = [
  { A: 1, T: 466, C: 1, f: 32, h: '37a9c74c33a9faeff672cfdf4c699581', m: 27994291, s: 0 },
  { A: 1, T: 466, C: 1, f: 32, h: '87ebc49856d2cb3c04992c9a87e5a5c5', m: 32112460, s: 0 },
];
const withPlaylist = getPersonalFm({ action: 'login', client_playlist: officialPlaylist }).config
  .params;
assert.equal(withPlaylist.client_playlist, officialPlaylist);
const playlistJson = JSON.stringify(officialPlaylist);
const withPlaylistJson = getPersonalFm({ action: 'login', client_playlist: playlistJson }).config
  .params;
assert.equal(withPlaylistJson.client_playlist, playlistJson);

assert.equal(calls.length, 4);
assert.equal(calls[0].url, '/personal/fm');
console.log('personal fm app defaults ok');
