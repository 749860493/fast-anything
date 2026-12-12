//! The wire format: every row of the table in `fa_core::wire`, written and read by the real Python.

use crate::testkit::{Project, python, tools_venv, venv_python};
use fa_core::wire;
use serde_json::{Value, json};
use std::process::Command;

const SHAPES: &str = r#"
import dataclasses, enum, collections, typing

@dataclasses.dataclass
class Point:
    x: int
    y: float = 0.0
    tags: list = dataclasses.field(default_factory=list)

@dataclasses.dataclass(frozen=True)
class Frozen:
    name: str

class Plain:
    def __init__(self, a, b):
        self.a = a
        self.b = b

class Slotted:
    __slots__ = ("p", "q")
    def __init__(self, p, q):
        self.p = p
        self.q = q

class Pair(typing.NamedTuple):
    left: int
    right: str

class Color(enum.Enum):
    RED = 1
    GREEN = "g"

class Level(enum.IntEnum):
    LOW = 1
"#;

const ROWS: &str = r#"
import sys, json, math, datetime, decimal, base64, threading
rt = sys.argv[1]
sys.path.insert(0, rt)
sys.path.insert(0, ".")
import fast_wire as w
import shapes

shared = [1, 2]
cycle = []
cycle.append(cycle)
node = shapes.Plain(1, None)
node.b = node
values = {
    "nan": float("nan"), "inf": float("inf"), "ninf": float("-inf"), "negzero": -0.0, "float": 1.5,
    "small_int": 2**53, "big_int": 2**53 + 1, "neg_big_int": -(2**80), "bool": True, "none": None,
    "text": "caf\u00e9 \u65e5\u672c \U0001f44d", "empty": "",
    "bytes": b"\x00\xffabc", "bytearray": bytearray(b"xyz"), "memoryview": memoryview(b"mv"),
    "tuple": (1, "a", (2, 3)), "list": [1, [2, [3]]],
    "set": {3, 1, 2}, "frozenset": frozenset(["b", "a"]), "mixed_set": {1, "a", None},
    "dict": {"a": 1, "b": [1, 2]}, "map": {1: "a", (1, 2): "b", None: "c"}, "mixed_keys": {"a": 1, 2: "b"},
    "dollar_t": {"$$t": 2, "$t": "not a tag", "x": 1},
    "dollar_t_unsorted": {"$t": "not a tag", "$$t": 2, "x": 1},
    "dict_unsorted": {"b": 1, "a": [1, 2]},
    "date": datetime.date(2024, 2, 29), "datetime": datetime.datetime(2024, 2, 29, 12, 30, 45, 123456),
    "datetime_tz": datetime.datetime(2024, 2, 29, 12, 30, tzinfo=datetime.timezone(datetime.timedelta(hours=2))),
    "time": datetime.time(23, 59, 1, 5), "timedelta": datetime.timedelta(days=-2, seconds=3, microseconds=4),
    "decimal": decimal.Decimal("-12.3400"),
    "dataclass": shapes.Point(1, 2.5, ["t"]), "frozen": shapes.Frozen("n"), "plain": shapes.Plain(1, [2]),
    "slotted": shapes.Slotted(3, "q"), "namedtuple": shapes.Pair(7, "r"),
    "enum": shapes.Color.GREEN, "intenum": shapes.Level.LOW,
    "shared": [shared, shared], "cycle": cycle, "object_cycle": node,
    "nested_object": {"pts": [shapes.Point(1), shapes.Point(2)]},
    "lock": threading.Lock(), "generator": (i for i in range(3)), "function": len, "lambda": lambda: 1,
    "type": int, "module": math,
}
out = {}
for name, value in values.items():
    enc = w.encode(value)
    text = w.dumps(enc)
    entry = {"wire": json.loads(text), "ok": True, "error": None}
    try:
        back = w.decode(json.loads(text))
        entry["again"] = json.loads(w.dumps(w.encode(back)))
        if name in ("nan", "lock", "generator", "function", "lambda", "type", "module"):
            pass
    except Exception as e:
        entry["ok"] = False
        entry["error"] = "%s: %s" % (type(e).__name__, e)
    out[name] = entry
# values that must come back equal
checks = {}
def same(a, b):
    return w.dumps(w.encode(a)) == w.dumps(w.encode(b))
for name in ["inf", "ninf", "negzero", "small_int", "big_int", "neg_big_int", "bytes", "tuple", "list", "set", "frozenset", "dict", "map",
             "date", "datetime", "datetime_tz", "time", "timedelta", "decimal", "dataclass", "frozen", "plain", "slotted", "namedtuple",
             "enum", "intenum", "shared", "nested_object", "dollar_t", "dollar_t_unsorted", "dict_unsorted", "text"]:
    back = w.decode(json.loads(w.dumps(w.encode(values[name]))))
    equal = same(values[name], back) if name in ("plain", "slotted") else values[name] == back
    checks[name] = {"equal": equal, "type": type(back).__name__}
    if isinstance(back, dict):
        checks[name]["order"] = list(back)
