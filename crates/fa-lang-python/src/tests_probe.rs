//! The probe: profile, census and capture modes, run by the real Python on temporary projects.

use crate::testkit::{
    Probed, Project, project_names, python, run_probed, run_probed_in, run_probed_outside, tools_venv, venv_python,
};
use fa_core::capture::{Case, CaseOrigin};
use fa_core::profile::IoKind;
use fa_core::protocol::{ProbeFunction, ProbeMode, ProbeReport};
use fa_core::{SymbolRef, wire};
use serde_json::json;

const HOT: &str = r#"
import time

def inner(n):
    s = 0
    for i in range(n):
        s += i * i
    return s

def hot(n):
    t = 0
    for _ in range(20):
        t += inner(n)
    return t

def cold():
    return sum(range(10))

if __name__ == "__main__":
    hot(150000)
    cold()
    print("done")
"#;

fn function<'a>(report: &'a ProbeReport, name: &str) -> &'a ProbeFunction {
    report
        .functions
        .iter()
        .find(|f| f.project && f.name == name)
        .unwrap_or_else(|| panic!("no project function {name}: {:?}", project_names(report)))
}

fn profile(project: &Project, script: &str) -> Probed {
    let mut spec = project.spec(ProbeMode::Profile);
    spec.interval_s = 0.002;
    let run = run_probed(project, &spec, &[script]);
    assert!(run.success, "the script failed: {}", run.stderr);
    run
}

// ------------------------------------------------------------------------------------------ profile

#[test]
fn a_hot_function_and_its_helper_get_the_time_in_the_right_places() {
    let project = Project::new(&[("app.py", HOT)]);
    let run = profile(&project, "app.py");
    assert!(run.stdout.contains("done"), "the program's own output is untouched");
    let report = run.main();
    assert_eq!(report.language, fa_core::Language::Python);
    assert!(report.pid > 0);
    assert!(report.argv.iter().any(|a| a == "app.py"), "{:?}", report.argv);
    assert!(
        (0.0019..0.05).contains(&report.interval_s),
        "the report states the interval that was really measured, not the one asked for: {}",
        report.interval_s
    );
    assert!(report.wall_s > 0.05, "{}", report.wall_s);
    assert!(report.cpu_s.is_some_and(|c| c > 0.0));
    assert!(report.peak_rss_bytes.is_some_and(|b| b > 1_000_000));
    let inner = function(report, "inner");
    let hot = function(report, "hot");
    assert_eq!(inner.file, "app.py", "project files are relative with forward slashes");
    assert_eq!(inner.line, 4, "the def line, not the line being run");
    assert_eq!(hot.line, 10);
    let total: f64 = report.functions.iter().map(|f| f.self_s).sum();
    assert!(
        total > 0.5 * report.wall_s,
        "the samples cover most of the run, not a tenth of it: {total} of {}",
        report.wall_s
    );
    assert!(inner.self_s > 0.6 * total, "the loop is where the time is: {} of {}", inner.self_s, total);
    assert!(hot.self_s < inner.self_s / 5.0, "the caller only loops 20 times");
    assert!(hot.total_s >= inner.total_s * 0.95, "hot's total includes inner's: {} vs {}", hot.total_s, inner.total_s);
    assert!(hot.total_s <= report.wall_s * 1.05);
    assert!(
        !report.functions.iter().any(|f| f.name.contains("<listcomp>")),
        "comprehension frames are folded into their parent"
    );
}

const SHARES: &str = r#"
import sys

def a(n):
    t = 0
    for i in range(n):
        t += i * i
    return t

def b(n):
    t = 0
    for i in range(n):
        t += i * i
    return t

def c(n):
    t = 0
    for i in range(n):
        t += i * i
    return t

def main(rounds):
    for _ in range(rounds):
        a(60000)
        b(30000)
        c(10000)

main(int(sys.argv[1]))
"#;

#[test]
fn shares_follow_the_real_cost_on_short_runs_and_long_ones() {
    // True shares are 60 / 30 / 10 of the loop work. A sampler that is late for its first look, or that
    // only runs at the GIL's pace, reports a tenth of the run or puts everything on one function.
    let shares = |rounds: &str| {
        let project = Project::new(&[("shares.py", SHARES)]);
        let mut spec = project.spec(ProbeMode::Profile);
        spec.interval_s = 0.002;
        let run = run_probed(&project, &spec, &["shares.py", rounds]);
        assert!(run.success, "{}", run.stderr);
        let report = run.main();
        let total: f64 = report.functions.iter().map(|f| f.self_s).sum();
        let share = |name: &str| {
            report.functions.iter().find(|f| f.project && f.name == name).map_or(0.0, |f| f.self_s) / total
        };
        (total, report.wall_s, share("a"), share("b"), share("c"))
    };

    // The sampler's thread gets its turns from the system: on a busy or throttled machine (a macOS CI
    // runner) they come every few tens of milliseconds, not every two. So the runs are sized by time,
    // not by rounds, and each has three tries: a handful of samples can land badly once.
    let (_, wall6, ..) = shares("6");
    let per_round = wall6.max(0.0005) / 6.0;
    let rounds = |secs: f64, least: u32, most: u32| {
        (secs / per_round).ceil().clamp(f64::from(least), f64::from(most)).to_string()
    };
    let tries = |rounds: &str, holds: &dyn Fn(f64, f64, f64) -> bool| {
        let mut seen = Vec::new();
        let held = (0..3).any(|_| {
            let (total, wall, a, b, c) = shares(rounds);
            seen.push(format!("{a:.2} {b:.2} {c:.2} ({total:.3} of {wall:.3} s)"));
            total > 0.5 * wall && holds(a, b, c)
        });
        assert!(held, "rounds {rounds}, three tries: {seen:?}");
    };

    // About a second: the order is a, b, c, with a near 60% and b near 30%.
    tries(&rounds(1.0, 60, 600), &|a, b, c| a > b && b > c && (0.40..0.85).contains(&a) && b > 0.10);
    // Under a tenth of a second there are only a few samples: the biggest is still biggest, and c (10%
    // of the run) can fall between two samples.
    tries(&rounds(0.08, 6, 60), &|a, b, c| a > c && a + b > 0.6);
}

