//! Who can reach whom in the code map, computed once, and the rule for when two findings explain
//! the same measured time. Shared by de-duplication, the plan and the hot-compute detector.

use fa_core::Graph;
use fa_core::finding::Finding;
use fa_core::graph::{Effects, Symbol};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

/// The call graph as a map from symbol id to the ids it calls, built once.
///
/// `Graph::reachable` rescans the whole map on every step, which is far too slow when it is asked
/// for every finding. This index reads the map once and answers each question with a plain
/// breadth-first walk over hash sets. Answers are remembered.
pub(crate) struct Reach<'g> {
    callees: HashMap<String, Vec<String>>,
    symbols: HashMap<String, &'g Symbol>,
    cache: RefCell<HashMap<String, HashSet<String>>>,
}

impl<'g> Reach<'g> {
    /// Reads every symbol's resolved calls. When two symbols share an id the first one wins, like
    /// `Graph::find`.
    pub fn new(graph: &'g Graph) -> Reach<'g> {
        let mut callees: HashMap<String, Vec<String>> = HashMap::new();
        let mut symbols: HashMap<String, &'g Symbol> = HashMap::new();
        for (file, sym) in graph.symbols() {
            let id = format!("{}::{}", file.path, sym.name);
            symbols.entry(id.clone()).or_insert(sym);
            callees.entry(id).or_insert_with(|| {
                let mut out: Vec<String> = Vec::new();
                for c in sym.calls.iter().filter_map(|c| c.resolved.as_ref()) {
                    if !out.contains(c) {
                        out.push(c.clone());
                    }
                }
                out
            });
        }
        Reach { callees, symbols, cache: RefCell::new(HashMap::new()) }
    }

    /// `id` and every symbol reachable from it through resolved calls (`id` is always in the set,
    /// even when the map does not know it).
    pub fn from(&self, id: &str) -> HashSet<String> {
        if let Some(hit) = self.cache.borrow().get(id) {
            return hit.clone();
        }
        let mut seen: HashSet<String> = HashSet::new();
        let mut todo = vec![id.to_string()];
        seen.insert(id.to_string());
        while let Some(at) = todo.pop() {
            for next in self.callees.get(&at).into_iter().flatten() {
                if seen.insert(next.clone()) {
                    todo.push(next.clone());
                }
            }
        }
        self.cache.borrow_mut().insert(id.to_string(), seen.clone());
        seen
    }
}

impl Reach<'_> {
    /// The effects of `id` together with those of everything it reaches: the same answer as
    /// `Graph::deep_effects`, without its rescans. Only `id` itself contributes the effects on its
    /// own arguments and `self`, because those do not travel up the call chain.
    pub fn deep_effects(&self, id: &str) -> Effects {
        let mut all = Effects::default();
        for sid in self.from(id) {
            let Some(s) = self.symbols.get(&sid) else { continue };
            let e = &s.effects;
            all.io.extend(e.io.iter().cloned());
            all.nondeterministic.extend(e.nondeterministic.iter().cloned());
            all.writes_global.extend(e.writes_global.iter().cloned());
            all.reads_global.extend(e.reads_global.iter().cloned());
            if sid == id {
                all.mutates_params.extend(e.mutates_params.iter().cloned());
                all.reads_self.extend(e.reads_self.iter().cloned());
                all.writes_self.extend(e.writes_self.iter().cloned());
            }
        }
        for list in [&mut all.io, &mut all.nondeterministic, &mut all.writes_global, &mut all.reads_global] {
            list.sort();
            list.dedup();
        }
        all
    }
}

/// What kind of time a finding explains. Findings of different classes never explain the same
/// time, so they may share targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Class {
    /// Waiting on the outside world. The time belongs to outside-call groups, and each group has
    /// exactly one site, so two waiting findings share time only when they share the target.
    Waiting,
    /// Computing, converting, copying: the time of a function includes everything it calls, so a
    /// finding about a caller covers the time of a finding about its callee.
    Computing,
    /// Start-up, tests and memory: they have no call tree to overlap in.
    Other,
}

/// The class of the findings one detector makes. An unknown detector counts as computing, the
/// widest reading.
pub(crate) fn class_of(detector: &str) -> Class {
    match detector {
        "n-plus-one" | "repeated-io" | "sequential-waits" => Class::Waiting,
        "slow-startup" | "slow-tests" | "memory-churn" => Class::Other,
        _ => Class::Computing,
    }
}

/// A finding reduced to what decides whether it overlaps another: its class, its targets and the
/// symbols those targets reach.
pub(crate) struct Claim {
    class: Class,
    id: String,
    targets: Vec<String>,
    reach: HashSet<String>,
}

