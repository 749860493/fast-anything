//! Incremental builds and what they report.

use super::*;
use crate::{IndexOptions, build};
use fa_core::graph::Graph;
use fa_core::progress::{NoProgress, ProgressEvent, Recorded};

fn rebuild(p: &Project, previous: &Graph) -> crate::Built {
    build(p.root(), &IndexOptions::default(), previous, &NoProgress).expect("build")
}

#[test]
fn a_first_build_parses_everything_and_reports_the_numbers() {
    let p = Project::new().with_fixtures();
    let b = p.build();
    assert_eq!(b.report.files_total, 12);
    assert_eq!(b.report.files_parsed, 12);
    assert_eq!(b.report.files_reused, 0);
    assert_eq!(b.report.files_removed, 0);
    assert_eq!(b.report.symbols, b.graph.files.iter().map(|f| f.symbols.len()).sum::<usize>());
    assert!(b.report.symbols > 50);
    assert!(b.report.parse_errors.is_empty());
    assert_eq!(b.changed.len(), 12);
    assert!(b.removed.is_empty());
    let paths: Vec<&str> = b.graph.files.iter().map(|f| f.path.as_str()).collect();
    let mut sorted = paths.clone();
    sorted.sort_unstable();
    assert_eq!(paths, sorted, "files are sorted by path");
}

#[test]
fn a_second_build_with_nothing_changed_parses_zero_files() {
    let p = Project::new().with_fixtures();
    let first = p.build();
    let second = rebuild(&p, &first.graph);
    assert_eq!(second.report.files_parsed, 0);
    assert_eq!(second.report.files_reused, 12);
    assert!(second.changed.is_empty() && second.removed.is_empty());
    assert_eq!(second.graph, first.graph, "the same map, links included");
}

#[test]
fn editing_one_file_parses_only_that_file_and_re_resolves_the_others() {
    let p = Project::new().with_fixtures();
    let first = p.build();
    p.write("shop/pricing.py", &PY_PRICING.replace("def tax(amount):", "def tax(amount, extra=0):"));
    let second = rebuild(&p, &first.graph);
    assert_eq!(second.changed, vec!["shop/pricing.py"]);
    assert_eq!(second.report.files_parsed, 1);
    assert_eq!(second.report.files_reused, 11);
    let tax = second
        .graph
        .file("shop/pricing.py")
        .expect("file")
        .symbols
        .iter()
        .find(|s| s.name == "tax")
        .expect("tax")
        .params
        .len();
    assert_eq!(tax, 2);
    let call = &second.graph.file("app.py").expect("app").symbols[0]
        .calls
        .iter()
        .find(|c| c.callee == "shop.pricing.tax")
        .expect("call");
    assert_eq!(call.resolved.as_deref(), Some("shop/pricing.py::tax"), "links into the changed file are rebuilt");
}

#[test]
fn deleting_a_file_removes_it_and_clears_links_into_it() {
    let p = Project::new().with_fixtures();
    let first = p.build();
    std::fs::remove_file(p.root().join("src/lib/math.ts")).expect("remove");
    let second = rebuild(&p, &first.graph);
    assert_eq!(second.removed, vec!["src/lib/math.ts"]);
    assert_eq!(second.report.files_removed, 1);
    assert_eq!(second.report.files_total, 11);
    assert_eq!(second.report.files_parsed, 0);
    let main = second.graph.file("src/main.ts").expect("main");
    assert!(main.imports.iter().find(|i| i.module == "./lib/math.js").expect("import").resolved.is_none());
}

#[test]
fn a_new_file_is_parsed_and_listed_as_changed() {
    let p = Project::new().with_fixtures();
    let first = p.build();
    p.write("extra.py", "def extra():\n    return 1\n");
    let second = rebuild(&p, &first.graph);
    assert_eq!(second.changed, vec!["extra.py"]);
    assert_eq!(second.report.files_total, 13);
    assert_eq!(second.report.files_reused, 12);
}

#[test]
fn touching_a_file_without_changing_its_bytes_keeps_it_reused() {
    let p = Project::new();
    p.write("a.py", "def a():\n    return 1\n");
    let first = p.build();
    p.write("a.py", "def a():\n    return 1\n");
    let second = rebuild(&p, &first.graph);
    assert_eq!(second.report.files_parsed, 0);
}

#[test]
fn filtering_an_in_memory_graph_only_reports_removals_within_the_selection() {
    let p = Project::new().with_fixtures();
    let first = p.build();
    std::fs::remove_file(p.root().join("shop/utils.py")).unwrap();
    let partial = crate::build_matching(p.root(), &IndexOptions::default(), &first.graph, &NoProgress, |path| {
        path == "app.py" || path == "shop/utils.py"
    })
    .unwrap();
    assert_eq!(partial.report.files_reused, 1);
    assert_eq!(partial.removed, ["shop/utils.py"]);
}

#[test]
fn a_changed_hash_is_the_hash_of_the_raw_bytes() {
    let p = Project::new();
    p.write("a.py", "x = 1\n");
    let b = p.build();
    assert_eq!(b.graph.files[0].hash, crate::text::hash16(b"x = 1\n"));
}

