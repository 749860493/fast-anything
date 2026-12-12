use super::*;
use rusqlite::Connection;
use tempfile::TempDir;

fn reference(runs: &[&str]) -> Reference {
    Reference::new(runs, &[]).unwrap()
}

fn globs(patterns: &[&str]) -> Vec<String> {
    patterns.iter().map(|p| (*p).to_string()).collect()
}

// ------------------------------------------------------------------------------------- text

#[test]
fn one_run_means_every_line_must_match_exactly() {
    let r = reference(&["a 1\nb 2\n"]);
    assert!(r.stable());
    assert_eq!(r.loose_lines(), 0);
    assert!(r.compare("a 1\nb 2\n").same);
    let v = r.compare("a 1\nb 3\n");
    assert!(!v.same);
    assert!(v.diff.contains("-b 2") && v.diff.contains("+b 3"), "{}", v.diff);
    assert!(!r.compare("a 1\n").same);
    assert!(!r.compare("a 1\nb 2\nc\n").same);
    assert!(!r.compare("").same);
}

#[test]
fn identical_runs_are_stable_and_nothing_is_loose() {
    let r = reference(&["x\ny\n", "x\ny\n", "x\ny\n"]);
    assert!(r.stable());
    assert_eq!(r.loose_lines(), 0);
    assert!(r.compare("x\ny\n").same);
    assert!(!r.compare("x\nz\n").same);
}

#[test]
fn a_timestamp_is_masked_token_by_token() {
    let r = reference(&["started at 2024-05-01 10:00:01\ndone\n", "started at 2024-05-01 10:00:09\ndone\n"]);
    assert!(!r.stable());
    assert_eq!(r.loose_lines(), 1);
    assert!(r.compare("started at 2024-05-01 10:00:55\ndone\n").same, "a new second is fine");
    assert!(
        r.compare("started at 2024-05-01 10:07:33\ndone\n").same,
        "a time is one token: the minute that happened to be equal in both runs may change too"
    );
    assert!(!r.compare("started 2024-05-01 10:07:33\ndone\n").same, "the words around it are the same in both runs");
    assert!(!r.compare("started at 2024-05-01 10:07:33\nfinished\n").same);
    let v = r.compare("started at 2024-05-01 10:00:33\ndone\n");
    assert_eq!(v.loose_lines, 1);
    assert!(v.diff.is_empty());
}

#[test]
fn a_duration_is_masked_but_the_words_around_it_are_not() {
    let r = reference(&["took 12 ms for 3 items\n", "took 15 ms for 3 items\n"]);
    assert!(r.compare("took 99 ms for 3 items\n").same);
    assert!(!r.compare("took 99 ms for 4 items\n").same, "the item count is the same in both runs: it must match");
    assert!(!r.compare("took 99 s for 3 items\n").same, "the unit is the same in both runs: it must match");
    assert!(!r.compare("took 99 ms\n").same, "a different number of tokens is not the same line");
}

#[test]
fn a_changed_word_on_a_masked_line_is_still_caught() {
    let r = reference(&["worker 1 finished in 10 ms\n", "worker 1 finished in 12 ms\n"]);
    assert!(r.compare("worker 1 finished in 77 ms\n").same);
    let v = r.compare("worker 1 failed in 77 ms\n");
    assert!(!v.same);
    assert!(v.diff.contains("+worker 1 failed in 77 ms"), "{}", v.diff);
    assert!(v.diff.contains("-worker 1 finished in 10 ms"), "{}", v.diff);
}

#[test]
fn runs_that_disagree_on_how_many_tokens_a_line_has_let_any_line_through() {
    let r = reference(&["id: abc\nend\n", "id: a-b-c\nend\n"]);
    assert_eq!(r.loose_lines(), 1);
    assert!(r.compare("id: anything at all\nend\n").same);
    assert!(!r.compare("id: x\nstop\n").same, "the lines around it still count");
    assert!(!r.compare("end\n").same, "it is not optional");
}

