//! Tests for the code map. Shared helpers live here; each topic has its own file.

mod build_tests;
mod cache_tests;
mod discover_tests;
mod effects;
mod excerpt_tests;
mod javascript;
mod js_iterators;
mod js_symbols;
mod mutants;
mod performance;
mod python;
mod resolution;
mod resolution_scope;
mod robustness;
mod smells_js;
mod smells_py;
mod smells_views;
mod treediff;
mod typescript;

use crate::index_file;
use fa_core::graph::{FileIndex, Import, Smell, SmellKind, Symbol};
use fa_core::lang::Language;
use std::path::{Path, PathBuf};

pub(crate) const PY_ORDERS: &str = include_str!("../../fixtures/py/shop/orders.py");
pub(crate) const PY_PRICING: &str = include_str!("../../fixtures/py/shop/pricing.py");
pub(crate) const PY_UTILS: &str = include_str!("../../fixtures/py/shop/utils.py");
pub(crate) const PY_INIT: &str = include_str!("../../fixtures/py/shop/__init__.py");
pub(crate) const PY_APP: &str = include_str!("../../fixtures/py/app.py");
pub(crate) const TS_BASE: &str = include_str!("../../fixtures/ts/src/models/base.ts");
pub(crate) const TS_INDEX: &str = include_str!("../../fixtures/ts/src/models/index.ts");
pub(crate) const TS_PRODUCT: &str = include_str!("../../fixtures/ts/src/models/product.ts");
pub(crate) const TS_MATH: &str = include_str!("../../fixtures/ts/src/lib/math.ts");
pub(crate) const JS_LEGACY: &str = include_str!("../../fixtures/ts/src/lib/legacy.js");
pub(crate) const TS_MAIN: &str = include_str!("../../fixtures/ts/src/main.ts");
pub(crate) const TSX_VIEW: &str = include_str!("../../fixtures/ts/src/view.tsx");

/// Indexes Python source.
pub(crate) fn py(text: &str) -> FileIndex {
    index_file("m.py", text, Language::Python)
}

/// Indexes JavaScript source.
pub(crate) fn js(text: &str) -> FileIndex {
    index_file("m.js", text, Language::JavaScript)
}

/// Indexes TypeScript source.
pub(crate) fn ts(text: &str) -> FileIndex {
    index_file("m.ts", text, Language::TypeScript)
}

/// The symbol called `name`; panics with the list of names when it is missing.
pub(crate) fn sym<'a>(f: &'a FileIndex, name: &str) -> &'a Symbol {
    f.symbols.iter().find(|s| s.name == name).unwrap_or_else(|| {
        let names: Vec<&str> = f.symbols.iter().map(|s| s.name.as_str()).collect();
        panic!("no symbol `{name}` in {names:?}")
    })
}

/// The smell kinds found on one symbol.
pub(crate) fn smells_of(f: &FileIndex, name: &str) -> Vec<SmellKind> {
    sym(f, name).smells.iter().map(|s: &Smell| s.kind).collect()
}

/// True when the named symbol has the smell.
pub(crate) fn has_smell(f: &FileIndex, name: &str, kind: SmellKind) -> bool {
    smells_of(f, name).contains(&kind)
}

/// The file's real imports: everything in `FileIndex::imports` but fa-graph's own facts entry.
pub(crate) fn imports(f: &FileIndex) -> Vec<&Import> {
    f.imports.iter().filter(|i| !crate::is_fact_import(i)).collect()
}

/// Names of all symbols, in file order.
pub(crate) fn names(f: &FileIndex) -> Vec<&str> {
    f.symbols.iter().map(|s| s.name.as_str()).collect()
}

/// A project folder in a temp directory.
pub(crate) struct Project {
    dir: tempfile::TempDir,
}

impl Project {
    /// An empty project.
    pub(crate) fn new() -> Self {
        Self { dir: tempfile::tempdir().expect("temp dir") }
    }

    /// The project folder.
    pub(crate) fn root(&self) -> &Path {
        self.dir.path()
    }

    /// Writes a file (and its folders) under the project.
    pub(crate) fn write(&self, rel: &str, text: &str) -> PathBuf {
        let path = self.dir.path().join(rel);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, text).expect("write");
        path
    }

    /// Writes raw bytes.
    pub(crate) fn write_bytes(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let path = self.dir.path().join(rel);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, bytes).expect("write");
        path
    }

    /// Builds the map from nothing.
    pub(crate) fn build(&self) -> crate::Built {
        crate::build(
            self.root(),
            &crate::IndexOptions::default(),
            &fa_core::graph::Graph::default(),
            &fa_core::progress::NoProgress,
        )
        .expect("build")
    }

    /// The shop (Python) and the TypeScript fixtures copied into the project.
    pub(crate) fn with_fixtures(self) -> Self {
        self.write("shop/__init__.py", PY_INIT);
        self.write("shop/orders.py", PY_ORDERS);
        self.write("shop/pricing.py", PY_PRICING);
        self.write("shop/utils.py", PY_UTILS);
        self.write("app.py", PY_APP);
        self.write("src/models/base.ts", TS_BASE);
        self.write("src/models/index.ts", TS_INDEX);
        self.write("src/models/product.ts", TS_PRODUCT);
        self.write("src/lib/math.ts", TS_MATH);
        self.write("src/lib/legacy.js", JS_LEGACY);
        self.write("src/main.ts", TS_MAIN);
        self.write("src/view.tsx", TSX_VIEW);
        self
    }
}
