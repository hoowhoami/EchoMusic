// Keep one in-flight command and only the newest pending value. Stale failures
// must not roll back a more recent user selection.
export function createLatestRequestQueue<T>(handlers: {
  apply: (value: T) => Promise<void>;
  applied: (value: T) => Promise<void>;
  failed: (value: T, error: unknown) => void;
  report: (error: unknown) => void;
  /** 队列从空闲进入运行（含 pending 待办）与完全排空时回调，供 UI 锁定控件而不闪动。 */
  pendingChange?: (pending: boolean) => void;
}) {
  let revision = 0;
  let pending: { value: T; revision: number } | undefined;
  let running = false;
  const run = async () => {
    try {
      while (pending) {
        const job = pending;
        pending = undefined;
        try {
          await handlers.apply(job.value);
        } catch (error) {
          if (job.revision === revision) {
            try {
              handlers.failed(job.value, error);
            } catch (failure) {
              handlers.report(failure);
            }
          }
          continue;
        }
        if (job.revision === revision) {
          // A diagnostics refresh failure is not an audio-engine failure.
          try {
            await handlers.applied(job.value);
          } catch (error) {
            handlers.report(error);
          }
        }
      }
    } finally {
      running = false;
      try {
        handlers.pendingChange?.(false);
      } catch (error) {
        handlers.report(error);
      }
    }
  };
  return {
    enqueue(value: T) {
      pending = { value, revision: ++revision };
      if (!running) {
        running = true;
        try {
          handlers.pendingChange?.(true);
        } catch (error) {
          handlers.report(error);
        }
        void run().catch(handlers.report);
      }
    },
  };
}
