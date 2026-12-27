import type { Song } from '@/models/song';
import type { ClassificationDefinitionData } from '@/api/favoriteClassifications';
import type {
  ClassificationFactEntry,
  ClassificationResult,
} from '@/utils/favoriteClassificationRules';

type ClassifyTask = (
  source: readonly Song[],
  definition: ClassificationDefinitionData,
  facts: ReadonlyMap<string, ClassificationFactEntry>,
  selectedKey: string,
  nowSeconds?: number,
) => Promise<ClassificationResult> | ClassificationResult;

/** 单 Worker 串行整理，结果由控制器再校验账号与快照代次。 */
export const createFavoriteClassificationWorker = (fallback?: ClassifyTask) => {
  let worker: Worker | undefined;
  let sequence = 0;
  const pending = new Map<
    number,
    {
      resolve: (result: ClassificationResult) => void;
      reject: (error: Error) => void;
      fallbackRun: (() => Promise<ClassificationResult>) | null;
    }
  >();

  const dispose = () => {
    worker?.terminate();
    worker = undefined;
    for (const task of pending.values()) task.reject(new Error('分类整理已取消'));
    pending.clear();
  };

  // 在微任务中执行降级函数：同时兜住同步 throw 与异步拒绝，单个任务失败不影响其它任务结算
  const settleFallback = (
    fallbackRun: (() => Promise<ClassificationResult>) | null,
    onFulfilled: (result: ClassificationResult) => void,
    onRejected: (error: Error) => void,
    error?: unknown,
  ) => {
    if (fallbackRun) {
      Promise.resolve().then(fallbackRun).then(onFulfilled, onRejected);
    } else {
      onRejected(error instanceof Error ? error : new Error('智能分类后台服务异常，请重试'));
    }
  };

  // Worker 加载/运行异常（区别于主动取消）：销毁故障实例，优先降级主线程同步整理
  const handleWorkerFailure = () => {
    worker?.terminate();
    worker = undefined;
    const tasks = Array.from(pending.values());
    pending.clear();
    for (const task of tasks) {
      settleFallback(task.fallbackRun, task.resolve, task.reject);
    }
  };

  const classify = (
    source: readonly Song[],
    definition: ClassificationDefinitionData,
    facts: ReadonlyMap<string, ClassificationFactEntry>,
    selectedKey: string,
    nowSeconds = Math.floor(Date.now() / 1000),
  ): Promise<ClassificationResult> =>
    new Promise((resolve, reject) => {
      let taskId: number | undefined;
      const fallbackRun = fallback
        ? () => Promise.resolve(fallback(source, definition, facts, selectedKey, nowSeconds))
        : null;
      try {
        if (!worker) {
          worker = new Worker(new URL('./favoriteClassification.worker.ts', import.meta.url), {
            type: 'module',
          });
          worker.onmessage = (
            event: MessageEvent<{
              id: number;
              result?: ClassificationResult;
              error?: string;
            }>,
          ) => {
            const task = pending.get(event.data.id);
            if (!task) return;
            pending.delete(event.data.id);
            if (event.data.result) task.resolve(event.data.result);
            else task.reject(new Error(event.data.error || '智能分类整理失败'));
          };
          worker.onerror = () => handleWorkerFailure();
        }
        const id = ++sequence;
        taskId = id;
        pending.set(id, { resolve, reject, fallbackRun });
        // 歌曲可能来自 Vue 代理；只复制分类所需身份与收藏时间，避免跨线程克隆播放资源。
        // facts 为纯 POJO 映射，直接交由 postMessage 结构化克隆，不做主线程全量 JSON 深拷贝。
        worker.postMessage({
          id,
          source: source.map((song) => ({
            id: song.id,
            albumAudioId: song.albumAudioId,
            mixSongId: song.mixSongId,
            collectTime: song.collectTime,
          })),
          definition,
          facts,
          selectedKey,
          nowSeconds,
        });
      } catch (error) {
        if (taskId !== undefined) pending.delete(taskId);
        // 构造或 postMessage 异常时终止故障 Worker，并统一结算其它在途任务，避免旧 Promise 永久挂起。
        handleWorkerFailure();
        settleFallback(fallbackRun, resolve, reject, error);
      }
    });

  return { classify, dispose };
};