#[test]
fn a_block_of_lines_only_some_runs_print_is_optional() {
    let r = reference(&["start\nwarning: slow disk\nwarning: retrying\nend\n", "start\nend\n"]);
    assert_eq!(r.loose_lines(), 2);
    assert!(r.compare("start\nend\n").same);
    assert!(r.compare("start\nwarning: slow disk\nwarning: retrying\nend\n").same);
    assert!(r.compare("start\nwarning: slow disk\nend\n").same, "a part of the block is fine too");
    assert!(!r.compare("start\nwarning: other\nend\n").same, "an optional line still has to be one of those");
    assert!(!r.compare("start\nwarning: retrying\nwarning: slow disk\nend\n").same, "in order");
    assert!(!r.compare("start\n").same, "required lines stay required");
}

#[test]
fn optional_lines_work_at_the_start_and_at_the_end() {
    let r = reference(&["banner\nbody\n", "body\nfooter\n"]);
    assert!(r.compare("banner\nbody\nfooter\n").same);
    assert!(r.compare("body\n").same);
    assert!(r.compare("banner\nbody\n").same);
    assert!(!r.compare("banner\nfooter\n").same);
    assert!(!r.compare("").same);
}

#[test]
fn lines_matching_an_ignore_pattern_are_dropped_from_the_runs_and_the_candidate() {
    let ignore = globs(&["^\\[debug\\]", "^pid "]);
    let r = Reference::new(&["pid 10\nresult 1\n[debug] x\n", "pid 11\nresult 1\n"], &ignore).unwrap();
    assert!(r.stable(), "after ignoring, the runs are the same");
    assert!(r.compare("[debug] anything\nresult 1\npid 99\n").same);
    assert!(!r.compare("result 2\n").same);
    assert!(!r.compare("result 1\n[debug-ish] kept\n").same, "only lines that match are dropped");
}

#[test]
fn a_bad_ignore_pattern_is_a_bad_config_fault_that_names_it() {
    let err = Reference::new(&["a\n"], &globs(&["fine", "(unclosed"])).unwrap_err();
    let fault = fa_core::Fault::of(&err).expect("a fault, not a plain error");
    assert_eq!(fault.code, "bad-config");
    assert!(fault.message.contains("(unclosed"), "{}", fault.message);
    assert!(fault.hint.is_some());
}

#[test]
fn a_missing_final_newline_is_a_difference_unless_the_original_varies() {
    let r = reference(&["a\nb\n"]);
    assert!(r.compare("a\nb\n").same);
    let v = r.compare("a\nb");
    assert!(!v.same);
    assert!(v.diff.contains("line break at the end"), "{}", v.diff);
    let loose = reference(&["a\nb\n", "a\nb"]);
    assert!(!loose.stable());
    assert!(loose.compare("a\nb").same && loose.compare("a\nb\n").same);
    let none = reference(&["a\nb"]);
    assert!(none.compare("a\nb").same);
    assert!(!none.compare("a\nb\n").same);
    // empty output stays empty
    assert!(reference(&[""]).compare("").same);
    assert!(!reference(&[""]).compare("\n").same);
}

#[test]
fn crlf_counts_as_lf_in_the_runs_and_in_the_candidate() {
    let r = reference(&["a\r\nb\r\n"]);
    assert!(r.compare("a\nb\n").same);
    assert!(r.compare("a\r\nb\r\n").same);
    let r = reference(&["a\nb\n"]);
    assert!(r.compare("a\r\nb\r\n").same);
    assert!(!r.compare("a\r\nc\r\n").same);
}

#[test]
fn the_diff_is_a_short_unified_diff_against_the_first_run() {
    let original: String = (1..=200).map(|i| format!("line {i}\n")).collect();
    let r = reference(&[&original]);
    assert_eq!(r.compare(&original).diff, "");
    let changed: String = (1..=200).map(|i| format!("other {i}\n")).collect();
    let v = r.compare(&changed);
    assert!(!v.same);
    let lines: Vec<&str> = v.diff.lines().collect();
    assert!(lines.len() <= 40, "{} lines", lines.len());
    assert_eq!(lines[0], "--- original");
    assert_eq!(lines[1], "+++ candidate");
    assert!(lines[2].starts_with("@@"), "{}", lines[2]);
    assert!(lines.last().unwrap().contains("more lines"), "{}", lines.last().unwrap());
    let small = reference(&["a\nb\nc\nd\ne\nf\ng\nh\n"]).compare("a\nb\nc\nd\nX\nf\ng\nh\n");
    assert!(small.diff.contains("-e\n+X"), "{}", small.diff);
    assert!(small.diff.contains(" d\n"), "context: {}", small.diff);
}