#[test]
fn a_project_file_called_queue_is_not_mistaken_for_an_idle_wait() {
    // The sampler skips a worker thread that sits in the runtime's own wait (queue.get, Condition.wait).
    // A project file with the same name and function must be counted.
    let project = Project::new(&[
        (
            "queue.py",
            "def get():
    t = 0
    for i in range(3000000):
        t += i
    return t
",
        ),
        (
            "app.py",
            "import threading
import queue as q

worker = threading.Thread(target=q.get)
worker.start()
worker.join()
",
        ),
    ]);
    let run = profile(&project, "app.py");
    let get = function(run.main(), "get");
    assert!(get.self_s > 0.03, "a worker thread running the project's own get() is counted: {}", get.self_s);
}

#[test]
fn edges_and_stacks_use_indices_into_the_function_list() {
    let project = Project::new(&[("app.py", HOT)]);
    let report = profile(&project, "app.py").reports.remove(0);
    let index =
        |name: &str| u32::try_from(report.functions.iter().position(|f| f.project && f.name == name).unwrap()).unwrap();
    let (hot, inner) = (index("hot"), index("inner"));
    assert!(report.edges.iter().any(|e| e.caller == hot && e.callee == inner && e.total_s > 0.0), "{:?}", report.edges);
    let heaviest = &report.stacks[0];
    let names: Vec<&str> = heaviest.frames.iter().map(|&i| report.functions[i as usize].name.as_str()).collect();
    assert_eq!(names, ["<module>", "hot", "inner"], "outermost frame first");
    assert!(report.stacks.windows(2).all(|w| w[0].self_s >= w[1].self_s), "heaviest first");
}

#[test]
fn library_code_is_marked_as_not_project_and_gets_absolute_paths() {
    let project = Project::new(&[(
        "app.py",
        "import json\n\ndef work():\n    for _ in range(2000):\n        json.loads(json.dumps({'a': list(range(300))}))\n\nwork()\n",
    )]);
    let run = profile(&project, "app.py");
    let report = run.main();
    let lib: Vec<&ProbeFunction> =
        report.functions.iter().filter(|f| !f.project && f.file.to_lowercase().contains("json")).collect();
    assert!(
        !lib.is_empty(),
        "json's own functions are listed: {:?}",
        report.functions.iter().map(|f| &f.file).collect::<Vec<_>>()
    );
    assert!(
        lib.iter().all(|f| std::path::Path::new(&f.file).is_absolute()),
        "{:?}",
        lib.iter().map(|f| &f.file).collect::<Vec<_>>()
    );
    assert!(function(report, "work").self_s >= 0.0);
}

#[test]
fn excluded_folders_are_not_project_code() {
    let project = Project::new(&[
        ("app.py", "import gen.things\n\ndef main():\n    return gen.things.busy()\n\nmain()\n"),
        ("gen/__init__.py", ""),
        ("gen/things.py", "def busy():\n    t = 0\n    for i in range(4000000):\n        t += i\n    return t\n"),
    ]);
    let mut spec = project.spec(ProbeMode::Profile);
    spec.exclude = vec!["gen/**".into()];
    let run = run_probed(&project, &spec, &["app.py"]);
    let report = run.main();
    let busy = report.functions.iter().find(|f| f.name == "busy").expect("busy is listed");
    assert!(!busy.project, "excluded code is not project code");
    assert!(busy.file.replace('\\', "/").ends_with("gen/things.py"));
    assert!(std::path::Path::new(&busy.file).is_absolute());
}

#[test]
fn a_thread_that_computes_is_counted_and_a_thread_that_waits_is_not() {
    let project = Project::new(&[(
        "app.py",
        r#"
import threading, time, queue

def spin():
    t = 0
    for i in range(12000000):
        t += i
    return t

def waiter(q):
    q.get()

def main():
    q = queue.Queue()
    w = threading.Thread(target=waiter, args=(q,))
    w.start()
    t = threading.Thread(target=spin)
    t.start()
    t.join()
    q.put(1)
    w.join()

main()
"#,
    )]);
    let run = profile(&project, "app.py");
    let report = run.main();
    let spin = function(report, "spin");
    assert!(spin.self_s > 0.05, "work in a second thread is seen: {}", spin.self_s);
    let waiter = report.functions.iter().find(|f| f.project && f.name == "waiter");
    assert!(waiter.is_none_or(|w| w.self_s < spin.self_s / 20.0), "a blocked thread is not busy: {waiter:?}");
    let main_fn = function(report, "main");
    assert!(main_fn.self_s < spin.self_s / 5.0, "main only waits in join: {} vs {}", main_fn.self_s, spin.self_s);
}

#[test]
fn a_database_loop_is_one_sql_group_with_the_line_that_makes_it() {
    let project = Project::new(&[(
        "app.py",
        r#"
import sqlite3

def load_all(conn, n):
    out = []
    for i in range(n):
        out.append(conn.execute("select * from t where a = %d" % i).fetchall())
    return out

def setup():
    conn = sqlite3.connect(":memory:")
    conn.execute("create table t(a int, b text)")
    conn.executemany("insert into t values (?, ?)", [(i, "x") for i in range(60)])
    return conn

conn = setup()
load_all(conn, 60)
"#,
    )]);
    let run = profile(&project, "app.py");
    let report = run.main();
    let group = report
        .io
        .iter()
        .find(|g| g.kind == IoKind::Sql && g.key.starts_with("select"))
        .unwrap_or_else(|| panic!("no select group: {:?}", report.io));
    assert_eq!(group.count, 60);
    assert_eq!(group.key, "select * from t where a = ?", "literals are normalised away");
    assert_eq!(group.distinct, Some(60), "60 different statements");
    assert_eq!(group.site_file.as_deref(), Some("app.py"));
    assert_eq!(group.site_name.as_deref(), Some("load_all"));
    assert_eq!(group.site_def_line, Some(4));
    assert_eq!(group.site_line, Some(7));
    assert!(group.sample.as_deref().is_some_and(|s| s.contains("select * from t")));
    assert!(group.total_s > 0.0);
    let insert =
        report.io.iter().find(|g| g.kind == IoKind::Sql && g.key.starts_with("insert")).expect("the insert group");
    assert_eq!(insert.site_name.as_deref(), Some("setup"));
}

