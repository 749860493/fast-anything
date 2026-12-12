//! fast-anything: the Python adapter (probe, harness, detection, native recipe).
//!
//! [`PythonAdapter`] implements [`LanguageAdapter`]. It does four things:
//!
//! - **detect**: finds the interpreter, the package manager, the frameworks, the source roots and the
//!   project's own test, lint and type-check commands, without running the project;
//! - **probe**: writes the runtime scripts (see `rt/`) into `.fast/rt/python` and builds the
//!   environment that makes every Python process load them (`sitecustomize.py`), so a workload is
//!   profiled, counted or recorded, child processes included;
//! - **harness**: starts `fast_harness.py` inside a source tree, so the referee can call one function
//!   of the base tree and of a candidate with the same recorded inputs. The process it starts is a
//!   watcher: the code under test runs in a second process that the watcher restarts after a timeout
//!   or a crash, so a call stuck in C code cannot hang the referee. **Whoever starts the harness must
//!   read its stderr or send it to a file**: everything the program prints goes there, and a pipe
//!   nobody drains blocks the program once it is full;
//! - **native recipe**: the scaffold and the rules for adding a PyO3 extension module.
//!
//! The scripts use the Python standard library only and run on Python 3.9 to 3.15.

use anyhow::Result;
use fa_core::traits::{Detection, LanguageAdapter, Launch, NativeRecipe};
use fa_core::{Fault, Language, PlayKind};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

mod detect;
mod native;
mod notes;
mod runtime;

#[cfg(test)]
mod testkit;
#[cfg(test)]
mod tests_closed;
#[cfg(test)]
mod tests_harness;
#[cfg(test)]
mod tests_pin;
#[cfg(test)]
mod tests_probe;
#[cfg(test)]
mod tests_robust;
#[cfg(test)]
mod tests_wire;
#[cfg(test)]
mod tests_writes;

pub use native::scaffold_files;
pub use runtime::{FILES as RUNTIME_FILES, install as install_runtime_files};

/// The Python adapter. It holds no state.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PythonAdapter;

/// The adapter, ready to use.
pub fn adapter() -> PythonAdapter {
    PythonAdapter
}

/// Entries of `PYTHONPATH` / `PATH`-style variables, from the current environment.
fn env_paths(name: &str) -> Vec<PathBuf> {
    std::env::var_os(name)
        .map(|v| std::env::split_paths(&v).filter(|p| !p.as_os_str().is_empty()).collect())
        .unwrap_or_default()
}

/// Join entries the way `os.pathsep` does. An entry that contains the separator itself cannot be
/// escaped (Python has no way to read it), so it is left out.
fn join_paths(entries: &[PathBuf]) -> String {
    let sep = if cfg!(windows) { ';' } else { ':' };
    entries
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|p| !p.contains(sep))
        .collect::<Vec<_>>()
        .join(&sep.to_string())
}

fn source_root_paths(tree: &Path, detection: &Detection) -> Vec<PathBuf> {
    let roots: Vec<&str> = if detection.source_roots.is_empty() {
        vec!["."]
    } else {
        detection.source_roots.iter().map(String::as_str).collect()
    };
    roots.into_iter().map(|r| if r == "." || r.is_empty() { tree.to_path_buf() } else { tree.join(r) }).collect()
}

fn add_pytest_option(existing: Option<OsString>) -> String {
    let current = existing.map(|v| v.to_string_lossy().into_owned()).unwrap_or_default();
    if current.split_whitespace().collect::<Vec<_>>().windows(2).any(|w| w == ["-p", "fast_pytest"])
        || current.contains("-pfast_pytest")
    {
        return current;
    }
    if current.trim().is_empty() {
        "-p fast_pytest".to_string()
    } else {
        format!("{} -p fast_pytest", current.trim_end())
    }
}

