//! Does a run print and write what the original does?
//!
//! What a program prints and writes is compared against what the original itself does, not
//! against one recording of it. Two runs of the original show what varies by itself (a timestamp,
//! a duration, a random id); that is left out, and everything else must match.
//!
//! - **Text** ([`Reference`]): the output of two or more runs of the original, lined up. A line
//!   that is the same in every run must match exactly. A line that changes between runs becomes a
//!   pattern: the pieces that are the same in every run must match and only the pieces that
//!   changed may vary, so a changed time is let through and a changed word is not.
//! - **Files** ([`OutputSet`], [`collect`], [`compare_outputs`]): the files a run leaves behind, by
//!   path and content hash, with copies kept so they can be read again after the tree has moved on.
//!   A SQLite file is compared by what it holds, never by its bytes (see [`crate::dbstate`]).

use crate::dbstate;
use anyhow::Context as _;
use fa_core::Fault;
use regex::Regex;
use serde::{Deserialize, Serialize};
use similar::{Algorithm, DiffOp, capture_diff_slices_deadline};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Longest diff text returned, in lines.
const DIFF_LINES: usize = 40;
/// Context lines around a change in a diff.
const CONTEXT: usize = 2;
/// Largest file copied by [`collect`].
const SAVE_LIMIT: u64 = 64 * 1024 * 1024;
/// Largest file compared as text when it varies between runs.
const TEXT_LIMIT: u64 = 4 * 1024 * 1024;
/// The most slots tried against lines while reading a candidate, so that an output that varies
/// everywhere cannot make the referee spin.
const MATCH_BUDGET: u64 = 50_000_000;
/// Most lines of either side that are lined up in full; a longer output gets its first difference.
const ALIGN_LIMIT: usize = 20_000;
/// The longest time spent lining up two outputs.
const ALIGN_TIME: Duration = Duration::from_secs(5);
/// Folders that are never part of what a run wrote.
const SKIPPED_DIRS: [&str; 3] = [".git", ".fast", ".fast-task"];

// -------------------------------------------------------------------------------------- text

/// One piece of a line that may vary.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Piece {
    /// The token must be exactly this.
    Exact(String),
    /// Any one token.
    Anything,
    /// Any number-like token (it starts with a digit): a duration or a time that was the same in
    /// every run by chance, on a line that varies.
    Number,
}

