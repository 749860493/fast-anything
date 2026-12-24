//! What a candidate changed: functions are compared by code, not by text.

use crate::{ChangeKind, SymbolChange, TreeDiff, diff_trees};

const PY: &str = r#"import os

LIMIT = 10


def total(rows, scale=1):
    """Sum the rows."""
    out = 0
    for row in rows:
        out += row * scale
    return out


def helper(x):
    return x + 1


class Box:
    size = 3

    def area(self):
        return self.size * self.size

    def grow(self, by):
        def step(v):
            return v + by
        return step(self.size)
"#;

const TS: &str = r#"import { Row } from "./row";

export const LIMIT = 10;

/** Sum rows. */
export function total(rows: Row[], scale = 1): number {
  let out = 0;
  for (const row of rows) {
    out += row.v * scale;
  }
  return out;
}

export const double = (x: number) => x * 2;

export class Box {
  size = 3;
  area(): number {
    return this.size * this.size;
  }
  grow(by: number) {
    const step = (v: number) => v + by;
    return step(this.size);
  }
}
"#;

/// Writes `base` and `candidate` as the same file in two trees and compares them.
fn diff_one(path: &str, base: Option<&str>, candidate: Option<&str>) -> TreeDiff {
    let (b, c) = (tempfile::tempdir().expect("temp"), tempfile::tempdir().expect("temp"));
    for (dir, text) in [(&b, base), (&c, candidate)] {
        if let Some(text) = text {
            let full = dir.path().join(path);
            std::fs::create_dir_all(full.parent().expect("parent")).expect("mkdir");
            std::fs::write(full, text).expect("write");
        }
    }
    diff_trees(b.path(), c.path(), &[path.to_string()]).expect("diff")
}

fn change(id: &str, kind: ChangeKind, line: u32) -> SymbolChange {
    SymbolChange { id: id.to_string(), kind, line }
}

fn same(path: &str, base: &str, candidate: &str) -> TreeDiff {
    diff_one(path, Some(base), Some(candidate))
}

fn nothing() -> TreeDiff {
    TreeDiff::default()
}

#[test]
fn python_a_body_edit_is_a_change_of_that_function_only() {
    let new = PY.replace("out += row * scale", "out += row + scale");
    let d = same("m.py", PY, &new);
    assert_eq!(d.functions, vec![change("m.py::total", ChangeKind::Changed, 6)]);
    assert!(d.module_level.is_empty() && d.other_files.is_empty());
}

#[test]
fn python_a_signature_edit_is_a_change() {
    let d = same("m.py", PY, &PY.replace("def total(rows, scale=1):", "def total(rows, scale=2):"));
    assert_eq!(d.functions, vec![change("m.py::total", ChangeKind::Changed, 6)]);
    let d = same("m.py", PY, &PY.replace("def total(rows, scale=1):", "def total(rows, scale=1) -> int:"));
    assert_eq!(d.functions.len(), 1);
}

#[test]
fn python_a_decorator_is_part_of_the_function() {
    let new = PY.replace("def helper(x):", "@cache\ndef helper(x):");
    let d = same("m.py", PY, &new);
    assert_eq!(d.functions.len(), 1);
    assert_eq!(d.functions[0].id, "m.py::helper");
    assert_eq!(d.functions[0].kind, ChangeKind::Changed);
}

#[test]
fn python_comment_only_edits_are_no_change() {
    let new = PY
        .replace("    out = 0\n", "    out = 0  # start here\n    # a whole line of explaining\n")
        .replace("import os\n", "# the module\nimport os  # for paths\n");
    assert_eq!(same("m.py", PY, &new), nothing());
}

#[test]
fn python_re_indenting_re_wrapping_and_blank_lines_are_no_change() {
    let two = PY.replace("    ", "  ");
    assert_eq!(same("m.py", PY, &two), nothing());
    let wrapped =
        PY.replace("    return step(self.size)\n", "    return step(\n            self.size\n        )\n\n\n");
    assert_eq!(same("m.py", PY, &wrapped), nothing());
}

#[test]
fn python_a_docstring_edit_is_no_change() {
    let edited = PY.replace("\"\"\"Sum the rows.\"\"\"", "\"\"\"Add all the rows up, one by one.\"\"\"");
    assert_eq!(same("m.py", PY, &edited), nothing());
    let removed = PY.replace("    \"\"\"Sum the rows.\"\"\"\n", "");
    assert_eq!(same("m.py", PY, &removed), nothing());
    let added = PY.replace("def helper(x):\n", "def helper(x):\n    \"\"\"Add one.\"\"\"\n");
    assert_eq!(same("m.py", PY, &added), nothing());
    let module_doc = format!("\"\"\"The module.\"\"\"\n{PY}");
    assert_eq!(same("m.py", PY, &module_doc), nothing());
}

