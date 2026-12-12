//! Cross-file resolution of imports and calls.

use super::*;
use fa_core::graph::Graph;

fn target_of(g: &Graph, file: &str, caller: &str, callee: &str) -> Option<String> {
    let f = g.file(file).unwrap_or_else(|| panic!("no file {file}"));
    let s = f.symbols.iter().find(|s| s.name == caller).unwrap_or_else(|| panic!("no symbol {caller}"));
    let call = s.calls.iter().find(|c| c.callee == callee).unwrap_or_else(|| {
        let all: Vec<&str> = s.calls.iter().map(|c| c.callee.as_str()).collect();
        panic!("no call {callee} in {caller}: {all:?}")
    });
    call.resolved.clone()
}

fn import_of(g: &Graph, file: &str, module: &str) -> Option<String> {
    g.file(file).expect("file").imports.iter().find(|i| i.module == module).and_then(|i| i.resolved.clone())
}

fn fixtures() -> Graph {
    Project::new().with_fixtures().build().graph
}

// -- Python --------------------------------------------------------------------------------------

#[test]
fn python_absolute_relative_and_package_imports_resolve_to_files() {
    let g = fixtures();
    assert_eq!(import_of(&g, "app.py", "shop.orders").as_deref(), Some("shop/orders.py"));
    assert_eq!(import_of(&g, "app.py", "shop.pricing").as_deref(), Some("shop/pricing.py"));
    assert_eq!(import_of(&g, "shop/__init__.py", ".orders").as_deref(), Some("shop/orders.py"));
    assert_eq!(import_of(&g, "shop/orders.py", ".utils").as_deref(), Some("shop/utils.py"));
    assert_eq!(
        import_of(&g, "shop/orders.py", ".").as_deref(),
        Some("shop/pricing.py"),
        "`from . import pricing` is the submodule"
    );
    let shop = g
        .file("app.py")
        .expect("app")
        .imports
        .iter()
        .find(|i| i.module == "shop" && i.names.is_empty())
        .expect("import shop");
    assert_eq!(shop.resolved.as_deref(), Some("shop/__init__.py"), "a package resolves to its __init__");
}

#[test]
fn python_standard_library_and_third_party_imports_stay_unresolved() {
    let g = fixtures();
    for m in ["json", "time", "typing", "__future__"] {
        assert_eq!(import_of(&g, "shop/orders.py", m), None, "{m}");
    }
}

#[test]
fn python_calls_through_aliases_modules_and_classes() {
    let g = fixtures();
    let t = |caller: &str, callee: &str| target_of(&g, "app.py", caller, callee);
    assert_eq!(
        t("main", "ShoppingCart").as_deref(),
        Some("shop/orders.py::Cart.__init__"),
        "Class(...) goes to __init__, through an alias"
    );
    assert_eq!(t("main", "orders.parse").as_deref(), Some("shop/orders.py::parse"), "mod.f");
    assert_eq!(t("main", "shop.pricing.tax").as_deref(), Some("shop/pricing.py::tax"), "pkg.mod.f");
    assert_eq!(t("main", "checkout").as_deref(), Some("shop/orders.py::checkout"));
    assert_eq!(t("main", "cart.add").as_deref(), Some("shop/orders.py::Cart.add"), "obj.m where obj = Class(...) once");
}

#[test]
fn python_imported_name_aliased_with_as_resolves_to_the_original() {
    let g = fixtures();
    assert_eq!(
        target_of(&g, "shop/orders.py", "Cart.add", "with_tax").as_deref(),
        Some("shop/pricing.py::total_with_tax")
    );
    assert_eq!(
        target_of(&g, "shop/orders.py", "checkout", "pricing.total_with_tax").as_deref(),
        Some("shop/pricing.py::total_with_tax"),
        "from . import pricing; pricing.f"
    );
}

#[test]
fn python_self_and_class_methods_and_super() {
    let g = fixtures();
    assert_eq!(
        target_of(&g, "shop/orders.py", "Cart.add", "self.recount").as_deref(),
        Some("shop/orders.py::Cart.recount")
    );
    assert_eq!(
        target_of(&g, "shop/orders.py", "make_app.<locals>.handler", "Cart.make").as_deref(),
        Some("shop/orders.py::Cart.make")
    );
    assert_eq!(
        target_of(&g, "shop/pricing.py", "Seasonal.apply", "super().apply").as_deref(),
        Some("shop/pricing.py::Rule.apply")
    );
    assert_eq!(
        target_of(&g, "shop/orders.py", "checkout", "rule.apply").as_deref(),
        Some("shop/pricing.py::Seasonal.apply")
    );
}

#[test]
fn python_self_method_defined_in_an_imported_base_class() {
    let p = Project::new();
    p.write("pkg/__init__.py", "");
    p.write("pkg/base.py", "class Base:\n    def helper(self):\n        return 1\n");
    p.write(
        "pkg/child.py",
        "from .base import Base\n\nclass Child(Base):\n    def run(self):\n        return self.helper()\n",
    );
    let g = p.build().graph;
    assert_eq!(target_of(&g, "pkg/child.py", "Child.run", "self.helper").as_deref(), Some("pkg/base.py::Base.helper"));
}