#[test]
fn the_diff_does_not_show_what_the_original_lets_vary() {
    let r = reference(&["t=1 ok\nname a\nend\n", "t=2 ok\nname a\nend\n"]);
    let v = r.compare("t=9 ok\nname b\nend\n");
    assert!(!v.same);
    assert!(v.diff.contains("-name a") && v.diff.contains("+name b"), "{}", v.diff);
    assert!(!v.diff.contains("t=9"), "{}", v.diff);
}

#[test]
fn many_lines_and_many_runs_are_handled() {
    let make = |i: usize| -> String { (0..2000).map(|n| format!("row {n} took {} ms\n", n * 3 + i)).collect() };
    let runs: Vec<String> = (0..4).map(make).collect();
    let refs: Vec<&str> = runs.iter().map(String::as_str).collect();
    let r = reference(&refs);
    assert_eq!(r.loose_lines(), 2000);
    assert!(r.compare(&make(77)).same);
    assert!(!r.compare(&make(77).replace("row 1999", "col 1999")).same);
}

// ------------------------------------------------------------------------------------- files

fn tree_with(files: &[(&str, &str)]) -> TempDir {
    let dir = TempDir::new().unwrap();
    for (path, content) in files {
        let full = dir.path().join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, content).unwrap();
    }
    dir
}

#[test]
fn collect_lists_matching_files_with_forward_slashes_sorted_and_hashed() {
    let dir = tree_with(&[
        ("out/b.csv", "1,2\n"),
        ("out/a.csv", "3\n"),
        ("out/sub dir/ü.csv", "x"),
        ("notes.txt", "n"),
        ("out/skip.log", "l"),
    ]);
    let set = collect(dir.path(), &globs(&["out/**/*.csv", "out/*.csv", "notes.txt"]), None).unwrap();
    let paths: Vec<&str> = set.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["notes.txt", "out/a.csv", "out/b.csv", "out/sub dir/ü.csv"]);
    let a = &set.files[1];
    assert_eq!((a.size, a.hash.len(), a.sqlite, a.saved.is_none()), (2, 16, false, true));
    assert_eq!(a.hash, fa_sys::fs::hash_bytes(b"3\n"));
    let again = collect(dir.path(), &globs(&["out/**/*.csv", "out/*.csv", "notes.txt"]), None).unwrap();
    assert_eq!(set, again);
}

#[test]
fn collect_skips_git_fast_and_fast_task_folders() {
    let dir = tree_with(&[
        (".git/x.txt", "g"),
        (".fast/x.txt", "f"),
        (".fast-task/x.txt", "t"),
        ("sub/.git/y.txt", "g"),
        ("keep/x.txt", "k"),
    ]);
    let set = collect(dir.path(), &globs(&["**/*.txt", "*.txt"]), None).unwrap();
    let paths: Vec<&str> = set.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["keep/x.txt"]);
}

#[test]
fn collect_saves_copies_under_their_relative_path() {
    let dir = tree_with(&[("out/a.txt", "hello\r\nworld"), ("b.txt", "b")]);
    let keep = TempDir::new().unwrap();
    let set = collect(dir.path(), &globs(&["**/*.txt", "*.txt"]), Some(&keep.path().join("run 1"))).unwrap();
    assert_eq!(set.files.len(), 2);
    let saved = set.files[1].saved.clone().unwrap();
    assert!(saved.ends_with("out/a.txt") || saved.ends_with("out\\a.txt"));
    assert_eq!(std::fs::read(saved).unwrap(), b"hello\r\nworld");
    assert_eq!(std::fs::read_to_string(keep.path().join("run 1/b.txt")).unwrap(), "b");
}

