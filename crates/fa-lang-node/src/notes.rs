//! What an agent must know about JavaScript when it rewrites code and the rewrite has to give the
//! same answers: the places where "the same" quietly differs.

use fa_core::PlayKind;

fn all(notes: &[&str]) -> Vec<String> {
    notes.iter().map(|n| (*n).to_string()).collect()
}

/// Notes for every play.
fn general() -> Vec<String> {
    all(&[
        "Numbers are 64-bit floating point. Whole numbers are exact only up to 2^53 (9007199254740991); past that, sums and products round. BigInt is a different type and cannot be mixed with numbers.",
        "Adding numbers in a different order can change the last digits of a float result. Keep the order of additions and multiplications unless the check allows a tolerance.",
        "Strings are made of UTF-16 units, not characters. length counts units (an emoji is 2), indexing and slice can cut a character in half. Use for...of or Array.from to walk characters, and keep the same unit when you count.",
        "Array.prototype.sort without a compare function sorts by string value: [10, 9, 1] becomes [1, 10, 9]. Sort is stable, so equal items keep their order: a rewrite must keep that. sort changes the array in place; toSorted does not.",
        "Object keys have a fixed order: whole-number keys first (ascending), then the other keys in the order they were added. Map and Set keep insertion order. A rewrite that builds objects another way can change Object.keys, for...in and JSON.stringify output.",
        "== converts types and === does not. Keep the operator as it is: 0 == \"\" is true, NaN !== NaN, -0 === 0. Object.is tells -0 and NaN apart. A missing property and a property set to undefined are different things.",
        "Promise.all gives results in the order of its inputs, not the order they finish, and rejects as soon as one input fails (the others keep running). Promise.allSettled never rejects. Keep the order and the failure behaviour.",
        "JSON round trips lose things: undefined, functions and symbols are dropped, NaN and Infinity become null, Dates become strings, Map and Set become {}, BigInt throws, cycles throw. structuredClone keeps more, but not functions or class methods.",
        "Arrays and objects are passed by reference. If the original changes an argument in place, or the object it is called on, the rewrite must change it the same way: the arguments after the call are compared.",
        "The type and the message of a thrown error are compared. Keep the same error classes and messages, and throw at the same moment (an async function turns a throw into a rejected promise).",
        "Keep the names, the arguments and the returned shape of every exported function: the order of properties, null versus undefined, and a Promise versus a plain value all count.",
        "The check runs your code and the original in the same pinned world. Date.now(), new Date(), performance.now(), process.hrtime and process.uptime all answer one virtual clock that only moves when the code waits on a timer. Math.random and every node:crypto random function (randomBytes, randomInt, randomUUID, getRandomValues) are one seeded stream that starts again at each call. Timers never really wait: await sleep(5000) returns at once. A loop that waits for real time to pass (while (Date.now() < end) {}) never ends there.",
        "Not pinned, so do not rely on it in a check: Atomics.wait timeouts, performance.eventLoopUtilization and performance.nodeTiming, observers of performance entries, file times (stat, mtime), the time a database or a child program sees, and random numbers from native addons.",
        "The check closes the outside. Network, database servers, child programs and file writes outside the temporary folder are refused, and the code gets the error a closed door gives (ECONNREFUSED, EACCES). A recorded answer is used only for the same kind of call with the same key and the same values (the SQL parameters, the URL and body): asking for other values, or asking more often than the original did, is refused and fails the check. Order does not matter. A database in memory or in the temporary folder is real. Worker threads are closed too, but get no recorded answers: whatever they reach outside is refused. Reading files and the environment is always allowed.",
        "Timers made inside a call are cancelled when the call ends, so work that a call leaves running in the background does not happen in a check. Timers made while a module loads stay.",
    ])
}

