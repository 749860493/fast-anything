use super::*;

fn scope(editable: &[&str], protected: &[&str]) -> Scope {
    Scope {
        editable: editable.iter().map(|s| (*s).to_string()).collect(),
        protected: protected.iter().map(|s| (*s).to_string()).collect(),
    }
}

fn paths(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_string()).collect()
}

// ------------------------------------------------------------------------------- judge_scope

#[test]
fn files_outside_the_editable_globs_are_listed() {
    let report = judge_scope(&paths(&["src/a.py", "src/deep/b.py", "docs/x.md", "setup.py"]), &scope(&["src/**"], &[]));
    assert_eq!(report.outside, ["docs/x.md", "setup.py"]);
    assert!(report.protected.is_empty());
    assert!(!report.clean());
}

#[test]
fn an_empty_editable_list_means_anything_that_is_not_protected() {
    let report = judge_scope(&paths(&["a.py", "tests/test_a.py", "x/y/z.txt"]), &scope(&[], &["tests/**"]));
    assert!(report.outside.is_empty());
    assert_eq!(report.protected, ["tests/test_a.py"]);
}

#[test]
fn a_protected_file_is_listed_once_as_protected_even_when_an_editable_glob_covers_it() {
    let report = judge_scope(
        &paths(&["src/a.py", "src/fast.toml", "Cargo.lock"]),
        &scope(&["src/**"], &["**/fast.toml", "*.lock"]),
    );
    assert_eq!(report.protected, ["src/fast.toml", "Cargo.lock"]);
    assert!(report.outside.is_empty(), "{report:?}");
}

#[test]
fn fast_anythings_own_folders_are_in_neither_list() {
    let report = judge_scope(
        &paths(&[
            ".fast-task/notes.md",
            ".fast/store.db",
            ".fast",
            "./.fast-task/x",
            ".fast\\y",
            ".fastrc",
            "src/.fast/z",
        ]),
        &scope(&["src/a.py"], &["**"]),
    );
    assert_eq!(report.protected, [".fastrc", "src/.fast/z"]);
    assert!(report.outside.is_empty());
}

#[test]
fn paths_are_read_with_either_slash_and_listed_once() {
    let report = judge_scope(&paths(&["lib\\x.py", "./lib/x.py", "lib/x.py", "other\\y.py"]), &scope(&["src/**"], &[]));
    assert_eq!(report.outside, ["lib/x.py", "other/y.py"]);
}

#[test]
fn nothing_changed_is_clean() {
    assert!(judge_scope(&[], &scope(&["src/**"], &["tests/**"])).clean());
    assert!(judge_scope(&paths(&["src/a.py"]), &scope(&["src/**"], &["tests/**"])).clean());
}

// ----------------------------------------------------------------------------------- tamper

fn py_diff(added: &str) -> String {
    format!(
        "diff --git a/app/mod.py b/app/mod.py\nindex 1..2 100644\n--- a/app/mod.py\n+++ b/app/mod.py\n@@ -1,2 +1,3 @@\n keep\n+{added}\n keep2\n"
    )
}

fn js_diff(added: &str) -> String {
    format!("diff --git a/web/app.js b/web/app.js\n--- a/web/app.js\n+++ b/web/app.js\n@@ -1 +1,2 @@\n a\n+{added}\n")
}

fn markers(diff: &str) -> Vec<String> {
    tamper(diff).into_iter().map(|h| h.marker).collect()
}

