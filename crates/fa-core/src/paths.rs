//! Where fast-anything keeps things.
//!
//! Inside the project, everything lives under `.fast/` (never committed):
//!
//! ```text
//! .fast/fast.db            the store
//! .fast/rt/<adapter>/      probe and harness scripts, rewritten when the version changes
//! .fast/runs/<run>/        what a measurement run produced (probe reports, output)
//! .fast/captures/<task>/   recorded calls: visible.jsonl, held-out.jsonl
//! .fast/tasks/<task>/      proofs, agent logs, the write-up
//! .fast/report/            the generated dashboard and reports
//! ```
//!
//! Isolated copies of the project (git worktrees) live outside it, so the project's own tools
//! (test collectors, linters, watchers) never see them:
//! `<home>/work/<project key>/<task>-a<n>`, where `<home>` is `$FAST_ANYTHING_HOME`, or the
//! platform's cache folder plus `fast-anything`.

use std::path::{Path, PathBuf};

pub const FAST_DIR: &str = ".fast";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    root: PathBuf,
}

impl Layout {
    /// `root` is the project root (where `fast.toml` is), absolute.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Layout { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn fast_dir(&self) -> PathBuf {
        self.root.join(FAST_DIR)
    }

    pub fn config(&self) -> PathBuf {
        self.root.join(crate::config::CONFIG_FILE)
    }

    pub fn db(&self) -> PathBuf {
        self.fast_dir().join("fast.db")
    }

    /// Runtime support files of one adapter (`python`, `node`).
    pub fn rt_dir(&self, adapter: &str) -> PathBuf {
        self.fast_dir().join("rt").join(adapter)
    }

    pub fn run_dir(&self, run: &str) -> PathBuf {
        self.fast_dir().join("runs").join(run)
    }

    pub fn capture_dir(&self, task: &str) -> PathBuf {
        self.fast_dir().join("captures").join(task)
    }

    pub fn task_dir(&self, task: &str) -> PathBuf {
        self.fast_dir().join("tasks").join(task)
    }

    pub fn report_dir(&self) -> PathBuf {
        self.fast_dir().join("report")
    }

    /// The folder for this project's isolated copies, outside the project.
    pub fn work_root(&self) -> PathBuf {
        home().join("work").join(project_key(&self.root))
    }

    /// The isolated copy of one attempt.
    pub fn worktree(&self, task: &str, attempt: u32) -> PathBuf {
        self.work_root().join(format!("{task}-a{attempt}"))
    }

    /// The pristine copy of the base commit the referee compares against, one per task.
    pub fn base_tree(&self, task: &str) -> PathBuf {
        self.work_root().join(format!("{task}-base"))
    }
}

/// fast-anything's own folder on this machine.
pub fn home() -> PathBuf {
    if let Some(dir) = std::env::var_os("FAST_ANYTHING_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir);
    }
    let var = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    let base = if cfg!(windows) {
        var("LOCALAPPDATA").or_else(|| var("USERPROFILE").map(|p| p.join("AppData").join("Local")))
    } else if cfg!(target_os = "macos") {
        var("HOME").map(|p| p.join("Library").join("Caches"))
    } else {
        var("XDG_CACHE_HOME").or_else(|| var("HOME").map(|p| p.join(".cache")))
    };
    base.unwrap_or_else(std::env::temp_dir).join("fast-anything")
}

/// A folder name for a project: its own name, plus a hash of its full path so two checkouts of the
/// same project never share copies.
pub fn project_key(root: &Path) -> String {
    let full = root.to_string_lossy();
    let name: String = root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "project".into())
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .take(40)
        .collect();
    let folded = if cfg!(windows) { full.to_lowercase() } else { full.into_owned() };
    format!("{name}-{}", crate::short_hash(&folded))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everything_has_one_place() {
        let l = Layout::new("/work/shop");
        assert!(l.db().ends_with(".fast/fast.db"));
        assert!(l.rt_dir("python").ends_with(".fast/rt/python"));
        assert!(l.capture_dir("t3").ends_with(".fast/captures/t3"));
        assert!(l.worktree("t3", 2).ends_with("t3-a2"));
        assert!(l.base_tree("t3").ends_with("t3-base"));
        assert!(!l.worktree("t3", 2).starts_with(l.root()), "copies live outside the project");
    }

    #[test]
    fn project_keys_tell_checkouts_apart() {
        let a = project_key(Path::new("/work/shop"));
        let b = project_key(Path::new("/other/shop"));
        assert!(a.starts_with("shop-") && b.starts_with("shop-") && a != b);
        assert_eq!(a, project_key(Path::new("/work/shop")));
        assert!(project_key(Path::new("/work/my shop!")).starts_with("my-shop--"));
    }
}