b = w.decode(json.loads(w.dumps(w.encode(values["bytearray"]))))
checks["bytearray"] = {"equal": b == values["bytearray"], "type": type(b).__name__}
b = w.decode(json.loads(w.dumps(w.encode(values["memoryview"]))))
checks["memoryview"] = {"equal": bytes(b) == b"mv", "type": type(b).__name__}
b = w.decode(json.loads(w.dumps(w.encode(values["cycle"]))))
checks["cycle"] = {"cyclic": b[0] is b}
b = w.decode(json.loads(w.dumps(w.encode(values["object_cycle"]))))
checks["object_cycle"] = {"cyclic": b.b is b, "type": type(b).__name__}
b = w.decode(json.loads(w.dumps(w.encode(values["nan"]))))
checks["nan"] = {"is_nan": b != b}
b = w.decode(json.loads(w.dumps(w.encode(values["negzero"]))))
checks["negzero"]["sign"] = math.copysign(1, b)
print(json.dumps({"rows": out, "checks": checks}))
"#;

fn run(python_path: &str, project: &Project, script: &str, extra: &[&str]) -> (String, String, bool) {
    project.write("script.py", script);
    let out = Command::new(python_path)
        .arg("script.py")
        .arg(&project.rt)
        .args(extra)
        .current_dir(&project.root)
        .output()
        .unwrap();
    (
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
        out.status.success(),
    )
}

fn rows() -> (Value, Value) {
    let project = Project::new(&[("shapes.py", SHAPES)]);
    let (stdout, stderr, ok) = run(&python(), &project, ROWS, &[]);
    assert!(ok, "script failed: {stderr}");
    let v: Value = serde_json::from_str(stdout.lines().last().unwrap()).unwrap();
    (v["rows"].clone(), v["checks"].clone())
}

#[test]
fn floats_json_cannot_say_are_tagged_and_come_back() {
    let (rows, checks) = rows();
    assert_eq!(rows["nan"]["wire"], json!({"$t": "float", "v": "NaN"}));
    assert_eq!(rows["inf"]["wire"], json!({"$t": "float", "v": "Infinity"}));
    assert_eq!(rows["ninf"]["wire"], json!({"$t": "float", "v": "-Infinity"}));
    assert_eq!(rows["negzero"]["wire"], json!({"$t": "float", "v": "-0.0"}));
    assert_eq!(rows["float"]["wire"], json!(1.5));
    assert!(rows["float"]["wire"].is_f64());
    assert_eq!(checks["nan"]["is_nan"], json!(true));
    assert_eq!(checks["negzero"]["sign"], json!(-1.0));
    assert_eq!(checks["inf"]["equal"], json!(true));
}

#[test]
fn integers_beyond_2_to_the_53_are_decimal_strings() {
    let (rows, checks) = rows();
    assert_eq!(rows["small_int"]["wire"], json!(9_007_199_254_740_992_i64));
    assert_eq!(rows["big_int"]["wire"], json!({"$t": "int", "v": "9007199254740993"}));
    assert_eq!(rows["neg_big_int"]["wire"], json!({"$t": "int", "v": "-1208925819614629174706176"}));
    assert_eq!(checks["big_int"]["equal"], json!(true));
    assert_eq!(checks["neg_big_int"]["equal"], json!(true));
    assert_eq!(rows["bool"]["wire"], json!(true), "a bool stays a bool");
    assert_eq!(rows["none"]["wire"], Value::Null);
}

#[test]
fn bytes_like_values_are_base64_and_keep_their_kind() {
    let (rows, checks) = rows();
    assert_eq!(rows["bytes"]["wire"], json!({"$t": "bytes", "b64": "AP9hYmM="}));
    assert_eq!(rows["bytearray"]["wire"]["b64"], json!("eHl6"));
    assert_eq!(rows["bytearray"]["wire"]["class"], json!("bytearray"), "the other type is named in `class`");
    assert_eq!(rows["memoryview"]["wire"]["class"], json!("memoryview"));
    assert!(rows["bytes"]["wire"].get("class").is_none(), "plain bytes carry no class");
    assert!(rows["bytearray"]["wire"].get("kind").is_none(), "`kind` is the old name");
    assert_eq!(checks["bytes"]["type"], json!("bytes"));
    assert_eq!(checks["bytearray"]["type"], json!("bytearray"));
    assert_eq!(checks["bytearray"]["equal"], json!(true));
    assert_eq!(checks["memoryview"]["type"], json!("memoryview"));
}

