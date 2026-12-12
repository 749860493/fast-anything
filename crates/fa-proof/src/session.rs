//! One running harness: a long-lived process in a source tree that answers calls one line at a time.
//!
//! The referee starts one in the original's tree and one in the candidate's, and sends both the
//! same calls (see [`fa_core::protocol`] for the lines). A [`Session`] is that conversation:
//! start it, load a target function, call it. It never trusts the process: a call that does not
//! answer in time kills the whole process tree, a process that dies mid-call becomes a crash
//! answer with the end of what it wrote to stderr, and a line that is not a JSON object is a
//! protocol error. A session that lost its process stays dead until [`Session::restart`].
//!
//! No async runtime: one thread reads the harness's output into a channel, one thread writes the
//! requests (so a harness that stops reading cannot block the caller), and the caller waits on the
//! channel with a time limit.

use crate::compare::Answer;
use anyhow::Context as _;
use fa_core::Fault;
use fa_core::graph::SymbolRef;
use fa_core::lang::Language;
use fa_core::protocol::{CaseInput, HarnessReply, HarnessRequest, PROTOCOL_VERSION, Pin, ReplayMode};
use fa_core::traits::Launch;
use fa_sys::proc::{Command, Running};
use std::collections::HashMap;
use std::io::{BufRead as _, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, ChildStdout};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

/// Longest reply line accepted, in bytes. A longer one ends the session.
const MAX_LINE: usize = 64 * 1024 * 1024;
/// Extra time past a call's own limit before the harness is declared hung.
const GRACE: Duration = Duration::from_secs(2);
/// How long the harness has to answer `hello` unless told otherwise.
const START_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a target has to load (importing a project can be slow).
const LOAD_TIMEOUT: Duration = Duration::from_secs(60);
/// How much of stderr is quoted in a message, in bytes.
const TAIL_BYTES: usize = 4096;
/// How much of an odd line is quoted in a message, in characters.
const QUOTE_CHARS: usize = 120;

/// What the reader thread passes on.
enum Line {
    Text(String),
    /// The line went past the cap; nothing more is read.
    TooLarge,
    /// The output ended: the process is gone (or closed its output).
    End,
}

/// The process and the threads that serve it.
struct Link {
    running: Running,
    to_child: Sender<String>,
    from_child: Receiver<Line>,
    log: PathBuf,
    /// The log is ours (the caller gave none) and is removed when the link goes.
    temp_log: bool,
}

impl Drop for Link {
    fn drop(&mut self) {
        self.running.kill_tree();
        if self.temp_log {
            let _ = std::fs::remove_file(&self.log);
        }
    }
}

/// A conversation with one harness process.
pub struct Session {
    launch: Launch,
    extra_env: Vec<(String, String)>,
    pin: Pin,
    stderr_log: Option<PathBuf>,
    start_timeout: Duration,
    link: Option<Link>,
    handles: HashMap<String, u32>,
    language: Language,
    runtime: String,
    starts: u32,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("program", &self.launch.program)
            .field("alive", &self.link.is_some())
            .field("language", &self.language)
            .field("runtime", &self.runtime)
            .finish_non_exhaustive()
    }
}

fn quote(text: &str) -> String {
    let flat: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let flat = flat.trim();
    if flat.chars().count() > QUOTE_CHARS {
        format!("{}…", flat.chars().take(QUOTE_CHARS - 1).collect::<String>())
    } else {
        flat.to_string()
    }
}

/// Reads lines from the harness's output, up to the cap, and passes them on.
fn read_lines(out: ChildStdout, tx: &Sender<Line>) {
    let mut reader = std::io::BufReader::with_capacity(256 * 1024, out);
    let mut line: Vec<u8> = Vec::new();
    loop {
        let (used, complete) = {
            let chunk = match reader.fill_buf() {
                Ok([]) | Err(_) => {
                    let _ = tx.send(Line::End);
                    return;
                }
                Ok(chunk) => chunk,
            };
            match chunk.iter().position(|b| *b == b'\n') {
                Some(at) => {
                    line.extend_from_slice(&chunk[..at]);
                    (at + 1, true)
                }
                None => {
                    line.extend_from_slice(chunk);
                    (chunk.len(), false)
                }
            }
        };
        reader.consume(used);
        if line.len() > MAX_LINE {
            let _ = tx.send(Line::TooLarge);
            return;
        }
        if complete {
            let text = String::from_utf8_lossy(&line).trim_end_matches('\r').to_string();
            line.clear();
            if tx.send(Line::Text(text)).is_err() {
                return;
            }
        }
    }
}

