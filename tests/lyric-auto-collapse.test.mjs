import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computed, effectScope, nextTick, reactive, ref } from 'vue';
import { useLyricAutoCollapse } from '../src/renderer/views/lyric/composables/useLyricAutoCollapse.ts';

const useFakeTimers = (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
};

// 按 50ms 小步推进，让嵌套定时器按真实触发时刻排期（Node mock.timers 大步推进会直接把时钟跳到终点）
const advance = (t, ms) => {
  let remaining = ms;
  while (remaining > 0) {
    const step = Math.min(50, remaining);
    t.mock.timers.tick(step);
    remaining -= step;
  }
};

const setupCollapse = (t, overrides = {}) => {
  useFakeTimers(t);
  const skinKey = ref(overrides.skinKey ?? 'host:portrait');
  const mode = ref(overrides.mode ?? 'lyric');
  const configs = reactive(
    overrides.configs ?? {
      'host:portrait': {
        autoCollapseEnabled: false,
        autoCollapseDelay: 5,
        collapseHideControls: false,
      },
    },
  );
  const enabled = ref(overrides.enabled ?? true);
  const forcedCollapsed = overrides.withForced ? ref(overrides.forcedValue) : undefined;
  const changes = [];
  const scope = effectScope();
  const handle = scope.run(() =>
    useLyricAutoCollapse({
      mode: computed(() => mode.value),
      settings: computed(() => configs[skinKey.value]),
      skinKey: computed(() => skinKey.value),
      enabled: computed(() => enabled.value),
      forcedCollapsed: forcedCollapsed ? computed(() => forcedCollapsed.value) : undefined,
      onCollapsedChange: (collapsed) => changes.push(collapsed),
    }),
  );
  t.after(() => scope.stop());
  return {
    ...handle,
    skinKey,
    mode,
    configs,
    enabled,
    forcedCollapsed,
    changes,
    scope,
  };
};

test('自动收起开关默认关闭时不自动收起，手动按钮仍可收起/展开', async (t) => {
  const c = setupCollapse(t);
  advance(t, 120_000);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);

  // 开关关闭时顶部按钮依然支持手动收起，收起后也不会被定时器打扰
  c.handleCollapseClick();
  assert.equal(c.isLyricCollapsed.value, true);
  advance(t, 120_000);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, true);

  // 再次点击展开后保持展开
  c.handleCollapseClick();
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 120_000);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);
});

test('开启自动收起后按延迟收起，初始挂载含 500ms 入场缓冲', async (t) => {
  const c = setupCollapse(t, {
    configs: {
      'host:portrait': {
        autoCollapseEnabled: true,
        autoCollapseDelay: 5,
        collapseHideControls: false,
      },
    },
  });
  advance(t, 5499);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false, '500ms 缓冲 + 5s 延迟前不应收起');
  advance(t, 1);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, true);
  assert.deepEqual(c.changes, [false, true]);
});

test('鼠标移动在未收起时重置倒计时（200ms 节流），收起后不打扰', async (t) => {
  const c = setupCollapse(t, {
    configs: {
      'host:cover': {
        autoCollapseEnabled: true,
        autoCollapseDelay: 5,
        collapseHideControls: false,
      },
    },
    skinKey: 'host:cover',
  });
  // 初始计时：500ms 缓冲 + 5s 延迟，原触发点为 5500ms
  advance(t, 3000);
  c.handleMouseMove();
  // 节流窗口内连续移动被忽略，原触发点过后依然保持展开
  advance(t, 100);
  c.handleMouseMove();
  advance(t, 2399); // 累计 5499ms
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 1); // 累计 5500ms，已超过最初排期但仍未收起
  assert.equal(c.isLyricCollapsed.value, false);

  // 第一次鼠标活动后重新计满 5 秒（触发点 3000 + 5000 = 8000ms）
  advance(t, 2499); // 累计 7999ms
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 1); // 累计 8000ms
  assert.equal(c.isLyricCollapsed.value, true);
});

test('手动展开后不再自动收起，滚轮展开则按原延迟重新计时', async (t) => {
  const c = setupCollapse(t, {
    configs: {
      'host:lyric': { autoCollapseEnabled: true, autoCollapseDelay: 6, collapseHideControls: true },
    },
    skinKey: 'host:lyric',
  });
  advance(t, 6500); // 自动收起
  assert.equal(c.isLyricCollapsed.value, true);

  // 手动展开 -> manualExpanded=true，长时间无操作也不收起
  c.handleCollapseClick();
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 60_000);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);

  // 再次点击手动收起（manualExpanded 复位为 false），随后滚轮展开会重新计时
  c.handleCollapseClick();
  assert.equal(c.isLyricCollapsed.value, true);
  c.handleWheel();
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 5999);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 1);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, true);
});

