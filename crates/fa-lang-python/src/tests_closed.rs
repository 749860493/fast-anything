//! The closed room: a replayed call reaches nothing outside unless the case recorded an answer for it.

use crate::testkit::{Harness, Project, Server, dict_of, python};
use fa_core::capture::Effect;
use fa_core::protocol::{CaseInput, HarnessReply, HarnessRequest, ReplayMode};
use serde_json::{Value, json};

const APP: &str = r#"
import http.client, multiprocessing, os, pathlib, shutil, smtplib, socket, sqlite3, subprocess, sys, tempfile, urllib.request

def err(e):
    inner = getattr(e, "reason", None)
    return type(e).__name__ + ("/" + type(inner).__name__ if inner is not None else "")

def web(port):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/hello?x=1" % port, timeout=3) as r:
            return ["ok", r.read().decode()]
    except Exception as e:
        return ["error", err(e)]

def raw_sockets(port):
    out = {}
    try:
        socket.create_connection(("127.0.0.1", port), timeout=2).close()
        out["create_connection"] = "connected"
    except OSError as e:
        out["create_connection"] = type(e).__name__
    try:
        s = socket.socket()
        s.settimeout(2)
        s.connect(("127.0.0.1", port))
        out["connect"] = "connected"
    except OSError as e:
        out["connect"] = type(e).__name__
    s = socket.socket()
    s.settimeout(2)
    out["connect_ex"] = "refused" if s.connect_ex(("127.0.0.1", port)) != 0 else "connected"
    return out

def project_db():
    try:
        c = sqlite3.connect("data.db")
        c.execute("insert into t values (1)")
        c.commit()
        return "ok"
    except Exception as e:
        return type(e).__name__ + ": " + str(e)

def new_db():
    try:
        sqlite3.connect("brand_new.db").execute("create table t (a)")
        return "ok"
    except Exception as e:
        return type(e).__name__

def processes():
    out = {}
    def attempt(name, fn):
        try:
            fn()
            out[name] = "ran"
        except Exception as e:
            out[name] = type(e).__name__
    code = "open('marker_%s.txt', 'w').write('x')"
    attempt("run", lambda: subprocess.run([sys.executable, "-c", code % "run"]))
    attempt("popen", lambda: subprocess.Popen([sys.executable, "-c", code % "popen"]).wait())
    attempt("check_output", lambda: subprocess.check_output([sys.executable, "-c", code % "co"]))
    attempt("system", lambda: os.system('"%s" -c "%s"' % (sys.executable, code % "system")))
    attempt("spawn", lambda: os.spawnl(os.P_WAIT, sys.executable, sys.executable, "-c", code % "spawn"))
    attempt("process", lambda: multiprocessing.Process(target=print).start())
    if hasattr(os, "fork"):
        attempt("fork", lambda: os.fork())
    return out

def file_writes():
    out = {}
    def attempt(name, fn):
        try:
            fn()
            out[name] = "ok"
        except Exception as e:
            out[name] = type(e).__name__
    attempt("open_w", lambda: open("new.txt", "w").write("x"))
    attempt("open_a", lambda: open("existing.txt", "a").write("x"))
    attempt("open_x", lambda: open("exclusive.txt", "x"))
    attempt("open_plus", lambda: open("existing.txt", "r+").write("x"))
    attempt("write_text", lambda: pathlib.Path("p.txt").write_text("x"))
    attempt("write_bytes", lambda: pathlib.Path("p.bin").write_bytes(b"x"))
    attempt("remove", lambda: os.remove("existing.txt"))
    attempt("rename", lambda: os.rename("existing.txt", "renamed.txt"))
    attempt("replace", lambda: os.replace("existing.txt", "replaced.txt"))
    attempt("mkdir", lambda: os.mkdir("newdir"))
    attempt("rmdir", lambda: os.rmdir("emptydir"))
    attempt("truncate", lambda: os.truncate("existing.txt", 0))
    attempt("copy", lambda: shutil.copy("existing.txt", "copy.txt"))
    attempt("copyfile", lambda: shutil.copyfile("existing.txt", "copy2.txt"))
    attempt("move", lambda: shutil.move("existing.txt", "moved.txt"))
    attempt("rmtree", lambda: shutil.rmtree("emptydir"))
    attempt("copytree", lambda: shutil.copytree("emptydir", "tree_copy"))
    return out

def first_write():
    open("new.txt", "w")