#[test]
fn tuples_sets_and_maps_use_their_tags() {
    let (rows, checks) = rows();
    assert_eq!(rows["tuple"]["wire"], json!({"$t": "tuple", "v": [1, "a", {"$t": "tuple", "v": [2, 3]}]}));
    assert_eq!(rows["set"]["wire"], json!({"$t": "set", "v": [1, 2, 3]}), "sets are sorted when the elements allow");
    assert_eq!(rows["frozenset"]["wire"], json!({"$t": "set", "v": ["a", "b"], "frozen": true}));
    assert_eq!(rows["mixed_set"]["wire"]["$t"], json!("set"));
    assert_eq!(rows["mixed_set"]["wire"]["v"].as_array().unwrap().len(), 3);
    assert_eq!(
        rows["map"]["wire"],
        json!({"$t": "map", "v": [[1, "a"], [{"$t": "tuple", "v": [1, 2]}, "b"], [null, "c"]]})
    );
    assert_eq!(rows["mixed_keys"]["wire"]["$t"], json!("map"), "one non-string key makes the dict a map");
    assert_eq!(rows["dict"]["wire"], json!({"a": 1, "b": [1, 2]}), "keys in sorted order: a plain JSON object");
    assert_eq!(
        rows["dict_unsorted"]["wire"],
        json!({"$t": "dict", "v": [["b", 1], ["a", [1, 2]]]}),
        "keys in any other order: the pairs, in order"
    );
    assert_eq!(wire::type_name(&rows["dict_unsorted"]["wire"]), "dict");
    assert_eq!(checks["dict_unsorted"]["order"], json!(["b", "a"]), "and the order comes back");
    for name in ["tuple", "set", "frozenset", "dict", "dict_unsorted", "map", "list"] {
        assert_eq!(checks[name]["equal"], json!(true), "{name} comes back equal");
    }
    assert_eq!(checks["frozenset"]["type"], json!("frozenset"));
    assert_eq!(checks["tuple"]["type"], json!("tuple"));
}

#[test]
fn the_tag_key_in_user_data_is_escaped() {
    let (rows, checks) = rows();
    assert_eq!(rows["dollar_t"]["wire"], json!({"$$$t": 2, "$$t": "not a tag", "x": 1}), "one more `$` in front of t");
    assert_eq!(wire::tag(&rows["dollar_t"]["wire"]), None, "an escaped dict is plain data, not a tagged value");
    assert_eq!(checks["dollar_t"]["equal"], json!(true));
    assert_eq!(checks["dollar_t"]["order"], json!(["$$t", "$t", "x"]), "and it is taken off again");
    // in the pairs of a `dict` the keys are values, not object keys: they are written as they are
    assert_eq!(
        rows["dollar_t_unsorted"]["wire"],
        json!({"$t": "dict", "v": [["$t", "not a tag"], ["$$t", 2], ["x", 1]]})
    );
    assert_eq!(checks["dollar_t_unsorted"]["order"], json!(["$t", "$$t", "x"]));
}

#[test]
fn dates_times_and_decimals_are_text() {
    let (rows, checks) = rows();
    assert_eq!(rows["date"]["wire"], json!({"$t": "date", "v": "2024-02-29"}));
    assert_eq!(rows["datetime"]["wire"], json!({"$t": "datetime", "v": "2024-02-29T12:30:45.123456"}));
    assert_eq!(rows["datetime_tz"]["wire"], json!({"$t": "datetime", "v": "2024-02-29T12:30:00+02:00"}));
    assert_eq!(rows["time"]["wire"], json!({"$t": "time", "v": "23:59:01.000005"}));
    assert_eq!(
        rows["timedelta"]["wire"],
        json!({"$t": "timedelta", "v": "-172796.999996"}),
        "seconds, exact to the microsecond"
    );
    assert_eq!(rows["decimal"]["wire"], json!({"$t": "decimal", "v": "-12.3400"}));
    for name in ["date", "datetime", "datetime_tz", "time", "timedelta", "decimal"] {
        assert_eq!(checks[name]["equal"], json!(true), "{name}");
    }
}

#[test]
fn instances_are_objects_with_module_dot_qualname_and_fields() {
    let (rows, checks) = rows();
    assert_eq!(
        rows["dataclass"]["wire"],
        json!({"$t": "object", "class": "shapes.Point", "fields": {"x": 1, "y": 2.5, "tags": ["t"]}})
    );
    assert_eq!(rows["plain"]["wire"], json!({"$t": "object", "class": "shapes.Plain", "fields": {"a": 1, "b": [2]}}));
    assert_eq!(
        rows["slotted"]["wire"],
        json!({"$t": "object", "class": "shapes.Slotted", "fields": {"p": 3, "q": "q"}})
    );
    assert_eq!(
        rows["namedtuple"]["wire"],
        json!({"$t": "object", "class": "shapes.Pair", "fields": {"left": 7, "right": "r"}})
    );
    assert_eq!(
        rows["enum"]["wire"],
        json!({"$t": "object", "class": "shapes.Color", "fields": {"name": "GREEN", "value": "g"}})
    );
    assert_eq!(rows["intenum"]["wire"]["fields"]["name"], json!("LOW"));
    for name in ["dataclass", "frozen", "plain", "slotted", "namedtuple", "enum", "intenum", "nested_object"] {
        assert_eq!(checks[name]["equal"], json!(true), "{name} is rebuilt equal");
    }
    assert_eq!(checks["dataclass"]["type"], json!("Point"));
    assert_eq!(checks["frozen"]["type"], json!("Frozen"), "a frozen dataclass is rebuilt through __new__");
    assert_eq!(checks["namedtuple"]["type"], json!("Pair"));
    assert_eq!(wire::type_name(&rows["dataclass"]["wire"]), "Point");
    assert_eq!(
        wire::preview(&rows["dataclass"]["wire"], 80),
        "Point(tags=[\"t\"], x=1, y=2.5)",
        "serde_json keeps keys sorted"
    );
}

