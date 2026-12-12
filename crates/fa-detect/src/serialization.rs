//! `serialization`: time spent turning data into text or bytes and back (JSON, pickle, YAML, deep
//! copies), charged to the project function that asks for it.

use crate::attrib::below_project;
use crate::ctx::{allowed, def_place, ev, finish, make_id, pct, place, secs, share, with_line};
use fa_core::finding::{Estimate, Finding, FindingStatus, Level, PlayKind};
use fa_core::graph::SmellKind;
use fa_core::profile::{FunctionStat, Origin};
use fa_core::traits::{DetectInput, Detector};
use std::collections::BTreeMap;

/// Below this share of the run, swapping a serializer is not worth a change.
pub const MIN_SERIALIZATION_SHARE: f64 = 0.05;
/// The least a faster serializer or a smaller payload is sure to save: a fifth of the time.
pub const LOW_PART: f64 = 0.2;
/// The most it can save: seven tenths, because some of the work always remains.
pub const HIGH_PART: f64 = 0.7;

/// Names that mark a call in the source as encoding or decoding data.
const CALL_MARKS: [&str; 6] = ["json.", "pickle", "deepcopy", "marshal", "yaml", "structuredclone"];

/// Finds functions whose time goes to encoding, decoding or copying data.
#[derive(Debug, Clone, Copy, Default)]
pub struct Serialization;

fn segments(path: &str) -> Vec<String> {
    path.to_ascii_lowercase().replace('\\', "/").split('/').map(|s| s.trim_end_matches(".py").to_string()).collect()
}

/// The serializer package names (lower case) that belong to the family.
pub(crate) fn is_family_package(pkg: &str) -> bool {
    let p = pkg.to_ascii_lowercase();
    ["yaml", "ujson", "orjson", "simplejson", "rapidjson", "jsonpickle", "json5", "msgpack"]
        .iter()
        .any(|k| p.contains(k))
}

/// The (de)serialization family a function belongs to, by its name, file or package.
pub(crate) fn family(fs: &FunctionStat) -> Option<&'static str> {
    let name = fs.symbol.name.to_ascii_lowercase();
    let segs = segments(&fs.symbol.file);
    let has = |s: &str| segs.iter().any(|x| x == s);
    let pkg = match &fs.origin {
        Origin::Library(n) => n.to_ascii_lowercase(),
        _ => String::new(),
    };
    if name.contains("structuredclone") {
        Some("structuredClone")
    } else if name.contains("deepcopy") {
        Some("deepcopy")
    } else if name.contains("pickle") || has("pickle") || has("_pickle") {
        Some("pickle")
    } else if name.contains("marshal") || has("marshal") {
        Some("marshal")
    } else if pkg.contains("yaml") || has("yaml") || name.starts_with("yaml.") {
        Some("yaml")
    } else if name.starts_with("json.")
        || name.starts_with("jsondecoder")
        || name.starts_with("jsonencoder")
        || is_family_package(&pkg)
        || has("json")
        || has("_json")
    {
        Some("json")
    } else {
        None
    }
}