#[test]
fn python_a_string_that_is_not_a_docstring_is_a_change() {
    let base = "def f():\n    x = 1\n    \"not a docstring\"\n    return x\n";
    let new = "def f():\n    x = 1\n    \"another\"\n    return x\n";
    assert_eq!(same("m.py", base, new).functions.len(), 1);
}

#[test]
fn python_an_added_helper() {
    let new = format!("{PY}\n\ndef extra(a, b):\n    return a * b\n");
    let d = same("m.py", PY, &new);
    assert_eq!(d.functions, vec![change("m.py::extra", ChangeKind::Added, 30)]);
    assert!(d.module_level.is_empty());
}

#[test]
fn python_a_removed_function_has_the_base_line() {
    let new = PY.replace("def helper(x):\n    return x + 1\n\n\n", "");
    let d = same("m.py", PY, &new);
    assert_eq!(d.functions, vec![change("m.py::helper", ChangeKind::Removed, 14)]);
}

#[test]
fn python_a_renamed_function_is_removed_and_added() {
    let d = same("m.py", PY, &PY.replace("def helper(x):", "def assist(x):"));
    assert_eq!(
        d.functions,
        vec![change("m.py::assist", ChangeKind::Added, 14), change("m.py::helper", ChangeKind::Removed, 14)]
    );
}

#[test]
fn python_a_change_inside_a_nested_closure_is_one_change_of_the_outer_function() {
    let d = same("m.py", PY, &PY.replace("return v + by", "return v - by"));
    assert_eq!(d.functions, vec![change("m.py::Box.grow", ChangeKind::Changed, 24)]);
    let both =
        PY.replace("return v + by", "return v - by").replace("return step(self.size)", "return step(self.size + 1)");
    assert_eq!(same("m.py", PY, &both).functions.len(), 1);
}

#[test]
fn python_methods_are_functions_and_the_class_is_never_listed() {
    let d = same("m.py", PY, &PY.replace("return self.size * self.size", "return self.size + self.size"));
    assert_eq!(d.functions, vec![change("m.py::Box.area", ChangeKind::Changed, 21)]);
    let d = same("m.py", PY, &PY.replace("class Box:", "class Box(object):"));
    assert!(d.functions.is_empty(), "{d:?}");
    assert_eq!(d.module_level, ["m.py"], "the class header is module-level code");
}

#[test]
fn python_a_changed_constant_is_module_level_only() {
    let d = same("m.py", PY, &PY.replace("LIMIT = 10", "LIMIT = 11"));
    assert!(d.functions.is_empty());
    assert_eq!(d.module_level, ["m.py"]);
    let d = same("m.py", PY, &PY.replace("    size = 3", "    size = 4"));
    assert!(d.functions.is_empty());
    assert_eq!(d.module_level, ["m.py"]);
}

#[test]
fn python_a_changed_import_is_module_level_only() {
    let d = same("m.py", PY, &PY.replace("import os", "import os\nimport sys"));
    assert!(d.functions.is_empty());
    assert_eq!(d.module_level, ["m.py"]);
}

#[test]
fn python_a_new_file_and_a_deleted_file() {
    let d = diff_one("pkg/new.py", None, Some(PY));
    let ids: Vec<&str> = d.functions.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, ["pkg/new.py::Box.area", "pkg/new.py::Box.grow", "pkg/new.py::helper", "pkg/new.py::total"]);
    assert!(d.functions.iter().all(|c| c.kind == ChangeKind::Added));
    assert_eq!(d.module_level, ["pkg/new.py"], "its imports and constants are new code too");

    let d = diff_one("pkg/old.py", Some(PY), None);
    assert_eq!(d.functions.len(), 4);
    assert!(d.functions.iter().all(|c| c.kind == ChangeKind::Removed));
    assert_eq!(d.module_level, ["pkg/old.py"]);

    let only_functions = diff_one("f.py", None, Some("def f():\n    return 1\n"));
    assert_eq!(only_functions.functions, vec![change("f.py::f", ChangeKind::Added, 1)]);
    assert!(only_functions.module_level.is_empty());
}

