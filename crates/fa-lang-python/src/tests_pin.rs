//! The pinned world: the same clock and the same "random" numbers in every call, in every process.

use crate::testkit::{Harness, Project, dict_of, tools_venv, venv_python};
use fa_core::protocol::{CaseInput, HarnessReply, HarnessRequest, Pin, ReplayMode};
use serde_json::{Map, Value, json};

const APP: &str = r#"
import asyncio, copy, datetime, os, pickle, random, secrets, tempfile, time, uuid
from datetime import date as D
from datetime import datetime as DT

STARTED = DT.now()
STARTED_UTC = DT.now(datetime.timezone.utc)
STARTED_TIME = time.time()
STARTED_RANDOM = random.random()
FIRST_UUID = str(uuid.uuid4())

def mix():
    out = {}
    out["time"] = time.time()
    out["time_ns"] = time.time_ns()
    out["mono"] = time.monotonic()
    out["perf"] = time.perf_counter()
    out["proc"] = time.process_time()
    out["now"] = DT.now().timestamp()
    out["utcnow_year"] = DT.now(datetime.timezone.utc).year
    out["today"] = D.today().isoformat()
    out["localtime_year"] = time.localtime().tm_year
    out["strftime_year"] = time.strftime("%Y")
    out["ctime_has_year"] = "2023" in time.ctime()
    time.sleep(2)
    out["slept"] = time.time()
    out["mono_slept"] = time.monotonic()
    out["rand"] = random.random()
    out["rand_instance"] = random.Random().random()
    out["system_random"] = random.SystemRandom().random()
    out["uuid"] = str(uuid.uuid4())
    out["uuid1_version"] = uuid.uuid1().version
    out["token"] = secrets.token_hex(8)
    out["urandom"] = os.urandom(4).hex()
    out["choice"] = secrets.choice(["a", "b", "c", "d", "e", "f"])
    out["tmp"] = os.path.basename(tempfile.mktemp())
    out["set"] = list({"alpha", "beta", "gamma", "delta", "epsilon"})
    out["hash_of_text"] = hash("a text") % 1000
    return out

async def amix():
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    w0 = time.time()
    await asyncio.sleep(5)
    try:
        await asyncio.wait_for(asyncio.sleep(10), 3)
    except asyncio.TimeoutError:
        timed_out = True
    return {"loop_advance": loop.time() - t0, "wall_advance": time.time() - w0, "timed_out": timed_out}

def started():
    return {
        "naive": STARTED.timestamp(),
        "utc": STARTED_UTC.timestamp(),
        "time": STARTED_TIME,
        "rand": STARTED_RANDOM,
        "uuid": FIRST_UUID,
    }

def instances():
    import _datetime
    real = _datetime.datetime(2020, 1, 2, 3, 4, 5, tzinfo=datetime.timezone.utc)
    real_naive = _datetime.datetime(2020, 1, 2, 3, 4, 5)
    real_date = _datetime.date(2020, 1, 2)
    now = DT.now(datetime.timezone.utc)
    return {
        "now_is_datetime": isinstance(now, datetime.datetime),
        "now_is_date": isinstance(now, datetime.date),
        "real_is_datetime": isinstance(real, datetime.datetime),
        "real_naive_is_datetime": isinstance(real_naive, datetime.datetime),
        "real_date_is_date": isinstance(real_date, datetime.date),
        "today_is_date": isinstance(D.today(), datetime.date),
        "pickle": pickle.loads(pickle.dumps(now)) == now,
        "pickle_real": pickle.loads(pickle.dumps(real)) == real,
        "pickle_naive": pickle.loads(pickle.dumps(real_naive)) == real_naive,
        "naive_arithmetic": (DT.now() - real_naive).days > 1000,
        "copy": copy.deepcopy(now) == now and copy.copy(now) == now,
        "hash": hash(DT(2023, 11, 14, 22, 13, 20, tzinfo=datetime.timezone.utc)) == hash(now),
        "equal_to_real": now == _datetime.datetime(2023, 11, 14, 22, 13, 20, tzinfo=datetime.timezone.utc),
        "real_less_than_now": real < now,
        "difference": (now - real).days,
        "arithmetic_type": type(now + datetime.timedelta(days=1)).__name__,
        "now": now,
        "real": real,
    }

def sleeper():
    t0 = time.monotonic()
    time.sleep(3600)
    return time.monotonic() - t0

