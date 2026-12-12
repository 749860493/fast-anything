//! The pinned world of the harness: the clock, the timers and the randomness are the same on every call.
//! Real `node`, real harness processes, CommonJS and ES modules, `.js` and `.ts` files.

use crate::node_tests::{Project, field, input};
use fa_core::protocol::{CaseInput, HarnessRequest, Pin, ReplayMode};
use serde_json::{Value, json};

/// The pin a harness uses when the session names none.
const DEFAULT_CLOCK: u64 = 1_700_000_000_000;

/// The body every flavour shares: it reads every clock and every dice, waits five seconds, and races two waits.
const MIXED: &str = r#"
async function mixed(label) {
  const out = {};
  out.label = label;
  out.now = Date.now();
  out.iso = new Date().toISOString();
  out.perf = performance.now();
  out.origin = performance.timeOrigin;
  out.hr = String(process.hrtime.bigint());
  out.hrPair = process.hrtime();
  out.uptime = process.uptime();
  out.random = Math.random();
  out.uuid = crypto.randomUUID();
  out.bytes = crypto.randomBytes(8).toString('hex');
  out.webUuid = globalThis.crypto.randomUUID();
  const before = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 5000));
  out.waited = Date.now() - before;
  out.raced = await Promise.race([
    new Promise((resolve) => setTimeout(() => resolve('slow'), 100)),
    new Promise((resolve) => setTimeout(() => resolve('fast'), 10)),
  ]);
  out.timedOut = await Promise.race([
    new Promise((resolve) => setTimeout(() => resolve('late'), 10000)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 1000)),
  ]);
  out.end = Date.now();
  return out;
}
"#;