#[test]
fn collect_does_not_copy_files_over_the_limit_but_still_hashes_them() {
    // the limit is 64 MiB: use a sparse-ish file just past it
    let dir = TempDir::new().unwrap();
    let big = dir.path().join("big.bin");
    let file = std::fs::File::create(&big).unwrap();
    file.set_len(64 * 1024 * 1024 + 1).unwrap();
    drop(file);
    let keep = TempDir::new().unwrap();
    let set = collect(dir.path(), &globs(&["*.bin"]), Some(keep.path())).unwrap();
    assert_eq!(set.files.len(), 1);
    assert!(set.files[0].saved.is_none());
    assert_eq!(set.files[0].size, 64 * 1024 * 1024 + 1);
    assert!(!keep.path().join("big.bin").exists());
}

#[cfg(unix)]
#[test]
fn collect_never_follows_a_link_out_of_the_tree() {
    let outside = tree_with(&[("secret.txt", "s"), ("dir/inner.txt", "i")]);
    let dir = tree_with(&[("real.txt", "r")]);
    std::os::unix::fs::symlink(outside.path().join("secret.txt"), dir.path().join("leak.txt")).unwrap();
    std::os::unix::fs::symlink(outside.path().join("dir"), dir.path().join("leakdir")).unwrap();
    std::os::unix::fs::symlink(dir.path().join("real.txt"), dir.path().join("alias.txt")).unwrap();
    let set = collect(dir.path(), &globs(&["**/*.txt", "*.txt"]), None).unwrap();
    let paths: Vec<&str> = set.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["alias.txt", "real.txt"]);
}

#[test]
fn collect_marks_sqlite_files() {
    let dir = TempDir::new().unwrap();
    let conn = Connection::open(dir.path().join("app.db")).unwrap();
    conn.execute_batch("CREATE TABLE t (a);").unwrap();
    drop(conn);
    std::fs::write(dir.path().join("plain.db"), "no").unwrap();
    let set = collect(dir.path(), &globs(&["*.db"]), None).unwrap();
    assert_eq!(
        set.files.iter().map(|f| (f.path.as_str(), f.sqlite)).collect::<Vec<_>>(),
        [("app.db", true), ("plain.db", false)]
    );
}

#[test]
fn an_output_set_can_be_stored_and_read_back() {
    let dir = tree_with(&[("a.txt", "a")]);
    let set = collect(dir.path(), &globs(&["*.txt"]), None).unwrap();
    let back: OutputSet = serde_json::from_str(&serde_json::to_string(&set).unwrap()).unwrap();
    assert_eq!(back, set);
}

// --------------------------------------------------------------------------- compare_outputs

struct Run {
    _keep: TempDir,
    set: OutputSet,
}

fn run(files: &[(&str, &str)]) -> Run {
    let tree = tree_with(files);
    let keep = TempDir::new().unwrap();
    let set = collect(tree.path(), &globs(&["**/*", "*"]), Some(keep.path())).unwrap();
    Run { _keep: keep, set }
}

fn check(base: &[&Run], candidate: &Run) -> OutputVerdict {
    let sets: Vec<&OutputSet> = base.iter().map(|r| &r.set).collect();
    compare_outputs(&sets, &candidate.set, &[]).unwrap()
}

#[test]
fn the_same_files_are_the_same() {
    let a = run(&[("out/a.txt", "1\n"), ("b.txt", "2\n")]);
    let b = run(&[("out/a.txt", "1\n"), ("b.txt", "2\n")]);
    let c = run(&[("out/a.txt", "1\n"), ("b.txt", "2\n")]);
    let v = check(&[&a, &b], &c);
    assert!(v.same() && v.loose_files == 0, "{v:?}");
}

