//! A proof: everything the referee checked about one candidate, what it measured, and its verdict.
//! A candidate is kept only when no check failed and the timing shows a gain beyond the noise.
//!
//! It is evidence, not a mathematical proof: it says the candidate behaves like the original on
//! everything that was tried. So the referee also checks its own evidence, and no comparison counts
//! without a control: timing is read against the original timed against itself, results against the
//! original run twice, and the cases against wrong versions the referee plants on purpose.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckKind {
    /// Only allowed files changed; protected files were restored.
    Scope,
    Build,
    Lint,
    Typecheck,
    /// The project's own test suite.
    Tests,
    /// Every function the candidate changed is exercised by something that compares results (a
    /// recorded case, the workload, a test). A change nothing looks at can't be judged.
    Coverage,
    /// Recorded calls give what the original gives when run again in the same pinned world.
    Replay,
    /// Generated inputs give what the original gives.
    Fuzz,
    /// The cases catch the wrong versions of the target that the referee plants itself: how much
    /// a pass on them is worth.
    Planted,
    /// The workload prints and writes what the original does.
    Output,
    /// The workload leaves the same state behind: databases, and what the `state` commands print.
    State,
    /// The workload changes the outside world the same way: the same database writes, HTTP calls
    /// that aren't reads, mails and subprocesses.
    Writes,
    /// Interleaved timing of the workload, original against candidate.
    Timing,
    /// Peak memory stays within the allowed growth.
    Memory,
    /// A named extra check from `fast.toml`.
    Extra,
}