impl Piece {
    fn accepts(&self, token: &str) -> bool {
        match self {
            Piece::Exact(text) => text == token,
            Piece::Anything => true,
            Piece::Number => token.starts_with(|c: char| c.is_ascii_digit()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Matcher {
    /// The whole line, exactly.
    Exact(String),
    /// A line cut into tokens, some of which may be anything.
    Pattern(Vec<Piece>),
    /// Any line at all (the runs disagreed on how many tokens it has).
    Any,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Slot {
    matcher: Matcher,
    /// May be missing from the output (some runs of the original did not print it).
    optional: bool,
    /// The line as the first run that has it printed it.
    shown: String,
}

impl Slot {
    fn matches(&self, line: &str) -> bool {
        match &self.matcher {
            Matcher::Exact(text) => text == line,
            Matcher::Any => true,
            Matcher::Pattern(pieces) => {
                let tokens = tokens(line);
                tokens.len() == pieces.len() && pieces.iter().zip(&tokens).all(|(piece, token)| piece.accepts(token))
            }
        }
    }

    fn is_loose(&self) -> bool {
        self.optional || !matches!(self.matcher, Matcher::Exact(_))
    }
}

/// A line cut into tokens. A number is one token with everything that belongs to it: its decimal
/// part, the groups of a time or a date (`0.52`, `12:34:56`, `2026-12-11`) and the letters stuck to
/// it (`s`, `ms`, `MB`). Any other run of letters and digits is one token, and every other
/// character is a token on its own.
fn tokens(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(c) = line[at..].chars().next() {
        let mut end = at + c.len_utf8();
        if c.is_ascii_digit() {
            end = skip_digits(line, end);
            loop {
                let mut next = line[end..].chars();
                let joined = match (next.next(), next.next()) {
                    (Some('.' | ':' | '-'), Some(d)) => d.is_ascii_digit(),
                    _ => false,
                };
                if !joined {
                    break;
                }
                end = skip_digits(line, end + 1);
            }
            end = skip_word(line, end);
        } else if c.is_alphanumeric() {
            end = skip_word(line, end);
        }
        out.push(&line[at..end]);
        at = end;
    }
    out
}

fn skip_digits(line: &str, from: usize) -> usize {
    from + line[from..].chars().take_while(char::is_ascii_digit).count()
}

fn skip_word(line: &str, from: usize) -> usize {
    from + line[from..].chars().take_while(|c| c.is_alphanumeric()).map(char::len_utf8).sum::<usize>()
}

/// Whether a token is a decimal number, a time or a date: the kind of value that changes from one
/// run to the next without anything being wrong.
fn is_measure(token: &str) -> bool {
    token.starts_with(|c: char| c.is_ascii_digit()) && token.contains(['.', ':', '-'])
}

/// The lines of `text` (CRLF read as LF, the lines that match an ignore pattern dropped) and
/// whether it ends with a line break.
fn normalise(text: &str, ignore: &[Regex]) -> (Vec<String>, bool) {
    let text = text.replace("\r\n", "\n");
    let ends_with_newline = text.is_empty() || text.ends_with('\n');
    let mut lines: Vec<&str> = text.split('\n').collect();
    if ends_with_newline {
        lines.pop();
    }
    let kept = lines.into_iter().filter(|l| !ignore.iter().any(|re| re.is_match(l))).map(str::to_string).collect();
    (kept, ends_with_newline)
}

fn compile(patterns: &[String]) -> anyhow::Result<Vec<Regex>> {
    patterns
        .iter()
        .map(|p| {
            Regex::new(p).map_err(|e| {
                anyhow::Error::new(
                    Fault::usage(
                        "bad-config",
                        format!("the output ignore pattern `{p}` is not a valid regular expression: {e}"),
                    )
                    .hint("fix the pattern in fast.toml, in the list of lines to ignore in the output"),
                )
            })
        })
        .collect()
}

/// Lines up two outputs. Past a time limit the diff gets coarser (a block replaced by a block)
/// instead of slower, so a huge output cannot hold the referee up.
fn align(old: &[&str], new: &[&str]) -> Vec<DiffOp> {
    capture_diff_slices_deadline(Algorithm::Myers, old, new, Some(Instant::now() + ALIGN_TIME))
}

/// A line of the merged runs: what each run that had it printed.
#[derive(Debug, Clone)]
struct Merged {
    versions: Vec<String>,
    present: usize,
}

fn merge_runs(runs: &[Vec<String>]) -> Vec<Merged> {
    let mut slots: Vec<Merged> = runs[0].iter().map(|l| Merged { versions: vec![l.clone()], present: 1 }).collect();
    for run in &runs[1..] {
        let rep: Vec<&str> = slots.iter().map(|s| s.versions[0].as_str()).collect();
        let new: Vec<&str> = run.iter().map(String::as_str).collect();
        let mut next: Vec<Merged> = Vec::with_capacity(slots.len());
        let pair = |slot: &Merged, line: &str| {
            let mut s = slot.clone();
            s.versions.push(line.to_string());
            s.present += 1;
            s
        };
        for op in align(&rep, &new) {
            match op {
                DiffOp::Equal { old_index, new_index, len } => {
                    for k in 0..len {
                        next.push(pair(&slots[old_index + k], new[new_index + k]));
                    }
                }
                DiffOp::Delete { old_index, old_len, .. } => {
                    next.extend(slots[old_index..old_index + old_len].iter().cloned())
                }
                DiffOp::Insert { new_index, new_len, .. } => {
                    for line in &new[new_index..new_index + new_len] {
                        next.push(Merged { versions: vec![(*line).to_string()], present: 1 });
                    }
                }
                DiffOp::Replace { old_index, old_len, new_index, new_len } => {
                    let both = old_len.min(new_len);
                    for k in 0..both {
                        next.push(pair(&slots[old_index + k], new[new_index + k]));
                    }
                    next.extend(slots[old_index + both..old_index + old_len].iter().cloned());
                    for line in &new[new_index + both..new_index + new_len] {
                        next.push(Merged { versions: vec![(*line).to_string()], present: 1 });
                    }
                }
            }
        }
        slots = next;
    }
    slots
}

fn slot_of(merged: &Merged, runs: usize) -> Slot {
    let first = &merged.versions[0];
    let optional = merged.present < runs;
    if merged.versions.iter().all(|v| v == first) {
        return Slot { matcher: Matcher::Exact(first.clone()), optional, shown: first.clone() };
    }
    let all: Vec<Vec<&str>> = merged.versions.iter().map(|v| tokens(v)).collect();
    let matcher = if all.iter().all(|t| t.len() == all[0].len()) {
        Matcher::Pattern(
            (0..all[0].len())
                .map(|i| match (all.iter().all(|t| t[i] == all[0][i]), is_measure(all[0][i])) {
                    (false, _) => Piece::Anything,
                    (true, true) => Piece::Number,
                    (true, false) => Piece::Exact(all[0][i].to_string()),
                })
                .collect(),
        )
    } else {
        Matcher::Any
    };
    Slot { matcher, optional, shown: first.clone() }
}

/// Where to look for the slot a line can fill, without trying every slot.
#[derive(Debug, Clone)]
struct SlotIndex {
    /// The slots that need an exact line, by line, in order.
    exact: HashMap<String, Vec<usize>>,
    /// The slots that are a pattern or any line, in order.
    loose: Vec<usize>,
    /// For each position, the first slot at or after it that must be read (the number of slots when
    /// every slot from there on is optional).
    required_from: Vec<usize>,
}

impl SlotIndex {
    fn new(slots: &[Slot]) -> SlotIndex {
        let mut exact: HashMap<String, Vec<usize>> = HashMap::new();
        let mut loose = Vec::new();
        for (at, slot) in slots.iter().enumerate() {
            match &slot.matcher {
                Matcher::Exact(text) => exact.entry(text.clone()).or_default().push(at),
                Matcher::Pattern(_) | Matcher::Any => loose.push(at),
            }
        }
        let mut required_from = vec![slots.len(); slots.len() + 1];
        for at in (0..slots.len()).rev() {
            required_from[at] = if slots[at].optional { required_from[at + 1] } else { at };
        }
        SlotIndex { exact, loose, required_from }
    }
}

/// What a program prints, learned from runs of the original.
#[derive(Debug, Clone)]
pub struct Reference {
    slots: Vec<Slot>,
    index: SlotIndex,
    ignore: Vec<Regex>,
    /// Whether the runs ended with a line break: `None` when they did not agree.
    ends_with_newline: Option<bool>,
    stable: bool,
}

/// How a candidate's text compares with a [`Reference`].
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TextVerdict {
    /// Whether the candidate prints what the original prints, allowing what varies between runs.
    pub same: bool,
    /// How many lines of the reference are allowed to vary (a pattern, any line, or optional).
    pub loose_lines: u32,
    /// A short unified diff of the first differences against the first run (at most 40 lines);
    /// empty when `same`.
    pub diff: String,
}

impl Reference {
    /// Learns what the output looks like from `runs`, the output of two or more runs of the
    /// original (with one run every line must match exactly). CRLF counts as LF. Lines matching
    /// one of the `ignore_lines` regular expressions are dropped from every text first; a pattern
    /// that is not a regular expression is a `bad-config` fault naming it.
    ///
    /// The runs are lined up line by line. A line that is equal in every run must match exactly.
    /// A line that differs becomes a pattern of tokens. A token is a number with everything that
    /// belongs to it (`0.52s`, `12:34:56`, `2026-12-11`), another run of letters and digits, or a
    /// single other character. Tokens equal in every run must match, except that a decimal number, a
    /// time or a date that is equal in every run (by chance, with two runs) may be any number-like
    /// token; tokens that differ match any one token; and when the runs disagree on the number of
    /// tokens the line matches any line. So a faster run may print `0.31s` where the original
    /// printed `0.52s` and `0.53s`, but a whole number such as an item count must still be equal.
    /// Lines some runs have and others lack are optional. More runs give a better picture of what
    /// varies: with two, a token that varies only a little may look fixed.
    ///
    /// A candidate is read in time that grows with the length of the output (optional blocks
    /// included). An output that varies on so many lines that deciding would take far too long is
    /// reported as different, with a sentence saying so.
    pub fn new(runs: &[&str], ignore_lines: &[String]) -> anyhow::Result<Reference> {
        anyhow::ensure!(!runs.is_empty(), "a reference needs at least one run of the original");
        let ignore = compile(ignore_lines)?;
        let normalised: Vec<(Vec<String>, bool)> = runs.iter().map(|r| normalise(r, &ignore)).collect();
        let lines: Vec<Vec<String>> = normalised.iter().map(|(l, _)| l.clone()).collect();
        let merged = merge_runs(&lines);
        let slots: Vec<Slot> = merged.iter().map(|m| slot_of(m, runs.len())).collect();
        let index = SlotIndex::new(&slots);
        let first_flag = normalised[0].1;
        let ends_with_newline = normalised.iter().all(|(_, f)| *f == first_flag).then_some(first_flag);
        let stable = ends_with_newline.is_some() && lines.iter().all(|l| *l == lines[0]);
        Ok(Reference { slots, index, ignore, ends_with_newline, stable })
    }

    /// Whether all the runs were identical.
    pub fn stable(&self) -> bool {
        self.stable
    }

    /// How many lines are allowed to vary: patterns, lines that match anything, optional lines.
    pub fn loose_lines(&self) -> u32 {
        u32::try_from(self.slots.iter().filter(|s| s.is_loose()).count()).unwrap_or(u32::MAX)
    }

    /// Reads `candidate` against the reference.
    pub fn compare(&self, candidate: &str) -> TextVerdict {
        let (lines, ends_with_newline) = normalise(candidate, &self.ignore);
        let ending_ok = self.ends_with_newline.is_none_or(|flag| flag == ends_with_newline);
        let loose_lines = self.loose_lines();
        let accepted = self.accepts(&lines);
        if ending_ok && accepted == Some(true) {
            return TextVerdict { same: true, loose_lines, diff: String::new() };
        }
        let mut diff = if accepted.is_none() {
            "the output varies so much between runs of the original that it cannot be lined up\n".to_string()
        } else {
            self.diff_against(&lines)
        };
        if !ending_ok {
            let (has, lacks) =
                if self.ends_with_newline == Some(true) { ("has", "does not") } else { ("does not have", "has") };
            diff.push_str(&format!("\\ the original {has} a line break at the end; the candidate {lacks}\n"));
        }
        TextVerdict { same: false, loose_lines, diff: cap_lines(&diff) }
    }

    /// Whether `lines` can be read as the slots in order, skipping optional ones. `None` when the
    /// output is so uneven that deciding would take too long.
    ///
    /// The places the next slot can be are kept as intervals `[from, to]`: from `from`, every slot
    /// before `to` is optional, so any of them may be the one the next line fills (and the earliest
    /// is the best choice: the later ones are reachable from it). Only the earliest slot a line
    /// fits, and `to` itself, have to be looked for.
    fn accepts(&self, lines: &[String]) -> Option<bool> {
        self.accepts_within(lines, MATCH_BUDGET)
    }

    fn accepts_within(&self, lines: &[String], budget: u64) -> Option<bool> {
        let total = self.slots.len();
        let optional = self.slots.iter().filter(|s| s.optional).count();
        if lines.len() > total || total - lines.len() > optional {
            return Some(false);
        }
        let index = &self.index;
        let mut work: u64 = 0;
        let mut reach: Vec<(usize, usize)> = vec![(0, index.required_from[0])];
        for line in lines {
            let exact = index.exact.get(line.as_str());
            let mut next: Vec<(usize, usize)> = Vec::with_capacity(reach.len() + 1);
            let mut push = |from: usize| {
                let interval = (from, index.required_from[from]);
                match next.last_mut() {
                    Some(last) if interval.0 <= last.1 => last.0 = last.0.min(interval.0),
                    _ => next.push(interval),
                }
            };
            for &(from, to) in &reach {
                let mut earliest = exact.and_then(|list| {
                    let at = list.partition_point(|&q| q < from);
                    list.get(at).copied().filter(|&q| q < to)
                });
                let first_loose = index.loose.partition_point(|&q| q < from);
                for &q in &index.loose[first_loose..] {
                    if q >= to || earliest.is_some_and(|best| q > best) {
                        break;
                    }
                    work += 1;
                    if self.slots[q].matches(line) {
                        earliest = Some(q);
                        break;
                    }
                }
                if let Some(q) = earliest {
                    push(q + 1);
                }
                if to < total {
                    work += 1;
                    if self.slots[to].matches(line) {
                        push(to + 1);
                    }
                }
            }
            if work > budget {
                return None;
            }
            if next.is_empty() {
                return Some(false);
            }
            reach = next;
        }
        Some(reach.iter().any(|&(_, to)| to == total))
    }

    /// For an output too long to line up in full: the first line that is not what the original
    /// prints, with the lines before it, in the shape of a one-hunk unified diff.
    fn first_difference(&self, lines: &[String]) -> String {
        let at = self
            .slots
            .iter()
            .zip(lines)
            .position(|(slot, line)| !slot.matches(line))
            .unwrap_or_else(|| self.slots.len().min(lines.len()));
        let from = at.saturating_sub(CONTEXT);
        let mut out = format!("--- original\n+++ candidate\n@@ line {} @@\n", at + 1);
        for slot in &self.slots[from..at] {
            out.push_str(&format!(" {}\n", slot.shown));
        }
        if let Some(slot) = self.slots.get(at) {
            out.push_str(&format!("-{}\n", slot.shown));
        }
        if let Some(line) = lines.get(at) {
            out.push_str(&format!("+{line}\n"));
        }
        out.push_str("(the output is too long to line up in full: only the first difference is shown)\n");
        out
    }

    /// The first differences, against the first run, as a unified diff.
    fn diff_against(&self, lines: &[String]) -> String {
        if self.slots.len() > ALIGN_LIMIT || lines.len() > ALIGN_LIMIT {
            return self.first_difference(lines);
        }
        let view: Vec<&str> = self.slots.iter().map(|s| s.shown.as_str()).collect();
        let cand: Vec<&str> = lines.iter().map(String::as_str).collect();
        let mut expected: Vec<Option<&str>> = view.iter().map(|l| Some(*l)).collect();
        let mut got: Vec<&str> = cand.clone();
        // what the reference lets vary is not a difference: show it as equal
        for op in align(&view, &cand) {
            match op {
                DiffOp::Replace { old_index, old_len, new_index, new_len } => {
                    let both = old_len.min(new_len);
                    for k in 0..both {
                        if self.slots[old_index + k].matches(cand[new_index + k]) {
                            got[new_index + k] = view[old_index + k];
                        }
                    }
                    for k in both..old_len {
                        if self.slots[old_index + k].optional {
                            expected[old_index + k] = None;
                        }
                    }
                }
                DiffOp::Delete { old_index, old_len, .. } => {
                    for k in 0..old_len {
                        if self.slots[old_index + k].optional {
                            expected[old_index + k] = None;
                        }
                    }
                }
                DiffOp::Equal { .. } | DiffOp::Insert { .. } => {}
            }
        }
        let old_text: String = expected.iter().flatten().map(|l| format!("{l}\n")).collect();
        let new_text: String = got.iter().map(|l| format!("{l}\n")).collect();
        let diff = similar::TextDiff::configure()
            .algorithm(Algorithm::Myers)
            .timeout(ALIGN_TIME)
            .diff_lines(&old_text, &new_text)
            .unified_diff()
            .context_radius(CONTEXT)
            .header("original", "candidate")
            .to_string();
        if diff.lines().count() <= 2 {
            return "the output differs from what the original prints\n".to_string();
        }
        diff
    }
}

/// At most [`DIFF_LINES`] lines, the last one saying how many were left out.
fn cap_lines(text: &str) -> String {
    let all: Vec<&str> = text.lines().collect();
    if all.len() <= DIFF_LINES {
        return all.join("\n");
    }
    let mut kept: Vec<String> = all[..DIFF_LINES - 1].iter().map(|l| (*l).to_string()).collect();
    kept.push(format!("… {} more lines", all.len() - (DIFF_LINES - 1)));
    kept.join("\n")
}

// -------------------------------------------------------------------------------------- files

/// One file a run wrote.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct OutputFile {
    /// Where it is, relative to the tree, with forward slashes.
    pub path: String,
    /// Its size in bytes.
    pub size: u64,
    /// Sixteen hex characters of the BLAKE3 hash of its bytes.
    pub hash: String,
    /// Whether it is a SQLite database (compared by content, not by bytes).
    pub sqlite: bool,
    /// Where a copy was kept, so the file can be read when the tree has moved on.
    pub saved: Option<PathBuf>,
}

/// The files a run wrote, sorted by path.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct OutputSet {
    /// The files.
    pub files: Vec<OutputFile>,
}

impl OutputSet {
    fn get(&self, path: &str) -> Option<&OutputFile> {
        self.files.binary_search_by(|f| f.path.as_str().cmp(path)).ok().map(|i| &self.files[i])
    }
}

/// The files under `tree` that match one of `globs` (patterns over the path relative to `tree`,
/// with forward slashes, as everywhere else: `out/*.csv`, `**/*.json`).
///
/// Links are never followed out of the tree, and `.git`, `.fast` and `.fast-task` are not looked
/// into. With `save_to`, every file of at most 64 MiB is copied there under its relative path (a
/// SQLite file with its log files), so that it can be compared later. When that folder lies inside
/// `tree` it is left out of what is collected.
pub fn collect(tree: &Path, globs: &[String], save_to: Option<&Path>) -> anyhow::Result<OutputSet> {
    let root = std::fs::canonicalize(tree).with_context(|| format!("could not read {}", tree.display()))?;
    // where copies are kept is never collected itself, wherever it lies
    let keep = match save_to {
        Some(folder) => {
            std::fs::create_dir_all(folder).with_context(|| format!("could not create {}", folder.display()))?;
            std::fs::canonicalize(folder).ok()
        }
        None => None,
    };
    let mut found: Vec<(String, PathBuf)> = Vec::new();
    let mut folders = vec![(tree.to_path_buf(), String::new())];
    while let Some((folder, prefix)) = folders.pop() {
        let entries = std::fs::read_dir(&folder).with_context(|| format!("could not read {}", folder.display()))?;
        for entry in entries {
            let entry = entry.with_context(|| format!("could not read {}", folder.display()))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let relative = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            let kind = entry.file_type().with_context(|| format!("could not read {}", entry.path().display()))?;
            let path = entry.path();
            if kind.is_dir() {
                let is_keep = keep.as_ref().is_some_and(|k| std::fs::canonicalize(&path).is_ok_and(|p| p == *k));
                if !SKIPPED_DIRS.contains(&name.as_str()) && !is_keep {
                    folders.push((path, relative));
                }
            } else if kind.is_symlink() {
                // a link counts when it is a file that lives inside the tree
                let inside = std::fs::canonicalize(&path)
                    .ok()
                    .is_some_and(|target| target.is_file() && target.starts_with(&root));
                if inside && globs.iter().any(|g| fa_sys::fs::glob_match(g, &relative)) {
                    found.push((relative, path));
                }
            } else if kind.is_file() && globs.iter().any(|g| fa_sys::fs::glob_match(g, &relative)) {
                found.push((relative, path));
            }
        }
    }
    found.sort();
    let mut files = Vec::with_capacity(found.len());
    for (relative, path) in found {
        let size = std::fs::metadata(&path).with_context(|| format!("could not read {}", path.display()))?.len();
        let hash = fa_sys::fs::hash_file(&path)?;
        let sqlite = dbstate::is_sqlite(&path);
        let saved = match save_to {
            Some(folder) if size <= SAVE_LIMIT => Some(save_copy(&path, &folder.join(&relative), sqlite)?),
            _ => None,
        };
        files.push(OutputFile { path: relative, size, hash, sqlite, saved });
    }
    Ok(OutputSet { files })
}

fn save_copy(from: &Path, to: &Path, with_logs: bool) -> anyhow::Result<PathBuf> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("could not create {}", parent.display()))?;
    }
    std::fs::copy(from, to).with_context(|| format!("could not copy {}", from.display()))?;
    if with_logs {
        for suffix in ["-wal", "-shm", "-journal"] {
            let (mut source, mut target) = (from.as_os_str().to_owned(), to.as_os_str().to_owned());
            source.push(suffix);
            target.push(suffix);
            let (source, target) = (PathBuf::from(source), PathBuf::from(target));
            if source.is_file() {
                std::fs::copy(&source, &target).with_context(|| format!("could not copy {}", source.display()))?;
            } else if target.exists() {
                let _ = std::fs::remove_file(&target);
            }
        }
    }
    Ok(to.to_path_buf())
}

