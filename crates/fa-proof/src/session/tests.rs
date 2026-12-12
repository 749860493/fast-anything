use super::*;
use crate::compare::CallFailure;
use serde_json::json;
use tempfile::TempDir;

/// A stand-in harness: what a target does is chosen by its name.
const FAKE: &str = r#"
import json, os, sys, time

def reply(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

mode = os.environ.get("FAKE_MODE", "ok")
if mode == "silent_hello":
    time.sleep(3600)
pin = None
handles = {}
for line in sys.stdin:
    req = json.loads(line)
    op = req["op"]
    if op == "hello":
        pin = req.get("pin")
        if mode == "bad_hello":
            reply({"ok": False, "error": "no thanks"})
        elif mode == "stderr_exit":
            sys.stderr.write("boom at start\n")
            sys.stderr.flush()
            sys.exit(3)
        elif mode == "not_json_hello":
            sys.stdout.write("Welcome to the harness!\n")
            sys.stdout.flush()
        elif mode == "no_language":
            reply({"ok": True})
        else:
            reply({"ok": True, "language": "python", "runtime": "3.99.0"})
    elif op == "load":
        name = req["target"]["name"]
        if name == "missing":
            reply({"ok": False, "error": "no function called missing in " + req["target"]["file"]})
        else:
            handles[len(handles) + 7] = name
            reply({"ok": True, "handle": len(handles) + 6})
    elif op == "call":
        name = handles[req["handle"]]
        case = req["case"]
        if name == "echo":
            sys.stderr.write("echo was called\n")
            sys.stderr.flush()
            reply({"ok": True, "result": {"args": case.get("args", []), "kwargs": case.get("kwargs", {}), "this": case.get("this"), "timeout_s": req["timeout_s"], "mode": req["mode"]}, "dur_s": 0.001})
        elif name == "env":
            reply({"ok": True, "result": [os.environ.get("FAST_HARNESS_TEST"), os.environ.get("FAST_HARNESS_LAUNCH")]})
        elif name == "pin":
            reply({"ok": True, "result": pin})
        elif name == "raise":
            reply({"ok": True, "raised": {"type": "ValueError", "message": "bad input"}})
        elif name == "sleep":
            time.sleep(3600)
        elif name == "exit":
            sys.stderr.write("some noise\nfatal: segment fault in native code\n")
            sys.stderr.flush()
            os._exit(7)
        elif name == "garbage":
            sys.stdout.write("Hello, this is some stray output that is not a reply\n")
            sys.stdout.flush()
        elif name == "array":
            sys.stdout.write("[1, 2, 3]\n")
            sys.stdout.flush()
        elif name == "big":
            reply({"ok": True, "result": "x" * 10_000_000})
        elif name == "huge":
            reply({"ok": True, "result": "x" * 70_000_000})
        elif name == "crlf":
            sys.stdout.write(json.dumps({"ok": True, "result": 5}) + "\r\n")
            sys.stdout.flush()
        elif name == "stray":
            reply({"ok": True, "result": "STRAY"})
            reply({"ok": True, "result": "REAL"})
        elif name == "answer_then_leave":
            reply({"ok": True, "result": "bye"})
            time.sleep(0.2)
            os._exit(0)
        elif name == "child":
            import subprocess
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3600)"])
            open(os.environ["FAKE_CHILD_PID"], "w").write(str(child.pid))
            time.sleep(3600)
        else:
            reply({"ok": False, "error": "unknown behaviour " + name})
    elif op == "bench":
        reply({"ok": True, "iters": 50, "total_s": 0.5})
    elif op == "bye":
        marker = os.environ.get("FAKE_BYE")
        if marker:
            open(marker, "w").write("bye")
        break
"#;

struct Rig {
    dir: TempDir,
    python: String,
}

/// A python to run the stand-in harness with, or `None` (and a message) when there is none.
fn rig() -> Option<Rig> {
    let found = ["python3", "python"].iter().find_map(|name| {
        let path = fa_sys::proc::which(name)?;
        let ok = Command::new(&path, std::env::temp_dir()).arg("--version").run().ok().is_some_and(|c| c.success());
        ok.then(|| path.to_string_lossy().into_owned())
    });
    let Some(python) = found else {
        eprintln!("skipped: no python on the PATH to run the stand-in harness with");
        return None;
    };
    let dir = tempfile::Builder::new().prefix("harnéss ").tempdir().unwrap();
    std::fs::write(dir.path().join("fake_harness.py"), FAKE).unwrap();
    Some(Rig { dir, python })
}

