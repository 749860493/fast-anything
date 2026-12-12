//! The combined estimate for a set of findings.

use crate::reach::{Claim, Reach};
use fa_core::Graph;
use fa_core::finding::{Finding, Plan};
use fa_core::profile::{Origin, Profile};

/// Seconds of the run that project code can change: its own lines running, the outside calls its
/// lines make, and the library and runtime code it calls (a change to the call changes that time).
fn reachable_s(profile: &Profile) -> f64 {
    let is_project = |i: u32| profile.functions.get(i as usize).is_some_and(|f| f.origin == Origin::Project);
    let own: f64 = profile.functions.iter().filter(|f| f.origin == Origin::Project).map(|f| f.self_s).sum();
    let outside: f64 = profile.io.iter().filter(|g| g.site.is_some()).map(|g| g.total_s).sum();
    // Time below a project function, by the edges (the call tree) ...
    let below_edges: f64 =
        profile.edges.iter().filter(|e| is_project(e.caller) && !is_project(e.callee)).map(|e| e.total_s).sum();
    // ... or by the stacks: every stack with a project frame on it. Outside calls and library
    // calls below the same line are the same time, so the larger of the two counts, not the sum.
    let by_stacks: f64 =
        profile.stacks.iter().filter(|s| s.frames.iter().any(|i| is_project(*i))).map(|s| s.self_s).sum();
    (own + outside.max(below_edges)).max(by_stacks)
}

/// Share of the run that no change to project code can reach: time with no project frame above
/// it. Library and runtime time below a project function is reachable, because the project can
/// call it less, differently or not at all.
pub(crate) fn untouchable(profile: &Profile) -> f64 {
    (1.0 - profile.share(reachable_s(profile))).clamp(0.0, 1.0)
}

