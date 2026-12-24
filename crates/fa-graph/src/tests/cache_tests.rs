use super::Project;
use crate::{Built, CacheStatus, IndexOptions, Scope, build_cached};
use fa_core::NoProgress;
use std::fs;

fn scan(p: &Project, home: &Project, scope: Scope<'_>) -> (Built, CacheStatus) {
    build_cached(p.root(), &IndexOptions::default(), home.root(), &NoProgress, scope).expect("scan")
}

#[test]
fn fresh_checkouts_reuse_by_content_and_relink_after_edits_moves_and_deletions() {
    let home = Project::new();
    let first = Project::new().with_fixtures();
    let second = Project::new().with_fixtures();
    let (a, status) = scan(&first, &home, Scope::Full);
    assert_eq!(status, CacheStatus::Cold);
    assert_eq!(a.report.files_parsed, 12);
    let (b, status) = scan(&second, &home, Scope::Full);
    assert_eq!(status, CacheStatus::Warm);
    assert_eq!(b.report.files_reused, 12);
    assert_eq!(a.graph, b.graph);

    // Same byte count, different name. The old call in app.py must lose its edge.
    second.write("shop/pricing.py", &super::PY_PRICING.replace("def tax(", "def vat("));
    fs::remove_file(second.root().join("shop/utils.py")).expect("remove");
    fs::rename(second.root().join("src/lib/math.ts"), second.root().join("src/math.ts")).expect("rename");
    let (c, status) = scan(&second, &home, Scope::Full);
    assert_eq!(status, CacheStatus::Warm);
    assert_eq!(c.report.files_reused, 9);
    assert_eq!(c.changed, ["shop/pricing.py", "src/math.ts"]);
    assert_eq!(c.removed, ["shop/utils.py", "src/lib/math.ts"]);
    assert_eq!(c.graph, second.build().graph);
    assert!(c.graph.callers("shop/pricing.py::tax").is_empty());
    assert_eq!(scan(&second, &home, Scope::Full).0.report.files_reused, 11);
}

#[test]
fn partial_maps_obey_discovery_rules_and_never_evict_full_maps() {
    let home = Project::new();
    let p = Project::new().with_fixtures();
    p.write("src/third/.gitignore", "sub/ignore.ts\n");
    p.write("src/third/sub/ignore.ts", "export const test = 0;");
    p.write("dist/bundle.js", "let test = 1;");
    let (full, _) = scan(&p, &home, Scope::Full);
    let selected = ["src/lib/math.ts", "src/third/sub/ignore.ts", "dist/bundle.js", "../outside.py"].into();
    let (partial, status) = scan(&p, &home, Scope::Observed(&selected));
    assert_eq!(status, CacheStatus::Cold);
    assert_eq!(partial.changed, ["src/lib/math.ts"]);
    let (next, status) = scan(&p, &home, Scope::Observed(&["app.py", "src/lib/math.ts"].into()));
    assert_eq!(status, CacheStatus::Warm);
    assert_eq!(next.report.files_reused, 1);
    assert_eq!(next.changed, ["app.py"]);
    let (again, _) = scan(&p, &home, Scope::Full);
    assert_eq!(again.report.files_reused, 12);
    assert_eq!(again.graph, full.graph);

    let opts = IndexOptions { exclude: vec!["src/**".into()], ..IndexOptions::default() };
    let (filtered, _) = build_cached(p.root(), &opts, home.root(), &NoProgress, Scope::Full).expect("filter");
    assert_eq!(filtered.report.files_removed, 7);
    assert_eq!(filtered.report.files_reused, 5);
}

#[test]
fn disjoint_probes_retain_metadata_without_leaking_old_edges_or_reporting_removals() {
    let home = Project::new();
    let p = Project::new();
    p.write("app.py", "from source import helper\ndef run(): return helper()\n");
    p.write("source.py", "def helper(): return 1\n");
    p.write("other.py", "def unrelated(): pass\n");
    let both = ["app.py", "source.py"].into();
    let first = scan(&p, &home, Scope::Observed(&both)).0;
    assert_eq!(first.graph.callees("app.py::run"), ["source.py::helper"]);
    for paths in [["other.py"].into(), Default::default(), ["app.py"].into()] {
        let (next, status) = scan(&p, &home, Scope::Observed(&paths));
        assert_eq!(status, CacheStatus::Warm);
        assert_eq!(next.report.files_removed, 0);
        assert!(next.removed.is_empty());
        assert_eq!(next.report.files_total, paths.len());
        assert!(next.graph.callees("app.py::run").is_empty());
    }
    let back = scan(&p, &home, Scope::Observed(&both)).0;
    assert_eq!(back.report.files_reused, 2);
    assert_eq!(back.graph, first.graph);
    p.write("source.py", "def renamed(): return 1\n");
    let changed = scan(&p, &home, Scope::Observed(&both)).0;
    assert_eq!(changed.changed, ["source.py"]);
    assert!(changed.graph.callees("app.py::run").is_empty());
    fs::remove_file(p.root().join("source.py")).unwrap();
    assert_eq!(scan(&p, &home, Scope::Observed(&both)).0.removed, ["source.py"]);
    assert!(scan(&p, &home, Scope::Observed(&both)).0.removed.is_empty());
    assert_eq!(scan(&p, &home, Scope::Observed(&["other.py"].into())).0.report.files_reused, 1);
}