impl Rig {
    fn launch(&self) -> Launch {
        Launch {
            program: self.python.clone(),
            args: vec!["-u".into(), "fake_harness.py".into()],
            env: vec![("FAST_HARNESS_LAUNCH".into(), "from-launch".into())],
            cwd: self.dir.path().to_path_buf(),
        }
    }

    fn start(&self) -> Session {
        Session::start(&self.launch(), &[], Pin { clock_ms: 1_700_000_000_000, seed: 7 }, None).unwrap()
    }

    fn start_with(&self, env: &[(&str, &str)], within: Duration) -> anyhow::Result<Session> {
        let env: Vec<(String, String)> = env.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect();
        Session::start_within(&self.launch(), &env, Pin::default(), None, within)
    }

    fn handle(&self, session: &mut Session, name: &str) -> u32 {
        session.load(&SymbolRef::new("app/mod.py", name, 1)).unwrap()
    }
}

fn input(args: &[serde_json::Value]) -> CaseInput {
    CaseInput { args: args.to_vec(), ..CaseInput::default() }
}

const SECOND: Duration = Duration::from_secs(1);

fn code_of(err: &anyhow::Error) -> String {
    Fault::of(err).map(|f| f.code.clone()).unwrap_or_default()
}

#[test]
fn a_started_session_knows_the_language_and_the_runtime_and_is_alive() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    assert_eq!(session.language(), Language::Python);
    assert_eq!(session.runtime(), "3.99.0");
    assert!(session.is_alive());
    assert!(format!("{session:?}").contains("Session"));
}

#[test]
fn the_pinned_world_is_sent_with_hello() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "pin");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    assert_eq!(answer.result, Some(json!({"clock_ms": 1_700_000_000_000_u64, "seed": 7})));
}

#[test]
fn loading_the_same_target_twice_gives_the_same_handle_and_a_new_one_a_new_handle() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let a = rig.handle(&mut session, "echo");
    let again = rig.handle(&mut session, "echo");
    let b = rig.handle(&mut session, "raise");
    assert_eq!(a, again);
    assert_ne!(a, b);
    // the same name in another file is another target
    let other = session.load(&SymbolRef::new("other/mod.py", "echo", 3)).unwrap();
    assert_ne!(other, a);
    // the line is not part of the identity
    assert_eq!(session.load(&SymbolRef::new("app/mod.py", "echo", 99)).unwrap(), a);
}

#[test]
fn a_target_the_harness_cannot_load_is_an_error_with_its_reason_and_the_session_lives_on() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let err = session.load(&SymbolRef::new("app/mod.py", "missing", 1)).unwrap_err();
    assert_eq!(err, "no function called missing in app/mod.py");
    assert!(session.is_alive());
    let h = rig.handle(&mut session, "echo");
    assert!(session.call(h, &input(&[json!(1)]), ReplayMode::Pure, SECOND * 5).failure.is_none());
}

#[test]
fn a_call_gets_its_inputs_and_gives_back_its_answer() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "echo");
    let mut case = input(&[json!(1), json!("zé"), json!({"$t": "tuple", "items": [1]})]);
    case.kwargs.insert("tax".into(), json!(0.2));
    case.this = Some(json!({"n": 3}));
    let answer = session.call(h, &case, ReplayMode::Stubbed, Duration::from_millis(2500));
    assert!(answer.failure.is_none() && answer.effects_ok, "{answer:?}");
    assert_eq!(
        answer.result,
        Some(json!({
            "args": [1, "zé", {"$t": "tuple", "items": [1]}],
            "kwargs": {"tax": 0.2},
            "this": {"n": 3},
            "timeout_s": 2.5,
            "mode": "stubbed"
        }))
    );
    assert_eq!(answer.dur_s, Some(0.001));
    assert!(session.is_alive());
    // many calls in a row, each its own answer
    for i in 0..50 {
        let answer = session.call(h, &input(&[json!(i)]), ReplayMode::Pure, SECOND * 5);
        assert_eq!(answer.result.unwrap()["args"], json!([i]));
    }
}