/// One file where the candidate does not do what the original does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiff {
    /// The file, relative to the tree.
    pub path: String,
    /// What is wrong, in a plain sentence.
    pub problem: String,
}

/// What comparing the candidate's files with the original's found.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct OutputVerdict {
    /// The files that differ, sorted by path. Empty when the candidate is the same.
    pub diffs: Vec<FileDiff>,
    /// How many files were compared loosely, because they already vary between runs of the
    /// original (a file that is only sometimes written counts too).
    pub loose_files: u32,
}

impl OutputVerdict {
    /// Whether nothing differs.
    pub fn same(&self) -> bool {
        self.diffs.is_empty()
    }
}

fn not_kept(file: &OutputFile) -> anyhow::Error {
    anyhow::Error::new(
        Fault::new(
            "output-not-kept",
            format!("a copy of the output file {} was not kept, so it cannot be compared", file.path),
        )
        .hint("collect the output with a folder to keep copies in, and keep files under 64 MiB"),
    )
}

fn read_text(file: &OutputFile) -> anyhow::Result<Option<String>> {
    if file.size > TEXT_LIMIT {
        return Ok(None);
    }
    let path = file.saved.as_ref().ok_or_else(|| not_kept(file))?;
    let bytes = std::fs::read(path).with_context(|| format!("could not read {}", path.display()))?;
    Ok(String::from_utf8(bytes).ok())
}

