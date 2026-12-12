//! Finding the project's source files.

use anyhow::{Context, Result};
use fa_core::fault::Fault;
use fa_core::lang::Language;
use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use rayon::prelude::*;
use std::path::{Path, PathBuf};

/// Folders that never hold the project's own source, at any depth.
pub(crate) const SKIP_DIRS: &[&str] = &[
    ".git",
    ".fast",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    ".next",
    "coverage",
    "target",
    "vendor",
    "site-packages",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
];

/// Files above this size are generated or data, not source.
pub(crate) const MAX_FILE_BYTES: u64 = 1_500_000;
/// A line longer than this many characters means minified or generated code.
pub(crate) const MAX_LINE_CHARS: usize = 5_000;

/// What to index.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IndexOptions {
    /// Globs on project-relative paths (`src/**`, `*.py`): when not empty, only matching files are indexed.
    /// A folder name (`src`) means everything under it.
    pub include: Vec<String>,
    /// Globs on project-relative paths: matching files are left out.
    pub exclude: Vec<String>,
    /// The languages to index; empty means all of them.
    pub languages: Vec<Language>,
}

/// A source file found on disk.
#[derive(Debug, Clone)]
pub(crate) struct Candidate {
    pub rel: String,
    pub abs: PathBuf,
    pub language: Language,
}

fn globs(patterns: &[String], what: &str) -> Result<Option<GlobSet>> {
    if patterns.is_empty() {
        return Ok(None);
    }
    let mut b = GlobSetBuilder::new();
    for p in patterns {
        let p = fa_core::norm_path(p.trim());
        let p = p.trim_end_matches('/');
        if p.is_empty() {
            continue;
        }
        for variant in [p.to_string(), format!("{p}/**")] {
            let g = Glob::new(&variant).map_err(|e| {
                anyhow::Error::new(
                    Fault::usage("bad-glob", format!("`{p}` is not a valid pattern in {what}: {e}"))
                        .hint("Use patterns like `src/**` or `*.py`."),
                )
            })?;
            b.add(g);
        }
    }
    Ok(Some(b.build().with_context(|| format!("building the {what} patterns"))?))
}

pub(crate) fn is_declaration_or_stub(rel: &str) -> bool {
    let low = rel.to_ascii_lowercase();
    low.ends_with(".d.ts") || low.ends_with(".d.mts") || low.ends_with(".d.cts") || low.ends_with(".pyi")
}

fn is_minified_name(rel: &str) -> bool {
    let low = rel.to_ascii_lowercase();
    low.ends_with(".min.js") || low.ends_with(".min.mjs") || low.ends_with(".min.cjs")
}

/// True when some line is longer than [`MAX_LINE_CHARS`] characters (a CRLF line end does not count):
/// minified or generated code.
pub(crate) fn has_long_line(bytes: &[u8]) -> bool {
    bytes.split(|b| *b == b'\n').any(|l| {
        let l = l.strip_suffix(b"\r").unwrap_or(l);
        // Characters never outnumber bytes, so only a line that is long in bytes needs counting.
        l.len() > MAX_LINE_CHARS && String::from_utf8_lossy(l).chars().count() > MAX_LINE_CHARS
    })
}

/// Walks the project and returns the source files that match the options (before looking inside them).
pub(crate) fn walk(root: &Path, opts: &IndexOptions) -> Result<Vec<Candidate>> {
    if !root.is_dir() {
        return Err(anyhow::Error::new(
            Fault::usage("no-such-folder", format!("`{}` is not a folder", root.display()))
                .hint("Run the command from the project folder, or pass the right path."),
        ));
    }
    let include = globs(&opts.include, "include")?;
    let exclude = globs(&opts.exclude, "exclude")?;
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .ignore(true)
        .parents(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            let is_dir = e.file_type().is_some_and(|t| t.is_dir());
            !(is_dir && e.file_name().to_str().is_some_and(|n| SKIP_DIRS.contains(&n)))
        })
        .build();
    let mut out = Vec::new();
    for entry in walker {
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Ok(rel_path) = entry.path().strip_prefix(root) else { continue };
        let rel = fa_core::norm_path(&rel_path.to_string_lossy());
        let Some(language) = Language::from_path(&rel) else { continue };
        if is_declaration_or_stub(&rel) || is_minified_name(&rel) {
            continue;
        }
        if !opts.languages.is_empty() && !opts.languages.contains(&language) {
            continue;
        }
        if include.as_ref().is_some_and(|g| !g.is_match(&rel)) || exclude.as_ref().is_some_and(|g| g.is_match(&rel)) {
            continue;
        }
        if entry.metadata().is_ok_and(|m| m.len() > MAX_FILE_BYTES) {
            continue;
        }
        out.push(Candidate { rel, abs: entry.path().to_path_buf(), language });
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    Ok(out)
}

/// The project's source files, relative to `root`, with forward slashes, sorted.
///
/// Honours `.gitignore`; always skips `.git`, `.fast`, `node_modules`, virtual environments,
/// caches, build output (`dist`, `build`, `target`, `.next`, `coverage`) and `vendor`; leaves out
/// declaration files (`*.d.ts`), Python stubs (`*.pyi`), minified files (`*.min.js`, or any file with
/// a line longer than 5,000 characters) and files over 1.5 MB. `include` and `exclude` are globs.
pub fn discover(root: &Path, opts: &IndexOptions) -> Result<Vec<String>> {
    let found = walk(root, opts)?;
    let mut kept: Vec<String> = found
        .par_iter()
        .filter(|c| std::fs::read(&c.abs).map(|b| !has_long_line(&b)).unwrap_or(true))
        .map(|c| c.rel.clone())
        .collect();
    kept.sort();
    Ok(kept)
}