#[test]
fn a_value_used_twice_is_shared_at_its_first_appearance_and_a_ref_after() {
    let (rows, checks) = rows();
    let shared = &rows["shared"]["wire"];
    assert_eq!(
        shared,
        &json!([{"$t": "shared", "id": 1, "v": [1, 2]}, {"$t": "ref", "id": 1}]),
        "the first appearance carries the id, the later one points at it"
    );
    assert_eq!(checks["shared"]["equal"], json!(true), "and it comes back as one list");
    assert_eq!(rows["cycle"]["wire"], json!({"$t": "shared", "id": 1, "v": [{"$t": "ref", "id": 1}]}));
    assert_eq!(wire::tag(&rows["cycle"]["wire"]["v"][0]), Some("ref"));
    assert_eq!(checks["cycle"]["cyclic"], json!(true));
    assert_eq!(checks["object_cycle"]["cyclic"], json!(true), "a cycle through an object's field is rebuilt");
    assert_eq!(checks["object_cycle"]["type"], json!("Plain"));
}

#[test]
fn things_that_are_not_data_are_opaque_and_cannot_be_rebuilt() {
    let (rows, _) = rows();
    for (name, class) in [
        ("lock", "lock"),
        ("generator", "generator"),
        ("function", "builtin_function_or_method"),
        ("type", "type"),
        ("module", "module"),
    ] {
        let wire_value = &rows[name]["wire"];
        assert_eq!(wire::tag(wire_value), Some("opaque"), "{name}: {wire_value}");
        assert!(wire::contains_opaque(wire_value));
        assert!(wire_value["class"].as_str().unwrap().contains(class), "{name}: {wire_value}");
        assert!(wire_value["repr"].is_string());
        let error = rows[name]["error"].as_str().unwrap_or_default();
        assert!(error.contains("WireError") && error.contains("not data"), "{name}: decoding says why: {error}");
    }
    assert_eq!(wire::tag(&rows["lambda"]["wire"]), Some("opaque"));
}

#[test]
fn text_with_non_ascii_letters_survives() {
    let (rows, checks) = rows();
    assert_eq!(rows["text"]["wire"], json!("caf\u{e9} \u{65e5}\u{672c} \u{1f44d}"));
    assert_eq!(rows["empty"]["wire"], json!(""));
    assert_eq!(checks["text"]["equal"], json!(true));
}

const LIMITS: &str = r#"
import sys, json, time
sys.path.insert(0, sys.argv[1])
import fast_wire as w

deep = []
cur = deep
for _ in range(5000):
    nxt = []
    cur.append(nxt)
    cur = nxt
t = time.perf_counter()
enc = w.encode(deep)
took_deep = time.perf_counter() - t

wide = list(range(100000))
small = w.Encoder(max_nodes=1000)
(wide_enc,) = small.encode_many([wide])

text = "x" * 10_000
big_text = w.Encoder(max_bytes=100)
(text_enc,) = big_text.encode_many([["ok", text]])

deep_wire = 0
for _ in range(500):
    deep_wire = [deep_wire]
try:
    w.decode(deep_wire)
    decode_error = None
except w.WireError as e:
    decode_error = str(e)

try:
    w.decode({"$t": "object", "class": "no_such_module.Thing", "fields": {}})
    missing = None
except w.WireError as e:
    missing = str(e)

try:
    w.decode({"$t": "bogus"})
    unknown = None
except w.WireError as e:
    unknown = str(e)

print(json.dumps({
    "deep_found_opaque": w.has_opaque(enc), "took_deep": took_deep,
    "wide_len": len(wide_enc), "wide_opaque": w.has_opaque(wide_enc), "wide_head": wide_enc[:3],
    "text_opaque": w.has_opaque(text_enc), "text_first": text_enc[0],
    "decode_error": decode_error, "missing": missing, "unknown": unknown,
}))
"#;

#[test]
fn oversized_values_become_opaque_instead_of_hanging() {
    let project = Project::new(&[]);
    let (stdout, stderr, ok) = run(&python(), &project, LIMITS, &[]);
    assert!(ok, "{stderr}");
    let v: Value = serde_json::from_str(stdout.lines().last().unwrap()).unwrap();
    assert_eq!(v["deep_found_opaque"], json!(true), "5000 levels deep is cut off");
    assert!(v["took_deep"].as_f64().unwrap() < 2.0, "and quickly: {}", v["took_deep"]);
    assert_eq!(v["wide_opaque"], json!(true), "a value with more nodes than the limit is cut off");
    assert_eq!(v["wide_head"], json!([0, 1, 2]), "what fits is still written");
    assert_eq!(v["text_opaque"], json!(true));
    assert_eq!(v["text_first"], json!("ok"));
    assert!(v["decode_error"].as_str().unwrap().contains("nested too deeply"), "{}", v["decode_error"]);
    let missing = v["missing"].as_str().unwrap();
    assert!(missing.contains("no_such_module.Thing"), "the error names the class: {missing}");
    assert!(v["unknown"].as_str().unwrap().contains("bogus"));
}

