//! Isolated copies of the project: git worktrees outside it (see [`fa_core::Layout`]), made
//! runnable by linking the folders that git does not track (`.venv`, `node_modules`) and copying
//! the local files the project needs. A copy never shares anything with the user's checkout
//! except what is linked on purpose.

use crate::exec;
use anyhow::Context as _;
use fa_core::{Fault, Progress, Project};
use fa_sys::fs;
use fa_sys::git::{Repo, Tree};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Longest one set-up command may run (installing dependencies can be slow).
const SETUP_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// The environment of every process run in `tree`: the hermetic defaults (no byte-code files,
/// unbuffered output, no colours, a dumb terminal), then what the language adapters ask for so
/// that the code in `tree` wins over an installed copy of the project.
pub fn env(project: &Project, tree: &Path) -> Vec<(String, String)> {
    exec::tree_env(project, tree)
}

/// Makes an isolated copy of the project at `dest`: a git worktree of `commit` on a new branch
/// `branch`.
///
/// A `dest` or a branch left over from a crashed run is removed first. Then every folder of
/// [`Project::links`] that exists in the project and that git does not track is linked into the
/// same place in the copy; every `workspace.copy` file that exists is copied; both are hidden
/// from git in the copy (so they never show up as changes); and the `workspace.setup` commands
/// run in the copy. When anything fails, the half-made copy is removed again.
///
/// The copy holds the whole repository. When the project (the folder with `fast.toml`) is a
/// sub-folder of it, links, copied files and set-up commands are placed in that sub-folder, and
/// the project's root in the copy is `dest` joined with it: [`project_root_in`] gives it. That
/// folder, not `dest`, is the tree to give to every other function of this crate.
///
/// Fault `copy-setup-failed` when a set-up command fails.
pub fn make(project: &Project, dest: &Path, commit: &str, branch: &str, progress: &dyn Progress) -> anyhow::Result<()> {
    make_in(project, dest, commit, branch, &project.layout.work_root(), progress)
}

/// [`make`], with the folder that holds the project's copies given (tests use their own).
fn make_in(
    project: &Project,
    dest: &Path,
    commit: &str,
    branch: &str,
    work_root: &Path,
    progress: &dyn Progress,
) -> anyhow::Result<()> {
    progress.step("making an isolated copy of the project");
    let repo = Repo::discover(project.root())?;
    let dest = std::path::absolute(dest).with_context(|| format!("could not resolve {}", dest.display()))?;
    clear_leftovers(&repo, &dest, branch, work_root, progress)?;
    repo.worktree_add(&dest, commit, branch)?;
    match subfolder(project, &repo).and_then(|sub| fill(project, &repo, &dest, &sub, progress)) {
        Ok(()) => {
            progress.done("copy ready");
            Ok(())
        }
        Err(error) => {
            // Leave nothing half-made behind; the original error is the one worth reporting.
            let _ = remove(project, &dest, Some(branch));
            Err(error)
        }
    }
}

/// The folder of the copy at `dest` that corresponds to the project's root: `dest` itself when
/// the project is the whole repository, else `dest` joined with the project's place in it.
pub fn project_root_in(project: &Project, dest: &Path) -> anyhow::Result<PathBuf> {
    let repo = Repo::discover(project.root())?;
    let sub = subfolder(project, &repo)?;
    Ok(if sub.is_empty() { dest.to_path_buf() } else { dest.join(sub) })
}

/// Where the project's root is inside its repository, relative with forward slashes (empty when
/// it is the repository's top).
fn subfolder(project: &Project, repo: &Repo) -> anyhow::Result<String> {
    let resolve = |p: &Path| std::fs::canonicalize(p).with_context(|| format!("could not resolve {}", p.display()));
    let (root, top) = (resolve(project.root())?, resolve(repo.root())?);
    let rel = root.strip_prefix(&top).with_context(|| {
        format!("the project folder {} is not inside its repository {}", root.display(), top.display())
    })?;
    Ok(rel.to_string_lossy().replace('\\', "/"))
}

/// Removes the copy at `dest` and, when given, its branch. Fine when they are already gone.
///
/// Links in the copy are removed as links: what they point at (the project's `.venv`, its
/// `node_modules`) is never touched. A folder that git does not list as a copy of this project
/// is refused (Fault `not-a-worktree`) and nothing is deleted.
pub fn remove(project: &Project, dest: &Path, branch: Option<&str>) -> anyhow::Result<()> {
    let repo = Repo::discover(project.root())?;
    repo.worktree_remove(dest)?;
    if let Some(branch) = branch
        && repo.branch_exists(branch)?
    {
        repo.branch_delete(branch)?;
    }
    Ok(())
}

