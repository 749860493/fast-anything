//! TypeScript and TSX extraction on the realistic fixtures.

use super::*;
use fa_core::graph::SymbolKind;

#[test]
fn the_product_fixture_has_exactly_these_symbols() {
    let f = index_file("src/models/product.ts", TS_PRODUCT, Language::TypeScript);
    assert_eq!(f.parse_errors, 0);
    let got: Vec<(&str, SymbolKind)> = f.symbols.iter().map(|s| (s.name.as_str(), s.kind)).collect();
    assert_eq!(
        got,
        vec![
            ("Product", SymbolKind::Class),
            ("Product.constructor", SymbolKind::Method),
            ("Product.describe", SymbolKind::Method),
            ("Product.label", SymbolKind::Accessor),
            ("Product.label", SymbolKind::Accessor),
            ("Product.free", SymbolKind::StaticMethod),
            ("Product.stream", SymbolKind::Method),
            ("Product.secret", SymbolKind::Method),
            ("discount", SymbolKind::Function),
        ]
    );
}

#[test]
fn typed_optional_and_rest_parameters_are_read() {
    let f = index_file("src/models/product.ts", TS_PRODUCT, Language::TypeScript);
    let d = sym(&f, "discount");
    let got: Vec<(&str, Option<&str>, bool)> =
        d.params.iter().map(|p| (p.name.as_str(), p.type_hint.as_deref(), p.variadic)).collect();
    assert_eq!(
        got,
        vec![("p", Some("Product"), false), ("pct", Some("number"), false), ("rest", Some("number[]"), true)]
    );
    assert_eq!(d.returns.as_deref(), Some("number"));
    assert_eq!(sym(&f, "Product.stream").params[0].default.as_deref(), Some("3"));
}

#[test]
fn async_generator_methods_and_private_members() {
    let f = index_file("src/models/product.ts", TS_PRODUCT, Language::TypeScript);
    let stream = sym(&f, "Product.stream");
    assert!(stream.is_async && stream.is_generator);
    assert!(sym(&f, "Product.describe").exported, "public members follow their exported class");
    assert!(!sym(&f, "Product.secret").exported, "private members are not exported");
}

#[test]
fn the_math_fixture_names_arrows_expressions_defaults_and_object_methods() {
    let f = index_file("src/lib/math.ts", TS_MATH, Language::TypeScript);
    assert_eq!(
        names(&f),
        vec![
            "square",
            "cube",
            "total",
            "helpers.double",
            "helpers.half",
            "outer",
            "outer.<locals>.inner",
            "outer.<locals>.arrow"
        ]
    );
    assert!(sym(&f, "square").exported && sym(&f, "cube").exported && sym(&f, "total").exported);
    assert!(!sym(&f, "outer").exported && !sym(&f, "outer.<locals>.inner").exported);
    assert_eq!(sym(&f, "square").kind, SymbolKind::Function);
    assert_eq!(sym(&f, "helpers.half").kind, SymbolKind::Method);
}

#[test]
fn lines_for_const_arrows_point_at_the_declaration_and_end_at_the_body() {
    let f = index_file("src/lib/math.ts", TS_MATH, Language::TypeScript);
    let cube = sym(&f, "cube");
    assert_eq!((cube.line, cube.end_line), (3, 5));
    let total = sym(&f, "total");
    assert_eq!((total.line, total.end_line), (7, 13));
    assert_eq!((sym(&f, "square").line, sym(&f, "square").end_line), (1, 1));
}

#[test]
fn a_for_of_loop_is_a_loop_over_its_collection() {
    let f = index_file("src/lib/math.ts", TS_MATH, Language::TypeScript);
    let t = sym(&f, "total");
    let loops: Vec<(u32, u32, u8, Option<&str>)> =
        t.loops.iter().map(|l| (l.line, l.end_line, l.depth, l.over.as_deref())).collect();
    assert_eq!(loops, vec![(9, 11, 1, Some("values"))]);
    assert_eq!(t.calls[0].callee, "cube");
    assert_eq!(t.calls[0].loop_depth, 1);
}