const THIRD_PARTY: &str = r#"
import sys, json, pathlib, uuid, fractions, collections
sys.path.insert(0, sys.argv[1])
sys.path.insert(0, ".")
import numpy as np
import pydantic
import fast_wire as w
import models

values = {
    "matrix": np.arange(6, dtype="<f4").reshape(2, 3),
    "empty": np.zeros((0, 3), dtype="int64"),
    "bools": np.array([True, False]),
    "scalar": np.float64(2.5),
    "int_scalar": np.int32(7),
    "strided": np.arange(10)[::2],
    "object_array": np.array([1, "a"], dtype=object),
    "model": models.Order(id=3, items=["a", "b"], note=None),
    "path": pathlib.PurePosixPath("a b/\u00f1.txt"),
    "uuid": uuid.UUID(int=5),
    "fraction": fractions.Fraction(1, 3),
    "complex": complex(1, -2),
    "range": range(1, 10, 2),
    "deque": collections.deque([1, 2], maxlen=5),
}
out = {}
for name, v in values.items():
    enc = w.encode(v)
    entry = {"wire": enc}
    try:
        back = w.decode(json.loads(w.dumps(enc)))
        entry["type"] = type(back).__name__
        entry["same"] = w.dumps(w.encode(back)) == w.dumps(enc)
    except Exception as e:
        entry["error"] = "%s: %s" % (type(e).__name__, e)
    out[name] = entry
back = w.decode(json.loads(w.dumps(w.encode(values["matrix"]))))
out["matrix"]["values"] = back.tolist()
back = w.decode(json.loads(w.dumps(w.encode(values["strided"]))))
out["strided"]["values"] = back.tolist()
back = w.decode(json.loads(w.dumps(w.encode(values["model"]))))
out["model"]["fields"] = [back.id, back.items, back.note, isinstance(back, pydantic.BaseModel), sorted(back.model_fields_set)]
print(json.dumps(out))
"#;

#[test]
fn numpy_arrays_and_pydantic_models_and_a_few_standard_classes() {
    let Some(venv) = tools_venv() else {
        eprintln!("skipping: no virtual environment with numpy and pydantic (uv or the network is missing)");
        return;
    };
    let models = "from typing import List, Optional\nimport pydantic\n\nclass Order(pydantic.BaseModel):\n    id: int\n    items: List[str] = []\n    note: Optional[str] = None\n";
    let project = Project::new(&[("models.py", models)]);
    let (stdout, stderr, ok) = run(venv_python(&venv).to_str().unwrap(), &project, THIRD_PARTY, &[]);
    assert!(ok, "{stderr}");
    let v: Value = serde_json::from_str(stdout.lines().last().unwrap()).unwrap();
    assert_eq!(v["matrix"]["wire"]["$t"], json!("ndarray"));
    assert_eq!(v["matrix"]["wire"]["dtype"], json!("<f4"));
    assert_eq!(v["matrix"]["wire"]["shape"], json!([2, 3]));
    assert_eq!(v["matrix"]["wire"]["b64"], json!("AAAAAAAAgD8AAABAAABAQAAAgEAAAKBA"));
    assert_eq!(v["matrix"]["values"], json!([[0.0, 1.0, 2.0], [3.0, 4.0, 5.0]]));
    assert_eq!(v["empty"]["wire"]["shape"], json!([0, 3]));
    assert_eq!(v["empty"]["same"], json!(true));
    assert_eq!(v["bools"]["wire"]["dtype"], json!("|b1"));
    assert_eq!(v["strided"]["values"], json!([0, 2, 4, 6, 8]), "a non-contiguous array is written as its values");
    assert_eq!(v["scalar"]["wire"]["scalar"], json!(true));
    assert_eq!(v["scalar"]["type"], json!("float64"));
    assert_eq!(v["int_scalar"]["type"], json!("int32"));
    assert_eq!(wire::tag(&v["object_array"]["wire"]), Some("opaque"), "an array of Python objects is not data");
    assert_eq!(
        v["model"]["wire"],
        json!({"$t": "object", "class": "models.Order", "fields": {"id": 3, "items": ["a", "b"], "note": null}})
    );
    assert_eq!(v["model"]["fields"], json!([3, ["a", "b"], null, true, ["id", "items", "note"]]));
    assert_eq!(v["path"]["wire"]["fields"], json!({"path": "a b/\u{f1}.txt"}));
    assert_eq!(v["path"]["type"], json!("PurePosixPath"));
    assert_eq!(v["uuid"]["same"], json!(true));
    assert_eq!(v["fraction"]["wire"]["fields"], json!({"numerator": 1, "denominator": 3}));
    assert_eq!(v["complex"]["type"], json!("complex"));
    assert_eq!(v["range"]["type"], json!("range"));
    assert_eq!(v["deque"]["type"], json!("deque"));
}