#[test]
fn files_with_syntax_errors_are_listed_in_the_report_and_still_indexed() {
    let p = Project::new();
    p.write("ok.py", "def ok():\n    return 1\n");
    p.write("bad.py", "def good():\n    return 1\n\ndef broken(:\n    pass\n");
    let b = p.build();
    assert_eq!(b.report.parse_errors, vec!["bad.py"]);
    let bad = b.graph.file("bad.py").expect("bad");
    assert!(bad.parse_errors > 0);
    assert!(bad.symbols.iter().any(|s| s.name == "good"), "best effort keeps what it could read");
}

#[test]
fn progress_reports_a_step_ticks_and_a_final_line() {
    let p = Project::new().with_fixtures();
    let rec = Recorded::default();
    build(p.root(), &IndexOptions::default(), &Graph::default(), &rec).expect("build");
    let events = rec.events();
    assert!(matches!(events.first(), Some(ProgressEvent::Step(_))), "{events:?}");
    assert!(events.iter().any(|e| matches!(e, ProgressEvent::Tick { done: 12, total: 12 })), "{events:?}");
    assert!(matches!(events.last(), Some(ProgressEvent::Done(m)) if m.contains("12 files")), "{events:?}");
}

#[test]
fn options_limit_what_a_build_indexes() {
    let p = Project::new().with_fixtures();
    let opts = IndexOptions { languages: vec![Language::Python], ..IndexOptions::default() };
    let b = build(p.root(), &opts, &Graph::default(), &NoProgress).expect("build");
    assert_eq!(b.report.files_total, 5);
    assert!(b.graph.files.iter().all(|f| f.language == Language::Python));
}

#[test]
fn a_reused_file_whose_language_changed_is_parsed_again() {
    let p = Project::new();
    p.write("a.js", "function a() { return 1; }\n");
    let first = p.build();
    let mut stale = first.graph.clone();
    stale.files[0].language = Language::TypeScript;
    let second = rebuild(&p, &stale);
    assert_eq!(second.report.files_parsed, 1);
}

#[test]
fn a_missing_project_folder_is_a_plain_fault() {
    let p = Project::new();
    let err =
        build(&p.root().join("nope"), &IndexOptions::default(), &Graph::default(), &NoProgress).expect_err("no folder");
    let fault = fa_core::fault::Fault::of(&err).expect("a Fault");
    assert_eq!(fault.code, "no-such-folder");
    assert!(fault.hint.is_none() || !fault.message.is_empty());
}

#[test]
fn an_index_made_by_an_older_extractor_is_made_again_even_when_the_file_is_unchanged() {
    let p = Project::new().with_fixtures();
    let first = p.build();
    // A stored map from before versions: no facts entry at all in one file, an old number in another.
    let mut old = first.graph.clone();
    for imp in &mut old.files.iter_mut().find(|f| f.path == "shop/utils.py").expect("file").imports {
        if crate::is_fact_import(imp) {
            imp.names.retain(|n| !n.starts_with("version"));
        }
    }
    for imp in &mut old.files.iter_mut().find(|f| f.path == "app.py").expect("file").imports {
        if crate::is_fact_import(imp) {
            for n in &mut imp.names {
                if n.starts_with("version") {
                    *n = "version\u{1f}1".to_string();
                }
            }
        }
    }
    let second = rebuild(&p, &old);
    assert_eq!(second.changed, vec!["app.py", "shop/utils.py"]);
    assert_eq!(second.report.files_parsed, 2);
    assert_eq!(second.report.files_reused, 10);
    assert_eq!(second.graph, first.graph, "the refreshed map equals a fresh one");
    let third = rebuild(&p, &second.graph);
    assert_eq!(third.report.files_parsed, 0, "and then it is reused again");
}

#[test]
fn every_file_index_carries_the_facts_entry_last_and_never_marked_top_level() {
    let p = Project::new().with_fixtures();
    for f in &p.build().graph.files {
        let last = f.imports.last().expect("an entry");
        assert!(crate::is_fact_import(last), "{}", f.path);
        assert!(!last.top_level && last.resolved.is_none(), "{}", f.path);
        assert_eq!(f.imports.iter().filter(|i| crate::is_fact_import(i)).count(), 1, "{}", f.path);
    }
}

#[test]
fn a_map_made_before_the_smell_rules_were_widened_is_made_again() {
    let p = Project::new().with_fixtures();
    let first = p.build();
    let mut old = first.graph.clone();
    for f in &mut old.files {
        for imp in &mut f.imports {
            if crate::is_fact_import(imp) {
                for n in &mut imp.names {
                    if n.starts_with("version") {
                        *n = "version\u{1f}2".to_string();
                    }
                }
            }
        }
    }
    let second = rebuild(&p, &old);
    assert_eq!(second.report.files_reused, 0, "every file came from the older extractor");
    assert_eq!(second.graph, first.graph);
}