#[test]
fn a_parameterised_query_run_many_times_counts_one_distinct_statement_per_parameter_set() {
    let project = Project::new(&[(
        "app.py",
        r#"
import sqlite3
conn = sqlite3.connect(":memory:")
conn.execute("create table t(a int)")

def get(i):
    return conn.execute("select a from t where a = ?", (i,)).fetchone()

for i in range(10):
    get(i % 5)
"#,
    )]);
    let run = profile(&project, "app.py");
    let group = run.main().io.iter().find(|g| g.key.starts_with("select")).expect("select group");
    assert_eq!(group.count, 10);
    assert_eq!(group.distinct, Some(5), "same text, five different parameter sets");
}

#[test]
fn http_calls_to_a_local_server_are_grouped_by_method_and_path_shape() {
    let project = Project::new(&[(
        "app.py",
        r#"
import threading, urllib.request, http.server

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, *a):
        pass

def fetch_all(port):
    for i in range(6):
        urllib.request.urlopen("http://127.0.0.1:%d/item/%d?x=1" % (port, i)).read()

srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
fetch_all(srv.server_address[1])
"#,
    )]);
    let run = profile(&project, "app.py");
    let report = run.main();
    let group =
        report.io.iter().find(|g| g.kind == IoKind::Http).unwrap_or_else(|| panic!("no http group: {:?}", report.io));
    assert_eq!(group.count, 6);
    assert_eq!(group.key, "GET http://127.0.0.1/item/:id", "no port, no query, numbers become :id");
    assert_eq!(group.distinct, Some(6));
    assert_eq!(group.site_name.as_deref(), Some("fetch_all"));
    assert_eq!(group.site_file.as_deref(), Some("app.py"));
    assert!(group.total_s > 0.0);
    let server_work = report.functions.iter().find(|f| f.name == "serve_forever" && f.self_s > 0.02);
    assert!(server_work.is_none(), "the idle server thread is not CPU time: {server_work:?}");
}

#[test]
fn sleeping_files_and_subprocesses_are_io_groups_too() {
    let project = Project::new(&[(
        "app.py",
        r#"
import time, subprocess, sys, pathlib

def nap():
    time.sleep(0.05)

def child():
    subprocess.run([sys.executable, "-c", "pass"], check=True)

def files(path):
    p = pathlib.Path(path)
    p.write_text("hello")
    return p.read_text()

nap()
child()
files("data é.txt")
"#,
    )]);
    let run = profile(&project, "app.py");
    let report = run.main();
    let by = |kind: IoKind| report.io.iter().filter(move |g| g.kind == kind).collect::<Vec<_>>();
    let sleep = by(IoKind::Sleep);
    assert_eq!(sleep.len(), 1, "{:?}", report.io);
    assert!(sleep[0].total_s >= 0.045 && sleep[0].site_name.as_deref() == Some("nap"));
    let sub = by(IoKind::Subprocess);
    assert!(sub.iter().any(|g| g.site_name.as_deref() == Some("child") && g.total_s > 0.0), "{sub:?}");
    assert!(by(IoKind::FileRead).iter().any(|g| g.site_name.as_deref() == Some("files")), "{:?}", report.io);
    assert!(by(IoKind::FileWrite).iter().any(|g| g.site_name.as_deref() == Some("files")), "{:?}", report.io);
}

#[test]
fn imports_are_timed_with_who_imported_them() {
    let project = Project::new(&[
        ("app.py", "import slow\n\nprint(slow.X)\n"),
        ("slow.py", "import time\ntime.sleep(0.08)\nimport fast\nX = fast.Y\n"),
        ("fast.py", "Y = 1\n"),
    ]);
    let run = profile(&project, "app.py");
    let report = run.main();
    let slow = report.imports.iter().find(|i| i.module == "slow").expect("slow is listed");
    assert!(slow.project);
    assert!(slow.total_s >= 0.075, "{}", slow.total_s);
    assert!(slow.self_s >= 0.075 && slow.self_s <= slow.total_s + 1e-9);
    assert_eq!(slow.file.as_deref(), Some("slow.py"));
    assert_eq!(slow.imported_by.as_deref(), Some("__main__"));
    let fast = report.imports.iter().find(|i| i.module == "fast").expect("fast is listed");
    assert_eq!(fast.imported_by.as_deref(), Some("slow"));
}

#[test]
fn a_child_process_writes_its_own_report() {
    let project = Project::new(&[
        ("app.py", "import subprocess, sys\nsubprocess.run([sys.executable, 'child.py'], check=True)\n"),
        (
            "child.py",
            "def grind():\n    t = 0\n    for i in range(4000000):\n        t += i\n    return t\n\ngrind()\n",
        ),
    ]);
    let run = profile(&project, "app.py");
    assert!(run.reports.len() >= 2, "one report per process: {}", run.reports.len());
    let pids: std::collections::BTreeSet<u32> = run.reports.iter().map(|r| r.pid).collect();
    assert_eq!(pids.len(), run.reports.len(), "each has its own pid");
    let child = run
        .reports
        .iter()
        .find(|r| r.functions.iter().any(|f| f.project && f.name == "grind"))
        .expect("the child's report has grind");
    assert!(child.argv.iter().any(|a| a == "child.py"));
}

#[test]
fn a_spawned_process_reports_too() {
    let project = Project::new(&[(
        "app.py",
        r#"
import multiprocessing

def grind(n):
    t = 0
    for i in range(n):
        t += i
    return t

if __name__ == "__main__":
    ctx = multiprocessing.get_context("spawn")
    p = ctx.Process(target=grind, args=(5000000,))
    p.start()
    p.join()
"#,
    )]);
    let run = profile(&project, "app.py");
    assert!(
        run.reports.iter().any(|r| r.functions.iter().any(|f| f.project && f.name == "grind" && f.self_s > 0.02)),
        "the spawned process's work is in a report: {} reports",
        run.reports.len()
    );
}

#[test]
fn a_program_that_exits_with_os_exit_still_leaves_a_report() {
    let project = Project::new(&[(
        "app.py",
        "import os\n\ndef work():\n    t = 0\n    for i in range(4000000):\n        t += i\n    return t\n\nwork()\nos._exit(3)\n",
    )]);
    let spec = project.spec(ProbeMode::Profile);
    let run = run_probed(&project, &spec, &["app.py"]);
    assert!(!run.success, "the exit code is kept");
    assert_eq!(run.reports.len(), 1, "stderr: {}", run.stderr);
    assert!(function(run.main(), "work").self_s > 0.0);
}