#[test]
fn a_class_that_cannot_be_imported_gives_a_clear_error_on_decode() {
    let project = Project::new(&[("shapes.py", SHAPES)]);
    let script = r#"
import sys, json
sys.path.insert(0, sys.argv[1])
import fast_wire as w
try:
    w.decode({"$t": "object", "class": "shapes.Nothing", "fields": {}})
except w.WireError as e:
    print(json.dumps(str(e)))
def local():
    class Inside:
        pass
    return Inside()
print(json.dumps(w.encode(local())))
"#;
    let (stdout, stderr, ok) = run(&python(), &project, script, &[]);
    assert!(ok, "{stderr}");
    let mut lines = stdout.lines();
    let message: String = serde_json::from_str(lines.next().unwrap()).unwrap();
    assert!(message.contains("shapes.Nothing"), "{message}");
    let local: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    assert_eq!(
        wire::tag(&local),
        Some("opaque"),
        "a class defined inside a function can never be found again: {local}"
    );
}

// ------------------------------------------------------------------------------- fidelity of equal values

const SUBCLASSES: &str = r#"
import collections

class Names(list):
    pass

class Label(str):
    pass

class Count(int):
    pass

class Ratio(float):
    pass

class Registry(dict):
    owner = "x"

class Pair2(tuple):
    pass

class Bag(set):
    pass

class Frozen2(frozenset):
    pass

class Tagged(dict):
    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.note = "kept"
"#;

const FIDELITY: &str = r#"
import sys, json, random, collections, itertools
rt = sys.argv[1]
sys.path.insert(0, rt)
sys.path.insert(0, ".")
import fast_wire as w
import shapes2 as s

def wire(v):
    return w.dumps(w.encode(v))

def back(v):
    return w.decode(json.loads(wire(v)))

out = {}

# -- sets: the same elements give the same wire form, whatever order they were added in
rng = random.Random(7)
elements = [frozenset(rng.sample(range(100), 3)) for _ in range(40)]
a = set(elements)
b = set()
for e in reversed(elements):
    b.add(e)
out["frozenset_of_frozensets_same"] = wire(a) == wire(b)
nans = [float("nan"), 1.0, float("inf"), -0.0, 2.5]
out["nan_sets_same"] = wire(set(nans)) == wire(set(reversed(nans)))
mixed = ["b", 1, None, (1, 2), "a", 2.5]
out["mixed_sets_same"] = wire(set(mixed)) == wire(set(reversed(mixed)))
out["int_set_is_sorted"] = json.loads(wire({5, 3, 4}))["v"]

# -- subclasses of builtins come back as themselves
dd = collections.defaultdict(list)
dd["a"].append(1)
r = back(dd)
r["b"].append(2)
out["defaultdict"] = [type(r).__name__, dict(r), r.default_factory is list]
od = collections.OrderedDict([("z", 1), ("a", 2), (3, 4)])
r = back(od)
out["ordereddict"] = [type(r).__name__, list(r.items())]
cn = collections.Counter("abracadabra")
r = back(cn)
out["counter"] = [type(r).__name__, dict(r), r.most_common(1)]
out["list_sub"] = [type(back(s.Names([1, 2]))).__name__, list(back(s.Names([1, 2])))]
out["str_sub"] = [type(back(s.Label("hi"))).__name__, str(back(s.Label("hi")))]
out["int_sub"] = [type(back(s.Count(5))).__name__, int(back(s.Count(5)))]
out["float_sub"] = [type(back(s.Ratio(2.5))).__name__, float(back(s.Ratio(2.5)))]
out["dict_sub"] = [type(back(s.Registry(a=1))).__name__, dict(back(s.Registry(a=1)))]
out["tuple_sub"] = [type(back(s.Pair2((1, 2)))).__name__, tuple(back(s.Pair2((1, 2))))]
out["set_sub"] = [type(back(s.Bag({1, 2}))).__name__, sorted(back(s.Bag({1, 2})))]
out["frozenset_sub"] = [type(back(s.Frozen2({1, 2}))).__name__, sorted(back(s.Frozen2({1, 2})))]
t = back(s.Tagged(k=1))
out["dict_sub_with_attribute"] = [type(t).__name__, dict(t), t.note]
out["subclass_wire"] = json.loads(wire(s.Names([1])))
out["plain_list_is_still_plain"] = json.loads(wire([1]))
out["lambda_factory_is_opaque"] = json.loads(wire(collections.defaultdict(lambda: 0)))["fields"]["factory"] is None and bool(w.encode_many([collections.defaultdict(lambda: 0)])[1])

