//! `slow-tests`: single tests that take a big part of the suite, grouped by test file.

use crate::ctx::{ev, finish, make_id, num, pct, place, secs, share};
use fa_core::finding::{Estimate, Finding, FindingStatus, Level, PlayKind};
use fa_core::profile::TestStat;
use fa_core::traits::{DetectInput, Detector};
use fa_core::{norm_path, short_hash};
use std::collections::BTreeMap;

/// A test must take at least this part of the whole suite to stand out.
pub const MIN_SUITE_PART: f64 = 0.10;
/// ... and at least this many seconds: quick tests are never the problem.
pub const MIN_TEST_SECONDS: f64 = 0.5;
/// What a faster test is sure to save, as a part of the slow tests' time. Low, because how a test
/// gets faster (less set-up, fewer waits, smaller data) is not known from the timing alone.
pub const LOW_PART: f64 = 0.1;
/// The most a faster test can save, as a part of the slow tests' time.
pub const HIGH_PART: f64 = 0.5;

/// Finds tests that dominate the suite.
#[derive(Debug, Clone, Copy, Default)]
pub struct SlowTests;

/// A test id split into its file and the rest: `tests/test_a.py::TestX::test_y` and
/// `src/a.test.ts > suite > test` both give the file first.
fn split_id(id: &str) -> (String, String) {
    let cut = [id.find("::"), id.find(" > ")].into_iter().flatten().min();
    match cut {
        Some(at) => {
            let rest = id[at..].trim_start_matches(':').trim_start_matches(" > ").trim_start_matches(':');
            (norm_path(id[..at].trim()), rest.to_string())
        }
        None => (norm_path(id.trim()), id.to_string()),
    }
}

/// The first and last line of a test in the code map, when the map holds it: a test id such as
/// `TestX::test_y` is the symbol `TestX.test_y`. The run does not record lines, so (0, 0), meaning
/// unknown, is the answer when the map does not have the test.
fn test_lines(input: &DetectInput<'_>, file: &str, rest: &str) -> (u32, u32) {
    let name = rest.replace("::", ".");
    input
        .graph
        .file(file)
        .and_then(|f| f.symbols.iter().find(|s| s.name == name))
        .map_or((0, 0), |s| (s.line, s.end_line))
}

