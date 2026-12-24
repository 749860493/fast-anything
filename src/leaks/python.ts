// A private executable script, independent of the project's Python packages.
export const pythonProbe: string = String.raw`import gc
import json
import os
from pathlib import Path
import runpy
import sys
import threading
import time
import tracemalloc

root = Path.cwd().resolve()
probe = Path(__file__).resolve()
folder = Path(os.environ.pop("FAST_LEAK_DIR", ""))
if not folder.is_absolute() or not folder.is_dir():
    os._exit(1)
folder = folder.resolve()
if sys.path and Path(sys.path[0]).resolve() == folder:
    del sys.path[0]
cap = 256 * 1024 * 1024


class ProbeError(Exception):
    pass


class Unstable(Exception):
    pass


def send(name, data):
    tmp = folder / (name + ".tmp")
    tmp.write_text(json.dumps(data, allow_nan=False), encoding="utf-8")
    os.replace(tmp, folder / name)


def resident_reader():
    # Current resident bytes. ru_maxrss would report a high-water mark.
    if sys.platform.startswith("linux"):
        def linux():
            with open("/proc/self/statm", "rb") as stats:
                return int(stats.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")
        return linux
    if sys.platform == "win32":
        import ctypes as c

        class Counters(c.Structure):
            _fields_ = [("cb", c.c_ulong), ("faults", c.c_ulong),
                        ("peak", c.c_size_t), ("working", c.c_size_t),
                        ("rest", c.c_size_t * 6)]

        kernel = c.WinDLL("kernel32")
        kernel.GetCurrentProcess.restype = c.c_void_p
        handle = c.c_void_p(kernel.GetCurrentProcess())

        def windows():
            mem = Counters()
            mem.cb = c.sizeof(mem)
            if kernel.K32GetProcessMemoryInfo(handle, c.byref(mem), mem.cb):
                return mem.working
        return windows
    return lambda: None


def rss():
    try:
        return resident()
    except (AttributeError, OSError, ValueError, IndexError):
        return None


def allowed(path):
    rel = path.relative_to(root)
    if any(p.lower() in ("..", ".venv", "node_modules") for p in rel.parts):
        return False
    return not any(c in "\\:" or ord(c) < 32 for c in rel.as_posix())


def project_file(filename):
    try:
        path = root / filename
        if not allowed(path):
            return None
        path = path.resolve(strict=True)
        if path != probe and allowed(path) and path.is_file():
            return path.relative_to(root).as_posix()
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def live_sites():
    totals = {}
    paths = {}
    for stat in tracemalloc.take_snapshot().statistics("lineno"):
        site = stat.traceback[-1]
        if site.lineno <= 0 or site.filename.startswith("<"):
            continue
        if site.filename not in paths:
            paths[site.filename] = project_file(site.filename)
        name = paths[site.filename]
        if name:
            key = name, site.lineno
            totals[key] = totals.get(key, 0) + stat.size
    return totals


def start_trace():
    global marker
    tracemalloc.start(1)
    # A reset or a stop/restart would make the checkpoints incomparable.
    marker = bytes(1024)


def heap():
    if not tracemalloc.is_tracing():
        raise ProbeError
    return tracemalloc.get_traced_memory()[0]


def check_limit(limit):
    if heap() > limit:
        gc.collect()
        if heap() > limit:
            raise ProbeError


def checkpoint(seq, final, baseline):
    gc.collect()
    if tracemalloc.get_object_traceback(marker) is None:
        raise ProbeError
    if baseline is None:
        # Keep project totals only. Release the raw snapshot before sampling.
        initial = live_sites()
        gc.collect()
        baseline = (initial, heap() + cap)
    initial, limit = baseline
    check_limit(limit)
    reply = dict(seq=seq, bytes=heap(), rss=rss(), sites=[])
    if final:
        for (file, line), size in live_sites().items():
            growth = size - initial.get((file, line), 0)
            if growth > 0:
                reply["sites"].append(dict(file=file, line=line, bytes=growth))
        reply["sites"].sort(key=lambda s: (-s["bytes"], s["file"], s["line"]))
        del reply["sites"][8:]
    send("reply-%d.json" % seq, reply)
    return baseline


def poll():
    expected = 0
    baseline = None
    while True:
        time.sleep(0.04)
        try:
            with (folder / ("request-%d.json" % expected)).open("rb") as stream:
                data = stream.read(1025)
            if len(data) > 1024:
                continue
            request = json.loads(data)
        except (OSError, ValueError, RecursionError):
            continue
        if not isinstance(request, dict):
            continue
        seq, final = request.get("seq"), request.get("final")
        if type(seq) is not int or seq != expected or type(final) is not bool:
            continue
        try:
            baseline = checkpoint(seq, final, baseline)
        except Exception:
            send("failed.json", {"error": "probe"})
            os._exit(1)
        expected += 1
        if final:
            return


def project_paths():
    # Editable installs and PYTHONPATH can point to the original checkout.
    # Resolve imports from a conventional src layout in the private copy.
    sys.path.insert(0, str(root))
    src = root / "src"
    if src.is_dir() and src.resolve() == src:
        sys.path.insert(0, str(src))
        return src
    return root


def service(args):
    as_module = args[0] == "-m"
    sys.argv = args[1:] if as_module else args
    project_paths()
    if not as_module and not getattr(sys.flags, "safe_path", False):
        sys.path.insert(0, str(Path(args[0]).resolve().parent))
    start_trace()
    threading.Thread(target=poll, daemon=True).start()
    if as_module:
        runpy.run_module(sys.argv[0], run_name="__main__", alter_sys=True)
    else:
        runpy.run_path(args[0], run_name="__main__")


def load_job():
    with (folder / "job.json").open("rb") as handle:
        raw = handle.read(136 * 1024 + 1)
    if len(raw) > 136 * 1024:
        raise ProbeError
    job = json.loads(raw)
    file, name = job["file"], job["name"]
    rows, iterations = job["inputs"], job["iterations"]
    if (not isinstance(file, str) or Path(file).anchor or ".." in Path(file).parts
            or not file.endswith(".py") or not project_file(file)
            or not isinstance(name, str) or not name.isidentifier()
            or not isinstance(rows, list) or not 1 <= len(rows) <= 16
            or not all(isinstance(row, list) and len(row) <= 32 for row in rows)
            or type(iterations) is not int or not 1 <= iterations <= 1000 // len(rows)):
        raise ProbeError
    encoded = [json.dumps(row, ensure_ascii=False, allow_nan=False,
                          separators=(",", ":")).encode("utf-8") for row in rows]
    if len(set(encoded)) != len(rows) or 1 + sum(len(row) + 1 for row in encoded) > 128 * 1024:
        raise ProbeError
    return root / file, name, encoded, iterations


def digest(value):
    import hashlib
    # Reject lossy conversions such as integer keys and tuple-to-list coercion.
    nodes = 100000
    chars = 1024 * 1024

    def check(item, depth):
        nonlocal nodes, chars
        nodes -= 1
        if nodes < 0 or depth > 64:
            raise ValueError
        if type(item) is str:
            chars -= len(item)
            if chars < 0:
                raise ValueError
        elif type(item) is list:
            for entry in item:
                check(entry, depth + 1)
        elif type(item) is dict:
            for key, entry in item.items():
                if type(key) is not str:
                    raise ValueError
                check(key, depth + 1)
                check(entry, depth + 1)
        elif item is not None and type(item) not in (int, float, bool):
            raise ValueError

    check(value, 0)
    output = hashlib.sha256()
    remaining = 1024 * 1024
    encoder = json.JSONEncoder(ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    for chunk in encoder.iterencode(value):
        chunk = chunk.encode("utf-8")
        remaining -= len(chunk)
        if remaining < 0:
            raise ValueError
        output.update(chunk)
    return output.digest()


def function():
    status = "probe"
    try:
        import asyncio
        import importlib.util
        import inspect

        path, name, rows, iterations = load_job()
        src = project_paths()
        sys.argv = [str(path)]
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        status = "target"
        parts = path.relative_to(src if path.is_relative_to(src) else root).with_suffix("").parts
        module_name = ".".join(parts[:-1] if len(parts) > 1 and parts[-1] == "__init__" else parts)
        spec = importlib.util.spec_from_file_location(module_name, path)
        module = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = module
        spec.loader.exec_module(module)
        target = getattr(module, name)
        expected = {}

        def batch(limit):
            for _ in range(iterations):
                for row in rows:
                    result = target(*json.loads(row))
                    if inspect.isawaitable(result):
                        result = loop.run_until_complete(result)
                    fingerprint = digest(result)
                    del result
                    if expected.setdefault(row, fingerprint) != fingerprint:
                        raise Unstable
                    check_limit(limit)

        status = "probe"
        start_trace()
        baseline = None
        for seq in range(11):
            status = "target"
            batch(baseline[1] if baseline else heap() + cap)
            status = "probe"
            baseline = checkpoint(seq, seq == 10, baseline)
        send("results.json", [expected[row].hex() for row in rows])
        return 0
    except Unstable:
        status = "unstable"
    except ProbeError:
        status = "probe"
    except BaseException:
        pass
    send("failed.json", {"error": status})
    return 1


if __name__ == "__main__":
    try:
        resident = resident_reader()
    except (ImportError, AttributeError, OSError):
        resident = lambda: None
    if len(sys.argv) > 1:
        service(sys.argv[1:])
    else:
        # Only the private response files carry information out of a function job.
        with open(os.devnull, "wb") as silent:
            os.dup2(silent.fileno(), 1)
            os.dup2(silent.fileno(), 2)
        os._exit(function())
`;