#[test]
fn quick_resolves_observed_paths_via_ancestor_packages_without_walking_imports() {
    let home = Project::new();
    let p = Project::new();
    p.write("backend/run.py", "from pkg.util import slow\ndef run(): return slow()\n");
    p.write("backend/pkg/util.py", "def slow(): return 1\n");
    p.write("backend/pkg/__init__.py", "");
    p.write("src/main.ts", "import { slow } from './lib/index.ts'; export function run(){ return slow(); }");
    p.write("src/lib/slow.ts", "export function slow(){ return 1; }");
    p.write("src/lib/index.ts", "export * from './slow.ts';");
    for path in ["backend/pkg/index.ts", "src/lib/__init__.py", "src/lib/unseen/index.ts", "src/lib/spare.ts"] {
        p.write(path, "");
    }
    let paths = ["backend/run.py", "backend/pkg/util.py", "src/main.ts", "src/lib/slow.ts"].into();
    let first = scan(&p, &home, Scope::Observed(&paths)).0;
    assert_eq!(first.report.files_total, 6);
    assert_eq!(first.graph.callees("backend/run.py::run"), ["backend/pkg/util.py::slow"]);
    assert_eq!(first.graph.callees("src/main.ts::run"), ["src/lib/slow.ts::slow"]);
    assert_eq!(scan(&p, &home, Scope::Observed(&paths)).0.report.files_reused, 6);

    p.write("src/lib/.gitignore", "index.ts\n");
    let opts = IndexOptions { exclude: vec!["backend/pkg/__init__.py".into()], ..IndexOptions::default() };
    let (narrow, _) = build_cached(p.root(), &opts, home.root(), &NoProgress, Scope::Observed(&paths)).unwrap();
    assert_eq!(narrow.report.files_total, 4);
    assert_eq!(narrow.report.files_removed, 0);
    assert!(narrow.graph.callees("backend/run.py::run").is_empty());
    assert!(narrow.graph.callees("src/main.ts::run").is_empty());
}

#[test]
fn quick_does_not_choose_a_wildcard_export_when_an_alternative_is_missing() {
    let home = Project::new();
    let p = Project::new();
    p.write("a.py", "def helper(): pass\n");
    p.write("b.py", "def other(): pass\n");
    p.write("main.py", "from a import *\nfrom b import *\ndef run(): helper()\n");
    p.write("a.ts", "export function helper() {}");
    p.write("b.ts", "export function other() {}");
    p.write("index.ts", "export * from './a'; export * from './b';");
    p.write("main.ts", "import {helper} from './index'; export function run(){ helper(); }");
    let paths = ["main.py", "a.py", "main.ts", "a.ts"].into();
    let partial = scan(&p, &home, Scope::Observed(&paths)).0;
    assert!(partial.graph.callees("main.py::run").is_empty());
    assert!(partial.graph.callees("main.ts::run").is_empty());
    let full = scan(&p, &home, Scope::Full).0;
    assert_eq!(full.graph.callees("main.py::run"), ["a.py::helper"]);
    assert_eq!(full.graph.callees("main.ts::run"), ["a.ts::helper"]);
    p.write("b.py", "def helper(): pass\n");
    p.write("b.ts", "export function helper() {}");
    let ambiguous = scan(&p, &home, Scope::Full).0;
    assert!(ambiguous.graph.callees("main.py::run").is_empty());
    assert!(ambiguous.graph.callees("main.ts::run").is_empty());
}

#[test]
fn corrupt_truncated_or_foreign_cache_is_replaced_and_never_used() {
    let p = Project::new().with_fixtures();
    let original = Project::new();
    let other = Project::new();
    let (full, _) = scan(&p, &original, Scope::Full);
    let src = original.root().join("index-full.faidx");
    let dst = other.root().join("index-full.faidx");
    fs::copy(src, &dst).expect("copy between projects");
    for pass in 0..3 {
        if pass == 1 {
            let mut raw = fs::read(&dst).expect("read");
            raw[0] ^= 1;
            fs::write(&dst, raw).expect("corrupt");
        } else if pass == 2 {
            fs::write(&dst, b"partial file").expect("truncate");
        }
        let (rebuilt, status) = scan(&p, &other, Scope::Full);
        assert_eq!(status, CacheStatus::Rebuilt);
        assert_eq!(rebuilt.report.files_reused, 0);
        assert_eq!(rebuilt.graph, full.graph);
        assert_eq!(scan(&p, &other, Scope::Full).1, CacheStatus::Warm);
    }
}

#[test]
fn an_unsafe_or_unwritable_cache_never_prevents_a_scan() {
    let p = Project::new().with_fixtures();
    let home = Project::new();
    fs::create_dir(home.root().join("index-full.faidx")).expect("occupied cache path");
    for dir in [&p, &home] {
        let (fresh, status) = scan(&p, dir, Scope::Full);
        assert_eq!(status, CacheStatus::Unavailable);
        assert_eq!(fresh.graph, p.build().graph);
    }
    assert!(!p.root().join("index-full.faidx").exists());
    assert!(home.root().join("index-full.faidx").is_dir());
}