#[test]
fn a_program_that_raises_still_leaves_a_report_and_keeps_its_traceback() {
    let project = Project::new(&[("app.py", "def boom():\n    raise ValueError('bad input')\n\nboom()\n")]);
    let spec = project.spec(ProbeMode::Profile);
    let run = run_probed(&project, &spec, &["app.py"]);
    assert!(!run.success);
    assert!(run.stderr.contains("ValueError: bad input"), "{}", run.stderr);
    assert_eq!(run.reports.len(), 1);
}

#[test]
fn a_program_that_calls_sys_exit_keeps_its_exit_code_and_its_report() {
    let project = Project::new(&[("app.py", "import sys\nsys.exit(7)\n")]);
    let spec = project.spec(ProbeMode::Profile);
    let run = run_probed(&project, &spec, &["app.py"]);
    assert_eq!(run.reports.len(), 1);
    assert!(!run.success);
}

#[test]
fn the_probe_is_off_without_a_spec_and_never_breaks_the_program() {
    let project = Project::new(&[("app.py", "print('plain')\n")]);
    let out = std::process::Command::new(python())
        .arg("app.py")
        .current_dir(&project.root)
        .env("PYTHONPATH", &project.rt)
        .env_remove("FAST_PROBE_SPEC")
        .output()
        .unwrap();
    assert!(out.status.success());
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "plain");
    let bad = std::process::Command::new(python())
        .arg("app.py")
        .current_dir(&project.root)
        .env("PYTHONPATH", &project.rt)
        .env("FAST_PROBE_SPEC", project.dir.path().join("missing.json"))
        .output()
        .unwrap();
    assert!(
        bad.status.success(),
        "a spec that cannot be read must not stop the program: {}",
        String::from_utf8_lossy(&bad.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&bad.stdout).trim(), "plain");
}

#[test]
fn another_sitecustomize_on_the_path_still_runs() {
    let project = Project::new(&[
        ("app.py", "import os\nprint(os.environ.get('OTHER_SITE'))\n"),
        ("other/sitecustomize.py", "import os\nos.environ['OTHER_SITE'] = 'yes'\n"),
    ]);
    let spec = project.spec(ProbeMode::Profile);
    let other = project.root.join("other").to_string_lossy().into_owned();
    let alone = run_probed(&project, &spec, &["app.py"]);
    assert!(alone.success, "{}", alone.stderr);
    assert_eq!(alone.stdout.trim(), "None", "without the extra folder nothing else runs");
    // `probe_env` keeps the caller's PYTHONPATH after its own folder, so the other folder is found next.
    let chained = {
        let spec_file = project.dir.path().join("spec.json");
        std::fs::write(&spec_file, serde_json::to_string(&spec).unwrap()).unwrap();
        let sep = if cfg!(windows) { ";" } else { ":" };
        let out = std::process::Command::new(python())
            .arg("app.py")
            .current_dir(&project.root)
            .env("PYTHONPATH", format!("{}{}{}", project.rt.display(), sep, other))
            .env("FAST_PROBE_SPEC", &spec_file)
            .output()
            .unwrap();
        (String::from_utf8_lossy(&out.stdout).trim().to_string(), String::from_utf8_lossy(&out.stderr).into_owned())
    };
    assert_eq!(chained.0, "yes", "the chained sitecustomize ran: {}", chained.1);
    assert!(std::fs::read_dir(&spec.out_dir).unwrap().flatten().count() >= 1, "and the probe still wrote its report");
}

#[test]
fn an_allocation_profile_names_the_function_that_allocates() {
    let project = Project::new(&[(
        "app.py",
        "def fill():\n    return [bytearray(1000) for _ in range(4000)]\n\nkeep = fill()\n",
    )]);
    let mut spec = project.spec(ProbeMode::Profile);
    spec.alloc = true;
    let run = run_probed(&project, &spec, &["app.py"]);
    assert!(run.success, "{}", run.stderr);
    let allocs = &run.main().allocs;
    let top = allocs.iter().find(|a| a.name == "fill").unwrap_or_else(|| panic!("{allocs:?}"));
    assert_eq!(top.file, "app.py");
    assert!(top.bytes >= 3_000_000, "{}", top.bytes);
    assert!(top.count >= 4000);
}

#[test]
fn work_in_a_directory_with_spaces_and_non_ascii_letters_is_reported_with_a_clean_path() {
    let project = Project::new(&[(
        "paquete ñ/módulo é.py",
        "def trabajo():\n    t = 0\n    for i in range(4000000):\n        t += i\n    return t\n\ntrabajo()\n",
    )]);
    let run = profile(&project, "paquete ñ/módulo é.py");
    let f = function(run.main(), "trabajo");
    assert_eq!(f.file, "paquete ñ/módulo é.py");
}

#[test]
fn crlf_source_files_get_the_right_def_lines() {
    let project = Project::new(&[(
        "app.py",
        "import os\r\n\r\ndef a():\r\n    t = 0\r\n    for i in range(4000000):\r\n        t += i\r\n    return t\r\n\r\na()\r\n",
    )]);
    let run = profile(&project, "app.py");
    assert_eq!(function(run.main(), "a").line, 3);
}

#[test]
fn methods_and_decorated_functions_get_their_dotted_name_and_def_line() {
    let project = Project::new(&[(
        "app.py",
        r#"
import functools

def deco(fn):
    @functools.wraps(fn)
    def wrapper(*a, **k):
        return fn(*a, **k)
    return wrapper

class Shop:
    @deco
    def total(self, n):
        t = 0
        for i in range(n):
            t += i
        return t

    class Inner:
        def deep(self, n):
            return sum(i * i for i in range(n))

Shop().total(4000000)
Shop.Inner().deep(2000000)
"#,
    )]);
    let run = profile(&project, "app.py");
    let report = run.main();
    let total = function(report, "Shop.total");
    assert_eq!(total.line, 12, "the def line of the original, not the decorator");
    assert!(report.functions.iter().any(|f| f.project && f.name == "Shop.Inner.deep"), "{:?}", project_names(report));
}

