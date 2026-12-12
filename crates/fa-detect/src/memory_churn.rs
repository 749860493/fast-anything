//! `memory-churn`: one place in the code that allocates most of what the run allocates.

use crate::ctx::{bytes, def_place, ev, finish, make_id, num, pct, secs, share, with_line};
use fa_core::finding::{Estimate, Finding, FindingStatus, Level, PlayKind};
use fa_core::profile::{AllocStat, Origin};
use fa_core::traits::{DetectInput, Detector};
use std::collections::BTreeMap;

/// One function must hold at least this part of all allocated bytes to be named.
pub const MIN_ALLOC_PART: f64 = 0.30;
/// A run that allocates less than this in total has no memory problem, whatever the split.
pub const MIN_TOTAL_BYTES: u64 = 10_000_000;
/// Less allocating saves at most this part of the function's own time (allocation and clean-up
/// cost time, but the code still has to do its work).
pub const HIGH_PART: f64 = 0.3;

/// Finds code that allocates far more than the rest.
#[derive(Debug, Clone, Copy, Default)]
pub struct MemoryChurn;

impl Detector for MemoryChurn {
    fn id(&self) -> &'static str {
        "memory-churn"
    }

    fn detect(&self, input: &DetectInput<'_>) -> Vec<Finding> {
        let p = input.profile;
        let total: u64 = p.allocs.iter().fold(0u64, |sum, a| sum.saturating_add(a.bytes));
        if p.allocs.is_empty() || total < MIN_TOTAL_BYTES {
            return Vec::new();
        }
        // The probe may report one row per line: one function is the sum of its rows.
        let mut by_symbol: BTreeMap<String, AllocStat> = BTreeMap::new();
        for a in &p.allocs {
            let row = by_symbol
                .entry(a.symbol.id())
                .or_insert_with(|| AllocStat { symbol: a.symbol.clone(), ..AllocStat::default() });
            row.bytes = row.bytes.saturating_add(a.bytes);
            row.count = row.count.saturating_add(a.count);
        }
        let mut out = Vec::new();
        for (id, a) in &by_symbol {
            let part = a.bytes as f64 / total as f64;
            // The place must also cost real time, like every other finding, and be project code:
            // only that can change.
            let Some(f) = p.function(id).filter(|f| f.origin == Origin::Project) else { continue };
            let sh = share(input, f.total_s);
            if part < MIN_ALLOC_PART || sh < crate::MIN_SHARE {
                continue;
            }
            let name = &a.symbol.name;
            let basis = format!(
                "`{name}` allocates {} ({} of everything allocated) and takes {} of the run. Allocating less may save part of its time; it is certain to lower memory use.",
                bytes(a.bytes),
                pct(part),
                pct(sh)
            );
            out.push(finish(Finding {
                id: make_id(self.id(), id),
                detector: self.id().into(),
                title: format!("{} allocated in `{name}`, {} of all the run allocates", bytes(a.bytes), pct(part)),
                summary: format!(
                    "`{name}` allocates {} in {} allocations, which is {} of all memory the run asks for. Creating and \
                     freeing that much costs time and raises the peak memory. Reusing buffers, or processing the data \
                     in smaller pieces, brings both down.",
                    bytes(a.bytes),
                    num(a.count),
                    pct(part)
                ),
                workload: p.workload.clone(),
                targets: vec![with_line(input.graph, &a.symbol)],
                locations: def_place(input.graph, id, format!("allocates {} of the run's memory", pct(part)))
                    .into_iter()
                    .collect(),
                evidence: vec![
                    ev("memory allocated here", bytes(a.bytes)),
                    ev("allocations", num(a.count)),
                    ev("share of all allocated memory", pct(part)),
                    ev("all allocated memory", bytes(total)),
                    ev("time in the function", secs(f.total_s)),
                    ev("share of the run", pct(sh)),
                ],
                share: sh,
                estimate: Estimate { low: 0.0, high: sh * HIGH_PART, confidence: Level::Low, basis },
                effort: Level::Medium,
                risk: Level::Medium,
                plays: vec![PlayKind::Memory],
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
    use crate::testkit::{World, assert_readable, close, sym, target_ids};
    use fa_core::SymbolRef;
    use fa_core::profile::AllocStat;

    const FILE: &str = "app/load.py";

    fn alloc(name: &str, bytes: u64) -> AllocStat {
        AllocStat { symbol: SymbolRef::new(FILE, name, 1), bytes, count: 1_500 }
    }

    /// `load` allocates `load_bytes` of what the run allocates; four other places share the rest of 100 MB.
    fn world(load_bytes: u64, load_s: f64) -> World {
        let mut w = World::new(10.0);
        w.project(FILE, "load", load_s, load_s);
        w.project(FILE, "other", 1.0, 1.0);
        w.code(FILE, vec![sym("load", 3, 20), sym("other", 22, 30)]);
        let rest = (100_000_000 - load_bytes) / 4;
        w.profile.allocs = vec![alloc("load", load_bytes)];
        w.profile.allocs.extend(["a", "b", "c", "d"].map(|n| alloc(n, rest)));
        w
    }

    fn run(w: &World) -> Vec<Finding> {
        MemoryChurn.detect(&w.input())
    }

    #[test]
    fn a_function_that_allocates_most_of_the_memory_is_found() {
        let found = run(&world(60_000_000, 3.0));
        assert_eq!(found.len(), 1);
        let f = &found[0];
        assert_eq!(f.id, "memory-churn:app/load.py::load");
        assert_eq!(target_ids(f), ["app/load.py::load"]);
        assert_eq!(f.plays, [PlayKind::Memory]);
        close(f.share, 0.3);
        close(f.estimate.low, 0.0);
        close(f.estimate.high, 0.09);
        assert_eq!(f.estimate.confidence, Level::Low);
        assert_eq!(f.title, "60 MB allocated in `load`, 60% of all the run allocates");
        assert!(f.evidence.iter().any(|e| e.label == "memory allocated here" && e.value == "60 MB"));
        assert_readable(&found);
    }

    #[test]
    fn thirty_percent_of_the_bytes_is_the_edge() {
        assert_eq!(run(&world(30_000_000, 3.0)).len(), 1);
        assert!(run(&world(29_000_000, 3.0)).is_empty());
    }

    #[test]
    fn a_small_run_has_no_memory_problem() {
        let mut w = world(60_000_000, 3.0);
        w.profile.allocs = vec![alloc("load", 6_000_000), alloc("other", 3_000_000)];
        assert!(run(&w).is_empty());
    }

    #[test]
    fn no_allocation_data_means_no_finding() {
        let mut w = world(60_000_000, 3.0);
        w.profile.allocs.clear();
        assert!(run(&w).is_empty());
    }

    #[test]
    fn heavy_allocation_in_a_function_that_costs_no_time_is_not_reported() {
        assert!(run(&world(60_000_000, 0.19)).is_empty());
        assert!(run(&world(60_000_000, 0.2)).len() == 1);
    }

    #[test]
    fn an_allocation_site_the_profile_does_not_list_as_a_function_is_not_reported() {
        let mut w = world(60_000_000, 3.0);
        w.profile.functions.remove(0);
        assert!(run(&w).is_empty());
    }

    #[test]
    fn rows_of_one_function_are_added_up_before_the_share_is_judged() {
        // `load` reports 20 MB per line on two lines: 40 MB of 100 MB, over the 30% line only together.
        let mut w = world(20_000_000, 3.0);
        w.profile.allocs = vec![alloc("load", 20_000_000), alloc("load", 20_000_000)];
        w.profile.allocs.extend(["a", "b", "c", "d"].map(|n| alloc(n, 15_000_000)));
        assert_eq!(w.profile.allocs.iter().map(|a| a.bytes).sum::<u64>(), 100_000_000);
        let found = run(&w);
        assert_eq!(found.len(), 1, "{found:?}");
        assert!(
            found[0].evidence.iter().any(|e| e.label == "memory allocated here" && e.value == "40 MB"),
            "{:?}",
            found[0].evidence
        );
        assert!(
            found[0].evidence.iter().any(|e| e.label == "allocations" && e.value == "3,000"),
            "{:?}",
            found[0].evidence
        );
        assert_readable(&found);
    }

    #[test]
    fn a_library_function_that_allocates_a_lot_is_not_a_target() {
        let mut w = world(10_000_000, 3.0);
        w.profile.allocs.push(AllocStat {
            symbol: SymbolRef::new("site-packages/np/core.py", "zeros", 1),
            bytes: 90_000_000,
            count: 5,
        });
        w.library("np", "zeros", 4.0, 4.0);
        w.profile.functions.last_mut().unwrap().symbol = SymbolRef::new("site-packages/np/core.py", "zeros", 1);
        assert!(run(&w).is_empty());
    }
}