#[test]
fn imports_re_exports_and_type_only_imports_use_the_documented_forms() {
    let main = index_file("src/main.ts", TS_MAIN, Language::TypeScript);
    let got: Vec<(&str, Vec<&str>)> =
        imports(&main).into_iter().map(|i| (i.module.as_str(), i.names.iter().map(String::as_str).collect())).collect();
    assert_eq!(
        got,
        vec![
            ("./lib/math.js", vec!["default as total", "square as sq", "helpers"]),
            ("./models", vec!["* as models"]),
            ("./models/index", vec!["Product", "discount"]),
            ("axios", vec!["default as axios"]),
        ]
    );
    let index = index_file("src/models/index.ts", TS_INDEX, Language::TypeScript);
    let got: Vec<(&str, Vec<&str>)> = imports(&index)
        .into_iter()
        .map(|i| (i.module.as_str(), i.names.iter().map(String::as_str).collect()))
        .collect();
    assert_eq!(
        got,
        vec![("./base", vec!["export Entity"]), ("./product", vec!["export *"])],
        "the type-only re-export is left out"
    );
    let product = index_file("src/models/product.ts", TS_PRODUCT, Language::TypeScript);
    assert_eq!(imports(&product)[0].names, vec!["Entity"], "the inline `type Priced` import is left out");
}

#[test]
fn a_tsx_file_parses_jsx_and_finds_its_components() {
    let f = index_file("src/view.tsx", TSX_VIEW, Language::TypeScript);
    assert_eq!(f.parse_errors, 0);
    assert_eq!(names(&f), vec!["Card", "List"]);
    assert!(sym(&f, "Card").exported && sym(&f, "List").exported);
    let list = sym(&f, "List");
    assert_eq!(list.loops.len(), 1, "items.map(...) in JSX is one loop level");
    assert_eq!(list.loops[0].over.as_deref(), Some("items"));
}

#[test]
fn a_ts_file_with_a_generic_arrow_is_not_confused_with_jsx() {
    let f = ts("export const id = <T,>(x: T): T => x;\nexport function wrap<T>(x: T): T[] { return [x]; }\n");
    assert_eq!(f.parse_errors, 0);
    assert_eq!(names(&f), vec!["id", "wrap"]);
}

#[test]
fn enums_interfaces_and_type_aliases_are_not_symbols() {
    let f = ts(
        "export interface A { x: number }\nexport type B = { y: string };\nexport enum C { One, Two }\nexport function real() { return 1; }\n",
    );
    assert_eq!(names(&f), vec!["real"]);
}

#[test]
fn abstract_classes_decorators_and_default_exports() {
    let f = ts(
        "@Injectable()\nexport class Svc {\n  @Log() run(x: number) { return x; }\n}\nexport default class {\n  go() { return 1; }\n}\n",
    );
    assert_eq!(sym(&f, "Svc").decorators, vec!["Injectable()"]);
    assert_eq!(sym(&f, "Svc.run").decorators, vec!["Log()"]);
    assert!(
        f.symbols.iter().any(|s| s.name == "default" && s.kind == SymbolKind::Class),
        "anonymous default export is named `default`"
    );
    assert!(f.symbols.iter().any(|s| s.name == "default.go"));
}

#[test]
fn getters_and_setters_are_accessors() {
    let f = ts(
        "class T {\n  private _v = 1;\n  get v(): number { return this._v; }\n  set v(x: number) { this._v = x; }\n}\n",
    );
    let kinds: Vec<SymbolKind> = f.symbols.iter().filter(|s| s.name == "T.v").map(|s| s.kind).collect();
    assert_eq!(kinds, vec![SymbolKind::Accessor, SymbolKind::Accessor]);
}
