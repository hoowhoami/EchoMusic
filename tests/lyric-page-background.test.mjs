import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isAnimatedLyricPageBackgroundStyle,
  isLyricPageBackgroundStyleConflict,
  LYRIC_PAGE_BACKGROUND_STYLE_OPTIONS,
  normalizeLyricPageBackgroundFps,
  normalizeLyricPageBackgroundStyle,
  resolveLyricPageBackground,
} from '../src/shared/lyricPageBackground.ts';

test('旧版开关按原画面迁移：模糊 + 律动 → 律动，仅模糊 → 封面模糊，都没开 → 纯色', () => {
  const rhythm = resolveLyricPageBackground({ legacyBlur: true, legacyRhythm: true });
  assert.equal(rhythm.style, 'flow');
  assert.equal(resolveLyricPageBackground({ legacyBlur: true }).style, 'mesh');
  assert.equal(resolveLyricPageBackground({}).style, 'solid');
});

test('上一版未发布的 blur / animation 样式名折叠到新样式', () => {
  assert.equal(resolveLyricPageBackground({ style: 'blur' }).style, 'mesh');
  assert.equal(resolveLyricPageBackground({ style: 'animation' }).style, 'flow');
});

test('新字段写入后优先于旧开关', () => {
  const explicit = resolveLyricPageBackground({
    style: 'aurora',
    legacyBlur: true,
    legacyRhythm: true,
  });
  assert.equal(explicit.style, 'aurora');
  // 用户显式选回纯色时，旧版「背景律动」不能再把画面拉回动态背景。
  assert.equal(
    resolveLyricPageBackground({ style: 'solid', legacyBlur: true, legacyRhythm: true }).style,
    'solid',
  );
});

test('样式白名单覆盖 EchoMusicNext 的全部九档，非法值返回 undefined', () => {
  for (const style of [
    'solid',
    'mesh',
    'soft',
    'flow',
    'sand',
    'aurora',
    'water',
    'galaxy',
    'dunes',
  ]) {
    assert.equal(normalizeLyricPageBackgroundStyle(style), style);
  }
  assert.equal(normalizeLyricPageBackgroundStyle('animation'), undefined);
  assert.equal(normalizeLyricPageBackgroundStyle('blur'), undefined);
  assert.equal(normalizeLyricPageBackgroundStyle('bad'), undefined);
  assert.equal(normalizeLyricPageBackgroundStyle(''), undefined);
});

test('动态样式为 flow 与五种景观，mesh / soft / solid 是静态画面', () => {
  for (const style of ['flow', 'sand', 'aurora', 'water', 'galaxy', 'dunes']) {
    assert.equal(isAnimatedLyricPageBackgroundStyle(style), true);
  }
  for (const style of ['solid', 'mesh', 'soft']) {
    assert.equal(isAnimatedLyricPageBackgroundStyle(style), false);
  }
});

test('设置面板与换肤抽屉共用全部九项选项，顺序与 next 一致', () => {
  assert.deepEqual(
    LYRIC_PAGE_BACKGROUND_STYLE_OPTIONS.map((option) => option.value),
    ['solid', 'mesh', 'soft', 'flow', 'sand', 'aurora', 'water', 'galaxy', 'dunes'],
  );
  assert.deepEqual(
    LYRIC_PAGE_BACKGROUND_STYLE_OPTIONS.map((option) => option.label),
    ['纯色', '封面模糊', '封面柔焦', '律动', '流沙', '极光', '水光', '星河', '沙丘'],
  );
});

test('帧率只接受 30 / 60 / 不限（0），其它值回退 60', () => {
  assert.equal(normalizeLyricPageBackgroundFps(30), 30);
  assert.equal(normalizeLyricPageBackgroundFps(60), 60);
  assert.equal(normalizeLyricPageBackgroundFps(0), 0);
  assert.equal(normalizeLyricPageBackgroundFps(144), 60);
  assert.equal(normalizeLyricPageBackgroundFps('30'), 30);
  assert.equal(normalizeLyricPageBackgroundFps('fast'), 60);
});

test('默认参数与 next 一致：60 帧、暂停不冻结、低频脉动关闭', () => {
  const resolved = resolveLyricPageBackground({});
  assert.equal(resolved.fps, 60);
  assert.equal(resolved.freezeOnPause, false);
  assert.equal(resolved.bassPulse, false);
  assert.equal(resolved.animated, false);
  assert.equal(resolveLyricPageBackground({ freezeOnPause: true }).freezeOnPause, true);
  assert.equal(resolveLyricPageBackground({ bassPulse: true }).bassPulse, true);
  assert.equal(resolveLyricPageBackground({ style: 'flow' }).animated, true);
});

test('背景样式冲突判定：透明度严格大于 95 或开启毛玻璃任一满足', () => {
  assert.equal(isLyricPageBackgroundStyleConflict(95, false), false);
  assert.equal(isLyricPageBackgroundStyleConflict(96, false), true);
  assert.equal(isLyricPageBackgroundStyleConflict(100, false), true);
  assert.equal(isLyricPageBackgroundStyleConflict(0, true), true);
  assert.equal(isLyricPageBackgroundStyleConflict(50, false), false);
});
