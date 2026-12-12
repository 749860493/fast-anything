//! Looking at a Python project without running it: which interpreter, which tools, where the code is.

use anyhow::Result;
use fa_core::config::Workload;
use fa_core::traits::Detection;
use fa_core::{Cmd, Language};
use std::collections::BTreeSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Globs that are never project code.
pub const EXCLUDE: [&str; 6] = ["**/migrations/**", "**/__pycache__/**", "build/**", "dist/**", ".tox/**", ".eggs/**"];

/// Folders the walk never enters: tools' caches, installed packages, build output.
const SKIPPED_DIRS: [&str; 24] = [
    ".git",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "env",
    "node_modules",
    "__pycache__",
    ".tox",
    ".eggs",
    "build",
    "dist",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    "site-packages",
    ".fast",
    "target",
    ".idea",
    ".vscode",
    ".nox",
    "htmlcov",
    ".cache",
    "__pypackages__",
];

/// The frameworks and libraries named in `Detection::frameworks`, in this order.
const FRAMEWORKS: [&str; 9] =
    ["django", "fastapi", "flask", "starlette", "sqlalchemy", "celery", "pandas", "numpy", "pydantic"];

const MAX_ENTRIES: usize = 50_000;

/// What the walk of the tree found.
#[derive(Debug, Default)]
struct Scan {
    has_py: bool,
    /// `.py` files directly in the root.
    root_files: BTreeSet<String>,
    manage_py: bool,
    has_conftest: bool,
    /// A `tests` or `test` folder exists.
    tests_dir: bool,
    /// Some test file mentions `unittest`.
    unittest_files: bool,
    /// Some test file imports `pytest` or defines plain `test_` functions (which `unittest` cannot run).
    pytest_files: bool,
}

fn skipped(dir: &Path, name: &str) -> bool {
    SKIPPED_DIRS.contains(&name) || name.ends_with(".egg-info") || dir.join("pyvenv.cfg").is_file()
}

fn scan(root: &Path) -> Scan {
    let mut out = Scan::default();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut seen = 0usize;
    let mut unittest_probes = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MAX_ENTRIES {
                return out;
            }
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if depth < 8 && !skipped(&path, &name) {
                    if depth == 0 && (name == "tests" || name == "test") {
                        out.tests_dir = true;
                    }
                    stack.push((path, depth + 1));
                }
            } else if name.ends_with(".py") {
                out.has_py = true;
                if depth == 0 {
                    out.root_files.insert(name.clone());
                    if name == "manage.py" {
                        out.manage_py = true;
                    }
                }
                if name == "conftest.py" {
                    out.has_conftest = true;
                }
                let is_test = name.starts_with("test") || name.ends_with("_test.py");
                if is_test && !(out.unittest_files && out.pytest_files) && unittest_probes < 60 {
                    unittest_probes += 1;
                    let (unittest, pytest) = test_style(&path);
                    out.unittest_files |= unittest;
                    out.pytest_files |= pytest;
                }
            }
        }
    }
    out
}

/// How a test file is written: `(uses unittest, uses pytest)`. Only the first 64 KiB are read.
fn test_style(path: &Path) -> (bool, bool) {
    let mut buf = Vec::new();
    if fs::File::open(path).and_then(|f| f.take(64 * 1024).read_to_end(&mut buf)).is_err() {
        return (false, false);
    }
    let text = String::from_utf8_lossy(&buf);
    let unittest = text.contains("unittest");
    let pytest = text.lines().any(|l| {
        let l = l.trim_end();
        l.starts_with("import pytest")
            || l.starts_with("from pytest")
            || l.starts_with("def test_")
            || l.starts_with("async def test_")
    });
    (unittest, pytest)
}

// ------------------------------------------------------------------------------------ the interpreter

/// Run a command and collect its output, giving up (and killing it) after `limit`.
fn run_for(mut cmd: Command, limit: Duration) -> Option<(bool, String)> {
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() < limit => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    Some((status.success(), reader.join().ok()?))
}

