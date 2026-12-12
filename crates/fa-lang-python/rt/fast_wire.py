"""fast-anything wire format for Python values (the table in fa_core::wire).

JSON plus {"$t": ...} tags for what JSON cannot say. Standard library only (numpy is used when the
program already imported it). Used by the probe (to record calls) and by the harness (to replay them).

Beyond the table, a few small conventions that a reader may meet:
  * a list, dict, set, bytearray, array or object that appears more than once in one case (a cycle, or the
    same object used twice) is written in full where it FIRST appears, as {"$t": "shared", "id": N, "v":
    <value>}, and every later appearance is {"$t": "ref", "id": N}. Ids count from 1 in the order of first
    appearance in the document. What cannot change in place (numbers, text, bytes, tuples, frozen sets,
    dates, Decimal, enums, paths) is never shared: it is written by value each time;
  * a dict with string keys that are not in sorted order is {"$t": "dict", "v": [[key, value], ...]};
  * "bytes" may carry "class": "bytearray" or "memoryview", "set" may carry "frozen": true, "ndarray" may
    carry "scalar": true (a NumPy scalar);
  * a few standard classes (Path, UUID, Fraction, complex, range, deque) are written as "object" with
    simple fields, so they can be replayed;
  * a subclass of int, float, str, bytes, list, tuple, set, frozenset or dict (defaultdict, OrderedDict,
    Counter, your own) is an "object" whose class is the subclass and whose "value" (scalars) or "items"
    (containers) is the plain data, so decoding gives the same class back.
"""

import collections
import enum
import importlib
import json
import math
import sys

# base64, datetime and decimal are imported when first needed: starting the probe in every Python process
# of a workload should cost as little as it can. A date or a Decimal can only exist if the program (or its
# libraries) imported the module, so the encoder looks in sys.modules instead of importing.
base64 = None


def _b64():
    global base64
    if base64 is None:
        import base64 as module

        base64 = module
    return base64


def _datetime():
    import datetime

    return datetime


def _decimal():
    import decimal

    return decimal


TAG = "$t"
MAX_SAFE = 2 ** 53
DEFAULT_MAX_DEPTH = 48
DEFAULT_MAX_NODES = 2_000_000
DEFAULT_MAX_BYTES = 64 * 1024 * 1024

# Set by the probe / harness: the importable module name of the entry script, so a class defined in
# the program's own __main__ can be found again (see set_main_alias).
MAIN_ALIAS = None


class WireError(Exception):
    """A value that cannot be turned into (or back from) the wire format."""


def set_main_alias(name):
    """Tell the wire which importable module name stands for ``__main__`` (a name, or a function that
    finds it when it is first needed: the entry script is not loaded yet when the probe starts)."""
    global MAIN_ALIAS
    MAIN_ALIAS = name


def _alias():
    global MAIN_ALIAS
    alias = MAIN_ALIAS
    if callable(alias):
        try:
            alias = alias()
        except Exception:
            alias = None
        if alias:
            MAIN_ALIAS = alias
    return alias or None


# Classes from these top-level modules are never data (handles, connections, frameworks).
_OPAQUE_ROOTS = frozenset(
    "pandas polars torch tensorflow jax scipy PIL sqlalchemy requests urllib3 httpx aiohttp psycopg2 psycopg "
    "pymysql MySQLdb redis boto3 botocore grpc flask werkzeug fastapi starlette django asyncio socket _socket "
    "ssl threading _thread sqlite3 _sqlite3 multiprocessing subprocess logging re _sre io _io types typing "
    "weakref ctypes tempfile contextlib inspect builtins http email urllib concurrent queue select selectors "
    "ast code codeop dis zipfile tarfile json xml csv random os sys".split()
)
# Standard classes that are fine as plain objects.
_ALLOWED_OBJECTS = frozenset(
    ["types.SimpleNamespace", "argparse.Namespace", "collections.deque", "uuid.UUID", "fractions.Fraction"]
)
# Standard dict subclasses that are written as objects and rebuilt on decode.
_ALLOWED_SUBCLASSES = frozenset(["collections.OrderedDict", "collections.defaultdict", "collections.Counter"])
_PATH_CLASSES = ("pathlib.PurePath",)
_MAX_REPR = 160