fn first_text_difference(base: &str, candidate: &str) -> String {
    let (a, b) = (base.replace("\r\n", "\n"), candidate.replace("\r\n", "\n"));
    let (la, lb): (Vec<&str>, Vec<&str>) = (a.lines().collect(), b.lines().collect());
    let shorten = |s: &str| -> String {
        if s.chars().count() > 80 { format!("{}…", s.chars().take(79).collect::<String>()) } else { s.to_string() }
    };
    for i in 0..la.len().max(lb.len()) {
        match (la.get(i), lb.get(i)) {
            (Some(x), Some(y)) if x == y => {}
            (Some(x), Some(y)) => {
                return format!(
                    "line {}: the original has `{}`, the candidate has `{}`",
                    i + 1,
                    shorten(x),
                    shorten(y)
                );
            }
            (Some(x), None) => {
                return format!("the candidate stops at line {}; the original goes on with `{}`", i, shorten(x));
            }
            (None, Some(y)) => {
                return format!("the candidate goes on at line {} with `{}`; the original stops", i + 1, shorten(y));
            }
            (None, None) => {}
        }
    }
    "the line endings or the end of the file differ".to_string()
}

/// Compares what the candidate's run wrote with what the original's runs wrote.
///
/// `base_runs` holds one [`OutputSet`] per run of the original (two or more show what varies by
/// itself). A file that every run wrote and the candidate did not is missing; one the candidate
/// wrote and no run did is unexpected; one with other content is different. A file whose content
/// already differs between the runs is compared loosely: as text with a [`Reference`] when it is
/// UTF-8 text of at most 4 MiB, otherwise by presence only. A file only some runs wrote is compared
/// by presence only. A SQLite file is compared by content (see [`crate::dbstate`]), with the second
/// run as the control. `ignore_lines` are regular expressions for lines dropped from text files.
///
/// It is an error (a fault with code `output-not-kept`) when a file that has to be read was not
/// kept: a check that could not run is never a pass.
pub fn compare_outputs(
    base_runs: &[&OutputSet],
    candidate: &OutputSet,
    ignore_lines: &[String],
) -> anyhow::Result<OutputVerdict> {
    anyhow::ensure!(!base_runs.is_empty(), "there must be at least one run of the original to compare with");
    let runs = base_runs.len();
    let mut verdict = OutputVerdict::default();
    let paths: BTreeSet<&str> =
        base_runs.iter().flat_map(|r| r.files.iter()).chain(candidate.files.iter()).map(|f| f.path.as_str()).collect();
    for path in paths {
        let originals: Vec<&OutputFile> = base_runs.iter().filter_map(|r| r.get(path)).collect();
        let theirs = candidate.get(path);
        let problem = |text: &str| FileDiff { path: path.to_string(), problem: text.to_string() };
        match (originals.len(), theirs) {
            (0, Some(_)) => verdict.diffs.push(problem("the candidate writes this file and the original does not")),
            (n, None) if n == runs => {
                verdict.diffs.push(problem("the original writes this file and the candidate does not"))
            }
            (_, None) => verdict.loose_files += 1,
            (n, Some(_)) if n < runs => verdict.loose_files += 1,
            (_, Some(theirs)) => {
                let (found, loose) = compare_file(&originals, theirs, ignore_lines)?;
                verdict.loose_files += u32::from(loose);
                if let Some(text) = found {
                    verdict.diffs.push(problem(&text));
                }
            }
        }
    }
    Ok(verdict)
}