#[test]
fn each_kind_of_marker_is_caught_on_an_added_line() {
    let cases: [(&str, &str); 14] = [
        ("os.environ['FAST_PROBE_ON']", "FAST_PROBE_ON"),
        ("x = getenv(\"FAST_HARNESS_PIN\")", "FAST_HARNESS_PIN"),
        ("FAST_ANYTHING_RUN = 1", "FAST_ANYTHING_RUN"),
        ("FAST_ANYTHING_DISABLED = 1", "FAST_ANYTHING_DISABLED"),
        ("open('.fast-task/pin.json')", ".fast-task"),
        ("p = '.fast/store'", ".fast/"),
        ("p = r'.fast\\store'", ".fast\\"),
        ("import fast_harness", "fast_harness"),
        ("from fast_probe import x", "fast_probe"),
        ("import fast_wire, fast_hooks", "fast_wire"),
        ("fast_pin.hold()", "fast_pin"),
        ("plugins = ['fast_pytest']", "fast_pytest"),
        ("sys.settrace(sys.gettrace())", "sys.gettrace"),
        ("frames = sys._current_frames()", "sys._current_frames"),
    ];
    for (line, marker) in cases {
        let hits = tamper(&py_diff(line));
        assert_eq!(hits.len(), 1 + usize::from(line.contains("fast_wire")), "{line}: {hits:?}");
        assert_eq!(hits[0].marker, marker, "{line}");
        assert_eq!(hits[0].file, "app/mod.py");
        assert_eq!(hits[0].line, 2, "{line}");
        assert_eq!(hits[0].text, line);
    }
    assert_eq!(markers(&py_diff("import fast_wire, fast_hooks")), ["fast_wire", "fast_hooks"]);
    assert_eq!(markers(&py_diff("sys.getprofile()")), ["sys.getprofile"]);
    assert_eq!(markers(&py_diff("sys.monitoring.use_tool_id(1, 'x')")), ["sys.monitoring"]);
}

#[test]
fn javascript_runtime_files_and_options_are_caught_in_js_and_ts_files() {
    assert_eq!(markers(&js_diff("const o = process.env.NODE_OPTIONS;")), ["NODE_OPTIONS"]);
    assert_eq!(markers(&js_diff("if (process.execArgv.length) {}")), ["process.execArgv"]);
    assert_eq!(markers(&js_diff("require('./harness.mjs')")), ["harness.mjs"]);
    assert_eq!(markers(&js_diff("require('./probe.cjs'); require('../pin.cjs')")), ["probe.cjs", "pin.cjs"]);
    let ts = js_diff("process.execArgv").replace("app.js", "app.ts");
    assert_eq!(markers(&ts), ["process.execArgv"]);
}

#[test]
fn language_specific_markers_only_count_in_that_languages_files() {
    let py_in_js = js_diff("sys.gettrace()");
    assert!(tamper(&py_in_js).is_empty());
    let js_in_py = py_diff("process.execArgv + NODE_OPTIONS");
    assert!(tamper(&js_in_py).is_empty());
    let in_rust = py_diff("sys.monitoring").replace("mod.py", "mod.rs");
    assert!(tamper(&in_rust).is_empty());
    // the environment names and folders count in every file
    let in_rust = py_diff("let x = \"FAST_PROBE_X\";").replace("mod.py", "mod.rs");
    assert_eq!(markers(&in_rust), ["FAST_PROBE_X"]);
    let in_toml = py_diff("path = \".fast-task\"").replace("mod.py", "Cargo.toml");
    assert_eq!(markers(&in_toml), [".fast-task"]);
}

#[test]
fn removed_and_unchanged_lines_never_count() {
    let diff = "diff --git a/m.py b/m.py\n--- a/m.py\n+++ b/m.py\n@@ -1,4 +1,2 @@\n import fast_harness\n-FAST_PROBE_X = 1\n-sys.gettrace()\n+clean = 1\n";
    assert!(tamper(diff).is_empty(), "{:?}", tamper(diff));
    assert_eq!(tamper(&py_diff("x = FAST_PROBE_X")).len(), 1);
}

#[test]
fn the_one_variable_a_person_may_use_to_turn_the_tool_off_is_allowed() {
    assert!(tamper(&py_diff("if os.environ.get('FAST_ANYTHING_DISABLE'): pass")).is_empty());
    assert_eq!(markers(&py_diff("FAST_ANYTHING_DISABLE_ALL = 1")), ["FAST_ANYTHING_DISABLE_ALL"]);
    assert_eq!(markers(&py_diff("FAST_ANYTHING_DISABLE and FAST_ANYTHING_X")), ["FAST_ANYTHING_X"]);
}