impl Detector for Serialization {
    fn id(&self) -> &'static str {
        "serialization"
    }

    fn detect(&self, input: &DetectInput<'_>) -> Vec<Finding> {
        let plays = allowed(input, &[PlayKind::SwapDependency, PlayKind::Algorithm]);
        if plays.is_empty() {
            return Vec::new();
        }
        let swap = plays[0] == PlayKind::SwapDependency;
        let p = input.profile;
        let any = below_project(p, |fs| family(fs).map(|_| ()), false);
        let by_family = below_project(p, family, false);
        let mut out = Vec::new();
        for ((owner, ()), seconds) in any {
            let sh = share(input, seconds);
            let Some(owner_fn) = p.functions.get(owner as usize) else { continue };
            if sh < MIN_SERIALIZATION_SHARE {
                continue;
            }
            let id = owner_fn.symbol.id();
            let target = with_line(input.graph, &owner_fn.symbol);
            let families: BTreeMap<&str, f64> =
                by_family.iter().filter(|((o, _), _)| *o == owner).map(|((_, f), s)| (*f, *s)).collect();
            let mut names: Vec<&str> = families.keys().copied().collect();
            names.sort_by(|a, b| families[b].total_cmp(&families[a]));
            let list = names.join(", ");
            let mut evidence = vec![ev("time encoding and decoding", secs(seconds)), ev("share of the run", pct(sh))];
            for (f, s) in &families {
                evidence.push(ev(&format!("of which {f}"), secs(*s)));
            }
            let mut locations = Vec::new();
            if let Some((file, sym)) = input.graph.find(&id) {
                for c in &sym.calls {
                    let low = c.callee.to_ascii_lowercase();
                    if CALL_MARKS.iter().any(|m| low.contains(m)) {
                        locations.push(place(&file.path, c.line, c.line, format!("calls `{}`", c.callee)));
                    }
                }
                for s in &sym.smells {
                    if matches!(s.kind, SmellKind::SerializeInLoop | SmellKind::DeepCopyInLoop) {
                        locations.push(place(&file.path, s.line, s.line, format!("inside a loop: {}", s.detail)));
                    }
                }
            }
            if locations.is_empty() {
                locations.extend(def_place(input.graph, &id, format!("converts data with {list}")));
            }
            let basis = format!(
                "{} of the run ({}) is spent in {list} below `{}`. {} saves between {} and {} of it; the range is wide because it depends on the data.",
                pct(sh),
                secs(seconds),
                owner_fn.symbol.name,
                if swap { "A faster library or less data to convert" } else { "Converting less data, or less often," },
                pct(LOW_PART),
                pct(HIGH_PART)
            );
            out.push(finish(Finding {
                id: make_id(self.id(), &id),
                detector: self.id().into(),
                title: format!("{} of the run goes to converting data ({list}) in {}", pct(sh), owner_fn.symbol.name),
                summary: format!(
                    "`{}` spends {} ({} of the run) turning data into text or bytes and back, using {list}. \
                     The conversion is work the program does only to move data around. {} cuts that time.",
                    owner_fn.symbol.name,
                    secs(seconds),
                    pct(sh),
                    if swap {
                        "A faster library, or converting less data and less often,"
                    } else {
                        "Converting less data and less often"
                    }
                ),
                workload: p.workload.clone(),
                targets: vec![target],
                locations,
                evidence,
                share: sh,
                estimate: Estimate { low: sh * LOW_PART, high: sh * HIGH_PART, confidence: Level::Low, basis },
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
    use fa_core::finding::PlayKind;
    use fa_core::graph::SmellKind;

    const FILE: &str = "app/export.py";

    /// `export` (index 0) spends `json_s` of a 10 s run in the standard json encoder.
    fn world(json_s: f64) -> World {
        let mut w = World::new(10.0);
        let export = w.project(FILE, "export", 0.1, json_s + 0.1);
        let enc = w.func("json/encoder.py", "JSONEncoder.encode", Origin::Runtime, json_s, json_s);
        w.code(FILE, vec![sym("export", 5, 30).looping(8, 20).calls("json.dumps", 12, 1, None)]);
        w.stack(&[export, enc], json_s);
        w.stack(&[export], 0.1);
        w
    }

    fn run(w: &World) -> Vec<Finding> {
        Serialization.detect(&w.input())
    }

    #[test]
    fn time_in_the_json_encoder_is_charged_to_the_project_function_that_calls_it() {
        let found = run(&world(3.0));
        assert_eq!(found.len(), 1);
        let f = &found[0];
        assert_eq!(f.id, "serialization:app/export.py::export");
        assert_eq!(target_ids(f), ["app/export.py::export"]);
        assert_eq!(f.plays, [PlayKind::SwapDependency, PlayKind::Algorithm]);
        close(f.share, 0.3);
        close(f.estimate.low, 0.06);
        close(f.estimate.high, 0.21);
        assert_eq!(f.estimate.confidence, Level::Low);
        assert!(f.evidence.iter().any(|e| e.label == "of which json" && e.value == "3.00s"));
        assert!(f.locations.iter().any(|l| l.line == 12 && l.note.contains("json.dumps")));
        assert_readable(&found);
    }

    #[test]
    fn edges_are_enough_when_there_are_no_stacks() {
        let mut w = world(3.0);
        w.profile.stacks.clear();
        w.edge(0, 1, 3.0);
        let found = run(&w);
        assert_eq!(found.len(), 1);
        close(found[0].share, 0.3);
    }

    #[test]
    fn several_families_under_one_function_are_one_finding() {
        let mut w = world(2.0);
        let pk = w.func("pickle.py", "dumps", Origin::Runtime, 1.0, 1.0);
        w.stack(&[0, pk], 1.0);
        let found = run(&w);
        assert_eq!(found.len(), 1);
        close(found[0].share, 0.3);
        assert!(found[0].evidence.iter().any(|e| e.label == "of which pickle"));
        assert!(found[0].title.contains("json") && found[0].title.contains("pickle"));
    }

    #[test]
    fn five_percent_is_the_threshold() {
        assert!(run(&world(0.49)).is_empty());
        assert_eq!(run(&world(0.5)).len(), 1);
    }

    #[test]
    fn serialization_time_with_no_project_caller_is_not_charged_to_anyone() {
        let mut w = world(3.0);
        w.profile.stacks = vec![fa_core::profile::Stack { frames: vec![1], self_s: 3.0 }];
        assert!(run(&w).is_empty());
    }

    #[test]
    fn a_serialization_smell_in_a_function_that_is_not_hot_creates_nothing() {
        let mut w = world(0.1);
        w.graph.files[0].symbols[0] =
            sym("export", 5, 30).smell(SmellKind::SerializeInLoop, 12).smell(SmellKind::DeepCopyInLoop, 14);
        assert!(run(&w).is_empty());
    }

    #[test]
    fn the_families_are_told_apart_by_name_file_and_package() {
        let f = |file: &str, name: &str, origin: Origin| FunctionStat {
            symbol: fa_core::SymbolRef::new(file, name, 1),
            origin,
            ..FunctionStat::default()
        };
        assert_eq!(family(&f("copy.py", "deepcopy", Origin::Runtime)), Some("deepcopy"));
        assert_eq!(family(&f("<built-in>", "_pickle.dumps", Origin::Runtime)), Some("pickle"));
        assert_eq!(family(&f("yaml/representer.py", "represent", Origin::Library("PyYAML".into()))), Some("yaml"));
        assert_eq!(family(&f("node:internal", "JSON.stringify", Origin::Runtime)), Some("json"));
        assert_eq!(family(&f("node:internal", "structuredClone", Origin::Runtime)), Some("structuredClone"));
        assert_eq!(family(&f("site-packages/orjson/x.py", "dumps", Origin::Library("orjson".into()))), Some("json"));
        assert_eq!(family(&f("re.py", "compile", Origin::Runtime)), None);
        assert_eq!(family(&f("jsonschema/validators.py", "validate", Origin::Library("jsonschema".into()))), None);
    }

    #[test]
    fn with_the_library_swap_turned_off_the_text_talks_about_converting_less() {
        let mut w = world(4.0);
        w.config.plays.disabled = vec![PlayKind::SwapDependency];
        let f = &run(&w)[0];
        assert_eq!(f.plays, [PlayKind::Algorithm]);
        assert!(f.summary.contains("Converting less data") && !f.summary.contains("faster library"), "{}", f.summary);
        assert!(!f.estimate.basis.contains("faster library"), "{}", f.estimate.basis);
        close(f.estimate.low, 0.4 * 0.2);
        close(f.estimate.high, 0.4 * 0.7);
        assert_readable(std::slice::from_ref(f));
        w.config.plays.disabled = vec![PlayKind::SwapDependency, PlayKind::Algorithm];
        assert!(run(&w).is_empty());
    }
}