#[test]
fn missing_unexpected_and_different_files_are_named() {
    let base =
        run(&[("keep.txt", "k\n"), ("gone.txt", "g\n"), ("same.txt", "s\n"), ("changed.txt", "one\ntwo\nthree\n")]);
    let base2 =
        run(&[("keep.txt", "k\n"), ("gone.txt", "g\n"), ("same.txt", "s\n"), ("changed.txt", "one\ntwo\nthree\n")]);
    let cand = run(&[("keep.txt", "k\n"), ("same.txt", "s\n"), ("changed.txt", "one\n2\nthree\n"), ("new.txt", "n\n")]);
    let v = check(&[&base, &base2], &cand);
    let found: Vec<(&str, &str)> = v.diffs.iter().map(|d| (d.path.as_str(), d.problem.as_str())).collect();
    assert_eq!(found.len(), 3, "{found:?}");
    assert_eq!(found[0].0, "changed.txt");
    assert_eq!(found[0].1, "different content: line 2: the original has `two`, the candidate has `2`");
    assert_eq!(found[1], ("gone.txt", "the original writes this file and the candidate does not"));
    assert_eq!(found[2], ("new.txt", "the candidate writes this file and the original does not"));
    assert!(!v.same());
}

#[test]
fn one_run_of_the_original_is_enough_when_nothing_varies() {
    let base = run(&[("a.txt", "x")]);
    assert!(check(&[&base], &run(&[("a.txt", "x")])).same());
    assert!(!check(&[&base], &run(&[("a.txt", "y")])).same());
}

#[test]
fn a_text_file_that_varies_between_runs_is_compared_loosely() {
    let r1 = run(&[("log.txt", "start\nelapsed 10 ms\nend\n")]);
    let r2 = run(&[("log.txt", "start\nelapsed 14 ms\nend\n")]);
    let good = run(&[("log.txt", "start\nelapsed 99 ms\nend\n")]);
    let v = check(&[&r1, &r2], &good);
    assert!(v.same(), "{v:?}");
    assert_eq!(v.loose_files, 1);
    let bad = run(&[("log.txt", "start\nelapsed 99 ms\nfinish\n")]);
    let v = check(&[&r1, &r2], &bad);
    assert_eq!(v.diffs.len(), 1);
    assert!(
        v.diffs[0].problem.starts_with("different content, even leaving out what varies between runs of the original"),
        "{}",
        v.diffs[0].problem
    );
    assert_eq!(v.loose_files, 1);
}

#[test]
fn ignore_lines_apply_to_files_that_vary() {
    let r1 = run(&[("log.txt", "pid 1\nresult\n")]);
    let r2 = run(&[("log.txt", "pid 2\nresult\n")]);
    let cand = run(&[("log.txt", "pid 3\nresult\n")]);
    let sets = [&r1.set, &r2.set];
    let v = compare_outputs(&sets, &cand.set, &globs(&["^pid "])).unwrap();
    assert!(v.same());
    let other = run(&[("log.txt", "pid 3\nresults\n")]);
    assert!(!compare_outputs(&sets, &other.set, &globs(&["^pid "])).unwrap().same());
    let err = compare_outputs(&sets, &cand.set, &globs(&["("])).unwrap_err();
    assert_eq!(fa_core::Fault::of(&err).unwrap().code, "bad-config");
}

#[test]
fn a_whole_file_that_varies_in_its_only_line_still_has_to_exist() {
    let blob = |n: u8| format!("blob-{n}");
    let r1 = run(&[("data.bin", &blob(1))]);
    let r2 = run(&[("data.bin", &blob(2))]);
    let cand = run(&[("data.bin", &blob(3))]);
    let v = check(&[&r1, &r2], &cand);
    assert!(v.same(), "{v:?}");
    assert_eq!(v.loose_files, 1);
    let missing = run(&[("other.bin", "x")]);
    assert_eq!(check(&[&r1, &r2], &missing).diffs.len(), 2);
}

#[test]
fn a_file_that_is_not_utf8_and_varies_is_compared_by_presence_only() {
    let make = |n: u8| {
        let tree = TempDir::new().unwrap();
        std::fs::write(tree.path().join("d.bin"), [0xff, 0xfe, n, 0x80]).unwrap();
        let keep = TempDir::new().unwrap();
        let set = collect(tree.path(), &globs(&["*.bin"]), Some(keep.path())).unwrap();
        Run { _keep: keep, set }
    };
    let (a, b, c) = (make(1), make(2), make(3));
    let v = check(&[&a, &b], &c);
    assert!(v.same() && v.loose_files == 1, "{v:?}");
    let stable_bad = check(&[&a, &a], &c);
    assert!(!stable_bad.same());
    assert!(stable_bad.diffs[0].problem.contains("4 bytes"), "{}", stable_bad.diffs[0].problem);
}