#[test]
fn python_parent_package_relative_imports() {
    let p = Project::new();
    p.write("pkg/__init__.py", "");
    p.write("pkg/util.py", "def helper():\n    return 1\n");
    p.write("pkg/sub/__init__.py", "");
    p.write(
        "pkg/sub/mod.py",
        "from ..util import helper\nfrom .. import util\n\ndef f():\n    return helper() + util.helper()\n",
    );
    let g = p.build().graph;
    assert_eq!(import_of(&g, "pkg/sub/mod.py", "..util").as_deref(), Some("pkg/util.py"));
    assert_eq!(target_of(&g, "pkg/sub/mod.py", "f", "helper").as_deref(), Some("pkg/util.py::helper"));
    assert_eq!(target_of(&g, "pkg/sub/mod.py", "f", "util.helper").as_deref(), Some("pkg/util.py::helper"));
}

#[test]
fn python_packages_under_src_resolve_from_the_src_folder() {
    let p = Project::new();
    p.write("src/lib/__init__.py", "");
    p.write("src/lib/core.py", "def go():\n    return 1\n");
    p.write("tests/test_core.py", "from lib.core import go\n\ndef test():\n    return go()\n");
    let g = p.build().graph;
    assert_eq!(import_of(&g, "tests/test_core.py", "lib.core").as_deref(), Some("src/lib/core.py"));
    assert_eq!(target_of(&g, "tests/test_core.py", "test", "go").as_deref(), Some("src/lib/core.py::go"));
}

