//! Building the whole map, reusing what did not change.

use crate::discover::{Candidate, IndexOptions, has_long_line, walk};
use crate::facts::{EXTRACTOR_VERSION, Facts};
use crate::text::hash16;
use anyhow::Result;
use fa_core::graph::{FileIndex, Graph};
use fa_core::progress::Progress;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

/// What one [`build`] did.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct IndexReport {
    /// Source files in the map.
    pub files_total: usize,
    /// Files read and parsed this time (new or changed).
    pub files_parsed: usize,
    /// Files taken unchanged from the previous map.
    pub files_reused: usize,
    /// Files of the previous map that are gone (deleted, ignored or filtered out).
    pub files_removed: usize,
    /// Symbols in the map.
    pub symbols: usize,
    /// Paths of files with syntax errors; their index is best-effort.
    pub parse_errors: Vec<String>,
    /// Wall time of the whole build.
    pub seconds: f64,
}

/// The result of [`build`].
#[derive(Debug, Clone)]
pub struct Built {
    /// The new map, files sorted by path, imports and calls resolved.
    pub graph: Graph,
    /// Files that are new or changed since `previous`, sorted.
    pub changed: Vec<String>,
    /// Files of `previous` that are no longer in the map, sorted.
    pub removed: Vec<String>,
    /// The numbers.
    pub report: IndexReport,
}

enum Outcome {
    Reused(FileIndex),
    Parsed(FileIndex),
    Skipped(String),
}

/// Maps the project under `root`.
///
/// Every file whose content hash (16 hex characters of the blake3 hash of its bytes) is unchanged, and
/// whose index was made by this version of the extractors, is taken from `previous` without parsing it
/// again (an index from an older extractor is made again, so a better extractor is never held back by
/// a stored map); the others are parsed in parallel (one parser per
/// thread). Then every import and call is resolved again, because a change in one file can change the
/// meaning of a name in another.
pub fn build(root: &Path, opts: &IndexOptions, previous: &Graph, progress: &dyn Progress) -> Result<Built> {
    build_matching(root, opts, previous, progress, |_| true)
}

/// Limit parsing to selected project paths, keeping the same exclusions, symlink
/// handling and size limits as a full index. A partial graph cannot prove purity.
/// Previously indexed paths outside the selection are not removals.
pub fn build_matching(
    root: &Path,
    opts: &IndexOptions,
    previous: &Graph,
    progress: &dyn Progress,
    keep: impl Fn(&str) -> bool,
) -> Result<Built> {
    let started = Instant::now();
    progress.step("mapping the code");
    let mut candidates = walk(root, opts)?;
    let total = candidates.len();
    candidates.retain(|file| keep(&file.rel));
    let partial = candidates.len() < total;
    let active = previous.files.iter().filter(|file| keep(&file.path)).map(Cow::Borrowed);
    Ok(build_from(candidates, active, progress, started, partial))
}

/// Take ownership of disk-backed entries so a warm build never needs two
/// copies of the graph. The public in-memory API still borrows its input.
pub(crate) fn build_from<'a>(
    candidates: Vec<Candidate>,
    previous: impl Iterator<Item = Cow<'a, FileIndex>>,
    progress: &dyn Progress,
    started: Instant,
    partial: bool,
) -> Built {
    let total = candidates.len();
    let mut prev: HashMap<_, _> = previous.map(|file| (file.path.clone(), Some(file))).collect();
    let jobs: Vec<_> = candidates
        .into_iter()
        .map(|c| {
            let old = prev.get_mut(&c.rel).and_then(Option::take);
            (c, old)
        })
        .collect();
    let done = AtomicUsize::new(0);
    let outcomes: Vec<Outcome> = jobs
        .into_par_iter()
        .map(|(c, old)| {
            let outcome = match std::fs::read(&c.abs) {
                Err(e) => Outcome::Skipped(format!("skipped {}: {e}", c.rel)),
                Ok(bytes) => {
                    let hash = hash16(&bytes);
                    match old {
                        Some(old)
                            if old.hash == hash
                                && old.language == c.language
                                && Facts::version_of(&old.imports) == Some(EXTRACTOR_VERSION) =>
                        {
                            Outcome::Reused(old.into_owned())
                        }
                        _ if has_long_line(&bytes) => Outcome::Skipped(String::new()),
                        _ => {
                            let text = String::from_utf8_lossy(&bytes);
                            Outcome::Parsed(crate::index_hashed(c.rel, &text, c.language, hash))
                        }
                    }
                }
            };
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            if n.is_multiple_of(64) || n == total {
                progress.tick(n as u64, total as u64);
            }
            outcome
        })
        .collect();

    let mut files: Vec<FileIndex> = Vec::with_capacity(total);
    let mut changed: Vec<String> = Vec::new();
    let mut reused = 0usize;
    for o in outcomes {
        match o {
            Outcome::Reused(f) => {
                reused += 1;
                files.push(f);
            }
            Outcome::Parsed(f) => {
                changed.push(f.path.clone());
                files.push(f);
            }
            Outcome::Skipped(msg) => {
                if !msg.is_empty() {
                    progress.warn(&msg);
                }
            }
        }
    }
    // The walk is sorted and the parallel collection preserves its order.
    for file in &files {
        prev.remove(&file.path);
    }
    let mut removed: Vec<String> = prev.into_keys().collect();
    removed.sort();

    progress.detail("connecting imports and calls");
    let mut graph = Graph { files };
    crate::resolve::link(&mut graph, partial);

    let symbols: usize = graph.files.iter().map(|f| f.symbols.len()).sum();
    let parse_errors: Vec<String> = graph.files.iter().filter(|f| f.parse_errors > 0).map(|f| f.path.clone()).collect();
    let report = IndexReport {
        files_total: graph.files.len(),
        files_parsed: changed.len(),
        files_reused: reused,
        files_removed: removed.len(),
        symbols,
        parse_errors,
        seconds: started.elapsed().as_secs_f64(),
    };
    progress.done(&format!("{} files, {} symbols", report.files_total, report.symbols));
    Built { graph, changed, removed, report }
}