impl Detector for SlowTests {
    fn id(&self) -> &'static str {
        "slow-tests"
    }

    fn detect(&self, input: &DetectInput<'_>) -> Vec<Finding> {
        let tests: Vec<&TestStat> = input.profile.tests.iter().filter(|t| t.outcome != "skipped").collect();
        let suite: f64 = tests.iter().map(|t| t.duration_s).sum();
        if suite <= 0.0 {
            return Vec::new();
        }
        let mut by_file: BTreeMap<String, Vec<&TestStat>> = BTreeMap::new();
        for t in &tests {
            if t.duration_s >= MIN_TEST_SECONDS && t.duration_s >= MIN_SUITE_PART * suite {
                by_file.entry(split_id(&t.id).0).or_default().push(t);
            }
        }
        let mut out = Vec::new();
        for (file, mut slow) in by_file {
            slow.sort_by(|a, b| b.duration_s.total_cmp(&a.duration_s));
            let total: f64 = slow.iter().map(|t| t.duration_s).sum();
            let sh = share(input, total);
            if sh < crate::MIN_SHARE {
                continue;
            }
            let mut evidence = vec![
                ev("slow tests in this file", num(slow.len() as u64)),
                ev("time in them", secs(total)),
                ev("share of the run", pct(sh)),
                ev("share of all test time", pct(total / suite)),
                ev("whole suite", secs(suite)),
            ];
            let mut locations = Vec::new();
            for t in slow.iter().take(5) {
                let name = split_id(&t.id).1;
                evidence.push(ev(&format!("`{name}` takes"), secs(t.duration_s)));
                let (line, end_line) = test_lines(input, &file, &name);
                locations.push(place(
                    &file,
                    line,
                    end_line,
                    format!("`{name}` takes {} ({} of the suite)", secs(t.duration_s), pct(t.duration_s / suite)),
                ));
            }
            let (n, noun, verb) =
                if slow.len() == 1 { (1, "slow test", "takes") } else { (slow.len(), "slow tests", "take") };
            let basis = format!(
                "{n} {noun} in this file {verb} {} ({} of the run). Faster set-up or fewer waits might save part of it; the timing alone cannot say how much.",
                secs(total),
                pct(sh)
            );
            out.push(finish(Finding {
                id: make_id(self.id(), &short_hash(&file)),
                detector: self.id().into(),
                title: format!("{n} {noun} in {file} {verb} {}", secs(total)),
                summary: format!(
                    "{n} {noun} in `{file}` {verb} {} in all, which is {} of all test time. Tests like these are \
                     usually slow because of heavy set-up, real waiting, or more data than the check needs. \
                     Making them lighter shortens every run of the suite.",
                    secs(total),
                    pct(total / suite)
                ),
                workload: input.profile.workload.clone(),
                targets: Vec::new(),
                locations,
                evidence,
                share: sh,
                estimate: Estimate { low: LOW_PART * sh, high: HIGH_PART * sh, confidence: Level::Low, basis },
                effort: Level::Medium,
                risk: Level::Low,
                plays: vec![PlayKind::TestSpeed],
                blockers: Vec::new(),
                status: FindingStatus::Open,
            }));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::{World, assert_readable, close, sym};

    fn test(id: &str, duration_s: f64, outcome: &str) -> TestStat {
        TestStat { id: id.into(), file: None, duration_s, outcome: outcome.into() }
    }

    /// A 20 s run whose suite takes 10.1 s: two slow tests in test_a, one just under the line in test_b.
    fn world() -> World {
        let mut w = World::new(20.0);
        w.profile.tests = vec![
            test("tests/test_a.py::test_big", 4.0, "passed"),
            test("tests/test_a.py::TestOrders::test_bigger", 2.0, "passed"),
            test("tests/test_a.py::test_small", 0.1, "passed"),
            test("tests/test_b.py::test_x", 1.0, "passed"),
        ];
        for i in 0..30 {
            w.profile.tests.push(test(&format!("tests/test_c.py::test_{i}"), 0.1, "passed"));
        }
        w
    }

    fn run(w: &World) -> Vec<Finding> {
        SlowTests.detect(&w.input())
    }

    #[test]
    fn slow_tests_are_grouped_by_file() {
        let found = run(&world());
        assert_eq!(found.len(), 1);
        let f = &found[0];
        assert_eq!(f.id, format!("slow-tests:{}", short_hash("tests/test_a.py")));
        assert_eq!(f.plays, [PlayKind::TestSpeed]);
        assert!(f.targets.is_empty());
        close(f.share, 0.3);
        close(f.estimate.low, 0.03);
        close(f.estimate.high, 0.15);
        assert_eq!(f.estimate.confidence, Level::Low);
        assert_eq!(f.title, "2 slow tests in tests/test_a.py take 6.00s");
        assert!(f.evidence.iter().any(|e| e.label == "`test_big` takes" && e.value == "4.00s"));
        assert!(f.evidence.iter().any(|e| e.label == "`TestOrders::test_bigger` takes"));
        assert_eq!(f.locations.len(), 2);
        assert_readable(&found);
    }

    #[test]
    fn a_test_just_under_ten_percent_of_the_suite_is_not_slow() {
        // test_x is 1.0 s of a 10.1 s suite.
        let found = run(&world());
        assert!(found.iter().all(|f| !f.title.contains("test_b")));
    }

    #[test]
    fn a_test_under_half_a_second_is_never_slow() {
        let mut w = World::new(20.0);
        w.profile.tests =
            vec![test("tests/test_a.py::test_x", 0.4, "passed"), test("tests/test_a.py::test_y", 0.05, "passed")];
        assert!(run(&w).is_empty());
    }

    #[test]
    fn skipped_tests_do_not_count() {
        let mut w = World::new(20.0);
        w.profile.tests =
            vec![test("tests/test_a.py::test_x", 9.0, "skipped"), test("tests/test_a.py::test_y", 0.1, "passed")];
        assert!(run(&w).is_empty());
    }

    #[test]
    fn a_profile_without_tests_has_no_slow_tests() {
        assert!(run(&World::new(20.0)).is_empty());
    }

    #[test]
    fn javascript_test_ids_group_by_file_too() {
        let mut w = World::new(20.0);
        w.profile.tests = vec![
            test("src/cart.test.ts > Cart > totals", 3.0, "passed"),
            test("src/cart.test.ts > Cart > empty", 0.1, "passed"),
        ];
        let found = run(&w);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].title, "1 slow test in src/cart.test.ts takes 3.00s");
        assert!(found[0].evidence.iter().any(|e| e.label == "`Cart > totals` takes"));
    }

    #[test]
    fn slow_tests_under_two_percent_of_the_run_are_not_reported() {
        let mut w = World::new(100.0);
        w.profile.tests = vec![test("tests/test_a.py::test_x", 1.9, "passed")];
        assert!(run(&w).is_empty());
        w.profile.tests = vec![test("tests/test_a.py::test_x", 2.0, "passed")];
        assert_eq!(run(&w).len(), 1);
    }

    #[test]
    fn a_test_the_map_does_not_know_has_an_unknown_line_not_an_invented_one() {
        let found = run(&world());
        let a = found.iter().find(|f| f.title.contains("test_a.py")).unwrap();
        assert_eq!(a.locations.len(), 2);
        assert!(
            a.locations.iter().all(|l| l.line == 0 && l.end_line == 0 && l.file == "tests/test_a.py"),
            "{:?}",
            a.locations
        );
    }

    #[test]
    fn a_test_the_map_knows_gets_its_real_lines() {
        let mut w = world();
        w.code(
            "tests/test_a.py",
            vec![sym("test_big", 5, 12), sym("TestOrders.test_bigger", 40, 55), sym("TestOrders", 30, 60)],
        );
        let found = run(&w);
        let a = found.iter().find(|f| f.title.contains("test_a.py")).unwrap();
        let line_of = |what: &str| a.locations.iter().find(|l| l.note.contains(what)).map(|l| (l.line, l.end_line));
        assert_eq!(line_of("`test_big`"), Some((5, 12)));
        assert_eq!(line_of("`TestOrders::test_bigger`"), Some((40, 55)));
    }
}