#[test]
fn a_call_that_raises_is_an_answer_not_a_failure() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "raise");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    assert!(answer.failure.is_none());
    let raised = answer.raised.unwrap();
    assert_eq!((raised.type_name.as_str(), raised.message.as_str()), ("ValueError", "bad input"));
    assert!(session.is_alive());
}

#[test]
fn a_call_that_never_answers_times_out_kills_the_process_and_a_restart_brings_it_back() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let sleeper = rig.handle(&mut session, "sleep");
    let started = Instant::now();
    let answer = session.call(sleeper, &input(&[]), ReplayMode::Pure, Duration::from_millis(300));
    let took = started.elapsed();
    assert_eq!(answer.failure, Some(CallFailure::Timeout), "{answer:?}");
    assert!(took >= Duration::from_millis(2200) && took < Duration::from_secs(8), "{took:?}");
    assert!(!session.is_alive());
    // a dead session answers at once with a crash, never with an error
    let again = session.call(sleeper, &input(&[]), ReplayMode::Pure, SECOND);
    assert!(matches!(again.failure, Some(CallFailure::Crash(_))));

    session.restart().unwrap();
    assert!(session.is_alive());
    assert_eq!(session.runtime(), "3.99.0");
    let echo = rig.handle(&mut session, "echo");
    let answer = session.call(echo, &input(&[json!("back")]), ReplayMode::Pure, SECOND * 5);
    assert_eq!(answer.result.unwrap()["args"], json!(["back"]));
}

#[test]
fn a_timeout_kills_the_processes_the_harness_started_too() {
    let Some(rig) = rig() else { return };
    let pid_file = rig.dir.path().join("child.pid");
    let mut session = rig.start_with(&[("FAKE_CHILD_PID", pid_file.to_str().unwrap())], SECOND * 20).unwrap();
    let h = rig.handle(&mut session, "child");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, Duration::from_millis(500));
    assert_eq!(answer.failure, Some(CallFailure::Timeout));
    let pid: u32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
    // the grandchild must be gone within a moment
    let gone = (0..50).any(|_| {
        std::thread::sleep(Duration::from_millis(100));
        !process_exists(pid)
    });
    assert!(gone, "the process {pid} is still running");
}

#[cfg(windows)]
fn process_exists(pid: u32) -> bool {
    let out = std::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&pid.to_string())
}

#[cfg(unix)]
fn process_exists(pid: u32) -> bool {
    std::process::Command::new("kill").args(["-0", &pid.to_string()]).output().is_ok_and(|o| o.status.success())
}

#[test]
fn a_process_that_exits_mid_call_is_a_crash_with_the_end_of_its_stderr() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "exit");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    let Some(CallFailure::Crash(text)) = &answer.failure else { panic!("{answer:?}") };
    assert!(text.contains("fatal: segment fault in native code"), "{text}");
    assert!(text.contains("some noise"), "{text}");
    assert!(text.contains("exited with code 7"), "{text}");
    assert!(!session.is_alive());
    session.restart().unwrap();
    assert!(session.is_alive());
}

#[test]
fn a_line_that_is_not_a_json_object_is_a_protocol_error_quoted_in_the_crash() {
    let Some(rig) = rig() else { return };
    for name in ["garbage", "array"] {
        let mut session = rig.start();
        let h = rig.handle(&mut session, name);
        let answer = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
        let Some(CallFailure::Crash(text)) = &answer.failure else { panic!("{answer:?}") };
        assert!(text.contains("not a JSON object"), "{text}");
        if name == "garbage" {
            assert!(text.contains("Hello, this is some stray output"), "{text}");
        } else {
            assert!(text.contains("[1, 2, 3]"), "{text}");
        }
        assert!(!session.is_alive(), "after a protocol error the stream cannot be trusted");
    }
}

#[test]
fn a_ten_megabyte_answer_comes_through() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "big");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 20);
    assert!(answer.failure.is_none(), "{:?}", answer.failure);
    assert_eq!(answer.result.unwrap().as_str().unwrap().len(), 10_000_000);
    assert!(session.is_alive());
}