/// Writes request lines to the harness until the channel closes or the pipe breaks.
fn write_lines(mut input: ChildStdin, rx: &Receiver<String>) {
    for mut text in rx {
        text.push('\n');
        if input.write_all(text.as_bytes()).and_then(|()| input.flush()).is_err() {
            return;
        }
    }
}

/// The path of a log for the `n`th process of a session: the log itself for the first, then
/// `name-restart-1.ext`, and so on, so an earlier process's output is not overwritten.
fn log_for(base: &Path, n: u32) -> PathBuf {
    if n == 0 {
        return base.to_path_buf();
    }
    let stem = base.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let name = match base.extension() {
        Some(ext) => format!("{stem}-restart-{n}.{}", ext.to_string_lossy()),
        None => format!("{stem}-restart-{n}"),
    };
    base.with_file_name(name)
}

fn temp_log_path() -> PathBuf {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    std::env::temp_dir().join(format!("fast-harness-{}-{}-{n}.log", std::process::id(), fa_core::now_ms()))
}

/// The end of a log file, as text.
fn tail_of(path: &Path) -> String {
    let Ok(mut file) = std::fs::File::open(path) else { return String::new() };
    let len = file.metadata().map_or(0, |m| m.len());
    let from = len.saturating_sub(TAIL_BYTES as u64);
    if std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(from)).is_err() {
        return String::new();
    }
    let mut bytes = Vec::new();
    if file.take(TAIL_BYTES as u64).read_to_end(&mut bytes).is_err() {
        return String::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.trim().lines().collect();
    if from > 0 && !lines.is_empty() {
        lines.remove(0); // it starts in the middle of a line
    }
    let keep = lines.len().saturating_sub(30);
    lines[keep..].join("\n")
}

impl Session {
    /// Starts the harness and says hello to it, with the pinned world (`pin`) it lives in from
    /// the first line it runs. `extra_env` is added to the launch's own environment. Everything
    /// the harness writes to stderr goes to `stderr_log` when one is given (a restart writes to
    /// `name-restart-1.ext` and so on); its end is kept either way, for messages.
    ///
    /// When the process does not start, does not answer within 30 seconds, or answers something
    /// that is not a harness, the result is a fault with the code `harness-start`, with the end of
    /// what the process wrote to stderr.
    pub fn start(
        launch: &Launch,
        extra_env: &[(String, String)],
        pin: Pin,
        stderr_log: Option<&Path>,
    ) -> anyhow::Result<Session> {
        Session::start_within(launch, extra_env, pin, stderr_log, START_TIMEOUT)
    }

    /// [`Session::start`] with another limit for the harness's first answer.
    pub fn start_within(
        launch: &Launch,
        extra_env: &[(String, String)],
        pin: Pin,
        stderr_log: Option<&Path>,
        start_timeout: Duration,
    ) -> anyhow::Result<Session> {
        let mut session = Session {
            launch: launch.clone(),
            extra_env: extra_env.to_vec(),
            pin,
            stderr_log: stderr_log.map(Path::to_path_buf),
            start_timeout,
            link: None,
            handles: HashMap::new(),
            language: Language::Python,
            runtime: String::new(),
            starts: 0,
        };
        session.boot()?;
        Ok(session)
    }