def _class_name(cls):
    mod = cls.__module__
    if mod == "__main__":
        mod = _alias() or mod
    return mod + "." + cls.__qualname__


def _importable(cls):
    """Whether ``module.qualname`` finds this very class again."""
    if "<locals>" in cls.__qualname__:
        return False
    mod = cls.__module__
    if mod == "__main__":
        return bool(_alias())
    obj = sys.modules.get(mod)
    for part in cls.__qualname__.split("."):
        if obj is None:
            return False
        obj = getattr(obj, part, None)
    return obj is cls


def _safe_repr(v):
    try:
        import reprlib

        text = reprlib.repr(v)
    except BaseException:
        try:
            text = "<" + type(v).__name__ + ">"
        except BaseException:
            text = "<?>"
    return text if len(text) <= _MAX_REPR else text[: _MAX_REPR - 1] + "…"


def _needs_escape(k):
    """Keys written as "$t", "$$t", ... are user data that looks like the tag: they get one more "$"."""
    return len(k) >= 2 and k[0] == "$" and k[-1] == "t" and k.count("$") == len(k) - 1


def _is_escaped(k):
    return len(k) >= 3 and k[0] == "$" and k[1] == "$" and k[-1] == "t" and k.count("$") == len(k) - 1


def _stdlib_root(root):
    names = getattr(sys, "stdlib_module_names", None)
    return root in names if names is not None else root in _OPAQUE_ROOTS


def _int_text(v):
    """str(v) for an int of any size (Python 3.11+ refuses more than 4300 digits unless the limit is lifted)."""
    try:
        return str(v)
    except ValueError:
        return _with_unlimited_digits(str, v)


def _int_from_text(text):
    try:
        return int(text)
    except ValueError:
        return _with_unlimited_digits(int, text)


def _with_unlimited_digits(fn, arg):
    getter = getattr(sys, "get_int_max_str_digits", None)
    setter = getattr(sys, "set_int_max_str_digits", None)
    if getter is None or setter is None:
        raise ValueError("the integer is too large to be written as text on this Python")
    old = getter()
    setter(0)
    try:
        return fn(arg)
    finally:
        setter(old)


def _json_key(node):
    return json.dumps(node, sort_keys=True, ensure_ascii=True, separators=(",", ":"))


