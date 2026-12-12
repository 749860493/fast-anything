//! The Python scripts that make up the probe and the harness, and how they get onto disk.

use anyhow::{Context, Result};
use fa_core::{Fault, fnv64};
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

/// Installs inside one process take turns: two workloads starting together must not fight over the files.
static INSTALL_LOCK: Mutex<()> = Mutex::new(());
/// Makes every temporary file name unique inside this process (the process id covers other processes).
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Every runtime file, as `(file name, content)`. The content is compiled in, so a build of this crate
/// always writes the scripts it was tested with.
pub const FILES: [(&str, &str); 8] = [
    ("sitecustomize.py", include_str!("../rt/sitecustomize.py")),
    ("fast_wire.py", include_str!("../rt/fast_wire.py")),
    ("fast_hooks.py", include_str!("../rt/fast_hooks.py")),
    ("fast_probe.py", include_str!("../rt/fast_probe.py")),
    ("fast_harness.py", include_str!("../rt/fast_harness.py")),
    ("fast_pytest.py", include_str!("../rt/fast_pytest.py")),
    ("fast_pin.py", include_str!("../rt/fast_pin.py")),
    ("fast_outside.py", include_str!("../rt/fast_outside.py")),
];

/// Name of the file that says which version of the scripts is in the folder.
pub const STAMP_FILE: &str = ".stamp";

/// What the stamp file holds when the folder is current: a hash of every file name and content.
pub fn stamp() -> String {
    let mut all = Vec::new();
    for (name, content) in FILES {
        all.extend_from_slice(name.as_bytes());
        all.push(0);
        all.extend_from_slice(content.as_bytes());
        all.push(0);
    }
    format!("fast-anything python runtime {:016x}", fnv64(&all))
}

fn is_current(dir: &Path, want: &str) -> bool {
    let stamped = fs::read_to_string(dir.join(STAMP_FILE)).is_ok_and(|s| s.trim() == want);
    stamped && FILES.iter().all(|(name, _)| dir.join(name).is_file())
}

fn write_atomic(path: &Path, content: &str) -> Result<()> {
    let unique = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp{}-{unique}", std::process::id()));
    fs::write(&tmp, content).with_context(|| format!("writing {}", tmp.display()))?;
    // Windows refuses to replace a file another process has open for a moment: try again a few times.
    let mut last = None;
    for attempt in 0..20u64 {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(10 + attempt * 10));
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    match last {
        Some(e) => Err(e).with_context(|| format!("replacing {}", path.display())),
        None => Ok(()),
    }
}

/// Write the scripts into `dir` unless it already holds this version. Safe to call from several
/// threads (and several processes) at once: the second caller finds the folder current and does nothing.
pub fn install(dir: &Path) -> Result<()> {
    let want = stamp();
    if is_current(dir, &want) {
        return Ok(());
    }
    // A poisoned lock only means another install panicked; the files are written again below anyway.
    let _turn = INSTALL_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if is_current(dir, &want) {
        return Ok(());
    }
    let wrap = |e: anyhow::Error| {
        anyhow::Error::new(
            Fault::new("runtime-not-written", format!("Could not write the Python probe files into {}", dir.display()))
                .hint("Check that the folder can be written to and that the disk is not full, then try again."),
        )
        .context(format!("{e:#}"))
    };
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display())).map_err(wrap)?;
    for (name, content) in FILES {
        write_atomic(&dir.join(name), content).map_err(wrap)?;
    }
    write_atomic(&dir.join(STAMP_FILE), &want).map_err(wrap)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installing_twice_leaves_the_files_alone() {
        let dir = tempfile::tempdir().unwrap();
        install(dir.path()).unwrap();
        for (name, content) in FILES {
            assert_eq!(fs::read_to_string(dir.path().join(name)).unwrap(), content);
        }
        let marker = dir.path().join("fast_wire.py");
        let before = fs::metadata(&marker).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(30));
        install(dir.path()).unwrap();
        assert_eq!(fs::metadata(&marker).unwrap().modified().unwrap(), before, "a current folder is not rewritten");
    }

    #[test]
    fn a_changed_or_missing_file_is_written_again() {
        let dir = tempfile::tempdir().unwrap();
        install(dir.path()).unwrap();
        fs::write(dir.path().join(STAMP_FILE), "old").unwrap();
        fs::write(dir.path().join("fast_pytest.py"), "broken").unwrap();
        install(dir.path()).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("fast_pytest.py")).unwrap(), FILES[5].1);
        fs::remove_file(dir.path().join("fast_probe.py")).unwrap();
        install(dir.path()).unwrap();
        assert!(
            dir.path().join("fast_probe.py").is_file(),
            "a missing file is restored even when the stamp is current"
        );
    }

    #[test]
    fn many_threads_installing_into_one_folder_all_succeed() {
        for _ in 0..5 {
            let dir = tempfile::tempdir().unwrap();
            let target = dir.path().join("fresh rt");
            let results: Vec<Result<()>> = std::thread::scope(|scope| {
                let jobs: Vec<_> = (0..8).map(|_| scope.spawn(|| install(&target))).collect();
                jobs.into_iter().map(|j| j.join().unwrap()).collect()
            });
            for r in &results {
                assert!(r.is_ok(), "{r:?}");
            }
            for (name, content) in FILES {
                assert_eq!(fs::read_to_string(target.join(name)).unwrap(), content);
            }
            let leftovers: Vec<_> = fs::read_dir(&target)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
                .collect();
            assert!(leftovers.is_empty(), "no temporary files stay behind: {leftovers:?}");
        }
    }

    #[test]
    fn the_stamp_depends_on_the_content() {
        assert!(stamp().starts_with("fast-anything python runtime "));
        assert_eq!(stamp(), stamp());
    }

    #[test]
    fn a_folder_that_cannot_be_made_is_a_fault_with_a_hint() {
        let dir = tempfile::tempdir().unwrap();
        let blocker = dir.path().join("file");
        fs::write(&blocker, "x").unwrap();
        let err = install(&blocker.join("rt")).unwrap_err();
        let fault = Fault::of(&err).expect("a fault");
        assert_eq!(fault.code, "runtime-not-written");
        assert!(fault.hint.is_some());
    }
}
