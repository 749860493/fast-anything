//! Does the candidate change the outside world the way the original does?
//!
//! While a program runs, the harness lists what it sends out: SQL that changes data, web requests
//! that are not reads, mail, subprocesses, files written (see [`fa_core::protocol::OutsideWrite`]).
//! A faster program may ask fewer questions, but it must do the same writes. They are compared as a
//! bag: how often each (kind, key, content) happened, never the order.
//!
//! Two or more runs of the original show what varies by itself. A write whose content differs from
//! run to run (a timestamp in an `INSERT`) is compared by how often it happened; one that happens a
//! different number of times from run to run only has to happen.

use fa_core::profile::IoKind;
use fa_core::protocol::OutsideWrite;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Most lines [`WritesVerdict::lines`] holds.
const MAX_LINES: usize = 12;
/// Longest key shown in a line.
const KEY_CUT: usize = 100;

type Counts = BTreeMap<String, u64>;
type Key = (IoKind, String);

/// How exactly one kind of write is compared.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Expect {
    /// The same writes with the same content.
    Exact(Counts),
    /// The content varies between runs: only how often it happens.
    Count(u64),
    /// How often it happens varies too: at least once, or not at all when some run had none.
    Presence { optional: bool, least: u64 },
}

/// What the original does to the outside world, learned from its runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteReference {
    keys: BTreeMap<Key, Expect>,
    /// How many writes each run of the original made beyond what its probe listed.
    dropped: Vec<u64>,
}

/// One kind of write that happened a different number of times (or with other content).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteDelta {
    /// What kind of write.
    pub kind: IoKind,
    /// What it was (the statement, the request, the program, the file), as the harness normalises it.
    pub key: String,
    /// How often the original did it.
    pub expected: u64,
    /// How often the candidate did it.
    pub got: u64,
}

/// What comparing the candidate's writes with the original's found.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct WritesVerdict {
    /// True when the candidate does the same writes as the original.
    pub same: bool,
    /// Writes the candidate did fewer times than the original.
    pub missing: Vec<WriteDelta>,
    /// Writes the candidate did more times than the original, or that the original never did.
    pub unexpected: Vec<WriteDelta>,
    /// Writes done as often as the original, but with other content.
    pub changed: Vec<WriteDelta>,
    /// How many kinds of write vary between runs of the original, and so were compared loosely.
    pub loose_keys: u32,
    /// How many writes the probe counted but did not list (the same in every run, and so not
    /// compared one by one). Zero when everything was listed.
    pub unlisted: u64,
    /// What is wrong, in at most 12 plain sentences, the most serious first.
    pub lines: Vec<String>,
}

fn bag(writes: &[OutsideWrite]) -> BTreeMap<Key, Counts> {
    let mut out: BTreeMap<Key, Counts> = BTreeMap::new();
    for w in writes {
        *out.entry((w.kind, w.key.clone())).or_default().entry(w.digest.clone()).or_insert(0) += 1;
    }
    out
}

fn total(counts: &Counts) -> u64 {
    counts.values().sum()
}

impl WriteReference {
    /// Learns what the original does from the writes of each of its runs.
    ///
    /// For each (kind, key): when every run did the same writes with the same content, the
    /// candidate must too. When the content differs from run to run but the count is always the same,
    /// only the count is compared. When the count differs as well, the candidate only has to do it
    /// at least once (or not at all, if some run did not).
    pub fn new(base_runs: &[&[OutsideWrite]]) -> WriteReference {
        let runs: Vec<BTreeMap<Key, Counts>> = base_runs.iter().map(|r| bag(r)).collect();
        let mut keys: BTreeMap<Key, Expect> = BTreeMap::new();
        let all: std::collections::BTreeSet<&Key> = runs.iter().flat_map(BTreeMap::keys).collect();
        let empty = Counts::new();
        for key in all {
            let per_run: Vec<&Counts> = runs.iter().map(|r| r.get(key).unwrap_or(&empty)).collect();
            let expect = if per_run.iter().all(|c| **c == *per_run[0]) {
                Expect::Exact(per_run[0].clone())
            } else {
                let counts: Vec<u64> = per_run.iter().map(|c| total(c)).collect();
                if counts.iter().all(|c| *c == counts[0]) {
                    Expect::Count(counts[0])
                } else {
                    let least = counts.iter().copied().min().unwrap_or(0);
                    Expect::Presence { optional: least == 0, least }
                }
            };
            keys.insert(key.clone(), expect);
        }
        WriteReference { keys, dropped: Vec::new() }
    }

    /// Records how many writes each run of the original made beyond the ones its probe listed
    /// (`ProbeReport::writes_dropped`, in the order of the runs given to [`WriteReference::new`]).
    /// The writes that were not listed cannot be compared one by one, so [`Self::compare_counted`]
    /// asks that the candidate left out exactly as many.
    pub fn with_dropped(mut self, per_run: &[u64]) -> WriteReference {
        self.dropped = per_run.to_vec();
        self
    }

    /// Whether the original writes anything at all.
    pub fn any(&self) -> bool {
        self.keys.values().any(|e| match e {
            Expect::Exact(c) => !c.is_empty(),
            Expect::Count(n) => *n > 0,
            Expect::Presence { .. } => true,
        })
    }

