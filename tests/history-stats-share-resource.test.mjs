import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

/**
 * 回归背景：分享导出的封面/背景地址来自歌曲元数据，若不做协议白名单，
 * file: 等本地协议可能被渲染进程请求并带入导出图。
 */

const code = transformSync(
  readFileSync(new URL('../src/renderer/utils/historyStatsShare.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;

const module = { exports: {} };
new Function('module', 'exports', 'require', code)(module, module.exports, () => {
  throw new Error('historyStatsShare 不应有额外运行时依赖');
});

const { isAllowedShareResourceUrl } = module.exports;

test('分享资源仅放行 http/https/data/blob 协议', () => {
  for (const url of [
    'http://example.com/cover.png',
    'https://example.com/cover.png',
    'data:image/png;base64,AAAA',
    'blob:https://example.com/uuid',
    '/relative/cover.png',
    './cover.png',
  ]) {
    assert.equal(isAllowedShareResourceUrl(url), true, url);
  }

  for (const url of [
    '',
    'file:///C:/secret.png',
    'javascript:alert(1)',
    'ftp://example.com/cover.png',
    'chrome-extension://abc/cover.png',
    'about:blank',
    'http://[invalid',
  ]) {
    assert.equal(isAllowedShareResourceUrl(url), false, url);
  }
});
