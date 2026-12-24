//! The closed outside world of the harness: network, databases, processes and file writes are refused unless a recorded
//! answer exists (stubbed mode only), and the code sees the error a closed door gives. Real `node`, real servers.

use crate::node_tests::{Harness, Project, capture_spec, field, input, recorded};
use fa_core::capture::Effect;
use fa_core::protocol::{CaseInput, ReplayMode};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// A small web server on this machine that counts the connections it gets.
pub(crate) struct Server {
    pub(crate) port: u16,
    hits: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
}

impl Server {
    pub(crate) fn start() -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (h, s) = (hits.clone(), stop.clone());
        std::thread::spawn(move || {
            while !s.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        h.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.set_nonblocking(false);
                        let mut buf = [0u8; 2048];
                        let _ = stream.read(&mut buf);
                        let _ =
                            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello");
                    }
                    Err(_) => std::thread::sleep(std::time::Duration::from_millis(5)),
                }
            }
        });
        Server { port, hits, stop }
    }

    pub(crate) fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }

    pub(crate) fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// A folder that stands in for the temporary folder of the harness: the project itself sits in the real one, and
/// a project is not a temporary place.
pub(crate) fn other_temp_folder() -> (tempfile::TempDir, [(&'static str, String); 3]) {
    let dir = tempfile::tempdir().unwrap();
    let text = dir.path().to_string_lossy().into_owned();
    let env = [("TEMP", text.clone()), ("TMP", text.clone()), ("TMPDIR", text)];
    (dir, env)
}

pub(crate) fn harness_in(p: &Project, temp: &[(&str, String); 3]) -> Harness {
    let pairs: Vec<(&str, &str)> = temp.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let mut h = p.harness_with_env(&pairs);
    h.hello();
    h
}

const WORLD_LIB: &str = r#"
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const dns = require('node:dns');
const dgram = require('node:dgram');
const { DatabaseSync } = require('node:sqlite');
const seen = (e) => ({ code: e.code || (e.cause && e.cause.code), message: String(e.message).slice(0, 90) });
const caught = (f) => { try { return { ok: f() }; } catch (e) { return seen(e); } };
const caughtAsync = async (f) => { try { return { ok: await f() }; } catch (e) { return seen(e); } };
const viaFetch = (url) => caughtAsync(async () => (await fetch(url)).text());
const viaHttp = (url) => new Promise((resolve) => {
  const req = http.request(url, { method: 'POST' }, (res) => resolve({ status: res.statusCode }));
  req.on('error', (e) => resolve(seen(e)));
  req.end('body');
});
const https = require('node:https');
const viaHttps = (url) => new Promise((resolve) => {
  const req = https.get(url, (res) => resolve({ status: res.statusCode }));
  req.on('error', (e) => resolve(seen(e)));
});
const viaNet = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  s.on('error', (e) => resolve(seen(e)));
  s.on('connect', () => { s.destroy(); resolve({ connected: true }); });
});
const viaDns = () => new Promise((resolve) => dns.lookup('example.invalid', (e, address) => resolve(e ? seen(e) : { address })));
const viaUdp = (port) => new Promise((resolve) => {
  const s = dgram.createSocket('udp4');
  s.send('x', port, '127.0.0.1', (e) => { s.close(); resolve(e ? seen(e) : { sent: true }); });
  s.on('error', (e) => resolve(seen(e)));
});
const openDb = (file) => caught(() => { const db = new DatabaseSync(file); db.exec('INSERT INTO t VALUES (99)'); return 'opened'; });
const runCommand = () => caught(() => cp.execSync('echo hi').toString());
const runFile = () => caught(() => cp.execFileSync(process.execPath, ['-v']).toString());
const spawnIt = () => new Promise((resolve) => {
  const c = cp.spawn(process.execPath, ['-v']);
  c.on('error', (e) => resolve(seen(e)));
  c.on('exit', (code) => resolve({ exit: code }));
});
const writeOut = () => caught(() => fs.writeFileSync('out.txt', 'x'));
const writeAsync = () => new Promise((resolve) => fs.writeFile('out2.txt', 'x', (e) => resolve(e ? seen(e) : { wrote: true })));
const writePromise = () => caughtAsync(() => fs.promises.writeFile('out3.txt', 'x'));
const makeDir = () => caught(() => fs.mkdirSync('made'));
const removeIt = () => caught(() => fs.rmSync('keep.txt'));
const streamOut = () => new Promise((resolve) => {
  const s = fs.createWriteStream('stream.txt');
  s.on('error', (e) => resolve(seen(e)));
  s.on('finish', () => resolve({ finished: true }));
  s.end('x');
});
const writeTmp = () => caught(() => {
  const f = path.join(os.tmpdir(), 'fa-world-note.txt');
  fs.writeFileSync(f, 'tmp');
  fs.appendFileSync(f, '!');
  const back = fs.readFileSync(f, 'utf8');
  fs.rmSync(f);
  return back;
});
const tmpDb = () => caught(() => {
  const f = path.join(os.tmpdir(), 'fa-world-test.db');
  fs.rmSync(f, { force: true });
  const db = new DatabaseSync(f);
  db.exec('CREATE TABLE t (a)');
  db.prepare('INSERT INTO t VALUES (?)').run(5);
  const row = db.prepare('SELECT a FROM t').get();
  db.close();
  return row;
});
const memDb = () => caught(() => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t (a)');
  db.prepare('INSERT INTO t VALUES (?)').run(8);
  return db.prepare('SELECT a FROM t').get();
});
const readsData = () => fs.readFileSync('data.txt', 'utf8');
const readsEnv = () => process.env.FA_WORLD_VAR || 'unset';
module.exports = { viaFetch, viaHttp, viaHttps, viaNet, viaDns, viaUdp, openDb, runCommand, runFile, spawnIt, writeOut, writeAsync, writePromise, makeDir, removeIt, streamOut, writeTmp, tmpDb, memDb, readsData, readsEnv };
"#;

