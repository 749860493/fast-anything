//! Bound the per-symbol evidence kept in a session. Probe arguments, SQL,
//! request keys, source text and command arguments stay out of this summary.
use fa_core::{
    Config, Graph, Profile, SymbolRef,
    graph::{Effects, Symbol},
    profile::{FunctionStat, Origin},
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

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

fn effects(e: &Effects) -> Vec<&'static str> {
    [
        ("io", &e.io),
        ("nondeterministic", &e.nondeterministic),
        ("writes-global", &e.writes_global),
        ("reads-global", &e.reads_global),
        ("mutates-input", &e.mutates_params),
        ("reads-instance", &e.reads_self),
        ("writes-instance", &e.writes_self),
    ]
    .into_iter()
    .filter(|(_, v)| !v.is_empty())
    .map(|(k, _)| k)
    .collect()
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
    let mut seen: std::collections::HashSet<_> = hot.iter().map(|f| f.symbol.id()).collect();
    let mut waiting = Vec::new();
    for site in wait_sites {
        let id = site.id();
        if !seen.insert(id.clone()) {
            continue;
        }
        if let Some(f) = p.function(&id).filter(|f| f.origin == Origin::Project) {
            hot.push(f);
        } else if let Some((_, method)) = graph.find(&id).filter(|(_, s)| s.is_callable()) {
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
        let id = f.symbol.id();
        let symbol = graph.find(&id).filter(|(_, s)| s.is_callable());
        let mut pure = false;
        if let Some((file, s)) = symbol {
            let e = graph.deep_effects(&id);
            pure = sampled && !quick && e.is_pure() && e.reads_global.is_empty() && e.reads_self.is_empty();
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
                    "effects":effects(&e),"patterns":patterns,"imports":imports,"sites":sites(s),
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
        graph::FileIndex,
        profile::{AllocStat, Edge, IoGroup, IoKind},
    };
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
        let only_waits = Profile { io: profile.io.clone(), ..Default::default() };
        let (rows, links) = describe(&only_waits, &graph, false, &[b.clone(), b.clone()]);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["sampled"], false);
        assert_eq!(rows[0]["pure"], false);
        assert_eq!(links[&b.id()]["io"][0]["count"], 7);
    }
}
