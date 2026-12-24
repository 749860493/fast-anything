"""fast-anything: hooks shared by the probe and the harness.

Three jobs, all done by wrapping standard-library functions:
  * effects: while a call is being recorded, note what it asked the outside world (environment, SQL, HTTP,
    files it read); while a call is replayed in the harness, answer those questions from the notes, and
    refuse what has no answer (the harness is a closed room);
  * I/O timing: sqlite3 and http.client report how long each call took to a sink the probe provides;
  * outside writes: the same hooks tell the probe's write list what changes the world.

The clock and randomness are not here: they are pinned (fast_pin.py), never recorded.

Standard library only. Nothing here may raise into the program being watched, except what a closed
room is meant to raise (``ConnectionRefusedError``, ``sqlite3.OperationalError``, ``PermissionError``).
"""

import contextvars
import errno
import functools
import hashlib
import io
import os
import re
import sys
import threading

import fast_pin
import fast_wire

perf = fast_pin.REAL.perf_counter

MAX_EFFECTS = 10000

# The probe puts its table of outside calls here (None: nobody is timing).
io_sink = None
# The probe's list of outside writes (None: nobody is listing).
wlog = None
# The harness puts the room of the running call here (None: not in a call, or not the harness).
world = None
# The probe's capture sets this to a function that says whether a file read (given the frame that asked)
# comes from the project's own code and is to be recorded.
read_filter = None
# Guard so that nested hooks count once: the outermost call wins.
tls = threading.local()

_ctx = contextvars.ContextVar("fast_effects", default=None)

_originals = {}
_NO_KWARGS = {}


def passthrough(orig, a, k):
    """Every hook calls the function it replaced through this one. The sampler sees this frame at the
    bottom of the probe's own frames and knows the time is the program's (inside ``orig``), not the
    probe's (the hook itself)."""
    return orig(*a, **k)


# ----------------------------------------------------------------------------------- normalising

_STR = re.compile(r"'(?:[^']|'')*'")
_NUM = re.compile(r"(?<![\w.$:@#])(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+)(?!\w)")
_PCT = re.compile(r"%\(\w+\)s|%s")
_COMMENT = re.compile(r"/\*.*?\*/|--[^\n]*", re.S)
_IN = re.compile(r"\bIN\s*\(\s*\?(?:\s*,\s*\?)*\s*\)", re.I)
_ROWS = re.compile(r"(\(\?(?:, ?\?)*\))(?:, ?\1)+")
_SPACE = re.compile(r"\s+")
_UUID = re.compile(r"^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$")
_CACHE_MAX = 4096
_sql_keys = {}
_sql_kinds = {}


def normalize_sql(sql):
    """The statement with literals replaced by ``?``, IN lists collapsed and whitespace squeezed.
    The answer is remembered per statement text: a program asks the same few statements again and again."""
    if type(sql) is str:
        hit = _sql_keys.get(sql)
        if hit is not None:
            return hit
    try:
        text = sql if isinstance(sql, str) else bytes(sql).decode("utf-8", "replace")
        text = _COMMENT.sub(" ", _STR.sub("?", text))
        text = _NUM.sub("?", _PCT.sub("?", text))
        text = _SPACE.sub(" ", text).strip().rstrip(";").strip()
        text = _IN.sub("IN (?)", text)
        key = _ROWS.sub(r"\1", text)
    except Exception:
        return str(sql)[:200]
    if type(sql) is str:
        if len(_sql_keys) >= _CACHE_MAX:
            _sql_keys.clear()
        _sql_keys[sql] = key
    return key


_READ_VERBS = frozenset(["SELECT", "EXPLAIN", "SHOW", "DESCRIBE", "DESC", "VALUES"])
_TXN_VERBS = frozenset(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "START", "ABORT"])
_CTE_MAIN = frozenset(["SELECT", "VALUES", "INSERT", "UPDATE", "DELETE", "REPLACE", "MERGE"])
_WORD = re.compile(r"\(|\)|[A-Za-z_]+")
_FIRST_WORD = re.compile(r"[\s(;]*([A-Za-z]+)")


def sql_kind(sql):
    """``"read"``, ``"txn"`` (transaction control) or ``"write"`` for one statement."""
    if type(sql) is str:
        hit = _sql_kinds.get(sql)
        if hit is not None:
            return hit
    try:
        text = sql if isinstance(sql, str) else bytes(sql).decode("utf-8", "replace")
        plain = _COMMENT.sub(" ", text)
        m = _FIRST_WORD.match(plain)
        verb = m.group(1).upper() if m else ""
        if not verb:
            kind = "txn"  # nothing to run: an empty statement changes nothing
        elif verb in _READ_VERBS:
            kind = "read"
        elif verb in _TXN_VERBS:
            kind = "txn"
        elif verb == "PRAGMA":
            kind = "write" if "=" in plain else "read"
        elif verb == "WITH":
            kind = "write"
            depth = 0
            for token in _WORD.findall(_STR.sub("?", plain)[m.end() :]):
                if token == "(":
                    depth += 1
                elif token == ")":
                    depth -= 1
                elif depth == 0 and token.upper() in _CTE_MAIN:
                    kind = "read" if token.upper() in ("SELECT", "VALUES") else "write"
                    break
        else:
            kind = "write"
    except Exception:
        kind = "write"
    if type(sql) is str:
        if len(_sql_kinds) >= _CACHE_MAX:
            _sql_kinds.clear()
        _sql_kinds[sql] = kind
    return kind


