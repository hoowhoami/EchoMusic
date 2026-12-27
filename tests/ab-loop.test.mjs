import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

function load(file) {
  const module = { exports: {} };
  const source = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    throw new Error('Unexpected dependency: ' + id);
  });
  return module.exports;
}

const shared = load('../src/shared/abLoop.ts');
const playbackShared = load('../src/shared/playback.ts');
const { createAbLoopController } = load('../src/renderer/stores/player/abLoop.ts');

const makeState = () => ({ available: false, enabled: false, startMs: -1, endMs: -1 });

function makeHost(overrides = {}) {
  const seeks = [];
  const plays = [];
  const changes = [];
  const timers = new Map();
  let timerSeq = 0;
  let cleared = 0;
  const host = {
    durationMs: 60000,
    positionMs: 30000,
    checkpointMs: null,
    playing: true,
    advancing: true,
    rate: 1,
    seeking: false,
    autoplay: true,
    supported: true,
    loading: false,
    error: false,
    getDurationMs: () => host.durationMs,
    getPositionMs: () => host.positionMs,
    getSeekCheckpointMs: () => host.checkpointMs,
    isSupported: () => host.supported,
    isLoading: () => host.loading,
    hasError: () => host.error,
    isPlaying: () => host.playing,
    isAdvancing: () => host.advancing,
    getPlaybackRate: () => host.rate,
    isSeeking: () => host.seeking,
    isAutoplay: () => host.autoplay,
    seek: (ms) => seeks.push(ms),
    play: () => plays.push('play'),
    onChanged: (snapshot) => changes.push(snapshot),
    setTimeout: (handler, delay) => {
      const id = ++timerSeq;
      timers.set(id, { handler, delay });
      return id;
    },
    clearTimeout: (id) => {
      cleared += 1;
      timers.delete(id);
    },
    ...overrides,
  };
  const pendingTimers = () => Array.from(timers.values());
  const fireNextTimer = () => {
    const entry = timers.entries().next().value;
    assert.ok(entry, 'expected a scheduled timer');
    const [id, timer] = entry;
    timers.delete(id);
    timer.handler();
    return timer.delay;
  };
  return { host, seeks, plays, changes, pendingTimers, fireNextTimer, clearedCount: () => cleared };
}

test('共享模型：规范化快照、校验提交参数与时间格式', () => {
  assert.deepEqual(shared.normalizeAbLoopSnapshot(null), shared.EMPTY_AB_LOOP);
  assert.deepEqual(
    shared.normalizeAbLoopSnapshot({
      available: 1,
      enabled: true,
      startMs: '1000.4',
      endMs: 2000.6,
    }),
    { available: true, enabled: true, startMs: 1000, endMs: 2001 },
  );
  assert.deepEqual(shared.normalizeAbLoopSnapshot({}), shared.EMPTY_AB_LOOP);

  assert.deepEqual(shared.parseAbLoopRangeInput({ startMs: -1, endMs: -1, enabled: false }), {
    startMs: -1,
    endMs: -1,
    enabled: false,
  });
  assert.deepEqual(
    shared.parseAbLoopRangeInput({ startMs: 0, endMs: 60000, enabled: true, revision: '7' }),
    { startMs: 0, endMs: 60000, enabled: true, revision: '7' },
  );
  for (const invalid of [
    null,
    [],
    {},
    { startMs: 1.5, endMs: 2000, enabled: true },
    { startMs: -2, endMs: 2000, enabled: false },
    { startMs: 0, endMs: 1e12 + 1, enabled: false },
    { startMs: 0, endMs: 2000, enabled: 1 },
    { startMs: 0, endMs: 2000, enabled: true, revision: {} },
  ]) {
    assert.equal(shared.parseAbLoopRangeInput(invalid), null, JSON.stringify(invalid));
  }

  const format = (seconds) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  assert.equal(shared.formatAbLoopTime(-1, format), '--:--.-');
  assert.equal(shared.formatAbLoopTime(28000, format), '00:28.0');
  assert.equal(shared.formatAbLoopTime(35999, format), '00:35.9');
});