class Encoder:
    """Turns Python values into wire values. One encoder is one "case": sharing and cycles are tracked
    across everything it encodes, so a list passed twice becomes one value and a ref.

    ``canonical`` is for digests: a dict with string keys is always a plain object (its keys get sorted
    when the text is written), because the order of named parameters is not a difference."""

    def __init__(
        self, max_depth=DEFAULT_MAX_DEPTH, max_nodes=DEFAULT_MAX_NODES, max_bytes=DEFAULT_MAX_BYTES, canonical=False
    ):
        self.max_depth = max_depth
        self.max_nodes = max_nodes
        self.max_bytes = max_bytes
        self.canonical = canonical
        self.nodes = 0
        self.bytes = 0
        self.opaque = []  # class names that could not be written as data
        # id(value) -> (value, its node), for every list, dict, set, bytearray, array and object met so far.
        # The value is kept so its id cannot be given to another object while this encoder lives.
        self._seen = {}
        # id(node) -> node, for the nodes that were met a second time (they become shared / ref)
        self._marked = {}

    # -- public --------------------------------------------------------------------------------

    def encode_many(self, values):
        """Encode several values as one case and return the list of wire values (aliased values carry ids)."""
        out = [self.enc(v, 0) for v in values]
        if self._marked:
            out = self._number(out)
        return out

    # -- helpers -------------------------------------------------------------------------------

    def _opaque(self, v, why=None):
        t = type(v)
        name = t.__module__ + "." + t.__qualname__ if t.__module__ != "builtins" else t.__qualname__
        self.opaque.append(name)
        node = {TAG: "opaque", "class": name, "repr": _safe_repr(v) if why is None else why}
        return node

    def _again(self, v):
        """The marker that stands for ``v`` when it was met before, else None."""
        hit = self._seen.get(id(v))
        if hit is None:
            return None
        node = hit[1]
        self._marked[id(node)] = node
        return {TAG: "ref", "id": id(node)}

    def _remember(self, v, node):
        self._seen[id(v)] = (v, node)
        return node

    def _number(self, roots):
        """Give the aliased values their ids. The value is written in full (as ``shared``) where it is first
        met in the finished document, and every later place becomes a ``ref``; ids count from 1 in that
        order. Walking the document (not the order the encoder met the values in) keeps the ids right
        when a set was sorted after its elements were written."""
        marked = self._marked
        ids = {}

        def visit(n):
            if isinstance(n, dict):
                key = n["id"] if n.get(TAG) == "ref" else id(n)
            elif isinstance(n, list):
                key = id(n)
            else:
                return n
            node = marked.get(key)
            if node is None:
                body(n)
                return n
            rid = ids.get(key)
            if rid is not None:
                return {TAG: "ref", "id": rid}
            rid = ids[key] = len(ids) + 1
            body(node)
            return {TAG: "shared", "id": rid, "v": node}

        def body(n):
            if isinstance(n, list):
                for i, c in enumerate(n):
                    if isinstance(c, (list, dict)):
                        n[i] = visit(c)
            else:
                for k in sorted(n):
                    c = n[k]
                    if isinstance(c, (list, dict)):
                        n[k] = visit(c)

        return [visit(r) for r in roots]

    def _sort_key(self, node):
        """What orders the elements of a set: the JSON of the element, the same whichever of two places
        that hold the same object got the full value and which got the marker."""
        if not self._marked:
            return _json_key(node)
        marked = self._marked
        active = set()

        def flat(n):
            if isinstance(n, dict):
                key = n["id"] if n.get(TAG) == "ref" else id(n)
                target = marked.get(key)
                if target is not None:
                    if key in active:
                        return {TAG: "ref"}
                    active.add(key)
                    try:
                        return flat_body(target)
                    finally:
                        active.discard(key)
                return flat_body(n)
            if isinstance(n, list):
                key = id(n)
                if key in marked:
                    if key in active:
                        return {TAG: "ref"}
                    active.add(key)
                    try:
                        return [flat(x) for x in n]
                    finally:
                        active.discard(key)
                return [flat(x) for x in n]
            return n

        def flat_body(n):
            if isinstance(n, list):
                return [flat(x) for x in n]
            return {k: flat(x) for k, x in n.items()}

        return _json_key(flat(node))

    def _budget(self, size):
        self.bytes += size
        return self.bytes > self.max_bytes

    # -- the encoder ---------------------------------------------------------------------------

    def enc(self, v, depth):
        t = type(v)
        if v is None or t is bool:
            return v
        self.nodes += 1
        if self.nodes > self.max_nodes:
            return self._opaque(v, "value too large")
        if t is int:
            if -MAX_SAFE <= v <= MAX_SAFE:
                return v
            self.bytes += 24
            return {TAG: "int", "v": _int_text(v)}
        if t is float:
            return self._float(v)
        if t is str:
            return self._str(v)
        if depth > self.max_depth:
            return self._opaque(v, "nested too deeply")
        if t is list:
            return self._list(v, depth)
        if t is dict:
            return self._dict(v, depth)
        if t is tuple:
            return {TAG: "tuple", "v": [self.enc(x, depth + 1) for x in v]}
        return self._other(v, depth)

    def _float(self, v):
        if v != v:
            return {TAG: "float", "v": "NaN"}
        if v == math.inf:
            return {TAG: "float", "v": "Infinity"}
        if v == -math.inf:
            return {TAG: "float", "v": "-Infinity"}
        if v == 0.0 and math.copysign(1.0, v) < 0:
            return {TAG: "float", "v": "-0.0"}
        return v

    def _str(self, v):
        if not v.isascii():
            try:
                v.encode("utf-8")
            except UnicodeEncodeError:
                return self._opaque(v, "text with a lone surrogate")
        if self._budget(len(v)):
            return self._opaque(v, "value too large")
        return v

    def _list(self, v, depth):
        hit = self._again(v)
        if hit is not None:
            return hit
        out = self._remember(v, [])
        for x in list(v):
            out.append(self.enc(x, depth + 1))
        return out

    def _dict(self, v, depth):
        hit = self._again(v)
        if hit is not None:
            return hit
        items = list(v.items())
        out = self._remember(v, self._dict_node(items))
        self._dict_fill(out, items, depth)
        return out

    def _dict_node(self, items):
        """An empty node for ``items``: a plain JSON object when every key is a string and the keys are in
        sorted order (as written), a ``dict`` (string keys, own order) or a ``map`` (other keys) otherwise."""
        keys = []
        for k, _ in items:
            if type(k) is not str:
                return {TAG: "map", "v": []}
            keys.append("$" + k if k[:1] == "$" and _needs_escape(k) else k)
        if self.canonical or all(a < b for a, b in zip(keys, keys[1:])):
            return {}
        return {TAG: "dict", "v": []}

    def _dict_fill(self, out, items, depth):
        """Write ``items`` into ``out``: a plain JSON object, or the pairs of a ``dict`` / ``map``."""
        if TAG in out:
            pairs = out["v"]
            for k, x in items:
                pairs.append([self.enc(k, depth + 1), self.enc(x, depth + 1)])
            return
        for k, x in items:
            if k[:1] == "$" and _needs_escape(k):
                k = "$" + k
            out[k] = self.enc(x, depth + 1)

    def _dict_body(self, items, depth):
        """The plain-data form of ``items`` (no identity bookkeeping: the caller owns it)."""
        out = self._dict_node(items)
        self._dict_fill(out, items, depth)
        return out

    def _set(self, v, depth):
        hit = self._again(v)
        if hit is not None:
            return hit
        out = {TAG: "set", "v": []}
        if isinstance(v, frozenset):
            out["frozen"] = True
            self._set_fill(out, list(v), depth)
            return out
        self._remember(v, out)
        self._set_fill(out, list(v), depth)
        return out

    def _set_fill(self, out, items, depth):
        """Elements in an order that depends only on the values, never on how the set was built."""
        encoded = [self.enc(x, depth + 1) for x in items]
        scalar = all(type(n) in (int, str, float) for n in encoded)
        if scalar:
            try:
                encoded.sort()
            except TypeError:
                scalar = False
        if not scalar:
            encoded.sort(key=self._sort_key)
        out["v"] = encoded

    def _bytes(self, v, cls=None):
        if isinstance(v, memoryview):
            raw = v.tobytes()
            cls = "memoryview"
        else:
            raw = bytes(v)
        if self._budget(len(raw) * 4 // 3 + 4):
            return self._opaque(v, "value too large")
        node = {TAG: "bytes", "b64": _b64().b64encode(raw).decode("ascii")}
        if cls:
            node["class"] = cls
        return node

    def _other(self, v, depth):
        t = type(v)
        mod = t.__module__
        if mod == "numpy" or mod.startswith("numpy."):
            return self._numpy(v)
        if isinstance(v, enum.Enum):
            return self._enum(v, depth)
        if isinstance(v, bool):
            return bool(v)
        if t is bytes:
            return self._bytes(v)
        if t is bytearray:
            hit = self._again(v)
            if hit is not None:
                return hit
            return self._remember(v, self._bytes(v, "bytearray"))
        if isinstance(v, (int, float, str, bytes, bytearray)):
            return self._subclass(v, depth)
        if isinstance(v, memoryview):
            return self._bytes(v)
        dt = sys.modules.get("datetime")
        if dt is not None:
            if isinstance(v, dt.datetime):
                return {TAG: "datetime", "v": v.isoformat()}
            if isinstance(v, dt.date):
                return {TAG: "date", "v": v.isoformat()}
            if isinstance(v, dt.time):
                return {TAG: "time", "v": v.isoformat()}
            if isinstance(v, dt.timedelta):
                return {TAG: "timedelta", "v": _td_text(v)}
        dm = sys.modules.get("decimal")
        if dm is not None and isinstance(v, dm.Decimal):
            return {TAG: "decimal", "v": str(v)}
        if t is set or t is frozenset:
            return self._set(v, depth)
        if isinstance(v, tuple) and isinstance(getattr(t, "_fields", None), tuple):
            return self._instance(v, depth, {f: getattr(v, f) for f in t._fields})
        if isinstance(v, (tuple, list, dict, set, frozenset)):
            return self._subclass(v, depth)
        return self._instance(v, depth, None)

    def _subclass(self, v, depth):
        """A subclass of a builtin type: an object that names the class and holds the plain data."""
        t = type(v)
        full = t.__module__ + "." + t.__qualname__
        root = t.__module__.split(".")[0]
        if full not in _ALLOWED_SUBCLASSES:
            if root in _OPAQUE_ROOTS or _stdlib_root(root):
                return self._opaque(v)
            if not _importable(t):
                return self._opaque(v, "class " + t.__qualname__ + " cannot be imported again")
        changeable = isinstance(v, (list, dict, set, bytearray))
        if changeable:
            hit = self._again(v)
            if hit is not None:
                return hit
        out = {TAG: "object", "class": _class_name(t), "fields": {}}
        if changeable:
            self._remember(v, out)
        fields = {}
        d = depth + 1
        if isinstance(v, dict):
            fields["items"] = self._dict_body(list(v.items()), d)
            if isinstance(v, collections.defaultdict):
                fields["factory"] = self._factory_name(v.default_factory, v)
        elif isinstance(v, list):
            fields["items"] = [self.enc(x, d) for x in list(v)]
        elif isinstance(v, tuple):
            fields["items"] = {TAG: "tuple", "v": [self.enc(x, d) for x in tuple(v)]}
        elif isinstance(v, (set, frozenset)):
            node = {TAG: "set", "v": []}
            if isinstance(v, frozenset):
                node["frozen"] = True
            self._set_fill(node, list(v), d)
            fields["items"] = node
        elif isinstance(v, int):
            fields["value"] = self.enc(int(v), d)
        elif isinstance(v, float):
            fields["value"] = self._float(float(v))
        elif isinstance(v, str):
            fields["value"] = self._str(str.__str__(v))
        elif isinstance(v, bytearray):
            fields["value"] = self._bytes(v, "bytearray")
        else:
            fields["value"] = self._bytes(bytes(v))
        attrs = getattr(v, "__dict__", None)
        if isinstance(attrs, dict) and attrs:
            fields["attrs"] = self._dict_body([(str(k), x) for k, x in attrs.items()], d)
        out["fields"] = dict(sorted(fields.items()))
        return out

    def _factory_name(self, factory, owner):
        """The importable name of a defaultdict's factory (``builtins.list``), None when it has none."""
        if factory is None:
            return None
        name = getattr(factory, "__qualname__", None)
        mod = getattr(factory, "__module__", None)
        if name and mod and "<locals>" not in name and "<lambda>" not in name:
            try:
                found = importlib.import_module(mod)
                for part in name.split("."):
                    found = getattr(found, part)
                if found is factory:
                    return mod + "." + name
            except Exception:
                pass
        self._opaque(factory, "the default factory of a defaultdict cannot be imported again")
        return None

    def _enum(self, v, depth):
        cls = type(v)
        if not _importable(cls):
            return self._opaque(v)
        fields = {"name": v.name, "value": self.enc(v.value, depth + 1)}
        return {TAG: "object", "class": _class_name(cls), "fields": fields}

    def _numpy(self, v):
        np = sys.modules.get("numpy")
        scalar = False
        if np is not None and isinstance(v, np.generic):
            scalar = True
            arr = np.asarray(v)
        elif np is not None and isinstance(v, np.ndarray):
            hit = self._again(v)
            if hit is not None:
                return hit
            arr = v
        else:
            return self._opaque(v)
        if arr.dtype.kind in "OV" or arr.dtype.hasobject:
            return self._opaque(v, "array of " + str(arr.dtype))
        if self._budget(int(arr.nbytes) * 4 // 3 + 16):
            return self._opaque(v, "array too large")
        flat = np.ascontiguousarray(arr)
        node = {
            TAG: "ndarray",
            "dtype": arr.dtype.str,
            "shape": [int(n) for n in arr.shape],
            "b64": _b64().b64encode(flat.tobytes()).decode("ascii"),
        }
        if scalar:
            node["scalar"] = True
        else:
            self._remember(v, node)
        return node

    def _special_fields(self, v):
        """Fields of the standard classes that are written in a simpler form, or None."""
        t = type(v)
        name = t.__module__ + "." + t.__qualname__
        import pathlib

        if isinstance(v, pathlib.PurePath):
            return {"path": str(v)}
        if name == "uuid.UUID":
            return {"hex": v.hex}
        if name == "fractions.Fraction":
            return {"numerator": v.numerator, "denominator": v.denominator}
        if name == "collections.deque":
            return {"items": list(v), "maxlen": v.maxlen}
        if isinstance(v, complex):
            return {"real": v.real, "imag": v.imag}
        if isinstance(v, range):
            return {"start": v.start, "stop": v.stop, "step": v.step}
        return None

    def _instance(self, v, depth, fields):
        t = type(v)
        mod = t.__module__
        root = mod.split(".")[0]
        full = mod + "." + t.__qualname__
        special = None
        if root in ("pathlib", "uuid", "fractions", "collections", "builtins"):
            special = self._special_fields(v)
        # a tuple, a path, a UUID, a number cannot change in place: it is written by value each time
        changeable = not isinstance(v, tuple) and (special is None or full == "collections.deque")
        if changeable:
            hit = self._again(v)
            if hit is not None:
                return hit
        if special is not None:
            name = "pathlib." + t.__name__ if root == "pathlib" else full
        else:
            if fields is None and (root in _OPAQUE_ROOTS or (_stdlib_root(root) and full not in _ALLOWED_OBJECTS)):
                return self._opaque(v)
            if not _importable(t):
                return self._opaque(v, "class " + t.__qualname__ + " cannot be imported again")
            name = _class_name(t)
        out = {TAG: "object", "class": name, "fields": {}}
        if changeable:
            self._remember(v, out)
        self._instance_fill(v, t, depth, out, special, fields)
        return out

    def _instance_fill(self, v, t, depth, out, special, fields):
        if special is not None:
            fields = special
        elif fields is None:
            fields = {}
            d = getattr(v, "__dict__", None)
            if isinstance(d, dict):
                fields.update(d)
            has_slots = False
            for klass in t.__mro__[:-1]:
                slots = klass.__dict__.get("__slots__", ())
                if isinstance(slots, str):
                    slots = (slots,)
                for s in slots:
                    has_slots = True
                    if s in ("__dict__", "__weakref__") or s.startswith("__pydantic_"):
                        continue
                    if s.startswith("__") and not s.endswith("__"):
                        s = "_" + klass.__name__.lstrip("_") + s
                    try:
                        fields[s] = getattr(v, s)
                    except AttributeError:
                        pass
            if d is None and not has_slots:
                out.clear()
                out.update(self._opaque(v))
                return
        target = {}
        for k, x in fields.items():
            target[str(k)] = self.enc(x, depth + 1)
        out["fields"] = dict(sorted(target.items()))


def _td_text(td):
    us = (td.days * 86400 + td.seconds) * 1_000_000 + td.microseconds
    sign = "-" if us < 0 else ""
    us = abs(us)
    return "%s%d.%06d" % (sign, us // 1_000_000, us % 1_000_000)


def _td_parse(text):
    neg = text.startswith("-")
    whole, _, frac = text.lstrip("-").partition(".")
    us = int(whole or "0") * 1_000_000 + int((frac + "000000")[:6] or "0")
    return _datetime().timedelta(microseconds=-us if neg else us)


def encode(value, **limits):
    """One value to its wire form."""
    return Encoder(**limits).encode_many([value])[0]


def encode_many(values, **limits):
    """Several values as one case (sharing across them is kept). Returns (wire values, opaque class names)."""
    enc = Encoder(**limits)
    out = enc.encode_many(values)
    return out, enc.opaque


def dumps(value):
    """A wire value as compact ASCII JSON text."""
    return json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(",", ":"))


def digest(value):
    """16 hex characters that stand for ``value``: the SHA-256 of its wire form written with sorted keys.
    Two values that are equal as data have the same digest, whatever order their dicts were built in."""
    import hashlib

    text = json.dumps(
        encode(value, canonical=True), sort_keys=True, ensure_ascii=True, allow_nan=False, separators=(",", ":")
    )
    return hashlib.sha256(text.encode("ascii")).hexdigest()[:16]


# ------------------------------------------------------------------------------------------ decode


def resolve_class(name):
    """Find the class ``module.qualname`` (the longest importable module prefix wins)."""
    parts = name.split(".")
    last_error = None
    for i in range(len(parts) - 1, 0, -1):
        modname = ".".join(parts[:i])
        try:
            obj = importlib.import_module(modname)
        except ImportError as e:
            last_error = e
            continue
        try:
            for part in parts[i:]:
                obj = getattr(obj, part)
        except AttributeError as e:
            last_error = e
            continue
        return obj
    raise WireError("cannot find class %s: %s" % (name, last_error if last_error else "no such module"))


_BUILTIN_BASES = (int, float, str, bytes, bytearray, list, tuple, set, frozenset, dict)


class Decoder:
    """Turns wire values back into Python values. One decoder is one case (refs are resolved inside it)."""

    def __init__(self, max_depth=DEFAULT_MAX_DEPTH * 2):
        self.max_depth = max_depth
        self.refs = {}

    def dec(self, v, depth=0):
        if v is None or isinstance(v, (bool, int, float, str)):
            return v
        if depth > self.max_depth:
            raise WireError("value is nested too deeply")
        if isinstance(v, list):
            return [self.dec(x, depth + 1) for x in v]
        tag = v.get(TAG)
        if tag is None:
            return {(k[1:] if _is_escaped(k) else k): self.dec(x, depth + 1) for k, x in v.items()}
        return self._tagged(tag, v, depth, None)

    def _tagged(self, tag, v, depth, rid):
        d = depth + 1
        if tag == "float":
            return float(v["v"])
        if tag == "int":
            return _int_from_text(v["v"])
        if tag == "bytes":
            raw = _b64().b64decode(v["b64"])
            cls = v.get("class", v.get("kind"))  # "kind" is what older recordings call it
            if cls == "bytearray":
                out = bytearray(raw)
                self._register(rid, out)
                return out
            if cls == "memoryview":
                return memoryview(raw)
            return raw
        if tag == "tuple":
            return tuple(self.dec(x, d) for x in v["v"])
        if tag == "set":
            out = set()
            self._register(rid, out)
            for x in v["v"]:
                out.add(self.dec(x, d))
            return frozenset(out) if v.get("frozen") else out
        if tag == "map" or tag == "dict":
            out = {}
            self._register(rid, out)
            for pair in v["v"]:
                out[self.dec(pair[0], d)] = self.dec(pair[1], d)
            return out
        if tag == "date":
            return _datetime().date.fromisoformat(v["v"])
        if tag == "datetime":
            return _datetime().datetime.fromisoformat(v["v"])
        if tag == "time":
            return _datetime().time.fromisoformat(v["v"])
        if tag == "timedelta":
            return _td_parse(str(v["v"]))
        if tag == "decimal":
            return _decimal().Decimal(v["v"])
        if tag == "object":
            return self._object(v, d, rid)
        if tag == "ndarray":
            arr = self._ndarray(v)
            self._register(rid, arr)
            return arr
        if tag == "ref":
            try:
                return self.refs[v["id"]]
            except KeyError:
                raise WireError("a value refers to another one that is not ready yet (a cycle through a tuple)") from None
        if tag == "shared":
            inner = v["v"]
            rid = v["id"]
            if isinstance(inner, list):
                out = []
                self.refs[rid] = out
                out.extend(self.dec(x, d) for x in inner)
                return out
            itag = inner.get(TAG) if isinstance(inner, dict) else None
            if itag is None:
                out = {}
                self.refs[rid] = out
                for k, x in inner.items():
                    out[k[1:] if _is_escaped(k) else k] = self.dec(x, d)
                return out
            value = self._tagged(itag, inner, d, rid)
            self.refs.setdefault(rid, value)
            return value
        if tag == "opaque":
            raise WireError("a value of type %s is not data and cannot be rebuilt" % v.get("class", "?"))
        if tag == "undefined":
            return None
        raise WireError("unknown wire tag " + str(tag))

    def _register(self, rid, obj):
        if rid is not None:
            self.refs[rid] = obj

    def _ndarray(self, v):
        try:
            import numpy as np
        except ImportError:
            raise WireError("an array was recorded but numpy is not installed here") from None
        raw = _b64().b64decode(v["b64"])
        arr = np.frombuffer(raw, dtype=np.dtype(v["dtype"])).reshape(v["shape"]).copy()
        return arr[()] if v.get("scalar") else arr

    def _subclass(self, cls, raw, depth, rid):
        """Rebuild an instance of a subclass of a builtin type from its plain data."""
        if "value" in raw:
            value = self.dec(raw["value"], depth)
            if issubclass(cls, str):
                obj = str.__new__(cls, value)
            elif issubclass(cls, int):
                obj = int.__new__(cls, value)
            elif issubclass(cls, float):
                obj = float.__new__(cls, value)
            elif issubclass(cls, bytearray):
                obj = bytearray.__new__(cls)
                bytearray.extend(obj, value)
            else:
                obj = bytes.__new__(cls, value)
            self._set_attrs(obj, raw, depth)
            return obj
        node = raw["items"]
        if issubclass(cls, tuple):
            obj = tuple.__new__(cls, self.dec(node, depth))
        elif issubclass(cls, frozenset):
            obj = frozenset.__new__(cls, self.dec(node, depth))
        elif issubclass(cls, dict):
            obj = dict.__new__(cls)
            self._register(rid, obj)
            if issubclass(cls, collections.defaultdict):
                factory = raw.get("factory")
                obj.default_factory = resolve_class(factory) if factory else None
            store = cls.__setitem__ if issubclass(cls, collections.OrderedDict) else dict.__setitem__
            for key, value in self.dec(node, depth).items():
                store(obj, key, value)
        elif issubclass(cls, list):
            obj = list.__new__(cls)
            self._register(rid, obj)
            list.extend(obj, self.dec(node, depth))
        else:
            obj = set.__new__(cls)
            self._register(rid, obj)
            set.update(obj, self.dec(node, depth))
        self._set_attrs(obj, raw, depth)
        return obj

    def _set_attrs(self, obj, raw, depth):
        attrs = raw.get("attrs")
        if attrs:
            for k, x in self.dec(attrs, depth).items():
                object.__setattr__(obj, k, x)

    def _object(self, v, depth, rid):
        name = v["class"]
        raw = v.get("fields") or {}
        cls = resolve_class(name)
        if name == "builtins.complex":
            return complex(self.dec(raw["real"], depth), self.dec(raw["imag"], depth))
        if name == "builtins.range":
            return range(raw["start"], raw["stop"], raw["step"])
        if isinstance(cls, type) and issubclass(cls, enum.Enum):
            value = self.dec(raw.get("value"), depth)
            try:
                return cls[raw["name"]]
            except (KeyError, TypeError):
                return cls(value)
        if isinstance(cls, type) and issubclass(cls, tuple) and isinstance(getattr(cls, "_fields", None), tuple):
            return cls(*[self.dec(raw.get(f), depth) for f in cls._fields])
        if isinstance(cls, type) and ("items" in raw or "value" in raw) and issubclass(cls, _BUILTIN_BASES):
            return self._subclass(cls, raw, depth, rid)
        import pathlib

        if isinstance(cls, type) and issubclass(cls, pathlib.PurePath):
            return cls(raw["path"])
        if name == "uuid.UUID":
            return cls(hex=raw["hex"])
        if name == "fractions.Fraction":
            return cls(raw["numerator"], raw["denominator"])
        if name == "collections.deque":
            return cls(self.dec(raw["items"], depth), raw.get("maxlen"))
        if any(c.__module__.split(".")[0] == "pydantic" for c in getattr(cls, "__mro__", ())):
            values = {k: self.dec(x, depth) for k, x in raw.items()}
            construct = getattr(cls, "model_construct", None) or getattr(cls, "construct", None)
            if construct is not None:
                obj = construct(**values)
                self._register(rid, obj)
                return obj
        obj = cls.__new__(cls)
        self._register(rid, obj)
        for k, x in raw.items():
            object.__setattr__(obj, k, self.dec(x, depth))
        return obj


def decode(value):
    """One wire value back to a Python value."""
    return Decoder().dec(value)


def decode_many(values):
    """Several wire values of one case back to Python values (sharing across them is rebuilt)."""
    dec = Decoder()
    return [dec.dec(v) for v in values]


def class_of(name):
    """The class a wire object names (for error messages and tests)."""
    return resolve_class(name)


def has_opaque(value):
    """Whether a wire value holds anything that is not data."""
    if isinstance(value, list):
        return any(has_opaque(x) for x in value)
    if isinstance(value, dict):
        if value.get(TAG) == "opaque":
            return True
        return any(has_opaque(x) for x in value.values())
    return False


def same_data(a, b):
    """Equality of two Python values the way the wire sees them (NaN equals NaN, -0.0 differs from 0.0)."""
    return dumps(encode(a)) == dumps(encode(b))