def normalize_url(method, scheme, host, path):
    """``METHOD scheme://host/path`` with numeric and uuid-like segments as ``:id``, no query string."""
    path = path.split("?", 1)[0].split("#", 1)[0] or "/"
    segs = [":id" if (s.isdigit() or _UUID.match(s)) else s for s in path.split("/")]
    return "%s %s://%s%s" % (str(method).upper(), scheme, host, "/".join(segs))


# ---------------------------------------------------------------------------------------- effects


class Recorder:
    """Collects what one recorded call asked the outside world, and what it was answered."""

    replay = False

    def __init__(self, parent, keep):
        self.parent = parent
        self.keep = keep
        self.effects = []
        self.touched = False
        self.overflow = False
        self.unusable = None
        self.busy = False

    def add(self, kind, key, request, response):
        """Note one question and its answer on this call and on every recorded call around it."""
        encoded = None
        rec = self
        while rec is not None:
            if kind != "file-read":  # reading a file is not touching the world: it changes nothing
                rec.touched = True
            if rec.keep:
                if len(rec.effects) >= MAX_EFFECTS:
                    rec.overflow = True
                else:
                    if encoded is None:
                        (req, res), opaque = fast_wire.encode_many([request, response])
                        encoded = {"kind": kind, "key": key, "request": req, "response": res}
                        if opaque:
                            rec.unusable = "an answer from the outside world is not data (" + opaque[0] + ")"
                    rec.effects.append(encoded)
            rec = rec.parent

    def mark_touched(self):
        """Note that this call, and every recorded call around it, reached outside its own arguments."""
        rec = self
        while rec is not None:
            rec.touched = True
            rec = rec.parent


def _open_effect(effect):
    """A recorded effect with its ``request`` and ``response`` as plain dicts, whatever order their keys were
    written in (a dict whose keys are not sorted travels as ``{"$t": "dict", "v": [[key, value], ...]}``).
    The values inside stay in wire form."""
    if not isinstance(effect, dict):
        return effect
    out = dict(effect)
    for name in ("request", "response"):
        value = out.get(name)
        if isinstance(value, dict) and value.get("$t") == "dict" and isinstance(value.get("v"), list):
            out[name] = {pair[0]: pair[1] for pair in value["v"] if isinstance(pair, list) and len(pair) == 2}
    return out


class World:
    """The room one replayed call lives in. Nothing outside is reachable but what the case recorded: a
    question is answered by the next recorded effect of the same kind and key that nobody used yet, and
    anything else is refused (and written down, so the reply can say what)."""

    replay = True
    busy = False

    def __init__(self, stubbed, effects):
        self.stubbed = stubbed
        self.effects = [_open_effect(e) for e in effects or []]
        self.free = {}  # (kind, key) -> positions of the effects not used yet, in recorded order
        if stubbed:
            for i, e in enumerate(self.effects):
                if isinstance(e, dict):
                    self.free.setdefault((e.get("kind"), e.get("key")), []).append(i)
        self.refused = []  # the first five distinct "kind key" lines
        self.refusals = 0
        self.pending_http = set()
        self.stand_ins = []  # the far ends of the sockets that lead nowhere (kept until the call is over)

    def claim(self, kind, key, matches=None, consume=True):
        """A normalized key groups calls for profiling. Only the exact request may consume an answer."""
        queue = self.free.get((kind, key))
        if not queue:
            return None
        for n, i in enumerate(queue):
            try:
                if matches is not None and not matches(self.effects[i]):
                    continue
            except Exception:
                continue
            if consume:
                queue.pop(n)
            return self.effects[i]
        return None

    def has_http_for(self, host, port):
        """Whether an unused recorded http effect is for this server (a connection to it may go on)."""
        for (kind, _), queue in self.free.items():
            if kind != "http" or not queue:
                continue
            for i in queue:
                url = (self.effects[i].get("request") or {}).get("url") or ""
                try:
                    from urllib.parse import urlsplit

                    parts = urlsplit(url)
                    default = 443 if parts.scheme == "https" else 80
                    if (parts.hostname or "") == host and (parts.port or default) == int(port):
                        return True
                except Exception:
                    continue
        return False

    def refuse(self, kind, key):
        """Write down that the call asked for something it has no answer for."""
        self.refusals += 1
        line = "%s %s" % (kind, str(key)[:160])
        if line not in self.refused and len(self.refused) < 5:
            self.refused.append(line)

    def unused(self):
        """Positions of the recorded effects nobody asked for."""
        return sorted(i for queue in self.free.values() for i in queue)

    @property
    def ok(self):
        return self.refusals == 0 and not self.pending_http


