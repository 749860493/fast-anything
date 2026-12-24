//! Per-project, replaceable source metadata. A miss costs a parse, never a scan.
//!
//! The file contains one JSON FileIndex per line followed by a BLAKE3 checksum.
//! The checksum includes the format, extractor, project and scope. Verify it
//! before decoding. No cached path is ever passed to the filesystem.

use crate::build::{Built, build_from};
use crate::discover::{IndexOptions, walk_selected};
use crate::facts::{EXTRACTOR_VERSION, Facts};
use anyhow::{Result, ensure};
use fa_core::{Progress, graph::FileIndex};
use rayon::prelude::*;
use serde::Serialize;
use std::borrow::Cow;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tempfile::NamedTempFile;

const FORMAT: &[u8] = b"fa-graph/v1";
const MAX_BYTES: usize = 128 * 1024 * 1024;
const MAX_FILES: usize = 100_000;

/// Quick scans index observed sources and nearby package entry points.
/// They never evict a complete map.
#[derive(Debug, Clone, Copy)]
pub enum Scope<'a> {
    Full,
    Observed(&'a HashSet<&'a str>),
}

/// Whether the previous map was available. Reuse counts come from the current scan.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CacheStatus {
    Cold,
    Warm,
    Rebuilt,
    Unavailable,
}

struct Cache {
    path: PathBuf,
    hash: blake3::Hasher,
}

impl Cache {
    fn new(home: &Path, root: &Path, scope: Scope<'_>) -> Result<Self> {
        let home = home.canonicalize()?;
        ensure!(home.is_dir() && !home.starts_with(root.canonicalize()?), "cache must be outside the snapshot");
        let name = match scope {
            Scope::Full => "index-full.faidx",
            Scope::Observed(_) => "index-quick.faidx",
        };
        let path = home.join(name);
        match fs::symlink_metadata(&path) {
            Ok(meta) => ensure!(meta.is_file(), "not a regular cache file"),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let mut hash = blake3::Hasher::new();
        hash.update(FORMAT)
            .update(&EXTRACTOR_VERSION.to_le_bytes())
            .update(path.as_os_str().as_encoded_bytes())
            .update(b"\0");
        Ok(Self { path, hash })
    }

    fn read(&self) -> Result<Option<Vec<FileIndex>>> {
        let file = match File::open(&self.path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let size = usize::try_from(file.metadata()?.len())?;
        ensure!((blake3::OUT_LEN..=MAX_BYTES).contains(&size), "bad index size");
        let mut buf = Vec::with_capacity(size);
        file.take(size as u64 + 1).read_to_end(&mut buf)?;
        ensure!(buf.len() == size, "index changed while reading");
        let (body, checksum) = buf.split_at(size - blake3::OUT_LEN);
        ensure!(self.hash.clone().update(body).finalize().as_bytes() == checksum, "stale or corrupt index");
        let text = std::str::from_utf8(body)?;
        let rows: Vec<_> = text.lines().take(MAX_FILES + 1).collect();
        ensure!(rows.len() <= MAX_FILES, "too many index entries");
        let files = rows
            .into_par_iter()
            .map(|row| {
                let f: FileIndex = serde_json::from_str(row)?;
                ensure!(Facts::version_of(&f.imports) == Some(EXTRACTOR_VERSION), "stale extractor");
                Ok(f)
            })
            .collect::<Result<Vec<_>>>()?;
        ensure!(files.windows(2).all(|p| p[0].path < p[1].path), "invalid index order");
        Ok(Some(files))
    }

    fn write<'a>(&self, files: impl ExactSizeIterator<Item = &'a FileIndex>, limit: usize) -> Result<()> {
        ensure!(files.len() <= MAX_FILES, "too many index entries");
        let mut tmp = NamedTempFile::new_in(self.path.parent().ok_or_else(|| io::Error::other("no cache parent"))?)?;
        let mut writer = BufWriter::with_capacity(
            128 * 1024,
            DigestWriter { file: tmp.as_file_mut(), hash: self.hash.clone(), remaining: limit - blake3::OUT_LEN },
        );
        for f in files {
            serde_json::to_writer(&mut writer, f)?;
            writer.write_all(b"\n")?;
        }
        writer.flush()?;
        let checksum = writer.get_ref().hash.finalize();
        drop(writer);
        tmp.write_all(checksum.as_bytes())?;
        tmp.persist(&self.path)?;
        Ok(())
    }

    fn refresh(&self, built: &mut Built, retained: &[FileIndex], status: CacheStatus, limit: usize) -> CacheStatus {
        if status == CacheStatus::Warm && built.changed.is_empty() && built.removed.is_empty() {
            return status;
        }
        let current = &built.graph.files;
        // Historical quick entries are optional. If the combined map no
        // longer fits, give the current selection the entire budget.
        if !retained.is_empty() && current.len() + retained.len() <= MAX_FILES {
            let mut merged: Vec<_> = current.iter().chain(retained).collect();
            merged.sort_unstable_by(|a, b| a.path.cmp(&b.path));
            if self.write(merged.into_iter(), limit).is_ok() {
                return status;
            }
        }
        if self.write(current.iter(), limit).is_ok() {
            return status;
        }
        // The last committed map may be several scans old. Parsing and
        // reuse still describe actual work, but repeating removals would
        // imply a comparison with the immediately preceding scan.
        built.removed.clear();
        built.report.files_removed = 0;
        CacheStatus::Unavailable
    }
}

/// Limit bytes on disk even for unusually large individual symbols. Buffer
/// above the digest so each update covers many JSON tokens.
struct DigestWriter<'a> {
    file: &'a mut File,
    hash: blake3::Hasher,
    remaining: usize,
}

