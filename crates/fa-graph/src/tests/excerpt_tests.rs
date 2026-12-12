//! Quoting a symbol's source.

use super::*;
use crate::excerpt;
use fa_core::fault::Fault;

fn project() -> (Project, fa_core::graph::Graph) {
    let p = Project::new().with_fixtures();
    let g = p.build().graph;
    (p, g)
}

#[test]
fn quotes_exactly_the_symbol_lines_without_context() {
    let (p, g) = project();
    let e = excerpt(p.root(), &g, "shop/pricing.py::tax", 0).expect("excerpt");
    assert_eq!(e.file, "shop/pricing.py");
    assert_eq!((e.line, e.end_line), (7, 8));
    assert_eq!(e.text, "def tax(amount):\n    return amount * TAX_RATE");
    assert_eq!(e.language, Some(Language::Python));
}

#[test]
fn context_lines_are_added_on_both_sides_and_clamped_to_the_file() {
    let (p, g) = project();
    let e = excerpt(p.root(), &g, "shop/pricing.py::tax", 3).expect("excerpt");
    assert_eq!((e.line, e.end_line), (4, 11));
    assert!(e.text.starts_with("DISCOUNTS = {}"), "{}", e.text);
    let first = excerpt(p.root(), &g, "src/lib/math.ts::square", 50).expect("excerpt");
    assert_eq!(first.line, 1);
    assert_eq!(first.end_line, 28, "clamped to the last line");
}

#[test]
fn decorator_lines_above_the_definition_are_included() {
    let (p, g) = project();
    let e = excerpt(p.root(), &g, "shop/orders.py::Cart.make", 0).expect("excerpt");
    assert_eq!(e.line, 43);
    assert!(e.text.starts_with("    @staticmethod\n    def make(owner):"), "{}", e.text);
}

#[test]
fn works_for_methods_in_typescript_and_crlf_files() {
    let p = Project::new();
    p.write("a.ts", "export class A {\r\n  run(): number {\r\n    return 1;\r\n  }\r\n}\r\n");
    let g = p.build().graph;
    let e = excerpt(p.root(), &g, "a.ts::A.run", 0).expect("excerpt");
    assert_eq!(e.text, "  run(): number {\n    return 1;\n  }");
}

#[test]
fn an_unknown_symbol_is_a_plain_fault() {
    let (p, g) = project();
    let err = excerpt(p.root(), &g, "shop/pricing.py::nope", 0).expect_err("unknown");
    let f = Fault::of(&err).expect("a Fault");
    assert_eq!(f.code, "unknown-symbol");
    let err = excerpt(p.root(), &g, "no-file.py::x", 0).expect_err("unknown");
    assert_eq!(Fault::of(&err).expect("a Fault").code, "unknown-symbol");
}

#[test]
fn a_deleted_file_and_a_shrunk_file_are_faults_that_say_to_map_again() {
    let (p, g) = project();
    std::fs::remove_file(p.root().join("shop/pricing.py")).expect("remove");
    let err = excerpt(p.root(), &g, "shop/pricing.py::tax", 0).expect_err("missing");
    assert_eq!(Fault::of(&err).expect("a Fault").code, "source-missing");
    p.write("shop/utils.py", "x = 1\n");
    let err = excerpt(p.root(), &g, "shop/utils.py::slugify", 0).expect_err("changed");
    let f = Fault::of(&err).expect("a Fault");
    assert_eq!(f.code, "source-changed");
    assert!(f.hint.is_some());
}

#[test]
fn an_edited_body_is_a_source_changed_fault_even_when_the_lines_still_exist() {
    let (p, g) = project();
    p.write("shop/pricing.py", &PY_PRICING.replace("return amount * TAX_RATE", "return amount * TAX_RATE * 2"));
    let err = excerpt(p.root(), &g, "shop/pricing.py::tax", 0).expect_err("changed");
    let f = Fault::of(&err).expect("a Fault");
    assert_eq!(f.code, "source-changed");
    assert!(f.hint.as_deref().is_some_and(|h| h.contains("map")), "{f:?}");
    // The neighbours in the same file are untouched and still quote fine.
    let other = excerpt(p.root(), &g, "shop/pricing.py::total_with_tax", 0).expect("still the same code");
    assert!(other.text.starts_with("def total_with_tax"), "{}", other.text);
}

#[test]
fn code_that_only_moved_is_quoted_from_its_new_lines() {
    let (p, g) = project();
    p.write("shop/pricing.py", &format!("# a new header\n# and another\n{PY_PRICING}"));
    let e = excerpt(p.root(), &g, "shop/pricing.py::tax", 0).expect("moved, not changed");
    assert_eq!((e.line, e.end_line), (9, 10));
    assert_eq!(e.text, "def tax(amount):\n    return amount * TAX_RATE");
}

#[test]
fn a_change_of_trailing_whitespace_or_line_ends_is_not_a_change() {
    let (p, g) = project();
    p.write("shop/pricing.py", &PY_PRICING.replace('\n', "  \r\n"));
    let e = excerpt(p.root(), &g, "shop/pricing.py::tax", 0).expect("same code");
    assert_eq!(e.text, "def tax(amount):  \n    return amount * TAX_RATE  ".to_string());
}

#[test]
fn a_multi_line_python_decorator_is_part_of_the_excerpt() {
    let p = Project::new();
    p.write(
        "m.py",
        "import functools\n\n@functools.lru_cache(\n    maxsize=128,\n)\n@other\ndef multi(x):\n    return x\n\ndef after():\n    pass\n",
    );
    let g = p.build().graph;
    let e = excerpt(p.root(), &g, "m.py::multi", 0).expect("excerpt");
    assert_eq!(e.line, 3);
    assert_eq!(e.text, "@functools.lru_cache(\n    maxsize=128,\n)\n@other\ndef multi(x):\n    return x");
    let plain = excerpt(p.root(), &g, "m.py::after", 0).expect("excerpt");
    assert_eq!(plain.line, 10, "a blank line separates `after` from what is above it");
}

#[test]
fn a_multi_line_typescript_decorator_is_part_of_the_excerpt() {
    let p = Project::new();
    p.write(
        "c.ts",
        "@Component({\n  selector: 'app',\n  template: '',\n})\nexport class Cmp {\n  run() { return 1; }\n}\n",
    );
    let g = p.build().graph;
    let e = excerpt(p.root(), &g, "c.ts::Cmp", 0).expect("excerpt");
    assert_eq!(e.line, 1);
    assert!(e.text.starts_with("@Component({\n  selector: 'app',"), "{}", e.text);
    assert!(e.text.ends_with("}"), "{}", e.text);
}

#[test]
fn a_decorator_on_a_method_is_part_of_the_excerpt() {
    let p = Project::new();
    p.write(
        "c.ts",
        "export class Cmp {\n  @HostListener('click', [\n    '$event',\n  ])\n  onClick(e: Event) { return e; }\n}\n",
    );
    let g = p.build().graph;
    let e = excerpt(p.root(), &g, "c.ts::Cmp.onClick", 0).expect("excerpt");
    assert_eq!(e.line, 2);
    assert!(e.text.starts_with("  @HostListener('click', ["), "{}", e.text);
}
