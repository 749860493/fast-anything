//! `slow-startup`: the run spends a large part of its time loading libraries before any work starts.

use crate::ctx::{ev, finish, make_id, num, pct, place, secs, share};
use fa_core::finding::{Estimate, Finding, FindingStatus, Level, PlayKind};
use fa_core::graph::{Graph, SmellKind};
use fa_core::profile::ImportStat;
use fa_core::short_hash;
use fa_core::traits::{DetectInput, Detector};

/// Loading libraries must take at least this share of the run to matter.
pub const MIN_IMPORT_SHARE: f64 = 0.15;
/// ... and at least this many seconds: a share of a very short run is only noise.
pub const MIN_IMPORT_SECONDS: f64 = 0.2;
/// The most imports named in one finding.
pub const MAX_LISTED: usize = 5;
/// Deferring an import saves its load time only when the code never needs it on the usual path.
/// This part of the marked libraries' time is the least we promise.
pub const SURE_PART: f64 = 0.3;
/// When no import is marked as needed only by rarely-run code, the most we allow is this part of
/// the listed time (some code may still be deferred after a closer look).
pub const UNMARKED_PART: f64 = 0.3;

/// Finds start-up time spent on libraries.
#[derive(Debug, Clone, Copy, Default)]
pub struct SlowStartup;

fn separator(c: char) -> bool {
    c == '.' || c == '/'
}

/// `pandas` and `pandas.core.frame` are the same import for our purposes; so are `lodash` and `lodash/fp`.
fn nested(a: &str, b: &str) -> bool {
    let under = |inner: &str, outer: &str| {
        inner.strip_prefix(outer).is_some_and(|rest| rest.chars().next().is_some_and(separator))
    };
    a == b || under(a, b) || under(b, a)
}

fn root(module: &str) -> &str {
    module.split(separator).find(|s| !s.is_empty()).unwrap_or(module)
}

/// The heaviest imports that do not contain each other, most expensive first.
fn listed(imports: &[ImportStat]) -> Vec<&ImportStat> {
    let mut by_cost: Vec<&ImportStat> = imports.iter().filter(|i| i.total_s > 0.0).collect();
    by_cost.sort_by(|a, b| b.total_s.total_cmp(&a.total_s));
    let mut out: Vec<&ImportStat> = Vec::new();
    for i in by_cost {
        if out.len() == MAX_LISTED {
            break;
        }
        if !out.iter().any(|o| nested(&o.module, &i.module)) {
            out.push(i);
        }
    }
    out
}

/// The top-level import lines in project files that load `module`, and whether each is marked as
/// needed only by rarely-run code.
fn import_lines(graph: &Graph, module: &str) -> Vec<(String, u32, bool)> {
    let mut out = Vec::new();
    for file in &graph.files {
        for imp in file.imports.iter().filter(|i| i.top_level && nested(&i.module, module)) {
            let marked = file.symbols.iter().flat_map(|s| s.smells.iter()).any(|s| {
                s.kind == SmellKind::HeavyTopLevelImport && (s.line == imp.line || s.detail.contains(root(module)))
            });
            out.push((file.path.clone(), imp.line, marked));
        }
    }
    out
}