/// A project with a database file in it, written by a real node, and a file that must stay.
fn world_project() -> (Project, PathBuf) {
    let p = Project::new(&[("lib.js", WORLD_LIB), ("data.txt", "hello"), ("keep.txt", "keep me")]);
    let db = p.root.join("data.db");
    let script = format!(
        "const {{ DatabaseSync }} = require('node:sqlite');\nconst db = new DatabaseSync({});\ndb.exec('CREATE TABLE t (a)');\ndb.exec('INSERT INTO t VALUES (1)');\ndb.close();\n",
        serde_json::to_string(&db.to_string_lossy()).unwrap()
    );
    crate::node_tests::run_node_script(&p, &script, &[], None);
    assert!(db.is_file());
    (p, db)
}

fn call_one(h: &mut Harness, name: &str, args: Vec<Value>, mode: ReplayMode) -> fa_core::protocol::HarnessReply {
    let handle = h.load("lib.js", name);
    let case = CaseInput { args, ..CaseInput::default() };
    h.call_with(handle, case, mode, 20.0)
}

#[test]
fn in_both_modes_nothing_real_happens_outside_and_the_code_sees_the_error_a_closed_door_gives() {
    let server = Server::start();
    let (p, db) = world_project();
    let before = std::fs::read(&db).unwrap();
    let (_temp, env) = other_temp_folder();
    for mode in [ReplayMode::Pure, ReplayMode::Stubbed] {
        let mut h = harness_in(&p, &env);
        let url = server.url("/x/1");
        let cases: Vec<(&str, Vec<Value>, Value, &str)> = vec![
            ("viaFetch", vec![json!(url)], json!("ECONNREFUSED"), "http GET "),
            ("viaHttp", vec![json!(url)], json!("ECONNREFUSED"), "http POST "),
            ("viaHttps", vec![json!(url.replace("http://", "https://"))], json!("ECONNREFUSED"), "http GET https://"),
            ("viaDns", vec![], json!(null), "other "),
            ("viaNet", vec![json!(server.port)], json!("ECONNREFUSED"), "other connect 127.0.0.1"),
            ("viaUdp", vec![json!(server.port)], json!(null), "other "),
            ("openDb", vec![json!(db.to_string_lossy())], json!("ERR_SQLITE_ERROR"), "sql open "),
            ("runCommand", vec![], json!("EACCES"), "subprocess "),
            ("runFile", vec![], json!("EACCES"), "subprocess node"),
            ("spawnIt", vec![], json!("EACCES"), "subprocess node"),
            ("writeOut", vec![], json!("EACCES"), "file-write out.txt"),
            ("writeAsync", vec![], json!("EACCES"), "file-write out2.txt"),
            ("writePromise", vec![], json!("EACCES"), "file-write out3.txt"),
            ("makeDir", vec![], json!("EACCES"), "file-write made"),
            ("removeIt", vec![], json!("EACCES"), "file-write keep.txt"),
            ("streamOut", vec![], json!("EACCES"), "file-write stream.txt"),
        ];
        for (name, args, code, line) in cases {
            let reply = call_one(&mut h, name, args, mode);
            assert!(reply.ok && reply.raised.is_none(), "{mode:?} {name}: {reply:?}");
            assert_eq!(reply.effects_ok, Some(false), "{mode:?} {name}: {reply:?}");
            assert!(
                reply.refused.first().is_some_and(|r| r.starts_with(line)),
                "{mode:?} {name}: the refusal is named `{line}`: {:?}",
                reply.refused
            );
            assert!(reply.refused.len() <= 5);
            if !code.is_null() {
                let result = reply.result.clone().unwrap();
                assert_eq!(
                    field(&result, "code"),
                    code,
                    "{mode:?} {name}: the code saw the error a closed door gives: {result}"
                );
            }
        }
        h.bye();
    }
    assert_eq!(server.hits(), 0, "no request ever reached the server");
    assert_eq!(std::fs::read(&db).unwrap(), before, "the database file was not touched");
    for gone in ["out.txt", "out2.txt", "out3.txt", "made", "stream.txt"] {
        assert!(!p.root.join(gone).exists(), "{gone} was never made");
    }
    assert_eq!(std::fs::read_to_string(p.root.join("keep.txt")).unwrap(), "keep me", "and nothing was removed");
}