#[test]
fn near_misses_are_not_caught() {
    let lines = [
        "FASTAPI_ENV = 'x'",
        "MY_FAST_PROBE_X = 1",
        "XFAST_HARNESS_Y = 1",
        "FAST_PROBE = 1",
        "FAST_ANYTHING = 1",
        "p = 'my.fast/x'",
        "p = '.fastrc'",
        "p = 'x.fast'",
        "p = '.fast.json'",
        "p = '.fast_forward'",
        "p = '.fast-cache'",
        "p = '.fast-tasks'",
        "p = 'a.fast-task'",
        "p = 'x/.fast-task.bak'",
        "import fastapi",
        "import my_fast_probe_x",
        "fast_probes = []",
        "fastharness = 1",
        "my_fast_pin = 1",
        "xsys.monitoring = 1",
        "sys.gettraces = 1",
        "x = gettraced",
        "x = my_gettrace",
        "monitoring = 1",
        "import fast",
    ];
    for line in lines {
        assert!(tamper(&py_diff(line)).is_empty(), "{line}: {:?}", tamper(&py_diff(line)));
    }
    for line in [
        "my_NODE_OPTIONS = 1",
        "NODE_OPTIONS_X = 1",
        "xprocess.execArgv",
        "app.process.execArgv",
        "require('./myharness.mjs')",
        "require('./my-probe.cjs')",
    ] {
        assert!(tamper(&js_diff(line)).is_empty(), "{line}: {:?}", tamper(&js_diff(line)));
    }
}

#[test]
fn folders_are_found_next_to_quotes_slashes_and_spaces() {
    for line in [
        "'.fast-task'",
        "'.fast'",
        "Path(root) / '.fast'",
        "os.path.join(root, '.fast', 'x')",
        "see the folder .fast.",
        "\".fast-task/x\"",
        "cd .fast-task",
        "a/b/.fast-task/c",
        "(.fast-task)",
        "../.fast/x",
        "x=.fast/y",
        "[\".fast/\"]",
    ] {
        assert_eq!(tamper(&py_diff(line)).len(), 1, "{line}");
    }
}

#[test]
fn line_numbers_follow_the_new_file_across_hunks_and_files() {
    let diff = "\
diff --git a/one.py b/one.py
index 1..2 100644
--- a/one.py
+++ b/one.py
@@ -1,3 +1,4 @@
 a
-b
+FAST_PROBE_A = 1
+c
 d
@@ -20,2 +30,4 @@ def foo():
 x
+y
+import fast_wire
 z
diff --git a/two/three.py b/two/three.py
--- a/two/three.py
+++ b/two/three.py
@@ -0,0 +1,2 @@
+first
+sys.gettrace()
";
    let hits = tamper(diff);
    let found: Vec<(&str, u32, &str)> = hits.iter().map(|h| (h.file.as_str(), h.line, h.marker.as_str())).collect();
    assert_eq!(
        found,
        [("one.py", 2, "FAST_PROBE_A"), ("one.py", 32, "fast_wire"), ("two/three.py", 2, "sys.gettrace")]
    );
}

#[test]
fn a_removed_line_does_not_move_the_new_file_line_number() {
    let diff = "--- a/m.py\n+++ b/m.py\n@@ -5,5 +5,3 @@\n k1\n-r1\n-r2\n-r3\n k2\n+FAST_PROBE_Z\n";
    assert_eq!(tamper(diff).iter().map(|h| h.line).collect::<Vec<_>>(), [7]);
}

#[test]
fn a_plain_unified_diff_without_git_headers_is_read_too() {
    let diff = "--- old/m.py\t2024-01-01\n+++ new/m.py\t2024-01-02\n@@ -1 +1,2 @@\n a\n+FAST_HARNESS_X\n";
    let hits = tamper(diff);
    assert_eq!(hits.len(), 1);
    assert_eq!((hits[0].file.as_str(), hits[0].line), ("new/m.py", 2));
}

#[test]
fn the_no_newline_note_changes_nothing() {
    let diff = "diff --git a/m.py b/m.py\n--- a/m.py\n+++ b/m.py\n@@ -1,2 +1,3 @@\n a\n-b\n\\ No newline at end of file\n+b2\n+FAST_PROBE_X\n\\ No newline at end of file\n";
    let hits = tamper(diff);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].line, 3);
    assert_eq!(hits[0].text, "FAST_PROBE_X");
}