#[test]
fn a_reply_over_the_cap_is_too_large_and_ends_the_session() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "huge");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 60);
    assert_eq!(answer.failure, Some(CallFailure::Crash("reply too large".to_string())));
    assert!(!session.is_alive());
    session.restart().unwrap();
    let echo = rig.handle(&mut session, "echo");
    assert!(session.call(echo, &input(&[]), ReplayMode::Pure, SECOND * 5).failure.is_none());
}

#[test]
fn a_reply_ending_in_crlf_is_read() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "crlf");
    assert_eq!(session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5).result, Some(json!(5)));
}

#[test]
fn a_harness_that_never_answers_hello_is_a_start_fault() {
    let Some(rig) = rig() else { return };
    let started = Instant::now();
    let err = rig.start_with(&[("FAKE_MODE", "silent_hello")], Duration::from_millis(600)).unwrap_err();
    assert_eq!(code_of(&err), "harness-start");
    let fault = Fault::of(&err).unwrap();
    assert!(fault.message.contains("did not answer in time"), "{}", fault.message);
    assert!(fault.hint.is_some());
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn a_harness_that_dies_at_start_gives_the_end_of_its_stderr_in_the_fault() {
    let Some(rig) = rig() else { return };
    let err = rig.start_with(&[("FAKE_MODE", "stderr_exit")], SECOND * 10).unwrap_err();
    let fault = Fault::of(&err).unwrap();
    assert_eq!(fault.code, "harness-start");
    assert!(fault.message.contains("boom at start"), "{}", fault.message);
    assert!(fault.hint.as_deref().is_some_and(|h| h.contains("by hand")));
}

#[test]
fn a_harness_that_refuses_hello_or_is_not_a_harness_is_a_start_fault() {
    let Some(rig) = rig() else { return };
    let refused = rig.start_with(&[("FAKE_MODE", "bad_hello")], SECOND * 10).unwrap_err();
    assert!(Fault::of(&refused).unwrap().message.contains("no thanks"));
    let chatty = rig.start_with(&[("FAKE_MODE", "not_json_hello")], SECOND * 10).unwrap_err();
    let text = Fault::of(&chatty).unwrap().message.clone();
    assert!(text.contains("Welcome to the harness"), "{text}");
    let vague = rig.start_with(&[("FAKE_MODE", "no_language")], SECOND * 10).unwrap_err();
    assert!(Fault::of(&vague).unwrap().message.contains("language and runtime"));
    for err in [&refused, &chatty, &vague] {
        assert_eq!(code_of(err), "harness-start");
    }
}

#[test]
fn a_program_that_does_not_exist_is_a_start_fault() {
    let Some(rig) = rig() else { return };
    let mut launch = rig.launch();
    launch.program = "no-such-program-for-fast-anything".to_string();
    let err = Session::start(&launch, &[], Pin::default(), None).unwrap_err();
    assert_eq!(code_of(&err), "harness-start");
    assert!(Fault::of(&err).unwrap().message.contains("no-such-program-for-fast-anything"));
    launch.program = rig.python.clone();
    launch.cwd = rig.dir.path().join("missing folder");
    assert_eq!(code_of(&Session::start(&launch, &[], Pin::default(), None).unwrap_err()), "harness-start");
}

#[test]
fn the_environment_reaches_the_harness_from_the_launch_and_from_the_caller() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start_with(&[("FAST_HARNESS_TEST", "from-caller")], SECOND * 20).unwrap();
    let h = rig.handle(&mut session, "env");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    assert_eq!(answer.result, Some(json!(["from-caller", "from-launch"])));
}

#[test]
fn stderr_goes_to_the_log_and_its_end_is_kept_and_a_restart_writes_a_new_log() {
    let Some(rig) = rig() else { return };
    let log = rig.dir.path().join("logs").join("base.log");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let mut session = Session::start(&rig.launch(), &[], Pin::default(), Some(&log)).unwrap();
    let h = rig.handle(&mut session, "echo");
    session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    assert_eq!(session.stderr_tail(), "echo was called");
    session.restart().unwrap();
    let h = rig.handle(&mut session, "echo");
    session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    drop(session);
    assert_eq!(std::fs::read_to_string(&log).unwrap().replace("\r\n", "\n"), "echo was called\n");
    let second = std::fs::read_to_string(rig.dir.path().join("logs").join("base-restart-1.log")).unwrap();
    assert_eq!(second.replace("\r\n", "\n"), "echo was called\necho was called\n");
}

