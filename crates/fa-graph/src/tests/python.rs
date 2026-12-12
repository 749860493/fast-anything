//! Python extraction on the realistic fixtures.

use super::*;
use fa_core::graph::SymbolKind;

#[test]
fn the_orders_fixture_has_exactly_these_symbols_in_this_order() {
    let f = index_file("shop/orders.py", PY_ORDERS, Language::Python);
    assert_eq!(f.parse_errors, 0);
    let got: Vec<(&str, SymbolKind)> = f.symbols.iter().map(|s| (s.name.as_str(), s.kind)).collect();
    assert_eq!(
        got,
        vec![
            ("parse", SymbolKind::Function),
            ("_private", SymbolKind::Function),
            ("Cart", SymbolKind::Class),
            ("Cart.__init__", SymbolKind::Method),
            ("Cart.total", SymbolKind::Accessor),
            ("Cart.total", SymbolKind::Accessor),
            ("Cart.make", SymbolKind::StaticMethod),
            ("Cart.from_json", SymbolKind::ClassMethod),
            ("Cart.add", SymbolKind::Method),
            ("Cart.recount", SymbolKind::Method),
            ("Outer", SymbolKind::Class),
            ("Outer.Inner", SymbolKind::Class),
            ("Outer.Inner.method", SymbolKind::Method),
            ("make_app", SymbolKind::Function),
            ("make_app.<locals>.handler", SymbolKind::Function),
            ("fetch_all", SymbolKind::Function),
            ("checkout", SymbolKind::Function),
        ]
    );
}

#[test]
fn parameters_carry_hints_defaults_and_star_flags_and_skip_self() {
    let f = index_file("shop/orders.py", PY_ORDERS, Language::Python);
    let parse = sym(&f, "parse");
    let shape: Vec<(&str, Option<&str>, Option<&str>, bool)> = parse
        .params
        .iter()
        .map(|p| (p.name.as_str(), p.type_hint.as_deref(), p.default.as_deref(), p.keyword_only))
        .collect();
    assert_eq!(
        shape,
        vec![
            ("text", Some("str"), None, false),
            ("strict", Some("bool"), Some("False"), true),
            ("limit", Some("int"), Some("10"), true)
        ]
    );
    assert_eq!(parse.returns.as_deref(), Some("dict"));

    let add = sym(&f, "Cart.add");
    let flags: Vec<(&str, bool, bool)> =
        add.params.iter().map(|p| (p.name.as_str(), p.variadic, p.keyword_variadic)).collect();
    assert_eq!(flags, vec![("item", false, false), ("tags", true, false), ("extra", false, true)]);
    assert_eq!(sym(&f, "Cart.from_json").params[0].name, "data", "cls is skipped");
    assert_eq!(sym(&f, "Cart.__init__").params.len(), 2, "self is skipped");
}

#[test]
fn lines_point_at_the_def_keyword_and_end_at_the_last_body_line() {
    let f = index_file("shop/orders.py", PY_ORDERS, Language::Python);
    let cart = sym(&f, "Cart");
    assert_eq!((cart.line, cart.end_line), (28, 58));
    let first_total = f.symbols.iter().find(|s| s.name == "Cart.total").expect("total");
    assert_eq!(first_total.line, 36, "the def line, not the decorator line");
    assert_eq!(first_total.end_line, 37);
    assert_eq!(sym(&f, "make_app.<locals>.handler").line, 68);
}

#[test]
fn decorators_async_and_exports_are_recorded() {
    let f = index_file("shop/orders.py", PY_ORDERS, Language::Python);
    assert_eq!(sym(&f, "Cart.make").decorators, vec!["staticmethod"]);
    assert_eq!(sym(&f, "Cart.from_json").decorators, vec!["classmethod"]);
    assert!(sym(&f, "fetch_all").is_async);
    assert!(!sym(&f, "parse").is_async);
    // `__all__` lists parse, Cart and checkout: nothing else is exported.
    assert!(sym(&f, "parse").exported && sym(&f, "Cart").exported && sym(&f, "checkout").exported);
    assert!(!sym(&f, "_private").exported && !sym(&f, "fetch_all").exported && !sym(&f, "Outer").exported);
}

#[test]
fn without_all_public_names_are_exported_and_underscore_names_are_not() {
    let f = py("def public():\n    pass\n\ndef _hidden():\n    pass\n\nclass _Shy:\n    pass\n");
    assert!(sym(&f, "public").exported);
    assert!(!sym(&f, "_hidden").exported);
    assert!(!sym(&f, "_Shy").exported);
}

#[test]
fn generators_and_nested_functions_follow_qualname() {
    let f = py(
        "def gen():\n    yield 1\n\ndef outer():\n    def inner():\n        def deepest():\n            return 1\n        return deepest\n    return inner\n",
    );
    assert!(sym(&f, "gen").is_generator);
    assert!(!sym(&f, "outer").is_generator);
    assert_eq!(names(&f), vec!["gen", "outer", "outer.<locals>.inner", "outer.<locals>.inner.<locals>.deepest"]);
}