def explicit():
    a = random.Random(5).random()
    random.seed(3)
    b = random.random()
    return [a, b, random.random()]

def draws():
    return [random.random(), random.Random().random(), str(uuid.uuid4()), secrets.token_hex(4), os.urandom(3).hex()]

def stamp():
    return time.time()

def wait_on_a_thread():
    import threading
    done = threading.Event()
    threading.Timer(0.05, done.set).start()
    return done.wait(5)

def when():
    return time.time()
"#;

const CLOCK_MS: u64 = 1_700_000_000_000;

fn project() -> Project {
    Project::new(&[("app.py", APP)])
}

fn session(p: &Project, clock_ms: u64, seed: u64) -> Harness {
    let mut h = Harness::start(p, &p.root, &["."]);
    let hello = h.hello_pinned(clock_ms, seed);
    assert!(hello.ok, "{hello:?}");
    h
}

fn request(handle: u32, pin: Option<Pin>) -> HarnessRequest {
    HarnessRequest::Call {
        handle,
        case: CaseInput { pin, ..CaseInput::default() },
        mode: ReplayMode::Pure,
        timeout_s: 20.0,
    }
}

fn run(h: &mut Harness, name: &str) -> HarnessReply {
    let handle = h.load("app.py", name);
    let reply = h.ask(&request(handle, None));
    assert!(reply.ok && reply.raised.is_none(), "{name}: {reply:?}");
    reply
}

fn fields(reply: &HarnessReply) -> Map<String, Value> {
    dict_of(reply.result.as_ref().expect("a result"))
}

#[test]
fn the_same_call_twice_in_one_harness_gives_the_same_answer() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 7);
    let first = run(&mut h, "mix");
    let second = run(&mut h, "mix");
    assert_eq!(first.result, second.result, "time, random numbers, uuids, tokens and set order all start again");
    let a = run(&mut h, "amix");
    let b = run(&mut h, "amix");
    assert_eq!(a.result, b.result);
    let out = fields(&first);
    assert_eq!(out["time"], json!(1_700_000_000.0));
    assert_eq!(out["slept"], json!(1_700_000_002.0), "sleep(2) moves the clock by 2 seconds");
    assert!(out["uuid"].as_str().unwrap().len() == 36 && out["token"].as_str().unwrap().len() == 16);
    assert_eq!(out["urandom"].as_str().unwrap().len(), 8);
    assert_eq!(out["uuid1_version"], json!(1));
}

#[test]
fn two_separate_harness_processes_give_the_same_answers() {
    let p = project();
    let mut one = session(&p, CLOCK_MS, 7);
    let mut two = session(&p, CLOCK_MS, 7);
    for name in ["mix", "amix", "started", "instances", "draws"] {
        let a = run(&mut one, name);
        let b = run(&mut two, name);
        assert_eq!(a.result, b.result, "{name}: two processes, the same answer");
    }
    let mut other = session(&p, CLOCK_MS, 8);
    assert_ne!(run(&mut other, "draws").result, run(&mut one, "draws").result, "another seed, other numbers");
}

#[test]
fn the_clock_stands_still_and_moves_only_when_the_code_waits() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 0);
    let out = fields(&run(&mut h, "mix"));
    assert_eq!(
        out["time_ns"],
        json!({"$t": "int", "v": "1700000000000000000"}),
        "an integer too big for a JSON number travels as a tagged text"
    );
    assert_eq!(out["mono"], json!(1000.0), "the other clocks start at 1000 seconds");
    assert_eq!(out["perf"], json!(1000.0));
    assert_eq!(out["proc"], json!(1000.0));
    assert_eq!(out["mono_slept"], json!(1002.0));
    assert_eq!(out["now"], json!(1_700_000_000.0));
    assert_eq!(out["utcnow_year"], json!(2023));
    assert_eq!(out["today"].as_str().unwrap().len(), 10);
    assert_eq!(out["strftime_year"], json!("2023"));
    assert_eq!(out["localtime_year"], json!(2023));
    assert_eq!(out["ctime_has_year"], json!(true));
}

