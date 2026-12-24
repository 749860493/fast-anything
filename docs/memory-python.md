# Reducing Python peak memory

The [greenhouse example](../examples/v4-memory-python) calculates how much water twelve irrigation zones use over a week. Each three-hour cycle starts with 30 seconds at 35 mL/s and switches to 12 mL/s for a zone-specific drip interval. The program prints a separate total for each zone. Its command and checks require only Python 3 on `PATH` as `python`.

Run the simulation directly from the repository root.

```sh
python -B examples/v4-memory-python/report.py
python -B examples/v4-memory-python/check.py
```

After building Fast Anything, run the optimizer in a private copy.

```sh
node dist/cli.js optimize --cwd examples/v4-memory-python --goal memory --deep
```

## What the edit changes

`water_ml` visits each of the 604,800 seconds in the week. The original loop builds `list(range(seconds))` before it reads the first second. The `python-range` rule uses `range(seconds)` directly for a bounded, exact integer. This avoids keeping hundreds of thousands of integers live during the simulation. The calculation inside the loop stays the same.

The rule handles a single-line iterable in a direct `for` loop over a literal or a stable function parameter. It accepts integer literals from zero through 4,000,000. For parameters outside that interval or with another type, it retains the original expression. This preserves custom `__index__` calls, type errors and overflow behavior. It declines shadowed built-ins, computed bounds, nested loops, explicit callbacks, identity tests and several forms of reflection. It assumes ordinary built-ins throughout execution. Programs that dynamically replace them or depend on allocation timing need separate review.

## Checking the result

Review the reported peak memory and elapsed-time confidence bounds together. The example uses nine measurement runs and the default slowdown limit. The project tests exercise partial cycles, cycle boundaries and invalid arguments. Deep replay compares individual calls, including held-out inputs, and checks whether deliberately incorrect variants are detected.

In one local run on Windows with Python 3.15.3, the median peak committed memory fell from 32.4 MB to 7.7 MB and median elapsed time fell from 0.58 s to 0.45 s. Standard output matched exactly and replay detected both planted errors. Hardware, interpreter and concurrent work can change these numbers.

Run `node --test tests/v4-memory-python.test.mjs` after building to exercise the rewrite, rejection cases and a smaller allocation comparison using `tracemalloc`. That test measures traced Python allocations separately from the optimizer’s process-level peak.
