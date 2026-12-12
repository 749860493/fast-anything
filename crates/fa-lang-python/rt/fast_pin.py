"""The pinned world: the same clock and the same "random" numbers on every run.

Two programs are only comparable when nothing they cannot control leaks into their answers. This file
makes the clock and the randomness a function of a pin, ``(clock_ms, seed)``:

  * ONE virtual clock. ``time.time`` gives the pinned instant, ``time.monotonic`` (and the other timers)
    give 1000 s plus the same advance. The clock moves only when code waits: ``time.sleep(d)`` returns at
    once and moves it by ``d``. ``datetime.now()``, ``today()`` and ``time.localtime()`` read it too.
    ``asyncio`` runs on loops that never really wait for a timer: they move the clock instead.
  * ONE random stream per call, made from the seed: the ``random`` module, ``random.Random()`` without a
    seed, ``SystemRandom``, ``os.urandom``, ``secrets``, ``uuid``, ``tempfile`` names and ``numpy.random``.
    A generator with an explicit seed is never touched.

``install`` puts the pin in place (once, before the program's own modules are imported); ``begin_call``
puts the clock and the streams back to the start of the pin. ``install_random`` does only the random part
(for a seeded run, where the clock must stay real).

What is NOT pinned: C code that reads the operating-system clock or entropy itself (``time.clock_gettime``,
``os.stat`` times, ``ssl.RAND_bytes``, a database ``now()``), thread and process ids, ``id()``, and waits on
real threads or sockets (they take real time; a timer next to them fires as soon as nothing is ready).
"""

import os
import sys
import time
import types

DEFAULT_CLOCK_MS = 1_700_000_000_000
DEFAULT_SEED = 0
MONOTONIC_ORIGIN_NS = 1000 * 10**9

_TIMERS = (
    "monotonic",
    "monotonic_ns",
    "perf_counter",
    "perf_counter_ns",
    "process_time",
    "process_time_ns",
    "thread_time",
    "thread_time_ns",
)

# The real clocks, saved before anything is patched: the harness measures itself with these.
REAL = types.SimpleNamespace(
    time=time.time,
    time_ns=time.time_ns,
    sleep=time.sleep,
    perf_counter=time.perf_counter,
    monotonic=time.monotonic,
    monotonic_ns=time.monotonic_ns,
    perf_counter_ns=time.perf_counter_ns,
    process_time=time.process_time,
    localtime=time.localtime,
    gmtime=time.gmtime,
    ctime=time.ctime,
    asctime=time.asctime,
    strftime=time.strftime,
)
# A copy of the time module as it was, for the few standard modules whose thread waits count time with
# ``time.monotonic()`` (they must not run on the virtual clock).
_REAL_TIME_MODULE = types.ModuleType("time")
_REAL_TIME_MODULE.__dict__.update({k: v for k, v in vars(time).items() if not k.startswith("__")})

_session = [DEFAULT_CLOCK_MS, DEFAULT_SEED]  # the pin of the session: what a call without a pin of its own gets
_state = {"clock": False, "random": False}


# ------------------------------------------------------------------------------------------ the clock


class _Clock:
    """The virtual clock: the pinned instant plus how far waiting has moved it, in nanoseconds."""

    def __init__(self):
        import _thread

        self.lock = _thread.allocate_lock()
        self.base_ns = DEFAULT_CLOCK_MS * 1_000_000
        self.adv_ns = 0

    def reset(self, clock_ms):
        with self.lock:
            self.base_ns = int(clock_ms) * 1_000_000
            self.adv_ns = 0

    def advance(self, ns):
        with self.lock:
            self.adv_ns += ns


_clock = _Clock()


def _wall_ns():
    return _clock.base_ns + _clock.adv_ns


def _wall():
    return (_clock.base_ns + _clock.adv_ns) / 1_000_000_000


def _mono_ns():
    return MONOTONIC_ORIGIN_NS + _clock.adv_ns


