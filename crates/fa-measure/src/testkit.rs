//! Helpers shared by the tests of this crate: a real git repository in a folder with spaces and
//! non-ASCII letters, a project that has a FAKE language, and Python scripts to run in it.
//!
//! The fake language is a [`LanguageAdapter`] whose probe is a tiny `sitecustomize.py`. It reads
//! `FAST_PROBE_SPEC` and, when the process ends (or when the stop file appears), writes the
//! canned report and cases the test gave it. That is enough to test everything this crate does
//! with probes, without depending on the real language crates.

use fa_core::Project;
use fa_core::config::{Cmd, Config};
use fa_core::finding::PlayKind;
use fa_core::graph::{FileIndex, Graph, Symbol, SymbolKind};
use fa_core::lang::Language;
use fa_core::project::LangSetup;
use fa_core::traits::{Detection, LanguageAdapter, Launch, NativeRecipe};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The path of a Python interpreter, when there is one.
pub fn python() -> Option<String> {
    let names: &[&str] = if cfg!(windows) { &["python", "python3"] } else { &["python3", "python"] };
    names.iter().find_map(|name| fa_sys::proc::which(name)).map(|p| p.to_string_lossy().into_owned())
}

/// Skips the test (with a clear message) when there is no Python on `PATH`.
macro_rules! need_python {
    () => {
        match $crate::testkit::python() {
            Some(python) => python,
            None => {
                eprintln!("SKIPPED: no python on PATH, and this test runs Python scripts");
                return;
            }
        }
    };
}
pub(crate) use need_python;

/// The fake probe. It writes what the test put in `canned.json` under the key of the probe's mode
/// (`capture_tests` for a capture run with edge cases off, which is how the tests are recorded).
const FAKE_PROBE: &str = r#"
import atexit, json, os, threading, time
_path = os.environ.get("FAST_PROBE_SPEC")
if _path and os.path.isfile(_path):
    try:
        with open(_path, encoding="utf-8") as f:
            _spec = json.load(f)
        _here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(_here, "canned.json"), encoding="utf-8") as f:
            _canned = json.load(f)
    except Exception:
        _spec = None
    if _spec is not None:
        _log = os.environ.get("FAST_ANYTHING_TEST_SPEC_LOG")
        if _log:
            with open(_log, "a", encoding="utf-8") as f:
                f.write(json.dumps(_spec) + "\n")
        _done = []
        def _write():
            if _done:
                return
            _done.append(1)
            key = _spec.get("mode", "profile")
            if key == "capture" and not _spec.get("edge_cases", True):
                key = "capture_tests"
            entry = _canned.get(key) or {}
            out = _spec["out_dir"]
            pid = os.getpid()
            def put(name, text):
                tmp = os.path.join(out, name + ".tmp")
                with open(tmp, "w", encoding="utf-8", newline="\n") as f:
                    f.write(text)
                os.replace(tmp, os.path.join(out, name))
            if "report" in entry:
                report = dict(entry["report"])
                report["pid"] = pid
                report.setdefault("language", "python")
                put("probe-%d.json" % pid, json.dumps(report))
            if "cases" in entry:
                put("cases-%d.jsonl" % pid, "".join(json.dumps(c) + "\n" for c in entry["cases"]))
        atexit.register(_write)
        _stop = _spec.get("stop_file")
        if _stop:
            def _watch():
                while True:
                    if os.path.exists(_stop):
                        _write()
                        os._exit(0)
                    time.sleep(0.05)
            threading.Thread(target=_watch, daemon=True).start()
"#;

/// A language adapter for tests.
#[derive(Debug, Clone)]
pub struct FakeLang {
    /// What the fake probe writes, by mode: `{"profile": {"report": {...}}, "capture": {"cases": [...]}}`.
    pub canned: Value,
}

impl LanguageAdapter for FakeLang {
    fn name(&self) -> &'static str {
        "fake"
    }

    fn languages(&self) -> &'static [Language] {
        &[Language::Python]
    }

    fn detect(&self, _root: &Path) -> anyhow::Result<Option<Detection>> {
        Ok(None)
    }

    fn install_runtime(&self, rt_dir: &Path) -> anyhow::Result<()> {
        std::fs::create_dir_all(rt_dir)?;
        std::fs::write(rt_dir.join("sitecustomize.py"), FAKE_PROBE)?;
        std::fs::write(rt_dir.join("canned.json"), serde_json::to_vec(&self.canned)?)?;
        Ok(())
    }

    fn probe_env(&self, rt_dir: &Path, spec_file: &Path) -> anyhow::Result<Vec<(String, String)>> {
        let mut paths = vec![rt_dir.to_path_buf()];
        if let Some(existing) = std::env::var_os("PYTHONPATH") {
            paths.extend(std::env::split_paths(&existing));
        }
        Ok(vec![
            ("PYTHONPATH".into(), std::env::join_paths(paths)?.to_string_lossy().into_owned()),
            ("FAST_PROBE_SPEC".into(), spec_file.display().to_string()),
        ])
    }

    fn tree_env(&self, tree: &Path, _detection: &Detection) -> Vec<(String, String)> {
        vec![("FAST_ANYTHING_TEST_TREE".into(), tree.display().to_string())]
    }

    fn harness(&self, _rt_dir: &Path, tree: &Path, _detection: &Detection) -> anyhow::Result<Launch> {
        Ok(Launch { program: "python".into(), args: vec![], env: vec![], cwd: tree.into() })
    }

    fn brief_notes(&self, _play: PlayKind) -> Vec<String> {
        Vec::new()
    }

    fn native_recipe(&self, _root: &Path, _detection: &Detection) -> Option<NativeRecipe> {
        None
    }
}

