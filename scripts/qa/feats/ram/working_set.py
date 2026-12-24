"""Fresh-process diagnostic outside V4. No polling or changes to the export."""
import json
import runpy
import sys

runpy.run_path("export_graph.py", run_name="__main__")
numpy = sys.modules.get("numpy")

if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    class ProcessMemoryCounters(ctypes.Structure):
        _fields_ = [
            ("size", wintypes.DWORD),
            ("faults", wintypes.DWORD),
            ("peakWorkingSet", ctypes.c_size_t),
            ("workingSet", ctypes.c_size_t),
            ("peakPagedPool", ctypes.c_size_t),
            ("pagedPool", ctypes.c_size_t),
            ("peakNonPagedPool", ctypes.c_size_t),
            ("nonPagedPool", ctypes.c_size_t),
            ("commit", ctypes.c_size_t),
            ("peakCommit", ctypes.c_size_t),
        ]

    counters = ProcessMemoryCounters()
    counters.size = ctypes.sizeof(counters)
    if not ctypes.windll.kernel32.K32GetProcessMemoryInfo(
        ctypes.c_void_p(-1), ctypes.byref(counters), counters.size
    ):
        raise ctypes.WinError()
    peak = counters.peakWorkingSet
    commit = counters.peakCommit
else:
    import resource
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform != "darwin":
        peak *= 1024
    commit = None

print(json.dumps({
    "numpy": getattr(numpy, "__version__", None),
    "peakWorkingSet": peak,
    "peakCommit": commit,
}))
