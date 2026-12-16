//! 有限时长输入在首段 PCM 解码前的网络等待预算：CPU 与输出设备工作不消耗预算，
//! 完成后恢复调用方的稳态超时。
use crate::error::HttpError;
use std::{
    fmt,
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

pub type StartupObserver = Arc<dyn Fn(&'static str, u128, u128) + Send + Sync>;

pub struct HttpStartupBudget {
    remaining_ns: AtomicU64,
    limit: Duration,
    complete: AtomicBool,
    headers: AtomicBool,
    first_byte: AtomicBool,
    timed_out: AtomicBool,
    started: Instant,
    observer: Option<StartupObserver>,
}

impl fmt::Debug for HttpStartupBudget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpStartupBudget")
            .field("active", &self.active())
            .field("remaining", &self.remaining())
            .finish()
    }
}

impl HttpStartupBudget {
    pub fn new(limit: Duration, observer: Option<StartupObserver>) -> Arc<Self> {
        Arc::new(Self {
            remaining_ns: AtomicU64::new(limit.as_nanos().min(u64::MAX as u128) as u64),
            limit,
            complete: AtomicBool::new(false),
            headers: AtomicBool::new(false),
            first_byte: AtomicBool::new(false),
            timed_out: AtomicBool::new(false),
            started: Instant::now(),
            observer,
        })
    }

    pub fn active(&self) -> bool {
        !self.complete.load(Ordering::Acquire)
    }

    pub fn complete(&self) {
        self.complete.store(true, Ordering::Release);
    }

    pub fn remaining(&self) -> Duration {
        Duration::from_nanos(self.remaining_ns.load(Ordering::Acquire))
    }

    /// 只在首次到达某个观测阶段时通知一次，避免协议细节刷屏。
    pub fn notify(&self, stage: &'static str) {
        let seen = match stage {
            "response_headers" => &self.headers,
            "first_byte" => &self.first_byte,
            "network_budget_exhausted" => &self.timed_out,
            _ => return,
        };
        if !seen.swap(true, Ordering::AcqRel) {
            if let Some(observer) = &self.observer {
                observer(
                    stage,
                    self.started.elapsed().as_millis(),
                    self.limit.saturating_sub(self.remaining()).as_millis(),
                );
            }
        }
    }
}

/// 单次网络等待结束后把实际耗时记入启动预算；预算完成或已耗尽时不再扣减。
struct Charge<'a> {
    budget: Option<&'a HttpStartupBudget>,
    started: Instant,
}

impl Drop for Charge<'_> {
    fn drop(&mut self) {
        if let Some(budget) = self.budget.filter(|b| b.active()) {
            let elapsed = self.started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
            let _ = budget
                .remaining_ns
                .try_update(Ordering::AcqRel, Ordering::Acquire, |left| {
                    Some(left.saturating_sub(elapsed))
                });
        }
    }
}

/// 受启动预算约束的等待：取普通超时与预算剩余时间的较小值，
/// 预算耗尽后统一返回超时错误，交由上层切换到备用地址。
pub(crate) async fn network_wait<T>(
    budget: Option<&HttpStartupBudget>,
    normal: Duration,
    future: impl Future<Output = T>,
) -> Result<T, HttpError> {
    let active = budget.filter(|b| b.active());
    let timeout = active.map_or(normal, |b| normal.min(b.remaining()));
    let charge = Charge {
        budget: active,
        started: Instant::now(),
    };
    let result = if timeout.is_zero() {
        None
    } else {
        tokio::time::timeout(timeout, future).await.ok()
    };
    drop(charge);
    result.ok_or_else(|| {
        if let Some(budget) = active {
            budget.notify("network_budget_exhausted");
        }
        HttpError::Timeout
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_budget_counts_network_waits_not_cpu_or_device_work() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let budget = HttpStartupBudget::new(Duration::from_millis(100), None);
        std::thread::sleep(Duration::from_millis(120));
        assert_eq!(budget.remaining(), Duration::from_millis(100));
        rt.block_on(async {
            network_wait(
                Some(&budget),
                Duration::from_secs(1),
                tokio::time::sleep(Duration::from_millis(10)),
            )
            .await
            .unwrap();
            assert!(budget.remaining() < Duration::from_millis(100));
            assert!(
                network_wait(
                    Some(&budget),
                    Duration::from_secs(1),
                    std::future::pending::<()>()
                )
                .await
                .is_err()
            );
        });
        assert_eq!(budget.remaining(), Duration::ZERO);
    }

    #[test]
    fn startup_completion_restores_steady_state_timeout() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let budget = HttpStartupBudget::new(Duration::from_millis(1), None);
        budget.complete();
        rt.block_on(network_wait(Some(&budget), Duration::from_secs(1), async {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }))
        .unwrap();
        assert_eq!(budget.remaining(), Duration::from_millis(1));
    }
}
