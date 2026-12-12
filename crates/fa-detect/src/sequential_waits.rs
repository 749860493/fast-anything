//! `sequential-waits`: independent waits in async code that run one after another.

use crate::ctx::{allowed, ev, finish, make_id, num, pct, place, secs, share, with_line};
use fa_core::finding::{Estimate, Finding, FindingStatus, Level, PlayKind};
use fa_core::graph::{SmellKind, Symbol};
use fa_core::profile::{IoGroup, IoKind};
use fa_core::traits::{DetectInput, Detector};
use std::collections::{BTreeMap, BTreeSet};

/// Time spent waiting below this share of the run is not worth restructuring code for.
pub const MIN_WAIT_SHARE: f64 = 0.05;
/// Awaited outside calls with different keys in one function that count as a sequence even without
/// a loop: five different things awaited in a row are very likely independent.
pub const MIN_SEQUENCE: usize = 5;
/// How close (in lines) an `await`-in-a-loop mark must be to the calling line to count as "around" it.
pub const NEAR_LINES: u32 = 2;
/// The most waits that can overlap in practice: more calls than this are held back by limits
/// (connection pools, rate limits), so the estimate stops growing here.
pub const MAX_OVERLAP: u64 = 10;
/// The part of the waiting that overlapping is sure to remove.
pub const SURE_PART: f64 = 0.4;

/// With overlapping turned off, batching needs at least this many calls in the loop to be worth it.
pub const MIN_BATCH_CALLS: u64 = 3;
/// With overlapping turned off, the most batching is promised to save, as a part of the waiting.
pub const BATCH_HIGH_PART: f64 = 0.5;

/// Finds awaits that could happen at the same time.
#[derive(Debug, Clone, Copy, Default)]
pub struct SequentialWaits;

fn await_in_loop(sym: &Symbol, line: u32) -> bool {
    let spans: Vec<(u32, u32)> =
        sym.loops.iter().filter(|l| l.line <= line && line <= l.end_line).map(|l| (l.line, l.end_line)).collect();
    sym.smells
        .iter()
        .filter(|s| s.kind == SmellKind::AwaitInLoop)
        .any(|s| s.line.abs_diff(line) <= NEAR_LINES || spans.iter().any(|(from, to)| *from <= s.line && s.line <= *to))
}

fn awaited_at(sym: &Symbol, line: u32) -> bool {
    sym.calls.iter().any(|c| c.line == line && c.awaited)
}

