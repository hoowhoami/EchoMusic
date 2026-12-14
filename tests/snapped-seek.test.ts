import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ref } from 'vue';
import { useSnappedSeek } from '../src/renderer/composables/useSnappedSeek.ts';

const createHarness = () => {
  const pendingSeekTime = ref<number | null>(10);
  const isDragging = ref(false);
  const progressValue = ref([10]);
  const snapEnabled = ref(true);
  const suppressed = ref(false);
  const canCommit = ref(true);
  const commits: Array<number[] | undefined> = [];
  let endCount = 0;
  const seek = useSnappedSeek({
    pendingSeekTime,
    isDragging,
    progressValue,
    // 20~40 秒区间吸附到 28 秒的第二句
    resolveSnap: (time) => (time >= 20 && time < 40 ? { time: 28, row: 2 } : null),
    snapEnabled: () => snapEnabled.value,
    suppressSnap: () => suppressed.value,
    canCommit: () => canCommit.value,
    handleCommit: (value) => {
      commits.push(value);
      // 与 useDeferredSeek 一致：提交后结束手势
      isDragging.value = false;
      pendingSeekTime.value = null;
    },
    handleEnd: () => {
      endCount += 1;
    },
  });
  return {
    seek,
    pendingSeekTime,
    isDragging,
    progressValue,
    snapEnabled,
    suppressed,
    canCommit,
    commits,
    endCount: () => endCount,
  };
};

test('拖动命中歌词句首时滑块视觉值吸附到目标句首，未命中或非拖动保持常规进度', () => {
  const h = createHarness();
  h.isDragging.value = true;
  h.pendingSeekTime.value = 30;
  h.progressValue.value = [30];
  assert.deepEqual(h.seek.sliderValue.value, [28]);

  h.pendingSeekTime.value = 60;
  h.progressValue.value = [60];
  assert.deepEqual(h.seek.sliderValue.value, [60]);

  // 键盘等被抑制的手势不做吸附
  h.pendingSeekTime.value = 30;
  h.progressValue.value = [30];
  h.suppressed.value = true;
  assert.deepEqual(h.seek.sliderValue.value, [30]);

  h.suppressed.value = false;
  h.isDragging.value = false;
  assert.deepEqual(h.seek.sliderValue.value, [30]);
});

test('拖动提交把原始值换成吸附目标，键盘与非拖动提交保持原值', () => {
  const h = createHarness();
  h.isDragging.value = true;
  h.pendingSeekTime.value = 30;
  h.seek.commit([30]);
  assert.deepEqual(h.commits, [[28]]);

  h.isDragging.value = false;
  h.pendingSeekTime.value = 30;
  h.seek.commit([30]);
  assert.deepEqual(h.commits, [[28], [30]]);

  h.isDragging.value = true;
  h.pendingSeekTime.value = 30;
  h.suppressed.value = true;
  h.seek.commit([30]);
  assert.deepEqual(h.commits, [[28], [30], [30]]);
});

test('滑块未发出 value-commit 时，指针释放后补提交吸附目标', async () => {
  const h = createHarness();
  h.isDragging.value = true;
  h.pendingSeekTime.value = 30;
  h.progressValue.value = [30];

  h.seek.pointerUp();
  assert.equal(h.endCount(), 1);
  // 同步阶段不提交，给同一次 pointerup 里的 value-commit 留出机会
  assert.deepEqual(h.commits, []);
  await Promise.resolve();
  assert.deepEqual(h.commits, [[28]]);
});

test('value-commit 已提交（手势已结束）或吸附关闭时，释放不再补提交', async () => {
  const h = createHarness();
  h.isDragging.value = true;
  h.pendingSeekTime.value = 30;
  h.seek.commit([30]);
  assert.deepEqual(h.commits, [[28]]);

  h.pendingSeekTime.value = 30;
  h.seek.pointerUp();
  await Promise.resolve();
  assert.deepEqual(h.commits, [[28]]);

  // 吸附关闭：保持原有行为，未变化的释放不提交
  const closed = createHarness();
  closed.isDragging.value = true;
  closed.pendingSeekTime.value = 30;
  closed.snapEnabled.value = false;
  closed.seek.pointerUp();
  await Promise.resolve();
  assert.deepEqual(closed.commits, []);
  assert.equal(closed.endCount(), 1);

  // 时长无效等守卫阻止补提交
  const guarded = createHarness();
  guarded.isDragging.value = true;
  guarded.pendingSeekTime.value = 30;
  guarded.canCommit.value = false;
  guarded.seek.pointerUp();
  await Promise.resolve();
  assert.deepEqual(guarded.commits, []);
});