impl Write for DigestWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > self.remaining {
            return Err(io::Error::other("index exceeds cache budget"));
        }
        self.file.write_all(buf)?;
        self.remaining -= buf.len();
        self.hash.update(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

/// Index the current snapshot, sharing only source metadata between snapshots
/// under the same private project directory. Always rediscover, hash and link.
pub fn build_cached(
    root: &Path,
    opts: &IndexOptions,
    home: &Path,
    progress: &dyn Progress,
    scope: Scope<'_>,
) -> Result<(Built, CacheStatus)> {
    let started = Instant::now();
    progress.step("Mapping sources");
    let selected = match scope {
        Scope::Full => None,
        Scope::Observed(paths) => Some(paths),
    };
    let candidates = walk_selected(root, opts, selected)?;
    let cache = Cache::new(home, root, scope).ok();
    let (previous, mut status) = match cache.as_ref().map(Cache::read) {
        Some(Ok(Some(files))) => (files, CacheStatus::Warm),
        Some(Ok(None)) => (Vec::new(), CacheStatus::Cold),
        Some(Err(_)) => (Vec::new(), CacheStatus::Rebuilt),
        None => (Vec::new(), CacheStatus::Unavailable),
    };
    // Missing from a probe does not imply removal. Only entries requested by
    // this probe or discovered as package context can enter its active map.
    let (active, retained) = if let Some(paths) = selected {
        let discovered: HashSet<_> = candidates.iter().map(|c| c.rel.as_str()).collect();
        previous.into_iter().partition(|f| paths.contains(f.path.as_str()) || discovered.contains(f.path.as_str()))
    } else {
        (previous, Vec::new())
    };
    let mut built = build_from(candidates, active.into_iter().map(Cow::Owned), progress, started, selected.is_some());
    if let Some(cache) = cache {
        status = cache.refresh(&mut built, &retained, status, MAX_BYTES);
    }
    built.report.seconds = started.elapsed().as_secs_f64();
    Ok((built, status))
}

#[cfg(test)]
mod tests {
    use super::*;
    use fa_core::{Language, NoProgress};

    #[test]
    fn stale_extractor_fails_open_even_with_a_valid_checksum() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        fs::write(root.path().join("f.py"), "x=1").unwrap();
        let cache = Cache::new(home.path(), root.path(), Scope::Full).unwrap();
        let mut stale = crate::index_file("f.py", "x=1", Language::Python);
        stale.imports.clear();
        cache.write(std::iter::once(&stale), MAX_BYTES).unwrap();
        let (built, status) =
            build_cached(root.path(), &IndexOptions::default(), home.path(), &NoProgress, Scope::Full).unwrap();
        assert_eq!(status, CacheStatus::Rebuilt);
        assert_eq!(built.report.files_parsed, 1);
        assert_eq!(cache.read().unwrap().unwrap(), built.graph.files);
    }

    #[test]
    fn oversized_cache_is_rejected_and_writes_never_exceed_budget() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let cache = Cache::new(home.path(), root.path(), Scope::Full).unwrap();
        let mut file = File::create(&cache.path).unwrap();
        let mut writer = DigestWriter { file: &mut file, hash: cache.hash.clone(), remaining: 3 };
        writer.write_all(b"abc").unwrap();
        assert!(writer.write_all(b"d").is_err());
        assert_eq!(file.metadata().unwrap().len(), 3);
        file.set_len(MAX_BYTES as u64 + 1).unwrap();
        assert!(cache.read().unwrap_err().to_string().contains("size"));
    }

    #[test]
    fn overflow_discards_optional_history_first_and_suppresses_stale_removal_counts() {
        let p = crate::tests::Project::new();
        let home = tempfile::tempdir().unwrap();
        let cache = Cache::new(home.path(), p.root(), Scope::Full).unwrap();
        p.write("old.py", "x=1");
        let older = p.build();
        cache.write(older.graph.files.iter(), MAX_BYTES).unwrap();
        fs::remove_file(p.root().join("old.py")).unwrap();
        p.write("new.py", "x=2");
        let mut next = crate::build(p.root(), &IndexOptions::default(), &older.graph, &NoProgress).unwrap();
        assert_eq!(next.removed, ["old.py"]);
        let one_record = serde_json::to_vec(&next.graph.files[0]).unwrap().len() + 1 + blake3::OUT_LEN;
        assert_eq!(cache.refresh(&mut next, &[], CacheStatus::Warm, one_record - 1), CacheStatus::Unavailable);
        assert_eq!(next.report.files_removed, 0);
        assert!(next.removed.is_empty());
        assert_eq!(next.report.files_parsed, 1);
        assert_eq!(cache.read().unwrap().unwrap(), older.graph.files, "previous file survived the failed update");

        assert_eq!(cache.refresh(&mut next, &older.graph.files, CacheStatus::Warm, one_record), CacheStatus::Warm);
        assert_eq!(cache.read().unwrap().unwrap(), next.graph.files, "only the current selection fits");
    }
}