/// One flavour of the same module: the files it needs and the file its functions live in.
struct Flavour {
    name: &'static str,
    file: &'static str,
    files: Vec<(&'static str, String)>,
}

fn flavours() -> Vec<Flavour> {
    let cjs = format!(
        "const crypto = require('node:crypto');\nconst STARTED = Date.now();\n{MIXED}\nmodule.exports = {{ mixed, started: () => STARTED }};\n"
    );
    let esm = format!(
        "import crypto from 'node:crypto';\nconst STARTED = Date.now();\n{MIXED}\nexport {{ mixed }};\nexport const started = () => STARTED;\n"
    );
    let ts_esm = format!(
        "import crypto from 'node:crypto';\nconst STARTED: number = Date.now();\n{}\nexport {{ mixed }};\nexport const started = (): number => STARTED;\n",
        MIXED
            .replace("mixed(label)", "mixed(label: unknown): Promise<Record<string, unknown>>")
            .replace("const out = {};", "const out: Record<string, unknown> = {};")
    );
    let ts_cjs = format!(
        "const crypto = require('node:crypto');\nconst STARTED: number = Date.now();\n{}\nmodule.exports = {{ mixed, started: (): number => STARTED }};\n",
        MIXED
            .replace("mixed(label)", "mixed(label: unknown): Promise<Record<string, unknown>>")
            .replace("const out = {};", "const out: Record<string, unknown> = {};")
    );
    vec![
        Flavour { name: "CommonJS .js", file: "lib.js", files: vec![("lib.js", cjs)] },
        Flavour {
            name: "ES module .mjs",
            file: "lib.mjs",
            files: vec![("package.json", r#"{"type":"commonjs"}"#.into()), ("lib.mjs", esm)],
        },
        Flavour {
            name: "TypeScript, ES module",
            file: "lib.ts",
            files: vec![("package.json", r#"{"type":"module"}"#.into()), ("lib.ts", ts_esm)],
        },
        Flavour {
            name: "TypeScript, CommonJS",
            file: "lib.ts",
            files: vec![("package.json", r#"{"type":"commonjs"}"#.into()), ("lib.ts", ts_cjs)],
        },
    ]
}

fn project_of(f: &Flavour) -> Project {
    let files: Vec<(&str, &str)> = f.files.iter().map(|(n, t)| (*n, t.as_str())).collect();
    Project::new(&files)
}

fn pin(clock_ms: u64, seed: u64) -> Pin {
    Pin { clock_ms, seed }
}

fn case_with_pin(args: Vec<Value>, pin: Pin) -> CaseInput {
    CaseInput { args, pin: Some(pin), ..CaseInput::default() }
}

#[test]
fn the_same_call_twice_in_one_harness_and_in_two_harnesses_gives_the_same_answer_in_every_flavour() {
    for f in flavours() {
        let p = project_of(&f);
        let mut h = p.harness();
        h.hello_with(Some(pin(1_800_000_000_000, 42)));
        let mixed = h.load(f.file, "mixed");
        let first = h.call(mixed, input(vec![json!("x")]));
        let second = h.call(mixed, input(vec![json!("x")]));
        assert!(first.ok && first.raised.is_none(), "{}: {first:?}", f.name);
        assert_eq!(first.result, second.result, "{}: one harness, two calls", f.name);
        let result = first.result.clone().expect("a result");
        assert_eq!(field(&result, "now"), json!(1_800_000_000_000u64), "{}: the call starts at the pin", f.name);
        assert_eq!(field(&result, "iso"), json!("2027-01-15T08:00:00.000Z"), "{}", f.name);
        assert_eq!(
            field(&result, "waited"),
            json!(5000),
            "{}: a wait of 5000 ms is 5000 ms on the virtual clock",
            f.name
        );
        assert_eq!(field(&result, "raced"), json!("fast"), "{}: the shorter timer wins the race", f.name);
        assert_eq!(field(&result, "timedOut"), json!("timeout"), "{}", f.name);
        assert_eq!(
            field(&result, "end").as_u64().unwrap() - 1_800_000_000_000,
            6010,
            "{}: 5000, then 10 (the race), then 1000 (the timeout) on the virtual clock",
            f.name
        );
        assert!(first.dur_s.unwrap() < 1.0, "{}: a call that sleeps takes no real time: {:?}", f.name, first.dur_s);
        let started = h.load(f.file, "started");
        assert_eq!(
            h.call(started, input(vec![])).result,
            Some(json!(1_800_000_000_000u64)),
            "{}: module-level Date.now() is the session pin",
            f.name
        );
        h.bye();

        // another process, the same pin: the same answer, whatever the real clock says
        std::thread::sleep(std::time::Duration::from_millis(30));
        let mut other = p.harness();
        other.hello_with(Some(pin(1_800_000_000_000, 42)));
        let mixed = other.load(f.file, "mixed");
        let again = other.call(mixed, input(vec![json!("x")]));
        assert_eq!(first.result, again.result, "{}: two harness processes", f.name);
        other.bye();
    }
}

#[test]
fn a_harness_with_no_pin_uses_the_default_one_and_a_different_seed_gives_other_dice() {
    let f = &flavours()[0];
    let p = project_of(f);
    let mut h = p.harness();
    h.hello();
    let mixed = h.load(f.file, "mixed");
    let default = h.call(mixed, input(vec![json!(1)])).result.unwrap();
    assert_eq!(field(&default, "now"), json!(DEFAULT_CLOCK));
    assert_eq!(field(&default, "iso"), json!("2023-11-14T22:13:20.000Z"));
    let started = h.load(f.file, "started");
    assert_eq!(h.call(started, input(vec![])).result, Some(json!(DEFAULT_CLOCK)), "STARTED is the default pin too");
    h.bye();

    let mut seeded = p.harness();
    seeded.hello_with(Some(pin(DEFAULT_CLOCK, 5)));
    let mixed = seeded.load(f.file, "mixed");
    let five = seeded.call(mixed, input(vec![json!(1)])).result.unwrap();
    assert_eq!(field(&five, "now"), json!(DEFAULT_CLOCK), "the same clock");
    for key in ["random", "uuid", "bytes", "webUuid"] {
        assert_ne!(field(&five, key), field(&default, key), "{key}: seed 5 and seed 0 draw other values");
    }
    seeded.bye();
}

#[test]
fn a_case_pin_holds_for_one_call_and_the_session_pin_comes_back() {
    let f = &flavours()[0];
    let p = project_of(f);
    let mut h = p.harness();
    h.hello_with(Some(pin(1_800_000_000_000, 42)));
    let mixed = h.load(f.file, "mixed");
    let session_first = h.call(mixed, input(vec![json!(1)])).result.unwrap();
    let own = h.call(mixed, case_with_pin(vec![json!(1)], pin(1_000, 9))).result.unwrap();
    assert_eq!(field(&own, "now"), json!(1000), "the call ran at the pin the case carries");
    assert_eq!(field(&own, "iso"), json!("1970-01-01T00:00:01.000Z"));
    assert_ne!(field(&own, "random"), field(&session_first, "random"));
    let same_own = h.call(mixed, case_with_pin(vec![json!(1)], pin(1_000, 9))).result.unwrap();
    assert_eq!(own, same_own, "and the same case pin gives the same answer");
    let session_again = h.call(mixed, input(vec![json!(1)])).result.unwrap();
    assert_eq!(session_first, session_again, "the call after it is back on the session pin");
    // the harness's own timing is the real clock: a call far in the past still reports a small real duration
    let started = h.load(f.file, "started");
    assert_eq!(
        h.call(started, case_with_pin(vec![], pin(5, 5))).result,
        Some(json!(1_800_000_000_000u64)),
        "STARTED was set at load"
    );
    h.bye();
}

const TIMERS: &str = r#"
const timersPromises = require('node:timers/promises');
const timersModule = require('node:timers');
async function order() {
  const log = [];
  const base = Date.now();
  const at = (name) => log.push([name, Date.now() - base]);
  setTimeout(() => at('c30'), 30);
  setTimeout(() => at('a10'), 10);
  setTimeout(() => at('b10'), 10);
  timersModule.setTimeout(() => at('d20'), 20);
  const every = setInterval(() => at('every12'), 12);
  setImmediate(() => at('immediate'));
  process.nextTick(() => at('nextTick'));
  queueMicrotask(() => at('microtask'));
  const value = await timersPromises.setTimeout(35, 'value');
  clearInterval(every);
  log.push(['promise', Date.now() - base, value]);
  await timersPromises.scheduler.wait(5);
  at('scheduler');
  const signal = AbortSignal.timeout(50);
  await new Promise((resolve) => signal.addEventListener('abort', resolve));
  log.push(['abort', Date.now() - base, signal.reason.name]);
  const cancelled = setTimeout(() => at('cancelled'), 5);
  clearTimeout(cancelled);
  const handle = setTimeout(() => {}, 1);
  const unref = handle.unref();
  log.push(['handle', typeof handle.ref, typeof handle.hasRef(), unref === handle, handle.hasRef(), typeof handle[Symbol.toPrimitive](), typeof handle.refresh]);
  await timersPromises.setTimeout(10);
  log.push(['end', Date.now() - base]);
  return log;
}
async function ticks() {
  const out = [];
  const base = Date.now();
  let n = 0;
  for await (const value of timersPromises.setInterval(10, 'x')) {
    out.push([value, Date.now() - base]);
    if (++n === 3) break;
  }
  return out;
}
async function oneHour() { await new Promise((r) => setTimeout(r, 3600 * 1000)); return Date.now(); }
async function forever() { for (let i = 0; i < 100; i++) await new Promise((r) => setTimeout(r, 60 * 1000)); return Date.now(); }
module.exports = { order, ticks, oneHour, forever };
"#;

#[test]
fn timers_fire_in_virtual_order_on_their_own_macrotasks_and_nothing_really_waits() {
    let p = Project::new(&[("lib.js", TIMERS)]);
    let mut h = p.harness();
    h.hello();
    let order = h.load("lib.js", "order");
    let reply = h.call(order, input(vec![]));
    assert!(reply.ok && reply.raised.is_none(), "{reply:?}");
    let log = reply.result.unwrap();
    let log = log.as_array().unwrap();
    let names: Vec<&str> = log.iter().map(|e| e[0].as_str().unwrap()).collect();
    // the real queues (nextTick, microtasks, immediates) run before any virtual timer
    let mut firsts: Vec<&str> = names[..3].to_vec();
    firsts.sort_unstable();
    assert_eq!(firsts, vec!["immediate", "microtask", "nextTick"], "{names:?}");
    let timers: Vec<(String, i64)> =
        log[3..].iter().map(|e| (e[0].as_str().unwrap().to_string(), e[1].as_i64().unwrap_or(0))).collect();
    let expected: Vec<(&str, i64)> = vec![
        ("a10", 10),
        ("b10", 10),
        ("every12", 12),
        ("d20", 20),
        ("every12", 24),
        ("c30", 30),
        ("promise", 35),
        ("scheduler", 40),
        ("abort", 90),
        ("handle", 90),
        ("end", 100),
    ];
    let wanted: Vec<(String, i64)> = expected.iter().map(|(n, t)| (n.to_string(), *t)).collect();
    // the handle line carries its own details after the clock slot: compare names and times only
    assert_eq!(
        timers.iter().map(|(n, t)| (n.as_str(), if n == "handle" { 90 } else { *t })).collect::<Vec<_>>(),
        wanted.iter().map(|(n, t)| (n.as_str(), *t)).collect::<Vec<_>>(),
        "timers fire in due order, ties in creation order, and the clock stands at the due time: {log:?}"
    );
    let promise = log.iter().find(|e| e[0] == "promise").unwrap();
    assert_eq!(promise[2], "value", "timers/promises resolves with its value");
    let abort = log.iter().find(|e| e[0] == "abort").unwrap();
    assert_eq!(abort[2], "TimeoutError", "AbortSignal.timeout aborts on virtual time");
    let handle = log.iter().find(|e| e[0] == "handle").unwrap();
    assert_eq!(
        handle.as_array().unwrap()[2..],
        [json!("boolean"), json!(true), json!(false), json!("number"), json!("function")],
        "a timer keeps ref, unref, hasRef, refresh and its number"
    );
    assert!(!names.contains(&"cancelled"), "a cleared timer never fires");

    let ticks = h.load("lib.js", "ticks");
    assert_eq!(
        h.call(ticks, input(vec![])).result,
        Some(json!([["x", 10], ["x", 20], ["x", 30]])),
        "timers/promises setInterval ticks on the virtual clock"
    );
    let hour = h.load("lib.js", "oneHour");
    let reply = h.call(hour, input(vec![]));
    assert_eq!(reply.result, Some(json!(DEFAULT_CLOCK + 3_600_000)), "an hour passes on the virtual clock");
    let forever = h.load("lib.js", "forever");
    let reply = h.call(forever, input(vec![]));
    assert_eq!(reply.result, Some(json!(DEFAULT_CLOCK + 6_000_000)));
    assert!(reply.dur_s.unwrap() < 2.0, "a hundred minutes of sleeping took {:?} s", reply.dur_s);
    h.bye();
}

const DATES: &str = r#"
const util = require('node:util');
function dates() {
  const local = new Date(2020, 0, 1);
  const real = structuredClone(new Date(7));
  return {
    local: [local.getFullYear(), local.getMonth(), local.getDate()],
    utc: Date.UTC(2020, 0, 1),
    parsed: Date.parse('2020-01-01T00:00:00Z'),
    fromMs: new Date(86400000).toISOString(),
    fromString: new Date('2021-06-01T10:00:00Z').toISOString(),
    fromParts: new Date(Date.UTC(2001, 1, 3, 4, 5, 6)).toISOString(),
    instanceOf: [new Date() instanceof Date, new Date(0) instanceof Date, real instanceof Date, util.types.isDate(new Date()), util.types.isDate(real)],
    tag: [Object.prototype.toString.call(new Date()), Object.prototype.toString.call(real)],
    asString: typeof Date(),
    intlFormat: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).format(),
    intlGiven: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).format(new Date(0)),
    intlParts: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).formatToParts().map((p) => p.value).join(''),
    localeDate: new Date().toLocaleDateString('en-US', { timeZone: 'UTC' }),
    wire: [new Date(0), real, new Date()],
    cloned: structuredClone({ at: new Date(1000) }).at.getTime(),
    proto: [Date.prototype.constructor === Date, Object.getPrototypeOf(new Date()) === Date.prototype, Date.name, Date.length],
  };
}
module.exports = { dates };
"#;

#[test]
fn dates_other_than_now_are_untouched_and_real_and_patched_dates_are_both_dates() {
    let p = Project::new(&[("lib.js", DATES)]);
    let mut h = p.harness();
    h.hello();
    let dates = h.load("lib.js", "dates");
    let reply = h.call(dates, input(vec![]));
    assert!(reply.ok && reply.raised.is_none(), "{reply:?}");
    let r = reply.result.unwrap();
    assert_eq!(field(&r, "local"), json!([2020, 0, 1]), "new Date(2020, 0, 1) is the calendar date it says");
    assert_eq!(field(&r, "utc"), json!(1_577_836_800_000u64), "Date.UTC is untouched");
    assert_eq!(field(&r, "parsed"), json!(1_577_836_800_000u64), "Date.parse is untouched");
    assert_eq!(field(&r, "fromMs"), json!("1970-01-02T00:00:00.000Z"));
    assert_eq!(field(&r, "fromString"), json!("2021-06-01T10:00:00.000Z"));
    assert_eq!(field(&r, "fromParts"), json!("2001-02-03T04:05:06.000Z"));
    assert_eq!(field(&r, "instanceOf"), json!([true, true, true, true, true]), "real and patched dates are both dates");
    assert_eq!(field(&r, "tag"), json!(["[object Date]", "[object Date]"]));
    assert_eq!(field(&r, "asString"), json!("string"), "Date() without new is still text");
    assert_eq!(field(&r, "intlFormat"), json!("11/14/2023"), "Intl.DateTimeFormat().format() sees the virtual clock");
    assert_eq!(field(&r, "intlGiven"), json!("1/1/1970"));
    assert_eq!(field(&r, "intlParts"), json!("11/14/2023"));
    assert_eq!(field(&r, "localeDate"), json!("11/14/2023"));
    assert_eq!(
        field(&r, "wire"),
        json!([
            {"$t": "datetime", "v": "1970-01-01T00:00:00.000Z"},
            {"$t": "datetime", "v": "1970-01-01T00:00:00.007Z"},
            {"$t": "datetime", "v": "2023-11-14T22:13:20.000Z"}
        ]),
        "the wire writes real and patched dates as dates"
    );
    assert_eq!(field(&r, "cloned"), json!(1000));
    assert_eq!(field(&r, "proto"), json!([true, true, "Date", 7]));
    h.bye();
}

const DICE: &str = r#"
const c = require('node:crypto');
async function dice() {
  const cb = await new Promise((resolve) => c.randomBytes(4, (e, b) => resolve(b.toString('hex'))));
  const fillCb = await new Promise((resolve) => c.randomFill(new Uint8Array(4), (e, b) => resolve(Array.from(b))));
  const intCb = await new Promise((resolve) => c.randomInt(100, (e, n) => resolve(n)));
  return {
    math: [Math.random(), Math.random(), Math.random()],
    int: [c.randomInt(1000), c.randomInt(5, 10)],
    fill: Array.from(c.randomFillSync(new Uint8Array(4))),
    web: Array.from(globalThis.crypto.getRandomValues(new Uint8Array(4))),
    webNode: Array.from(c.webcrypto.getRandomValues(new Uint32Array(2))),
    uuid: [c.randomUUID(), globalThis.crypto.randomUUID(), c.webcrypto.randomUUID()],
    bytes: c.randomBytes(5).toString('hex'),
    cb, fillCb, intCb,
  };
}
module.exports = { dice };
"#;

#[test]
fn every_source_of_randomness_is_one_deterministic_stream_that_starts_again_on_each_call() {
    let p = Project::new(&[("lib.js", DICE)]);
    let mut h = p.harness();
    h.hello_with(Some(pin(DEFAULT_CLOCK, 11)));
    let dice = h.load("lib.js", "dice");
    let first = h.call(dice, input(vec![])).result.unwrap();
    let second = h.call(dice, input(vec![])).result.unwrap();
    assert_eq!(first, second, "every call starts the stream again from the seed");
    let other = h.call(dice, case_with_pin(vec![], pin(DEFAULT_CLOCK, 12))).result.unwrap();
    assert_ne!(first, other, "another seed, other dice");
    for key in ["math", "int", "fill", "web", "webNode", "uuid", "bytes", "cb", "fillCb"] {
        assert_ne!(field(&first, key), field(&other, key), "{key} follows the seed");
    }
    let draws = field(&first, "math");
    let draws = draws.as_array().unwrap();
    assert!(draws.iter().all(|d| (0.0..1.0).contains(&d.as_f64().unwrap())) && draws[0] != draws[1], "{draws:?}");
    let uuids = field(&first, "uuid");
    let uuids = uuids.as_array().unwrap();
    assert!(
        uuids.iter().all(|u| u.as_str().unwrap().len() == 36 && u.as_str().unwrap().as_bytes()[14] == b'4'),
        "{uuids:?}"
    );
    assert_ne!(uuids[0], uuids[1], "one stream: two draws are two values");
    h.bye();
    // a second process with the same seed draws the same
    let mut again = p.harness();
    again.hello_with(Some(pin(DEFAULT_CLOCK, 11)));
    let dice = again.load("lib.js", "dice");
    assert_eq!(again.call(dice, input(vec![])).result, Some(first));
    again.bye();
}

#[test]
fn a_benchmark_restarts_the_pinned_world_for_each_run_and_a_sleeping_function_takes_no_real_time() {
    let lib = "async function nap() { await new Promise((r) => setTimeout(r, 60000)); return Date.now() === 1700000000000 + 60000; }\n";
    let p = Project::new(&[("lib.js", &format!("{lib}module.exports = {{ nap }};\n"))]);
    let mut h = p.harness();
    h.hello();
    let nap = h.load("lib.js", "nap");
    let reply = h.ask(&HarnessRequest::Bench {
        handle: nap,
        case: input(vec![]),
        mode: ReplayMode::Pure,
        min_time_s: 0.2,
        max_iters: 200,
    });
    assert!(reply.ok, "{:?}", reply.error);
    assert!(reply.iters.unwrap() >= 20, "a minute of sleeping costs nothing real: {:?} runs", reply.iters);
    assert!(reply.total_s.unwrap() < 5.0);
    // every run started at the pinned instant: the answer is true after the bench too
    assert_eq!(h.call(nap, input(vec![])).result, Some(json!(true)));
    h.bye();
}

#[test]
fn the_probe_never_pins_the_programs_own_run() {
    let script = "const t0 = Date.now();\nsetTimeout(() => console.log(JSON.stringify([Date.now() - t0, t0, Math.random() < 2, performance.now() > 0])), 120);\n";
    let p = Project::new(&[("wait.js", script)]);
    for mode in [fa_core::protocol::ProbeMode::Profile, fa_core::protocol::ProbeMode::Capture] {
        let mut spec = p.spec(mode);
        spec.io = true;
        spec.writes = true;
        let before = crate::node_tests::now_ms();
        let out = p.run(&spec, &["wait.js"]);
        let after = crate::node_tests::now_ms();
        let got: Vec<Value> =
            serde_json::from_str(out.stdout.trim()).unwrap_or_else(|e| panic!("{e}: {} {}", out.stdout, out.stderr));
        assert!(got[0].as_i64().unwrap() >= 100, "{mode:?}: the timer really waited: {got:?}");
        let t0 = got[1].as_u64().unwrap();
        assert!(t0 >= before && t0 <= after, "{mode:?}: Date.now() is the real clock: {t0} not in {before}..{after}");
    }
}
