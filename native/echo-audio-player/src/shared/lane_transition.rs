//! 三路混音会话下的过渡分组包络。
//!
//! 过渡混音发生在主轨解码线程内：主轨 ring 里同时包含 A 主轨与 B 主轨的混合结果，
//! 而两侧的人声/伴奏分轨仍驻留在 lanes 通道里。解码线程按渲染块把 A/B 包络断点排进
//! 输出时间线（`lane_env_points`，以“距输出当前消费点还有多少样本”计量），输出回调
//! 消费对应样本数后才切换目标包络，避免预缓冲把分轨包络提前。

use super::*;

/// 输出回调读取的过渡分组包络快照。
#[derive(Clone, Copy, Debug)]
pub(crate) struct LaneTransitionSnapshot {
    /// 过渡混音是否激活。
    pub active: bool,
    /// 输出是否已跨过过渡边界（A 组从该帧开始衰减，B 组从该帧开始参与混合）。
    pub engaged: bool,
    /// 直切式过渡（无交叠 / 无缝衔接）：跨边界瞬间切换到 B 组。
    pub direct: bool,
    /// A 组分轨包络目标（0..=1）。
    pub a_target: f32,
    /// B 组分轨包络目标（0..=1）。
    pub b_target: f32,
    /// 上一回调已应用到的 A 组包络；NaN 表示尚未应用。
    pub a_applied: f32,
    /// 上一回调已应用到的 B 组包络；NaN 表示尚未应用。
    pub b_applied: f32,
}

/// 过渡包络断点：当输出累计消费到该位置时把 A/B 目标切换到给定值。
pub(super) struct LaneEnvPoint {
    pub(super) remaining_samples: usize,
    pub(super) a: f32,
    pub(super) b: f32,
}