def current():
    """The recorder of the running recorded call, or the room of the running replayed call, or None."""
    st = _ctx.get()
    return st if st is not None else world


class EdgeBlocked(BaseException):
    """Raised inside a boundary-input call that tries to change the world (write a file, start a process,
    reach the network). It is a BaseException so that ``except Exception`` in the program does not hide it."""


class Guard:
    """While set as ``fast_hooks.guard``, the thread ``tid`` may not change the world: ``touch`` raises."""

    def __init__(self, tid):
        self.tid = tid
        self.hit = None


# Set by the probe for the duration of the boundary-input calls.
guard = None


def touch(what):
    """A call is about to do something that changes or depends on the world outside its arguments
    (write a file, start a process, open a socket, run a statement on a database server).

    While a call is being recorded this marks it (and the calls around it) as touching the outside world;
    during the boundary-input phase it refuses: the call is dropped, not recorded."""
    st = _ctx.get()
    if st is not None and not st.replay:
        st.mark_touched()
    g = guard
    if g is not None and g.tid == threading.get_ident():
        g.hit = what
        raise EdgeBlocked(what)


def enter_recording(keep):
    """Start recording effects for one call. Returns (recorder, token); give the token to ``leave``."""
    parent = _ctx.get()
    if parent is not None and parent.replay:
        parent = None
    rec = Recorder(parent, keep)
    return rec, _ctx.set(rec)


def leave(token):
    """Undo ``enter_recording``."""
    try:
        _ctx.reset(token)
    except (ValueError, RuntimeError):
        pass


# ----------------------------------------------------------------------------------------- the environment


def _bulk_environ_read(frame):
    """True when ``os.environ[key]`` is called by items()/values()/copy(): a walk over every variable
    (urllib does it to look for proxies) is not a question the program asked about one variable."""
    if frame is None:
        return False
    name = frame.f_globals.get("__name__")
    code = frame.f_code.co_name
    if name in ("_collections_abc", "collections.abc"):
        return code == "__iter__"  # ItemsView and ValuesView; Mapping.get() is a real question
    return name == "os" and code in ("copy", "__or__", "__ror__", "__ior__")


def _machinery_read(frame):
    """True when ``tempfile`` is looking for the temp folder (``TMPDIR``, ``TEMP``, ``TMP``, the user's folder): that
    is the standard library finding its way about, not something the program depends on."""
    for _ in range(8):
        if frame is None:
            return False
        if frame.f_globals.get("__name__") == "tempfile":
            return True
        frame = frame.f_back
    return False


def _wrap_environ(orig):
    def getitem(self, key):
        st = _ctx.get()
        if st is None:
            st = world
        if st is None or st.busy or type(key) is not str:
            return orig(self, key)
        caller = sys._getframe(1)
        if _bulk_environ_read(caller) or _machinery_read(caller):
            return orig(self, key)
        if st.replay:
            e = st.claim("env", key)  # a recorded answer when the case has one, the real value if not
            if e is None:
                return orig(self, key)
            response = e.get("response")
            if isinstance(response, dict) and response.get("missing") is True and len(response) == 1:
                raise KeyError(key)
            return fast_wire.decode(response)
        try:
            value = orig(self, key)
        except KeyError:
            try:
                st.add("env", key, None, {"missing": True})
            except Exception:
                pass
            raise
        try:
            st.add("env", key, None, value)
        except Exception:
            pass
        return value

    getitem._fa_hook = True
    return getitem


def install_effects():
    """Wrap the environment reads so calls can be recorded or replayed. Does nothing twice."""
    if _originals.get("effects"):
        return
    _originals["effects"] = True
    env_class = type(os.environ)
    if "__getitem__" in env_class.__dict__:
        env_class.__getitem__ = _wrap_environ(env_class.__getitem__)


# ----------------------------------------------------------------------------------------- places


_temp_roots = []


def temp_roots():
    """The folders that are scratch space: this process's temp folder, as spelled and as resolved. It is
    found the way ``tempfile`` looks for it (``TMPDIR``, ``TEMP``, ``TMP``, then the places of the platform),
    without making a file or drawing a random number, and without importing anything: the program has to see
    the same world with and without the probe."""
    if not _temp_roots:
        names = []
        mod = sys.modules.get("tempfile")
        if mod is not None and getattr(mod, "tempdir", None):
            names.append(mod.tempdir)  # the program (or an earlier call) already chose one
        else:
            env = os.environ.copy()  # (a whole copy is not a question about one variable: nothing is recorded)
            for var in ("TMPDIR", "TEMP", "TMP"):
                if env.get(var):
                    names.append(env[var])
            if os.name == "nt":
                names += [r"c:\temp", r"c:\tmp"]
            else:
                names += ["/tmp", "/var/tmp", "/usr/tmp"]
            names = [n for n in names if os.path.isdir(n) and os.access(n, os.W_OK)][:1]
        for name in names:
            for spelled in (os.path.abspath(name), os.path.realpath(name)):
                root = os.path.normcase(spelled).rstrip("\\/") + os.sep
                if root not in _temp_roots:
                    _temp_roots.append(root)
    return _temp_roots