#[test]
fn the_overhead_of_the_sampler_on_cpu_bound_code_stays_under_ten_percent() {
    let source = "import time\n\ndef work(n):\n    t = 0\n    for i in range(n):\n        t += (i * i) % 7\n    return t\n\ndef main():\n    best = 1e9\n    for _ in range(5):\n        s = time.perf_counter()\n        work(4000000)\n        best = min(best, time.perf_counter() - s)\n    print(best)\n\nmain()\n";
    let project = Project::new(&[("bench.py", source)]);
    let plain = |project: &Project| -> f64 {
        let out = std::process::Command::new(python())
            .arg("bench.py")
            .current_dir(&project.root)
            .env_remove("FAST_PROBE_SPEC")
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().parse().unwrap()
    };
    let mut spec = project.spec(ProbeMode::Profile);
    spec.interval_s = 0.002;
    let probed = |spec: &fa_core::protocol::ProbeSpec| -> f64 {
        let run = run_probed(&project, spec, &["bench.py"]);
        assert!(run.success, "{}", run.stderr);
        run.stdout.trim().parse().unwrap()
    };
    // The best of several runs on each side: the question is the cost of the probe, not of the machine's
    // mood. Other tests run at the same time, so a noisy round is measured again (three rounds at most).
    let mut best = f64::MAX;
    for _ in 0..3 {
        let mut base = f64::MAX;
        let mut with = f64::MAX;
        for _ in 0..4 {
            base = base.min(plain(&project));
            with = with.min(probed(&spec));
        }
        let overhead = (with - base) / base * 100.0;
        eprintln!("MEASURED probe overhead at 2 ms: {overhead:.2}% (plain {base:.4}s, probed {with:.4}s)");
        best = best.min(overhead);
        if best < 5.0 {
            break;
        }
    }
    assert!(best < 10.0, "overhead {best:.2}%");
}

// -------------------------------------------------------------------------------------------- pytest

#[test]
fn pytest_test_durations_and_outcomes_are_recorded_with_the_plugin() {
    let Some(venv) = tools_venv() else {
        eprintln!("skipping: pytest could not be installed (uv or the network is missing)");
        return;
    };
    let project = Project::new(&[(
        "tests/test_things.py",
        "import time, pytest\n\ndef test_slow():\n    time.sleep(0.15)\n\ndef test_fast():\n    assert 1 + 1 == 2\n\ndef test_fails():\n    assert 1 == 2\n\n@pytest.mark.skip(reason='later')\ndef test_skipped():\n    pass\n\n@pytest.mark.parametrize('n', [1, 2])\ndef test_param(n):\n    assert n\n",
    )]);
    let mut spec = project.spec(ProbeMode::Profile);
    spec.interval_s = 0.002;
    let py = venv_python(&venv);
    let run =
        run_probed_in(py.to_str().unwrap(), &project, &spec, &["-m", "pytest", "-q", "-p", "no:cacheprovider"], &[]);
    assert!(!run.success, "one test fails on purpose: {}", run.stdout);
    let report = run.main();
    let find = |suffix: &str| {
        report
            .tests
            .iter()
            .find(|t| t.id.ends_with(suffix))
            .unwrap_or_else(|| panic!("no test {suffix}: {:?}", report.tests))
    };
    let slow = find("test_slow");
    assert_eq!(slow.outcome, "passed");
    assert!(slow.duration_s >= 0.14, "{}", slow.duration_s);
    assert!(
        slow.id.starts_with("tests/test_things.py::") || slow.id.starts_with("tests\\test_things.py::"),
        "{}",
        slow.id
    );
    assert_eq!(find("test_fast").outcome, "passed");
    assert_eq!(find("test_fails").outcome, "failed");
    assert_eq!(find("test_skipped").outcome, "skipped");
    assert_eq!(report.tests.iter().filter(|t| t.id.contains("test_param")).count(), 2, "{:?}", report.tests);
    assert!(report.tests.iter().all(|t| t.duration_s >= 0.0));
    assert!(
        report.tests.iter().all(|t| t.file.as_deref() == Some("tests/test_things.py")),
        "the test file, relative to the root with forward slashes: {:?}",
        report.tests
    );
}

#[test]
fn pytest_adds_the_plugin_without_losing_the_users_options() {
    let Some(venv) = tools_venv() else {
        eprintln!("skipping: pytest could not be installed");
        return;
    };
    let project = Project::new(&[
        ("tests/test_a.py", "def test_a():\n    assert True\n"),
        ("pytest.ini", "[pytest]\naddopts = -v\n"),
    ]);
    let spec = project.spec(ProbeMode::Profile);
    let py = venv_python(&venv);
    let run = run_probed_in(py.to_str().unwrap(), &project, &spec, &["-m", "pytest"], &[]);
    assert!(run.success, "{}{}", run.stdout, run.stderr);
    assert!(run.stdout.contains("test_a PASSED"), "the user's -v is still there:\n{}", run.stdout);
    assert_eq!(run.main().tests.len(), 1);
}

// --------------------------------------------------------------------------------------------- census

const CENSUS_APP: &str = r#"
class Calc:
    def twice(self, x):
        return x * 2

def square(x, scale=1):
    return x * x * scale

def unused():
    return 0

def run():
    for i in range(50):
        square(i % 7)
    for i in range(10):
        square(3, scale=2)
    c = Calc()
    for i in range(5):
        c.twice(i)

run()
"#;

#[test]
fn census_counts_calls_and_distinct_argument_sets_of_the_targets_only() {
    let project = Project::new(&[("app.py", CENSUS_APP)]);
    let mut spec = project.spec(ProbeMode::Census);
    spec.targets = vec![
        SymbolRef::new("app.py", "square", 6),
        SymbolRef::new("app.py", "Calc.twice", 3),
        SymbolRef::new("app.py", "unused", 9),
    ];
    let run = run_probed(&project, &spec, &["app.py"]);
    assert!(run.success, "{}", run.stderr);
    let report = run.main();
    let square = function(report, "square");
    assert_eq!(square.calls, Some(60));
    assert_eq!(square.distinct_args, Some(8), "seven values of i % 7, plus (3, scale=2)");
    assert_eq!(function(report, "Calc.twice").calls, Some(5));
    assert_eq!(function(report, "Calc.twice").distinct_args, Some(5));
    assert!(report.functions.iter().all(|f| f.name != "run"), "only targets are listed in census mode");
    assert!(report.functions.iter().find(|f| f.name == "unused").is_none_or(|f| f.calls.unwrap_or(0) == 0));
}