test('共享时钟投影按推进状态外推并钳制，最多外推 1 秒', () => {
  const now = 10_000;
  assert.equal(
    playbackShared.projectPlaybackClockPositionMs(
      { positionMs: 1000, durationMs: 60000, playbackRate: 2, isAdvancing: false, sampledAt: 9000 },
      now,
    ),
    1000,
  );
  assert.equal(
    playbackShared.projectPlaybackClockPositionMs(
      { positionMs: 1000, durationMs: 60000, playbackRate: 2, isAdvancing: true, sampledAt: 9500 },
      now,
    ),
    2000,
  );
  assert.equal(
    playbackShared.projectPlaybackClockPositionMs(
      { positionMs: 1000, durationMs: 60000, playbackRate: 2, isAdvancing: true, sampledAt: 1000 },
      now,
    ),
    3000,
  );
  assert.equal(
    playbackShared.projectPlaybackClockPositionMs(
      { positionMs: 59900, durationMs: 60000, playbackRate: 1, isAdvancing: true, sampledAt: 9500 },
      now,
    ),
    60000,
  );
});

test('进度条装饰几何：跨度、端点与窄区间收拢', () => {
  const full = shared.resolveAbLoopOverlayGeometry(400, 60000, 0, 60000);
  assert.equal(full.valid, true);
  assert.equal(full.condensed, false);
  assert.deepEqual(full.span, { x: 0, width: 400, height: 2 });
  assert.deepEqual(full.start, { visible: true, x: 0 });
  assert.deepEqual(full.end, { visible: true, x: 398 });

  const narrow = shared.resolveAbLoopOverlayGeometry(400, 60000, 59900, 60000);
  assert.equal(narrow.condensed, true);
  assert.deepEqual(narrow.span, { x: 394, width: 6, height: 3 });
  assert.deepEqual(narrow.start, { visible: false, x: 398 });
  assert.deepEqual(narrow.end, { visible: false, x: 398 });

  const startOnly = shared.resolveAbLoopOverlayGeometry(100, 60000, 15000, -1);
  assert.equal(startOnly.valid, false);
  assert.deepEqual(startOnly.start, { visible: true, x: 24 });
  assert.equal(startOnly.end.visible, false);

  assert.equal(shared.resolveAbLoopOverlayGeometry(0, 60000, 0, 60000).valid, true);
});

test('可用性刷新：加载/错误/不支持时失效，越界区间自动清空', () => {
  const state = makeState();
  const { host, changes } = makeHost();
  const controller = createAbLoopController(state, host);
  controller.refresh();
  assert.equal(state.available, true);
  assert.equal(changes.length, 1);

  assert.equal(controller.configure(1000, 2000, true), true);
  assert.equal(state.enabled, true);
  assert.equal(state.startMs, 1000);
  assert.equal(state.endMs, 2000);

  host.loading = true;
  controller.refresh();
  assert.equal(state.available, false);
  assert.equal(state.enabled, true, '加载中只隐藏可用性，不清空已打点区间');

  host.loading = false;
  controller.refresh();
  assert.equal(state.available, true);

  host.durationMs = 1500;
  controller.refresh();
  assert.equal(state.startMs, -1);
  assert.equal(state.endMs, -1);
  assert.equal(state.enabled, false);

  controller.configure(0, 1000, true);
  host.supported = false;
  controller.refresh();
  assert.equal(state.available, false);
  assert.equal(state.startMs, -1);
  assert.equal(state.endMs, -1);
  assert.equal(state.enabled, false);
});

test('configure 参数边界与 Next 口径一致', () => {
  const state = makeState();
  const { host, seeks } = makeHost();
  const controller = createAbLoopController(state, host);
  assert.equal(controller.configure(0, 1000, true), false, '不可用时拒绝');
  controller.refresh();
  assert.equal(controller.configure(0, 0, true), false);
  assert.equal(controller.configure(-2, 500, false), false);
  assert.equal(controller.configure(60000, 60000, false), false, 'start 必须小于时长');
  assert.equal(controller.configure(0, 60001, true), false);
  assert.equal(controller.configure(-1, 500, true), false);
  assert.equal(controller.configure(500, 500, true), false);
  assert.equal(controller.configure(-1, 1000, false), true);
  assert.equal(state.startMs, -1);
  assert.equal(state.endMs, 1000);
  assert.equal(controller.configure(0, 60000, true), true);
  assert.equal(state.startMs, 0);
  assert.equal(state.endMs, 60000);
  assert.deepEqual(seeks, [0], '开启时从 A 点开始');
  assert.equal(controller.configure(59900, 60000, true), true, 'B 可以等于时长');
  assert.equal(state.endMs, 60000);
});