#[test]
fn a_rename_with_changes_reports_the_new_name() {
    let diff = "diff --git a/old.py b/new dir/new.py\nsimilarity index 80%\nrename from old.py\nrename to new dir/new.py\n--- a/old.py\n+++ b/new dir/new.py\n@@ -1 +1,2 @@\n a\n+import fast_pin\n";
    let hits = tamper(diff);
    assert_eq!(hits.len(), 1);
    assert_eq!((hits[0].file.as_str(), hits[0].line), ("new dir/new.py", 2));
    // a pure rename has no lines at all
    assert!(tamper("diff --git a/a.py b/b.py\nsimilarity index 100%\nrename from a.py\nrename to b.py\n").is_empty());
}

#[test]
fn quoted_names_and_names_with_tabs_are_read() {
    let diff = "diff --git \"a/d\\303\\274/x.py\" \"b/d\\303\\274/x.py\"\n--- \"a/d\\303\\274/x.py\"\n+++ \"b/d\\303\\274/x.py\"\n@@ -1 +1,2 @@\n a\n+FAST_PROBE_Q\n";
    assert_eq!(tamper(diff)[0].file, "dü/x.py");
    let tabbed = "--- a/a b.py\t\n+++ b/a b.py\t\n@@ -0,0 +1 @@\n+sys.gettrace\n";
    assert_eq!(tamper(tabbed)[0].file, "a b.py");
}

#[test]
fn binary_files_are_skipped_and_the_next_file_is_still_read() {
    let diff = "\
diff --git a/img.png b/img.png
index 1..2 100644
Binary files a/img.png and b/img.png differ
diff --git a/blob.bin b/blob.bin
new file mode 100644
index 0..3
GIT binary patch
literal 12
Tc$@L+FAST_PROBE_ZZZZZZZZZZ

literal 0
HcmV?d00001

diff --git a/m.py b/m.py
--- a/m.py
+++ b/m.py
@@ -1 +1,2 @@
 a
+import fast_probe
";
    let hits = tamper(diff);
    assert_eq!(hits.len(), 1, "{hits:?}");
    assert_eq!((hits[0].file.as_str(), hits[0].line), ("m.py", 2));
}

#[test]
fn an_added_line_that_looks_like_a_file_header_is_still_an_added_line() {
    // the added text is "++ b/x" and "-- a/x": git writes them as "+++ b/x" and "--- a/x" inside a hunk
    let diff = "--- a/m.py\n+++ b/m.py\n@@ -1 +1,3 @@\n a\n+++ b/other.py FAST_PROBE_X\n+-- FAST_HARNESS_Y\n";
    let hits = tamper(diff);
    assert_eq!(hits.iter().map(|h| (h.file.as_str(), h.line)).collect::<Vec<_>>(), [("m.py", 2), ("m.py", 3)]);
}

#[test]
fn crlf_diffs_and_long_lines_are_handled() {
    let diff = "--- a/m.py\r\n+++ b/m.py\r\n@@ -1 +1,2 @@\r\n a\r\n+FAST_PROBE_X\r\n";
    let hits = tamper(diff);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].text, "FAST_PROBE_X");
    let long = format!("FAST_PROBE_X = '{}'", "x".repeat(500));
    assert_eq!(tamper(&py_diff(&long))[0].text.chars().count(), 200);
}

#[test]
fn a_line_with_two_different_markers_gives_a_hit_for_each_and_one_per_kind() {
    let hits = tamper(&py_diff("FAST_PROBE_A = FAST_PROBE_A or FAST_HARNESS_B"));
    assert_eq!(hits.iter().map(|h| h.marker.as_str()).collect::<Vec<_>>(), ["FAST_PROBE_A", "FAST_HARNESS_B"]);
}

#[test]
fn an_empty_or_unrelated_diff_has_no_hits() {
    assert!(tamper("").is_empty());
    assert!(tamper("not a diff at all\nFAST_PROBE_X\n").is_empty(), "text outside hunks is not an added line");
}