fn clamp_env(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

impl SharedAudio {
    /// 过渡开始前调用：包络从 A=1、B=0 起步。
    pub(crate) fn begin_lane_transition(&self) {
        self.set_lane_transition_track_seq(0);
        self.lane_env_a_target_bits
            .store(1.0f32.to_bits(), Ordering::Release);
        self.lane_env_b_target_bits
            .store(0.0f32.to_bits(), Ordering::Release);
        self.lane_env_a_applied_bits
            .store(f32::NAN.to_bits(), Ordering::Release);
        self.lane_env_b_applied_bits
            .store(f32::NAN.to_bits(), Ordering::Release);
        self.lane_transition_engaged.store(false, Ordering::Release);
        self.lane_transition_direct.store(false, Ordering::Release);
        if let Ok(mut points) = self.lane_env_points.lock() {
            points.clear();
        }
        if let Ok(mut marker) = self.lane_transition_promote_marker.lock() {
            *marker = None;
        }
        self.lane_transition_promote_ready
            .store(false, Ordering::Release);
        self.lane_transition_active.store(true, Ordering::Release);
    }

    /// 直切式过渡（无交叠 / 无缝衔接）：跨边界瞬间从 A 组切到 B 组。
    pub(crate) fn begin_lane_transition_direct(&self) {
        self.begin_lane_transition();
        self.lane_env_a_target_bits
            .store(0.0f32.to_bits(), Ordering::Release);
        self.lane_env_b_target_bits
            .store(1.0f32.to_bits(), Ordering::Release);
        self.lane_transition_direct.store(true, Ordering::Release);
    }

    /// 解码线程渲染完一块后，按“当前主轨积压样本数”排入包络断点。
    /// 输出累计消费到对应位置时才会采用该包络，避免预缓冲导致分轨包络提前。
    pub(crate) fn schedule_lane_envelope_point(&self, a: f32, b: f32) {
        if !self.lane_transition_active() {
            return;
        }
        let point = LaneEnvPoint {
            remaining_samples: self.lane_output_backlog_samples(),
            a: clamp_env(a),
            b: clamp_env(b),
        };
        if let Ok(mut points) = self.lane_env_points.lock() {
            points.push_back(point);
        }
    }

    /// 输出回调消费主轨样本后推进包络断点。
    pub(crate) fn advance_lane_envelope(&self, consumed_samples: usize) {
        if consumed_samples == 0 || !self.lane_transition_active() {
            return;
        }
        let Ok(mut points) = self.lane_env_points.try_lock() else {
            return;
        };
        while let Some(front) = points.front() {
            if consumed_samples >= front.remaining_samples {
                let point = points.pop_front().unwrap_or(LaneEnvPoint {
                    remaining_samples: 0,
                    a: 1.0,
                    b: 0.0,
                });
                self.lane_env_a_target_bits
                    .store(point.a.to_bits(), Ordering::Release);
                self.lane_env_b_target_bits
                    .store(point.b.to_bits(), Ordering::Release);
            } else {
                break;
            }
        }
        for point in points.iter_mut() {
            point.remaining_samples = point.remaining_samples.saturating_sub(consumed_samples);
        }
    }

    /// 过渡结束或中止：恢复常规 lanes 混音。
    pub(crate) fn end_lane_transition(&self) {
        self.set_lane_transition_track_seq(0);
        self.lane_transition_active.store(false, Ordering::Release);
        self.lane_transition_engaged.store(false, Ordering::Release);
        self.lane_transition_direct.store(false, Ordering::Release);
        self.lane_env_a_target_bits
            .store(1.0f32.to_bits(), Ordering::Release);
        self.lane_env_b_target_bits
            .store(0.0f32.to_bits(), Ordering::Release);
        self.lane_env_a_applied_bits
            .store(f32::NAN.to_bits(), Ordering::Release);
        self.lane_env_b_applied_bits
            .store(f32::NAN.to_bits(), Ordering::Release);
        if let Ok(mut points) = self.lane_env_points.lock() {
            points.clear();
        }
        if let Ok(mut marker) = self.lane_transition_promote_marker.lock() {
            *marker = None;
        }
        self.lane_transition_promote_ready
            .store(false, Ordering::Release);
    }

    pub(crate) fn lane_transition_active(&self) -> bool {
        self.lane_transition_active.load(Ordering::Acquire)
    }

    pub(crate) fn lane_transition_engaged(&self) -> bool {
        self.lane_transition_engaged.load(Ordering::Acquire)
    }

    /// 输出回调跨过过渡边界时调用。
    pub(crate) fn engage_lane_transition(&self) {
        self.lane_transition_engaged.store(true, Ordering::Release);
    }

    pub(crate) fn lane_transition_snapshot(&self) -> LaneTransitionSnapshot {
        let bits = |value: &AtomicU32| f32::from_bits(value.load(Ordering::Acquire));
        LaneTransitionSnapshot {
            active: self.lane_transition_active(),
            engaged: self.lane_transition_engaged(),
            direct: self.lane_transition_direct.load(Ordering::Acquire),
            a_target: bits(&self.lane_env_a_target_bits),
            b_target: bits(&self.lane_env_b_target_bits),
            a_applied: bits(&self.lane_env_a_applied_bits),
            b_applied: bits(&self.lane_env_b_applied_bits),
        }
    }

    /// 输出回调记录本块实际应用到的分组包络，供下一块线性过渡。
    pub(crate) fn store_lane_env_applied(&self, a: f32, b: f32) {
        self.lane_env_a_applied_bits
            .store(a.to_bits(), Ordering::Release);
        self.lane_env_b_applied_bits
            .store(b.to_bits(), Ordering::Release);
    }

    /// 过渡混音收尾时调用：在“混合音频结束”的位置登记分组转正。
    /// 输出消费越过该位置后由信号线程把 B 组转正为主组。
    pub(crate) fn mark_lane_transition_promote(&self) {
        if !self.lane_transition_active() {
            return;
        }
        let remaining = self.lane_output_backlog_samples();
        if let Ok(mut marker) = self.lane_transition_promote_marker.lock() {
            *marker = Some(remaining);
        }
    }

    /// 输出消费主轨样本后推进转正标记；越过后请求信号线程执行转正。
    pub(crate) fn advance_lane_transition_promote(&self, consumed_samples: usize) {
        if consumed_samples == 0 || !self.lane_transition_active() {
            return;
        }
        let Ok(mut marker) = self.lane_transition_promote_marker.try_lock() else {
            return;
        };
        let Some(remaining) = marker.as_mut() else {
            return;
        };
        if consumed_samples >= *remaining {
            *marker = None;
            drop(marker);
            self.request_lane_transition_promote();
        } else {
            *remaining -= consumed_samples;
        }
    }

    /// 请求把过渡 B 组转正（可在输出回调或解码线程中调用）。
    pub(crate) fn request_lane_transition_promote(&self) {
        if !self
            .lane_transition_promote_ready
            .swap(true, Ordering::AcqRel)
        {
            self.wake_control_signal();
        }
    }

    /// 信号线程取走转正请求。
    pub(super) fn take_lane_transition_promote_request(&self) -> bool {
        self.lane_transition_promote_ready
            .swap(false, Ordering::AcqRel)
    }
}