impl Detector for SequentialWaits {
    fn id(&self) -> &'static str {
        "sequential-waits"
    }

    fn detect(&self, input: &DetectInput<'_>) -> Vec<Finding> {
        let plays = allowed(input, &[PlayKind::Concurrency, PlayKind::BatchIo]);
        if plays.is_empty() {
            return Vec::new();
        }
        let mut by_site: BTreeMap<String, Vec<&IoGroup>> = BTreeMap::new();
        for g in &input.profile.io {
            if matches!(g.kind, IoKind::Http | IoKind::Sql | IoKind::Sleep)
                && let Some(site) = &g.site
            {
                by_site.entry(site.id()).or_default().push(g);
            }
        }
        let mut out = Vec::new();
        for (site_id, groups) in by_site {
            let Some((file, sym)) = input.graph.find(&site_id) else { continue };
            if !sym.is_async {
                continue;
            }
            let looped = |g: &IoGroup| {
                g.site_line.is_some_and(|line| {
                    // Source-only hints intentionally ignore sleep. A measured
                    // promise/coroutine timer still explains elapsed time. Only
                    // attribute it to a direct await inside a real loop.
                    await_in_loop(sym, line)
                        || (g.kind == IoKind::Sleep
                            && awaited_at(sym, line)
                            && sym.loops.iter().any(|span| span.line <= line && line <= span.end_line))
                })
            };
            let awaited = |g: &IoGroup| g.site_line.is_some_and(|l| awaited_at(sym, l));
            let mut chosen: Vec<&IoGroup> = groups.iter().copied().filter(|g| looped(g)).collect();
            let keys: BTreeSet<&str> = groups.iter().copied().filter(|g| awaited(g)).map(|g| g.key.as_str()).collect();
            let in_sequence = keys.len() >= MIN_SEQUENCE;
            if in_sequence {
                for g in groups.iter().copied().filter(|g| awaited(g)) {
                    if !chosen.iter().any(|c| std::ptr::eq(*c, g)) {
                        chosen.push(g);
                    }
                }
            }
            if chosen.is_empty() {
                continue;
            }
            let total: f64 = chosen.iter().map(|g| g.total_s).sum();
            let sh = share(input, total);
            let count: u64 = chosen.iter().map(|g| g.count).sum();
            if sh < MIN_WAIT_SHARE || count < 2 {
                continue;
            }
            // With overlapping turned off, batching is the only cure left. It fits waits that are
            // the same call made again and again in a loop, not different calls in a row.
            let batching = plays[0] == PlayKind::BatchIo;
            if batching && (count < MIN_BATCH_CALLS || !chosen.iter().all(|g| looped(g))) {
                continue;
            }
            let target = crate::ctx::symbol_ref(input.graph, &site_id).unwrap_or_default();
            let overlap = count.min(MAX_OVERLAP) as f64;
            let (low, high) = if batching {
                (0.0, BATCH_HIGH_PART * sh * (1.0 - 2.0 / count as f64))
            } else {
                (sh * SURE_PART, sh * (1.0 - 1.0 / overlap))
            };
            let mut locations = Vec::new();
            for g in &chosen {
                if let Some(line) = g.site_line {
                    let why = if looped(g) {
                        "awaited one at a time in a loop"
                    } else {
                        "awaited here, and does not depend on the other waits"
                    };
                    let loc = place(&file.path, line, line, why);
                    if !locations.contains(&loc) {
                        locations.push(loc);
                    }
                }
            }
            let mut evidence = vec![
                ev("waits per run", num(count)),
                ev("time spent waiting", secs(total)),
                ev("share of the run", pct(sh)),
            ];
            if in_sequence {
                evidence.push(ev("different calls awaited in turn", num(keys.len() as u64)));
            }
            let basis = if batching {
                format!(
                    "{} waits took {} ({} of the run), one after another. Batching them into a few calls might save part of that; overlapping them is turned off, so no saving is promised and at most about {} of it is a safe ceiling.",
                    num(count),
                    secs(total),
                    pct(sh),
                    pct(BATCH_HIGH_PART)
                )
            } else {
                format!(
                    "{} waits took {} ({} of the run), one after another. Overlapping them saves at least {} of that. It cannot save all of it, because only about {} waits can overlap in practice.",
                    num(count),
                    secs(total),
                    pct(sh),
                    pct(SURE_PART),
                    overlap
                )
            };
            out.push(finish(Finding {
                id: make_id(self.id(), &site_id),
                detector: self.id().into(),
                title: if batching {
                    format!("{} calls sent one at a time, {} of the run", num(count), pct(sh))
                } else {
                    format!("{} waits one after another, {} of the run", num(count), pct(sh))
                },
                summary: if batching {
                    format!(
                        "`{}` waits for {} calls to the outside world, each one sent on its own in a loop. \
                         The waiting adds up to {} ({} of the run). Asking for what the loop needs in a few big calls \
                         removes part of the waiting.",
                        sym.name,
                        num(count),
                        secs(total),
                        pct(sh)
                    )
                } else {
                    format!(
                        "`{}` waits for {} calls to the outside world, and each one starts only after the last has finished. \
                         The waiting adds up to {} ({} of the run). Starting independent calls together lets the waits overlap, so \
                         the function takes about as long as the slowest call.",
                        sym.name,
                        num(count),
                        secs(total),
                        pct(sh)
                    )
                },
                workload: input.profile.workload.clone(),
                targets: vec![with_line(input.graph, &target)],
                locations,
                evidence,
                share: sh,
                estimate: Estimate {
                    low,
                    high,
                    confidence: if batching { Level::Low } else { Level::Medium },
                    basis,
                },
                effort: Level::Medium,
                risk: Level::Medium,
                plays: plays.clone(),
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
    use crate::testkit::{SymExt, World, assert_readable, close, sym, target_ids};

    const FILE: &str = "app/sync.py";

    fn run(w: &World) -> Vec<Finding> {
        SequentialWaits.detect(&w.input())
    }

    /// `fetch_all` is async and awaits one request per pass of a loop (lines 12-18).
    fn looped(count: u64, total_s: f64, smell_line: u32, is_async: bool) -> World {
        let mut w = World::new(10.0);
        let mut s =
            sym("fetch_all", 10, 30).looping(12, 18).awaits("client.get", 14).smell(SmellKind::AwaitInLoop, smell_line);
        s.is_async = is_async;
        w.code(FILE, vec![s]);
        w.io(IoKind::Http, count, total_s, (FILE, "fetch_all", 14), None);
        w
    }

    #[test]
    fn an_await_in_a_loop_is_found_with_its_exact_estimate() {
        let found = run(&looped(40, 2.0, 14, true));
        assert_eq!(found.len(), 1);
        let f = &found[0];
        assert_eq!(f.id, "sequential-waits:app/sync.py::fetch_all");
        assert_eq!(target_ids(f), ["app/sync.py::fetch_all"]);
        assert_eq!(f.plays, [PlayKind::Concurrency, PlayKind::BatchIo]);
        close(f.share, 0.2);
        close(f.estimate.low, 0.2 * 0.4);
        close(f.estimate.high, 0.2 * 0.9);
        assert_eq!(f.estimate.confidence, Level::Medium);
        assert_eq!(f.title, "40 waits one after another, 20% of the run");
        assert_readable(&found);
    }

    #[test]
    fn few_waits_leave_a_smaller_upper_bound() {
        let f = &run(&looped(4, 2.0, 14, true))[0];
        close(f.estimate.high, 0.2 * 0.75);
    }

    #[test]
    fn waiting_just_under_five_percent_is_too_little() {
        assert!(run(&looped(40, 0.49, 14, true)).is_empty());
        assert_eq!(run(&looped(40, 0.5, 14, true)).len(), 1);
    }

    #[test]
    fn a_function_that_is_not_async_is_not_reported() {
        assert!(run(&looped(40, 2.0, 14, false)).is_empty());
    }

    #[test]
    fn an_await_mark_far_from_the_calling_line_does_not_count() {
        assert!(run(&looped(40, 2.0, 40, true)).is_empty());
        assert_eq!(run(&looped(40, 2.0, 13, true)).len(), 1);
    }

    #[test]
    fn a_loop_in_the_source_with_no_waiting_measured_is_not_reported() {
        let mut w = looped(40, 0.0, 14, true);
        w.profile.io.clear();
        assert!(run(&w).is_empty());
    }

    fn sequence(calls: usize) -> World {
        let mut w = World::new(10.0);
        let mut s = sym("load_page", 10, 40).asynchronous();
        for i in 0..calls {
            let line = 12 + u32::try_from(i).unwrap_or(0) * 2;
            s = s.awaits("client.get", line);
            w.io(IoKind::Http, 1, 0.2, (FILE, "load_page", line), Some(1));
        }
        w.code(FILE, vec![s]);
        w
    }

    #[test]
    fn five_different_awaited_calls_in_one_function_are_a_sequence() {
        let found = run(&sequence(5));
        assert_eq!(found.len(), 1);
        let f = &found[0];
        close(f.share, 0.1);
        close(f.estimate.low, 0.1 * 0.4);
        close(f.estimate.high, 0.1 * 0.8);
        assert!(f.evidence.iter().any(|e| e.label == "different calls awaited in turn" && e.value == "5"));
        assert_eq!(f.locations.len(), 5);
        assert_readable(&found);
    }

    #[test]
    fn four_awaited_calls_are_not() {
        assert!(run(&sequence(4)).is_empty());
    }

    #[test]
    fn with_overlapping_turned_off_batching_is_estimated_on_its_own_terms() {
        let mut w = looped(40, 2.0, 14, true);
        w.config.plays.disabled = vec![PlayKind::Concurrency];
        let f = &run(&w)[0];
        assert_eq!(f.plays, [PlayKind::BatchIo]);
        close(f.estimate.low, 0.0);
        close(f.estimate.high, 0.5 * 0.2 * (1.0 - 2.0 / 40.0));
        assert_eq!(f.estimate.confidence, Level::Low);
        assert_eq!(f.title, "40 calls sent one at a time, 20% of the run");
        assert!(f.summary.contains("big calls") && !f.summary.contains("overlap"), "{}", f.summary);
        assert!(f.estimate.basis.contains("Batching"), "{}", f.estimate.basis);
        assert_readable(std::slice::from_ref(f));
    }

    #[test]
    fn with_overlapping_turned_off_a_row_of_different_calls_is_not_a_batching_case() {
        let mut w = sequence(6);
        w.config.plays.disabled = vec![PlayKind::Concurrency];
        assert!(run(&w).is_empty());
        w.config.plays.disabled.clear();
        assert_eq!(run(&w).len(), 1);
    }

    #[test]
    fn big_counts_have_separators() {
        let f = &run(&looped(1200, 2.0, 14, true))[0];
        assert!(f.title.starts_with("1,200 waits"), "{}", f.title);
    }
}