#[test]
fn a_yield_inside_a_nested_function_does_not_make_the_outer_one_a_generator() {
    let f = py("def outer():\n    def inner():\n        yield 1\n    return inner\n");
    assert!(!sym(&f, "outer").is_generator);
    assert!(sym(&f, "outer.<locals>.inner").is_generator);
}

#[test]
fn imports_keep_the_module_as_written_names_lines_and_top_level_flag() {
    let f = index_file("shop/orders.py", PY_ORDERS, Language::Python);
    let got: Vec<(&str, Vec<&str>, u32, bool)> = imports(&f)
        .into_iter()
        .map(|i| (i.module.as_str(), i.names.iter().map(String::as_str).collect(), i.line, i.top_level))
        .collect();
    assert_eq!(
        got,
        vec![
            ("__future__", vec![], 2, true),
            ("json", vec![], 4, true),
            ("time", vec![], 5, true),
            ("typing", vec!["Iterable", "Optional"], 6, true),
            (".", vec!["pricing"], 8, true),
            (".pricing", vec!["Seasonal", "total_with_tax as with_tax"], 9, true),
            (".utils", vec!["Money", "slugify"], 10, true),
        ]
    );
}

#[test]
fn import_forms_use_the_documented_name_conventions() {
    let f = py(
        "import numpy as np\nimport os.path\nfrom a import *\nfrom b import c as d, e\n\ndef f():\n    import json\n    return json\n",
    );
    let got: Vec<(&str, Vec<&str>, bool)> = imports(&f)
        .into_iter()
        .map(|i| (i.module.as_str(), i.names.iter().map(String::as_str).collect(), i.top_level))
        .collect();
    assert_eq!(
        got,
        vec![
            ("numpy", vec!["* as np"], true),
            ("os.path", vec![], true),
            ("a", vec!["*"], true),
            ("b", vec!["c as d", "e"], true),
            ("json", vec![], false)
        ]
    );
}

#[test]
fn calls_record_callee_as_written_line_loop_depth_and_await() {
    let f = index_file("shop/orders.py", PY_ORDERS, Language::Python);
    let fetch = sym(&f, "fetch_all");
    let get = fetch.calls.iter().find(|c| c.callee == "session.get").expect("call");
    assert_eq!((get.line, get.loop_depth, get.awaited), (77, 1, true));
    let append = fetch.calls.iter().find(|c| c.callee == "results.append").expect("call");
    assert!(!append.awaited);
    let loops: Vec<(u32, u32, u8, Option<&str>)> =
        fetch.loops.iter().map(|l| (l.line, l.end_line, l.depth, l.over.as_deref())).collect();
    assert_eq!(loops, vec![(76, 77, 1, Some("urls"))]);
}

#[test]
fn comprehensions_and_nested_loops_count_as_loop_levels() {
    let f = py(
        "def f(rows):\n    total = 0\n    for r in rows:\n        total += sum(c for c in r)\n    return [x for x in rows if x]\n",
    );
    let f_sym = sym(&f, "f");
    let depths: Vec<u8> = f_sym.loops.iter().map(|l| l.depth).collect();
    assert_eq!(depths, vec![1, 2, 1]);
    assert_eq!(f_sym.calls.iter().find(|c| c.callee == "sum").expect("sum").loop_depth, 1);
}

#[test]
fn body_hash_ignores_trailing_whitespace_and_crlf_but_not_real_edits() {
    let a = py("def f(x):\n    return x + 1\n");
    let b = py("def f(x):   \r\n    return x + 1\t\r\n");
    let c = py("def f(x):\n    return x + 2\n");
    assert_eq!(sym(&a, "f").body_hash, sym(&b, "f").body_hash);
    assert_ne!(sym(&a, "f").body_hash, sym(&c, "f").body_hash);
    assert_eq!(sym(&a, "f").body_hash.len(), 16);
    assert!(sym(&a, "f").body_hash.chars().all(|c| c.is_ascii_hexdigit()));
}

#[test]
fn a_decorated_class_and_method_keep_their_decorators() {
    let f = py(
        "@dataclass(frozen=True)\nclass P:\n    x: int = 0\n\n    @functools.lru_cache(maxsize=None)\n    def twice(self):\n        return self.x * 2\n",
    );
    assert_eq!(sym(&f, "P").decorators, vec!["dataclass(frozen=True)"]);
    assert_eq!(sym(&f, "P.twice").decorators, vec!["functools.lru_cache(maxsize=None)"]);
    assert_eq!(sym(&f, "P").line, 2, "the class keyword line");
}

#[test]
fn the_hash_is_of_the_file_bytes_and_lines_are_counted() {
    let f = index_file("a.py", "x = 1\ny = 2\n", Language::Python);
    assert_eq!(f.lines, 2);
    assert_eq!(f.hash.len(), 16);
    assert_eq!(f.hash, index_file("a.py", "x = 1\ny = 2\n", Language::Python).hash);
    assert_ne!(f.hash, index_file("a.py", "x = 1\ny = 3\n", Language::Python).hash);
}