#[test]
fn a_file_only_some_runs_write_is_compared_by_presence_only() {
    let with = run(&[("maybe.txt", "x\n"), ("a.txt", "a\n")]);
    let without = run(&[("a.txt", "a\n")]);
    assert!(check(&[&with, &without], &run(&[("a.txt", "a\n")])).same());
    assert!(check(&[&with, &without], &run(&[("a.txt", "a\n"), ("maybe.txt", "anything\n")])).same());
    assert_eq!(check(&[&with, &without], &run(&[("a.txt", "a\n")])).loose_files, 1);
}

#[test]
fn a_file_that_cannot_be_read_back_is_an_error_not_a_pass() {
    let a = run(&[("log.txt", "x 1\n")]);
    let b = run(&[("log.txt", "x 2\n")]);
    let tree = tree_with(&[("log.txt", "x 3\n")]);
    let unsaved = collect(tree.path(), &globs(&["*.txt"]), None).unwrap();
    let err = compare_outputs(&[&a.set, &b.set], &unsaved, &[]).unwrap_err();
    assert_eq!(fa_core::Fault::of(&err).unwrap().code, "output-not-kept");
    assert!(compare_outputs(&[], &unsaved, &[]).is_err());
}

#[test]
fn a_changed_file_is_reported_even_when_only_hashes_are_kept_if_sizes_say_so() {
    let tree1 = tree_with(&[("a.txt", "abc")]);
    let tree2 = tree_with(&[("a.txt", "abcdef")]);
    let base = collect(tree1.path(), &globs(&["*.txt"]), None).unwrap();
    let cand = collect(tree2.path(), &globs(&["*.txt"]), None).unwrap();
    let v = compare_outputs(&[&base], &cand, &[]).unwrap();
    assert_eq!(v.diffs.len(), 1);
    assert!(v.diffs[0].problem.contains("3 bytes") && v.diffs[0].problem.contains("6 bytes"), "{}", v.diffs[0].problem);
    let same = collect(tree1.path(), &globs(&["*.txt"]), None).unwrap();
    assert!(compare_outputs(&[&base], &same, &[]).unwrap().same());
}

fn sqlite_run(sql: &str) -> Run {
    let tree = TempDir::new().unwrap();
    let conn = Connection::open(tree.path().join("app.db")).unwrap();
    conn.execute_batch(sql).unwrap();
    drop(conn);
    let keep = TempDir::new().unwrap();
    let set = collect(tree.path(), &globs(&["*.db"]), Some(keep.path())).unwrap();
    Run { _keep: keep, set }
}

#[test]
fn a_sqlite_file_with_other_bytes_but_the_same_content_is_the_same() {
    let a = sqlite_run("CREATE TABLE t (n INTEGER, s TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');");
    let b = sqlite_run("CREATE TABLE t (n INTEGER, s TEXT); INSERT INTO t VALUES (3, 'c'), (1, 'a'), (2, 'b');");
    assert_ne!(a.set.files[0].hash, b.set.files[0].hash, "the bytes differ");
    assert!(a.set.files[0].sqlite);
    let v = check(&[&a], &b);
    assert!(v.same(), "{v:?}");
    let other = sqlite_run("CREATE TABLE t (n INTEGER, s TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'X');");
    let v = check(&[&a], &other);
    assert_eq!(v.diffs.len(), 1);
    assert_eq!(v.diffs[0].path, "app.db");
    assert!(
        v.diffs[0].problem.starts_with("different content: t: 1 rows differ of 3; only in the original: (3, 'c')"),
        "{}",
        v.diffs[0].problem
    );
}

#[test]
fn a_sqlite_file_that_varies_between_runs_is_compared_loosely_by_content() {
    let make = |stamp: &str, extra: &str| {
        sqlite_run(&format!(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, at TEXT); INSERT INTO t VALUES (1, 'a{extra}', '{stamp}'), (2, 'b', '{stamp}');"
        ))
    };
    let (r1, r2) = (make("10:00", ""), make("10:01", ""));
    let ok = make("11:30", "");
    let v = check(&[&r1, &r2], &ok);
    assert!(v.same() && v.loose_files == 1, "{v:?}");
    let bad = make("11:30", "!");
    assert!(!check(&[&r1, &r2], &bad).same());
}