test('开启/改区间会按需回到 A 点，暂停时不改变播放状态', () => {
  const state = makeState();
  const { host, seeks } = makeHost();
  const controller = createAbLoopController(state, host);
  controller.refresh();

  host.positionMs = 30000;
  host.playing = false;
  assert.equal(controller.configure(10000, 20000, true), true);
  assert.deepEqual(seeks, [10000], '位置在区间外时开启会跳到 A 点');
  assert.equal(seeks.length, 1);

  host.positionMs = 15000;
  assert.equal(controller.configure(11000, 20000, true), true);
  assert.equal(seeks.length, 1, '位置在新区间内时不重复定位');

  host.positionMs = 12000;
  assert.equal(controller.configure(13000, 20000, true), true);
  assert.deepEqual(seeks, [10000, 13000], '当前位置早于新 A 点时跳回 A 点');

  host.positionMs = 15000;
  assert.equal(controller.configure(13000, 20000, false), true);
  assert.equal(state.enabled, false);
  assert.equal(state.startMs, 13000, '关闭保留打点');
  assert.equal(state.endMs, 20000);
  assert.equal(seeks.length, 2);
});

test('打点优先使用尚未确认的 seek 目标，否则取投影位置', () => {
  const state = makeState();
  const { host, seeks } = makeHost();
  const controller = createAbLoopController(state, host);
  controller.refresh();
  host.playing = false;

  host.positionMs = 28000.4;
  controller.mark(false);
  assert.equal(state.startMs, 28000);
  assert.equal(state.endMs, -1);

  host.positionMs = 36000.2;
  controller.mark(true);
  assert.equal(state.endMs, 36000);
  assert.equal(state.enabled, false, '打点时仍保持关闭');

  host.positionMs = 12345;
  host.checkpointMs = 29000;
  controller.mark(false);
  assert.equal(state.startMs, 29000);
  assert.equal(seeks.length, 0, '微调/打点不触发 seeks');

  host.positionMs = 5000;
  host.checkpointMs = 1000;
  controller.configure(10000, 30000, true);
  assert.deepEqual(seeks, [10000]);

  // 处于歌曲物理结尾时点击起点「设为当前」，自动钳制到 duration - 1 而不静默失效。
  host.checkpointMs = null;
  host.positionMs = 60000;
  controller.configure(-1, -1, false);
  controller.mark(false);
  assert.equal(state.startMs, 59999);
  controller.mark(true);
  assert.equal(state.endMs, 60000);
});

test('定时器在 B 点 1 秒投影范围内调度并到点回到 A 点', () => {
  const state = makeState();
  const { host, seeks, pendingTimers, fireNextTimer } = makeHost();
  const controller = createAbLoopController(state, host);
  controller.refresh();
  host.positionMs = 4500;
  assert.equal(controller.configure(1000, 5000, true), true);
  assert.deepEqual(seeks, [1000]);

  // 重新进入区间中段，只依赖时钟推进到截止点。
  host.positionMs = 4500;
  controller.schedule();
  assert.equal(pendingTimers().length, 1);
  assert.equal(pendingTimers()[0].delay, 500);

  // 尚未到时到达的定时器会重排，直到投影位置越过 B。
  assert.equal(fireNextTimer(), 500);
  assert.equal(pendingTimers().length, 1);
  host.positionMs = 5001;
  fireNextTimer();
  assert.deepEqual(seeks, [1000, 1000]);

  // 投影时钟触及外推上限（位置停滞）且距离 B 仅剩 1ms 时，重排按最小退避间隔防自激空转。
  host.positionMs = 4999;
  controller.schedule();
  assert.equal(pendingTimers()[0].delay, 1);
  assert.equal(fireNextTimer(), 1);
  assert.equal(pendingTimers().length, 1);
  assert.equal(pendingTimers()[0].delay, 50);

  // 倍速时按播放速率折算延迟。
  host.positionMs = 4000;
  host.rate = 2;
  controller.schedule();
  assert.equal(pendingTimers()[0].delay, 500);

  // 距 B 超过 1 秒不挂定时器，等待常规时钟回报重排。
  host.positionMs = 2000;
  host.rate = 1;
  controller.schedule();
  assert.equal(pendingTimers().length, 0);

  // 暂停或时钟未推进不调度。
  host.positionMs = 4500;
  host.playing = false;
  controller.schedule();
  assert.equal(pendingTimers().length, 0);
  host.playing = true;
  host.advancing = false;
  controller.schedule();
  assert.equal(pendingTimers().length, 0);
});

