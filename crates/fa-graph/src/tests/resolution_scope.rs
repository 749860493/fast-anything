//! Resolution must not confuse a name a function binds itself with the imported or module-level name
//! of the same spelling, must not call a function through an attribute, and must follow default
//! exports and barrel files without blowing up.

use super::*;
use fa_core::graph::Graph;

fn target_of(g: &Graph, file: &str, caller: &str, callee: &str) -> Option<String> {
    let f = g.file(file).unwrap_or_else(|| panic!("no file {file}"));
    let s = f.symbols.iter().find(|s| s.name == caller).unwrap_or_else(|| panic!("no symbol {caller}"));
    s.calls
        .iter()
        .find(|c| c.callee == callee)
        .unwrap_or_else(|| panic!("no call {callee} in {caller}"))
        .resolved
        .clone()
}

// -- a rebound name is not the imported one ------------------------------------------------------

const PY_UTIL: &str = "def helper():\n    return 1\n\ndef other():\n    return 2\n";
const PY_REBINDING: &str = "from util import helper, other\n\ndef assigned(items):\n    helper = items[0]\n    helper()\n\ndef looped(items):\n    for other in items:\n        other()\n\ndef with_as():\n    with open('x') as helper:\n        helper()\n\ndef except_as():\n    try:\n        pass\n    except Exception as other:\n        other()\n\ndef unpacked():\n    (helper, x) = foo()\n    helper()\n\ndef untouched():\n    helper()\n    other()\n\ndef inner_rebinds():\n    helper = make()\n    def inner():\n        helper()\n    return inner\n\ndef walrus(items):\n    if (other := items[0]):\n        other()\n";

#[test]
fn python_a_name_bound_inside_the_function_is_not_the_imported_one() {
    let p = Project::new();
    p.write("util.py", PY_UTIL);
    p.write("main.py", PY_REBINDING);
    let g = p.build().graph;
    for (caller, callee) in [
        ("assigned", "helper"),
        ("looped", "other"),
        ("with_as", "helper"),
        ("except_as", "other"),
        ("unpacked", "helper"),
        ("inner_rebinds.<locals>.inner", "helper"),
        ("walrus", "other"),
    ] {
        assert_eq!(target_of(&g, "main.py", caller, callee), None, "{caller} calls its own `{callee}`");
    }
    assert_eq!(target_of(&g, "main.py", "untouched", "helper").as_deref(), Some("util.py::helper"));
    assert_eq!(target_of(&g, "main.py", "untouched", "other").as_deref(), Some("util.py::other"));
}

const TS_UTIL: &str = "export function helper() { return 1; }\nexport function other() { return 2; }\n";
const TS_REBINDING: &str = "import { helper, other } from './util';\nexport function assigned(items: any[]) { const helper = items[0]; helper(); }\nexport function looped(items: any[]) { for (const helper of items) { helper(); } }\nexport function destructured() { const { helper } = foo(); helper(); }\nexport function caught() { try { go(); } catch (helper) { helper(); } }\nexport function assigns(items: any[]) { let other; other = items[0]; other(); }\nexport function untouched() { helper(); other(); }\nexport function closure(items: any[]) { const helper = items[0]; return () => helper(); }\nexport function arr() { const [helper] = foo(); helper(); }\n";

#[test]
fn typescript_a_name_bound_inside_the_function_is_not_the_imported_one() {
    let p = Project::new();
    p.write("util.ts", TS_UTIL);
    p.write("main.ts", TS_REBINDING);
    let g = p.build().graph;
    for (caller, callee) in [
        ("assigned", "helper"),
        ("looped", "helper"),
        ("destructured", "helper"),
        ("caught", "helper"),
        ("assigns", "other"),
        ("closure", "helper"),
        ("arr", "helper"),
    ] {
        assert_eq!(target_of(&g, "main.ts", caller, callee), None, "{caller} calls its own `{callee}`");
    }
    assert_eq!(target_of(&g, "main.ts", "untouched", "helper").as_deref(), Some("util.ts::helper"));
    assert_eq!(target_of(&g, "main.ts", "untouched", "other").as_deref(), Some("util.ts::other"));
}

// -- an attribute of a function is not a call of it ----------------------------------------------

