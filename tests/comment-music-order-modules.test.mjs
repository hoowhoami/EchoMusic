import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const commentMusicMain = require('../server-upstream-modules/comment_music_main.js');
const commentRankTopliked = require('../server-upstream-modules/comment_rank_topliked.js');
const commentRankNewest = require('../server-upstream-modules/comment_rank_newest.js');

// 用假的 useAxios 捕获模块生成的请求配置
const captureConfig = (module, params) => {
  let received;
  module(params, (config) => {
    received = config;
    return config;
  });
  return received;
};

test('comment/music/main maps new main list params and defaults', () => {
  const config = captureConfig(commentMusicMain, {
    cookie: { token: 'token-a', userid: '1001' },
    mixsongid: '143800034',
    code: 'pool-code',
    hash: 'song-hash',
    page: 2,
    pagesize: 30,
    show_classify: 0,
    show_hotword_list: 1,
  });
  assert.equal(config.url, '/commentmain/v1/cmtlist');
  assert.equal(config.method, 'GET');
  assert.equal(config.encryptType, 'android');
  assert.equal(config.params.code, 'pool-code');
  assert.equal(config.params.mixsongid, '143800034');
  assert.equal(config.params.extdata, 'song-hash');
  assert.equal(config.params.p, 2);
  assert.equal(config.params.pagesize, 30);
  assert.equal(config.params.tag, 5);
  assert.equal(config.params.ver, 10);
  assert.equal(config.params.show_classify, 0);
  assert.equal(config.params.is_show_hot_word, 1);
  assert.equal(config.params.clienttoken, 'token-a');
  assert.equal(config.params.kugouid, '1001');
});

test('comment/rank/topliked and /newest share the comment service host and sign hash fields', () => {
  const baseParams = {
    cookie: { token: 'token-b', userid: '2002' },
    mixsongid: '143800034',
    hash: 'song-hash',
    code: 'pool-code',
  };
  const liked = captureConfig(commentRankTopliked, baseParams);
  const newest = captureConfig(commentRankNewest, baseParams);

  assert.equal(liked.baseURL, 'http://m.comment.service.kugou.com');
  assert.equal(liked.url, '/r/v1/rank/topliked');
  assert.equal(newest.baseURL, 'http://m.comment.service.kugou.com');
  assert.equal(newest.url, '/r/v1/rank/newest');
  for (const config of [liked, newest]) {
    assert.equal(config.method, 'GET');
    assert.equal(config.encryptType, 'android');
    assert.equal(config.params.mixsongid, '143800034');
    assert.equal(config.params.code, 'pool-code');
    assert.equal(config.params.extdata, 'song-hash');
    assert.equal(config.params.schash, 'song-hash');
    assert.equal(config.params.p, 1);
    assert.equal(config.params.pagesize, 20);
    assert.equal(config.params.clienttoken, 'token-b');
    assert.equal(config.params.kugouid, '2002');
  }
});