impl CheckKind {
    pub const fn label(self) -> &'static str {
        match self {
            CheckKind::Scope => "scope",
            CheckKind::Build => "build",
            CheckKind::Lint => "lint",
            CheckKind::Typecheck => "typecheck",
            CheckKind::Tests => "tests",
            CheckKind::Coverage => "coverage",
            CheckKind::Replay => "replay",
            CheckKind::Fuzz => "generated cases",
            CheckKind::Planted => "planted bugs",
            CheckKind::Output => "output",
            CheckKind::State => "end state",
            CheckKind::Writes => "outside writes",
            CheckKind::Timing => "timing",
            CheckKind::Memory => "memory",
            CheckKind::Extra => "extra",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Pass,
    Fail,
    /// Not applicable here, or nothing to run.
    #[default]
    Skip,
    /// It ran and couldn't tell (too noisy, the original itself is unstable).
    Inconclusive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FailureKind {
    /// A different return value.
    #[default]
    Result,
    /// A different exception, or one where there was none (or none where there was one).
    Exception,
    /// A different change to an argument or the receiver.
    Mutation,
    /// It reached outside for something the original never asked, or no longer makes a write the
    /// original made.
    Effects,
    Timeout,
    /// The process running the candidate died.
    Crash,
}

/// One case where the candidate disagrees with the original.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct CaseFailure {
    pub target: String,
    pub case: String,
    pub kind: FailureKind,
    /// Held-out failures carry no values: only that a hidden case disagreed.
    pub held_out: bool,
    /// The call as source-like text, redacted: `total([Item(…), Item(…)], tax=0.2)`.
    pub call: String,
    pub expected: String,
    pub got: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Counts {
    pub total: u32,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    /// Of `total`, how many the agent never saw.
    pub held_out: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckResult {
    pub kind: CheckKind,
    /// The command or the target checked: `pytest -q`, `shop/orders.py::total`.
    pub name: String,
    pub outcome: Outcome,
    /// One or two sentences a person can act on. For a failed command, the end of its output.
    #[serde(default)]
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counts: Option<Counts>,
    /// The first few disagreements (never more than a handful: enough to fix, not to memorise).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failures: Vec<CaseFailure>,
    #[serde(default)]
    pub duration_s: f64,
}

impl CheckResult {
    pub fn new(kind: CheckKind, name: impl Into<String>, outcome: Outcome, detail: impl Into<String>) -> Self {
        CheckResult {
            kind,
            name: name.into(),
            outcome,
            detail: detail.into(),
            counts: None,
            failures: Vec::new(),
            duration_s: 0.0,
        }
    }
}

/// Repeated measurements of one side.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Samples {
    pub wall_s: Vec<f64>,
    pub cpu_s: Vec<f64>,
    pub peak_rss_bytes: Vec<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Standing {
    Faster,
    Slower,
    /// The difference is inside the noise.
    #[default]
    Same,
}

/// Original against candidate on one workload, runs interleaved so drift hits both alike.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AbResult {
    pub workload: String,
    pub base: Samples,
    pub candidate: Samples,
    /// The original timed against itself in the same session: what "no change" looks like here.
    pub control: Samples,
    /// Median original time over median candidate time: 2.0 means twice as fast.
    pub speedup: f64,
    /// 95% interval of `speedup`.
    pub ci_low: f64,
    pub ci_high: f64,
    /// How far two sets of runs of the same code differ on this machine, as a share (0.02 = 2%).
    pub noise: f64,
    /// Median candidate peak memory over median original peak memory.
    pub memory_ratio: Option<f64>,
    pub standing: Standing,
}

impl AbResult {
    /// The share of wall time saved: 0.5 for a 2x speedup, negative when slower.
    pub fn gain(&self) -> f64 {
        if self.speedup > 0.0 { 1.0 - 1.0 / self.speedup } else { 0.0 }
    }
}

/// How much faster one target function is per call, from the harness's micro-benchmark.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct TargetTiming {
    pub target: String,
    pub base_s: f64,
    pub candidate_s: f64,
    pub speedup: f64,
    pub cases: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    /// Every check passed and the gain is real.
    Keep,
    /// A check failed, or it is measurably not faster.
    #[default]
    Drop,
    /// Nothing failed, and either the measurement can't tell whether it is faster or the evidence
    /// is too thin for a pass to mean much.
    Inconclusive,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Proof {
    pub task: String,
    pub attempt: u32,
    pub base_commit: String,
    /// The candidate commit that was judged.
    pub commit: String,
    pub checks: Vec<CheckResult>,
    /// One per workload that was timed; the task's own workload first.
    pub timings: Vec<AbResult>,
    pub targets: Vec<TargetTiming>,
    pub verdict: Verdict,
    /// Why, in plain sentences, most important first.
    pub reasons: Vec<String>,
    /// The seed behind the generated cases, so the same proof can be run again.
    pub seed: u64,
    pub created_ms: u64,
    pub duration_s: f64,
}

impl Proof {
    pub fn check(&self, kind: CheckKind) -> Option<&CheckResult> {
        self.checks.iter().find(|c| c.kind == kind)
    }

    pub fn failed(&self) -> impl Iterator<Item = &CheckResult> {
        self.checks.iter().filter(|c| c.outcome == Outcome::Fail)
    }

    /// The timing on the task's own workload.
    pub fn timing(&self) -> Option<&AbResult> {
        self.timings.first()
    }

    pub fn kept(&self) -> bool {
        self.verdict == Verdict::Keep
    }

    /// Planted bugs the cases caught, and how many were planted. `None` when none were planted.
    pub fn planted(&self) -> Option<(u32, u32)> {
        let counts = self.check(CheckKind::Planted)?.counts?;
        (counts.total > 0).then_some((counts.passed, counts.total))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gains_and_lookups() {
        let ab = AbResult { speedup: 2.0, ..AbResult::default() };
        assert_eq!(ab.gain(), 0.5);
        assert!(AbResult { speedup: 0.8, ..AbResult::default() }.gain() < 0.0);
        let p = Proof {
            checks: vec![
                CheckResult::new(CheckKind::Tests, "pytest -q", Outcome::Pass, ""),
                CheckResult::new(CheckKind::Replay, "a.py::f", Outcome::Fail, "2 of 40 differ"),
            ],
            timings: vec![ab],
            ..Proof::default()
        };
        assert_eq!(p.failed().count(), 1);
        assert_eq!(p.check(CheckKind::Replay).unwrap().detail, "2 of 40 differ");
        assert!(!p.kept() && p.timing().is_some());
        assert_eq!(serde_json::to_string(&CheckKind::Typecheck).unwrap(), "\"typecheck\"");
    }

    #[test]
    fn the_referee_checks_its_own_evidence_in_pipeline_order() {
        use CheckKind::{Coverage, Fuzz, Output, Planted, Replay, State, Tests, Timing, Writes};
        let order = [Tests, Coverage, Replay, Fuzz, Planted, Output, State, Writes, Timing];
        assert!(order.is_sorted());
        assert_eq!((Planted.label(), State.label(), Writes.label()), ("planted bugs", "end state", "outside writes"));
        assert_eq!(serde_json::to_string(&Planted).unwrap(), "\"planted\"");
        let mut planted = CheckResult::new(Planted, "shop/orders.py::total", Outcome::Pass, "7 of 8 caught");
        planted.counts = Some(Counts { total: 8, passed: 7, failed: 1, ..Counts::default() });
        let p = Proof { checks: vec![planted], ..Proof::default() };
        assert_eq!(p.planted(), Some((7, 8)));
        assert_eq!(Proof::default().planted(), None);
    }
}
