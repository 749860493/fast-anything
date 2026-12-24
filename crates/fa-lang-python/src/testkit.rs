//! Helpers for the tests that run the real Python on real temporary projects.

use crate::adapter;
use fa_core::capture::Case;
use fa_core::protocol::{HarnessReply, HarnessRequest, ProbeMode, ProbeReport, ProbeSpec};
use fa_core::traits::{Detection, LanguageAdapter};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::OnceLock;

/// The interpreter the tests use: `FAST_ANYTHING_TEST_PYTHON`, else the one detection finds.
pub fn python() -> String {
    static PYTHON: OnceLock<String> = OnceLock::new();
    PYTHON
        .get_or_init(|| {
            if let Ok(p) = std::env::var("FAST_ANYTHING_TEST_PYTHON") {
                return p;
            }
            let dir = tempfile::tempdir().unwrap();
            crate::detect::find_python(dir.path())
                .map(|(p, _, _)| p)
                .expect("a Python 3.9+ on PATH (or set FAST_ANYTHING_TEST_PYTHON)")
        })
        .clone()
}

/// A temporary project whose path has spaces and non-ASCII letters, so every test exercises them.
#[derive(Debug)]
pub struct Project {
    pub dir: tempfile::TempDir,
    pub root: PathBuf,
    pub rt: PathBuf,
}

impl Project {
    pub fn new(files: &[(&str, &str)]) -> Project {
        let dir = tempfile::Builder::new().prefix("fa lang é ").tempdir().unwrap();
        let root = dir.path().join("my project ñ");
        fs::create_dir_all(&root).unwrap();
        let rt = dir.path().join("rt python");
        adapter().install_runtime(&rt).unwrap();
        let project = Project { dir, root, rt };
        for (rel, text) in files {
            project.write(rel, text);
        }
        project
    }

    pub fn write(&self, rel: &str, text: &str) {
        let path = self.root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    /// A folder that stands in for the system temp folder of the processes a test starts (it is passed as
    /// `TMP`, `TEMP` and `TMPDIR`). It is outside the project so test scratch files are isolated.
    pub fn private_temp(&self) -> PathBuf {
        let temp = self.dir.path().join("private temp é");
        fs::create_dir_all(&temp).unwrap();
        temp
    }

    pub fn out_dir(&self) -> PathBuf {
        let out = self.dir.path().join("out");
        fs::create_dir_all(&out).unwrap();
        out
    }

    pub fn spec(&self, mode: ProbeMode) -> ProbeSpec {
        ProbeSpec {
            mode,
            root: self.root.to_string_lossy().into_owned(),
            out_dir: self.out_dir().to_string_lossy().into_owned(),
            ..ProbeSpec::default()
        }
    }

    pub fn detection(&self, roots: &[&str]) -> Detection {
        Detection {
            runtime: python(),
            source_roots: roots.iter().map(|s| (*s).to_string()).collect(),
            ..Detection::default()
        }
    }
}

/// What a probed run left behind.
#[derive(Debug)]
pub struct Probed {
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
    pub reports: Vec<ProbeReport>,
    pub cases: Vec<Case>,
}

impl Probed {
    /// The report of the process that ran the first command (the one with the most wall time).
    pub fn main(&self) -> &ProbeReport {
        self.reports.iter().max_by(|a, b| a.wall_s.total_cmp(&b.wall_s)).expect("a probe report")
    }
}

/// Run `python <args>` in the project with the probe on.
pub fn run_probed(project: &Project, spec: &ProbeSpec, args: &[&str]) -> Probed {
    run_probed_in(&python(), project, spec, args, &[])
}

/// Like [`run_probed`], with another interpreter and extra environment variables.
pub fn run_probed_in(
    python: &str,
    project: &Project,
    spec: &ProbeSpec,
    args: &[&str],
    extra_env: &[(&str, &str)],
) -> Probed {
    let spec_file = project.dir.path().join("spec.json");
    fs::write(&spec_file, serde_json::to_string(spec).unwrap()).unwrap();
    let mut cmd = Command::new(python);
    cmd.args(args).current_dir(&project.root);
    for (k, v) in adapter().probe_env(&project.rt, &spec_file).unwrap() {
        cmd.env(k, v);
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let out = cmd.output().unwrap();
    let (reports, cases) = read_outputs(Path::new(&spec.out_dir));
    Probed {
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        success: out.status.success(),
        reports,
        cases,
    }
}

/// The reports and cases the probes in `out_dir` have written so far.
pub fn read_outputs(out_dir: &Path) -> (Vec<ProbeReport>, Vec<Case>) {
    let mut reports = Vec::new();
    let mut cases = Vec::new();
    let mut names: Vec<_> = fs::read_dir(out_dir).unwrap().flatten().map(|e| e.path()).collect();
    names.sort();
    for path in names {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if name.starts_with("probe-") && name.ends_with(".json") {
            let text = fs::read_to_string(&path).unwrap();
            reports.push(
                serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name} is not a ProbeReport: {e}\n{text}")),
            );
        } else if name.starts_with("cases-") && name.ends_with(".jsonl") {
            for line in fs::read_to_string(&path).unwrap().lines().filter(|l| !l.trim().is_empty()) {
                cases.push(
                    serde_json::from_str(line)
                        .unwrap_or_else(|e| panic!("{name} has a line that is not a Case: {e}\n{line}")),
                );
            }
        }
    }
    (reports, cases)
}

/// Like [`run_probed_in`], with the temp folder of the processes pointed at [`Project::private_temp`]: the
/// project's own files are outside it, as they are in real life.
pub fn run_probed_outside(project: &Project, spec: &ProbeSpec, args: &[&str], extra_env: &[(&str, &str)]) -> Probed {
    let temp = project.private_temp().to_string_lossy().into_owned();
    let mut env: Vec<(&str, &str)> = vec![("TMP", &temp), ("TEMP", &temp), ("TMPDIR", &temp)];
    env.extend_from_slice(extra_env);
    run_probed_in(&python(), project, spec, args, &env)
}

/// A running harness: requests and replies are the typed protocol messages.
#[derive(Debug)]
pub struct Harness {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    pub lines: Vec<String>,
}

impl Harness {
    pub fn start(project: &Project, tree: &Path, roots: &[&str]) -> Harness {
        Harness::start_with_env(project, tree, roots, &[])
    }