#[test]
fn a_call_that_sleeps_for_an_hour_takes_no_real_time() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 0);
    let reply = run(&mut h, "sleeper");
    assert_eq!(reply.result, Some(json!(3600.0)), "the program saw an hour go by");
    assert!(reply.dur_s.is_some_and(|d| d < 2.0), "the harness measured with the real clock: {:?}", reply.dur_s);
    let handle = h.load("app.py", "sleeper");
    let bench = h.ask(&HarnessRequest::Bench {
        handle,
        case: CaseInput::default(),
        mode: ReplayMode::Pure,
        min_time_s: 0.05,
        max_iters: 5,
    });
    assert!(bench.ok, "{bench:?}");
    assert!(bench.total_s.is_some_and(|t| t < 5.0), "five hours of sleep, in real seconds: {:?}", bench.total_s);
    assert!(bench.iters.is_some_and(|n| n >= 1));
}

#[test]
fn async_sleeps_and_timeouts_run_on_the_virtual_clock() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 0);
    let reply = run(&mut h, "amix");
    let out = fields(&reply);
    assert_eq!(out["loop_advance"], json!(8.0), "sleep(5), then a wait_for that times out after 3");
    assert_eq!(out["wall_advance"], json!(8.0));
    assert_eq!(out["timed_out"], json!(true));
    assert!(reply.dur_s.is_some_and(|d| d < 2.0), "{:?}", reply.dur_s);
}

#[test]
fn threads_that_wait_with_a_timeout_wait_for_real() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 0);
    let reply = run(&mut h, "wait_on_a_thread");
    assert_eq!(reply.result, Some(json!(true)), "the timer thread really ran and set the event");
}

#[test]
fn a_module_level_clock_read_equals_the_session_pin() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 7);
    let out = fields(&run(&mut h, "started"));
    assert_eq!(out["naive"], json!(1_700_000_000.0), "STARTED = datetime.now() ran at import time, after the pin");
    assert_eq!(out["utc"], json!(1_700_000_000.0));
    assert_eq!(out["time"], json!(1_700_000_000.0));
    // Not an instant in the first days of 1970: before Python 3.15, Windows cannot turn a local
    // time that early into a timestamp.
    let mut other = session(&p, 500_000_000_000, 7);
    assert_eq!(fields(&run(&mut other, "started"))["naive"], json!(500_000_000.0), "another pin, another instant");
    // import-time randomness is the seed's too: the same in two processes
    let mut again = session(&p, CLOCK_MS, 7);
    assert_eq!(fields(&run(&mut again, "started"))["rand"], out["rand"]);
    assert_eq!(fields(&run(&mut again, "started"))["uuid"], out["uuid"]);
}

#[test]
fn a_case_pin_changes_only_that_call() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 7);
    let handle = h.load("app.py", "stamp");
    let own = h.ask(&request(handle, Some(Pin { clock_ms: 9_000_000, seed: 1 })));
    assert_eq!(own.result, Some(json!(9_000.0)));
    let session_again = h.ask(&request(handle, None));
    assert_eq!(session_again.result, Some(json!(1_700_000_000.0)), "the next call is back in the session's world");
    let draws = h.load("app.py", "draws");
    let a = h.ask(&request(draws, Some(Pin { clock_ms: 9_000_000, seed: 1 })));
    let b = h.ask(&request(draws, Some(Pin { clock_ms: 9_000_000, seed: 1 })));
    let c = h.ask(&request(draws, None));
    assert_eq!(a.result, b.result, "the same pin, the same numbers");
    assert_ne!(a.result, c.result, "the session's seed is a different stream");
}

#[test]
fn no_pin_in_hello_means_the_default_pin() {
    let p = project();
    let mut h = Harness::start(&p, &p.root, &["."]);
    h.hello();
    assert_eq!(run(&mut h, "stamp").result, Some(json!(1_700_000_000.0)));
    let mut again = Harness::start(&p, &p.root, &["."]);
    again.hello();
    assert_eq!(run(&mut again, "draws").result, run(&mut h, "draws").result, "seed 0 in both");
}

#[test]
fn a_later_hello_changes_the_session_pin_and_a_restarted_worker_keeps_it() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 7);
    assert_eq!(run(&mut h, "stamp").result, Some(json!(1_700_000_000.0)));
    h.hello_pinned(2_000_000_000_000, 7);
    assert_eq!(run(&mut h, "stamp").result, Some(json!(2_000_000_000.0)));
    // a call that runs out of time makes the harness start its worker again: the world is the same
    let p2 = Project::new(&[("app.py", &format!("{APP}\ndef forever():\n    while True:\n        pass\n"))]);
    let mut g = session(&p2, CLOCK_MS, 7);
    let forever = g.load("app.py", "forever");
    let stuck = g.ask(&HarnessRequest::Call {
        handle: forever,
        case: CaseInput::default(),
        mode: ReplayMode::Pure,
        timeout_s: 0.5,
    });
    assert_eq!(stuck.error.as_deref(), Some("timeout"), "{stuck:?}");
    assert_eq!(run(&mut g, "stamp").result, Some(json!(1_700_000_000.0)), "the new worker was told the pin too");
}

