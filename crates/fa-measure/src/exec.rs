//! How every process of the project's code is started: one place decides the environment, so a
//! workload, a reset command, a state command and a setup command all see the same world.

use fa_core::protocol::{ENV_DISABLE, ENV_PROBE_SPEC};
use fa_core::{Cmd, Project};
use fa_sys::proc::Command;
use std::path::Path;

/// What every run of the project's code gets, so that two runs differ only by what we change:
/// no byte-code files, unbuffered output, no colours, a dumb terminal. `CI` is never set here: a
/// program may behave differently when it thinks it runs in CI.
pub(crate) const HERMETIC: [(&str, &str); 5] = [
    ("PYTHONDONTWRITEBYTECODE", "1"),
    ("PYTHONUNBUFFERED", "1"),
    ("NO_COLOR", "1"),
    ("FORCE_COLOR", "0"),
    ("TERM", "dumb"),
];

/// Variables of ours that must not leak in from the environment fast-anything itself runs in:
/// they are removed unless the run sets them.
const UNSET: [&str; 2] = [ENV_DISABLE, ENV_PROBE_SPEC];

/// The hermetic defaults, then what the adapters need to make the code of `tree` win.
pub(crate) fn tree_env(project: &Project, tree: &Path) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = HERMETIC.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect();
    if project.lang(fa_core::Language::TypeScript).is_some() {
        // Match package scripts for commands such as `tsx` and `vitest`.
        // Limit discovery to the installed bins inside this private checkout.
        let bin = tree.join("node_modules").join(".bin");
        if bin.is_dir() {
            let inherited = std::env::var_os("PATH").unwrap_or_default();
            if let Ok(path) = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&inherited))) {
                env.push(("PATH".to_string(), path.to_string_lossy().into_owned()));
            }
        }
    }
    env.extend(project.tree_env(tree));
    env
}

/// The changes to the inherited environment, in the order they are applied: first the removals,
/// then every `(key, value)` in turn, so a later value for the same key wins.
pub(crate) fn env_ops(env: &[(String, String)]) -> Vec<(String, Option<String>)> {
    let mut ops: Vec<(String, Option<String>)> = UNSET.iter().map(|k| ((*k).to_string(), None)).collect();
    ops.extend(env.iter().map(|(k, v)| (k.clone(), Some(v.clone()))));
    ops
}

/// A command from `fast.toml` in `cwd` with `env` applied. Standard input is closed and output is
/// captured (by [`Command`]), never inherited.
pub(crate) fn command(cmd: &Cmd, cwd: &Path, env: &[(String, String)]) -> Command {
    let mut command = Command::from_cmd(cmd, cwd);
    for (key, value) in env_ops(env) {
        command = match value {
            Some(value) => command.env(key, value),
            None => command.env_remove(key),
        };
    }
    command
}

/// The last `lines` lines of a text file (reading at most its last 64 KiB), for messages. Empty
/// when the file is missing or empty.
pub(crate) fn tail_of_file(path: &Path, lines: usize) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut file) = std::fs::File::open(path) else { return String::new() };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(64 * 1024);
    let mut bytes = Vec::new();
    if file.seek(SeekFrom::Start(from)).is_err() || file.read_to_end(&mut bytes).is_err() {
        return String::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let all: Vec<&str> = text.trim().lines().map(str::trim_end).collect();
    let skip = all.len().saturating_sub(lines.max(1));
    all[skip..].join("\n")
}

/// The end of what a run printed: standard error when it printed anything, else standard output.
pub(crate) fn output_end(stdout: &Path, stderr: &Path, lines: usize) -> String {
    let err = tail_of_file(stderr, lines);
    if !err.is_empty() {
        return err;
    }
    tail_of_file(stdout, lines)
}

/// Whether `path` is inside `parent` (or is it), ignoring case on Windows.
pub(crate) fn is_inside(path: &Path, parent: &Path) -> bool {
    let key = |p: &Path| {
        let text = p.to_string_lossy().replace('\\', "/");
        let text = text.trim_end_matches('/').to_string();
        if cfg!(windows) { text.to_lowercase() } else { text }
    };
    let (path, parent) = (key(path), key(parent));
    path == parent || path.strip_prefix(&parent).is_some_and(|rest| rest.starts_with('/'))
}

/// A relative path from `fast.toml` that stays inside the tree: no folder up, no drive, not empty.
/// Returned with forward slashes and no trailing slash.
pub(crate) fn safe_relative(path: &str) -> Option<String> {
    let norm = fa_core::norm_path(path);
    let norm = norm.trim_end_matches('/').to_string();
    let bad = norm.is_empty()
        || norm.starts_with('/')
        || (cfg!(windows) && norm.contains(':'))
        || Path::new(&norm).is_absolute()
        || norm.split('/').any(|part| part == ".." || part.is_empty());
    (!bad).then_some(norm)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removals_come_first_so_a_run_can_set_the_variables_again() {
        let ops = env_ops(&[("FAST_ANYTHING_DISABLE".into(), "1".into()), ("A".into(), "b".into())]);
        assert_eq!(ops[0], ("FAST_ANYTHING_DISABLE".to_string(), None));
        assert_eq!(ops[1], ("FAST_PROBE_SPEC".to_string(), None));
        assert_eq!(ops[2], ("FAST_ANYTHING_DISABLE".to_string(), Some("1".to_string())));
        assert_eq!(ops[3], ("A".to_string(), Some("b".to_string())));
    }

    #[test]
    fn relative_paths_never_leave_the_tree() {
        assert_eq!(safe_relative("node_modules/").as_deref(), Some("node_modules"));
        assert_eq!(safe_relative(".\\data\\raw").as_deref(), Some("data/raw"));
        for bad in ["", "..", "../x", "a/../b", "/etc", "a//b"] {
            assert_eq!(safe_relative(bad), None, "{bad}");
        }
        if cfg!(windows) {
            assert_eq!(safe_relative("C:/x"), None);
        }
    }

    #[test]
    fn inside_means_the_same_folder_or_below_it() {
        assert!(is_inside(Path::new("/w/a/b"), Path::new("/w/a")));
        assert!(is_inside(Path::new("/w/a"), Path::new("/w/a/")));
        assert!(!is_inside(Path::new("/w/ab"), Path::new("/w/a")));
    }

    #[test]
    fn the_end_of_a_file_is_the_last_lines() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("log.txt");
        std::fs::write(&file, "one\ntwo\r\nthree\nfour\n").unwrap();
        assert_eq!(tail_of_file(&file, 2), "three\nfour");
        assert_eq!(tail_of_file(&dir.path().join("none"), 2), "");
        let quiet = dir.path().join("quiet.txt");
        std::fs::write(&quiet, "").unwrap();
        assert_eq!(output_end(&file, &quiet, 1), "four");
    }
}