#[test]
fn python_crlf_against_lf_is_no_change() {
    let crlf = PY.replace('\n', "\r\n");
    assert_eq!(same("m.py", PY, &crlf), nothing());
    let with_string = "def f():\n    return \"\"\"one\n    two\"\"\"\n";
    assert_eq!(same("m.py", with_string, &with_string.replace('\n', "\r\n")), nothing());
}

#[test]
fn python_a_function_defined_twice_is_one_entry() {
    let base = "class A:\n    @property\n    def n(self):\n        return 1\n\n    @n.setter\n    def n(self, v):\n        self._n = v\n";
    let d = same("m.py", base, &base.replace("self._n = v", "self._n = v + 1"));
    assert_eq!(d.functions, vec![change("m.py::A.n", ChangeKind::Changed, 3)]);
}

#[test]
fn typescript_a_body_edit_a_signature_edit_and_an_arrow_edit() {
    let d = same("m.ts", TS, &TS.replace("out += row.v * scale;", "out += row.v + scale;"));
    assert_eq!(d.functions, vec![change("m.ts::total", ChangeKind::Changed, 6)]);
    let d = same("m.ts", TS, &TS.replace("scale = 1): number", "scale = 2): number"));
    assert_eq!(d.functions, vec![change("m.ts::total", ChangeKind::Changed, 6)]);
    let d = same("m.ts", TS, &TS.replace("(x: number) => x * 2", "(x: number) => x * 3"));
    assert_eq!(d.functions, vec![change("m.ts::double", ChangeKind::Changed, 14)]);
    let d = same("m.ts", TS, &TS.replace("(x: number) => x * 2", "(x: bigint) => x * 2"));
    assert_eq!(d.functions.len(), 1, "a type is part of the signature");
}

#[test]
fn typescript_comments_indentation_and_wrapping_are_no_change() {
    let new = TS
        .replace("/** Sum rows. */", "/**\n * Sum all the rows.\n * More words.\n */")
        .replace("  let out = 0;\n", "  let out = 0; // start\n  // explain\n")
        .replace("  ", "    ");
    assert_eq!(same("m.ts", TS, &new), nothing());
    let wrapped = TS
        .replace("return step(this.size);", "return step(\n      this.size,\n    );")
        .replace("this.size,\n", "this.size\n");
    assert_eq!(same("m.ts", TS, &wrapped), nothing());
}

#[test]
fn typescript_a_change_inside_a_nested_closure_is_one_change_of_the_outer_function() {
    let d = same("m.ts", TS, &TS.replace("(v: number) => v + by", "(v: number) => v - by"));
    assert_eq!(d.functions, vec![change("m.ts::Box.grow", ChangeKind::Changed, 21)]);
}

#[test]
fn typescript_added_removed_and_renamed_functions() {
    let added = format!("{TS}\nexport function extra(a: number) {{\n  return a;\n}}\n");
    assert_eq!(same("m.ts", TS, &added).functions, vec![change("m.ts::extra", ChangeKind::Added, 27)]);
    let removed = TS.replace("export const double = (x: number) => x * 2;\n\n", "");
    assert_eq!(same("m.ts", TS, &removed).functions, vec![change("m.ts::double", ChangeKind::Removed, 14)]);
    let renamed = TS.replace("const double =", "const twice =");
    assert_eq!(
        same("m.ts", TS, &renamed).functions,
        vec![change("m.ts::double", ChangeKind::Removed, 14), change("m.ts::twice", ChangeKind::Added, 14)]
    );
}

#[test]
fn typescript_constants_and_imports_are_module_level() {
    let d = same("m.ts", TS, &TS.replace("LIMIT = 10", "LIMIT = 11"));
    assert!(d.functions.is_empty());
    assert_eq!(d.module_level, ["m.ts"]);
    let d = same("m.ts", TS, &TS.replace("import { Row } from \"./row\";", "import { Row, Col } from \"./row\";"));
    assert!(d.functions.is_empty());
    assert_eq!(d.module_level, ["m.ts"]);
    let d = same("m.ts", TS, &TS.replace("  size = 3;", "  size = 4;"));
    assert_eq!(d.module_level, ["m.ts"]);
}

#[test]
fn typescript_a_decorated_method_changes_with_its_decorator() {
    let base = "class A {\n  @log(1)\n  run() {\n    return 1;\n  }\n}\n";
    let d = same("a.ts", base, &base.replace("@log(1)", "@log(2)"));
    assert_eq!(d.functions, vec![change("a.ts::A.run", ChangeKind::Changed, 3)]);
    assert!(d.module_level.is_empty(), "{d:?}");
}