/// Orders `findings` for fixing and adds up what fixing them all would save, counting a stretch of
/// time once: a finding that explains the same time as an earlier one adds nothing. Waiting at
/// different sites is different time even on one call chain; computing in a callee is part of
/// computing in its caller. The total never exceeds the share of the run that project code can reach.
pub fn plan(findings: &[Finding], profile: &Profile, graph: &Graph) -> Plan {
    let mut order: Vec<&Finding> = findings.iter().collect();
    order.sort_by(|a, b| b.score().total_cmp(&a.score()).then_with(|| a.id.cmp(&b.id)));
    let reach = Reach::new(graph);
    let mut counted: Vec<Claim> = Vec::new();
    let (mut low, mut high) = (0.0, 0.0);
    for f in &order {
        let claim = Claim::new(f, &reach);
        if counted.iter().any(|c| c.same_time(&claim)) {
            continue;
        }
        low += f.estimate.low;
        high += f.estimate.high;
        counted.push(claim);
    }
    let untouchable = untouchable(profile);
    let high = high.min(1.0 - untouchable).max(0.0);
    Plan {
        workload: profile.workload.clone(),
        wall_s: profile.wall(),
        findings: order.iter().map(|f| f.id.clone()).collect(),
        low: low.min(high),
        high,
        untouchable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::close;
    use fa_core::SymbolRef;
    use fa_core::finding::{Estimate, Level};
    use fa_core::graph::{CallSite, FileIndex, Symbol};
    use fa_core::profile::{Edge, FunctionStat, IoGroup, RunSample, Stack};

    fn finding(name: &str, target: Option<&str>, low: f64, high: f64) -> Finding {
        Finding {
            id: format!("x:{name}"),
            targets: target.map(|t| SymbolRef::new("a.py", t, 1)).into_iter().collect(),
            share: high,
            estimate: Estimate { low, high, confidence: Level::High, basis: String::new() },
            effort: Level::Low,
            risk: Level::Low,
            ..Finding::default()
        }
    }

    /// `outer` calls `inner`; `solo` is separate.
    fn graph() -> Graph {
        let sym = |name: &str, calls: &[&str]| Symbol {
            name: name.into(),
            calls: calls
                .iter()
                .map(|c| CallSite { callee: (*c).into(), resolved: Some(format!("a.py::{c}")), ..CallSite::default() })
                .collect(),
            ..Symbol::default()
        };
        Graph {
            files: vec![FileIndex {
                path: "a.py".into(),
                language: fa_core::Language::Python,
                hash: String::new(),
                lines: 10,
                parse_errors: 0,
                symbols: vec![sym("outer", &["inner"]), sym("inner", &[]), sym("solo", &[])],
                imports: vec![],
            }],
        }
    }

    /// A 10 s run with 4 s of project self time and 2 s of outside calls made from project lines.
    fn profile(own_s: f64) -> Profile {
        let f = |name: &str, self_s: f64| FunctionStat {
            symbol: SymbolRef::new("a.py", name, 1),
            self_s,
            ..FunctionStat::default()
        };
        Profile {
            workload: "main".into(),
            sample: RunSample { wall_s: 10.0, ..RunSample::default() },
            functions: vec![
                f("outer", own_s * 0.75),
                f("inner", own_s * 0.25),
                FunctionStat { origin: Origin::Library("lib".into()), self_s: 3.0, ..FunctionStat::default() },
            ],
            io: vec![
                IoGroup { total_s: 2.0, site: Some(SymbolRef::new("a.py", "outer", 1)), ..IoGroup::default() },
                IoGroup { total_s: 1.0, site: None, ..IoGroup::default() },
            ],
            ..Profile::default()
        }
    }

    #[test]
    fn untouchable_is_what_neither_project_code_nor_its_calls_account_for() {
        close(untouchable(&profile(4.0)), 0.4);
        // Never negative, even when the numbers overlap.
        close(untouchable(&profile(40.0)), 0.0);
    }

    #[test]
    fn overlapping_findings_are_counted_once_and_the_rest_add_up() {
        let findings = vec![
            finding("inner", Some("inner"), 0.05, 0.10),
            finding("outer", Some("outer"), 0.10, 0.30),
            finding("solo", Some("solo"), 0.02, 0.04),
            finding("start", None, 0.01, 0.02),
        ];
        let p = plan(&findings, &profile(4.0), &graph());
        // outer (best score) is counted; inner is reachable from it and adds nothing.
        assert_eq!(p.findings, ["x:outer", "x:inner", "x:solo", "x:start"]);
        close(p.low, 0.10 + 0.02 + 0.01);
        close(p.high, 0.30 + 0.04 + 0.02);
        close(p.untouchable, 0.4);
        assert_eq!((p.workload.as_str(), p.wall_s), ("main", 10.0));
    }

    #[test]
    fn a_later_finding_that_contains_an_earlier_one_adds_nothing() {
        // `inner` scores higher, so it comes first; `outer` reaches it.
        let findings = vec![finding("inner", Some("inner"), 0.20, 0.30), finding("outer", Some("outer"), 0.05, 0.10)];
        let p = plan(&findings, &profile(4.0), &graph());
        assert_eq!(p.findings, ["x:inner", "x:outer"]);
        close(p.low, 0.20);
        close(p.high, 0.30);
    }

    #[test]
    fn the_total_never_goes_past_what_project_code_can_reach() {
        let findings = vec![finding("a", Some("solo"), 0.3, 0.5), finding("b", None, 0.3, 0.5)];
        let p = plan(&findings, &profile(4.0), &graph());
        // 60% of the run is reachable.
        close(p.high, 0.6);
        close(p.low, 0.6);
        assert!(p.low <= p.high);
    }

    #[test]
    fn no_findings_is_an_empty_plan() {
        let p = plan(&[], &profile(4.0), &graph());
        assert!(p.findings.is_empty());
        assert_eq!((p.low, p.high), (0.0, 0.0));
    }

    /// A 10 s run: `handler` has 0.1 s of its own and 6 s of JSON encoding below it.
    fn encoding_run() -> Profile {
        Profile {
            sample: RunSample { wall_s: 10.0, ..RunSample::default() },
            functions: vec![
                FunctionStat {
                    symbol: SymbolRef::new("a.py", "handler", 1),
                    self_s: 0.1,
                    total_s: 6.1,
                    ..FunctionStat::default()
                },
                FunctionStat {
                    symbol: SymbolRef::new("json/encoder.py", "encode", 1),
                    origin: Origin::Runtime,
                    self_s: 6.0,
                    total_s: 6.0,
                    ..FunctionStat::default()
                },
            ],
            ..Profile::default()
        }
    }

    #[test]
    fn library_time_below_a_project_function_is_reachable_by_the_stacks() {
        let mut p = encoding_run();
        p.stacks = vec![Stack { frames: vec![0, 1], self_s: 6.0 }, Stack { frames: vec![0], self_s: 0.1 }];
        close(untouchable(&p), 0.39);
    }

    #[test]
    fn library_time_below_a_project_function_is_reachable_by_the_edges() {
        let mut p = encoding_run();
        p.edges = vec![Edge { caller: 0, callee: 1, total_s: 6.0, calls: None }];
        close(untouchable(&p), 0.39);
    }

    #[test]
    fn library_time_with_no_project_frame_above_it_stays_untouchable() {
        let mut p = encoding_run();
        p.stacks = vec![Stack { frames: vec![1], self_s: 6.0 }, Stack { frames: vec![0], self_s: 0.1 }];
        close(untouchable(&p), 0.99);
    }

    #[test]
    fn a_serialization_finding_is_inside_the_plan_cap() {
        let mut p = encoding_run();
        p.stacks = vec![Stack { frames: vec![0, 1], self_s: 6.0 }];
        let mut f = finding("ser", Some("handler"), 0.12, 0.42);
        f.detector = "serialization".into();
        let planned = plan(&[f], &p, &graph());
        close(planned.low, 0.12);
        close(planned.high, 0.42);
    }

    #[test]
    fn waits_at_different_sites_on_one_call_chain_all_count() {
        let mut outer = finding("outer", Some("outer"), 0.05, 0.10);
        let mut inner = finding("inner", Some("inner"), 0.04, 0.08);
        outer.detector = "n-plus-one".into();
        inner.detector = "n-plus-one".into();
        let p = plan(&[outer, inner], &profile(4.0), &graph());
        close(p.low, 0.09);
        close(p.high, 0.18);
    }

    #[test]
    fn waiting_and_computing_in_one_function_both_count() {
        let mut wait = finding("wait", Some("outer"), 0.05, 0.10);
        wait.detector = "n-plus-one".into();
        let mut cpu = finding("cpu", Some("outer"), 0.02, 0.04);
        cpu.detector = "hot-compute".into();
        let p = plan(&[wait, cpu], &profile(4.0), &graph());
        close(p.high, 0.14);
    }
}
