//! Optional GPU accounting for one newly spawned process.
//!
//! Only positive observations are reported. In particular a command that
//! finishes between polls has no inferred GPU cost or memory savings.

use std::time::Duration;
#[cfg(any(windows, target_os = "linux", test))]
use std::time::Instant;

/// Only used for explicitly requested graphics measurements.
pub const POLL_INTERVAL: Duration = Duration::from_millis(5);

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::Monitor;
#[cfg(any(target_os = "linux", test))]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::Monitor;

/// Lower bounds observed while the process was running.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Metrics {
    /// Sum of scheduled time across engines. Parallel engines can overlap.
    pub engine_ms: Option<f64>,
    /// Largest simultaneous dedicated-memory reading, in bytes.
    pub peak_vram_bytes: Option<u64>,
    /// Polls with positive process GPU time or memory.
    pub samples: u32,
    /// Polls with a new positive increment in the cumulative engine counters.
    pub engine_samples: u32,
    /// Polls within 10% of the observed VRAM peak, capped at three.
    pub vram_samples: u32,
    /// Longest poll interval or uncovered tail since the last readable engine counters.
    pub window_ms: f64,
}

#[cfg(any(windows, target_os = "linux", test))]
#[derive(Debug, Default)]
struct Coverage {
    previous: Option<Instant>,
    last_engine: Option<Instant>,
    gap: Duration,
    engine_samples: u32,
    top: [u64; 3],
}

#[cfg(any(windows, target_os = "linux", test))]
impl Coverage {
    fn record(&mut self, now: Instant, readable: bool, advanced: bool, resident: u64) {
        if let Some(previous) = self.previous.replace(now) {
            self.gap = self.gap.max(now.saturating_duration_since(previous));
        }
        if readable {
            self.last_engine = Some(now);
        }
        self.engine_samples = self.engine_samples.saturating_add(u32::from(advanced));
        if resident > self.top[0] {
            self.top[0] = resident;
            self.top.sort_unstable();
        }
    }

    fn vram_samples(&self) -> u32 {
        let floor = self.top[2] - self.top[2] / 10;
        self.top.iter().map(|&v| u32::from(v > 0 && v >= floor)).sum()
    }