def _mono():
    return (MONOTONIC_ORIGIN_NS + _clock.adv_ns) / 1_000_000_000


def _sleep(seconds):
    """``time.sleep``: no waiting, the virtual clock moves by ``seconds``."""
    try:
        seconds = float(seconds)
    except (TypeError, ValueError):
        raise TypeError("'%s' object cannot be interpreted as an integer or float" % type(seconds).__name__) from None
    if seconds != seconds:
        raise ValueError("Invalid value NaN (not a number)")
    if seconds < 0:
        raise ValueError("sleep length must be non-negative")
    _clock.advance(-int(-seconds * 1_000_000_000 // 1))


def _install_clock():
    if _state["clock"]:
        return
    _state["clock"] = True
    # These modules count thread waits with the clock they imported: they must have it before it is
    # replaced, or a wait with a timeout would never end on a clock that stands still.
    for name in (
        "threading",
        "queue",
        "subprocess",
        "selectors",
        "socketserver",
        "sched",
        "concurrent.futures",
        "concurrent.futures._base",
        "asyncio",
    ):
        try:
            __import__(name)
        except ImportError:
            pass
    for name in ("concurrent.futures._base", "multiprocessing.connection"):
        module = sys.modules.get(name)
        if module is not None and getattr(module, "time", None) is time:
            module.time = _REAL_TIME_MODULE
    time.time = _wall
    time.time_ns = _wall_ns
    for name in _TIMERS:
        if hasattr(time, name):
            setattr(time, name, _mono_ns if name.endswith("_ns") else _mono)
    time.sleep = _sleep

    def localtime(secs=None):
        return REAL.localtime(_wall() if secs is None else secs)

    def gmtime(secs=None):
        return REAL.gmtime(_wall() if secs is None else secs)

    def ctime(secs=None):
        return REAL.ctime(_wall() if secs is None else secs)

    def asctime(t=None):
        return REAL.asctime(REAL.localtime(_wall()) if t is None else t)

    def strftime(fmt, t=None):
        return REAL.strftime(fmt, REAL.localtime(_wall()) if t is None else t)

    time.localtime, time.gmtime, time.ctime, time.asctime, time.strftime = localtime, gmtime, ctime, asctime, strftime
    _install_datetime()
    _install_asyncio()


# ------------------------------------------------------------------------------------------ datetime


def _is_stdlib_or_own(name, module):
    """Whether a module belongs to the standard library or to fast-anything: the sweep leaves them alone."""
    root = name.partition(".")[0]
    names = getattr(sys, "stdlib_module_names", None)
    if names is not None and root in names:
        return True
    path = getattr(module, "__file__", None)
    if not path:
        return True
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.abspath(path)
    if os.path.dirname(path) == here:
        return True
    if names is None:
        import sysconfig

        lib = sysconfig.get_paths().get("stdlib") or ""
        return bool(lib) and path.startswith(lib) and "site-packages" not in path and "dist-packages" not in path
    return False


def _install_datetime():
    import copyreg
    import datetime as dt

    real_date, real_datetime = dt.date, dt.datetime

    class _Meta(type):
        """Makes the fake classes accept real instances, as ``isinstance(x, datetime)`` always has."""

        def __instancecheck__(cls, obj):
            real = cls.__dict__.get("_fa_real")
            if real is not None:
                return isinstance(obj, real)
            return type.__instancecheck__(cls, obj)

        def __subclasscheck__(cls, sub):
            real = cls.__dict__.get("_fa_real")
            if real is not None:
                return issubclass(sub, real)
            return type.__subclasscheck__(cls, sub)

    class FakeDate(real_date, metaclass=_Meta):
        _fa_real = real_date

        @classmethod
        def today(cls):
            return cls.fromtimestamp(_wall_ns() // 1_000_000_000)

        def __repr__(self):
            text = real_date.__repr__(self)
            return "datetime." + text if type(self) is FakeDate else text

    class FakeDatetime(real_datetime, FakeDate):
        _fa_real = real_datetime

        @classmethod
        def now(cls, tz=None):
            secs, rest = divmod(_wall_ns(), 1_000_000_000)
            return cls.fromtimestamp(secs, tz).replace(microsecond=rest // 1000)

        @classmethod
        def today(cls):
            return cls.now()

        @classmethod
        def utcnow(cls):
            secs, rest = divmod(_wall_ns(), 1_000_000_000)
            return cls.fromtimestamp(secs, dt.timezone.utc).replace(tzinfo=None, microsecond=rest // 1000)

        def date(self):
            return FakeDate(self.year, self.month, self.day)

        def __repr__(self):
            text = real_datetime.__repr__(self)
            return "datetime." + text if type(self) is FakeDatetime else text

    for cls, name in ((FakeDate, "date"), (FakeDatetime, "datetime")):
        cls.__name__ = cls.__qualname__ = name  # pickle and repr find the class again under the real name
        cls.__module__ = "datetime"
    FakeDate.min, FakeDate.max = FakeDate(1, 1, 1), FakeDate(9999, 12, 31)
    FakeDatetime.min = FakeDatetime(1, 1, 1)
    FakeDatetime.max = FakeDatetime(9999, 12, 31, 23, 59, 59, 999999)

    def reduce_date(obj):
        return (FakeDate, real_date.__reduce__(obj)[1])

    def reduce_datetime(obj):
        return (FakeDatetime, real_datetime.__reduce__(obj)[1])

    # a date made before the pin is pickled and copied as the fake class, which is what the module now says
    copyreg.pickle(real_date, reduce_date)
    copyreg.pickle(real_datetime, reduce_datetime)
    try:
        import sqlite3

        for fake, real in ((FakeDate, real_date), (FakeDatetime, real_datetime)):
            adapter = getattr(sqlite3, "adapters", {}).get((real, sqlite3.PrepareProtocol))
            if adapter is not None:
                sqlite3.register_adapter(fake, adapter)
    except ImportError:
        pass
    # modules already imported hold the real classes: give them the fake ones
    for name, module in list(sys.modules.items()):
        if module is None or name in ("datetime", "_datetime", "_pydatetime") or _is_stdlib_or_own(name, module):
            continue
        table = getattr(module, "__dict__", None)
        if not isinstance(table, dict):
            continue
        for key, value in list(table.items()):
            if value is real_datetime:
                table[key] = FakeDatetime
            elif value is real_date:
                table[key] = FakeDate
    dt.date, dt.datetime = FakeDate, FakeDatetime


# ------------------------------------------------------------------------------------------ asyncio


class _VirtualSelector:
    """What an event loop waits with. It never really waits for a timer: when nothing is ready and a timer
    is due in ``timeout`` seconds, the virtual clock moves by that and the loop wakes at once. Waiting
    for nothing in particular (``timeout=None``) is a real wait, for a thread or a socket."""

    def __init__(self, inner):
        self._inner = inner

    def select(self, timeout=None):
        if timeout is None:
            return self._inner.select(None)
        ready = self._inner.select(0)
        if ready or timeout <= 0:
            return ready
        _clock.advance(-int(-timeout * 1_000_000_000 // 1))
        return []

    def __getattr__(self, name):
        return getattr(self._inner, name)


def new_virtual_loop():
    """A selector event loop on the virtual clock (the same on every platform)."""
    import asyncio
    import selectors

    loop = asyncio.SelectorEventLoop(_VirtualSelector(selectors.DefaultSelector()))
    loop._clock_resolution = 1e-9  # the clock is exact: a timer is due the moment the clock reaches it
    return loop


def _install_asyncio():
    import asyncio
    import asyncio.events as events

    events.new_event_loop = new_virtual_loop
    asyncio.new_event_loop = new_virtual_loop
    for name in ("BaseDefaultEventLoopPolicy", "_BaseDefaultEventLoopPolicy"):
        policy = getattr(events, name, None)
        if policy is not None:
            policy.new_event_loop = lambda self: new_virtual_loop()


# ------------------------------------------------------------------------------------------ randomness


def _derive(seed, label):
    """A 128-bit number that depends only on the seed and the label."""
    import hashlib

    digest = hashlib.sha256(("fast-anything-pin|%s|%s" % (seed, label)).encode("utf-8")).digest()
    return int.from_bytes(digest[:16], "big")


class _Stream:
    """The call's bytes: SHA-256 of the seed and a counter, read one after the other. ``read(4)`` twice
    gives what ``read(8)`` gives once, so how the program splits its requests changes nothing."""

    def __init__(self, seed):
        import _thread

        self.lock = _thread.allocate_lock()
        self.reset(seed)

    def reset(self, seed):
        with self.lock:
            self.seed = seed
            self.counter = 0
            self.rest = b""

    def save(self):
        with self.lock:
            return (self.counter, self.rest)

    def restore(self, saved):
        with self.lock:
            self.counter, self.rest = saved

    def read(self, n):
        import hashlib

        with self.lock:
            while len(self.rest) < n:
                block = hashlib.sha256(
                    ("fast-anything-bytes|%s|%d" % (self.seed, self.counter)).encode("utf-8")
                ).digest()
                self.counter += 1
                self.rest += block
            out, self.rest = self.rest[:n], self.rest[n:]
        return out


_stream = _Stream(DEFAULT_SEED)
_numpy_seeded = [False]


def _urandom(n):
    if not isinstance(n, int):
        raise TypeError("'%s' object cannot be interpreted as an integer" % type(n).__name__)
    if n < 0:
        raise ValueError("negative argument not allowed")
    return _stream.read(n)


def _seed_numpy():
    module = sys.modules.get("numpy.random")
    seed = getattr(module, "seed", None)
    if seed is not None:
        seed(_derive(_stream.seed, "numpy") % (2**32))


def install_random(seed=DEFAULT_SEED):
    """Pin every source of random numbers to ``seed``, and nothing else (the clock stays real)."""
    if not _state["random"]:
        _state["random"] = True
        import random

        _stream.reset(seed)
        original = random.Random.seed

        def reseed(self, a=None, version=2):
            if a is None:  # "seed me from the system": the stream stands in for the system
                a = int.from_bytes(_stream.read(32), "big")
            original(self, a, version)

        random.Random.seed = reseed
        random._urandom = _urandom
        os.urandom = _urandom
        if hasattr(os, "getrandom"):
            os.getrandom = lambda size, flags=0: _urandom(size)
        import uuid

        # the system's own time-based generator reads the real clock: use the one written in Python
        if getattr(uuid, "_generate_time_safe", None) is not None:
            uuid._generate_time_safe = None
        if hasattr(uuid, "_has_uuid_generate_time_safe"):
            uuid._has_uuid_generate_time_safe = False
        uuid._node = _derive(seed, "uuid-node") & ((1 << 48) - 1) | (1 << 40)  # not the machine's own address
        # numpy makes its own generators while it is imported: that must not move the call's stream
        after_import("numpy.random", _seed_numpy, keep_stream=True)
    reset_random(seed)


def reset_random(seed):
    """Start every random stream again from ``seed``."""
    import random

    _stream.reset(seed)
    random.seed(_derive(seed, "random"))
    uuid = sys.modules.get("uuid")
    if uuid is not None:
        for name in ("_last_timestamp", "_last_timestamp_v6", "_last_timestamp_v7"):
            if hasattr(uuid, name):
                setattr(uuid, name, None)  # the "never the same twice" memory of uuid1, uuid6, uuid7
        if hasattr(uuid, "_last_counter_v7"):
            uuid._last_counter_v7 = 0
    tempfile = sys.modules.get("tempfile")
    if tempfile is not None:
        tempfile._name_sequence = None  # the random names start again
    _seed_numpy()


# ------------------------------------------------------------------------------------------ after import


class _AfterLoader:
    """Runs the real loader, then the callbacks waiting for that module."""

    def __init__(self, loader, name, callbacks, keep_stream):
        self._loader = loader
        self._name = name
        self._callbacks = callbacks
        self._keep_stream = keep_stream

    def create_module(self, spec):
        return self._loader.create_module(spec)

    def exec_module(self, module):
        saved = _stream.save() if self._keep_stream else None
        try:
            self._loader.exec_module(module)
        finally:
            if saved is not None:
                _stream.restore(saved)
        for callback in list(self._callbacks):
            try:
                callback()
            except Exception:  # a failing hook must not break the program's import
                pass

    def __getattr__(self, name):
        return getattr(self._loader, name)


class _AfterFinder:
    """A ``sys.meta_path`` entry that wraps the loader of the modules somebody wants to hear about."""

    def __init__(self):
        self.waiting = {}  # module name -> (callbacks, whether the random stream must stand still while it loads)

    def find_spec(self, name, path=None, target=None):
        entry = self.waiting.get(name)
        if not entry:
            return None
        callbacks, keep_stream = entry
        for finder in sys.meta_path:
            if finder is self:
                continue
            find = getattr(finder, "find_spec", None)
            if find is None:
                continue
            spec = find(name, path, target)
            if spec is not None:
                if spec.loader is not None and hasattr(spec.loader, "exec_module"):
                    spec.loader = _AfterLoader(spec.loader, name, callbacks, keep_stream)
                return spec
        return None


_finder = _AfterFinder()


def after_import(name, callback, keep_stream=False):
    """Call ``callback()`` now when module ``name`` is imported already, else right after it is imported.
    With ``keep_stream`` the call's random stream is not moved by the import itself."""
    if name in sys.modules:
        callback()
        return
    if _finder not in sys.meta_path:
        sys.meta_path.insert(0, _finder)
    callbacks, keep = _finder.waiting.get(name, ([], False))
    callbacks.append(callback)
    _finder.waiting[name] = (callbacks, keep or keep_stream)


# ------------------------------------------------------------------------------------------ the pin


def is_installed():
    """Whether the pinned world is in place."""
    return _state["clock"]


def session_pin():
    """The pin calls get when they carry none of their own, as ``(clock_ms, seed)``."""
    return tuple(_session)


def warm_tempdir():
    """``tempfile`` draws a name to try out the temp folder the first time anyone asks for it. A harness does that
    once, now, so its first call draws the same names as every call after it. (A probe never does: it makes a
    file, and the program it watches must not feel it.)"""
    try:
        import tempfile

        tempfile.gettempdir()
    except Exception:
        pass


def install(clock_ms=None, seed=None):
    """Put the whole pinned world in place, and start the first call at its beginning. A pin that is None
    (or has no such field) means the default. Called again, it only changes the session pin."""
    _session[0] = DEFAULT_CLOCK_MS if clock_ms is None else int(clock_ms)
    _session[1] = DEFAULT_SEED if seed is None else int(seed)
    _install_clock()
    install_random(_session[1])
    begin_call()


def begin_call(pin=None):
    """Every call, and every bench run, starts here: the clock is at the pinned instant and every random
    stream starts again from the seed. ``pin`` is the call's own ``{"clock_ms": .., "seed": ..}``."""
    clock_ms, seed = _session
    if pin:
        if pin.get("clock_ms") is not None:
            clock_ms = int(pin["clock_ms"])
        if pin.get("seed") is not None:
            seed = int(pin["seed"])
    if _state["clock"]:
        _clock.reset(clock_ms)
    if _state["random"]:
        reset_random(seed)