    /// A harness that runs under the interpreter in `detection` (a virtual environment, say).
    pub fn start_detected(project: &Project, tree: &Path, detection: &Detection) -> Harness {
        Harness::launch(adapter().harness(&project.rt, tree, detection).unwrap(), &[])
    }

    /// A harness whose temp folder is [`Project::private_temp`]: files of the tree are outside it, so the
    /// closed room treats them as the outside world (as it does for a real project).
    pub fn start_closed(project: &Project, tree: &Path, roots: &[&str]) -> Harness {
        let temp = project.private_temp().to_string_lossy().into_owned();
        Harness::start_with_env(project, tree, roots, &[("TMP", &temp), ("TEMP", &temp), ("TMPDIR", &temp)])
    }

    /// A harness started with extra environment variables.
    pub fn start_with_env(project: &Project, tree: &Path, roots: &[&str], extra_env: &[(&str, &str)]) -> Harness {
        Harness::launch(adapter().harness(&project.rt, tree, &project.detection(roots)).unwrap(), extra_env)
    }

    fn launch(launch: fa_core::traits::Launch, extra_env: &[(&str, &str)]) -> Harness {
        let mut cmd = Command::new(&launch.program);
        cmd.args(&launch.args)
            .current_dir(&launch.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        for (k, v) in &launch.env {
            cmd.env(k, v);
        }
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Harness { child, stdin, stdout, lines: Vec::new() }
    }

    /// Send one request and read its reply line. Every line read is kept in `lines`.
    pub fn ask(&mut self, request: &HarnessRequest) -> HarnessReply {
        self.ask_raw(&serde_json::to_string(request).unwrap())
    }

    pub fn ask_raw(&mut self, line: &str) -> HarnessReply {
        writeln!(self.stdin, "{line}").unwrap();
        self.stdin.flush().unwrap();
        let mut reply = String::new();
        let n = self.stdout.read_line(&mut reply).unwrap();
        assert!(n > 0, "the harness closed the channel");
        self.lines.push(reply.clone());
        serde_json::from_str(&reply).unwrap_or_else(|e| panic!("not a reply line: {e}\n{reply}"))
    }

    pub fn hello(&mut self) -> HarnessReply {
        self.ask(&HarnessRequest::Hello { version: 1, pin: None })
    }

    /// Say hello with a pin: the clock and the seed every call of this session starts from.
    pub fn hello_pinned(&mut self, clock_ms: u64, seed: u64) -> HarnessReply {
        self.ask(&HarnessRequest::Hello { version: 1, pin: Some(fa_core::protocol::Pin { clock_ms, seed }) })
    }

    /// Load a function and return its handle.
    pub fn load(&mut self, file: &str, name: &str) -> u32 {
        let reply = self.ask(&HarnessRequest::Load { target: fa_core::SymbolRef::new(file, name, 0) });
        assert!(reply.ok, "load {name}: {:?}", reply.error);
        reply.handle.expect("a handle")
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = writeln!(self.stdin, r#"{{"op":"bye"}}"#);
        let _ = self.stdin.flush();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A virtual environment with pytest, numpy and pydantic in it, made once with `uv` and kept for later
/// runs. `None` (with a message on stderr) when `uv` is missing or cannot reach the network.
pub fn tools_venv() -> Option<PathBuf> {
    static VENV: OnceLock<Option<PathBuf>> = OnceLock::new();
    VENV.get_or_init(make_tools_venv).clone()
}

fn make_tools_venv() -> Option<PathBuf> {
    let uv = which::which("uv").ok()?;
    let version = {
        let out =
            Command::new(python()).args(["-c", "import sys; print('%d.%d' % sys.version_info[:2])"]).output().ok()?;
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    let venv = std::env::temp_dir().join(format!("fa-lang-python-tools-venv-{version}"));
    let py = venv_python(&venv);
    let works = |py: &Path| {
        // An interrupted install can leave importable namespace packages
        // with no implementation. Check the APIs used by the wire tests.
        Command::new(py)
            .args(["-c", "from pytest import main; from numpy import ndarray; from pydantic import BaseModel"])
            .output()
            .is_ok_and(|o| o.status.success())
    };
    if py.is_file() && works(&py) {
        return Some(venv);
    }
    let _ = fs::remove_dir_all(&venv);
    let made = Command::new(&uv).arg("venv").arg("--python").arg(python()).arg(&venv).output().ok()?;
    if !made.status.success() {
        eprintln!("skipping: uv venv failed: {}", String::from_utf8_lossy(&made.stderr));
        return None;
    }
    let installed = Command::new(&uv)
        .args(["pip", "install", "--python"])
        .arg(&py)
        .args(["pytest", "numpy", "pydantic"])
        .output()
        .ok()?;
    if !installed.status.success() || !works(&py) {
        eprintln!(
            "skipping: could not install pytest, numpy and pydantic: {}",
            String::from_utf8_lossy(&installed.stderr)
        );
        let _ = fs::remove_dir_all(&venv);
        return None;
    }
    Some(venv)
}

pub fn venv_python(venv: &Path) -> PathBuf {
    if cfg!(windows) { venv.join("Scripts").join("python.exe") } else { venv.join("bin").join("python") }
}

/// The entries of a dict on the wire: a plain JSON object, or the pairs of a `dict` tag (order lost).
pub fn dict_of(value: &serde_json::Value) -> serde_json::Map<String, serde_json::Value> {
    if fa_core::wire::tag(value) == Some("dict") {
        return value["v"]
            .as_array()
            .expect("the pairs of a dict")
            .iter()
            .map(|pair| (pair[0].as_str().expect("a string key").to_string(), pair[1].clone()))
            .collect();
    }
    value.as_object().expect("a dict on the wire").clone()
}

/// The names of the functions in a report, project functions only.
pub fn project_names(report: &ProbeReport) -> Vec<String> {
    report.functions.iter().filter(|f| f.project).map(|f| f.name.clone()).collect()
}

/// A tiny web server on a free local port. It counts the connections it gets and answers each with a
/// fixed page, so a test can tell whether something really reached it.
pub struct Server {
    pub port: u16,
    hits: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    bodies: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
}

impl Server {
    /// Start listening. The thread ends with the test process.
    pub fn start() -> Server {
        use std::io::Read;
        use std::sync::atomic::Ordering;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let bodies = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let (counter, seen) = (std::sync::Arc::clone(&hits), std::sync::Arc::clone(&bodies));
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                counter.fetch_add(1, Ordering::SeqCst);
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(300)));
                let mut buf = [0u8; 8192];
                let mut got = Vec::new();
                while let Ok(n) = stream.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    got.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&got).into_owned();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                    let wanted = head
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if body.len() >= wanted {
                        break;
                    }
                }
                seen.lock().unwrap().push(String::from_utf8_lossy(&got).into_owned());
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nreal");
            }
        });
        Server { port, hits, bodies }
    }

    /// How many connections the server has accepted.
    pub fn hits(&self) -> usize {
        self.hits.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The raw requests it received.
    pub fn requests(&self) -> Vec<String> {
        self.bodies.lock().unwrap().clone()
    }
}