/// The version number from `sys.version_info`: `3.13.1` becomes `(3, 13)`.
fn major_minor(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.trim().split('.');
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// Ask an interpreter who it is: `(absolute path, version)`. `None` when it does not answer like Python.
fn ask_python(program: &Path, pre_args: &[&str]) -> Option<(String, String)> {
    // The Microsoft Store's stubs are empty files that open the Store instead of running Python.
    if cfg!(windows)
        && program.to_string_lossy().contains("Microsoft\\WindowsApps")
        && fs::metadata(program).is_ok_and(|m| m.len() == 0)
    {
        return None;
    }
    let mut cmd = Command::new(program);
    cmd.args(pre_args)
        .args(["-c", "import sys; print(sys.executable); print('.'.join(map(str, sys.version_info[:3])))"])
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1");
    let (ok, text) = run_for(cmd, Duration::from_secs(20))?;
    if !ok {
        return None;
    }
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    let path = lines.next()?.to_string();
    let version = lines.next()?.to_string();
    major_minor(&version)?;
    Some((path, version))
}

/// The interpreter that would run the project: its virtual environment when it has one, else the
/// first one on PATH. Returns `(path, version, found in a virtual environment)`.
pub fn find_python(root: &Path) -> Option<(String, String, bool)> {
    let mut candidates: Vec<(PathBuf, Vec<&str>, bool)> = Vec::new();
    for venv in [".venv", "venv"] {
        let rel = if cfg!(windows) { "Scripts/python.exe" } else { "bin/python" };
        let path = root.join(venv).join(rel);
        if path.is_file() {
            candidates.push((path, vec![], true));
        }
    }
    for name in ["python3", "python"] {
        if let Ok(path) = which::which(name) {
            candidates.push((path, vec![], false));
        }
    }
    if let Some(path) = cfg!(windows).then(|| which::which("py").ok()).flatten() {
        candidates.push((path, vec!["-3"], false));
    }
    for (program, pre, in_venv) in candidates {
        if let Some((path, version)) = ask_python(&program, &pre)
            && major_minor(&version).is_some_and(|v| v >= (3, 9))
        {
            return Some((path, version, in_venv));
        }
    }
    None
}

// ---------------------------------------------------------------------------------------- dependencies

/// `requests[socks]>=2.0 ; python_version < "3.12"` becomes `requests`.
fn requirement_name(spec: &str) -> Option<String> {
    let spec = spec.trim();
    let end =
        spec.find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')).unwrap_or(spec.len());
    let name = &spec[..end];
    (!name.is_empty()).then(|| name.to_ascii_lowercase().replace(['_', '.'], "-"))
}

fn add_array(out: &mut BTreeSet<String>, value: Option<&toml::Value>) {
    if let Some(items) = value.and_then(toml::Value::as_array) {
        for item in items {
            if let Some(name) = item.as_str().and_then(requirement_name) {
                out.insert(name);
            }
        }
    }
}

fn add_table_keys(out: &mut BTreeSet<String>, value: Option<&toml::Value>) {
    if let Some(table) = value.and_then(toml::Value::as_table) {
        out.extend(table.keys().filter_map(|k| requirement_name(k)));
    }
}

fn add_each(
    out: &mut BTreeSet<String>,
    value: Option<&toml::Value>,
    f: fn(&mut BTreeSet<String>, Option<&toml::Value>),
) {
    if let Some(table) = value.and_then(toml::Value::as_table) {
        for v in table.values() {
            f(out, Some(v));
        }
    }
}

/// Everything `pyproject.toml` knows: dependency names and which tools are configured.
#[derive(Debug, Default)]
struct Pyproject {
    deps: BTreeSet<String>,
    tools: BTreeSet<String>,
    problem: Option<String>,
}

fn read_pyproject(root: &Path) -> Pyproject {
    let mut out = Pyproject::default();
    let path = root.join("pyproject.toml");
    let Ok(text) = fs::read_to_string(&path) else { return out };
    let doc: toml::Table = match text.parse() {
        Ok(doc) => doc,
        Err(e) => {
            out.problem =
                Some(format!("pyproject.toml could not be read ({}): its dependencies were skipped", e.message()));
            return out;
        }
    };
    let project = doc.get("project");
    add_array(&mut out.deps, project.and_then(|p| p.get("dependencies")));
    add_each(&mut out.deps, project.and_then(|p| p.get("optional-dependencies")), add_array);
    add_each(&mut out.deps, doc.get("dependency-groups"), add_array);
    if let Some(tool) = doc.get("tool").and_then(toml::Value::as_table) {
        out.tools.extend(tool.keys().cloned());
        let poetry = tool.get("poetry");
        add_table_keys(&mut out.deps, poetry.and_then(|p| p.get("dependencies")));
        add_table_keys(&mut out.deps, poetry.and_then(|p| p.get("dev-dependencies")));
        if let Some(groups) = poetry.and_then(|p| p.get("group")).and_then(toml::Value::as_table) {
            for group in groups.values() {
                add_table_keys(&mut out.deps, group.get("dependencies"));
            }
        }
        add_array(&mut out.deps, tool.get("uv").and_then(|u| u.get("dev-dependencies")));
        add_each(&mut out.deps, tool.get("pdm").and_then(|u| u.get("dev-dependencies")), add_array);
    }
    out
}

fn read_requirements(root: &Path, deps: &mut BTreeSet<String>) {
    let mut files: Vec<PathBuf> = Vec::new();
    for dir in [root.to_path_buf(), root.join("requirements")] {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let in_root = dir == root;
            if name.ends_with(".txt") && (!in_root || name.starts_with("requirements")) {
                files.push(entry.path());
            }
        }
    }
    for file in files {
        let Ok(text) = fs::read_to_string(&file) else { continue };
        for line in text.lines() {
            let line = line.split(" #").next().unwrap_or("").trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with('-') || line.contains("://") {
                continue;
            }
            if let Some(name) = requirement_name(line) {
                deps.insert(name);
            }
        }
    }
}