test('每个皮肤独立配置：切换皮肤重置收起状态并使用新皮肤自己的开关与延迟', async (t) => {
  const c = setupCollapse(t, {
    skinKey: 'host:cover',
    configs: {
      'host:cover': { autoCollapseEnabled: true, autoCollapseDelay: 8, collapseHideControls: true },
      'host:amll': {
        autoCollapseEnabled: false,
        autoCollapseDelay: 5,
        collapseHideControls: false,
      },
      'host:ktv': { autoCollapseEnabled: true, autoCollapseDelay: 20, collapseHideControls: false },
    },
  });
  advance(t, 8500); // cover 在 500 + 8000 = 8500ms 收起
  assert.equal(c.isLyricCollapsed.value, true);

  // 切到自动收起关闭的 AMLL：立即恢复展开，且不再自动收起
  c.skinKey.value = 'host:amll';
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 60_000);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);

  // 切到延迟 20s 的 KTV：按 KTV 自己的延迟计时
  c.skinKey.value = 'host:ktv';
  await nextTick();
  advance(t, 20_499);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 1);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, true);

  // 切回封面后重新展开计时，不会沿用上一个皮肤的收起态
  c.skinKey.value = 'host:cover';
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);
});

test('调整开关与延迟立即生效：关闭清掉待触发定时器，开启解除手动展开锁', async (t) => {
  const c = setupCollapse(t, {
    skinKey: 'host:cover',
    configs: {
      'host:cover': {
        autoCollapseEnabled: false,
        autoCollapseDelay: 5,
        collapseHideControls: false,
      },
    },
  });
  // 手动展开后 manualExpanded=true；开启自动收起会解除手动展开锁并立即按延迟排期
  c.handleCollapseClick();
  c.handleCollapseClick();
  assert.equal(c.manualExpanded.value, true);

  c.configs['host:cover'].autoCollapseEnabled = true;
  await nextTick();
  assert.equal(c.manualExpanded.value, false);
  advance(t, 4999);
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 1);
  assert.equal(c.isLyricCollapsed.value, true);

  // 改延迟为 10 秒后经滚轮展开按新延迟计时，随后关闭开关取消待触发定时器
  c.configs['host:cover'].autoCollapseDelay = 10;
  await nextTick();
  c.handleWheel();
  advance(t, 9999);
  assert.equal(c.isLyricCollapsed.value, false, '滚轮展开后应按新延迟 10s 计时');
  c.configs['host:cover'].autoCollapseEnabled = false;
  await nextTick();
  advance(t, 120_000);
  assert.equal(c.isLyricCollapsed.value, false);
});

test('动态壁纸窗口被动模式：完全由 forcedCollapsed 驱动，本地不计时也不响应操作', async (t) => {
  const c = setupCollapse(t, {
    skinKey: 'host:cover',
    withForced: true,
    forcedValue: false,
    configs: {
      'host:cover': {
        autoCollapseEnabled: true,
        autoCollapseDelay: 5,
        collapseHideControls: false,
      },
    },
  });
  advance(t, 120_000);
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false, '壁纸端不应自行计时收起');

  c.forcedCollapsed.value = true;
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, true);

  c.handleCollapseClick();
  c.handleWheel();
  c.handleMouseMove();
  assert.equal(c.isLyricCollapsed.value, true, '被动端忽略本地展开操作');
  advance(t, 60_000);
  assert.equal(c.isLyricCollapsed.value, true);

  c.forcedCollapsed.value = false;
  await nextTick();
  assert.equal(c.isLyricCollapsed.value, false);
  advance(t, 120_000);
  assert.equal(c.isLyricCollapsed.value, false);
});

test('其它皮肤模式（controls）：开关默认关闭时不隐藏，开启后延迟只隐藏控制栏且歌词不变', async (t) => {
  const c = setupCollapse(t, {
    mode: 'controls',
    skinKey: 'host:cover',
    configs: {
      'host:cover': { autoCollapseEnabled: false, autoCollapseDelay: 5 },
    },
  });
  advance(t, 120_000);
  assert.equal(c.isControlsHidden.value, false);
  assert.equal(c.isLyricCollapsed.value, false);

  c.configs['host:cover'].autoCollapseEnabled = true;
  await nextTick();
  // 运行中开启开关立即按延迟计时（无 500ms 入场缓冲），5000ms 到点隐藏
  advance(t, 4999);
  assert.equal(c.isControlsHidden.value, false);
  advance(t, 1);
  assert.equal(c.isControlsHidden.value, true, '延迟到达后隐藏底部控制栏');
  assert.equal(c.isLyricCollapsed.value, false, '歌词本身绝不收起');
});