#[test]
fn a_sqlite_file_that_cannot_be_read_back_is_an_error() {
    let a = sqlite_run("CREATE TABLE t (a);");
    let tree = TempDir::new().unwrap();
    let conn = Connection::open(tree.path().join("app.db")).unwrap();
    conn.execute_batch("CREATE TABLE t (a);").unwrap();
    drop(conn);
    let unsaved = collect(tree.path(), &globs(&["*.db"]), None).unwrap();
    let err = compare_outputs(&[&a.set], &unsaved, &[]).unwrap_err();
    assert_eq!(fa_core::Fault::of(&err).unwrap().code, "output-not-kept");
}

#[test]
fn a_sqlite_file_that_became_plain_text_is_reported() {
    let a = sqlite_run("CREATE TABLE t (a);");
    let tree = tree_with(&[("app.db", "not a database")]);
    let keep = TempDir::new().unwrap();
    let set = collect(tree.path(), &globs(&["*.db"]), Some(keep.path())).unwrap();
    let v = compare_outputs(&[&a.set], &set, &[]).unwrap();
    assert_eq!(v.diffs.len(), 1);
    assert!(v.diffs[0].problem.contains("SQLite database"), "{}", v.diffs[0].problem);
}

// ----------------------------------------------------------------- numbers, durations, scale

#[test]
fn a_faster_run_prints_a_duration_the_original_never_printed() {
    let r = reference(&["took 0.52s for 12 items\n", "took 0.53s for 12 items\n"]);
    for faster in
        ["took 0.60s for 12 items", "took 1.02s for 12 items", "took 10.52s for 12 items", "took 0.0031s for 12 items"]
    {
        assert!(r.compare(&format!("{faster}\n")).same, "{faster}");
    }
    assert!(!r.compare("took 0.5s for 13 items\n").same, "the item count did not vary");
    let r = reference(&["took 5.21s\n", "took 5.34s\n"]);
    assert!(r.compare("took 2.10s\n").same, "twice as fast");
    assert!(r.compare("took 112ms\n").same, "the unit is part of the number's token");
}

#[test]
fn a_decimal_number_a_time_and_a_date_are_one_token_each() {
    assert_eq!(
        tokens("took 0.52s at 10:00:01 on 2024-05-01."),
        ["took", " ", "0.52s", " ", "at", " ", "10:00:01", " ", "on", " ", "2024-05-01", "."]
    );
    assert_eq!(tokens("v1.2.3"), ["v1", ".", "2.3"]);
    assert_eq!(tokens("a-b 5-"), ["a", "-", "b", " ", "5", "-"]);
    assert_eq!(tokens("日本語 é1.5"), ["日本語", " ", "é1", ".", "5"]);
    assert_eq!(tokens(""), Vec::<&str>::new());
}

#[test]
fn a_whole_number_that_was_the_same_in_every_run_still_has_to_match() {
    let r = reference(&["12 items in 0.5s\n", "12 items in 0.7s\n"]);
    assert!(r.compare("12 items in 0.1s\n").same);
    assert!(!r.compare("13 items in 0.1s\n").same);
}

fn many_lines(n: usize, tag: &str) -> String {
    (0..n).map(|i| format!("{tag} {i}\n")).collect()
}

#[test]
fn a_long_optional_block_is_matched_in_linear_time() {
    // the runs differ in length by 60,000 lines, so 60,000 slots are optional
    let long = many_lines(60_000, "row");
    let r = reference(&[&long, "row 0\n"]);
    let start = std::time::Instant::now();
    assert!(r.compare(&long).same);
    assert!(r.compare("row 0\n").same);
    assert!(r.compare(&many_lines(60_000, "row").replace("row 59999\n", "")).same);
    assert!(!r.compare(&long.replace("row 30000\n", "row 30000x\n")).same);
    assert!(start.elapsed() < Duration::from_secs(20), "took {:?}", start.elapsed());
}

