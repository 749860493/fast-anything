//! How a Rust port is added to a Python project: one PyO3 crate in `native/`, built into an extension
//! module next to the package, loaded behind the original function with a fallback.

use fa_core::Cmd;
use fa_core::traits::{Detection, NativeRecipe};
use std::path::Path;

/// Folder of the one native crate, relative to the project root.
pub const CRATE_DIR: &str = "native";
/// Name of the Python module the crate builds.
pub const MODULE: &str = "_fast_native";

const CARGO_TOML: &str = include_str!("../scaffold/Cargo.toml");
const LIB_RS: &str = include_str!("../scaffold/lib.rs");
const BUILD_PY: &str = include_str!("../scaffold/build.py");
const GITIGNORE: &str = "/target\n";

/// The three files (and a `.gitignore`) of the starter crate, as `(path, content)`.
pub fn scaffold_files() -> Vec<(String, String)> {
    vec![
        (format!("{CRATE_DIR}/Cargo.toml"), CARGO_TOML.to_string()),
        (format!("{CRATE_DIR}/src/lib.rs"), LIB_RS.to_string()),
        (format!("{CRATE_DIR}/build.py"), BUILD_PY.to_string()),
        (format!("{CRATE_DIR}/.gitignore"), GITIGNORE.to_string()),
    ]
}

/// The first importable package under the source roots (a folder with `__init__.py`), as a path relative
/// to `root` with forward slashes: the place the built module is copied to.
pub fn package_dir(root: &Path, source_roots: &[String]) -> Option<String> {
    const SKIP: [&str; 10] = ["native", "tests", "test", "docs", "doc", "examples", "scripts", "build", "dist", "venv"];
    let roots: Vec<String> = if source_roots.is_empty() { vec![".".into()] } else { source_roots.to_vec() };
    for base in roots {
        let dir = root.join(&base);
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> = entries
            .flatten()
            .filter(|e| e.path().join("__init__.py").is_file())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| !SKIP.contains(&n.as_str()) && !n.starts_with('.'))
            .collect();
        names.sort();
        if let Some(first) = names.first() {
            return Some(if base == "." { first.clone() } else { format!("{}/{}", base.trim_end_matches('/'), first) });
        }
    }
    None
}

fn rules(module_path: &str) -> Vec<String> {
    let guarded = format!(
        "Load it behind the original, with a fallback. In the file that holds the function:\n\
         \n\
         import os\n\
         try:\n\
         \x20   if os.environ.get(\"FAST_ANYTHING_DISABLE\") == \"1\":\n\
         \x20       raise ImportError(\"fast-anything fallbacks are forced on\")\n\
         \x20   from {module_path} import fast_name as _native_name\n\
         except ImportError:\n\
         \x20   _native_name = None\n\
         \n\
         def name(args):\n\
         \x20   if _native_name is not None:\n\
         \x20       return _native_name(args)\n\
         \x20   return _name_python(args)"
    );
    vec![
        "The public function keeps its name, its signature (parameters, defaults, keyword names) and its return type. Callers must not need to change.".into(),
        "The original body stays in the same file under a new private name (`_name_python`) as the reference the port is replayed against. Do not delete it and do not edit it.".into(),
        guarded,
        "The swap must fall back to the original on ImportError (the module was not built for this machine) and when the environment variable FAST_ANYTHING_DISABLE is 1. Never let a missing native module stop the program.".into(),
        "Pass big data through the buffer protocol (`&[u8]`, `bytes`, `bytearray`, `memoryview`, NumPy arrays through their buffer), not element by element: converting a Python list to a Rust Vec costs more than most loops it replaces.".into(),
        "Release the GIL around long pure loops with `py.detach(|| ...)` so other threads keep running while Rust computes.".into(),
        "Raise the same exception types with the same messages as the original, and keep Python's rules for ints (no overflow), strings (code points) and floats (NaN, -0.0, repr).".into(),
        "Build with `python native/build.py` (it runs `cargo build --release` and copies the module next to the package as `_fast_native.pyd` on Windows and `_fast_native.abi3.so` elsewhere). Commit the Rust source and the loader, never the built file: the build script lists it in `.git/info/exclude`, a private ignore list, so it stays out of every diff. Do not stage `_fast_native.pyd` or `_fast_native.abi3.so` by hand.".into(),
    ]
}

