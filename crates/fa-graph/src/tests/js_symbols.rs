//! Symbols JavaScript and TypeScript hide in wrappers: nested object literals, namespaces and
//! wrapped components.

use super::*;
use fa_core::graph::SymbolKind;

#[test]
fn methods_of_a_nested_object_literal_are_symbols_with_the_dotted_path() {
    let f = ts(
        "export const o = {\n  a() { return 1; },\n  nested: {\n    deep() { return 2; },\n    deeper: { leaf: () => 3 },\n  },\n};\n",
    );
    assert_eq!(names(&f), vec!["o.a", "o.nested.deep", "o.nested.deeper.leaf"]);
    assert!(f.symbols.iter().all(|s| s.kind == SymbolKind::Method && s.exported));
}

#[test]
fn a_namespace_prefixes_its_members_and_is_left_out_of_the_symbols() {
    let f = ts(
        "export namespace NS {\n  export function inside(): number { return 1; }\n  function hidden() { return 2; }\n  export namespace Deep { export const f = () => 3; }\n}\nfunction outside() { return 4; }\n",
    );
    assert_eq!(names(&f), vec!["NS.inside", "NS.hidden", "NS.Deep.f", "outside"]);
    assert!(sym(&f, "NS.inside").exported);
    assert!(!sym(&f, "NS.hidden").exported);
    assert!(!sym(&f, "outside").exported);
}

#[test]
fn wrapped_components_are_symbols_named_after_the_variable() {
    let f = ts(
        "import React from 'react';\nexport const A = React.memo(function Inner(p: P) { return p; });\nexport const B = forwardRef((props, ref) => props);\nfunction Comp() {\n  const onClick = useCallback(() => helper(), []);\n  return onClick;\n}\nconst C = memo(forwardRef(function (x) { return x; }));\nexport default React.memo(function Page() { return 1; });\n",
    );
    assert_eq!(names(&f), vec!["A", "B", "Comp", "Comp.<locals>.onClick", "C", "Page"]);
    assert!(sym(&f, "A").exported && sym(&f, "B").exported && !sym(&f, "C").exported);
    assert_eq!(sym(&f, "A").params[0].name, "p");
    assert!(sym(&f, "Comp.<locals>.onClick").calls.iter().any(|c| c.callee == "helper"));
    assert!(
        !sym(&f, "Comp").calls.iter().any(|c| c.callee == "helper"),
        "the wrapped function's own calls are not the parent's"
    );
}

#[test]
fn a_value_wrapped_by_an_ordinary_call_is_not_a_symbol() {
    let f = ts("export const v = compute(() => 1);\nexport const w = items.map((x) => x);\n");
    assert!(f.symbols.is_empty(), "{:?}", names(&f));
}