/// A git repository in a folder whose name has spaces and non-ASCII letters, with a sibling folder
/// for isolated copies.
#[derive(Debug)]
pub struct Sandbox {
    _dir: tempfile::TempDir,
    pub root: PathBuf,
    pub work: PathBuf,
}

impl Sandbox {
    /// A repository with these files in a first commit (`fast.toml` and a `.gitignore` for
    /// `.fast/` are added).
    pub fn new(files: &[(&str, &str)]) -> Sandbox {
        let dir = tempfile::Builder::new().prefix("fa measure é 日本 ").tempdir().unwrap();
        let root = dir.path().join("my repo");
        let work = dir.path().join("work é");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let sandbox = Sandbox { _dir: dir, root, work };
        sandbox.git(&["init", "-q", "-b", "main"]);
        sandbox.git(&["config", "core.autocrlf", "false"]);
        sandbox.write("fast.toml", "[project]\n");
        sandbox.write(".gitignore", ".fast/\n");
        for (path, text) in files {
            sandbox.write(path, text);
        }
        sandbox.commit("start");
        sandbox
    }

    /// Runs plain git in the project folder (or in `dir`).
    pub fn git_in(&self, dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.quotepath=off"])
            .args(args)
            .current_dir(dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_string()
    }

    pub fn git(&self, args: &[&str]) -> String {
        self.git_in(&self.root, args)
    }

    /// Writes a file (making its folders) in the project folder.
    pub fn write(&self, rel: &str, text: &str) {
        write_in(&self.root, rel, text);
    }

    /// Commits everything and returns the commit.
    pub fn commit(&self, message: &str) -> String {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", message]);
        self.git(&["rev-parse", "HEAD"])
    }

    /// A project with the fake language over this repository.
    pub fn project(&self, config: Config, canned: Value) -> Project {
        Project::new(&self.root, config, vec![fake(canned, Detection::default())])
    }

    /// A project with no language at all: no probe can be loaded.
    pub fn bare_project(&self, config: Config) -> Project {
        Project::new(&self.root, config, Vec::new())
    }
}

/// The fake language, with what its adapter detected.
pub fn fake(canned: Value, detection: Detection) -> LangSetup {
    LangSetup { adapter: Arc::new(FakeLang { canned }), detection }
}

/// Writes a file, making its folders.
pub fn write_in(dir: &Path, rel: &str, text: &str) {
    let file = dir.join(rel);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

pub fn read_in(dir: &Path, rel: &str) -> String {
    std::fs::read_to_string(dir.join(rel)).unwrap()
}

/// `python <script> <args...>` as a command that runs without a shell.
pub fn py(python: &str, script: &str, args: &[&str]) -> Cmd {
    let mut argv = vec![python.to_string(), script.to_string()];
    argv.extend(args.iter().map(|a| (*a).to_string()));
    Cmd::Argv(argv)
}

/// `python -c <code>`.
pub fn py_code(python: &str, code: &str) -> Cmd {
    Cmd::Argv(vec![python.to_string(), "-c".to_string(), code.to_string()])
}

/// A graph with these symbols in one file: `(name, first line, last line)`.
pub fn graph(file: &str, symbols: &[(&str, u32, u32)]) -> Graph {
    Graph {
        files: vec![FileIndex {
            path: file.to_string(),
            language: Language::Python,
            hash: String::new(),
            lines: 100,
            parse_errors: 0,
            symbols: symbols
                .iter()
                .map(|(name, line, end)| Symbol {
                    name: (*name).to_string(),
                    kind: SymbolKind::Function,
                    line: *line,
                    end_line: *end,
                    ..Symbol::default()
                })
                .collect(),
            imports: Vec::new(),
        }],
    }
}

/// A canned profile report with the functions given as `(file, name, line, self_s, total_s)`
/// (project code) so tests can say what the fake probe reports.
pub fn report_with(functions: &[(&str, &str, u32, f64, f64)]) -> Value {
    json!({
        "wall_s": 1.0,
        "interval_s": 0.002,
        "functions": functions.iter().map(|(file, name, line, self_s, total_s)| json!({
            "file": file, "name": name, "line": line, "project": true,
            "self_s": self_s, "total_s": total_s,
        })).collect::<Vec<_>>(),
    })
}

/// A port nobody listens on now.
pub fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

/// Whether something accepts connections on the port.
pub fn listening(port: u16) -> bool {
    std::net::TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        std::time::Duration::from_millis(300),
    )
    .is_ok()
}

/// A small HTTP server for server workloads: `server.py <port> [<seconds to wait first>]`. It
/// prints `READY on <port>`, answers every GET with 200 (404 for `/missing`) and notes each path
/// in `hits.txt`.
pub const SERVER_PY: &str = r#"
import socket, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
socket.getfqdn = lambda name="": name  # HTTPServer looks its own name up: half a minute on some machines
port = int(sys.argv[1])
delay = float(sys.argv[2]) if len(sys.argv) > 2 else 0.0
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        with open("hits.txt", "a") as f:
            f.write(self.path + "\n")
        body = b"ok"
        self.send_response(404 if self.path == "/missing" else 200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
time.sleep(delay)
server = HTTPServer(("127.0.0.1", port), Handler)
print("READY on", port, flush=True)
server.serve_forever()
"#;

/// Calls `/a` and `/b` of the server on the port given: `drive.py <port> [<exit code>]`.
pub const DRIVE_PY: &str = r#"
import sys, urllib.request
port = sys.argv[1]
for path in ("/a", "/b"):
    urllib.request.urlopen("http://127.0.0.1:%s%s" % (port, path)).read()
sys.exit(int(sys.argv[2]) if len(sys.argv) > 2 else 0)
"#;