def under_temp(path):
    """A project checkout is observable even when its private copy lives under TMPDIR."""
    try:
        name = os.path.abspath(os.fsdecode(path))
        text = os.path.normcase(name)
        if not any(text.startswith(root) for root in temp_roots()):
            return False
        for candidate in (text, os.path.normcase(os.path.realpath(name))):
            for folder in roots:
                base = os.path.normcase(folder)
                if candidate == base or candidate.startswith(base.rstrip("\\/") + os.sep):
                    return False
        return True
    except (OSError, TypeError, ValueError):
        return False


# The folder that relative file names in keys and lists are relative to (the project root), as it is
# spelled and as it resolves (a temp folder may be a link on the way).
roots = []


def set_root(path):
    """Tell the hooks which folder is the project root (for the keys of files)."""
    roots.clear()
    if path:
        for name in (os.path.abspath(path), os.path.realpath(path)):
            if name not in roots:
                roots.append(name)
    _path_keys.clear()


_path_keys = {}


def path_key(path):
    """A file as keys and lists name it: relative to the project root with forward slashes, or absolute
    (with forward slashes) when it is outside. Remembered per spelling and working folder."""
    try:
        text = os.fspath(path)
        if isinstance(text, bytes):
            text = os.fsdecode(text)
    except TypeError:
        return str(path)
    cwd = os.getcwd() if not os.path.isabs(text) else None
    hit = _path_keys.get((text, cwd))
    if hit is not None:
        return hit
    absolute = os.path.abspath(text)
    low = os.path.normcase(absolute)
    key = None
    for base in roots:
        cmp = os.path.normcase(base)
        if low == cmp:
            key = "."
            break
        if low.startswith(cmp.rstrip("\\/") + os.sep):
            key = absolute[len(base.rstrip("\\/")) :].lstrip("\\/").replace("\\", "/")
            break
    if key is None:
        key = absolute.replace("\\", "/")
    if len(_path_keys) >= _CACHE_MAX:
        _path_keys.clear()
    _path_keys[(text, cwd)] = key
    return key


# ----------------------------------------------------------------------------------------- sqlite3


def _params_wire(params):
    """Bound parameters as a wire value (lists and tuples are the same thing to SQL)."""
    if params is None:
        return None
    if isinstance(params, tuple):
        params = list(params)
    (value,), _ = fast_wire.encode_many([params])
    return value


def _mem_row_cursor(names, values):
    """A real cursor over an in-memory query with these column names, for building row objects."""
    conn = _originals["sqlite3.connect"](":memory:")
    cols = ", ".join('? AS "%s"' % str(n).replace('"', '""') for n in names)
    cur = conn.cursor()
    cur.execute("SELECT " + cols, list(values) if values else [None] * len(names))
    return conn, cur


def _is_scratch(name, uri):
    """Whether this sqlite3 database is private scratch space: in memory, or a file in the temp folder."""
    try:
        name = os.fspath(name)
    except TypeError:
        return False
    if isinstance(name, bytes):
        name = os.fsdecode(name)
    if name in ("", ":memory:"):
        return True
    if uri and name.startswith("file:"):
        path, _, query = name[5:].partition("?")
        if path == ":memory:" or "mode=memory" in query:
            return True
        from urllib.parse import unquote

        path = unquote(path)
        if path.startswith("//"):
            path = path[2:].split("/", 1)[-1] if not path.startswith("///") else path[3:]
            path = path if re.match(r"^[A-Za-z]:", path) else "/" + path.lstrip("/")
        elif re.match(r"^/[A-Za-z]:", path):
            path = path[1:]
        name = path
    return under_temp(name)


def _split_script(sqlite3, script):
    """The statements of a script, one by one (the way SQLite itself finds where a statement ends)."""
    out, buf = [], ""
    for piece in script.split(";"):
        buf += piece + ";"
        if sqlite3.complete_statement(buf):
            if _COMMENT.sub(" ", buf).strip(" ;\r\n\t"):  # not just separators and comments
                out.append(buf.strip())
            buf = ""
    if _COMMENT.sub(" ", buf).strip(" ;\r\n\t"):
        out.append(buf.strip())
    return out


def log_sql_writes(log, meth, sql, params):
    """List what a statement that just ran changed: one entry per statement (reads and transaction
    control are not listed), one per row for ``executemany``, one per statement of an ``executescript``."""
    if meth == "executescript":
        import sqlite3

        for one in _split_script(sqlite3, sql if isinstance(sql, str) else str(sql)):
            if sql_kind(one) == "write":
                log.add("sql", normalize_sql(one), fast_wire.digest([]))
        return
    if sql_kind(sql) != "write":
        return
    key = normalize_sql(sql)
    if meth == "executemany":
        for row in params or ():
            log.add("sql", key, fast_wire.digest(row))
    else:
        log.add("sql", key, fast_wire.digest([] if params is None else params))


