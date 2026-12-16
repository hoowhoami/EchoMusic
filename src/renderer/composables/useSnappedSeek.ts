import { computed, type Ref } from 'vue';

export interface SnappedSeekTarget {
  /** 吸附后的目标时间（秒） */
  time: number;
  row: number;
}

interface SnappedSeekOptions {
  /** 拖动中的待提交时间（useDeferredSeek 提供） */
  pendingSeekTime: Ref<number | null>;
  isDragging: Ref<boolean>;
  /** 滑块常规显示值（useDeferredSeek 的 progressValue） */
  progressValue: Ref<number[]>;
  /** 把原始秒数换算成歌词句首目标；未命中返回 null */
  resolveSnap: (timeSeconds: number) => SnappedSeekTarget | null;
  /** 歌词吸附总开关；关闭时释放后不补提交，保持原有按值变化提交的行为 */
  snapEnabled: () => boolean;
  /** 是否为不做吸附的手势（如任务栏进度条的键盘步进） */
  suppressSnap?: () => boolean;
  /** 提交前额外的有效性守卫（如独立窗口的时长检查） */
  canCommit?: () => boolean;
  handleCommit: (value: number[] | undefined) => void;
  handleEnd: () => void;
}

/**
 * 进度条歌词吸附的交互状态（与 Next PlaybackProgress 同口径）：
 * - 拖动且命中歌词句首时，滑块视觉值改为吸附目标，已播填充与拇指一起对齐句首；
 * - 提交 seek 时把原始拖动值换成吸附目标，键盘等非拖动提交保持原值；
 * - 滑块只在数值变化时发出 value-commit，吸附目标恰好等于按下时进度时不会触发，
 *   因此指针释放后在微任务里补一次提交（排在 handleEnd 的重置之前）。
 */
export function useSnappedSeek(options: SnappedSeekOptions) {
  const isSuppressed = () => Boolean(options.suppressSnap?.());

  const sliderValue = computed(() => {
    if (!options.isDragging.value || options.pendingSeekTime.value === null || isSuppressed()) {
      return options.progressValue.value;
    }
    const snapped = options.resolveSnap(options.pendingSeekTime.value);
    return snapped ? [snapped.time] : options.progressValue.value;
  });

  const resolveTarget = (value: number[] | undefined) => {
    let target = value?.[0] ?? options.pendingSeekTime.value;
    if (typeof target === 'number' && options.isDragging.value && !isSuppressed()) {
      const snapped = options.resolveSnap(target);
      if (snapped) target = snapped.time;
    }
    return typeof target === 'number' ? [target] : value;
  };

  const commit = (value: number[] | undefined) => {
    options.handleCommit(resolveTarget(value));
  };

  const pointerUp = () => {
    const raw = options.pendingSeekTime.value;
    const suppressed = isSuppressed();
    queueMicrotask(() => {
      if (suppressed || !options.isDragging.value || !options.snapEnabled()) return;
      if (options.canCommit && !options.canCommit()) return;
      const snapped = typeof raw === 'number' ? options.resolveSnap(raw) : null;
      const target = snapped ? snapped.time : raw;
      if (typeof target === 'number') options.handleCommit([target]);
    });
    options.handleEnd();
  };

  return { sliderValue, commit, pointerUp };
}