// ------------------------------------------------------------------------------------------- capture

const CAPTURE_APP: &str = r#"
import asyncio, os, random, sqlite3, time

class Acc:
    def __init__(self):
        self.n = 0
    def add(self, x):
        self.n += x
        return self.n
    @staticmethod
    def st(a):
        return a + 1
    @classmethod
    def cm(cls, a):
        return a * 2

def pure(xs, k=1):
    return [x * k for x in xs]

def mut(xs):
    xs.append(1)
    return len(xs)

def err(x):
    raise KeyError("nope %s" % x)

async def aw(x):
    await asyncio.sleep(0)
    return x + 1

def gen(n):
    for i in range(n):
        yield i

def clock():
    return time.time() > 0

def rnd():
    return random.randint(1, 1000)

def real_time():
    return time.time()

def stamped(x):
    return [x, time.time(), random.random()]

def db(n):
    c = sqlite3.connect("shop.db")
    c.execute("create table if not exists t(a)")
    c.execute("insert into t values (?)", (n,))
    return c.execute("select a from t where a = ?", (n,)).fetchall()

def lots(i):
    return i

def main():
    a = Acc()
    for i in range(3):
        a.add(i)
    Acc.st(1)
    Acc.cm(2)
    pure([1, 2], k=3)
    pure([], 2)
    pure(["é"])
    mut([5])
    try:
        err(1)
    except KeyError:
        pass
    asyncio.run(aw(1))
    list(gen(3))
    clock()
    rnd()
    real_time()
    stamped(2)
    db(5)
    for i in range(100):
        lots(i)

if __name__ == "__main__":
    main()
"#;

fn capture(targets: &[&str], limit: u32, edge_cases: bool) -> (Project, Probed) {
    let project = Project::new(&[("app.py", CAPTURE_APP)]);
    let mut spec = project.spec(ProbeMode::Capture);
    spec.targets = targets.iter().map(|t| SymbolRef::new("app.py", *t, 0)).collect();
    spec.limit = limit;
    spec.edge_cases = edge_cases;
    // the project's own files are outside the temp folder, as in real life: a file database is the world
    let run = run_probed_outside(&project, &spec, &["app.py"], &[]);
    assert!(run.success, "{}", run.stderr);
    (project, run)
}

fn cases_of<'a>(run: &'a Probed, name: &str) -> Vec<&'a Case> {
    let id = format!("app.py::{name}");
    run.cases.iter().filter(|c| c.target == id).collect()
}

#[test]
fn a_plain_function_call_is_recorded_with_args_kwargs_and_result() {
    let (_p, run) = capture(&["pure"], 50, false);
    let cases = cases_of(&run, "pure");
    assert_eq!(cases.len(), 3);
    let first = cases[0];
    assert_eq!(first.id, "r1");
    assert_eq!(first.origin, CaseOrigin::Recorded);
    assert_eq!(first.args, [json!([1, 2])]);
    assert_eq!(first.kwargs.get("k"), Some(&json!(3)));
    assert_eq!(first.result, Some(json!([3, 6])));
    assert!(first.raised.is_none() && first.args_after.is_none() && first.this.is_none() && first.effects.is_empty());
    assert!(first.dur_s >= 0.0 && first.usable());
    assert_eq!(cases[2].args, [json!(["\u{e9}"])], "non-ASCII text survives");
    assert_eq!(cases[1].args, [json!([]), json!(2)]);
}

#[test]
fn methods_record_the_receiver_before_and_after() {
    let (_p, run) = capture(&["Acc.add"], 50, false);
    let cases = cases_of(&run, "Acc.add");
    assert_eq!(cases.len(), 3);
    assert_eq!(cases[2].args, [json!(2)]);
    let this = cases[2].this.as_ref().expect("the receiver");
    assert_eq!(this["$t"], json!("object"));
    assert_eq!(this["class"], json!("app.Acc"), "a class in the entry script gets an importable name");
    assert_eq!(this["fields"]["n"], json!(1), "n before the call");
    assert_eq!(cases[2].this_after.as_ref().unwrap()["fields"]["n"], json!(3), "n after the call");
    assert_eq!(cases[2].result, Some(json!(3)));
}

#[test]
fn static_and_class_methods_are_recorded_without_the_class_argument() {
    let (_p, run) = capture(&["Acc.st", "Acc.cm"], 50, false);
    let st = cases_of(&run, "Acc.st");
    assert_eq!(
        (st.len(), st[0].args.clone(), st[0].result.clone(), st[0].this.clone()),
        (1, vec![json!(1)], Some(json!(2)), None)
    );
    let cm = cases_of(&run, "Acc.cm");
    assert_eq!(
        (cm.len(), cm[0].args.clone(), cm[0].result.clone(), cm[0].this.clone()),
        (1, vec![json!(2)], Some(json!(4)), None)
    );
}

#[test]
fn an_argument_changed_in_place_is_recorded_after_the_call() {
    let (_p, run) = capture(&["mut"], 50, false);
    let cases = cases_of(&run, "mut");
    assert_eq!(cases.len(), 1);
    assert_eq!(cases[0].args, [json!([5])], "the argument as it was given");
    assert_eq!(cases[0].args_after, Some(vec![json!([5, 1])]));
    assert_eq!(cases[0].result, Some(json!(2)));
}

#[test]
fn a_call_that_raises_records_the_exception_type_and_message() {
    let (_p, run) = capture(&["err"], 50, false);
    let cases = cases_of(&run, "err");
    assert_eq!(cases.len(), 1);
    let raised = cases[0].raised.as_ref().expect("raised");
    assert_eq!(raised.type_name, "KeyError");
    assert!(raised.message.contains("nope 1"), "{}", raised.message);
    assert!(cases[0].result.is_none());
}

#[test]
fn an_async_function_is_recorded_when_it_finishes_not_when_it_is_created() {
    let (_p, run) = capture(&["aw"], 50, false);
    let cases = cases_of(&run, "aw");
    assert_eq!(cases.len(), 1);
    assert_eq!(cases[0].args, [json!(1)]);
    assert_eq!(cases[0].result, Some(json!(2)));
}