    /// Starts the process and does the `hello` exchange.
    fn boot(&mut self) -> anyhow::Result<()> {
        self.link = None;
        self.handles.clear();
        let (log, temp_log) = match &self.stderr_log {
            Some(base) => (log_for(base, self.starts), false),
            None => (temp_log_path(), true),
        };
        self.starts += 1;
        let mut command = Command::new(&self.launch.program, &self.launch.cwd)
            .args(&self.launch.args)
            .envs(self.launch.env.iter().chain(self.extra_env.iter()).map(|(k, v)| (k.as_str(), v.as_str())))
            .pipe_stdin()
            .pipe_stdout()
            .stderr_file(&log);
        command = command.keep_tail(TAIL_BYTES * 4);
        let shown = command.display();
        let mut running = command.spawn().map_err(|e| {
            let (message, hint) = match Fault::of(&e) {
                Some(f) => (f.message.clone(), f.hint.clone()),
                None => (format!("{e:#}"), None),
            };
            anyhow::Error::new(
                Fault::new("harness-start", format!("the harness could not be started ({shown}): {message}")).hint(
                    hint.unwrap_or_else(|| {
                        "check that the language runtime is installed and the command in the settings is right"
                            .to_string()
                    }),
                ),
            )
        })?;
        let (stdin, stdout) = match (running.take_stdin(), running.take_stdout()) {
            (Some(i), Some(o)) => (i, o),
            _ => anyhow::bail!("the harness's input and output could not be opened"),
        };
        let (to_child, requests) = mpsc::channel::<String>();
        let (replies, from_child) = mpsc::channel::<Line>();
        // detached on purpose: they end when the process's pipes close
        drop(std::thread::spawn(move || write_lines(stdin, &requests)));
        drop(std::thread::spawn(move || read_lines(stdout, &replies)));
        self.link = Some(Link { running, to_child, from_child, log, temp_log });

        let hello = HarnessRequest::Hello { version: PROTOCOL_VERSION, pin: Some(self.pin) };
        let reply = match self.exchange(&hello, self.start_timeout) {
            Ok(reply) => reply,
            Err(why) => return Err(self.start_fault(&why.describe())),
        };
        if !reply.ok {
            let why = reply.error.unwrap_or_else(|| "it refused the hello".to_string());
            return Err(self.start_fault(&format!("it answered: {why}")));
        }
        match (reply.language, reply.runtime) {
            (Some(language), Some(runtime)) => {
                self.language = language;
                self.runtime = runtime;
                Ok(())
            }
            _ => Err(self.start_fault("its hello did not say which language and runtime it runs")),
        }
    }

    fn start_fault(&mut self, why: &str) -> anyhow::Error {
        let tail = self.stderr_tail();
        self.kill();
        let mut message = format!("the harness did not start: {why}");
        if !tail.is_empty() {
            message.push_str(&format!("\nthe last thing it wrote to stderr:\n{tail}"));
        }
        anyhow::Error::new(
            Fault::new("harness-start", message)
                .hint("run the same command by hand in the project folder to see the error, and check that the runtime and the project's packages are installed"),
        )
    }

    /// The language the harness runs.
    pub fn language(&self) -> Language {
        self.language
    }

    /// The runtime's version, as the harness reported it (`3.13.1`).
    pub fn runtime(&self) -> &str {
        &self.runtime
    }

    /// Whether the process is still there: it asks the system, so a harness that ended on its own
    /// between two calls is not alive any more. A session is dead after a timeout, a crash, a
    /// protocol error or a reply that was too large, until [`Session::restart`].
    pub fn is_alive(&mut self) -> bool {
        let running = match self.link.as_mut() {
            Some(link) => matches!(link.running.try_wait(), Ok(None)),
            None => return false,
        };
        if !running {
            self.kill();
        }
        running
    }

    /// The end of what the harness wrote to stderr (the last 30 lines at most), for messages.
    pub fn stderr_tail(&self) -> String {
        let Some(link) = &self.link else { return self.last_log_tail() };
        // the log is written by another thread: let it catch up with what the process just wrote
        settle(&link.log);
        tail_of(&link.log)
    }

    fn last_log_tail(&self) -> String {
        self.stderr_log.as_ref().map(|base| tail_of(&log_for(base, self.starts.saturating_sub(1)))).unwrap_or_default()
    }

    /// Ends the process and everything it started. The session is dead until restarted.
    fn kill(&mut self) {
        self.link = None;
        self.handles.clear();
    }