#[test]
fn typescript_crlf_against_lf_is_no_change() {
    assert_eq!(same("m.ts", TS, &TS.replace('\n', "\r\n")), nothing());
    let with_template = "export function f() {\n  return `one\n  two`;\n}\n";
    assert_eq!(same("m.ts", with_template, &with_template.replace('\n', "\r\n")), nothing());
}

#[test]
fn javascript_and_tsx_files_are_compared_too() {
    let js = "function a(x) {\n  return x + 1;\n}\n";
    assert_eq!(same("a.js", js, &js.replace("x + 1", "x + 2")).functions.len(), 1);
    let tsx = "export function Row() {\n  return <li>one</li>;\n}\n";
    assert_eq!(same("r.tsx", tsx, &tsx.replace("one", "two")).functions.len(), 1);
    assert_eq!(same("r.tsx", tsx, &tsx.replace("<li>one</li>", "<li>\n    one\n  </li>")).functions.len(), 0);
}

#[test]
fn files_the_map_does_not_index_go_to_other_files() {
    let (b, c) = (tempfile::tempdir().expect("temp"), tempfile::tempdir().expect("temp"));
    std::fs::write(c.path().join("lib.zig"), "func a() {}\n").expect("write");
    std::fs::write(b.path().join("data.json"), "{}").expect("write");
    std::fs::write(c.path().join("data.json"), "{\"a\": 1}").expect("write");
    let paths: Vec<String> =
        ["lib.zig", "data.json", "README.md", "lib.zig"].iter().map(|s| (*s).to_string()).collect();
    let d = diff_trees(b.path(), c.path(), &paths).expect("diff");
    assert_eq!(d.other_files, ["README.md", "data.json", "lib.zig"]);
    assert!(d.functions.is_empty() && d.module_level.is_empty());
}

#[test]
fn the_result_is_sorted_and_covers_several_files() {
    let (b, c) = (tempfile::tempdir().expect("temp"), tempfile::tempdir().expect("temp"));
    for (name, base, cand) in [
        ("z.py", "def z():\n    return 1\n", "def z():\n    return 2\n"),
        ("a.py", "def b():\n    return 1\n", "def b():\n    return 2\n\n\ndef a():\n    return 3\n"),
        ("m.ts", "export const k = 1;\n", "export const k = 2;\n"),
    ] {
        std::fs::write(b.path().join(name), base).expect("write");
        std::fs::write(c.path().join(name), cand).expect("write");
    }
    let paths: Vec<String> = ["z.py", "m.ts", "a.py"].iter().map(|s| (*s).to_string()).collect();
    let d = diff_trees(b.path(), c.path(), &paths).expect("diff");
    let ids: Vec<&str> = d.functions.iter().map(|f| f.id.as_str()).collect();
    assert_eq!(ids, ["a.py::a", "a.py::b", "z.py::z"]);
    assert_eq!(d.module_level, ["m.ts"]);
}

#[test]
fn paths_with_spaces_and_accents_work_and_windows_slashes_are_accepted() {
    let d = same("my app/café ünï.py", "def f():\n    return 1\n", "def f():\n    return 2\n");
    assert_eq!(d.functions, vec![change("my app/café ünï.py::f", ChangeKind::Changed, 1)]);
    let (b, c) = (tempfile::tempdir().expect("temp"), tempfile::tempdir().expect("temp"));
    std::fs::create_dir_all(b.path().join("sub")).expect("mkdir");
    std::fs::create_dir_all(c.path().join("sub")).expect("mkdir");
    std::fs::write(b.path().join("sub/a.py"), "def f():\n    return 1\n").expect("write");
    std::fs::write(c.path().join("sub/a.py"), "def f():\n    return 2\n").expect("write");
    let d = diff_trees(b.path(), c.path(), &["sub\\a.py".to_string()]).expect("diff");
    assert_eq!(d.functions[0].id, "sub/a.py::f");
}

#[test]
fn a_path_that_leaves_the_project_or_exists_nowhere_is_handled() {
    let (b, c) = (tempfile::tempdir().expect("temp"), tempfile::tempdir().expect("temp"));
    let err = diff_trees(b.path(), c.path(), &["../outside.py".to_string()]).expect_err("outside");
    assert!(err.to_string().contains("not a path inside the project"), "{err}");
    let d = diff_trees(b.path(), c.path(), &["ghost.py".to_string()]).expect("diff");
    assert_eq!(d, nothing());
}

