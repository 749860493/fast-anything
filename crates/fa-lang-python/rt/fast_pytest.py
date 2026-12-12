"""fast-anything pytest plugin: gives the probe the duration and outcome of every test.

Loaded with ``-p fast_pytest`` (through PYTEST_ADDOPTS). Does nothing when no probe runs in this process.
Standard library only.
"""

import os

_state = {}
_skip = [False]
_root = [None]


def pytest_configure(config):
    # with pytest-xdist the controller sees every report too: only the workers (and a plain run) count
    dist = getattr(config.option, "dist", "no")
    _skip[0] = dist not in (None, "no") and not hasattr(config, "workerinput")
    _root[0] = str(getattr(config, "rootpath", None) or getattr(config, "rootdir", None) or os.getcwd())


def pytest_runtest_logreport(report):
    if _skip[0]:
        return
    entry = _state.setdefault(report.nodeid, {"duration": 0.0, "outcome": "passed"})
    entry["duration"] += float(getattr(report, "duration", 0.0) or 0.0)
    if report.when == "setup":
        if report.failed:
            entry["outcome"] = "error"
        elif report.skipped:
            entry["outcome"] = "skipped"
    elif report.when == "call":
        if report.failed:
            entry["outcome"] = "failed"
        elif report.skipped:
            entry["outcome"] = "skipped"
    elif report.when == "teardown" and report.failed and entry["outcome"] in ("passed", "skipped"):
        entry["outcome"] = "error"


def pytest_runtest_logfinish(nodeid, location):
    entry = _state.pop(nodeid, None)
    if entry is None:
        return
    try:
        import fast_probe

        # the test's file as pytest names it (relative to its root folder), made whole for the probe, which
        # gives it relative to the project root
        where = location[0] if location else nodeid.split("::", 1)[0]
        fast_probe.record_test(nodeid, entry["duration"], entry["outcome"], os.path.join(_root[0] or "", where))
    except Exception:
        pass