def patch_sqlite3(sqlite3):
    """Time sqlite3 calls, record or replay their answers, list their writes. Safe to call twice."""
    if _originals.get("sqlite3"):
        return
    _originals["sqlite3"] = True
    base_connect = sqlite3.connect
    _originals["sqlite3.connect"] = base_connect
    conn_classes = {}
    cursor_classes = {}

    class CursorMixin:
        _fa_rows = None
        _fa_pos = 0
        _fa_stub = None
        _fa_grp = None

        def execute(self, sql, *rest):
            return _sql_call(self, "execute", super().execute, sql, rest)

        def executemany(self, sql, seq):
            return _sql_call(self, "executemany", super().executemany, sql, (seq,))

        def executescript(self, script):
            return _sql_call(self, "executescript", super().executescript, script, ())

        def _fa_timed(self, orig, *a):
            sink = io_sink
            if sink is None or self._fa_grp is None:
                return passthrough(orig, a, _NO_KWARGS)
            t0 = perf()
            try:
                return passthrough(orig, a, _NO_KWARGS)
            finally:
                try:
                    sink.add_time(self._fa_grp, perf() - t0)
                except Exception:
                    pass

        def fetchone(self):
            rows = self._fa_rows
            if rows is None:
                return self._fa_timed(super().fetchone)
            if self._fa_pos >= len(rows):
                return None
            self._fa_pos += 1
            return rows[self._fa_pos - 1]

        def fetchmany(self, *a, **k):
            rows = self._fa_rows
            if rows is None:
                return self._fa_timed(lambda *x: super(CursorMixin, self).fetchmany(*a, **k))
            size = a[0] if a else k.get("size", self.arraysize)
            out = rows[self._fa_pos : self._fa_pos + size]
            self._fa_pos += len(out)
            return list(out)

        def fetchall(self):
            rows = self._fa_rows
            if rows is None:
                return self._fa_timed(super().fetchall)
            out = rows[self._fa_pos :]
            self._fa_pos = len(rows)
            return list(out)

        def __iter__(self):
            return self

        def __next__(self):
            rows = self._fa_rows
            if rows is None:
                return super().__next__()
            if self._fa_pos >= len(rows):
                raise StopIteration
            self._fa_pos += 1
            return rows[self._fa_pos - 1]

        @property
        def description(self):
            if self._fa_stub is not None:
                return self._fa_stub["description"]
            return super().description

        @property
        def rowcount(self):
            if self._fa_stub is not None:
                return self._fa_stub["rowcount"]
            return super().rowcount

        @property
        def lastrowid(self):
            if self._fa_stub is not None:
                return self._fa_stub["lastrowid"]
            return super().lastrowid

    def cursor_class(base):
        cls = cursor_classes.get(base)
        if cls is None:
            if issubclass(base, CursorMixin):
                cls = base
            else:
                cls = type("Cursor", (CursorMixin, base), {"__module__": base.__module__})
            cursor_classes[base] = cls
        return cls

    class ConnectionMixin:
        _fa_scratch = False

        def cursor(self, factory=None):
            return super().cursor(cursor_class(factory or sqlite3.Cursor))

        def execute(self, sql, *rest):
            return self.cursor().execute(sql, *rest)

        def executemany(self, sql, seq):
            return self.cursor().executemany(sql, seq)

        def executescript(self, script):
            cur = self.cursor()
            cur.executescript(script)
            return cur

    def conn_class(base):
        cls = conn_classes.get(base)
        if cls is None:
            if issubclass(base, ConnectionMixin):
                cls = base
            else:
                cls = type("Connection", (ConnectionMixin, base), {"__module__": base.__module__})
            conn_classes[base] = cls
        return cls

    def _log_writes(log, meth, sql, params):
        log_sql_writes(log, meth, sql, params)

    def _sql_call(cursor, meth, orig, sql, rest):
        scratch = getattr(cursor.connection, "_fa_scratch", False)
        if guard is not None and not scratch:
            touch("sql")
        w = world
        if w is not None and not scratch:
            return _closed_sql(w, cursor, meth, sql, rest)
        st = _ctx.get()
        if scratch or (st is not None and st.replay):
            st = None  # private scratch space is not the outside world: not recorded
        sink = io_sink
        log = wlog if not scratch else None
        if getattr(tls, "busy", False) or (st is not None and st.busy) or (st is None and sink is None and log is None):
            return passthrough(orig, (sql,) + rest, _NO_KWARGS)
        cursor._fa_rows = None
        cursor._fa_stub = None
        params = rest[0] if rest else None
        if (st is not None or log is not None) and meth == "executemany" and params is not None:
            if not isinstance(params, (list, tuple)):
                params = list(params)
                rest = (params,)
        tls.busy = True
        t0 = perf()
        try:
            out = passthrough(orig, (sql,) + rest, _NO_KWARGS)
        finally:
            dt = perf() - t0
            tls.busy = False
        if sink is not None:
            try:
                cursor._fa_grp = sink.hit(
                    "sql",
                    normalize_sql(sql),
                    dt,
                    sys._getframe(1),
                    None if meth == "executemany" else (sql, params),
                    (sql, None if meth == "executemany" else params),
                )
            except Exception:
                pass
        if st is not None:
            try:
                _record_sql(cursor, st, meth, sql, params, normalize_sql(sql))
            except Exception:
                pass
        if log is not None:
            try:
                _log_writes(log, meth, sql, params)
            except Exception:
                pass
        return out

    def _record_sql(cursor, st, meth, sql, params, key):
        rows = None
        names = None
        if meth != "executescript":
            desc = CursorMixin.description.fget(cursor)
            if desc is not None:
                names = [d[0] for d in desc]
                factory = cursor.row_factory
                cursor.row_factory = None
                try:
                    raw = [tuple(r) for r in cursor.fetchall()]
                finally:
                    cursor.row_factory = factory
                rows = raw
                if factory is not None:
                    conn, mem = _mem_row_cursor(names, raw[0] if raw else None)
                    try:
                        cursor._fa_rows = [factory(mem, r) for r in raw]
                    finally:
                        mem.close()
                        conn.close()
                else:
                    cursor._fa_rows = list(raw)
                cursor._fa_pos = 0
        # (keys in sorted order: such a dict travels as a plain JSON object)
        # Recorder.add encodes the request once. Double-encoding bytes or tagged rows
        # would make them impossible to match against the original call.
        request = {"many": meth == "executemany", "params": list(params) if isinstance(params, tuple) else params, "sql": str(sql)}
        response = {
            "description": names,
            "lastrowid": CursorMixin.lastrowid.fget(cursor),
            "rowcount": CursorMixin.rowcount.fget(cursor),
            "rows": rows,
        }
        st.add("sql", key, request, response)

    def _decode_row(r):
        """A recorded row is a tagged tuple; a plain list of cells is accepted too."""
        if isinstance(r, dict):
            return tuple(fast_wire.decode(r))
        return tuple(fast_wire.decode(c) for c in r)

    def _closed_sql(w, cursor, meth, sql, rest):
        """A statement on a database that is outside: answered from the case, or refused."""
        params = rest[0] if rest else None
        if meth == "executemany" and params is not None and not isinstance(params, (list, tuple)):
            params = list(params)
        key = normalize_sql(sql)
        want = _params_wire(params) if w.stubbed else None
        dumps = fast_wire.dumps

        def same(e):
            req = e.get("request") or {}
            if req.get("sql") != str(sql) or bool(req.get("many")) != (meth == "executemany"):
                return False
            bound = req.get("params")
            if meth != "executemany" and bound in (None, []) and want in (None, []):
                return True
            return dumps(bound) == dumps(want)

        e = w.claim("sql", key, same)
        if e is None:
            w.refuse("sql", key)
            raise sqlite3.OperationalError("unable to open database file")
        response = e.get("response") or {}
        names = response.get("description")
        rows = [_decode_row(r) for r in (response.get("rows") or [])]
        factory = cursor.row_factory
        if factory is not None and names is not None:
            conn, mem = _mem_row_cursor(names, rows[0] if rows else None)
            try:
                rows = [factory(mem, r) for r in rows]
            finally:
                mem.close()
                conn.close()
        cursor._fa_rows = rows if names is not None else None
        cursor._fa_pos = 0
        cursor._fa_stub = {
            "description": None if names is None else tuple((n, None, None, None, None, None, None) for n in names),
            "rowcount": response.get("rowcount", -1),
            "lastrowid": response.get("lastrowid"),
        }
        return cursor

    def connect(*a, **k):
        if len(a) > 5:
            return passthrough(base_connect, a, k)
        name = a[0] if a else k.get("database", "")
        scratch = _is_scratch(name, bool(k.get("uri", False)) or (len(a) > 7 and bool(a[7])))
        w = world
        k = dict(k)
        k["factory"] = conn_class(k.get("factory") or sqlite3.Connection)
        if w is not None and not scratch:
            shown = path_key(name) if isinstance(name, (str, bytes, os.PathLike)) else str(name)
            if not w.stubbed:
                w.refuse("sql", "CONNECT " + shown)
                raise sqlite3.OperationalError("unable to open database file")
            # a stand-in: every statement still has to be answered from the case
            k.pop("database", None)
            k.pop("uri", None)
            k["check_same_thread"] = False
            conn = passthrough(base_connect, (":memory:",) + a[1:], k)
            conn._fa_scratch = False
            return conn
        sink = io_sink
        if sink is None or getattr(tls, "busy", False):
            conn = passthrough(base_connect, a, k)
            conn._fa_scratch = scratch
            return conn
        tls.busy = True
        t0 = perf()
        try:
            conn = passthrough(base_connect, a, k)
        finally:
            dt = perf() - t0
            tls.busy = False
            try:
                shown = os.fspath(name) if name else name
                sink.hit("sql", "CONNECT sqlite3", dt, sys._getframe(1), None, ("sqlite3.connect(%r)" % (shown,), None))
            except Exception:
                pass
        conn._fa_scratch = scratch
        return conn

    functools.update_wrapper(connect, base_connect)
    connect._fa_hook = True
    sqlite3.connect = connect
    dbapi2 = getattr(sqlite3, "dbapi2", None)
    if dbapi2 is not None:
        dbapi2.connect = connect