# -- a value used twice: `shared` at its first appearance, `ref` after, ids in the order of first appearance
x1, z1 = [1], [2]
out["shared_ids"] = json.loads(wire([x1, z1, z1, x1]))
y = [1]
out["aliased_differs_from_copied"] = wire([y, y, {"k": y}]) != wire([[1], [1], {"k": [1]}])
out["two_equal_lists_are_not_shared"] = '"shared"' not in wire([[1], [1]])
out["numbers_and_strings_are_never_shared"] = '"shared"' not in wire([300, 300, "ab" * 5, "ab" * 5, 1.5, 1.5, (1, 2), (1, 2)])
q = [0]
out["shared_in_a_dict"] = json.loads(wire({"a": q, "b": q}))
out["shared_in_an_unsorted_dict"] = json.loads(wire({"b": q, "a": q}))
c = []
c.append(c)
out["cycle_has_one_id"] = wire(c)
back_shared = back([y, y])
out["shared_back_is_one_object"] = back_shared[0] is back_shared[1]

# -- dicts: sorted keys are a plain object, every other order is a `dict` tag
out["dict_sorted"] = json.loads(wire({"a": 1, "b": 2}))
out["dict_empty"] = json.loads(wire({}))
out["dict_one_key"] = json.loads(wire({"k": 1}))
out["dict_digit_keys_sorted"] = json.loads(wire({"10": 1, "9": 2}))
out["dict_digit_keys_unsorted"] = json.loads(wire({"9": 1, "10": 2}))
out["dict_inside_unsorted"] = json.loads(wire({"z": {"a": 1, "b": 2}, "a": {"y": 1, "x": 2}}))
out["dict_unsorted_round_trip"] = list(back({"z": 1, "a": 2, "m": 3}))
r = back(collections.OrderedDict([("b", 1), ("a", 2)]))
out["ordered_dict_unsorted"] = [type(r).__name__, list(r)]

# -- the small rows
out["int_edges"] = [json.loads(wire(n)) for n in (2**53, -(2**53), 2**53 + 1, -(2**53) - 1)]
out["frozenset_wire"] = json.loads(wire(frozenset([2, 1])))
out["set_wire"] = json.loads(wire({2, 1}))
out["frozenset_back"] = type(back(frozenset([1]))).__name__
import datetime
deltas = [datetime.timedelta(microseconds=1), datetime.timedelta(microseconds=-1), datetime.timedelta(days=1),
          datetime.timedelta(days=-1, microseconds=1), datetime.timedelta(0)]
out["timedeltas"] = [json.loads(wire(d)) for d in deltas]
out["timedelta_back"] = all(back(d) == d for d in deltas)
out["bytearray_class"] = json.loads(wire(bytearray(b"a")))["class"]

# -- huge integers
big = 10 ** 5000
out["big_int_round_trip"] = back(big) == big
out["big_int_limit_restored"] = (sys.get_int_max_str_digits() == 4300) if hasattr(sys, "get_int_max_str_digits") else True
out["big_in_list"] = back([big, -big]) == [big, -big]
print(json.dumps(out))
"#;

fn fidelity() -> Value {
    let project = Project::new(&[("shapes2.py", SUBCLASSES)]);
    let (stdout, stderr, ok) = run(&python(), &project, FIDELITY, &[]);
    assert!(ok, "script failed: {stderr}");
    serde_json::from_str(stdout.lines().last().unwrap()).unwrap()
}

#[test]
fn equal_sets_have_one_wire_form_whatever_order_they_were_built_in() {
    let out = fidelity();
    assert_eq!(out["frozenset_of_frozensets_same"], json!(true), "sets of frozensets have only a partial order");
    assert_eq!(out["nan_sets_same"], json!(true));
    assert_eq!(out["mixed_sets_same"], json!(true));
    assert_eq!(out["int_set_is_sorted"], json!([3, 4, 5]), "plain elements are still sorted");
}

#[test]
fn subclasses_of_builtins_come_back_as_their_own_class() {
    let out = fidelity();
    assert_eq!(
        out["defaultdict"],
        json!(["defaultdict", {"a": [1], "b": [2]}, true]),
        "d[k].append works after replay"
    );
    assert_eq!(out["ordereddict"], json!(["OrderedDict", [["z", 1], ["a", 2], [3, 4]]]));
    assert_eq!(out["counter"][0], json!("Counter"));
    assert_eq!(out["counter"][2], json!([["a", 5]]));
    assert_eq!(out["list_sub"], json!(["Names", [1, 2]]));
    assert_eq!(out["str_sub"], json!(["Label", "hi"]));
    assert_eq!(out["int_sub"], json!(["Count", 5]));
    assert_eq!(out["float_sub"], json!(["Ratio", 2.5]));
    assert_eq!(out["dict_sub"], json!(["Registry", {"a": 1}]));
    assert_eq!(out["tuple_sub"], json!(["Pair2", [1, 2]]));
    assert_eq!(out["set_sub"], json!(["Bag", [1, 2]]));
    assert_eq!(out["frozenset_sub"], json!(["Frozen2", [1, 2]]));
    assert_eq!(out["dict_sub_with_attribute"], json!(["Tagged", {"k": 1}, "kept"]));
    let wire_form = &out["subclass_wire"];
    assert_eq!(wire::tag(wire_form), Some("object"));
    assert_eq!(wire_form["class"], json!("shapes2.Names"));
    assert_eq!(wire_form["fields"]["items"], json!([1]));
    assert_eq!(out["plain_list_is_still_plain"], json!([1]));
    assert_eq!(
        out["lambda_factory_is_opaque"],
        json!(true),
        "a factory that cannot be imported again makes the value opaque"
    );
}