#[test]
fn the_diff_can_be_stored_as_json() {
    let d = same("m.py", PY, &PY.replace("LIMIT = 10", "LIMIT = 11").replace("return x + 1", "return x + 2"));
    let json = serde_json::to_string(&d).expect("json");
    assert!(json.contains("\"kind\":\"changed\""), "{json}");
    let back: TreeDiff = serde_json::from_str(&json).expect("back");
    assert_eq!(back, d);
}

fn only_function(d: &TreeDiff, id: &str) {
    assert_eq!(d.functions.len(), 1, "{d:?}");
    assert_eq!(d.functions[0].id, id);
    assert_eq!(d.functions[0].kind, ChangeKind::Changed);
}

#[test]
fn python_a_statement_moved_into_or_out_of_a_block_is_a_change() {
    let base = "def f(xs):\n    found = []\n    for x in xs:\n        if ok(x):\n            found.append(x)\n    return found\n";
    let into_loop = base.replace("    return found", "        return found");
    only_function(&same("a.py", base, &into_loop), "a.py::f");
    let dedent = "def f(xs):\n    for x in xs:\n        log(x)\n        use(x)\n";
    let out_of_loop = "def f(xs):\n    for x in xs:\n        use(x)\n    log(x)\n";
    only_function(&same("a.py", dedent, out_of_loop), "a.py::f");
    let moved_up = "def f(xs):\n    for x in xs:\n        if ok(x):\n            use(x)\n            log(x)\n";
    let moved_up_new = "def f(xs):\n    for x in xs:\n        if ok(x):\n            use(x)\n        log(x)\n";
    only_function(&same("a.py", moved_up, moved_up_new), "a.py::f");
}

#[test]
fn python_a_dangling_else_moved_to_another_if_is_a_change() {
    let outer = "def f(a, b):\n    if a:\n        if b:\n            one()\n    else:\n        two()\n";
    let inner = "def f(a, b):\n    if a:\n        if b:\n            one()\n        else:\n            two()\n";
    only_function(&same("a.py", outer, inner), "a.py::f");
}

#[test]
fn python_a_call_moved_in_or_out_of_finally_is_a_change() {
    let base = "def f():\n    try:\n        a()\n    finally:\n        b()\n    c()\n";
    let moved = "def f():\n    try:\n        a()\n    finally:\n        b()\n        c()\n";
    only_function(&same("a.py", base, moved), "a.py::f");
    only_function(&same("a.py", moved, base), "a.py::f");
}

#[test]
fn python_a_class_attribute_moved_to_module_level_is_a_module_change() {
    let base = "class A:\n    limit = 3\n\n    def m(self):\n        return self.limit\n";
    let moved = "class A:\n    def m(self):\n        return self.limit\n\n\nlimit = 3\n";
    let d = same("a.py", base, moved);
    assert_eq!(d.module_level, ["a.py"], "{d:?}");
    let attr = "class A:\n    x = 1\n    y = 2\n";
    let attr_out = "class A:\n    x = 1\ny = 2\n";
    assert_eq!(same("a.py", attr, attr_out).module_level, ["a.py"]);
}

#[test]
fn python_an_fstring_first_statement_is_code_and_a_plain_one_is_a_docstring() {
    let base = "def f(x):\n    f\"{x}\"\n    return x\n";
    only_function(&same("a.py", base, &base.replace("{x}", "{x + 1}")), "a.py::f");
    let doc = "def f(x):\n    \"\"\"one\"\"\"\n    return x\n";
    assert_eq!(same("a.py", doc, &doc.replace("one", "two")), nothing());
    let joined = "def f(x):\n    \"a\" \"b\"\n    return x\n";
    assert_eq!(same("a.py", joined, &joined.replace("\"b\"", "\"c\"")), nothing());
    let joined_f = "def f(x):\n    \"a\" f\"{x}\"\n    return x\n";
    only_function(&same("a.py", joined_f, &joined_f.replace("{x}", "{x+1}")), "a.py::f");
}

#[test]
fn javascript_a_line_break_after_return_is_a_change() {
    let base = "function f(x) {\n  return x\n}\n";
    let broken = "function f(x) {\n  return\n  x\n}\n";
    only_function(&same("a.js", base, broken), "a.js::f");
    let ts_base = "export function g(x: number) {\n  const y = x\n  ;(y)\n}\n";
    let ts_new = "export function g(x: number) {\n  const y = x\n  (y)\n}\n";
    only_function(&same("a.ts", ts_base, ts_new), "a.ts::g");
}