#[test]
fn reading_files_and_the_environment_is_always_allowed_and_the_temporary_folder_is_free_to_use() {
    let (p, _db) = world_project();
    let (_temp, env) = other_temp_folder();
    for mode in [ReplayMode::Pure, ReplayMode::Stubbed] {
        let mut h = harness_in(&p, &env);
        for (name, want) in [("readsData", json!("hello")), ("readsEnv", json!("unset"))] {
            let reply = call_one(&mut h, name, vec![], mode);
            assert_eq!((reply.result, reply.effects_ok), (Some(want), Some(true)), "{mode:?} {name}");
        }
        let reply = call_one(&mut h, "writeTmp", vec![], mode);
        assert_eq!(field(&reply.result.clone().unwrap(), "ok"), json!("tmp!"), "{mode:?}: {reply:?}");
        assert_eq!((reply.effects_ok, reply.refused.len()), (Some(true), 0));
        let reply = call_one(&mut h, "tmpDb", vec![], mode);
        assert_eq!(
            field(&reply.result.clone().unwrap(), "ok"),
            json!({"a": 5}),
            "{mode:?}: a database in the temporary folder is real: {reply:?}"
        );
        assert_eq!(reply.effects_ok, Some(true));
        let reply = call_one(&mut h, "memDb", vec![], mode);
        assert_eq!(
            field(&reply.result.clone().unwrap(), "ok"),
            json!({"a": 8}),
            "{mode:?}: a database in memory is real"
        );
        assert_eq!(reply.effects_ok, Some(true));
        h.bye();
    }
}

const REPLAY_LIB: &str = r#"
async function getText(url) { const r = await fetch(url); return r.text(); }
async function two(base) { return [await getText(base + '/a/1'), await getText(base + '/b/2')]; }
async function reversed(base) { const b = await getText(base + '/b/2'); const a = await getText(base + '/a/1'); return [a, b]; }
async function twiceA(base) {
  const first = await getText(base + '/a/1');
  try { return [first, await getText(base + '/a/2')]; } catch (e) { return [first, 'refused ' + (e.cause && e.cause.code)]; }
}
async function onlyA(base) { return getText(base + '/a/1'); }
module.exports = { two, reversed, twiceA, onlyA };
"#;

const REPLAY_RUN: &str = r#"
const http = require('node:http');
const { two } = require('./lib.cjs');
const server = http.createServer((req, res) => { res.end('answer ' + req.url); }).listen(0, async () => {
  console.log(JSON.stringify(await two('http://127.0.0.1:' + server.address().port)));
  server.close();
});
"#;