fn read_pipfile(root: &Path, deps: &mut BTreeSet<String>) {
    let Ok(text) = fs::read_to_string(root.join("Pipfile")) else { return };
    if let Ok(doc) = text.parse::<toml::Table>() {
        add_table_keys(deps, doc.get("packages"));
        add_table_keys(deps, doc.get("dev-packages"));
    }
}

/// Whether a `[section]` header (as `setup.cfg` or `tox.ini` write it) appears in `file`.
fn ini_has(root: &Path, file: &str, section: &str) -> bool {
    fs::read_to_string(root.join(file)).is_ok_and(|t| t.lines().any(|l| l.trim().eq_ignore_ascii_case(section)))
}

fn exists(root: &Path, name: &str) -> bool {
    root.join(name).exists()
}

fn package_manager(root: &Path, pyproject: &Pyproject, has_requirements: bool) -> Option<String> {
    let found = if exists(root, "uv.lock") || pyproject.tools.contains("uv") {
        "uv"
    } else if exists(root, "poetry.lock") || pyproject.tools.contains("poetry") && !exists(root, "pdm.lock") {
        "poetry"
    } else if exists(root, "pdm.lock") || pyproject.tools.contains("pdm") {
        "pdm"
    } else if exists(root, "Pipfile.lock") || exists(root, "Pipfile") {
        "pipenv"
    } else if has_requirements
        || exists(root, "pyproject.toml")
        || exists(root, "setup.py")
        || exists(root, "setup.cfg")
    {
        "pip"
    } else {
        return None;
    };
    Some(found.to_string())
}

fn has_requirements_file(root: &Path) -> bool {
    fs::read_dir(root).is_ok_and(|entries| {
        entries.flatten().any(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.starts_with("requirements") && n.ends_with(".txt")
        })
    })
}

// -------------------------------------------------------------------------------------------------- detect

fn source_roots(root: &Path) -> Vec<String> {
    let src = root.join("src");
    let has_package = fs::read_dir(&src).is_ok_and(|entries| {
        entries.flatten().any(|e| e.file_type().is_ok_and(|t| t.is_dir()) && e.path().join("__init__.py").is_file())
    });
    vec![if has_package { "src".into() } else { ".".into() }]
}

fn shell(text: &str) -> Cmd {
    Cmd::Shell(text.to_string())
}