#[test]
fn python_an_attribute_of_a_function_is_not_a_call_of_that_function() {
    let p = Project::new();
    p.write("m.py", "def parse():\n    return 1\n\ndef other():\n    parse.cache_clear()\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "m.py", "other", "parse.cache_clear"), None);
}

#[test]
fn typescript_a_local_that_shares_a_function_name_is_not_that_function() {
    let p = Project::new();
    p.write("util.ts", "export class C { m() { return 1; } }\n");
    p.write(
        "main.ts",
        "import { C } from './util';\nfunction c() { return 0; }\nexport function a() { var c = new C(); c.m(); }\nexport function b() { { let c = other(); c.m(); } }\nexport function plain() { c.m(); }\n",
    );
    let g = p.build().graph;
    assert_eq!(target_of(&g, "main.ts", "a", "c.m").as_deref(), Some("util.ts::C.m"), "built from `new C()` once");
    assert_eq!(target_of(&g, "main.ts", "b", "c.m"), None, "`c` is a local of unknown type");
    assert_eq!(target_of(&g, "main.ts", "plain", "c.m"), None, "`c` is a function: `c.m` is not a call of it");
}

#[test]
fn python_a_closure_variable_built_from_a_class_resolves_through_the_class() {
    let p = Project::new();
    p.write("util.py", "class C:\n    def m(self):\n        return 1\n");
    p.write(
        "main.py",
        "from util import C\n\ndef c():\n    return 0\n\ndef f():\n    c = C()\n    def inner():\n        return c.m()\n    return inner\n\ndef g():\n    c = C()\n    def inner():\n        c = other()\n        return c.m()\n    return inner\n",
    );
    let g = p.build().graph;
    assert_eq!(target_of(&g, "main.py", "f.<locals>.inner", "c.m").as_deref(), Some("util.py::C.m"));
    assert_eq!(
        target_of(&g, "main.py", "g.<locals>.inner", "c.m"),
        None,
        "the inner function rebinds `c`, so the parent's class does not apply"
    );
}

#[test]
fn an_object_literal_member_is_still_a_call_of_that_member() {
    let p = Project::new();
    p.write("math.ts", "export const helpers = { double(n: number) { return n * 2; } };\n");
    p.write("main.ts", "import { helpers } from './math';\nexport function run() { return helpers.double(2); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "main.ts", "run", "helpers.double").as_deref(), Some("math.ts::helpers.double"));
}

// -- default exports -----------------------------------------------------------------------------

#[test]
fn a_default_import_follows_export_default_of_a_name() {
    let p = Project::new();
    p.write("d.ts", "const foo = () => 1;\nfunction other() { return 2; }\nexport default foo;\nexport { other };\n");
    p.write(
        "c.js",
        "function alpha() {}\nfunction beta() {}\nfunction gamma() {}\nexport { alpha as default, beta };\n",
    );
    p.write("use.ts", "import dd from './d';\nimport c from './c';\nexport function f() { dd(); c(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "use.ts", "f", "dd").as_deref(), Some("d.ts::foo"));
    assert_eq!(target_of(&g, "use.ts", "f", "c").as_deref(), Some("c.js::alpha"), "`export {{ alpha as default }}`");
}

#[test]
fn a_default_import_follows_an_inline_default_declaration_and_a_commonjs_assignment() {
    let p = Project::new();
    p.write("fn.ts", "export function other() {}\nexport default function main() { return 1; }\n");
    p.write("cls.ts", "export const x = 1;\nexport default class Widget { run() {} }\n");
    p.write(
        "cjs.js",
        "function make() { return 1; }\nfunction extra() {}\nmodule.exports = make;\nmodule.exports.extra = extra;\n",
    );
    p.write(
        "use.ts",
        "import main from './fn';\nimport Widget from './cls';\nimport make from './cjs';\nexport function f() { main(); Widget(); make(); }\n",
    );
    let g = p.build().graph;
    assert_eq!(target_of(&g, "use.ts", "f", "main").as_deref(), Some("fn.ts::main"));
    assert_eq!(target_of(&g, "use.ts", "f", "Widget").as_deref(), Some("cls.ts::Widget"));
    assert_eq!(target_of(&g, "use.ts", "f", "make").as_deref(), Some("cjs.js::make"));
}

#[test]
fn a_default_import_of_a_file_without_a_default_export_is_left_alone() {
    let p = Project::new();
    p.write("lib.ts", "export function only() { return 1; }\n");
    p.write("use.ts", "import thing from './lib';\nexport function f() { return thing(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "use.ts", "f", "thing"), None, "a lone named export is not the default");
}

#[test]
fn a_default_that_re_exports_an_imported_name_is_followed() {
    let p = Project::new();
    p.write("real.ts", "export function real() { return 1; }\n");
    p.write("mid.ts", "import { real } from './real';\nexport default real;\n");
    p.write("use.ts", "import r from './mid';\nexport function f() { return r(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "use.ts", "f", "r").as_deref(), Some("real.ts::real"));
}

// -- barrels -------------------------------------------------------------------------------------

#[test]
fn densely_connected_star_re_exports_resolve_in_bounded_time() {
    let p = Project::new();
    let n = 10;
    for i in 0..n {
        let mut text = String::new();
        for j in 0..n {
            if i != j {
                text.push_str(&format!("export * from './b{j}';\n"));
            }
        }
        p.write(&format!("b{i}.ts"), &text);
    }
    let mut user = String::from("import { missing, real } from './b0';\nexport function f() {\n");
    for _ in 0..200 {
        user.push_str("  missing();\n");
    }
    user.push_str("  real();\n}\n");
    p.write("user.ts", &user);
    p.write("b9.ts", "export * from './b0';\nexport function real() { return 1; }\n");
    let started = std::time::Instant::now();
    let g = p.build().graph;
    assert!(started.elapsed().as_secs() < 10, "took {:?}", started.elapsed());
    assert_eq!(target_of(&g, "user.ts", "f", "missing"), None);
    assert_eq!(target_of(&g, "user.ts", "f", "real").as_deref(), Some("b9.ts::real"));
}

#[test]
fn a_barrel_reached_by_two_paths_still_resolves() {
    let p = Project::new();
    p.write("leaf.ts", "export function deep() { return 1; }\n");
    p.write("left.ts", "export * from './leaf';\n");
    p.write("right.ts", "export * from './leaf';\n");
    p.write("top.ts", "export * from './left';\nexport * from './right';\n");
    p.write("use.ts", "import { deep } from './top';\nexport function f() { return deep(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "use.ts", "f", "deep").as_deref(), Some("leaf.ts::deep"));
}

// -- facts written by the walkers, not read from lines -------------------------------------------

#[test]
fn instances_and_bases_on_one_line_still_resolve() {
    let p = Project::new();
    p.write("a.ts", "export class Foo2 { bar() { return 1; } }\nexport class Kid extends Foo2 {}\n");
    p.write(
        "main.ts",
        "import { Foo2, Kid } from './a';\nexport function m() { const f = new Foo2(); f.bar(); }\nexport function n() { const a = new Foo2(), b = new Kid(); b.bar(); }\n",
    );
    p.write(
        "m.py",
        "class A:\n    def m(self):\n        return 1\n\nclass B(A): pass\n\ndef one():\n    a = A(); b = B(); b.m()\n\ndef cond(x):\n    if x: c = A()\n    c.m()\n",
    );
    let g = p.build().graph;
    assert_eq!(target_of(&g, "main.ts", "m", "f.bar").as_deref(), Some("a.ts::Foo2.bar"));
    assert_eq!(target_of(&g, "m.py", "one", "b.m").as_deref(), Some("m.py::A.m"), "through the base class");
    assert_eq!(target_of(&g, "m.py", "cond", "c.m").as_deref(), Some("m.py::A.m"));
}

#[test]
fn a_class_name_in_a_comment_or_string_does_not_change_what_a_variable_is() {
    let p = Project::new();
    p.write(
        "m.py",
        "class A:\n    def m(self):\n        return 1\n\ndef f():\n    c = A()\n    s = 'c = 5'  # c = other()\n    return c.m()\n",
    );
    let g = p.build().graph;
    assert_eq!(target_of(&g, "m.py", "f", "c.m").as_deref(), Some("m.py::A.m"));
}

#[test]
fn resolving_a_stale_graph_never_reads_the_files() {
    let p = Project::new();
    p.write(
        "m.py",
        "class A:\n    def m(self):\n        return 1\n\nclass B:\n    def m(self):\n        return 2\n\ndef f():\n    c = A()\n    return c.m()\n",
    );
    let mut g = p.build().graph;
    // The file changes on disk after the map was made: the answer still comes from the map.
    p.write("m.py", "\n\n\n\n\n\n\n\n\n\nclass B:\n    pass\n");
    crate::resolve(&mut g, p.root());
    assert_eq!(target_of(&g, "m.py", "f", "c.m").as_deref(), Some("m.py::A.m"));
}