#[test]
fn a_generator_call_is_kept_but_marked_unusable() {
    let (_p, run) = capture(&["gen"], 50, false);
    let cases = cases_of(&run, "gen");
    assert_eq!(cases.len(), 1);
    assert!(!cases[0].usable());
    assert!(cases[0].unusable.as_deref().is_some_and(|u| u.contains("generator")), "{:?}", cases[0].unusable);
}

#[test]
fn the_limit_keeps_the_first_calls_then_a_uniform_sample_of_the_rest() {
    let (_p, run) = capture(&["lots"], 10, false);
    let cases = cases_of(&run, "lots");
    assert_eq!(cases.len(), 10, "limit 10 of 100 calls");
    let ids: Vec<&str> = cases.iter().map(|c| c.id.as_str()).collect();
    for first in ["r1", "r2", "r3", "r4", "r5"] {
        assert!(ids.contains(&first), "the first half is always kept: {ids:?}");
    }
    assert!(ids.iter().any(|id| id[1..].parse::<u32>().unwrap() > 10), "later calls are sampled in: {ids:?}");
    let report =
        run.reports.iter().find(|r| r.calls_seen.contains_key("app.py::lots")).expect("calls_seen in the report");
    assert_eq!(report.calls_seen["app.py::lots"], json!(100));
}

#[test]
fn the_sample_is_the_same_every_time() {
    let ids = |run: &Probed| cases_of(run, "lots").iter().map(|c| c.id.clone()).collect::<Vec<_>>();
    let (_a, one) = capture(&["lots"], 10, false);
    let (_b, two) = capture(&["lots"], 10, false);
    assert_eq!(ids(&one), ids(&two));
}

fn now_ms() -> u64 {
    u64::try_from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis()).unwrap()
}

#[test]
fn clock_and_random_answers_are_not_recorded_but_the_start_time_of_the_call_is() {
    let before = now_ms();
    let (_p, run) = capture(&["clock", "rnd", "stamped"], 50, false);
    let after = now_ms();
    for name in ["clock", "rnd", "stamped"] {
        let cases = cases_of(&run, name);
        assert_eq!(cases.len(), 1, "{name}");
        assert!(cases[0].effects.is_empty(), "{name}: replay pins the clock and randomness: {:?}", cases[0].effects);
        assert!(!cases[0].has_effects());
        assert!(
            (before..=after).contains(&cases[0].at_ms),
            "{name}: the call started at {} (between {before} and {after})",
            cases[0].at_ms
        );
    }
}

#[test]
fn capture_never_pins_the_program_it_watches() {
    let (_p, run) = capture(&["real_time"], 50, true);
    let recorded: Vec<&Case> =
        cases_of(&run, "real_time").into_iter().filter(|c| c.origin == CaseOrigin::Recorded).collect();
    let seen = recorded[0].result.as_ref().and_then(serde_json::Value::as_f64).expect("a number");
    assert!((seen * 1000.0 - now_ms() as f64).abs() < 600_000.0, "the program saw the real clock: {seen}");
}

#[test]
fn boundary_inputs_are_asked_in_the_pinned_world_for_a_function_that_only_reads_the_clock() {
    let (_p, run) = capture(&["stamped"], 50, true);
    let edges: Vec<&Case> = cases_of(&run, "stamped").into_iter().filter(|c| c.origin == CaseOrigin::Edge).collect();
    assert!(!edges.is_empty(), "reading the clock and random numbers is touching nothing outside");
    let first: Vec<serde_json::Value> = edges.iter().map(|c| c.result.clone().unwrap()).collect();
    for result in &first {
        assert_eq!(result[1], json!(1_700_000_000.0), "the default pin's clock: {result}");
    }
    assert!(first.iter().all(|r| r[2] == first[0][2]), "and the same random number before every call: {first:?}");
    assert!(
        edges.iter().all(|c| c.at_ms == 0 && c.effects.is_empty()),
        "a boundary input has no start time of its own"
    );
}

#[test]
fn a_database_call_records_the_statements_and_their_rows() {
    let (_p, run) = capture(&["db"], 50, false);
    let cases = cases_of(&run, "db");
    assert_eq!(cases.len(), 1);
    let sql: Vec<&fa_core::capture::Effect> = cases[0].effects.iter().filter(|e| e.kind == "sql").collect();
    assert!(sql.len() >= 3, "create, insert, select: {:?}", cases[0].effects);
    let select = sql.iter().find(|e| e.key.starts_with("select")).expect("the select");
    assert_eq!(select.key, "select a from t where a = ?");
    assert_eq!(select.response["rows"], json!([{"$t": "tuple", "v": [5]}]), "the rows that came back");
    assert_eq!(select.response["description"], json!(["a"]), "and the column names");
    assert_eq!(cases[0].result, Some(json!([{"$t": "tuple", "v": [5]}])));
}

#[test]
fn project_databases_remain_observable_in_a_temporary_checkout() {
    let source = r#"
import sqlite3

def store(n):
    c = sqlite3.connect("orders.db")
    c.execute("create table if not exists orders(id integer)")
    c.execute("insert into orders values (?)", (n,))
    c.commit()
    c.close()
    return n

store(4)
"#;
    let project = Project::new(&[("app.py", source)]);
    let mut spec = project.spec(ProbeMode::Capture);
    spec.targets = vec![SymbolRef::new("app.py", "store", 0)];
    let run = run_probed(&project, &spec, &["app.py"]);
    assert!(run.success, "{}", run.stderr);
    let case = run.cases.iter().find(|c| c.target == "app.py::store").unwrap();
    assert!(case.effects.iter().any(|e| e.kind == "sql" && e.key.starts_with("insert")), "{:?}", case.effects);
}