test('物理结尾由 restartAtEnd 接管，且会取消已挂的截止定时器', () => {
  const state = makeState();
  const { host, seeks, plays, pendingTimers } = makeHost();
  const controller = createAbLoopController(state, host);
  controller.refresh();

  assert.equal(controller.restartAtEnd(), false, '未开启时不接管');

  host.positionMs = 4500;
  controller.configure(1000, 5000, true);
  host.positionMs = 5000;
  controller.schedule();
  assert.equal(pendingTimers().length, 1);

  assert.equal(controller.restartAtEnd(), true);
  assert.equal(pendingTimers().length, 0, 'restartAtEnd 必须取消已挂的截止定时器');
  assert.deepEqual(seeks, [1000, 1000]);
  assert.deepEqual(plays, ['play']);

  host.seeking = true;
  const seekCount = seeks.length;
  assert.equal(controller.restartAtEnd(), true);
  assert.equal(seeks.length, seekCount, '正在定位时不再重复 seek');
  assert.equal(plays.length, 2);

  host.seeking = false;
  host.autoplay = false;
  assert.equal(controller.restartAtEnd(), false);
  host.autoplay = true;
  state.enabled = false;
  assert.equal(controller.restartAtEnd(), false);
  controller.dispose();
});

test('播放器接线：重置时机、过渡暂停、EOF 接管与能力刷新', () => {
  const read = (file) =>
    readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const player = read('../src/renderer/stores/player.ts');
  const playback = read('../src/renderer/stores/player/playback.ts');
  const sync = read('../src/renderer/nowPlaying/sync.ts');
  const miniSync = read('../src/renderer/miniPlayer/sync.ts');
  const mainNowPlaying = read('../src/main/nowPlaying.ts');
  const contextApis = read('../src/renderer/plugins/runtime/contextApis.ts');
  const context = read('../src/renderer/plugins/runtime/context.ts');

  assert.match(player, /createAbLoopController\(state\.abLoop/);
  assert.match(
    player,
    /if \(!state\.recentSeekIgnoreEnd && abLoopManager\?\.restartAtEnd\(\)\) return;/,
  );
  assert.match(player, /\(\) => abLoopManager\?\.schedule\(\),/);
  assert.match(
    player,
    /state\.isLiveStream = liveFromPayload\(\);\n\s*state\.sourceSeekable = seekableFromPayload\(\);/,
  );
  assert.match(player, /if \(isCurrentSourceEvent\(\)\) applySourceCapabilities\(\);/);
  assert.match(player, /normalizeAbLoopSnapshot\(playback\.abLoop\)/);
  assert.match(player, /configureAbLoop,\n\s*markAbLoop,\n\s*resetAbLoop,/);
  assert.match(playback, /!state\.abLoop\.enabled &&\n\s*canPrepareGaplessForQueue/);
  assert.match(playback, /state\.abLoop\.enabled \? 'ab-loop' : ''/);
  assert.match(playback, /if \(!options\?\.preserveAbLoop\) abLoop\?\.reset\(\);/);
  assert.match(playback, /const stop = \(\) => \{\n\s*abLoop\?\.reset\(\);/);
  assert.match(playback, /clearGaplessPreparedSource\(false\);\n\s*abLoop\?\.reset\(\);/);
  assert.match(playback, /preserveAbLoop: true,\n\s*startTime: loopStartSeconds,/);
  assert.match(sync, /abLoop: playerStore\.abLoop[\s\S]{0,80}\{ \.\.\.playerStore\.abLoop \}/);
  assert.match(miniSync, /abLoop: playerStore\.abLoop[\s\S]{0,80}\{ \.\.\.playerStore\.abLoop \}/);
  assert.match(mainNowPlaying, /abLoop: normalizeAbLoopSnapshot\(payload\.abLoop\)/);
  assert.match(contextApis, /setAbLoop: \(range: AbLoopRangeInput\) => \{/);
  assert.match(contextApis, /parseAbLoopRangeInput\(range\)/);
  assert.match(
    context,
    /onAbLoopChange: \(handler\) => registerPlayerEvent\('abloopchange', handler\)/,
  );
});