def mail(port):
    try:
        smtplib.SMTP("127.0.0.1", port, timeout=2)
        return "connected"
    except Exception as e:
        return type(e).__name__

def temp_work():
    out = {}
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "scratch.db")
        c = sqlite3.connect(path)
        c.execute("create table t (a)")
        c.execute("insert into t values (5)")
        c.commit()
        out["file_db"] = c.execute("select a from t").fetchall()
        c.close()
        with open(os.path.join(d, "note.txt"), "w") as f:
            f.write("scratch")
        pathlib.Path(d, "more.txt").write_text("more")
        os.rename(os.path.join(d, "more.txt"), os.path.join(d, "less.txt"))
        out["files"] = sorted(os.listdir(d))
        out["text"] = open(os.path.join(d, "note.txt")).read()
    m = sqlite3.connect(":memory:")
    m.execute("create table t (a)")
    m.execute("insert into t values (6)")
    out["memory_db"] = m.execute("select a from t").fetchall()
    fd, name = tempfile.mkstemp()
    os.write(fd, b"abc")
    os.close(fd)
    out["mkstemp"] = open(name, "rb").read()
    os.remove(name)
    return out

def reads():
    return {
        "file": open("settings.txt").read(),
        "bytes": pathlib.Path("settings.txt").read_bytes(),
        "env": os.environ.get("FAST_ANYTHING_TEST_VAR", "unset"),
    }

def two_queries():
    c = sqlite3.connect("data.db")
    a = c.execute("select name from users where id = ?", (1,)).fetchall()
    b = c.execute("select count(*) from orders").fetchall()
    return [a, b]

def same_query_twice():
    c = sqlite3.connect("data.db")
    out = []
    for _ in range(2):
        try:
            out.append(c.execute("select 1").fetchall())
        except Exception as e:
            out.append(type(e).__name__)
    return out

def unrecorded_query():
    c = sqlite3.connect("data.db")
    try:
        return c.execute("select * from nothing_recorded").fetchall()
    except Exception as e:
        return type(e).__name__ + ": " + str(e)

def stubbed_temp_db():
    c = sqlite3.connect(":memory:")
    c.execute("create table t (a)")
    c.execute("insert into t values (1)")
    return c.execute("select a from t").fetchall()

def settings_reads():
    return [os.environ.get("FAST_ANYTHING_TEST_VAR", "unset"), os.environ.get("FAST_ANYTHING_TEST_OTHER", "unset"),
            open("settings.txt").read(), open("other.txt").read(), open("settings.txt").read()]

class Looking(http.client.HTTPConnection):
    """What urllib3 does: it looks at the socket before it asks for the answer."""

    def getresponse(self):
        self.sock.settimeout(1)
        return super().getresponse()

def over_http_client(port):
    c = Looking("shop.example.test", port, timeout=2)
    c.request("GET", "/hello?x=1")
    r = c.getresponse()
    return [r.status, r.read().decode()]

def names(port):
    out = {}
    for label, fn in (
        ("local_name", lambda: socket.gethostbyname("localhost")),
        ("literal", lambda: socket.getaddrinfo("127.0.0.1", port)[0][4][0]),
        ("lookup", lambda: socket.getaddrinfo("shop.example.test", port)),
        ("direct", lambda: socket.create_connection(("shop.example.test", port), timeout=1).close()),
    ):
        try:
            fn()
            out[label] = "ok"
        except Exception as e:
            out[label] = type(e).__name__
    return out

def web_twice(port):
    out = []
    for _ in range(2):
        out.append(web(port))
    return out
"#;

fn project() -> Project {
    Project::new(&[
        ("app.py", APP),
        ("settings.txt", "real settings"),
        ("other.txt", "real other"),
        ("existing.txt", "keep me"),
        ("emptydir/.keep", ""),
    ])
}

fn call(h: &mut Harness, name: &str, args: Vec<Value>, mode: ReplayMode, effects: Vec<Effect>) -> HarnessReply {
    let handle = h.load("app.py", name);
    let case = CaseInput { args, effects, ..CaseInput::default() };
    let reply = h.ask(&HarnessRequest::Call { handle, case, mode, timeout_s: 20.0 });
    assert!(reply.ok, "{name}: {reply:?}");
    reply
}

fn pure(h: &mut Harness, name: &str, args: Vec<Value>) -> HarnessReply {
    call(h, name, args, ReplayMode::Pure, vec![])
}