/// Clears what a crashed run left at `dest` and under `branch`.
fn clear_leftovers(
    repo: &Repo,
    dest: &Path,
    branch: &str,
    work_root: &Path,
    progress: &dyn Progress,
) -> anyhow::Result<()> {
    if std::fs::symlink_metadata(dest).is_ok() {
        progress.detail("removing a copy left over from an earlier run");
    }
    // Also settles a copy git still lists although its folder is gone.
    if let Err(error) = repo.worktree_remove(dest) {
        let not_a_worktree = Fault::of(&error).is_some_and(|f| f.code == "not-a-worktree");
        // Only inside our own work folder is a folder that git does not know safe to clear.
        if !(not_a_worktree && exec::is_inside(dest, work_root) && !exec::is_inside(work_root, dest)) {
            return Err(error);
        }
        fs::remove_dir_all(dest)?;
        repo.worktree_remove(dest)?;
    }
    if repo.branch_exists(branch)? {
        progress.detail("removing a branch left over from an earlier run");
        repo.branch_delete(branch)?;
    }
    Ok(())
}

/// Everything after the worktree exists: links, copied files, local excludes, set-up commands.
/// `sub` is the project's place inside the repository (empty when it is the top).
fn fill(project: &Project, repo: &Repo, dest: &Path, sub: &str, progress: &dyn Progress) -> anyhow::Result<()> {
    let tree = Tree::open(dest);
    let root = project.root();
    let (home, at) =
        if sub.is_empty() { (dest.to_path_buf(), String::new()) } else { (dest.join(sub), format!("{sub}/")) };
    let tracked: HashSet<String> = repo.tracked_files()?.into_iter().collect();
    let tracked_under = |rel: &str| {
        let rel = format!("{at}{rel}");
        let prefix = format!("{rel}/");
        tracked.contains(&rel) || tracked.iter().any(|t| t.starts_with(&prefix))
    };
    let mut hidden: Vec<String> = vec!["/.fast-task/".into()];
    if !sub.is_empty() {
        hidden.push(format!("/{at}.fast-task/"));
    }

    for link in project.links() {
        let Some(rel) = exec::safe_relative(&link) else {
            progress.warn(&format!("link `{link}` is not a folder inside the project, so it was left out"));
            continue;
        };
        let (src, dst) = (root.join(&rel), home.join(&rel));
        if !src.is_dir() || std::fs::symlink_metadata(&dst).is_ok() || tracked_under(&rel) {
            continue;
        }
        progress.detail(&format!("linking {rel}"));
        if fs::link_dir(&src, &dst)? == fs::Linked::Copy {
            progress.warn(&format!("could not link {rel}, so it was copied: changes in one place stay there"));
        }
        hidden.push(format!("/{at}{rel}"));
    }

    for file in &project.config.workspace.copy {
        let Some(rel) = exec::safe_relative(file) else {
            progress.warn(&format!("copy `{file}` is not a file inside the project, so it was left out"));
            continue;
        };
        let (src, dst) = (root.join(&rel), home.join(&rel));
        if !src.is_file() || std::fs::symlink_metadata(&dst).is_ok() {
            continue;
        }
        progress.detail(&format!("copying {rel}"));
        fs::copy_file(&src, &dst)?;
        hidden.push(format!("/{at}{rel}"));
    }

    for pattern in &hidden {
        tree.exclude_locally(&ignore_line(pattern))?;
    }

    let env = env(project, &home);
    for cmd in &project.config.workspace.setup {
        progress.detail(&format!("setting up: {}", cmd.display()));
        let done = exec::command(cmd, &home, &env).timeout(SETUP_TIMEOUT).run()?;
        if !done.success() {
            return Err(Fault::new(
                "copy-setup-failed",
                format!("the set-up command `{}` failed in the new copy: {}", cmd.display(), done.failure_summary(12)),
            )
            .hint("fix [workspace] setup in fast.toml, then try again")
            .into());
        }
    }
    Ok(())
}

/// A `.gitignore` line that means exactly this path: the characters git reads as patterns are
/// escaped, and a trailing space is kept. (Every path given starts with `/`, so `#` and `!` at the
/// start cannot be misread.)
fn ignore_line(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len() + 2);
    for c in pattern.chars() {
        if matches!(c, '*' | '?' | '[' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    if out.ends_with(' ') {
        out.pop();
        out.push_str("\\ ");
    }
    out
}

#[cfg(test)]
mod tests;