/// The recipe for this project.
pub fn recipe(root: &Path, detection: &Detection) -> NativeRecipe {
    let python = if detection.runtime.is_empty() { "python".to_string() } else { detection.runtime.clone() };
    let package = package_dir(root, &detection.source_roots);
    let mut argv = vec![python, format!("{CRATE_DIR}/build.py")];
    if let Some(dir) = &package {
        argv.push("--dest".into());
        argv.push(dir.clone());
    }
    let module_path = match &package {
        Some(dir) => format!("{}.{MODULE}", dir.rsplit('/').next().unwrap_or(dir)),
        None => format!("<package>.{MODULE}"),
    };
    let has_crate = root.join(CRATE_DIR).join("Cargo.toml").is_file();
    NativeRecipe {
        crate_dir: CRATE_DIR.into(),
        binding: format!("PyO3 (abi3) extension module `{MODULE}`"),
        build: vec![Cmd::Argv(argv)],
        scaffold: if has_crate { Vec::new() } else { scaffold_files() },
        rules: rules(&module_path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn detection(runtime: &str, roots: &[&str]) -> Detection {
        Detection {
            runtime: runtime.into(),
            source_roots: roots.iter().map(|s| (*s).to_string()).collect(),
            ..Detection::default()
        }
    }

    #[test]
    fn the_scaffold_has_the_files_the_recipe_promises() {
        let files = scaffold_files();
        let names: Vec<&str> = files.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(names, ["native/Cargo.toml", "native/src/lib.rs", "native/build.py", "native/.gitignore"]);
        let lib = &files[1].1;
        assert!(lib.contains("fn _fast_native("), "the module function carries the module name");
        assert!(files[0].1.contains("abi3-py39") && files[0].1.contains("name = \"_fast_native\""));
        assert!(files[2].1.contains(".pyd") && files[2].1.contains(".abi3.so"));
        assert!(files[0].1.parse::<toml::Table>().is_ok(), "Cargo.toml is valid TOML");
    }

    #[test]
    fn the_package_is_found_under_src_or_the_root() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src/shop")).unwrap();
        fs::write(dir.path().join("src/shop/__init__.py"), "").unwrap();
        fs::create_dir_all(dir.path().join("tests")).unwrap();
        fs::write(dir.path().join("tests/__init__.py"), "").unwrap();
        assert_eq!(package_dir(dir.path(), &["src".into()]).as_deref(), Some("src/shop"));
        let flat = tempfile::tempdir().unwrap();
        fs::create_dir_all(flat.path().join("tests")).unwrap();
        fs::write(flat.path().join("tests/__init__.py"), "").unwrap();
        assert_eq!(package_dir(flat.path(), &[".".into()]), None, "tests are not the package");
        fs::create_dir_all(flat.path().join("app")).unwrap();
        fs::write(flat.path().join("app/__init__.py"), "").unwrap();
        assert_eq!(package_dir(flat.path(), &[]).as_deref(), Some("app"));
    }

    #[test]
    fn the_recipe_builds_into_the_package_and_states_the_rules() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src/shop")).unwrap();
        fs::write(dir.path().join("src/shop/__init__.py"), "").unwrap();
        let r = recipe(dir.path(), &detection("/usr/bin/python3", &["src"]));
        assert_eq!(r.crate_dir, "native");
        assert_eq!(
            r.build,
            [Cmd::Argv(vec!["/usr/bin/python3".into(), "native/build.py".into(), "--dest".into(), "src/shop".into()])]
        );
        assert_eq!(r.scaffold.len(), 4);
        let rules = r.rules.join("\n");
        for needle in [
            "FAST_ANYTHING_DISABLE",
            "ImportError",
            "buffer protocol",
            "py.detach",
            "same file",
            "never the built file",
            "info/exclude",
            "from shop._fast_native import",
        ] {
            assert!(rules.contains(needle), "rules mention {needle}");
        }
    }

    #[test]
    fn a_project_that_already_has_the_crate_gets_no_scaffold() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("native")).unwrap();
        fs::write(dir.path().join("native/Cargo.toml"), "[package]\nname=\"x\"\n").unwrap();
        let r = recipe(dir.path(), &detection("", &["."]));
        assert!(r.scaffold.is_empty());
        assert_eq!(r.build, [Cmd::Argv(vec!["python".into(), "native/build.py".into()])]);
    }

    #[test]
    fn the_built_module_is_kept_out_of_git_without_touching_any_tracked_file() {
        let dir = tempfile::Builder::new().prefix("fa git \u{e9} ").tempdir().unwrap();
        let root = dir.path();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git").args(args).current_dir(root).output().unwrap();
            assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        git(&["init", "-q"]);
        fs::create_dir_all(root.join("native")).unwrap();
        fs::create_dir_all(root.join("src/shop")).unwrap();
        fs::write(root.join("native/build.py"), BUILD_PY).unwrap();
        fs::write(root.join("src/shop/__init__.py"), "").unwrap();
        let hide = "import runpy, sys\nrunpy.run_path('native/build.py')['keep_out_of_git'](sys.argv[1])\n";
        for _ in 0..2 {
            let out = std::process::Command::new(crate::testkit::python())
                .args(["-c", hide, "_fast_native.pyd"])
                .current_dir(root)
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        }
        fs::write(root.join("src/shop/_fast_native.pyd"), "binary").unwrap();
        fs::write(root.join("src/shop/_fast_native.abi3.so"), "binary").unwrap();
        let status = git(&["status", "--porcelain", "-uall"]);
        assert!(!status.contains("_fast_native"), "the built files are invisible to git:\n{status}");
        assert!(status.contains("src/shop/__init__.py"), "other files still show:\n{status}");
        let exclude = fs::read_to_string(root.join(".git/info/exclude")).unwrap();
        assert_eq!(exclude.matches("_fast_native.pyd").count(), 1, "asking twice does not repeat the line:\n{exclude}");
    }

    /// Builds the scaffold with the real Cargo and imports it with the real Python. It downloads and
    /// compiles PyO3, so it is not part of the normal run: `cargo test -p fa-lang-python -- --ignored`.
    #[test]
    #[ignore = "builds a PyO3 crate: needs network on the first run and about half a minute"]
    fn the_scaffold_builds_and_imports() {
        let dir = tempfile::Builder::new().prefix("fa native \u{e9} ").tempdir().unwrap();
        let root = dir.path().join("proyecto \u{f1}");
        fs::create_dir_all(root.join("src/shop")).unwrap();
        fs::write(root.join("src/shop/__init__.py"), "").unwrap();
        let python = crate::testkit::python();
        let found = detection(&python, &["src"]);
        let recipe = recipe(&root, &found);
        for (path, text) in &recipe.scaffold {
            let target = root.join(path);
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::write(target, text).unwrap();
        }
        let Cmd::Argv(argv) = &recipe.build[0] else { panic!("an argv command") };
        let build = std::process::Command::new(&argv[0]).args(&argv[1..]).current_dir(&root).output().unwrap();
        assert!(
            build.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&build.stdout),
            String::from_utf8_lossy(&build.stderr)
        );
        let suffix = if cfg!(windows) { "pyd" } else { "abi3.so" };
        assert!(root.join(format!("src/shop/_fast_native.{suffix}")).is_file());
        let run = std::process::Command::new(&python)
            .args(["-c", "import shop._fast_native as n; print(n.native_version())"])
            .current_dir(&root)
            .env("PYTHONPATH", root.join("src"))
            .output()
            .unwrap();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
        assert_eq!(String::from_utf8_lossy(&run.stdout).trim(), "0.1.0");
    }
}