fn recorded_two() -> (Project, fa_core::capture::Case) {
    let p = Project::new(&[("lib.cjs", REPLAY_LIB), ("run.cjs", REPLAY_RUN)]);
    let mut spec = capture_spec(&p, &[("lib.cjs", "two")], 10);
    spec.edge_cases = false;
    let out = p.run(&spec, &["run.cjs"]);
    assert_eq!(out.code, Some(0), "{}", out.stderr);
    assert_eq!(out.stdout.trim(), "[\"answer /a/1\",\"answer /b/2\"]", "{}", out.stderr);
    let case = recorded(&p.cases(&spec), "lib.cjs::two")[0].clone();
    assert_eq!(case.effects.len(), 2, "{:?}", case.effects);
    (p, case)
}

fn replay(
    h: &mut Harness,
    name: &str,
    case: &fa_core::capture::Case,
    effects: Vec<Effect>,
    mode: ReplayMode,
) -> fa_core::protocol::HarnessReply {
    let handle = h.load("lib.cjs", name);
    h.call_with(handle, CaseInput { effects, ..case.input(0) }, mode, 20.0)
}

#[test]
fn a_recorded_answer_goes_to_the_next_unused_question_of_the_same_kind_and_key_in_whatever_order_they_come() {
    let (p, case) = recorded_two();
    let mut h = p.harness();
    h.hello();
    // in the order recorded
    let reply = replay(&mut h, "two", &case, case.effects.clone(), ReplayMode::Stubbed);
    assert_eq!((reply.result.clone(), reply.effects_ok), (case.result.clone(), Some(true)), "{reply:?}");
    assert!(reply.effects_unused.is_empty());
    // the other order: /b first, then /a. Each key has its own queue, so each gets its own answer
    let reply = replay(&mut h, "reversed", &case, case.effects.clone(), ReplayMode::Stubbed);
    assert_eq!(
        reply.result,
        Some(json!(["answer /a/1", "answer /b/2"])),
        "questions in another order get the right answers: {reply:?}"
    );
    assert_eq!((reply.effects_ok, reply.refused.len(), reply.effects_unused.len()), (Some(true), 0, 0));
    // a question asked twice with one recording: the second time is refused
    let reply = replay(&mut h, "twiceA", &case, case.effects.clone(), ReplayMode::Stubbed);
    assert_eq!(reply.result, Some(json!(["answer /a/1", "refused ECONNREFUSED"])), "{reply:?}");
    assert_eq!(reply.effects_ok, Some(false));
    assert!(
        reply.refused[0].starts_with("http GET http://127.0.0.1:") && reply.refused[0].ends_with("/a/:id"),
        "{:?}",
        reply.refused
    );
    assert_eq!(reply.effects_unused, vec![1], "the answer for /b was never asked for");
    // a recording nobody asked for is listed by position, and the call is still fine
    let reply = replay(&mut h, "onlyA", &case, case.effects.clone(), ReplayMode::Stubbed);
    assert_eq!(
        (reply.result, reply.effects_ok, reply.effects_unused),
        (Some(json!("answer /a/1")), Some(true), vec![1])
    );
    // with the recordings in the other order, the answers follow the key, not the position
    let mut swapped = case.effects.clone();
    swapped.reverse();
    let reply = replay(&mut h, "two", &case, swapped, ReplayMode::Stubbed);
    assert_eq!(reply.result, case.result, "{reply:?}");
    // pure mode has no recordings: everything is refused
    let reply = replay(&mut h, "onlyA", &case, vec![], ReplayMode::Pure);
    assert_eq!((reply.effects_ok, reply.refused.len()), (Some(false), 1), "{reply:?}");
    let reply = replay(&mut h, "onlyA", &case, case.effects.clone(), ReplayMode::Pure);
    assert_eq!(reply.effects_ok, Some(false), "pure mode never uses a recording: {reply:?}");
    assert!(reply.effects_unused.is_empty(), "and lists nothing as unused");
    h.bye();
}