    /// Sends one request and waits for its reply, for at most `limit`.
    fn exchange(&mut self, request: &HarnessRequest, limit: Duration) -> Result<HarnessReply, Trouble> {
        let text = serde_json::to_string(request)
            .map_err(|e| Trouble::Crash(format!("the request could not be written: {e}")))?;
        let link = self.link.as_mut().ok_or(Trouble::Gone)?;
        // nothing may be waiting: a line the harness wrote that nobody asked for would be read as
        // the answer to this request, and so would every answer after it (the protocol has no ids)
        loop {
            match link.from_child.try_recv() {
                Ok(Line::Text(stray)) if stray.trim().is_empty() => {}
                Ok(Line::Text(stray)) => {
                    return Err(Trouble::Protocol(format!(
                        "the harness wrote a line nobody asked for: {}",
                        quote(&stray)
                    )));
                }
                Ok(Line::TooLarge) => return Err(Trouble::TooLarge),
                Ok(Line::End) | Err(mpsc::TryRecvError::Disconnected) => return Err(Trouble::Ended),
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
        if link.to_child.send(text).is_err() {
            return Err(Trouble::Crash("the harness stopped reading its input".to_string()));
        }
        let until = Instant::now() + limit;
        loop {
            if fa_sys::proc::cancelled() {
                return Err(Trouble::Ended);
            }
            let wait = until.saturating_duration_since(Instant::now()).min(Duration::from_millis(100));
            match link.from_child.recv_timeout(wait) {
                Ok(Line::Text(text)) => {
                    if text.trim().is_empty() {
                        continue;
                    }
                    return match serde_json::from_str::<serde_json::Value>(&text) {
                        Ok(value) if value.is_object() => serde_json::from_value::<HarnessReply>(value).map_err(|e| {
                            Trouble::Protocol(format!("a reply that is not a harness reply ({e}): {}", quote(&text)))
                        }),
                        _ => Err(Trouble::Protocol(format!(
                            "the harness wrote a line that is not a JSON object: {}",
                            quote(&text)
                        ))),
                    };
                }
                Ok(Line::TooLarge) => return Err(Trouble::TooLarge),
                Ok(Line::End) | Err(RecvTimeoutError::Disconnected) => return Err(Trouble::Ended),
                Err(RecvTimeoutError::Timeout) if Instant::now() < until => continue,
                Err(RecvTimeoutError::Timeout) => return Err(Trouble::TimedOut),
            }
        }
    }

    /// The text of a crash after the process went away: how it ended and the end of its stderr.
    fn crash_text(&mut self, lead: &str) -> String {
        let tail = self.stderr_tail();
        let ended = self.link.as_mut().and_then(|l| l.running.wait_timeout(Duration::from_millis(500)).ok().flatten());
        let how = match ended {
            Some(fa_sys::proc::End::Exited(code)) => format!("the harness exited with code {code}"),
            Some(fa_sys::proc::End::Signaled(signal)) => format!("the harness was stopped by signal {signal}"),
            Some(_) => "the harness was stopped".to_string(),
            None => lead.to_string(),
        };
        self.kill();
        if tail.is_empty() {
            format!("{how} and wrote nothing to stderr")
        } else {
            format!("{how}; the end of its stderr:\n{tail}")
        }
    }

    /// Turns trouble with the process into the answer a call gives, and ends the session.
    fn trouble_answer(&mut self, trouble: Trouble) -> Answer {
        match trouble {
            Trouble::Gone => Answer::crash("the harness is not running"),
            Trouble::TimedOut => {
                self.kill();
                Answer::timeout()
            }
            Trouble::Ended => Answer::crash(self.crash_text("the harness went away")),
            Trouble::Crash(text) => Answer::crash(self.crash_text(&text)),
            Trouble::TooLarge => {
                self.kill();
                Answer::crash("reply too large")
            }
            Trouble::Protocol(text) => {
                self.kill();
                Answer::crash(text)
            }
        }
    }

    /// Loads a target function and returns its handle. Loading the same target again gives the
    /// same handle without asking the harness again. `Err` carries the plain reason: the harness
    /// could not import the file or find the function, or it went away.
    pub fn load(&mut self, target: &SymbolRef) -> Result<u32, String> {
        let id = target.id();
        if let Some(handle) = self.handles.get(&id) {
            return Ok(*handle);
        }
        let request = HarnessRequest::Load { target: target.clone() };
        let reply = match self.exchange(&request, LOAD_TIMEOUT) {
            Ok(reply) => reply,
            Err(trouble) => {
                let why = match self.trouble_answer(trouble).failure {
                    Some(crate::compare::CallFailure::Timeout) => "the harness did not answer in time".to_string(),
                    Some(crate::compare::CallFailure::Crash(text) | crate::compare::CallFailure::Error(text)) => text,
                    None => "the harness did not answer".to_string(),
                };
                return Err(why);
            }
        };
        if !reply.ok {
            return Err(reply.error.unwrap_or_else(|| format!("the harness could not load {id}")));
        }
        let handle = reply.handle.ok_or_else(|| format!("the harness did not give a handle for {id}"))?;
        self.handles.insert(id, handle);
        Ok(handle)
    }

    /// Calls a loaded function once. Never an error: whatever goes wrong is the answer.
    ///
    /// When there is no reply within `timeout` plus two seconds, the whole process tree is killed
    /// and the answer is a timeout. When the process ends mid-call the answer is a crash carrying
    /// the end of its stderr. A line that is not a JSON object, or a reply over 64 MiB, is a crash
    /// answer too. After any of these the session is dead until [`Session::restart`].
    pub fn call(&mut self, handle: u32, case: &CaseInput, mode: ReplayMode, timeout: Duration) -> Answer {
        let request = HarnessRequest::Call { handle, case: case.clone(), mode, timeout_s: timeout.as_secs_f64() };
        match self.exchange(&request, timeout + GRACE) {
            Ok(reply) => Answer::from_reply(&reply),
            Err(trouble) => self.trouble_answer(trouble),
        }
    }

    /// Times a loaded function: calls it repeatedly for at least `min_time_s` seconds (at most
    /// `max_iters` times) and returns how many times it ran and the total time, with the copying of
    /// inputs left out. `None` when the harness could not (it refused, timed out, or went away; the
    /// session is then dead, unless it only refused).
    pub fn bench(
        &mut self,
        handle: u32,
        case: &CaseInput,
        mode: ReplayMode,
        min_time_s: f64,
        max_iters: u32,
        timeout: Duration,
    ) -> Option<(u32, f64)> {
        let request = HarnessRequest::Bench { handle, case: case.clone(), mode, min_time_s, max_iters };
        match self.exchange(&request, timeout + GRACE) {
            Ok(reply) if reply.ok => match (reply.iters, reply.total_s) {
                (Some(iters), Some(total)) if total.is_finite() && total >= 0.0 => Some((iters, total)),
                _ => None,
            },
            Ok(_) => None,
            Err(trouble) => {
                let _ = self.trouble_answer(trouble);
                None
            }
        }
    }

    /// Starts the harness again with the same launch and pin. The handles are gone: load again.
    pub fn restart(&mut self) -> anyhow::Result<()> {
        self.boot().context("could not restart the harness")
    }
}

/// What went wrong with an exchange.
enum Trouble {
    /// There is no process.
    Gone,
    /// No reply in time.
    TimedOut,
    /// The output ended.
    Ended,
    /// The process cannot be talked to.
    Crash(String),
    /// A reply over the cap.
    TooLarge,
    /// A line that is not a reply.
    Protocol(String),
}

impl Trouble {
    fn describe(&self) -> String {
        match self {
            Trouble::Gone => "the harness is not running".to_string(),
            Trouble::TimedOut => "it did not answer in time".to_string(),
            Trouble::Ended => "it ended before it answered".to_string(),
            Trouble::Crash(text) | Trouble::Protocol(text) => text.clone(),
            Trouble::TooLarge => "its reply was too large".to_string(),
        }
    }
}

/// Waits a moment for a log that another thread is writing to stop growing.
fn settle(path: &Path) {
    let mut last = std::fs::metadata(path).map_or(0, |m| m.len());
    for _ in 0..5 {
        std::thread::sleep(Duration::from_millis(20));
        let now = std::fs::metadata(path).map_or(0, |m| m.len());
        if now == last {
            return;
        }
        last = now;
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let Some(mut link) = self.link.take() else { return };
        if let Ok(bye) = serde_json::to_string(&HarnessRequest::Bye) {
            let _ = link.to_child.send(bye);
        }
        let _ = link.running.wait_timeout(Duration::from_secs(1));
        // the Link's own drop kills what is left of the tree
    }
}

#[cfg(test)]
mod tests;