impl LanguageAdapter for PythonAdapter {
    fn name(&self) -> &'static str {
        "python"
    }

    fn languages(&self) -> &'static [Language] {
        &[Language::Python]
    }

    fn detect(&self, root: &Path) -> Result<Option<Detection>> {
        detect::detect(root)
    }

    fn install_runtime(&self, rt_dir: &Path) -> Result<()> {
        runtime::install(rt_dir)
    }

    fn probe_env(&self, rt_dir: &Path, spec_file: &Path) -> Result<Vec<(String, String)>> {
        let mut path = vec![rt_dir.to_path_buf()];
        path.extend(env_paths("PYTHONPATH"));
        Ok(vec![
            ("PYTHONPATH".into(), join_paths(&path)),
            (fa_core::protocol::ENV_PROBE_SPEC.into(), spec_file.to_string_lossy().into_owned()),
            ("PYTEST_ADDOPTS".into(), add_pytest_option(std::env::var_os("PYTEST_ADDOPTS"))),
        ])
    }

    fn tree_env(&self, tree: &Path, detection: &Detection) -> Vec<(String, String)> {
        let mut path = source_root_paths(tree, detection);
        path.extend(env_paths("PYTHONPATH"));
        vec![("PYTHONPATH".into(), join_paths(&path))]
    }

    /// The launch of the watcher process. Its stderr carries the program's own prints (file descriptor 1
    /// is pointed at it so the protocol channel stays clean): drain it or redirect it to a file.
    fn harness(&self, rt_dir: &Path, tree: &Path, detection: &Detection) -> Result<Launch> {
        if detection.runtime.trim().is_empty() {
            return Err(Fault::new("python-not-found", "No Python interpreter is known for this project")
                .hint("Install Python 3.9 or newer, or create a .venv in the project, then run the detection again")
                .into());
        }
        let roots: Vec<PathBuf> = if detection.source_roots.is_empty() {
            vec![".".into()]
        } else {
            detection.source_roots.iter().map(PathBuf::from).collect()
        };
        let mut env = self.tree_env(tree, detection);
        env.push(("PYTHONUNBUFFERED".into(), "1".into()));
        env.push(("PYTHONDONTWRITEBYTECODE".into(), "1".into()));
        // The order of a set of strings depends on this: a pinned world has to be the same every time.
        env.push(("PYTHONHASHSEED".into(), "0".into()));
        env.push(("FAST_HARNESS_ROOTS".into(), join_paths(&roots)));
        Ok(Launch {
            program: detection.runtime.clone(),
            args: vec![rt_dir.join("fast_harness.py").to_string_lossy().into_owned()],
            env,
            cwd: tree.to_path_buf(),
        })
    }

    fn brief_notes(&self, play: PlayKind) -> Vec<String> {
        notes::notes(play)
    }

    fn native_recipe(&self, root: &Path, detection: &Detection) -> Option<NativeRecipe> {
        Some(native::recipe(root, detection))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detection(roots: &[&str]) -> Detection {
        Detection {
            runtime: "/opt/python/bin/python3".into(),
            source_roots: roots.iter().map(|s| (*s).to_string()).collect(),
            ..Detection::default()
        }
    }

    #[test]
    fn the_adapter_names_itself() {
        let a = adapter();
        assert_eq!(a.name(), "python");
        assert_eq!(a.languages(), [Language::Python]);
    }

    #[test]
    fn the_probe_goes_first_on_python_path_and_the_spec_is_named() {
        let rt = Path::new("/tmp/with space/.fast/rt/python");
        let env = adapter().probe_env(rt, Path::new("/tmp/with space/spec.json")).unwrap();
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()).unwrap();
        assert!(get("PYTHONPATH").starts_with(&*rt.to_string_lossy()), "{}", get("PYTHONPATH"));
        assert_eq!(get("FAST_PROBE_SPEC"), "/tmp/with space/spec.json");
        assert!(get("PYTEST_ADDOPTS").contains("-p fast_pytest"));
    }

    #[test]
    fn the_pytest_option_is_added_once_and_the_users_options_stay() {
        assert_eq!(add_pytest_option(None), "-p fast_pytest");
        assert_eq!(add_pytest_option(Some("-x -q".into())), "-x -q -p fast_pytest");
        assert_eq!(add_pytest_option(Some("-q -p fast_pytest".into())), "-q -p fast_pytest");
        assert_eq!(add_pytest_option(Some("  ".into())), "-p fast_pytest");
    }

    #[test]
    fn the_trees_source_roots_come_before_anything_else() {
        let tree = Path::new("/work/shop-a1");
        let env = adapter().tree_env(tree, &detection(&["src"]));
        assert_eq!(env.len(), 1);
        assert_eq!(env[0].0, "PYTHONPATH");
        assert!(env[0].1.replace('\\', "/").starts_with("/work/shop-a1/src"), "{}", env[0].1);
        let flat = adapter().tree_env(tree, &detection(&["."]));
        assert!(flat[0].1.replace('\\', "/").starts_with("/work/shop-a1"));
    }

    #[test]
    fn the_harness_starts_in_the_tree_with_the_trees_environment() {
        let rt = Path::new("/p/.fast/rt/python");
        let launch = adapter().harness(rt, Path::new("/work/t1"), &detection(&["src"])).unwrap();
        assert_eq!(launch.program, "/opt/python/bin/python3");
        assert!(launch.args[0].replace('\\', "/").ends_with("rt/python/fast_harness.py"));
        assert_eq!(launch.cwd, Path::new("/work/t1"));
        let get = |k: &str| launch.env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        assert_eq!(get("PYTHONUNBUFFERED").as_deref(), Some("1"));
        assert_eq!(get("FAST_HARNESS_ROOTS").as_deref(), Some("src"));
        assert_eq!(get("PYTHONHASHSEED").as_deref(), Some("0"), "the order of a set of strings is pinned too");
        assert!(get("PYTHONPATH").unwrap().replace('\\', "/").contains("/work/t1/src"));
        assert_eq!(get("FAST_ANYTHING_DISABLE"), None, "the harness never sets the switch");
    }

    #[test]
    fn a_project_without_an_interpreter_gets_a_fault_with_a_hint() {
        let err = adapter().harness(Path::new("/rt"), Path::new("/t"), &Detection::default()).unwrap_err();
        let fault = Fault::of(&err).expect("a fault");
        assert_eq!(fault.code, "python-not-found");
        assert!(fault.hint.as_deref().is_some_and(|h| h.contains("Install Python")));
    }

    #[test]
    fn brief_notes_and_recipe_are_there() {
        let a = adapter();
        assert!(!a.brief_notes(PlayKind::Cache).is_empty());
        let dir = tempfile::tempdir().unwrap();
        assert!(a.native_recipe(dir.path(), &Detection::default()).is_some());
    }
}