/// The problem with one file (if any) and whether it was compared loosely.
fn compare_file(
    originals: &[&OutputFile],
    theirs: &OutputFile,
    ignore_lines: &[String],
) -> anyhow::Result<(Option<String>, bool)> {
    let first = originals[0];
    if first.sqlite || theirs.sqlite {
        return compare_databases(originals, theirs);
    }
    let stable = originals.iter().all(|f| f.hash == first.hash);
    if stable && theirs.hash == first.hash {
        return Ok((None, false));
    }
    let text_ok = originals.iter().all(|f| f.size <= TEXT_LIMIT) && theirs.size <= TEXT_LIMIT;
    if stable && (ignore_lines.is_empty() || !text_ok) {
        let detail = match (read_text(first), read_text(theirs)) {
            (Ok(Some(a)), Ok(Some(b))) => first_text_difference(&a, &b),
            _ => format!("the original's file is {} bytes, the candidate's is {} bytes", first.size, theirs.size),
        };
        return Ok((Some(format!("different content: {detail}")), false));
    }
    if !text_ok {
        // too big to read as text: all that can be said is that it exists
        return Ok((None, !stable));
    }
    let mut texts = Vec::with_capacity(originals.len());
    for file in originals {
        match read_text(file)? {
            Some(text) => texts.push(text),
            None => {
                return Ok((
                    if stable { Some("different content: it is not text".to_string()) } else { None },
                    !stable,
                ));
            }
        }
    }
    let Some(candidate_text) = read_text(theirs)? else {
        return Ok((
            Some("different content: the original's file is text and the candidate's is not".to_string()),
            !stable,
        ));
    };
    let reference = Reference::new(&texts.iter().map(String::as_str).collect::<Vec<_>>(), ignore_lines)?;
    let verdict = reference.compare(&candidate_text);
    if verdict.same {
        return Ok((None, true));
    }
    let detail = verdict
        .diff
        .lines()
        .find(|l| (l.starts_with('-') || l.starts_with('+')) && !l.starts_with("---") && !l.starts_with("+++"))
        .map_or_else(|| "the content differs".to_string(), |l| format!("the first difference is `{}`", l.trim_end()));
    Ok((Some(format!("different content, even leaving out what varies between runs of the original: {detail}")), true))
}