fn effect(kind: &str, key: &str, request: Value, response: Value) -> Effect {
    Effect { kind: kind.into(), key: key.into(), request, response }
}

fn sql(key: &str, params: Value, rows: Value, names: Value) -> Effect {
    effect(
        "sql",
        key,
        json!({"sql": key, "params": params, "many": false}),
        json!({"rows": rows, "description": names, "rowcount": -1, "lastrowid": null}),
    )
}

/// A database in the project with one empty table `t`, made by a separate Python.
fn make_db(p: &Project) {
    let code = "import sqlite3; c = sqlite3.connect('data.db'); c.execute('create table t (a)'); c.commit(); c.close()";
    let out = std::process::Command::new(python()).args(["-c", code]).current_dir(&p.root).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

fn rows_in_db(p: &Project) -> String {
    let code = "import sqlite3; print(sqlite3.connect('data.db').execute('select count(*) from t').fetchone()[0])";
    let out = std::process::Command::new(python()).args(["-c", code]).current_dir(&p.root).output().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn start(p: &Project) -> Harness {
    Harness::start_closed(p, &p.root, &["."])
}

/// A closed harness with more environment variables.
fn start_with(p: &Project, extra: &[(&str, &str)]) -> Harness {
    let temp = p.private_temp().to_string_lossy().into_owned();
    let mut env: Vec<(&str, &str)> = vec![("TMP", &temp), ("TEMP", &temp), ("TMPDIR", &temp)];
    env.extend_from_slice(extra);
    Harness::start_with_env(p, &p.root, &["."], &env)
}

// ----------------------------------------------------------------------------------- pure mode

#[test]
fn a_web_request_in_pure_mode_reaches_nothing_and_the_function_sees_a_refused_connection() {
    let p = project();
    let server = Server::start();
    let mut h = start(&p);
    h.hello();
    let reply = pure(&mut h, "web", vec![json!(server.port)]);
    assert_eq!(reply.result, Some(json!(["error", "URLError/ConnectionRefusedError"])));
    assert_eq!(server.hits(), 0, "the server never saw a request");
    assert_eq!(reply.effects_ok, Some(false), "{reply:?}");
    assert_eq!(reply.refused, vec!["http GET http://127.0.0.1/hello".to_string()]);
    assert!(reply.effects_unused.is_empty(), "pure mode has no recordings to be unused");
    // and the real server is still reachable outside a call: nothing was broken for good
    assert_eq!(server.hits(), 0);
}

#[test]
fn raw_sockets_are_refused_in_every_way() {
    let p = project();
    let server = Server::start();
    let mut h = start(&p);
    h.hello();
    let reply = pure(&mut h, "raw_sockets", vec![json!(server.port)]);
    let out = dict_of(reply.result.as_ref().unwrap());
    assert_eq!(out["create_connection"], json!("ConnectionRefusedError"));
    assert_eq!(out["connect"], json!("ConnectionRefusedError"));
    assert_eq!(out["connect_ex"], json!("refused"));
    assert_eq!(server.hits(), 0);
    assert_eq!(reply.effects_ok, Some(false));
    assert!(reply.refused.iter().all(|r| r == &format!("network 127.0.0.1:{}", server.port)), "{:?}", reply.refused);
}

#[test]
fn a_database_in_a_project_file_is_not_opened_written_or_made() {
    let p = project();
    make_db(&p);
    let mut h = start(&p);
    h.hello();
    let reply = pure(&mut h, "project_db", vec![]);
    assert_eq!(reply.result, Some(json!("OperationalError: unable to open database file")));
    assert_eq!(reply.effects_ok, Some(false));
    assert_eq!(reply.refused, vec!["sql CONNECT data.db".to_string()]);
    assert_eq!(rows_in_db(&p), "0", "the database was not touched");
    let made = pure(&mut h, "new_db", vec![]);
    assert_eq!(made.result, Some(json!("OperationalError")));
    assert!(!p.root.join("brand_new.db").exists(), "and no new database file appeared");
}

#[test]
fn starting_a_process_is_refused_with_a_permission_error_whatever_the_way() {
    let p = project();
    let mut h = start(&p);
    h.hello();
    let reply = pure(&mut h, "processes", vec![]);
    let out = dict_of(reply.result.as_ref().unwrap());
    for name in ["run", "popen", "check_output", "system", "spawn", "process"] {
        assert_eq!(out[name], json!("PermissionError"), "{name}: {out:?}");
    }
    if let Some(fork) = out.get("fork") {
        assert_eq!(fork, &json!("PermissionError"));
    }
    for marker in ["run", "popen", "co", "system", "spawn"] {
        assert!(!p.root.join(format!("marker_{marker}.txt")).exists(), "nothing ran: {marker}");
    }
    assert_eq!(reply.effects_ok, Some(false));
    assert!(reply.refused.len() <= 5, "at most five lines, however many questions: {:?}", reply.refused);
    assert!(reply.refused.iter().all(|r| r.starts_with("subprocess ")), "{:?}", reply.refused);
    assert!(reply.refused.len() >= 2, "the program and the multiprocessing start are named: {:?}", reply.refused);
}

#[test]
fn writing_in_the_project_is_refused_in_every_form_and_changes_nothing() {
    let p = project();
    let mut h = start(&p);
    h.hello();
    let reply = pure(&mut h, "file_writes", vec![]);
    let out = dict_of(reply.result.as_ref().unwrap());
    assert_eq!(out.len(), 17);
    for (name, answer) in &out {
        assert_eq!(answer, &json!("PermissionError"), "{name}");
    }
    assert_eq!(std::fs::read_to_string(p.root.join("existing.txt")).unwrap(), "keep me");
    for name in [
        "new.txt",
        "exclusive.txt",
        "p.txt",
        "p.bin",
        "renamed.txt",
        "replaced.txt",
        "newdir",
        "copy.txt",
        "copy2.txt",
        "moved.txt",
        "tree_copy",
    ] {
        assert!(!p.root.join(name).exists(), "{name} was not made");
    }
    assert!(p.root.join("emptydir/.keep").exists(), "rmtree removed nothing");
    assert_eq!(reply.effects_ok, Some(false));
    assert_eq!(reply.refused.len(), 5);
    assert!(reply.refused.iter().all(|r| r.starts_with("file-write ")), "{:?}", reply.refused);
    let one = pure(&mut h, "first_write", vec![]);
    assert_eq!(one.raised.as_ref().map(|r| r.type_name.as_str()), Some("PermissionError"));
    assert_eq!(one.refused, vec!["file-write new.txt".to_string()], "the path as the project names it");
}

#[test]
fn a_mail_server_is_not_connected_to() {
    let p = project();
    let server = Server::start();
    let mut h = start(&p);
    h.hello();
    let reply = pure(&mut h, "mail", vec![json!(server.port)]);
    assert_eq!(reply.result, Some(json!("ConnectionRefusedError")));
    assert_eq!(server.hits(), 0);
    assert_eq!(reply.refused, vec!["mail 127.0.0.1".to_string()]);
}

#[test]
fn the_temp_folder_and_memory_databases_are_real_and_allowed() {
    let p = project();
    let mut h = start(&p);
    h.hello();
    for mode in [ReplayMode::Pure, ReplayMode::Stubbed] {
        let reply = call(&mut h, "temp_work", vec![], mode, vec![]);
        assert_eq!(reply.raised, None, "{reply:?}");
        let out = dict_of(reply.result.as_ref().unwrap());
        assert_eq!(out["file_db"], json!([{"$t": "tuple", "v": [5]}]));
        assert_eq!(out["files"], json!(["less.txt", "note.txt", "scratch.db"]));
        assert_eq!(out["text"], json!("scratch"));
        assert_eq!(out["memory_db"], json!([{"$t": "tuple", "v": [6]}]));
        assert_eq!(out["mkstemp"], json!({"$t": "bytes", "b64": "YWJj"}));
        assert_eq!(reply.effects_ok, Some(true), "{mode:?}: {reply:?}");
        assert!(reply.refused.is_empty());
    }
    let stubbed = call(&mut h, "stubbed_temp_db", vec![], ReplayMode::Stubbed, vec![]);
    assert_eq!(stubbed.result, Some(json!([{"$t": "tuple", "v": [1]}])));
    assert_eq!(stubbed.effects_ok, Some(true));
}

#[test]
fn reading_files_and_the_environment_is_always_allowed() {
    let p = project();
    let mut h = start_with(&p, &[("FAST_ANYTHING_TEST_VAR", "real value")]);
    h.hello();
    let reply = pure(&mut h, "reads", vec![]);
    let out = dict_of(reply.result.as_ref().unwrap());
    assert_eq!(out["file"], json!("real settings"));
    assert_eq!(out["env"], json!("real value"));
    assert_eq!(reply.effects_ok, Some(true), "{reply:?}");
    assert!(reply.refused.is_empty());
}

// --------------------------------------------------------------------------------- stubbed mode

#[test]
fn recorded_questions_get_the_right_answer_whatever_order_they_come_in() {
    let p = project();
    let mut h = start(&p);
    h.hello();
    let users = sql("select name from users where id = ?", json!([1]), json!([["ann"]]), json!(["name"]));
    let count = sql("select count(*) from orders", json!([]), json!([[41]]), json!(["count(*)"]));
    for effects in [vec![users.clone(), count.clone()], vec![count.clone(), users.clone()]] {
        let reply = call(&mut h, "two_queries", vec![], ReplayMode::Stubbed, effects);
        assert_eq!(
            reply.result,
            Some(json!([[{"$t": "tuple", "v": ["ann"]}], [{"$t": "tuple", "v": [41]}]])),
            "each question gets the answer recorded for it"
        );
        assert_eq!(reply.effects_ok, Some(true), "{reply:?}");
        assert!(reply.refused.is_empty() && reply.effects_unused.is_empty());
    }
}

#[test]
fn a_question_asked_twice_with_one_recording_is_refused_the_second_time() {
    let p = project();
    let mut h = start(&p);
    h.hello();
    let recorded = effect(
        "sql",
        "select ?",
        json!({"sql": "select 1", "params": null, "many": false}),
        json!({"rows": [[1]], "description": ["1"], "rowcount": -1, "lastrowid": null}),
    );
    let reply = call(&mut h, "same_query_twice", vec![], ReplayMode::Stubbed, vec![recorded.clone()]);
    assert_eq!(reply.result, Some(json!([[{"$t": "tuple", "v": [1]}], "OperationalError"])));
    assert_eq!(reply.effects_ok, Some(false), "{reply:?}");
    assert_eq!(reply.refused, vec!["sql select ?".to_string()]);
    // with two recordings both questions are answered
    let both = call(&mut h, "same_query_twice", vec![], ReplayMode::Stubbed, vec![recorded.clone(), recorded]);
    assert_eq!(both.result, Some(json!([[{"$t": "tuple", "v": [1]}], [{"$t": "tuple", "v": [1]}]])));
    assert_eq!(both.effects_ok, Some(true));
}

#[test]
fn a_question_nobody_recorded_is_refused_and_named() {
    let p = project();
    let mut h = start(&p);
    h.hello();
    let reply = call(&mut h, "unrecorded_query", vec![], ReplayMode::Stubbed, vec![]);
    assert_eq!(reply.result.as_ref().unwrap().as_str().unwrap().split(':').next(), Some("OperationalError"));
    assert_eq!(reply.effects_ok, Some(false));
    assert_eq!(reply.refused, vec!["sql select * from nothing_recorded".to_string()]);
}

#[test]
fn recordings_nobody_asked_for_are_listed_by_position() {
    let p = project();
    let mut h = start(&p);
    h.hello();
    let users = sql("select name from users where id = ?", json!([1]), json!([["ann"]]), json!(["name"]));
    let count = sql("select count(*) from orders", json!([]), json!([[41]]), json!(["count(*)"]));
    let stray = sql("select * from other", json!([]), json!([]), json!([]));
    let env = effect("env", "FAST_ANYTHING_TEST_NEVER_ASKED", Value::Null, json!("x"));
    let reply = call(&mut h, "two_queries", vec![], ReplayMode::Stubbed, vec![stray, users, env, count]);
    assert_eq!(reply.effects_unused, vec![0, 2], "the stray statement and the variable: by position in the case");
    assert_eq!(reply.refused, Vec::<String>::new(), "unused is not refused");
    assert_eq!(reply.effects_ok, Some(true), "a recording nobody asked for does not refuse anything");
}

#[test]
fn recorded_environment_and_file_answers_are_used_and_everything_else_reads_the_real_one() {
    let p = project();
    let mut h = start_with(&p, &[("FAST_ANYTHING_TEST_OTHER", "real other var")]);
    h.hello();
    let env = effect("env", "FAST_ANYTHING_TEST_VAR", Value::Null, json!("recorded var"));
    let with_text = effect(
        "file-read",
        "settings.txt",
        json!({"mode": "r", "encoding": null}),
        json!({"size": 17, "digest": "0123456789abcdef", "text": "recorded text"}),
    );
    let without_text = effect(
        "file-read",
        "other.txt",
        json!({"mode": "r", "encoding": null}),
        json!({"size": 99_999_999, "digest": "0123456789abcdef"}),
    );
    let reply = call(&mut h, "settings_reads", vec![], ReplayMode::Stubbed, vec![env, with_text, without_text]);
    assert_eq!(
        reply.result,
        Some(json!(["recorded var", "real other var", "recorded text", "real other", "real settings"])),
        "recorded answers first, once each; the rest is real: a second read of settings.txt has no recording left"
    );
    assert_eq!(reply.effects_ok, Some(true), "reads that fall back to the real thing are not refusals: {reply:?}");
    assert!(reply.effects_unused.is_empty(), "{reply:?}");
    // the same function in pure mode reads everything for real
    let real = pure(&mut h, "settings_reads", vec![]);
    assert_eq!(real.result, Some(json!(["unset", "real other var", "real settings", "real other", "real settings"])));
    assert_eq!(real.effects_ok, Some(true));
}

#[test]
fn a_recorded_web_answer_is_given_without_a_connection_and_only_once() {
    let p = project();
    let server = Server::start();
    let mut h = start(&p);
    h.hello();
    let recorded = effect(
        "http",
        "GET http://127.0.0.1/hello",
        json!({"method": "GET", "url": format!("http://127.0.0.1:{}/hello?x=1", server.port)}),
        json!({"status": 200, "reason": "OK", "headers": [["Content-Length", "8"]], "body": {"$t": "bytes", "b64": "cmVjb3JkZWQ="}}),
    );
    let reply = call(&mut h, "web_twice", vec![json!(server.port)], ReplayMode::Stubbed, vec![recorded]);
    assert_eq!(
        reply.result,
        Some(json!([["ok", "recorded"], ["error", "URLError/ConnectionRefusedError"]])),
        "the second request has no recording left"
    );
    assert_eq!(server.hits(), 0, "no connection was made, neither for the answer nor for the refusal");
    assert_eq!(reply.effects_ok, Some(false));
    assert_eq!(reply.refused, vec!["http GET http://127.0.0.1/hello".to_string()]);
}

#[test]
fn a_library_that_looks_at_the_socket_before_asking_still_gets_the_recorded_answer() {
    let p = project();
    let server = Server::start();
    let mut h = start(&p);
    h.hello();
    let recorded = effect(
        "http",
        "GET http://shop.example.test/hello",
        json!({"method": "GET", "url": format!("http://shop.example.test:{}/hello?x=1", server.port)}),
        json!({"status": 200, "reason": "OK", "headers": [["Content-Length", "8"]], "body": {"$t": "bytes", "b64": "cmVjb3JkZWQ="}}),
    );
    let reply = call(&mut h, "over_http_client", vec![json!(server.port)], ReplayMode::Stubbed, vec![recorded]);
    assert_eq!(reply.raised, None, "{reply:?}");
    assert_eq!(reply.result, Some(json!([200, "recorded"])), "the name was never looked up and nobody was called");
    assert_eq!(reply.effects_ok, Some(true));
    assert_eq!(server.hits(), 0);
}

#[test]
fn a_name_is_not_looked_up_unless_a_recording_stands_for_it() {
    let p = project();
    let server = Server::start();
    let mut h = start(&p);
    h.hello();
    let reply = pure(&mut h, "names", vec![json!(server.port)]);
    let out = dict_of(reply.result.as_ref().unwrap());
    assert_eq!(out["local_name"], json!("ok"), "localhost and written-out addresses need no lookup");
    assert_eq!(out["literal"], json!("ok"));
    assert_eq!(out["lookup"], json!("ConnectionRefusedError"));
    assert_eq!(out["direct"], json!("ConnectionRefusedError"));
    assert_eq!(reply.effects_ok, Some(false));
    assert_eq!(reply.refused, vec![format!("network shop.example.test:{}", server.port)]);
    let recorded = effect(
        "http",
        "GET http://shop.example.test/hello",
        json!({"method": "GET", "url": format!("http://shop.example.test:{}/hello", server.port)}),
        json!({"status": 200, "reason": "OK", "headers": [], "body": {"$t": "bytes", "b64": ""}}),
    );
    let stubbed = call(&mut h, "names", vec![json!(server.port)], ReplayMode::Stubbed, vec![recorded]);
    let out = dict_of(stubbed.result.as_ref().unwrap());
    assert_eq!(out["lookup"], json!("ok"), "a server that has a recorded answer resolves to nothing real");
    assert_eq!(server.hits(), 0);
}

// ----------------------------------------------------------------------------- recorded file reads

const READER: &str = r#"
import os, sys, time

def load(name):
    with open(name) as f:
        return f.read()

def load_bytes(name):
    with open(name, "rb") as f:
        return f.read()

def load_big():
    with open("big.txt") as f:
        return len(f.read())

def load_text_as(name):
    with open(name, encoding="latin-1") as f:
        return f.read()

def now(x):
    return [x, time.time()]

def traceback_reader():
    import traceback
    try:
        raise ValueError("x")
    except ValueError:
        return len(traceback.format_exc())

def main(outside):
    load("settings.txt")
    load_bytes("blob.bin")
    load_big()
    load_text_as("settings.txt")
    load(os.path.join(outside, "far.txt"))
    now(1)
    traceback_reader()

if __name__ == "__main__":
    main(sys.argv[1])
"#;

fn capture_reader(files: &[(&str, &str)]) -> (Project, crate::testkit::Probed, String) {
    let mut all = vec![("reader.py", READER)];
    all.extend_from_slice(files);
    let p = Project::new(&all);
    std::fs::write(p.root.join("blob.bin"), [0xff, 0xfe, 0x00, 0x01]).unwrap();
    std::fs::write(p.root.join("big.txt"), "x".repeat(70_000)).unwrap();
    let outside = p.dir.path().join("elsewhere");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("far.txt"), "far away").unwrap();
    let mut spec = p.spec(fa_core::protocol::ProbeMode::Capture);
    spec.effects = true;
    spec.targets = ["load", "load_bytes", "load_big", "load_text_as", "now", "traceback_reader"]
        .iter()
        .map(|n| fa_core::SymbolRef::new("reader.py", *n, 0))
        .collect();
    let outside_arg = outside.to_string_lossy().into_owned();
    let run = crate::testkit::run_probed_outside(&p, &spec, &["reader.py", &outside_arg], &[]);
    assert!(run.success, "{}\n{}", run.stdout, run.stderr);
    (p, run, outside_arg)
}

fn recorded<'a>(run: &'a crate::testkit::Probed, name: &str) -> Vec<&'a fa_core::capture::Case> {
    run.cases
        .iter()
        .filter(|c| c.target == format!("reader.py::{name}") && c.origin == fa_core::capture::CaseOrigin::Recorded)
        .collect()
}