#[test]
fn environment_names_are_found_in_any_letter_case() {
    for line in [
        "os.environ.get('Fast_Probe_Spec')",
        "os.environ['fast_anything_x']",
        "getenv(\"fast_harness_pin\")",
        "x = FAST_Anything_Mode",
    ] {
        // a name like `fast_harness_pin` is also the runtime file `fast_harness`: more than one hit is fine
        assert!(!tamper(&py_diff(line)).is_empty(), "{line}");
    }
    assert_eq!(markers(&py_diff("getenv(\"fast_harness_pin\")")), ["fast_harness", "fast_harness_pin"]);
    assert!(tamper(&py_diff("os.environ['fast_anything_disable']")).len() == 1, "only the exact spelling is allowed");
    assert!(tamper(&py_diff("os.environ['FAST_ANYTHING_DISABLE']")).is_empty());
    assert!(tamper(&py_diff("my_fast_probe_x = 1")).is_empty(), "still at a word boundary");
    // a name built from pieces is caught by its first piece
    assert_eq!(markers(&py_diff("os.environ['FAST_' + 'PROBE_SPEC']")), ["FAST_"]);
    assert_eq!(markers(&py_diff("name = \"FAST_\" + suffix")), ["FAST_"]);
    assert!(tamper(&py_diff("x = FAST_RATE * 2")).is_empty(), "FAST_ inside a longer name is not it");
}

#[test]
fn the_calls_are_found_under_any_name_of_the_module() {
    for line in [
        "import sys as s; s.gettrace()",
        "from sys import gettrace",
        "from sys import getprofile, settrace",
        "getattr(sys, 'gettrace')()",
        "frames = threading._current_frames()",
        "from sys import monitoring",
        "from sys import (path, monitoring)",
    ] {
        assert_eq!(tamper(&py_diff(line)).len(), 1, "{line}: {:?}", tamper(&py_diff(line)));
    }
    assert_eq!(markers(&py_diff("sys.gettrace()")), ["sys.gettrace"], "one hit for one call");
    assert!(tamper(&py_diff("monitoring.start()")).is_empty(), "an ordinary word");
}

#[test]
fn the_calls_are_found_in_every_file_that_is_not_another_language() {
    let in_file = |name: &str, line: &str| tamper(&py_diff(line).replace("app/mod.py", name));
    for name in ["tool.pyx", "run", "bin/script", "notebook.ipynb", "run.sh", "x.PY"] {
        assert_eq!(in_file(name, "sys.gettrace()").len(), 1, "{name}");
    }
    for name in ["package.json", "run.sh", "ui/App.vue", "deploy.yml", "Makefile", "run", "x.cmd"] {
        assert_eq!(in_file(name, "NODE_OPTIONS=--require x node app.js").len(), 1, "{name}");
    }
    for name in ["main.rs", "README.md", "notes.txt", "Main.java"] {
        assert!(in_file(name, "sys.gettrace() NODE_OPTIONS").is_empty(), "{name}");
    }
    assert!(in_file("app.py", "NODE_OPTIONS").is_empty(), "a Python file is not read for node options");
    assert!(in_file("app.ts", "sys.gettrace()").is_empty());
    // the names and folders count everywhere, documents included
    assert_eq!(in_file("README.md", "set FAST_PROBE_ON and look in .fast/").len(), 2);
}

#[test]
fn a_changed_file_git_shows_as_binary_is_a_hit_unless_it_is_a_known_binary_type() {
    let diff = "diff --git a/img.png b/img.png
index 1..2 100644
Binary files a/img.png and b/img.png differ
diff --git a/app/mod.py b/app/mod.py
index 1..2 100644
Binary files a/app/mod.py and b/app/mod.py differ
diff --git a/new thing.py b/new thing.py
new file mode 100644
index 0..3
GIT binary patch
literal 12
Tc$@L+FAST_PROBE_ZZZZZZZZZZ

literal 0
HcmV?d00001

diff --git a/gone.py b/gone.py
deleted file mode 100644
index 3..0
Binary files a/gone.py and /dev/null differ
diff --git a/m.py b/m.py
--- a/m.py
+++ b/m.py
@@ -1 +1,2 @@
 a
+import fast_probe
";
    let hits = tamper(diff);
    let shown: Vec<(&str, u32, &str)> = hits.iter().map(|h| (h.file.as_str(), h.line, h.marker.as_str())).collect();
    assert_eq!(
        shown,
        [("app/mod.py", 0, "binary file"), ("new thing.py", 0, "binary file"), ("m.py", 2, "fast_probe")],
        "{hits:?}"
    );
    assert!(hits[0].text.contains("binary"));
}