#[test]
fn a_database_in_memory_or_in_the_temp_folder_is_private_scratch_and_not_recorded() {
    let app = "import os, sqlite3, tempfile\n\nSCRATCH = os.path.join(tempfile.gettempdir(), 'fa_scratch.db')\n\ndef scratch(n):\n    c = sqlite3.connect(':memory:')\n    c.execute('create table if not exists t(a)')\n    c.execute('insert into t values (?)', (n,))\n    f = sqlite3.connect(SCRATCH)\n    f.execute('create table if not exists t(a)')\n    f.close()\n    return c.execute('select a from t').fetchall()\n\nscratch(4)\n";
    let project = Project::new(&[("app.py", app)]);
    let mut spec = project.spec(ProbeMode::Capture);
    spec.targets = vec![SymbolRef::new("app.py", "scratch", 0)];
    spec.edge_cases = true;
    let run = run_probed_outside(&project, &spec, &["app.py"], &[]);
    assert!(run.success, "{}", run.stderr);
    let cases: Vec<&Case> = run.cases.iter().filter(|c| c.target == "app.py::scratch").collect();
    assert!(cases[0].effects.is_empty(), "replay has these databases too: {:?}", cases[0].effects);
    assert!(cases.iter().any(|c| c.origin == CaseOrigin::Edge), "and the function touches nothing outside");
}

#[test]
fn edge_cases_are_added_for_pure_functions_only() {
    let (_p, run) = capture(&["pure", "mut", "err", "db", "Acc.add"], 50, true);
    let edge_ids = |name: &str| {
        cases_of(&run, name)
            .into_iter()
            .filter(|c| c.origin == CaseOrigin::Edge)
            .map(|c| c.id.clone())
            .collect::<Vec<_>>()
    };
    let pure_edges = edge_ids("pure");
    assert!(pure_edges.len() >= 3, "{pure_edges:?}");
    assert!(pure_edges.iter().all(|id| id.starts_with('e')));
    for name in ["mut", "err", "db", "Acc.add"] {
        assert!(edge_ids(name).is_empty(), "{name} touches something, mutates or raises: no edge cases");
    }
    let edge_args: Vec<String> = cases_of(&run, "pure")
        .into_iter()
        .filter(|c| c.origin == CaseOrigin::Edge)
        .map(|c| serde_json::to_string(&(&c.args, &c.kwargs)).unwrap())
        .collect();
    assert!(edge_args.iter().any(|a| a.starts_with("[[[]]")), "an empty list is tried: {edge_args:?}");
    assert_eq!(edge_args.len(), edge_args.iter().collect::<std::collections::BTreeSet<_>>().len(), "no duplicates");
}

#[test]
fn usable_cases_carry_real_data_and_nothing_opaque() {
    let (_p, run) = capture(&["pure", "Acc.add", "db", "err", "aw"], 50, true);
    assert!(!run.cases.is_empty());
    for case in &run.cases {
        for v in case.args.iter().chain(case.result.iter()).chain(case.this.iter()) {
            assert!(!wire::contains_opaque(v) || !case.usable(), "{}: usable cases carry real data: {v}", case.id);
        }
    }
}

#[test]
fn a_target_in_an_imported_module_is_recorded_even_when_imported_with_from() {
    let project = Project::new(&[
        ("lib/__init__.py", ""),
        ("lib/maths.py", "def triple(x):\n    return x * 3\n"),
        ("app.py", "from lib.maths import triple\n\nfor i in range(4):\n    triple(i)\n"),
    ]);
    let mut spec = project.spec(ProbeMode::Capture);
    spec.targets = vec![SymbolRef::new("lib/maths.py", "triple", 1)];
    let run = run_probed(&project, &spec, &["app.py"]);
    assert!(run.success, "{}", run.stderr);
    let cases: Vec<&Case> =
        run.cases.iter().filter(|c| c.target == "lib/maths.py::triple" && c.origin == CaseOrigin::Recorded).collect();
    assert_eq!(cases.len(), 4, "the name bound by `from ... import` is rebound too");
    assert_eq!(cases[3].result, Some(json!(9)));
}

#[test]
fn a_case_bigger_than_the_limit_is_kept_small_and_unusable() {
    let project = Project::new(&[("app.py", "def blob(n):\n    return 'x' * n\n\nblob(10)\nblob(200000)\n")]);
    let mut spec = project.spec(ProbeMode::Capture);
    spec.targets = vec![SymbolRef::new("app.py", "blob", 1)];
    spec.max_case_bytes = 10_000;
    spec.edge_cases = false;
    let run = run_probed(&project, &spec, &["app.py"]);
    let cases: Vec<&Case> = run.cases.iter().filter(|c| c.target == "app.py::blob").collect();
    assert_eq!(cases.len(), 2);
    assert!(cases[0].usable());
    assert!(!cases[1].usable(), "too big to keep");
    assert!(serde_json::to_string(cases[1]).unwrap().len() < 5_000, "and its text is not kept");
}

#[test]
fn capture_follows_the_workload_into_a_child_process() {
    let project = Project::new(&[
        ("lib.py", "def double(x):\n    return x * 2\n"),
        ("app.py", "import subprocess, sys\nsubprocess.run([sys.executable, 'child.py'], check=True)\n"),
        ("child.py", "import lib\nlib.double(21)\n"),
    ]);
    let mut spec = project.spec(ProbeMode::Capture);
    spec.targets = vec![SymbolRef::new("lib.py", "double", 1)];
    let run = run_probed(&project, &spec, &["app.py"]);
    assert!(run.success, "{}", run.stderr);
    let cases: Vec<&Case> = run.cases.iter().filter(|c| c.target == "lib.py::double").collect();
    assert!(cases.iter().any(|c| c.args == [json!(21)] && c.result == Some(json!(42))), "{cases:?}");
}

#[test]
fn walking_every_environment_variable_is_not_recorded_but_asking_for_one_is() {
    let project = Project::new(&[(
        "app.py",
        "import os\n\ndef settings():\n    count = len([k for k, v in os.environ.items()])\n    return [count > 0, os.environ.get('FAST_ANYTHING_TEST_ONE', 'none')]\n\nsettings()\n",
    )]);
    let mut spec = project.spec(ProbeMode::Capture);
    spec.targets = vec![SymbolRef::new("app.py", "settings", 3)];
    spec.edge_cases = false;
    let run = run_probed_in(&python(), &project, &spec, &["app.py"], &[("FAST_ANYTHING_TEST_ONE", "yes")]);
    assert!(run.success, "{}", run.stderr);
    let case = run.cases.iter().find(|c| c.target == "app.py::settings").expect("a case");
    assert_eq!(case.result, Some(json!([true, "yes"])));
    let keys: Vec<&str> = case.effects.iter().map(|e| e.key.as_str()).collect();
    assert_eq!(keys, ["FAST_ANYTHING_TEST_ONE"], "the whole environment is not copied into the case");
}