#[test]
fn a_file_the_function_read_is_recorded_with_its_key_mode_size_digest_and_content() {
    let (_p, run, outside) = capture_reader(&[("settings.txt", "real settings")]);
    let load = recorded(&run, "load");
    assert_eq!(load.len(), 2, "one call on a project file and one outside it");
    let first = &load[0].effects;
    assert_eq!(first.len(), 1, "{first:?}");
    assert_eq!((first[0].kind.as_str(), first[0].key.as_str()), ("file-read", "settings.txt"));
    assert_eq!(first[0].request, json!({"encoding": null, "mode": "r"}));
    let response = &first[0].response;
    assert_eq!(response["size"], json!(13));
    assert_eq!(response["text"], json!("real settings"));
    let digest = response["digest"].as_str().unwrap();
    assert!(digest.len() == 16 && digest.bytes().all(|b| b.is_ascii_hexdigit()), "{digest}");
    let far = &load[1].effects[0];
    let want = format!("{}/far.txt", outside.replace('\\', "/"));
    assert!(
        far.key == want || far.key.ends_with("/elsewhere/far.txt"),
        "an absolute path with forward slashes: {}",
        far.key
    );
    assert!(!far.key.contains('\\'), "{}", far.key);
    assert_eq!(far.response["text"], json!("far away"));
}