    fn window_ms(&self, now: Instant) -> f64 {
        let Some(last) = self.last_engine else { return f64::INFINITY };
        let tail = now.saturating_duration_since(last);
        self.gap.max(tail).max(POLL_INTERVAL).as_secs_f64() * 1000.0
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
#[derive(Debug)]
pub struct Monitor;

#[cfg(not(any(windows, target_os = "linux")))]
impl Monitor {
    pub fn start(_pid: u32) -> Option<Self> {
        None
    }
    pub fn sample(&mut self) {}
    pub fn finish(self) -> Option<Metrics> {
        None
    }
}

// WDDM supplies a cumulative counter per process on each adapter. A
// disappearance during teardown must not erase the last observed value.
#[cfg(any(windows, test))]
#[derive(Debug, Default)]
struct Observations {
    ticks: Vec<u64>,
    reset: bool,
    peak: u64,
    samples: u32,
    coverage: Coverage,
}

#[cfg(any(windows, test))]
impl Observations {
    fn new(count: usize) -> Self {
        Self { ticks: vec![0; count], ..Self::default() }
    }

    fn record(&mut self, readings: impl Iterator<Item = (Option<u64>, Option<u64>)>) {
        let mut active = false;
        let mut complete = true;
        let mut advanced = false;
        let mut current = Some(0u64);
        for (previous, (ticks, bytes)) in self.ticks.iter_mut().zip(readings) {
            if let Some(ticks) = ticks {
                advanced |= ticks > *previous;
                self.reset |= ticks < *previous;
                *previous = ticks;
                active |= ticks > 0;
            } else if *previous > 0 {
                complete = false;
            }
            if let Some(bytes) = bytes {
                current = current.and_then(|total| total.checked_add(bytes));
            }
        }
        // Never add peaks observed at different times on different GPUs.
        let current = current.unwrap_or_default();
        self.coverage.record(Instant::now(), complete && active, advanced, current);
        self.peak = self.peak.max(current);
        self.samples = self.samples.saturating_add(u32::from(active || current > 0));
    }

    fn finish(self) -> Option<Metrics> {
        let ticks = self.ticks.into_iter().try_fold(0u64, u64::checked_add);
        let engine_ms = ticks.filter(|&t| !self.reset && t > 0).map(|t| t as f64 / 10_000.0);
        let peak_vram_bytes = (self.peak > 0).then_some(self.peak);
        (engine_ms.is_some() || peak_vram_bytes.is_some()).then_some(Metrics {
            engine_ms,
            peak_vram_bytes,
            samples: self.samples,
            engine_samples: self.coverage.engine_samples,
            vram_samples: self.coverage.vram_samples(),
            window_ms: self.coverage.window_ms(Instant::now()),
        })
    }
}

#[cfg(test)]
fn totals(metrics: Option<Metrics>) -> Option<(Option<f64>, Option<u64>, u32)> {
    metrics.map(|m| (m.engine_ms, m.peak_vram_bytes, m.samples))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absence_is_not_zero_cost() {
        let mut observations = Observations::new(1);
        observations.record([(None, None)].into_iter());
        observations.record([(Some(0), Some(0))].into_iter());
        assert_eq!(observations.finish(), None);
        assert!(Monitor::start(0).is_none());
    }

    #[test]
    fn per_adapter_clocks_and_simultaneous_memory_survive_teardown() {
        let mut observations = Observations::new(2);
        observations.record([(Some(10_000), Some(80)), (None, None)].into_iter());
        observations.record([(Some(15_000), Some(40)), (Some(10_000), Some(60))].into_iter());
        observations.record([(None, None), (Some(10_000), Some(70))].into_iter());
        observations.record([(None, None), (None, None)].into_iter());
        let result = observations.finish();
        assert_eq!(totals(result), Some((Some(2.5), Some(100), 3)));
        assert_eq!(result.map(|m| (m.engine_samples, m.vram_samples)), Some((2, 1)));
    }

    #[test]
    fn invalid_time_does_not_invalidate_memory_or_vice_versa() {
        let mut reset = Observations::new(1);
        reset.record([(Some(20_000), Some(10))].into_iter());
        reset.record([(Some(10_000), Some(5))].into_iter());
        assert_eq!(totals(reset.finish()), Some((None, Some(10), 2)));
        let mut timed = Observations::new(1);
        timed.record([(Some(10_000), None)].into_iter());
        assert_eq!(totals(timed.finish()), Some((Some(1.0), None, 1)));
    }

    #[test]
    fn visible_idle_contexts_are_not_more_engine_updates() {
        let mut observations = Observations::new(1);
        for _ in 0..10 {
            observations.record([(Some(50_000), Some(1_000))].into_iter());
        }
        assert_eq!(observations.finish().map(|m| (m.engine_samples, m.vram_samples)), Some((1, 3)));
    }

    #[test]
    fn a_single_memory_spike_cannot_be_confirmed_by_small_allocations() {
        let mut coverage = Coverage::default();
        let now = Instant::now();
        for bytes in [10, 20, 15, 100, 89] {
            coverage.record(now, false, false, bytes);
        }
        assert_eq!(coverage.vram_samples(), 1);
        coverage.record(now, false, false, 90);
        coverage.record(now, false, false, 95);
        assert_eq!(coverage.vram_samples(), 3);
    }

    #[test]
    fn a_late_poll_or_an_unreadable_final_frame_widens_the_window() {
        let mut coverage = Coverage::default();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        coverage.record(start, true, true, 0);
        coverage.record(at(12), true, true, 0);
        coverage.record(at(15), false, false, 0);
        assert_eq!(coverage.window_ms(at(16)), 12.);
        assert_eq!(coverage.window_ms(at(40)), 28.);
    }
}
