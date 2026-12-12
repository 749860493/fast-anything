//! Plain JavaScript and CommonJS extraction.

use super::*;
use fa_core::graph::SymbolKind;

#[test]
fn the_legacy_fixture_names_commonjs_exports_and_prototype_methods() {
    let f = index_file("src/lib/legacy.js", JS_LEGACY, Language::JavaScript);
    assert_eq!(f.parse_errors, 0);
    let got: Vec<(&str, SymbolKind, bool)> = f.symbols.iter().map(|s| (s.name.as_str(), s.kind, s.exported)).collect();
    assert_eq!(
        got,
        vec![
            ("load", SymbolKind::Function, false),
            ("run", SymbolKind::Function, true),
            ("helper", SymbolKind::Function, true),
            ("Legacy", SymbolKind::Function, false),
            ("Legacy.go", SymbolKind::Method, false),
            ("Legacy.build", SymbolKind::StaticMethod, false),
        ]
    );
}

#[test]
fn require_with_destructuring_and_namespace_binding() {
    let f = index_file("src/lib/legacy.js", JS_LEGACY, Language::JavaScript);
    let got: Vec<(&str, Vec<&str>)> =
        imports(&f).into_iter().map(|i| (i.module.as_str(), i.names.iter().map(String::as_str).collect())).collect();
    assert_eq!(
        got,
        vec![("fs", vec!["* as fs"]), ("./math", vec!["square as sq", "cube"]), ("path", vec!["* as path"])]
    );
}

#[test]
fn iteration_callbacks_count_as_one_loop_level_each() {
    let f = js(
        "function f(rows) {\n  rows.forEach((r) => {\n    r.cells.map((c) => c.value);\n  });\n  return rows.filter((r) => r.ok).map((r) => r.id);\n}\n",
    );
    let s = sym(&f, "f");
    let depths: Vec<u8> = s.loops.iter().map(|l| l.depth).collect();
    assert_eq!(depths, vec![1, 2, 1, 1]);
    let inner = s.calls.iter().find(|c| c.callee == "r.cells.map").expect("inner map");
    assert_eq!(inner.loop_depth, 1, "the map call itself runs inside the forEach callback");
}

#[test]
fn every_iteration_method_is_a_loop() {
    for method in ["forEach", "map", "filter", "reduce", "flatMap", "some", "every", "find"] {
        let f = js(&format!("function f(a) {{ return a.{method}((x) => x); }}\n"));
        assert_eq!(sym(&f, "f").loops.len(), 1, "{method}");
    }
    let f = js("function f(a) { return a.push((x) => x); }\n");
    assert!(sym(&f, "f").loops.is_empty(), "push is not an iteration method");
}

#[test]
fn awaited_calls_are_marked_and_loops_report_their_lines() {
    let f = js(
        "async function load(ids) {\n  const out = [];\n  for (const id of ids) {\n    out.push(await fetch(id));\n  }\n  return out;\n}\n",
    );
    let s = sym(&f, "load");
    assert!(s.is_async);
    let fetch = s.calls.iter().find(|c| c.callee == "fetch").expect("fetch");
    assert!(fetch.awaited);
    assert_eq!((fetch.line, fetch.loop_depth), (4, 1));
    assert_eq!((s.loops[0].line, s.loops[0].end_line), (3, 5));
}

#[test]
fn c_style_for_loops_over_length_report_the_array() {
    let f = js(
        "function f(items) {\n  let s = 0;\n  for (let i = 0; i < items.length; i++) { s += items[i]; }\n  return s;\n}\n",
    );
    let l = &sym(&f, "f").loops[0];
    assert_eq!(l.over.as_deref(), Some("items"));
    assert_eq!(l.depth, 1);
}

#[test]
fn object_literal_methods_arrow_properties_and_nested_functions() {
    let f = js(
        "const api = {\n  get(id) { return id; },\n  list: () => [],\n  async *pages() { yield 1; },\n};\nfunction outer() {\n  function inner() { return 1; }\n  return inner;\n}\n",
    );
    assert_eq!(names(&f), vec!["api.get", "api.list", "api.pages", "outer", "outer.<locals>.inner"]);
    assert!(sym(&f, "api.pages").is_async && sym(&f, "api.pages").is_generator);
}

#[test]
fn es_modules_export_lists_and_default_exports() {
    let f = js("function a() {}\nfunction b() {}\nexport { a };\nexport default function () { return 1; }\n");
    assert!(sym(&f, "a").exported);
    assert!(!sym(&f, "b").exported);
    assert!(sym(&f, "default").exported);
}

#[test]
fn module_exports_assigned_an_object_exports_its_members() {
    let f = js("function a() { return 1; }\nfunction b() { return 2; }\nmodule.exports = { a };\n");
    assert!(sym(&f, "a").exported);
    assert!(!sym(&f, "b").exported);
}

#[test]
fn a_re_export_and_a_bare_require_are_imports() {
    let f = js(
        "export * from './x';\nexport { a as b } from './y';\nexport * as ns from './z';\nrequire('./side-effect');\n",
    );
    let got: Vec<(&str, Vec<&str>)> =
        imports(&f).into_iter().map(|i| (i.module.as_str(), i.names.iter().map(String::as_str).collect())).collect();
    assert_eq!(
        got,
        vec![
            ("./x", vec!["export *"]),
            ("./y", vec!["export a as b"]),
            ("./z", vec!["export * as ns"]),
            ("./side-effect", vec![])
        ]
    );
}

#[test]
fn a_require_inside_a_function_is_not_top_level() {
    let f = js("function f() {\n  const p = require('path');\n  return p;\n}\n");
    assert_eq!(imports(&f).len(), 1);
    assert!(!imports(&f)[0].top_level);
}

#[test]
fn chained_calls_render_as_written_with_empty_parentheses() {
    let f = js("function f(s) { return s.trim().split(',').map((x) => x.length); }\n");
    let callees: Vec<&str> = sym(&f, "f").calls.iter().map(|c| c.callee.as_str()).collect();
    assert!(callees.contains(&"s.trim().split().map"), "{callees:?}");
    assert!(callees.contains(&"s.trim"));
}

#[test]
fn jsx_in_a_js_file_parses() {
    let f = index_file(
        "v.jsx",
        "export const A = () => <div>{[1, 2].map((n) => <b key={n}>{n}</b>)}</div>;\n",
        Language::JavaScript,
    );
    assert_eq!(f.parse_errors, 0);
    assert_eq!(names(&f), vec!["A"]);
}
