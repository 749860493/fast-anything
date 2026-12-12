//! What an agent must know about Python when it applies a cure.

use fa_core::PlayKind;

/// Python's behaviour that makes a "same" rewrite differ, whatever the play.
const GENERAL: &[&str] = &[
    "Integers never overflow: an int can be as big as memory allows. A Rust, C or NumPy integer wraps or saturates, so keep arbitrary precision (or prove the values stay small) before using a fixed width.",
    "`/` always gives a float and `//` floors toward minus infinity: `-7 // 2` is `-4` and `-7 % 2` is `1`. Rust's `/` and `%` on integers truncate toward zero.",
    "`round()` uses banker's rounding (`round(2.5)` is `2`, `round(3.5)` is `4`), and `round(x, n)` works on the exact binary value of x. Keep the same rule.",
    "A `str` is a sequence of Unicode code points, not bytes or UTF-16 units: `len('é')` is 1 whether it is one code point or two, and slicing never cuts a code point. A lone surrogate is a legal `str`.",
    "Dicts keep insertion order and sets do not: iterating a set gives an order that changes between runs for strings. Never let a rewrite depend on set order, and keep dict order where the output shows it.",
    "`sorted` and `list.sort` are stable, and compare with `<` only. Equal keys keep their input order; a rewrite must too. `sort(key=...)` calls the key once per item.",
    "Floats print with the shortest text that reads back the same (`repr(0.1)` is `0.1`), and `nan != nan`, `-0.0 == 0.0`. Compare and format floats the way Python does.",
    "Exceptions are part of the answer: the type and the message must match (`KeyError: 'a'`, `ZeroDivisionError: division by zero`, `IndexError: list index out of range`). Raise the same ones in the same cases.",
    "Default argument values are built once and shared by every call (`def f(x, seen=[])`). If the original relies on that, or is hurt by it, keep the behaviour exactly.",
    "Arguments are passed by reference: a function that appends to or sorts its argument in place changes the caller's object. If the original mutates an argument, the rewrite must mutate it the same way (the referee compares the arguments after the call).",
    "The recursion limit is 1000 frames by default and a deeper call raises `RecursionError`. Do not turn recursion into a loop (or the reverse) if a test may depend on where it fails.",
    "The GIL lets only one thread run Python code at a time: threads speed up waiting (network, disk, sleeping), not arithmetic. For CPU work use processes, a C extension that releases the GIL, or a native port.",
    "`asyncio.gather` returns results in the order of its arguments, not in the order they finish, and by default the first exception propagates while the other tasks keep running. Keep that ordering and error behaviour.",
];

fn specific(play: PlayKind) -> &'static [&'static str] {
    match play {
        PlayKind::NativePort => &[
            "A native port must accept what the Python function accepts: bool is an int, ints can be huge, a str may hold any code point, bytes-like objects include bytearray and memoryview, and None is a value.",
            "Pass big data as one `bytes` or buffer, not as a list of numbers, and release the GIL around the long loop. Return exactly the types the original returns (a tuple stays a tuple, an int stays an int).",
            "Keep the original function in the file as the reference and fall back to it when the native module is missing or `FAST_ANYTHING_DISABLE=1` is set.",
        ],
        PlayKind::Algorithm => &[
            "A better algorithm must give the same answer for ties and duplicates: check what the original does with equal keys, empty input and a single element.",
            "`dict` and `set` lookups use `==` and `hash`: `1`, `1.0` and `True` are the same key. A rewrite that groups or de-duplicates must use the same equality.",
        ],
        PlayKind::Cache => &[
            "`functools.lru_cache` and `cache` need hashable arguments, keep a reference to every key, and return the same object every time: a caller that mutates a cached list or dict corrupts the cache. Return copies, or immutable values, when callers can mutate.",
            "A cache must not hide effects: a function that reads the clock, the environment, a file, a database or a random number is not safe to cache unless the cache is cleared when they change.",
            "The cache key must include every argument and every piece of state that changes the answer, `self` included.",
        ],
        PlayKind::BatchIo => &[
            "Batching changes when errors appear and what the database or server sees: keep the order of writes, keep transactions meaning the same, and keep the results aligned with the inputs (a missing id still needs its place).",
            "SQL `IN (...)` lists have a limit (999 or 32766 parameters in SQLite, depending on the version): split big batches. A batched query returns rows in an order the original may not have had, so sort the way the caller expects.",
        ],
        PlayKind::Concurrency => &[
            "Threads help with waiting, not with computing (the GIL). Use `ThreadPoolExecutor` for I/O, `ProcessPoolExecutor` for CPU work (arguments and results must be picklable and start-up costs apply), and `asyncio` only when the libraries are async.",
            "Results must come back in the original order: `executor.map` and `gather` keep it, `as_completed` does not. Exceptions must still surface (`future.result()` raises).",
            "Shared state needs a lock, and output printed from several threads interleaves: keep prints and log lines in the same order as before.",
        ],
        PlayKind::Startup => &[
            "A lazy import moves its side effects (registering plugins, patching, reading config) to the first use. Keep any import whose side effect the program needs, and keep `__all__` and re-exports working.",
            "Imports inside a function cost a dictionary lookup per call after the first: do not move an import into a hot function.",
        ],
        PlayKind::Memory => &[
            "A generator can be read once and has no `len()`: if the caller indexes, measures or iterates the result twice, return a list.",
            "`__slots__` removes `__dict__`: code that sets other attributes, pickles the object or uses `vars()` will break. Dataclasses accept `slots=True` from Python 3.10.",
            "Reading a file in chunks changes where a decoding error or a bad line is noticed. Keep the same exceptions for the same bad input.",
        ],
        PlayKind::SwapDependency => &[
            "A faster library is rarely identical: check number formatting (`json` and `orjson` differ on floats, key order and non-ASCII text), error types, and how `None`, NaN and big ints are treated.",
            "Standard-library functions often accept more input types than their fast replacements (a path object, bytes or str, a file-like object). Keep accepting what the callers pass.",
        ],
        PlayKind::TestSpeed => &[
            "Do not change what a test asserts. Speed comes from shared fixtures, fewer set-ups, and smaller data, not from weaker checks.",
            "Fixtures with a wider scope share state between tests: make sure a test cannot see another test's changes, and that the order of tests does not matter (pytest may run them in any order with plugins).",
        ],
    }
}

/// The notes for one play: the Python facts that apply to every rewrite, then those of this cure.
pub fn notes(play: PlayKind) -> Vec<String> {
    GENERAL.iter().chain(specific(play)).map(|s| (*s).to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_play_gets_the_general_facts_and_its_own() {
        for play in PlayKind::ALL {
            let notes = notes(play);
            assert!(notes.len() > GENERAL.len(), "{play:?} has notes of its own");
            assert!(notes.iter().any(|n| n.contains("banker")), "{play:?}");
        }
    }

    #[test]
    fn the_notes_cover_the_pitfalls_the_spec_names() {
        let all = notes(PlayKind::Algorithm).join("\n");
        for word in [
            "overflow",
            "//",
            "banker",
            "code points",
            "insertion order",
            "stable",
            "float",
            "Exceptions",
            "Default argument",
            "recursion",
            "GIL",
            "gather",
        ] {
            assert!(all.to_lowercase().contains(&word.to_lowercase()), "missing {word}");
        }
    }

    #[test]
    fn a_play_that_trades_threads_says_what_threads_cannot_do() {
        assert!(notes(PlayKind::Concurrency).iter().any(|n| n.contains("waiting, not with computing")));
    }
}
