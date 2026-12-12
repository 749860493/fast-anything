//! A task: one finding being fixed. It owns isolated copies of the project (attempts), the recorded
//! calls the fix is judged against, and in the end the proof that one attempt deserves to be kept.

use crate::capture::CaptureInfo;
use crate::finding::{Finding, PlayKind};
use crate::proof::Proof;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TaskStatus {
    /// Attempts are being made or awaited.
    #[default]
    Open,
    /// An attempt passed every check and measurably won.
    Proven,
    /// Its branch and write-up were produced.
    Delivered,
    /// Merged into the user's branch.
    Applied,
    /// Given up: no attempt was kept, or the user dropped it.
    Abandoned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AttemptStatus {
    /// The copy exists; nobody has worked in it yet.
    #[default]
    Created,
    /// An agent is editing it.
    Working,
    /// The referee is judging it.
    Judging,
    /// It passed and won.
    Kept,
    /// It failed a check or didn't measurably win.
    Dropped,
    /// The agent or the tooling broke before there was anything to judge.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct DiffStat {
    pub files: u32,
    pub insertions: u32,
    pub deletions: u32,
    /// Paths changed, relative to the project root.
    pub paths: Vec<String>,
}

/// What an agent may touch.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Scope {
    /// Globs the fix may edit or create. Empty means anywhere not protected.
    pub editable: Vec<String>,
    /// Globs the referee restores before judging: tests, `fast.toml`, lock files, the recordings.
    pub protected: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Attempt {
    /// 1-based, unique within the task.
    pub n: u32,
    /// The isolated copy (a git worktree), absolute.
    pub worktree: String,
    /// `fast/<task>/a<n>`.
    pub branch: String,
    /// Who worked on it: `claude`, `codex`, a custom command, or `manual` when a person or an
    /// agent driving the MCP tools did.
    pub agent: String,
    /// The approach this attempt was asked to take, when several were started with different ones.
    pub angle: Option<String>,
    pub status: AttemptStatus,
    /// Times it was sent back with feedback.
    pub rounds: u32,
    /// The commit holding the candidate, once there is something to judge.
    pub head: Option<String>,
    pub diff: Option<DiffStat>,
    /// The latest verdict on it.
    pub proof: Option<Proof>,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    /// Seconds of agent time spent.
    pub agent_s: f64,
    /// The agent's transcript, absolute.
    pub log: Option<String>,
    /// Why it failed or was dropped, in one sentence.
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Task {
    /// `t` and a short number, unique in the project: `t7`.
    pub id: String,
    /// The finding as it was when the task started.
    pub finding: Finding,
    pub play: PlayKind,
    pub workload: String,
    /// The commit every attempt starts from and is compared with.
    pub base_commit: String,
    /// The branch the user was on, to merge back into.
    pub base_branch: Option<String>,
    pub status: TaskStatus,
    pub scope: Scope,
    pub capture: Option<CaptureInfo>,
    pub attempts: Vec<Attempt>,
    /// The attempt that won, by `n`.
    pub best: Option<u32>,
    /// The branch `deliver` produced.
    pub delivered_branch: Option<String>,
    /// The commit `apply` created on the user's branch, so `undo` can revert exactly it.
    pub applied_commit: Option<String>,
    pub created_ms: u64,
    pub updated_ms: u64,
}

impl Task {
    pub fn attempt(&self, n: u32) -> Option<&Attempt> {
        self.attempts.iter().find(|a| a.n == n)
    }

    pub fn attempt_mut(&mut self, n: u32) -> Option<&mut Attempt> {
        self.attempts.iter_mut().find(|a| a.n == n)
    }

    pub fn best_attempt(&self) -> Option<&Attempt> {
        self.best.and_then(|n| self.attempt(n))
    }

    pub fn next_attempt_number(&self) -> u32 {
        self.attempts.iter().map(|a| a.n).max().unwrap_or(0) + 1
    }
}

/// What a play hands to whoever does the work.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Brief {
    /// The whole assignment, as Markdown. Self-contained: an agent with no other context can act
    /// on it.
    pub task_md: String,
    /// Other files to put next to it, as `(name, content)`.
    pub files: Vec<(String, String)>,
}

/// The folder inside an attempt's worktree that holds the brief, the visible cases and the
/// referee's feedback. It is never part of the candidate's diff.
pub const TASK_DIR: &str = ".fast-task";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attempts_are_found_by_number() {
        let mut t = Task::default();
        assert_eq!(t.next_attempt_number(), 1);
        t.attempts.push(Attempt { n: 1, ..Attempt::default() });
        t.attempts.push(Attempt { n: 4, ..Attempt::default() });
        assert_eq!(t.next_attempt_number(), 5);
        t.best = Some(4);
        assert_eq!(t.best_attempt().unwrap().n, 4);
        t.attempt_mut(1).unwrap().status = AttemptStatus::Dropped;
        assert_eq!(t.attempt(1).unwrap().status, AttemptStatus::Dropped);
        assert_eq!(serde_json::to_string(&TaskStatus::Proven).unwrap(), "\"proven\"");
    }
}