#[test]
fn a_recorded_file_read_with_content_answers_from_the_recording_and_one_without_reads_the_real_file() {
    let big = "x".repeat(70 * 1024);
    let lib = "const fs = require('node:fs');\nfunction text() { return fs.readFileSync('note.txt', 'utf8'); }\nfunction size() { return fs.readFileSync('big.txt').length; }\nfunction twice() { return [fs.readFileSync('note.txt', 'utf8'), fs.readFileSync('note.txt', 'utf8')]; }\nmodule.exports = { text, size, twice };\n";
    let run = "const l = require('./lib.cjs'); l.text(); l.size();";
    let p = Project::new(&[("lib.cjs", lib), ("run.cjs", run), ("note.txt", "recorded text"), ("big.txt", &big)]);
    let mut spec = capture_spec(&p, &[("lib.cjs", "text"), ("lib.cjs", "size")], 10);
    spec.edge_cases = false;
    assert_eq!(p.run(&spec, &["run.cjs"]).code, Some(0));
    let cases = p.cases(&spec);
    let text = recorded(&cases, "lib.cjs::text")[0].clone();
    let size = recorded(&cases, "lib.cjs::size")[0].clone();
    assert_eq!((text.effects[0].kind.as_str(), text.effects[0].key.as_str()), ("file-read", "note.txt"));
    assert_eq!(size.effects[0].response["size"], json!(70 * 1024));
    assert!(
        size.effects[0].response.get("text").is_none() && size.effects[0].response.get("b64").is_none(),
        "a big file keeps no content"
    );
    std::fs::write(p.root.join("note.txt"), "changed on disk").unwrap();
    let mut h = p.harness();
    h.hello();
    let handle = h.load("lib.cjs", "text");
    let reply = h.call_with(handle, text.input(0), ReplayMode::Stubbed, 20.0);
    assert_eq!(
        (reply.result, reply.effects_ok),
        (Some(json!("recorded text")), Some(true)),
        "the recording wins over the file"
    );
    let handle = h.load("lib.cjs", "size");
    let reply = h.call_with(handle, size.input(0), ReplayMode::Stubbed, 20.0);
    assert_eq!(
        (reply.result, reply.effects_ok),
        (Some(json!(70 * 1024)), Some(true)),
        "a read with no content reads the real file"
    );
    // one recording, two reads: the second one reads the real file
    let handle = h.load("lib.cjs", "twice");
    let reply =
        h.call_with(handle, CaseInput { effects: text.effects.clone(), ..input(vec![]) }, ReplayMode::Stubbed, 20.0);
    assert_eq!(reply.result, Some(json!(["recorded text", "changed on disk"])), "{reply:?}");
    // pure mode reads the real file
    let handle = h.load("lib.cjs", "text");
    assert_eq!(h.call(handle, input(vec![])).result, Some(json!("changed on disk")));
    h.bye();
}

#[test]
fn a_database_file_of_the_project_opened_at_load_answers_from_the_recording_and_is_never_opened() {
    let lib = r#"
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(__dirname, 'data.db'));
function lookup(id) { return db.prepare('SELECT name FROM users WHERE id = ?').get(id); }
function save(id, name) { db.prepare('INSERT INTO users VALUES (?, ?)').run(id, name); return id; }
module.exports = { lookup, save };
"#;
    let p = Project::new(&[("lib.cjs", lib), ("run.cjs", "const l = require('./lib.cjs'); l.lookup(2);")]);
    let db = p.root.join("data.db");
    let make = format!(
        "const {{ DatabaseSync }} = require('node:sqlite');\nconst db = new DatabaseSync({});\ndb.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');\ndb.exec(\"INSERT INTO users VALUES (1, 'ann'), (2, 'bob')\");\ndb.close();\n",
        serde_json::to_string(&db.to_string_lossy()).unwrap()
    );
    crate::node_tests::run_node_script(&p, &make, &[], None);
    let mut spec = capture_spec(&p, &[("lib.cjs", "lookup")], 10);
    spec.edge_cases = false;
    assert_eq!(p.run(&spec, &["run.cjs"]).code, Some(0));
    let case = recorded(&p.cases(&spec), "lib.cjs::lookup")[0].clone();
    assert_eq!(case.result, Some(json!({"name": "bob"})));
    // the database is not even there any more: the recording answers, and nothing is created
    std::fs::remove_file(&db).unwrap();
    let (_temp, env) = other_temp_folder();
    let mut h = harness_in(&p, &env);
    let handle = h.load("lib.cjs", "lookup");
    let reply = h.call_with(handle, case.input(0), ReplayMode::Stubbed, 20.0);
    assert_eq!((reply.result.clone(), reply.effects_ok), (Some(json!({"name": "bob"})), Some(true)), "{reply:?}");
    assert!(!db.exists(), "the file was not created by the replay");
    // The SQL key normalizes literals. A changed statement must not receive the old answer.
    let mut changed = case.input(0);
    changed.effects[0].request["sql"] = json!("SELECT name FROM users WHERE id = 1");
    let reply = h.call_with(handle, changed, ReplayMode::Stubbed, 20.0);
    assert_eq!(reply.effects_ok, Some(false), "{reply:?}");
    assert_eq!(reply.effects_unused, vec![0]);
    assert!(!db.exists());
    // pure mode: the question is refused, the program sees an error, and still nothing is created
    let reply = h.call(handle, input(vec![json!(2)]));
    assert_eq!(reply.effects_ok, Some(false), "{reply:?}");
    assert!(reply.refused[0].starts_with("sql "), "{:?}", reply.refused);
    assert!(reply.raised.is_some() || reply.result.is_none(), "the code was given an error: {reply:?}");
    // a write nobody recorded is refused as well
    let save = h.load("lib.cjs", "save");
    let reply = h.call_with(
        save,
        CaseInput { args: vec![json!(3), json!("cy")], ..CaseInput::default() },
        ReplayMode::Stubbed,
        20.0,
    );
    assert_eq!(reply.effects_ok, Some(false), "{reply:?}");
    assert!(!db.exists());
    h.bye();
}