#[test]
fn bytes_that_are_not_text_are_kept_as_base64_and_a_big_file_is_recorded_without_content() {
    let (_p, run, _) = capture_reader(&[("settings.txt", "real settings")]);
    let blob = &recorded(&run, "load_bytes")[0].effects[0];
    assert_eq!(blob.request, json!({"encoding": null, "mode": "rb"}));
    assert_eq!(blob.response["b64"], json!("//4AAQ=="));
    assert_eq!(blob.response["size"], json!(4));
    assert!(blob.response.get("text").is_none());
    let big = &recorded(&run, "load_big")[0].effects[0];
    assert_eq!(big.key, "big.txt");
    assert_eq!(big.response["size"], json!(70_000));
    assert!(big.response.get("text").is_none() && big.response.get("b64").is_none(), "more than 64 KiB: no content");
    assert_eq!(big.response["digest"].as_str().unwrap().len(), 16);
    let latin = &recorded(&run, "load_text_as")[0].effects[0];
    assert_eq!(latin.request, json!({"encoding": "latin-1", "mode": "r"}), "the encoding the program asked for");
}

#[test]
fn reading_the_library_files_of_the_standard_library_is_not_a_question_the_function_asked() {
    let (_p, run, _) = capture_reader(&[("settings.txt", "real settings")]);
    let case = &recorded(&run, "traceback_reader")[0];
    assert!(case.effects.is_empty(), "traceback reads source files for its own reasons: {:?}", case.effects);
}

