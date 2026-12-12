//! A finding: one reason the project is slow, with the evidence, an honest estimate of what fixing
//! it would save, and the cures that apply.

use crate::graph::SymbolRef;
use serde::{Deserialize, Serialize};

/// A cure: one way of making code faster. Each has a brief for the agent and a proof plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PlayKind {
    /// Move a hot, self-contained region to Rust behind the same function, with a fallback.
    NativePort,
    /// A better algorithm or data structure, in the project's own language.
    #[default]
    Algorithm,
    /// Stop computing the same thing twice: memoize, precompute, hoist out of the loop.
    Cache,
    /// Many small database or network calls become a few big ones.
    BatchIo,
    /// Independent waits happen at the same time instead of one after another.
    Concurrency,
    /// Less work before the first useful line runs: lazy imports, deferred set-up.
    Startup,
    /// Fewer and smaller allocations; streaming instead of loading everything.
    Memory,
    /// Replace a slow dependency or standard-library call with a faster equivalent.
    SwapDependency,
    /// Make the test suite itself faster.
    TestSpeed,
}

impl PlayKind {
    pub const ALL: [PlayKind; 9] = [
        PlayKind::NativePort,
        PlayKind::Algorithm,
        PlayKind::Cache,
        PlayKind::BatchIo,
        PlayKind::Concurrency,
        PlayKind::Startup,
        PlayKind::Memory,
        PlayKind::SwapDependency,
        PlayKind::TestSpeed,
    ];

    /// The kebab-case name used in `fast.toml`, on the command line and in JSON.
    pub const fn id(self) -> &'static str {
        match self {
            PlayKind::NativePort => "native-port",
            PlayKind::Algorithm => "algorithm",
            PlayKind::Cache => "cache",
            PlayKind::BatchIo => "batch-io",
            PlayKind::Concurrency => "concurrency",
            PlayKind::Startup => "startup",
            PlayKind::Memory => "memory",
            PlayKind::SwapDependency => "swap-dependency",
            PlayKind::TestSpeed => "test-speed",
        }
    }

    pub fn from_id(id: &str) -> Option<PlayKind> {
        PlayKind::ALL.into_iter().find(|p| p.id() == id)
    }

    /// A few plain words for tables and headings.
    pub const fn label(self) -> &'static str {
        match self {
            PlayKind::NativePort => "port to Rust",
            PlayKind::Algorithm => "better algorithm",
            PlayKind::Cache => "stop repeating work",
            PlayKind::BatchIo => "batch the queries",
            PlayKind::Concurrency => "wait in parallel",
            PlayKind::Startup => "faster start-up",
            PlayKind::Memory => "use less memory",
            PlayKind::SwapDependency => "faster library",
            PlayKind::TestSpeed => "faster tests",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Low,
    #[default]
    Medium,
    High,
}

impl Level {
    pub const fn label(self) -> &'static str {
        match self {
            Level::Low => "low",
            Level::Medium => "medium",
            Level::High => "high",
        }
    }
}

/// What fixing a finding would save, as a share of the workload's wall time. Always a range, and
/// always derived from measured time: `basis` says how.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Estimate {
    pub low: f64,
    pub high: f64,
    pub confidence: Level,
    /// One sentence: which measured number the range comes from and what was assumed.
    pub basis: String,
}

impl Estimate {
    pub fn mid(&self) -> f64 {
        (self.low + self.high) / 2.0
    }
}

/// A measured fact that supports a finding: `("queries per run", "312")`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Evidence {
    pub label: String,
    pub value: String,
}

impl Evidence {
    pub fn new(label: impl Into<String>, value: impl Into<String>) -> Self {
        Evidence { label: label.into(), value: value.into() }
    }
}

/// A place in the source worth looking at, with why.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Location {
    pub file: String,
    pub line: u32,
    pub end_line: u32,
    pub note: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FindingStatus {
    #[default]
    Open,
    /// A task is working on it.
    InProgress,
    /// A proven fix was applied.
    Fixed,
    /// The user said no.
    Dismissed,
    /// The code or the measurement it came from has changed.
    Stale,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Finding {
    /// `<detector>:<key>`, stable between runs so status and history follow a finding around:
    /// `n-plus-one:shop/views.py::order_list`.
    pub id: String,
    /// The detector's kebab-case name.
    pub detector: String,
    /// One line, plain words, no jargon: "312 database queries where 2 would do".
    pub title: String,
    /// Two or three plain sentences: what happens, why it is slow, what the cure changes.
    pub summary: String,
    pub workload: String,
    /// The functions whose behaviour a fix must preserve: what gets recorded, replayed and timed.
    /// Outermost first.
    pub targets: Vec<SymbolRef>,
    pub locations: Vec<Location>,
    pub evidence: Vec<Evidence>,
    /// Share of the workload's wall time this finding touches (an upper bound on the saving).
    pub share: f64,
    pub estimate: Estimate,
    /// How much code a fix is likely to touch.
    pub effort: Level,
    /// How likely a fix is to change behaviour.
    pub risk: Level,
    /// The cures that apply, the recommended one first.
    pub plays: Vec<PlayKind>,
    /// What stands in the way of the recommended cure, if anything.
    pub blockers: Vec<String>,
    pub status: FindingStatus,
}

impl Finding {
    pub fn play(&self) -> Option<PlayKind> {
        self.plays.first().copied()
    }

    /// The order findings are listed in: expected saving first, cheaper and safer breaking ties.
    pub fn score(&self) -> f64 {
        let confidence = match self.estimate.confidence {
            Level::Low => 0.6,
            Level::Medium => 0.85,
            Level::High => 1.0,
        };
        let cost = match (self.effort, self.risk) {
            (Level::Low, Level::Low) => 1.0,
            (Level::High, _) | (_, Level::High) => 0.8,
            _ => 0.9,
        };
        self.estimate.mid() * confidence * cost
    }
}

/// The estimate for a set of findings taken together: what the run would cost if all were fixed.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Plan {
    pub workload: String,
    pub wall_s: f64,
    /// Findings in the order to fix them.
    pub findings: Vec<String>,
    /// Combined saving as a share of wall time. Overlapping findings are not counted twice.
    pub low: f64,
    pub high: f64,
    /// Share of the run no finding touches (time outside the project's reach).
    pub untouchable: f64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plays_have_stable_names() {
        for p in PlayKind::ALL {
            assert_eq!(PlayKind::from_id(p.id()), Some(p));
            assert_eq!(serde_json::to_string(&p).unwrap(), format!("\"{}\"", p.id()));
        }
        assert_eq!(PlayKind::from_id("nope"), None);
    }

    #[test]
    fn bigger_surer_cheaper_first() {
        let f = |low, high, confidence, effort| Finding {
            estimate: Estimate { low, high, confidence, basis: String::new() },
            effort,
            ..Finding::default()
        };
        assert!(f(0.3, 0.5, Level::High, Level::Low).score() > f(0.3, 0.5, Level::Low, Level::Low).score());
        assert!(f(0.3, 0.5, Level::High, Level::Low).score() > f(0.3, 0.5, Level::High, Level::High).score());
        assert!(f(0.1, 0.2, Level::High, Level::Low).score() < f(0.3, 0.5, Level::Medium, Level::Medium).score());
    }
}