impl Detector for SlowStartup {
    fn id(&self) -> &'static str {
        "slow-startup"
    }

    fn detect(&self, input: &DetectInput<'_>) -> Vec<Finding> {
        let p = input.profile;
        // Own time never overlaps between imports, so it adds up to the whole cost.
        let all_s: f64 = p.imports.iter().map(|i| i.self_s).sum();
        let sh = share(input, all_s);
        if all_s < MIN_IMPORT_SECONDS || sh < MIN_IMPORT_SHARE {
            return Vec::new();
        }
        let heavy = listed(&p.imports);
        let mut evidence = vec![
            ev("time loading libraries", secs(all_s)),
            ev("share of the run", pct(sh)),
            ev("imports counted", num(p.imports.len() as u64)),
        ];
        let mut locations = Vec::new();
        let mut marked_s = 0.0;
        for imp in &heavy {
            evidence.push(ev(&format!("`{}` loads in", imp.module), secs(imp.total_s)));
            let lines = import_lines(input.graph, &imp.module);
            if lines.iter().any(|(_, _, marked)| *marked) {
                marked_s += imp.total_s;
            }
            for (file, line, marked) in lines {
                let note = if marked {
                    format!(
                        "loads `{}` ({}) at start-up, but only rarely-run code needs it",
                        imp.module,
                        secs(imp.total_s)
                    )
                } else {
                    format!("loads `{}` ({}) at start-up", imp.module, secs(imp.total_s))
                };
                locations.push(place(&file, line, line, note));
            }
        }
        let listed_s: f64 = heavy.iter().map(|i| i.total_s).sum();
        let marked_share = share(input, marked_s.min(all_s));
        let (low, high, confidence, basis) = if marked_s > 0.0 {
            (
                SURE_PART * marked_share,
                marked_share,
                Level::Medium,
                format!(
                    "Loading libraries takes {} ({} of the run). The ones marked as needed only by rarely-run code take {}; loading them on first use saves between {} and all of that.",
                    secs(all_s),
                    pct(sh),
                    pct(marked_share),
                    pct(SURE_PART * marked_share)
                ),
            )
        } else {
            (
                0.0,
                UNMARKED_PART * share(input, listed_s.min(all_s)),
                Level::Low,
                format!(
                    "Loading libraries takes {} ({} of the run), but no import is marked as needed only by rarely-run code, so nothing is promised; some may still be loadable on first use.",
                    secs(all_s),
                    pct(sh)
                ),
            )
        };
        let names: Vec<String> = heavy.iter().map(|i| format!("`{}`", i.module)).collect();
        vec![finish(Finding {
            id: make_id(self.id(), &short_hash("imports")),
            detector: self.id().into(),
            title: format!("{} spent loading libraries before any work starts", secs(all_s)),
            summary: format!(
                "Before the first useful line runs, the program loads its libraries, and that takes {} ({} of the run). \
                 The heaviest are {}. Loading a library only when the code that needs it runs makes the usual run start sooner.",
                secs(all_s),
                pct(sh),
                if names.is_empty() { "spread over many small imports".to_string() } else { names.join(", ") }
            ),
            workload: p.workload.clone(),
            targets: Vec::new(),
            locations,
            evidence,
            share: sh,
            estimate: Estimate { low, high, confidence, basis },
            effort: Level::Low,
            risk: Level::Medium,
            plays: vec![PlayKind::Startup],
            blockers: Vec::new(),
            status: FindingStatus::Open,
        })]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::{SymExt, World, assert_readable, close, sym};
    use fa_core::profile::Origin;

    const MAIN: &str = "app/main.py";

    fn import(module: &str, self_s: f64, total_s: f64) -> ImportStat {
        ImportStat {
            module: module.into(),
            origin: Origin::Library(module.split('.').next().unwrap_or(module).into()),
            self_s,
            total_s,
            imported_by: Some(MAIN.into()),
        }
    }

    /// A 10 s run that loads pandas (and its parts), numpy and a small library: 1.55 s in all.
    fn world(marked: bool) -> World {
        let mut w = World::new(10.0);
        w.profile.imports = vec![
            import("pandas", 0.5, 1.4),
            import("numpy", 0.8, 0.8),
            import("pandas.core.frame", 0.2, 0.3),
            import("rare", 0.05, 0.05),
        ];
        let mut report = sym("report", 20, 40);
        if marked {
            report = report.smell(SmellKind::HeavyTopLevelImport, 1);
        }
        w.code(MAIN, vec![report]);
        w.import(MAIN, "pandas", 1);
        w.import(MAIN, "numpy", 2);
        w
    }

    fn run(w: &World) -> Vec<Finding> {
        SlowStartup.detect(&w.input())
    }

    #[test]
    fn heavy_imports_are_listed_without_counting_nested_ones_twice() {
        let found = run(&world(true));
        assert_eq!(found.len(), 1);
        let f = &found[0];
        assert_eq!(f.id, format!("slow-startup:{}", short_hash("imports")));
        assert!(f.targets.is_empty());
        assert_eq!(f.plays, [PlayKind::Startup]);
        close(f.share, 0.155);
        assert_eq!(f.title, "1.55s spent loading libraries before any work starts");
        let names: Vec<&str> =
            f.evidence.iter().filter(|e| e.label.ends_with("loads in")).map(|e| e.label.as_str()).collect();
        assert_eq!(names, ["`pandas` loads in", "`numpy` loads in", "`rare` loads in"]);
        assert_readable(&found);
    }

    #[test]
    fn imports_marked_as_rarely_needed_set_the_range() {
        let f = &run(&world(true))[0];
        // Only pandas (1.4 s) carries the mark.
        close(f.estimate.high, 0.14);
        close(f.estimate.low, 0.3 * 0.14);
        assert_eq!(f.estimate.confidence, Level::Medium);
        let lines: Vec<(u32, bool)> = f.locations.iter().map(|l| (l.line, l.note.contains("rarely-run"))).collect();
        assert_eq!(lines, [(1, true), (2, false)]);
        assert!(f.locations.iter().all(|l| l.file == MAIN));
    }

    #[test]
    fn with_no_marked_import_nothing_is_promised() {
        let f = &run(&world(false))[0];
        close(f.estimate.low, 0.0);
        assert_eq!(f.estimate.confidence, Level::Low);
        assert!(f.estimate.high <= 0.3 * f.share + 1e-12);
    }

    #[test]
    fn just_under_fifteen_percent_of_the_run_is_not_enough() {
        let mut w = world(true);
        w.profile.imports[3].self_s = 0.0;
        w.profile.imports[2].self_s = 0.19; // 0.5 + 0.8 + 0.19 = 1.49 s of 10 s
        assert!(run(&w).is_empty());
    }

    #[test]
    fn just_under_two_tenths_of_a_second_is_not_enough() {
        let mut w = World::new(1.0);
        w.profile.imports = vec![import("pandas", 0.19, 0.19)];
        assert!(run(&w).is_empty());
        w.profile.imports = vec![import("pandas", 0.2, 0.2)];
        assert_eq!(run(&w).len(), 1);
    }

    #[test]
    fn a_heavy_import_smell_with_no_measured_import_time_creates_nothing() {
        let mut w = world(true);
        w.profile.imports.clear();
        assert!(run(&w).is_empty());
    }

    #[test]
    fn javascript_paths_nest_by_slash() {
        assert!(nested("lodash", "lodash/fp"));
        assert!(nested("pandas.core", "pandas"));
        assert!(!nested("pandas", "pandas_profiling"));
        assert!(!nested("numpy", "pandas"));
    }
}