#[test]
fn javascript_a_statement_moved_into_a_block_is_a_change() {
    let base = "function f(xs) {\n  for (const x of xs) {\n    use(x);\n  }\n  done();\n}\n";
    let moved = "function f(xs) {\n  for (const x of xs) {\n    use(x);\n    done();\n  }\n}\n";
    only_function(&same("a.js", base, moved), "a.js::f");
}

#[test]
fn tsx_a_space_between_inline_elements_is_a_change_and_line_breaks_are_not() {
    let base = "export function P() {\n  return <p><b>x</b> <i>y</i></p>;\n}\n";
    only_function(&same("p.tsx", base, &base.replace("</b> <i>", "</b><i>")), "p.tsx::P");
    let broken = "export function P() {\n  return (\n    <p>\n      <b>x</b>\n      <i>y</i>\n    </p>\n  );\n}\n";
    let tight = "export function P() {\n  return (<p><b>x</b><i>y</i></p>);\n}\n";
    assert_eq!(same("p.tsx", broken, tight), nothing());
    let words = "export function P() {\n  return <p>one   two</p>;\n}\n";
    let wrapped = "export function P() {\n  return <p>\n    one   two\n  </p>;\n}\n";
    assert_eq!(same("p.tsx", words, wrapped), nothing());
    let lead = "export function P() {\n  return <p><b>x</b> y</p>;\n}\n";
    only_function(&same("p.tsx", lead, &lead.replace("</b> y", "</b>y")), "p.tsx::P");
}

#[test]
fn a_file_that_is_not_utf8_compares_its_bytes() {
    let (b, c) = (tempfile::tempdir().expect("temp"), tempfile::tempdir().expect("temp"));
    let head = b"# -*- coding: latin-1 -*-\ndef f():\n    return \"caf";
    let tail = b"\"\n";
    for (dir, byte) in [(&b, 0xe9u8), (&c, 0xe8u8)] {
        let mut bytes = head.to_vec();
        bytes.push(byte);
        bytes.extend_from_slice(tail);
        std::fs::write(dir.path().join("l.py"), bytes).expect("write");
    }
    let d = diff_trees(b.path(), c.path(), &["l.py".to_string()]).expect("diff");
    only_function(&d, "l.py::f");
    let d = diff_trees(b.path(), b.path(), &["l.py".to_string()]).expect("diff");
    assert_eq!(d, nothing());
}

#[test]
fn an_arrow_function_declaration_keyword_is_part_of_the_function() {
    let base = "const g = (x) => x * 2;\n";
    let d = same("k.js", base, &base.replace("const", "let"));
    only_function(&d, "k.js::g");
    assert!(d.module_level.is_empty(), "{d:?}");
    let named = "export function h(x) {\n  return x;\n}\n";
    let d = same("k.js", named, &named.replace("export ", ""));
    assert!(d.functions.is_empty() && d.module_level == ["k.js"], "{d:?}");
}

#[test]
fn an_absolute_path_is_refused_with_a_hint() {
    let (b, c) = (tempfile::tempdir().expect("temp"), tempfile::tempdir().expect("temp"));
    let outside = b.path().join("x.py");
    std::fs::write(&outside, "def f():\n    return 1\n").expect("write");
    let abs = outside.to_string_lossy().replace('\\', "/");
    let mut bad_paths = vec![abs.as_str(), "/etc/x.py", "a/../../x.py", ""];
    if cfg!(windows) {
        bad_paths.push("C:/x.py");
    }
    for bad in bad_paths {
        let err = diff_trees(b.path(), c.path(), &[bad.to_string()]).expect_err("refused");
        let fault = fa_core::fault::Fault::of(&err).expect("a Fault");
        assert_eq!(fault.code, "path-outside-project", "{bad}");
        assert!(fault.hint.as_deref().is_some_and(|h| h.contains("relative")), "{bad}");
    }
}

#[test]
fn stubs_and_declaration_files_are_not_indexed_so_they_are_other_files() {
    let d = same("a.pyi", "def f() -> int: ...\n", "def f() -> str: ...\n");
    assert_eq!(d.other_files, ["a.pyi"]);
    assert!(d.functions.is_empty());
    let d = same("types.d.ts", "export declare function f(): number;\n", "export declare function f(): string;\n");
    assert_eq!(d.other_files, ["types.d.ts"]);
}