fn has_main_guard(path: &Path) -> bool {
    fs::read_to_string(path)
        .is_ok_and(|t| t.contains("__name__ == \"__main__\"") || t.contains("__name__ == '__main__'"))
}

/// A command that runs `python <args>`: with the project's own interpreter when it lives in a virtual
/// environment (a bare `python` would run another one), else as a shell line that says plain `python`.
fn python_cmd(venv_python: Option<&str>, args: &[&str]) -> Cmd {
    match venv_python {
        Some(python) => Cmd::Argv(std::iter::once(python).chain(args.iter().copied()).map(String::from).collect()),
        None => shell(&format!("python {}", args.join(" "))),
    }
}

fn workloads(root: &Path, scan: &Scan, roots: &[String], venv_python: Option<&str>) -> Vec<Workload> {
    let mut out = Vec::new();
    for base in roots {
        let Ok(entries) = fs::read_dir(root.join(base)) else { continue };
        let mut packages: Vec<String> = entries
            .flatten()
            .filter(|e| e.path().join("__main__.py").is_file() && e.path().join("__init__.py").is_file())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| !SKIPPED_DIRS.contains(&n.as_str()) && !n.starts_with('.'))
            .collect();
        packages.sort();
        for pkg in packages {
            out.push(Workload::new(pkg.clone(), python_cmd(venv_python, &["-m", &pkg])));
        }
    }
    for name in ["main.py", "app.py", "cli.py"] {
        if scan.root_files.contains(name) && has_main_guard(&root.join(name)) {
            out.push(Workload::new(name.trim_end_matches(".py"), python_cmd(venv_python, &[name])));
        }
    }
    out.truncate(3);
    out
}

