//! Who pays for time spent below project code: which project function was the innermost one on the
//! stack when a library or runtime function was running.

use fa_core::profile::{FunctionStat, Origin, Profile};
use std::collections::{BTreeMap, BTreeSet};

/// Seconds spent in non-project code, grouped by the innermost project function above it (an index
/// into `profile.functions`) and by `key` of the non-project function.
///
/// With stacks, a stack counts once for each distinct key among the frames below its innermost
/// project frame (or only for the first frame that has a key, when `first_only` is set). Without
/// stacks the edges from project callers to non-project callees are used instead.
pub(crate) fn below_project<K: Ord + Clone>(
    profile: &Profile,
    key: impl Fn(&FunctionStat) -> Option<K>,
    first_only: bool,
) -> BTreeMap<(u32, K), f64> {
    let mut out: BTreeMap<(u32, K), f64> = BTreeMap::new();
    let is_project = |i: u32| profile.functions.get(i as usize).is_some_and(|f| f.origin == Origin::Project);
    if profile.stacks.is_empty() {
        for e in &profile.edges {
            if !is_project(e.caller) || is_project(e.callee) {
                continue;
            }
            if let Some(k) = profile.functions.get(e.callee as usize).and_then(&key) {
                *out.entry((e.caller, k)).or_default() += e.total_s;
            }
        }
        return out;
    }
    for stack in &profile.stacks {
        let Some(at) = stack.frames.iter().rposition(|&i| is_project(i)) else { continue };
        let mut seen = BTreeSet::new();
        for &i in &stack.frames[at + 1..] {
            let Some(k) = profile.functions.get(i as usize).and_then(&key) else { continue };
            seen.insert(k);
            if first_only {
                break;
            }
        }
        let owner = stack.frames[at];
        for k in seen {
            *out.entry((owner, k)).or_default() += stack.self_s;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use fa_core::SymbolRef;
    use fa_core::profile::{Edge, Stack};

    fn f(name: &str, origin: Origin) -> FunctionStat {
        FunctionStat { symbol: SymbolRef::new("a.py", name, 1), origin, ..FunctionStat::default() }
    }

    fn profile() -> Profile {
        Profile {
            functions: vec![
                f("outer", Origin::Project),
                f("inner", Origin::Project),
                f("entry", Origin::Library("pandas".into())),
                f("deep", Origin::Library("numpy".into())),
            ],
            ..Profile::default()
        }
    }

    fn pkg(fs: &FunctionStat) -> Option<String> {
        match &fs.origin {
            Origin::Library(n) => Some(n.clone()),
            _ => None,
        }
    }

    #[test]
    fn a_stack_is_charged_to_its_innermost_project_frame() {
        let mut p = profile();
        p.stacks = vec![Stack { frames: vec![0, 1, 2, 3], self_s: 0.5 }, Stack { frames: vec![0, 2], self_s: 0.25 }];
        let first = below_project(&p, pkg, true);
        assert_eq!(first.get(&(1, "pandas".to_string())), Some(&0.5));
        assert_eq!(first.get(&(0, "pandas".to_string())), Some(&0.25));
        assert!(!first.contains_key(&(1, "numpy".to_string())));
        let all = below_project(&p, pkg, false);
        assert_eq!(all.get(&(1, "numpy".to_string())), Some(&0.5));
    }

    #[test]
    fn edges_stand_in_when_there_are_no_stacks() {
        let mut p = profile();
        p.edges = vec![
            Edge { caller: 1, callee: 2, total_s: 0.7, calls: None },
            Edge { caller: 0, callee: 1, total_s: 0.9, calls: None },
        ];
        let got = below_project(&p, pkg, true);
        assert_eq!(got.len(), 1);
        assert_eq!(got.get(&(1, "pandas".to_string())), Some(&0.7));
    }

    #[test]
    fn frames_out_of_range_are_ignored() {
        let mut p = profile();
        p.stacks = vec![Stack { frames: vec![0, 99, 2], self_s: 1.0 }];
        assert_eq!(below_project(&p, pkg, true).get(&(0, "pandas".to_string())), Some(&1.0));
    }
}