#[test]
fn ids_count_from_one_in_the_order_of_first_appearance() {
    let out = fidelity();
    assert_eq!(
        out["shared_ids"],
        json!([
            {"$t": "shared", "id": 1, "v": [1]},
            {"$t": "shared", "id": 2, "v": [2]},
            {"$t": "ref", "id": 2},
            {"$t": "ref", "id": 1}
        ]),
        "x is met first, then z: ids follow the document, not the order of the later references"
    );
    assert_eq!(
        out["shared_in_a_dict"],
        json!({"a": {"$t": "shared", "id": 1, "v": [0]}, "b": {"$t": "ref", "id": 1}}),
        "the first appearance is the one met first when the document is read from the top"
    );
    assert_eq!(
        out["shared_in_an_unsorted_dict"],
        json!({"$t": "dict", "v": [["b", {"$t": "shared", "id": 1, "v": [0]}], ["a", {"$t": "ref", "id": 1}]]}),
        "in a `dict` the pairs are read in their order: b comes first"
    );
    assert_eq!(out["aliased_differs_from_copied"], json!(true), "sharing is part of a value: [y, y] is not [[1], [1]]");
    assert_eq!(out["two_equal_lists_are_not_shared"], json!(true), "equal is not the same object");
    assert_eq!(out["numbers_and_strings_are_never_shared"], json!(true));
    assert_eq!(out["cycle_has_one_id"], json!(r#"{"$t":"shared","id":1,"v":[{"$t":"ref","id":1}]}"#));
    assert_eq!(out["shared_back_is_one_object"], json!(true), "decoding gives back one object for the id");
}

#[test]
fn dicts_in_sorted_order_are_plain_and_every_other_order_is_a_dict_tag() {
    let out = fidelity();
    assert_eq!(out["dict_sorted"], json!({"a": 1, "b": 2}));
    assert_eq!(out["dict_empty"], json!({}), "an empty dict is plain");
    assert_eq!(out["dict_one_key"], json!({"k": 1}));
    assert_eq!(
        out["dict_digit_keys_sorted"],
        json!({"10": 1, "9": 2}),
        "order is by code point, as text: \"10\" comes before \"9\""
    );
    assert_eq!(out["dict_digit_keys_unsorted"]["$t"], json!("dict"));
    assert_eq!(
        out["dict_inside_unsorted"],
        json!({"$t": "dict", "v": [["z", {"a": 1, "b": 2}], ["a", {"$t": "dict", "v": [["y", 1], ["x", 2]]}]]})
    );
    assert_eq!(out["dict_unsorted_round_trip"], json!(["z", "a", "m"]), "iteration order survives the trip");
    assert_eq!(out["ordered_dict_unsorted"], json!(["OrderedDict", ["b", "a"]]));
}

#[test]
fn the_small_rows_are_exact() {
    let out = fidelity();
    assert_eq!(
        out["int_edges"],
        json!([9_007_199_254_740_992_i64, -9_007_199_254_740_992_i64, {"$t": "int", "v": "9007199254740993"}, {"$t": "int", "v": "-9007199254740993"}])
    );
    assert_eq!(out["frozenset_wire"], json!({"$t": "set", "v": [1, 2], "frozen": true}));
    assert_eq!(out["set_wire"], json!({"$t": "set", "v": [1, 2]}), "a set that is not frozen has no `frozen` field");
    assert_eq!(out["frozenset_back"], json!("frozenset"));
    assert_eq!(
        out["timedeltas"],
        json!([
            {"$t": "timedelta", "v": "0.000001"},
            {"$t": "timedelta", "v": "-0.000001"},
            {"$t": "timedelta", "v": "86400.000000"},
            {"$t": "timedelta", "v": "-86399.999999"},
            {"$t": "timedelta", "v": "0.000000"}
        ]),
        "seconds with exactly six decimals: no float rounding"
    );
    assert_eq!(out["timedelta_back"], json!(true), "and every one of them comes back equal");
    assert_eq!(out["bytearray_class"], json!("bytearray"));
}

#[test]
fn integers_with_thousands_of_digits_round_trip() {
    let out = fidelity();
    assert_eq!(out["big_int_round_trip"], json!(true));
    assert_eq!(out["big_in_list"], json!(true));
    assert_eq!(out["big_int_limit_restored"], json!(true), "the program's own limit is put back");
}