    /// Compares what the candidate wrote. The order of the writes never matters.
    pub fn compare(&self, candidate: &[OutsideWrite]) -> WritesVerdict {
        self.compare_counted(candidate, 0)
    }

    /// Like [`Self::compare`], for a probe that listed only the first writes and counted the rest
    /// (`candidate_dropped`). The listed writes are compared as usual. The ones that were only
    /// counted cannot be, so they must be as many as in every run of the original (see
    /// [`Self::with_dropped`]); when they are not, or the original's runs disagree, the candidate
    /// is not the same, and the verdict says so.
    pub fn compare_counted(&self, candidate: &[OutsideWrite], candidate_dropped: u64) -> WritesVerdict {
        let theirs = bag(candidate);
        let mut verdict = WritesVerdict::default();
        let empty = Counts::new();
        let all: std::collections::BTreeSet<&Key> = self.keys.keys().chain(theirs.keys()).collect();
        for key in all {
            let got = theirs.get(key).unwrap_or(&empty);
            let got_total = total(got);
            let delta = |expected: u64| WriteDelta { kind: key.0, key: key.1.clone(), expected, got: got_total };
            match self.keys.get(key) {
                None => {
                    if got_total > 0 {
                        verdict.unexpected.push(delta(0));
                    }
                }
                Some(Expect::Exact(want)) => {
                    let want_total = total(want);
                    match got_total.cmp(&want_total) {
                        std::cmp::Ordering::Less => verdict.missing.push(delta(want_total)),
                        std::cmp::Ordering::Greater => verdict.unexpected.push(delta(want_total)),
                        std::cmp::Ordering::Equal if got != want => verdict.changed.push(delta(want_total)),
                        std::cmp::Ordering::Equal => {}
                    }
                }
                Some(Expect::Count(want_total)) => {
                    verdict.loose_keys += 1;
                    match got_total.cmp(want_total) {
                        std::cmp::Ordering::Less => verdict.missing.push(delta(*want_total)),
                        std::cmp::Ordering::Greater => verdict.unexpected.push(delta(*want_total)),
                        std::cmp::Ordering::Equal => {}
                    }
                }
                Some(Expect::Presence { optional, least }) => {
                    verdict.loose_keys += 1;
                    if !optional && got_total == 0 {
                        verdict.missing.push(delta(*least));
                    }
                }
            }
        }
        verdict.same = verdict.missing.is_empty() && verdict.unexpected.is_empty() && verdict.changed.is_empty();
        verdict.lines = sentences(&verdict);
        let base_dropped = self.dropped.first().copied().unwrap_or(0);
        if candidate_dropped > 0 || self.dropped.iter().any(|d| *d > 0) {
            verdict.unlisted = candidate_dropped;
            if self.dropped.iter().any(|d| *d != base_dropped) || candidate_dropped != base_dropped {
                verdict.same = false;
                let line = if self.dropped.iter().any(|d| *d != base_dropped) {
                    "the runs of the original made different numbers of writes beyond the ones listed".to_string()
                } else {
                    format!(
                        "the original made {base_dropped} more writes than were listed, the candidate {candidate_dropped}"
                    )
                };
                verdict.lines.truncate(MAX_LINES - 1);
                verdict.lines.push(line);
            }
        }
        verdict
    }
}

fn times(n: u64) -> String {
    if n == 1 { "once".to_string() } else { format!("{n} times") }
}

fn shown(key: &str) -> String {
    let flat: String = key.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    if flat.chars().count() <= KEY_CUT {
        flat
    } else {
        format!("{}…", flat.chars().take(KEY_CUT - 1).collect::<String>())
    }
}

fn verb(kind: IoKind) -> &'static str {
    match kind {
        IoKind::Sql => "ran",
        IoKind::Http => "sent",
        IoKind::FileWrite => "wrote to",
        IoKind::Subprocess => "started",
        IoKind::FileRead => "read",
        IoKind::Sleep | IoKind::Lock | IoKind::Other => "did",
    }
}

fn sentences(verdict: &WritesVerdict) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for d in &verdict.missing {
        let what = format!("{} {}", verb(d.kind), shown(&d.key));
        all.push(if d.got == 0 {
            format!("the original {what} {}, the candidate never", times(d.expected))
        } else {
            format!("the original {what} {}, the candidate only {}", times(d.expected), times(d.got))
        });
    }
    for d in &verdict.unexpected {
        let what = format!("{} {}", verb(d.kind), shown(&d.key));
        all.push(if d.expected == 0 {
            format!("the candidate {what} {}, the original never", times(d.got))
        } else {
            format!("the original {what} {}, the candidate {}", times(d.expected), times(d.got))
        });
    }
    for d in &verdict.changed {
        let what = format!("{} {}", verb(d.kind), shown(&d.key));
        all.push(format!("both {what} {}, but with different content", times(d.got)));
    }
    if all.len() > MAX_LINES {
        let more = all.len() - (MAX_LINES - 1);
        all.truncate(MAX_LINES - 1);
        all.push(format!("and {more} more writes differ"));
    }
    all
}

#[cfg(test)]
mod tests;