# ------------------------------------------------------------------------------------- http.client


class _FakeSock:
    """Just enough socket for HTTPResponse to read a canned answer."""

    def __init__(self, raw):
        self.raw = raw

    def makefile(self, *a, **k):
        return io.BytesIO(self.raw)


def _scheme_host(conn, hc):
    https = isinstance(conn, getattr(hc, "HTTPSConnection", ()))
    scheme = "https" if https else "http"
    host = conn.host
    if ":" in host and not host.startswith("["):
        host = "[" + host + "]"
    return scheme, host, conn.port, (443 if https else 80)


_NO_BODY_METHODS = ("GET", "HEAD", "OPTIONS")


def patch_http_client(hc):
    """Time http.client requests, record or replay their answers, list their writes. Safe to call twice."""
    if _originals.get("http.client"):
        return
    _originals["http.client"] = True
    Conn, Resp = hc.HTTPConnection, hc.HTTPResponse
    o_put, o_end, o_get, o_send, o_connect = Conn.putrequest, Conn.endheaders, Conn.getresponse, Conn.send, Conn.connect
    o_close = Conn.close
    o_read, o_read1, o_readinto = Resp.read, Resp.read1, Resp.readinto
    Secure = getattr(hc, "HTTPSConnection", None)
    o_sconnect = Secure.connect if Secure is not None else None

    def putrequest(self, method, url, *a, **k):
        if guard is not None:
            touch("http")
        st = _ctx.get()
        sink = io_sink
        log = wlog
        w = world
        if st is None and sink is None and w is None and log is None:
            return passthrough(o_put, (self, method, url) + a, k)
        self._fa_pending = None
        t0 = perf()
        try:
            return passthrough(o_put, (self, method, url) + a, k)
        finally:
            dt = perf() - t0
            try:
                scheme, host, port, default = _scheme_host(self, hc)
                if "://" in url:
                    from urllib.parse import urlsplit

                    parts = urlsplit(url)
                    path, full = parts.path or "/", url
                    scheme, host = parts.scheme or scheme, parts.hostname or host
                else:
                    path = url
                    full = "%s://%s%s%s" % (scheme, host, "" if port == default else ":%d" % port, url)
                key = normalize_url(method, scheme, host, path)
                self._fa_req = (method, full, key)
                self._fa_grp = None
                if sink is not None:
                    self._fa_grp = sink.hit(
                        "http", key, dt + getattr(self, "_fa_pend", 0.0), sys._getframe(1), full, ("%s %s" % (method, full), None)
                    )
                    self._fa_pend = 0.0
                if st is not None or w is not None or (log is not None and str(method).upper() not in _NO_BODY_METHODS):
                    self._fa_pending = [key, hashlib.sha256(), False, True]
            except Exception:
                self._fa_req = None

    def _timed(self, orig, *a, **k):
        grp, sink = getattr(self, "_fa_grp", None), io_sink
        if sink is None:
            return passthrough(orig, (self,) + a, k)
        t0 = perf()
        try:
            return passthrough(orig, (self,) + a, k)
        finally:
            dt = perf() - t0
            try:
                if grp is not None:
                    sink.add_time(grp, dt)
                else:
                    self._fa_pend = getattr(self, "_fa_pend", 0.0) + dt
            except Exception:
                pass

    def _claim(conn, complete=False):
        """Check the destination before sending. Consume only after all request bytes are known."""
        w = world
        req = getattr(conn, "_fa_req", None)
        if req is None:
            w.refuse("network", "%s:%s" % (conn.host, conn.port))
        else:
            method, full, key = req
            def same(effect):
                recorded = effect.get("request") or {}
                if recorded.get("url") != full or recorded.get("method", method) != method:
                    return False
                if not complete:
                    return True
                digest = _body_digest(conn)
                expected = recorded.get("body_sha256")
                if "body_sha256" not in recorded and method in _NO_BODY_METHODS:
                    expected = hashlib.sha256().hexdigest()
                return digest is not None and digest == expected

            e = w.claim("http", key, same, consume=complete)
            if e is not None:
                if complete:
                    w.pending_http.discard(conn)
                return e
            w.refuse("http", key)
        raise ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")

    def _stand_in(conn):
        """A connection answered from a recording has no server, but code on top of ``http.client`` (urllib3, so
        requests) looks at ``conn.sock``: give it one end of a pair of sockets that lead nowhere."""
        if getattr(conn, "sock", 1) is None:
            import socket

            near, far = socket.socketpair()
            conn.sock = near
            conn._fa_far_end = far

    def endheaders(self, *a, **k):
        return _timed(self, o_end, *a, **k)

    def connect(self):
        if world is not None:
            _claim(self)
            _stand_in(self)
            return None
        if getattr(tls, "in_http", False):
            return passthrough(o_connect, (self,), _NO_KWARGS)
        tls.in_http = True
        try:
            return _timed(self, o_connect)
        finally:
            tls.in_http = False

    def sconnect(self):
        if world is not None:
            _claim(self)
            _stand_in(self)
            return None
        return passthrough(o_sconnect, (self,), _NO_KWARGS)

    def _hash_body(self, data):
        """Feed what is sent into the request's body digest (the bytes after the header block)."""
        pending = self._fa_pending
        if pending is None:
            return
        if isinstance(data, str):
            data = data.encode("iso-8859-1", "replace")
        if not isinstance(data, (bytes, bytearray, memoryview)):
            pending[3] = False
            pending[1].update(b"<stream>")  # a file or an iterator: the body itself cannot be read again
            return
        if not pending[2]:
            at = bytes(data).find(b"\r\n\r\n")
            if at < 0:
                return
            pending[2] = True
            data = bytes(data)[at + 4 :]
        pending[1].update(bytes(data))

    def _body_digest(conn):
        pending = getattr(conn, "_fa_pending", None)
        return pending[1].hexdigest() if pending and pending[2] and pending[3] else None

    def send(self, data):
        if getattr(self, "_fa_pending", None) is not None:
            try:
                _hash_body(self, data)
            except Exception:
                self._fa_pending[3] = False
        if world is not None:
            _claim(self)
            world.pending_http.add(self)
            _stand_in(self)
            return None
        return passthrough(o_send, (self, data), _NO_KWARGS)

    def _log_request(self):
        pending = getattr(self, "_fa_pending", None)
        log = wlog
        if pending is not None and log is not None and pending[0].split(" ", 1)[0] not in _NO_BODY_METHODS:
            self._fa_pending = None
            log.add("http", pending[0], fast_wire.digest(pending[1].hexdigest()))

    def getresponse(self):
        w = world
        req = getattr(self, "_fa_req", None)
        if w is not None:
            e = _claim(self, complete=True)
            return _replay_response(self, e, req)
        digest = _body_digest(self)
        _log_request(self)
        st = _ctx.get()
        if st is None or st.replay or req is None or st.busy:
            resp = _timed(self, o_get)
            resp._fa_grp = getattr(self, "_fa_grp", None)
            return resp
        resp = _timed(self, o_get)
        resp._fa_grp = getattr(self, "_fa_grp", None)
        try:
            _record_response(self, st, req, resp, digest)
        except Exception:
            pass
        return resp

    def close(self):
        try:
            _log_request(self)
        except Exception:
            pass
        return passthrough(o_close, (self,), _NO_KWARGS)

    def _record_response(conn, st, req, resp, digest):
        method, full, key = req
        body = o_read(resp)
        resp.chunked = False
        resp.length = len(body)
        resp.fp = io.BytesIO(body)
        request = {"body_sha256": digest, "method": method, "url": full}
        response = {
            "body": body,
            "headers": [[k, v] for k, v in resp.getheaders()],
            "reason": resp.reason,
            "status": resp.status,
        }
        st.add("http", key, request, response)

    def _replay_response(conn, e, req):
        method = req[0] if req else "GET"
        response = e.get("response") or {}
        body = fast_wire.decode(response.get("body")) or b""
        head = ["HTTP/1.1 %d %s" % (response.get("status", 200), response.get("reason") or "")]
        for k, v in response.get("headers") or []:
            if k.lower() not in ("content-length", "transfer-encoding", "connection"):
                head.append("%s: %s" % (k, v))
        head.append("Content-Length: %d" % len(body))
        head.append("Connection: close")
        raw = ("\r\n".join(head) + "\r\n\r\n").encode("latin-1", "replace") + body
        resp = Resp(_FakeSock(raw), method=conn._method)
        resp.begin()
        conn._HTTPConnection__state = hc._CS_IDLE
        conn._HTTPConnection__response = None
        conn._fa_req = None
        conn._fa_pending = None
        return resp

    def read(self, *a, **k):
        return _timed(self, o_read, *a, **k)

    def read1(self, *a, **k):
        return _timed(self, o_read1, *a, **k)

    def readinto(self, *a, **k):
        return _timed(self, o_readinto, *a, **k)

    for fn in (putrequest, endheaders, connect, sconnect, send, getresponse, close, read, read1, readinto):
        fn._fa_hook = True
    Conn.putrequest, Conn.endheaders, Conn.connect, Conn.send, Conn.getresponse, Conn.close = (
        putrequest,
        endheaders,
        connect,
        send,
        getresponse,
        close,
    )
    if Secure is not None and "connect" in Secure.__dict__:
        Secure.connect = sconnect
    Resp.read, Resp.read1, Resp.readinto = read, read1, readinto