#[test]
fn without_a_log_file_no_stray_log_is_left_behind() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let log = session.link.as_ref().unwrap().log.clone();
    assert!(log.starts_with(std::env::temp_dir()) && log.exists());
    let h = rig.handle(&mut session, "echo");
    session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    drop(session);
    let gone = (0..30).any(|_| {
        std::thread::sleep(Duration::from_millis(100));
        !log.exists()
    });
    assert!(gone, "the temporary log {} was not removed", log.display());
}

#[test]
fn bench_reports_iterations_and_total_time() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "echo");
    assert_eq!(session.bench(h, &input(&[json!(1)]), ReplayMode::Pure, 0.2, 100, SECOND * 5), Some((50, 0.5)));
    assert!(session.is_alive());
}

#[test]
fn a_bench_that_the_harness_cannot_do_is_none() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    // the stand-in answers every bench; kill it so that there is nobody to ask
    session.kill();
    assert_eq!(session.bench(1, &input(&[]), ReplayMode::Pure, 0.1, 10, SECOND), None);
}

#[test]
fn dropping_a_session_says_bye_and_ends_the_process() {
    let Some(rig) = rig() else { return };
    let marker = rig.dir.path().join("bye.txt");
    let session = rig.start_with(&[("FAKE_BYE", marker.to_str().unwrap())], SECOND * 20).unwrap();
    assert!(!marker.exists());
    drop(session);
    let said = (0..30).any(|_| {
        std::thread::sleep(Duration::from_millis(100));
        marker.exists()
    });
    assert!(said, "the harness never got a bye");
}

#[test]
fn a_session_can_be_dropped_while_a_call_is_in_flight_elsewhere_without_hanging() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "sleep");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, Duration::from_millis(100));
    assert_eq!(answer.failure, Some(CallFailure::Timeout));
    let started = Instant::now();
    drop(session);
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn log_names_for_restarts_keep_the_folder_and_the_extension() {
    assert_eq!(log_for(Path::new("a/b/base.log"), 0), Path::new("a/b/base.log"));
    assert_eq!(log_for(Path::new("a/b/base.log"), 2), Path::new("a/b/base-restart-2.log"));
    assert_eq!(log_for(Path::new("base"), 1), Path::new("base-restart-1"));
}

#[test]
fn long_odd_lines_are_quoted_short() {
    let text = quote(&format!("a\tb\n{}", "x".repeat(500)));
    assert!(
        text.chars().count() <= 120 && text.ends_with('…') && !text.contains('\n') && !text.contains('\t'),
        "{text}"
    );
    assert_eq!(quote("  plain  "), "plain");
}

#[test]
fn a_harness_that_ended_on_its_own_between_calls_is_not_alive() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "answer_then_leave");
    let answer = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    assert_eq!(answer.result, Some(json!("bye")));
    assert!(session.is_alive(), "it is still there just after it answered");
    std::thread::sleep(Duration::from_millis(1500));
    assert!(!session.is_alive(), "the process went away between the calls");
    let again = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    assert!(matches!(again.failure, Some(CallFailure::Crash(_))), "{again:?}");
    session.restart().unwrap();
    assert!(session.is_alive());
}

#[test]
fn a_line_nobody_asked_for_is_a_protocol_error_before_it_can_shift_every_later_answer() {
    let Some(rig) = rig() else { return };
    let mut session = rig.start();
    let h = rig.handle(&mut session, "stray");
    let first = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    assert_eq!(first.result, Some(json!("STRAY")), "the first line is the answer");
    std::thread::sleep(Duration::from_millis(300));
    let second = session.call(h, &input(&[]), ReplayMode::Pure, SECOND * 5);
    let Some(CallFailure::Crash(text)) = &second.failure else { panic!("{second:?}") };
    assert!(text.contains("nobody asked for") && text.contains("REAL"), "{text}");
    assert!(second.result.is_none(), "the stray line must not be taken for this call's answer");
    assert!(!session.is_alive());
}