#[test]
fn optional_slots_in_the_middle_are_still_matched_exactly() {
    // required lines must stay in order around optional ones that repeat the same text
    let r = reference(&["a\nx\nx\nb\nx\nc\n", "a\nb\nc\n"]);
    assert!(r.compare("a\nb\nc\n").same);
    assert!(r.compare("a\nx\nb\nx\nc\n").same);
    assert!(r.compare("a\nx\nx\nb\nc\n").same);
    assert!(!r.compare("a\nx\nx\nx\nb\nc\n").same, "more x than the original ever printed");
    assert!(!r.compare("a\nx\nc\n").same, "b is required");
}

#[test]
fn a_huge_output_that_differs_everywhere_gets_a_first_difference_and_does_not_overflow() {
    let original = many_lines(100_000, "line");
    let r = reference(&[&original]);
    let candidate = (0..100_000).map(|i| format!("lane {i}\n")).collect::<String>();
    // run in a thread with the default test stack: the diff must not recurse deeply
    let v = std::thread::Builder::new()
        .stack_size(2 * 1024 * 1024)
        .spawn(move || r.compare(&candidate))
        .unwrap()
        .join()
        .unwrap();
    assert!(!v.same);
    assert!(v.diff.contains("-line 0") && v.diff.contains("+lane 0"), "{}", v.diff);
    assert!(v.diff.contains("too long"), "{}", v.diff);
    assert!(v.diff.lines().count() <= 40);
}

// ----------------------------------------------------------------- big files with a control

#[test]
fn a_big_file_that_is_stable_and_changed_is_reported_even_with_ignore_lines() {
    let big = |last: &str| -> String { format!("{}{last}\n", "0123456789abcdef\n".repeat(300_000)) };
    let base = tree_with(&[("out/big.log", &big("end"))]);
    let candidate = tree_with(&[("out/big.log", &big("END"))]);
    let keep = TempDir::new().unwrap();
    let a = collect(base.path(), &globs(&["out/*"]), Some(&keep.path().join("a"))).unwrap();
    let b = collect(base.path(), &globs(&["out/*"]), Some(&keep.path().join("b"))).unwrap();
    let c = collect(candidate.path(), &globs(&["out/*"]), Some(&keep.path().join("c"))).unwrap();
    assert!(a.files[0].size > TEXT_LIMIT);
    for ignore in [vec![], globs(&["^timestamp"])] {
        let verdict = compare_outputs(&[&a, &b], &c, &ignore).unwrap();
        assert_eq!(verdict.diffs.len(), 1, "ignore_lines {ignore:?}: {verdict:?}");
        assert!(verdict.diffs[0].problem.contains("different content"), "{}", verdict.diffs[0].problem);
        assert_eq!(verdict.loose_files, 0);
    }
}

#[test]
fn a_save_folder_inside_the_tree_is_not_collected_on_the_next_call() {
    let tree = tree_with(&[("out/a.csv", "1\n"), ("out/b.csv", "2\n")]);
    let keep = tree.path().join("keep");
    let first = collect(tree.path(), &globs(&["**/*.csv"]), Some(&keep)).unwrap();
    let second = collect(tree.path(), &globs(&["**/*.csv"]), Some(&keep)).unwrap();
    assert_eq!(first.files.len(), 2);
    assert_eq!(second.files.len(), 2, "{:?}", second.files.iter().map(|f| &f.path).collect::<Vec<_>>());
}

#[test]
fn an_output_too_uneven_to_decide_in_the_budget_is_not_called_the_same() {
    // every line is a pattern, so every candidate line has to be tried against every slot it may fill
    let runs: Vec<String> =
        (0..2).map(|k| (0..50).map(|i| format!("id {i}{}\n", "a".repeat(k + 1))).collect()).collect();
    let r = reference(&[&runs[0], &runs[1], "id 0a\n"]);
    let lines: Vec<String> = (0..50).map(|i| format!("id {i}a")).collect();
    assert_eq!(r.accepts_within(&lines, 0), None, "no work allowed: it says it cannot tell");
    assert_ne!(r.accepts_within(&lines, MATCH_BUDGET), Some(false));
}
