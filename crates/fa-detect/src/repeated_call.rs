//! `repeated-call`: a pure project function called many times with the same arguments.

use crate::ctx::{ev, finish, make_id, num, pct, secs, share, with_line};
use crate::reach::Reach;
use fa_core::finding::{Estimate, Finding, FindingStatus, Level, PlayKind};
use fa_core::profile::Origin;
use fa_core::traits::{DetectInput, Detector};

/// Fewer calls than this is not worth remembering answers for.
pub const MIN_CALLS: u64 = 20;
/// At most one call in three has arguments never seen before: the rest repeat.
pub const REPEAT_FACTOR: u64 = 3;
/// The part of the repeated time a cache is sure to remove (hit cost and memory take the rest).
pub const SURE_PART: f64 = 0.7;

/// Finds functions that keep answering the same question.
#[derive(Debug, Clone, Copy, Default)]
pub struct RepeatedCall;

/// Parameter types that cannot be dictionary keys as they are.
fn unhashable(hint: &str) -> bool {
    let h = hint.trim();
    ["list", "dict", "set", "List", "Dict", "Set", "bytearray"]
        .iter()
        .any(|k| h == *k || h.starts_with(&format!("{k}[")))
}

impl Detector for RepeatedCall {
    fn id(&self) -> &'static str {
        "repeated-call"
    }

    fn detect(&self, input: &DetectInput<'_>) -> Vec<Finding> {
        let reach = Reach::new(input.graph);
        let mut out = Vec::new();
        for f in input.profile.functions.iter().filter(|f| f.origin == Origin::Project) {
            let (Some(calls), Some(distinct)) = (f.calls, f.distinct_args) else { continue };
            let sh = share(input, f.total_s);
            if calls < MIN_CALLS || distinct.max(1) * REPEAT_FACTOR > calls || sh < crate::MIN_SHARE {
                continue;
            }
            let id = f.symbol.id();
            let Some((file, sym)) = input.graph.find(&id) else { continue };
            let deep = reach.deep_effects(&id);
            if !deep.is_pure() {
                continue;
            }
            let distinct = distinct.max(1);
            let saved = sh * (1.0 - distinct as f64 / calls as f64);
            let mut blockers = Vec::new();
            if !sym.effects.reads_self.is_empty() {
                blockers
                    .push(format!("reads {}: a cache must also key on that state", sym.effects.reads_self.join(", ")));
            }
            if !deep.reads_global.is_empty() {
                blockers.push(format!(
                    "reads shared state ({}): a cache must be cleared when it changes",
                    deep.reads_global.join(", ")
                ));
            }
            for p in &sym.params {
                if p.type_hint.as_deref().is_some_and(unhashable) {
                    blockers.push(format!(
                        "`{}` is a {}, which cannot be a cache key as it is",
                        p.name,
                        p.type_hint.as_deref().unwrap_or_default()
                    ));
                }
            }
            // The calls and the repeats are measured, so the range is sure; what stands in the way of
            // a cache is carried in `blockers` for whoever applies it.
            let confidence = Level::High;
            let name = &sym.name;
            let basis = format!(
                "`{name}` took {} ({} of the run) over {} calls with only {} different inputs. Answering repeats from memory saves up to {} of the run; the low end keeps back {} for cache cost.",
                secs(f.total_s),
                pct(sh),
                num(calls),
                num(distinct),
                pct(saved),
                pct(saved * (1.0 - SURE_PART))
            );
            out.push(finish(Finding {
                id: make_id(self.id(), &id),
                detector: self.id().into(),
                title: format!("`{name}` runs {} times for {} different inputs", num(calls), num(distinct)),
                summary: format!(
                    "`{name}` is called {} times, but only {} of those calls bring new arguments. It does nothing but \
                     compute from its arguments, so the same arguments always give the same answer. Remembering the \
                     answers removes the repeated work.",
                    num(calls),
                    num(distinct)
                ),
                workload: input.profile.workload.clone(),
                targets: vec![with_line(input.graph, &f.symbol)],
                locations: vec![crate::ctx::place(
                    &file.path,
                    sym.line,
                    sym.line,
                    "the function to remember answers for",
                )],
                evidence: vec![
                    ev("calls", num(calls)),
                    ev("different inputs", num(distinct)),
                    ev("time inside", secs(f.total_s)),
                    ev("share of the run", pct(sh)),
                ],
                share: sh,
                estimate: Estimate { low: SURE_PART * saved, high: saved, confidence, basis },
                effort: Level::Low,
                risk: if blockers.is_empty() { Level::Low } else { Level::Medium },
                plays: vec![PlayKind::Cache],
                blockers,
                status: FindingStatus::Open,
            }));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::{SymExt, World, assert_readable, close, sym, target_ids};
    use fa_core::graph::Param;

    const FILE: &str = "app/text.py";

    fn world(calls: Option<u64>, distinct: Option<u64>, total_s: f64) -> World {
        let mut w = World::new(10.0);
        w.code(FILE, vec![sym("slugify", 4, 12)]);
        w.project(FILE, "slugify", total_s, total_s);
        w.profile.functions[0].calls = calls;
        w.profile.functions[0].distinct_args = distinct;
        w
    }

    fn run(w: &World) -> Vec<Finding> {
        RepeatedCall.detect(&w.input())
    }

    #[test]
    fn a_pure_function_called_with_the_same_arguments_is_found() {
        let found = run(&world(Some(1000), Some(40), 2.0));
        assert_eq!(found.len(), 1);
        let f = &found[0];
        assert_eq!(f.id, "repeated-call:app/text.py::slugify");
        assert_eq!(f.title, "`slugify` runs 1,000 times for 40 different inputs");
        assert_eq!(target_ids(f), ["app/text.py::slugify"]);
        assert_eq!(f.plays, [PlayKind::Cache]);
        close(f.share, 0.2);
        close(f.estimate.low, 0.7 * 0.2 * 0.96);
        close(f.estimate.high, 0.2 * 0.96);
        assert_eq!(f.estimate.confidence, Level::High);
        assert!(f.blockers.is_empty());
        assert_readable(&found);
    }

    #[test]
    fn one_new_input_in_three_calls_is_the_edge() {
        assert_eq!(run(&world(Some(60), Some(20), 2.0)).len(), 1);
        assert!(run(&world(Some(60), Some(21), 2.0)).is_empty());
    }

    #[test]
    fn nineteen_calls_are_too_few() {
        assert!(run(&world(Some(19), Some(1), 2.0)).is_empty());
        assert_eq!(run(&world(Some(20), Some(1), 2.0)).len(), 1);
    }

    #[test]
    fn a_share_just_under_two_percent_is_too_small() {
        assert!(run(&world(Some(1000), Some(40), 0.19)).is_empty());
    }

    #[test]
    fn calls_that_were_not_counted_are_not_guessed() {
        assert!(run(&world(None, Some(40), 2.0)).is_empty());
        assert!(run(&world(Some(1000), None, 2.0)).is_empty());
    }

    #[test]
    fn a_function_with_effects_is_not_safe_to_remember() {
        let mut w = world(Some(1000), Some(40), 2.0);
        w.graph.files[0].symbols[0] = sym("slugify", 4, 12).io_effect("open");
        assert!(run(&w).is_empty());
    }

    #[test]
    fn a_function_that_calls_something_impure_is_not_safe_either() {
        let mut w = world(Some(1000), Some(40), 2.0);
        w.graph.files[0].symbols = vec![
            sym("slugify", 4, 12).calls("log", 6, 0, Some("app/text.py::log")),
            sym("log", 20, 25).io_effect("print"),
        ];
        assert!(run(&w).is_empty());
    }

    #[test]
    fn a_function_the_code_map_does_not_know_is_not_reported() {
        let mut w = world(Some(1000), Some(40), 2.0);
        w.graph.files.clear();
        assert!(run(&w).is_empty());
    }

    #[test]
    fn arguments_that_cannot_be_keys_are_named_as_a_blocker() {
        let mut w = world(Some(1000), Some(40), 2.0);
        let mut s = sym("slugify", 4, 12);
        s.params = vec![Param { name: "parts".into(), type_hint: Some("list[str]".into()), ..Param::default() }];
        w.graph.files[0].symbols[0] = s;
        let f = &run(&w)[0];
        assert_eq!(f.blockers.len(), 1);
        assert!(f.blockers[0].contains("parts"));
        // The calls are measured, so the range is as sure as without the blocker.
        assert_eq!(f.estimate.confidence, Level::High);
    }

    #[test]
    fn a_method_that_reads_self_gets_a_warning() {
        let mut w = world(Some(1000), Some(40), 2.0);
        let mut s = sym("slugify", 4, 12);
        s.effects.reads_self = vec!["self.table".into()];
        w.graph.files[0].symbols[0] = s;
        let f = &run(&w)[0];
        assert!(f.blockers[0].contains("self.table"));
        assert_eq!(f.estimate.confidence, Level::High);
    }

    #[test]
    fn a_pure_function_that_repeats_but_is_not_hot_is_not_reported() {
        // The source and the census both say "repeats", but the function takes 1% of the run.
        let w = world(Some(1000), Some(40), 0.1);
        assert!(run(&w).is_empty());
        assert!(crate::detect(&w.input()).is_empty());
    }

    #[test]
    fn many_candidates_over_a_big_code_map_are_fast() {
        // 40 hot, repeating functions, each reaching a long chain of 3000 other functions.
        let mut w = World::new(10.0);
        let mut symbols = Vec::new();
        for i in 0..3000 {
            let mut s = sym(&format!("g{i}"), 1, 2);
            if i + 1 < 3000 {
                s = s.calls("next", 1, 0, Some(&format!("app/chain.py::g{}", i + 1)));
            }
            symbols.push(s);
        }
        w.code("app/chain.py", symbols);
        let mut roots = Vec::new();
        for i in 0..40 {
            let name = format!("r{i}");
            roots.push(sym(&name, 1, 2).calls("g0", 1, 0, Some("app/chain.py::g0")));
            w.project("app/roots.py", &name, 0.3, 0.3);
            let last = w.profile.functions.len() - 1;
            w.profile.functions[last].calls = Some(1000);
            w.profile.functions[last].distinct_args = Some(10);
        }
        w.code("app/roots.py", roots);
        let began = std::time::Instant::now();
        let found = run(&w);
        assert_eq!(found.len(), 40);
        assert!(began.elapsed().as_secs() < 5, "{:?}", began.elapsed());
    }
}