impl Claim {
    /// The claim of `f`. Only computing findings need the reach set, so it is built only for them.
    pub fn new(f: &Finding, reach: &Reach<'_>) -> Claim {
        let class = class_of(&f.detector);
        let targets: Vec<String> = f.targets.iter().map(fa_core::SymbolRef::id).collect();
        let reach_set = if class == Class::Computing {
            targets.iter().flat_map(|t| reach.from(t)).collect()
        } else {
            HashSet::new()
        };
        Claim { class, id: f.id.clone(), targets, reach: reach_set }
    }

    /// Whether the two findings explain the same measured time.
    ///
    /// Waiting findings do when they have a target in common (the same loop and the same calls);
    /// two waits at different sites are different time even on one call chain. Computing findings
    /// do when one's target is reachable from the other's, because a function's total time
    /// contains its callees' time. The rest only when they are the same finding.
    pub fn same_time(&self, other: &Claim) -> bool {
        if self.id == other.id {
            return true;
        }
        if self.class != other.class || self.targets.is_empty() || other.targets.is_empty() {
            return false;
        }
        match self.class {
            Class::Waiting => self.targets.iter().any(|t| other.targets.contains(t)),
            Class::Computing => {
                self.targets.iter().any(|t| other.reach.contains(t))
                    || other.targets.iter().any(|t| self.reach.contains(t))
            }
            Class::Other => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::chain_graph;
    use fa_core::SymbolRef;
    use fa_core::graph::CallSite;

    fn finding(detector: &str, target: &str) -> Finding {
        Finding {
            id: format!("{detector}:a.py::{target}"),
            detector: detector.into(),
            targets: vec![SymbolRef::new("a.py", target, 1)],
            ..Finding::default()
        }
    }

    #[test]
    fn the_index_agrees_with_the_graph_and_handles_cycles() {
        let mut g = chain_graph(&["a", "b", "c"]);
        // c calls a again: a cycle.
        g.files[0].symbols[2].calls.push(CallSite {
            callee: "a".into(),
            resolved: Some("a.py::a".into()),
            ..CallSite::default()
        });
        let reach = Reach::new(&g);
        for id in ["a.py::a", "a.py::b", "a.py::c", "a.py::missing"] {
            let mut want = g.reachable(id);
            want.sort();
            let mut got: Vec<String> = reach.from(id).into_iter().collect();
            got.sort();
            assert_eq!(got, want, "{id}");
        }
    }

    #[test]
    fn waits_at_different_sites_on_one_chain_are_different_time() {
        let graph = chain_graph(&["outer", "inner"]);
        let reach = Reach::new(&graph);
        let a = Claim::new(&finding("n-plus-one", "outer"), &reach);
        let b = Claim::new(&finding("n-plus-one", "inner"), &reach);
        assert!(!a.same_time(&b) && !b.same_time(&a));
        let c = Claim::new(&finding("repeated-io", "outer"), &reach);
        assert!(a.same_time(&c));
    }

    #[test]
    fn computing_in_a_callee_is_part_of_the_computing_in_its_caller() {
        let graph = chain_graph(&["outer", "inner"]);
        let reach = Reach::new(&graph);
        let a = Claim::new(&finding("hot-compute", "outer"), &reach);
        let b = Claim::new(&finding("repeated-call", "inner"), &reach);
        assert!(a.same_time(&b) && b.same_time(&a));
        let w = Claim::new(&finding("n-plus-one", "outer"), &reach);
        assert!(!a.same_time(&w), "waiting and computing are different time");
    }

    #[test]
    fn deep_effects_agree_with_the_graph() {
        let mut g = chain_graph(&["a", "b", "c", "d"]);
        g.files[0].symbols[0].effects.reads_self = vec!["self.x".into()];
        g.files[0].symbols[0].effects.mutates_params = vec!["rows".into()];
        g.files[0].symbols[1].effects.io = vec!["open".into(), "open".into()];
        g.files[0].symbols[2].effects.nondeterministic = vec!["time.time".into()];
        g.files[0].symbols[2].effects.writes_self = vec!["self.y".into()];
        g.files[0].symbols[2].effects.mutates_params = vec!["other".into()];
        g.files[0].symbols[3].effects.reads_global = vec!["CONFIG".into()];
        g.files[0].symbols[3].effects.writes_global = vec!["COUNT".into()];
        // A cycle back to the start.
        g.files[0].symbols[3].calls.push(CallSite {
            callee: "a".into(),
            resolved: Some("a.py::a".into()),
            ..CallSite::default()
        });
        let reach = Reach::new(&g);
        for id in ["a.py::a", "a.py::b", "a.py::c", "a.py::d", "a.py::nope"] {
            assert_eq!(reach.deep_effects(id), g.deep_effects(id), "{id}");
        }
    }
}