#[test]
fn datetimes_are_instances_pickle_copy_hash_and_compare_like_real_ones() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 0);
    let reply = run(&mut h, "instances");
    let out = fields(&reply);
    for key in [
        "now_is_datetime",
        "now_is_date",
        "real_is_datetime",
        "real_naive_is_datetime",
        "real_date_is_date",
        "pickle_naive",
        "naive_arithmetic",
        "today_is_date",
        "pickle",
        "pickle_real",
        "copy",
        "hash",
        "equal_to_real",
        "real_less_than_now",
    ] {
        assert_eq!(out[key], json!(true), "{key}: {out:?}");
    }
    assert!(out["difference"].as_i64().unwrap() > 1000);
    assert_eq!(out["arithmetic_type"], json!("datetime"), "adding a day gives a datetime again");
    assert_eq!(
        out["now"],
        json!({"$t": "datetime", "v": "2023-11-14T22:13:20+00:00"}),
        "the wire sees a plain datetime, not the stand-in class"
    );
    assert_eq!(out["real"], json!({"$t": "datetime", "v": "2020-01-02T03:04:05+00:00"}));
}

#[test]
fn explicit_seeds_are_left_alone_and_every_other_source_restarts_at_each_call() {
    let p = project();
    let mut h = session(&p, CLOCK_MS, 3);
    let first = run(&mut h, "explicit");
    let second = run(&mut h, "explicit");
    assert_eq!(first.result, second.result);
    let values = first.result.unwrap();
    assert_eq!(values[0], json!(0.6229016948897019), "random.Random(5).random() is what Python always gives");
    let draws = run(&mut h, "draws").result.unwrap();
    let draws_again = run(&mut h, "draws").result.unwrap();
    assert_eq!(draws, draws_again);
    let all: Vec<&str> = draws.as_array().unwrap().iter().map(|v| v.as_str().unwrap_or("")).collect();
    assert_ne!(draws[0], draws[1], "two unseeded streams do not repeat each other");
    assert!(all[2].len() == 36 && all[3].len() == 8 && all[4].len() == 6, "{all:?}");
}

#[test]
fn numpy_random_numbers_are_pinned_whenever_numpy_is_loaded() {
    let Some(venv) = tools_venv() else {
        eprintln!("skipping: no virtual environment with numpy (uv or the network is missing)");
        return;
    };
    let app = r#"
import numpy as np

def legacy():
    return [float(np.random.random()), int(np.random.randint(0, 1000))]

def generators():
    return [float(np.random.default_rng().random()), float(np.random.Generator(np.random.PCG64()).random()), float(np.random.RandomState().random_sample())]

def explicit():
    return float(np.random.default_rng(5).random())

def late():
    import numpy.random as r
    return float(r.default_rng().random())
"#;
    let p = Project::new(&[("app.py", app)]);
    let detection = fa_core::traits::Detection {
        runtime: venv_python(&venv).to_string_lossy().into_owned(),
        source_roots: vec![".".into()],
        ..Default::default()
    };
    let mut h = Harness::start_detected(&p, &p.root, &detection);
    h.hello_pinned(CLOCK_MS, 11);
    let mut results = Vec::new();
    for name in ["legacy", "generators", "explicit", "late"] {
        let handle = h.load("app.py", name);
        let a = h.ask(&request(handle, None));
        let b = h.ask(&request(handle, None));
        assert!(a.ok && a.raised.is_none(), "{name}: {a:?}");
        assert_eq!(a.result, b.result, "{name}: the same numbers on every call");
        results.push(a.result.unwrap());
    }
    let mut other = Harness::start_detected(&p, &p.root, &detection);
    other.hello_pinned(CLOCK_MS, 12);
    let numbers = |h: &mut Harness, name: &str| {
        let handle = h.load("app.py", name);
        h.ask(&request(handle, None)).result.unwrap()
    };
    assert_ne!(numbers(&mut other, "legacy"), results[0], "another seed, other numbers");
    assert_ne!(numbers(&mut other, "generators"), results[1]);
    assert_eq!(numbers(&mut other, "explicit"), results[2], "a generator made with a seed of its own is left alone");
}