/// Look at `root` and say what it is. `Ok(None)` when it holds no Python files outside ignored folders.
pub fn detect(root: &Path) -> Result<Option<Detection>> {
    let scan = scan(root);
    if !scan.has_py {
        return Ok(None);
    }
    let mut notes = Vec::new();
    let pyproject = read_pyproject(root);
    if let Some(problem) = &pyproject.problem {
        notes.push(problem.clone());
    }
    let mut deps = pyproject.deps.clone();
    read_requirements(root, &mut deps);
    read_pipfile(root, &mut deps);
    let manager = package_manager(root, &pyproject, has_requirements_file(root));
    let uv = manager.as_deref() == Some("uv");
    let frameworks: Vec<String> = FRAMEWORKS.iter().filter(|f| deps.contains(**f)).map(|f| (*f).to_string()).collect();
    let roots = source_roots(root);

    let (runtime, runtime_version, in_venv) = find_python(root).unwrap_or_default();
    if runtime.is_empty() {
        notes.push(
            "No Python 3.9 or newer was found. Install it, or create a .venv in the project, before measuring.".into(),
        );
    } else if !in_venv {
        notes.push(format!(
            "No .venv or venv folder found: {runtime} would run the project. If it needs installed packages, create a .venv first."
        ));
    }

    let uses_pytest = deps.contains("pytest")
        || scan.pytest_files
        || pyproject.tools.contains("pytest")
        || exists(root, "pytest.ini")
        || scan.has_conftest
        || ini_has(root, "tox.ini", "[pytest]")
        || ini_has(root, "setup.cfg", "[tool:pytest]");
    let test = if uses_pytest {
        Some(shell(if uv { "uv run pytest -q" } else { "python -m pytest -q" }))
    } else if scan.tests_dir && scan.unittest_files {
        Some(shell("python -m unittest -q"))
    } else {
        None
    };
    if test.is_none() {
        notes.push(
            "No test command was found. Without one the referee has only recorded calls and the workload to compare."
                .into(),
        );
    }

    let run = |tool: &str| if uv { format!("uv run {tool}") } else { tool.to_string() };
    let lint = if exists(root, "ruff.toml") || exists(root, ".ruff.toml") || pyproject.tools.contains("ruff") {
        Some(shell(&run("ruff check .")))
    } else if exists(root, ".flake8") || ini_has(root, "setup.cfg", "[flake8]") || ini_has(root, "tox.ini", "[flake8]")
    {
        Some(shell(&run("flake8")))
    } else {
        None
    };
    let typecheck = if exists(root, "mypy.ini")
        || exists(root, ".mypy.ini")
        || pyproject.tools.contains("mypy")
        || ini_has(root, "setup.cfg", "[mypy]")
    {
        Some(shell(&run("mypy .")))
    } else if exists(root, "pyrightconfig.json") || pyproject.tools.contains("pyright") {
        Some(shell(&run("pyright")))
    } else {
        None
    };

    if scan.manage_py {
        notes.push(
            "manage.py found: this looks like a Django server; add a server workload with a drive command.".into(),
        );
    } else if frameworks.iter().any(|f| ["fastapi", "flask", "starlette"].contains(&f.as_str())) {
        notes.push(
            "This looks like a web service: add a server workload with a drive command that sends it requests.".into(),
        );
    }
    if frameworks.iter().any(|f| f == "celery") {
        notes.push("celery found: background tasks run in other processes; the probe follows them, but the workload must start them.".into());
    }

    let links = [".venv", "venv"].iter().filter(|v| root.join(v).is_dir()).map(|v| (*v).to_string()).collect();
    let found_workloads = workloads(root, &scan, &roots, (in_venv && !runtime.is_empty()).then_some(runtime.as_str()));
    Ok(Some(Detection {
        languages: vec![Language::Python],
        runtime,
        runtime_version,
        package_manager: manager,
        frameworks,
        workloads: found_workloads,
        source_roots: roots,
        test,
        lint,
        typecheck,
        build: None,
        links,
        exclude: EXCLUDE.iter().map(|s| (*s).to_string()).collect(),
        notes,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn detect_in(files: &[(&str, &str)]) -> (tempfile::TempDir, Detection) {
        let dir = tempfile::tempdir().unwrap();
        for (rel, text) in files {
            write(dir.path(), rel, text);
        }
        let found = detect(dir.path()).unwrap().expect("a python project");
        (dir, found)
    }

    #[test]
    fn a_folder_without_python_files_is_not_a_python_project() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "readme.md", "hello");
        write(dir.path(), ".venv/lib/site-packages/x.py", "x = 1");
        write(dir.path(), "build/gen.py", "x = 1");
        write(dir.path(), "node_modules/a/b.py", "x = 1");
        assert!(detect(dir.path()).unwrap().is_none());
    }

    #[test]
    fn a_uv_project_with_a_src_layout_and_pytest() {
        let (dir, d) = detect_in(&[
            (
                "pyproject.toml",
                "[project]\nname = \"shop\"\ndependencies = [\"fastapi>=0.100\", \"SQLAlchemy[asyncio]==2.0\", \"pydantic\"]\n[dependency-groups]\ndev = [\"pytest>=8\", \"numpy\"]\n[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n",
            ),
            ("uv.lock", ""),
            ("src/shop/__init__.py", ""),
            ("src/shop/__main__.py", "print('hi')"),
            ("tests/test_a.py", "def test_a(): pass"),
        ]);
        assert_eq!(d.languages, [Language::Python]);
        assert_eq!(d.package_manager.as_deref(), Some("uv"));
        assert_eq!(d.frameworks, ["fastapi", "sqlalchemy", "numpy", "pydantic"]);
        assert_eq!(d.source_roots, ["src"]);
        assert_eq!(d.test, Some(Cmd::Shell("uv run pytest -q".into())));
        assert_eq!(d.lint, Some(Cmd::Shell("uv run ruff check .".into())));
        assert_eq!(d.typecheck, Some(Cmd::Shell("uv run mypy .".into())));
        assert_eq!(d.workloads.len(), 1);
        assert_eq!(d.workloads[0].name, "shop");
        assert_eq!(d.workloads[0].run, Cmd::Shell("python -m shop".into()));
        assert!(d.notes.iter().any(|n| n.contains("web service")));
        drop(dir);
    }

    #[test]
    fn a_flat_pip_project_with_unittest_and_flake8() {
        let (_dir, d) = detect_in(&[
            ("requirements.txt", "# web\nDjango==4.2  # pinned\nrequests[socks]>=2\n-r other.txt\n-e .\n"),
            ("setup.cfg", "[flake8]\nmax-line-length = 100\n[mypy]\nignore_missing_imports = True\n"),
            ("manage.py", "import sys"),
            ("app/__init__.py", ""),
            ("tests/test_models.py", "import unittest\nclass T(unittest.TestCase):\n    pass\n"),
        ]);
        assert_eq!(d.package_manager.as_deref(), Some("pip"));
        assert_eq!(d.frameworks, ["django"]);
        assert_eq!(d.source_roots, ["."]);
        assert_eq!(d.test, Some(Cmd::Shell("python -m unittest -q".into())));
        assert_eq!(d.lint, Some(Cmd::Shell("flake8".into())));
        assert_eq!(d.typecheck, Some(Cmd::Shell("mypy .".into())));
        assert!(
            d.notes.iter().any(|n| n.starts_with("manage.py found: this looks like a Django server")),
            "{:?}",
            d.notes
        );
    }

    #[test]
    fn package_managers_come_from_lock_files() {
        for (lock, want) in
            [("poetry.lock", "poetry"), ("pdm.lock", "pdm"), ("Pipfile.lock", "pipenv"), ("uv.lock", "uv")]
        {
            let (_dir, d) = detect_in(&[("a.py", "x = 1"), (lock, "")]);
            assert_eq!(d.package_manager.as_deref(), Some(want), "{lock}");
        }
        let (_dir, d) = detect_in(&[("a.py", "x = 1")]);
        assert_eq!(d.package_manager, None);
    }

    #[test]
    fn poetry_and_pipfile_dependencies_are_read() {
        let (_dir, d) = detect_in(&[
            (
                "pyproject.toml",
                "[tool.poetry]\nname = \"x\"\n[tool.poetry.dependencies]\npython = \"^3.11\"\nFlask = \"^3\"\n[tool.poetry.group.dev.dependencies]\npytest = \"^8\"\n",
            ),
            ("Pipfile", "[packages]\ncelery = \"*\"\n[dev-packages]\npandas = \"*\"\n"),
            ("a.py", "x = 1"),
        ]);
        assert_eq!(d.frameworks, ["flask", "celery", "pandas"]);
        assert_eq!(d.test, Some(Cmd::Shell("python -m pytest -q".into())));
    }

    #[test]
    fn a_broken_pyproject_is_a_note_not_a_failure() {
        let (_dir, d) = detect_in(&[("pyproject.toml", "[project\nname ="), ("a.py", "x = 1")]);
        assert!(d.notes.iter().any(|n| n.contains("pyproject.toml could not be read")), "{:?}", d.notes);
    }

    #[test]
    fn obvious_workloads_only() {
        let (_dir, d) = detect_in(&[
            ("main.py", "def main():\n    pass\n\nif __name__ == \"__main__\":\n    main()\n"),
            ("app.py", "def main():\n    pass\n"),
            ("cli.py", "if __name__ == '__main__':\n    print(1)\n"),
            ("tool/__init__.py", ""),
            ("tool/__main__.py", "print(1)"),
        ]);
        let names: Vec<&str> = d.workloads.iter().map(|w| w.name.as_str()).collect();
        assert_eq!(names, ["tool", "main", "cli"]);
        assert_eq!(d.workloads[1].run, Cmd::Shell("python main.py".into()));
    }

    #[test]
    fn a_tests_folder_that_only_imports_pytest_is_a_pytest_project() {
        let (_dir, d) = detect_in(&[
            ("pyproject.toml", "[project]\nname = \"x\"\n"),
            ("pkg/__init__.py", ""),
            ("tests/test_a.py", "import pytest\n\ndef test_a():\n    assert True\n"),
        ]);
        assert_eq!(d.test, Some(Cmd::Shell("python -m pytest -q".into())));
        let (_dir, d) = detect_in(&[("pkg/__init__.py", ""), ("tests/test_b.py", "def test_b():\n    assert 1\n")]);
        assert_eq!(d.test, Some(Cmd::Shell("python -m pytest -q".into())), "plain test functions need pytest");
        let (_dir, d) = detect_in(&[
            ("pkg/__init__.py", ""),
            (
                "tests/test_c.py",
                "import unittest\n\nclass T(unittest.TestCase):\n    def test_c(self):\n        pass\n",
            ),
        ]);
        assert_eq!(d.test, Some(Cmd::Shell("python -m unittest -q".into())), "methods of a TestCase are not pytest");
    }

    #[test]
    fn a_project_without_any_test_says_that_no_test_command_was_found() {
        let (_dir, d) = detect_in(&[("a.py", "x = 1")]);
        assert_eq!(d.test, None);
        assert!(d.notes.iter().any(|n| n.starts_with("No test command was found")), "{:?}", d.notes);
    }

    #[test]
    fn workloads_use_the_projects_own_interpreter_when_it_lives_in_a_virtual_environment() {
        let dir = tempfile::tempdir().unwrap();
        let venv = dir.path().join(".venv");
        let made =
            Command::new(crate::testkit::python()).args(["-m", "venv", "--without-pip"]).arg(&venv).output().unwrap();
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
        write(dir.path(), "src/pkg/__init__.py", "");
        write(dir.path(), "src/pkg/__main__.py", "print(1)");
        write(dir.path(), "main.py", "if __name__ == '__main__':\n    print(2)\n");
        let d = detect(dir.path()).unwrap().unwrap();
        let venv_python = if cfg!(windows) { venv.join("Scripts/python.exe") } else { venv.join("bin/python") };
        assert_eq!(
            Path::new(&d.runtime).canonicalize().unwrap(),
            venv_python.canonicalize().unwrap(),
            "the venv is the runtime: {}",
            d.runtime
        );
        let module = d.workloads.iter().find(|w| w.name == "pkg").expect("the package workload");
        assert_eq!(module.run, Cmd::Argv(vec![d.runtime.clone(), "-m".into(), "pkg".into()]));
        let script = d.workloads.iter().find(|w| w.name == "main").expect("the script workload");
        assert_eq!(script.run, Cmd::Argv(vec![d.runtime.clone(), "main.py".into()]));
        assert_eq!(d.links, [".venv"]);
        assert_eq!(d.source_roots, ["src"]);
    }

    #[test]
    fn links_and_excludes_are_listed() {
        let (_dir, d) =
            detect_in(&[("a.py", "x = 1"), (".venv/pyvenv.cfg", "home = x"), ("venv/pyvenv.cfg", "home = x")]);
        assert_eq!(d.links, [".venv", "venv"]);
        assert_eq!(d.exclude, EXCLUDE.map(String::from));
        assert!(d.exclude.contains(&"**/migrations/**".to_string()) && d.exclude.contains(&".eggs/**".to_string()));
    }

    #[test]
    fn paths_with_spaces_and_non_ascii_letters_are_fine() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("Mi proyecto ñandú 日本");
        write(&root, "pkg/__init__.py", "");
        write(&root, "pkg/mod.py", "x = 1");
        write(&root, "requirements.txt", "flask\n");
        let d = detect(&root).unwrap().unwrap();
        assert_eq!(d.frameworks, ["flask"]);
        assert!(!d.runtime.is_empty(), "an interpreter is found: {:?}", d.notes);
    }

    #[test]
    fn crlf_files_are_read_the_same() {
        let (_dir, d) = detect_in(&[("requirements.txt", "django==4\r\nnumpy\r\n"), ("a.py", "x = 1\r\n")]);
        assert_eq!(d.frameworks, ["django", "numpy"]);
    }

    #[test]
    fn the_interpreter_is_found_and_asked_for_its_version() {
        let (_dir, d) = detect_in(&[("a.py", "x = 1")]);
        assert!(Path::new(&d.runtime).is_absolute(), "{}", d.runtime);
        let (major, minor) = major_minor(&d.runtime_version).expect("a version");
        assert!(major == 3 && minor >= 9, "{}", d.runtime_version);
    }

    #[test]
    fn requirement_lines_become_names() {
        assert_eq!(requirement_name("requests[socks]>=2.0 ; python_version < '3.12'").as_deref(), Some("requests"));
        assert_eq!(requirement_name("Typing_Extensions==4").as_deref(), Some("typing-extensions"));
        assert_eq!(requirement_name(""), None);
        assert_eq!(requirement_name("==1"), None);
    }
}