/// A mail server that says yes to everything and keeps the messages it was given.
pub struct MailServer {
    pub port: u16,
    pub messages: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
}

impl MailServer {
    /// Start listening on a free local port.
    pub fn start() -> MailServer {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let messages = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let kept = std::sync::Arc::clone(&messages);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let kept = std::sync::Arc::clone(&kept);
                std::thread::spawn(move || {
                    let Ok(reader) = stream.try_clone() else { return };
                    let mut reader = BufReader::new(reader);
                    let _ = stream.write_all(b"220 test ready\r\n");
                    let (mut in_data, mut message) = (false, String::new());
                    let mut line = String::new();
                    loop {
                        line.clear();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 {
                            break;
                        }
                        if in_data {
                            if line.trim_end() == "." {
                                in_data = false;
                                kept.lock().unwrap().push(std::mem::take(&mut message));
                                let _ = stream.write_all(b"250 queued\r\n");
                            } else {
                                message.push_str(&line);
                            }
                            continue;
                        }
                        let word = line.trim().to_ascii_uppercase();
                        let reply: &[u8] = if word.starts_with("EHLO") || word.starts_with("HELO") {
                            b"250 test\r\n"
                        } else if word.starts_with("DATA") {
                            in_data = true;
                            b"354 go on\r\n"
                        } else if word.starts_with("QUIT") {
                            let _ = stream.write_all(b"221 bye\r\n");
                            break;
                        } else {
                            b"250 ok\r\n"
                        };
                        let _ = stream.write_all(reply);
                    }
                });
            }
        });
        MailServer { port, messages }
    }
}
