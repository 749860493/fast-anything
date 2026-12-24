//! Bound the per-symbol evidence kept in a session. Probe arguments, SQL,
//! request keys, source text and command arguments stay out of this summary.
use fa_core::{
    Config, Graph, Profile, SymbolRef,
    graph::{Effects, FileIndex, Symbol},
    profile::{FunctionStat, Origin},
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

pub fn checks(config: &Config) -> Vec<String> {
    let c = &config.checks;
    let mut names: Vec<_> = [("build", &c.build), ("typecheck", &c.typecheck), ("lint", &c.lint), ("test", &c.test)]
        .into_iter()
        .filter(|(_, cmd)| cmd.is_some())
        .map(|(name, _)| name.to_owned())
        .collect();
    names.extend(c.extra.iter().take(12).map(|check| check.name.chars().take(80).collect()));
    names
}

fn effects(e: &Effects, direct: bool) -> [(&'static str, bool); 7] {
    [
        ("io", !e.io.is_empty()),
        ("nondeterministic", !e.nondeterministic.is_empty()),
        ("writes-global", !e.writes_global.is_empty()),
        ("reads-global", !e.reads_global.is_empty()),
        ("mutates-input", direct && !e.mutates_params.is_empty()),
        ("reads-instance", direct && !e.reads_self.is_empty()),
        ("writes-instance", direct && !e.writes_self.is_empty()),
    ]
}

/// Build one path table per scan. Index a file's symbols only when a hot
/// function reaches it. First match wins, as in Graph::find.
struct Lookup<'g> {
    files: HashMap<&'g str, &'g FileIndex>,
    symbols: HashMap<&'g str, HashMap<&'g str, &'g Symbol>>,
}

impl<'g> Lookup<'g> {
    fn new(graph: &'g Graph) -> Self {
        let mut files = HashMap::with_capacity(graph.files.len());
        for file in &graph.files {
            files.entry(file.path.as_str()).or_insert(file);
        }
        Self { files, symbols: HashMap::new() }
    }

    fn find(&mut self, id: &str) -> Option<(&'g FileIndex, &'g Symbol)> {
        let (path, name) = id.rsplit_once("::")?;
        let file = *self.files.get(path)?;
        let symbols = self.symbols.entry(&file.path).or_insert_with(|| {
            let mut names = HashMap::with_capacity(file.symbols.len());
            for s in &file.symbols {
                names.entry(s.name.as_str()).or_insert(s);
            }
            names
        });
        Some((file, *symbols.get(name)?))
    }

    /// Graph::deep_effects projected to labels. Only the root's parameter
    /// and receiver effects apply. Never copy or sort the evidence strings.
    fn labels(&mut self, id: &str, root: &'g Symbol) -> Vec<&'static str> {
        let mut flags = effects(&root.effects, true);
        let mut seen = HashSet::from([id]);
        let mut pending = vec![root];
        while let Some(node) = pending.pop() {
            for target in node.calls.iter().filter_map(|c| c.resolved.as_deref()) {
                if seen.insert(target)
                    && let Some((_, child)) = self.find(target)
                {
                    for ((_, present), (_, inherited)) in flags.iter_mut().zip(effects(&child.effects, false)) {
                        *present |= inherited;
                    }
                    pending.push(child);
                }
            }
        }
        flags.into_iter().filter_map(|(name, present)| present.then_some(name)).collect()
    }
}

fn label(name: &str) -> bool {
    !name.is_empty() && name.len() <= 120 && name.chars().all(|c| c.is_alphanumeric() || "_$.".contains(c))
}

fn sites(s: &Symbol) -> Vec<Value> {
    let mut calls: Vec<_> = s.calls.iter().filter(|c| label(&c.callee)).collect();
    calls.sort_by_key(|c| (c.resolved.is_none(), c.loop_depth == 0, !c.awaited));
    calls
        .into_iter()
        .take(8)
        .map(|c| {
            json!({
                "name":c.callee,"line":c.line,"target":c.resolved,"loopDepth":c.loop_depth,"awaited":c.awaited
            })
        })
        .collect()
}

#[derive(Default)]
struct Neighbors {
    callers: Vec<(f64, usize)>,
    callees: Vec<(f64, usize)>,
}

pub fn describe(
    p: &Profile,
    graph: &Graph,
    quick: bool,
    wait_sites: &[SymbolRef],
) -> (Vec<Value>, BTreeMap<String, Value>) {
    let mut lookup = Lookup::new(graph);
    let mut neighbors = HashMap::<String, Neighbors>::new();
    for edge in &p.edges {
        let i = edge.caller as usize;
        let j = edge.callee as usize;
        let (Some(a), Some(b)) = (p.functions.get(i), p.functions.get(j)) else { continue };
        if a.origin != Origin::Project || b.origin != Origin::Project || edge.total_s <= 0.0 {
            continue;
        }
        neighbors.entry(a.symbol.id()).or_default().callees.push((edge.total_s, j));
        neighbors.entry(b.symbol.id()).or_default().callers.push((edge.total_s, i));
    }
    let top = |mut edges: Vec<(f64, usize)>| {
        edges.sort_by(|a, b| b.0.total_cmp(&a.0));
        edges
            .into_iter()
            .take(5)
            .map(|(seconds, i)| json!({"symbol":p.functions[i].symbol,"seconds":seconds}))
            .collect::<Vec<_>>()
    };
    let mut hot = p.project_functions();
    hot.sort_by(|a, b| b.self_s.total_cmp(&a.self_s));
    hot.truncate(160);
    // Waiting functions can have no CPU samples at all. Preserve a diagnosed
    // site even when it falls below the CPU list or was never on a sampled stack.
    let mut seen: HashSet<_> = hot.iter().map(|f| f.symbol.id()).collect();
    let mut waiting = Vec::new();
    for site in wait_sites {
        let id = site.id();
        if !seen.insert(id.clone()) {
            continue;
        }
        if let Some(f) = p.function(&id).filter(|f| f.origin == Origin::Project) {
            hot.push(f);
        } else if let Some((_, method)) = lookup.find(&id).filter(|(_, s)| s.is_callable()) {
            waiting.push(FunctionStat {
                symbol: SymbolRef::new(&site.file, &site.name, method.line),
                ..Default::default()
            });
        }
        if hot.len() + waiting.len() >= 184 {
            break;
        }
    }
    let mut links = BTreeMap::new();
    let mut rows = Vec::new();
    for (f, sampled) in hot.into_iter().map(|f| (f, true)).chain(waiting.iter().map(|f| (f, false))) {
        // A census confirms execution, not CPU time or purity.
        let sampled = sampled && (f.self_s > 0.0 || f.total_s > 0.0 || f.calls.unwrap_or(0) == 0);
        let id = f.symbol.id();
        let symbol = lookup.find(&id).filter(|(_, s)| s.is_callable());
        let mut pure = false;
        if let Some((file, s)) = symbol {
            let labels = lookup.labels(&id, s);
            pure = sampled && !quick && labels.is_empty();
            let nearby = neighbors.remove(&id).unwrap_or_default();
            let patterns: Vec<_> =
                s.smells.iter().take(10).map(|smell| json!({"kind":smell.kind,"line":smell.line})).collect();
            let params: Vec<_> = s.params.iter().map(|param| &param.name).filter(|name| label(name)).take(16).collect();
            let imports: Vec<_> = file
                .imports
                .iter()
                .filter(|import| {
                    !fa_graph::is_fact_import(import)
                        && import.module.len() <= 160
                        && !import.module.is_empty()
                        && import
                            .module
                            .strip_prefix("node:")
                            .unwrap_or(&import.module)
                            .chars()
                            .all(|c| c.is_alphanumeric() || "_/.@-#".contains(c))
                })
                .take(10)
                .map(|import| json!({"module":import.module,"file":import.resolved}))
                .collect();
            let mut io: Vec<_> =
                p.io.iter()
                    .filter(|op| {
                        op.site.as_ref().is_some_and(|site| site.file == f.symbol.file && site.name == f.symbol.name)
                    })
                    .collect();
            io.sort_by(|a, b| b.total_s.total_cmp(&a.total_s));
            let io: Vec<_> = io
                .into_iter()
                .take(6)
                .map(|op| {
                    json!({"kind": op.kind, "line": op.site_line, "count": op.count,
                       "seconds": op.total_s, "distinct": op.distinct})
                })
                .collect();
            let mut bytes = 0u64;
            let mut count = 0u64;
            for a in &p.allocs {
                if a.symbol.file == f.symbol.file && a.symbol.name == f.symbol.name {
                    bytes = bytes.saturating_add(a.bytes);
                    count = count.saturating_add(a.count);
                }
            }
            links.insert(
                id,
                json!({
                    "endLine":s.end_line,"parameters":params,"async":s.is_async,"generator":s.is_generator,
                    "effects":labels,"patterns":patterns,"imports":imports,"sites":sites(s),
                    "callers":top(nearby.callers),"callees":top(nearby.callees),"io":io,
                    "allocation":(count>0 || bytes>0).then(||json!({"bytes":bytes,"count":count}))
                }),
            );
        }
        rows.push(json!({"symbol":f.symbol,"self":f.self_s,"total":f.total_s,"share":p.share(f.self_s),
           "calls":f.calls,"distinct":f.distinct_args,"pure":pure,"known":symbol.is_some(),"sampled":sampled}));
    }
    (rows, links)
}

#[cfg(test)]
mod tests {
    use super::*;
    use fa_core::{
        graph::CallSite,
        profile::{AllocStat, Edge, IoGroup, IoKind},
    };

    fn cycle(files: usize) -> Graph {
        let files = (0..files)
            .map(|i| {
                let name = "step".to_string();
                let calls = [1, 2, 1]
                    .map(|delta| CallSite {
                        resolved: Some(format!("m{}.py::step", (i + delta) % files)),
                        ..Default::default()
                    })
                    .to_vec();
                let mut effects = Effects::default();
                if i == 0 {
                    effects.writes_self.push("self.cache".into());
                    effects.mutates_params.push("items".into());
                }
                if i == 1 {
                    effects.reads_self.push("self.value".into());
                    effects.io.push("open".into());
                }
                if i == 2 {
                    effects.reads_global.push("table".into());
                    effects.writes_global.push("state".into());
                    effects.nondeterministic.push("clock".into());
                }
                FileIndex {
                    path: format!("m{i}.py"),
                    language: fa_core::Language::Python,
                    hash: String::new(),
                    lines: 5,
                    parse_errors: 0,
                    imports: vec![],
                    symbols: vec![Symbol { name, calls, effects, ..Default::default() }],
                }
            })
            .collect();
        Graph { files }
    }

    fn reference_labels(graph: &Graph, id: &str) -> Vec<&'static str> {
        effects(&graph.deep_effects(id), true)
            .into_iter()
            .filter_map(|(name, present)| present.then_some(name))
            .collect()
    }

    #[test]
    fn effect_labels_match_graph_with_cycles_duplicates_and_missing_targets() {
        let mut graph = cycle(6);
        graph.files[0].symbols[0].calls.push(CallSite { resolved: Some("absent.py::x".into()), ..Default::default() });
        graph.files[3].symbols.push(Symbol { name: "step".into(), ..Default::default() });
        let mut lookup = Lookup::new(&graph);
        for file in &graph.files {
            let id = format!("{}::step", file.path);
            let (_, root) = lookup.find(&id).expect("step");
            let labels = lookup.labels(&id, root);
            assert_eq!(labels, reference_labels(&graph, &id));
            if file.path == "m3.py" {
                assert_eq!(labels, ["io", "nondeterministic", "writes-global", "reads-global"]);
            }
        }
    }

    #[test]
    #[ignore = "local benchmark, run with --release --ignored --nocapture"]
    fn hot_dependency_benchmark() {
        let graph = cycle(1000);
        let ids = (0..32).map(|i| format!("m{i}.py::step")).collect::<Vec<_>>();
        let start = std::time::Instant::now();
        let reference: Vec<_> = ids.iter().map(|id| reference_labels(&graph, id)).collect();
        let before = start.elapsed();
        let start = std::time::Instant::now();
        let mut lookup = Lookup::new(&graph);
        let indexed: Vec<_> = ids
            .iter()
            .map(|id| {
                let (_, root) = lookup.find(id).expect("step");
                lookup.labels(id, root)
            })
            .collect();
        let after = start.elapsed();
        assert_eq!(reference, indexed);
        eprintln!("1000 mutually reachable modules, 32 hot roots. Original {before:?}, indexed {after:?}");
    }

    #[test]
    fn only_observed_project_edges_and_aggregates_are_kept() {
        let a = SymbolRef::new("x.ts", "outer", 1);
        let b = SymbolRef::new("x.ts", "inner", 2);
        let graph = Graph {
            files: vec![FileIndex {
                path: "x.ts".into(),
                language: fa_core::Language::TypeScript,
                hash: String::new(),
                lines: 3,
                parse_errors: 0,
                symbols: vec![
                    Symbol { name: "outer".into(), ..Default::default() },
                    Symbol { name: "inner".into(), ..Default::default() },
                ],
                imports: vec![],
            }],
        };
        let profile = Profile {
            functions: vec![
                FunctionStat { symbol: a, ..Default::default() },
                FunctionStat { symbol: b.clone(), ..Default::default() },
                FunctionStat {
                    origin: Origin::Runtime,
                    symbol: SymbolRef::new("internal", "ignored", 1),
                    ..Default::default()
                },
            ],
            edges: vec![
                Edge { caller: 0, callee: 1, total_s: 0.1, calls: None },
                Edge { caller: 2, callee: 1, total_s: 0.5, calls: None },
                Edge { caller: 8, callee: 1, ..Default::default() },
            ],
            io: vec![IoGroup {
                kind: IoKind::Sql,
                key: "hidden-key".into(),
                sample: Some("hidden-sample".into()),
                site: Some(b.clone()),
                count: 7,
                ..Default::default()
            }],
            allocs: vec![AllocStat { symbol: b.clone(), bytes: 123, count: 3 }],
            ..Default::default()
        };
        let (quick, links) = describe(&profile, &graph, true, &[]);
        assert!(quick.iter().all(|row| row["pure"] == false));
        let inside = &links[&b.id()];
        assert_eq!(inside["callers"].as_array().unwrap().len(), 1);
        assert_eq!(inside["callers"][0]["symbol"]["name"], "outer");
        assert_eq!(inside["io"][0]["count"], 7);
        assert_eq!(inside["allocation"]["bytes"], 123);
        assert!(!inside.to_string().contains("hidden"));
        let counted = Profile {
            functions: vec![FunctionStat {
                symbol: b.clone(),
                origin: Origin::Project,
                calls: Some(2),
                ..Default::default()
            }],
            ..Default::default()
        };
        let (rows, _) = describe(&counted, &graph, false, &[]);
        assert_eq!(rows[0]["calls"], 2);
        assert_eq!(rows[0]["sampled"], false);
        assert_eq!(rows[0]["pure"], false);
        let only_waits = Profile { io: profile.io.clone(), ..Default::default() };
        let (rows, links) = describe(&only_waits, &graph, false, &[b.clone(), b.clone()]);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["sampled"], false);
        assert_eq!(rows[0]["pure"], false);
        assert_eq!(links[&b.id()]["io"][0]["count"], 7);
    }
}