#[test]
fn python_an_unsure_call_stays_unresolved() {
    let p = Project::new();
    p.write("a.py", "def f(x):\n    return x.run()\n\ndef g(handler):\n    return handler()\n\ndef h():\n    return undefined_name()\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "a.py", "f", "x.run"), None, "x is a parameter");
    assert_eq!(target_of(&g, "a.py", "g", "handler"), None);
    assert_eq!(target_of(&g, "a.py", "h", "undefined_name"), None);
}

#[test]
fn python_a_variable_assigned_twice_is_not_resolved_to_a_class() {
    let p = Project::new();
    p.write("a.py", "class A:\n    def go(self):\n        return 1\n\nclass B:\n    def go(self):\n        return 2\n\ndef f(flag):\n    o = A()\n    if flag:\n        o = B()\n    return o.go()\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "a.py", "f", "o.go"), None);
}

#[test]
fn python_a_class_without_init_resolves_to_the_class_itself() {
    let p = Project::new();
    p.write("a.py", "class Plain:\n    x = 1\n\ndef make():\n    return Plain()\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "a.py", "make", "Plain").as_deref(), Some("a.py::Plain"));
}

// -- JavaScript and TypeScript -------------------------------------------------------------------

#[test]
fn typescript_relative_specifiers_with_extensions_and_index_files() {
    let g = fixtures();
    assert_eq!(
        import_of(&g, "src/main.ts", "./lib/math.js").as_deref(),
        Some("src/lib/math.ts"),
        "a .js specifier may mean a .ts file"
    );
    assert_eq!(import_of(&g, "src/main.ts", "./models").as_deref(), Some("src/models/index.ts"), "folder index");
    assert_eq!(import_of(&g, "src/main.ts", "./models/index").as_deref(), Some("src/models/index.ts"));
    assert_eq!(import_of(&g, "src/models/product.ts", "./base.js").as_deref(), Some("src/models/base.ts"));
    assert_eq!(
        import_of(&g, "src/lib/legacy.js", "./math").as_deref(),
        Some("src/lib/math.ts"),
        "extension-less require"
    );
}

#[test]
fn bare_specifiers_are_libraries_and_stay_unresolved() {
    let g = fixtures();
    assert_eq!(import_of(&g, "src/main.ts", "axios"), None);
    assert_eq!(import_of(&g, "src/view.tsx", "react"), None);
    assert_eq!(import_of(&g, "src/lib/legacy.js", "fs"), None);
}

#[test]
fn typescript_named_default_namespace_and_alias_imports_resolve_calls() {
    let g = fixtures();
    let t = |callee: &str| target_of(&g, "src/main.ts", "run", callee);
    assert_eq!(t("sq").as_deref(), Some("src/lib/math.ts::square"), "import {{ square as sq }}");
    assert_eq!(t("total").as_deref(), Some("src/lib/math.ts::total"), "default import");
    assert_eq!(t("discount").as_deref(), Some("src/models/product.ts::discount"), "through a re-export `export *`");
    assert_eq!(
        t("models.Product.free").as_deref(),
        Some("src/models/product.ts::Product.free"),
        "namespace import, re-exported class"
    );
    assert_eq!(t("helpers.double").as_deref(), Some("src/lib/math.ts::helpers.double"), "member of an exported object");
    assert_eq!(
        t("Product").as_deref(),
        Some("src/models/product.ts::Product.constructor"),
        "new Class goes to the constructor"
    );
    assert_eq!(
        t("first.describe").as_deref(),
        Some("src/models/product.ts::Product.describe"),
        "obj built once with new Class"
    );
}

#[test]
fn typescript_this_super_and_inherited_methods() {
    let g = fixtures();
    let p = "src/models/product.ts";
    assert_eq!(
        target_of(&g, p, "Product.label", "this.describe").as_deref(),
        Some("src/models/product.ts::Product.describe")
    );
    assert_eq!(
        target_of(&g, p, "Product.describe", "super.describe").as_deref(),
        Some("src/models/base.ts::Entity.describe")
    );
    assert_eq!(
        target_of(&g, p, "Product.constructor", "super").as_deref(),
        Some("src/models/base.ts::Entity.constructor")
    );
    assert_eq!(
        target_of(&g, p, "Product.free", "Product").as_deref(),
        Some("src/models/product.ts::Product.constructor")
    );
}

#[test]
fn typescript_this_method_found_in_a_project_base_class() {
    let p = Project::new();
    p.write("a.ts", "export class A {\n  helper() { return 1; }\n}\n");
    p.write("b.ts", "import { A } from './a';\nexport class B extends A {\n  run() { return this.helper(); }\n}\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "b.ts", "B.run", "this.helper").as_deref(), Some("a.ts::A.helper"));
}

#[test]
fn nested_functions_resolve_inside_their_parent() {
    let g = fixtures();
    assert_eq!(
        target_of(&g, "src/lib/math.ts", "outer.<locals>.arrow", "inner").as_deref(),
        Some("src/lib/math.ts::outer.<locals>.inner")
    );
    assert_eq!(
        target_of(&g, "src/lib/math.ts", "outer", "arrow").as_deref(),
        Some("src/lib/math.ts::outer.<locals>.arrow")
    );
}

#[test]
fn commonjs_require_with_destructuring_and_alias() {
    let g = fixtures();
    assert_eq!(target_of(&g, "src/lib/legacy.js", "run", "sq").as_deref(), Some("src/lib/math.ts::square"));
    assert_eq!(target_of(&g, "src/lib/legacy.js", "run", "cube").as_deref(), Some("src/lib/math.ts::cube"));
    assert_eq!(
        target_of(&g, "src/lib/legacy.js", "Legacy.build", "Legacy").as_deref(),
        Some("src/lib/legacy.js::Legacy")
    );
}

#[test]
fn re_exports_with_a_rename_and_a_chain_resolve() {
    let p = Project::new();
    p.write("impl.ts", "export function realName() { return 1; }\nexport function other() { return 2; }\n");
    p.write("mid.ts", "export { realName as pretty } from './impl';\n");
    p.write("top.ts", "export * from './mid';\n");
    p.write("use.ts", "import { pretty } from './top';\nexport function f() { return pretty(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "use.ts", "f", "pretty").as_deref(), Some("impl.ts::realName"));
}

#[test]
fn a_local_export_list_of_an_imported_name_is_a_re_export() {
    let p = Project::new();
    p.write("impl.ts", "export function real() { return 1; }\n");
    p.write("mid.ts", "import { real } from './impl';\nexport { real };\n");
    p.write("use.ts", "import { real } from './mid';\nexport function f() { return real(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "use.ts", "f", "real").as_deref(), Some("impl.ts::real"));
}

#[test]
fn a_name_that_is_not_exported_is_not_reachable() {
    let p = Project::new();
    p.write("a.ts", "function hidden() { return 1; }\nexport function shown() { return hidden(); }\n");
    p.write("b.ts", "import { hidden } from './a';\nexport function f() { return hidden(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "b.ts", "f", "hidden"), None);
    assert_eq!(target_of(&g, "a.ts", "shown", "hidden").as_deref(), Some("a.ts::hidden"));
}

#[test]
fn two_star_re_exports_of_the_same_name_are_ambiguous_and_stay_unresolved() {
    let p = Project::new();
    p.write("x.ts", "export function dup() { return 1; }\n");
    p.write("y.ts", "export function dup() { return 2; }\n");
    p.write("idx.ts", "export * from './x';\nexport * from './y';\n");
    p.write("use.ts", "import { dup } from './idx';\nexport function f() { return dup(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "use.ts", "f", "dup"), None);
}

#[test]
fn a_parameter_that_shadows_an_import_is_not_resolved_to_it() {
    let p = Project::new();
    p.write("a.ts", "export function go() { return 1; }\n");
    p.write("b.ts", "import { go } from './a';\nexport function f(go: () => number) { return go(); }\n");
    let g = p.build().graph;
    assert_eq!(target_of(&g, "b.ts", "f", "go"), None);
}

#[test]
fn resolving_twice_gives_the_same_graph_and_clears_stale_links() {
    let p = Project::new().with_fixtures();
    let mut built = p.build().graph;
    let once = built.clone();
    crate::resolve(&mut built, p.root());
    assert_eq!(built, once);
    // Remove the target file from the graph: the link must disappear.
    built.files.retain(|f| f.path != "src/lib/math.ts");
    crate::resolve(&mut built, p.root());
    assert_eq!(target_of(&built, "src/main.ts", "run", "sq"), None);
    assert_eq!(import_of(&built, "src/main.ts", "./lib/math.js"), None);
}