/// Extra notes for one play.
fn for_play(play: PlayKind) -> Vec<String> {
    match play {
        PlayKind::NativePort => all(&[
            "A native addon (napi-rs) receives JavaScript numbers as f64. A u32 or i64 argument needs checking: values past 2^53 arrive rounded, and BigInt is a separate path. Return the same kind of number the original returned (an integer-valued double, not a BigInt).",
            "Pass typed arrays and Buffers to native code, not arrays of numbers and not one element per call: crossing the boundary costs more than most small loops. Float64Array in, Float64Array out is the fast shape.",
            "JavaScript strings are UTF-16 and Rust strings are UTF-8. Converting copies the text, and unpaired surrogates cannot be represented in Rust. If the original counts length or indexes by UTF-16 units, the native version must do the same.",
            "An error thrown by native code must have the same class and message as the original's, or the check that compares them fails. Check that invalid input (NaN, undefined, wrong type) behaves exactly as before.",
            "A native function is synchronous. If the original was async, keep the async wrapper in JavaScript and call the native part inside it.",
            "Load the addon behind a guard that falls back to the original when it cannot load or when FAST_ANYTHING_DISABLE=1, and keep the JavaScript original in the file as the reference.",
        ]),
        PlayKind::Algorithm => all(&[
            "A new algorithm must give the same order for equal items (stable sort), the same handling of NaN, -0 and undefined, and the same result for empty input. Test those first.",
            "Map and Set compare keys with SameValueZero (NaN equals NaN, +0 equals -0) and objects by identity. Plain object keys are always strings: 1 and \"1\" are the same key.",
        ]),
        PlayKind::Cache => all(&[
            "A cache must be keyed on everything the result depends on. Plain object keys turn into strings (1 and \"1\" collide, two different objects both become \"[object Object]\"). Use a Map for non-string keys, and a WeakMap when the key is an object that should be freed.",
            "A cached object or array is shared by every caller. If the original returned a fresh one each time and callers change it, return a copy.",
            "Do not cache a function that reads the clock, random numbers, files, the network or process.env, or that changes state: the answer is not the same twice.",
        ]),
        PlayKind::BatchIo => all(&[
            "A batched query must return rows in the order the one-by-one version would have produced them, and give the same result for ids that do not exist.",
            "Databases limit how many parameters one statement may have (SQLite 32766, Postgres 65535): split big batches. An empty list inside IN () is an error in some databases.",
        ]),
        PlayKind::Concurrency => all(&[
            "JavaScript runs one piece of code at a time. Promise.all and async I/O speed up waiting (network, disk, databases), not computing. To use more than one core for computing you need worker_threads, and data sent to a worker is copied unless it is an ArrayBuffer you transfer.",
            "Do not start thousands of requests at once: use a limit (a few dozen). Keep the results in input order, and keep what happens on the first error the same as before.",
            "Work that used to run in order may have shared state (a counter, a cache, a connection). Check that running it at the same time does not change the result.",
        ]),
        PlayKind::Startup => all(&[
            "Loading a module runs its code. Moving a require or import changes when that code runs, and any order-dependent set-up with it. A lazy import() is asynchronous: the function that uses it becomes async unless you load it with require inside the function.",
            "ES module imports are hoisted and run before the rest of the file; require runs where it is written. Do not turn one into the other without checking the order.",
        ]),
        PlayKind::Memory => all(&[
            "Streaming changes when errors appear and when side effects happen. Keep the output byte for byte the same, including the last chunk and the line endings.",
            "Typed arrays use less memory than arrays of numbers, but hold only one number type: a Float32Array rounds every value to single precision.",
            "A Buffer from Buffer.allocUnsafe or a small Buffer.from can share a pool: never keep a slice of it for long, and do not read bytes the original zero-filled.",
        ]),
        PlayKind::SwapDependency => all(&[
            "Two libraries that do the same job still differ at the edges: how they treat undefined and null, empty strings, Unicode, rounding, time zones, and the order of keys. Compare those before the swap.",
            "Check the dependency's own license and install size, and keep package.json and the lock file consistent.",
        ]),
        PlayKind::TestSpeed => all(&[
            "Tests that share state (a database, a module-level cache, a fake clock) can pass in one order and fail in another. Do not run them at the same time or in a different order without checking that.",
            "Do not delete or loosen an assertion to make a test faster: the referee restores the tests and fails the change.",
        ]),
    }
}

/// The notes for `play`: the general ones, then the ones for that play.
pub(crate) fn brief_notes(play: PlayKind) -> Vec<String> {
    let mut notes = general();
    notes.extend(for_play(play));
    notes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_play_gets_the_javascript_pitfalls() {
        for play in PlayKind::ALL {
            let notes = brief_notes(play);
            for must in [
                "2^53",
                "UTF-16",
                "sort",
                "Promise.all",
                "JSON",
                "===",
                "pinned world",
                "Not pinned",
                "closes the outside",
                "Worker threads",
            ] {
                assert!(notes.iter().any(|n| n.contains(must)), "{play:?} lacks a note about {must}");
            }
            assert!(notes.len() > general().len(), "{play:?} has no notes of its own");
        }
    }

    #[test]
    fn the_native_notes_cover_utf16_typed_arrays_and_the_fallback() {
        let notes = brief_notes(PlayKind::NativePort).join("\n");
        assert!(notes.contains("UTF-8") && notes.contains("Float64Array") && notes.contains("FAST_ANYTHING_DISABLE"));
    }

    #[test]
    fn the_concurrency_notes_explain_what_the_event_loop_cannot_do() {
        let notes = brief_notes(PlayKind::Concurrency).join("\n");
        assert!(notes.contains("one piece of code at a time") && notes.contains("worker_threads"));
    }
}