#[test]
fn reading_a_file_does_not_stop_boundary_inputs_and_the_start_time_is_recorded() {
    let (_p, run, _) = capture_reader(&[("settings.txt", "real settings")]);
    let edges = run
        .cases
        .iter()
        .filter(|c| c.target == "reader.py::now" && c.origin == fa_core::capture::CaseOrigin::Edge)
        .count();
    assert!(edges > 0, "a function that reads the clock is still asked boundary inputs");
    let load_edges = run
        .cases
        .iter()
        .filter(|c| c.target == "reader.py::load" && c.origin == fa_core::capture::CaseOrigin::Edge)
        .count();
    assert!(load_edges > 0, "reading is not touching: the original is asked about other file names too");
    assert!(recorded(&run, "now")[0].at_ms > 1_600_000_000_000, "{}", recorded(&run, "now")[0].at_ms);
}

#[test]
fn a_recorded_read_is_served_from_the_recording_and_one_without_content_reads_the_real_file() {
    let (p, run, _) = capture_reader(&[("settings.txt", "real settings")]);
    std::fs::write(p.root.join("settings.txt"), "changed since").unwrap();
    std::fs::write(p.root.join("big.txt"), "y".repeat(70_001)).unwrap();
    let mut h = start(&p);
    h.hello();
    let replay = |h: &mut Harness, case: &fa_core::capture::Case, mode| {
        let handle = h.load("reader.py", case.target.split("::").nth(1).unwrap());
        let reply = h.ask(&HarnessRequest::Call { handle, case: case.input(0), mode, timeout_s: 10.0 });
        assert!(reply.ok, "{reply:?}");
        reply
    };
    let load = recorded(&run, "load")[0];
    let served = replay(&mut h, load, ReplayMode::Stubbed);
    assert_eq!(served.result, Some(json!("real settings")), "the text from the recording, not the changed file");
    assert_eq!(served.effects_ok, Some(true));
    let pure = replay(&mut h, load, ReplayMode::Pure);
    assert_eq!(pure.result, Some(json!("changed since")), "pure mode has no recordings: the real file");
    let big = replay(&mut h, recorded(&run, "load_big")[0], ReplayMode::Stubbed);
    assert_eq!(big.result, Some(json!(70_001)), "no content was recorded: the real file is read");
    assert!(big.refused.is_empty(), "{big:?}");
    let blob = replay(&mut h, recorded(&run, "load_bytes")[0], ReplayMode::Stubbed);
    assert_eq!(blob.result, Some(json!({"$t": "bytes", "b64": "//4AAQ=="})));
}

#[test]
fn a_replay_with_the_case_input_runs_the_clock_at_the_moment_of_the_recording() {
    let (_p, run, _) = capture_reader(&[("settings.txt", "real settings")]);
    let case = recorded(&run, "now")[0];
    let seen = case.result.as_ref().unwrap()[1].as_f64().unwrap();
    assert!((seen * 1000.0 - case.at_ms as f64).abs() < 1000.0, "the recorded clock {seen} against {}", case.at_ms);
    let p = Project::new(&[("reader.py", READER)]);
    let mut h = start(&p);
    h.hello();
    let handle = h.load("reader.py", "now");
    let reply = h.ask(&HarnessRequest::Call { handle, case: case.input(9), mode: ReplayMode::Pure, timeout_s: 10.0 });
    assert_eq!(
        reply.result,
        Some(json!([1, case.at_ms as f64 / 1000.0])),
        "the pin of the case is the instant it started"
    );
}