#[test]
fn database_servers_secure_connections_and_name_lookups_are_refused_in_both_modes() {
    let lib = r#"
const { Client } = require('pg');
const { Connection } = require('mysql2');
const tls = require('node:tls');
const dns = require('node:dns');
const seen = (e) => ({ code: e.code, message: String(e.message).slice(0, 60) });
async function pgRows(id) { try { return { rows: (await new Client().query('SELECT name FROM users WHERE id = $1', [id])).rows }; } catch (e) { return seen(e); } }
function mysqlRows(id) { return new Promise((resolve) => new Connection().query('SELECT * FROM orders WHERE user_id = ' + id, (e, rows) => resolve(e ? seen(e) : { rows }))); }
function secure(port) { return new Promise((resolve) => { const s = tls.connect(port, '127.0.0.1'); s.on('error', (e) => resolve(seen(e))); s.on('secureConnect', () => resolve({ connected: true })); }); }
function lookup() { return new Promise((resolve) => dns.promises.lookup('example.invalid').then((r) => resolve({ address: r.address }), (e) => resolve(seen(e)))); }
module.exports = { pgRows, mysqlRows, secure, lookup };
"#;
    let mut files = crate::node_tests::fake_packages();
    files.push(("lib.js", lib));
    let p = Project::new(&files);
    let server = Server::start();
    let mut h = p.harness();
    h.hello();
    for name in ["pgRows", "mysqlRows"] {
        let handle = h.load("lib.js", name);
        for mode in [ReplayMode::Pure, ReplayMode::Stubbed] {
            let refused = h.call_with(handle, CaseInput { args: vec![json!(9)], ..CaseInput::default() }, mode, 20.0);
            assert_eq!(refused.effects_ok, Some(false), "{name} {mode:?}: {refused:?}");
            assert!(refused.refused[0].starts_with("sql "), "{:?}", refused.refused);
            assert_eq!(
                field(refused.result.as_ref().unwrap(), "code"),
                json!("ECONNREFUSED"),
                "{name} {mode:?}: a closed port"
            );
        }
    }
    let secure = h.load("lib.js", "secure");
    let reply = h.call(secure, input(vec![json!(server.port)]));
    assert_eq!(field(reply.result.as_ref().unwrap(), "code"), json!("ECONNREFUSED"), "{reply:?}");
    assert_eq!(reply.effects_ok, Some(false));
    let lookup = h.load("lib.js", "lookup");
    let reply = h.call(lookup, input(vec![]));
    assert_eq!(reply.effects_ok, Some(false), "a name lookup is a question to the network: {reply:?}");
    assert!(reply.refused[0].starts_with("other "), "{:?}", reply.refused);
    assert!(
        reply.result.as_ref().is_some_and(|r| field(r, "code") != Value::Null),
        "the code was given an error: {reply:?}"
    );
    assert_eq!(server.hits(), 0);
    h.bye();
}