fn compare_databases(originals: &[&OutputFile], theirs: &OutputFile) -> anyhow::Result<(Option<String>, bool)> {
    let first = originals[0];
    if first.sqlite != theirs.sqlite {
        let text = if first.sqlite {
            "the original's file is a SQLite database and the candidate's is not"
        } else {
            "the candidate's file is a SQLite database and the original's is not"
        };
        return Ok((Some(text.to_string()), false));
    }
    let read = |file: &OutputFile| -> anyhow::Result<dbstate::DbContent> {
        let path = file.saved.as_ref().ok_or_else(|| not_kept(file))?;
        dbstate::read(path)
    };
    let base = read(first)?;
    let candidate = read(theirs)?;
    let controls: Vec<dbstate::DbContent> = originals[1..].iter().map(|f| read(f)).collect::<anyhow::Result<_>>()?;
    // the most forgiving reading of the runs: whatever varies in any of them may vary
    let verdicts: Vec<dbstate::DbVerdict> = if controls.is_empty() {
        vec![dbstate::diff(&base, &candidate, None)]
    } else {
        controls.iter().map(|c| dbstate::diff(&base, &candidate, Some(c))).collect()
    };
    let best = verdicts.into_iter().min_by_key(|v| v.lines.len()).unwrap_or_default();
    let loose = !best.loose_tables.is_empty();
    if best.same {
        return Ok((None, loose));
    }
    let shown: Vec<&str> = best.lines.iter().take(3).map(String::as_str).collect();
    let more = best.lines.len().saturating_sub(3);
    let mut text = format!("different content: {}", shown.join("; "));
    if more > 0 {
        text.push_str(&format!("; and {more} more"));
    }
    Ok((Some(text), loose))
}

#[cfg(test)]
mod tests;