test('其它皮肤模式（controls）：鼠标移动立即恢复控制栏并重排计时，手动收起按钮无效', async (t) => {
  const c = setupCollapse(t, {
    mode: 'controls',
    skinKey: 'host:amll',
    configs: {
      'host:amll': { autoCollapseEnabled: true, autoCollapseDelay: 5 },
    },
  });
  advance(t, 5500);
  assert.equal(c.isControlsHidden.value, true);

  c.handleMouseMove();
  assert.equal(c.isControlsHidden.value, false, '鼠标一动立即恢复控制栏');
  assert.equal(c.isLyricCollapsed.value, false);

  // 控制栏隐藏模式下 handleCollapseClick 不改变任何状态
  c.handleCollapseClick();
  assert.equal(c.isControlsHidden.value, false);
  assert.equal(c.isLyricCollapsed.value, false);

  advance(t, 4999);
  assert.equal(c.isControlsHidden.value, false, '鼠标活动后重新计满 5 秒才再次隐藏');
  advance(t, 1);
  assert.equal(c.isControlsHidden.value, true);

  // 关闭开关立即恢复控制栏并取消后续计时
  c.configs['host:amll'].autoCollapseEnabled = false;
  await nextTick();
  assert.equal(c.isControlsHidden.value, false);
  advance(t, 120_000);
  assert.equal(c.isControlsHidden.value, false);
});

test('其它皮肤模式（controls）：切换皮肤重置控制栏隐藏状态并使用新皮肤独立配置', async (t) => {
  const c = setupCollapse(t, {
    mode: 'controls',
    skinKey: 'host:cover',
    configs: {
      'host:cover': { autoCollapseEnabled: true, autoCollapseDelay: 5 },
      'host:ktv': { autoCollapseEnabled: false, autoCollapseDelay: 5 },
    },
  });
  advance(t, 5500);
  assert.equal(c.isControlsHidden.value, true);

  c.skinKey.value = 'host:ktv';
  await nextTick();
  assert.equal(c.isControlsHidden.value, false, '切到独立关闭开关的 KTV 后控制栏恢复显示');
  advance(t, 120_000);
  assert.equal(c.isControlsHidden.value, false);
});

test('写真歌词收起且隐藏控制栏时：鼠标活动只重开控制栏不展开歌词，闲置后再隐藏', async (t) => {
  const c = setupCollapse(t, {
    mode: 'lyric',
    skinKey: 'host:portrait',
    configs: {
      'host:portrait': {
        autoCollapseEnabled: true,
        autoCollapseDelay: 5,
        collapseHideControls: true,
      },
    },
  });
  advance(t, 5500); // 自动收起歌词
  assert.equal(c.isLyricCollapsed.value, true);
  assert.equal(c.isControlsRevealed.value, false);

  c.handleMouseMove();
  assert.equal(c.isLyricCollapsed.value, true, '鼠标活动不强制展开已收起的写真歌词');
  assert.equal(c.isControlsRevealed.value, true, '鼠标活动立即重新展开控制栏');

  advance(t, 4999);
  assert.equal(c.isControlsRevealed.value, true);
  advance(t, 1);
  assert.equal(c.isControlsRevealed.value, false, '再次闲置 5 秒后控制栏重新隐藏');
  assert.equal(c.isLyricCollapsed.value, true, '歌词全程保持底部两行收起');

  // 点击展开歌词后临时标志复位（底栏由歌词展开态直接恢复显示）
  c.handleCollapseClick();
  assert.equal(c.isLyricCollapsed.value, false);
  assert.equal(c.isControlsRevealed.value, false);
});

test('作用域销毁时清理全部定时器并同步一次未收起状态', async (t) => {
  const c = setupCollapse(t, {
    skinKey: 'host:cover',
    configs: {
      'host:cover': {
        autoCollapseEnabled: true,
        autoCollapseDelay: 5,
        collapseHideControls: false,
      },
    },
  });
  advance(t, 6000); // 已自动收起
  assert.equal(c.isLyricCollapsed.value, true);
  c.handleWheel(); // 展开并排了一个 5s 后的收起定时器
  assert.equal(c.isLyricCollapsed.value, false);

  c.scope.stop();
  assert.equal(c.changes.at(-1), false);
  advance(t, 120_000);
  assert.equal(c.isLyricCollapsed.value, false, '销毁后旧定时器不再触发');
});
